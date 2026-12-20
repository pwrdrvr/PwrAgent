import { describe, expect, it, vi } from "vitest";
import type { AppServerBackendKind, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";

const fixture = vi.hoisted(() => ({
  cards: [] as ThreadTodo[],
  listThreads: vi.fn(async (_params: Record<string, unknown>): Promise<AppServerThreadSummary[]> => []),
  resolveLocalTodoOwner: vi.fn(async (_params: { backend: AppServerBackendKind; threadId: string }): Promise<AppServerThreadSummary | undefined> => undefined),
  managed: new Set<string>(),
  readManagedFull: vi.fn(() => fixture.managed),
  readManagedScoped: vi.fn((keys: readonly string[]) => new Set(keys.filter((key) => fixture.managed.has(key)))),
  loadIndex: vi.fn(),
  raisePlan: vi.fn(async (_registry: unknown, thread: { threadId: string }, plan: { title: string }) => ({
    id: "plan-card", backend: "codex", threadId: thread.threadId, key: "plan", kind: "reminder", status: "open",
    title: `Plan: ${plan.title}`, createdAt: 1, updatedAt: 1,
  })),
}));

vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({
    listThreads: fixture.listThreads,
    isIncompleteThreadList: () => false,
    resolveLocalTodoOwner: fixture.resolveLocalTodoOwner,
  }),
}));
vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => ({
    readManagedSubAgentThreadKeys: fixture.readManagedFull,
    readManagedSubAgentThreadKeysForOwners: fixture.readManagedScoped,
  }),
}));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: fixture.loadIndex }));
vi.mock("../thread-todos/thread-todo-runtime", () => ({
  getThreadTodoService: () => ({
    list: () => fixture.cards,
    get: (id: string) => fixture.cards.find((todo) => todo.id === id),
    setItemsChecked: ({ id }: { id: string }) => fixture.cards.find((todo) => todo.id === id),
    withDispatchDefaults: async (todos: ThreadTodo[]) => todos,
    mergeMethodPreferences: () => ({}),
  }),
  listThreadTodoProjects: vi.fn(),
  raiseThreadTodoPlan: fixture.raisePlan,
  setThreadTodoProject: vi.fn(),
}));
vi.mock("../thread-reviews/thread-review-runtime", () => ({ getThreadReviewService: () => ({ list: () => [] }) }));

import { localThreadTodoOperations } from "../thread-todos/thread-todo-operations";

function card(threadId: string, createdAt: number, overrides: Partial<ThreadTodo> = {}): ThreadTodo {
  return {
    id: `card-${threadId}`, backend: "codex", threadId, kind: "reminder", status: "open",
    title: `Card for ${threadId}`, createdAt, updatedAt: createdAt, ...overrides,
  };
}

function thread(id: string, overrides: Partial<AppServerThreadSummary> = {}): AppServerThreadSummary {
  return { id, source: "codex", title: `Thread ${id}`, ...overrides } as AppServerThreadSummary;
}

describe("listing To-dos on their owner", () => {
  it("checks cards against the lightweight provider listing without loading the navigation index", async () => {
    fixture.cards = [card("active", 3), card("archived", 2), card("private", 1)];
    fixture.managed = new Set(["codex:private"]);
    fixture.listThreads.mockClear();
    fixture.resolveLocalTodoOwner.mockClear();
    fixture.readManagedFull.mockClear();
    fixture.readManagedScoped.mockClear();
    fixture.listThreads.mockResolvedValue([
      thread("active", { title: "Active thread" }),
      thread("archived", { archivedAt: 5 }),
      thread("private"),
    ]);

    const response = await localThreadTodoOperations.listTodos({ status: "open" });

    expect(response.todos.map((todo) => [todo.threadId, todo.threadTitle])).toEqual([["active", "Active thread"]]);
    // The sidebar and To-dos share the lightweight listing policy.
    expect(fixture.listThreads).toHaveBeenCalledTimes(1);
    expect(fixture.listThreads.mock.calls[0]![0]).toEqual({
      callerReason: "thread-todo-owners",
      enrichDirectories: false,
      skipPendingDirectoryEnrichment: true,
    });
    expect(fixture.readManagedScoped).toHaveBeenCalledExactlyOnceWith(["codex:active", "codex:archived", "codex:private"]);
    expect(fixture.readManagedFull).not.toHaveBeenCalled();
    expect(fixture.resolveLocalTodoOwner).not.toHaveBeenCalled();
    expect(fixture.loadIndex).not.toHaveBeenCalled();
  });

  it("resolves a single-thread open query via targeted owner and managed lookups without scanning inventory", async () => {
    fixture.cards = [card("active", 3), card("active", 2, { id: "card-active-2" })];
    fixture.managed = new Set();
    fixture.listThreads.mockClear();
    fixture.resolveLocalTodoOwner.mockClear();
    fixture.readManagedFull.mockClear();
    fixture.readManagedScoped.mockClear();
    fixture.resolveLocalTodoOwner.mockResolvedValue(thread("active", { title: "Active thread" }));

    const response = await localThreadTodoOperations.listTodos({
      status: "open",
      backend: "codex",
      threadId: "active",
    });

    expect(response.todos.map((todo) => [todo.id, todo.threadTitle])).toEqual([
      ["card-active", "Active thread"],
      ["card-active-2", "Active thread"],
    ]);
    expect(fixture.resolveLocalTodoOwner).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "active" });
    expect(fixture.readManagedScoped).toHaveBeenCalledExactlyOnceWith(["codex:active"]);
    expect(fixture.readManagedFull).not.toHaveBeenCalled();
    expect(fixture.listThreads).not.toHaveBeenCalled();
    expect(fixture.loadIndex).not.toHaveBeenCalled();
  });

  it("excludes archived, federated, missing, and managed sub-agent owners on single-thread queries", async () => {
    fixture.listThreads.mockClear();
    fixture.resolveLocalTodoOwner.mockClear();
    fixture.readManagedFull.mockClear();
    fixture.readManagedScoped.mockClear();

    // Managed sub-agent: filtered before any provider lookup.
    fixture.cards = [card("private", 1)];
    fixture.managed = new Set(["codex:private"]);
    expect((await localThreadTodoOperations.listTodos({ status: "open", backend: "codex", threadId: "private" })).todos).toEqual([]);
    expect(fixture.readManagedScoped).toHaveBeenCalledExactlyOnceWith(["codex:private"]);
    expect(fixture.resolveLocalTodoOwner).not.toHaveBeenCalled();
    expect(fixture.listThreads).not.toHaveBeenCalled();

    // Archived owner
    fixture.managed = new Set();
    fixture.cards = [card("archived", 1)];
    fixture.resolveLocalTodoOwner.mockResolvedValueOnce(thread("archived", { archivedAt: 10 }));
    expect((await localThreadTodoOperations.listTodos({ status: "open", backend: "codex", threadId: "archived" })).todos).toEqual([]);

    // Federated owner
    fixture.cards = [card("peer-thread", 1)];
    fixture.resolveLocalTodoOwner.mockResolvedValueOnce({
      ...thread("peer-thread"),
      federation: { instanceLabel: "Peer" },
    } as AppServerThreadSummary);
    expect((await localThreadTodoOperations.listTodos({ status: "open", backend: "codex", threadId: "peer-thread" })).todos).toEqual([]);

    // Missing owner
    fixture.cards = [card("missing", 1)];
    fixture.resolveLocalTodoOwner.mockResolvedValueOnce(undefined);
    expect((await localThreadTodoOperations.listTodos({ status: "open", backend: "codex", threadId: "missing" })).todos).toEqual([]);

    expect(fixture.readManagedFull).not.toHaveBeenCalled();
    expect(fixture.listThreads).not.toHaveBeenCalled();
  });

  it("propagates targeted owner lookup failures instead of hiding cards", async () => {
    fixture.cards = [card("broken", 1)];
    fixture.managed = new Set();
    fixture.resolveLocalTodoOwner.mockRejectedValueOnce(new Error("Owner lookup failed"));

    await expect(localThreadTodoOperations.listTodos({
      status: "open",
      backend: "codex",
      threadId: "broken",
    })).rejects.toThrow("Owner lookup failed");
  });

  it("reads no listing when there are no cards", async () => {
    fixture.cards = [];
    fixture.listThreads.mockClear();
    fixture.resolveLocalTodoOwner.mockClear();
    fixture.readManagedFull.mockClear();
    fixture.readManagedScoped.mockClear();
    expect((await localThreadTodoOperations.listTodos({ status: "open" })).todos).toEqual([]);
    expect(fixture.listThreads).not.toHaveBeenCalled();
    expect(fixture.resolveLocalTodoOwner).not.toHaveBeenCalled();
    expect(fixture.readManagedFull).not.toHaveBeenCalled();
    expect(fixture.readManagedScoped).not.toHaveBeenCalled();
  });

  it("returns a single thread's completed to-dos even if the thread is archived without scanning owners", async () => {
    const archivedDone: ThreadTodo = {
      ...card("archived", 2),
      kind: "handoff",
      status: "done",
      resolvedAt: 4,
      startedThread: { backend: "codex", threadId: "child-1" },
    };
    fixture.cards = [archivedDone];
    fixture.managed = new Set();
    fixture.listThreads.mockClear();
    fixture.resolveLocalTodoOwner.mockClear();
    fixture.listThreads.mockResolvedValue([thread("archived", { archivedAt: 5 })]);

    const scoped = await localThreadTodoOperations.listTodos({
      status: "done",
      backend: "codex",
      threadId: "archived",
    });
    expect(scoped.todos).toEqual([archivedDone]);
    expect(fixture.listThreads).not.toHaveBeenCalled();
    expect(fixture.resolveLocalTodoOwner).not.toHaveBeenCalled();

    // Unscoped completed listing still filters archived threads out of the global panel.
    const globalDone = await localThreadTodoOperations.listTodos({ status: "done" });
    expect(globalDone.todos).toEqual([]);
    expect(fixture.listThreads).toHaveBeenCalledTimes(1);
  });
});

describe("raising a started thread's plan for a peer", () => {
  const valid = { backend: "codex" as const, threadId: "peer-child", title: "Smoke test", items: [" Run lint ", "Ship"] };

  it("raises the trimmed steps on the named thread", async () => {
    await expect(localThreadTodoOperations.raisePlan(valid)).resolves.toMatchObject({ todo: { key: "plan" } });
    expect(fixture.raisePlan).toHaveBeenLastCalledWith(expect.anything(), { backend: "codex", threadId: "peer-child" },
      { title: "Smoke test", items: ["Run lint", "Ship"] });
  });

  it("clips an overlong title instead of refusing a plan the thread was already told about", async () => {
    await localThreadTodoOperations.raisePlan({ ...valid, title: "x".repeat(200) });
    expect(fixture.raisePlan.mock.lastCall?.[2]).toMatchObject({ title: "x".repeat(120) });
  });

  it.each([
    ["an unknown backend", { backend: "other" }],
    ["no thread", { threadId: " " }],
    ["no title", { title: "" }],
    ["no steps", { items: [] }],
    ["a blank step", { items: ["Run lint", " "] }],
    ["too many steps", { items: Array.from({ length: 21 }, (_, index) => `Step ${index}`) }],
  ])("refuses %s", async (_name, change) => {
    fixture.raisePlan.mockClear();
    await expect(localThreadTodoOperations.raisePlan({ ...valid, ...change } as never)).rejects.toThrow();
    expect(fixture.raisePlan).not.toHaveBeenCalled();
  });
});

it("accepts only acknowledgement of the exact open start prerequisite at the owner", () => {
  for (const status of ["open", "done"] as const) {
    for (const actionType of ["start_thread", "send_message"] as const) {
      for (const checked of [false, true]) {
        for (const prerequisite of [false, true]) {
          for (const currentText of ["Clone repository", "Changed requirement"]) {
            for (const currentTime of [1, 2]) {
              const todo = card("owner", currentTime, { status,
                action: actionType === "start_thread" ? { type: actionType, prompt: "Work" } : undefined,
                items: [{ id: "requirement", text: currentText, checked, ...(prerequisite ? { prerequisite: true as const } : {}) }],
              });
              fixture.cards = [todo];
              const run = () => localThreadTodoOperations.setItemChecked({ id: todo.id, itemId: "requirement", checked: true,
                prerequisiteAcknowledgement: { text: "Clone repository", updatedAt: 1 } });
              const eligible = status === "open" && actionType === "start_thread" && !checked
                && prerequisite && currentText === "Clone repository" && currentTime === 1;
              if (eligible) expect(run().todo).toBe(todo);
              else expect(run).toThrow("This prerequisite changed");
            }
          }
        }
      }
    }
  }
});
