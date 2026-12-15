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

  allows(lane: number, stream: number, bytes: number) {
    return this.total + bytes <= connectionLimit
      && (this.lanes.get(lane) ?? 0) + bytes <= connectionLimit
      && (this.streams.get(lane + "/" + stream) ?? 0) + bytes <= streamLimit;
  }

  change(lane: number, stream: number, bytes: number) {
    const key = lane + "/" + stream;
    const next = (this.streams.get(key) ?? 0) + bytes;
    if (!Number.isSafeInteger(bytes) || !bytes || next < 0 || !this.allows(lane, stream, bytes)) throw flow;
    this.total += bytes;
    this.lanes.set(lane, (this.lanes.get(lane) ?? 0) + bytes);
    if (next) this.streams.set(key, next);
    else this.streams.delete(key);
  }
}

interface Item {
  frame: Pwf3Frame;
  bytes: Buffer;
  queued: number;
}

const order = [2, 4, 3, 5];
const quantum = [0, 0, 65536, 32768, 65536, 16384];

export class Mux {
  private queues = Array.from({ length: 6 }, () => [] as Item[]);
  private sizes = Array<number>(6).fill(0);
  private deficit = Array<number>(6).fill(0);
  private cursor = 0;
  readonly credit = new Credit();

  push(frame: Pwf3Frame, queued: number) {
    const bytes = unwrap(Pwf3Codec.encode(frame));
    const lane = frame.lane;
    if (this.sizes[lane]! + bytes.length > connectionLimit || this.queues[lane]!.length >= 4096) throw flow;
    this.sizes[lane] += bytes.length;
    this.queues[lane]!.push({ frame: unwrap(Pwf3Codec.decode(bytes)), bytes, queued });
  }

  cancelQueued(streamId: number) {
    const rpc = this.queues[2]!;
    const index = rpc.findIndex(({ frame }) => frame.streamId === streamId && frame.frameType === 1);
    if (index < 0) return false;
    this.sizes[2] -= rpc.splice(index, 1)[0]!.bytes.length;
    return true;
  }

  discardData() {
    for (const lane of order) {
      this.queues[lane] = [];
      this.sizes[lane] = 0;
    }
  }

  take() {
    const control = this.queues[1]!.shift();
    if (control) {
      this.sizes[1] -= control.bytes.length;
      return control;
    }
    // At most 17 rounds to pay for a maximum-size frame with the smallest quantum.
    for (let i = 0; i < 18 * order.length; i++) {
      const lane = order[this.cursor]!;
      const queue = this.queues[lane]!;
      const item = queue[0];
      if (item && this.credit.allows(lane, item.frame.streamId, item.bytes.length)) {
        if (this.deficit[lane]! >= item.bytes.length) {
          this.deficit[lane] -= item.bytes.length;
          this.sizes[lane] -= item.bytes.length;
          queue.shift();
          return item;
        }
        this.deficit[lane] += quantum[lane]!;
      } else {
        this.deficit[lane] = 0;
      }
      this.cursor = (this.cursor + 1) % order.length;
    }
    return undefined;
  }
}
