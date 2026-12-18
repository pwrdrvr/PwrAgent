import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FactoryAutopilotEngine,
  type FactoryAutopilotStore,
} from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryObserveEntry, FactoryRun } from "@pwragent/shared/factory-autopilot";
import {
  collectFactoryProject,
  FactoryForgeCache,
  searchFactoryRemotePullRequests,
} from "../factory/factory-evidence-collector";
import { createOwnerFactoryAutopilot } from "../factory/factory-autopilot-runtime";

const REPO_ID = "R_scope_dst";
const HEAD_A = "a".repeat(40);
const BASE_A = "b".repeat(40);
const REPO_CREATED_AT = "2026-01-01T00:00:00Z";
const PR_CREATED_AT = "2026-04-01T00:00:00Z";

function makePrNode(input: {
  number: number;
  author?: string;
  authorTypename?: "User" | "Bot";
  state?: "OPEN" | "CLOSED" | "MERGED";
  title?: string;
}) {
  return {
    number: input.number,
    createdAt: PR_CREATED_AT,
    updatedAt: "2026-04-02T00:00:00Z",
    title: input.title ?? `PR #${input.number}`,
    state: input.state ?? "OPEN",
    isDraft: false,
    headRefName: `feat/pr-${input.number}`,
    baseRefName: "main",
    headRepository: { id: REPO_ID },
    headRefOid: HEAD_A,
    baseRefOid: BASE_A,
    baseRef: { target: { oid: BASE_A } },
    author: input.author
      ? { __typename: input.authorTypename ?? "User", login: input.author }
      : null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    reviewDecision: null,
    body: "",
    files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "src/app.ts", additions: 10, deletions: 2 }] },
    commits: { totalCount: 1, nodes: [{ commit: { oid: HEAD_A, statusCheckRollup: { state: "SUCCESS" } } }] },
  };
}

function createCountingStore(): {
  store: FactoryAutopilotStore;
  saveCalls: number;
  listCalls: number;
  resetCounts: () => void;
} {
  const runs = new Map<string, FactoryRun>();
  const observes: FactoryObserveEntry[] = [];
  const state = { saveCalls: 0, listCalls: 0 };
  const store: FactoryAutopilotStore = {
    readRun: (projectKey, runId) => {
      const run = runs.get(`${projectKey}:${runId}`);
      return run ? structuredClone(run) : undefined;
    },
    readRunBySource: (projectKey, sourceKey) => {
      for (const run of runs.values()) {
        if (run.projectKey === projectKey && run.sourceKey === sourceKey) return structuredClone(run);
      }
      return undefined;
    },
    listRuns: (projectKey, limit = 100) => {
      state.listCalls += 1;
      return [...runs.values()]
        .filter((run) => run.projectKey === projectKey)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit)
        .map((run) => structuredClone(run));
    },
    saveRunAndObserveEntries: (previousRevision, nextRun, entries) => {
      state.saveCalls += 1;
      const key = `${nextRun.projectKey}:${nextRun.id}`;
      const existing = runs.get(key);
      if (previousRevision === undefined && existing) {
        throw new Error("Run already exists");
      }
      if (previousRevision !== undefined && existing?.revision !== previousRevision) {
        throw new Error("Revision mismatch");
      }
      runs.set(key, structuredClone(nextRun));
      for (const entry of entries) observes.push(structuredClone(entry));
    },
    deleteRuns: (projectKey, runIds) => {
      let deleted = 0;
      for (const id of runIds) {
        if (runs.delete(`${projectKey}:${id}`)) deleted += 1;
      }
      return deleted;
    },
    listObserveEntries: (projectKey, sinceMs, limit = 200) =>
      observes
        .filter((entry) => entry.projectKey === projectKey && entry.createdAt >= sinceMs)
        .slice(0, limit),
    resolveObserveEntry: () => undefined,
  };
  return {
    store,
    get saveCalls() {
      return state.saveCalls;
    },
    get listCalls() {
      return state.listCalls;
    },
    resetCounts: () => {
      state.saveCalls = 0;
      state.listCalls = 0;
    },
  };
}

describe("Factory PR scope DST, parity, and state-machine invariants", () => {
  it("preserves concurrent pinned PR rows across all fc.scheduler interleavings without ping-pong refetches", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.integer({ min: 50, max: 70 }),
        fc.integer({ min: 71, max: 90 }),
        async (scheduler, pinA, pinB) => {
          const forgeCache = new FactoryForgeCache();
          const origin = { host: "github.com" as const, owner: "pwrdrvr", repo: "PwrAgnt" };
          let githubCalls = 0;

          let scheduleGithub = true;
          const makePorts = (importedNumbers: number[]) => {
            const rawGithub = async (_remote: unknown, req: { body?: unknown }) => {
              githubCalls += 1;
              const query = String((req.body as { query?: string } | undefined)?.query ?? "");
              const repoData: Record<string, unknown> = {
                id: REPO_ID,
                nameWithOwner: "pwrdrvr/PwrAgnt",
                createdAt: REPO_CREATED_AT,
                pullRequests: {
                  nodes: [makePrNode({ number: 1, author: "other-dev" })],
                  pageInfo: { hasNextPage: true },
                },
              };
              if (query.includes(`pinned${pinA}:`)) {
                repoData[`pinned${pinA}`] = makePrNode({ number: pinA, author: "other-dev" });
              }
              if (query.includes(`pinned${pinB}:`)) {
                repoData[`pinned${pinB}`] = makePrNode({ number: pinB, author: "other-dev" });
              }
              return {
                data: {
                  viewer: { login: "huntharo" },
                  viewerPullRequests: { nodes: [] },
                  repository: repoData,
                },
              };
            };
            return {
              forgeCache,
              resolveProject: async () => ({ path: "/repo/pwragnt", origin }),
              cachedStatuses: () => new Map(),
              readReview: () => undefined,
              importedPullRequestNumbers: () => importedNumbers,
              now: () => 1_790_000_000_000,
              github: scheduleGithub ? scheduler.scheduleFunction(rawGithub) : rawGithub,
            };
          };

          const reqA = collectFactoryProject(
            { projectKey: "directory:/repo/a", repository: "PwrAgnt", refresh: true },
            makePorts([pinA]),
          );
          const reqB = collectFactoryProject(
            { projectKey: "directory:/repo/b", repository: "PwrAgnt", refresh: true },
            makePorts([pinB]),
          );

          const [projA, projB] = await scheduler.waitFor(Promise.all([reqA, reqB]));
          scheduleGithub = false;

          // Both concurrent callers must retain their own pinned PR regardless of completion order.
          expect(projA.pullRequests.map((pr) => pr.number)).toContain(pinA);
          expect(projB.pullRequests.map((pr) => pr.number)).toContain(pinB);

          // Warm follow-up reads for either checkout must hit cache with 0 extra GitHub calls.
          const callsBeforeWarm = githubCalls;
          const warmA = await collectFactoryProject(
            { projectKey: "directory:/repo/a", repository: "PwrAgnt" },
            makePorts([pinA]),
          );
          const warmB = await collectFactoryProject(
            { projectKey: "directory:/repo/b", repository: "PwrAgnt" },
            makePorts([pinB]),
          );
          expect(warmA.pullRequests.map((pr) => pr.number)).toContain(pinA);
          expect(warmB.pullRequests.map((pr) => pr.number)).toContain(pinB);
          expect(githubCalls).toBe(callsBeforeWarm);
        },
      ),
      { numRuns: 15 },
    );
  });

  it("never resurrects invalidated pinned rows when a fresh fetch lands after invalidatePullRequest", async () => {
    const forgeCache = new FactoryForgeCache();
    const origin = { host: "github.com" as const, owner: "pwrdrvr", repo: "PwrAgnt" };
    let pr99Open = true;
    const portsFor = (imported: number[]) => ({
      forgeCache,
      resolveProject: async () => ({ path: "/repo/pwragnt", origin }),
      cachedStatuses: () => new Map(),
      readReview: () => undefined,
      importedPullRequestNumbers: () => imported,
      now: () => 1_790_000_000_000,
      github: async (_remote: unknown, req: { body?: unknown }) => {
        const query = String((req.body as { query?: string } | undefined)?.query ?? "");
        const repoData: Record<string, unknown> = {
          id: REPO_ID,
          nameWithOwner: "pwrdrvr/PwrAgnt",
          createdAt: REPO_CREATED_AT,
          pullRequests: { nodes: [], pageInfo: { hasNextPage: true } },
        };
        if (query.includes("pinned99:") && pr99Open) {
          repoData.pinned99 = makePrNode({ number: 99, author: "other-dev" });
        }
        if (query.includes("pinned100:")) {
          repoData.pinned100 = makePrNode({ number: 100, author: "other-dev" });
        }
        return { data: { viewer: { login: "huntharo" }, viewerPullRequests: { nodes: [] }, repository: repoData } };
      },
    });

    const first = await collectFactoryProject(
      { projectKey: "directory:/repo/a", repository: "PwrAgnt", refresh: true },
      portsFor([99]),
    );
    expect(first.pullRequests.map((pr) => pr.number)).toEqual([99]);

    // PR #99 is closed/invalidated; a subsequent refresh for #100 must NOT carry stale #99 from invalidated cache.
    pr99Open = false;
    forgeCache.invalidatePullRequest(origin, 99);
    const after = await collectFactoryProject(
      { projectKey: "directory:/repo/b", repository: "PwrAgnt", refresh: true },
      portsFor([100]),
    );
    expect(after.pullRequests.map((pr) => pr.number)).toEqual([100]);
    expect(after.remotePullRequests ?? []).toEqual([]);
  });

  it("keeps bot detection, remote-only repo: keys, and author filters in parity across projection and remote search", async () => {
    const botLogins = [
      "app/dependabot",
      "github-actions",
      "snyk-bot",
      "codecov-bot",
      "dependabot[bot]",
    ] as const;

    const origin = { host: "github.com" as const, owner: "pwrdrvr", repo: "PwrAgnt" };
    const forgeCache = new FactoryForgeCache();

    // 1. Projection `inventoryRow` must set `activity.isBot === true` for every known bot login
    //    (not just dependabot/renovate/*[bot]).
    const projection = await collectFactoryProject(
      { projectKey: "repo:github.com/pwrdrvr/pwragnt", repository: "PwrAgnt", refresh: true },
      {
        forgeCache,
        resolveProject: async () => ({ path: "", origin, remoteOnly: true }),
        cachedStatuses: () => new Map(),
        readReview: () => undefined,
        prImportPolicy: () => "all",
        now: () => 1_790_000_000_000,
        github: async () => ({
          data: {
            viewer: { login: "huntharo" },
            viewerPullRequests: { nodes: [] },
            repository: {
              id: REPO_ID,
              nameWithOwner: "pwrdrvr/PwrAgnt",
              createdAt: REPO_CREATED_AT,
              pullRequests: {
                nodes: botLogins.map((login, index) => makePrNode({ number: 200 + index, author: login })),
                pageInfo: { hasNextPage: false },
              },
            },
          },
        }),
      },
    );
    expect(projection.pullRequests).toHaveLength(botLogins.length);
    for (const pr of projection.pullRequests) {
      expect(pr.activity?.isBot).toBe(true);
    }

    // 2. Remote search must accept remote-only `repo:` project keys, keep linked viewer/bot PRs
    //    out of `others` and linked bot PRs inside `bots`, and never drop direct `#number` lookups.
    const makeSearchPorts = (nodes: unknown[], selected?: unknown) => ({
      resolveProject: async () => ({ path: "", origin, remoteOnly: true }),
      linkedPullRequestNumbers: () => [10, 11],
      github: async () => ({
        data: {
          viewer: { login: "huntharo" },
          repository: {
            id: REPO_ID,
            nameWithOwner: "pwrdrvr/PwrAgnt",
            ...(selected !== undefined ? { selected } : {}),
          },
          search: { issueCount: nodes.length, nodes },
        },
      }),
    });

    const mixedNodes = [
      makePrNode({ number: 10, author: "huntharo" }), // linked viewer PR
      makePrNode({ number: 11, author: "dependabot[bot]", authorTypename: "Bot" }), // linked bot PR
      makePrNode({ number: 12, author: "teammate" }), // unlinked teammate PR
      makePrNode({ number: 13, author: "snyk-bot" }), // unlinked bot PR
    ];

    const others = await searchFactoryRemotePullRequests(
      { projectKey: "repo:github.com/pwrdrvr/pwragnt", repository: "PwrAgnt", query: "fix", author: "others" },
      makeSearchPorts(mixedNodes),
    );
    expect(others.pullRequests.map((row) => row.number)).toEqual([12]);

    const bots = await searchFactoryRemotePullRequests(
      { projectKey: "repo:github.com/pwrdrvr/pwragnt", repository: "PwrAgnt", query: "bump", author: "bots" },
      makeSearchPorts(mixedNodes),
    );
    expect(bots.pullRequests.map((row) => row.number)).toEqual([11, 13]);

    // Direct lookup by `#10` must return PR #10 even when author filter is "others" or "bots".
    const direct = await searchFactoryRemotePullRequests(
      { projectKey: "repo:github.com/pwrdrvr/pwragnt", repository: "PwrAgnt", query: "#10", author: "others" },
      makeSearchPorts([], mixedNodes[0]),
    );
    expect(direct.pullRequests.map((row) => row.number)).toEqual([10]);
  });

  it("performs atomic single-write attach_pr with accurate changed flag and respects cancelled imports in syncInventory", async () => {
    const counting = createCountingStore();
    const policy = defaultFactoryPolicy({ ref: "refs/heads/main", commitOid: BASE_A, found: false });
    const engine = new FactoryAutopilotEngine(counting.store, { now: () => 2_000 });

    // 1. Create an active non-imported manual_pr run.
    engine.attachOrUpdateManualPr({
      projectKey: "repo:github.com/pwrdrvr/pwragnt",
      repository: "pwrdrvr/PwrAgnt",
      repositoryId: REPO_ID,
      policy,
      prNumber: 42,
      title: "Unimported PR",
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
      lifecycle: "open",
    });

    // 2. Explicitly importing the same unchanged PR must do 1 atomic write AND report changed === true.
    counting.resetCounts();
    const stamped = engine.attachOrUpdateManualPr({
      projectKey: "repo:github.com/pwrdrvr/pwragnt",
      repository: "pwrdrvr/PwrAgnt",
      repositoryId: REPO_ID,
      policy,
      prNumber: 42,
      title: "Unimported PR",
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
      lifecycle: "open",
      imported: true,
    });
    expect(stamped.changed).toBe(true);
    expect(counting.saveCalls).toBe(1);
    expect(stamped.run.source.kind === "manual_pr" && stamped.run.source.importedAt).toBe(2_000);

    // 3. Close the PR (run becomes cancelled), then re-import explicitly: 1 atomic write & reactivated.
    engine.attachOrUpdateManualPr({
      projectKey: "repo:github.com/pwrdrvr/pwragnt",
      repository: "pwrdrvr/PwrAgnt",
      repositoryId: REPO_ID,
      policy,
      prNumber: 42,
      title: "Unimported PR",
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
      lifecycle: "closed",
    });
    counting.resetCounts();
    const reactivated = engine.attachOrUpdateManualPr({
      projectKey: "repo:github.com/pwrdrvr/pwragnt",
      repository: "pwrdrvr/PwrAgnt",
      repositoryId: REPO_ID,
      policy,
      prNumber: 42,
      title: "Unimported PR",
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
      lifecycle: "open",
      imported: true,
    });
    expect(reactivated.changed).toBe(true);
    expect(reactivated.run.status).not.toBe("cancelled");
    expect(counting.saveCalls).toBe(1);

    // 4. Close PR #42 again (status=cancelled). Runtime syncInventory must NOT treat cancelled run as active-imported,
    //    must only call store.listRuns once, and must accept repo: keys in default resolveProjectRepository!
    engine.attachOrUpdateManualPr({
      projectKey: "repo:github.com/pwrdrvr/pwragnt",
      repository: "pwrdrvr/PwrAgnt",
      repositoryId: REPO_ID,
      policy,
      prNumber: 42,
      title: "Unimported PR",
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
      lifecycle: "closed",
    });

    const runtime = createOwnerFactoryAutopilot({
      store: counting.store,
      leaseHeld: () => true,
      readLocalPolicy: () => ({ autopilotMode: "observe", prImport: "linked" }),
      readGuardsBatch: (lookups) => lookups.map(() => ({})),
      now: () => 3_000,
    });

    counting.resetCounts();
    await runtime.syncInventory({
      action: "sync_inventory",
      projectKey: "repo:github.com/pwrdrvr/pwragnt",
      repository: "pwrdrvr/PwrAgnt",
      repositoryId: REPO_ID,
      viewerLogin: "huntharo",
      pullRequests: [
        {
          prNumber: 42,
          title: "Unimported PR",
          url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
          lifecycle: "open",
          author: "teammate",
          hasLinkedThread: false,
        },
      ],
    });
    // Cancelled run must stay cancelled (not treated as active imported PR during sync_inventory)
    // and listRuns must be called at most once during syncInventory (not twice).
    expect(counting.store.readRun("repo:github.com/pwrdrvr/pwragnt", reactivated.run.id)?.status).toBe("cancelled");
    expect(counting.listCalls).toBeLessThanOrEqual(1);

    // Default resolveProjectRepository must accept remote-only `repo:owner/repo` project keys on explicit import.
    const importedRemote = await runtime.command({
      action: "attach_pr",
      projectKey: "repo:github.com/pwrdrvr/pwragnt",
      repository: "pwrdrvr/PwrAgnt",
      repositoryId: REPO_ID,
      prNumber: 43,
      title: "Remote repo PR",
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/43",
      lifecycle: "open",
      imported: true,
    }) as FactoryRun;
    expect(importedRemote.prNumber).toBe(43);
    expect(importedRemote.source.kind === "manual_pr" && importedRemote.source.importedAt).toBe(3_000);
  });
});
