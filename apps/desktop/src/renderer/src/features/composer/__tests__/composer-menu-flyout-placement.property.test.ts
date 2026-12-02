import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FLYOUT_GAP,
  FLYOUT_ROW_ALIGN,
  FLYOUT_WINDOW_MARGIN,
  placeMenuFlyout,
  type FlyoutBox,
} from "../composer-menu-flyout-placement";

/*
 * The rules a ⋮ submenu promises:
 *
 *   1. It never covers the menu it opened from while either side of that menu
 *      has room for it. Right is the first choice and left the second.
 *   2. It stays inside the window whenever it is no larger than the window.
 *   3. Its first row sits level with the row that opened it whenever the
 *      window has room below for it.
 *   4. With `align: "end"`, its last row sits level with that row whenever
 *      the window has room above for it. Rules 1 and 2 hold either way.
 */
type Scene = {
  viewport: { width: number; height: number };
  menu: FlyoutBox;
  row: FlyoutBox;
  width: number;
  height: number;
};

const scene: fc.Arbitrary<Scene> = fc
  .record({
    viewportWidth: fc.integer({ min: 320, max: 2400 }),
    viewportHeight: fc.integer({ min: 240, max: 1400 }),
    menuWidth: fc.integer({ min: 160, max: 420 }),
    menuHeight: fc.integer({ min: 40, max: 420 }),
    menuX: fc.integer({ min: 0, max: 1000 }),
    menuY: fc.integer({ min: 0, max: 1000 }),
    rowY: fc.integer({ min: 0, max: 1000 }),
    width: fc.integer({ min: 120, max: 420 }),
    height: fc.integer({ min: 40, max: 600 }),
  })
  .map((r) => {
    const margin = FLYOUT_WINDOW_MARGIN;
    const menuWidth = Math.min(r.menuWidth, r.viewportWidth - 2 * margin);
    const menuHeight = Math.min(r.menuHeight, r.viewportHeight - 2 * margin);
    const left = margin + Math.round((r.menuX / 1000) * (r.viewportWidth - 2 * margin - menuWidth));
    const top = margin + Math.round((r.menuY / 1000) * (r.viewportHeight - 2 * margin - menuHeight));
    const menu = { left, right: left + menuWidth, top, bottom: top + menuHeight };
    const rowTop = top + Math.round((r.rowY / 1000) * Math.max(0, menuHeight - 24));
    return {
      viewport: { width: r.viewportWidth, height: r.viewportHeight },
      menu,
      row: { left: left + 4, right: menu.right - 4, top: rowTop, bottom: rowTop + 24 },
      width: r.width,
      height: r.height,
    };
  });

const align = fc.constantFrom("start" as const, "end" as const);

function placed(s: Scene, alignment?: "start" | "end"): FlyoutBox {
  const { left, top } = placeMenuFlyout({ ...s, align: alignment });
  return { left, top, right: left + s.width, bottom: top + s.height };
}

function overlapsHorizontally(a: FlyoutBox, b: FlyoutBox): boolean {
  return a.left < b.right && b.left < a.right;
}

const fitsRight = (s: Scene) => s.menu.right + FLYOUT_GAP + s.width <= s.viewport.width - FLYOUT_WINDOW_MARGIN;
const fitsLeft = (s: Scene) => s.menu.left - FLYOUT_GAP - s.width >= FLYOUT_WINDOW_MARGIN;

describe("placeMenuFlyout", () => {
  it("never covers the menu while either side of it has room", () => {
    fc.assert(
      fc.property(scene.filter((s) => fitsRight(s) || fitsLeft(s)), align, (s, alignment) => {
        expect(overlapsHorizontally(placed(s, alignment), s.menu)).toBe(false);
      }),
    );
  });

  it("prefers the right of the menu, then the left", () => {
    fc.assert(
      fc.property(scene, (s) => {
        const { left } = placeMenuFlyout(s);
        if (fitsRight(s)) expect(left).toBe(s.menu.right + FLYOUT_GAP);
        else if (fitsLeft(s)) expect(left).toBe(s.menu.left - FLYOUT_GAP - s.width);
      }),
    );
  });

  it("stays inside the window whenever it fits the window", () => {
    fc.assert(
      fc.property(
        scene.filter((s) =>
          s.width <= s.viewport.width - 2 * FLYOUT_WINDOW_MARGIN
          && s.height <= s.viewport.height - 2 * FLYOUT_WINDOW_MARGIN),
        align,
        (s, alignment) => {
          const box = placed(s, alignment);
          expect({
            left: box.left >= FLYOUT_WINDOW_MARGIN,
            right: box.right <= s.viewport.width - FLYOUT_WINDOW_MARGIN,
            top: box.top >= FLYOUT_WINDOW_MARGIN,
            bottom: box.bottom <= s.viewport.height - FLYOUT_WINDOW_MARGIN,
          }).toEqual({ left: true, right: true, top: true, bottom: true });
        },
      ),
    );
  });

  it("lines its first row up with the row that opened it when there is room below", () => {
    fc.assert(
      fc.property(scene, (s) => {
        const preferred = s.row.top - FLYOUT_ROW_ALIGN;
        if (preferred < FLYOUT_WINDOW_MARGIN) return;
        if (preferred + s.height > s.viewport.height - FLYOUT_WINDOW_MARGIN) return;
        expect(placeMenuFlyout(s).top).toBe(preferred);
      }),
    );
  });

  it("lines its last row up with the row that opened it, for align end, when there is room above", () => {
    fc.assert(
      fc.property(scene, (s) => {
        const preferred = s.row.bottom + FLYOUT_ROW_ALIGN - s.height;
        if (preferred < FLYOUT_WINDOW_MARGIN) return;
        if (preferred + s.height > s.viewport.height - FLYOUT_WINDOW_MARGIN) return;
        expect(placeMenuFlyout({ ...s, align: "end" }).top).toBe(preferred);
      }),
    );
  });

  it("goes left of a ⋮ menu near the window's right edge", () => {
    // The thread options menu opens leftward from ⋮, which can sit near the
    // right edge with the context rail hidden.
    const menu = { left: 700, right: 988, top: 200, bottom: 620 };
    const { left } = placeMenuFlyout({
      menu,
      row: { left: 704, right: 984, top: 560, bottom: 584 },
      width: 260,
      height: 300,
      viewport: { width: 1000, height: 700 },
    });
    expect(left).toBe(menu.left - FLYOUT_GAP - 260);
  });
});
