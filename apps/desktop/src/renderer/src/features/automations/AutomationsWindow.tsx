import { useCallback, useEffect, useState } from "react";
import type { WindowShowThreadRequest } from "../../../../shared/window-show-thread";
import type { AutomationsDestination } from "../../../../shared/automations-window";
import { AgentsPanel } from "../../components/personas/PersonaPanels";
import { useDesktopApi, type DesktopApi } from "../../lib/desktop-api";
import { useNavigationQueryResource } from "../../lib/useNavigationQueryResource";
import { ScriptWorkbenchHost } from "../scripts/ScriptWorkbenchHost";
import { BrandLockup } from "../chrome/BrandLockup";
import { WindowControls } from "../chrome/WindowControls";
import { AutomationsScreen } from "./AutomationsScreen";
import "./automations-window.css";

export function AutomationsWindow() {
  const api = useDesktopApi();
  const [destination, setDestination] = useState<AutomationsDestination>();
  const [error, setError] = useState("");
  useEffect(() => api?.onAutomationsDestination?.(setDestination), [api]);
  const threads = useNavigationQueryResource({
    desktopApi: api,
    request: api?.getNavigationQueryPage ? {
      protocol: 2, consumer: "settings", query: { kind: "messaging-threads", agentOnly: true, filter: "" }, pageSize: 100,
    } : undefined,
  });
  const directories = useNavigationQueryResource({
    desktopApi: api,
    request: api?.getNavigationQueryPage ? {
      protocol: 2, consumer: "settings", query: { kind: "directory-index" }, pageSize: 100,
    } : undefined,
  });
  const openThread = useCallback((backend: WindowShowThreadRequest["backend"], threadId: string, turnId?: string) => {
    void api?.openThreadInMainWindow?.({ backend, threadId, turnId });
  }, [api]);
  const link = (target: Parameters<NonNullable<DesktopApi["openAutomationsLink"]>>[0]) => {
    setError("");
    void api?.openAutomationsLink?.(target).catch(reason => setError(String(reason)));
  };
  return (
    <div className="automations-window">
      <header className="activity-titlebar">
        <BrandLockup variant="activity-titlebar" />
        <div className="activity-titlebar__breadcrumb">
          <span className="activity-titlebar__eyebrow">Automations</span>
        </div>
        <div className="activity-titlebar__spacer" />
        <WindowControls />
      </header>
      {error && <p role="alert">{error}</p>}
      <AutomationsScreen desktopApi={api} destination={destination}
        agents={<AgentsPanel onOpenThread={openThread} />}
        threads={threads.state?.page?.entries.map(entry => entry.row) ?? []}
        directories={directories.state?.page?.directories}
        onOpenPrompts={link}
        onOpenFactory={prKey => link({ prKey })}
        onOpenWorkflowAgent={actor => openThread(actor.backend, actor.threadId)}
        onOpenWorkflowTurn={turn => openThread(turn.backend, turn.threadId, turn.turnId)}
        onOpenMessagingActivity={() => void api?.openMessagingActivityWindow?.()}
        onOpenMessagingSettings={() => link("messaging")}
        onRefreshNavigation={threads.refresh}
        onSelectThread={thread => openThread(thread.source, thread.id)}
      />
      {api?.scriptWorkbench && <ScriptWorkbenchHost desktopApi={api} />}
    </div>
  );
}
