import { expect, it, onTestFinished, vi } from "vitest";
import { type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { connectOwnerPort } from "../federation/connect-owner";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import { connectCallVersion, decodeInboxReply, encodeInboxCall } from "@pwragent/shared/contracts/pwf3-registry";
import { tuple, threadTodos, todoActionDispatch, fields } from "../../../../../packages/federation/relay/viewer";
import { link, thread, topology } from "./helpers/connect-topology";
import { connectPhone } from "./helpers/connect-phone";

const running = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("../thread-todos/thread-todo-runtime", () => ({ getThreadTodoService: () => running.service }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const request = tuple(11, tuple("feed", "connect-factory"), undefined, 200);

it("requires both links to understand the Factory projection without changing ordinary to-dos", () => {
  expect(connectCallVersion("collection.read", tuple(11, tuple("feed", "connect")))).toBe(7);
  expect(connectCallVersion("collection.read", request)).toBe(19);
});

it("reads only visible open proposals and thread steps on the selected computer, even with colliding IDs", async () => {
  const { gateway, owners, reads } = await topology();
  for (const computer of [gateway, ...owners]) {
    const card = { backend: "codex", threadId: thread.id, kind: "handoff", title: computer.id, id: "card",
      key: "dream-build-lint", status: "open", updatedAt: 42, detail: "12 runs, 3 failures. Estimated savings $4.",
      sourceProject: { key: "/private/repo", path: "/private/repo", label: "Repo" }, targetProject: { key: "/private/dest", path: "/private/dest", label: "Dest" },
      action: { type: "start_thread", prompt: "private prompt", workMode: "worktree" } } as ThreadTodo;
    computer.owner.todos!.list = () => [card, { ...card, id: "other", key: "unrelated" },
      { ...card, threadId: "hidden", id: "hidden" }, { ...card, id: "closed", status: "done" }];
    if (computer === gateway) continue;
    gateway.grants.set(computer.id, 3);
    computer.grants.set(gateway.id, 3);
    await link(gateway, computer, computer === owners[0] ? 19 : 18);
  }
  const { viewer } = await connectPhone(gateway, reads, 3n);
  for (const remote of [undefined, owners[0]!.id]) {
    const rows = (await viewer.read("collection.read", request, remote)).get(6) as Map<number, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.get(2)).toBe(remote ?? gateway.id);
    expect(rows[0]!.get(4)).toBe("Dest");
    expect(rows[0]!.get(6)).toContain("3 failures");
    expect(rows[0]!.get(7)).toBe("card");
    expect(JSON.stringify(rows, (_, value) => value instanceof Map ? Object.fromEntries(value) : typeof value === "bigint" ? Number(value) : value))
      .not.toMatch(/private/);
  }
  await expect(viewer.read("collection.read", request, owners[1]!.id)).rejects.toThrow();
  expect((await threadTodos(viewer, undefined, owners[1]!.id)).get(6)).toHaveLength(2);
});

// Exercise the production card store, gateway, Inbox review, prompt binding,
// receipt and resolve. Only the final provider launch is replaced.
it("replays an accepted worktree repair once on its target project behind a gateway", async () => {
  const db = openInMemoryStateDb();
  onTestFinished(() => { db.close(); });
  const service = new ThreadTodoService({ store: new ThreadTodoStore(db), now: () => 1000 });
  running.service = service;
  const startThread = vi.fn(async () => ({ backend: "codex" as const, threadId: "new" }));
  service.setRunners({ startThread, mergePullRequest: vi.fn() });
  const targetProject = { key: "dest", path: "/work/dest", label: "Shop" };
  const prompt = "Eliminate repeat checks. ".repeat(60);
  const { todo } = service.add({ backend: "codex", threadId: thread.id,
    sourceProject: { key: "source", path: "/work/source", label: "Source" }, targetProject,
    input: { title: "Improve checks", key: "dream-build-repair", action: {
      type: "start_thread", workMode: "worktree", prompt, executionMode: "default",
    } },
  });
  const port = connectOwnerPort({ onEvent: () => () => {} } as unknown as Parameters<typeof connectOwnerPort>[0],
    {} as Parameters<typeof connectOwnerPort>[1]);
  const { gateway, owners, reads } = await topology(undefined, undefined, () => ({
    todos: port.todos, inbox: { ...port.inbox!, requests: () => ({ serverRequests: [], questions: [] }), dependencies: () => [] },
  }));
  const owner = owners[0]!;
  gateway.grants.set(owner.id, 7);
  owner.grants.set(gateway.id, 7);
  await link(gateway, owner, 19);
  const { viewer } = await connectPhone(gateway, reads, 15n);
  const page = await viewer.read("collection.read", request, owner.id);
  const [row] = page.get(6) as Map<number, unknown>[];
  expect(row!.get(7)).toBe(todo.id);
  const item = fields(encodeInboxCall({ tag: "item", key: operatorTodoItemKey(todo.id) }));
  const detail = decodeInboxReply("item", await viewer.read("connect.inbox", item, owner.id)).todo!;
  expect(detail.prompt).toBe(prompt);
  expect(detail.sections).toContainEqual({ kind: "fact", label: "Workspace", text: "New worktree" });
  const dispatch = (n: number, digest: Uint8Array) => todoActionDispatch(owner.id, thread,
    "10000000-0000-4000-8000-00000000000" + n, Date.now(), todo.id, todo.updatedAt, "start_thread",
    tuple("default", "daybreakBlue", digest, "default", "none"));
  await expect(viewer.read("command.dispatch", await dispatch(1, new Uint8Array(32)), owner.id)).rejects.toThrow();
  expect(startThread).not.toHaveBeenCalled();
  const command = await dispatch(2, detail.promptHash!);
  await viewer.read("command.dispatch", command, owner.id);
  await viewer.read("command.dispatch", command, owner.id);
  expect(startThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    project: targetProject, crossProject: true, action: expect.objectContaining({ prompt, workMode: "worktree" }),
  }));
  expect(service.get(todo.id).status).toBe("done");
  expect((await viewer.read("collection.read", request, owner.id)).get(6)).toEqual([]);
});

it("projects a current hold and completed steps without another thread's state or raw log entries", async () => {
  const now = Date.now();
  const run = {
    backend: "codex" as const, workflowId: "test", threadId: thread.id, done: [], resumedGates: [],
    updatedAt: now, heldUntil: now + 60000, log: [
      { stepId: "test", stepLabel: "Checks", at: now - 10, event: "passed" as const, detail: "private output" },
      { stepId: "review", stepLabel: "Review", at: now, event: "note" as const, detail: "Waiting for budget" },
    ],
  };
  const factoryRuns = vi.fn(() => [run, { ...run, threadId: "unlisted" }]);
  const { gateway, reads } = await topology(undefined, [], () => ({ factoryRuns }));
  const { viewer } = await connectPhone(gateway, reads, 3n);
  const rows = (await viewer.read("collection.read", request)).get(6) as Map<number, unknown>[];
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  expect([row.get(6), row.get(8), row.get(9), Number(row.get(10))]).toEqual([
    "Review · Waiting for budget", "held", ["Checks · passed", "Review · note"], run.heldUntil,
  ]);
  expect(factoryRuns).toHaveBeenCalledTimes(1);
  const older = await connectPhone(gateway, reads, 3n, undefined, true, 18);
  await expect(older.viewer.read("collection.read", request)).rejects.toThrow();
  expect(factoryRuns).toHaveBeenCalledTimes(1);
});
