import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { buildThreadIdentityKey, type NavigationQueryRequest, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { createMessagingArchiveCleanupStoreMock, flushAsync, waitForCondition } from "./helpers/backend-registry-fixture";
import { ArchiveCleanupTransport } from "./fixtures/archive-cleanup-transport";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { disposeDesktopBackendRegistry, initializeDesktopBackendRegistry } from "../app-server/backend-registry";
import { disposeDesktopAppServerService, initializeDesktopAppServerService } from "../app-server/desktop-app-server-service";
import { loadLocalNavigationQueryIndex, loadSidebarNavigationQueryIndex } from "../app-server/navigation-query-source";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRemoteBackendClient, FEDERATION_BACKEND_METHOD_CAPABILITIES } from "../federation/federation-backend-bridge";
import { readFederationPinnedSnapshot } from "../federation/federation-collection-client";
import { registerNavigationBackendHandlers } from "../federation/federation-navigation-handlers";
import { navigationRequestForOwner } from "../federation/federation-navigation-query";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { StateDb } from "../state/state-db";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

async function fixture(messagingStore: ReturnType<typeof createMessagingArchiveCleanupStoreMock> | null = null) {
  const temp = createTempStateDb("owner-navigation-archive-");
  const db = StateDb.open(temp.dbPath);
  const overlay = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(overlay);
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    codexClient: client, messagingStore, overlayStore: overlay,
    resolveCodexRuntimeCommand: async () => ({ command: "/fixture/codex", version: "0.160.0" }),
  }));
  vi.spyOn(registry, "getStartupProviderRefreshStatus").mockReturnValue({ state: "ready" });
  const lists = vi.spyOn(registry, "listThreads");
  const schedules = vi.spyOn(client, "scheduleArchivedThreadMetadataRefresh");
  const service = initializeDesktopAppServerService();
  const remote = new DesktopFederationRuntime().localBackend();
  await client.getInitializeResult();
  const transport = ArchiveCleanupTransport.latest;
  transport.rows = {
    active: [{ id: "target", cwd: "/fixture/project" }],
    archived: Array.from({ length: 51 }, (_, i) => ({ id: `archive-${i}`, cwd: "/fixture/old" })),
  };
  const display = (reader: "renderer" | "Federation", consumer: NavigationQueryRequest["consumer"] = "mentions") => {
    const request: NavigationQueryRequest = { protocol: 2, consumer, query: {
      kind: "exact", identities: [{ backend: "codex", threadId: "target" }],
    } };
    return reader === "renderer" ? service.getNavigationQueryPage(request)
      : remote.getNavigationQueryPage!(request, { requesterInstanceId: "viewer" });
  };
  const restore = async () => {
    const restored = Promise.withResolvers<void>();
    const off = registry.onEvent(({ notification }) => {
      if (notification.method === "thread/unarchived") restored.resolve();
    });
    try {
      transport.emitNotification({ method: "thread/unarchived", params: { threadId: "other" } });
      await restored.promise;
    } finally { off(); }
  };
  return { dir: temp.tempDir, service, registry, lists, schedules, transport, client, overlay, remote, display, restore,
    cursors: () => transport.listings.filter(({ archived }) => archived).map(({ cursor }) => cursor),
    close: async () => {
      transport.releaseListings();
      await service.close();
      disposeDesktopAppServerService();
      await disposeDesktopBackendRegistry();
      resetDesktopOverlayStoreForTests();
      db.close();
      removeTempStateDbDir(temp.tempDir);
    },
  };
}

async function linkPage(f: Awaited<ReturnType<typeof fixture>>, threadId = "target", readReason?: "demand") {
  const consumer = "local-link-" + threadId;
  try {
    return await f.service.getNavigationQueryWirePage({
      protocol: 2, consumer: "exact-link", inventory: "owner", pageSize: 1, readReason,
      query: { kind: "exact", identities: [{ backend: "codex", threadId }] },
    }, consumer);
  } finally {
    getDesktopNavigationQueryPool().release(consumer);
  }
}

it("checks only the linked active identity even when both inventories span pages", async () => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const f = await fixture();
  try {
    f.transport.rows!.active.push(...Array.from({ length: 50 }, (_, i) => ({ id: `active-${i}`, cwd: "/fixture/project" })));
    const probes: string[][] = [];
    f.transport.listReply = ({ includedThreadIds }) => {
      if (!includedThreadIds) return undefined;
      probes.push(includedThreadIds);
      return { result: { data: [], nextCursor: null } };
    };
    await loadLocalNavigationQueryIndex({ callerReason: "owner-navigation-metadata" });
    f.transport.holdNextListing(true);
    const page = await linkPage(f);
    expect(page.entries.map(({ row }) => row.title)).toEqual(["target"]);
    await f.transport.whenListing(true);
    f.transport.releaseListings(true);
    await flushAsync();
    await linkPage(f);
    await flushAsync();
    expect({ probes, pages: f.cursors() }).toEqual({ probes: [["target"]], pages: [undefined] });

    // A scoped negative is neither a full display refresh nor archive authority.
    await linkPage(f, "target", "demand");
    await waitForCondition(() => f.cursors().includes("50"));
    expect(f.cursors()).toEqual([undefined, undefined, "50"]);
  } finally {
    await f.close();
    provider.mockRestore();
  }
});

it.each(["missing", "unsupported", "partial", "overlap"] as const)("keeps the full link display refresh for %s", async (kind) => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get")
    .mockReturnValue(kind === "unsupported" ? "codex_cli_rs/0.170.0" : "codex_cli_rs/0.179.0");
  const f = await fixture();
  try {
    const mate = { id: "target", name: "New title", updatedAt: 2, cwd: "/fixture/project" };
    f.transport.listReply = ({ archived, includedThreadIds, cursor }) => {
      if (includedThreadIds) return { result: kind === "partial"
        ? { data: [], nextCursor: "more" } : { data: [mate], nextCursor: null } };
      if (archived && cursor && kind === "overlap") return { result: { data: [mate], nextCursor: null } };
      return undefined;
    };
    const page = await linkPage(f, kind === "missing" ? "archive-0" : "target");
    expect(page.entries.map(({ row }) => row.id)).toEqual(kind === "missing" ? [] : ["target"]);
    await waitForCondition(() => f.cursors().includes("50"));
    expect(f.cursors()).toEqual(kind === "missing" || kind === "unsupported" ? [undefined, "50"] : [undefined, undefined, "50"]);
    if (kind === "overlap") {
      const active = await f.client.listThreads({ cacheOnlyArchivedMetadata: true, enrichDirectories: false });
      expect(active.find(({ id }) => id === "target")?.title).toBe("New title");
    }
  } finally {
    await f.close();
    provider.mockRestore();
  }
});

async function startTargetTurn(f: Awaited<ReturnType<typeof fixture>>) {
  const observed = Promise.withResolvers<void>();
  const off = f.registry.onEvent(({ notification }) => {
    if (notification.method === "turn/started") observed.resolve();
  });
  try {
    f.transport.emitNotification({ method: "turn/started", params: { threadId: "target", turnId: "new-turn", turn: { id: "new-turn" } } });
    await observed.promise;
  } finally { off(); }
}

it.each(["overlap", "partial"] as const)("keeps the link refresh after a turn evicts its only reader (%s)", async (reply) => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const f = await fixture();
  try {
    const mate = { id: "target", name: "New title", updatedAt: 2, cwd: "/fixture/project" };
    f.transport.listReply = ({ archived, includedThreadIds, cursor }) => {
      if (includedThreadIds) return { result: reply === "partial"
        ? { data: [], nextCursor: "more" } : { data: [mate], nextCursor: null } };
      if (archived && cursor) return { result: { data: [mate], nextCursor: null } };
      return undefined;
    };
    f.transport.holdNextListing(true);
    expect((await linkPage(f)).entries[0]?.row.title).toBe("target");
    await f.transport.whenListing(true);
    await startTargetTurn(f);
    f.transport.releaseListings(true);
    // No second display should be needed to discover the newer title.
    await waitForCondition(() => f.cursors().includes("50"));
    expect(f.cursors()).toEqual([undefined, undefined, "50"]);
    const active = await f.client.listThreads({ cacheOnlyArchivedMetadata: true, enrichDirectories: false });
    expect(active.find(({ id }) => id === "target")?.title).toBe("New title");
  } finally {
    await f.close();
    provider.mockRestore();
  }
});

it.each([false, true])("shares a pending explicit archive inventory with a passive link (skip metadata %s)", async (skipArchivedMetadataRefresh) => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const f = await fixture();
  try {
    const probes: string[][] = [];
    f.transport.listReply = ({ archived, cursor, includedThreadIds }) => {
      if (archived && cursor) return { result: { data: [{ id: "target", name: "New title", updatedAt: 2 }], nextCursor: null } };
      if (!includedThreadIds) return undefined;
      probes.push(includedThreadIds);
      return { result: { data: [], nextCursor: null } };
    };
    f.transport.holdNextListing(true);
    const inventory = f.client.listThreads({ archived: true, enrichDirectories: false, skipArchivedMetadataRefresh });
    await f.transport.whenListing(true);
    expect((await linkPage(f)).entries[0]?.row.title).toBe("target");
    // The explicit reader can finish before the deferred link check runs.
    if (!skipArchivedMetadataRefresh) await flushAsync();
    f.transport.releaseListings(true);
    expect(await inventory).toHaveLength(51);
    await flushAsync();
    expect({ probes, pages: f.cursors() }).toEqual({ probes: [], pages: [undefined, "50"] });
    // Even when the explicit reader only wants inventory, the link owns
    // display demand on the same pages.
    const active = await f.client.listThreads({ cacheOnlyArchivedMetadata: true, enrichDirectories: false });
    expect(active.find(({ id }) => id === "target")?.title).toBe("New title");
  } finally {
    await f.close();
    provider.mockRestore();
  }
});

it("fences a delayed negative link check across a restore", async () => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const f = await fixture();
  try {
    const probes: string[][] = [];
    f.transport.listReply = ({ includedThreadIds }) => {
      if (!includedThreadIds) return undefined;
      probes.push(includedThreadIds);
      return { result: { data: [], nextCursor: null } };
    };
    f.transport.holdNextListing(true);
    await linkPage(f);
    await f.transport.whenListing(true);
    await f.restore();
    f.transport.releaseListings(true);
    await flushAsync();
    await linkPage(f);
    await waitForCondition(() => f.cursors().length >= 2);
    expect(probes).toEqual([["target"], ["target"]]);
    expect(f.cursors()).toEqual([undefined, undefined]);
  } finally {
    await f.close();
    provider.mockRestore();
  }
});

function connectPinnedViewer(f: Awaited<ReturnType<typeof fixture>>) {
  const target = { scope: "remote", instanceId: "owner" } as const;
  const router = new FederationRouter({ localInstanceId: target.instanceId, methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
  registerNavigationBackendHandlers({ router, backend: f.remote });
  const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: target.instanceId,
    sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); },
  });
  const reconnect = () => router.registerConnection({
    peerId: "viewer", capabilities: ["thread_navigation", "navigation_page_deltas_v1"], sendEnvelope: (envelope) => rpc.receiveEnvelope(envelope),
  });
  reconnect();
  const backend = new FederationRemoteBackendClient(rpc);
  return {
    reconnect,
    read: (ids: string[], state?: Parameters<typeof readFederationPinnedSnapshot>[3]) => readFederationPinnedSnapshot({
      getNavigationQueryPage: (request, options) => backend.getNavigationQueryPage(navigationRequestForOwner(request, target), options),
    }, ids.map((id) => buildThreadIdentityKey("codex", id)), undefined, state, state !== undefined),
  };
}

function localPins(f: Awaited<ReturnType<typeof fixture>>, ids: string[]) {
  return f.service.getNavigationQueryPage({ protocol: 2, consumer: "main-sidebar", inventory: "owner", readReason: "pins",
    query: { kind: "group-members", roots: ids.map((threadId) => ({ backend: "codex", threadId })) },
  });
}

it("bounds archive display work for a cold Federation Pinned group answered by active inventory", async () => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const f = await fixture();
  const viewer = connectPinnedViewer(f);
  const time = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(time);
  try {
    f.transport.rows!.active.push({ id: "other-active", cwd: "/fixture/project" });
    const probes: string[][] = [];
    f.transport.listReply = ({ includedThreadIds }) => {
      if (!includedThreadIds) return undefined;
      probes.push(includedThreadIds);
      return { result: { data: [], nextCursor: null } };
    };
    f.transport.holdNextListing(true);
    const state = new Map();
    const [read, local] = await Promise.all([viewer.read(["target"], state), localPins(f, ["target"])]);
    expect(read.threads.map(({ id, title }) => ({ id, title }))).toEqual([{ id: "target", title: "target" }]);
    expect(local.entries.map(({ row }) => ({ id: row.id, title: row.title }))).toEqual([{ id: "target", title: "target" }]);
    await f.transport.whenListing(true);
    f.transport.releaseListings(true);
    await flushAsync();
    // The archive sidecar never blocks first paint. For this active observation
    // its cost depends on the bounded active IDs, independent of archive size.
    expect(f.cursors()).toEqual([undefined]);
    expect(probes.map((ids) => [...ids].sort())).toEqual([["other-active", "target"]]);
    const paged: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", inventory: "owner", readReason: "pins",
      pageSize: 1, query: { kind: "group-members", roots: ["target", "other-active"].map((threadId) => ({ backend: "codex", threadId })) },
    };
    const head = await f.service.getNavigationQueryPage(paged);
    expect(head.nextCursor).toBeDefined();
    const next = await f.service.getNavigationQueryPage({ ...paged, cursor: head.nextCursor });
    expect([...head.entries, ...next.entries].map(({ row }) => row.id).sort()).toEqual(["other-active", "target"]);
    viewer.reconnect();
    const retained = await viewer.read(["target"], state);
    expect(retained.threads).toEqual(read.threads);
    await flushAsync();
    expect(f.cursors()).toHaveLength(1);

    clock.mockReturnValue(time + 60_000);
    await viewer.read(["target"], state);
    await flushAsync();
    expect(probes).toHaveLength(2);
    expect(f.cursors()).toHaveLength(2);

    const archive = await f.client.listThreads({ archived: true, enrichDirectories: false });
    expect(archive).toHaveLength(51);
    expect(f.cursors()).toEqual([undefined, undefined, undefined, "50"]);
  } finally {
    clock.mockRestore();
    await f.close();
    provider.mockRestore();
  }
});

it.each(["unsupported", "incomplete", "same-ID title", "missing pin", "wide inventory"] as const)(
  "keeps the full display refresh for %s", async (condition) => {
    const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get")
      .mockReturnValue(condition === "unsupported" ? "codex_cli_rs/0.170.0" : "codex_cli_rs/0.179.0");
    const f = await fixture();
    try {
      const sameId = { id: "target", cwd: "/fixture/project", name: "Archive title", updatedAt: 2 };
      if (condition === "wide inventory") {
        f.transport.rows!.active.push(...Array.from({ length: 50 }, (_, i) => ({ id: `active-${i}`, cwd: "/fixture/project" })));
      }
      const scoped = condition === "incomplete" || condition === "same-ID title";
      f.transport.listReply = ({ archived, cursor, includedThreadIds }) => {
        if (!archived) return undefined;
        if (includedThreadIds) return { result: condition === "incomplete"
          ? { data: [], nextCursor: "partial" } : { data: [sameId], nextCursor: null } };
        if (condition === "same-ID title" && cursor === "50") return { result: { data: [sameId], nextCursor: null } };
        return undefined;
      };
      const result = await connectPinnedViewer(f).read(condition === "missing pin" ? ["archive-0", "missing"] : ["target"]);
      expect(result.threads.map(({ id }) => id)).toEqual(condition === "missing pin" ? [] : ["target"]);
      await waitForCondition(() => f.cursors().includes("50"));
      expect(f.cursors()).toEqual(scoped ? [undefined, undefined, "50"] : [undefined, "50"]);
      if (condition === "same-ID title") {
        const current = await f.client.listThreads({ cacheOnlyArchivedMetadata: true, enrichDirectories: false });
        expect(current.find(({ id }) => id === "target")?.title).toBe("Archive title");
      }
      if (condition === "missing pin") {
        const archiveProof = await f.remote.lookupArchivedThreads!({ backend: "codex", threadIds: ["archive-0", "missing"] });
        expect(archiveProof.threads.map(({ id }) => id)).toEqual(["archive-0"]);
      }
    } finally {
      await f.close();
      provider.mockRestore();
    }
  },
);

it("keeps a required full refresh when a second viewer joins after a turn evicts the first observation", async () => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const f = await fixture();
  try {
    const admit = vi.spyOn(f.registry, "checkPinnedNavigationArchiveDisplay");
    f.transport.listReply = ({ includedThreadIds }) => includedThreadIds
      ? { result: { data: [{ id: "target", name: "Archive title", updatedAt: 2 }], nextCursor: null } } : undefined;
    f.transport.holdNextListing(true);
    const viewer = connectPinnedViewer(f);
    await viewer.read(["target"]);
    await f.transport.whenListing(true);
    await startTargetTurn(f);
    await localPins(f, ["target"]);
    expect(admit.mock.results.map(({ value }) => value)).toEqual([true, true]);
    expect(f.cursors()).toEqual([undefined]);
    f.transport.releaseListings(true);
    await waitForCondition(() => f.cursors().includes("50"));
    expect(f.cursors()).toEqual([undefined, undefined, "50"]);
  } finally {
    await f.close();
    provider.mockRestore();
  }
});

it("keeps archive work scoped when a newer Pinned head sees an added active thread", async () => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const f = await fixture();
  try {
    const probes: string[][] = [];
    f.transport.listReply = ({ includedThreadIds }) => {
      if (!includedThreadIds) return undefined;
      probes.push([...includedThreadIds].sort());
      return { result: { data: [], nextCursor: includedThreadIds.length === 1 ? "obsolete-partial" : null } };
    };
    f.transport.holdNextListing(true);
    const viewer = connectPinnedViewer(f);
    expect((await viewer.read(["target"])).threads.map(({ id }) => id)).toEqual(["target"]);
    await f.transport.whenListing(true);

    f.transport.rows!.active.push({ id: "new-active", cwd: "/fixture/project" });
    const observed = Promise.withResolvers<void>();
    const off = f.registry.onEvent(({ notification }) => {
      if (notification.method === "thread/started") observed.resolve();
    });
    try {
      f.transport.emitNotification({ method: "thread/started", params: { thread: { id: "new-active", name: "New active", cwd: "/fixture/project" } } });
      await observed.promise;
    } finally { off(); }
    const inventory = await f.client.listThreads({ cacheOnlyArchivedMetadata: true, enrichDirectories: false });
    expect(inventory.map(({ id }) => id).sort()).toEqual(["new-active", "target"]);
    expect((await localPins(f, ["target"])).entries.map(({ row }) => row.id)).toEqual(["target"]);
    f.transport.releaseListings(true);
    await waitForCondition(() => f.cursors().length > 1);
    await flushAsync();
    expect({ probes, archivePages: f.cursors() }).toEqual({
      probes: [["target"], ["new-active", "target"]],
      archivePages: [undefined, undefined],
    });
  } finally {
    await f.close();
    provider.mockRestore();
  }
});

function addClaudeNavigationRows(f: Awaited<ReturnType<typeof fixture>>, count: number) {
  const read = f.overlay.readNavigationQueryIndex.bind(f.overlay);
  const claudeRows = Array.from({ length: count }, (_, i) => ({
    id: `claude-${i}`, source: "claude" as const, title: `Claude ${i}`, titleSource: "explicit" as const,
    linkedDirectories: [], inbox: { inInbox: true },
  }));
  vi.spyOn(f.overlay, "readNavigationQueryIndex").mockImplementation((params) => {
    const index = read(params);
    if (params.backend !== "codex") index.threads.push(...claudeRows);
    return index;
  });
}

it("does not start a Codex probe when the Pinned query is scoped to Claude", async () => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const f = await fixture();
  try {
    addClaudeNavigationRows(f, 1);
    await loadLocalNavigationQueryIndex({ callerReason: "owner-navigation-metadata" });
    f.transport.listReply = ({ includedThreadIds }) => includedThreadIds ? { result: { data: [], nextCursor: null } } : undefined;
    const page = await f.service.getNavigationQueryPage({
      protocol: 2, consumer: "main-sidebar", inventory: "owner", backend: "claude", readReason: "pins",
      query: { kind: "group-members", roots: [{ backend: "claude", threadId: "claude-0" }] },
    });
    expect(page.entries.map(({ row }) => row.id)).toEqual(["claude-0"]);
    await flushAsync();
    expect(f.cursors()).toEqual([]);
  } finally {
    await f.close();
    provider.mockRestore();
  }
});

it("reuses the active archive eligibility scan on an unchanged mixed-provider Pinned snapshot", async () => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const f = await fixture();
  try {
    addClaudeNavigationRows(f, 128);
    f.transport.listReply = ({ includedThreadIds }) => includedThreadIds ? { result: { data: [], nextCursor: null } } : undefined;
    const viewer = connectPinnedViewer(f);
    const state = new Map();
    await viewer.read(["target"], state);
    const index = await loadLocalNavigationQueryIndex({ callerReason: "federation-navigation-query", reuseSettledLive: true });
    expect(index.threads).toHaveLength(129);
    const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, Symbol.iterator)!;
    const iterator = Array.prototype[Symbol.iterator];
    let fullScans = 0;
    Object.defineProperty(Array.prototype, Symbol.iterator, {
      ...descriptor,
      value(this: unknown[]) {
        if (this === index.threads) fullScans++;
        return iterator.call(this);
      },
    });
    try {
      await viewer.read(["target"], state);
    } finally { Object.defineProperty(Array.prototype, Symbol.iterator, descriptor); }
    expect(fullScans).toBe(0);
  } finally {
    await f.close();
    provider.mockRestore();
  }
});

it.each([
  { cursorShape: "canonical", displayTiming: "before" },
  { cursorShape: "legacy", displayTiming: "before" },
  { cursorShape: "legacy", displayTiming: "during" },
  { cursorShape: "legacy", displayTiming: "both" },
])("shares archive reads with display demand ($cursorShape cursor, $displayTiming retry)", async ({ cursorShape, displayTiming }) => {
  const store = createMessagingArchiveCleanupStoreMock({ bindings: [{ id: "binding", threadId: "archive-1" }] });
  const f = await fixture(store);
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    let archiveWalks = 0;
    const retryRequested = Promise.withResolvers<void>();
    f.transport.listReply = ({ archived, cursor }) => {
      if (archived && !cursor) {
        archiveWalks++;
        if (archiveWalks === 2 && displayTiming !== "before") {
          f.transport.holdNextListing(true);
          retryRequested.resolve();
        }
      }
      if (archived && cursor && archiveWalks === 2 && cursorShape === "legacy") {
        return { result: { data: [{ id: "archive-50", name: "archive-50", updatedAt: 1 }] } };
      }
      return undefined;
    };
    f.transport.holdNextListing(true);
    await loadLocalNavigationQueryIndex({ callerReason: "owner-navigation-metadata" });
    await f.transport.whenListing(true);

    // A complete active inventory discovers a new thread while the older
    // membership read is still outstanding. Both navigation calls can render
    // before cleanup rechecks the now-stale archive evidence.
    clock.mockReturnValue(start + 301_000);
    f.transport.rows!.active.push({ id: "new", cwd: "/fixture/project" });
    if (displayTiming === "during") {
      await loadLocalNavigationQueryIndex({ callerReason: "owner-navigation-metadata" });
      f.transport.releaseListings(true);
      await retryRequested.promise;
    }
    const pages = await Promise.all([f.display("renderer"), f.display("Federation")]);
    expect(pages.map(page => page.entries.map(({ row }) => row.id))).toEqual([["target"], ["target"]]);
    await flushAsync();
    const whileHeld = f.cursors();
    expect(store.revokedBindingIds).toEqual([]);

    if (displayTiming === "both") {
      f.transport.releaseListings(true);
      await retryRequested.promise;
      await f.display("Federation");
      await flushAsync();
    }
    f.transport.releaseListings(true);
    await waitForCondition(() => store.revokedBindingIds.length === 1);
    await f.display("Federation");
    await flushAsync();

    expect(store.revokedBindingIds).toEqual(["binding"]);
    expect({ whileHeld, afterRetry: f.cursors() }).toEqual({
      whileHeld: displayTiming === "during" ? [undefined, "50", undefined] : [undefined],
      afterRetry: cursorShape === "legacy" && displayTiming === "before"
        ? [undefined, "50", undefined, "50", undefined, "50"]
        : [undefined, "50", undefined, "50"],
    });
  } finally {
    clock.mockRestore();
    await f.close();
  }
});

it("starting owner navigation without a display reads only the active inventory", async () => {
  const f = await fixture();
  try {
    await f.service.startOwnerNavigation();
    await flushAsync();
    expect(f.lists.mock.calls.some(([params]) => params?.callerReason === "owner-navigation-metadata")).toBe(true);
    expect(f.cursors()).toEqual([]);
  } finally { await f.close(); }
});

it.each(["renderer", "Federation"] as const)("serves a %s owning display and its repeat with one archive walk", async (reader) => {
  const f = await fixture();
  try {
    const first = await f.display(reader);
    expect(first.entries.map(({ row }) => row.id)).toEqual(["target"]);
    const calls = f.lists.mock.calls.length;
    await f.display(reader);
    await flushAsync();
    expect(f.lists.mock.calls).toHaveLength(calls);
    expect(f.cursors()).toEqual([undefined, "50"]);
    expect(f.schedules.mock.calls.map(([, diagnostics]) => diagnostics?.callerReason))
      .toEqual([reader === "renderer" ? "renderer-navigation-query" : "federation-navigation-query"]);
  } finally { await f.close(); }
});

it.each(["renderer", "Federation"] as const)("a %s display joins the owner's pending index while worker discovery is blocked", async (reader) => {
  const f = await fixture();
  try {
    const workers = Promise.withResolvers<void>();
    f.transport.listReply = ({ sourceKinds }) => {
      if (sourceKinds?.includes("subAgentThreadSpawn")) {
        f.transport.holdNextListing(false);
        workers.resolve();
      }
      return undefined;
    };
    const owner = f.service.startOwnerNavigation();
    await workers.promise;
    const calls = f.lists.mock.calls.length;
    const page = f.display(reader);
    await flushAsync();
    await flushAsync();
    const during = f.cursors();
    f.transport.releaseListings(false);
    await owner;
    expect((await page).entries.map(({ row }) => row.id)).toEqual(["target"]);
    expect(during).toEqual([undefined, "50"]);
    expect(f.lists.mock.calls).toHaveLength(calls);
    expect(f.schedules.mock.calls.map(([, diagnostics]) => diagnostics?.callerReason))
      .toEqual([reader === "renderer" ? "renderer-navigation-query" : "federation-navigation-query"]);
  } finally { await f.close(); }
});

it("both displays reuse a completed passive owner index and start one archive walk", async () => {
  const f = await fixture();
  try {
    // An existing profile already established its unread baseline.
    f.overlay.initializeNavigationUnreadBaseline([]);
    await f.service.startOwnerNavigation();
    expect(f.schedules.mock.calls).toEqual([]);
    const lists = f.lists.mock.calls.length;
    const pages = await Promise.all([f.display("renderer"), f.display("Federation")]);
    expect(pages.map((page) => page.entries.map(({ row }) => row.id))).toEqual([["target"], ["target"]]);
    expect(f.lists.mock.calls).toHaveLength(lists);
    await flushAsync();
    expect(f.cursors()).toEqual([undefined, "50"]);
    expect(f.schedules).toHaveBeenCalledTimes(1);
  } finally { await f.close(); }
});

it.each(["codex", undefined] as const)("routes a cached display to the active read after a %s ownership miss", async backend => {
  const f = await fixture();
  try {
    f.overlay.initializeNavigationUnreadBaseline([]);
    await f.service.startOwnerNavigation();
    expect(await f.registry.resolveThread({ backend, threadId: "missing" })).toBeUndefined();
    expect(f.cursors()).toEqual([]);
    const lists = f.lists.mock.calls.length;
    expect((await f.display("Federation")).entries.map(({ row }) => row.id)).toEqual(["target"]);
    await flushAsync();
    expect(f.lists.mock.calls).toHaveLength(lists);
    expect(f.cursors()).toEqual([undefined, "50"]);
    expect(f.schedules.mock.calls.map(([, diagnostics]) => diagnostics?.callerReason)).toEqual(["federation-navigation-query"]);
  } finally { await f.close(); }
});

it("keeps the display observation when an aggregate ownership miss joins a forced Codex read", async () => {
  const f = await fixture();
  try {
    f.overlay.initializeNavigationUnreadBaseline([]);
    await f.service.startOwnerNavigation();
    const before = f.transport.listings.length;
    const active = Promise.withResolvers<void>();
    f.transport.listReply = ({ archived, sourceKinds }) => {
      if (!archived && !sourceKinds?.includes("subAgentThreadSpawn")) active.resolve();
      return undefined;
    };
    f.transport.holdNextListing(false);
    const first = f.registry.resolveThread({ backend: "codex", threadId: "first-miss" });
    await active.promise;
    const cleanup = f.registry["threadArchiveCoordinator"];
    const acpGeneration = cleanup.archiveCleanupReadGeneration("acp:gemini");
    const joined = Promise.withResolvers<void>();
    const acp = f.registry["acpBackend"];
    const inventory = acp.listInventorySessions.bind(acp);
    vi.spyOn(acp, "listInventorySessions").mockImplementation(params => {
      joined.resolve();
      return inventory(params);
    });
    const second = f.registry.resolveThread({ threadId: "second-miss" });
    await joined.promise;
    f.transport.releaseListings(false);
    expect(await Promise.all([first, second])).toEqual([undefined, undefined]);
    expect(cleanup.archiveCleanupReadGeneration("acp:gemini")).toBeGreaterThan(acpGeneration);
    // Both misses share one active page and one native worker request.
    expect(f.transport.listings.slice(before).map(page => page.archived)).toEqual([false, false]);
    await f.display("Federation");
    await flushAsync();
    expect(f.cursors()).toEqual([undefined, "50"]);
  } finally { await f.close(); }
});

it.each(["unsupported", "expired mate"] as const)("preserves link demand when a turn evicts the index during worker discovery (%s)", async (kind) => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get")
    .mockReturnValue(kind === "unsupported" ? "codex_cli_rs/0.170.0" : "codex_cli_rs/0.179.0");
  const f = await fixture();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    if (kind === "expired mate") {
      f.transport.listReply = () => ({ result: { data: [{ id: "target", name: "Old title", updatedAt: 2 }], nextCursor: null } });
      await f.client.listThreads({ archived: true, enrichDirectories: false });
      clock.mockReturnValue(now + 60_000);
    }
    const before = f.cursors().length;
    const workers = Promise.withResolvers<void>();
    f.transport.listReply = ({ archived, cursor, sourceKinds }) => {
      if (sourceKinds?.includes("subAgentThreadSpawn")) {
        f.transport.holdNextListing(false);
        workers.resolve();
      }
      if (archived && cursor) return { result: { data: [{ id: "target", name: "New title", updatedAt: 3 }], nextCursor: null } };
      return undefined;
    };
    const link = linkPage(f);
    await workers.promise;
    await startTargetTurn(f);
    f.transport.releaseListings(false);
    expect((await link).entries[0]?.row.id).toBe("target");
    await waitForCondition(() => f.cursors().includes("50"));
    expect(f.cursors().slice(before)).toEqual([undefined, "50"]);
    const active = await f.client.listThreads({ cacheOnlyArchivedMetadata: true, enrichDirectories: false });
    expect(active.find(({ id }) => id === "target")?.title).toBe("New title");
  } finally {
    clock.mockRestore();
    await f.close();
    provider.mockRestore();
  }
});

it("leaves link probe admission to a new display when a restore overtakes active pages", async () => {
  const provider = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue("codex_cli_rs/0.179.0");
  const f = await fixture();
  try {
    const probes: string[][] = [];
    f.transport.listReply = ({ includedThreadIds }) => {
      if (!includedThreadIds) return undefined;
      probes.push(includedThreadIds);
      return { result: { data: [], nextCursor: null } };
    };
    f.transport.holdNextListing(false);
    const before = linkPage(f);
    await f.transport.whenListing(false);
    await f.restore();
    f.transport.releaseListings(false);
    expect((await before).entries[0]?.row.id).toBe("target");
    await flushAsync();
    expect(f.cursors()).toEqual([]);
    await linkPage(f);
    await waitForCondition(() => probes.length === 1);
    expect(probes).toEqual([["target"]]);
    expect(f.cursors()).toEqual([undefined]);
  } finally {
    await f.close();
    provider.mockRestore();
  }
});

it("a restore before active pages arrive leaves archive scheduling to a display of the new generation", async () => {
  const f = await fixture();
  try {
    f.transport.holdNextListing(false);
    const owner = f.service.startOwnerNavigation();
    await f.transport.whenListing(false);
    const before = f.display("renderer");
    await flushAsync();
    await f.restore();
    f.transport.releaseListings(false);
    await Promise.all([owner, before]);
    await flushAsync();
    expect(f.cursors()).toEqual([]);
    await f.display("Federation");
    await flushAsync();
    expect(f.cursors()).toEqual([undefined, "50"]);
    expect(f.schedules.mock.calls.map(([, diagnostics]) => diagnostics?.callerReason)).toEqual(["federation-navigation-query"]);
  } finally { await f.close(); }
});

it.each([false, true])("owner PR selection follows the same-ID metadata already observed (primed=%s)", async (primed) => {
  const f = await fixture();
  try {
    const row = (repo: string) => ({ id: "target", name: repo, cwd: path.join(f.dir, repo), updatedAt: repo === "active" ? 1 : 2,
      gitInfo: { branch: repo + "-branch", originUrl: `https://github.com/fixture/${repo}.git` } });
    const active = row("active");
    const archived = row("archived");
    await Promise.all([mkdir(active.cwd), mkdir(archived.cwd)]);
    f.transport.listReply = ({ archived: archive, sourceKinds }) => ({ result: {
      data: sourceKinds?.includes("subAgentThreadSpawn") ? [] : [archive ? archived : active], nextCursor: null,
    } });
    const prs: PrSummary[] = ["active", "archived"].map((repo) => ({
      provider: "github.com", org: "fixture", repo, number: 1, url: `https://github.com/fixture/${repo}/pull/1`,
      explicitlyAttached: true, state: "passing", lifecycleState: "open",
    }));
    await f.overlay.setThreadPullRequests({ backend: "codex", threadId: "target", prs });
    if (primed) await f.client.listThreads({ archived: true, enrichDirectories: false });
    const candidates = vi.spyOn(f.overlay, "syncThreadPrAutoDispatchCandidatesBatch");
    const baseline = vi.spyOn(f.overlay, "initializeNavigationUnreadBaseline");
    await f.service.startOwnerNavigation();
    const expected = primed ? archived : active;
    const repoKey = "github.com/fixture/" + expected.name;
    expect(baseline.mock.lastCall?.[0]).toMatchObject([{ id: "target", title: expected.name,
      projectKey: expected.cwd, gitBranch: expected.gitInfo.branch, gitOriginUrl: expected.gitInfo.originUrl }]);
    expect(f.service.readPrimaryGitRepository("codex", "target")).toBe(repoKey);
    expect(candidates.mock.lastCall?.[0].threads).toEqual([{ backend: "codex", threadId: "target", prKeys: [repoKey + "#1"] }]);
    expect(f.schedules).not.toHaveBeenCalled();
    expect(f.cursors()).toHaveLength(primed ? 1 : 0);
  } finally { await f.close(); }
});

it("the first sidebar display can reuse a live index built by a directory action", async () => {
  const f = await fixture();
  try {
    const index = await loadSidebarNavigationQueryIndex({ callerReason: "mark-navigation-directory-seen" });
    expect(index.threads.map(({ id }) => id)).toEqual(["target"]);
    expect(f.schedules).not.toHaveBeenCalled();
    const calls = f.lists.mock.calls.length;
    await f.display("Federation", "main-sidebar");
    expect(f.lists.mock.calls).toHaveLength(calls);
    await flushAsync();
    expect(f.cursors()).toEqual([undefined, "50"]);
    expect(f.schedules.mock.calls.map(([, diagnostics]) => diagnostics?.callerReason)).toEqual(["federation-navigation-query"]);
  } finally { await f.close(); }
});

it("a forced index refresh gets its own active observation while an ordinary owner listing is pending", async () => {
  const f = await fixture();
  try {
    f.transport.holdNextListing(false);
    const owner = f.service.startOwnerNavigation();
    await f.transport.whenListing(false);
    f.transport.rows!.active = [{ id: "new-target", cwd: "/fixture/new" }];
    const fresh = loadLocalNavigationQueryIndex({ callerReason: "directory-set-announcer", refreshProviders: true });
    await flushAsync();
    f.transport.releaseListings(false);
    const [index] = await Promise.all([fresh, owner]);
    expect(index.threads.map(({ id }) => id)).toEqual(["new-target"]);
    expect(f.schedules).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it("a display that triggers live revalidation can refresh the archive while its cached page is served", async () => {
  const f = await fixture();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await f.display("renderer", "main-sidebar");
    await flushAsync();
    expect(f.cursors()).toEqual([undefined, "50"]);

    const workers = Promise.withResolvers<void>();
    f.transport.listReply = ({ sourceKinds }) => {
      if (sourceKinds?.includes("subAgentThreadSpawn")) {
        f.transport.holdNextListing(false);
        workers.resolve();
      }
      return undefined;
    };
    clock.mockReturnValue(now + 301_000);
    const page = await f.display("Federation", "main-sidebar");
    expect(page.entries.map(({ row }) => row.id)).toEqual(["target"]);
    await workers.promise;
    await flushAsync();
    expect(f.cursors()).toEqual([undefined, "50", undefined, "50"]);
    expect(f.schedules.mock.lastCall?.[1]?.callerReason).toBe("federation-navigation-query");
    expect(page.observation).toBeDefined();
    f.transport.releaseListings(false);
    // An unchanged reconciliation advances the owner observation without
    // invalidating sidebar pages. Observe it without starting another display.
    await vi.waitFor(async () => {
      const current = await loadSidebarNavigationQueryIndex({ callerReason: "navigation-query" });
      expect(current.observedAt).toBeGreaterThan(page.observation!);
    });
  } finally {
    clock.mockRestore();
    await f.close();
  }
});

it("transfers a waiting display when an invalidated index hands its readers to a passive follow-up", async () => {
  const f = await fixture();
  try {
    f.transport.holdNextListing(false);
    const owner = f.service.startOwnerNavigation();
    await f.transport.whenListing(false);
    const page = f.display("renderer");
    await flushAsync();
    await f.restore();
    f.transport.rows!.active.push({ id: "other", cwd: "/fixture/new" });
    const followup = loadLocalNavigationQueryIndex({ callerReason: "directory-set-announcer" });
    f.transport.releaseListings(false);
    const [, shown, index] = await Promise.all([owner, page, followup]);
    expect(index.threads.map(({ id }) => id).sort()).toEqual(["other", "target"]);
    expect(shown.entries.map(({ row }) => row.id)).toEqual(["target"]);
    await flushAsync();
    expect(f.cursors()).toEqual([undefined, "50"]);
    expect(f.schedules.mock.calls.map(([, diagnostics]) => diagnostics?.callerReason)).toEqual(["renderer-navigation-query"]);
  } finally { await f.close(); }
});

it.each([false, true])("starts a queued passive index with only surviving displays (survivor=%s)", async (survivor) => {
  const f = await fixture();
  try {
    f.transport.holdNextListing(false);
    const owner = loadLocalNavigationQueryIndex({ callerReason: "owner-navigation-metadata" });
    await f.transport.whenListing(false);
    await f.restore();
    const followup = loadLocalNavigationQueryIndex({ callerReason: "directory-set-announcer" });
    const remaining = survivor && loadLocalNavigationQueryIndex({ callerReason: "federation-navigation-query", archiveDisplay: true });
    const controller = new AbortController();
    const cancelled = loadLocalNavigationQueryIndex({
      callerReason: "renderer-navigation-query", archiveDisplay: true, signal: controller.signal,
    });
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    f.transport.releaseListings(false);
    await Promise.all([owner, followup, remaining]);
    await flushAsync();
    expect(f.cursors()).toEqual(survivor ? [undefined, "50"] : []);
    expect(f.schedules.mock.calls.map(([, diagnostics]) => diagnostics?.callerReason))
      .toEqual(survivor ? ["federation-navigation-query"] : []);
  } finally { await f.close(); }
});

it("coalesces display waiters at the shared active observation while provider pages are pending", async () => {
  const f = await fixture();
  try {
    f.transport.holdNextListing(false);
    const owner = f.service.startOwnerNavigation();
    await f.transport.whenListing(false);
    const state = [...f.registry["threadListCache"].values()].find((entry) => entry.backend === "codex" && entry.archivedMetadataObservation);
    const subscriptions = vi.spyOn(state!.archivedMetadataObservation!.promise, "then");
    const readers = Array.from({ length: 8 }, (_, i) => f.display(i % 2 ? "Federation" : "renderer"));
    await flushAsync();
    const waiting = subscriptions.mock.calls.length;
    f.transport.releaseListings(false);
    await Promise.all([owner, ...readers]);
    expect(waiting).toBeLessThanOrEqual(1);
    await flushAsync();
    expect(f.cursors()).toEqual([undefined, "50"]);
  } finally { await f.close(); }
});

it("renews expired archive metadata on a cached sidebar without a second active listing", async () => {
  const f = await fixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    await f.display("renderer", "main-sidebar");
    await flushAsync();
    const calls = f.lists.mock.calls.length;
    clock.mockReturnValue(start + 60_000);
    await f.display("Federation", "main-sidebar");
    await flushAsync();
    expect(f.lists.mock.calls).toHaveLength(calls);
    expect(f.cursors()).toEqual([undefined, "50", undefined, "50"]);
  } finally { clock.mockRestore(); await f.close(); }
});

it("keeps the owning display's queued walk when the active pages add an ID", async () => {
  const f = await fixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    await loadLocalNavigationQueryIndex({ callerReason: "owner-navigation-metadata" });
    clock.mockReturnValue(start + 301_000);
    f.transport.rows!.active.push({ id: "new", cwd: "/fixture/added" });
    await f.display("renderer");
    await flushAsync();
    expect(f.cursors()).toEqual([undefined, "50"]);
  } finally { clock.mockRestore(); await f.close(); }
});

it.each(["codex", "all"] as const)("retries a failed archive walk from an ordinary cached %s inventory", async (scope) => {
  const f = await fixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    f.transport.listReply = ({ archived }) => archived !== false ? { error: { code: -32602, message: "fixture archive unavailable" } } : undefined;
    await f.service.listThreads({ backend: scope === "all" ? undefined : scope });
    await flushAsync();
    const attempts = f.cursors().length;
    expect(attempts).toBeGreaterThan(0);
    const active = f.transport.listings.filter(({ archived }) => archived === false).length;
    await f.display("renderer", "main-sidebar");
    await flushAsync();
    expect(f.cursors()).toHaveLength(attempts);

    clock.mockReturnValue(start + 60_000);
    f.transport.listReply = undefined;
    await f.display("Federation", "main-sidebar");
    await flushAsync();
    expect(f.transport.listings.filter(({ archived }) => archived === false)).toHaveLength(active);
    expect(f.cursors().slice(attempts)).toEqual([undefined, "50"]);
  } finally { clock.mockRestore(); await f.close(); }
});

it("bounds failed archive attempts and retries from the same active observation after the refresh interval", async () => {
  const f = await fixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    f.transport.listReply = ({ archived }) => archived !== false ? { error: { code: -32602, message: "fixture archive unavailable" } } : undefined;
    await f.display("renderer");
    await flushAsync();
    expect(f.cursors().length).toBeGreaterThan(0);
    const prior = f.cursors().length;
    for (const reader of ["Federation", "renderer"] as const) {
      await f.display(reader);
      await flushAsync();
      expect(f.cursors()).toHaveLength(prior);
    }
    const active = f.transport.listings.filter(({ archived }) => !archived).length;
    clock.mockReturnValue(start + 60_000);
    f.transport.listReply = undefined;
    await f.display("Federation");
    await flushAsync();
    expect(f.transport.listings.filter(({ archived }) => !archived)).toHaveLength(active);
    expect(f.cursors().slice(prior)).toEqual([undefined, "50"]);
  } finally { clock.mockRestore(); await f.close(); }
});

it.each([false, true])("continues a superseded archive walk only for an explicit inventory reader (joined=%s)", async (joined) => {
  const f = await fixture();
  try {
    f.transport.holdNextListing(true);
    await f.display("renderer");
    await f.transport.whenListing(true);
    const explicit = joined ? f.client.listThreads({ archived: true, enrichDirectories: false }) : undefined;
    await flushAsync();
    await f.restore();
    f.transport.releaseListings(true);
    if (explicit) expect(await explicit).toHaveLength(51);
    await flushAsync();
    expect(f.cursors()).toEqual(joined ? [undefined, "50"] : [undefined]);
  } finally { await f.close(); }
});

it("keeps observed same-ID metadata when a refresh stops at a repeated cursor", async () => {
  const f = await fixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const row = { id: "target", name: "Observed archive title", cwd: "/fixture/known", updatedAt: 10 };
    let partial = false;
    f.transport.listReply = ({ archived, sourceKinds }) => ({ result: {
      data: sourceKinds?.includes("subAgent") ? [] : archived ? partial ? [] : [row] : [{ ...row, name: "Active", updatedAt: 1 }],
      nextCursor: archived && partial ? "repeat" : null,
    } });
    await f.client.listThreads({ archived: true, enrichDirectories: false });
    clock.mockReturnValue(start + 60_000);
    partial = true;
    await f.display("renderer");
    await flushAsync();
    expect((await f.client.listThreads({ cacheOnlyArchivedMetadata: true, enrichDirectories: false }))[0]?.title)
      .toBe("Observed archive title");
    partial = false;
    clock.mockReturnValue(start + 120_000);
    await f.display("Federation");
    await flushAsync();
    expect(f.cursors()).toEqual([undefined, undefined, "repeat", undefined]);
  } finally { clock.mockRestore(); await f.close(); }
});

it.each([false, true])("keeps the last archive metadata when only an unscoped fallback succeeds (inventory reader=%s)", async (joined) => {
  const f = await fixture();
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const known = { id: "target", cwd: "/fixture/prior", name: "Prior archive", updatedAt: 2 };
    let rejectArchive = false;
    let unscoped = 0;
    const entered = Promise.withResolvers<void>();
    f.transport.listReply = ({ archived, sourceKinds }) => {
      if (sourceKinds?.includes("subAgent")) return { result: { data: [], nextCursor: null } };
      if (archived && rejectArchive) {
        entered.resolve();
        return { error: { code: -32602, message: "Archive arguments unsupported" } };
      }
      if (archived === undefined) unscoped++;
      const row = archived ? known : { ...known, name: "Active listing", updatedAt: 1 };
      return { result: { data: [row], nextCursor: null } };
    };
    await f.client.listThreads({ archived: true, enrichDirectories: false });
    clock.mockReturnValue(start + 60_000);
    rejectArchive = true;
    f.transport.holdNextListing(true);
    await Promise.all([f.display("renderer"), entered.promise]);
    const explicit = joined ? f.client.listThreads({ archived: true, enrichDirectories: false }) : undefined;
    await flushAsync();
    f.transport.releaseListings(true);
    await explicit;
    await flushAsync();
    expect(unscoped).toBe(joined ? 1 : 0);
    expect((await f.client.listThreads({ cacheOnlyArchivedMetadata: true, enrichDirectories: false }))[0]?.title).toBe("Prior archive");
  } finally { clock.mockRestore(); await f.close(); }
});
