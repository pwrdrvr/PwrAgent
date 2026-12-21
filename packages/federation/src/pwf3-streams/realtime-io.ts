import { decodeCbor } from "../pwf3/cbor";
import type { Pwf3Frame } from "../pwf3/codec";
import { protocol, unwrap } from "../pwf3-transport/mux";
import { fields } from "../pwf3-transport/session";

export const SCOPE_PTY = 64n;
export const SCOPE_TCP = 128n;
const limit = 65536;

function frame(streamId: number, frameType: number, payload: Uint8Array): Pwf3Frame {
  return { lane: 4, streamId, frameType, payload, flags: 0 };
}

function dimension(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

export function resize(streamId: number, cols: number, rows: number) {
  if (!dimension(cols) || !dimension(rows)) throw protocol;
  const payload = Buffer.alloc(4);
  payload.writeUInt16BE(cols);
  payload.writeUInt16BE(rows, 2);
  return frame(streamId, 2, payload);
}

export function tcpOpen(streamId: number, target: string, port: number) {
  if (!target || Buffer.byteLength(target) > 255 || !dimension(port)) throw protocol;
  return frame(streamId, 3, fields(target, port));
}

export function tcpClose(streamId: number, reason?: number) {
  const payload = Buffer.alloc(reason === undefined ? 0 : 2);
  if (reason !== undefined) payload.writeUInt16BE(reason);
  return frame(streamId, 5, payload);
}

// Pull one frame per carrier write. The mux gates each write on available
// credit. Peer consumption is reported separately by WINDOW_UPDATE.
export type WriteFrame = (frame: Pwf3Frame, signal: AbortSignal) => Promise<void>;

export async function writeRealtime(
  streamId: number, type: 1 | 4, source: AsyncIterable<Uint8Array>, write: WriteFrame, signal: AbortSignal,
) {
  signal.throwIfAborted();
  for await (const bytes of source) {
    signal.throwIfAborted();
    for (let i = 0; i < bytes.length; i += limit) {
      await write(frame(streamId, type, bytes.subarray(i, i + limit)), signal);
      signal.throwIfAborted();
    }
  }
}

export function decodeRealtime({ lane, streamId, frameType, payload }: Pwf3Frame) {
  if (lane !== 4 || payload.length > limit) throw protocol;
  const view = Buffer.from(payload.buffer, payload.byteOffset, payload.length);
  switch (frameType) {
    case 1:
    case 4:
      return { streamId, frameType, bytes: payload } as const;
    case 2:
      if (view.length !== 4) throw protocol;
      return resizeEvent(streamId, view.readUInt16BE(), view.readUInt16BE(2));
    case 3: {
      const metadata = unwrap(decodeCbor(payload));
      if (!(metadata instanceof Map) || metadata.size !== 2) throw protocol;
      const target = metadata.get(1);
      const port = metadata.get(2);
      if (typeof target !== "string" || !target || Buffer.byteLength(target) > 255 || !dimension(port)) throw protocol;
      return { streamId, frameType, target, port } as const;
    }
    case 5:
      if (view.length !== 0 && view.length !== 2) throw protocol;
      return { streamId, frameType, reason: view.length ? view.readUInt16BE() : undefined } as const;
    default:
      throw protocol;
  }
}

function resizeEvent(streamId: number, cols: number, rows: number) {
  if (!dimension(cols) || !dimension(rows)) throw protocol;
  return { streamId, frameType: 2, cols, rows } as const;
}
