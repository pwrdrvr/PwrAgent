import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ResourceSharing, ResourceUsageHistory } from "@pwragent/shared/contracts/resource-checkouts";
import { usageChart } from "../resource-usage";

/**
 * The rules the 30-minute chart's bars must keep:
 *
 * - Bars are fixed and clock-aligned: the last one holds `now` (or the
 *   newest point, when a snapshot lands between clock ticks), and each
 *   covers exactly one bucket, so the chart only moves a whole bar at a time.
 * - A finished bar is the busiest single moment of its bucket — the most
 *   held plus waiting, then the most held — evaluated on the step function
 *   from the bucket's start (or `observedSince`) through the bucket's end.
 *   Held and waiting therefore never come from two different moments.
 * - The bar holding now is live while reads are still answered: it shows
 *   the value in force at now, so it moves with the data and agrees with
 *   the holder and queue beside it. An earlier, busier moment in the same
 *   bucket must not stand in for now (6 held + 48 waiting outranked the
 *   18 held + 30 waiting in force once a queued request was granted). When
 *   reads stopped inside the current bucket, nothing is known at now, so it
 *   keeps the busiest observed moment and is not live.
 * - A bar wholly before `observedSince`, or wholly from `unobservedSince`
 *   on, is unobserved and empty; a bar that straddles either draws only
 *   what was observed.
 * - The heading's peaks are each series' own maximum over every observed
 *   moment, not the maxima of the bars.
 * - The scale never cuts a bar or the capacity line.
 *
 * The oracle evaluates the step function at every instant where it can
 * change inside each bucket.
 */

const BUCKET = 1_000;
const WINDOW = 12_000;
const T0 = 1_800_000_000_000;

const history = fc.record({
  observedOffset: fc.integer({ min: -20_000, max: 15_000 }),
  steps: fc.array(
    fc.record({ gap: fc.integer({ min: 1, max: 2_500 }), held: fc.nat({ max: 6 }), waiting: fc.nat({ max: 6 }) }),
    { minLength: 1, maxLength: 40 },
  ),
  lag: fc.integer({ min: -2_000, max: 4_000 }),
  unobservedAfter: fc.option(fc.integer({ min: 0, max: 3_000 }), { nil: undefined }),
  sharing: fc.oneof(
    fc.constant<ResourceSharing>({ mode: "exclusive" }),
    fc.integer({ min: 1, max: 8 }).map<ResourceSharing>((capacity) => ({ mode: "counted", capacity, inUse: 0, unitLabel: "slots" })),
  ),
});

function valueAt(usage: ResourceUsageHistory, at: number) {
  return usage.points.filter((point) => point.at <= at).at(-1);
}

describe("usageChart", () => {
  it("draws each finished bucket's busiest observed moment and the current bucket live", () => {
    fc.assert(fc.property(history, ({ observedOffset, steps, lag, unobservedAfter, sharing }) => {
      let at = T0;
      const points = steps.map(({ gap, held, waiting }) => ({ at: (at += gap), held, waiting }));
      const observedSince = Math.min(points[0].at, T0 + observedOffset);
      const lastAt = points[points.length - 1].at;
      const usage: ResourceUsageHistory = {
        observedSince: Math.max(observedSince, T0),
        ...(unobservedAfter === undefined ? {} : { unobservedSince: lastAt + unobservedAfter }),
        points,
      };
      const clock = lastAt + lag;
      const chart = usageChart({ sharing, usage }, clock, { windowMs: WINDOW, bucketMs: BUCKET })!;
      const now = Math.max(clock, lastAt);
      const observedEnd = Math.min(now + 1, usage.unobservedSince ?? Infinity);
      const peaks = { held: 0, waiting: 0 };

      expect(chart.bars).toHaveLength(WINDOW / BUCKET);
      const last = chart.bars[chart.bars.length - 1];
      expect(last.startAt).toBeLessThanOrEqual(now);
      expect(last.endAt).toBeGreaterThan(now);
      for (const [index, bar] of chart.bars.entries()) {
        expect(bar.startAt % BUCKET).toBe(0);
        expect(bar.endAt - bar.startAt).toBe(BUCKET);
        if (index > 0) expect(bar.startAt).toBe(chart.bars[index - 1].endAt);

        const from = Math.max(bar.startAt, usage.observedSince);
        const to = Math.min(bar.endAt, observedEnd) - 1;
        expect(bar.observed).toBe(bar.endAt > usage.observedSince && bar.startAt < observedEnd);
        if (!bar.observed || from > to) {
          expect([bar.held, bar.waiting]).toEqual([0, 0]);
          continue;
        }
        const moments = [from, ...points.map((point) => point.at).filter((moment) => moment > from && moment <= to)];
        let best = { held: 0, waiting: 0 };
        let seen = false;
        for (const moment of moments) {
          const value = valueAt(usage, moment);
          if (!value) continue;
          peaks.held = Math.max(peaks.held, value.held);
          peaks.waiting = Math.max(peaks.waiting, value.waiting);
          const total = value.held + value.waiting - (best.held + best.waiting);
          if (!seen || total > 0 || (total === 0 && value.held > best.held)) best = value;
          seen = true;
        }
        const live = index === chart.bars.length - 1 && observedEnd > now && now >= usage.observedSince
          ? valueAt(usage, now)
          : undefined;
        const expected = live ?? best;
        expect({ bar: index, held: bar.held, waiting: bar.waiting, live: bar.live === true })
          .toEqual({ bar: index, held: expected.held, waiting: expected.waiting, live: live !== undefined });
        expect(chart.scaleMax).toBeGreaterThanOrEqual(bar.held + bar.waiting);
      }
      expect({ held: chart.peakHeld, waiting: chart.peakWaiting }).toEqual(peaks);
      expect(chart.scaleMax).toBeGreaterThanOrEqual(chart.capacity);
      expect(chart.capacity).toBe(sharing.mode === "counted" ? sharing.capacity : 1);
    }));
  });

  // The reported screen: a 4-slot holder ended and an 18-slot request was
  // granted inside the current bucket. The busier moment before the grant
  // (54 units) outranked the 48 in force, so "Now" read 6 held beside a
  // holder of 18 while the machine ran at 18 busy CPUs.
  it("shows the value in force now, not an earlier busier moment, on the current bar", () => {
    const sharing: ResourceSharing = { mode: "counted", capacity: 18, inUse: 18, unitLabel: "CPU slot" };
    const usage: ResourceUsageHistory = {
      observedSince: T0 - 60_000,
      points: [
        { at: T0 - 60_000, held: 6, waiting: 40 },
        { at: T0 + 1_000, held: 6, waiting: 48 },
        { at: T0 + 5_000, held: 18, waiting: 30 },
      ],
    };
    const chart = usageChart({ sharing, usage }, T0 + 10_000)!;
    const current = chart.bars[chart.bars.length - 1];
    expect({ held: current.held, waiting: current.waiting, live: current.live }).toEqual({ held: 18, waiting: 30, live: true });
    expect({ held: chart.peakHeld, waiting: chart.peakWaiting }).toEqual({ held: 18, waiting: 48 });
    // The finished bucket before it is still its busiest moment.
    const previous = chart.bars[chart.bars.length - 2];
    expect({ held: previous.held, waiting: previous.waiting, live: previous.live }).toEqual({ held: 6, waiting: 40, live: undefined });
  });

  it("draws nothing without history", () => {
    expect(usageChart({ sharing: { mode: "exclusive" } }, T0)).toBeUndefined();
    expect(usageChart({ sharing: { mode: "exclusive" }, usage: { observedSince: T0, points: [] } }, T0)).toBeUndefined();
  });
});
