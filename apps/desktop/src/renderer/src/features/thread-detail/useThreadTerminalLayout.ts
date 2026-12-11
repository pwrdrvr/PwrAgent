import { useEffect, useMemo, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { resolveThreadTerminalCwd } from "@pwragent/shared/thread-terminal";
import { matchTerminalChord } from "../../lib/keyboard-accel";
import {
  resolveRemoteTerminalDisabledReason,
  threadTerminalRemote,
} from "../../lib/thread-terminal-request";
import { useEventCallback } from "../../lib/useEventCallback";
import type { IntegratedTerminalsController } from "../../lib/useIntegratedTerminals";
import { useThreadColumnFit } from "./useThreadColumnFit";

/**
 * The open thread's terminal as the thread column sees it: where it runs,
 * whether it can open, Toggle Terminal and Maximize Terminal (Settings →
 * Keyboard, ⌘J / ⌃` and ⇧⌘J by default), and the column fit that keeps the
 * transcript readable beside it. Hand `setColumn` to `.thread-view__primary`
 * and provide `columnFit` to the composer through `ThreadColumnFitContext`.
 */
export function useThreadTerminalLayout({
  terminals,
  thread,
  threadKey,
  threadView,
}: {
  terminals: IntegratedTerminalsController;
  thread: NavigationThreadSummary | undefined;
  threadKey: string | undefined;
  /** The view is a thread (not the launchpad or empty state). */
  threadView: boolean;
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
  const toggle = useEventCallback(() => {
    if (!threadKey || disabled) return;
    // Closing the terminal ends its maximize; it reopens at its own height.
    if (open) terminals.setMaximized(threadKey, false);
    terminals.togglePanel(threadKey, cwd, remote);
  });
  const toggleMaximized = useEventCallback(() => {
    if (!threadKey || disabled) return;
    if (!open) terminals.openPanel(threadKey, cwd, remote);
    terminals.setMaximized(threadKey, !maximized);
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
  const [column, setColumn] = useState<HTMLDivElement | null>(null);
  const columnFit = useThreadColumnFit(column, {
    terminalOpen: threadView && open,
    maximized: threadView && maximized,
    layoutKey: threadKey,
  });
  return { open, running, cwd, disabledReason, remote, toggle, setColumn, columnFit };
}
