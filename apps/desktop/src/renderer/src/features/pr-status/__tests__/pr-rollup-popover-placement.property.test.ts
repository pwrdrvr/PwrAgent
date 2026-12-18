import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  placeRollupPopover,
  placeRollupPopoverBeside,
  POPOVER_GAP,
  POPOVER_MAX_HEIGHT,
  VIEWPORT_MARGIN,
} from "../pr-rollup-popover-placement";

/*
 * The rule the rollup's PR list promises:
 *
 *   The list never covers the chip that opened it, and stays inside the
 *   window. When it is taller than the room on either side of the chip, it
 *   takes the larger side and scrolls. It opens below whenever it fits there.
 *
 * Before, a list that fit neither side was clamped to the top margin, which
 * slid it down over the chip in a short window.
 */
const scene = fc
  .record({
    viewportWidth: fc.integer({ min: 360, max: 2000 }),
    viewportHeight: fc.integer({ min: 120, max: 1400 }),
    chipY: fc.double({ min: 0, max: 1, noNaN: true }),
    chipHeight: fc.integer({ min: 16, max: 32 }),
    chipRight: fc.integer({ min: 40, max: 2000 }),
    contentHeight: fc.integer({ min: 40, max: 900 }),
  })
  .filter((s) =>
    s.chipRight <= s.viewportWidth
    && s.chipHeight + 2 * (VIEWPORT_MARGIN + POPOVER_GAP) < s.viewportHeight)
  .map((s) => {
    const room = s.viewportHeight - 2 * VIEWPORT_MARGIN - s.chipHeight;
    const top = Math.round(VIEWPORT_MARGIN + s.chipY * room);
    return {
      chip: { top, bottom: top + s.chipHeight, right: s.chipRight },
      width: 340,
      contentHeight: s.contentHeight,
      viewport: { width: s.viewportWidth, height: s.viewportHeight },
    };
  });

describe("placeRollupPopover", () => {
  it("never covers its chip and stays inside the window", () => {
    fc.assert(
      fc.property(scene, (s) => {
        const { top, maxHeight } = placeRollupPopover(s);
        const bottom = top + Math.min(s.contentHeight, 320, maxHeight);
        const clearsChip = bottom <= s.chip.top || top >= s.chip.bottom;
        expect(clearsChip).toBe(true);
        expect(top).toBeGreaterThanOrEqual(VIEWPORT_MARGIN);
        expect(bottom).toBeLessThanOrEqual(s.viewport.height - VIEWPORT_MARGIN);
      }),
    );
  });

  it("scrolls below a chip at the top of a short window instead of covering it", () => {
    // The counterexample the no-cover property shrank to on the old code,
    // which clamped the list to the top margin, over the chip.
    expect(placeRollupPopover({
      chip: { top: 8, bottom: 24, right: 40 },
      width: 340,
      contentHeight: 83,
      viewport: { width: 360, height: 120 },
    })).toMatchObject({ top: 24 + POPOVER_GAP, maxHeight: 82 });
  });

  it("opens below whenever the whole list fits there", () => {
    fc.assert(
      fc.property(scene, (s) => {
        const wanted = Math.min(s.contentHeight, 320);
        const below = s.chip.bottom + POPOVER_GAP;
        if (below + wanted <= s.viewport.height - VIEWPORT_MARGIN) {
          expect(placeRollupPopover(s).top).toBe(below);
        }
      }),
    );
  });
});

/*
 * In the sidebar the list opens where the sidebar's cards do:
 *
 *   It covers none of the sidebar region (so no row, and not its chip), it
 *   stays inside the window below any title bar, it is level with its chip
 *   whenever the list fits there, and it gives up (for the chip-anchored
 *   placement) only when neither side of the region has room.
 */
const besideScene = fc
  .record({
    viewportWidth: fc.integer({ min: 360, max: 2400 }),
    viewportHeight: fc.integer({ min: 160, max: 1400 }),
    titleBar: fc.constantFrom(0, 32),
    regionLeft: fc.integer({ min: 0, max: 400 }),
    regionWidth: fc.integer({ min: 120, max: 900 }),
    chipY: fc.double({ min: 0, max: 1, noNaN: true }),
    contentHeight: fc.integer({ min: 40, max: 900 }),
  })
  .map((s) => {
    const top = s.titleBar + Math.round(s.chipY * (s.viewportHeight - s.titleBar - 20));
    return {
      region: { left: s.regionLeft, right: s.regionLeft + s.regionWidth },
      chip: { top },
      width: 340,
      contentHeight: s.contentHeight,
      gap: 10,
      viewport: { top: s.titleBar, width: s.viewportWidth, height: s.viewportHeight },
    };
  });

describe("placeRollupPopoverBeside", () => {
  it("keeps the left-side fallback inside the window", () => {
    // Found by the property below: a region reaching past the window's right
    // edge passed the left side's left-edge check and ran off the right.
    expect(placeRollupPopoverBeside({
      region: { left: 363, right: 483 },
      chip: { top: 0 },
      width: 340,
      contentHeight: 40,
      gap: 10,
      viewport: { top: 0, width: 360, height: 160 },
    })).toBeUndefined();
  });

  it("clears the sidebar, stays inside the window, and sits level with its chip when it fits", () => {
    fc.assert(
      fc.property(besideScene, (s) => {
        const placed = placeRollupPopoverBeside(s);
        const fits = (left: number): boolean =>
          left >= VIEWPORT_MARGIN && left + s.width <= s.viewport.width - VIEWPORT_MARGIN;
        const fitsRight = fits(s.region.right + s.gap);
        const fitsLeft = fits(s.region.left - s.gap - s.width);
        if (!placed) {
          expect(fitsRight || fitsLeft).toBe(false);
          return;
        }
        const { top, left, maxHeight } = placed;
        const height = Math.min(s.contentHeight, maxHeight);
        expect(left + s.width <= s.region.left || left >= s.region.right).toBe(true);
        // Right of the sidebar whenever it fits there, as the other cards open.
        if (fitsRight) expect(left).toBe(s.region.right + s.gap);
        expect(left).toBeGreaterThanOrEqual(VIEWPORT_MARGIN);
        expect(left + s.width).toBeLessThanOrEqual(s.viewport.width - VIEWPORT_MARGIN);
        expect(top).toBeGreaterThanOrEqual(s.viewport.top + VIEWPORT_MARGIN);
        expect(top + height).toBeLessThanOrEqual(s.viewport.height - VIEWPORT_MARGIN);
        expect(maxHeight).toBeLessThanOrEqual(POPOVER_MAX_HEIGHT);
        if (s.chip.top >= s.viewport.top + VIEWPORT_MARGIN
          && s.chip.top + height <= s.viewport.height - VIEWPORT_MARGIN) {
          expect(top).toBe(s.chip.top);
        }
      }),
    );
  });
});
