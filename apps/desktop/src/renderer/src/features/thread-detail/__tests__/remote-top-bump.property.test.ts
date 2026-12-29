import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  INITIAL_REMOTE_TOP_BUMP_STATE,
  REMOTE_TOP_BUMP_ARM_WINDOW_MS,
  REMOTE_TOP_BUMP_EDGE_PX,
  REMOTE_TOP_BUMP_FIRST_MIN_DELTA_PX,
  REMOTE_TOP_BUMP_GESTURE_GAP_MS,
  REMOTE_TOP_BUMP_SECOND_MIN_DELTA_PX,
  stepRemoteTopBumpWheel,
} from "../remote-top-bump";

describe("remote top-edge scroll-bump state machine", () => {
  it("never triggers a load during a single continuous upward flick or momentum tail", () => {
    fc.assert(fc.property(
      fc.array(
        fc.record({
          deltaY: fc.integer({ min: -200, max: -1 }),
          gapMs: fc.integer({ min: 0, max: REMOTE_TOP_BUMP_GESTURE_GAP_MS - 1 }),
        }),
        { minLength: 1, maxLength: 60 },
      ),
      (events) => {
        let state = INITIAL_REMOTE_TOP_BUMP_STATE;
        let now = 1_000;
        let totalUp = 0;
        for (const event of events) {
          now += event.gapMs;
          totalUp += -event.deltaY;
          const result = stepRemoteTopBumpWheel(state, {
            deltaY: event.deltaY,
            scrollTop: 0,
            canLoadOlder: true,
            now,
          });
          expect(result.triggerLoadOlder).toBe(false);
          expect(result.armed).toBe(totalUp >= REMOTE_TOP_BUMP_FIRST_MIN_DELTA_PX);
          state = result.state;
        }
      },
    ));
  });

  it("triggers exactly once on two distinct upward bumps at the top edge and resets afterward", () => {
    fc.assert(fc.property(
      fc.integer({ min: REMOTE_TOP_BUMP_FIRST_MIN_DELTA_PX, max: 200 }),
      fc.integer({ min: REMOTE_TOP_BUMP_GESTURE_GAP_MS, max: REMOTE_TOP_BUMP_ARM_WINDOW_MS }),
      fc.integer({ min: REMOTE_TOP_BUMP_SECOND_MIN_DELTA_PX, max: 200 }),
      fc.integer({ min: 0, max: REMOTE_TOP_BUMP_EDGE_PX }),
      (firstDelta, pauseMs, secondDelta, scrollTop) => {
        const first = stepRemoteTopBumpWheel(INITIAL_REMOTE_TOP_BUMP_STATE, {
          deltaY: -firstDelta,
          scrollTop,
          canLoadOlder: true,
          now: 1_000,
        });
        expect(first.armed).toBe(true);
        expect(first.triggerLoadOlder).toBe(false);

        const second = stepRemoteTopBumpWheel(first.state, {
          deltaY: -secondDelta,
          scrollTop,
          canLoadOlder: true,
          now: 1_000 + pauseMs,
        });
        expect(second.triggerLoadOlder).toBe(true);
        expect(second.armed).toBe(false);
        expect(second.state).toEqual(INITIAL_REMOTE_TOP_BUMP_STATE);

        // Immediately continuing to scroll after triggering does not cascade another load.
        const followUp = stepRemoteTopBumpWheel(second.state, {
          deltaY: -secondDelta,
          scrollTop,
          canLoadOlder: true,
          now: 1_000 + pauseMs + 16,
        });
        expect(followUp.triggerLoadOlder).toBe(false);
      },
    ));
  });

  it("cancels an armed bump when scrolling down, moving away from top, nested-scrolling, or timing out", () => {
    fc.assert(fc.property(
      fc.constantFrom("down", "away", "nested", "timeout", "disabled"),
      fc.integer({ min: REMOTE_TOP_BUMP_FIRST_MIN_DELTA_PX, max: 120 }),
      (cancelKind, firstDelta) => {
        const armed = stepRemoteTopBumpWheel(INITIAL_REMOTE_TOP_BUMP_STATE, {
          deltaY: -firstDelta,
          scrollTop: 0,
          canLoadOlder: true,
          now: 1_000,
        });
        expect(armed.armed).toBe(true);

        const afterCancel = stepRemoteTopBumpWheel(armed.state, {
          deltaY: cancelKind === "down" ? 12 : -40,
          scrollTop: cancelKind === "away" ? REMOTE_TOP_BUMP_EDGE_PX + 10 : 0,
          nestedCanScrollUp: cancelKind === "nested",
          canLoadOlder: cancelKind !== "disabled",
          now: cancelKind === "timeout"
            ? 1_000 + REMOTE_TOP_BUMP_ARM_WINDOW_MS + 1
            : 1_000 + REMOTE_TOP_BUMP_GESTURE_GAP_MS,
        });

        expect(afterCancel.triggerLoadOlder).toBe(false);
        if (cancelKind === "timeout") {
          // A fresh upward bump after expiry arms cleanly instead of firing immediately.
          expect(afterCancel.armed).toBe(true);
        } else {
          expect(afterCancel.armed).toBe(false);
          expect(afterCancel.state).toEqual(INITIAL_REMOTE_TOP_BUMP_STATE);
        }
      },
    ));
  });

  it("confirms a second bump whose initial trackpad event is below the threshold", () => {
    const first = stepRemoteTopBumpWheel(INITIAL_REMOTE_TOP_BUMP_STATE, {
      deltaY: -24,
      scrollTop: 0,
      canLoadOlder: true,
      now: 1_000,
    });
    expect(first.armed).toBe(true);

    const softStart = stepRemoteTopBumpWheel(first.state, {
      deltaY: -2,
      scrollTop: 0,
      canLoadOlder: true,
      now: 1_250,
    });
    expect(softStart.armed).toBe(true);
    expect(softStart.triggerLoadOlder).toBe(false);

    const followThrough = stepRemoteTopBumpWheel(softStart.state, {
      deltaY: -3,
      scrollTop: 0,
      canLoadOlder: true,
      now: 1_266,
    });
    expect(followThrough.triggerLoadOlder).toBe(true);
    expect(followThrough.armed).toBe(false);
  });
});
