import { addAbortListener } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import electronLog from "electron-log/node.js";
import fc from "fast-check";
import { afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import {
  buildPullRequestStatusKey,
  type NavigationQueryRequest,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import { NAVIGATION_LIVE_INDEX_RECONCILED_METHOD } from "@pwragent/shared/navigation-query-events";
import { STACK_DETAIL_REUSE_MS } from "@pwragent/shared/stacks/stack-status";
import { NavigationDirectoryScope } from "@pwragent/owner-core/navigation-directory-scope";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import * as windowsJob from "../windows-job-wrapper";
import { SidebarCheckoutLaunchBudget, sidebarCheckoutLaunchBudget } from "../git-info/sidebar-checkout-launch-budget";
import { SharedPrMetadataRead } from "../pr-status/pr-metadata-process";
import * as gitExecutable from "../app-server/git-executable";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";
import { appendViewerNavigationPins } from "../app-server/navigation-viewer-pins";
import { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { gitSubprocessDiagnostics, type GitSubprocessPurpose, type StackCheckoutSource } from "../diagnostics/git-subprocess-diagnostics";
import { GitUserRefreshBudget } from "../git-info/read-cache";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import * as appState from "../state/app-state";
import { StateDb } from "../state/state-db";
import { StackReader, StackReadObservation } from "../stacks/stack-reader";
import { isolateProcessGitEnvironment, runIsolatedGitSync } from "./helpers/isolated-git";

const mocks = vi.hoisted(() => ({
  windowsJobLauncher: undefined as string | undefined,
  profileStore: undefined as SqliteOverlayStore | undefined,
  messaging: {
    findActiveBindings: vi.fn(async () => []),
    findActiveBindingsForThread: vi.fn(async () => []),
  },
}));

vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => {
    if (!mocks.profileStore) throw new Error("Overlay store not initialized for test");
    return mocks.profileStore;
  },
}));
vi.mock("../messaging/desktop-messaging-store", () => ({ getDesktopMessagingStore: () => mocks.messaging }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: vi.fn() }));
vi.mock("../app-server/scratch-projects", () => ({ resolveScratchProjectsRoots: () => [] }));
vi.mock("../windows-job-launcher-path", () => ({ windowsJobLauncherPath: () => mocks.windowsJobLauncher }));

import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import {
  loadLocalNavigationQueryIndex,
  loadSidebarNavigationQueryIndex,
  navigationQueryShowsStacks,
  projectSelectedStackLayers,
  readNavigationStackLayers,
} from "../app-server/navigation-query-source";

type GitLaunchRecord = {
  cwd: string;
  args: string[];
  purpose: GitSubprocessPurpose;
  stackCheckoutSource?: StackCheckoutSource;
  failed?: boolean;
};

const git = (cwd: string, ...args: string[]) => runIsolatedGitSync(cwd, args).trim();
const commit = (cwd: string, message: string) =>
  git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-q", "-m", message);

function countLaunches(launches: readonly GitLaunchRecord[]) {
  const byPurpose: Partial<Record<GitSubprocessPurpose, number>> = {};
  const byArgv = new Map<string, number>();
  for (const launch of launches) {
    byPurpose[launch.purpose] = (byPurpose[launch.purpose] ?? 0) + 1;
    const key = `${launch.purpose}:${launch.args[0] ?? ""}`;
    byArgv.set(key, (byArgv.get(key) ?? 0) + 1);
  }
  return {
    total: launches.length,
    stackStatus: byPurpose["stack-status"] ?? 0,
    stackCheckout: byPurpose["stack-checkout"] ?? 0,
    byPurpose,
    byArgv,
  };
}

async function createRealGitSidebarFixture(catalogCount: number) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-nav-stack-reuse-")));
  const restoreGit = isolateProcessGitEnvironment();
  const home = path.join(base, "home");
  const pwragentRoot = path.join(base, "pwragent");
  const profile = "stack-reuse-fixture";
  const stateDir = path.join(pwragentRoot, "profiles", profile, "state");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(stateDir, { recursive: true })]);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("XDG_CONFIG_HOME", home);
  vi.stubEnv("PWRAGENT_HOME", pwragentRoot);
  vi.stubEnv("PWRAGENT_PROFILE", profile);

  // 1. Bound stack repo: primary + linked worktree for stack layer s1.
  const boundRoot = path.join(base, "bound-repo");
  git(base, "init", "-q", "-b", "main", boundRoot);
  commit(boundRoot, "bound trunk");
  git(boundRoot, "remote", "add", "origin", "https://github.com/fixture/bound.git");
  const boundTrunk = git(boundRoot, "rev-parse", "HEAD");
  git(boundRoot, "checkout", "-q", "-b", "s1");
  commit(boundRoot, "bound layer 1");
  const boundHead = git(boundRoot, "rev-parse", "HEAD");
  git(boundRoot, "update-ref", "refs/remotes/origin/s1", boundHead);
  git(boundRoot, "config", "branch.s1.remote", "origin");
  git(boundRoot, "config", "branch.s1.merge", "refs/heads/s1");
  git(boundRoot, "checkout", "-q", "main");
  const boundWorktree = path.join(base, "bound-wt1");
  git(boundRoot, "worktree", "add", "-q", boundWorktree, "s1");
  const boundWorktreeReal = await realpath(boundWorktree);
  const writeBoundCatalog = async (overrides?: { head?: string; trunk?: string; branch?: string }) => {
    await writeFile(path.join(boundRoot, ".git", "gh-stack"), JSON.stringify({
      schemaVersion: 1,
      repository: "github.com:fixture/bound",
      stacks: [{
        trunk: { branch: "main", head: overrides?.trunk ?? boundTrunk },
        branches: [{
          branch: overrides?.branch ?? "s1",
          head: overrides?.head ?? boundHead,
          base: overrides?.trunk ?? boundTrunk,
          pullRequest: { number: 11 },
        }],
      }],
    }));
  };
  await writeBoundCatalog();

  // 2. Independent catalog repos (catalogCount - 1 additional stack-bearing clones).
  const independentRepos: { root: string; branch: string; threadId: string; repository: string }[] = [];
  for (let index = 1; index < catalogCount; index++) {
    const repoRoot = path.join(base, `catalog-${index}`);
    git(base, "init", "-q", "-b", "main", repoRoot);
    commit(repoRoot, `catalog ${index} trunk`);
    const trunk = git(repoRoot, "rev-parse", "HEAD");
    const branch = `feat-${index}`;
    git(repoRoot, "checkout", "-q", "-b", branch);
    commit(repoRoot, `catalog ${index} layer`);
    const head = git(repoRoot, "rev-parse", "HEAD");
    const repository = `github.com:fixture/catalog-${index}`;
    await writeFile(path.join(repoRoot, ".git", "gh-stack"), JSON.stringify({
      schemaVersion: 1,
      repository,
      stacks: [{
        trunk: { branch: "main", head: trunk },
        branches: [{ branch, head, base: trunk }],
      }],
    }));
    independentRepos.push({ root: repoRoot, branch, threadId: `catalog-thread-${index}`, repository });
  }

  // Real SQLite overlay store so markThreadSeen / setThreadReaction / overlay writes
  // genuinely advance readOwnerNavigationSourceVersion() and readNavigationSourceVersion().
  const db = StateDb.open(path.join(stateDir, "state.db"), { profileName: profile });
  const overlayStore = new SqliteOverlayStore(db);
  mocks.profileStore = overlayStore;
  const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);

  let boundPr: PrSummary = {
    provider: "github.com",
    org: "fixture",
    repo: "bound",
    number: 11,
    state: "passing",
    lifecycleState: "open",
    url: "https://github.com/fixture/bound/pull/11",
    headRefName: "s1",
    baseRefName: "main",
    headSha: boundHead,
    baseSha: boundTrunk,
    linkedDirectoryPaths: [boundWorktreeReal],
    explicitlyAttached: true,
  };
  await overlayStore.setThreadPullRequests({
    backend: "codex",
    threadId: "bound-parent",
    prs: [boundPr],
    fetchedAt: Date.now(),
  });
  await overlayStore.setThreadParent({
    backend: "codex",
    threadId: "bound-child",
    parentThreadId: "bound-parent",
  });

  let parentTitle = "Bound stack parent";
  let childTitle = "Bound stack child";

  const buildRawThreads = (): NavigationThreadSummary[] => [
    {
      id: "bound-parent",
      source: "codex",
      title: parentTitle,
      titleSource: "explicit",
      gitBranch: "s1",
      updatedAt: 1_000,
      createdAt: 1_000,
      inbox: { inInbox: true },
      linkedDirectories: [{
        id: boundRoot,
        path: boundRoot,
        worktreePath: boundWorktreeReal,
        kind: "worktree",
        label: "bound-repo",
        gitBranch: "s1",
      }],
    },
    {
      id: "bound-child",
      source: "codex",
      title: childTitle,
      titleSource: "explicit",
      gitBranch: "main",
      updatedAt: 900,
      createdAt: 900,
      inbox: { inInbox: false },
      linkedDirectories: [{
        id: boundRoot,
        path: boundRoot,
        kind: "local",
        label: "bound-repo",
        gitBranch: "main",
      }],
    },
    ...independentRepos.map((repo, index): NavigationThreadSummary => ({
      id: repo.threadId,
      source: "codex",
      title: `Catalog ${index + 1}`,
      titleSource: "explicit",
      gitBranch: repo.branch,
      updatedAt: 500 - index,
      createdAt: 500 - index,
      inbox: { inInbox: false },
      linkedDirectories: [{
        id: repo.root,
        path: repo.root,
        kind: "local",
        label: `catalog-${index + 1}`,
        gitBranch: repo.branch,
      }],
    })),
  ];

  const listeners = new Set<(event: AgentEvent) => void>();
  const emit = (method: string, params?: Record<string, unknown>) => {
    const event = { backend: "codex", notification: { method, params: params ?? {} } } as AgentEvent;
    for (const listener of listeners) listener(event);
  };

  const registry = {
    listThreads: vi.fn(async () => buildRawThreads()),
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    withNavigationPrimaryGitRepositories: (rows: NavigationThreadSummary[]) => rows,
    hydrateThreadGitWorkingStates: async (rows: NavigationThreadSummary[]) => rows,
    withNavigationSubAgentActivity: (rows: NavigationThreadSummary[]) => rows,
    getNavigationInputRequestThreadKeys: () => new Set<string>(),
    rememberNavigationVisibilityIndex: () => {},
    navigationDirectoryScope: new NavigationDirectoryScope(),
    getStartupProviderRefreshStatus: () => ({ state: "ready" }),
    isIncompleteThreadList: () => false,
    canonicalizeNavigationPullRequests: async (prs: PrSummary[]) =>
      prs.map((pr) => (pr.number === boundPr.number && pr.repo === boundPr.repo ? boundPr : pr)),
    stackThreadHeld: () => false,
    stackRepairActive: async () => false,
  } as unknown as DesktopBackendRegistry;
  vi.mocked(getDesktopBackendRegistry).mockReturnValue(registry);

  const remotePin: NavigationThreadSummary = {
    id: "remote-pin",
    source: "codex",
    title: "Remote pin",
    titleSource: "explicit",
    updatedAt: 800,
    createdAt: 800,
    linkedDirectories: [],
    inbox: { inInbox: false },
    federation: {
      instanceLabel: "Peer",
      ref: buildFederatedThreadRef({ backend: "codex", threadId: "remote-pin", instanceId: "peer" }),
    },
  };
  const viewer = {
    source: {},
    project: async (index: NavigationQueryIndex) => appendViewerNavigationPins(index, [remotePin]),
  };

  const queryStore = new NavigationQueryStore();
  const directoryKey = buildDirectorySummaries({ threads: buildRawThreads() }).find(
    (dir) => dir.label === "bound-repo" || Boolean(dir.path && path.relative(dir.path, boundRoot) === ""),
  )!.key;

  const readPages = async (scope: "owner" | "viewer") => {
    const loadIndex = () => loadLocalNavigationQueryIndex({
      registry,
      callerReason: "renderer-navigation-query",
      includeStacks: true,
      ...(scope === "viewer" ? { viewer } : {}),
    });
    const scopeKey = `fixture-${scope}`;
    const exactReq: NavigationQueryRequest = {
      protocol: 2,
      consumer: "main-sidebar",
      query: {
        kind: "exact",
        identities: [
          { backend: "codex", threadId: "bound-parent" },
          { backend: "codex", threadId: "bound-child" },
        ],
      },
    };
    const childrenReq: NavigationQueryRequest = {
      protocol: 2,
      consumer: "main-sidebar",
      query: { kind: "children", parent: { backend: "codex", threadId: "bound-parent" } },
    };
    const directoryReq: NavigationQueryRequest = {
      protocol: 2,
      consumer: "main-sidebar",
      query: { kind: "directory", directoryKey },
    };
    const pullRequests = {
      read: async (threads: readonly { backend: string; threadId: string }[]) =>
        threads.map((thread) => (thread.threadId === "bound-parent" ? [boundPr] : [])),
      verify: async (batches: PrSummary[][]) => batches,
    };
    const [exact, children, directory] = await Promise.all([
      queryStore.readPage({ request: exactReq, scopeKey, loadIndex, pullRequests }),
      queryStore.readPage({ request: childrenReq, scopeKey, loadIndex, pullRequests }),
      queryStore.readPage({ request: directoryReq, scopeKey, loadIndex, pullRequests }),
    ]);
    return { exact, children, directory };
  };

  const launches: GitLaunchRecord[] = [];
  const originalStartGit = gitSubprocessDiagnostics.startGit;
  const startGitSpy = vi.spyOn(gitSubprocessDiagnostics, "startGit").mockImplementation((cwd, args, purpose, stackCheckoutSource) => {
    const launch: GitLaunchRecord = { cwd, args: [...args], purpose: purpose ?? "unspecified", stackCheckoutSource };
    launches.push(launch);
    const finish = originalStartGit.call(gitSubprocessDiagnostics, cwd, args, purpose, stackCheckoutSource);
    return (failed) => {
      launch.failed = failed;
      finish(failed);
    };
  });
  const userRefreshSpy = vi.spyOn(GitUserRefreshBudget.prototype, "tryTake");

  return {
    base,
    boundRoot,
    boundWorktree: boundWorktreeReal,
    independentRepos,
    overlayStore,
    registry,
    viewer,
    directoryKey,
    launches,
    userRefreshSpy,
    emit,
    readPages,
    readOwnerIndex: () => loadLocalNavigationQueryIndex({
      registry,
      callerReason: "renderer-navigation-query",
      includeStacks: true,
    }),
    readViewerIndex: () => loadLocalNavigationQueryIndex({
      registry,
      callerReason: "renderer-navigation-query",
      includeStacks: true,
      viewer,
    }),
    setParentTitle: (next: string) => { parentTitle = next; },
    setChildTitle: (next: string) => { childTitle = next; },
    setBoundPr: (next: PrSummary) => { boundPr = next; },
    writeBoundCatalog,
    resetCounters: () => {
      launches.length = 0;
      userRefreshSpy.mockClear();
    },
    cleanup: async () => {
      // Invalidate pending Git reads, but close the live indexes before the
      // same event can schedule reconciliation against a closed database.
      const event = vi.spyOn(LiveNavigationIndex.prototype, "event").mockImplementation(function (this: LiveNavigationIndex) {
        this.close();
      });
      emit("navigation/invalidated");
      event.mockRestore();
      await new Promise<void>(resolve => setImmediate(resolve));
      startGitSpy.mockRestore();
      userRefreshSpy.mockRestore();
      vi.mocked(getDesktopBackendRegistry).mockReset();
      mocks.profileStore = undefined;
      stateDb.mockRestore();
      db.close();
      vi.unstubAllEnvs();
      restoreGit();
      await rm(base, { recursive: true, force: true });
    },
  };
}

describe("desktop sidebar background stack Git reuse", () => {
  beforeAll(() => {
    if (process.platform !== "win32") return;
    // Keep the real Windows Job boundary without starting a PowerShell
    // compiler host for every Git command during the cold observation.
    mocks.windowsJobLauncher = inject("nativeHelperFixtures").windowsGitJobLauncher;
    if (!mocks.windowsJobLauncher) throw new Error("The compiled Windows Git Job launcher fixture was not prepared");
  });

  const warnings: unknown[] = [];
  beforeEach(() => {
    // Launches from earlier tests must not open this test's circuit.
    const budget = new SidebarCheckoutLaunchBudget();
    vi.spyOn(sidebarCheckoutLaunchBudget, "run").mockImplementation(budget.run.bind(budget));

    // electron-log caches the first fixture's HOME after its directory is gone.
    // Keep warnings observable even when the file transport is isolated.
    warnings.length = 0;
    vi.spyOn(electronLog.transports, "file").mockImplementation((message) => {
      if (message.level === "warn" || message.level === "error") warnings.push(message.data);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    expect(warnings).toEqual([]);
  });

  it("holds the launch allowance until a fast Windows Job target confirms startup", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "job-checkout-ready-"));
    const marker = path.join(dir, "ready");
    let readyPath = marker;
    const native = process.platform === "win32";
    const wrap = windowsJob.wrapCommandInWindowsJob;
    const debit: boolean[] = [];
    let now = 0;
    const circuit = vi.fn();
    const budget = new SidebarCheckoutLaunchBudget(1, 2_000, () => now, circuit);
    vi.spyOn(sidebarCheckoutLaunchBudget, "run").mockImplementation((operation, signal, launch, observation) =>
      budget.run(operation, signal, started => launch(() => {
        const ready = existsSync(readyPath);
        if (ready) now = 2_001;
        debit.push(ready);
        started();
      }), observation));
    vi.spyOn(windowsJob, "wrapCommandInWindowsJob").mockImplementation(options => {
      if (native) {
        const job = wrap(options);
        readyPath = job.readyFilePath;
        return job;
      }
      return {
        command: process.execPath, args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ready')", marker],
        env: process.env, cleanup: () => {}, readyFilePath: marker, startupStartedAt: Date.now(),
        startupStatusFilePath: path.join(dir, "status"),
      };
    });
    // A fast target can finish before even the first ready poll. Only the
    // persistent marker is available when its wrapper closes.
    vi.spyOn(windowsJob, "startWindowsJobReadyPoll").mockReturnValue({ cancel: () => {} });
    try {
      await gitExecutable.runGitCommand(dir, ["--version"], {
        purpose: "stack-checkout", stackCheckoutSource: "sidebar", ownProcessTree: true,
        beforeSpawn: () => {
          if (!native) vi.spyOn(process, "platform", "get").mockReturnValue("win32");
        },
      });
      now = 2_001;
      expect(debit).toEqual([true]);
      const cancel = new AbortController();
      const next = gitExecutable.runGitCommand(dir, ["--version"], {
        purpose: "stack-checkout", stackCheckoutSource: "sidebar", signal: cancel.signal,
      });
      cancel.abort();
      await expect(next).rejects.toBe(cancel.signal.reason);
      expect(circuit).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a current sidebar observation alive across more than 30 seconds of checkout admission", ({ signal, onTestFinished }) => {
    const running = exerciseCheckoutAdmission(signal);
    onTestFinished(async () => { await running.catch(() => undefined); });
    return running;
  });

  it("unwinds a queued checkout when its admission notification is missing at the deadline", async ({ signal, onTestFinished }) => {
    const deadline = new AbortController();
    const timeout = new Error("Checkout admission deadline");
    const running = exerciseCheckoutAdmission(AbortSignal.any([signal, deadline.signal]), () => deadline.abort(timeout));
    onTestFinished(async () => { await running.catch(() => undefined); });
    await expect(running).rejects.toBe(timeout);
  });

  async function exerciseCheckoutAdmission(signal: AbortSignal, onMissingAdmission?: () => void) {
    const fixture = await createRealGitSidebarFixture(1);
    const reconciled = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<StackReadObservation>();
    const release = Promise.withResolvers<void>();
    fixture.registry.publishLocalEvent = async ({ notification }) => {
      if (notification.method === "navigation/invalidated"
        && notification.params.sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD) reconciled.resolve();
    };
    vi.spyOn(StackReader.prototype, "read").mockImplementation(async (...args) => {
      observed.resolve(args[4]!);
      await release.promise;
      return { stacks: [], catalogs: [] };
    });
    const queued = Promise.withResolvers<void>();
    const cancelAhead = new AbortController();
    const cancelRead = new AbortController();
    const aborted = Promise.withResolvers<never>();
    void aborted.promise.catch(() => undefined);
    const abortListener = addAbortListener(signal, () => aborted.reject(signal.reason));
    let aheadOutcome: Promise<PromiseSettledResult<void>[]> | undefined;
    let outcome: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let lookup: Promise<unknown> | undefined;
    const budget = new SidebarCheckoutLaunchBudget(1, 2_000, () => Date.now(), () => {});
    vi.spyOn(sidebarCheckoutLaunchBudget, "run").mockImplementation((operation, signal, launch, owner, waitChanged, site) =>
      budget.run(operation, signal, launch, owner, (waiting) => {
        waitChanged?.(waiting);
        if (waiting && operation === "discovery") {
          if (onMissingAdmission) onMissingAdmission();
          else queued.resolve();
        }
      }, site));
    try {
      signal.throwIfAborted();
      vi.stubEnv("PWRAGENT_GIT_PATH", await gitExecutable.resolveGitExecutable());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const sidebar = () => loadSidebarNavigationQueryIndex({
        registry: fixture.registry, callerReason: "renderer-navigation-query", includeStacks: true,
      });
      if ((await sidebar()).coverage?.state === "checking") {
        await Promise.race([reconciled.promise, aborted.promise]);
        await sidebar();
      }
      const observation = await Promise.race([observed.promise, aborted.promise]);
      const ahead = Array.from({ length: 17 }, () => budget.run("roster-recheck", cancelAhead.signal, async started => started()));
      aheadOutcome = Promise.allSettled(ahead);
      const checkout = new SharedPrMetadataRead(demand => {
        const work = observation.checkoutLookup(fixture.boundWorktree, demand);
        lookup = work;
        return work;
      });
      const read = checkout.read({ ...observation.inventoryDemand,
        signal: AbortSignal.any([cancelRead.signal, ...(observation.inventoryDemand.signal ? [observation.inventoryDemand.signal] : [])]),
      });
      outcome = Promise.allSettled([read]);
      // Locate the real checkout arrival at the budget before moving time.
      // Filesystem hints and Git discovery run on the native event loop.
      await Promise.race([queued.promise, aborted.promise, read.then(() => { throw new Error("Checkout bypassed the launch budget"); })]);
      await vi.advanceTimersByTimeAsync(30_001);
      expect.soft(observation.demand.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(4_000);
      expect((await Promise.race([aheadOutcome, aborted.promise])).every(result => result.status === "fulfilled")).toBe(true);
      expect((await Promise.race([outcome, aborted.promise]))[0]).toMatchObject({ status: "fulfilled", value: { cwd: fixture.boundWorktree } });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(observation.demand.signal?.aborted).toBe(true);
      expect(warnings.splice(0)).toEqual([["sidebar stack refresh stalled", { backend: "all" }]]);
    } finally {
      cancelRead.abort();
      cancelAhead.abort();
      release.resolve();
      abortListener[Symbol.dispose]();
      await Promise.allSettled([aheadOutcome, outcome]);
      // The reader can reject before its underlying Git lookup has exited.
      await Promise.allSettled([lookup]);
      vi.useRealTimers();
      await new Promise<void>(resolve => setImmediate(resolve));
      await fixture.cleanup();
    }
  }

  it("lets selected inventory discover the same cold path while sidebar checkout admission is blocked", async () => {
    const fixture = await createRealGitSidebarFixture(1);
    const reader = new StackReader();
    const queued = Promise.withResolvers<void>();
    const controller = new AbortController();
    let now = 0;
    const budget = new SidebarCheckoutLaunchBudget(1, 60_000, () => now, () => queued.resolve());
    vi.spyOn(sidebarCheckoutLaunchBudget, "run").mockImplementation(budget.run.bind(budget));
    let background: Promise<unknown> | undefined;
    let selected: Promise<unknown> | undefined;
    try {
      vi.stubEnv("PWRAGENT_GIT_PATH", await gitExecutable.resolveGitExecutable());
      await budget.run("discovery", undefined, async started => started());
      const inspect = (source: "selected-detail" | "sidebar") => reader.preflightCatalogs([fixture.boundWorktree],
        new StackReadObservation({ signal: source === "sidebar" ? controller.signal : undefined }, { source }));
      background = Promise.allSettled([inspect("sidebar")]);
      await queued.promise;
      const joined = Promise.withResolvers<void>();
      const join = SharedPrMetadataRead.prototype.read;
      vi.spyOn(SharedPrMetadataRead.prototype, "read").mockImplementation(function (this: SharedPrMetadataRead<unknown>, demand) {
        joined.resolve();
        return join.call(this, demand);
      });
      selected = inspect("selected-detail");
      await joined.promise;
      controller.abort();
      // Release the window so even a wrongly joined lookup can settle.
      now += 60_000;
      const cleanup = new AbortController();
      const tick = budget.run("discovery", cleanup.signal, async () => {});
      cleanup.abort();
      await Promise.allSettled([tick]);
      await selected;
      expect(fixture.launches.filter(l => l.purpose === "stack-checkout").map(l => l.stackCheckoutSource))
        .toEqual(["selected-detail"]);
    } finally {
      controller.abort();
      await Promise.allSettled([background, selected]);
      await fixture.cleanup();
    }
  });

  it.each(["sidebar", "selected-detail"] as const)("attributes live %s checkout launches to the requesting navigation route", async (source) => {
    const fixture = await createRealGitSidebarFixture(1);
    const ref = { backend: "codex", threadId: "bound-parent" } as const;
    try {
      if (source === "sidebar") {
        const reconciled = Promise.withResolvers<void>();
        fixture.registry.publishLocalEvent = async ({ notification }) => {
          if (notification.method === "navigation/invalidated"
            && (notification.params as { sourceMethod?: string })?.sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD) {
            reconciled.resolve();
          }
        };
        const completed = Promise.withResolvers<Awaited<ReturnType<StackReader["read"]>>>();
        const read = StackReader.prototype.read;
        const projection = vi.spyOn(StackReader.prototype, "read").mockImplementation(function (this: StackReader, ...args) {
          const result = read.apply(this, args);
          void result.then(completed.resolve, completed.reject);
          return result;
        });
        try {
          const readSidebar = () => loadSidebarNavigationQueryIndex({
            registry: fixture.registry, callerReason: "renderer-navigation-query", includeStacks: true,
          });
          if ((await readSidebar()).coverage?.state === "checking") {
            await reconciled.promise;
            expect((await readSidebar()).coverage?.state).toBe("complete");
          }
          expect((await completed.promise).stacks).toHaveLength(1);
        } finally {
          projection.mockRestore();
        }
      } else {
        expect((await readNavigationStackLayers(ref)).count).toBe(1);
      }
      const launches = fixture.launches.filter(({ purpose }) => purpose === "stack-checkout");
      expect(launches.length).toBeGreaterThan(0);
      expect(new Set(launches.map(({ stackCheckoutSource }) => stackCheckoutSource))).toEqual(new Set([source]));
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(["owner event", "owner overlay write"] as const)("skips a queued sidebar stack pass superseded by an %s", async (invalidation) => {
    const fixture = await createRealGitSidebarFixture(1);
    const reconciled = Promise.withResolvers<void>();
    const enriched = Promise.withResolvers<void>();
    const replacement = Promise.withResolvers<"owner" | "blanket notice">();
    fixture.registry.publishLocalEvent = async ({ notification }) => {
      if (notification.method === "navigation/invalidated"
        && notification.params.sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD) reconciled.resolve();
      if (notification.method === "navigation/sidebarEnrichment/updated") {
        if (notification.params.sidebarEnrichmentRows) enriched.resolve();
        else replacement.resolve("blanket notice");
      }
    };
    const read = StackReader.prototype.read;
    const passes: ReturnType<StackReader["read"]>[] = [];
    vi.spyOn(StackReader.prototype, "read").mockImplementation(function (this: StackReader, ...args) {
      const result = read.apply(this, args);
      passes.push(result);
      if (passes.length === 2) replacement.resolve("owner");
      return result;
    });
    const readSidebar = () => loadSidebarNavigationQueryIndex({
      registry: fixture.registry, callerReason: "renderer-navigation-query", includeStacks: true,
    });
    const dispatch = () => new Promise<void>((resolve) => setImmediate(resolve));
    try {
      vi.stubEnv("PWRAGENT_GIT_PATH", await gitExecutable.resolveGitExecutable());
      if ((await readSidebar()).coverage?.state === "checking") {
        await reconciled.promise;
        await readSidebar();
      }
      await enriched.promise;
      expect(passes).toHaveLength(1);
      fixture.resetCounters();
      // Rotate both the sidebar lease and configured Git's checkout cache.
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
      vi.spyOn(performance, "now").mockReturnValue(performance.now() + 30_001);

      // Both pages returned from the same lease before deferred Git admission.
      await Promise.all([readSidebar(), readSidebar()]);
      if (invalidation === "owner event") {
        fixture.emit("thread/name/updated", { threadId: "bound-parent", threadName: "Renamed" });
      } else {
        await fixture.overlayStore.setThreadPin({ backend: "codex", threadId: "bound-parent", pinned: true });
      }
      await dispatch();
      await Promise.allSettled(passes);
      expect(fixture.launches.filter(({ stackCheckoutSource }) => stackCheckoutSource === "sidebar")).toEqual([]);
      expect(passes).toHaveLength(1);

      // The owner's admitted demand starts the replacement by itself.
      expect(await replacement.promise).toBe("owner");
      expect(passes).toHaveLength(2);
      expect((await passes[1]!).stacks).toHaveLength(1);
      expect(fixture.launches.some(({ stackCheckoutSource }) => stackCheckoutSource === "sidebar")).toBe(true);
    } finally {
      await dispatch();
      await Promise.allSettled(passes);
      await dispatch();
      await fixture.cleanup();
    }
  });

  it.each([
    { invalidation: "owner event", label: "a newer owner event supersedes the active sidebar pass" },
    { invalidation: "owner overlay write", label: "a newer overlay version supersedes the active sidebar pass" },
    { invalidation: "owner event alone", label: "an owner event arrives with no subsequent reader" },
    { invalidation: "overlay alone", label: "the owner overlay changes with no subsequent reader" },
    { invalidation: "none", label: "an equivalent reader joins the active sidebar pass" },
  ] as const)("settles checkout verification when $label", async ({ invalidation }) => {
    const fixture = await createRealGitSidebarFixture(1);
    const reconciled = Promise.withResolvers<void>();
    const enriched = Promise.withResolvers<void>();
    const validating = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const enrichmentNotified = Promise.withResolvers<void>();
    const successor = Promise.withResolvers<"owner" | "blanket notice">();
    let onEnrichment: () => void = enriched.resolve;
    let replacement: Promise<NavigationQueryIndex> | undefined;
    const passes: ReturnType<StackReader["read"]>[] = [];
    const read = StackReader.prototype.read;
    vi.spyOn(StackReader.prototype, "read").mockImplementation(function (this: StackReader, ...args) {
      const result = read.apply(this, args);
      passes.push(result);
      if (passes.length === 3) successor.resolve("owner");
      return result;
    });
    const canonicalize = fixture.registry.canonicalizeNavigationPullRequests;
    let holdValidation = false;
    vi.spyOn(fixture.registry, "canonicalizeNavigationPullRequests").mockImplementation(async (...args) => {
      if (holdValidation && args[2] !== false) {
        holdValidation = false;
        validating.resolve();
        await release.promise;
      }
      return await canonicalize.apply(fixture.registry, args);
    });
    const readSidebar = () => loadSidebarNavigationQueryIndex({
      registry: fixture.registry, callerReason: "renderer-navigation-query", includeStacks: true,
    });
    fixture.registry.publishLocalEvent = async ({ notification }) => {
      if (notification.method === "navigation/invalidated"
        && notification.params.sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD) reconciled.resolve();
      if (notification.method === "navigation/sidebarEnrichment/updated") {
        if (notification.params.sidebarEnrichmentRows) onEnrichment();
        else successor.resolve("blanket notice");
      }
    };
    const dispatch = () => new Promise<void>((resolve) => setImmediate(resolve));

    try {
      // Leave one checkout without a reusable filesystem witness. Its live
      // lookup must run in every useful observation, including the successor.
      const admin = git(fixture.boundWorktree, "rev-parse", "--absolute-git-dir");
      await writeFile(path.join(admin, "config.worktree"), "[core]\n");
      if ((await readSidebar()).coverage?.state === "checking") {
        await reconciled.promise;
        await readSidebar();
      }
      await enriched.promise;
      expect(passes).toHaveLength(1);
      const initialRevision = (await readSidebar()).threads.find(({ id }) => id === "bound-parent")
        ?.stackMemberships?.[0]?.detailRevision;
      expect(initialRevision).toBeDefined();
      if (invalidation === "none") commit(fixture.boundWorktree, "external checkout update");
      fixture.resetCounters();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + STACK_DETAIL_REUSE_MS + 1);

      const fullFreshnessCheck = vi.spyOn(LiveNavigationIndex.prototype, "isCurrent");
      holdValidation = true;
      await readSidebar();
      // The page can return before the owner-wide freshness scan starts.
      expect(fullFreshnessCheck).not.toHaveBeenCalled();
      await validating.promise;
      const checkoutStarts = () => fixture.launches.filter(({ stackCheckoutSource }) => stackCheckoutSource === "sidebar").length;
      const started = checkoutStarts();
      expect(started).toBeGreaterThan(0);

      const before = fixture.overlayStore.readOwnerNavigationSourceVersion();
      if (invalidation === "owner event" || invalidation === "owner event alone") {
        fixture.setParentTitle("Renamed");
        fixture.emit("thread/name/updated", { threadId: "bound-parent", threadName: "Renamed" });
        expect(fixture.overlayStore.readOwnerNavigationSourceVersion()).toBe(before);
      } else if (invalidation !== "none") {
        await fixture.overlayStore.markThreadSeen({ backend: "codex", threadId: "bound-parent", seenUpdatedAt: 2_000 });
        expect(fixture.overlayStore.readOwnerNavigationSourceVersion()).not.toBe(before);
      }
      if (invalidation === "owner event alone" || invalidation === "overlay alone") {
        release.resolve();
        await Promise.allSettled(passes);
        expect(checkoutStarts()).toBe(started);
        expect(passes).toHaveLength(2);
        await dispatch();
        await readSidebar();
        await dispatch();
        expect((await passes[2]!).stacks).toHaveLength(1);
        return;
      }
      await readSidebar();
      onEnrichment = () => {
        replacement ??= readSidebar();
        enrichmentNotified.resolve();
      };
      release.resolve();
      if (invalidation === "none") {
        expect((await passes[1]!).stacks).toHaveLength(1);
        await enrichmentNotified.promise;
        const current = await replacement;
        const revision = current?.threads.find(({ id }) => id === "bound-parent")?.stackMemberships?.[0]?.detailRevision;
        expect(revision).toBeDefined();
        expect(revision).not.toBe(initialRevision);
        await dispatch();
        expect(passes).toHaveLength(2);
        return;
      }
      await Promise.allSettled(passes);
      // The old pass can no longer publish. It must stop before starting
      // final checkout verification, with the current reader still served.
      expect(checkoutStarts()).toBe(started);
      expect(await successor.promise).toBe("owner");
      expect(passes).toHaveLength(3);
      expect((await passes[2]!).stacks).toHaveLength(1);
      expect(checkoutStarts()).toBeGreaterThan(started);
    } finally {
      onEnrichment = () => {};
      release.resolve();
      if (replacement) await Promise.allSettled([replacement]);
      await dispatch();
      await Promise.allSettled(passes);
      await dispatch();
      await fixture.cleanup();
    }
  });

  it.each(["viewer projection", "provider reconciliation"] as const)("keeps stale sidebar rows from claiming a stack refresh during %s", async (blocked) => {
    const fixture = await createRealGitSidebarFixture(1);
    let reconciled = Promise.withResolvers<void>();
    const enriched = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const passes: ReturnType<StackReader["read"]>[] = [];
    const read = StackReader.prototype.read;
    const observe = vi.spyOn(StackReader.prototype, "read").mockImplementation(function (this: StackReader, ...args) {
      const result = read.apply(this, args);
      passes.push(result);
      return result;
    });
    fixture.registry.publishLocalEvent = async ({ notification }) => {
      if (notification.method === "navigation/invalidated"
        && notification.params.sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD) reconciled.resolve();
      if (notification.method === "navigation/sidebarEnrichment/updated") enriched.resolve();
    };
    const sidebar = { registry: fixture.registry, callerReason: "renderer-navigation-query", includeStacks: true };
    const dispatch = () => new Promise<void>((resolve) => setImmediate(resolve));
    let viewer: Promise<NavigationQueryIndex> | undefined;
    let listing: ReturnType<DesktopBackendRegistry["listThreads"]> | undefined;
    try {
      const admin = git(fixture.boundWorktree, "rev-parse", "--absolute-git-dir");
      await writeFile(path.join(admin, "config.worktree"), "[core]\n");
      if ((await loadSidebarNavigationQueryIndex(sidebar)).coverage?.state === "checking") {
        await reconciled.promise;
        await loadSidebarNavigationQueryIndex(sidebar);
      }
      await enriched.promise;
      expect(passes).toHaveLength(1);
      fixture.resetCounters();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + STACK_DETAIL_REUSE_MS + 1);
      if (blocked === "viewer projection") {
        viewer = loadSidebarNavigationQueryIndex({
          ...sidebar,
          viewerPins: { source: {}, appendsPins: true, prepare: async () => {
            prepared.resolve();
            await release.promise;
            return (owner) => owner;
          } },
        });
        await prepared.promise;
        fixture.setParentTitle("Current owner");
        fixture.emit("thread/name/updated", { threadId: "bound-parent", threadName: "Current owner", titleSource: "explicit" });
        const owner = await loadSidebarNavigationQueryIndex({ ...sidebar, includeStacks: false });
        expect(owner.threads.find(({ id }) => id === "bound-parent")?.title).toBe("Current owner");
        release.resolve();
        await viewer;
      } else {
        reconciled = Promise.withResolvers<void>();
        const listThreads = vi.mocked(fixture.registry.listThreads);
        const list = listThreads.getMockImplementation()!;
        listThreads.mockImplementationOnce((...args) => {
          listing = (async () => {
            prepared.resolve();
            await release.promise;
            return await list(...args);
          })();
          return listing;
        });
        fixture.setParentTitle("Current owner");
        fixture.emit("navigation/providerThreads/refreshed", { backend: "codex" });
        await prepared.promise;
        const owner = await loadSidebarNavigationQueryIndex(sidebar);
        expect(owner.threads.find(({ id }) => id === "bound-parent")?.title).toBe("Bound stack parent");
        await dispatch();
        await Promise.allSettled(passes);
      }
      expect(fixture.launches.filter(({ stackCheckoutSource }) => stackCheckoutSource === "sidebar")).toEqual([]);
      expect(observe).toHaveBeenCalledTimes(1);

      if (listing) {
        release.resolve();
        await reconciled.promise;
      }
      // The fresh read must get the slot before any deferred viewer cleanup.
      await loadSidebarNavigationQueryIndex(sidebar);
      await dispatch();
      expect(observe).toHaveBeenCalledTimes(2);
      expect((await passes[1]!).stacks[0]?.layers[0]?.thread?.title).toBe("Current owner");
    } finally {
      release.resolve();
      if (viewer) await Promise.allSettled([viewer]);
      if (listing) {
        const [outcome] = await Promise.allSettled([listing]);
        if (outcome?.status === "fulfilled") await reconciled.promise;
      }
      await dispatch();
      await Promise.allSettled(passes);
      await dispatch();
      await fixture.cleanup();
    }
  });

  it.each([
    { catalogCount: 2, label: "two warm catalogs" },
    { catalogCount: 16, label: "sixteen warm catalogs" },
  ])("spends zero stack Git launches and zero user-refresh tokens across seen, reaction, rename, and unrelated PR status updates with $label", { timeout: 60_000 }, async ({ catalogCount }) => {
    const fixture = await createRealGitSidebarFixture(catalogCount);
    const wallStart = Date.now();
    const monotonicStart = performance.now();
    let elapsed = 0;
    // Both clocks participate in Git freshness. Advance past page retention
    // between events and keep Git warm independently of runner speed.
    const wallClock = vi.spyOn(Date, "now").mockImplementation(() => wallStart + elapsed);
    const monotonicClock = vi.spyOn(performance, "now").mockImplementation(() => monotonicStart + elapsed);
    try {
      // Cold warm-up for both owner and viewer across exact, children, and directory pages.
      const warmOwner = await fixture.readPages("owner");
      const warmViewer = await fixture.readPages("viewer");
      expect(warmOwner.exact.entries.find((e) => e.row.id === "bound-parent")?.row.stackMemberships).toHaveLength(1);
      expect(warmViewer.exact.entries.find((e) => e.row.id === "bound-parent")?.row.stackMemberships).toHaveLength(1);
      expect(warmOwner.children.entries.map((e) => e.row.id)).toContain("bound-child");
      expect(warmOwner.directory.entries.map((e) => e.row.id)).toContain("bound-parent");
      const coldStatus = fixture.launches.filter(({ purpose, args }) =>
        purpose === "stack-status" && (args[0] === "worktree" || args[0] === "for-each-ref"));
      expect(coldStatus.filter(({ failed }) => failed !== false)).toEqual([]);
      for (const command of ["worktree", "for-each-ref"]) {
        expect(new Set(coldStatus.filter(({ args }) => args[0] === command).map(({ cwd }) => cwd)).size)
          .toBeGreaterThanOrEqual(catalogCount);
      }

      // 1. Mark row seen (updates SQLite threads -> advances owner navigation source version + event).
      elapsed += 1_500;
      const ownerVersionBeforeSeen = fixture.overlayStore.readOwnerNavigationSourceVersion();
      fixture.resetCounters();
      await fixture.overlayStore.markThreadSeen({
        backend: "codex",
        threadId: "bound-parent",
        seenAt: 2_000,
        seenUpdatedAt: 2_000,
      });
      expect(fixture.overlayStore.readOwnerNavigationSourceVersion()).not.toBe(ownerVersionBeforeSeen);
      fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 2_000 });
      const seenOwner = await fixture.readPages("owner");
      const seenViewer = await fixture.readPages("viewer");
      const seenCounts = countLaunches(fixture.launches);
      expect(seenCounts.stackStatus, `seen launches: ${JSON.stringify([...seenCounts.byArgv])}`).toBe(0);
      expect(seenCounts.stackCheckout).toBe(0);
      expect(fixture.userRefreshSpy).not.toHaveBeenCalled();
      expect(seenOwner.exact.entries.find((e) => e.row.id === "bound-parent")?.row.inbox.lastSeenUpdatedAt).toBe(2_000);
      expect(seenOwner.exact.entries.find((e) => e.row.id === "bound-parent")?.row.inbox.inInbox).toBe(false);
      expect(seenViewer.directory.entries.find((e) => e.row.id === "bound-parent")?.row.inbox.lastSeenUpdatedAt).toBe(2_000);

      // 2. Change reaction (updates SQLite threads -> advances owner navigation source version + event).
      elapsed += 1_500;
      const ownerVersionBeforeReaction = fixture.overlayStore.readOwnerNavigationSourceVersion();
      fixture.resetCounters();
      await fixture.overlayStore.setThreadReaction({
        backend: "codex",
        threadId: "bound-parent",
        emoji: "rocket",
        present: true,
      });
      expect(fixture.overlayStore.readOwnerNavigationSourceVersion()).not.toBe(ownerVersionBeforeReaction);
      fixture.emit("thread/reactions/updated", { threadId: "bound-parent", reactions: ["rocket"] });
      const reactionOwner = await fixture.readPages("owner");
      const reactionViewer = await fixture.readPages("viewer");
      const reactionCounts = countLaunches(fixture.launches);
      expect(reactionCounts.stackStatus, `reaction launches: ${JSON.stringify([...reactionCounts.byArgv])}`).toBe(0);
      expect(reactionCounts.stackCheckout).toBe(0);
      expect(fixture.userRefreshSpy).not.toHaveBeenCalled();
      expect(reactionOwner.exact.entries.find((e) => e.row.id === "bound-parent")?.row.reactions).toEqual(["rocket"]);
      expect(reactionViewer.exact.entries.find((e) => e.row.id === "bound-parent")?.row.reactions).toEqual(["rocket"]);

      // 3. Rename row (both row title AND stack layer thread title must update with zero Git launches).
      elapsed += 1_500;
      fixture.resetCounters();
      fixture.setParentTitle("Renamed stack parent");
      fixture.setChildTitle("Renamed stack child");
      fixture.emit("thread/name/updated", { threadId: "bound-parent", threadName: "Renamed stack parent", titleSource: "explicit" });
      const renamedOwner = await fixture.readPages("owner");
      const renamedViewer = await fixture.readPages("viewer");
      const renamedCounts = countLaunches(fixture.launches);
      expect(renamedCounts.stackStatus, `rename launches: ${JSON.stringify([...renamedCounts.byArgv])}`).toBe(0);
      expect(renamedCounts.stackCheckout).toBe(0);
      expect(fixture.userRefreshSpy).not.toHaveBeenCalled();
      expect(renamedOwner.exact.entries.find((e) => e.row.id === "bound-parent")?.row.title).toBe("Renamed stack parent");
      expect(renamedViewer.children.entries.find((e) => e.row.id === "bound-child")?.row.title).toBe("Renamed stack child");
      const ownerIndexAfterRename = await fixture.readOwnerIndex();
      const stackLayer = projectSelectedStackLayers(ownerIndexAfterRename, { backend: "codex", threadId: "bound-parent" }).page(0, 1)[0];
      expect(stackLayer?.layer.thread?.title).toBe("Renamed stack parent");

      // 4. Unrelated pullRequest/status/updated for a PR in another repository.
      elapsed += 1_500;
      fixture.resetCounters();
      const unrelatedPr: PrSummary = {
        provider: "github.com",
        org: "other-org",
        repo: "unrelated-repo",
        number: 999,
        state: "failing",
        lifecycleState: "open",
        url: "https://github.com/other-org/unrelated-repo/pull/999",
      };
      fixture.emit("pullRequest/status/updated", {
        prKey: buildPullRequestStatusKey(unrelatedPr),
        pr: unrelatedPr,
      });
      const prOwner = await fixture.readPages("owner");
      const prViewer = await fixture.readPages("viewer");
      const prCounts = countLaunches(fixture.launches);
      expect(prCounts.stackStatus, `unrelated PR launches: ${JSON.stringify([...prCounts.byArgv])}`).toBe(0);
      expect(prCounts.stackCheckout).toBe(0);
      expect(fixture.userRefreshSpy).not.toHaveBeenCalled();
      expect(prOwner.exact.entries.find((e) => e.row.id === "bound-parent")?.row.stackMemberships).toHaveLength(1);
      expect(prViewer.exact.entries.find((e) => e.row.id === "bound-parent")?.row.stackMemberships).toHaveLength(1);
    } finally {
      monotonicClock.mockRestore();
      wallClock.mockRestore();
      await fixture.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")("counts zero physical Git wrapper launches for warm display-only updates across both retention and clone-status reuse paths", { timeout: 60_000 }, async () => {
    const fixture = await createRealGitSidebarFixture(2);
    let now = Date.now();
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const realGit = await gitExecutable.resolveGitExecutable();
      const wrapperLog = path.join(fixture.base, "git-wrapper.log");
      const wrapperBin = path.join(fixture.base, "git-wrapper.sh");
      await writeFile(wrapperLog, "");
      await writeFile(
        wrapperBin,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(wrapperLog)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
      );
      await chmod(wrapperBin, 0o755);
      vi.stubEnv("PWRAGENT_GIT_PATH", wrapperBin);

      const readWrapperLog = async () => (await readFile(wrapperLog, "utf8")).split("\n").filter(Boolean);
      const clearWrapperLog = async () => { await writeFile(wrapperLog, ""); };

      await fixture.readPages("owner");
      await fixture.readPages("viewer");
      expect((await readWrapperLog()).length).toBeGreaterThanOrEqual(4);

      // Past the 1s pool retention window, still within the 15s Git observation TTL.
      now += 1_500;
      await clearWrapperLog();
      fixture.resetCounters();
      await fixture.overlayStore.markThreadSeen({
        backend: "codex",
        threadId: "bound-parent",
        seenAt: 3_000,
        seenUpdatedAt: 3_000,
      });
      fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 3_000 });
      await fixture.readPages("owner");
      await fixture.readPages("viewer");
      expect(await readWrapperLog()).toEqual([]);
      expect(countLaunches(fixture.launches).total).toBe(0);
      expect(fixture.userRefreshSpy).not.toHaveBeenCalled();

      // Unrelated PR status update past the 1s pool retention window still spends zero physical launches.
      now += 1_500;
      await clearWrapperLog();
      fixture.resetCounters();
      const unrelatedPr: PrSummary = {
        provider: "github.com",
        org: "other-org",
        repo: "another-repo",
        number: 404,
        state: "passing",
        lifecycleState: "open",
        url: "https://github.com/other-org/another-repo/pull/404",
      };
      fixture.emit("pullRequest/status/updated", {
        prKey: buildPullRequestStatusKey(unrelatedPr),
        pr: unrelatedPr,
      });
      await fixture.readPages("owner");
      await fixture.readPages("viewer");
      expect(await readWrapperLog()).toEqual([]);
      expect(countLaunches(fixture.launches).total).toBe(0);
      expect(fixture.userRefreshSpy).not.toHaveBeenCalled();
    } finally {
      dateNow.mockRestore();
      await fixture.cleanup();
    }
  });

  it("preserves live Git fallback authority under a selected-Git override control", { timeout: 60_000 }, async () => {
    const fixture = await createRealGitSidebarFixture(2);
    try {
      await fixture.readOwnerIndex();
      // A GIT_CONFIG_* override intentionally disables filesystem checkout proofs.
      vi.stubEnv("GIT_CONFIG_COUNT", "1");
      vi.stubEnv("GIT_CONFIG_KEY_0", "user.name");
      vi.stubEnv("GIT_CONFIG_VALUE_0", "OverrideControl");
      fixture.resetCounters();
      fixture.emit("thread/name/updated", { threadId: "bound-parent", threadName: "Under override" });
      await fixture.readOwnerIndex();
      const counts = countLaunches(fixture.launches);
      expect(counts.stackCheckout).toBeGreaterThan(0);
      expect(counts.stackStatus).toBeGreaterThan(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it("refreshes live state on related PR changes, changed refs, moved/added worktrees, config/catalog changes, expiry, and authoritative scopes", { timeout: 90_000 }, async () => {
    const fixture = await createRealGitSidebarFixture(2);
    let now = Date.now();
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const warm = await fixture.readOwnerIndex();
      const readBoundLayer = (index: NavigationQueryIndex) =>
        projectSelectedStackLayers(index, { backend: "codex", threadId: "bound-parent" }).page(0, 5)[0];
      expect(readBoundLayer(warm)?.layer.pullRequest?.state).toBe("passing");
      expect(readBoundLayer(warm)?.layer.health).toBe("in_sync");

      // 1. Related PR status update must invalidate and reflect updated PR state immediately.
      const failingPr: PrSummary = {
        provider: "github.com",
        org: "fixture",
        repo: "bound",
        number: 11,
        state: "failing",
        lifecycleState: "open",
        url: "https://github.com/fixture/bound/pull/11",
        headRefName: "s1",
        baseRefName: "main",
        headSha: git(fixture.boundWorktree, "rev-parse", "HEAD"),
        baseSha: git(fixture.boundRoot, "rev-parse", "main"),
        linkedDirectoryPaths: [fixture.boundWorktree],
        explicitlyAttached: true,
      };
      fixture.setBoundPr(failingPr);
      fixture.emit("pullRequest/status/updated", {
        prKey: buildPullRequestStatusKey(failingPr),
        pr: failingPr,
      });
      const afterRelatedPr = await fixture.readOwnerIndex();
      expect(readBoundLayer(afterRelatedPr)?.layer.pullRequest?.state).toBe("failing");

      // 2. Changed refs (new commit on stack branch) must be observed immediately even within TTL.
      commit(fixture.boundWorktree, "local advance on s1");
      fixture.resetCounters();
      fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 3_000 });
      const afterRefCommit = await fixture.readOwnerIndex();
      expect(countLaunches(fixture.launches).stackStatus).toBeGreaterThan(0);
      expect(readBoundLayer(afterRefCommit)?.layer.health).toBe("needs_push");

      // 3. Moved / registered worktree change must be observed immediately even within TTL.
      const extraWt = path.join(fixture.base, "bound-wt-extra");
      git(fixture.boundRoot, "worktree", "add", "-q", "-b", "extra-branch", extraWt);
      fixture.resetCounters();
      fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 4_000 });
      await fixture.readOwnerIndex();
      expect(countLaunches(fixture.launches).stackStatus).toBeGreaterThan(0);

      const movedExtraWt = path.join(fixture.base, "bound-wt-extra-moved");
      git(fixture.boundRoot, "worktree", "move", extraWt, movedExtraWt);
      fixture.resetCounters();
      fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 5_000 });
      await fixture.readOwnerIndex();
      expect(countLaunches(fixture.launches).stackStatus).toBeGreaterThan(0);

      // 4. Config change (branch upstream config in .git/config) must bust the clone status cache.
      git(fixture.boundRoot, "config", "branch.s1.remote", "upstream-changed");
      fixture.resetCounters();
      fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 6_000 });
      await fixture.readOwnerIndex();
      expect(countLaunches(fixture.launches).stackStatus).toBeGreaterThan(0);

      // 5. Catalog change (.git/gh-stack updated) must be reflected immediately.
      const newHead = git(fixture.boundWorktree, "rev-parse", "HEAD");
      git(fixture.boundRoot, "update-ref", "refs/remotes/origin/s1", newHead);
      git(fixture.boundRoot, "config", "branch.s1.remote", "origin");
      fixture.setBoundPr({ ...failingPr, headSha: newHead });
      await fixture.writeBoundCatalog({ head: newHead });
      fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 7_000 });
      const afterCatalog = await fixture.readOwnerIndex();
      expect(readBoundLayer(afterCatalog)?.layer.health).toBe("in_sync");

      // 6. A rename after expiry must refresh the two clones even though only the title changed.
      fixture.resetCounters();
      now += STACK_DETAIL_REUSE_MS + 1;
      const expiredTitle = "Renamed after Git status expired";
      fixture.setParentTitle(expiredTitle);
      fixture.emit("thread/name/updated", { threadId: "bound-parent", threadName: expiredTitle, titleSource: "explicit" });
      const afterExpiry = await fixture.readOwnerIndex();
      expect(readBoundLayer(afterExpiry)?.layer.thread?.title).toBe(expiredTitle);
      const expiredLaunches = countLaunches(fixture.launches);
      expect(expiredLaunches.stackStatus).toBe(4);
      expect(expiredLaunches.byArgv.get("stack-status:worktree")).toBe(2);
      expect(expiredLaunches.byArgv.get("stack-status:for-each-ref")).toBe(2);
      expect(fixture.userRefreshSpy).not.toHaveBeenCalled();

      // 7. Authoritative scopes (scoped StackReader.read and invalidated selected-stack-detail) always run live Git.
      const reader = new StackReader(() => now);
      const rawRows = await fixture.registry.listThreads({ callerReason: "test" });
      await reader.read(rawRows, []);
      fixture.resetCounters();
      await reader.read(rawRows, [], [fixture.boundRoot]);
      expect(countLaunches(fixture.launches).stackStatus).toBeGreaterThanOrEqual(2);

      fixture.resetCounters();
      fixture.emit("turn/completed", { threadId: "bound-parent" });
      await readNavigationStackLayers({ backend: "codex", threadId: "bound-parent" });
      expect(countLaunches(fixture.launches).stackStatus).toBeGreaterThanOrEqual(4);
    } finally {
      dateNow.mockRestore();
      await fixture.cleanup();
    }
  });

  it("re-verifies checkout relationships when a checkout symlink retargets", { timeout: 60_000 }, async () => {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-stack-retarget-")));
    const restoreGit = isolateProcessGitEnvironment();
    try {
      const repoA = path.join(base, "repo-a");
      const repoB = path.join(base, "repo-b");
      const alias = path.join(base, "alias");
      git(base, "init", "-q", "-b", "main", repoA);
      commit(repoA, "a");
      const trunkA = git(repoA, "rev-parse", "HEAD");
      git(repoA, "checkout", "-q", "-b", "feat-a");
      commit(repoA, "a-feat");
      const headA = git(repoA, "rev-parse", "HEAD");
      await writeFile(path.join(repoA, ".git", "gh-stack"), JSON.stringify({
        schemaVersion: 1,
        repository: "github.com:fixture/repo-a",
        stacks: [{ trunk: { branch: "main", head: trunkA }, branches: [{ branch: "feat-a", head: headA, base: trunkA }] }],
      }));
      git(base, "init", "-q", "-b", "main", repoB);
      commit(repoB, "b");
      const trunkB = git(repoB, "rev-parse", "HEAD");
      git(repoB, "checkout", "-q", "-b", "feat-b");
      commit(repoB, "b-feat");
      const headB = git(repoB, "rev-parse", "HEAD");
      await writeFile(path.join(repoB, ".git", "gh-stack"), JSON.stringify({
        schemaVersion: 1,
        repository: "github.com:fixture/repo-b",
        stacks: [{ trunk: { branch: "main", head: trunkB }, branches: [{ branch: "feat-b", head: headB, base: trunkB }] }],
      }));
      await symlink(repoA, alias, "junction");

      const reader = new StackReader();
      const rows: NavigationThreadSummary[] = [{
        id: "t1",
        source: "codex",
        title: "Aliased",
        titleSource: "explicit",
        gitBranch: "main",
        inbox: { inInbox: false },
        linkedDirectories: [{ id: alias, path: alias, kind: "local", label: "alias" }],
      }];
      expect((await reader.read(rows, [])).stacks[0]?.repository).toBe("github.com:fixture/repo-a");

      await rm(alias);
      await symlink(repoB, alias, "junction");
      expect((await reader.read(rows, [])).stacks[0]?.repository).toBe("github.com:fixture/repo-b");
    } finally {
      restoreGit();
      await rm(base, { recursive: true, force: true });
    }
  });

  it("shares at most one clone Git pass across simultaneous equivalent background reads", { timeout: 60_000 }, async () => {
    const fixture = await createRealGitSidebarFixture(2);
    try {
      // Cold simultaneous owner + viewer reads must coalesce into one pass per clone.
      fixture.resetCounters();
      const [owner, viewer] = await Promise.all([fixture.readOwnerIndex(), fixture.readViewerIndex()]);
      expect(owner.stacks).toHaveLength(2);
      expect(viewer.stacks).toHaveLength(2);
      const concurrentIndexCounts = countLaunches(fixture.launches);
      expect(concurrentIndexCounts.byArgv.get("stack-status:worktree")).toBe(2);
      expect(concurrentIndexCounts.byArgv.get("stack-status:for-each-ref")).toBe(2);

      // Simultaneous background StackReader.read calls on a fresh reader must also coalesce.
      const reader = new StackReader();
      const rows = await fixture.registry.listThreads({ callerReason: "test" });
      fixture.resetCounters();
      const [a, b, c] = await Promise.all([
        reader.read(rows, [], undefined, undefined, new StackReadObservation()),
        reader.read(rows, [], undefined, undefined, new StackReadObservation()),
        reader.read(rows, [], undefined, undefined, new StackReadObservation()),
      ]);
      expect(a.stacks).toEqual(b.stacks);
      expect(b.stacks).toEqual(c.stacks);
      const concurrentReaderCounts = countLaunches(fixture.launches);
      expect(concurrentReaderCounts.byArgv.get("stack-status:worktree")).toBe(2);
      expect(concurrentReaderCounts.byArgv.get("stack-status:for-each-ref")).toBe(2);
    } finally {
      await fixture.cleanup();
    }
  });

  it("finds a stack thread in the jump palette without starting checkout discovery", async () => {
    const fixture = await createRealGitSidebarFixture(1);
    try {
      const store = new NavigationQueryStore();
      const readPage = (consumer: NavigationQueryRequest["consumer"], query: NavigationQueryRequest["query"]) =>
        store.readPage({
          request: { protocol: 2, consumer, query },
          scopeKey: "owner",
          loadIndex: () => loadLocalNavigationQueryIndex({
            registry: fixture.registry,
            callerReason: "federation-navigation-query",
            includeStacks: navigationQueryShowsStacks(query, consumer),
          }),
        });
      const query = { kind: "search", text: "Bound stack parent" } as const;
      // Search identifies the thread to reveal. Its destination still needs
      // the same stack binding and selected details as direct navigation.
      const found = await readPage("search", query);
      expect(found.entries.map(({ row }) => row.id)).toEqual(["bound-parent"]);
      const recent = await readPage("search", { kind: "lens", lens: "inbox" });
      expect(recent.entries.some(({ row }) => row.id === "bound-parent")).toBe(true);
      expect(countLaunches(fixture.launches).stackCheckout).toBe(0);

      const ref = found.entries[0]!.row.ref;
      const destination = await readPage("remote-window", { kind: "exact", identities: [ref] });
      expect(destination.entries[0]?.row).toMatchObject({ id: "bound-parent", stackMemberships: [expect.anything()] });
      expect((await readNavigationStackLayers(ref)).count).toBe(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each(["search", "remote-window"] as const)("keeps search and display results distinct when %s arrives first", async (first) => {
    const fixture = await createRealGitSidebarFixture(1);
    const pool = new NavigationQueryPool();
    const store = new NavigationQueryStore();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const read = (consumer: "search" | "remote-window") => {
      const query = { kind: "lens", lens: "inbox" } as const;
      const request = { protocol: 2 as const, query, consumer };
      return pool.read({ consumerId: consumer, scopeKey: "federation:peer", request, load: async ({ signal }) => {
        if (consumer === first) {
          entered.resolve();
          await release.promise;
        }
        return store.readPage({ request, scopeKey: "federation:peer", loadIndex: () => loadLocalNavigationQueryIndex({
          registry: fixture.registry, callerReason: "federation-navigation-query", signal,
          includeStacks: navigationQueryShowsStacks(query, consumer),
        }) });
      } });
    };
    try {
      const initial = read(first);
      await entered.promise;
      const second = read(first === "search" ? "remote-window" : "search");
      release.resolve();
      const pages = await Promise.all([initial, second]);
      const memberships = pages.map((page) => page.entries.find(({ row }) => row.id === "bound-parent")?.row.stackMemberships?.length ?? 0);
      expect(memberships).toEqual(first === "search" ? [0, 1] : [1, 0]);
    } finally {
      release.resolve();
      pool.release("search");
      pool.release("remote-window");
      await fixture.cleanup();
    }
  });

  it("hands an overtaken owner stack projection to the waiting read before starting checkout Git", async () => {
    const fixture = await createRealGitSidebarFixture(1);
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const original = fixture.registry.canonicalizeNavigationPullRequests;
    let hold = true;
    fixture.registry.canonicalizeNavigationPullRequests = async (prs, demand, verify) => {
      if (hold && verify === false) {
        hold = false;
        entered.resolve(demand!.signal!);
        await release.promise;
      }
      return await original(prs, demand, verify);
    };
    try {
      const first = fixture.readOwnerIndex();
      const stackSignal = await entered.promise;
      fixture.setParentTitle("New owner title");
      fixture.emit("thread/name/updated", { threadId: "bound-parent", threadName: "New owner title" });
      const successor = fixture.readOwnerIndex();
      const overtaken = stackSignal.aborted;
      release.resolve();
      const [old, current] = await Promise.all([first, successor]);
      // A waiting successor can answer both display readers. Only the
      // successor can still produce reusable stack and row evidence.
      expect({ overtaken, old: old.threads.find(({ id }) => id === "bound-parent")?.title,
        current: current.threads.find(({ id }) => id === "bound-parent")?.title }).toEqual({
        overtaken: true, old: "New owner title", current: "New owner title",
      });
      expect(old.stacks).toEqual(current.stacks);
      expect(countLaunches(fixture.launches).stackCheckout).toBe(2);
    } finally {
      release.resolve();
      await fixture.cleanup();
    }
  });

  it("reuses a clone status sample when a successor arrives after Git starts", async () => {
    const fixture = await createRealGitSidebarFixture(1);
    const sampled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const run = gitExecutable.runGitCommand;
    let held = 0;
    vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (...args) => {
      const result = await run(...args);
      if (held < 2 && args[2]?.purpose === "stack-status" && ["worktree", "for-each-ref"].includes(args[1][0]!)) {
        held++;
        if (held === 2) sampled.resolve();
        await release.promise;
      }
      return result;
    });
    try {
      const initial = fixture.readOwnerIndex();
      await sampled.promise;
      fixture.setParentTitle("New owner title");
      fixture.emit("thread/name/updated", { threadId: "bound-parent", threadName: "New owner title" });
      const successor = fixture.readOwnerIndex();
      release.resolve();
      const [first, current] = await Promise.all([initial, successor]);
      expect(first.stacks).toHaveLength(1);
      expect(current.stacks?.[0]?.layers[0]?.thread?.title).toBe("New owner title");
      const launches = countLaunches(fixture.launches).byArgv;
      expect([launches.get("stack-status:worktree"), launches.get("stack-status:for-each-ref")]).toEqual([1, 1]);
    } finally {
      release.resolve();
      await fixture.cleanup();
    }
  });

  it("does not filter mid-flight PR events with a stale stackInputEpoch prScope or coalesce selected-stack-detail onto background reads", { timeout: 60_000 }, async () => {
    const fixture = await createRealGitSidebarFixture(2);
    try {
      // Warm initial projection (epoch 0, prScope knows fixture/bound and catalog-1 only).
      await fixture.readOwnerIndex();

      // Advance epoch with a new-PR event, then pause listThreads so a PR event
      // for a newly added repository lands mid-flight while the stale epoch-0
      // projection is still stored in latestStackProjections.
      const gate = Promise.withResolvers<void>();
      const originalList = fixture.registry.listThreads;
      let pausedOnce = false;
      fixture.registry.listThreads = vi.fn(async (...args) => {
        if (!pausedOnce) {
          pausedOnce = true;
          await gate.promise;
        }
        return await originalList(...args);
      });
      fixture.emit("thread/pullRequests/updated", { threadId: "bound-parent" });
      const inFlightBackground = fixture.readOwnerIndex();
      // Start an authoritative selected-stack-detail read while the background read is in flight.
      fixture.resetCounters();
      const detailPromise = readNavigationStackLayers({ backend: "codex", threadId: "bound-parent" });

      // Emit a PR update for a repo absent from the stale epoch-0 prScope while in flight.
      const newRepoPr: PrSummary = {
        provider: "github.com",
        org: "new-org",
        repo: "new-repo",
        number: 7,
        state: "failing",
        lifecycleState: "open",
        url: "https://github.com/new-org/new-repo/pull/7",
      };
      fixture.emit("pullRequest/status/updated", {
        prKey: buildPullRequestStatusKey(newRepoPr),
        pr: newRepoPr,
      });
      gate.resolve();
      await Promise.all([inFlightBackground, detailPromise]);

      // Because the mid-flight PR event was NOT filtered out by the stale epoch-0
      // prScope, the next detail read must observe Git afresh rather than reusing
      // the projection that started before that event.
      fixture.resetCounters();
      await readNavigationStackLayers({ backend: "codex", threadId: "bound-parent" });
      expect(countLaunches(fixture.launches).stackStatus).toBeGreaterThanOrEqual(4);
    } finally {
      await fixture.cleanup();
    }
  });

  it("witnesses global includeIf config targets and falls back to live Git for worktree config includes", { timeout: 60_000 }, async () => {
    const fixture = await createRealGitSidebarFixture(2);
    try {
      const homeDir = path.join(fixture.base, "home");
      const includedConfig = path.join(homeDir, ".gitconfig-extra");
      await writeFile(includedConfig, "[user]\n\tname = ExtraBefore\n");
      await writeFile(
        path.join(homeDir, ".gitconfig"),
        "[includeIf \"gitdir:/\"]\n\tpath = ~/.gitconfig-extra\n",
      );

      await fixture.readOwnerIndex();

      // Unchanged included global config still allows zero-launch display-only reuse.
      fixture.resetCounters();
      fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 9_001 });
      await fixture.readOwnerIndex();
      expect(countLaunches(fixture.launches).stackStatus).toBe(0);

      // Editing the included global config file must invalidate the clone witness immediately.
      await writeFile(includedConfig, "[user]\n\tname = ExtraAfterChanged\n");
      fixture.resetCounters();
      fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 9_002 });
      await fixture.readOwnerIndex();
      expect(countLaunches(fixture.launches).stackStatus).toBeGreaterThan(0);

      // Adding an [include] directive in config.worktree must fall back to live Git.
      await writeFile(
        path.join(fixture.boundRoot, ".git", "config.worktree"),
        "[include]\n\tpath = ~/.gitconfig-extra\n",
      );
      await fixture.readOwnerIndex();
      fixture.resetCounters();
      fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 9_003 });
      await fixture.readOwnerIndex();
      expect(countLaunches(fixture.launches).stackStatus).toBeGreaterThan(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it("holds display-only reuse and freshness invariants across random operation sequences", { timeout: 120_000 }, async () => {
    const fixture = await createRealGitSidebarFixture(2);
    let now = Date.now();
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    type Op =
      | { kind: "seen"; stamp: number }
      | { kind: "reaction"; present: boolean }
      | { kind: "rename"; suffix: number }
      | { kind: "unrelated-pr"; number: number }
      | { kind: "ref-commit" }
      | { kind: "advance"; ms: number };
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ kind: fc.constant("seen" as const), stamp: fc.integer({ min: 10_000, max: 99_999 }) }),
      fc.record({ kind: fc.constant("reaction" as const), present: fc.boolean() }),
      fc.record({ kind: fc.constant("rename" as const), suffix: fc.integer({ min: 1, max: 500 }) }),
      fc.record({ kind: fc.constant("unrelated-pr" as const), number: fc.integer({ min: 100, max: 999 }) }),
      fc.record({ kind: fc.constant("ref-commit" as const) }),
      fc.record({ kind: fc.constant("advance" as const), ms: fc.constantFrom(500, 1_500, STACK_DETAIL_REUSE_MS + 1) }),
    );
    try {
      await fc.assert(fc.asyncProperty(
        fc.array(opArb, { minLength: 3, maxLength: 6 }),
        async (ops) => {
          // Establish a fresh warm observation before each sequence.
          now += STACK_DETAIL_REUSE_MS + 1_000;
          await fixture.readOwnerIndex();
          await fixture.readViewerIndex();
          let observationAge = 0;

          for (const op of ops) {
            fixture.resetCounters();
            if (op.kind === "seen") {
              await fixture.overlayStore.markThreadSeen({
                backend: "codex",
                threadId: "bound-parent",
                seenAt: op.stamp,
                seenUpdatedAt: op.stamp,
              });
              fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: op.stamp });
              const pages = await fixture.readPages("owner");
              expect(pages.exact.entries.find((e) => e.row.id === "bound-parent")?.row.inbox.lastSeenUpdatedAt).toBe(op.stamp);
              if (observationAge < STACK_DETAIL_REUSE_MS) {
                expect(countLaunches(fixture.launches).stackStatus).toBe(0);
                expect(countLaunches(fixture.launches).stackCheckout).toBe(0);
                expect(fixture.userRefreshSpy).not.toHaveBeenCalled();
              }
            } else if (op.kind === "reaction") {
              await fixture.overlayStore.setThreadReaction({
                backend: "codex",
                threadId: "bound-parent",
                emoji: "eyes",
                present: op.present,
              });
              fixture.emit("thread/reactions/updated", { threadId: "bound-parent" });
              const pages = await fixture.readPages("viewer");
              expect(pages.exact.entries.find((e) => e.row.id === "bound-parent")?.row.reactions ?? [])
                .toEqual(op.present ? ["eyes"] : []);
              if (observationAge < STACK_DETAIL_REUSE_MS) {
                expect(countLaunches(fixture.launches).stackStatus).toBe(0);
                expect(countLaunches(fixture.launches).stackCheckout).toBe(0);
                expect(fixture.userRefreshSpy).not.toHaveBeenCalled();
              }
            } else if (op.kind === "rename") {
              const title = `Stack title ${op.suffix}`;
              fixture.setParentTitle(title);
              fixture.emit("thread/name/updated", { threadId: "bound-parent", threadName: title, titleSource: "explicit" });
              const index = await fixture.readOwnerIndex();
              const layer = projectSelectedStackLayers(index, { backend: "codex", threadId: "bound-parent" }).page(0, 1)[0];
              expect(layer?.layer.thread?.title).toBe(title);
              if (observationAge < STACK_DETAIL_REUSE_MS) {
                expect(countLaunches(fixture.launches).stackStatus).toBe(0);
                expect(countLaunches(fixture.launches).stackCheckout).toBe(0);
                expect(fixture.userRefreshSpy).not.toHaveBeenCalled();
              }
            } else if (op.kind === "unrelated-pr") {
              const otherPr: PrSummary = {
                provider: "github.com",
                org: "other",
                repo: "repo",
                number: op.number,
                state: "passing",
                lifecycleState: "open",
                url: `https://github.com/other/repo/pull/${op.number}`,
              };
              fixture.emit("pullRequest/status/updated", { prKey: buildPullRequestStatusKey(otherPr), pr: otherPr });
              await fixture.readPages("owner");
              await fixture.readPages("viewer");
              if (observationAge < STACK_DETAIL_REUSE_MS) {
                expect(countLaunches(fixture.launches).stackStatus).toBe(0);
                expect(countLaunches(fixture.launches).stackCheckout).toBe(0);
                expect(fixture.userRefreshSpy).not.toHaveBeenCalled();
              }
            } else if (op.kind === "ref-commit") {
              commit(fixture.boundWorktree, "prop commit");
              fixture.emit("navigation/thread/seen", { threadId: "bound-parent", seenUpdatedAt: 1 });
              await fixture.readOwnerIndex();
              expect(countLaunches(fixture.launches).stackStatus).toBeGreaterThan(0);
              observationAge = 0;
            } else {
              now += op.ms;
              observationAge += op.ms;
            }
          }
        },
      ), { numRuns: 5 });
    } finally {
      dateNow.mockRestore();
      await fixture.cleanup();
    }
  });
});
