import { useLayoutEffect, useRef, useState } from "react";
import type { DesktopTerminalDock } from "@pwragent/shared/contracts/settings";
import {
  BOTTOM_TERMINAL_DOCK,
  BOTTOM_TERMINAL_PLACEMENT,
  fitTerminalDock,
  type TerminalDockFit,
  type TerminalPlacement,
} from "./terminal-dock";

/** The right terminal's painted width, read by `.thread-terminal-side`. */
export const TERMINAL_SIDE_WIDTH_PROPERTY = "--thread-terminal-side-width";
/** The pinned rail panel's cap while a right terminal shows, read by
 *  `--context-rail-effective`. */
export const TERMINAL_RAIL_CAP_PROPERTY = "--thread-terminal-rail-cap";

function setProperty(element: HTMLElement, name: string, value: number | undefined): void {
  const next = value === undefined ? "" : `${value}px`;
  if (element.style.getPropertyValue(name) === next) return;
  if (next) element.style.setProperty(name, next);
  else element.style.removeProperty(name);
}

function layoutWidth(layout: HTMLElement): number {
  const paddingLeft = Number.parseFloat(getComputedStyle(layout).paddingLeft) || 0;
  return layout.clientWidth - paddingLeft;
}

function samePlacement(a: TerminalPlacement, b: TerminalPlacement): boolean {
  return a.dock === b.dock && a.fellBack === b.fellBack;
}

/**
 * Resolves where the thread terminal docks (`terminal-dock.ts`) from the
 * setting and `.thread-view__layout`'s width, and while a right terminal is
 * open writes its width and the pinned rail's cap on `.thread-view`, where
 * app.css reads them. Only the placement is React state: it changes when the
 * dock does, while the width follows every frame of a window resize.
 *
 * Runs once per animation frame, scheduled by a ResizeObserver on the layout
 * (its width does not depend on what it holds, so the writes here never feed
 * back into the measurement), and in the commit that changes the remembered
 * width, so the grip's next step measures the width it just set.
 */
export function useThreadTerminalDock(layout: HTMLElement | null, {
  preference,
  open,
  railPinned,
  preferredWidth,
}: {
  preference: DesktopTerminalDock;
  open: boolean;
  railPinned: boolean;
  /** The thread's remembered right-terminal width. */
  preferredWidth: number | undefined;
}): TerminalPlacement {
  const [placement, setPlacement] = useState<TerminalPlacement>(BOTTOM_TERMINAL_PLACEMENT);
  const preferredRef = useRef(preferredWidth);
  const runRef = useRef<() => void>(() => undefined);

  useLayoutEffect(() => {
    const view = layout?.parentElement;
    if (!layout || !view || preference !== "right") {
      setPlacement((current) => samePlacement(current, BOTTOM_TERMINAL_PLACEMENT)
        ? current : BOTTOM_TERMINAL_PLACEMENT);
      return;
    }
    let frame = 0;
    let disposed = false;
    const write = (fit: TerminalDockFit) => {
      const shown = open && fit.dock === "right" ? fit : undefined;
      setProperty(view, TERMINAL_SIDE_WIDTH_PROPERTY, shown?.width);
      setProperty(view, TERMINAL_RAIL_CAP_PROPERTY, shown?.railCap);
    };
    const run = () => {
      frame = 0;
      if (disposed) return;
      const fit = fitTerminalDock({
        preference,
        layoutWidth: layoutWidth(layout),
        railPinned,
        preferredWidth: preferredRef.current,
      });
      write(fit);
      const next: TerminalPlacement = { dock: fit.dock, fellBack: fit.fellBack };
      setPlacement((current) => samePlacement(current, next) ? current : next);
    };
    const schedule = () => {
      if (frame || disposed) return;
      frame = requestAnimationFrame(run);
    };
    runRef.current = run;
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    observer?.observe(layout);
    // The first placement lands before paint, so a thread that opens with a
    // right terminal never flashes it at the bottom.
    run();
    return () => {
      disposed = true;
      runRef.current = () => undefined;
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();
      write(BOTTOM_TERMINAL_DOCK);
    };
  }, [layout, preference, open, railPinned]);

  // A drag or arrow key on the grip changes the remembered width. Fit it
  // before paint, as the bottom grip's height applies in the same commit.
  useLayoutEffect(() => {
    preferredRef.current = preferredWidth;
    runRef.current();
  }, [preferredWidth]);

  return placement;
}
