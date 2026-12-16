import { BlobReceiver, blobFrame, blobFrames, type OpenStage } from "@pwragent/federation/pwf3-streams/bulk-blob";
import type { Options, Session } from "@pwragent/federation/pwf3-transport/session";

interface Pending {
  accept(payload: Uint8Array): void;
  reject(error: Error): void;
}

export class BlobBridge {
  private readonly incoming = new WeakMap<Session, Map<number, { receiver: BlobReceiver; dispose(): void }>>();
  private readonly outgoing = new WeakMap<Session, Map<number, Pending>>();

  constructor(private readonly open: (session: Session, streamId: number) => OpenStage) {}

  readonly handle: Options["handle"] = async (frame, signal, session) => {
    const { streamId, frameType } = frame;
    const pending = this.outgoing.get(session)?.get(streamId);
    if (pending && frameType === 5) return pending.reject(new Error("Blob aborted"));
    if (frameType === 3) {
      if (!pending) throw new Error("Unexpected blob acknowledgement");
      return pending.accept(frame.payload);
    }
    const streams = this.incoming.get(session) ?? new Map<number, { receiver: BlobReceiver; dispose(): void }>();
    this.incoming.set(session, streams);
    let entry = streams.get(streamId);
    if (!entry) {
      if (frameType !== 1 || streams.size >= 8) throw new Error("Invalid blob stream");
      const receiver = new BlobReceiver(this.open(session, streamId));
      const abort = () => {
        streams.delete(streamId);
        void receiver.abort().catch(() => {});
      };
      signal.addEventListener("abort", abort, { once: true });
      entry = { receiver, dispose: () => signal.removeEventListener("abort", abort) };
      streams.set(streamId, entry);
    }
    const ack = await entry.receiver.receive(frame, signal);
    if (frameType >= 4) {
      entry.dispose();
      streams.delete(streamId);
    }
    if (ack) session.send(ack);
  };

  async push(session: Session, streamId: number, bytes: Uint8Array, signal: AbortSignal, start = 0) {
    const streams = this.outgoing.get(session) ?? new Map<number, Pending>();
    this.outgoing.set(session, streams);
    if (streams.has(streamId) || streams.size >= 8) throw new Error("Blob stream busy");
    let offset = start;
    try {
      for (const frame of blobFrames(streamId, bytes, start)) {
        signal.throwIfAborted();
        if (frame.frameType === 2) offset += frame.payload.length - 8;
        await new Promise<void>((resolve, reject) => {
          const abort = () => finish(new Error("Blob transfer interrupted"));
          const timer = setTimeout(abort, 30000);
          function finish(error?: Error) {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
            if (error) reject(error);
            else resolve();
          }
          signal.addEventListener("abort", abort, { once: true });
          streams.set(streamId, {
            reject: finish,
            accept(payload) {
              if (payload.length !== 8 || Buffer.from(payload).readBigUInt64BE() !== BigInt(offset)) {
                return finish(new Error("Invalid blob offset"));
              }
              finish();
            },
          });
          session.send(frame);
        });
      }
    } catch (error) {
      session.send(blobFrame(streamId, 5));
      throw error;
    } finally {
      streams.delete(streamId);
    }
  }
}
