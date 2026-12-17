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

  replay(after: ReplayCursor): Pwf3IpcResult<Update<T>[]> {
    const { epoch, seq } = this.head.cursor;
    if (after.epoch !== epoch || after.seq > seq || after.seq < seq - BigInt(this.history.size)) {
      return failure(E.ERR_CURSOR_EXPIRED);
    }
    const value: Update<T>[] = [];
    for (let i = after.seq + 1n; i <= seq; i++) value.push(structuredClone(this.history.get(i)!));
    return { ok: true, value };
  }

  // Register before ACK. Pull again after callbacks so even synchronous
  // appends during ACK/replay cannot overtake the backlog or fall in a gap.
  follow(after: ReplayCursor, signal: AbortSignal, ack: (cursor: ReplayCursor) => void,
    deliver: (update: Update<T>) => void, expired: (current: ReplayCursor) => void) {
    let sending = false;
    let acknowledged = false;
    const stop = () => {
      this.listeners.delete(pump);
      signal.removeEventListener("abort", stop);
    };
    const pump = () => {
      if (sending || signal.aborted) return;
      sending = true;
      try {
        do {
          const replay = this.replay(after);
          if (!replay.ok) {
            stop();
            expired(this.current);
            return;
          }
          if (!acknowledged) {
            acknowledged = true;
            ack(this.current);
          }
          for (const update of replay.value) {
            if (signal.aborted || update.epoch !== this.head.cursor.epoch) break;
            after = update;
            deliver(update);
          }
        } while (!signal.aborted && (after.epoch !== this.head.cursor.epoch || after.seq !== this.head.cursor.seq));
      } finally {
        sending = false;
      }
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
