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
// Relays forward data on local write credit and propagate only verified
// downstream ACKs. The final barrier follows the last data ACK.
interface RawOptions {
  start: bigint;
  length: bigint;
  routed?: boolean;
  check(): void;
  relay?: RawBinding;
  consume?(frame: Pwf3Frame, next: bigint): Promise<void>;
  progress?(offset: bigint, barrier: boolean): void;
  ended?(error?: Error): void;
}

export class RemoteResourceAbort extends Error {}

// At most 6 MiB in submitted data per transfer. Leave headroom in the
// 8 MiB connection window for competing transfers and reverse ACKs.
const windowFrames = 24;

export class RawBinding {
  private readonly pending: { next: bigint; barrier: boolean }[] = [];
  private wake?: () => void;
  private interruptWrite?: (error: Error) => void;
  private failure?: Error;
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
    this.failure = error;
    if (error) this.interruptWrite?.(error);
    this.wake?.();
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
    if (this.closed) throw this.failure ?? new Error("Resource stream closed");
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
        const pending = this.pending.shift();
        if (!pending || data.length !== 8 || data.readBigUInt64BE() !== pending.next) return this.abort();
        this.timer.refresh();
        this.options.progress?.(pending.next, pending.barrier);
        if (pending.barrier) this.finish();
        this.wake?.();
        return;
      }
      if (!this.options.consume && !this.options.relay) return this.abort();
      let next = this.offset;
      if (frameType === 2) {
        if (data.length <= 8 || data.readBigUInt64BE() !== next) return this.abort();
        next += BigInt(data.length - 8);
        if (next > this.options.length) return this.abort();
      } else if (frameType !== 4 || data.length || next !== this.options.length) return this.abort();
      this.offset = next;
      if (this.options.relay) {
        const downstream = this.options.relay;
        await downstream.credit(frameType === 4);
        await downstream.send(frame, next);
      } else {
        await this.options.consume!(frame, next);
        this.acknowledge(next, frameType === 4);
      }
    } catch {
      this.abort();
    }
  }

  acknowledge(next: bigint, barrier: boolean) {
    this.check();
    const ack = Buffer.alloc(8);
    ack.writeBigUInt64BE(next);
    this.timer.refresh();
    this.session.send(blobFrame(this.id, 3, ack));
    if (barrier) this.finish();
  }

  // One producer per binding. A single waiter avoids retaining a promise
  // reaction on done for every chunk of a long-lived transfer.
  private async credit(barrier: boolean) {
    while (this.pending.length >= (barrier ? 1 : windowFrames)) {
      if (this.closed) throw this.failure ?? new Error("Resource stream closed");
      await new Promise<void>(resolve => { this.wake = resolve; });
      this.wake = undefined;
    }
  }

  private async send(frame: Pwf3Frame, next: bigint) {
    const barrier = frame.frameType === 4;
    this.check();
    this.pending.push({ next, barrier });
    // A carrier can retain its current write after binding cancellation.
    // Only the current producer waits on it. No per-chunk listeners on done.
    const write = Promise.withResolvers<void>();
    this.interruptWrite = write.reject;
    try {
      // Compression is negotiated independently on each leg.
      const outgoing = blobFrame(this.id, frame.frameType, frame.payload);
      void this.session.sendStream(outgoing).then(write.resolve, write.reject);
      await write.promise;
    } finally {
      this.interruptWrite = undefined;
    }
  }

  async push(bytes: Uint8Array | BulkSource) {
    try {
      const chunkSize = 256 * 1024 - 16 - 8;
      while (this.offset < bytes.length) {
        await this.credit(false);
        this.check();
        const start = Number(this.offset);
        const size = Math.min(chunkSize, bytes.length - start);
        const payload = Buffer.allocUnsafe(8 + size);
        payload.writeBigUInt64BE(this.offset);
        if (bytes instanceof Uint8Array) payload.set(bytes.subarray(start, start + size), 8);
        else await bytes.read(payload.subarray(8), start);
        this.offset += BigInt(size);
        await this.send(blobFrame(this.id, 2, payload), this.offset);
      }
      await this.credit(true);
      await this.send(blobFrame(this.id, 4), this.offset);
      await this.done;
    } catch (error) {
      this.abort();
      throw this.failure instanceof RemoteResourceAbort ? this.failure : error;
    }
  }
}

export interface BulkSource {
  length: number;
  read(target: Buffer, offset: number): Promise<void>;
}
