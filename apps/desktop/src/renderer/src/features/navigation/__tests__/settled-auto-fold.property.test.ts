import fc from "fast-check";
import { expect, it } from "vitest";
import { stepSettledAutoFold, type SettledAutoFoldSample } from "../settled-auto-fold";

/**
 * Rule: an open Settled section folds at a sample exactly when, in every
 * sample since it was last folded, in view, engaged, or unlisted, it has been
 * listed out of view and not engaged, the first of those samples is at least
 * `delayMs` old, and the list is not scrolling. The oracle rereads the whole
 * history at each step instead of carrying a clock.
 */

const DELAY = 100;
const KEYS = ["a", "b", "c"];

interface Tick {
  dt: number;
  scrolling: boolean;
  samples: SettledAutoFoldSample[];
}

const tickArb: fc.Arbitrary<Tick> = fc.record({
  dt: fc.integer({ min: 0, max: 60 }),
  scrolling: fc.boolean(),
  samples: fc.subarray(KEYS).chain((keys) => fc.tuple(
    ...keys.map((key) => fc.record({
      key: fc.constant(key),
      inView: fc.boolean(),
      engaged: fc.boolean(),
    })),
  )).map((samples) => samples as SettledAutoFoldSample[]),
});

function oracleFolds(history: readonly { now: number; tick: Tick; folded: readonly string[] }[], index: number): string[] {
  const { now, tick } = history[index]!;
  if (tick.scrolling) return [];
  const folds: string[] = [];
  for (const sample of tick.samples) {
    if (sample.inView || sample.engaged) continue;
    // Walk back through the unbroken run of lone samples, stopping at a fold.
    let start = index;
    for (let back = index - 1; back >= 0; back -= 1) {
      const earlier = history[back]!;
      if (earlier.folded.includes(sample.key)) break;
      const seen = earlier.tick.samples.find((candidate) => candidate.key === sample.key);
      if (!seen || seen.inView || seen.engaged) break;
      start = back;
    }
    if (now - history[start]!.now >= DELAY) folds.push(sample.key);
  }
  return folds;
}

it("folds exactly the sections the history says were left alone long enough", () => {
  fc.assert(fc.property(fc.array(tickArb, { minLength: 1, maxLength: 40 }), (ticks) => {
    let aloneSince = new Map<string, number>();
    let now = 0;
    const history: { now: number; tick: Tick; folded: string[] }[] = [];
    for (const tick of ticks) {
      now += tick.dt;
      const step = stepSettledAutoFold(aloneSince, tick.samples, now, { delayMs: DELAY, scrolling: tick.scrolling });
      aloneSince = step.aloneSince;
      history.push({ now, tick, folded: step.fold });
      expect(step.fold).toEqual(oracleFolds(history, history.length - 1));
    }
  }));
});

it("never folds a section that is in view or in use", () => {
  const step = stepSettledAutoFold(new Map([["a", 0], ["b", 0]]), [
    { key: "a", inView: true, engaged: false },
    { key: "b", inView: false, engaged: true },
  ], 10_000, { delayMs: DELAY });
  expect(step.fold).toEqual([]);
  expect([...step.aloneSince.keys()]).toEqual([]);
});

it("holds a due fold while the list scrolls and folds once it stops", () => {
  const lone = [{ key: "a", inView: false, engaged: false }];
  const held = stepSettledAutoFold(new Map([["a", 0]]), lone, DELAY, { delayMs: DELAY, scrolling: true });
  expect(held.fold).toEqual([]);
  expect(stepSettledAutoFold(held.aloneSince, lone, DELAY + 1, { delayMs: DELAY }).fold).toEqual(["a"]);
});
