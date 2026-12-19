import { expect, it, onTestFinished, vi } from "vitest";
import { createMessagingArchiveCleanupStoreMock, flushAsync, waitForCondition } from "./helpers/backend-registry-fixture";
import { ArchiveCleanupTransport } from "./fixtures/archive-cleanup-transport";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { disposeDesktopBackendRegistry, initializeDesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { disposeOperatorRequestService } from "../operator-requests/operator-request-runtime";
import { startOwnerQueues } from "../owner-queue-services";
import * as appState from "../state/app-state";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { localThreadTodoOperations } from "../thread-todos/thread-todo-operations";
import { disposeThreadTodoService, getThreadTodoFeed, getThreadTodoService } from "../thread-todos/thread-todo-runtime";

async function makeOwnerFixture({ messagingStore = null, providerThreadSnapshotStore }: Pick<
  NonNullable<Parameters<typeof createDesktopBackendRegistry>[0]>, "messagingStore" | "providerThreadSnapshotStore"
> = {}) {
  const temp = createTempStateDb("todo-owner-archive-metadata-");
  const db = StateDb.open(temp.dbPath);
  const state = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
  const overlay = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(overlay);
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    codexClient: client, messagingStore, providerThreadSnapshotStore, overlayStore: overlay,
    resolveCodexRuntimeCommand: async () => ({ command: "/fixture/codex", version: "0.160.0" }),
  }));
  onTestFinished(async () => {
    ArchiveCleanupTransport.latest?.releaseListings();
    disposeThreadTodoService();
    disposeOperatorRequestService();
    await disposeDesktopBackendRegistry();
    resetDesktopOverlayStoreForTests();
    state.mockRestore();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  });
  startOwnerQueues(new DesktopFederationRuntime(), { registry, readDefaultMergeMethod: () => "squash" });
  for (const threadId of ["active", "archived-0"]) {
    getThreadTodoService().add({ backend: "codex", threadId, input: { title: `Card for ${threadId}` } });
  }
  await client.getInitializeResult();
  const transport = ArchiveCleanupTransport.latest;
  return { client, registry, transport };
}

const todoOperations = localThreadTodoOperations;
const scopedRead = (threadId: string) => todoOperations.listTodos({ status: "open", backend: "codex", threadId });

function useFilteredArchiveProtocol() {
  const userAgent = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.174.0");
  onTestFinished(() => userAgent.mockRestore());
}

it("reconciles a missing binding in one provider page while the cold To-do feed is useful", async () => {
  useFilteredArchiveProtocol();
  const store = createMessagingArchiveCleanupStoreMock({ bindings: [
    { id: "archive-binding", threadId: "archived-199" },
    { id: "missing-binding", threadId: "missing" },
  ] });
  const { transport } = await makeOwnerFixture({ messagingStore: store });
  const archived = Array.from({ length: 200 }, (_, index) => ({ id: `archived-${index}`, cwd: "/fixture/project" }));
  transport.rows = { active: [{ id: "active", cwd: "/fixture/project" }], archived };
  const scopes: Array<string[] | undefined> = [];
  transport.listReply = ({ archived: archive, includedThreadIds }) => {
    if (!archive) return undefined;
    scopes.push(includedThreadIds);
    if (includedThreadIds) return { result: {
      data: archived.filter(({ id }) => includedThreadIds.includes(id)), nextCursor: null,
    } };
    return undefined;
  };

  transport.holdNextListing(true);
  expect((await todoOperations.snapshotFeed()).todos.map(({ threadId }) => threadId)).toEqual(["active"]);
  await transport.whenListing(true);
  expect(store.revokedBindingIds).toEqual([]);
  transport.releaseListings(true);
  await waitForCondition(() => store.revokedBindingIds.length === 1);
  expect(store.revokedBindingIds).toEqual(["archive-binding"]);
  expect((await todoOperations.snapshotFeed()).todos.map(({ threadId }) => threadId)).toEqual(["active"]);
  expect(scopes).toEqual([["archived-199", "missing"]]);
});

it.each(["unsupported", "ignored", "incomplete", "using a conflicting ID alias", "including another row array"] as const)("uses the full archive listing when a scoped reply is %s", async (kind) => {
  useFilteredArchiveProtocol();
  const { client, transport } = await makeOwnerFixture();
  const archived = { id: "archived", name: "Archived", source: "cli" };
  transport.listReply = ({ includedThreadIds }) => {
    if (!includedThreadIds) return { result: { data: [archived], nextCursor: null } };
    if (kind === "unsupported") return { error: { code: -32602, message: "Unknown filter" } };
    if (kind === "ignored") return { result: { data: [{ id: "unrelated" }], nextCursor: null } };
    if (kind === "using a conflicting ID alias") return { result: { data: [{ ...archived, threadId: "deleted" }], nextCursor: null } };
    if (kind === "including another row array") return { result: { data: [archived], results: [{ id: "deleted", source: "cli" }], nextCursor: null } };
    return { result: { data: [archived], nextCursor: "incomplete" } };
  };

  const evidence = await client.readArchivedThreadMembership(new Set(["archived", "deleted"]), {});
  expect(evidence?.threadIds).toEqual(new Set(["archived"]));
  expect(evidence?.coveredThreadIds).toBeUndefined();
  expect(transport.listings).toHaveLength(2);
});

it("retries a scoped archive reply overtaken by restore before revoking anything", async () => {
  useFilteredArchiveProtocol();
  const store = createMessagingArchiveCleanupStoreMock({ bindings: [{ id: "binding", threadId: "restored" }] });
  const { registry, transport } = await makeOwnerFixture({ messagingStore: store });
  const restored = Promise.withResolvers<void>();
  const unsubscribe = registry.onEvent(({ notification }) => {
    if (notification.method === "thread/unarchived") restored.resolve();
  });
  onTestFinished(unsubscribe);
  let isArchived = true;
  transport.listReply = ({ archived }) => ({ result: {
    data: archived ? isArchived ? [{ id: "restored", source: "cli" }] : [] : [{ id: "active", source: "cli" }],
    nextCursor: null,
  } });
  transport.holdNextListing(true);
  await todoOperations.snapshotFeed();
  await transport.whenListing(true);
  isArchived = false;
  transport.emitNotification({ method: "thread/unarchived", params: { threadId: "restored" } });
  await restored.promise;
  transport.releaseListings(true);
  await waitForCondition(() => transport.listings.filter(({ archived }) => archived).length === 2);
  await flushAsync();
  expect(store.revokedBindingIds).toEqual([]);
});

it.each(["scoped", "full"] as const)("reconciles a transition when a name event invalidates the %s provider read", async (read) => {
  if (read === "scoped") useFilteredArchiveProtocol();
  const store = createMessagingArchiveCleanupStoreMock({ pendingIntentIds: ["transition-intent"] });
  const { registry, transport } = await makeOwnerFixture({ messagingStore: store });
  let archived = false;
  transport.listReply = ({ archived: archiveQuery, sourceKinds }) => ({ result: {
    data: sourceKinds?.some(kind => kind.startsWith("subAgent")) ? [] : archiveQuery
      ? [{ id: "transition", source: "cli" }]
      : [{ id: "active", source: "cli" }, ...(archived ? [] : [{ id: "transition", source: "cli" }])],
    nextCursor: null,
  } });
  const ownerRead = (forceRefresh = false) => registry.listThreads({
    backend: "codex", callerReason: "thread-todo-owners", forceRefresh,
  });
  expect((await ownerRead()).map(row => row.id)).toContain("transition");
  await flushAsync();

  archived = true;
  transport.holdNextListing(true);
  expect((await ownerRead(true)).map(row => row.id)).toEqual(["active"]);
  await transport.whenListing(true);
  const renamed = Promise.withResolvers<void>();
  const unsubscribe = registry.onEvent(({ notification }) => {
    if (notification.method === "thread/name/updated") renamed.resolve();
  });
  onTestFinished(unsubscribe);
  transport.emitNotification({ method: "thread/name/updated", params: { threadId: "active", threadName: "New owner title" } });
  await renamed.promise;
  expect(store.deletedPendingThreads).toEqual([]);
  transport.releaseListings(true);

  // No binding can rediscover this candidate. The original transition must
  // survive the provider-only fence without waiting for another active list.
  await waitForCondition(() => store.deletedPendingThreads.length > 0);
  expect(store.deletedPendingThreads).toEqual([{ backend: "codex", threadId: "transition" }]);
  expect(transport.listings.filter(listing => listing.archived)).toHaveLength(2);
});

it.each(["provider failure", "cleanup failure", "restore after provider failure"] as const)("reconciles a pending intent after %s", async (outcome) => {
  useFilteredArchiveProtocol();
  const store = createMessagingArchiveCleanupStoreMock({ pendingIntentIds: ["pending"] });
  const { client, registry, transport } = await makeOwnerFixture({ messagingStore: store });
  const archiveReply = Promise.withResolvers<never>();
  const readStarted = Promise.withResolvers<void>();
  const membership = vi.spyOn(client, "readArchivedThreadMembership");
  const cleanupFails = outcome === "cleanup failure";
  const restore = outcome === "restore after provider failure";
  if (cleanupFails) {
    vi.spyOn(store, "deletePendingIntentsForThread").mockRejectedValueOnce(new Error("Store unavailable"));
  } else {
    membership.mockImplementationOnce(async () => {
      readStarted.resolve();
      return await archiveReply.promise;
    });
  }
  const ownerRead = (forceRefresh = false) => registry.listThreads({ backend: "codex", callerReason: "thread-todo-owners", forceRefresh });
  const active = { id: "active", cwd: "/fixture/project" };
  const transition = { id: "thread-1", cwd: "/fixture/project" };
  transport.rows = { active: [active, transition], archived: [] };
  expect((await ownerRead()).map(row => row.id)).toContain(transition.id);

  transport.rows = { active: [active], archived: [transition] };
  expect((await ownerRead(true)).map(row => row.id)).toEqual([active.id]);
  if (!cleanupFails) {
    await readStarted.promise;
    archiveReply.reject(new Error("Provider unavailable"));
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(store.deletedPendingThreads).toEqual([]);

  if (restore) transport.rows = { active: [active, transition], archived: [] };
  await ownerRead(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(membership).toHaveBeenCalledTimes(restore ? 1 : 2);
  expect(store.deletedPendingThreads).toEqual(restore ? [] : [{ backend: "codex", threadId: transition.id }]);

  await ownerRead(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(membership).toHaveBeenCalledTimes(restore ? 1 : 2);
});

it.each(["feed", "scoped list"] as const)("serves a cold %s without starting an archive metadata walk", async (kind) => {
  const { transport } = await makeOwnerFixture();
  transport.rows = {
    active: [{ id: "active", cwd: "/fixture/project" }],
    archived: Array.from({ length: 51 }, (_, index) => ({ id: `archived-${index}`, cwd: "/fixture/project" })),
  };
  const read = kind === "feed" ? () => todoOperations.snapshotFeed() : () => scopedRead("active");
  expect((await read()).todos.map((todo) => [todo.threadId, todo.threadTitle])).toEqual([["active", "active"]]);
  await flushAsync();
  // Archived-only owners are unavailable. An active read cannot apply the
  // result of a background archive walk when the metadata cache is cold.
  expect(transport.listings.filter(({ archived }) => archived)).toEqual([]);
  const requests = transport.listings.length;
  expect((await read()).todos).toHaveLength(1);
  expect((await scopedRead("archived-0")).todos).toEqual([]);
  expect(transport.listings).toHaveLength(requests);
});

it("retries an incomplete active feed inventory without requesting archived metadata", async () => {
  const { transport } = await makeOwnerFixture();
  let activeAttempts = 0;
  transport.listReply = ({ archived, cursor, sourceKinds }) => {
    if (archived) return undefined;
    if (sourceKinds?.includes("subAgentThreadSpawn")) return { result: { data: [], nextCursor: null } };
    if (cursor === undefined) activeAttempts++;
    return { result: activeAttempts === 1
      ? { data: [], nextCursor: "repeated" }
      : { data: [{ id: "active", name: "Complete retry" }], nextCursor: null } };
  };
  expect((await todoOperations.snapshotFeed()).todos.map(({ threadTitle }) => threadTitle)).toEqual(["Complete retry"]);
  await flushAsync();
  expect(activeAttempts).toBe(2);
  expect(transport.listings.filter(({ archived }) => archived)).toEqual([]);
});

it("applies cached same-ID archive titles and eligibility until restore invalidates them", async () => {
  const { client, registry, transport } = await makeOwnerFixture();
  let archivedRows = [
    { id: "active", name: "Cached title", updatedAt: 2 },
    { id: "archived-0", name: "Archived duplicate", updatedAt: 2, archivedAt: 2 },
    { id: "archive-only", name: "Archived only", updatedAt: 2 },
  ];
  let activeRows = [
    { id: "active", name: "Active title", updatedAt: 1 },
    { id: "archived-0", name: "Overlapping active row", updatedAt: 1 },
  ];
  transport.listReply = ({ archived, sourceKinds }) => ({ result: {
    data: sourceKinds?.includes("subAgentThreadSpawn") ? [] : archived ? archivedRows : activeRows,
    nextCursor: null,
  } });
  await client.listThreads({ archived: true, enrichDirectories: false });
  expect((await todoOperations.snapshotFeed()).todos.map((todo) => [todo.threadId, todo.threadTitle]))
    .toEqual([["active", "Cached title"]]);
  expect((await scopedRead("active")).todos[0]?.threadTitle).toBe("Cached title");
  expect((await scopedRead("archived-0")).todos).toEqual([]);

  activeRows = [activeRows[0]!, { id: "archived-0", name: "Restored title", updatedAt: 3 }];
  archivedRows = archivedRows.filter(({ id }) => id === "archive-only");
  const restored = Promise.withResolvers<void>();
  const unsubscribe = registry.onEvent(({ notification }) => {
    if (notification.method === "thread/unarchived") restored.resolve();
  });
  onTestFinished(unsubscribe);
  transport.emitNotification({ method: "thread/unarchived", params: { threadId: "archived-0" } });
  await restored.promise;
  await getThreadTodoFeed().idle();
  expect((await todoOperations.snapshotFeed()).todos.map((todo) => [todo.threadId, todo.threadTitle]).sort())
    .toEqual([["active", "Active title"], ["archived-0", "Restored title"]]);
  expect((await scopedRead("archived-0")).todos[0]?.threadTitle).toBe("Restored title");
  await flushAsync();
  expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(1);
});

it.each([false, true])("reuses active rows when navigation requests archive metadata (cached=%s)", async (cached) => {
  const { client, registry, transport } = await makeOwnerFixture();
  if (cached) await client.listThreads({ archived: true, enrichDirectories: false });
  await todoOperations.snapshotFeed();
  await flushAsync();
  const activePages = transport.listings.filter(({ archived }) => !archived).length;
  expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(cached ? 3 : 0);
  expect((await registry.listThreads({ callerReason: "navigation-snapshot", enrichDirectories: false })).map(({ id }) => id))
    .toContain("active");
  await flushAsync();
  expect(transport.listings.filter(({ archived }) => !archived)).toHaveLength(activePages);
  expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(3);
});

it.each([false, true])("keeps the navigation archive refresh when a To-do read is pending (forceRefresh=%s)", async (forceRefresh) => {
  const { registry, transport } = await makeOwnerFixture();
  let activePages = 0;
  transport.listReply = ({ archived, sourceKinds }) => {
    if (!archived && !sourceKinds?.includes("subAgentThreadSpawn")) activePages++;
    return undefined;
  };
  transport.holdNextListing(false);
  const feed = todoOperations.snapshotFeed();
  await transport.whenListing(false);
  const navigation = registry.listThreads({ callerReason: "navigation-snapshot", forceRefresh, enrichDirectories: false });
  await flushAsync();
  transport.releaseListings(false);
  await Promise.all([navigation, feed]);
  await flushAsync();
  // An ordinary reader can share pending provider pages. An explicit refresh
  // fences active inventory and must start a new provider observation.
  expect(activePages).toBe(forceRefresh ? 2 : 1);
  expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(3);
});

it("reuses a settled navigation observation when the feed first opens", async () => {
  const { registry, transport } = await makeOwnerFixture();
  await registry.listThreads({ callerReason: "navigation-snapshot", enrichDirectories: false });
  await flushAsync();
  const requests = transport.listings.length;
  expect((await todoOperations.snapshotFeed()).todos.map(({ threadId }) => threadId)).toEqual(["active"]);
  await flushAsync();
  expect(transport.listings).toHaveLength(requests);
});

it.each([undefined, "codex"] as const)("uses a newer navigation observation when an owner disappears without a lifecycle event (backend=%s)", async (backend) => {
  const { registry, transport } = await makeOwnerFixture();
  transport.rows = { active: [{ id: "active", cwd: "/fixture/project" }], archived: [] };
  expect((await todoOperations.listTodos({ status: "open" })).todos.map(({ threadId }) => threadId)).toEqual(["active"]);
  transport.rows.active = [];
  expect(await registry.listThreads({ backend, callerReason: "navigation-snapshot", enrichDirectories: false, forceRefresh: true })).toEqual([]);
  const activePages = transport.listings.filter(({ archived }) => !archived).length;
  expect((await todoOperations.listTodos({ status: "open" })).todos).toEqual([]);
  expect((await todoOperations.snapshotFeed()).todos).toEqual([]);
  expect(transport.listings.filter(({ archived }) => !archived)).toHaveLength(activePages);
});

it("paints startup navigation from a completed To-do inventory ahead of an older disk snapshot", async () => {
  const { registry, transport } = await makeOwnerFixture({ providerThreadSnapshotStore: {
    list: () => [{ backend: "codex", observedAt: 1, threads: [{
      id: "from-disk", source: "codex", title: "Saved thread", titleSource: "explicit", linkedDirectories: [],
    }] }],
    replace: vi.fn(),
  } });
  registry.markStartupProviderRefreshPending();
  transport.rows = { active: [{ id: "active", cwd: "/fixture/project" }], archived: [] };
  expect((await todoOperations.snapshotFeed()).todos.map(({ threadId }) => threadId)).toEqual(["active"]);
  const requests = transport.listings.length;
  const startup = await registry.readStartupNavigationThreads("codex");
  expect(startup?.map(({ id }) => id)).toEqual(["active"]);
  expect(transport.listings).toHaveLength(requests);
});

it("lets concurrent archive display and messaging cleanup share canonical pages while safety reads keep their own cursor", async () => {
  useFilteredArchiveProtocol();
  const store = createMessagingArchiveCleanupStoreMock({ bindings: [{ id: "binding", threadId: "archived-50" }] });
  const { client, registry, transport } = await makeOwnerFixture({ messagingStore: store });
  transport.rows = {
    active: [{ id: "active", cwd: "/fixture/project" }],
    archived: Array.from({ length: 51 }, (_, index) => ({ id: `archived-${index}`, cwd: "/fixture/project" })),
  };
  transport.holdNextListing(true);
  const display = registry.listThreads({ backend: "codex", archived: true, callerReason: "navigation-snapshot" });
  await transport.whenListing(true);
  const safety = await client.listArchiveCleanupThreadsPage({ archived: true, limit: 25, checkpoint: async () => {},
    directoryFilter: async () => false });
  expect(safety.nextCursor).toBe("25");
  expect((await todoOperations.snapshotFeed()).todos.map(({ threadId }) => threadId)).toEqual(["active"]);
  await flushAsync();
  transport.releaseListings(true);
  expect(await display).toHaveLength(51);
  await waitForCondition(() => store.revokedBindingIds.length === 1);
  expect(store.revokedBindingIds).toEqual(["binding"]);
  expect(transport.listings.filter(({ archived }) => archived)).toEqual([
    { archived: true, sortKey: "updated_at", cursor: undefined },
    { archived: true, sortKey: "created_at", cursor: undefined },
    { archived: true, sortKey: "updated_at", cursor: "50" },
  ]);
});
