import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NAVIGATION_LIVE_INDEX_RECONCILED_METHOD } from "@pwragent/shared/navigation-query-events";
import type { NavigationQueryRequest, PrSummary } from "@pwragent/shared/contracts/navigation";
import { flushAsync } from "./helpers/backend-registry-fixture";
import { ArchiveCleanupTransport } from "./fixtures/archive-cleanup-transport";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { disposeDesktopBackendRegistry, initializeDesktopBackendRegistry } from "../app-server/backend-registry";
import { disposeDesktopAppServerService, initializeDesktopAppServerService } from "../app-server/desktop-app-server-service";
import { loadLocalNavigationQueryIndex, loadSidebarNavigationQueryIndex } from "../app-server/navigation-query-source";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { StateDb } from "../state/state-db";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

async function fixture() {
  const temp = createTempStateDb("owner-navigation-archive-");
  const db = StateDb.open(temp.dbPath);
  const overlay = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(overlay);
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    codexClient: client, messagingStore: null, overlayStore: overlay,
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
  return { dir: temp.tempDir, service, registry, lists, schedules, transport, client, overlay, display, restore,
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
    const finished = Promise.withResolvers<void>();
    const off = f.registry.onEvent(({ notification }) => {
      if (notification.method === "navigation/invalidated" && notification.params.sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD) finished.resolve();
    });
    f.transport.releaseListings(false);
    try { await finished.promise; } finally { off(); }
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
