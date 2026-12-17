import { createHash } from "node:crypto";
import type { Pwf3Frame } from "../pwf3/codec";
import { protocol } from "../pwf3-transport/mux";
import { fields } from "../pwf3-transport/session";
import type { WriteFrame } from "./realtime-io";

export const SCOPE_BLOB = 512n;
const limit = 256 * 1024 - 16;

export function blobFrame(streamId: number, frameType: number, payload: Uint8Array = Buffer.alloc(0)): Pwf3Frame {
  return { lane: 5, frameType, streamId, flags: 0, payload };
}

function offsetBytes(offset: number) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(offset));
  return bytes;
}

export function* blobFrames(streamId: number, bytes: Uint8Array, start = 0) {
  if (!Number.isSafeInteger(start) || start < 0 || start > bytes.length) throw protocol;
  const hash = createHash("sha256").update(bytes).digest();
  yield blobFrame(streamId, 1, Buffer.concat([offsetBytes(bytes.length), offsetBytes(start), hash]));
  for (let offset = start; offset < bytes.length; offset += limit - 8) {
    const chunk = bytes.subarray(offset, offset + limit - 8);
    yield blobFrame(streamId, 2, Buffer.concat([offsetBytes(offset), chunk]));
  }
  yield blobFrame(streamId, 4);
}

export interface BlobStage {
  prefix: Uint8Array;
  append(bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  commit(signal: AbortSignal): Promise<void>;
  discard(): Promise<void>;
}

export type OpenStage = (size: number, digest: string, start: number, signal: AbortSignal) => Promise<BlobStage>;

export class BlobStageError extends Error {}

async function stageOperation<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (cause) {
    throw new BlobStageError("Blob staging failed", { cause });
  }
}

// One instance per ordered Session delivery stream. Only commit publishes staged bytes.
export class BlobReceiver {
  private stage?: BlobStage;
  private offset = 0;
  private size = 0;
  private digest = "";
  private hash = createHash("sha256");
  private done = false;

  constructor(private readonly open: OpenStage) {}

  async abort() {
    this.done = true;
    const stage = this.stage;
    this.stage = undefined;
    if (stage) await stageOperation(() => stage.discard());
  }

  async receive(frame: Pwf3Frame, signal: AbortSignal) {
    try {
      signal.throwIfAborted();
      const { lane, streamId, frameType, payload } = frame;
      if (this.done || lane !== 5 || payload.length > limit) throw protocol;
      const data = Buffer.from(payload.buffer, payload.byteOffset, payload.length);
      if (frameType === 5) return await this.abort();
      const stage = this.stage;
      if (!stage) {
        if (frameType !== 1 || data.length !== 48) throw protocol;
        this.size = Number(data.readBigUInt64BE());
        this.offset = Number(data.readBigUInt64BE(8));
        if (!Number.isSafeInteger(this.size) || this.offset > this.size) throw protocol;
        this.digest = data.subarray(16).toString("hex");
        this.stage = await stageOperation(() => this.open(this.size, this.digest, this.offset, signal));
        if (this.done || this.stage.prefix.length !== this.offset) throw protocol;
        this.hash.update(this.stage.prefix);
      } else if (frameType === 2) {
        if (data.length <= 8 || data.readBigUInt64BE() !== BigInt(this.offset)
          || this.offset + data.length - 8 > this.size) throw protocol;
        this.hash.update(data.subarray(8));
        await stageOperation(() => stage.append(data.subarray(8), signal));
        if (this.done) throw protocol;
        this.offset += data.length - 8;
      } else {
        if (frameType !== 4 || data.length || this.offset !== this.size
          || this.hash.digest("hex") !== this.digest) throw protocol;
        this.done = true;
        await stageOperation(() => stage.commit(signal));
        this.stage = undefined;
      }
      signal.throwIfAborted();
      return blobFrame(streamId, 3, offsetBytes(this.offset));
    } catch (error) {
      // A cleanup failure must not turn a malformed frame into a storage error.
      await this.abort().catch(() => {});
      throw error;
    }
  }
}

export async function streamRpcItems(streamId: number, bytes: Uint8Array, write: WriteFrame, signal: AbortSignal) {
  const chunk = limit - 16;
  for (let offset = 0, seq = 0; offset < bytes.length; offset += chunk, seq++) {
    signal.throwIfAborted();
    const payload = fields(seq, bytes.subarray(offset, offset + chunk));
    await write({ lane: 2, frameType: 5, streamId, flags: 0, payload }, signal);
  }
}
