import { useEffect, useRef, type ReactNode } from "react";
import type { ThreadPortsDock } from "../thread-detail/context-panels/context-tab";
import { THREAD_PORTS_BUTTON_ID, ThreadPortsControl, type ThreadPortsView } from "./ThreadPorts";
import { useThreadPorts } from "./thread-ports";

/**
 * The selected thread's Ports, in the one place the operator chose. Both
 * places show the same store, so a move keeps the list. A launchpad has no
 * thread, and so no ports.
 */
export function useThreadPortsDock(options: Parameters<typeof useThreadPorts>[0] & Omit<ThreadPortsView, "store"> & {
  dock: ThreadPortsDock;
  onDockChange: (dock: ThreadPortsDock) => void;
  /** Shows the rail's Ports tab. */
  onOpenTab: () => void;
}): { header?: ReactNode; sidebar?: ThreadPortsView & { onShowInHeader: () => void } } {
  const { api, backend, threadId, instanceId, dock, onDockChange, onOpenTab, ownerLabel, desktopApi, onOpenFederationSettings } = options;
  const store = useThreadPorts({ api, backend, threadId, instanceId });
  // Each move unmounts the control that made it, so focus follows the list.
  const focusAfterMove = useRef<ThreadPortsDock | undefined>(undefined);
  useEffect(() => {
    if (focusAfterMove.current !== dock) return;
    focusAfterMove.current = undefined;
    document.getElementById(dock === "sidebar" ? "context-rail-tab-ports" : THREAD_PORTS_BUTTON_ID)?.focus();
  }, [dock]);
  if (!store) return {};
  const move = (next: ThreadPortsDock): void => {
    focusAfterMove.current = next;
    onDockChange(next);
    if (next === "sidebar") onOpenTab();
  };
  const view = { store, ownerLabel, desktopApi, onOpenFederationSettings };
  return dock === "header"
    ? {
        // Keyed by thread, so an open popover does not carry over to the next one.
        header: (
          <ThreadPortsControl
            key={`${instanceId ?? "local"}:${backend}:${threadId}`}
            {...view}
            onMoveToSidebar={() => move("sidebar")}
          />
        ),
      }
    : { sidebar: { ...view, onShowInHeader: () => move("header") } };
}
