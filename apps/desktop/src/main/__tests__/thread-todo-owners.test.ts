import { describe, expect, it, vi } from "vitest";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { ThreadTodoFeed } from "../thread-todos/thread-todo-feed";
import { listLocalTodoOwnerThreads } from "../thread-todos/thread-todo-operations";
import { listThreadTodosForAvailableOwners } from "../thread-todos/thread-todo-owners";

const listThreads = vi.hoisted(() => vi.fn());
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({ listThreads, isIncompleteThreadList: () => false }),
}));

function todo(id: string, overrides: Partial<ThreadTodo> = {}): ThreadTodo {
  return { id, backend: "codex", threadId: id, kind: "review", status: "open",
    title: `Review ${id}`, createdAt: 1, updatedAt: 1, ...overrides };
}

describe("To-do owner eligibility", () => {
  it.each([false, true])("seeds from complete owner metadata without checkout work (pending enrichment: %s)", async (pending) => {
    const card = todo("owner");
    const lookupCheckout = vi.fn();
    const joinEnrichment = vi.fn();
    listThreads.mockImplementation(async (params: { enrichDirectories?: boolean; skipPendingDirectoryEnrichment?: boolean }) => {
      if (params.enrichDirectories) lookupCheckout();
      else if (pending && !params.skipPendingDirectoryEnrichment) joinEnrichment();
      return [{ id: card.threadId, source: card.backend, title: "Live title" }];
    });
    const feed = new ThreadTodoFeed({
      readOpenCards: () => [card],
      loadOwners: listLocalTodoOwnerThreads,
      managedThreadKeys: () => new Set(),
      withDispatchDefaults: async (todos) => todos,
      mergeMethods: () => ({ defaultMethod: "squash", byProject: {} }),
    }, () => {});

    expect((await feed.snapshot()).todos).toEqual([{ ...card, threadTitle: "Live title" }]);
    expect(lookupCheckout).toHaveBeenCalledTimes(0);
    expect(joinEnrichment).toHaveBeenCalledTimes(0);
  });

  it("excludes archived and missing owners, including an archive missed while the app was closed", async () => {
    const cards = [todo("active"), todo("archived", { backend: "acp:grok" }), todo("missing"),
      todo("archived-reminder", { kind: "reminder", threadId: "archived", backend: "acp:grok" })];
    const loadOwners = vi.fn(async () => [
      { id: "active", source: "codex" as const, title: "Active review" },
      { id: "archived", source: "acp:grok" as const, title: "Show reserve when primary plan exhausted", archivedAt: 2 },
    ]);
    expect(await listThreadTodosForAvailableOwners(cards, loadOwners)).toEqual([
      { ...cards[0], threadTitle: "Active review" },
    ]);
    expect(loadOwners).toHaveBeenCalledTimes(1);
    // Projection must not manufacture a resolution or alter persisted cards.
    expect(cards.every((card) => card.status === "open" && card.threadTitle === undefined)).toBe(true);
  });

  it("names a valid owner outside the loaded sidebar and distinguishes backends", async () => {
    const cards = [todo("same-id"), todo("same-id", { id: "acp-card", backend: "acp:grok" })];
    const result = await listThreadTodosForAvailableOwners(cards, async () => [
      { id: "same-id", source: "acp:grok", title: "Unloaded Grok thread" },
    ]);
    expect(result).toEqual([{ ...cards[1], threadTitle: "Unloaded Grok thread" }]);
  });

  it("does not accept a peer's row as the owner of a local card", async () => {
    const result = await listThreadTodosForAvailableOwners([todo("same-id")], async () => [
      { id: "same-id", source: "codex", title: "Peer thread", federation: {
        instanceLabel: "Peer", ref: { backend: "codex", threadId: "same-id", target: { scope: "remote", instanceId: "peer" } },
      } },
    ]);
    expect(result).toEqual([]);
  });

  it("reads the owner inventory once for many cards and does not read it for an empty queue", async () => {
    const cards = Array.from({ length: 500 }, (_, index) => todo(String(index), { threadId: "owner" }));
    const loadOwners = vi.fn(async () => [{ id: "owner", source: "codex" as const, title: "Owner" }]);
    expect(await listThreadTodosForAvailableOwners(cards, loadOwners)).toHaveLength(500);
    expect(loadOwners).toHaveBeenCalledTimes(1);
    loadOwners.mockClear();
    expect(await listThreadTodosForAvailableOwners([], loadOwners)).toEqual([]);
    expect(loadOwners).not.toHaveBeenCalled();
  });

  it("does not interpret an owner read failure as deletion or a resolution", async () => {
    const card = todo("owner");
    await expect(listThreadTodosForAvailableOwners([card], async () => { throw new Error("Owner unavailable"); }))
      .rejects.toThrow("Owner unavailable");
    expect(card.status).toBe("open");
    expect(await listThreadTodosForAvailableOwners([card], async () => [{ id: "owner", source: "codex", title: "Restored owner" }]))
      .toEqual([{ ...card, threadTitle: "Restored owner" }]);
  });

  it("uses targeted point lookup and scoped managed membership when distinct owners fit the point budget", async () => {
    const cards = [
      todo("c1", { threadId: "owner" }),
      todo("c2", { threadId: "owner" }),
    ];
    const loadOwners = vi.fn(async () => []);
    const resolveOwner = vi.fn(async () => ({ id: "owner", source: "codex" as const, title: "Point owner" }));
    const readManagedKeys = vi.fn(() => new Set<string>());

    expect(await listThreadTodosForAvailableOwners(cards, {
      loadOwners,
      resolveOwner,
      maxPointLookups: 1,
      readManagedKeys,
    })).toEqual([
      { ...cards[0], threadTitle: "Point owner" },
      { ...cards[1], threadTitle: "Point owner" },
    ]);
    expect(loadOwners).not.toHaveBeenCalled();
    expect(resolveOwner).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "owner" });
    expect(readManagedKeys).toHaveBeenCalledExactlyOnceWith(["codex:owner"]);
  });

  it("rejects mismatched-backend, archived, and federated rows returned by point lookup", async () => {
    const card = todo("same-id", { backend: "acp:grok" });
    const loadOwners = vi.fn(async () => []);

    expect(await listThreadTodosForAvailableOwners([card], {
      loadOwners,
      resolveOwner: async () => ({ id: "same-id", source: "codex", title: "Wrong backend" }),
    })).toEqual([]);
    expect(await listThreadTodosForAvailableOwners([card], {
      loadOwners,
      resolveOwner: async () => ({ id: "same-id", source: "acp:grok", title: "Archived", archivedAt: 10 }),
    })).toEqual([]);
    expect(await listThreadTodosForAvailableOwners([card], {
      loadOwners,
      resolveOwner: async () => ({ id: "same-id", source: "acp:grok", title: "Peer", federation: { instanceLabel: "Peer" } }),
    })).toEqual([]);
    expect(loadOwners).not.toHaveBeenCalled();
  });

  it("falls back to bulk owner loading and fleet managed scan above their scoped limits", async () => {
    const cards = [todo("a"), todo("b"), todo("c")];
    const loadOwners = vi.fn(async () => [
      { id: "a", source: "codex" as const, title: "A" },
      { id: "c", source: "codex" as const, title: "C" },
    ]);
    const resolveOwner = vi.fn(async () => undefined);
    const readManagedKeys = vi.fn(() => new Set(["codex:c"]));

    expect(await listThreadTodosForAvailableOwners(cards, {
      loadOwners,
      resolveOwner,
      maxPointLookups: 1,
      readManagedKeys,
      maxScopedManagedKeys: 2,
    })).toEqual([{ ...cards[0], threadTitle: "A" }]);
    expect(readManagedKeys).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(resolveOwner).not.toHaveBeenCalled();
    expect(loadOwners).toHaveBeenCalledTimes(1);
  });
});
