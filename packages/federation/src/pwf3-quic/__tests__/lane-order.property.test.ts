import fc from "fast-check";
import { expect, it } from "vitest";
import { decodePrefix, LaneReceiver, LaneSender, type Requirement } from "../lane-order";

interface Sent {
  index: number;
  lane: number;
  frameType: number;
  method?: string;
  required: Requirement[];
}

const kinds = [
  { lane: 1, frameType: 11 }, { lane: 1, frameType: 10 }, { lane: 1, frameType: 6 }, { lane: 1, frameType: 3 },
  { lane: 1, frameType: 8 }, { lane: 2, frameType: 1, method: "federation.envelope" },
  { lane: 2, frameType: 1, method: "thread.describe" }, { lane: 2, frameType: 2 }, { lane: 3, frameType: 1 },
  { lane: 4, frameType: 1 }, { lane: 5, frameType: 2 },
] as const;

// Stated independently of the implementation, one named rule per line.
function mustFollow(later: Sent, earlier: Sent) {
  const liveness = earlier.lane === 1 && [3, 4, 6].includes(earlier.frameType);
  if (later.lane === earlier.lane) return true;
  if (later.lane === 1) return later.frameType === 10;
  if (earlier.lane === 1) return !liveness;
  if (earlier.lane === 2) return true;
  return later.method === "federation.envelope" && earlier.lane !== 5;
}

function encode(frames: readonly (typeof kinds)[number][]) {
  const sender = new LaneSender();
  return frames.map((frame, index): Sent => ({
    index, ...frame, required: decodePrefix(frame.lane, sender.prefix(frame, "method" in frame ? frame.method : undefined)),
  }));
}

// `pick` chooses the lane whose next bytes arrive. A stalled lane never does.
function receive(sent: Sent[], pick: (open: number[]) => number, stalled?: number) {
  const lanes = new Map([1, 2, 3, 4, 5].map(lane => [lane, sent.filter(frame => frame.lane === lane)]));
  const arrived = new Map<number, Sent[]>([1, 2, 3, 4, 5].map(lane => [lane, []]));
  const receiver = new LaneReceiver();
  const delivered: Sent[] = [];
  for (;;) {
    const open = [...lanes].filter(([lane, queue]) => lane !== stalled && queue.length).map(([lane]) => lane);
    if (!open.length) break;
    const lane = pick(open);
    arrived.get(lane)!.push(lanes.get(lane)!.shift()!);
    for (let progress = true; progress;) {
      progress = false;
      for (const queue of arrived.values()) {
        if (!queue[0] || !receiver.ready(queue[0].required)) continue;
        const frame = queue.shift()!;
        receiver.deliver(frame);
        delivered.push(frame);
        progress = true;
      }
    }
  }
  return delivered;
}

const traffic = fc.array(fc.constantFrom(...kinds), { maxLength: 40 });

it("keeps every order a handler relies on for any arrival order, and delivers everything", () => {
  fc.assert(fc.property(traffic, fc.infiniteStream(fc.nat()), (frames, choices) => {
    const sent = encode(frames);
    const delivered = receive(sent, open => open[choices.next().value % open.length]!);
    expect(delivered).toHaveLength(sent.length);
    const position = new Map(delivered.map((frame, at) => [frame.index, at]));
    for (const later of sent) {
      for (const earlier of sent.slice(0, later.index)) {
        if (mustFollow(later, earlier)) expect(position.get(earlier.index)!).toBeLessThan(position.get(later.index)!);
      }
    }
  }), { numRuns: 100 });
});

it("delivers every other lane while bulk data is lost, up to the next grant change", () => {
  fc.assert(fc.property(traffic, fc.infiniteStream(fc.nat()), (frames, choices) => {
    const sent = encode(frames);
    const delivered = new Set(receive(sent, open => open[choices.next().value % open.length]!, 5).map(frame => frame.index));
    const bulk = sent.findIndex(frame => frame.lane === 5);
    const barrier = sent.findIndex((frame, index) => frame.lane === 1 && frame.frameType === 10 && bulk >= 0 && index > bulk);
    for (const frame of sent.slice(0, barrier < 0 ? undefined : barrier)) {
      if (frame.lane !== 5) expect(delivered.has(frame.index)).toBe(true);
    }
  }), { numRuns: 100 });
});

it("rejects a prefix that waits on its own lane or names an unknown one", () => {
  expect(() => decodePrefix(3, Buffer.from([4, 0, 0, 0, 0, 0, 1]))).toThrow();
  expect(() => decodePrefix(3, Buffer.from([32]))).toThrow();
  expect(() => decodePrefix(3, Buffer.from([1, 0]))).toThrow();
});

it("adds one byte to a steady stream", () => {
  const sender = new LaneSender();
  sender.prefix({ lane: 1, frameType: 11 });
  expect(sender.prefix({ lane: 4, frameType: 1 })).toHaveLength(7);
  sender.prefix({ lane: 1, frameType: 6 });
  expect(sender.prefix({ lane: 4, frameType: 1 })).toHaveLength(1);
});
