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
    listSetupProposals: async () => scenario === "pending" ? [waiting] : [refused],
    decideSetupProposal: async () => refused,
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
    <ThreadSetup origin={origin} onFocusComposer={focusReply} onOpenAgent={open} />
    <ThreadDelegations origin={origin} onOpenWorker={open} onJumpToResult={open} onFocusComposer={focusReply} />
    <textarea aria-label="Reply" placeholder="Reply…" rows={3} style={{ margin: 6, flex: "none" }} />
  </div>
  {params.has("details") ? <aside aria-label="Details" className="context-panel__section" style={{ width: 300, padding: 16 }}>
    <ThreadReceiptHistory origin={origin} tasks={tasks} onOpenWorker={open} />
  </aside> : null}
</>);

Object.assign(window, { measureReceipts() {
  const column = root.querySelector(".thread-view__primary")!;
  const surface = "Thread receipts";
  return { bounds: checkNoHorizontalOverflow(column, { surface }), hits: checkInteractiveHitTests(column, { surface }) };
} });
