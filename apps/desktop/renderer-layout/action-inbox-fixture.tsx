import { type CSSProperties, StrictMode, useMemo, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { ListOperatorRequestsResponse, OperatorServerRequest } from "@pwragent/shared/contracts/operator-requests";
import { threadTodoThreadKey, type ThreadTodo, type ThreadTodoProject } from "@pwragent/shared/contracts/thread-todos";
import { buildOperatorWaits } from "@pwragent/shared/operator-waits";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import { InboxFleetStore, type InboxFleetApi, type InboxFleetPeer } from "../src/renderer/src/features/thread-todos/inbox-fleet";
import { ThreadTodosPanel } from "../src/renderer/src/features/thread-todos/ThreadTodosPanel";
import type { ThreadTodosView } from "../src/renderer/src/features/thread-todos/thread-todos-view";

// The To-dos panel's All list over made-up computers. `?theme=light`,
// `?width=280`, `?scene=quiet` (nothing waits, some computers away),
// `?text=long`, `?thread=l1` (the thread on screen).
const params = new URLSearchParams(location.search);
const html = document.documentElement;
html.dataset.theme = params.get("theme") ?? "dark";
html.dataset.platform = "darwin";
html.dataset.density = "comfortable";
const quiet = params.get("scene") === "quiet";
const long = params.get("text") === "long" ? ` ${"unbroken".repeat(12)} and then a title that runs on` : "";

const now = Date.now();
const minutes = (count: number) => now - count * 60_000;
const project = (name: string, owner = "acme"): ThreadTodoProject =>
  ({ key: `directory:/work/${name}`, label: name, path: `/work/${name}`, repositoryKey: `github.com/${owner}/${name}` });
const on = (instanceId?: string) => instanceId ? { federationTarget: { scope: "remote" as const, instanceId } } : {};
const card = (id: string, threadTitle: string, title: string, age: number, extra: Partial<ThreadTodo>, owner?: string): ThreadTodo => ({
  id, backend: "codex", threadId: `thread-${id}`, threadTitle: threadTitle + long, title: title + long, kind: "handoff", status: "open",
  createdAt: minutes(age), updatedAt: minutes(age), ...on(owner), ...extra,
});
const approval = (id: string, threadTitle: string, command: string, age: number, owner?: string): OperatorServerRequest => ({
  backend: "codex", threadTitle: threadTitle + long, createdAt: minutes(age), ...on(owner), notification: {
    method: "item/commandExecution/requestApproval",
    params: { threadId: `thread-${id}`, turnId: "turn", requestId: id, command, cwd: "/work/storefront", reason: "Needs access outside the workspace" },
  } as AppServerPendingRequestNotification,
});

const local = {
  todos: quiet ? [] : [
    card("l1", "Ship the checkout redesign", "Start a thread to audit the receipt emails", 38, {
      sourceProject: project("storefront"), detail: "The redesign changed the totals block.",
      action: { type: "start_thread", prompt: "Audit every receipt email against the new totals block.\n\nList each template that still reads the old fields, then open one PR.", title: "Audit receipt emails" } }),
    card("l2", "Orders retry storm", "Merge the retry fix once CI is green", 190, { kind: "reminder", sourceProject: project("orders"),
      items: [{ id: "s1", text: "Rebase", checked: true }, { id: "s2", text: "Wait for CI", checked: false }, { id: "s3", text: "Merge", checked: false }] }),
  ],
  requests: quiet ? [] : [approval("l3", "Refresh the staging data", "pnpm db:migrate --env staging", 4)],
};
const remote: Record<string, { todos: ThreadTodo[]; requests: OperatorServerRequest[]; questions: ListOperatorRequestsResponse["questions"] }> = {
  mini: {
    requests: quiet ? [] : [approval("m1", "Regional queue", "terraform apply -target=module.queue", 12, "mini")],
    questions: quiet ? [] : [{ backend: "codex", threadId: "thread-m2", threadTitle: `Move orders to the regional queue${long}`, messageId: "m2",
      createdAt: minutes(65), questions: [{ title: "Which region should the new queue use?", options: ["us-east-1", "eu-west-1"] }], ...on("mini") }],
    todos: [],
  },
  linux: { requests: [], questions: [], todos: quiet ? [] : [
    card("x1", "Nightly importer", "Review the importer's new schema", 1_500, { kind: "review", sourceProject: project("orders", "northwind"),
      action: { type: "start_review" } }, "linux")] },
  old: { requests: [], questions: [], todos: [] },
};
const projects: Record<string, string> = { "thread-m1": "orders", "thread-m2": "orders" };

const peer = (instanceId: string, label: string, extra: Partial<InboxFleetPeer> = {}): InboxFleetPeer =>
  ({ instanceId, label, status: "connected", capabilities: ["thread_detail", "pending_request_control"], ...extra });
const peers = [peer("mini", "Mac mini"), peer("linux", "Build box"), peer("travel", "Travel laptop", { status: "connecting" }),
  peer("attic", "Attic server", { status: "degraded" }), peer("old", "Studio display Mac", { capabilities: ["thread_detail"] })];
const answered: unknown[] = [];
Object.assign(window, { answered });
const api = {
  listOperatorRequests: async ({ federationTarget }: { federationTarget: { instanceId: string } }) => {
    const { requests, questions } = remote[federationTarget.instanceId]!;
    return { serverRequests: requests, questions, seenKeys: [] };
  },
  listThreadTodos: async ({ federationTarget }: { federationTarget: { instanceId: string } }) => ({ todos: remote[federationTarget.instanceId]!.todos }),
  getNavigationQueryPage: async ({ query }: { query: { identities: { threadId: string }[] } }) => ({ entries: query.identities.map(({ threadId }) =>
    ({ row: { id: threadId, source: "codex", linkedDirectories: [], checkoutProject: project(projects[threadId] ?? "orders") } })) }),
} as unknown as InboxFleetApi;
const fleet = new InboxFleetStore(api);
fleet.setPeers(peers);

const listeners = new Set<() => void>();
let waits = buildOperatorWaits({ serverRequests: local.requests, questions: [], seenKeys: [] });
const seen = new Set<string>();
const noopAsync = async () => undefined;

function Panel() {
  const current = useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => waits);
  const view = useMemo<ThreadTodosView>(() => ({
    open: local.todos, openByThreadKey: new Map(local.todos.map((entry) => [threadTodoThreadKey(entry), [entry]])), revision: 0,
    runningIds: new Set(), instances: peers.map(({ instanceId, label }) => ({ instanceId, label })), localMachine: { instanceId: "me", label: "This Mac" },
    threadTitle: (entry) => entry.threadTitle ?? "Untitled thread", resolve: noopAsync, run: noopAsync, setItemChecked: noopAsync,
    openThread: () => undefined, openStartedThread: () => undefined, waits: current, waitsByThreadKey: new Map(), seenKeys: seen, markSeen: () => undefined,
    respond: async (wait, response) => {
      answered.push([wait.key, response]);
      const owner = wait.federationTarget?.instanceId;
      if (owner) remote[owner]!.requests = [];
      else waits = [];
      for (const listener of listeners) listener();
    },
    dismissQuestion: noopAsync, dismissedQuestionKeys: new Set(), openWait: () => undefined, answerQuestion: async () => true,
    threadTitleForKey: (key, title) => title ?? (key === "codex:thread-l3" ? "Refresh the staging data" : "Untitled thread"),
    threadProjectForKey: (key) => key === "codex:thread-l3" ? { key: "directory:/work/storefront", label: "storefront", repositoryKeys: ["github.com/acme/storefront"] } : undefined,
    fleet,
  }), [current]);
  return (
    <div
      className="context-rail is-open"
      style={{ position: "static", maxWidth: "none", height: "100vh", "--context-rail-effective": `${params.get("width") ?? 360}px` } as CSSProperties}
    >
      <div className="context-panel">
        <div className="context-panel__inner" style={{ height: "100%" }}>
          <ThreadTodosPanel view={view} threadKey={`codex:${params.has("thread") ? `thread-${params.get("thread")}` : "elsewhere"}`} projectKey="directory:/work/storefront" />
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Panel /></StrictMode>);
