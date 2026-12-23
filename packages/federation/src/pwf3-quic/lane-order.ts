import { Pwf3FrameType } from "@pwragent/shared/contracts/pwf3";
import { protocol } from "../pwf3-transport/mux";

const { Control } = Pwf3FrameType;
const counterBytes = 6;
export const maxPrefixBytes = 1 + 5 * counterBytes;

export interface OrderedFrame {
  lane: number;
  frameType: number;
}

// Credit and liveness frames carry no application order. Counting them would
// let one lost WINDOW_UPDATE hold up every other lane.
function counted({ lane, frameType }: OrderedFrame) {
  return lane !== 1 || (frameType !== Control.WINDOW_UPDATE && frameType !== Control.PING && frameType !== Control.PONG);
}

/**
 * Lanes a frame must follow. Session was written for one ordered byte stream,
 * so each entry preserves an order that its handlers rely on:
 * - SESSION_ROLE comes before everything, and lanes 3 to 5 follow the RPC that
 *   set up their stream or subscription.
 * - An embedded legacy message can end a terminal or depend on an event, so it
 *   follows lanes 3 and 4. Native calls never wait for them.
 * - A grant change follows every frame sent under the previous grant.
 * Nothing else waits for bulk data. Its receiver commits on its own barrier.
 */
function follows(frame: OrderedFrame, method?: string): readonly number[] {
  switch (frame.lane) {
    case 1:
      return frame.frameType === Control.GRANT_RENEW || frame.frameType === Control.CLOSE ? [2, 3, 4, 5] : [];
    case 2:
      return method === "federation.envelope" ? [1, 3, 4] : [1];
    default:
      return [1, 2];
  }
}

/** Prefix each frame with the counts of the frames it must follow. */
export class LaneSender {
  private readonly sent = [0, 0, 0, 0, 0, 0];
  private readonly named = this.sent.map(() => [0, 0, 0, 0, 0, 0]);

  prefix(frame: OrderedFrame, method?: string) {
    const named = this.named[frame.lane]!;
    // The lane is itself ordered. Name only what changed since its last frame.
    const changed = follows(frame, method).filter(lane => this.sent[lane] !== named[lane]);
    const prefix = Buffer.alloc(1 + changed.length * counterBytes);
    for (const [index, lane] of changed.entries()) {
      const count = this.sent[lane]!;
      prefix[0]! |= 1 << (lane - 1);
      prefix.writeUIntBE(count, 1 + index * counterBytes, counterBytes);
      named[lane] = count;
    }
    if (counted(frame)) this.sent[frame.lane]!++;
    return prefix;
  }
}

export type Requirement = readonly [lane: number, count: number];

export function prefixBytes(mask: number) {
  if (mask & ~31) throw protocol;
  let lanes = 0;
  for (let lane = 1; lane <= 5; lane++) lanes += (mask >> (lane - 1)) & 1;
  return 1 + lanes * counterBytes;
}

export function decodePrefix(own: number, bytes: Buffer): Requirement[] {
  const mask = bytes[0]!;
  if (mask & (1 << (own - 1)) || bytes.length !== prefixBytes(mask)) throw protocol;
  const required: Requirement[] = [];
  let offset = 1;
  for (let lane = 1; lane <= 5; lane++) {
    if (!(mask & (1 << (lane - 1)))) continue;
    required.push([lane, bytes.readUIntBE(offset, counterBytes)]);
    offset += counterBytes;
  }
  return required;
}

/** Holds a lane's first frame until the frames it follows have been delivered. */
export class LaneReceiver {
  private readonly delivered = [0, 0, 0, 0, 0, 0];

  ready(required: readonly Requirement[]) {
    return required.every(([lane, count]) => this.delivered[lane]! >= count);
  }

  deliver(frame: OrderedFrame) {
    if (counted(frame)) this.delivered[frame.lane]!++;
  }
}
