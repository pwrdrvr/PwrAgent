import { expect, it, onTestFinished, vi } from "vitest";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import { connectFactoryBoardRow } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { FactoryBoardChecks, installFactoryBoardSource } from "../factory/factory-board-checks";
import { raiseFactoryRunNotice } from "../factory/factory-run-notice";
import { connectOwnerPort } from "../federation/connect-owner";
import { createFactoryWorkflowRunStorage } from "../storage/factory-admission-storage";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, thread, topology } from "./helpers/connect-topology";
import { desk, fakeVoice, talk } from "./helpers/phone-voice";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const host = vi.hoisted(() => ({} as { db: ReturnType<typeof openInMemoryStateDb>; todos: ThreadTodoService }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
vi.mock("../thread-todos/thread-todo-runtime", () => ({ getThreadTodoService: () => host.todos }));
vi.mock("../state/app-state", async original => ({
  ...await original<typeof import("../state/app-state")>(), getAppStateDb: () => host.db,
}));

// Production notice creation, SQLite, scheduler observation, Connect owner,
// peer relay and voice director. Only the call's microphone and AI are fixtures.
it("links a real owner notice to its exact Inbox item, withholds project-only links and reports a saved budget hold", async () => {
  host.db = openInMemoryStateDb();
  onTestFinished(() => { host.db.close(); });
  host.todos = new ThreadTodoService({ store: new ThreadTodoStore(host.db), now: () => 12345 });
  const projectKey = "directory:/private/app";
  const work = { threadId: thread.id, backend: "codex" as const };
  for (const id of ["linked", "summary"]) {
    raiseFactoryRunNotice(host.todos, { projectKey, repository: "example/app", id,
      threads: id === "linked" ? { builder: buildThreadUrl(work) } : {} },
    { key: "factory-merged-" + id, title: "Merged " + id, detail: "Confidential launch evidence" });
  }
  const card = host.todos.list({ status: "open" }).find(todo => todo.threadId === work.threadId)!;
  const until = Date.now() + 30_000;
  createFactoryWorkflowRunStorage(host.db).upsert({
    ...work, workflowId: "pr-late", updatedAt: 12, done: [], resumedGates: [], heldUntil: until,
    log: [{ at: 12, event: "note", stepId: "review", stepLabel: "Review", detail: "Private budget accounting" }],
  });
  const lease = () => "home";
  const checks = new FactoryBoardChecks(lease);
  checks.observeEnrollment([]);
  checks.begin(projectKey, "inventory", 120_000)("clear");
  onTestFinished(installFactoryBoardSource({
    checks, lease, config: () => ({ tracking: { [projectKey]: true } }), polling: () => true,
    delivery: () => undefined, runs: () => [],
  }));
  const port = connectOwnerPort({ onEvent: () => () => {} } as unknown as Parameters<typeof connectOwnerPort>[0],
    {} as Parameters<typeof connectOwnerPort>[1]);
  const voice = fakeVoice();
  const [m2] = ownerIds;
  const { gateway, reads, owners } = await topology(gatewayId, [m2], id => {
    if (id !== m2) return { inbox: desk().inbox, factoryBoard: () => ({ rows: [], total: 0 }) };
    return {
      index: async () => ({ coverage: { state: "complete" },
        threads: [{ id: thread.id, source: work.backend, title: "Fix", titleSource: "derived",
          linkedDirectories: [], inbox: { inInbox: false } }],
        directories: [{ key: projectKey, label: "App", path: "/private/app", kind: "directory",
          needsAttentionCount: 0, threadKeys: ["codex:" + thread.id] }],
      }),
      inbox: { ...desk().inbox, todos: port.inbox!.todos, todo: port.inbox!.todo }, factoryBoard: port.factoryBoard,
    };
  }, { voice: voice.port, ownerName: () => "M4" }, ["M2"]);
  const owner = owners[0]!;
  const signal = new AbortController().signal;
  const records = await port.factoryBoard!(await owner.owner.index(signal), port.inbox!.todos(), signal);
  for (const row of records.rows) expect(decodeValue(connectFactoryBoardRow, encodeValue(connectFactoryBoardRow, row))).toEqual(row);
  gateway.grants.set(m2, 3);
  owner.grants.set(gatewayId, 3);
  await link(gateway, owner, 21);
  const phone = await connectPhone(gateway, reads, 3n, undefined, true, 21);
  const request = tuple(11, tuple("feed", "connect-factory-board"), undefined, 200);
  const raw = await phone.viewer.read("collection.read", request, m2);
  const rows = (raw.get(6) as unknown[]).map(row => decodeValue(connectFactoryBoardRow, row));
  expect(JSON.stringify(rows)).not.toMatch(/private|confidential/i);
  expect(rows.find(row => row.kind === "workflow")).toMatchObject({ state: "held", detail: "Waiting for budget.", until });
  expect(rows.filter(row => row.kind === "notice")).toHaveLength(2);
  expect(rows.find(row => row.kind === "notice" && !row.todoId)?.thread).toBeUndefined();
  expect(rows.find(row => row.todoId === card.id)).toMatchObject({ thread: work, state: "needs_you" });
  await talk(phone);
  const result = await voice.tool("factory_status", { project: "App" });
  const key = operatorTodoItemKey(card.id);
  expect(result.value.items.filter((row: { inboxKey?: string }) => row.inboxKey)).toEqual([
    expect.objectContaining({ instanceId: m2, inboxKey: key, threadId: work.threadId }),
  ]);
  expect(result.value.items).toContainEqual(expect.objectContaining({ state: "held", retryAtMs: until, latestStep: "Review" }));
  const detail = await voice.tool("read_waiting", { instanceId: m2, key });
  expect(detail.ok).toBe(true);
  expect(JSON.stringify(detail.value)).toContain("Merged linked");
  expect(host.todos.list({ status: "open" })).toHaveLength(2);
});
