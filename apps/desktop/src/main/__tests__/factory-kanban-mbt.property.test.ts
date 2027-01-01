import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  type PrSummary,
  type ThreadOverlayState,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { FactoryPolicy, FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryEvidenceSnapshot } from "@pwragent/shared/factory-projection";
import {
  factoryCardStatus,
  factoryKanbanColumn,
  factoryRows,
  factoryTrack,
  prStatus,
} from "../../renderer/src/features/factory/factory-board";
import { collectFactoryProject, FactoryForgeCache } from "../factory/factory-evidence-collector";
import { collectFactoryLocalPrStates, type FactoryLiveReviewRef } from "../factory/factory-local-pr-state";
import type { ForgeCiClient } from "../pr-status/forge-ci-client";

const PROJECT_KEY = "directory:/synthetic/aster";
const REPO_ID = "R_aster";
const REPO = { host: "github.com" as const, owner: "northwind-labs", name: "Aster" };
const BASE_OID = "b".repeat(40);
const HEADS = ["1".repeat(40), "2".repeat(40), "3".repeat(40)] as const;
const REPO_CREATED_AT = 1_000;
const PR_CREATED_AT = 2_000;

interface WorldPr {
  number: number;
  draft: boolean;
  headIndex: number;
  checks: "SUCCESS" | "FAILURE" | "PENDING" | null;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
}

interface WorldThread {
  backend: AppServerBackendKind;
  threadId: string;
  archived: boolean;
  running: boolean;
  snoozedUntil?: number;
  settledAt?: number;
  linkedPrs: Set<number>;
}

interface WorldCachedStatus {
  headSha: string;
  lifecycleState: "open" | "closed" | "merged";
  checkState?: "passing" | "failing" | "pending" | "unknown";
  mergeState?: "mergeable" | "conflicting" | "unknown";
  mergeQueueState?: "queued" | "group_checks_running" | "merging" | "unmergeable" | "removed";
  fetchedAt: number;
}

interface WorldLiveReview {
  parentBackend: AppServerBackendKind;
  parentThreadId: string;
  prNumber?: number;
  headCommit?: string;
}

interface WorldState {
  now: number;
  prs: Map<number, WorldPr>;
  threads: Map<string, WorldThread>;
  cachedStatuses: Map<number, WorldCachedStatus>;
  liveReviews: WorldLiveReview[];
  completedReviews: ThreadReview[];
  runs: Map<number, FactoryRun>;
  openedPrs: Set<number>;
  evidenceMap: Map<number, FactoryEvidenceSnapshot>;
}

const WORLD_POLICY: FactoryPolicy = {
  source: { ref: "refs/remotes/origin/main", commitOid: HEADS[0], path: ".pwragent/FACTORY.md", found: true },
  autopilot: { mode: "observe", dailySpendUsd: 60, maxConcurrentRuns: 4 },
  intake: { label: "factory", redMain: true },
  triage: { specNeededThreshold: 0.7, sensitiveForcesHuman: true },
  verify: { commands: [], uiPaths: [] },
  review: { maxRounds: 3, laterRounds: "new_diff" },
  seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
};

function makeWorldRun(prNumber: number, status: FactoryRun["status"], activeRole?: FactoryRun["activeRole"]): FactoryRun {
  return {
    id: `run-${prNumber}`,
    projectKey: PROJECT_KEY,
    repository: `${REPO.owner}/${REPO.name}`,
    sourceKey: `manual_pr:${REPO_ID}:${prNumber}`,
    source: {
      kind: "manual_pr",
      repository: `${REPO.owner}/${REPO.name}`,
      repositoryId: REPO_ID,
      prNumber,
      url: `https://github.com/northwind-labs/Aster/pull/${prNumber}`,
    },
    referenceLabel: `#${prNumber}`,
    title: `PR #${prNumber}`,
    prNumber,
    stage: status === "active" ? "build" : "verify",
    status,
    activeRole,
    activeSummary: status === "active" ? "Working" : "Waiting",
    policy: WORLD_POLICY,
    changedFiles: [],
    spec: { required: false, approved: false },
    review: {
      round: 0,
      maxRounds: 3,
      postedFindingKeys: [],
      settled: false,
      openBlockers: 0,
      roundCapHit: false,
      stewardPushes: 0,
    },
    threads: {},
    steps: [],
    spendUsd: 0,
    revision: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function createInitialWorld(): WorldState {
  const prs = new Map<number, WorldPr>([
    [1, { number: 1, draft: false, headIndex: 0, checks: "SUCCESS", reviewDecision: "APPROVED" }],
    [2, { number: 2, draft: false, headIndex: 1, checks: "SUCCESS", reviewDecision: null }],
    [3, { number: 3, draft: true, headIndex: 0, checks: "PENDING", reviewDecision: null }],
  ]);
  return {
    now: 50_000,
    prs,
    threads: new Map(),
    cachedStatuses: new Map(),
    liveReviews: [],
    completedReviews: [],
    runs: new Map(),
    openedPrs: new Set(),
    evidenceMap: new Map(),
  };
}

function prKeyFor(number: number): string {
  return buildPullRequestStatusKey({
    provider: REPO.host,
    org: REPO.owner,
    repo: REPO.name,
    number,
  });
}

function ensureThread(world: WorldState, index: number): WorldThread {
  const backend: AppServerBackendKind = index % 2 === 0 ? "codex" : "claude";
  // Mix early and late alphabetical IDs so >8 linked threads test ordering boundaries.
  const prefix = index < 10 ? `a-${index}` : `z-${index}`;
  const threadId = `thread-${prefix}`;
  const key = buildThreadIdentityKey(backend, threadId);
  let thread = world.threads.get(key);
  if (!thread) {
    thread = {
      backend,
      threadId,
      archived: false,
      running: false,
      linkedPrs: new Set(),
    };
    world.threads.set(key, thread);
  }
  return thread;
}

function buildGithubPayload(world: WorldState, selectedNumber?: number) {
  const toNode = (pr: WorldPr) => {
    const headOid = HEADS[pr.headIndex]!;
    return {
      number: pr.number,
      createdAt: new Date(PR_CREATED_AT).toISOString(),
      title: `PR #${pr.number}`,
      state: "OPEN",
      isDraft: pr.draft,
      headRepository: { id: REPO_ID },
      headRefOid: headOid,
      baseRefOid: BASE_OID,
      baseRef: { target: { oid: BASE_OID } },
      author: { login: "alice" },
      updatedAt: new Date(world.now).toISOString(),
      additions: 12,
      deletions: 4,
      changedFiles: 2,
      reviewDecision: pr.reviewDecision,
      commits: {
        nodes: [{
          commit: {
            oid: headOid,
            statusCheckRollup: pr.checks ? { state: pr.checks } : null,
          },
        }],
      },
    };
  };

  const selectedPr = selectedNumber !== undefined ? world.prs.get(selectedNumber) : undefined;
  const selected = selectedPr
    ? (() => {
      const headOid = HEADS[selectedPr.headIndex]!;
      const rollup = selectedPr.checks;
      const checkNode = rollup === "SUCCESS"
        ? [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }]
        : rollup === "FAILURE"
          ? [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE" }]
          : rollup === "PENDING"
            ? [{ name: "ci", status: "IN_PROGRESS", conclusion: null }]
            : [];
      const reviewNodes = selectedPr.reviewDecision === "APPROVED"
        ? [{ id: "rev-1", state: "APPROVED", url: `https://github.com/northwind-labs/Aster/pull/${selectedPr.number}`, author: { login: "bob" }, commit: { oid: headOid } }]
        : selectedPr.reviewDecision === "CHANGES_REQUESTED"
          ? [{ id: "rev-1", state: "CHANGES_REQUESTED", url: `https://github.com/northwind-labs/Aster/pull/${selectedPr.number}`, author: { login: "bob" }, commit: { oid: headOid } }]
          : [];
      return {
        ...toNode(selectedPr),
        headRefName: `feat/pr-${selectedPr.number}`,
        baseRefName: "main",
        body: "",
        files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "src/index.ts", additions: 12, deletions: 4 }] },
        commits: {
          nodes: [{
            commit: {
              oid: headOid,
              checkSuites: { pageInfo: { hasNextPage: false }, nodes: [] },
              statusCheckRollup: rollup ? {
                state: rollup,
                contexts: { pageInfo: { hasNextPage: false }, nodes: checkNode },
              } : null,
            },
          }],
        },
        reviews: { pageInfo: { hasPreviousPage: false }, nodes: reviewNodes },
      };
    })()
    : null;

  return {
    data: {
      repository: {
        id: REPO_ID,
        nameWithOwner: `${REPO.owner}/${REPO.name}`,
        createdAt: new Date(REPO_CREATED_AT).toISOString(),
        pullRequests: {
          nodes: [...world.prs.values()].map(toNode),
          pageInfo: { hasNextPage: false },
        },
        ...(selectedNumber !== undefined ? { selected } : {}),
      },
    },
  };
}

function makePorts(world: WorldState, forgeCache: FactoryForgeCache) {
  const github: ForgeCiClient["requestGithub"] = async (_remote, request) => {
    const body = request.body as { variables?: { number?: number } } | undefined;
    const selectedNumber = body?.variables?.number;
    return buildGithubPayload(world, selectedNumber);
  };
  return {
    resolveProject: async () => ({
      path: "/synthetic/aster",
      origin: { host: REPO.host, owner: REPO.owner, repo: REPO.name },
    }),
    forgeCache,
    github,
    cachedStatuses: (keys: readonly string[]) => {
      const map = new Map<string, { pr: PrSummary; fetchedAt: number } | undefined>();
      for (const key of keys) {
        const match = /#(\d+)$/.exec(key);
        const number = match ? Number(match[1]) : undefined;
        const entry = number !== undefined ? world.cachedStatuses.get(number) : undefined;
        if (!entry) {
          map.set(key, undefined);
          continue;
        }
        map.set(key, {
          fetchedAt: entry.fetchedAt,
          pr: {
            provider: "github.com",
            org: REPO.owner,
            repo: REPO.name,
            number: number!,
            url: `https://github.com/northwind-labs/Aster/pull/${number}`,
            title: `PR #${number}`,
            state: "passing",
            createdAt: PR_CREATED_AT,
            headSha: entry.headSha,
            baseSha: BASE_OID,
            lifecycleState: entry.lifecycleState,
            checkState: entry.checkState,
            mergeState: entry.mergeState,
            mergeQueue: entry.mergeQueueState ? { kind: "merge_queue", state: entry.mergeQueueState } : undefined,
          },
        });
      }
      return map;
    },
    readLocalPrStates: (
      repository: { host: "github.com"; owner: string; name: string },
      pullRequests: readonly { number: number; headOid?: string }[],
      now: number,
    ) => collectFactoryLocalPrStates(repository, pullRequests, now, {
      linkedThreadKeys: (prKey) => {
        const match = /#(\d+)$/.exec(prKey);
        const prNumber = match ? Number(match[1]) : -1;
        const keys = new Set<string>();
        for (const [key, thread] of world.threads) {
          if (thread.linkedPrs.has(prNumber)) keys.add(key);
        }
        return keys;
      },
      readOverlays: async (backend, threadIds) => {
        const out: Record<string, Pick<ThreadOverlayState, "snoozedUntil" | "settledAt"> | undefined> = {};
        for (const threadId of threadIds) {
          const thread = world.threads.get(buildThreadIdentityKey(backend, threadId));
          if (thread && (thread.snoozedUntil !== undefined || thread.settledAt !== undefined)) {
            out[threadId] = {
              ...(thread.snoozedUntil !== undefined ? { snoozedUntil: thread.snoozedUntil } : {}),
              ...(thread.settledAt !== undefined ? { settledAt: thread.settledAt } : {}),
            };
          }
        }
        return out;
      },
      isArchived: (identity) => world.threads.get(buildThreadIdentityKey(identity.backend, identity.threadId))?.archived ?? false,
      hasActiveTurn: (identity) => world.threads.get(buildThreadIdentityKey(identity.backend, identity.threadId))?.running ?? false,
      liveReviews: (): Iterable<FactoryLiveReviewRef> => world.liveReviews.map((review) => ({
        parentBackend: review.parentBackend,
        parentThreadId: review.parentThreadId,
        headCommit: review.headCommit,
        ...(review.prNumber !== undefined
          ? {
            pullRequests: [{
              provider: REPO.host,
              org: REPO.owner,
              repo: REPO.name,
              number: review.prNumber,
            }],
          }
          : {}),
      })),
      iterateThreadReviews: (identity) => world.completedReviews.filter(
        (review) => review.backend === identity.backend && review.threadId === identity.threadId,
      ),
    }),
    readReview: () => undefined, prImportPolicy: () => "all" as const,
    now: () => world.now,
  };
}

type WorldAction =
  | { kind: "attach_thread"; prNumber: number; threadIndex: number }
  | { kind: "set_running"; threadIndex: number; running: boolean }
  | { kind: "snooze_thread"; threadIndex: number; deltaMs: number }
  | { kind: "settle_thread"; threadIndex: number; settled: boolean }
  | { kind: "archive_thread"; threadIndex: number; archived: boolean }
  | { kind: "start_live_review"; threadIndex: number; namedPr?: number; headIndex?: number }
  | { kind: "clear_live_reviews" }
  | { kind: "add_completed_review"; threadIndex: number; prNumber: number; headIndex: number; openFinding: boolean }
  | {
    kind: "set_cached_status";
    prNumber: number;
    lifecycleState: "open" | "closed";
    headIndex: number;
    mergeState?: "mergeable" | "conflicting" | "unknown";
    mergeQueueState?: "queued" | "removed" | "unmergeable";
    staleAge: boolean;
  }
  | { kind: "push_head"; prNumber: number; headIndex: number; checks: "SUCCESS" | "FAILURE" | "PENDING" }
  | { kind: "set_review_decision"; prNumber: number; reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null }
  | { kind: "set_draft"; prNumber: number; draft: boolean }
  | { kind: "advance_clock"; deltaMs: number }
  | { kind: "set_run"; prNumber: number; status?: "active" | "paused" }
  | { kind: "open_drawer"; prNumber: number }
  | { kind: "read_cached" };

const actionArb: fc.Arbitrary<WorldAction> = fc.oneof(
  fc.record({
    kind: fc.constant("attach_thread" as const),
    prNumber: fc.constantFrom(1, 2, 3),
    threadIndex: fc.integer({ min: 0, max: 13 }),
  }),
  fc.record({
    kind: fc.constant("set_running" as const),
    threadIndex: fc.integer({ min: 0, max: 13 }),
    running: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("snooze_thread" as const),
    threadIndex: fc.integer({ min: 0, max: 13 }),
    deltaMs: fc.constantFrom(1_000, 5_000, 20_000, -1_000),
  }),
  fc.record({
    kind: fc.constant("settle_thread" as const),
    threadIndex: fc.integer({ min: 0, max: 13 }),
    settled: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("archive_thread" as const),
    threadIndex: fc.integer({ min: 0, max: 13 }),
    archived: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("start_live_review" as const),
    threadIndex: fc.integer({ min: 0, max: 13 }),
    namedPr: fc.constantFrom(undefined, 1, 2),
    headIndex: fc.constantFrom(undefined, 0, 1, 2),
  }),
  fc.constant({ kind: "clear_live_reviews" as const }),
  fc.record({
    kind: fc.constant("add_completed_review" as const),
    threadIndex: fc.integer({ min: 0, max: 13 }),
    prNumber: fc.constantFrom(1, 2, 3),
    headIndex: fc.constantFrom(0, 1, 2),
    openFinding: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("set_cached_status" as const),
    prNumber: fc.constantFrom(1, 2, 3),
    lifecycleState: fc.constantFrom("open" as const, "open" as const, "closed" as const),
    headIndex: fc.constantFrom(0, 1, 2),
    mergeState: fc.constantFrom(undefined, "mergeable" as const, "conflicting" as const, "unknown" as const),
    mergeQueueState: fc.constantFrom(undefined, "queued" as const, "removed" as const, "unmergeable" as const),
    staleAge: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("push_head" as const),
    prNumber: fc.constantFrom(1, 2, 3),
    headIndex: fc.constantFrom(0, 1, 2),
    checks: fc.constantFrom("SUCCESS" as const, "FAILURE" as const, "PENDING" as const),
  }),
  fc.record({
    kind: fc.constant("set_review_decision" as const),
    prNumber: fc.constantFrom(1, 2, 3),
    reviewDecision: fc.constantFrom("APPROVED" as const, "CHANGES_REQUESTED" as const, "REVIEW_REQUIRED" as const, null),
  }),
  fc.record({
    kind: fc.constant("set_draft" as const),
    prNumber: fc.constantFrom(1, 2, 3),
    draft: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("advance_clock" as const),
    deltaMs: fc.constantFrom(2_000, 10_000),
  }),
  fc.record({
    kind: fc.constant("set_run" as const),
    prNumber: fc.constantFrom(1, 2, 3),
    status: fc.constantFrom(undefined, "active" as const, "paused" as const),
  }),
  fc.record({
    kind: fc.constant("open_drawer" as const),
    prNumber: fc.constantFrom(1, 2, 3),
  }),
  fc.constant({ kind: "read_cached" as const }),
);

async function verifyBoardAgainstOracle(
  world: WorldState,
  forgeCache: FactoryForgeCache,
  selectPr?: number,
  refresh = true,
) {
  const ports = makePorts(world, forgeCache);
  const projection = await collectFactoryProject({
    projectKey: PROJECT_KEY,
    repository: REPO.name,
    refresh,
    ...(selectPr !== undefined
      ? { selection: { repositoryId: REPO_ID, number: selectPr } }
      : {}),
  }, ports);

  if (selectPr !== undefined && projection.selected?.kind === "observed") {
    world.evidenceMap.set(selectPr, projection.selected.evidence);
  }

  const rows = factoryRows(projection, undefined, world.evidenceMap, [...world.runs.values()]);
  const prMap = new Map(projection.pullRequests.map((pr) => [pr.number, pr]));

  for (const worldPr of world.prs.values()) {
    const projectedPr = prMap.get(worldPr.number);
    const cached = world.cachedStatuses.get(worldPr.number);
    const cachedOverridesLifecycle = cached && cached.fetchedAt > projection.authority.observedAt && cached.lifecycleState !== "open";
    if (cachedOverridesLifecycle) continue;
    expect(projectedPr, `PR #${worldPr.number} should be projected`).toBeDefined();
    if (!projectedPr) continue;

    // Ground-truth linked non-archived threads for this PR
    const activeThreads = [...world.threads.values()].filter(
      (thread) => !thread.archived && thread.linkedPrs.has(worldPr.number),
    );
    const effectiveHead = projectedPr.revision?.headOid ?? HEADS[worldPr.headIndex]!;

    // Ground-truth live review matching this PR (named PR OR unnamed parent thread whose headCommit matches or is absent)
    const activeThreadKeys = new Set(
      activeThreads.map((t) => buildThreadIdentityKey(t.backend, t.threadId)),
    );
    const expectedLiveReview = world.liveReviews.some((live) => {
      if (live.prNumber !== undefined) return live.prNumber === worldPr.number;
      const parentKey = buildThreadIdentityKey(live.parentBackend, live.parentThreadId);
      if (!activeThreadKeys.has(parentKey)) return false;
      if (live.headCommit && effectiveHead && live.headCommit.toLowerCase() !== effectiveHead.toLowerCase()) {
        return false;
      }
      return true;
    });

    const expectedAgentRunning = expectedLiveReview || activeThreads.some((t) => t.running);
    const isSettled = (t: WorldThread) => t.settledAt !== undefined;
    const isSnoozed = (t: WorldThread) =>
      !isSettled(t) && t.snoozedUntil !== undefined && world.now < t.snoozedUntil;
    const expectedSettled = activeThreads.length > 0 && !expectedAgentRunning && activeThreads.every(isSettled);
    const snoozedThreads = activeThreads.filter(isSnoozed);
    const expectedSnoozed = activeThreads.length > 0
      && !expectedAgentRunning
      && !expectedSettled
      && snoozedThreads.length > 0
      && activeThreads.every((t) => isSnoozed(t) || isSettled(t));
    const expectedSnoozedUntil = expectedSnoozed
      ? Math.min(...snoozedThreads.map((t) => t.snoozedUntil!))
      : undefined;

    // Oracle 1 & 2 & 3: Local thread & live-review state matches ground truth even with >8 threads.
    expect(projectedPr.localState?.agentRunning ?? false, `agentRunning for PR #${worldPr.number}`)
      .toBe(expectedAgentRunning);
    expect(projectedPr.localState?.snoozed ?? false, `snoozed for PR #${worldPr.number}`)
      .toBe(expectedSnoozed);
    expect(projectedPr.localState?.snoozedUntil, `snoozedUntil for PR #${worldPr.number}`)
      .toBe(expectedSnoozedUntil);
    expect(projectedPr.localState?.settled ?? false, `settled for PR #${worldPr.number}`)
      .toBe(expectedSettled);
    if (expectedLiveReview) {
      expect(projectedPr.localState?.managedReview).toBe("running");
      expect(projectedPr.localState?.openReviewFindings).toBeUndefined();
    } else {
      // Top 8 prioritized threads (running -> active -> snoozed by earliest wake -> settled -> threadRef).
      const prioritizedTop8 = [...activeThreads].sort((left, right) => {
        const rank = (t: WorldThread) =>
          t.running ? 0 : (!isSnoozed(t) && !isSettled(t)) ? 1 : isSnoozed(t) ? 2 : 3;
        const diff = rank(left) - rank(right);
        if (diff !== 0) return diff;
        if (isSnoozed(left) && isSnoozed(right)) {
          const lUntil = left.snoozedUntil ?? Number.POSITIVE_INFINITY;
          const rUntil = right.snoozedUntil ?? Number.POSITIVE_INFINITY;
          if (lUntil !== rUntil) return lUntil - rUntil;
        }
        const lRef = buildThreadUrl({ backend: left.backend, threadId: left.threadId });
        const rRef = buildThreadUrl({ backend: right.backend, threadId: right.threadId });
        return lRef < rRef ? -1 : lRef > rRef ? 1 : 0;
      }).slice(0, 8);
      const top8Keys = new Set(prioritizedTop8.map((t) => buildThreadIdentityKey(t.backend, t.threadId)));
      const covering = world.completedReviews.filter((review) =>
        top8Keys.has(buildThreadIdentityKey(review.backend, review.threadId))
        && review.context?.pullRequest?.number === worldPr.number
        && review.context?.headCommit?.toLowerCase() === effectiveHead.toLowerCase(),
      );
      const expectedOpenCount = covering.reduce(
        (sum, review) => sum + review.items.filter((item) => item.status === "open").length,
        0,
      );
      let expectedCompletedReview = expectedOpenCount > 0
        ? "open_findings"
        : covering.some((review) => review.status === "handled")
          ? "settled"
          : undefined;
      let expectedFindings = expectedOpenCount;
      if (expectedCompletedReview === undefined) {
        // No review settled this exact head. Commits pushed while the PR's
        // newest review has open findings are its fixes, so those findings
        // block, as thread PR review readiness says. (A handled review of
        // an older head reports no verdict here: this world has no coverage
        // runtime, so only the exact head counts.)
        const ofPr = world.completedReviews.filter((review) =>
          top8Keys.has(buildThreadIdentityKey(review.backend, review.threadId))
          && review.context?.pullRequest?.number === worldPr.number
          && review.context?.headCommit
          && !review.couldNotRun,
        );
        const newestOf = (status: ThreadReview["status"]) => ofPr
          .filter((review) => review.status === status)
          .reduce<ThreadReview | undefined>((best, review) => !best || review.createdAt > best.createdAt ? review : best, undefined);
        const newestOpen = newestOf("open");
        const newestHandled = newestOf("handled");
        if (newestOpen && (!newestHandled || newestOpen.createdAt > newestHandled.createdAt)) {
          expectedCompletedReview = "open_findings";
          expectedFindings = Math.max(1, newestOpen.items.filter((item) => item.status === "open").length);
        }
      }
      expect(projectedPr.localState?.managedReview, `managedReview for PR #${worldPr.number}`)
        .toBe(expectedCompletedReview);
      expect(projectedPr.localState?.openReviewFindings, `openReviewFindings for PR #${worldPr.number}`)
        .toBe(expectedCompletedReview === "open_findings" ? expectedFindings : undefined);
    }

    // Oracle 4: Closed cached PR status never pollutes reopened open PR's mergeability or mergeQueueState.
    const expectedValidCached = cached
      && cached.lifecycleState === "open"
      && cached.headSha === effectiveHead
      && cached.fetchedAt >= PR_CREATED_AT;
    const actualMergeable = projectedPr.localState?.mergeable;
    const actualQueue = projectedPr.localState?.mergeQueueState;
    if (!expectedValidCached) {
      expect(actualMergeable, `stale/closed mergeable must not leak on PR #${worldPr.number}`).toBeUndefined();
      expect(actualQueue, `stale/closed mergeQueueState must not leak on PR #${worldPr.number}`).toBeUndefined();
    } else {
      expect(actualMergeable).toBe(cached.mergeState);
      expect(actualQueue).toBe(cached.mergeQueueState);
    }

    const row = rows.find((candidate) => candidate.pr?.number === worldPr.number);
    expect(row).toBeDefined();
    if (!row) continue;

    // Oracle 6: Track blocked biconditional with Needs you.
    const track = factoryTrack(row);
    expect(
      Object.values(track).includes("blocked"),
      `track/lane mismatch PR #${worldPr.number}: lane=${row.lane} reason=${row.reason} track=${JSON.stringify(track)}`,
    ).toBe(row.lane === "Needs you");

    // Oracle 9: Evidence always outranks GitHub list activity.
    if (row.evidence) {
      expect(prStatus(projectedPr, row.evidence)).toEqual(prStatus({ ...projectedPr, activity: undefined }, row.evidence));
    }

    const col = factoryKanbanColumn(row);
    const pill = factoryCardStatus(row);

    // Oracle 5: Open non-draft PR with conflicting mergeable or blocked merge queue MUST stay in Needs you
    // (unless explicitly snoozed without active agent/run), EVEN AFTER the drawer is opened!
    const hasMergeBlocker = !projectedPr.draft
      && (actualMergeable === "conflicting" || actualQueue === "removed" || actualQueue === "unmergeable");
    if (hasMergeBlocker) {
      expect(row.lane, `conflicting/queue-blocked PR #${worldPr.number} must stay in Needs you even with evidence=${Boolean(row.evidence)}`)
        .toBe("Needs you");
      expect(track.Land).toBe("blocked");
      const activeRun = world.runs.get(worldPr.number)?.status === "active";
      if (!expectedSnoozed || activeRun) {
        expect(col, `conflicting PR #${worldPr.number} column must stay Needs you after opening drawer`).toBe("Needs you");
      }
    }

    // Oracle 7: An active Autopilot run is never hidden in Snoozed / Intake.
    if (row.run?.status === "active") {
      expect(col, `active Autopilot run on PR #${worldPr.number} must not be hidden in Snoozed / Intake`)
        .not.toBe("Snoozed / Intake");
    }

    // Oracle 8: Card pill agrees with blocker reason when shown in Needs you.
    if (col === "Needs you") {
      if (row.reason === "Checks failed on GitHub" || row.reason === "Checks failed") {
        expect(pill.label).toBe("CI failed");
      } else if (row.reason === "Merge conflicts with base branch") {
        expect(pill.label).toBe("Conflicts");
      } else if (row.reason === "Removed from merge queue") {
        expect(pill.label).toBe("Queue failed");
      }
    }
  }
}

describe("Factory Kanban cross-layer MBT", () => {
  const numRuns = Number(process.env.MBT_RUNS ?? 25);

  it("preserves local thread aggregation, mergeability across drawer opens, live review scoping, and track invariants", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(actionArb, { minLength: 1, maxLength: 18 }),
        async (actions) => {
          const world = createInitialWorld();
          const forgeCache = new FactoryForgeCache();

          for (const action of actions) {
            let selectPr: number | undefined;
            let refresh = true;
            switch (action.kind) {
              case "attach_thread": {
                const thread = ensureThread(world, action.threadIndex);
                thread.linkedPrs.add(action.prNumber);
                break;
              }
              case "set_running": {
                const thread = ensureThread(world, action.threadIndex);
                thread.running = action.running;
                break;
              }
              case "snooze_thread": {
                const thread = ensureThread(world, action.threadIndex);
                thread.snoozedUntil = world.now + action.deltaMs;
                break;
              }
              case "settle_thread": {
                const thread = ensureThread(world, action.threadIndex);
                thread.settledAt = action.settled ? world.now : undefined;
                break;
              }
              case "archive_thread": {
                const thread = ensureThread(world, action.threadIndex);
                thread.archived = action.archived;
                break;
              }
              case "start_live_review": {
                const thread = ensureThread(world, action.threadIndex);
                world.liveReviews.push({
                  parentBackend: thread.backend,
                  parentThreadId: thread.threadId,
                  ...(action.namedPr !== undefined ? { prNumber: action.namedPr } : {}),
                  ...(action.headIndex !== undefined ? { headCommit: HEADS[action.headIndex] } : {}),
                });
                break;
              }
              case "clear_live_reviews": {
                world.liveReviews = [];
                break;
              }
              case "add_completed_review": {
                const thread = ensureThread(world, action.threadIndex);
                const id = `cr-${world.completedReviews.length + 1}`;
                world.completedReviews.push({
                  backend: thread.backend,
                  threadId: thread.threadId,
                  id,
                  sourceKey: `review:${id}`,
                  title: "Completed review",
                  status: action.openFinding ? "open" : "handled",
                  items: action.openFinding
                    ? [{
                      id: `${id}-item`,
                      title: "Fix issue",
                      status: "open",
                      createdAt: world.now,
                      updatedAt: world.now,
                    }]
                    : [],
                  createdAt: world.now,
                  updatedAt: world.now,
                  context: {
                    workspacePath: "/synthetic/aster",
                    headCommit: HEADS[action.headIndex],
                    pullRequest: {
                      provider: REPO.host,
                      org: REPO.owner,
                      repo: REPO.name,
                      number: action.prNumber,
                      url: `https://github.com/northwind-labs/Aster/pull/${action.prNumber}`,
                    },
                  },
                });
                break;
              }
              case "set_cached_status": {
                world.cachedStatuses.set(action.prNumber, {
                  headSha: HEADS[action.headIndex]!,
                  lifecycleState: action.lifecycleState,
                  mergeState: action.mergeState,
                  mergeQueueState: action.mergeQueueState,
                  fetchedAt: action.staleAge ? world.now - 10_000 : world.now - 1_000,
                });
                break;
              }
              case "push_head": {
                const pr = world.prs.get(action.prNumber)!;
                pr.headIndex = action.headIndex;
                pr.checks = action.checks;
                // Opening evidence is cleared when head changes in this model step unless re-opened.
                world.evidenceMap.delete(action.prNumber);
                break;
              }
              case "set_review_decision": {
                world.prs.get(action.prNumber)!.reviewDecision = action.reviewDecision;
                break;
              }
              case "set_draft": {
                world.prs.get(action.prNumber)!.draft = action.draft;
                break;
              }
              case "advance_clock": {
                world.now += action.deltaMs;
                break;
              }
              case "set_run": {
                if (action.status === undefined) world.runs.delete(action.prNumber);
                else world.runs.set(action.prNumber, makeWorldRun(action.prNumber, action.status, action.status === "active" ? "Builder" : undefined));
                break;
              }
              case "open_drawer": {
                world.openedPrs.add(action.prNumber);
                selectPr = action.prNumber;
                break;
              }
              case "read_cached": {
                refresh = false;
                break;
              }
            }

            await verifyBoardAgainstOracle(world, forgeCache, selectPr, refresh);
          }
        },
      ),
      { numRuns },
    );
  });

  // Pinned counterexamples — each verified to fail on pre-fix code and pass after fixing.
  it("keeps a conflicting PR in Needs you with Land blocked after opening the Decision Drawer", async () => {
    const world = createInitialWorld();
    const forgeCache = new FactoryForgeCache();
    world.cachedStatuses.set(1, {
      headSha: HEADS[0],
      lifecycleState: "open",
      mergeState: "conflicting",
      fetchedAt: world.now - 1_000,
    });
    // First read without drawer open, then open drawer on PR #1.
    await verifyBoardAgainstOracle(world, forgeCache, undefined);
    await verifyBoardAgainstOracle(world, forgeCache, 1);
  });

  it("does not drop a running thread or earliest snoozedUntil when a PR has more than 8 linked threads", async () => {
    const world = createInitialWorld();
    const forgeCache = new FactoryForgeCache();
    // Attach 10 threads; threads 0..8 are snoozed until now+20_000, thread 9 ("z-10") is snoozed until now+2_000.
    for (let i = 0; i <= 10; i += 1) {
      const thread = ensureThread(world, i);
      thread.linkedPrs.add(1);
      thread.snoozedUntil = i === 10 ? world.now + 2_000 : world.now + 20_000;
    }
    await verifyBoardAgainstOracle(world, forgeCache);
    // Now mark thread 10 ("z-10", past the first 8 alphabetically) as actively running.
    ensureThread(world, 10).running = true;
    await verifyBoardAgainstOracle(world, forgeCache);
  });

  it("does not bleed an unnamed live managed review onto a sibling PR on a different head commit", async () => {
    const world = createInitialWorld();
    const forgeCache = new FactoryForgeCache();
    const shared = ensureThread(world, 0);
    shared.linkedPrs.add(1); // head HEADS[0]
    shared.linkedPrs.add(2); // head HEADS[1]
    world.liveReviews.push({
      parentBackend: shared.backend,
      parentThreadId: shared.threadId,
      headCommit: HEADS[0],
    });
    await verifyBoardAgainstOracle(world, forgeCache);
  });

  it("does not leak closed cached PR mergeability or mergeQueueState onto a reopened open PR", async () => {
    const world = createInitialWorld();
    const forgeCache = new FactoryForgeCache();
    world.cachedStatuses.set(1, {
      headSha: HEADS[0],
      lifecycleState: "closed",
      mergeState: "conflicting",
      mergeQueueState: "removed",
      fetchedAt: world.now - 1_000,
    });
    await verifyBoardAgainstOracle(world, forgeCache);
  });

  it("never hides an active Autopilot run in Snoozed / Intake when linked threads are snoozed", async () => {
    const world = createInitialWorld();
    const forgeCache = new FactoryForgeCache();
    const thread = ensureThread(world, 0);
    thread.linkedPrs.add(1);
    thread.snoozedUntil = world.now + 20_000;
    world.runs.set(1, makeWorldRun(1, "active", "Builder"));
    await verifyBoardAgainstOracle(world, forgeCache);
  });

  it("aligns Kanban card status pill with blocker reason when both CI failure and merge conflict exist", async () => {
    const world = createInitialWorld();
    const forgeCache = new FactoryForgeCache();
    world.prs.get(1)!.checks = "FAILURE";
    world.cachedStatuses.set(1, {
      headSha: HEADS[0],
      lifecycleState: "open",
      mergeState: "conflicting",
      fetchedAt: world.now - 1_000,
    });
    await verifyBoardAgainstOracle(world, forgeCache);
  });

  it("prioritizes active unsettled threads over alphabetically earlier settled threads when scanning managed reviews", async () => {
    const world = createInitialWorld();
    const forgeCache = new FactoryForgeCache();
    // Threads 0..7 sort alphabetically ahead of thread 10 ("z-10"), but are settled.
    for (let i = 0; i < 8; i += 1) {
      const settled = ensureThread(world, i);
      settled.linkedPrs.add(1);
      settled.settledAt = world.now - 5_000;
    }
    const active = ensureThread(world, 10);
    active.linkedPrs.add(1);
    world.completedReviews.push({
      backend: active.backend,
      threadId: active.threadId,
      id: "rev-z-10-open",
      sourceKey: "review:rev-z-10-open",
      title: "Managed review",
      status: "open",
      items: [{ id: "finding-1", title: "Fix race", status: "open", createdAt: world.now, updatedAt: world.now }],
      createdAt: world.now,
      updatedAt: world.now,
      context: {
        workspacePath: "/synthetic/aster",
        headCommit: HEADS[0],
        pullRequest: {
          provider: REPO.host,
          org: REPO.owner,
          repo: REPO.name,
          number: 1,
          url: "https://github.com/northwind-labs/Aster/pull/1",
        },
      },
    });
    await verifyBoardAgainstOracle(world, forgeCache);
  });

  it("passes resolved head SHA to readLocalPrStates and cachedMergeabilityForPr when pr.revision is absent", async () => {
    const forgeCache = new FactoryForgeCache();
    const observedHeadArgs: Array<{ number: number; headOid?: string }> = [];
    const projection = await collectFactoryProject(
      { projectKey: PROJECT_KEY, repository: REPO.name, refresh: true },
      {
        resolveProject: async () => ({
          path: "/synthetic/aster",
          origin: { host: REPO.host, owner: REPO.owner, repo: REPO.name },
        }),
        forgeCache,
        github: async () => ({
          data: {
            repository: {
              id: REPO_ID,
              nameWithOwner: `${REPO.owner}/${REPO.name}`,
              createdAt: new Date(REPO_CREATED_AT).toISOString(),
              pullRequests: {
                nodes: [
                  // PR #1: external fork PR (firstParty === false => pr.revision is undefined)
                  {
                    number: 1,
                    createdAt: new Date(PR_CREATED_AT).toISOString(),
                    title: "Fork PR",
                    state: "OPEN",
                    isDraft: false,
                    headRepository: { id: "R_external_fork" },
                    headRefOid: HEADS[0],
                    baseRefOid: BASE_OID,
                    baseRef: { target: { oid: BASE_OID } },
                  },
                  // PR #2: first-party PR missing baseRef target (pr.revision is null), with newer cached headSha HEADS[1]
                  {
                    number: 2,
                    createdAt: new Date(PR_CREATED_AT).toISOString(),
                    title: "Missing base target PR",
                    state: "OPEN",
                    isDraft: false,
                    headRepository: { id: REPO_ID },
                    headRefOid: HEADS[0],
                    baseRefOid: null,
                    baseRef: null,
                  },
                ],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        }),
        cachedStatuses: (keys) => {
          const out = new Map<string, { pr: PrSummary; fetchedAt: number } | undefined>();
          for (const key of keys) {
            if (key.endsWith("#2")) {
              out.set(key, {
                fetchedAt: 60_000, // newer than sampledAt (50_000)
                pr: {
                  provider: "github.com",
                  org: REPO.owner,
                  repo: REPO.name,
                  number: 2,
                  url: "https://github.com/northwind-labs/Aster/pull/2",
                  state: "passing",
                  createdAt: PR_CREATED_AT,
                  headSha: HEADS[1],
                  lifecycleState: "open",
                  mergeState: "conflicting",
                },
              });
            } else {
              out.set(key, undefined);
            }
          }
          return out;
        },
        readLocalPrStates: async (repository, prs, now) => {
          observedHeadArgs.push(...prs);
          return collectFactoryLocalPrStates(repository, prs, now, {
            linkedThreadKeys: (prKey) => prKey.endsWith("#1") ? new Set(["codex:shared"]) : undefined,
            readOverlays: async () => ({}),
            isArchived: () => false,
            hasActiveTurn: () => false,
            // Unnamed live review on HEADS[2] must NOT bleed onto fork PR #1 at HEADS[0].
            liveReviews: () => [{ parentBackend: "codex", parentThreadId: "shared", headCommit: HEADS[2] }],
            iterateThreadReviews: () => [],
          });
        },
        readReview: () => undefined, prImportPolicy: () => "all" as const,
        now: () => 50_000,
      },
    );

    expect(observedHeadArgs).toEqual([
      { number: 1, headOid: HEADS[0] },
      { number: 2, headOid: HEADS[1] },
    ]);
    const pr1 = projection.pullRequests.find((pr) => pr.number === 1)!;
    expect(pr1.localState?.agentRunning).toBe(false);
    expect(pr1.localState?.managedReview).toBeUndefined();
    const pr2 = projection.pullRequests.find((pr) => pr.number === 2)!;
    expect(pr2.localState?.mergeable).toBe("conflicting");
  });

  it.each([
    ["passed", "mergeable", "Verify held", "warning"],
    ["failed", "mergeable", "CI failed", "danger"],
    ["passed", "conflicting", "Conflicts", "danger"],
  ] as const)("distinguishes a Verify environment hold with %s checks and %s head", (checks, mergeable, label, tone) => {
    const run = makeWorldRun(1, "needs_you");
    run.policy = { ...WORLD_POLICY, verify: { ...WORLD_POLICY.verify, environmentError: "missing" } };
    run.blockerKind = "verifier_failed";
    const [row] = factoryRows({
      projectKey: PROJECT_KEY,
      repository: { host: "github.com", id: REPO_ID, owner: REPO.owner, name: REPO.name },
      authority: { source: "local_owner_github", observedAt: 50_000 },
      inventory: "observed", truncated: false,
      pullRequests: [{
        number: 1, title: "Setup", url: "https://github.com/northwind-labs/Aster/pull/1",
        lifecycle: "open", draft: false, firstParty: true,
        revision: { headOid: HEADS[0], baseOid: BASE_OID }, activity: { checks },
        localState: { threads: [], agentRunning: false, snoozed: false, settled: false, mergeable },
      }],
    }, undefined, new Map(), [run]);
    expect(factoryKanbanColumn(row!)).toBe("Needs you");
    expect(factoryCardStatus(row!)).toEqual({ label, tone });
  });

  it("shows Paused, Taken over, and Needs approval pills instead of green ready pills when checks passed", () => {
    const basePr = {
      number: 1,
      title: "Green PR",
      url: "https://github.com/northwind-labs/Aster/pull/1",
      lifecycle: "open" as const,
      draft: false,
      firstParty: true,
      revision: { headOid: HEADS[0], baseOid: BASE_OID },
      activity: { checks: "passed" as const, review: "approved" as const },
      localState: {
        threads: [],
        agentRunning: false,
        snoozed: false,
        settled: false,
        mergeable: "mergeable" as const,
      },
    };
    const projection = {
      projectKey: PROJECT_KEY,
      repository: { host: "github.com" as const, id: REPO_ID, owner: REPO.owner, name: REPO.name },
      authority: { source: "local_owner_github" as const, observedAt: 50_000 },
      inventory: "observed" as const,
      pullRequests: [basePr],
      truncated: false,
    };

    const pausedRow = factoryRows(projection, undefined, new Map(), [makeWorldRun(1, "paused")])[0]!;
    expect(factoryKanbanColumn(pausedRow)).toBe("Checks & Review");
    expect(factoryCardStatus(pausedRow)).toEqual({ label: "Paused", tone: "neutral" });

    const takenOverRow = factoryRows(projection, undefined, new Map(), [makeWorldRun(1, "taken_over")])[0]!;
    expect(factoryKanbanColumn(takenOverRow)).toBe("Checks & Review");
    expect(factoryCardStatus(takenOverRow)).toEqual({ label: "Taken over", tone: "neutral" });

    const seatGatedRun: FactoryRun = {
      ...makeWorldRun(1, "waiting"),
      seats: {
        commitOid: HEADS[0],
        requiredSeats: 1,
        filledSeats: 0,
        satisfied: false,
        reasons: ["1 human approval required"],
        alwaysHumanMatches: [],
        sensitiveMatches: [],
        approvals: [],
      },
    };
    const seatRow = factoryRows(projection, undefined, new Map(), [seatGatedRun])[0]!;
    expect(factoryKanbanColumn(seatRow)).toBe("Checks & Review");
    expect(factoryCardStatus(seatRow)).toEqual({ label: "Needs approval", tone: "warning" });
  });

  it("builds canonical PR keys deterministically", () => {
    expect(prKeyFor(1)).toBe("github.com/northwind-labs/aster#1");
  });
});
