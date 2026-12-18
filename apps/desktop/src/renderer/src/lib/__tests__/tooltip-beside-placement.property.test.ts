import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  anchoredTooltipPosition,
  besideTooltipPosition,
  TOOLTIP_GAP,
  TOOLTIP_VIEWPORT_PADDING,
  tooltipBoundsWidth,
  tooltipHorizontalRange,
  type TooltipRect,
} from "../tooltip-placement";

/*
 * The rules a bounded tooltip promises, as the thread options menu uses it:
 *
 *   1. Beside a menu, a row's tooltip never covers the menu while any side
 *      of the menu (right, left, below, above) has room for it, and it stays
 *      in its bounds whenever it fits them. Right is the first choice, left
 *      the second.
 *   2. The width the stylesheet allows a tooltip (`.viewport-tooltip`'s
 *      max-width: min(420px, 100vw - 32px, --viewport-tooltip-bounds-width))
 *      fits the room the placement puts it in, so it never runs past its
 *      bounds or the viewport's padding, whichever placement it takes.
 *
 * The thread options tooltip broke an older form of (2): bounded by the whole
 * composer row, it ran ~1800px wide over the menu it described.
 */

/** `.viewport-tooltip`'s max-width, evaluated as the browser would. */
function cssMaxWidth(viewportWidth: number, boundsWidth: number | undefined): number {
  return Math.min(420, viewportWidth - 32, boundsWidth ?? viewportWidth);
}

type Scene = {
  viewport: { width: number; height: number };
  /** A caller's horizontal bounds, which may reach past the viewport's padding. */
  horizontalBounds: { left: number; right: number };
  /** The menu the tooltip sits beside, and the row it describes inside it. */
  anchor: TooltipRect;
  rowTop: number;
  /** The tooltip's width before the stylesheet caps it, and its height. */
  naturalWidth: number;
  height: number;
};

const scene: fc.Arbitrary<Scene> = fc
  .record({
    viewportWidth: fc.integer({ min: 320, max: 2400 }),
    viewportHeight: fc.integer({ min: 240, max: 1400 }),
    boundsLeft: fc.integer({ min: -40, max: 600 }),
    boundsWidth: fc.integer({ min: 60, max: 2400 }),
    anchorWidth: fc.integer({ min: 120, max: 420 }),
    anchorHeight: fc.integer({ min: 24, max: 360 }),
    anchorX: fc.integer({ min: 0, max: 1000 }),
    anchorY: fc.integer({ min: 0, max: 1000 }),
    rowY: fc.integer({ min: 0, max: 1000 }),
    naturalWidth: fc.integer({ min: 20, max: 2400 }),
    height: fc.integer({ min: 16, max: 400 }),
  })
  .map((r) => {
    const boundsRight = Math.min(r.viewportWidth + 40, r.boundsLeft + r.boundsWidth);
    const horizontalBounds = { left: r.boundsLeft, right: Math.max(r.boundsLeft + 60, boundsRight) };
    // The menu lies inside the bounds (it is in the composer row) when it can.
    const anchorWidth = Math.min(r.anchorWidth, horizontalBounds.right - horizontalBounds.left);
    const left = horizontalBounds.left
      + Math.round((r.anchorX / 1000) * (horizontalBounds.right - horizontalBounds.left - anchorWidth));
    const anchorHeight = Math.min(r.anchorHeight, r.viewportHeight - 2 * TOOLTIP_VIEWPORT_PADDING);
    const top = TOOLTIP_VIEWPORT_PADDING
      + Math.round((r.anchorY / 1000) * (r.viewportHeight - 2 * TOOLTIP_VIEWPORT_PADDING - anchorHeight));
    const anchor = { left, right: left + anchorWidth, top, bottom: top + anchorHeight };
    return {
      viewport: { width: r.viewportWidth, height: r.viewportHeight },
      horizontalBounds,
      anchor,
      rowTop: anchor.top + Math.round((r.rowY / 1000) * Math.max(0, anchorHeight - 24)),
      naturalWidth: r.naturalWidth,
      height: r.height,
    };
  });

/** The room the hook places a tooltip in, and the tooltip's laid-out width. */
function layout(s: Scene): { bounds: TooltipRect; width: number } {
  const range = tooltipHorizontalRange(s.horizontalBounds, s.viewport.width);
  const bounds = {
    left: range.left,
    right: range.right,
    top: TOOLTIP_VIEWPORT_PADDING,
    bottom: s.viewport.height - TOOLTIP_VIEWPORT_PADDING,
  };
  const width = Math.min(
    s.naturalWidth,
    cssMaxWidth(s.viewport.width, tooltipBoundsWidth(s.horizontalBounds, s.viewport.width)),
  );
  return { bounds, width };
}

function besideRect(s: Scene): TooltipRect & { bounds: TooltipRect } {
  const { bounds, width } = layout(s);
  const { left, top } = besideTooltipPosition({
    anchor: s.anchor,
    targetTop: s.rowTop,
    width,
    height: s.height,
    bounds,
  });
  return { left, top, right: left + width, bottom: top + s.height, bounds };
}

function overlaps(a: TooltipRect, b: TooltipRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function roomOnSomeSide(s: Scene): boolean {
  const { bounds, width } = layout(s);
  const fitsAcross = width <= bounds.right - bounds.left;
  const fitsTall = s.height <= bounds.bottom - bounds.top;
  return (
    (fitsTall && s.anchor.right + TOOLTIP_GAP + width <= bounds.right)
    || (fitsTall && s.anchor.left - TOOLTIP_GAP - width >= bounds.left)
    || (fitsAcross && s.anchor.bottom + TOOLTIP_GAP + s.height <= bounds.bottom)
    || (fitsAcross && s.anchor.top - TOOLTIP_GAP - s.height >= bounds.top)
  );
}

function expectInside(placed: TooltipRect, bounds: TooltipRect): void {
  expect({
    left: placed.left >= bounds.left,
    right: placed.right <= bounds.right,
    top: placed.top >= bounds.top,
    bottom: placed.bottom <= bounds.bottom,
  }).toEqual({ left: true, right: true, top: true, bottom: true });
}

/** Composer row flush with the window's left edge (sidebar hidden). */
const flushLeftRow: Scene = {
  viewport: { width: 1000, height: 800 },
  horizontalBounds: { left: 0, right: 300 },
  anchor: { left: 20, right: 280, top: 400, bottom: 560 },
  rowTop: 404,
  naturalWidth: 900,
  height: 60,
};

describe("bounded tooltip placement", () => {
  it("never covers the menu while any side of it has room", () => {
    fc.assert(
      fc.property(scene.filter(roomOnSomeSide), (s) => {
        expect(overlaps(besideRect(s), s.anchor)).toBe(false);
      }),
    );
  });

  it("prefers right of the menu, then left, level with the row", () => {
    fc.assert(
      fc.property(scene, (s) => {
        const { bounds, width } = layout(s);
        const placed = besideRect(s);
        if (s.height > bounds.bottom - bounds.top) return;
        const level = Math.max(bounds.top, Math.min(s.rowTop, bounds.bottom - s.height));
        if (s.anchor.right + TOOLTIP_GAP + width <= bounds.right) {
          expect({ left: placed.left, top: placed.top }).toEqual({ left: s.anchor.right + TOOLTIP_GAP, top: level });
        } else if (s.anchor.left - TOOLTIP_GAP - width >= bounds.left) {
          expect({ left: placed.left, top: placed.top }).toEqual({ left: s.anchor.left - TOOLTIP_GAP - width, top: level });
        }
      }),
    );
  });

  it("keeps the stylesheet's width inside the room either placement uses", () => {
    fc.assert(
      fc.property(scene.filter((s) => s.height <= s.viewport.height - 2 * TOOLTIP_VIEWPORT_PADDING), (s) => {
        const { bounds, width } = layout(s);
        const beside = besideRect(s);
        expectInside(beside, bounds);
        const { left, top } = anchoredTooltipPosition({ target: s.anchor, width, height: s.height, bounds });
        expectInside({ left, top, right: left + width, bottom: top + s.height }, bounds);
      }),
    );
  });

  it("keeps a tooltip one pixel wider than the padded room inside it", () => {
    // The width property's shrunk counterexample on the raw-bounds cap: bounds
    // 0–60 leave 48px after the padding, and a 49px tooltip ran 1px past.
    const s: Scene = {
      viewport: { width: 320, height: 240 },
      horizontalBounds: { left: 0, right: 60 },
      anchor: { left: 0, right: 60, top: 12, bottom: 36 },
      rowTop: 12,
      naturalWidth: 49,
      height: 16,
    };
    const { bounds } = layout(s);
    expectInside(besideRect(s), bounds);
  });

  it("caps a tooltip to the bounds left after the viewport's padding", () => {
    // Bounds that start at the window's edge leave 12px less room than their
    // width: a tooltip capped to the raw width ran 12px past them.
    const { bounds, width } = layout(flushLeftRow);
    expect(width).toBe(bounds.right - bounds.left);
    expectInside(besideRect(flushLeftRow), bounds);
  });
});
