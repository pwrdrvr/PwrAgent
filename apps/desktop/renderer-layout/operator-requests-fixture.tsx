import { StrictMode, useEffect, useMemo, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationDirectorySummary, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ManageThreadDependenciesRequest, ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { TranscriptLinkProvider } from "../src/renderer/src/lib/transcript-links";
import { AppNoticeStack } from "../src/renderer/src/features/notifications/AppNoticeStack";
import { OperatorWaitsContext } from "../src/renderer/src/features/operator-requests/useOperatorRequests";
import { ContinueAfterStatus } from "../src/renderer/src/features/thread-dependencies/ContinueAfterStatus";
import { useOperatorQueue, useOperatorQueueNotices } from "../src/renderer/src/features/thread-dependencies/useContinueAfterRequests";
import { ThreadDependencyIndicatorsContext } from "../src/renderer/src/features/thread-dependencies/useThreadDependencyIndicators";
import { FixtureSidebar } from "../src/renderer/src/test/navigation-presentation-fixture";

// Continue After requests over a synthetic owner: Rail waits for Tank wagon,
// which asks the operator for a review. `?selected=tank`, `?waiters=2`,
// `?note=long`, `?platform=darwin`, `?theme=light`.
const params = new URLSearchParams(location.search);
const html = document.documentElement;
html.dataset.theme = params.get("theme") ?? "dark";
html.dataset.platform = params.get("platform") ?? "linux";
html.dataset.density = "comfortable";

const now = Date.UTC(2026, 11, 26, 12, 0);
const noop = () => undefined;
const noopAsync = async () => undefined;
const NOTE = params.get("note") === "long"
  ? `${"The PR is open and attached; a local review of the coupler changes must start before this thread can finish. ".repeat(4)}\nReview ${"a".repeat(90)}`
  : "Start a local review of PR #12. I can't start one from here.";
const long = params.get("note") === "long" ? " with a much longer title that has to wrap or clip in a narrow window" : "";

function thread(id: string, title: string, extra: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id, source: "codex", title, titleSource: "explicit", createdAt: now - 60_000, updatedAt: now - 60_000, threadStatus: "idle",
    inbox: { inInbox: false, lastSeenAt: now }, gitBranch: "main",
    linkedDirectories: [{ id: "yard", kind: "local", label: "yard", path: "/projects/yard" }], ...extra,
  };
}

let waiting: ThreadDependency[] = ["rail", ...(params.get("waiters") === "2" ? ["siding"] : [])].map((threadId, index) => {
  const condition = { backend: "codex" as const, threadId: "tank", when: "marked_done" as const, title: `Tank wagon${long}` };
  return {
    id: `wait-${threadId}`, backend: "codex", threadId, conditions: [condition], mode: "all", onFailure: "notify", status: "waiting",
    createdAt: now, updatedAt: now, evidence: [{ condition, state: "waiting", reason: "Waiting to be marked done", observedAt: now,
      hold: { note: NOTE, blockedOn: "operator", heldBy: "agent:codex:tank", heldAt: now + index } }],
  };
});
const seen = new Set<string>();
const agentListeners = new Set<(event: AgentEvent) => void>();
const queueListeners = new Set<(event: { reason: "seen" }) => void>();
const requests: ManageThreadDependenciesRequest[] = [];
Object.assign(window, { dependencyRequests: requests });
const api = {
  manageThreadDependencies: async (request: ManageThreadDependenciesRequest) => {
    requests.push(request);
    if (request.action === "active") return { dependencies: waiting };
    if (request.action === "mark_done") {
      waiting = waiting.filter((item) => item.id !== request.dependencyId);
      for (const listener of agentListeners) {
        listener({ backend: "codex", notification: { method: "thread/dependencies/updated", params: { threadId: "tank", dependencyId: request.dependencyId! } } });
      }
      return { dependencies: [] };
    }
    return {
      dependencies: waiting.filter((item) => item.threadId === request.threadId),
      dependents: waiting.filter((item) => item.conditions.some((condition) => condition.threadId === request.threadId)),
    };
  },
  onAgentEvent: (listener: (event: AgentEvent) => void) => { agentListeners.add(listener); return () => { agentListeners.delete(listener); }; },
  listOperatorRequests: async () => ({ serverRequests: [], questions: [], seenKeys: [...seen] }),
  markOperatorItemsSeen: async ({ keys }: { keys: string[] }) => {
    for (const key of keys) seen.add(key);
    for (const listener of queueListeners) listener({ reason: "seen" });
  },
  onOperatorRequestsChanged: (listener: (event: { reason: "seen" }) => void) => { queueListeners.add(listener); return () => { queueListeners.delete(listener); }; },
} as unknown as DesktopApi;

const LOCAL = { instanceId: "me" };

function Shell() {
  const [selected, setSelected] = useState(params.get("selected") ?? "yardmaster");
  const operatorRequests = useOperatorQueue(api, undefined, LOCAL);
  const { waitsByThreadKey, seenKeys, markSeen, waits } = operatorRequests;
  const asked = waits.length > 0;
  const threads = useMemo(() => [
    // What the owner marks: the thread that asks, never the one that waits.
    thread("tank", `Tank wagon${long}`, asked ? { dependencyBlocked: true } : {}),
    thread("rail", "Rail", { dependencyWaiting: true }),
    thread("siding", "Rail siding", params.get("waiters") === "2" ? { dependencyWaiting: true } : {}),
    thread("yardmaster", "Yardmaster"),
  ], [asked]);
  const directories: NavigationDirectorySummary[] = [{
    key: "directory:/projects/yard", kind: "directory", label: "yard", path: "/projects/yard",
    threadKeys: threads.map((row) => `codex:${row.id}`), needsAttentionCount: 0, latestUpdatedAt: now,
  }];
  const viewed = waitsByThreadKey.get(`codex:${selected}`);
  useEffect(() => { if (viewed?.length) markSeen(viewed.map((wait) => wait.key)); }, [viewed, markSeen]);
  const title = (key: string) => threads.find((row) => `codex:${row.id}` === key)?.title ?? key;
  const notices = useOperatorQueueNotices([], operatorRequests, { snapshot: undefined }, title, (wait) => setSelected(wait.threadId));
  const current = threads.find((row) => row.id === selected)!;
  return (
    <TranscriptLinkProvider threads={threads} activeThread={current} localInstanceId="me" onShowThread={(link) => setSelected(link.threadId)}>
      <OperatorWaitsContext.Provider value={{ waitsByThreadKey, seenKeys }}>
        <ThreadDependencyIndicatorsContext.Provider value={{ byThreadKey: operatorRequests.dependencyIndicators, open: noop }}>
          <div className="app-shell" style={{ "--sidebar-width": "340px", height: "100vh" } as CSSProperties}>
            <FixtureSidebar
              backends={[]} browseMode={params.get("lens") === "attention" ? "attention" : "directories"} directories={directories} threads={threads}
              loading={false} selectedItemKey={`codex:${selected}`} snoozeClockNow={now}
              onOpenAutomations={noop} onOpenSettings={noop} onBrowseModeChange={noop} onAttentionScopeChange={noop}
              onReactionFilterChange={noop} onDirectoryFilterChange={noop} onCreateThread={noopAsync} onOpenLaunchpad={noopAsync}
              onSelectThread={(row: { id: string }) => setSelected(row.id)}
            />
            <main className="app-main" style={{ minWidth: 0, height: "100vh" }}>
              <div className="thread-view__primary" style={{ display: "flex", flexDirection: "column", height: "100%" }}>
                <h1 data-testid="selected" style={{ margin: 0, padding: 16, fontSize: 15 }}>{current.title}</h1>
                <ContinueAfterStatus thread={current} api={api} onReview={noop} />
                <div data-testid="transcript" style={{ flex: 1, minHeight: 0, padding: 16 }}>Transcript</div>
              </div>
            </main>
            <AppNoticeStack durableNotices={notices} onDismissDurable={noop} onOpenThread={(link) => setSelected(link.threadId)} />
          </div>
        </ThreadDependencyIndicatorsContext.Provider>
      </OperatorWaitsContext.Provider>
    </TranscriptLinkProvider>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Shell /></StrictMode>);
