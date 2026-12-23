import fc from "fast-check";
import { expect, it } from "vitest";
import { RelayPace, RelaySilence } from "../shared-relay";

// The service's rule: one bucket for both directions, filled at `rate`, with a
// burst of two seconds. A frame that does not fit ends the session.
it("two sides sending as fast as they may never exhaust the bucket they share", () => {
  fc.assert(fc.property(
    fc.integer({ min: 64000, max: 8_000_000 }),
    fc.array(fc.record({
      side: fc.constantFrom(0, 1), size: fc.integer({ min: 1, max: 65559 }),
      gap: fc.integer({ min: 0, max: 400 }), late: fc.integer({ min: 0, max: 200 }),
    }), { minLength: 1, maxLength: 300 }),
    (rate, sends) => {
      let clock = 0;
      const sides = [0, 1].map(() => ({ free: 0, arrived: 0, pace: new RelayPace(rate, () => clock) }));
      const frames: { at: number; size: number }[] = [];
      for (const { side, size, gap, late } of sends) {
        const sender = sides[side]!;
        // A side sends one frame at a time and may pause between them.
        clock = sender.free + gap;
        sender.free = clock + sender.pace.take(size);
        // The network delays frames but keeps each side's order.
        sender.arrived = Math.max(sender.arrived, sender.free + late);
        frames.push({ at: sender.arrived, size });
      }
      frames.sort((a, b) => a.at - b.at);
      const capacity = Math.max(rate * 2, 131072);
      let tokens = capacity;
      let last = 0;
      for (const { at, size } of frames) {
        tokens = Math.min(capacity, tokens + (at - last) / 1000 * rate);
        last = at;
        expect(tokens).toBeGreaterThanOrEqual(size);
        tokens -= size;
      }
    },
  ), { numRuns: 100 });
});

// The promise: a revocation can always arrive. The link must end at the first
// check where the service had a whole interval to answer and did not. It must
// never end while answers arrive, or while the socket could not be read.
it("ends the link at the first check that follows a whole silent interval", () => {
  fc.assert(fc.property(
    // One entry per check: what happened since the one before it.
    fc.array(fc.record({ answers: fc.integer({ min: 0, max: 2 }), paused: fc.boolean() }), { minLength: 1, maxLength: 30 }),
    intervals => {
      const silence = new RelaySilence();
      const ended = intervals.findIndex(({ answers, paused }) => {
        for (let count = 0; count < answers; count++) silence.hear();
        return silence.check(paused);
      });
      // Before the first check no ping was sent, so nothing was owed yet.
      const expected = intervals.findIndex(({ answers, paused }, at) =>
        at > 0 && !answers && !paused && !intervals[at - 1]!.paused);
      expect(ended).toBe(expected);
    },
  ), { numRuns: 100 });
});
