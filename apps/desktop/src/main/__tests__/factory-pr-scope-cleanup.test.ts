import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createManualPrRun } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryPrImportPolicy, FactoryRun } from "@pwragent/shared/factory-autopilot";
import { factoryInventorySyncInputs } from "@pwragent/shared/factory-projection";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { ThreadTodoStore } from "@pwragent/sqlite-storage/thread-todo-store";
import { createOwnerFactoryAutopilot } from "../factory/factory-autopilot-runtime";
import {
  collectFactoryProject,
  FactoryForgeCache,
  searchFactoryRemotePullRequests,
} from "../factory/factory-evidence-collector";
import { StateDb } from "../state/state-db";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function defaultPolicy() {
  return defaultFactoryPolicy({ ref: "refs/heads/main", commitOid: "b".repeat(40), found: false });
}

function makeManualRun(overrides: Partial<FactoryRun> & { id: string; projectKey: string; prNumber: number }): FactoryRun {
  const base = createManualPrRun({
    id: overrides.id,
    projectKey: overrides.projectKey,
    repository: overrides.repository ?? "pwrdrvr/PwrAgnt",
    repositoryId: "R_repo",
    prNumber: overrides.prNumber,
    url: overrides.prUrl ?? `https://github.com/pwrdrvr/PwrAgnt/pull/${overrides.prNumber}`,
    title: overrides.title ?? `PR #${overrides.prNumber}`,
    headOid: "a".repeat(40),
    policy: overrides.policy ?? defaultPolicy(),
    now: overrides.createdAt ?? 1_000,
  });
  return { ...base, ...overrides };
}

const projectKey = "directory:/synthetic/pwragnt";
const remote = { host: "github.com" as const, owner: "pwrdrvr", repo: "PwrAgnt" };
const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);

function prNode(number: number, author: { login: string; __typename: string }, title: string, state = "OPEN") {
  return {
    number,
    title,
    url: `https://github.com/pwrdrvr/PwrAgnt/pull/${number}`,
    state,
    isDraft: false,
    createdAt: "2026-12-01T12:00:00Z",
    baseRefName: "main",
    headRefName: `branch-${number}`,
    headRefOid: headOid,
    baseRefOid: baseOid,
    baseRef: { target: { oid: baseOid } },
    headRepository: { id: "R_repo" },
    author,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    updatedAt: "2026-12-08T12:00:00Z",
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    reviewDecision: null,
    commits: { nodes: [{ commit: { oid: headOid, statusCheckRollup: { state: "SUCCESS" } } }] },
    files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "src/app.ts", additions: 10, deletions: 2 }] },
  };
}

const viewer = { login: "huntharo", __typename: "User" };
const teammate = { login: "teammate", __typename: "User" };
const dependabot = { login: "dependabot", __typename: "Bot" };

function fixture(extra: Record<string, unknown> = {}, viewerNodes: unknown[] = []) {
  return {
    data: {
      viewer: { login: "huntharo" },
      viewerPullRequests: { nodes: viewerNodes },
      repository: {
        id: "R_repo",
        nameWithOwner: "pwrdrvr/PwrAgnt",
        ...extra,
        pullRequests: {
          pageInfo: { hasNextPage: false },
          nodes: [
            prNode(101, viewer, "feat: operator PR without a thread"),
            prNode(102, dependabot, "chore(deps): bump vitest"),
            prNode(103, teammate, "feat: teammate PR"),
            prNode(104, teammate, "feat: teammate PR with federated thread"),
          ],
        },
      },
    },
  };
}

function federatedThreadState() {
  return new Map([
    [104, {
      threads: [{
        threadRef: "pwragent://thread/peer-thread-104?backend=codex&instanceId=peer-mac",
        running: false,
        snoozed: false,
        settled: false,
        instanceId: "peer-mac",
        instanceLabel: "Mac Studio",
        peerStatus: "connected" as const,
      }],
      agentRunning: false,
      snoozed: false,
      settled: false,
    }],
  ]);
}

function makePorts(options: {
  response?: unknown;
  prImport?: FactoryPrImportPolicy;
  imported?: number[];
  linked?: number[];
  extraPinned?: number[];
} = {}) {
  const state = {
    prImport: options.prImport,
    imported: options.imported ?? [],
    linked: options.linked ?? [],
    extraPinned: options.extraPinned ?? [],
  };
  const github = vi.fn(async (..._args: unknown[]) => options.response ?? fixture());
  return {
    state,
    github,
    ports: {
      forgeCache: new FactoryForgeCache(),
      resolveProject: vi.fn(async () => ({ path: "/synthetic/pwragnt", origin: remote })),
      github,
      cachedStatuses: vi.fn(() => new Map()),
      readReview: vi.fn(() => undefined),
      readLocalPrStates: vi.fn(async () => federatedThreadState()),
      prImportPolicy: () => state.prImport,
      importedPullRequestNumbers: () => state.imported,
      extraPinnedNumbers: () => state.extraPinned,
      linkedPullRequestNumbers: async () => state.linked,
      now: () => 500_000,
    },
  };
}

const numbers = (prs: readonly { number: number }[] | undefined) => (prs ?? []).map((pr) => pr.number);

describe("Factory PR import policy: projection", () => {
  it("imports only thread-linked PRs by default and lists the rest as remote PRs", async () => {
    const { ports, github } = makePorts();
    const projection = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    expect(github).toHaveBeenCalledTimes(1);
    expect(projection.viewerLogin).toBe("huntharo");
    expect(projection.prImport).toBe("linked");
    expect(numbers(projection.pullRequests)).toEqual([104]);
    expect(projection.remotePullRequests?.map((pr) => [pr.number, pr.category])).toEqual([
      [101, "viewer_authored"],
      [102, "bot"],
      [103, "other_author"],
    ]);
  });

  it("switches between linked, mine, and all from the warm forge cache with no extra GitHub reads", async () => {
    const { ports, github, state } = makePorts();
    await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    state.prImport = "mine";
    const mine = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    expect(numbers(mine.pullRequests)).toEqual([101, 104]);
    expect(numbers(mine.remotePullRequests)).toEqual([102, 103]);
    state.prImport = "all";
    const all = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    expect(numbers(all.pullRequests)).toEqual([101, 102, 103, 104]);
    expect(all.remotePullRequests).toBeUndefined();
    expect(github).toHaveBeenCalledTimes(1);
  });

  it("keeps an explicitly imported teammate PR under the default policy", async () => {
    const { ports } = makePorts({ imported: [103] });
    const projection = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    expect(numbers(projection.pullRequests)).toEqual([103, 104]);
    expect(numbers(projection.remotePullRequests)).toEqual([101, 102]);
  });

  it("finds the operator's own PRs and pinned imports that a busy repository pushed off page one", async () => {
    const response = fixture(
      { pinned200: prNode(200, teammate, "feat: imported contributor PR from long ago"), pinned7: null },
      [prNode(150, viewer, "fix: my older PR"), prNode(101, viewer, "feat: operator PR without a thread")],
    );
    const { ports, github } = makePorts({ response, prImport: "mine", imported: [200, 7] });
    const projection = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    expect(numbers(projection.pullRequests)).toEqual([101, 104, 150, 200]);
    const request = github.mock.calls[0]![1] as {
      allowMissingPullRequestAliases?: string[];
      body: { query: string; variables: Record<string, unknown> };
    };
    expect(request.body.variables.viewerQuery).toBe("repo:pwrdrvr/PwrAgnt is:pr is:open author:@me sort:created-desc");
    expect(request.body.query).toContain("pinned200: pullRequest(number: 200)");
    expect(request.allowMissingPullRequestAliases).toEqual(["pinned200", "pinned7"]);
  });

  it("drops a pinned PR that has since merged instead of importing it", async () => {
    const response = fixture({ pinned300: prNode(300, viewer, "feat: merged since", "MERGED") });
    const { ports } = makePorts({ response, imported: [300] });
    const projection = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    expect(numbers(projection.pullRequests)).toEqual([104]);
    expect(projection.terminalPullRequestNumbers).toContain(300);
  });

  it("refetches on warm cache when a newly pinned off-page PR appears, caches confirmed NOT_FOUND, and honors sibling extraPinnedNumbers", async () => {
    const response = fixture({
      pinned200: prNode(200, teammate, "feat: newly imported off-page PR"),
      pinned201: prNode(201, teammate, "feat: sibling checkout off-page import"),
      pinned7: null,
    });
    const { ports, state, github } = makePorts({ response });
    // First read populates warm cache with no pinned PRs.
    const cold = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    expect(github).toHaveBeenCalledTimes(1);
    expect(numbers(cold.pullRequests)).toEqual([104]);

    // Importing off-page PR #200 + missing #7 + sibling #201 triggers one warm-cache miss fetch.
    state.imported = [200, 7];
    state.extraPinned = [201];
    const warmWithNewPin = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    expect(github).toHaveBeenCalledTimes(2);
    expect(numbers(warmWithNewPin.pullRequests)).toEqual([104, 200]);

    // Repeat warm read must NOT refetch confirmed NOT_FOUND #7 or already-queried pins.
    const repeat = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    expect(github).toHaveBeenCalledTimes(2);
    expect(numbers(repeat.pullRequests)).toEqual([104, 200]);

    // Sibling checkout with its own imported=[201] reads #201 directly from warm cache with 0 extra queries.
    const sibling = await collectFactoryProject(
      { projectKey: "directory:/synthetic/pwragnt-wt2", repository: remote.repo },
      { ...ports, importedPullRequestNumbers: () => [201] },
    );
    expect(github).toHaveBeenCalledTimes(2);
    expect(numbers(sibling.pullRequests)).toEqual([104, 201]);
  });
});

describe("Factory PR import policy: remote lookup", () => {
  const searchPorts = (
    github: ReturnType<typeof vi.fn>,
    extra: Partial<{
      imported: number[];
      linked: number[];
      readLocalPrStates: ReturnType<typeof makePorts>["ports"]["readLocalPrStates"];
    }> = {},
  ) => ({
    resolveProject: vi.fn(async () => ({ path: "/synthetic/pwragnt", origin: remote })),
    github: github as never,
    prImportPolicy: () => undefined,
    importedPullRequestNumbers: () => extra.imported ?? [],
    linkedPullRequestNumbers: async () => extra.linked ?? [],
    ...(extra.readLocalPrStates ? { readLocalPrStates: extra.readLocalPrStates } : {}),
  });

  it("reads a PR by number or URL and says when it is not open", async () => {
    const github = vi.fn(async () => ({
      data: {
        viewer: { login: "huntharo" },
        repository: { id: "R_repo", nameWithOwner: "pwrdrvr/PwrAgnt", selected: prNode(4000, teammate, "feat: contributor") },
      },
    }));
    const byUrl = await searchFactoryRemotePullRequests({
      projectKey, repository: remote.repo, query: "https://github.com/pwrdrvr/PwrAgnt/pull/4000",
    }, searchPorts(github));
    expect(byUrl.pullRequests.map((pr) => [pr.number, pr.category, pr.importReason])).toEqual([[4000, "other_author", undefined]]);
    expect((github.mock.calls[0] as unknown[])[1]).toMatchObject({ allowMissingSelectedPullRequest: true, body: { variables: { number: 4000 } } });

    const merged = vi.fn(async () => ({
      data: {
        viewer: { login: "huntharo" },
        repository: { id: "R_repo", nameWithOwner: "pwrdrvr/PwrAgnt", selected: prNode(12, viewer, "old", "MERGED") },
      },
    }));
    const result = await searchFactoryRemotePullRequests({ projectKey, repository: remote.repo, query: "#12" }, searchPorts(merged));
    expect(result.pullRequests).toEqual([]);
    expect(result.notice).toBe("#12 is merged. Factory imports open pull requests.");
  });

  it("refuses a URL from another repository without calling GitHub", async () => {
    const github = vi.fn();
    await expect(searchFactoryRemotePullRequests({
      projectKey, repository: remote.repo, query: "https://github.com/evil/repo/pull/1",
    }, searchPorts(github))).rejects.toThrow("not in pwrdrvr/PwrAgnt");
    expect(github).not.toHaveBeenCalled();
  });

  it("pins free-text search to this repository's open PRs and marks rows already in Factory", async () => {
    const github = vi.fn(async () => ({
      data: {
        viewer: { login: "huntharo" },
        repository: { id: "R_repo", nameWithOwner: "pwrdrvr/PwrAgnt" },
        search: { issueCount: 3, nodes: [prNode(101, viewer, "a"), prNode(103, teammate, "b"), prNode(104, teammate, "c")] },
      },
    }));
    const result = await searchFactoryRemotePullRequests({
      projectKey, repository: remote.repo, query: "flaky repo:evil/other author:someone",
    }, searchPorts(github, { imported: [103], linked: [104] }));
    const search = ((github.mock.calls[0] as unknown[])[1] as { body: { variables: { search: string } } }).body.variables.search;
    expect(search).toBe("repo:pwrdrvr/PwrAgnt is:pr is:open flaky in:title,body sort:updated-desc");
    expect(result.pullRequests.map((pr) => [pr.number, pr.importReason])).toEqual([
      [101, undefined],
      [103, "imported"],
      [104, "linked_thread"],
    ]);
  });

  it("marks PRs owned by federated peer threads or managed reviews as In Factory during remote search", async () => {
    const github = vi.fn(async () => ({
      data: {
        viewer: { login: "huntharo" },
        repository: { id: "R_repo", nameWithOwner: "pwrdrvr/PwrAgnt" },
        search: { issueCount: 2, nodes: [prNode(104, teammate, "federated peer"), prNode(105, teammate, "managed review")] },
      },
    }));
    const readLocalPrStates = vi.fn(async () => new Map([
      [104, {
        threads: [{
          threadRef: "pwragent://thread/peer-104?backend=codex&instanceId=peer-mac",
          running: false, snoozed: false, settled: false,
          instanceId: "peer-mac", instanceLabel: "Mac Studio", peerStatus: "connected" as const,
        }],
        agentRunning: false, snoozed: false, settled: false,
      }],
      [105, {
        threads: [],
        agentRunning: false, snoozed: false, settled: false,
        managedReview: "open_findings" as const,
      }],
    ]));
    const result = await searchFactoryRemotePullRequests({
      projectKey, repository: remote.repo, query: "peer",
    }, searchPorts(github, { readLocalPrStates }));
    expect(result.pullRequests.map((pr) => [pr.number, pr.category, pr.importReason])).toEqual([
      [104, "linked_thread", "linked_thread"],
      [105, "linked_thread", "linked_thread"],
    ]);
  });
});

describe("Factory PR import policy: Autopilot runs and notices", () => {
  it("creates runs only for imported PRs, keeps explicit imports, and prunes stale passive runs and notices", async () => {
    const { ports } = makePorts();
    const projection = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    const syncInputs = factoryInventorySyncInputs(projection.pullRequests);
    expect(syncInputs.map((pr) => pr.prNumber)).toEqual([104]);
    const outOfScopePrNumbers = numbers(projection.remotePullRequests);

    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-scope-cleanup-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });
    const autopilotStore = new SqliteFactoryAutopilotStore(db);
    const todoService = new ThreadTodoService({ store: new ThreadTodoStore(db), now: () => 500_000 });

    // Stale over-broad runs (#101 viewer draft-era, #102 bot, #103 teammate) + protected runs.
    const viewerRun = makeManualRun({ id: "run-viewer-101", projectKey, prNumber: 101 });
    const botRun = makeManualRun({ id: "run-bot-102", projectKey, prNumber: 102 });
    const teamRun = makeManualRun({ id: "run-team-103", projectKey, prNumber: 103 });
    const pausedRun = makeManualRun({ id: "run-paused-105", projectKey, prNumber: 105, status: "paused", spendUsd: 0.25 });
    for (const run of [viewerRun, botRun, teamRun, pausedRun]) {
      autopilotStore.saveRunAndObserveEntries(undefined, run, []);
    }

    const sourceProject = { key: projectKey, label: "PwrAgnt", path: "/synthetic/pwragnt" };
    todoService.raiseFactoryNotice({ sourceProject, key: "factory-merged-run-bot-102", title: "Dependabot PR notice", detail: "Stale" });
    todoService.raiseFactoryNotice({ sourceProject, key: "factory-revert-run-team-103-abc1234", title: "Teammate PR notice", detail: "Stale" });
    const { todo: userTodo } = todoService.add({
      threadId: "thread-user-1",
      backend: "codex",
      sourceProject,
      input: { title: "Operator follow-up", detail: "Never withdraw operator cards" },
    });

    const trackingState = new Map<string, boolean>([[projectKey, true]]);
    const localPolicy: { prImport?: FactoryPrImportPolicy } = {};
    const runtime = createOwnerFactoryAutopilot({
      store: autopilotStore,
      leaseHeld: () => true,
      resolveProjectDir: async () => "/synthetic/pwragnt",
      resolveProjectRepository: async () => "pwrdrvr/PwrAgnt",
      readLocalPolicy: () => localPolicy,
      policyReader: { readDefaultBranchPolicy: async () => ({ policy: defaultPolicy(), warnings: [] }) },
      setProjectTracking: async (key, tracked) => {
        trackingState.set(key, tracked);
      },
      onRunsPruned: (_key, prunedRuns) => {
        todoService.withdrawFactoryNotices({ runIds: prunedRuns.map((run) => run.id), result: "Withdrawn: outside Factory scope" });
      },
      onProjectUntracked: (key, prunedRuns) => {
        todoService.withdrawFactoryNotices({
          projectKey: key,
          runIds: prunedRuns.map((run) => run.id),
          result: "Withdrawn: project untracked from Factory",
        });
      },
    });

    const sync = (pullRequests = syncInputs) => runtime.command({
      action: "sync_inventory",
      projectKey,
      repository: "pwrdrvr/PwrAgnt",
      repositoryId: "R_repo",
      viewerLogin: "huntharo",
      outOfScopePrNumbers,
      pullRequests,
    }) as Promise<{ runs: FactoryRun[]; prImport?: FactoryPrImportPolicy }>;

    // A stale, overbroad inventory (read under `all`) creates nothing for remote PRs:
    // the owner applies the same import rule before it writes.
    const everything = await collectFactoryProject(
      { projectKey, repository: remote.repo },
      { ...ports, prImportPolicy: () => "all" as const },
    );
    const synced = await sync(factoryInventorySyncInputs(everything.pullRequests));
    expect(synced.prImport).toBe("linked");
    const runNumbers = (runs: readonly FactoryRun[]) => runs.map((run) => run.prNumber ?? 0).sort((a, b) => a - b);
    expect(runNumbers(synced.runs)).toEqual([104, 105]);
    const openTitles = todoService.list({ status: "open" }).map((t) => t.title);
    expect(openTitles).not.toContain("Dependabot PR notice");
    expect(openTitles).not.toContain("Teammate PR notice");
    expect(todoService.list({ status: "open" }).map((t) => t.id)).toContain(userTodo.id);

    // An explicit import must match the project's actual GitHub origin (not merely match its own payload).
    await expect(runtime.command({
      action: "attach_pr", projectKey, repository: "pwrdrvr/PwrAgnt", repositoryId: "R_repo",
      prNumber: 103, title: "feat: teammate PR", url: "https://github.com/evil/repo/pull/103", imported: true,
    })).rejects.toThrow("not in this project's repository");
    await expect(runtime.command({
      action: "attach_pr", projectKey, repository: "evil/repo", repositoryId: "R_evil",
      prNumber: 103, title: "feat: spoofed repo", url: "https://github.com/evil/repo/pull/103", imported: true,
    })).rejects.toThrow("not in this project's repository");
    const imported = await runtime.command({
      action: "attach_pr", projectKey, repository: "pwrdrvr/PwrAgnt", repositoryId: "R_repo",
      prNumber: 103, title: "feat: teammate PR", url: "https://github.com/pwrdrvr/PwrAgnt/pull/103",
      lifecycle: "open", imported: true,
    }) as FactoryRun;
    expect(imported.source).toMatchObject({ kind: "manual_pr", prNumber: 103, importedAt: expect.any(Number) });

    // Re-importing a previously cancelled (closed/reopened) PR reactivates its run so Factory includes it again.
    const cancelledRun = makeManualRun({ id: "run-cancelled-106", projectKey, prNumber: 106, status: "cancelled" });
    autopilotStore.saveRunAndObserveEntries(undefined, cancelledRun, []);
    const reactivated = await runtime.command({
      action: "attach_pr", projectKey, repository: "pwrdrvr/PwrAgnt", repositoryId: "R_repo",
      prNumber: 106, title: "feat: reopened PR", url: "https://github.com/pwrdrvr/PwrAgnt/pull/106",
      lifecycle: "open", imported: true,
    }) as FactoryRun;
    expect(reactivated.status).not.toBe("cancelled");
    expect(reactivated.source).toMatchObject({ kind: "manual_pr", prNumber: 106, importedAt: expect.any(Number) });

    // A sync that still lists #103 as remote (an inventory read before the import) keeps it (and #106).
    const afterImport = await sync(factoryInventorySyncInputs(everything.pullRequests));
    expect(runNumbers(afterImport.runs)).toEqual([103, 104, 105, 106]);

    // Steady state: a repeat sync writes nothing.
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { writes } = await measureSqliteWrites(async () => {
      await runtime.syncInventory({
        action: "sync_inventory",
        projectKey,
        repository: "pwrdrvr/PwrAgnt",
        repositoryId: "R_repo",
        viewerLogin: "huntharo",
        outOfScopePrNumbers,
        pullRequests: syncInputs,
      });
    });
    expect(writes.commits).toBe(0);

    // Untracking keeps explicit imports, paused runs with spend, and the operator's own card.
    // The passive run for the thread-linked PR goes too; the thread re-imports it on re-track.
    await runtime.command({ action: "set_project_tracking", projectKey, tracked: false });
    expect(trackingState.get(projectKey)).toBe(false);
    expect(runNumbers(autopilotStore.listRuns(projectKey, 50))).toEqual([103, 105, 106]);
    expect(todoService.list({ status: "open" }).map((t) => t.id)).toEqual([userTodo.id]);
  });
});
