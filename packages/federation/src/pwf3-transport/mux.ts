import { WireErrorCode as ErrorCode, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { Pwf3Codec, type Pwf3Frame } from "../pwf3/codec";

export const flow = ErrorCode.ERR_FLOW_CONTROL_EXCEEDED;
export const protocol = ErrorCode.ERR_PROTOCOL_VIOLATION;

export function unwrap<T>(result: Pwf3IpcResult<T>): T {
  if (!result.ok) throw result.error.code;
  return result.value;
}

const streamLimit = 512 * 1024;
const connectionLimit = 8 * streamLimit;

// RFC §11.3 reserves the upper ID range for relay bindings. Even IDs
// belong to calls opened by the responder, including data in both directions.
export function reverseRelay(streamId: number) {
  return streamId >= 0x40000000 && streamId % 2 === 0;
}

export class Credit {
  private total = 0;
  private lanes = new Map<number, number>();
  private streams = new Map<string, number>();

  constructor(private readonly changed?: (lane: number, stream: number, delta: number) => void) {}

  get available() {
    // Lane and connection limits are equal, so total usage is the tighter bound.
    return connectionLimit - this.total;
  }

  streamAllows(lane: number, stream: number, bytes: number) {
    return (this.streams.get(lane + "/" + stream) ?? 0) + bytes <= streamLimit;
  }

  allows(lane: number, stream: number, bytes: number) {
    return this.total + bytes <= connectionLimit
      && (this.lanes.get(lane) ?? 0) + bytes <= connectionLimit
      && this.streamAllows(lane, stream, bytes);
  }

  change(lane: number, stream: number, bytes: number) {
    const key = lane + "/" + stream;
    const next = (this.streams.get(key) ?? 0) + bytes;
    if (!Number.isSafeInteger(bytes) || !bytes || next < 0 || !this.allows(lane, stream, bytes)) throw flow;
    this.total += bytes;
    this.lanes.set(lane, (this.lanes.get(lane) ?? 0) + bytes);
    if (next) this.streams.set(key, next);
    else this.streams.delete(key);
    this.changed?.(lane, stream, bytes);
  }
}

// Batch only while more work is already in flight. A drained stream
// always returns its tail, including idle feeds and cancelled calls.
export class ConsumedCredit {
  private readonly pending = new Map<string, number>();

  consume(lane: number, stream: number, size: number, flush: boolean) {
    const key = lane + "/" + stream;
    const delta = (this.pending.get(key) ?? 0) + size;
    if (flush || delta >= Math.min(streamLimit / 2, 32 * 1024)) {
      this.pending.delete(key);
      return delta;
    }
    this.pending.set(key, delta);
    return 0;
  }
}

interface Item {
  complete?: (sent: boolean) => void;
  frame: Pwf3Frame;
  bytes: Buffer;
  queued: number;
  required: bigint;
  retained: number;
}

const order = [2, 4, 3, 5];
const quantum = [0, 0, 65536, 32768, 65536, 16384];

// Queued frames need constant-time removal from the middle.
interface Link<T> {
  value: T;
  prev?: Link<T>;
  next?: Link<T>;
}

class Queue<T> {
  first?: Link<T>;
  private last?: Link<T>;

  append(value: T) {
    const link: Link<T> = { value, prev: this.last };
    if (this.last) this.last.next = link;
    else this.first = link;
    this.last = link;
    return link;
  }

  remove(link: Link<T>) {
    if (link.prev) link.prev.next = link.next;
    else this.first = link.next;
    if (link.next) link.next.prev = link.prev;
    else this.last = link.prev;
  }
}

interface Stream {
  items: Queue<Item>;
  slot?: number;
  request?: Link<Item>;
}

class Lane {
  readonly streams = new Map<number, Stream>();
  // FIFO leaves with the smallest frame size in each subtree. Find the
  // oldest fitting head without rescanning a blocked prefix on every update.
  private ready: (Stream | undefined)[] = [];
  private minimum = new Float64Array(16).fill(Infinity);

  private update(slot: number, bytes: number) {
    let index = this.minimum.length / 2 + slot;
    this.minimum[index] = bytes;
    while (index > 1) {
      index >>= 1;
      this.minimum[index] = Math.min(this.minimum[index * 2]!, this.minimum[index * 2 + 1]!);
    }
  }

  list(stream: Stream, bytes: number) {
    if (stream.slot !== undefined) return;
    if (this.ready.length === this.minimum.length / 2) {
      // Leave at least half the slots free so rebuilds amortize over appends.
      const live = this.ready.filter((entry): entry is Stream => !!entry);
      let capacity = 8;
      while (capacity < 2 * live.length) capacity *= 2;
      this.minimum = new Float64Array(2 * capacity).fill(Infinity);
      this.ready = live;
      for (const [slot, entry] of live.entries()) {
        entry.slot = slot;
        this.minimum[capacity + slot] = entry.items.first!.value.bytes.length;
      }
      for (let i = capacity - 1; i > 0; i--) {
        this.minimum[i] = Math.min(this.minimum[2 * i]!, this.minimum[2 * i + 1]!);
      }
    }
    stream.slot = this.ready.length;
    this.ready.push(stream);
    this.update(stream.slot, bytes);
  }

  unlist(stream: Stream) {
    if (stream.slot === undefined) return;
    this.ready[stream.slot] = undefined;
    this.update(stream.slot, Infinity);
    stream.slot = undefined;
    if (this.minimum[1] === Infinity) this.ready.length = 0;
  }

  firstFitting(bytes: number) {
    if (this.minimum[1]! > bytes) return undefined;
    let index = 1;
    const base = this.minimum.length / 2;
    while (index < base) {
      index *= 2;
      if (this.minimum[index]! > bytes) index++;
    }
    return this.ready[index - base];
  }

  bytes = 0;
  count = 0;
  deficit = 0;
}

export class Mux {
  constructor(private readonly codec: { zstd?: boolean } = {}) {}

  private lanes = Array.from({ length: 6 }, () => new Lane());
  private cursor = 0;
  readonly credit = new Credit((lane, id) => this.refresh(lane, id));

  // Revisit just the changed stream on a debit, WINDOW_UPDATE or head change.
  private refresh(lane: number, id: number) {
    const queue = this.lanes[lane]!;
    const stream = queue.streams.get(id);
    if (!stream) return;
    const item = stream.items.first?.value;
    if (lane !== 1 && item && this.credit.streamAllows(lane, id, item.bytes.length)) {
      queue.list(stream, item.bytes.length);
    } else {
      queue.unlist(stream);
    }
    if (!item) queue.streams.delete(id);
  }

  push(frame: Pwf3Frame, queued: number, required = 0n, complete?: Item["complete"]) {
    const bytes = unwrap(Pwf3Codec.encode(frame, this.codec));
    const { lane, streamId } = frame;
    const queue = this.lanes[lane]!;
    const retained = Math.max(bytes.length, frame.payload.length);
    if (queue.bytes + retained > connectionLimit || queue.count >= 4096) throw flow;
    if (complete && bytes.length > streamLimit) throw flow;
    const item = { complete, frame: unwrap(Pwf3Codec.decode(bytes, this.codec)), bytes, queued, required, retained };
    const stream: Stream = queue.streams.get(streamId) ?? { items: new Queue<Item>() };
    const request = lane === 2 && frame.frameType === 1;
    if (request && stream.request) throw protocol;
    queue.streams.set(streamId, stream);
    const link = stream.items.append(item);
    if (request) stream.request = link;
    queue.count++;
    queue.bytes += retained;
    this.refresh(lane, streamId);
  }

  private remove(stream: Stream, link: Link<Item>) {
    const { lane, streamId } = link.value.frame;
    const queue = this.lanes[lane]!;
    // The next frame on this stream may be smaller than the one we skipped.
    if (link === stream.items.first) queue.unlist(stream);
    stream.items.remove(link);
    if (stream.request === link) stream.request = undefined;
    queue.count--;
    queue.bytes -= link.value.retained;
    this.refresh(lane, streamId);
    return link.value;
  }

  cancelQueued(streamId: number) {
    const stream = this.lanes[2]!.streams.get(streamId);
    if (!stream?.request) return false;
    this.remove(stream, stream.request);
    return true;
  }

  discardRevoked(lost: bigint, local?: boolean, transfer = true) {
    for (const lane of order) {
      for (const stream of this.lanes[lane]!.streams.values()) {
        for (let link = stream.items.first; link; link = link.next) {
          const { frameType, streamId } = link.value.frame;
          const forward = !(lane === 4 && reverseRelay(streamId));
          if (local !== undefined) {
            if (lane === 2 && local !== (frameType !== 1)) continue;
            if (lane === 3 && local !== (frameType === 1 || frameType === 3)) continue;
            if (lane >= 4 && transfer !== forward) continue;
          }
          if (link.value.required & lost) this.remove(stream, link).complete?.(false);
        }
      }
    }
  }

  take() {
    const control = this.lanes[1]!.streams.get(0);
    if (control) return this.remove(control, control.items.first!);
    const available = this.credit.available;
    // At most 17 rounds to pay for a maximum-size frame with the smallest quantum.
    let idle = 0;
    while (idle < order.length) {
      const lane = order[this.cursor]!;
      const queue = this.lanes[lane]!;
      const stream = queue.firstFitting(available);
      if (stream) {
        const link = stream.items.first!;
        if (queue.deficit >= link.value.bytes.length) {
          queue.deficit -= link.value.bytes.length;
          return this.remove(stream, link);
        }
        queue.deficit += quantum[lane]!;
        idle = 0;
      } else {
        queue.deficit = 0;
        idle++;
      }
      this.cursor = (this.cursor + 1) % order.length;
    }
    return undefined;
  }
}
