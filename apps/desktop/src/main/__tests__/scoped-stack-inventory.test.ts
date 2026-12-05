import { flushAsync, waitForCondition } from "./helpers/backend-registry-fixture";
import { expect, it, onTestFinished, vi } from "vitest";
import { buildThreadIdentityKey, buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import { disposeDesktopBackendRegistry, initializeDesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { readNavigationStackLayers } from "../app-server/navigation-query-source";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { listingDiagnostics } from "../diagnostics/listing-diagnostics";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import * as gitRemote from "../pr-status/git-remote";
import { getDesktopStackReader } from "../stacks/stack-reader";
import * as appState from "../state/app-state";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { ArchiveCleanupTransport } from "./fixtures/archive-cleanup-transport";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const target = { backend: "codex", threadId: "target" } as const;
const cwd = "/fixture/checkout";
const pr = {
  provider: "github.com", org: "fixture", repo: "project", number: 17, state: "passing", lifecycleState: "merged",
  headRefName: "topic", url: "https://github.com/fixture/project/pull/17", linkedDirectoryPaths: [cwd],
} satisfies PrSummary;
const watch: ThreadPullRequestWatchSummary = {
  ...target, watchId: "watch", prKey: buildPullRequestStatusKey(pr), prUrl: pr.url, prNumber: pr.number,
  headSha: "a".repeat(40), kind: "terminal", notifyOn: ["merged"], createdAt: 1, failureHandledByAutoFix: false,
};

async function fixture() {
  const temp = createTempStateDb("scoped-stack-inventory-");
  const db = StateDb.open(temp.dbPath);
  const overlay = new SqliteOverlayStore(db);
  vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
  setDesktopOverlayStoreForTests(overlay);
  resetAppServerServiceForTests();
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    codexClient: client, overlayStore: overlay, messagingStore: null,
    useMachineAcpDiscovery: false, useMachineClaudeDiscovery: false,
  }));
  const reader = getDesktopStackReader();
  const preflight = vi.spyOn(reader, "preflightCatalogs").mockResolvedValue([{
    status: "ok", catalog: { schemaVersion: 1, repository: "github.com:fixture/project",
      stacks: [{ trunk: { branch: "main" }, branches: [{ branch: "topic", pullRequest: { number: 17 } }] }] },
  }]);
  const projection = vi.spyOn(reader, "read").mockResolvedValue({ stacks: [], catalogs: [] });
  const transport = ArchiveCleanupTransport.latest;
  onTestFinished(async () => {
    transport.releaseListings();
    listingDiagnostics.setEnabled(false, "replay");
    await appServerService.close();
    await disposeDesktopBackendRegistry();
    resetDesktopOverlayStoreForTests();
    vi.restoreAllMocks();
    db.close();
    removeTempStateDbDir(temp.tempDir);
  });
  await client.getInitializeResult();
  await overlay.setThreadPin({ ...target, pinnedRank: "pinned" });
  await overlay.setThreadPullRequests({ ...target, prs: [pr] });
  const pages = { active: 0, workers: 0, archive: 0 };
  transport.listReply = ({ archived, sourceKinds, cursor, limit }) => {
    if (sourceKinds?.includes("subAgentThreadSpawn")) {
      pages.workers++;
      return { result: { data: [], nextCursor: null } };
    }
    pages[archived ? "archive" : "active"]++;
    const total = archived ? 2_400 : 750;
    const start = Number(cursor ?? 0);
    const end = Math.min(start + (limit ?? 50), total);
    const data = Array.from({ length: end - start }, (_, offset) => {
      const id = start + offset;
      return { id: id === 0 ? target.threadId : `${archived ? "archived" : "active"}-${id}`,
        name: archived ? "Cached title" : "Active title", updatedAt: archived ? 2 : 1,
        cwd: archived ? "/fixture/cached" : cwd, gitInfo: { branch: archived ? "cached-topic" : "topic",
          originUrl: archived ? "https://github.com/fixture/old.git" : "https://github.com/fixture/project.git" } };
    });
    return { result: { data, nextCursor: end < total ? String(end) : null } };
  };
  return { client, registry, transport, pages, preflight, projection, overlay,
    readWatch: () => appServerService["readPrWatchStackHold"](pr, watch),
    readPublication: () => appServerService["readScopedStacks"]([cwd], undefined, undefined, [pr]),
  };
}

it.each(["watch", "publication"] as const)("reads %s inventory without starting an archive walk", async (caller) => {
  const f = await fixture();
  const warm = caller === "publication";
  if (warm) {
    await f.client.listThreads({ archived: true, enrichDirectories: false });
    f.pages.archive = 0;
  } else {
    f.preflight.mockResolvedValueOnce([{ status: "missing" }]);
    await f.readWatch();
    expect(f.pages).toEqual({ active: 0, workers: 0, archive: 0 });
  }

  listingDiagnostics.setEnabled(true, "replay");
  if (caller === "watch") await f.readWatch();
  else await f.readPublication();
  await flushAsync();
  expect(f.pages).toEqual({ active: 15, workers: 1, archive: 0 });
  const targetRow = f.projection.mock.calls[0]?.[0].find(row => row.id === target.threadId);
  expect(targetRow).toMatchObject({
    title: warm ? "Cached title" : "Active title", archiveRetentionProtectedReason: "Pinned thread",
    linkedDirectories: [expect.objectContaining({ path: warm ? "/fixture/cached" : cwd })],
    gitBranch: warm ? "cached-topic" : "topic",
    gitOriginUrl: warm ? "https://github.com/fixture/old.git" : "https://github.com/fixture/project.git",
    prs: [expect.objectContaining({ number: pr.number })],
  });
  const providerCalls = listingDiagnostics.snapshot().events.filter(event =>
    event.stage === "provider-rpc" && event.phase === "start" && event.page);
  expect(providerCalls.map(event => event.caller)).toEqual(Array(16).fill("stack-inventory"));
});

it("reads current PR attachments on each Auto-fix guard with zero retained-overlay rows", async () => {
  const { overlay, projection, pages } = await fixture();
  const open = { ...pr, lifecycleState: "open" as const };
  await overlay.setThreadPullRequests({ ...target, prs: [open] });
  appServerService["setThreadPrAttachment"](buildThreadIdentityKey(target.backend, target.threadId), {
    backend: target.backend, primaryRepoKey: "github.com/fixture/project", prs: [open],
  });
  const retained = vi.spyOn(overlay, "getThreadListingOverlayStates");
  const attachments = vi.spyOn(overlay, "readNavigationPullRequests");
  const read = () => appServerService.automationStackHold({ ...target, context: { workspacePath: cwd, pullRequest: open } });
  await read();
  await overlay.setThreadPullRequests({ ...target, prs: [] });
  await read();

  expect(projection.mock.calls.map(([rows]) => rows.find(row => row.id === target.threadId)?.prs?.map(pr => pr.number)))
    .toEqual([[pr.number], []]);
  expect(attachments.mock.calls.map(([rows]) => rows.length)).toEqual([750, 750]);
  // The provider listing and the shared display environment projection each
  // read the cold inventory once. Auto-fix adds no retention pass per guard.
  expect(retained.mock.calls.reduce((count, [request]) => count + request.threadIds.length, 0)).toBeLessThanOrEqual(1500);
  expect(retained.mock.calls.filter(([request]) => request.withPrAutoDispatchPending)
    .map(([request]) => request.threadIds.length)).toEqual([]);
  expect(pages.archive).toBe(0);
});

it.each(["before", "during", "after"] as const)(
  "shares one display walk when viewers arrive %s a stack publication read", async (order) => {
    const f = await fixture();
    const owner = new DesktopFederationRuntime().localBackend();
    const listings = vi.spyOn(f.registry, "listThreads");
    const display = () => Promise.all([
      appServerService.getNavigationQueryPage({
        protocol: 2, consumer: "mentions", query: { kind: "exact", identities: [target] },
      }),
      owner.getNavigationQueryPage!({
        protocol: 2, consumer: "main-sidebar", backend: "codex", query: { kind: "lens", lens: "inbox" },
      }, { requesterInstanceId: "fixture-viewer" }),
    ]);
    listingDiagnostics.setEnabled(true, "replay");
    if (order !== "after") f.transport.holdNextListing(false);
    const first = order === "before" ? display() : f.readPublication();
    if (order === "after") {
      await first;
      await flushAsync();
      expect(f.pages.archive).toBe(0);
    } else {
      await f.transport.whenListing(false);
    }
    const second = order === "before" ? f.readPublication() : display();
    if (order !== "after") {
      await waitForCondition(() => listings.mock.calls.some(([params]) => order === "before"
        ? params?.callerReason === "stack-inventory"
        : params?.callerReason === "renderer-navigation-query" || params?.callerReason === "federation-navigation-query"));
    }
    f.transport.releaseListings(false);
    await Promise.all([first, second]);
    await waitForCondition(() => f.pages.archive >= 48);

    expect(f.pages).toEqual({ active: 15, workers: 1, archive: 48 });
    expect(f.transport.listings.filter(page => page.archived).map(page => page.cursor))
      .toEqual(Array.from({ length: 48 }, (_, i) => i ? String(i * 50) : undefined));
    const callers = listingDiagnostics.snapshot().events.filter(event =>
      event.stage === "provider-rpc" && event.phase === "start" && event.page
      && event.caller?.endsWith(":archived-metadata")).map(event => event.caller);
    expect(callers).toHaveLength(48);
    expect(new Set(callers).size).toBe(1);
    expect(["renderer-navigation-query:archived-metadata", "federation-navigation-query:archived-metadata"])
      .toContain(callers[0]);
  },
);

it("attributes a cold selected stack detail's archive walk to the display", async () => {
  const f = await fixture();
  listingDiagnostics.setEnabled(true, "replay");
  await readNavigationStackLayers(target);
  await waitForCondition(() => f.pages.archive >= 48);
  expect(f.pages).toEqual({ active: 15, workers: 1, archive: 48 });
  const archived = listingDiagnostics.snapshot().events.filter(event =>
    event.stage === "provider-rpc" && event.phase === "start" && event.page
    && event.caller === "selected-stack-detail:archived-metadata");
  expect(archived).toHaveLength(48);
});

it("resolves an active list_stacks caller without an archive display read", async () => {
  const f = await fixture();
  vi.spyOn(gitRemote, "readForgeRepositoryRemotes").mockResolvedValue([]);
  const context = { ...target, transport: "mcp" } as const;
  await expect(appServerService.runForgePrToolForAgent("list_stacks", {}, context))
    .resolves.toMatchObject({ ...target, stacks: [] });
  await flushAsync();
  expect(f.pages).toEqual({ active: 15, workers: 1, archive: 0 });
});

it("refreshes expired display metadata when the IPC display opened before stack inventory", async () => {
  const f = await fixture();
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  await appServerService.listThreads({});
  await waitForCondition(() => f.pages.archive === 48);
  now += 60_000;
  await f.readWatch();
  await flushAsync();
  expect(f.pages.archive).toBe(48);
  await appServerService.listThreads({});
  await waitForCondition(() => f.pages.archive === 96);
  expect(f.pages).toEqual({ active: 15, workers: 1, archive: 96 });
});

it("checks archived membership when the forge caller has no active row", async () => {
  const f = await fixture();
  vi.spyOn(gitRemote, "readForgeRepositoryRemotes").mockResolvedValue([]);
  const observe = vi.spyOn(f.registry, "observeArchivedThreads");
  const archived = { backend: "codex", threadId: "archived-1" } as const;
  listingDiagnostics.setEnabled(true, "replay");
  await expect(appServerService.runForgePrToolForAgent("list_stacks", {}, { ...archived, transport: "mcp" }))
    .resolves.toMatchObject(archived);
  await flushAsync();
  expect(observe).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([archived]), expect.any(Number));
  expect(f.pages.archive).toBe(48);
  expect(listingDiagnostics.snapshot().events.some(event => event.caller?.endsWith(":archived-metadata"))).toBe(false);
});
