import { useCallback, useEffect, useRef, useState } from "react";
import type { WindowShowThreadRequest } from "../../../../shared/window-show-thread";
import type { WorkflowDestination } from "../../../../shared/automations-window";
import { AgentsPanel, ApprovalsPanel } from "../../components/personas/PersonaPanels";
import { useDesktopApi, type DesktopApi } from "../../lib/desktop-api";
import { useNavigationQueryResource } from "../../lib/useNavigationQueryResource";
import { BrandLockup } from "../chrome/BrandLockup";
import { WindowControls } from "../chrome/WindowControls";
import { AutomationsScreen } from "./AutomationsScreen";
import { AutomationRunHistoryItem } from "./ThreadAutomationsPanel";
import { useAutomationRuns } from "./useAutomations";
import { useExpandedIds } from "./useExpandedIds";
import "./automations-window.css";

const sections = ["Agents", "Automations", "Runs", "Approvals"] as const;
type Section = typeof sections[number];

export function AutomationsWindow() {
  const api = useDesktopApi();
  const [section, setSection] = useState<Section>("Automations");
  const [visited, setVisited] = useState<Set<Section>>(() => new Set(["Automations"]));
  const [destination, setDestination] = useState<WorkflowDestination>();
  const [error, setError] = useState("");
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const select = useCallback((next: Section) => {
    setVisited(previous => previous.has(next) ? previous : new Set(previous).add(next));
    setSection(next);
    buttons.current[sections.indexOf(next)]?.focus();
  }, []);
  useEffect(() => api?.onAutomationsDestination?.(target => {
    setDestination(target);
    select("Automations");
  }), [api, select]);
  useEffect(() => {
    const switchSection = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || !/^[1-4]$/.test(event.key)
        || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      select(sections[Number(event.key) - 1]);
    };
    window.addEventListener("keydown", switchSection);
    return () => window.removeEventListener("keydown", switchSection);
  }, [select]);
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
        <WindowControls />
      </header>
      <div className="automations-layout">
        <nav className="settings-nav" aria-label="Automations sections">
          {sections.map((name, index) => (
            <button key={name} type="button" ref={element => { buttons.current[index] = element; }}
              className={"settings-nav__button" + (name === section ? " is-active" : "")}
              aria-current={name === section ? "page" : undefined}
              onClick={() => select(name)}
              onKeyDown={event => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                event.preventDefault();
                select(sections[(index + (event.key === "ArrowDown" ? 1 : -1) + sections.length) % sections.length]);
              }}>{name}</button>
          ))}
        </nav>
        <main className="automations-panels">
          {error && <p role="alert">{error}</p>}
          {visited.has("Agents") && <div hidden={section !== "Agents"}><AgentsPanel onOpenThread={openThread} /></div>}
          <div hidden={section !== "Automations"}>
            <AutomationsScreen desktopApi={api} workflowTarget={destination}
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
          </div>
          {visited.has("Runs") && <div hidden={section !== "Runs"}><Runs api={api} /></div>}
          {visited.has("Approvals") && <div hidden={section !== "Approvals"}><ApprovalsPanel onOpenThread={openThread} /></div>}
        </main>
      </div>
    </div>
  );
}

function Runs({ api }: { api?: DesktopApi }) {
  const { loading, error, runs } = useAutomationRuns(api, null);
  const expansion = useExpandedIds();
  return (
    <section className="automations-content" aria-label="Runs">
      <h2>Runs</h2>
      {error ? <p role="alert">{error}</p> : loading ? <p role="status">Loading runs…</p>
        : runs.length === 0 ? <p>No runs yet.</p> : null}
      <ol className="automation-run-history">
        {runs.map(run => <AutomationRunHistoryItem key={run.id} run={run} desktopApi={api}
          expanded={expansion.isExpanded(run.id)} onToggle={() => expansion.toggle(run.id)} />)}
      </ol>
    </section>
  );
}
