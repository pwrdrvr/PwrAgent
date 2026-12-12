import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  buildThreadIdentityKey,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import type {
  DesktopTerminalDock,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import type {
  IntegratedTerminalPane,
  IntegratedTerminalsController,
} from "../../lib/useIntegratedTerminals";
import { BOTTOM_TERMINAL_PLACEMENT, type TerminalPlacement } from "./terminal-dock";

const LazyThreadTerminalPanel = lazy(async () => {
  const module = await import("./ThreadTerminalPanel");
  return { default: module.ThreadTerminalPanel };
});

function panelKey(threadKey: string, instanceId?: string): string {
  return JSON.stringify([threadKey, instanceId]);
}

type MovableParent = HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };

/** Puts the host in `slot`. Between two slots that are both on screen,
 *  `moveBefore` keeps the shell's focus and selection, where removing and
 *  inserting the host would drop focus to the page. */
function moveHost(slot: MovableParent, host: HTMLElement): void {
  if (host.parentNode === slot) return;
  if (typeof slot.moveBefore === "function" && host.isConnected && slot.isConnected) {
    try {
      slot.moveBefore(host, null);
      return;
    } catch {
      // A move the browser refuses (another document, say) still appends.
    }
  }
  slot.append(host);
}

export function useThreadTerminalHost() {
  // Changing a portal's destination remounts its children. Keep one
  // destination for the window and move it into each new thread detail slot,
  // and between a thread's bottom and right slots when its dock changes.
  const [host] = useState(() => {
    const element = document.createElement("div");
    element.className = "thread-terminal-slot";
    return element;
  });
  const [attached, setAttached] = useState(false);
  const slotRef = useRef<HTMLElement | null>(null);
  const attach = useCallback((slot: HTMLDivElement | null) => {
    if (slot) {
      slotRef.current = slot;
      moveHost(slot, host);
      setAttached(true);
      return;
    }
    slotRef.current = null;
    // Within this commit, so the panels hide with the slot. A dock change
    // attaches the other slot in the same commit, and React batches the two
    // updates into one.
    setAttached(false);
    // A dock change hands the host from one slot to the other in one commit,
    // and the slot letting go hears about it first. Leave the host where it
    // is until the commit is over, so the other slot can move it across
    // while it is still on screen.
    queueMicrotask(() => {
      if (!slotRef.current) host.remove();
    });
  }, [host]);
  return { host, attached, attach };
}

export function ThreadTerminalPanels({
  desktopApi,
  terminals,
  host,
  activeThread,
  peers,
  placement = BOTTOM_TERMINAL_PLACEMENT,
  onDockChange,
  onAttachSnippet,
}: {
  desktopApi?: DesktopApi;
  terminals: IntegratedTerminalsController;
  host: HTMLElement;
  activeThread?: Pick<NavigationThreadSummary, "source" | "id" | "federation">
    & Partial<Pick<NavigationThreadSummary, "title" | "projectKey" | "linkedDirectories">>;
  peers?: readonly FederationPeerSummary[];
  /** Where the open thread's terminal shows, which ThreadView resolves from
   *  the setting and the window's width. */
  placement?: TerminalPlacement;
  /** Changes the Terminal position setting. */
  onDockChange?: (dock: DesktopTerminalDock) => void;
  onAttachSnippet?: (snippet: string) => void;
}) {
  const groups = useMemo(() => {
    const byPanel = new Map<string, IntegratedTerminalPane[]>();
    for (const pane of terminals.panes) {
      const key = panelKey(pane.threadKey, pane.remote?.instanceId);
      const group = byPanel.get(key);
      if (group) group.push(pane);
      else byPanel.set(key, [pane]);
    }
    return [...byPanel];
  }, [terminals.panes]);
  const disconnectedPeers = useMemo(() => new Set(
    peers?.filter((peer) => peer.status !== "connected").map((peer) => peer.id),
  ), [peers]);
  const target = activeThread?.federation?.ref.target;
  const activeKey = activeThread && panelKey(
    buildThreadIdentityKey(activeThread.source, activeThread.id),
    target?.scope === "remote" ? target.instanceId : undefined,
  );
  const activeFileViewerContext = useMemo<MarkdownFileViewerContext | undefined>(() => {
    if (!activeThread) return undefined;
    const key = buildThreadIdentityKey(activeThread.source, activeThread.id);
    const projectPath =
      activeThread.projectKey
      ?? activeThread.linkedDirectories?.[0]?.worktreePath
      ?? activeThread.linkedDirectories?.[0]?.path;
    const title = activeThread.title ? `Files - ${activeThread.title}` : "Files";
    return {
      key,
      title,
      thread: { backend: activeThread.source, threadId: activeThread.id },
      ...(activeThread.title ? { threadTitle: activeThread.title } : {}),
      ...(activeThread.federation?.ref.target
        ? { federationTarget: activeThread.federation.ref.target }
        : {}),
      ...(projectPath ? { projectPath } : {}),
    };
  }, [activeThread]);

  return createPortal(
    <Suspense fallback={null}>
      {groups.map(([key, panes]) => {
        const { threadKey, remote } = panes[0]!;
        return (
          <LazyThreadTerminalPanel
            key={key}
            desktopApi={desktopApi}
            disconnected={remote !== undefined && disconnectedPeers.has(remote.instanceId)}
            onAttachSnippet={key === activeKey ? onAttachSnippet : undefined}
            fileViewerContext={key === activeKey ? activeFileViewerContext : undefined}
            terminals={terminals}
            threadKey={threadKey}
            panes={panes}
            visible={key === activeKey && terminals.isPanelOpen(threadKey)}
            placement={key === activeKey ? placement : BOTTOM_TERMINAL_PLACEMENT}
            onDockChange={key === activeKey ? onDockChange : undefined}
          />
        );
      })}
    </Suspense>,
    host,
  );
}
