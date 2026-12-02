import { expect, it, vi } from "vitest";
import { createMessagingArchiveCleanupStoreMock, flushAsync, waitForCondition } from "./helpers/backend-registry-fixture";
import { ArchiveCleanupTransport } from "./fixtures/archive-cleanup-transport";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { disposeDesktopBackendRegistry, initializeDesktopBackendRegistry } from "../app-server/backend-registry";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { StateDb } from "../state/state-db";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("uses one complete archived walk when reconciliation precedes navigation's metadata refresh", async () => {
  const temp = createTempStateDb("archive-navigation-overlap-");
  const db = StateDb.open(temp.dbPath);
  const overlay = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(overlay);
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const store = createMessagingArchiveCleanupStoreMock({ bindings: [{ id: "binding", threadId: "archived-100" }] });
  initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({ codexClient: client, messagingStore: store, overlayStore: overlay,
    resolveCodexRuntimeCommand: async () => ({ command: "/fixture/codex", version: "0.160.0" }) }));
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    transport.rows = {
      active: [{ id: "active", cwd: "/fixture/project" }],
      archived: Array.from({ length: 101 }, (_, i) => ({ id: `archived-${i}`, cwd: "/fixture/project" })),
    };
    const archivedRequests: Array<{ sortKey?: string; sourceKinds?: string[]; searchTerm?: string }> = [];
    transport.listReply = (params) => {
      if (params.archived) archivedRequests.push(params);
      return undefined;
    };
    const owner = new DesktopFederationRuntime().localBackend();
    const read = (requesterInstanceId: string) => owner.getNavigationQueryPage!({
      protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" },
    }, { requesterInstanceId });

    const page = await read("fixture-viewer");
    expect(page.entries.map(({ row }) => row.id)).toEqual(["active"]);
    await waitForCondition(() => store.revokedBindingIds.length === 1);
    await flushAsync();
    const warm = await read("second-fixture-viewer");
    expect(warm.entries.map(({ row }) => row.id)).toEqual(["active"]);
    expect(store.revokedBindingIds).toEqual(["binding"]);
    expect(transport.listings.filter(({ archived }) => archived).map(({ cursor }) => cursor)).toEqual([undefined, "50", "100"]);
    expect(archivedRequests).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({
      archived: true, limit: 50, sortKey: "updated_at", sourceKinds: ["cli", "vscode"], useStateDbOnly: true,
    })));
  } finally {
    await disposeDesktopBackendRegistry();
    resetDesktopOverlayStoreForTests();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
});

it("shares a cold workspace provider read and the archive walk across Federation display scopes", async () => {
  const temp = createTempStateDb("federation-archive-display-");
  const db = StateDb.open(temp.dbPath);
  const overlay = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(overlay);
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    codexClient: client, messagingStore: null, overlayStore: overlay,
    resolveCodexRuntimeCommand: async () => ({ command: "/fixture/codex", version: "0.160.0" }),
  }));
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    transport.rows = {
      active: [{ id: "active", cwd: "/fixture/project" }],
      archived: Array.from({ length: 2_400 }, (_, i) => ({ id: `archived-${i}`, cwd: "/fixture/old" })),
    };
    const owner = new DesktopFederationRuntime().localBackend();
    const read = (requesterInstanceId: string, backend?: "codex") => owner.getNavigationQueryPage!({
      protocol: 2, consumer: "main-sidebar", backend, query: { kind: "lens", lens: "inbox" },
    }, { requesterInstanceId });
    const archivedCursors = () => transport.listings.filter(({ archived }) => archived).map(({ cursor }) => cursor);
    const expectedCursors = Array.from({ length: 48 }, (_, i) => i ? String(i * 50) : undefined);
    const activeRequests: Array<string[] | undefined> = [];
    const workerRequested = Promise.withResolvers<void>();
    transport.listReply = ({ archived, sourceKinds }) => {
      if (archived) return undefined;
      activeRequests.push(sourceKinds);
      if (activeRequests.length === 2 && sourceKinds?.includes("subAgentThreadSpawn")) {
        // Raw active pages are complete, but the registry still owns the
        // provider read while its native-worker discovery is in flight.
        transport.holdNextListing(false);
        workerRequested.resolve();
      }
      return undefined;
    };
    const workspace = registry.resolveThreadWorkspaceCwd("codex", "active");
    await workerRequested.promise;
    expect(archivedCursors()).toEqual([]);

    const listThreads = registry.listThreads.bind(registry);
    const displayRequested = Promise.withResolvers<void>();
    vi.spyOn(registry, "listThreads").mockImplementation((params) => {
      const list = listThreads(params);
      if (params?.callerReason === "federation-navigation-query") displayRequested.resolve();
      return list;
    });
    transport.holdNextListing(true);
    const display = Promise.all([read("exact-viewer", "codex"), read("all-viewer")]);
    await displayRequested.promise;
    await flushAsync();
    await flushAsync();
    const cursorsWhileWorkerPending = archivedCursors();
    transport.releaseListings(false);
    const pages = await display;
    expect(await workspace).toBe("/fixture/project");
    for (const page of pages) expect(page.entries.map(({ row }) => row.id)).toEqual(["active"]);
    expect(activeRequests).toEqual([["cli", "vscode"], ["subAgent", "subAgentThreadSpawn"]]);
    expect(cursorsWhileWorkerPending).toEqual([undefined]);
    await transport.whenListing(true);
    expect(archivedCursors()).toEqual([undefined]);
    transport.releaseListings(true);
    await waitForCondition(() => archivedCursors().length === 48);
    expect((await read("exact-viewer", "codex")).entries.map(({ row }) => row.id)).toEqual(["active"]);
    expect((await read("all-viewer")).entries.map(({ row }) => row.id)).toEqual(["active"]);
    expect(archivedCursors()).toEqual(expectedCursors);

    // A wire lookup has its own deadline and archive membership projection.
    // Display metadata must not satisfy or borrow that request's authority.
    expect((await owner.lookupArchivedThreads!({ backend: "codex", threadIds: ["archived-2399"] }, {
      deadlineAt: Date.now() + 5_000,
    })).threads.map(({ id }) => id)).toEqual(["archived-2399"]);
    expect(archivedCursors()).toEqual([...expectedCursors, ...expectedCursors]);
  } finally {
    ArchiveCleanupTransport.latest?.releaseListings();
    await disposeDesktopBackendRegistry();
    resetDesktopOverlayStoreForTests();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
});

it.each(["missing cursor", "fallback", "old generation"] as const)("refreshes display metadata after an archive read with %s", async (caseName) => {
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  await client.getInitializeResult();
  const transport = ArchiveCleanupTransport.latest;
  const row = { id: "thread", name: "Archive title", updatedAt: 2, source: "cli" };
  let terminal: "missing" | "canonical" = caseName === "missing cursor" ? "missing" : "canonical";
  let rejectExact = caseName === "fallback";
  transport.listReply = (params) => {
    if (params.archived === false) return { result: { data: [{ ...row, name: "Active title", updatedAt: 1 }], nextCursor: null } };
    if (params.archived && rejectExact) return { error: { code: -32602, message: "Unsupported list parameters" } };
    return { result: { data: [row], ...(terminal === "canonical" ? { nextCursor: null } : {}) } };
  };
  try {
    if (caseName === "old generation") transport.holdNextListing(true);
    const archive = client.listThreads({ archived: true, enrichDirectories: false });
    if (caseName === "old generation") {
      await transport.whenListing(true);
      client.invalidateThreadListings({ method: "thread/unarchived", params: { threadId: row.id } });
      transport.releaseListings();
    }
    expect((await archive)[0]?.title).toBe("Archive title");
    terminal = "canonical";
    rejectExact = false;
    const active = () => client.listThreads({ enrichDirectories: false });
    expect((await active())[0]?.title).toBe("Active title");
    await flushAsync();
    expect((await active())[0]?.title).toBe("Archive title");
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(caseName === "fallback" ? 3 : 2);
  } finally {
    transport.releaseListings();
    await client.close();
  }
});

it("keeps identical archive filters private to each Codex client", async () => {
  const first = new CodexAppServerClient({ directoryResolver: async () => [] });
  const firstTransport = ArchiveCleanupTransport.latest;
  const second = new CodexAppServerClient({ directoryResolver: async () => [] });
  const secondTransport = ArchiveCleanupTransport.latest;
  try {
    await Promise.all([first.getInitializeResult(), second.getInitializeResult()]);
    expect(firstTransport).not.toBe(secondTransport);
    const read = (client: CodexAppServerClient, archived = false) =>
      client.listThreads({ archived, filter: "shared query", enrichDirectories: false });
    for (const [label, transport] of [["First", firstTransport], ["Second", secondTransport]] as const) {
      transport.listReply = (params) => ({ result: {
        data: [{ id: "same-id", source: "cli", name: params.archived ? `${label} archived` : "Active title", updatedAt: params.archived ? 2 : 1 }],
        nextCursor: null,
      } });
    }
    await read(first, true);
    expect((await read(first))[0]?.title).toBe("First archived");
    expect((await read(second))[0]?.title).toBe("Active title");
    await flushAsync();
    expect((await read(second))[0]?.title).toBe("Second archived");
    expect(firstTransport.listings.filter(({ archived }) => archived)).toHaveLength(1);
    expect(secondTransport.listings.filter(({ archived }) => archived)).toHaveLength(1);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

it.each(["scheduled", "explicit"] as const)("fences a completed archive walk across restore before the %s refresh", async (refresh) => {
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  await client.getInitializeResult();
  const transport = ArchiveCleanupTransport.latest;
  const identity = { id: "thread", source: "cli" };
  const archived = { ...identity, name: "Archived title", updatedAt: 2 };
  const restored = { ...identity, name: "Restored title", updatedAt: 1 };
  let archivedRows = [archived];
  transport.listReply = (params) => ({ result: {
    data: params.archived ? archivedRows : [restored], nextCursor: null,
  } });
  const read = (archived: boolean) => client.listThreads({ archived, enrichDirectories: false });
  try {
    expect((await read(true))[0]?.title).toBe("Archived title");
    archivedRows = [];
    client.invalidateThreadListings({ method: "thread/unarchived", params: { threadId: identity.id } });
    if (refresh === "explicit") expect(await read(true)).toEqual([]);

    // The old row would win on timestamp even though the provider has restored the thread.
    expect((await read(false))[0]).toMatchObject({ title: "Restored title", updatedAt: 1_000 });
    await flushAsync();
    expect(transport.listings.filter(({ archived }) => archived)).toHaveLength(2);
  } finally {
    await client.close();
  }
});

it("shares archive metadata only with its matching filter and keeps its existing expiry", async () => {
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  await client.getInitializeResult();
  const transport = ArchiveCleanupTransport.latest;
  const archiveFilters: Array<string | undefined> = [];
  transport.listReply = (params) => {
    if (params.archived) archiveFilters.push(params.searchTerm);
    const name = params.archived ? `Archive ${params.searchTerm}` : "Active title";
    return { result: { data: [{ id: "thread", source: "cli", name, updatedAt: params.archived ? 2 : 1 }], nextCursor: null } };
  };
  const read = (filter: string, archived = false) => client.listThreads({ archived, filter, enrichDirectories: false });
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    await read("first", true);
    expect((await read("first"))[0]?.title).toBe("Archive first");
    expect((await read("second"))[0]?.title).toBe("Active title");
    await flushAsync();
    expect((await read("second"))[0]?.title).toBe("Archive second");
    expect(archiveFilters).toEqual(["first", "second"]);
    clock.mockReturnValue(start + 60_001);
    await read("second");
    await flushAsync();
    expect(archiveFilters).toEqual(["first", "second", "second"]);
  } finally {
    clock.mockRestore();
    await client.close();
  }
});

it.each([false, true])("requires current display demand after a restore overtakes the queued timer (replacement already queued=%s)", async (queued) => {
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  try {
    await client.getInitializeResult();
    vi.useFakeTimers();
    const transport = ArchiveCleanupTransport.latest;
    expect(client.scheduleArchivedThreadMetadataRefresh(undefined, { callerReason: "renderer-navigation-query" })).toBe(true);
    client.invalidateThreadListings({ method: "thread/unarchived", params: { threadId: "restored" } });
    if (!queued) {
      await vi.runOnlyPendingTimersAsync();
      expect(transport.listings).toEqual([]);
    }
    expect(client.scheduleArchivedThreadMetadataRefresh(undefined, { callerReason: "federation-navigation-query" })).toBe(true);
    await vi.runOnlyPendingTimersAsync();
    expect(transport.listings.map(({ archived, cursor }) => [archived, cursor])).toEqual([
      [true, undefined], [true, "1"], [true, "2"],
    ]);
  } finally {
    vi.useRealTimers();
    await client.close();
  }
});

it("a display-owned active listing overtaken by a restore cannot schedule a new archive generation", async () => {
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    transport.holdNextListing(false);
    const page = client.listThreads({ enrichDirectories: false }, { callerReason: "renderer-navigation-query" });
    await transport.whenListing(false);
    client.invalidateThreadListings({ method: "thread/unarchived", params: { threadId: "restored" } });
    transport.releaseListings(false);
    await page;
    await flushAsync();
    expect(transport.listings.filter(({ archived }) => archived)).toEqual([]);
  } finally {
    ArchiveCleanupTransport.latest.releaseListings();
    await client.close();
  }
});

it("a filtered display does not walk the whole archive when the provider rejects its search term", async () => {
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  try {
    await client.getInitializeResult();
    const transport = ArchiveCleanupTransport.latest;
    const archiveFilters: Array<string | undefined> = [];
    transport.listReply = ({ archived, searchTerm }) => {
      if (archived) {
        archiveFilters.push(searchTerm);
        if (searchTerm) return { error: { code: -32602, message: "Archive search unsupported" } };
      }
      return { result: { data: [], nextCursor: null } };
    };
    await client.listThreads({ filter: "one project", enrichDirectories: false });
    await flushAsync();
    expect(archiveFilters).toEqual(["one project"]);
  } finally { await client.close(); }
});
