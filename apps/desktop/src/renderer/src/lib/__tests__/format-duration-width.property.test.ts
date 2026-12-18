import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatRunningDurationMs, formatStepDurationMs } from "../format-duration";

/**
 * The startup step list reserves 7ch (monospace) for a step's time, and the
 * full startup timing line reserves the width of "59m 59s" or "23h 59m" for
 * its elapsed clock. Both reservations hold only while every duration below a
 * day formats to at most 7 characters; a longer one would widen the centered
 * list or move where the timing line wraps as the clock ticks.
 */
describe("startup duration widths", () => {
  const underADay = fc.integer({ min: 0, max: 24 * 60 * 60_000 - 1 });

  it("formats every running and settled duration below a day in at most 7 characters", () => {
    fc.assert(fc.property(underADay, (ms) => {
      expect(formatRunningDurationMs(ms).length).toBeLessThanOrEqual(7);
      expect(formatStepDurationMs(ms).length).toBeLessThanOrEqual(7);
    }), { numRuns: 100 });
  });

  it("keeps the boundaries where the format changes within the reserved width", () => {
    for (const ms of [999, 1_000, 9_999, 10_000, 59_499, 59_500, 3_599_999, 3_600_000, 86_399_999]) {
      expect(`${ms}: ${formatRunningDurationMs(ms)}`.length - `${ms}: `.length).toBeLessThanOrEqual(7);
      expect(`${ms}: ${formatStepDurationMs(ms)}`.length - `${ms}: `.length).toBeLessThanOrEqual(7);
    }
  });
});
