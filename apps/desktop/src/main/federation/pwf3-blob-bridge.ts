import { Pwf3CoreFeature } from "@pwragent/shared/contracts/pwf3";
import { BlobReceiver, BlobStageError, SCOPE_BLOB, blobFrame, blobFrames, type OpenStage } from "@pwragent/federation/pwf3-streams/bulk-blob";
import type { Options, Session } from "@pwragent/federation/pwf3-transport/session";

interface Pending {
  accept(payload: Uint8Array): void;
  reject(error: Error): void;
}

interface Incoming {
  receiver: BlobReceiver;
  abort: () => void;
}

export class BlobBridge {
  private readonly incoming = new WeakMap<Session, Map<number, Incoming>>();
  // Stop-and-wait leaves at most one reply in flight per cancelled stream.
  private readonly cancelled = new WeakMap<Session, Set<number>>();
  private readonly grants = new WeakMap<Session, AbortSignal>();
  private readonly outgoing = new WeakMap<Session, Map<number, Pending>>();

  constructor(private readonly open: (session: Session, streamId: number) => OpenStage) {}

  readonly handle: Options["handle"] = async (frame, signal, session) => {
    const { streamId, frameType } = frame;
    // Session shares this signal across all frames for the same grant.
    if (!this.grants.has(session)) {
      this.grants.set(session, signal);
      signal.addEventListener("abort", () => {
        for (const pending of this.outgoing.get(session)?.values() ?? []) {
          pending.reject(new Error("Blob grant ended"));
        }
      }, { once: true });
    }
    if ((frameType === 3 || frameType === 5) && this.cancelled.get(session)?.delete(streamId)) return;
    const pending = this.outgoing.get(session)?.get(streamId);
    if (pending && frameType === 5) return pending.reject(new Error("Blob aborted"));
    if (frameType === 3) {
      if (!pending) throw new Error("Unexpected blob acknowledgement");
      return pending.accept(frame.payload);
    }
    const streams = this.incoming.get(session) ?? new Map<number, Incoming>();
    this.incoming.set(session, streams);
    let entry = streams.get(streamId);
    if (!entry) {
      // An abort may cross the final barrier ACK after the stage was committed.
      if (frameType === 5) return;
      if (frameType === 1 && frame.payload.length === 48 && !(session.features & Pwf3CoreFeature.CORE_BULK_RESUME)
        && Buffer.from(frame.payload).readBigUInt64BE(8) !== 0n) {
        session.send(blobFrame(streamId, 5));
        return;
      }
      if (frameType !== 1 || streams.size >= 8) throw new Error("Invalid blob stream");
      const receiver = new BlobReceiver((...args) => this.open(session, streamId)(...args));
      const abort = () => {
        streams.delete(streamId);
        void receiver.abort().catch(() => {});
      };
      entry = { receiver, abort };
      streams.set(streamId, entry);
    }
    // Session serializes frames per stream. While staging owns the bytes it
    // observes cancellation itself. Only idle stages need an abort listener.
    signal.removeEventListener("abort", entry.abort);
    try {
      const ack = await entry.receiver.receive(frame, signal);
      if (signal.aborted) {
        await entry.receiver.abort();
        return;
      }
      if (frameType < 4) signal.addEventListener("abort", entry.abort, { once: true });
      if (ack) session.send(ack);
    } catch (error) {
      // A revoked scope cancels this transfer. Rejected handlers close every lane.
      streams.delete(streamId);
      if (signal.aborted) return;
      if (!(error instanceof BlobStageError)) throw error;
      if (frameType !== 5) session.send(blobFrame(streamId, 5));
    } finally {
      if (signal.aborted || frameType >= 4) streams.delete(streamId);
    }
  };

  async push(session: Session, streamId: number, bytes: Uint8Array, signal: AbortSignal, start = 0) {
    signal.throwIfAborted();
    const granted = () => !!(session.scopes & SCOPE_BLOB) && !this.grants.get(session)?.aborted;
    if (!granted()) throw new Error("Blob grant unavailable");
    if (start && !(session.features & Pwf3CoreFeature.CORE_BULK_RESUME)) throw new Error("Blob resume not negotiated");
    const cancelled = this.cancelled.get(session) ?? new Set<number>();
    this.cancelled.set(session, cancelled);
    const streams = this.outgoing.get(session) ?? new Map<number, Pending>();
    this.outgoing.set(session, streams);
    if (cancelled.has(streamId) || streams.has(streamId) || streams.size >= 8
      || streams.size + cancelled.size >= 128) throw new Error("Blob stream busy");
    let offset = start;
    let opened = false;
    let remoteAbort = false;
    try {
      for (const frame of blobFrames(streamId, bytes, start)) {
        signal.throwIfAborted();
        if (!granted()) throw new Error("Blob grant ended");
        if (frame.frameType === 2) offset += frame.payload.length - 8;
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            if (granted()) cancelled.add(streamId);
            finish(new Error("Blob transfer interrupted"));
          };
          const timer = setTimeout(abort, 30000);
          function finish(error?: Error) {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
            if (error) reject(error);
            else resolve();
          }
          signal.addEventListener("abort", abort, { once: true });
          streams.set(streamId, {
            reject(error) {
              remoteAbort = true;
              finish(error);
            },
            accept(payload) {
              if (payload.length !== 8 || Buffer.from(payload).readBigUInt64BE() !== BigInt(offset)) {
                return finish(new Error("Invalid blob offset"));
              }
              finish();
            },
          });
          opened = true;
          session.send(frame);
        });
      }
    } catch (error) {
      if (opened && !remoteAbort && granted()) session.send(blobFrame(streamId, 5));
      throw error;
    } finally {
      streams.delete(streamId);
    }
  }
}
