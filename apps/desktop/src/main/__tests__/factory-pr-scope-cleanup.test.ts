import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createManualPrRun } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import {
  factoryInventorySyncInputs,
  type FactoryProjectPullRequest,
} from "@pwragent/shared/factory-projection";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { ThreadTodoStore } from "@pwragent/sqlite-storage/thread-todo-store";
import { createOwnerFactoryAutopilot } from "../factory/factory-autopilot-runtime";
import { collectFactoryProject, FactoryForgeCache } from "../factory/factory-evidence-collector";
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

describe("Factory collector, cache, Autopilot, and ThreadTodo scope enforcement", () => {
  it("filters bots and unowned teammate PRs using viewer login, preserves federated-thread PRs, serves opt-in toggles from warm cache, and safely prunes stale runs and notices", async () => {
    const projectKey = "directory:/synthetic/pwragnt";
    const remote = { host: "github.com" as const, owner: "pwrdrvr", repo: "PwrAgnt" };
    const headOid = "a".repeat(40);
    const baseOid = "b".repeat(40);
    const prNode = (number: number, author: { login: string; __typename: string }, title: string) => ({
      number,
      title,
      url: `https://github.com/pwrdrvr/PwrAgnt/pull/${number}`,
      state: "OPEN",
      isDraft: false,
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
    });

    const fixture = {
      data: {
        viewer: { login: "huntharo" },
        repository: {
          id: "R_repo",
          nameWithOwner: "pwrdrvr/PwrAgnt",
          pullRequests: {
            pageInfo: { hasNextPage: false },
            nodes: [
              prNode(101, { login: "huntharo", __typename: "User" }, "feat: operator PR"),
              prNode(102, { login: "dependabot[bot]", __typename: "Bot" }, "chore(deps): bump vitest"),
              prNode(103, { login: "teammate", __typename: "User" }, "feat: teammate unowned PR"),
              prNode(104, { login: "teammate", __typename: "User" }, "feat: teammate PR with federated thread"),
            ],
          },
        },
      },
    };

    const github = vi.fn(async () => fixture);
    const ports = {
      forgeCache: new FactoryForgeCache(),
      resolveProject: vi.fn(async () => ({ path: "/synthetic/pwragnt", origin: remote })),
      github,
      cachedStatuses: vi.fn(() => new Map()),
      readReview: vi.fn(() => undefined),
      readLocalPrStates: vi.fn(async () => new Map([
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
      ])),
      now: () => 500_000,
    };

    // 1. Default read excludes bot (#102) and unowned teammate (#103), keeps viewer (#101) and federated-thread (#104).
    const defaultProjection = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
    expect(github).toHaveBeenCalledTimes(1);
    expect(defaultProjection.viewerLogin).toBe("huntharo");
    expect(defaultProjection.pullRequests.map((pr) => pr.number)).toEqual([101, 104]);
    expect(defaultProjection.excludedPullRequests).toEqual({
      bots: 1,
      otherAuthors: 1,
      prNumbers: [102, 103],
    });

    // 2. Opting into bots or team PRs reuses the warm Forge cache with ZERO extra GitHub queries.
    const withBots = await collectFactoryProject(
      { projectKey, repository: remote.repo, includeBots: true },
      ports,
    );
    expect(github).toHaveBeenCalledTimes(1);
    expect(withBots.pullRequests.map((pr) => pr.number)).toEqual([101, 102, 104]);
    expect(withBots.excludedPullRequests).toEqual({ bots: 0, otherAuthors: 1, prNumbers: [102, 103] });

    const withTeam = await collectFactoryProject(
      { projectKey, repository: remote.repo, includeOtherAuthors: true },
      ports,
    );
    expect(github).toHaveBeenCalledTimes(1);
    expect(withTeam.pullRequests.map((pr) => pr.number)).toEqual([101, 103, 104]);
    expect(withTeam.excludedPullRequests).toEqual({ bots: 1, otherAuthors: 0, prNumbers: [102, 103] });

    // 3. Even if the operator opted into viewing all PRs, passive inventory sync inputs exclude bots & unowned teammate PRs.
    const allProjection = await collectFactoryProject(
      { projectKey, repository: remote.repo, includeBots: true, includeOtherAuthors: true },
      ports,
    );
    expect(allProjection.pullRequests.map((pr: FactoryProjectPullRequest) => pr.number)).toEqual([101, 102, 103, 104]);
    const syncInputs = factoryInventorySyncInputs(allProjection.pullRequests, { viewerLogin: allProjection.viewerLogin });
    expect(syncInputs.map((pr) => pr.prNumber)).toEqual([101, 104]);

    // 4. Autopilot runtime + SQLite store + ThreadTodoService cleanup regression.
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-scope-cleanup-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });
    const autopilotStore = new SqliteFactoryAutopilotStore(db);
    const todoService = new ThreadTodoService({ store: new ThreadTodoStore(db), now: () => 500_000 });

    // Pre-seed stale over-broad runs (#102 bot, #103 teammate) + protected runs (#104 linked, #105 paused/spend>0).
    const botRun = makeManualRun({ id: "run-bot-102", projectKey, prNumber: 102 });
    const teamRun = makeManualRun({ id: "run-team-103", projectKey, prNumber: 103 });
    const linkedRun = makeManualRun({
      id: "run-linked-104",
      projectKey,
      prNumber: 104,
      linkedThread: {
        threadId: "peer-thread-104",
        backend: "codex",
        threadRef: "pwragent://thread/peer-thread-104?backend=codex&instanceId=peer-mac",
        running: false,
        openPrCount: 1,
        canCloseAndSettle: true,
      },
    });
    const pausedRun = makeManualRun({
      id: "run-paused-105",
      projectKey,
      prNumber: 105,
      status: "paused",
      spendUsd: 0.25,
    });
    for (const run of [botRun, teamRun, linkedRun, pausedRun]) {
      autopilotStore.saveRunAndObserveEntries(undefined, run, []);
    }

    // Pre-seed factory-notice cards for each run + one user-authored To-do card.
    const sourceProject = { key: projectKey, label: "PwrAgnt", path: "/synthetic/pwragnt" };
    todoService.raiseFactoryNotice({
      sourceProject,
      key: "factory-merged-run-bot-102",
      title: "Dependabot PR notice",
      detail: "Stale bot notice",
    });
    todoService.raiseFactoryNotice({
      sourceProject,
      key: "factory-revert-run-team-103-abc1234",
      title: "Teammate PR notice",
      detail: "Stale teammate notice",
    });
    todoService.raiseFactoryNotice({
      sourceProject,
      key: "factory-merged-run-linked-104",
      title: "Linked PR notice",
      detail: "Should stay open while tracked",
    });
    const { todo: userTodo } = todoService.add({
      threadId: "thread-user-1",
      backend: "codex",
      sourceProject,
      input: {
        title: "Operator follow-up",
        detail: "Never withdraw operator cards",
      },
    });

    const trackingState = new Map<string, boolean>([[projectKey, true]]);
    const runtime = createOwnerFactoryAutopilot({
      store: autopilotStore,
      leaseHeld: () => true,
      resolveProjectDir: async () => "/synthetic/pwragnt",
      policyReader: {
        readDefaultBranchPolicy: async () => ({
          policy: defaultPolicy(),
          warnings: [],
        }),
      },
      setProjectTracking: async (key, tracked) => {
        trackingState.set(key, tracked);
      },
      onRunsPruned: (_key, prunedRuns) => {
        todoService.withdrawFactoryNotices({
          runIds: prunedRuns.map((run) => run.id),
          result: "Withdrawn: PR is outside default Factory scope.",
        });
      },
      onProjectUntracked: (key, prunedRuns) => {
        todoService.withdrawFactoryNotices({
          projectKey: key,
          runIds: prunedRuns.map((run) => run.id),
          result: "Withdrawn: project is no longer tracked by Factory.",
        });
      },
    });

    // Sync inventory prunes stale bot/teammate runs & notices while creating #101 and preserving #104/#105/userTodo.
    const synced = await runtime.command({
      action: "sync_inventory",
      projectKey,
      repository: "pwrdrvr/PwrAgnt",
      repositoryId: "R_repo",
      viewerLogin: "huntharo",
      outOfScopePrNumbers: defaultProjection.excludedPullRequests?.prNumbers,
      pullRequests: syncInputs,
    }) as { runs: FactoryRun[] };
    expect(synced.runs.map((r) => r.prNumber).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([101, 104, 105]);

    const afterSyncTodos = todoService.list({ status: "open" });
    expect(afterSyncTodos.map((t) => t.title)).not.toContain("Dependabot PR notice");
    expect(afterSyncTodos.map((t) => t.title)).not.toContain("Teammate PR notice");
    expect(afterSyncTodos.map((t) => t.title)).toContain("Linked PR notice");
    expect(afterSyncTodos.map((t) => t.id)).toContain(userTodo.id);

    // Steady-state re-sync performs ZERO SQLite writes once stale runs are cleaned.
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { writes: steadyWrites } = await measureSqliteWrites(async () => {
      await runtime.syncInventory({
        action: "sync_inventory",
        projectKey,
        repository: "pwrdrvr/PwrAgnt",
        repositoryId: "R_repo",
        viewerLogin: "huntharo",
        outOfScopePrNumbers: defaultProjection.excludedPullRequests?.prNumbers,
        pullRequests: syncInputs,
      });
    });
    expect(steadyWrites.commits).toBe(0);

    // Untracking the project prunes remaining unowned zero-spend manual_pr runs (#101)
    // and withdraws project-level factory notices while preserving linked (#104), paused (#105), and userTodo.
    await runtime.command({
      action: "set_project_tracking",
      projectKey,
      tracked: false,
    });
    expect(trackingState.get(projectKey)).toBe(false);
    expect(autopilotStore.listRuns(projectKey, 50).map((r) => r.prNumber).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([104, 105]);
    const afterUntrackTodos = todoService.list({ status: "open" });
    expect(afterUntrackTodos.map((t) => t.id)).toEqual([userTodo.id]);
  });
});
