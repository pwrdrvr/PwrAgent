import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  buildThreadIdentityKey,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import type { MarkdownFileViewerContext } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import type {
  IntegratedTerminalPane,
  IntegratedTerminalsController,
} from "../../lib/useIntegratedTerminals";

const LazyThreadTerminalPanel = lazy(async () => {
  const module = await import("./ThreadTerminalPanel");
  return { default: module.ThreadTerminalPanel };
});

function panelKey(threadKey: string, instanceId?: string): string {
  return JSON.stringify([threadKey, instanceId]);
}

export function useThreadTerminalHost() {
  // Changing a portal's destination remounts its children. Keep one
  // destination for the window and move it into each new thread detail slot.
  const [host] = useState(() => {
    const element = document.createElement("div");
    element.className = "thread-terminal-slot";
    return element;
  });
  const [attached, setAttached] = useState(false);
  const attach = useCallback((slot: HTMLDivElement | null) => {
    if (slot) slot.append(host);
    else host.remove();
    setAttached(slot !== null);
  }, [host]);
  return { host, attached, attach };
}

export function ThreadTerminalPanels({ desktopApi, terminals, host, activeThread, peers, onAttachSnippet }: {
  desktopApi?: DesktopApi;
  terminals: IntegratedTerminalsController;
  host: HTMLElement;
  activeThread?: Pick<NavigationThreadSummary, "source" | "id" | "federation">
    & Partial<Pick<NavigationThreadSummary, "title" | "projectKey" | "linkedDirectories">>;
  peers?: readonly FederationPeerSummary[];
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
          />
        );
      })}
    </Suspense>,
    host,
  );
}
