import { createMessagingArchiveCleanupStoreMock, flushAsync, waitForCondition } from "./helpers/backend-registry-fixture";
import { expect, it, vi } from "vitest";
import type { ProviderThreadSnapshot } from "@pwragent/owner-core/provider-thread-snapshot-storage";
import { disposeDesktopBackendRegistry, initializeDesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { disposeDesktopAppServerService, initializeDesktopAppServerService } from "../app-server/desktop-app-server-service";
import { readLocalNavigationDirectoryIndex } from "../app-server/navigation-directory-index";
import { loadLocalNavigationQueryIndex, loadSidebarNavigationQueryIndex } from "../app-server/navigation-query-source";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { StateDb } from "../state/state-db";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { listLocalTodoOwnerThreads } from "../thread-todos/thread-todo-operations";
import { ArchiveCleanupTransport } from "./fixtures/archive-cleanup-transport";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

async function startupFixture(options: { binding?: boolean; activePages?: number; archivePages?: number; workerFails?: boolean } = {}) {
  const temp = createTempStateDb("startup-archive-");
  const db = StateDb.open(temp.dbPath);
  const overlay = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(overlay);
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const store = createMessagingArchiveCleanupStoreMock({ bindings: options.binding
    ? [{ id: "bound", threadId: "archived-last" }] : [] });
  const bindings = Promise.withResolvers<void>();
  const readBindings = store.findActiveBindingsForBackend.bind(store);
  const getBindings = vi.spyOn(store, "findActiveBindingsForBackend").mockImplementation(async (params) => {
    await bindings.promise;
    return readBindings(params);
  });
  const publish = Promise.withResolvers<void>();
  const snapshots = new Map<string, ProviderThreadSnapshot>();
  snapshots.set("codex", { backend: "codex", observedAt: 1, threads: [
    { source: "codex", id: "saved", title: "saved", titleSource: "explicit", linkedDirectories: [] },
  ] });
  const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    codexClient: client, messagingStore: store, overlayStore: overlay,
    providerThreadSnapshotStore: { list: () => [...snapshots.values()], replace: snapshot => { snapshots.set(snapshot.backend, snapshot); } },
    discoverLocalAcpAgents: async () => { await publish.promise; return []; },
    resolveCodexRuntimeCommand: async () => ({ command: "/fixture/codex", version: "0.160.0" }),
  }));
  await client.getInitializeResult();
  if (options.workerFails) vi.spyOn(client, "listNativeSubAgentThreads").mockRejectedValue(new Error("Worker discovery failed"));
  const transport = ArchiveCleanupTransport.latest;
  const pages = { active: 0, worker: 0, archive: 0 };
  const activePages = options.activePages ?? 1;
  const archivePages = options.archivePages ?? 2;
  transport.listReply = (params) => {
    const page = Number(params.cursor ?? 1);
    const kind = params.sourceKinds?.includes("subAgent") ? "worker" : params.archived ? "archive" : "active";
    pages[kind]++;
    const count = kind === "active" ? activePages : archivePages;
    const id = kind === "archive" && page === count ? "archived-last" : `${kind}-${page}`;
    return { result: { data: kind === "worker" ? [] : [{ id, name: id, source: "cli", updatedAt: page }],
      nextCursor: kind !== "worker" && page < count ? String(page + 1) : null } };
  };
  const owner = new DesktopFederationRuntime().localBackend();
  const sidebar = (backend?: "codex" | "claude") => owner.getNavigationQueryPage!({
    protocol: 2, consumer: "main-sidebar", backend, query: { kind: "lens", lens: "inbox" },
  }, { requesterInstanceId: "fixture-viewer" });
  let refresh: Promise<void> | undefined;
  return { client, registry, overlay, snapshots, transport, pages, publish, bindings, store, getBindings, sidebar,
    start() { return refresh = registry.refreshProvidersAtStartup(issueProviderDiscoveryPermit("startup")); },
    async close() {
      transport.releaseListings();
      bindings.resolve();
      publish.resolve();
      try { await refresh; }
      finally {
        await disposeDesktopBackendRegistry();
        resetDesktopOverlayStoreForTests();
        db.close();
        removeTempStateDbDir(temp.tempDir);
      }
    },
  };
}

it("walks only binding membership at startup and publishes every active page", async () => {
  const f = await startupFixture({ binding: true, activePages: 3, archivePages: 4 });
  try {
    const startup = f.start();
    await waitForCondition(() => f.getBindings.mock.calls.length > 0 && f.snapshots.get("codex")?.threads.length === 3);
    await flushAsync();
    const beforeBindings = { ...f.pages };
    f.bindings.resolve();
    await waitForCondition(() => f.store.revokedBindingIds.length === 1);
    f.publish.resolve();
    await startup;
    expect(f.snapshots.get("codex")?.threads.map(row => row.id)).toEqual(["active-3", "active-2", "active-1"]);
    expect(f.store.revokedBindingIds).toEqual(["bound"]);
    expect({ beforeBindings, final: f.pages }).toEqual({
      beforeBindings: { active: 3, worker: 1, archive: 0 }, final: { active: 3, worker: 1, archive: 4 },
    });
  } finally { await f.close(); }
});

it("serves a saved sidebar during startup and honors its display demand", async () => {
  const f = await startupFixture();
  try {
    f.transport.holdNextListing(false);
    const startup = f.start();
    await f.transport.whenListing(false);
    expect((await f.sidebar()).entries.map(({ row }) => row.id)).toEqual(["saved"]);
    f.transport.releaseListings(false);
    await waitForCondition(() => f.snapshots.get("codex")?.threads[0]?.id === "active-1");
    await flushAsync();
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: 2 });
    f.publish.resolve();
    await startup;
  } finally { await f.close(); }
});

it("honors the first sidebar display after startup publishes the aggregate inventory", async () => {
  const f = await startupFixture();
  try {
    f.publish.resolve();
    await f.start();
    await flushAsync();
    const beforeDisplay = { ...f.pages };
    expect((await f.sidebar()).entries.map(({ row }) => row.id)).toEqual(["active-1"]);
    await flushAsync();
    expect({ beforeDisplay, final: f.pages }).toEqual({
      beforeDisplay: { active: 1, worker: 1, archive: 0 }, final: { active: 1, worker: 1, archive: 2 },
    });
  } finally { await f.close(); }
});

it.each(["sidebar", "snapshot"])("honors a cached %s display after a durable ownership miss advances the Codex fence", async display => {
  const f = await startupFixture();
  try {
    f.publish.resolve();
    await f.start();
    await loadSidebarNavigationQueryIndex({ backend: "all", callerReason: "owner-navigation-metadata" });
    expect(await f.registry.resolveThread({ backend: "codex", threadId: "missing" }, "durable-turn-ownership")).toBeUndefined();
    await flushAsync();
    const beforeDisplay = { ...f.pages };
    expect(beforeDisplay.archive).toBe(0);
    const rows = display === "sidebar" ? (await f.sidebar()).entries.map(({ row }) => row)
      : await f.registry.listThreads({ callerReason: "navigation-snapshot" });
    expect(rows.map(row => row.id)).toEqual(["active-1"]);
    await flushAsync();
    expect(f.pages).toEqual({ ...beforeDisplay, archive: 2 });
  } finally { await f.close(); }
});

it("withdraws a queued viewer's archive request after startup publication", async () => {
  const f = await startupFixture();
  const projecting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const viewer = { source: {}, project: async (index: Awaited<ReturnType<typeof loadLocalNavigationQueryIndex>>) => {
    projecting.resolve();
    await release.promise;
    return index;
  } };
  try {
    f.publish.resolve();
    await f.start();
    const passive = () => loadLocalNavigationQueryIndex({ viewer, callerReason: "owner-navigation-metadata" });
    const owner = passive();
    await projecting.promise;
    vi.spyOn(f.overlay, "readNavigationSourceVersion").mockReturnValue("new-viewer-version");
    const followup = passive();
    const controller = new AbortController();
    const cancelled = loadLocalNavigationQueryIndex({ viewer, callerReason: "renderer-navigation-query",
      archiveDisplay: true, signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    release.resolve();
    await Promise.all([owner, followup]);
    await flushAsync();
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: 0 });
  } finally { release.resolve(); await f.close(); }
});

it("retries archive metadata from the published startup inventory while its sidebar is cached", async () => {
  const f = await startupFixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    f.publish.resolve();
    await f.start();
    await f.sidebar();
    await flushAsync();
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: 2 });

    clock.mockReturnValue(start + 60_000);
    await f.sidebar();
    await flushAsync();
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: 4 });
  } finally { clock.mockRestore(); await f.close(); }
});

it.each([false, true])("schedules display on an aggregate cache hit (worker failure %s)", async (workerFails) => {
  const f = await startupFixture({ workerFails });
  try {
    f.publish.resolve();
    await f.start();
    const before = { ...f.pages };
    const rows = await f.registry.listThreads({ callerReason: "navigation-snapshot" });
    expect(rows.map(row => row.id)).toEqual(["active-1"]);
    expect(f.registry.isIncompleteThreadList(rows)).toBe(workerFails);
    await flushAsync();
    expect(f.pages).toEqual({ ...before, archive: 2 });
    expect(before.archive).toBe(0);
  } finally { await f.close(); }
});

it("remembers a Codex sidebar opened before the startup provider read", async () => {
  const f = await startupFixture();
  try {
    f.registry.markStartupProviderRefreshPending();
    expect((await f.sidebar("codex")).entries.map(({ row }) => row.id)).toEqual(["saved"]);
    expect(f.pages).toEqual({ active: 0, worker: 0, archive: 0 });
    const refresh = f.start();
    await waitForCondition(() => f.snapshots.get("codex")?.threads[0]?.id === "active-1");
    await flushAsync();
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: 2 });
    f.publish.resolve();
    await refresh;
  } finally { await f.close(); }
});

it("keeps startup prewarm and a Claude-only sidebar from requesting Codex archive metadata", async () => {
  const f = await startupFixture();
  try {
    f.registry.markStartupProviderRefreshPending();
    await f.registry.listThreads({ callerReason: "startup-prewarm", limit: 50, maxPages: 1, skipArchivedMetadataRefresh: true });
    await loadLocalNavigationQueryIndex({ callerReason: "owner-navigation-metadata", useSavedStartupInventory: true });
    await f.sidebar("claude");
    f.publish.resolve();
    await f.start();
    await loadLocalNavigationQueryIndex({ callerReason: "owner-navigation-metadata", useSavedStartupInventory: true });
    await flushAsync();
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: 0 });
  } finally { await f.close(); }
});

it("fences saved display demand overtaken by a restore during the active walk", async () => {
  const f = await startupFixture();
  const restored = Promise.withResolvers<void>();
  const unsubscribe = f.registry.onEvent(({ notification }) => {
    if (notification.method === "thread/unarchived") restored.resolve();
  });
  try {
    f.transport.holdNextListing(false);
    const startup = f.start();
    await f.transport.whenListing(false);
    expect((await f.sidebar()).entries.map(({ row }) => row.id)).toEqual(["saved"]);
    f.transport.emitNotification({ method: "thread/unarchived", params: { threadId: "restored" } });
    await restored.promise;
    f.transport.releaseListings(false);
    f.publish.resolve();
    await startup;
    await flushAsync();
    expect(f.pages.archive).toBe(0);
    expect((await f.registry.listThreads({ callerReason: "navigation-snapshot" })).map(row => row.id)).toEqual(["active-1"]);
    await flushAsync();
    expect(f.pages.archive).toBe(2);
  } finally { unsubscribe(); await f.close(); }
});

it.each(["during cleanup", "after cleanup", "before cleanup"] as const)(
  "keeps cleanup authoritative when a saved sidebar opens %s", async (order) => {
    const f = await startupFixture({ binding: true });
    try {
      const startup = f.start();
      await waitForCondition(() => f.snapshots.get("codex")?.threads[0]?.id === "active-1");
      if (order === "during cleanup") f.transport.holdNextListing(true);
      if (order !== "before cleanup") {
        f.bindings.resolve();
        await f.transport.whenListing(true);
        if (order === "after cleanup") await waitForCondition(() => f.store.revokedBindingIds.length === 1);
      }
      expect((await f.sidebar()).entries.map(({ row }) => row.id)).toEqual(["active-1"]);
      await flushAsync();
      if (order === "during cleanup") {
        expect(f.pages.archive).toBe(1);
        expect(f.store.revokedBindingIds).toEqual([]);
        f.transport.releaseListings(true);
      }
      f.bindings.resolve();
      await waitForCondition(() => f.store.revokedBindingIds.length === 1);
      expect(f.store.revokedBindingIds).toEqual(["bound"]);
      expect(f.pages).toEqual({ active: 1, worker: 1, archive: order === "before cleanup" ? 4 : 2 });
      f.publish.resolve();
      await startup;
    } finally { await f.close(); }
  },
);

it("takes a fresh active observation over a pending cache-only list", async () => {
  const f = await startupFixture();
  try {
    f.transport.holdNextListing(false);
    const pending = f.registry.listThreads({ backend: "codex", cacheOnlyArchivedMetadata: true });
    await f.transport.whenListing(false);
    const startup = f.start();
    await waitForCondition(() => f.snapshots.get("codex")?.threads[0]?.id === "active-1");
    expect(f.pages).toEqual({ active: 2, worker: 1, archive: 0 });
    f.transport.releaseListings(false);
    expect((await pending).map(row => row.id)).toEqual(["active-1"]);
    f.publish.resolve();
    await startup;
  } finally { await f.close(); }
});

it.each(["completed", "in flight"] as const)("shares a sidebar archive walk across startup publication (%s)", async (state) => {
  const f = await startupFixture();
  try {
    const startup = f.start();
    await waitForCondition(() => f.snapshots.get("codex")?.threads[0]?.id === "active-1");
    if (state === "in flight") f.transport.holdNextListing(true);
    expect((await f.sidebar()).entries.map(({ row }) => row.id)).toEqual(["active-1"]);
    await f.transport.whenListing(true);
    await flushAsync();
    expect(f.pages.archive).toBe(state === "in flight" ? 1 : 2);
    f.publish.resolve();
    await startup;
    expect((await f.sidebar()).entries.map(({ row }) => row.id)).toEqual(["active-1"]);
    await flushAsync();
    f.transport.releaseListings(true);
    await flushAsync();
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: 2 });
  } finally { await f.close(); }
});

it.each(["new", "restored", "unobserved restore"] as const)("checks archive overlap after an active addition (%s)", async (kind) => {
  const f = await startupFixture();
  const service = initializeDesktopAppServerService();
  const display = () => service.getNavigationQueryWirePage({
    protocol: 2, consumer: "main-sidebar", query: { kind: "directory-index" },
  });
  let phase: "initial" | "archive walk" | "after restore" = "initial";
  f.transport.listReply = ({ archived, cursor, sourceKinds }) => {
    if (sourceKinds?.includes("subAgentThreadSpawn")) return { result: { data: [], nextCursor: null } };
    if (archived) {
      f.pages.archive++;
      const mate = kind === "restored" ? "appeared" : kind === "unobserved restore" ? "live" : undefined;
      const id = phase === "archive walk" && cursor && mate ? mate : `archive-${cursor ?? "1"}`;
      return { result: { data: [{ id, name: "Old archive name", source: "cli", updatedAt: 3 }],
        nextCursor: cursor ? null : "2" } };
    }
    f.pages.active++;
    const ids = phase === "after restore" ? ["live", "appeared"]
      : phase === "archive walk" && kind === "unobserved restore" ? [] : ["live"];
    return { result: { data: ids.map(id => ({ id, name: id, source: "cli", updatedAt: 2 })), nextCursor: null } };
  };
  try {
    f.transport.holdNextListing(false);
    const startup = f.start();
    await f.transport.whenListing(false);
    expect((await display()).coverage.state).toBe("checking");
    // The held active reply has already observed "live". An external
    // archive and restore can happen between active listings.
    phase = "archive walk";
    f.transport.releaseListings(false);
    await waitForCondition(() => f.pages.archive === 2);
    await flushAsync();
    f.publish.resolve();
    await startup;
    expect(f.pages.active).toBe(1);
    phase = "after restore";
    expect((await listLocalTodoOwnerThreads()).map(row => row.id).sort()).toEqual(["appeared", "live"]);
    await vi.waitFor(async () => expect((await display()).coverage.state).toBe("complete"));
    await flushAsync();
    await flushAsync();
    const rows = await f.client.listThreads({ cacheOnlyArchivedMetadata: true, enrichDirectories: false });
    const restoredId = kind === "unobserved restore" ? "live" : "appeared";
    expect(rows.find(row => row.id === restoredId)?.title).toBe(restoredId);
    expect(f.pages.archive).toBe(kind === "new" ? 2 : 4);
  } finally {
    await service.close();
    disposeDesktopAppServerService();
    await f.close();
  }
});

it("preserves the first display request after the owner reads its directory index", async () => {
  const f = await startupFixture();
  try {
    f.publish.resolve();
    await f.start();
    await readLocalNavigationDirectoryIndex();
    await flushAsync();
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: 0 });
    expect((await f.sidebar()).entries.map(({ row }) => row.id)).toEqual(["active-1"]);
    await flushAsync();
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: 2 });
  } finally { await f.close(); }
});

it.each(["Claude rename", "Codex restore"] as const)("fences saved display demand by Codex membership before discovery (%s)", async (event) => {
  const f = await startupFixture();
  try {
    f.registry.markStartupProviderRefreshPending();
    expect((await f.sidebar("codex")).entries.map(({ row }) => row.id)).toEqual(["saved"]);
    if (event === "Claude rename") {
      await f.registry.publishLocalEvent({
        backend: "claude", notification: { method: "thread/name/updated", params: { threadId: "claude-thread", threadName: "Renamed" } },
      });
    } else {
      await f.registry.publishLocalEvent({
        backend: "codex", notification: { method: "thread/unarchived", params: { threadId: "restored" } },
      });
    }
    const refresh = f.start();
    await waitForCondition(() => f.snapshots.get("codex")?.threads[0]?.id === "active-1");
    await flushAsync();
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: event === "Claude rename" ? 2 : 0 });
    f.publish.resolve();
    await refresh;
  } finally { await f.close(); }
});

it("requires fresh cleanup evidence when archive membership was in flight at publication", async () => {
  const f = await startupFixture({ binding: true });
  try {
    f.transport.holdNextListing(true);
    const startup = f.start();
    f.bindings.resolve();
    await f.transport.whenListing(true);
    // Publishing the active inventory leaves the display walk reusable.
    // Cleanup must retry its evidence after the publication fence.
    await f.sidebar();
    f.publish.resolve();
    await startup;
    await f.sidebar();
    expect(f.store.revokedBindingIds).toEqual([]);
    f.transport.releaseListings(true);
    await waitForCondition(() => f.store.revokedBindingIds.length === 1);
    expect(f.pages).toEqual({ active: 1, worker: 1, archive: 4 });
    expect(f.store.revokedBindingIds).toEqual(["bound"]);
  } finally { await f.close(); }
});
