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

export class Credit {
  private total = 0;
  private lanes = new Map<number, number>();
  private streams = new Map<string, number>();

  constructor(private readonly changed?: (lane: number, stream: number) => void) {}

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
    this.changed?.(lane, stream);
  }
}

interface Item {
  frame: Pwf3Frame;
  bytes: Buffer;
  queued: number;
  required: bigint;
}

const order = [2, 4, 3, 5];
const quantum = [0, 0, 65536, 32768, 65536, 16384];

// Both ready streams and frames need constant-time removal from the middle.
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
  ready?: Link<number>;
  request?: Link<Item>;
}

class Lane {
  readonly streams = new Map<number, Stream>();
  readonly ready = new Queue<number>();
  bytes = 0;
  count = 0;
  deficit = 0;
}

export class Mux {
  private lanes = Array.from({ length: 6 }, () => new Lane());
  private cursor = 0;
  readonly credit = new Credit((lane, id) => this.refresh(lane, id));

  // Revisit just the changed stream on a debit, WINDOW_UPDATE or head change.
  private refresh(lane: number, id: number) {
    const queue = this.lanes[lane]!;
    const stream = queue.streams.get(id);
    if (!stream) return;
    const item = stream.items.first?.value;
    if (item && this.credit.streamAllows(lane, id, item.bytes.length)) {
      stream.ready ??= queue.ready.append(id);
    } else if (stream.ready) {
      queue.ready.remove(stream.ready);
      stream.ready = undefined;
    }
    if (!item) queue.streams.delete(id);
  }

  push(frame: Pwf3Frame, queued: number, required = 0n) {
    const bytes = unwrap(Pwf3Codec.encode(frame));
    const { lane, streamId } = frame;
    const queue = this.lanes[lane]!;
    if (queue.bytes + bytes.length > connectionLimit || queue.count >= 4096) throw flow;
    const item = { frame: unwrap(Pwf3Codec.decode(bytes)), bytes, queued, required };
    const stream: Stream = queue.streams.get(streamId) ?? { items: new Queue<Item>() };
    const request = lane === 2 && frame.frameType === 1;
    if (request && stream.request) throw protocol;
    queue.streams.set(streamId, stream);
    const link = stream.items.append(item);
    if (request) stream.request = link;
    queue.count++;
    queue.bytes += bytes.length;
    this.refresh(lane, streamId);
  }

  private remove(stream: Stream, link: Link<Item>) {
    const { lane, streamId } = link.value.frame;
    const queue = this.lanes[lane]!;
    stream.items.remove(link);
    if (stream.request === link) stream.request = undefined;
    queue.count--;
    queue.bytes -= link.value.bytes.length;
    this.refresh(lane, streamId);
    return link.value;
  }

  cancelQueued(streamId: number) {
    const stream = this.lanes[2]!.streams.get(streamId);
    if (!stream?.request) return false;
    this.remove(stream, stream.request);
    return true;
  }

  discardRevoked(lost: bigint) {
    for (const lane of order) {
      for (const stream of this.lanes[lane]!.streams.values()) {
        for (let link = stream.items.first; link; link = link.next) {
          if (link.value.required & lost) this.remove(stream, link);
        }
      }
    }
  }

  take() {
    const control = this.lanes[1]!.streams.get(0);
    if (control) return this.remove(control, control.items.first!);
    // At most 17 rounds to pay for a maximum-size frame with the smallest quantum.
    let idle = 0;
    while (idle < order.length) {
      const lane = order[this.cursor]!;
      const queue = this.lanes[lane]!;
      const id = queue.ready.first?.value;
      const stream = id === undefined ? undefined : queue.streams.get(id);
      const link = stream?.items.first;
      if (stream && link && this.credit.allows(lane, link.value.frame.streamId, link.value.bytes.length)) {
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
