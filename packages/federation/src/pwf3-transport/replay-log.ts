import { randomBytes } from "node:crypto";
import { WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import type { ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { failure } from "../pwf3/cbor";

export type { ReplayCursor } from "@pwragent/shared/contracts/pwf3-registry";
export interface Snapshot<S> {
  state: S;
  cursor: ReplayCursor;
}
export interface Update<T> extends ReplayCursor {
  event: T;
}

const max = (1n << 64n) - 1n;

// One log per authorized projection. The reducer is synchronous and pure.
// Install one reference for both fields so a read can never straddle an append.
export class ReplayLog<T, S = readonly T[]> {
  private head: Snapshot<S>;
  private readonly history = new Map<bigint, Update<T>>();
  private readonly listeners = new Set<() => void>();

  constructor(initial: S, private readonly reduce: (state: S, event: T) => S,
    private readonly capacity = 512, epoch = randomBytes(8).readBigUInt64BE()) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || epoch < 0n || epoch > max) throw new RangeError();
    this.head = { state: structuredClone(initial), cursor: { epoch, seq: 0n } };
  }

  snapshot(): Snapshot<S> {
    return structuredClone(this.head);
  }

  get current() { return { ...this.head.cursor }; }

  // Age and byte limits may evict a prefix before the count limit.
  // Invalidate slow followers without rotating the cursor of a current one.
  pruneThrough(seq: bigint) {
    const before = this.history.size;
    for (const key of this.history.keys()) {
      if (key > seq) break;
      this.history.delete(key);
    }
    if (before !== this.history.size) this.notify();
  }

  append(value: T) {
    const event = structuredClone(value);
    const { state, cursor } = this.head;
    const next = this.reduce(state, event);
    if (cursor.seq === max) return this.rotate(next);
    const seq = cursor.seq + 1n;
    this.history.set(seq, { epoch: cursor.epoch, seq, event });
    if (this.history.size > this.capacity) this.history.delete(seq - BigInt(this.capacity));
    this.head = { state: next, cursor: { epoch: cursor.epoch, seq } };
    this.notify();
  }

  // Use after history replacement/compaction. A restarted producer gets a
  // fresh random epoch by default, or may supply a durable incarnation ID.
  rotate(state = this.head.state) {
    const epoch = this.head.cursor.epoch + 1n;
    if (epoch > max) throw new RangeError("Replay epoch exhausted");
    this.head = { state: structuredClone(state), cursor: { epoch, seq: 0n } };
    this.history.clear();
    this.notify();
  }

  private canReplay(after: ReplayCursor) {
    const { epoch, seq } = this.head.cursor;
    return after.epoch === epoch && after.seq <= seq && after.seq >= seq - BigInt(this.history.size);
  }

  replay(after: ReplayCursor): Pwf3IpcResult<Update<T>[]> {
    if (!this.canReplay(after)) return failure(E.ERR_CURSOR_EXPIRED);
    const { seq } = this.head.cursor;
    const value: Update<T>[] = [];
    for (let i = after.seq + 1n; i <= seq; i++) value.push(structuredClone(this.history.get(i)!));
    return { ok: true, value };
  }

  // Register before ACK. Keep one write outstanding and pull its successor
  // directly from the bounded log. Rotation or eviction invalidates a slow
  // feed immediately, even while the writer is waiting for credit.
  follow(after: ReplayCursor, signal: AbortSignal, ack: (cursor: ReplayCursor) => void | Promise<void>,
    deliver: (update: Update<T>) => void | Promise<void>, expired: (current: ReplayCursor) => void) {
    let sending = false;
    let acknowledged = false;
    const stop = () => {
      this.listeners.delete(pump);
      signal.removeEventListener("abort", stop);
    };
    const expire = () => {
      if (!this.listeners.has(pump)) return;
      stop();
      expired(this.current);
    };
    const resume = () => {
      sending = false;
      pump();
    };
    const pump = () => {
      if (!this.listeners.has(pump)) return;
      if (!this.canReplay(after)) return expire();
      if (sending) return;
      sending = true;
      while (this.listeners.has(pump)) {
        let pending: void | Promise<void>;
        if (!acknowledged) {
          acknowledged = true;
          pending = ack(this.current);
        } else {
          if (after.seq === this.head.cursor.seq) break;
          const update = this.history.get(after.seq + 1n)!;
          after = update;
          pending = deliver(structuredClone(update));
        }
        if (pending) {
          void pending.then(resume, expire);
          return;
        }
      }
      sending = false;
    };
    if (signal.aborted) return;
    this.listeners.add(pump);
    signal.addEventListener("abort", stop, { once: true });
    pump();
  }

  private notify() {
    for (const pump of this.listeners) pump();
  }
}
