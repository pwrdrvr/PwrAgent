import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LOAD_OLDER_THRESHOLD_PX, wheelRequestsOlderHistory } from "../older-history-scroll";

describe("scrolling up for earlier history", () => {
  it("accepts every upward wheel event near the top, whatever came before it", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 400 }),
      fc.integer({ min: -400, max: 400 }),
      fc.integer({ min: 0, max: LOAD_OLDER_THRESHOLD_PX }),
      (up, deltaX, scrollTop) => {
        fc.pre(Math.abs(deltaX) <= up);
        expect(wheelRequestsOlderHistory({ deltaY: -up, deltaX, ctrlKey: false, scrollTop })).toBe(true);
      },
    ));
  });

  it("ignores downward, sideways, zoom and far-away events", () => {
    const up = { deltaY: -40, deltaX: 0, ctrlKey: false, scrollTop: 0 };
    expect(wheelRequestsOlderHistory(up)).toBe(true);
    expect(wheelRequestsOlderHistory({ ...up, deltaY: 40 })).toBe(false);
    expect(wheelRequestsOlderHistory({ ...up, deltaY: 0 })).toBe(false);
    expect(wheelRequestsOlderHistory({ ...up, deltaX: 41 })).toBe(false);
    expect(wheelRequestsOlderHistory({ ...up, ctrlKey: true })).toBe(false);
    expect(wheelRequestsOlderHistory({ ...up, scrollTop: LOAD_OLDER_THRESHOLD_PX + 1 })).toBe(false);
  });
});
