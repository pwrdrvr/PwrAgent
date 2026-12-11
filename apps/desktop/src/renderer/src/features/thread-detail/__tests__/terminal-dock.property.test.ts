import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  clampTerminalSideWidth,
  fitTerminalDock,
  TERMINAL_DOCK_CHAT_MIN_WIDTH,
  TERMINAL_SIDE_MAX_WIDTH,
  TERMINAL_SIDE_MIN_WIDTH,
  type TerminalDockFit,
} from "../terminal-dock";

/**
 * A model of `.thread-view__layout` as app.css lays it out. The layout
 * reserves the rail's 48px spine with padding-right, plus the pinned panel at
 * `--context-rail-effective`: the operator's rail width, capped by the
 * sidebar-aware `100vw` rule, and by the fit's `railCap` while a right
 * terminal shows, floored at 240px. The chat column (`flex: 1`) takes what
 * the right terminal (`flex: 0 0 width`) and the reserve leave.
 *
 * The `100vw` rule reads the viewport and `--sidebar-reserve`, which need not
 * add up to the layout's own width, so the model draws them independently:
 * the fit must hold the chat's minimum whatever that rule says.
 */
type Window = {
  viewport: number;
  sidebarReserve: number;
  /** The sidebar's real footprint, which `--sidebar-reserve` approximates. */
  sidebar: number;
  railWidth: number;
  railPinned: boolean;
  preferredWidth: number | undefined;
};

function layoutWidth(window: Window): number {
  return window.viewport - window.sidebar;
}

function paint(window: Window, fit: TerminalDockFit) {
  const right = fit.dock === "right" ? fit : undefined;
  const rail = window.railPinned
    ? Math.min(
      window.railWidth,
      Math.max(240, window.viewport - window.sidebarReserve - 448),
      right?.railCap ?? window.viewport,
    )
    : 0;
  const reserve = 48 + rail;
  const terminal = right?.width ?? 0;
  return { chat: layoutWidth(window) - reserve - terminal, terminal, rail };
}

const windows = fc.record({
  viewport: fc.integer({ min: 600, max: 2600 }),
  sidebarReserve: fc.constantFrom(0, 280, 360, 408, 520),
  sidebarDelta: fc.integer({ min: -40, max: 40 }),
  railWidth: fc.integer({ min: 240, max: 900 }),
  railPinned: fc.boolean(),
  preferredWidth: fc.option(fc.integer({ min: 200, max: 2000 }), { nil: undefined }),
}).map(({ sidebarDelta, ...rest }): Window => ({
  ...rest,
  sidebar: Math.max(0, rest.sidebarReserve + (rest.sidebarReserve === 0 ? 0 : sidebarDelta)),
}));

function fit(window: Window): TerminalDockFit {
  return fitTerminalDock({
    preference: "right",
    layoutWidth: layoutWidth(window),
    railPinned: window.railPinned,
    preferredWidth: window.preferredWidth,
  });
}

/** Independent oracle: some right terminal at least the minimum wide leaves
 *  the chat its minimum, with the rail given up to its floor. Searched, not
 *  solved, so it does not share the fit's arithmetic. */
function rightFits(window: Window): boolean {
  for (let width = TERMINAL_SIDE_MIN_WIDTH; width <= TERMINAL_SIDE_MAX_WIDTH; width += 1) {
    const railCap = Math.max(240, layoutWidth(window) - 48 - TERMINAL_DOCK_CHAT_MIN_WIDTH - width);
    const { chat } = paint(window, { dock: "right", fellBack: false, width, railCap });
    if (chat >= TERMINAL_DOCK_CHAT_MIN_WIDTH) return true;
  }
  return false;
}

describe("fitTerminalDock", () => {
  it("keeps the chat column its minimum beside a right terminal, or falls back to the bottom", () => {
    fc.assert(fc.property(windows, (window) => {
      const result = fit(window);
      if (result.dock === "bottom") {
        expect(result.fellBack).toBe(true);
        return;
      }
      const painted = paint(window, result);
      expect(painted.chat).toBeGreaterThanOrEqual(TERMINAL_DOCK_CHAT_MIN_WIDTH);
      expect(result.width).toBeGreaterThanOrEqual(TERMINAL_SIDE_MIN_WIDTH);
      expect(painted.rail).toBeGreaterThanOrEqual(window.railPinned ? 240 : 0);
    }));
  });

  it("falls back only when no right terminal could fit", () => {
    fc.assert(fc.property(windows, (window) => {
      expect(fit(window).dock === "right").toBe(rightFits(window));
    }));
  });

  it("keeps the remembered width while the window has room for it", () => {
    fc.assert(fc.property(windows, (window) => {
      const result = fit(window);
      fc.pre(result.dock === "right" && window.preferredWidth !== undefined);
      if (result.dock !== "right" || window.preferredWidth === undefined) return;
      const remembered = clampTerminalSideWidth(window.preferredWidth);
      const room = layoutWidth(window) - 48 - (window.railPinned ? 240 : 0) - TERMINAL_DOCK_CHAT_MIN_WIDTH;
      expect(result.width).toBe(Math.min(remembered, Math.floor(room)));
    }));
  });

  // A wider window never takes a right terminal away; a narrower one never
  // brings one back. Otherwise dragging the window edge could flip the dock.
  it("is monotone in the window's width", () => {
    fc.assert(fc.property(windows, fc.integer({ min: 1, max: 600 }), (window, grow) => {
      const wider = { ...window, viewport: window.viewport + grow };
      if (fit(window).dock === "right") expect(fit(wider).dock).toBe("right");
    }));
  });

  it("leaves the bottom setting at the bottom without a fallback", () => {
    expect(fitTerminalDock({
      preference: "bottom",
      layoutWidth: 2000,
      railPinned: false,
      preferredWidth: 600,
    })).toEqual({ dock: "bottom", fellBack: false });
  });

  // The operator's 1242pt window with the default 408px sidebar: 834px of
  // layout. Unpinned, a right terminal fits at 360px with the chat at 426px;
  // pinned, the rail's 240px floor leaves no room and the terminal falls back.
  it("decides the operator's window", () => {
    expect(fitTerminalDock({ preference: "right", layoutWidth: 834, railPinned: false, preferredWidth: undefined }))
      .toEqual({ dock: "right", fellBack: false, width: 360, railCap: undefined });
    expect(fitTerminalDock({ preference: "right", layoutWidth: 834, railPinned: true, preferredWidth: undefined }))
      .toEqual({ dock: "bottom", fellBack: true });
  });
});
