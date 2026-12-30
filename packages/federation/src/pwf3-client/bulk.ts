import { Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import type { ResourceReply, ResourceRequest } from "./resources";

const { BLOB_CHUNK, BLOB_ACK, STREAM_BARRIER, BLOB_ABORT } = Pwf3FrameType.BulkBlob;

// Keep a control slot and the encrypted carrier's interactive headroom.
// Each phone stream has a single outstanding chunk, including through a
// gateway. Only a matching owner consumption ACK releases the next one.
export const viewerChunkBytes = 48 * 1024;
export const viewerUploadSlots = 2;
type Pending = { offset: bigint; ack(): void; fail(error: Error): void };
type Stream = { pending?: Pending; failed?: Error };
type Open = (input: ResourceRequest<"resource.open">) => Promise<ResourceReply<"resource.open">>;

function stopped(code: E = E.ERR_CANCELLED) {
  return Object.assign(new Error("The attachment upload stopped."), { code });
}

export class ViewerBulk {
  private last = 0x40000001;
  private readonly streams = new Map<number, Stream>();

  constructor(private readonly send: (type: number, id: number, payload: Uint8Array, current: () => boolean) => void) {}

  private stop(stream: Stream, error: Error) {
    stream.failed ??= error;
    stream.pending?.fail(stream.failed);
  }

  revoke() {
    for (const stream of this.streams.values()) this.stop(stream, stopped(E.ERR_SCOPE_DENIED));
  }

  receive(type: number, id: number, bytes: Uint8Array) {
    const stream = this.streams.get(id);
    // A prior ACK can cross a cancel. Never recycle IDs on a connection.
    if (!stream) return;
    const pending = stream.pending;
    if (type === BLOB_ABORT) return this.stop(stream, stopped(E.ERR_RESOURCE_NOT_FOUND));
    if (type !== BLOB_ACK || !pending || bytes.length !== 8
      || new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0) !== pending.offset) {
      return this.stop(stream, stopped(E.ERR_CONFLICT));
    }
    stream.pending = undefined;
    pending.ack();
  }

  async push(ref: ResourceRef, source: Uint8Array, open: Open, signal: AbortSignal, progress?: (offset: number) => void) {
    signal.throwIfAborted();
    if (this.streams.size >= viewerUploadSlots || this.last >= 0x7ffffffd) throw stopped(E.ERR_OVERLOADED_BUSY);
    this.last += 2;
    const streamId = this.last;
    const stream: Stream = {};
    this.streams.set(streamId, stream);
    const cancel = () => this.stop(stream, stopped());
    signal.addEventListener("abort", cancel, { once: true });
    const send = async (type: number, offset: number, payload: Uint8Array) => {
      if (stream.failed) throw stream.failed;
      const wait = new Promise<void>((ack, fail) => { stream.pending = { offset: BigInt(offset), ack, fail }; });
      const pending = stream.pending;
      const timer = setTimeout(() => this.stop(stream, stopped(E.ERR_DEADLINE_EXCEEDED)), 30000);
      try {
        this.send(type, streamId, payload, () => !stream.failed && stream.pending === pending);
        await wait;
        if (stream.failed) throw stream.failed;
      } finally {
        clearTimeout(timer);
        stream.pending = undefined;
      }
    };
    try {
      const opened = await open({ ref, direction: "upload", streamId, verifiedOffset: 0n });
      if (opened.streamId !== streamId || opened.acceptedOffset !== 0n || BigInt(source.length) !== ref.length) {
        throw stopped(E.ERR_CONFLICT);
      }
      for (let at = 0; at < source.length;) {
        const end = Math.min(at + viewerChunkBytes, source.length);
        const payload = new Uint8Array(8 + end - at);
        new DataView(payload.buffer).setBigUint64(0, BigInt(at));
        payload.set(source.subarray(at, end), 8);
        await send(BLOB_CHUNK, end, payload);
        at = end;
        progress?.(at);
      }
      await send(STREAM_BARRIER, source.length, new Uint8Array());
    } catch (error) {
      try { this.send(BLOB_ABORT, streamId, new Uint8Array(), () => true); } catch { /* Already disconnected. */ }
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      this.streams.delete(streamId);
    }
  }
}
