import fc from "fast-check";
import { expect, it } from "vitest";
import { RelayPace, RelaySilence } from "../shared-relay";

// The service's rule, from docs/CONNECT.md in PwrApps: one bucket for both
// directions, filled at `rate`. It holds two seconds' worth and never less than
// two frames, so a full frame from each side fits at once. The service reads a
// clock of whole milliseconds. A frame that does not fit ends the session.
const frameLimit = 131072;
// 65,535 bytes of a frame with the record's counter and tag.
const record = 65559;
type Send = { side: number; size: number; gap: number; late: number; unpaced?: boolean };

/** Which frame the service refuses, or -1. `least` is the smallest burst it holds. */
function refused(rate: number, sends: readonly Send[], least = 2 * frameLimit) {
  let clock = 0;
  const sides = [0, 1].map(() => ({ free: 0, arrived: 0, pace: new RelayPace(rate, () => clock) }));
  const frames: { at: number; size: number }[] = [];
  for (const { side, size, gap, late, unpaced } of sends) {
    const sender = sides[side]!;
    // A side sends one frame at a time and may pause between them.
    clock = sender.free + gap;
    sender.free = clock + (unpaced ? 0 : sender.pace.take(size));
    // The network delays frames but keeps each side's order.
    sender.arrived = Math.max(sender.arrived, sender.free + late);
    frames.push({ at: Math.floor(sender.arrived), size });
  }
  frames.sort((a, b) => a.at - b.at);
  const capacity = Math.max(rate * 2, least);
  let tokens = capacity;
  let last = 0;
  for (const [index, { at, size }] of frames.entries()) {
    tokens = Math.min(capacity, tokens + (at - last) / 1000 * rate);
    last = at;
    if (tokens < size) return index;
    tokens -= size;
  }
  return -1;
}

/** All that one side may send within `bunch` ms of a full share, held up so that it arrives together. */
function bunched(rate: number, side: number, bunch: number) {
  const sends: Send[] = [];
  const leaves = (size: number) => {
    let clock = 0;
    const pace = new RelayPace(rate, () => clock);
    for (const sent of [...sends.map(send => send.size), size]) clock += pace.take(sent);
    return clock;
  };
  for (;;) {
    let size = 0;
    for (let step = 65536; step >= 1; step /= 2) if (size + step <= record && leaves(size + step) <= bunch) size += step;
    if (!size) break;
    sends.push({ side, size, gap: 0, late: bunch - leaves(size) });
  }
  // Its two-byte close notice is not paced.
  return [...sends, { side, size: 2, gap: 0, late: 0, unpaced: true }];
}

// Both ended sessions when the service held one frame at a low rate. PwrApps
// then raised the least burst to two frames. A full record from each side is
// 131,118 bytes, and neither side can cut a record: the receiver takes only
// whole 65,535-byte pieces before the last.
it.each<[string, number, Send[], number]>([
  ["two sides bunched by 91 and 96 ms at 64,000 bytes a second, one byte over", 64000, [
    { side: 0, size: 43473, gap: 230, late: 91 }, { side: 1, size: 4225, gap: 225, late: 96 },
    { side: 0, size: 20593, gap: 0, late: 0 }, { side: 1, size: 62781, gap: 0, late: 0 }, { side: 0, size: 1, gap: 0, late: 0 },
  ], 4],
  ["a full record from each side at once on a new session, 46 bytes over", 64000, [
    { side: 0, size: record, gap: 0, late: 0 }, { side: 1, size: record, gap: 0, late: 0 },
  ], 1],
])("fits %s", (_name, rate, sends, over) => {
  expect(refused(rate, sends, frameLimit)).toBe(over);
  expect(refused(rate, sends)).toBe(-1);
  // The default rate never refused them.
  expect(refused(4_000_000, sends, frameLimit)).toBe(-1);
});

// One frame of burst was too little below 65,561 bytes a second, and below
// 72,044 with 200 ms of bunching. A side's burst grows past one record at 87,413.
it.each([1, 64000, 65560, 65561, 72043, 72044, 87412, 87413, 131072, 4_000_000, 8_000_000])(
  "fits all that both sides may send at once at %i bytes a second, bunched by up to 200 ms", rate => {
    for (const bunch of [0, 1, 100, 200]) expect(refused(rate, [...bunched(rate, 0, bunch), ...bunched(rate, 1, bunch)])).toBe(-1);
    // One frame of burst refused it below those rates, so the search above reaches the worst case.
    const one = (bunch: number) => refused(rate, [...bunched(rate, 0, bunch), ...bunched(rate, 1, bunch)], frameLimit) >= 0;
    expect([one(0), one(200)]).toEqual([rate < 65561, rate < 72044]);
  });

it("two sides sending as fast as they may never exhaust the bucket they share", () => {
  const delay = fc.oneof(fc.constantFrom(0, 200), fc.integer({ min: 0, max: 200 }));
  fc.assert(fc.property(
    fc.oneof(fc.constantFrom(1, 64000, 65560, 72043, 87412, 131072), fc.integer({ min: 1, max: 8_000_000 })),
    // A frame goes out as records of 65,535 bytes and a shorter last one, each with 24 more.
    fc.array(fc.record({
      side: fc.constantFrom(0, 1), bytes: fc.oneof(fc.integer({ min: 1, max: 200_000 }), fc.constantFrom(1, 65535, 65536, 131070)),
      gap: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 400 })), late: fc.tuple(delay, delay, delay, delay),
    }), { minLength: 1, maxLength: 80, size: "max" }),
    fc.tuple(fc.boolean(), fc.boolean()),
    (rate, written, closes) => {
      const sends: Send[] = [];
      for (const { side, bytes, gap, late } of written) {
        for (let offset = 0; offset < bytes; offset += 65535) {
          sends.push({ side, size: Math.min(65535, bytes - offset) + 24, gap: offset ? 0 : gap, late: late[offset / 65535]! });
        }
      }
      closes.forEach((closed, side) => {
        if (closed) sends.push({ side, size: 2, gap: 0, late: 0, unpaced: true });
      });
      expect(refused(rate, sends)).toBe(-1);
    },
  ), { numRuns: 100 });
});

// The promise: a revocation can always arrive. The link must end at the first
// check where the service had a whole interval to answer and did not. It must
// never end while answers arrive, or if the socket was paused in that interval.
it("ends the link at the first check that follows a whole silent interval", () => {
  const event = fc.constantFrom("answer", "pause", "resume", "check", "check", "check");
  fc.assert(fc.property(fc.array(event, { minLength: 1, maxLength: 40, size: "max" }), events => {
    const silence = new RelaySilence();
    let paused = false;
    // Before the first check no ping was sent, so nothing was owed yet.
    let excused = true;
    for (const next of events) {
      if (next === "answer" && !paused) {
        silence.hear();
        excused = true;
      } else if (next === "pause") {
        paused = excused = true;
      } else if (next === "resume" && paused) {
        paused = false;
        silence.hear();
      } else if (next === "check") {
        const ended = silence.check(paused);
        expect(ended).toBe(!excused);
        if (ended) return;
        excused = paused;
      }
    }
  }), { numRuns: 100 });
});
