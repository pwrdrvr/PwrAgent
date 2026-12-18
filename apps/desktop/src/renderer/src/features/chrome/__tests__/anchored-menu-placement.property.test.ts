import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ANCHORED_MENU_TRIGGER_GAP as GAP,
  ANCHORED_MENU_VIEWPORT_MARGIN as MARGIN,
  placeAnchoredMenu,
  type AnchoredMenuRequest,
} from "../anchored-menu-placement";

type Rect = { left: number; top: number; right: number; bottom: number };

/**
 * A menu opened from a ⋮ button or a right-click. `anchor` is what the menu
 * must not cover: the button itself, or the span from the clicked row's top
 * down to the cursor.
 */
type Scenario = {
  viewport: { width: number; height: number };
  menu: { width: number; height: number };
  request: AnchoredMenuRequest;
  anchor: Rect;
};

function buttonScenario(
  viewport: Scenario["viewport"],
  menu: Scenario["menu"],
  button: Rect,
  align: "start" | "end" = "start",
): Scenario {
  return {
    viewport,
    menu,
    // What the thread-row ⋮ and the other button triggers send. The pricing
    // kebab and the directory target menu right-align the menu to the button.
    request: {
      x: align === "end" ? button.right - menu.width : button.left,
      y: button.bottom + GAP,
      anchorTop: button.top,
      anchorLeft: button.left,
      anchorRight: button.right,
    },
    anchor: button,
  };
}

const scenario: fc.Arbitrary<Scenario> = fc
  .record({
    viewport: fc.record({
      width: fc.integer({ min: 360, max: 2400 }),
      height: fc.integer({ min: 240, max: 1400 }),
    }),
    menu: fc.record({
      width: fc.integer({ min: 120, max: 420 }),
      height: fc.integer({ min: 24, max: 1200 }),
    }),
    // Fractions of the viewport so anchors land everywhere in it.
    leftPermille: fc.integer({ min: 0, max: 1000 }),
    topPermille: fc.integer({ min: 0, max: 1000 }),
    size: fc.record({
      width: fc.integer({ min: 8, max: 240 }),
      height: fc.integer({ min: 8, max: 64 }),
    }),
    cursor: fc.option(
      fc.record({
        xPermille: fc.integer({ min: 0, max: 1000 }),
        yPermille: fc.integer({ min: 0, max: 1000 }),
      }),
      { nil: undefined },
    ),
    align: fc.constantFrom("start" as const, "end" as const),
  })
  .map(({ viewport, menu, leftPermille, topPermille, size, cursor, align }) => {
    const width = Math.min(size.width, viewport.width - 2 * MARGIN);
    const height = Math.min(size.height, viewport.height - 2 * MARGIN);
    const left = MARGIN + Math.round(((viewport.width - 2 * MARGIN - width) * leftPermille) / 1000);
    const top = MARGIN + Math.round(((viewport.height - 2 * MARGIN - height) * topPermille) / 1000);
    const row = { left, top, right: left + width, bottom: top + height };
    if (!cursor) {
      return buttonScenario(viewport, menu, row, align);
    }
    // A right-click: the menu opens at the cursor and flips above the row.
    const x = left + Math.round((width * cursor.xPermille) / 1000);
    const y = top + Math.round((height * cursor.yPermille) / 1000);
    return {
      viewport,
      menu,
      request: { x, y, anchorTop: top },
      anchor: { left: x, right: x, top, bottom: y },
    };
  });

function placedRect(s: Scenario): Rect {
  const { x, y } = placeAnchoredMenu(s.request, s.menu, s.viewport, 168);
  return { left: x, top: y, right: x + s.menu.width, bottom: y + s.menu.height };
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** Whether any of below / above / beside holds the menu clear of the anchor. */
function hasClearSpot(s: Scenario): boolean {
  const { viewport: v, menu: m, request: r } = s;
  const anchorTop = r.anchorTop ?? r.y;
  const anchorLeft = r.anchorLeft ?? r.x;
  const anchorRight = r.anchorRight ?? r.x;
  const fitsTall = m.height + 2 * MARGIN <= v.height;
  const below = r.y + m.height + MARGIN <= v.height;
  const above = anchorTop - GAP - m.height >= MARGIN;
  const end = fitsTall && anchorRight + GAP + m.width + MARGIN <= v.width;
  const start = fitsTall && anchorLeft - GAP - m.width >= MARGIN;
  return below || above || end || start;
}

function checkPromises(s: Scenario): void {
  const placed = placedRect(s);
  const { viewport: v, menu: m } = s;
  if (m.width + 2 * MARGIN <= v.width && m.height + 2 * MARGIN <= v.height) {
    expect({
      inViewport: placed.left >= MARGIN
        && placed.top >= MARGIN
        && placed.right <= v.width - MARGIN
        && placed.bottom <= v.height - MARGIN,
      placed,
    }).toMatchObject({ inViewport: true });
  }
  if (hasClearSpot(s)) {
    expect({ coversAnchor: overlaps(placed, s.anchor), placed, anchor: s.anchor })
      .toMatchObject({ coversAnchor: false });
  }
}

describe("placeAnchoredMenu", () => {
  // The report: the sidebar ⋮ on a mid-window row, after #4669's Settle row
  // made the thread menu ~500px tall in a ~740px window. It fit neither below
  // nor above, and the flip clamped it to the top over the ⋮ itself.
  it("opens a menu too tall for either side beside its button", () => {
    const s = buttonScenario(
      { width: 1400, height: 740 },
      { width: 240, height: 500 },
      { left: 353, top: 447, right: 379, bottom: 471 },
    );
    checkPromises(s);
    expect(placedRect(s).left).toBe(379 + GAP);
  });

  // The same, with the button too close to the right edge for the end side.
  it("opens on the start side when the end side has no room", () => {
    const s = buttonScenario(
      { width: 640, height: 600 },
      { width: 240, height: 450 },
      { left: 600, top: 290, right: 624, bottom: 314 },
    );
    checkPromises(s);
    expect(placedRect(s).right).toBe(600 - GAP);
  });

  // The pricing kebab and the directory target menu right-align the menu to
  // the button, so `x` is not the button's left edge. The beside step must
  // use the button's extent, not `x`.
  it("opens a right-aligned menu beside its button", () => {
    const s = buttonScenario(
      { width: 1400, height: 740 },
      { width: 240, height: 500 },
      { left: 353, top: 447, right: 379, bottom: 471 },
      "end",
    );
    checkPromises(s);
    expect(placedRect(s).left).toBe(379 + GAP);
  });

  it("keeps the ordinary below and above placements", () => {
    const viewport = { width: 1200, height: 800 };
    const menu = { width: 200, height: 300 };
    const button = { left: 100, top: 100, right: 124, bottom: 124 };
    expect(placedRect(buttonScenario(viewport, menu, button)).top).toBe(124 + GAP);
    const low = { left: 100, top: 700, right: 124, bottom: 724 };
    expect(placedRect(buttonScenario(viewport, menu, low)).bottom).toBe(700 - GAP);
  });

  it("never covers its anchor when there is a clear spot", () => {
    fc.assert(fc.property(scenario, (s) => checkPromises(s)));
  });
});
