import { PWF3_HEADER_BYTES, WireErrorCode as ErrorCode, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { Pwf3Codec, type Pwf3CodecOptions, type Pwf3Frame } from "../pwf3/codec";

export const flow = ErrorCode.ERR_FLOW_CONTROL_EXCEEDED;
export const protocol = ErrorCode.ERR_PROTOCOL_VIOLATION;

export function unwrap<T>(result: Pwf3IpcResult<T>): T {
  if (!result.ok) throw result.error.code;
  return result.value;
}

const laneItemLimit = 4096;
const streamLimit = 512 * 1024;
const connectionLimit = 8 * streamLimit;
const bulkLimit = 8 * 1024 * 1024;
export const receivePauseBytes = 2 * 1024 * 1024;
// Lane 4 is uncompressed. Keep one 64 KiB margin below socket pause
// and reserve a maximum-size interruption for each of the 64 bindings.
const relayWindow = receivePauseBytes - 64 * 1024;
const interruptReserve = 64 * (PWF3_HEADER_BYTES + 2);

// RFC §11.3 reserves the upper ID range for relay bindings. Even IDs
// belong to calls opened by the responder, including data in both directions.
export function reverseRelay(streamId: number) {
  return streamId >= 0x40000000 && streamId % 2 === 0;
}

export class Credit {
  private total = 0;
  private separateBulk = false;
  private relayBytes = 0;
  private lanes = new Map<number, number>();
  private streams = new Map<string, number>();

  constructor(private readonly changed?: (lane: number, stream: number, delta: number) => void) {}

  // Both endpoints opt in. Charge expanded bytes even with Zstd, and
  // bound the number of queued handlers for tiny frames as well.
  enableBulkWindow() { this.separateBulk = true; }

  cost(frame: Pwf3Frame, wire: number) {
    return this.separateBulk && frame.lane === 5
      ? Math.max(4096, wire, PWF3_HEADER_BYTES + frame.payload.length) : wire;
  }

  get bulkAvailable() {
    return this.separateBulk ? bulkLimit - (this.lanes.get(5) ?? 0) : undefined;
  }

  get available() {
    // Negotiated bulk credit never spends the interactive connection budget.
    return connectionLimit - this.total;
  }

  get relayAvailable() {
    return relayWindow - this.relayBytes;
  }

  streamAllows(lane: number, stream: number, bytes: number) {
    return (this.streams.get(lane + "/" + stream) ?? 0) + bytes <= (this.separateBulk && lane === 5 ? bulkLimit : streamLimit);
  }

  allows(lane: number, stream: number, bytes: number) {
    if (lane === 5 && this.separateBulk) return bytes <= this.bulkAvailable! && this.streamAllows(lane, stream, bytes);
    return this.total + bytes <= connectionLimit
      && (this.lanes.get(lane) ?? 0) + bytes <= connectionLimit
      && this.streamAllows(lane, stream, bytes);
  }

  change(lane: number, stream: number, bytes: number) {
    const key = lane + "/" + stream;
    const next = (this.streams.get(key) ?? 0) + bytes;
    if (!Number.isSafeInteger(bytes) || !bytes || next < 0 || !this.allows(lane, stream, bytes)) throw flow;
    if (lane !== 5 || !this.separateBulk) this.total += bytes;
    if (lane === 4 && stream >= 0x40000000) this.relayBytes += bytes;
    this.lanes.set(lane, (this.lanes.get(lane) ?? 0) + bytes);
    if (next) this.streams.set(key, next);
    else this.streams.delete(key);
    this.changed?.(lane, stream, bytes);
  }
}

interface Update {
  lane: number;
  stream: number;
  delta: number;
  ready: boolean;
}

// A drained stream makes its tail ready immediately. While the carrier is
// busy, fold further consumption into that same update until the threshold.
export class ConsumedCredit {
  private readonly pending = new Map<string, Update>();
  private readonly ready = new Queue<Update>();
  private count = 0;

  consume(lane: number, stream: number, size: number, flush: boolean) {
    const key = lane + "/" + stream;
    let update = this.pending.get(key);
    if (!update) {
      if (this.count >= 4096) throw flow;
      update = { lane, stream, delta: 0, ready: false };
      this.pending.set(key, update);
      this.count++;
    }
    update.delta += size;
    const full = update.delta >= Math.min(streamLimit / 2, 32 * 1024);
    if (full) this.pending.delete(key);
    if (!update.ready && (full || flush)) {
      update.ready = true;
      this.ready.append(update);
    }
  }

  take() {
    const head = this.ready.first;
    if (!head) return;
    this.ready.remove(head);
    this.count--;
    const update = head.value;
    const key = update.lane + "/" + update.stream;
    if (this.pending.get(key) === update) this.pending.delete(key);
    return update;
  }
}

interface Item {
  consumed?: () => void;
  detach?: () => void;
  complete?: (sent: boolean) => void;
  frame: Pwf3Frame;
  bytes: Buffer;
  queued: number;
  required: bigint;
  retained: number;
  routed?: boolean;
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

  prepend(value: T) {
    const link: Link<T> = { value, next: this.first };
    if (this.first) this.first.prev = link;
    else this.last = link;
    this.first = link;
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
  ready?: ReadyStreams;
  order?: number;
  request?: Link<Item>;
}

class ReadyStreams {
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
      const previous = this.minimum;
      this.minimum = new Float64Array(2 * capacity).fill(Infinity);
      this.ready = live;
      for (const [slot, entry] of live.entries()) {
        // Keep the listed charge, including expansion and the Lane 5 floor.
        this.minimum[capacity + slot] = previous[previous.length / 2 + entry.slot!]!;
        entry.slot = slot;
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
}

// Index by credit class so a blocked data prefix never hides a reset.
// Heads still share a lane deficit and one queue per stream.
class Lane {
  readonly streams = new Map<number, Stream>();
  private readonly ordinary = new ReadyStreams();
  private relay?: ReadyStreams;
  private interrupts?: ReadyStreams;
  private sequence = 0;
  bytes = 0;
  count = 0;
  deficit = 0;

  list(stream: Stream, bytes: number) {
    if (stream.ready) return;
    const { lane, streamId, frameType } = stream.items.first!.value.frame;
    let ready = this.ordinary;
    if (lane === 4 && streamId >= 0x40000000) {
      if (frameType === 5 || frameType === 6) ready = this.interrupts ??= new ReadyStreams();
      else ready = this.relay ??= new ReadyStreams();
    }
    stream.order = this.sequence++;
    stream.ready = ready;
    ready.list(stream, bytes);
  }

  unlist(stream: Stream) {
    stream.ready?.unlist(stream);
    stream.ready = undefined;
  }

  firstFitting(available: number, credit: Credit) {
    const interrupt = this.interrupts?.firstFitting(credit.available);
    if (interrupt) return interrupt;
    const ordinary = this.ordinary.firstFitting(available);
    const relay = this.relay?.firstFitting(Math.min(available, credit.relayAvailable));
    if (!ordinary || !relay) return ordinary ?? relay;
    return ordinary.order! < relay.order! ? ordinary : relay;
  }
}

export class Mux {
  constructor(private readonly codec: Pwf3CodecOptions = {}) {}

  private lanes = Array.from({ length: 6 }, () => new Lane());
  private cursor = 0;
  private queuedCancels = 0;
  private reserve = 0;
  readonly credit = new Credit((lane, id) => this.refresh(lane, id));

  get idle() {
    return this.lanes.every(lane => !lane.count);
  }

  enableRelays() {
    this.reserve = interruptReserve;
  }

  get dataAvailable() {
    return this.credit.available - this.reserve;
  }

  // Revisit just the changed stream on a debit, WINDOW_UPDATE or head change.
  private refresh(lane: number, id: number) {
    const queue = this.lanes[lane]!;
    const stream = queue.streams.get(id);
    if (!stream) return;
    const item = stream.items.first?.value;
    // A blocked reader cannot return the credit needed to interrupt it.
    // Leave room for one PTY_RESET or TCP_CLOSE with its u16 reason. The
    // reserve only affects eligibility, never the actual wire charge.
    const type = item?.frame.frameType;
    const reserve = lane === 4 && id >= 0x40000000 && type && type <= 4
      ? PWF3_HEADER_BYTES + (type <= 2 ? 0 : 2) : 0;
    const cost = item ? this.credit.cost(item.frame, item.bytes.length) : 0;
    if (lane !== 1 && item && this.credit.streamAllows(lane, id, cost + reserve)) {
      queue.list(stream, cost);
    } else {
      queue.unlist(stream);
    }
    if (!item) queue.streams.delete(id);
  }

  // Concurrent feeds share the lane. Reserve one window for terminal
  // frames so an overloaded publisher can reset without losing the link.
  canPublish(payloadBytes: number) {
    return this.lanes[3]!.bytes + payloadBytes + PWF3_HEADER_BYTES <= connectionLimit - streamLimit;
  }

  // On a bidirectional link either endpoint can fill the queue. Budget one
  // slot per local call (request or cancel) and one per crossed call (chunk,
  // result or terminal error). An unsent cancel outlives its pending call.
  canStartRpc(pending: number, bidirectional: boolean) {
    return pending + this.queuedCancels < (bidirectional ? laneItemLimit / 2 : laneItemLimit);
  }

  // Requests and concurrent read replies share the same writer.
  // Leave a window for small siblings and errors, reserving the last
  // half of that window for terminal errors even under small-read load.
  canQueueRpcPayload(payloadBytes: number) {
    const reserve = payloadBytes > 32 * 1024 ? streamLimit : streamLimit / 2;
    return this.lanes[2]!.bytes + payloadBytes + PWF3_HEADER_BYTES <= connectionLimit - reserve;
  }

  push(frame: Pwf3Frame, queued: number, required = 0n, complete?: Item["complete"], publication?: AbortSignal, consumed?: () => void, routed?: boolean) {
    if (publication?.aborted) return complete?.(false);
    const bytes = unwrap(Pwf3Codec.encode(frame, this.codec));
    const { lane, streamId } = frame;
    if (lane === 4 && streamId >= 0x40000000) this.enableRelays();
    const queue = this.lanes[lane]!;
    const request = lane === 2 && frame.frameType === 1;
    // RPC_REQ may be re-encoded in Session.flush() after budget decrement; reserve
    // full uncompressed wire ceiling so requeueFront can never grow queue.bytes past connectionLimit.
    const retained = request
      ? Math.max(bytes.length, frame.payload.length + PWF3_HEADER_BYTES + (frame.route?.length ?? 0))
      : Math.max(bytes.length, frame.payload.length);
    if (queue.bytes + retained > connectionLimit || queue.count >= laneItemLimit) throw flow;
    if (complete && bytes.length > streamLimit) throw flow;
    // Pwf3Codec.encode already validated the frame and serialized immutable wire bytes.
    // Retain an isolated frame snapshot without re-decoding or decompressing outbound bytes.
    const retainedFrame: Pwf3Frame = {
      lane,
      flags: frame.flags,
      frameType: frame.frameType,
      streamId,
      ...(frame.route ? { route: Uint8Array.from(frame.route) } : {}),
      payload: request ? Buffer.from(frame.payload) : frame.payload,
    };
    const item: Item = {
      consumed, complete, frame: retainedFrame, bytes, queued, required, retained,
      ...(routed ? { routed: true } : {}),
    };
    const stream: Stream = queue.streams.get(streamId) ?? { items: new Queue<Item>() };
    if (request && stream.request) throw protocol;
    queue.streams.set(streamId, stream);
    const link = stream.items.append(item);
    if (request) stream.request = link;
    if (lane === 2 && frame.frameType === 4) this.queuedCancels++;
    // Lane 3 shares stream zero across publishers. Only unlink this
    // publication, even when a reverse feed uses the same subscription ID.
    if (publication) {
      const cancel = () => this.remove(stream, link).complete?.(false);
      publication.addEventListener("abort", cancel, { once: true });
      item.detach = () => publication.removeEventListener("abort", cancel);
    }
    queue.count++;
    queue.bytes += retained;
    this.refresh(lane, streamId);
  }

  requeueFront(item: Item) {
    const { lane, streamId, frameType } = item.frame;
    const queue = this.lanes[lane]!;
    const stream: Stream = queue.streams.get(streamId) ?? { items: new Queue<Item>() };
    queue.unlist(stream);
    queue.streams.set(streamId, stream);
    const link = stream.items.prepend(item);
    if (lane === 2 && frameType === 1) stream.request = link;
    queue.count++;
    queue.bytes += item.retained;
    this.refresh(lane, streamId);
  }

  private remove(stream: Stream, link: Link<Item>) {
    link.value.detach?.();
    link.value.detach = undefined;
    const { lane, streamId } = link.value.frame;
    const queue = this.lanes[lane]!;
    // The next frame on this stream may be smaller than the one we skipped.
    if (link === stream.items.first) queue.unlist(stream);
    stream.items.remove(link);
    if (stream.request === link) stream.request = undefined;
    if (lane === 2 && link.value.frame.frameType === 4) this.queuedCancels--;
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

  discardRealtime(streamId: number) {
    const stream = this.lanes[4]!.streams.get(streamId);
    if (!stream) return;
    for (let link = stream.items.first; link;) {
      const next = link.next;
      this.remove(stream, link).complete?.(false);
      link = next;
    }
  }

  hasRoutedReply(streamId: number) {
    const stream = this.lanes[2]!.streams.get(streamId);
    if (!stream) return false;
    for (let link = stream.items.first; link; link = link.next) {
      const type = link.value.frame.frameType;
      if ((type === 2 || type === 3 || type === 5) && link.value.routed) return true;
    }
    return false;
  }

  cancelReply(streamId: number) {
    const stream = this.lanes[2]!.streams.get(streamId);
    if (!stream) return false;
    let discarded = false;
    for (let link = stream.items.first; link; link = link.next) {
      // A crossed request and its cancellation belong to the opposite caller.
      const type = link.value.frame.frameType;
      if (type !== 2 && type !== 3 && type !== 5) continue;
      this.remove(stream, link).complete?.(false);
      discarded = true;
    }
    return discarded;
  }

  discardRevoked(lost: bigint, local?: boolean, transfer = true) {
    // Control bypasses the credit scheduler, but a queued directory
    // frame still consumes the publisher's navigation grant.
    for (const lane of [1, ...order]) {
      if (lane === 1 && local === false) continue;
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

  // `writable` lets a carrier with one stream per lane skip a full lane.
  take(writable?: (lane: number) => boolean) {
    const control = this.lanes[1]!.streams.get(0);
    if (control) return this.remove(control, control.items.first!);
    const available = this.dataAvailable;
    // At most 17 rounds to pay for a maximum-size frame with the smallest quantum.
    let idle = 0;
    while (idle < order.length) {
      const lane = order[this.cursor]!;
      const queue = this.lanes[lane]!;
      const budget = lane === 5 ? this.credit.bulkAvailable ?? available : available;
      const stream = !writable || writable(lane) ? queue.firstFitting(budget, this.credit) : undefined;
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
