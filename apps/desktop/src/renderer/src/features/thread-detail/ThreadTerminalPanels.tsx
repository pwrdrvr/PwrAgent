import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  buildThreadIdentityKey,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { FederationPeerSummary } from "@pwragent/shared/contracts/federation";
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

export function ThreadTerminalPanels({ desktopApi, terminals, host, activeThread, peers }: {
  desktopApi?: DesktopApi;
  terminals: IntegratedTerminalsController;
  host: HTMLElement;
  activeThread?: Pick<NavigationThreadSummary, "source" | "id" | "federation">;
  peers?: readonly FederationPeerSummary[];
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

  return createPortal(
    <Suspense fallback={null}>
      {groups.map(([key, panes]) => {
        const { threadKey, remote } = panes[0]!;
        // Recover the stream on a peer reconnect. Terminal IPC is window
        // scoped and only the affected peer's panes should reattach.
        const api = remote && disconnectedPeers.has(remote.instanceId) ? undefined : desktopApi;
        return (
          <LazyThreadTerminalPanel
            key={key}
            desktopApi={api}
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
