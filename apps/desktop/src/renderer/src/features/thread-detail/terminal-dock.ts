import type { DesktopTerminalDock } from "@pwragent/shared/contracts/settings";

/**
 * Where the thread terminal docks, given the setting and the room the thread
 * layout has. Right puts the terminal beside the chat column, left of the
 * context rail. The chat column keeps at least `TERMINAL_DOCK_CHAT_MIN_WIDTH`
 * beside it; when even the narrowest right terminal would take that, the
 * terminal shows at the bottom instead (`fellBack`) and the setting stays
 * Right, so a wider window brings it back.
 *
 * The layout reserves the context rail's 48px spine at its right edge, and a
 * pinned rail's panel too. The panel's width (`--context-rail-effective` in
 * app.css) is capped at `railCap` here, so it gives up width to the terminal
 * down to its 240px floor before the terminal shrinks below its remembered
 * width. With the rail at that floor the chat column still keeps its minimum.
 *
 * The decision reads only the layout's width and the rail's pinned state,
 * never anything it lays out itself, so a window resize cannot make it
 * oscillate between docks.
 */

/** The chat column's minimum beside a right terminal. */
export const TERMINAL_DOCK_CHAT_MIN_WIDTH = 400;
/** A right terminal narrower than this falls back to the bottom. */
export const TERMINAL_SIDE_MIN_WIDTH = 360;
/** The longest width a right terminal remembers. */
export const TERMINAL_SIDE_MAX_WIDTH = 1600;
/** A thread with no remembered width opens its right terminal at this share
 *  of the room the chat and terminal split. */
export const TERMINAL_SIDE_DEFAULT_SHARE = 0.4;
/** The context rail's always-visible spine. */
export const CONTEXT_RAIL_SPINE_WIDTH = 48;
/** The pinned rail panel's floor (`max(240px, …)` in `--context-rail-effective`). */
export const CONTEXT_RAIL_MIN_WIDTH = 240;

export type TerminalDockFit =
  | { dock: "bottom"; fellBack: boolean }
  | {
    dock: "right";
    fellBack: false;
    /** The right terminal's painted width, in CSS pixels. */
    width: number;
    /** The most a pinned rail panel may take; undefined while the rail is
     *  unpinned (its panel then overlays instead of taking layout width). */
    railCap: number | undefined;
  };

export const BOTTOM_TERMINAL_DOCK: TerminalDockFit = { dock: "bottom", fellBack: false };

export function clampTerminalSideWidth(width: number): number {
  return Math.round(Math.max(TERMINAL_SIDE_MIN_WIDTH, Math.min(TERMINAL_SIDE_MAX_WIDTH, width)));
}

export function fitTerminalDock({
  preference,
  layoutWidth,
  railPinned,
  preferredWidth,
}: {
  preference: DesktopTerminalDock;
  /** `.thread-view__layout`'s width inside its left padding: the chat
   *  column, the right terminal and the rail's reserve together. */
  layoutWidth: number;
  railPinned: boolean;
  /** The thread's remembered right-terminal width, if it has one. */
  preferredWidth: number | undefined;
}): TerminalDockFit {
  if (preference !== "right") return BOTTOM_TERMINAL_DOCK;
  const railReserve = CONTEXT_RAIL_SPINE_WIDTH + (railPinned ? CONTEXT_RAIL_MIN_WIDTH : 0);
  // The terminal and the chat share what the rail leaves at its narrowest.
  const shared = layoutWidth - railReserve;
  const widest = Math.floor(shared - TERMINAL_DOCK_CHAT_MIN_WIDTH);
  if (!Number.isFinite(widest) || widest < TERMINAL_SIDE_MIN_WIDTH) {
    return { dock: "bottom", fellBack: true };
  }
  const preferred = preferredWidth ?? shared * TERMINAL_SIDE_DEFAULT_SHARE;
  const width = Math.min(widest, clampTerminalSideWidth(preferred));
  const railCap = railPinned
    ? Math.max(
      CONTEXT_RAIL_MIN_WIDTH,
      Math.floor(layoutWidth - CONTEXT_RAIL_SPINE_WIDTH - TERMINAL_DOCK_CHAT_MIN_WIDTH - width),
    )
    : undefined;
  return { dock: "right", fellBack: false, width, railCap };
}

export function sameTerminalDockFit(a: TerminalDockFit, b: TerminalDockFit): boolean {
  if (a.dock !== b.dock || a.fellBack !== b.fellBack) return false;
  if (a.dock === "bottom" || b.dock === "bottom") return true;
  return a.width === b.width && a.railCap === b.railCap;
}

/** What the panel needs to know about its dock: where it shows, and whether
 *  that is the bottom only because the window is too narrow for Right. */
export type TerminalPlacement = { dock: DesktopTerminalDock; fellBack: boolean };

export const BOTTOM_TERMINAL_PLACEMENT: TerminalPlacement = BOTTOM_TERMINAL_DOCK;
