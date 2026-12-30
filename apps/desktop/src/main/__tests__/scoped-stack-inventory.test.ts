import { flushAsync, waitForCondition } from "./helpers/backend-registry-fixture";
import { expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_FORGE_AGENT_TOOL_POLICY } from "@pwragent/shared/contracts/forge-agent-tools";
import { buildThreadIdentityKey, buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import { disposeDesktopBackendRegistry, initializeDesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import * as environments from "../app-server/codex-environment-config";
import { NavigationDetailService } from "../app-server/navigation-detail-service";
import { readNavigationStackLayers } from "../app-server/navigation-query-source";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { listingDiagnostics } from "../diagnostics/listing-diagnostics";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { readReviewPage } from "../federation/pwf3-git-review";
import { GitlabPrToolClient } from "../pr-status/gitlab-pr-tool-client";
import * as gitRemote from "../pr-status/git-remote";
import * as settings from "../settings/desktop-settings-singleton";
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

async function fixture(activeRows = 750, archivedRows = 2_400, archivedTargetId: string = target.threadId, saved = false) {
  const temp = createTempStateDb("scoped-stack-inventory-");
  const db = StateDb.open(temp.dbPath);
  const overlay = new SqliteOverlayStore(db);
  vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
  setDesktopOverlayStoreForTests(overlay);
  resetAppServerServiceForTests();
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const handoff = vi.fn(async () => { throw new Error("fixture stopped at Git handoff"); });
  const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    ...(saved ? { providerThreadSnapshotStore: { list: () => [], replace: vi.fn() } } : {}),
    gitWorkspaceHandoffService: { handoff } as never,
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
  const workspace = { path: cwd };
  transport.listReply = ({ archived, sourceKinds, cursor, limit }) => {
    if (sourceKinds?.includes("subAgentThreadSpawn")) {
      pages.workers++;
      return { result: { data: [], nextCursor: null } };
    }
    pages[archived ? "archive" : "active"]++;
    const total = archived ? archivedRows : activeRows;
    const start = Number(cursor ?? 0);
    const end = Math.min(start + (limit ?? 50), total);
    const data = Array.from({ length: end - start }, (_, offset) => {
      const id = start + offset;
      return { id: id === 0 ? (archived ? archivedTargetId : target.threadId) : `${archived ? "archived" : "active"}-${id}`,
        name: archived ? "Cached title" : "Active title", updatedAt: archived ? 2 : 1,
        cwd: archived ? "/fixture/cached" : workspace.path, gitInfo: { branch: archived ? "cached-topic" : "topic",
          originUrl: archived ? "https://github.com/fixture/old.git" : "https://github.com/fixture/project.git" } };
    });
    return { result: { data, nextCursor: end < total ? String(end) : null } };
  };
  return { client, registry, transport, pages, preflight, projection, overlay, handoff, workspace,
    restore: async () => {
      const restored = Promise.withResolvers<void>();
      const off = registry.onEvent(({ notification }) => {
        if (notification.method === "thread/unarchived" && notification.params.threadId === "other") restored.resolve();
      });
      try {
        transport.emitNotification({ method: "thread/unarchived", params: { threadId: "other" } });
        await restored.promise;
      } finally { off(); }
    },
    readWatch: () => appServerService["readPrWatchStackHold"](pr, watch),
    readPublication: () => appServerService["readScopedStacks"]([cwd], undefined, undefined, [pr]),
  };
}

it.each(["watch", "publication"] as const)("reads %s inventory without starting an archive walk", async (caller) => {
  const f = await fixture();
  const listingOverlays = vi.spyOn(f.overlay, "getThreadListingOverlayStates");
  const options = vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions");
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
  expect(listingOverlays.mock.calls.filter(([params]) => params.backend === "codex" && !params.withPrAutoDispatchPending)
    .map(([params]) => params.threadIds.length)).toEqual([750]);
  expect(options).not.toHaveBeenCalled();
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
    const options = vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions").mockResolvedValue([]);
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
      expect(options).not.toHaveBeenCalled();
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

    expect(options).toHaveBeenCalledExactlyOnceWith(cwd);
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

it("projects current workspace choices once for scoped and aggregate displays of a stack inventory", async () => {
  const f = await fixture(1, 1);
  const claude = vi.spyOn(f.registry["claudeBackend"], "listThreads").mockResolvedValue([{
    id: target.threadId, source: "claude", title: "Claude", titleSource: "explicit",
    projectKey: "/fixture/claude", linkedDirectories: [],
  }]);
  const acp = vi.spyOn(f.registry["acpBackend"], "listInventorySessions").mockReturnValue([{
    backendId: "acp:kimi", sessions: [{ backendId: "acp:kimi", sessionId: target.threadId, title: "Kimi",
      titleSource: "explicit", cwd: "/fixture/kimi", executionMode: "default", createdAt: 1, updatedAt: 1, status: "idle" }],
  }]);
  const options = vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions").mockImplementation(async (path = "") =>
    [{ id: path, name: path, sourcePath: path, actions: [] }]);

  await f.readPublication();
  const worktree = "/fixture/new-checkout";
  await f.overlay.replaceWorkspaceLinkedDirectory({
    ...target, directory: { id: "pwragent-handoff:target", kind: "worktree", label: "repo", path: cwd, worktreePath: worktree },
  });
  const explicitOptions = vi.spyOn(environments, "listCodexEnvironmentOptions").mockResolvedValue([
    { id: "selected", name: "Selected", sourcePath: worktree, actions: [] },
  ]);
  const detail = await appServerService.getNavigationSelectedDetail({ protocol: 2, ref: target });
  expect(detail.thread?.codexEnvironmentOptions).toMatchObject([{ id: "selected" }]);
  expect(explicitOptions).toHaveBeenCalledExactlyOnceWith(worktree);

  const display = { callerReason: "renderer-navigation-query" } as const;
  const [all, codex, claudeRows] = await Promise.all([
    f.registry.listThreads(display), f.registry.listThreads({ ...display, backend: "codex" }),
    f.registry.listThreads({ ...display, backend: "claude" }),
  ]);
  for (const [source, path] of Object.entries({ codex: worktree, claude: "/fixture/claude", "acp:kimi": "/fixture/kimi" })) {
    expect(all.find(row => row.source === source)).toMatchObject({
      id: target.threadId, codexEnvironmentOptions: [{ id: path }],
    });
  }
  expect(codex).toEqual(all.filter(row => row.source === "codex"));
  expect(claudeRows).toEqual(all.filter(row => row.source === "claude"));
  expect(options.mock.calls.map(([path]) => path).sort()).toEqual(["/fixture/claude", "/fixture/kimi", worktree]);
  expect(claude).toHaveBeenCalledTimes(1);
  expect(acp).toHaveBeenCalledTimes(1);
  await waitForCondition(() => f.pages.archive === 1);
  expect(f.pages).toEqual({ active: 1, workers: 1, archive: 1 });
});

it.each(["expiry", "restore"] as const)("keeps the newer inventory when an older picker finishes after %s", async cause => {
  const f = await fixture(1, 1);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const choice = (id: string) => [{ id, name: id, sourcePath: cwd, actions: [] }];
  await f.readPublication();
  vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions").mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return choice("old");
  }).mockResolvedValue(choice("new"));
  const display = () => f.registry.listThreads({ callerReason: "ipc-list-threads" });
  const oldDisplay = display();
  try {
    await Promise.race([started.promise, oldDisplay.then(() => { throw new Error("Display skipped picker discovery"); })]);
    await waitForCondition(() => f.pages.archive === 1);
    if (cause === "expiry") {
      now += 300_000;
    } else {
      await f.restore();
    }
    await f.readPublication();
    await flushAsync();
    expect(f.pages.archive).toBe(1);
    expect((await display())[0]).toHaveProperty("codexEnvironmentOptions", choice("new"));
  } finally { release.resolve(); }
  expect((await oldDisplay)[0]).toHaveProperty("codexEnvironmentOptions", choice("old"));
  expect(f.registry.getCachedThreadSummary(target)).toHaveProperty("codexEnvironmentOptions", choice("new"));
  expect((await display())[0]).toHaveProperty("codexEnvironmentOptions", choice("new"));
  await waitForCondition(() => f.pages.archive === 2);
  expect(f.pages).toEqual({ active: 2, workers: 2, archive: 2 });
});

it.each([false, true])("keeps the picker retry deadline across scopes (aggregate joined early=%s)", async joined => {
  const f = await fixture(1, 1);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const choice = [{ id: "recovered", name: "Recovered", sourcePath: cwd, actions: [] }];
  const options = vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions")
    .mockRejectedValueOnce(Object.assign(new Error("fixture timeout"), { code: "ETIMEDOUT" }))
    .mockResolvedValue(choice);
  await f.readPublication();
  const display = { callerReason: "ipc-list-threads" } as const;
  expect((await f.registry.listThreads({ ...display, backend: "codex" }))[0]).not.toHaveProperty("codexEnvironmentOptions");
  if (joined) {
    now += 4_999;
    expect((await f.registry.listThreads(display))[0]).not.toHaveProperty("codexEnvironmentOptions");
    expect(options).toHaveBeenCalledTimes(1);
    now++;
  } else {
    now += 5_000;
  }
  expect((await f.registry.listThreads(display))[0]).toHaveProperty("codexEnvironmentOptions", choice);
  expect(options).toHaveBeenCalledTimes(2);
  expect(f.pages.active).toBe(joined ? 2 : 1);
  expect(f.pages.workers).toBe(joined ? 2 : 1);
});

it.each(["pending", "complete"])("uses the new checkout when the scoped picker retry is %s", async order => {
  const f = await fixture(1, 1, "other");
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const options = vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions")
    .mockRejectedValueOnce(Object.assign(new Error("fixture timeout"), { code: "ETIMEDOUT" }))
    .mockImplementation(async (path = "") => [{ id: path, name: path, sourcePath: path, actions: [] }]);
  await f.readPublication();
  const display = { callerReason: "ipc-list-threads" } as const;
  const scoped = () => f.registry.listThreads({ ...display, backend: "codex" });
  await scoped();
  now += 5_000;
  f.workspace.path = "/fixture/moved";
  if (order === "pending") f.transport.holdNextListing(false);
  const retry = scoped();
  if (order === "pending") await waitForCondition(() => f.pages.active === 2);
  else await retry;
  const aggregate = f.registry.listThreads(display);
  if (order === "pending") await flushAsync();
  f.transport.releaseListings(false);
  const current = await retry;
  expect(current[0]).toMatchObject({ codexEnvironmentOptions: [{ id: f.workspace.path }] });
  expect(await aggregate).toEqual(current);
  expect(options).toHaveBeenCalledTimes(2);
  expect(f.pages.active).toBe(2);
  expect(f.pages.workers).toBe(2);
});

it.each([false, true])("serves selected details from the projected observation (saved Claude view first=%s)", async savedFirst => {
  const f = await fixture(1, 1, target.threadId, savedFirst);
  const choice = [{ id: "display", name: "Display", sourcePath: cwd, actions: [] }];
  vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions").mockResolvedValue(choice);
  const explicit = vi.spyOn(environments, "listCodexEnvironmentOptions").mockResolvedValue([]);
  await f.readPublication();
  if (savedFirst) await f.registry.readSavedNavigationThreads("claude");
  await f.registry.listThreads({ callerReason: "ipc-list-threads" });
  const service = new NavigationDetailService(f.registry);
  for (let i = 0; i < 2; i++) {
    const detail = await service.readSelectedDetail({ protocol: 2, ref: target });
    expect(detail.thread?.codexEnvironmentOptions).toEqual(choice);
  }
  expect(explicit).not.toHaveBeenCalled();
});

it("keeps non-Codex saved views independent of a pending Codex picker", async () => {
  const f = await fixture(1, 1, "other", true);
  await f.readPublication();
  const options = vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions").mockResolvedValue([]);
  await Promise.all([f.registry.readSavedNavigationThreads("claude"), f.registry.readSavedNavigationThreads("acp:kimi")]);
  expect(options).not.toHaveBeenCalled();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const choice = [{ id: "live", name: "Live", sourcePath: cwd, actions: [] }];
  options.mockImplementation(async () => {
    started.resolve();
    await release.promise;
    return choice;
  });
  const membership = vi.spyOn(f.registry["providerThreadSnapshotStore"]!, "list");
  const all = f.registry.readSavedNavigationThreads();
  const scoped = Promise.all([f.registry.readSavedNavigationThreads("claude"), f.registry.readSavedNavigationThreads("acp:kimi")]);
  try {
    await started.promise;
    await flushAsync();
    expect(await Promise.race([scoped, Promise.resolve("blocked")])).toEqual([[], []]);
  } finally { release.resolve(); }
  expect((await all)?.[0]).toHaveProperty("codexEnvironmentOptions", choice);
  expect(membership).toHaveBeenCalledTimes(1);
  expect(options).toHaveBeenCalledTimes(1);
});

it("shares saved membership with a display arriving during picker discovery", async () => {
  const f = await fixture(1, 1, "other", true);
  await f.readPublication();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions").mockImplementation(async () => {
    started.resolve();
    await release.promise;
    return [];
  });
  const membership = vi.spyOn(f.registry["providerThreadSnapshotStore"]!, "list");
  const all = f.registry.readSavedNavigationThreads();
  await started.promise;
  const scoped = f.registry.readSavedNavigationThreads("codex");
  release.resolve();
  expect(await scoped).toEqual(await all);
  expect(membership).toHaveBeenCalledTimes(1);
  await f.registry.readSavedNavigationThreads();
  expect(membership).toHaveBeenCalledTimes(2);
});

it.each(["expiry", "restore"])("reads the new saved membership when %s overtakes the overlay read", async cause => {
  const f = await fixture(1, 1, "other", true);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions").mockImplementation(async (path = "") =>
    [{ id: path, name: path, sourcePath: path, actions: [] }]);
  await f.readPublication();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const readOverlays = f.overlay.getThreadListingOverlayStates.bind(f.overlay);
  vi.spyOn(f.overlay, "getThreadListingOverlayStates").mockImplementationOnce(async params => {
    const overlays = await readOverlays(params);
    started.resolve();
    await release.promise;
    return overlays;
  });
  const oldRead = f.registry.readSavedNavigationThreads();
  try {
    await started.promise;
    if (cause === "expiry") now += 300_000;
    else await f.restore();
    f.workspace.path = "/fixture/moved";
    await f.readPublication();
    const next = f.registry.readSavedNavigationThreads("codex");
    release.resolve();
    expect((await next)?.[0]).toMatchObject({ codexEnvironmentOptions: [{ id: f.workspace.path }] });
  } finally { release.resolve(); }
  expect((await oldRead)?.[0]).toMatchObject({ codexEnvironmentOptions: [{ id: cwd }] });
  expect(f.registry.getCachedThreadSummary(target)).toMatchObject({ codexEnvironmentOptions: [{ id: f.workspace.path }] });
});

it("stops saved hydration before storage access when the owner closes during picker discovery", async () => {
  const f = await fixture(1, 1, "other", true);
  await f.readPublication();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(environments, "listBackgroundCodexEnvironmentOptions").mockImplementation(async () => {
    started.resolve();
    await release.promise;
    return [];
  });
  const read = f.registry.readSavedNavigationThreads("codex");
  await started.promise;
  await f.registry.close();
  const overlays = vi.spyOn(f.overlay, "getThreadListingOverlayStates");
  release.resolve();
  expect(await read).toEqual([]);
  expect(overlays).not.toHaveBeenCalled();
});

it("leaves archive display demand with the new generation when restore overtakes stack inventory", async () => {
  const f = await fixture(1, 1);
  f.transport.holdNextListing(false);
  const publication = f.readPublication();
  await f.transport.whenListing(false);
  const display = () => f.registry.listThreads({ callerReason: "renderer-navigation-query" });
  const oldDisplay = display();
  await flushAsync();
  await f.restore();
  f.transport.releaseListings(false);
  await Promise.all([publication, oldDisplay]);
  await flushAsync();
  expect(f.pages).toEqual({ active: 1, workers: 1, archive: 0 });

  await f.readPublication();
  await flushAsync();
  expect(f.pages).toEqual({ active: 2, workers: 2, archive: 0 });
  await display();
  await waitForCondition(() => f.pages.archive === 1);
  expect(f.pages).toEqual({ active: 2, workers: 2, archive: 1 });
});

it("keeps the inventory deadline when a display opens just before a workspace handoff", async () => {
  const f = await fixture(1, 1, "other");
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  await f.readPublication();
  now += 299_999;
  await f.registry.listThreads({ callerReason: "ipc-list-threads" });
  await waitForCondition(() => f.pages.archive === 1);
  expect(f.pages).toEqual({ active: 1, workers: 1, archive: 1 });

  now++;
  f.workspace.path = "/fixture/moved";
  await expect(f.registry.handoffThreadWorkspace({
    ...target, direction: "local-to-worktree", baseRef: "main",
  })).rejects.toThrow("fixture stopped at Git handoff");
  expect(f.handoff).toHaveBeenCalledWith(expect.objectContaining({
    sourcePath: f.workspace.path, repositoryPath: f.workspace.path,
  }));
  expect(f.pages).toEqual({ active: 2, workers: 2, archive: 1 });
});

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

// Use the real registry, policy gate, service and provider projections. Only
// the provider transports and this owner's exact Codex reads are controlled.
async function attachedReview(lab = false, others = 750) {
  const { registry, overlay, client, pages, transport } = await fixture(others + 1);
  const head = "a".repeat(40), base = "b".repeat(40);
  const url = lab ? "https://gitlab.com/fixture/project/-/merge_requests/17" : pr.url;
  if (lab) await overlay.setThreadPullRequests({ ...target, prs: [{ ...pr, provider: "gitlab.com", url }] });
  vi.spyOn(client, "hasAppServerProcess").mockReturnValue(true);
  transport.rows = { active: [{ id: target.threadId, cwd }], archived: [] };
  const exact = vi.spyOn(client, "readThreadSummary");
  const membership = vi.spyOn(client, "readArchivedThreadMembership").mockImplementation(async (ids, _, scoped) => {
    expect([Array.from(ids), scoped]).toEqual([[target.threadId], true]);
    return { threadIds: new Set<string>(), coveredThreadIds: ids, isCurrent: () => true };
  });
  const inventory = vi.spyOn(registry, "listThreads");
  const remotes = vi.spyOn(gitRemote, "readForgeRepositoryRemotes").mockResolvedValue([]);
  vi.spyOn(settings, "getDesktopSettingsService").mockReturnValue({ isForgeEnabled: () => true } as never);
  registry.setForgeReadHandlers((...args) => appServerService.readForgeForTool(...args), vi.fn());
  registry.setForgePrToolHandler((...args) => appServerService.runForgePrToolForAgent(...args), undefined,
    (...args) => appServerService.readAttachedReview(...args));
  const raw: { url: unknown } = { url };
  const provider = vi.fn((path: string) => {
    if (path.includes("/comments?") || path.includes("/notes?")) return [];
    if (lab) return { iid: 17, web_url: raw.url, source_branch: "topic", target_branch: "main", sha: head, diff_refs: { base_sha: base } };
    return { number: 17, html_url: raw.url, head: { ref: "topic", sha: head }, base: { ref: "main", sha: base } };
  });
  const ci = appServerService.getForgeCiClient();
  vi.spyOn(ci, "requestGithub").mockImplementation(async (_repo, request) => provider(request.path));
  appServerService["gitlabPrToolClient"] = new GitlabPrToolClient({
    gitlab: { readApi: async <T>(_host: string, path: string) => provider(path) as T, writeApi: vi.fn(), uploadProjectFile: vi.fn() },
  });
  const checks = vi.spyOn(ci, "execute").mockResolvedValue({ headSha: head, checks: [], statuses: [], page: 1,
    repository: { provider: "github", host: "github.com", owner: "fixture", repo: "project" }, source: "provider", fetchedAt: 1 });
  const read = (section: "comments" | "checks" = "comments") => readReviewPage(registry, "owner", target, {
    section, target: { thread: target, url, head, base, owner: "owner", sourceBranch: "topic", targetBranch: "main" },
  }, { signal: new AbortController().signal });
  return { read, raw, url, provider, checks, exact, membership, inventory, remotes, pages, registry, overlay };
}

it("scopes a review page to its exact attachment without walking the backend or its remotes", async () => {
  const f = await attachedReview();
  for (const section of ["comments", "checks"] as const) {
    await expect(f.read(section)).resolves.toMatchObject({ section, rows: [] });
  }
  expect(f.provider).toHaveBeenCalledTimes(5);
  expect(f.checks).toHaveBeenCalledOnce();
  expect(f.exact).toHaveBeenCalledTimes(4);
  expect(f.membership).toHaveBeenCalledTimes(4);
  expect(f.inventory).not.toHaveBeenCalled();
  expect(f.remotes).not.toHaveBeenCalled();
  expect(f.pages).toEqual({ active: 0, workers: 0, archive: 0 });
});

it("rechecks tool access for each read and the exact attachment after reading checks", async () => {
  const f = await attachedReview(false, 1);
  const policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
  f.registry.setForgeToolPolicyResolver(() => policy);
  const provider = f.provider.getMockImplementation()!;
  f.provider.mockImplementationOnce(path => {
    policy.access.read = "off";
    return provider(path);
  });
  await expect(f.read("checks")).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(f.checks).not.toHaveBeenCalled();
  policy.access.read = "allow";
  const checks = f.checks.getMockImplementation()!;
  f.checks.mockImplementationOnce(async (...args) => {
    await f.overlay.setThreadPullRequests({ ...target, prs: [] });
    return checks(...args);
  });
  await expect(f.read("checks")).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(f.checks).toHaveBeenCalledOnce();
  expect(f.membership).toHaveBeenCalledTimes(3);
  expect(f.inventory).not.toHaveBeenCalled();
});

it.each([false, true])("never treats a generated display URL as proof of the live review (GitLab %s)", async lab => {
  const f = await attachedReview(lab, 1);
  await expect(f.read()).resolves.toMatchObject({ section: "comments" });
  const projection = f.provider.getMockImplementation()!;
  f.provider.mockImplementationOnce(projection).mockImplementationOnce(path => {
    f.raw.url = undefined;
    return projection(path);
  });
  await expect(f.read()).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  for (const value of [undefined, "invalid", f.url.replace("https://", "https://other."), f.url.replace("fixture", "redirect")]) {
    f.provider.mockClear();
    f.raw.url = value;
    await expect(f.read()).rejects.toMatchObject({ code: E.ERR_CONFLICT });
    expect(f.provider).toHaveBeenCalledTimes(1);
  }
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
