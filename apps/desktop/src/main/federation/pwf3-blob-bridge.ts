import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { Pwf3CoreFeature } from "@pwragent/shared/contracts/pwf3";
import { BlobReceiver, BlobStageError, blobFrame, blobFrames, type OpenStage } from "@pwragent/federation/pwf3-streams/bulk-blob";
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
  private readonly raw = new WeakMap<Session, Map<number, RawBinding>>();

  bind(session: Session, id: number, scope: bigint, incoming: boolean, options: RawOptions) {
    const streams = this.raw.get(session) ?? new Map<number, RawBinding>();
    this.raw.set(session, streams);
    if (this.incoming.get(session)?.has(id) || this.outgoing.get(session)?.has(id)
      || this.cancelled.get(session)?.has(id) || streams.has(id)) throw new Error("Blob stream busy");
    const grant = session.bindBulk(id, scope, incoming, options.routed);
    const binding = new RawBinding(session, id, options, grant.signal, () => {
      streams.delete(id);
      grant.release();
    });
    streams.set(id, binding);
    return binding;
  }

  private readonly incoming = new WeakMap<Session, Map<number, Incoming>>();
  // Stop-and-wait leaves at most one reply in flight per cancelled stream.
  private readonly cancelled = new WeakMap<Session, Set<number>>();
  private readonly outgoing = new WeakMap<Session, Map<number, Pending>>();

  constructor(private readonly open?: (session: Session, streamId: number) => OpenStage) {}

  readonly handle: Options["handle"] = async (frame, signal, session) => {
    const { streamId, frameType } = frame;
    const raw = this.raw.get(session)?.get(streamId);
    if (raw) return raw.receive(frame);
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
      const open = this.open;
      if (!open) throw new Error("Unbound resource stream");
      const receiver = new BlobReceiver((...args) => open(session, streamId)(...args));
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

  async push(session: Session, streamId: number, bytes: Uint8Array, caller: AbortSignal, start = 0) {
    caller.throwIfAborted();
    const grant = session.blobSignal;
    if (grant.aborted) throw new Error("Blob grant unavailable");
    const signal = AbortSignal.any([caller, grant]);
    if (start && !(session.features & Pwf3CoreFeature.CORE_BULK_RESUME)) throw new Error("Blob resume not negotiated");
    const cancelled = this.cancelled.get(session) ?? new Set<number>();
    this.cancelled.set(session, cancelled);
    const streams = this.outgoing.get(session) ?? new Map<number, Pending>();
    this.outgoing.set(session, streams);
    if (this.raw.get(session)?.has(streamId) || cancelled.has(streamId) || streams.has(streamId) || streams.size >= 8
      || streams.size + cancelled.size >= 128) throw new Error("Blob stream busy");
    let offset = start;
    let opened = false;
    let remoteAbort = false;
    try {
      for (const frame of blobFrames(streamId, bytes, start)) {
        signal.throwIfAborted();
        if (frame.frameType === 2) offset += frame.payload.length - 8;
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            if (!grant.aborted) cancelled.add(streamId);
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
          void session.sendStream(frame).catch(finish);
        });
      }
    } catch (error) {
      if (opened && !remoteAbort && !grant.aborted) session.send(blobFrame(streamId, 5));
      throw error;
    } finally {
      streams.delete(streamId);
    }
  }
}

// Lane 2 has already authenticated the metadata and selected the offset.
// A relay waits for exactly one downstream ACK before returning upstream credit.
interface RawOptions {
  start: bigint;
  length: bigint;
  routed?: boolean;
  check(): void;
  consume?(frame: Pwf3Frame, next: bigint): Promise<void>;
  progress?(offset: bigint, barrier: boolean): void;
  ended?(error?: Error): void;
}

export class RemoteResourceAbort extends Error {}

export class RawBinding {
  private pending?: { next: bigint; barrier: boolean; resolve(): void };
  private offset: bigint;
  private timer: ReturnType<typeof setTimeout>;
  private readonly completion = Promise.withResolvers<void>();
  readonly done = this.completion.promise;
  private closed = false;

  constructor(private readonly session: Session, private readonly id: number, private readonly options: RawOptions,
    private readonly grant: AbortSignal, private readonly release: () => void) {
    this.offset = options.start;
    this.timer = setTimeout(this.abort, 30000);
    grant.addEventListener("abort", this.abort, { once: true });
    // A binding may fail while its Lane 2 open is still outstanding.
    void this.done.catch(() => {});
  }

  private finish(error?: Error) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.grant.removeEventListener("abort", this.abort);
    this.release();
    if (error) this.completion.reject(error);
    else this.completion.resolve();
    this.options.ended?.(error);
  }

  readonly abort = () => {
    if (this.closed) return;
    if (!this.grant.aborted) this.session.send(blobFrame(this.id, 5));
    this.finish(new Error("Resource transfer interrupted"));
  };

  private check() {
    if (this.closed) throw new Error("Resource stream closed");
    this.grant.throwIfAborted();
    this.options.check();
  }

  async receive(frame: Pwf3Frame) {
    try {
      this.check();
      const { frameType, payload } = frame;
      if (frameType === 5) return this.finish(new RemoteResourceAbort("Resource aborted by peer"));
      const data = Buffer.from(payload.buffer, payload.byteOffset, payload.length);
      if (frameType === 3) {
        const pending = this.pending;
        if (!pending || data.length !== 8 || data.readBigUInt64BE() !== pending.next) return this.abort();
        this.pending = undefined;
        this.timer.refresh();
        this.options.progress?.(pending.next, pending.barrier);
        if (pending.barrier) this.finish();
        pending.resolve();
        return;
      }
      if (!this.options.consume) return this.abort();
      let next = this.offset;
      if (frameType === 2) {
        if (data.length <= 8 || data.readBigUInt64BE() !== next) return this.abort();
        next += BigInt(data.length - 8);
        if (next > this.options.length) return this.abort();
      } else if (frameType !== 4 || data.length || next !== this.options.length) return this.abort();
      await this.options.consume(frame, next);
      this.check();
      this.offset = next;
      const ack = Buffer.alloc(8);
      ack.writeBigUInt64BE(next);
      this.timer.refresh();
      this.session.send(blobFrame(this.id, 3, ack));
      if (frameType === 4) this.finish();
    } catch {
      this.abort();
    }
  }

  async send(frame: Pwf3Frame, next: bigint) {
    this.check();
    if (this.pending || this.options.consume) throw new Error("Invalid bulk sender");
    const ack = Promise.withResolvers<void>();
    this.pending = { next, barrier: frame.frameType === 4, resolve: ack.resolve };
    void this.session.sendStream({ ...frame, streamId: this.id }).catch(this.abort);
    await Promise.race([ack.promise, this.done]);
  }

  async push(bytes: Uint8Array) {
    try {
      // Keep the entire encoded frame within one stream credit window.
      const chunkSize = 256 * 1024 - 16 - 8;
      while (this.offset < bytes.length) {
        const start = Number(this.offset);
        const chunk = bytes.subarray(start, start + chunkSize);
        const payload = Buffer.allocUnsafe(8 + chunk.length);
        payload.writeBigUInt64BE(this.offset);
        payload.set(chunk, 8);
        this.offset += BigInt(chunk.length);
        await this.send(blobFrame(this.id, 2, payload), this.offset);
      }
      await this.send(blobFrame(this.id, 4), this.offset);
    } catch (error) {
      this.abort();
      throw error;
    }
  }
}
