import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluatePrivatePrReviewCoverage,
  evaluatePrivatePrReviewTerminal,
  normalizePrivatePrRepository,
  validatePrivatePrReviewModelFloor,
} from "@pwragent/owner-core/factory-private-pr-review";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  FactoryPrivatePrReviewRecord,
  FactoryPrivatePrReviewResult,
} from "@pwragent/shared/factory-private-pr-review";
import type { StoredTurnRoutingRule } from "@pwragent/shared/turn-routing";
import type {
  ClaimPrivatePrReviewInput,
  ObserveSettledPrivatePrReviewInput,
} from "@pwragent/sqlite-storage/factory-private-pr-review-store";
import type { PinnedPrivatePrReview } from "../app-server/backend-registry-types";
import type { GithubPrLiveSnapshot } from "../factory/factory-autopilot-live-pr";
import {
  collectFactoryLocalPrStates,
  createBatchedPrivatePrReviewReader,
} from "../factory/factory-local-pr-state";
import {
  FactoryPrivatePrReview,
  prepareExactPrivatePrRevision,
  type PrivatePrReviewGitRunner,
} from "../factory/factory-private-pr-review";
import {
  selectPrivatePrReviewTarget,
  type PrivatePrReviewSetup,
} from "../factory/factory-private-pr-review-selection";
import {
  factoryCodingAccountRef,
  type CodingOwner,
} from "../factory/factory-selection-policy";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
} from "./helpers/dst-kit";

afterEach(() => {
  vi.restoreAllMocks();
});

const PROJECT_KEY = "directory:/dst/fixture";
const PROJECT_PATH = "/dst/fixture";
const REPO = "northwind-labs/fixture";
const PR_NUMBER = 77;
const BASE_OID = "0".repeat(39) + "1";
const HEADS = ["a".repeat(40), "b".repeat(40), "c".repeat(40)] as const;

const GOOD_ACCOUNT = {
  type: "chatgpt" as const,
  accountId: "acct_dst_good",
  planType: "pro",
};
const OTHER_ACCOUNT = {
  type: "chatgpt" as const,
  accountId: "acct_dst_other",
  planType: "pro",
};
const GOOD_ACCOUNT_REF = factoryCodingAccountRef({
  kind: "codex",
  account: GOOD_ACCOUNT,
})!;

/**
 * In-memory faithful model of `SqliteFactoryPrivatePrReviewStore` enforcing
 * the exact same partial unique index `(repository, pr_number) WHERE result IS NULL`
 * and terminal/reclaim rules without touching disk or SQLite.
 */
class InMemoryPrivatePrReviewStore {
  private readonly rows = new Map<string, FactoryPrivatePrReviewRecord>();

  read(id: string): FactoryPrivatePrReviewRecord | undefined {
    const row = this.rows.get(id);
    return row ? structuredClone(row) : undefined;
  }

  readActiveForPr(repository: string, prNumber: number): FactoryPrivatePrReviewRecord | undefined {
    const normalized = normalizePrivatePrRepository(repository);
    for (const row of this.rows.values()) {
      if (row.repository === normalized && row.prNumber === prNumber && row.result === undefined) {
        return structuredClone(row);
      }
    }
    return undefined;
  }

  listForPr(repository: string, prNumber: number, limit = 16): FactoryPrivatePrReviewRecord[] {
    const normalized = normalizePrivatePrRepository(repository);
    return [...this.rows.values()]
      .filter((row) => row.repository === normalized && row.prNumber === prNumber)
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit)
      .map((row) => structuredClone(row));
  }

  claim(attempt: ClaimPrivatePrReviewInput): boolean {
    const normalizedRepo = normalizePrivatePrRepository(attempt.repository);
    const active = this.readActiveForPr(normalizedRepo, attempt.prNumber);
    if (active) return false;
    const existing = this.rows.get(attempt.id);
    if (existing) {
      if (
        existing.result !== "refused"
        && existing.result !== "failed"
        && existing.result !== "cancelled"
        && existing.result !== "inconclusive"
      ) {
        return false;
      }
      this.rows.set(attempt.id, {
        ...existing,
        mergeBaseOid: attempt.mergeBaseOid.toLowerCase(),
        isFork: attempt.isFork,
        runtimeId: attempt.runtimeId,
        reviewerThreadId: undefined,
        turnId: undefined,
        result: undefined,
        findingCount: 0,
        modelEvidence: attempt.modelEvidence ? structuredClone(attempt.modelEvidence) : undefined,
        updatedAt: attempt.now,
      });
      return true;
    }
    this.rows.set(attempt.id, {
      id: attempt.id,
      projectKey: attempt.projectKey,
      repository: normalizedRepo,
      prNumber: attempt.prNumber,
      prUrl: attempt.prUrl,
      headOid: attempt.headOid.toLowerCase(),
      baseOid: attempt.baseOid.toLowerCase(),
      mergeBaseOid: attempt.mergeBaseOid.toLowerCase(),
      isFork: attempt.isFork,
      runtimeId: attempt.runtimeId,
      findingCount: 0,
      ...(attempt.modelEvidence ? { modelEvidence: structuredClone(attempt.modelEvidence) } : {}),
      createdAt: attempt.now,
      updatedAt: attempt.now,
    });
    return true;
  }

  observeStarted(
    id: string,
    reviewerThreadId: string,
    turnId: string,
    now: number,
    modelEvidence?: FactoryPrivatePrReviewRecord["modelEvidence"],
  ): void {
    const row = this.rows.get(id);
    if (!row || row.result !== undefined || row.turnId !== undefined) return;
    row.reviewerThreadId = reviewerThreadId;
    row.turnId = turnId;
    if (modelEvidence) row.modelEvidence = structuredClone(modelEvidence);
    row.updatedAt = now;
  }

  observeSettled(input: ObserveSettledPrivatePrReviewInput): void {
    const row = this.rows.get(input.id);
    if (!row || row.result !== undefined) return;
    if (row.turnId !== undefined && (row.turnId !== input.turnId || row.reviewerThreadId !== input.reviewerThreadId)) {
      return;
    }
    row.reviewerThreadId = input.reviewerThreadId;
    row.turnId = input.turnId;
    row.result = input.result;
    row.findingCount = input.result === "findings" && input.findingCount && input.findingCount > 0
      ? input.findingCount
      : 0;
    if (input.modelEvidence) row.modelEvidence = structuredClone(input.modelEvidence);
    row.updatedAt = input.now;
  }

  observeRefused(
    id: string,
    now: number,
    modelEvidence?: FactoryPrivatePrReviewRecord["modelEvidence"],
  ): void {
    const row = this.rows.get(id);
    if (!row || row.result !== undefined || row.turnId !== undefined) return;
    row.result = "refused";
    row.findingCount = 0;
    if (modelEvidence) row.modelEvidence = structuredClone(modelEvidence);
    row.updatedAt = now;
  }

  abandon(id: string, now: number): boolean {
    const row = this.rows.get(id);
    if (!row || row.result !== undefined) return false;
    row.result = "cancelled";
    row.findingCount = 0;
    row.updatedAt = now;
    return true;
  }

  all(): FactoryPrivatePrReviewRecord[] {
    return [...this.rows.values()].map((row) => structuredClone(row));
  }
}

function makeBackend(options?: {
  available?: boolean;
  hasAstra?: boolean;
  hasSol?: boolean;
  account?: BackendSummary["account"];
  quotaHeldUntil?: number;
}): BackendSummary {
  const models: NonNullable<BackendSummary["launchpadOptions"]>["models"] = [
    {
      id: "gpt-6.1-terra",
      label: "GPT-6.1-Terra",
      current: true,
      supportsReasoning: true,
      defaultReasoningEffort: "low",
      reasoningEfforts: ["low", "medium", "high"],
    },
  ];
  if (options?.hasSol !== false) {
    models.push({
      id: "gpt-6.2-sol",
      label: "GPT-6.2-Sol",
      supportsReasoning: true,
      defaultReasoningEffort: "high",
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
    });
  }
  if (options?.hasAstra !== false) {
    models.push({
      id: "gpt-6.3-astra",
      label: "GPT-6.3-Astra",
      supportsReasoning: true,
      defaultReasoningEffort: "high",
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
    });
  }
  return {
    kind: "codex",
    label: "Codex",
    available: options?.available ?? true,
    capabilities: { startTurn: true, reviewRunner: true },
    account: options?.account === undefined ? GOOD_ACCOUNT : options.account,
    ...(options?.quotaHeldUntil !== undefined ? { quotaHeldUntil: options.quotaHeldUntil } : {}),
    launchpadOptions: {
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
      models,
    },
  } as BackendSummary;
}

function makeSetup(overrides?: {
  reviewModel?: string;
  reviewEffort?: string;
  reviewAccountRef?: string;
  fallbackModel?: string;
  fallbackEffort?: string;
  fallbackAccountRef?: string;
  tracked?: boolean;
  planDigest?: string;
  attestedPlanDigest?: string;
}): PrivatePrReviewSetup {
  const planDigest = overrides?.planDigest ?? "dst-plan-1";
  const reviewModel = overrides && "reviewModel" in overrides ? overrides.reviewModel : "gpt-6.3-astra";
  const reviewEffort = overrides && "reviewEffort" in overrides ? overrides.reviewEffort : "high";
  const reviewAccountRef = overrides && "reviewAccountRef" in overrides ? overrides.reviewAccountRef : GOOD_ACCOUNT_REF;
  return {
    projectKey: PROJECT_KEY,
    tracked: overrides?.tracked ?? true,
    plan: { digest: planDigest, summaries: [], holds: [] },
    assignment: {
      workflowId: "pr-early",
      attestedPlanDigest: overrides && "attestedPlanDigest" in overrides ? overrides.attestedPlanDigest : planDigest,
    },
    automation: {
      mode: "observe",
      paused: false,
      excludedThreadRefs: [],
      repairAuthority: "ask",
      mergeAuthority: "observe",
      spendUsd: 20,
      turnMaxUsd: 5,
      models: {
        ...(reviewModel ? { review: reviewModel } : {}),
        ...(overrides?.fallbackModel ? { fallback: overrides.fallbackModel } : {}),
      },
      modelOptions: {
        ...(reviewModel
          ? {
              review: {
                ...(reviewAccountRef !== undefined ? { accountRef: reviewAccountRef } : {}),
                ...(reviewEffort !== undefined ? { reasoningEffort: reviewEffort } : {}),
              },
            }
          : {}),
        ...(overrides?.fallbackModel
          ? {
              fallback: {
                ...(overrides.fallbackAccountRef !== undefined
                  ? { accountRef: overrides.fallbackAccountRef }
                  : { accountRef: GOOD_ACCOUNT_REF }),
                ...(overrides.fallbackEffort !== undefined ? { reasoningEffort: overrides.fallbackEffort } : {}),
              },
            }
          : {}),
      },
    },
  };
}

type DstOp =
  | { kind: "start"; expectedHead?: (typeof HEADS)[number] }
  | { kind: "moveHead"; head: (typeof HEADS)[number] }
  | { kind: "setOwned"; owned: boolean }
  | { kind: "setLease"; held: boolean }
  | { kind: "toggleAstra"; available: boolean }
  | { kind: "settle"; outcome: "clear" | "findings" | "downgraded" | "missing_metadata" | "unauthorized_above_floor" | "failed" | "cancelled" }
  | { kind: "clockJump"; deltaMs: number }
  | { kind: "restart" };

describe("DST, MBT, and scaling audits for private contributor PR review", () => {
  it("preserves mutual exclusion, exact-head fencing, review floor, and coverage oracle under scheduled async interleavings (DST)", async () => {
    const opArb: fc.Arbitrary<DstOp> = fc.oneof(
      fc.record({
        kind: fc.constant("start" as const),
        expectedHead: fc.option(fc.constantFrom(...HEADS), { nil: undefined }),
      }),
      fc.record({ kind: fc.constant("moveHead" as const), head: fc.constantFrom(...HEADS) }),
      fc.record({ kind: fc.constant("setOwned" as const), owned: fc.boolean() }),
      fc.record({ kind: fc.constant("setLease" as const), held: fc.boolean() }),
      fc.record({ kind: fc.constant("toggleAstra" as const), available: fc.boolean() }),
      fc.record({
        kind: fc.constant("settle" as const),
        outcome: fc.constantFrom(
          "clear" as const,
          "findings" as const,
          "downgraded" as const,
          "missing_metadata" as const,
          "unauthorized_above_floor" as const,
          "failed" as const,
          "cancelled" as const,
        ),
      }),
      fc.record({ kind: fc.constant("clockJump" as const), deltaMs: fc.integer({ min: -5000, max: 5000 }) }),
      fc.constant({ kind: "restart" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.boolean(),
        fc.array(opArb, { minLength: 4, maxLength: 18, size: "max" }),
        async (scheduler, hasAuthorizedFallback, loseStartReplyOnce, ops) => {
          const clock = createSimulatedClock(1_700_000_000_000);
          try {
            const store = new InMemoryPrivatePrReviewStore();
            let runtimeGen = 1;
            let currentHead: (typeof HEADS)[number] = HEADS[0];
            let leaseHeld = true;
            let hasOwningThread = false;
            let astraAvailable = true;
            let lostReplyRemaining = loseStartReplyOnce ? 1 : 0;
            let turnSeq = 0;

            const activeTurns = new Map<string, {
              pin: PinnedPrivatePrReview;
              reviewerThreadId: string;
              turnId: string;
            }>();
            const startedTurns: Array<{
              id: string;
              headOid: string;
              model: string;
              effort: string;
              concurrentActiveAtStart: number;
              floorOk: boolean;
              ownedSeenLast: boolean;
              leaseAtStart: boolean;
              headSeenLast: string;
            }> = [];
            let lastObservedOwned = false;
            let lastObservedHead: string = HEADS[0];

            const makeService = () => {
              const myGen = runtimeGen;
              const runtimeId = `dst-runtime-${myGen}`;
              return new FactoryPrivatePrReview({
                leaseHeld: () => leaseHeld && myGen === runtimeGen,
                resolveProjectPath: scheduler.scheduleFunction(async () => PROJECT_PATH),
                originMatches: scheduler.scheduleFunction(async () => true),
                hasOwningThread: scheduler.scheduleFunction(async () => {
                  lastObservedOwned = hasOwningThread;
                  return hasOwningThread;
                }),
                readLivePrSnapshot: scheduler.scheduleFunction(async (): Promise<GithubPrLiveSnapshot> => {
                  lastObservedHead = currentHead;
                  return {
                    title: "DST fork PR",
                    lifecycle: "open",
                    draft: false,
                    isCrossRepository: true,
                    firstParty: false,
                    headOid: currentHead,
                    baseOid: BASE_OID,
                    checksPassedAtHead: true,
                    mergeableState: "clean",
                    humanApprovals: [],
                    reviewComments: [],
                    changedFiles: ["contrib.ts"],
                  };
                }),
                selectReviewModel: scheduler.scheduleFunction(async ({ projectKey }) =>
                  selectPrivatePrReviewTarget({
                    projectKey,
                    setup: makeSetup({
                      reviewModel: "gpt-6.3-astra",
                      reviewEffort: "high",
                      ...(hasAuthorizedFallback ? { fallbackModel: "gpt-6.2-sol", fallbackEffort: undefined } : {}),
                    }),
                    owner: {
                      listBackends: async () => ({
                        backends: [makeBackend({ hasAstra: astraAvailable, hasSol: true })],
                        fetchedAt: clock.now(),
                      }),
                      factoryClaudeAccount: () => undefined,
                      factoryReviewerSupported: (kind) => kind === "codex",
                      codexThreadProvider: () => undefined,
                      factoryUsageWindows: () => [],
                    },
                    readRules: () => [],
                    clock: clock.now,
                  }),
                ),
                prepareRevision: scheduler.scheduleFunction(async ({ headOid, baseOid }) => ({
                  repositoryPath: PROJECT_PATH,
                  remote: "origin",
                  headOid,
                  baseOid,
                  mergeBaseOid: BASE_OID,
                })),
                verifyMergeBase: scheduler.scheduleFunction(async () => BASE_OID),
                startReview: async (pin) => {
                  await pin.beforeTurn();
                  // Record all dispatch observations FIRST without throwing inside
                  // production's catch boundary; assert invariants outside start().
                  const floorResult = validatePrivatePrReviewModelFloor({
                    backend: "codex",
                    model: pin.model,
                    reasoningEffort: pin.reasoningEffort,
                  });
                  startedTurns.push({
                    id: pin.id,
                    headOid: pin.context.headCommit,
                    model: pin.model,
                    effort: pin.reasoningEffort,
                    concurrentActiveAtStart: activeTurns.size,
                    floorOk: floorResult.ok,
                    ownedSeenLast: lastObservedOwned,
                    leaseAtStart: leaseHeld,
                    headSeenLast: lastObservedHead,
                  });
                  if (lostReplyRemaining > 0) {
                    lostReplyRemaining -= 1;
                    throw new Error("Simulated lost provider start acknowledgement");
                  }
                  const reviewerThreadId = `dst-reviewer-${++turnSeq}`;
                  const turnId = `dst-turn-${turnSeq}`;
                  activeTurns.set(pin.id, { pin, reviewerThreadId, turnId });
                  pin.onStarted(reviewerThreadId, turnId, {
                    actualBackend: "codex",
                    actualModel: pin.model,
                    actualEffort: pin.reasoningEffort,
                  });
                  return { reviewThreadId: reviewerThreadId, turnId };
                },
                store,
                runtimeId,
                now: clock.now,
              });
            };

            let service = makeService();
            let pendingPromises = 0;

            const settleActive = (outcome: Extract<DstOp, { kind: "settle" }>["outcome"]) => {
              const first = activeTurns.values().next().value;
              if (!first) return;
              activeTurns.delete(first.pin.id);
              const actualModel = outcome === "downgraded"
                ? "gpt-6.1-terra"
                : outcome === "missing_metadata"
                  ? undefined
                  : outcome === "unauthorized_above_floor"
                    ? (first.pin.model === "gpt-6.3-astra" ? "gpt-6.2-sol" : "gpt-6.3-astra")
                    : first.pin.model;
              const actualEffort = outcome === "downgraded"
                ? "low"
                : outcome === "missing_metadata"
                  ? undefined
                  : first.pin.reasoningEffort;
              const evaluation = evaluatePrivatePrReviewTerminal({
                method: outcome === "failed" ? "turn/failed" : outcome === "cancelled" ? "turn/cancelled" : "turn/completed",
                rawOutput: outcome === "findings"
                  ? JSON.stringify({
                      findings: [{
                        title: "DST finding",
                        body: "Detail",
                        confidence_score: 0.9,
                        priority: 1,
                        code_location: { absolute_file_path: "/dst/contrib.ts", line_range: { start: 1, end: 1 } },
                      }],
                      overall_correctness: "patch is incorrect",
                      overall_explanation: "Found an issue.",
                    })
                  : JSON.stringify({
                      findings: [],
                      overall_correctness: "patch is correct",
                      overall_explanation: "Clean DST review.",
                    }),
                requestedBackend: "codex",
                requestedModel: first.pin.model,
                requestedEffort: first.pin.reasoningEffort,
                actualBackend: "codex",
                ...(actualModel ? { actualModel } : {}),
                ...(actualEffort ? { actualEffort } : {}),
              });
              const base = {
                reviewerThreadId: first.reviewerThreadId,
                turnId: first.turnId,
                actualBackend: "codex" as const,
                ...(actualModel ? { actualModel } : {}),
                ...(actualEffort ? { actualEffort } : {}),
              };
              if (evaluation.result === "clear") {
                first.pin.onSettled({ ...base, result: "clear", findingCount: 0 });
              } else if (evaluation.result === "findings") {
                first.pin.onSettled({ ...base, result: "findings", findingCount: evaluation.findingCount });
              } else {
                first.pin.onSettled({ ...base, result: evaluation.result, reason: evaluation.reason });
              }
            };

            const launchStart = (expectedHead?: (typeof HEADS)[number]) => {
              pendingPromises += 1;
              void service.start({
                projectKey: PROJECT_KEY,
                repository: REPO,
                prNumber: PR_NUMBER,
                ...(expectedHead ? { expectedHeadSha: expectedHead } : {}),
              }).catch(() => undefined).finally(() => {
                pendingPromises -= 1;
              });
            };

            for (const op of ops) {
              if (op.kind === "start") {
                launchStart(op.expectedHead);
              } else if (op.kind === "moveHead") {
                currentHead = op.head;
              } else if (op.kind === "setOwned") {
                hasOwningThread = op.owned;
              } else if (op.kind === "setLease") {
                leaseHeld = op.held;
              } else if (op.kind === "toggleAstra") {
                astraAvailable = op.available;
              } else if (op.kind === "settle") {
                settleActive(op.outcome);
              } else if (op.kind === "clockJump") {
                clock.jump(op.deltaMs);
              } else if (op.kind === "restart") {
                runtimeGen += 1;
                activeTurns.clear();
                service = makeService();
              }
              if (scheduler.count() > 0) {
                await scheduler.waitOne();
                await Promise.resolve();
                await Promise.resolve();
              }
            }

            await drainSchedulerUntil(scheduler, () => pendingPromises === 0 && scheduler.count() === 0);

            // Invariant 1: at most 1 active row in store per PR at all times.
            const activeRows = store.all().filter((row) => row.result === undefined);
            expect(activeRows.length).toBeLessThanOrEqual(1);

            // Invariant 2: every started provider turn satisfied mutual exclusion,
            // floor/authorization, exact-head snapshot, ownership, and synchronous lease checks.
            for (const started of startedTurns) {
              expect(started.concurrentActiveAtStart).toBe(0);
              expect(started.floorOk).toBe(true);
              if (!hasAuthorizedFallback) {
                expect(started.model).toBe("gpt-6.3-astra");
              }
              expect(started.ownedSeenLast).toBe(false);
              expect(started.leaseAtStart).toBe(true);
              expect(started.headOid).toBe(started.headSeenLast);
            }

            // Invariant 3: coverage oracle matches valid records strictly.
            const allRecords = store.listForPr(REPO, PR_NUMBER);
            const cov = evaluatePrivatePrReviewCoverage(allRecords, currentHead);
            const exactValid = allRecords.filter(
              (r) => r.headOid === currentHead && (r.result === "clear" || r.result === "findings"),
            );
            const newestExact = exactValid.sort((a, b) =>
              b.updatedAt - a.updatedAt
              || (a.result === "findings" && b.result !== "findings" ? -1
                : b.result === "findings" && a.result !== "findings" ? 1 : 0)
              || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
            )[0];
            expect(cov.coversExactHead).toBe(newestExact?.result === "clear");
          } finally {
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  it("refuses dispatch when an owning thread attaches during beforeTurn Git/model rechecks (DST counterexample)", async () => {
    const store = new InMemoryPrivatePrReviewStore();
    let owned = false;
    let startedTurns = 0;
    const service = new FactoryPrivatePrReview({
      leaseHeld: () => true,
      resolveProjectPath: async () => PROJECT_PATH,
      originMatches: async () => true,
      hasOwningThread: async () => owned,
      readLivePrSnapshot: async () => ({
        title: "Ownership race PR",
        lifecycle: "open",
        draft: false,
        isCrossRepository: true,
        firstParty: false,
        headOid: HEADS[0],
        baseOid: BASE_OID,
        checksPassedAtHead: true,
        mergeableState: "clean",
        humanApprovals: [],
        reviewComments: [],
        changedFiles: ["contrib.ts"],
      }),
      selectReviewModel: async ({ projectKey }) => selectPrivatePrReviewTarget({
        projectKey,
        setup: makeSetup(),
        owner: {
          listBackends: async () => ({ backends: [makeBackend()], fetchedAt: Date.now() }),
          factoryClaudeAccount: () => undefined,
          factoryReviewerSupported: (kind) => kind === "codex",
          codexThreadProvider: () => undefined,
          factoryUsageWindows: () => [],
        },
        readRules: () => [],
      }),
      prepareRevision: async ({ headOid, baseOid }) => ({
        repositoryPath: PROJECT_PATH,
        remote: "origin",
        headOid,
        baseOid,
        mergeBaseOid: BASE_OID,
      }),
      // Ownership attaches mid-beforeTurn while verifyMergeBase is awaiting.
      verifyMergeBase: async () => {
        owned = true;
        return BASE_OID;
      },
      startReview: async (pin) => {
        await pin.beforeTurn();
        startedTurns += 1;
        return { reviewThreadId: "r-1", turnId: "t-1" };
      },
      store,
      runtimeId: "owner-1",
    });

    await expect(service.start({
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: HEADS[0],
    })).rejects.toThrow("gained an owning thread");
    expect(startedTurns).toBe(0);
    expect(store.listForPr(REPO, PR_NUMBER)[0]?.result).toBe("refused");
  });

  it("classifies same-runtime unconfirmed post-beforeTurn start failure as uncertain, never already_running", async () => {
    const store = new InMemoryPrivatePrReviewStore();
    const service = new FactoryPrivatePrReview({
      leaseHeld: () => true,
      resolveProjectPath: async () => PROJECT_PATH,
      originMatches: async () => true,
      hasOwningThread: () => false,
      readLivePrSnapshot: async () => ({
        title: "Uncertain reply PR",
        lifecycle: "open",
        draft: false,
        isCrossRepository: true,
        firstParty: false,
        headOid: HEADS[0],
        baseOid: BASE_OID,
        checksPassedAtHead: true,
        mergeableState: "clean",
        humanApprovals: [],
        reviewComments: [],
        changedFiles: ["contrib.ts"],
      }),
      selectReviewModel: async ({ projectKey }) => selectPrivatePrReviewTarget({
        projectKey,
        setup: makeSetup(),
        owner: {
          listBackends: async () => ({ backends: [makeBackend()], fetchedAt: Date.now() }),
          factoryClaudeAccount: () => undefined,
          factoryReviewerSupported: (kind) => kind === "codex",
          codexThreadProvider: () => undefined,
          factoryUsageWindows: () => [],
        },
        readRules: () => [],
      }),
      prepareRevision: async ({ headOid, baseOid }) => ({
        repositoryPath: PROJECT_PATH,
        remote: "origin",
        headOid,
        baseOid,
        mergeBaseOid: BASE_OID,
      }),
      verifyMergeBase: async () => BASE_OID,
      startReview: async (pin) => {
        await pin.beforeTurn();
        throw new Error("Lost provider start acknowledgement");
      },
      store,
      runtimeId: "same-runtime-1",
    });

    const first = await service.start({
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: HEADS[0],
    });
    expect(first.status).toBe("uncertain");

    // A retry in the SAME runtime must STILL report "uncertain" (not "already_running")
    // because no turnId was ever confirmed and no start is in-flight.
    const second = await service.start({
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: HEADS[0],
    });
    expect(second.status).toBe("uncertain");
  });

  it("breaks same-timestamp ties between clear and findings fail-closed toward findings", () => {
    const sharedTs = 1_700_000_000_000;
    const baseRecord: Omit<FactoryPrivatePrReviewRecord, "id" | "result" | "findingCount"> = {
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: PR_NUMBER,
      prUrl: `https://github.com/${REPO}/pull/${PR_NUMBER}`,
      headOid: HEADS[0],
      baseOid: BASE_OID,
      mergeBaseOid: BASE_OID,
      isFork: true,
      runtimeId: "owner-1",
      createdAt: sharedTs,
      updatedAt: sharedTs,
    };
    const clearRec: FactoryPrivatePrReviewRecord = {
      ...baseRecord,
      id: "aaa-clear",
      result: "clear",
      findingCount: 0,
    };
    const findingsRec: FactoryPrivatePrReviewRecord = {
      ...baseRecord,
      id: "zzz-findings",
      result: "findings",
      findingCount: 1,
    };
    // Regardless of input order, same-timestamp tie fails closed to findings.
    for (const order of [[clearRec, findingsRec], [findingsRec, clearRec]]) {
      const result = evaluatePrivatePrReviewCoverage(order, HEADS[0]);
      expect(result.coversExactHead).toBe(false);
      expect(result.openFindings).toBe(1);
    }
  });

  it("satisfies model selection authorization and floor oracle across generated project setups and rule groups (MBT)", async () => {
    const modelArb = fc.constantFrom("gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-5.6-sol");
    const effortArb = fc.constantFrom("low", "medium", "high", "xhigh", undefined);

    await fc.assert(
      fc.asyncProperty(
        fc.record({
          hasAstra: fc.boolean(),
          hasSol: fc.boolean(),
          accountMatches: fc.boolean(),
          reviewModel: fc.option(modelArb, { nil: undefined }),
          reviewEffort: effortArb,
          fallbackModel: fc.option(modelArb, { nil: undefined }),
          fallbackEffort: effortArb,
          ruleMembers: fc.array(
            fc.record({
              model: modelArb,
              effort: effortArb,
            }),
            { maxLength: 4 },
          ),
        }),
        async (spec) => {
          const now = 1_700_000_000_000;
          const setup = makeSetup({
            reviewModel: spec.reviewModel,
            reviewEffort: spec.reviewEffort,
            reviewAccountRef: GOOD_ACCOUNT_REF,
            fallbackModel: spec.fallbackModel,
            fallbackEffort: spec.fallbackEffort,
            fallbackAccountRef: GOOD_ACCOUNT_REF,
          });
          const rules: StoredTurnRoutingRule[] = spec.ruleMembers.length > 0
            ? [{
                id: "mbt-rule",
                version: 1,
                priority: 50,
                enabled: true,
                factory: { startsAt: now - 10_000, expiresAt: now + 10_000 },
                match: { projectKey: PROJECT_KEY, role: "review", stepKind: "review" },
                set: {},
                group: spec.ruleMembers.map((member) => ({
                  backend: "codex" as const,
                  model: member.model,
                  ...(member.effort ? { reasoningEffort: member.effort } : {}),
                })),
              }]
            : [];

          let listBackendsCalls = 0;
          const owner: CodingOwner = {
            listBackends: async () => {
              listBackendsCalls += 1;
              return {
                backends: [
                  makeBackend({
                    hasAstra: spec.hasAstra,
                    hasSol: spec.hasSol,
                    account: spec.accountMatches ? GOOD_ACCOUNT : OTHER_ACCOUNT,
                  }),
                ],
                fetchedAt: now,
              };
            },
            factoryClaudeAccount: () => undefined,
            factoryReviewerSupported: (kind) => kind === "codex",
            codexThreadProvider: () => undefined,
            factoryUsageWindows: () => [],
          };

          const result = await selectPrivatePrReviewTarget({
            projectKey: PROJECT_KEY,
            setup,
            owner,
            readRules: () => rules,
            clock: () => now,
          });

          // Scaling invariant: at most 1 catalog read regardless of rule/member count.
          expect(listBackendsCalls).toBeLessThanOrEqual(spec.reviewModel ? 1 : 0);

          if (result.ok) {
            // 1. Selected target MUST satisfy the review floor (never low; Codex >= gpt-6.2-sol high).
            expect(validatePrivatePrReviewModelFloor({
              backend: result.target.backend,
              model: result.target.model,
              reasoningEffort: result.target.reasoningEffort,
            })).toEqual({ ok: true });
            // 2. Selected target MUST be authorized in project's review or fallback slot (no silent Sol substitution).
            const authorizedSlotModel = result.target.slot === "review" ? spec.reviewModel : spec.fallbackModel;
            expect(result.target.model).toBe(authorizedSlotModel);
            // 3. Verified account binding MUST match.
            expect(spec.accountMatches).toBe(true);
            expect(result.target.accountRef).toBe(GOOD_ACCOUNT_REF);
            // 4. Evidence records requested model/effort & non-empty reason.
            expect(result.evidence.role).toBe("review");
            expect(result.evidence.requestedModel).toBe(result.target.model);
            expect(result.evidence.requestedEffort).toBe(result.target.reasoningEffort);
            expect(result.evidence.selectionReason.length).toBeGreaterThan(0);
          } else {
            expect(result.reason.length).toBeGreaterThan(0);
            expect(result.evidence.selectionSource).toBe("held");
          }
        },
      ),
      { numRuns: dstRunCount(50) },
    );
  });

  it("keeps catalog reads, board private-review lookups, and isolated Git calls O(1) across growing rules, PRs, and refs (Scaling)", async () => {
    const now = 1_700_000_000_000;

    // 1. Selection scales O(1) in listBackends calls across n = 10, 20, 40 routing rules.
    for (const ruleCount of [10, 20, 40]) {
      let listBackendsCalls = 0;
      const rules: StoredTurnRoutingRule[] = Array.from({ length: ruleCount }, (_, i) => ({
        id: `rule-${i}`,
        version: 1,
        priority: 100 - i,
        enabled: true,
        factory: { startsAt: now - 10_000, expiresAt: now + 10_000 },
        match: { projectKey: PROJECT_KEY, role: "review", stepKind: "review" },
        set: {},
        group: [
          { backend: "codex" as const, model: "gpt-6.1-terra", reasoningEffort: "low" },
          { backend: "codex" as const, model: "gpt-6.3-astra", reasoningEffort: "high" },
        ],
      }));
      const result = await selectPrivatePrReviewTarget({
        projectKey: PROJECT_KEY,
        setup: makeSetup(),
        owner: {
          listBackends: async () => {
            listBackendsCalls += 1;
            return { backends: [makeBackend()], fetchedAt: now };
          },
          factoryClaudeAccount: () => undefined,
          factoryReviewerSupported: () => true,
          codexThreadProvider: () => undefined,
          factoryUsageWindows: () => [],
        },
        readRules: () => rules,
        clock: () => now,
      });
      expect(result.ok).toBe(true);
      expect(listBackendsCalls).toBe(1);
    }

    // 2. Production board batching cache (createBatchedPrivatePrReviewReader) executes
    //    exactly 1 scoped listForPrs query across n = 25, 50, 100 PRs.
    for (const prCount of [25, 50, 100]) {
      let repoQueryCount = 0;
      const pullRequests = Array.from({ length: prCount }, (_, idx) => ({
        number: idx + 1,
        headOid: HEADS[idx % HEADS.length]!,
        baseOid: BASE_OID,
      }));
      const instrumentedStore = {
        listForPrs: (_repository: string, prNumbers: readonly number[]) => {
          repoQueryCount += 1;
          expect(prNumbers).toHaveLength(prCount);
          return new Map([[1, [{
            id: "settled-1",
            projectKey: PROJECT_KEY,
            repository: REPO,
            prNumber: 1,
            prUrl: `https://github.com/${REPO}/pull/1`,
            headOid: HEADS[0],
            baseOid: BASE_OID,
            mergeBaseOid: BASE_OID,
            isFork: true,
            runtimeId: "owner-1",
            result: "clear" as FactoryPrivatePrReviewResult,
            findingCount: 0,
            createdAt: now,
            updatedAt: now,
          }]]]);
        },
      };
      const readPrivatePrReviews = createBatchedPrivatePrReviewReader(
        () => instrumentedStore,
        pullRequests.map((pr) => pr.number),
      );
      const states = await collectFactoryLocalPrStates(
        { host: "github.com", owner: "northwind-labs", name: "fixture" },
        pullRequests,
        now,
        {
          linkedThreadKeys: () => undefined,
          readOverlays: async () => ({}),
          isArchived: () => false,
          hasActiveTurn: () => false,
          liveReviews: () => [],
          iterateThreadReviews: () => [],
          readPrivatePrReviews,
        },
      );
      expect(repoQueryCount).toBe(1);
      expect(states.get(1)?.managedReview).toBe("settled");
      expect(states.size).toBe(1);
    }

    // 3. prepareExactPrivatePrRevision runs a constant bounded number of Git subprocesses (<= 11).
    let gitCalls = 0;
    const fakeGit: PrivatePrReviewGitRunner = async (_cwd, args) => {
      gitCalls += 1;
      const cmd = args.filter((a) => a !== "-c" && a !== "core.hooksPath=/dev/null");
      if (cmd[0] === "remote" && cmd[1] === "get-url") {
        return { stdout: `https://github.com/${REPO}.git\n` };
      }
      if (cmd[0] === "remote") return { stdout: "origin\n" };
      if (cmd[0] === "rev-parse") {
        const ref = cmd.at(-1) ?? "";
        if (ref.startsWith(BASE_OID)) return { stdout: `${BASE_OID}\n` };
        return { stdout: `${HEADS[0]}\n` };
      }
      if (cmd[0] === "merge-base") return { stdout: `${BASE_OID}\n` };
      return { stdout: "" };
    };
    const prepared = await prepareExactPrivatePrRevision({
      projectPath: PROJECT_PATH,
      repository: REPO,
      prNumber: PR_NUMBER,
      headOid: HEADS[0],
      baseOid: BASE_OID,
      runGit: fakeGit,
    });
    expect(prepared.mergeBaseOid).toBe(BASE_OID);
    expect(gitCalls).toBeLessThanOrEqual(11);
  });
});
