import { createRoot } from "react-dom/client";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { threadTodoThreadKey } from "@pwragent/shared/contracts/thread-todos";
import type { PersonaTaskSummary } from "@pwragent/shared/persona-directory";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import { ThreadSetup } from "../src/renderer/src/components/personas/SetupProposalCard";
import { ThreadDelegations } from "../src/renderer/src/components/personas/ThreadDelegations";
import { ThreadReceiptHistory } from "../src/renderer/src/components/personas/ThreadReceiptHistory";
import { ThreadTodoStack } from "../src/renderer/src/features/thread-todos/ThreadTodoStack";
import type { ThreadTodosView } from "../src/renderer/src/features/thread-todos/thread-todos-view";
import { checkInteractiveHitTests, checkNoHorizontalOverflow } from "./ui-invariants";
import "../src/renderer/src/styles/app.css";
// The to-do card brings in factory.css. Without its companion, the shared fixture build
// splits the two and the Factory pages load them in the wrong order.
import "../src/renderer/src/features/factory/factory.css";
import "../src/renderer/src/features/factory/factory-guided-setup.css";

// The thread column under a long to-do card. Only the data is synthetic.
const params = new URLSearchParams(location.search);
const scenario = params.get("scenario") ?? "settled";
const origin = { backend: "codex", threadId: "orchard" } as const;
const at = Date.UTC(2026, 11, 22, 22, 5);
// Observed v1: Dec 22, 2026 4:24:40 PM -> 4:39:40 PM EST; v2: 4:48:09 PM -> 5:03:09 PM EST
const m4V1Created = Date.UTC(2026, 11, 22, 21, 24, 40);
const m4V1Expires = Date.UTC(2026, 11, 22, 21, 39, 40);
const m4V2Created = Date.UTC(2026, 11, 22, 21, 48, 9);
const m4V2Expires = Date.UTC(2026, 11, 22, 22, 3, 9);
const m4Target = { scope: "remote", instanceId: "m4-mini" } as const;
const agent = { backend: "codex", threadId: "01a00000-0000-7000-8000-000000000001" } as const;
const role = { roleId: "reviewer", roleSlug: "reviewer", roleName: "Release reviewer", agentMode: "isolated" } as const;

/** Version 3 applied four changes. Version 7 asked for the last one, and it was refused. */
const refused: SetupProposal = {
  id: "setup-orchard", version: 7, status: "denied", reason: "Denied by operator.", origin, createdAt: at, expiresAt: at + 900_000,
  agent: { ...agent, name: "Setup Agent" }, approvedGrants: [],
  applied: {
    version: 3, grants: ["pr_late", "route_jev", "open_ready_pr", "repair_push"],
    readback: [{ setting: "workflowId", value: "pr-late" }, { setting: "openPrAuthority", value: "auto_ready" }],
  },
  plan: {
    projectKey: "directory:/src/orchard", repositoryKey: "github.com/example/orchard", instanceId: "fixture", revision: "1", head: "abc",
    requiredGrants: ["semi_auto"], info: [], prerequisites: [],
    changes: [{ grant: "semi_auto", setting: "decisionPolicy.mode", before: "observe", after: "semi_auto" }],
  },
};
const waiting: SetupProposal = {
  ...refused, id: "setup-waiting", status: "pending", reason: undefined, createdAt: Date.now(), expiresAt: Date.now() + 900_000,
};
const m4Base: SetupProposal = {
  id: "setup-m4-mini", version: 1, status: "pending", origin, originTitle: "Configure Factory on M4 Mini",
  createdAt: m4V1Created, expiresAt: m4V1Expires, ownerNow: m4V1Created + 60_000,
  federationTarget: m4Target, ownerLabel: "M4 Mini", agent: null, approvedGrants: [],
  plan: {
    projectKey: "directory:/Users/operator/PwrAgnt", repositoryKey: "github.com/pwrdrvr/PwrAgent",
    instanceId: "m4-mini", instanceLabel: "M4 Mini", revision: "1", head: "abc",
    requiredGrants: ["track_project"], info: [], prerequisites: [],
    changes: [{ grant: "track_project", setting: "tracking", before: false, after: true }],
    optIns: [{ grant: "daily_spend", setting: "dailySpendUsd", before: 0, after: 5 }],
    spending: {
      period: "utc_day", scope: "project", currentDailyUsd: 0, offeredDailyUsd: 5, limits: [],
      codingTurns: { confirmed: false },
      requestCeilings: { threadsPerProjectDay: 24, turnsPerThreadDay: 8, decisionsPerThreadDay: 8 },
      holds: [],
    },
  },
};
const m4Expired: SetupProposal = { ...m4Base, status: "expired", ownerNow: m4V2Created };
const m4Refreshed: SetupProposal = {
  ...m4Base, version: 2, status: "pending", createdAt: m4V2Created, expiresAt: m4V2Expires, ownerNow: m4V2Created,
};
/** Every step of the workflow in one request, with a paid decision model and unconfirmed coding costs. */
const machineUsd = params.get("machine");
const grouped: SetupProposal = {
  ...waiting, id: "setup-grouped", version: 1, agent: null, applied: undefined,
  plan: {
    ...waiting.plan, requiredGrants: ["track_project", "pr_late", "route_jev", "open_ready_pr", "repair_push", "semi_auto", "model_plan"],
    codingPlan: { digest: "fixture", requiresConfirmation: true },
    changes: [
      { grant: "track_project", setting: "tracked", before: false, after: true },
      { grant: "pr_late", setting: "workflowId", before: "manual", after: "pr-late" },
      { grant: "open_ready_pr", setting: "openPrAuthority", before: "ask", after: "auto_ready" },
      { grant: "repair_push", setting: "repairAuthority", before: "ask", after: "auto_push" },
      { grant: "semi_auto", setting: "autopilotMode", before: "observe", after: "semi_auto" },
      { grant: "semi_auto", setting: "automationMode", before: "shadow", after: "live" },
      { grant: "model_plan", setting: "modelPlan", before: "Investigate: none", after: "Investigate: example-large · Review: example-small" },
      { grant: "route_jev", setting: "decisionModel", before: null, after: "jev-example" },
    ],
    optIns: [
      { grant: "daily_spend", setting: "dailySpendUsd", before: 0, after: 5 },
      { grant: "decision_calls", setting: "decisionCallsApproved", before: false, after: true },
      { grant: "coding_turns", setting: "turnMaxUsd", before: null, after: null },
    ],
    spending: {
      period: "utc_day", scope: "project", currentDailyUsd: 0, offeredDailyUsd: 5, holds: [],
      limits: [{ source: "repository", usd: 60 }, ...machineUsd ? [{ source: "machine" as const, usd: Number(machineUsd) }] : []],
      decision: { provider: "jev", model: "jev-example", account: "a1b2c3d4", bound: "operator", enabled: false, requiresRoute: true },
      codingTurns: { confirmed: false },
      requestCeilings: { threadsPerProjectDay: 24, turnsPerThreadDay: 8, decisionsPerThreadDay: 8 },
    },
  },
};
const decisions: unknown[] = [];
const remoteScenario = scenario === "m4-v1-pending" || scenario === "m4-v1-expired" || scenario === "m4-v2-refreshed";
const scenarioProposals: SetupProposal[] =
  scenario === "pending" ? [waiting]
    : scenario === "grouped" ? [grouped]
    : scenario === "m4-v1-pending" ? [m4Base]
      : scenario === "m4-v1-expired" ? [m4Expired]
        : scenario === "m4-v2-refreshed" ? [m4Refreshed]
          : [refused];

const setupAgent: PersonaTaskSummary = {
  id: JSON.stringify(["codex", agent.threadId, null]), roleSlug: "setup-agent", roleName: "Setup Agent", agentMode: "isolated",
  title: "Setup Agent", status: "completed", startedAt: at, finishedAt: at, parent: origin, child: agent,
};
const finished = (id: string, title: string, extra: Partial<PersonaTaskSummary> = {}): PersonaTaskSummary => ({
  id, ...role, title, status: "completed", startedAt: at, finishedAt: at, parent: origin, deliveryState: "delivered",
  child: { backend: "codex", threadId: "worker-" + id, turnId: "turn-" + id }, ...extra,
});
const tasks: PersonaTaskSummary[] = scenario === "delegations" ? [
  setupAgent,
  finished("notes", "Check the release notes against the merged changes and list what is missing", {
    resultExcerpt: "Two entries are missing: the keyboard fix and the new export format.",
  }),
  finished("audit", "Audit the export format"),
  finished("lost", "Confirm the signing window", { deliveryState: "uncertain" }),
  finished("live", "Draft the announcement", { status: "running", deliveryState: "pending", finishedAt: undefined }),
] : [setupAgent];

Object.assign(window, {
  pwragent: {
    listSetupProposals: async () => scenarioProposals,
    decideSetupProposal: async (input: unknown) => {
      decisions.push(input);
      return scenarioProposals[0];
    },
    onSetupProposalsChanged: () => () => undefined,
    readPersonaDirectory: async () => ({
      instanceId: "fixture", machine: "Fixture", defaults: {}, backends: [], queueDepth: {}, presets: [], roles: [],
      projects: [], relationships: [], tasks,
      workers: [{ ...agent, name: agent.threadId, status: "idle", fullAccess: false, grants: [] }],
    }),
  },
});

const todo: ThreadTodo = {
  id: "models", backend: origin.backend, threadId: origin.threadId, kind: "handoff", status: "open",
  title: "Choose the models each workflow step runs on", createdAt: at, updatedAt: at,
  detail: "The last step is held until an investigation model, a review model and a repair model are set. "
    .repeat(4),
  action: { type: "start_thread", title: "Model selection", prompt: "Compare the models. ".repeat(60), workMode: "worktree" },
} as ThreadTodo;
const key = threadTodoThreadKey(todo);
const none = async () => undefined;
const view = {
  open: [todo], openByThreadKey: new Map([[key, [todo]]]), revision: 0, runningIds: new Set(), instances: [],
  threadTitle: () => "Orchard", resolve: none, setItemChecked: none, run: none, openThread: none, openStartedThread: none,
  waits: [], waitsByThreadKey: new Map(), seenKeys: new Set(), markSeen: none, respond: none, dismissQuestion: none,
  dismissedQuestionKeys: new Set(), openWait: none, threadTitleForKey: () => "Orchard", threadProjectForKey: () => undefined,
} as unknown as ThreadTodosView;

const open = () => undefined;
const focusReply = () => document.querySelector("textarea")!.focus();
const root = document.getElementById("root")!;
createRoot(root).render(<>
  <div className="thread-view__primary">
    {params.has("todo") ? <ThreadTodoStack threadKey={key} todos={[todo]} view={view} /> : null}
    <div className="transcript-panel" style={{ padding: 24, overflow: "auto" }}>
      <p>Four of the five changes are saved. The last one needs a model for each step.</p>
    </div>
    <ThreadSetup origin={origin} ownerTarget={remoteScenario ? m4Target : undefined} onFocusComposer={focusReply} onOpenAgent={open} />
    <ThreadDelegations origin={origin} onOpenWorker={open} onJumpToResult={open} onFocusComposer={focusReply} />
    <textarea aria-label="Reply" placeholder="Reply…" rows={3} style={{ margin: 6, flex: "none" }} />
  </div>
  {params.has("details") ? <aside aria-label="Details" className="context-panel__section" style={{ width: 300, padding: 16 }}>
    <ThreadReceiptHistory origin={origin} tasks={tasks} onOpenWorker={open} />
  </aside> : null}
</>);

Object.assign(window, { setupDecisions: decisions, measureReceipts() {
  const column = root.querySelector(".thread-view__primary")!;
  const surface = "Thread receipts";
  return { bounds: checkNoHorizontalOverflow(column, { surface }), hits: checkInteractiveHitTests(column, { surface }) };
} });
