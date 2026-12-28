import { Duplex } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";
import type { LaneLink } from "../carrier";

interface Chunk {
  to: Duplex;
  bytes: Buffer | null;
}

/**
 * Two ends of a QUIC connection as the lanes see it: each stream is ordered
 * and reliable, but a lost packet delays only its own stream.
 */
export class LaneNetwork {
  private readonly queues: Chunk[][] = [];
  private readonly stalled = new Set<number>();
  readonly traffic = { writes: 0, bytes: 0 };
  readonly ends: [LaneLink, LaneLink];

  constructor(exporters: [Buffer, Buffer], private readonly pick: (bound: number) => number) {
    const { traffic } = this;
    const streams: [Duplex[], Duplex[]] = [[], []];
    let close!: () => void;
    const closed = new Promise<void>(resolve => { close = resolve; });
    for (let lane = 1; lane <= 5; lane++) {
      const pair: Duplex[] = [];
      for (const side of [0, 1]) {
        const queue: Chunk[] = [];
        this.queues.push(queue);
        pair.push(new Duplex({
          read() {},
          write(bytes: Buffer, _, done) {
            traffic.writes++;
            traffic.bytes += bytes.length;
            // Fragment at arbitrary points. A stream has no message boundaries.
            for (let at = 0; at < bytes.length;) {
              const size = bytes.length > 4096 ? 65536 : 1 + pick(bytes.length);
              queue.push({ to: pair[1 - side]!, bytes: Buffer.from(bytes.subarray(at, at + size)) });
              at += size;
            }
            done();
          },
          final(done) {
            queue.push({ to: pair[1 - side]!, bytes: null });
            done();
          },
        }));
      }
      streams[0].push(pair[0]!);
      streams[1].push(pair[1]!);
    }
    const end = (side: 0 | 1): LaneLink => ({ streams: streams[side], exporter: exporters[side], closed, close });
    this.ends = [end(0), end(1)];
  }

  /** Withhold one lane in both directions, as an unrepaired loss would. */
  stall(lane: number) {
    this.stalled.add(lane);
  }

  restore(lane: number) {
    this.stalled.delete(lane);
  }

  /** Deliver one chunk from an arbitrary lane. False when nothing can move. */
  step() {
    const open = this.queues.filter((queue, index) => queue.length && !this.stalled.has((index >> 1) + 1));
    if (!open.length) return false;
    const { to, bytes } = open[this.pick(open.length)]!.shift()!;
    if (!to.destroyed && !to.readableEnded) to.push(bytes);
    return true;
  }

  async drain() {
    // A quiet turn can still precede a handler's reply. Require a few.
    for (let quiet = 0; quiet < 6;) {
      let moved = false;
      for (let count = 0; count < 32 && this.step(); count++) moved = true;
      quiet = moved ? 0 : quiet + 1;
      await turn();
    }
  }
}
