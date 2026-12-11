import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  DESKTOP_TERMINAL_DOCK_DEFAULT,
  type DesktopTerminalDock,
} from "@pwragent/shared/contracts/settings";
import { resolveThreadTerminalCwd } from "@pwragent/shared/thread-terminal";
import { matchTerminalChord } from "../../lib/keyboard-accel";
import {
  resolveRemoteTerminalDisabledReason,
  threadTerminalRemote,
} from "../../lib/thread-terminal-request";
import { useEventCallback } from "../../lib/useEventCallback";
import type { IntegratedTerminalsController } from "../../lib/useIntegratedTerminals";
import { useThreadColumnFit } from "./useThreadColumnFit";
import { useThreadTerminalDock } from "./useThreadTerminalDock";
import type { TerminalPlacement } from "./terminal-dock";

/** The shown shell of the right-docked terminal. */
const SIDE_SHELL_SELECTOR =
  '.thread-terminal-side .thread-terminal-panel:not([hidden]) [role="tabpanel"]:not([hidden]) .xterm-helper-textarea';

/**
 * The open thread's terminal as the thread column sees it: where it runs,
 * whether it can open, Toggle Terminal and Maximize Terminal (Settings →
 * Keyboard, ⌘J / ⌃` and ⇧⌘J by default), where it docks, and the column fit
 * that keeps the transcript readable beside a bottom terminal. Hand
 * `setColumn` to `.thread-view__primary` and `setLayout` to
 * `.thread-view__layout` (`useThreadColumnFit` and `useThreadTerminalDock` do
 * the rest), and put the terminal host in the slot `placement.dock` names.
 */
export function useThreadTerminalLayout({
  terminals,
  thread,
  threadKey,
  threadView,
  dockPreference = DESKTOP_TERMINAL_DOCK_DEFAULT,
  railPinned = false,
  onPlacementChange,
}: {
  terminals: IntegratedTerminalsController;
  thread: NavigationThreadSummary | undefined;
  threadKey: string | undefined;
  /** The view is a thread (not the launchpad or empty state). */
  threadView: boolean;
  /** The Terminal position setting. */
  dockPreference?: DesktopTerminalDock;
  /** The context rail is pinned, taking layout width beside the chat. */
  railPinned?: boolean;
  /** Hears where the terminal docks, after the window-width fallback. */
  onPlacementChange?: (placement: TerminalPlacement) => void;
}) {
  const open = threadKey ? terminals.isPanelOpen(threadKey) : false;
  const running = threadKey ? terminals.liveThreadKeys.has(threadKey) : false;
  // A remote thread's terminal attaches to a PTY on the OWNING instance;
  // the owner resolves shell + cwd from its own thread state, so the viewer
  // sends no path at all.
  const cwd = thread && !thread.federation ? resolveThreadTerminalCwd(thread) : undefined;
  const disabledReason = resolveRemoteTerminalDisabledReason(thread?.federation);
  const disabled = Boolean(disabledReason);
  const remote = useMemo(() => threadTerminalRemote(thread?.federation), [thread?.federation]);
  const maximized = Boolean(threadKey && open && terminals.maximizedByThread[threadKey]);
  const [layout, setLayout] = useState<HTMLDivElement | null>(null);
  const [column, setColumn] = useState<HTMLDivElement | null>(null);
  const placement = useThreadTerminalDock(threadView ? layout : null, {
    preference: dockPreference,
    open,
    railPinned,
    preferredWidth: threadKey ? terminals.widthByThread[threadKey] : undefined,
  });
  const toggle = useEventCallback(() => {
    if (!threadKey || disabled) return;
    // Closing ends a maximize: the controller clears it on any close.
    terminals.togglePanel(threadKey, cwd, remote);
  });
  const toggleMaximized = useEventCallback(() => {
    if (!threadKey || disabled) return;
    if (!open) terminals.openPanel(threadKey, cwd, remote);
    terminals.setMaximized(threadKey, !maximized);
    // A right terminal maximizes over the chat column and hides it, which
    // would drop focus held there (the draft, say) to the page. Take it into
    // the shell instead, once the terminal paints.
    if (!maximized && placement.dock === "right" && column?.contains(document.activeElement)) {
      requestAnimationFrame(() => {
        layout?.querySelector<HTMLElement>(SIDE_SHELL_SELECTOR)?.focus();
      });
    }
  });
  // One listener for the window's thread view. The terminal passes these
  // chords up instead of sending them to the shell.
  useEffect(() => {
    if (!threadView) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const chord = matchTerminalChord(event);
      if (!chord) return;
      event.preventDefault();
      if (chord === "toggle") toggle();
      else toggleMaximized();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [threadView, toggle, toggleMaximized]);
  // Before paint, so the panel's grip and dock button change in the frame
  // the terminal moves.
  useLayoutEffect(() => {
    onPlacementChange?.(placement);
  }, [onPlacementChange, placement]);
  // A right terminal leaves the column's height alone, so the column fit
  // only runs for a bottom one.
  const bottom = placement.dock === "bottom";
  useThreadColumnFit(column, {
    terminalOpen: threadView && open && bottom,
    maximized: threadView && maximized && bottom,
    layoutKey: threadKey,
  });
  return {
    open,
    running,
    cwd,
    disabledReason,
    remote,
    toggle,
    toggleMaximized,
    maximized,
    placement,
    /** The terminal is open in the right slot. */
    sideOpen: threadView && open && !bottom,
    /** `data-terminal-dock` for `.thread-view__layout`: the Right setting,
     *  open or closed, fitted or fallen back, so the rail cap that comes and
     *  goes with a right terminal never animates the rail's gutter. */
    layoutDock: threadView && dockPreference === "right" ? "right" as const : undefined,
    setColumn,
    setLayout,
  };
}
