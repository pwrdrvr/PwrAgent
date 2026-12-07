import { describe, expect, it } from "vitest";
import {
  buildPullRequestStatusKey,
  type PrSummary,
  type ThreadOverlayState,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { FactoryProjectPullRequest } from "@pwragent/shared/factory-projection";
import {
  factoryCardStatus,
  factoryKanbanColumn,
  factoryRows,
  factoryTrack,
  partitionKanbanRows,
} from "../../renderer/src/features/factory/factory-board";
import { collectFactoryProject, FactoryForgeCache } from "../factory/factory-evidence-collector";
import { collectFactoryLocalPrStates, createFactoryActivitySnapshot } from "../factory/factory-local-pr-state";

const REPO = { host: "github.com" as const, owner: "northwind-labs", name: "Aster" };
const REPO_ID = "R_scale";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

function makePrKey(number: number): string {
  return buildPullRequestStatusKey({
    provider: REPO.host,
    org: REPO.owner,
    repo: REPO.name,
    number,
  });
}

function makeReview(threadId: string, reviewIndex: number, prNumber: number): ThreadReview {
  return {
    backend: "codex",
    threadId,
    id: `${threadId}-rev-${reviewIndex}`,
    sourceKey: `review:${threadId}:${reviewIndex}`,
    title: "Managed review",
    status: "handled",
    items: [],
    createdAt: 1000 + reviewIndex,
    updatedAt: 2000 + reviewIndex,
    context: {
      workspacePath: "/synthetic/aster",
      headCommit: HEAD,
      pullRequest: {
        provider: REPO.host,
        org: REPO.owner,
        repo: REPO.name,
        number: prNumber,
        url: `https://github.com/northwind-labs/Aster/pull/${prNumber}`,
      },
    },
  };
}

async function measurePageLoad(params: {
  prCount: number;
  threadsPerPr: number;
  reviewsPerThread: number;
  sharedThread?: boolean;
}) {
  const { prCount, threadsPerPr, reviewsPerThread, sharedThread = false } = params;
  const linkedMap = new Map<string, Set<string>>();
  for (let p = 1; p <= prCount; p += 1) {
    const keys = new Set<string>();
    if (sharedThread) {
      keys.add("codex:shared-thread");
    } else {
      for (let t = 0; t < threadsPerPr; t += 1) {
        const backend: AppServerBackendKind = t % 2 === 0 ? "codex" : "claude";
        keys.add(`${backend}:p${p}-t${String(t).padStart(3, "0")}`);
      }
    }
    linkedMap.set(makePrKey(p), keys);
  }

  let githubCalls = 0;
  let cachedStatusBatchCalls = 0;
  let overlayBatchCalls = 0;
  let overlayIdsQueried = 0;
  let cachedThreadMetaCalls = 0;
  let reviewIteratorsOpened = 0;
  let reviewsYielded = 0;

  const forgeCache = new FactoryForgeCache();
  const projection = await collectFactoryProject(
    { projectKey: "directory:/synthetic/aster", repository: REPO.name },
    {
      resolveProject: async () => ({
        path: "/synthetic/aster",
        origin: { host: REPO.host, owner: REPO.owner, repo: REPO.name },
      }),
      forgeCache,
      github: async () => {
        githubCalls += 1;
        return {
          data: {
            repository: {
              id: REPO_ID,
              nameWithOwner: `${REPO.owner}/${REPO.name}`,
              createdAt: new Date(1000).toISOString(),
              pullRequests: {
                nodes: Array.from({ length: prCount }, (_, idx) => ({
                  number: idx + 1,
                  createdAt: new Date(2000).toISOString(),
                  title: `PR #${idx + 1}`,
                  state: "OPEN",
                  isDraft: idx % 4 === 0,
                  headRepository: { id: REPO_ID },
                  headRefOid: HEAD,
                  baseRefOid: BASE,
                  baseRef: { target: { oid: BASE } },
                  author: { login: "alice" },
                  updatedAt: new Date(50_000).toISOString(),
                  additions: 10,
                  deletions: 3,
                  changedFiles: 1,
                  reviewDecision: idx % 3 === 0 ? "APPROVED" : null,
                  commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { state: "SUCCESS" } } }] },
                })),
                pageInfo: { hasNextPage: false },
              },
            },
          },
        };
      },
      cachedStatuses: (keys) => {
        cachedStatusBatchCalls += 1;
        const out = new Map<string, { pr: PrSummary; fetchedAt: number } | undefined>();
        for (const key of keys) {
          const num = Number(/#(\d+)$/.exec(key)?.[1] ?? 0);
          out.set(key, {
            fetchedAt: 49_000,
            pr: {
              provider: "github.com",
              org: REPO.owner,
              repo: REPO.name,
              number: num,
              url: `https://github.com/northwind-labs/Aster/pull/${num}`,
              state: "passing",
              createdAt: 2000,
              headSha: HEAD,
              baseSha: BASE,
              lifecycleState: "open",
              mergeState: num % 5 === 0 ? "conflicting" : "mergeable",
            },
          });
        }
        return out;
      },
      readLocalPrStates: (repository, prs, now) => collectFactoryLocalPrStates(repository, prs, now, {
        linkedThreadKeys: (prKey) => linkedMap.get(prKey),
        readOverlays: async (_backend, threadIds) => {
          overlayBatchCalls += 1;
          overlayIdsQueried += threadIds.length;
          const out: Record<string, Pick<ThreadOverlayState, "snoozedUntil" | "settledAt"> | undefined> = {};
          for (const id of threadIds) {
            out[id] = { snoozedUntil: 90_000 };
          }
          return out;
        },
        cachedThreadMeta: () => {
          cachedThreadMetaCalls += 1;
          return { title: "Cached thread title", model: "gpt-5.5-codex" };
        },
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: function* (identity) {
          reviewIteratorsOpened += 1;
          for (let r = 0; r < reviewsPerThread; r += 1) {
            reviewsYielded += 1;
            yield makeReview(identity.threadId, r, 1);
          }
        },
      }),
      readReview: () => undefined,
      now: () => 50_000,
    },
  );

  return {
    projection,
    githubCalls,
    cachedStatusBatchCalls,
    overlayBatchCalls,
    overlayIdsQueried,
    cachedThreadMetaCalls,
    reviewIteratorsOpened,
    reviewsYielded,
  };
}

describe("Factory Kanban scaling audit", () => {
  it("keeps GraphQL, cached-status, and overlay batch calls O(1) as PR count scales n -> 2n -> 4n", async () => {
    const r5 = await measurePageLoad({ prCount: 5, threadsPerPr: 4, reviewsPerThread: 50 });
    const r10 = await measurePageLoad({ prCount: 10, threadsPerPr: 4, reviewsPerThread: 50 });
    const r20 = await measurePageLoad({ prCount: 20, threadsPerPr: 4, reviewsPerThread: 50 });

    for (const run of [r5, r10, r20]) {
      expect(run.githubCalls).toBe(1);
      expect(run.cachedStatusBatchCalls).toBe(1);
      expect(run.overlayBatchCalls).toBeLessThanOrEqual(2);
    }

    // Linear growth in review iterators and yielded reviews (strictly capped at 20 per thread).
    expect(r10.reviewIteratorsOpened).toBe(r5.reviewIteratorsOpened * 2);
    expect(r20.reviewIteratorsOpened).toBe(r10.reviewIteratorsOpened * 2);
    expect(r20.reviewsYielded).toBe(r20.reviewIteratorsOpened * 20);
  });

  it("caps review iteration at O(1) in historical review count R (10 -> 40 -> 160)", async () => {
    const r10 = await measurePageLoad({ prCount: 10, threadsPerPr: 2, reviewsPerThread: 10 });
    const r40 = await measurePageLoad({ prCount: 10, threadsPerPr: 2, reviewsPerThread: 40 });
    const r160 = await measurePageLoad({ prCount: 10, threadsPerPr: 2, reviewsPerThread: 160 });

    expect(r10.reviewsYielded).toBe(20 * 10);
    expect(r40.reviewsYielded).toBe(20 * 20);
    expect(r160.reviewsYielded).toBe(20 * 20);
  });

  it("reads reviews once when one thread is shared across 5 -> 10 -> 25 stacked PRs", async () => {
    const r5 = await measurePageLoad({ prCount: 5, threadsPerPr: 1, reviewsPerThread: 80, sharedThread: true });
    const r10 = await measurePageLoad({ prCount: 10, threadsPerPr: 1, reviewsPerThread: 80, sharedThread: true });
    const r25 = await measurePageLoad({ prCount: 25, threadsPerPr: 1, reviewsPerThread: 80, sharedThread: true });

    for (const run of [r5, r10, r25]) {
      expect(run.githubCalls).toBe(1);
      expect(run.overlayBatchCalls).toBe(1);
      expect(run.overlayIdsQueried).toBe(1);
      expect(run.cachedThreadMetaCalls).toBe(1);
      expect(run.reviewIteratorsOpened).toBe(1);
      expect(run.reviewsYielded).toBe(20);
    }
  });

  it("bounds review iteration and cachedThreadMeta lookups even when a PR has many linked threads (8 -> 16 -> 64)", async () => {
    const r8 = await measurePageLoad({ prCount: 5, threadsPerPr: 8, reviewsPerThread: 50 });
    const r16 = await measurePageLoad({ prCount: 5, threadsPerPr: 16, reviewsPerThread: 50 });
    const r64 = await measurePageLoad({ prCount: 5, threadsPerPr: 64, reviewsPerThread: 50 });

    // Review iteration and cached metadata lookups must stay bounded at <= 8 threads per PR.
    expect(r8.reviewIteratorsOpened).toBeLessThanOrEqual(5 * 8);
    expect(r16.reviewIteratorsOpened).toBeLessThanOrEqual(5 * 8);
    expect(r64.reviewIteratorsOpened).toBeLessThanOrEqual(5 * 8);
    expect(r64.reviewsYielded).toBeLessThanOrEqual(5 * 8 * 20);
    expect(r8.cachedThreadMetaCalls).toBeLessThanOrEqual(5 * 8);
    expect(r16.cachedThreadMetaCalls).toBeLessThanOrEqual(5 * 8);
    expect(r64.cachedThreadMetaCalls).toBeLessThanOrEqual(5 * 8);
  });

  it("keeps renderer board projection and Kanban partitioning O(P) across 25 -> 50 -> 100 PRs", () => {
    const buildPrs = (count: number): FactoryProjectPullRequest[] =>
      Array.from({ length: count }, (_, i) => ({
        number: i + 1,
        title: `PR #${i + 1}`,
        url: `https://github.com/northwind-labs/Aster/pull/${i + 1}`,
        lifecycle: "open",
        draft: i % 5 === 0,
        firstParty: true,
        revision: { headOid: HEAD, baseOid: BASE },
        activity: {
          checks: i % 3 === 0 ? "passed" : i % 3 === 1 ? "pending" : "failed",
          review: i % 4 === 0 ? "approved" : undefined,
        },
      }));

    for (const count of [25, 50, 100]) {
      const prs = buildPrs(count);
      const rows = factoryRows(
        {
          projectKey: "directory:/synthetic/aster",
          repository: { host: "github.com", id: REPO_ID, owner: REPO.owner, name: REPO.name },
          authority: { source: "local_owner_github", observedAt: 50_000 },
          inventory: "observed",
          pullRequests: prs,
          truncated: false,
        },
        undefined,
        new Map(),
      );
      const cols = partitionKanbanRows(rows);
      const total = Object.values(cols).reduce((sum, list) => sum + list.length, 0);
      expect(total).toBe(count);
      for (const row of rows) {
        expect(factoryKanbanColumn(row)).toBeTruthy();
        expect(factoryCardStatus(row).label.length).toBeGreaterThan(0);
        expect(Object.values(factoryTrack(row)).includes("blocked")).toBe(row.lane === "Needs you");
      }
    }
  });
});

it.each([8, 16, 32])("shares one owner activity scan across %i repository reads with overlapping PR numbers", async (count) => {
  const snapshot = createFactoryActivitySnapshot();
  let liveScans = 0;
  let federatedScans = 0;
  const names = Array.from({ length: count }, (_, index) => "project-" + index);
  const live = names.flatMap((repo, i) => i % 2 ? [] : [{
    parentBackend: "codex" as const, parentThreadId: repo,
    pullRequests: [{ provider: REPO.host, org: REPO.owner, repo, number: 42 }],
  }]);
  const rows = await Promise.all(names.map((name) => collectFactoryLocalPrStates(
    { ...REPO, name }, [{ number: 42 }], 0, {
      liveReviews: () => { liveScans++; return live; },
      federatedThreads: () => { federatedScans++; return []; },
      linkedThreadKeys: () => undefined,
      readOverlays: async () => ({}),
      hasActiveTurn: () => false,
      isArchived: () => false,
      iterateThreadReviews: () => [],
    }, snapshot,
  )));
  expect(liveScans).toBe(1);
  expect(federatedScans).toBe(1);
  expect(rows.map((states) => !!states.get(42)?.agentRunning)).toEqual(names.map((_, index) => index % 2 === 0));
});
