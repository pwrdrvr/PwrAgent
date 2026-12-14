import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  AppServerNotification,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import {
  createDesktopBackendRegistry,
  registryModules,
} from "../app-server/backend-registry-wiring";
import { foldLiveThreadRequestUsage } from "../app-server/thread-usage-math";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import {
  createDeferred,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

type TokenBreakdown = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
};

function makeBreakdown(input: number, cached: number, output: number, reasoning = 0): TokenBreakdown {
  const safeCached = Math.min(cached, input);
  return {
    inputTokens: input,
    cachedInputTokens: safeCached,
    outputTokens: output,
    reasoningOutputTokens: reasoning,
    totalTokens: input + output,
  };
}

function addBreakdowns(a: TokenBreakdown, b: TokenBreakdown): TokenBreakdown {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

function totalTokensOf(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const total = (usage as { totalTokens?: unknown }).totalTokens;
  return typeof total === "number" ? total : undefined;
}

function makeUsageLine(params: {
  threadId: string;
  turnId: string;
  turnTokens: TokenBreakdown;
  cumulativeTokens: TokenBreakdown;
  lastObservedAt: number;
  model?: string;
}): ThreadUsageLineRecord {
  const uncachedInputTokens = Math.max(0, params.turnTokens.inputTokens - params.turnTokens.cachedInputTokens);
  return {
    backend: "codex",
    cachedInputCostMicros: 0,
    cachedInputTokens: params.turnTokens.cachedInputTokens,
    cacheWriteInputCostMicros: 0,
    cacheWriteInputTokens: 0,
    cumulativeCachedInputTokens: params.cumulativeTokens.cachedInputTokens,
    cumulativeInputTokens: params.cumulativeTokens.inputTokens,
    cumulativeOutputTokens: params.cumulativeTokens.outputTokens,
    cumulativeReasoningOutputTokens: params.cumulativeTokens.reasoningOutputTokens,
    cumulativeTotalTokens: params.cumulativeTokens.totalTokens,
    currency: "USD",
    createdAt: params.lastObservedAt,
    inputTokens: params.turnTokens.inputTokens,
    model: params.model ?? "gpt-5.4",
    outputCostMicros: 0,
    outputTokens: params.turnTokens.outputTokens,
    priceStatus: "priced",
    provider: "openai",
    reasoningOutputTokens: params.turnTokens.reasoningOutputTokens,
    scope: "turn",
    source: "live",
    status: "pending",
    threadId: params.threadId,
    totalCostMicros: 0,
    totalTokens: params.turnTokens.totalTokens,
    turnId: params.turnId,
    turnUsageAttributed: true,
    uncachedInputCostMicros: 0,
    uncachedInputTokens,
    usageLineId: `codex:${params.threadId}:${params.turnId}:live-token-usage`,
    usageTurnId: params.turnId,
  };
}

async function createCodexTestHarness(options?: {
  threads?: AppServerThreadSummary[];
  nativeSubAgentThreads?: AppServerThreadSummary[];
  startReviewResult?: { threadId: string; reviewThreadId: string; turnId: string };
  startReviewDelay?: Promise<unknown>;
}) {
  const db = openInMemoryStateDb();
  const overlayStore = new SqliteOverlayStore(db);
  const codexClient = new MockBackendClient({
    threads: options?.threads ?? [
      {
        id: "thread-parent",
        source: "codex",
        title: "Parent thread",
        titleSource: "explicit",
        linkedDirectories: [],
      },
    ],
    nativeSubAgentThreads: options?.nativeSubAgentThreads ?? [],
    startReviewResult: options?.startReviewResult,
    startReviewDelay: options?.startReviewDelay,
  });
  const registry = createDesktopBackendRegistry({
    codexClient: codexClient as never,
    overlayStore,
  });
  return {
    db,
    overlayStore,
    codexClient,
    registry,
    modules: registryModules(registry),
    cleanup: async () => {
      await registry.close();
      db.close();
    },
  };
}

describe("Codex usage accounting invariants", () => {
  describe("Invariant 1: multi-request turn usage conservation and monotonicity", () => {
    it("counterexample (01a26d03-e): restart/cold-memory upsert with only final request must not overwrite prior requests", async () => {
      const db = openInMemoryStateDb();
      const overlayStore = new SqliteOverlayStore(db);
      try {
        const baseline = makeBreakdown(2_000_000, 1_500_000, 50_000, 10_000);
        const priorRequests = makeBreakdown(12_000_000, 10_500_000, 216_089, 40_000);
        const finalRequest = makeBreakdown(180_000, 150_000, 4_797, 1_000);
        const fullTurn = addBreakdowns(priorRequests, finalRequest);
        expect(fullTurn.totalTokens).toBe(12_400_886);
        expect(finalRequest.totalTokens).toBe(184_797);

        const cumAfterPrior = addBreakdowns(baseline, priorRequests);
        const cumAfterFinal = addBreakdowns(baseline, fullTurn);

        await overlayStore.upsertThreadUsageLines({
          lines: [
            makeUsageLine({
              threadId: "thread-vm-1",
              turnId: "01a26d03-e000-0000-0000-000000000001",
              turnTokens: priorRequests,
              cumulativeTokens: cumAfterPrior,
              lastObservedAt: 1_760_000_001_000,
            }),
          ],
        });

        // After restart / cold in-memory baseline, the final request arrives with
        // turnTokens = finalRequest (184,797) and cumulative = baseline + fullTurn.
        await overlayStore.upsertThreadUsageLines({
          lines: [
            makeUsageLine({
              threadId: "thread-vm-1",
              turnId: "01a26d03-e000-0000-0000-000000000001",
              turnTokens: finalRequest,
              cumulativeTokens: cumAfterFinal,
              lastObservedAt: 1_760_000_002_000,
            }),
          ],
        });

        const { lines: stored } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "thread-vm-1",
        });
        expect(stored).toHaveLength(1);
        expect(stored[0]?.totalTokens).toBe(12_400_886);
        expect(stored[0]?.inputTokens).toBe(fullTurn.inputTokens);
        expect(stored[0]?.cachedInputTokens).toBe(fullTurn.cachedInputTokens);
        expect(stored[0]?.outputTokens).toBe(fullTurn.outputTokens);
        expect(stored[0]?.cumulativeTotalTokens).toBe(cumAfterFinal.totalTokens);
      } finally {
        db.close();
      }
    });

    it("property: SQLite upsert conserves all requests across arbitrary cold-baseline restarts and stale re-emissions", async () => {
      const arbReq = fc.record({
        input: fc.integer({ min: 1_000, max: 500_000 }),
        cachedRatio: fc.integer({ min: 0, max: 90 }),
        output: fc.integer({ min: 100, max: 20_000 }),
      }).map(({ input, cachedRatio, output }) =>
        makeBreakdown(input, Math.floor((input * cachedRatio) / 100), output),
      );

      await fc.assert(
        fc.asyncProperty(
          arbReq,
          fc.array(arbReq, { minLength: 2, maxLength: 5 }),
          fc.boolean(),
          async (baseline, requests, includeStaleTail) => {
            const db = openInMemoryStateDb();
            const overlayStore = new SqliteOverlayStore(db);
            try {
              const splitIdx = Math.max(1, requests.length - 1);
              let turnSoFar = makeBreakdown(0, 0, 0);
              for (let i = 0; i < splitIdx; i += 1) {
                turnSoFar = addBreakdowns(turnSoFar, requests[i]!);
              }
              const finalReq = requests[requests.length - 1]!;
              const expectedFullTurn = addBreakdowns(turnSoFar, finalReq);
              const cumBefore = addBreakdowns(baseline, turnSoFar);
              const cumAfter = addBreakdowns(baseline, expectedFullTurn);

              await overlayStore.upsertThreadUsageLines({
                lines: [
                  makeUsageLine({
                    threadId: "thread-prop",
                    turnId: "turn-prop",
                    turnTokens: turnSoFar,
                    cumulativeTokens: cumBefore,
                    lastObservedAt: 1_760_000_001_000,
                  }),
                ],
              });

              // Cold-baseline upsert reporting only the final request delta.
              await overlayStore.upsertThreadUsageLines({
                lines: [
                  makeUsageLine({
                    threadId: "thread-prop",
                    turnId: "turn-prop",
                    turnTokens: finalReq,
                    cumulativeTokens: cumAfter,
                    lastObservedAt: 1_760_000_002_000,
                  }),
                ],
              });

              if (includeStaleTail) {
                // Re-emission at same cumulative with smaller final-only turnTokens.
                await overlayStore.upsertThreadUsageLines({
                  lines: [
                    makeUsageLine({
                      threadId: "thread-prop",
                      turnId: "turn-prop",
                      turnTokens: finalReq,
                      cumulativeTokens: cumAfter,
                      lastObservedAt: 1_760_000_003_000,
                    }),
                  ],
                });
              }

              const { lines: stored } = await overlayStore.readThreadPricing({
                backend: "codex",
                threadId: "thread-prop",
              });
              expect(stored).toHaveLength(1);
              expect(stored[0]?.totalTokens).toBe(expectedFullTurn.totalTokens);
              expect(stored[0]?.inputTokens).toBe(expectedFullTurn.inputTokens);
              expect(stored[0]?.outputTokens).toBe(expectedFullTurn.outputTokens);
            } finally {
              db.close();
            }
          },
        ),
        { numRuns: 5 },
      );
    });

    it("property: in-memory deriveLiveThreadTokenUsage never clamps to 0 or sticks after a mid-turn cumulative counter reset", async () => {
      const arbStep = fc.record({
        input: fc.integer({ min: 500, max: 50_000 }),
        output: fc.integer({ min: 50, max: 5_000 }),
      }).map(({ input, output }) => makeBreakdown(input, Math.floor(input * 0.5), output));

      await fc.assert(
        fc.asyncProperty(
          arbStep,
          arbStep,
          arbStep,
          arbStep,
          async (turn1Req, turn2PreReset, turn2PostReset, turn3Req) => {
            const harness = await createCodexTestHarness();
            try {
              const { threadUsageLedger } = harness.modules;
              let seq = 0;

              // Turn 1
              const d1 = threadUsageLedger.deriveLiveThreadTokenUsage({
                backend: "codex",
                threadId: "thread-reset",
                turnId: "turn-1",
                observationSequence: ++seq,
                tokenUsage: { total: turn1Req, last: turn1Req },
              });
              expect(totalTokensOf(d1?.turnTokenUsage)).toBe(turn1Req.totalTokens);

              // Turn 2 request 1 (normal cumulative growth)
              const cum2a = addBreakdowns(turn1Req, turn2PreReset);
              const d2a = threadUsageLedger.deriveLiveThreadTokenUsage({
                backend: "codex",
                threadId: "thread-reset",
                turnId: "turn-2",
                observationSequence: ++seq,
                tokenUsage: { total: cum2a, last: turn2PreReset },
              });
              expect(totalTokensOf(d2a?.turnTokenUsage)).toBe(turn2PreReset.totalTokens);

              // Turn 2 request 2 AFTER cumulative counter resets to 0 on restart/compaction
              const d2b = threadUsageLedger.deriveLiveThreadTokenUsage({
                backend: "codex",
                threadId: "thread-reset",
                turnId: "turn-2",
                observationSequence: ++seq,
                tokenUsage: { total: turn2PostReset, last: turn2PostReset },
              });
              const expectedTurn2 = addBreakdowns(turn2PreReset, turn2PostReset);
              expect(totalTokensOf(d2b?.turnTokenUsage)).toBe(expectedTurn2.totalTokens);

              // Turn 3 after reset: must NOT be stuck at old high watermark!
              const cum3 = addBreakdowns(turn2PostReset, turn3Req);
              const d3 = threadUsageLedger.deriveLiveThreadTokenUsage({
                backend: "codex",
                threadId: "thread-reset",
                turnId: "turn-3",
                observationSequence: ++seq,
                tokenUsage: { total: cum3, last: turn3Req },
              });
              expect(totalTokensOf(d3?.turnTokenUsage)).toBe(turn3Req.totalTokens);
            } finally {
              await harness.cleanup();
            }
          },
        ),
        { numRuns: 5 },
      );
    });
  });

  describe("Invariant 2: review sub-agent usage persistence", () => {
    it("persists native inline Codex review usage under inner turn ID and prevents parent double-counting", async () => {
      const harness = await createCodexTestHarness({
        startReviewResult: {
          threadId: "thread-parent",
          reviewThreadId: "thread-parent",
          turnId: "outer-review-turn-1",
        },
      });
      try {
        const { codexClient, overlayStore, registry } = harness;

        // Turn 1 on parent thread: 100k tokens
        const t1 = makeBreakdown(95_000, 50_000, 5_000);
        await codexClient.emit({
          method: "turn/started",
          params: { threadId: "thread-parent", turn: { id: "parent-turn-1" } },
        });
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-parent",
            turnId: "parent-turn-1",
            model: "gpt-5.4",
            tokenUsage: { total: t1, last: t1 },
          },
        });
        await codexClient.emit({
          method: "turn/completed",
          params: { threadId: "thread-parent", turnId: "parent-turn-1", turn: { id: "parent-turn-1", status: "completed", output: [] } },
        });

        // Start native inline Codex review: returns outer-review-turn-1 while Codex emits inner-review-turn-1
        await registry.startReview({
          backend: "codex",
          threadId: "thread-parent",
          target: { type: "uncommittedChanges" },
          delivery: "inline",
        });

        await codexClient.emit({
          method: "turn/started",
          params: { threadId: "thread-parent", turn: { id: "inner-review-turn-1" } },
        });
        const reviewReq = makeBreakdown(400_000, 250_000, 12_000);
        const cumAfterReview = addBreakdowns(t1, reviewReq);
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-parent",
            turnId: "inner-review-turn-1",
            model: "gpt-5.4",
            tokenUsage: { total: cumAfterReview, last: reviewReq },
          },
        });
        await codexClient.emit({
          method: "turn/completed",
          params: { threadId: "thread-parent", turnId: "inner-review-turn-1", turn: { id: "inner-review-turn-1", status: "completed", output: [] } },
        });

        // Next parent turn after inline review: 50k tokens (must NOT absorb review's 412k tokens!)
        const t2 = makeBreakdown(48_000, 30_000, 2_000);
        const cumAfterT2 = addBreakdowns(cumAfterReview, t2);
        await codexClient.emit({
          method: "turn/started",
          params: { threadId: "thread-parent", turn: { id: "parent-turn-2" } },
        });
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-parent",
            turnId: "parent-turn-2",
            model: "gpt-5.4",
            tokenUsage: { total: cumAfterT2, last: t2 },
          },
        });
        await codexClient.emit({
          method: "turn/completed",
          params: { threadId: "thread-parent", turnId: "parent-turn-2", turn: { id: "parent-turn-2", status: "completed", output: [] } },
        });

        const { lines } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "thread-parent",
        });
        const reviewLine = lines.find((line) => line.sourceItemId === "review:outer-review-turn-1");
        const turn1Line = lines.find((line) => line.turnId === "parent-turn-1" && line.scope === "turn");
        const turn2Line = lines.find((line) => line.turnId === "parent-turn-2" && line.scope === "turn");

        expect(reviewLine).toBeDefined();
        expect(reviewLine?.totalTokens).toBe(reviewReq.totalTokens);
        expect(turn1Line?.totalTokens).toBe(t1.totalTokens);
        expect(turn2Line?.totalTokens).toBe(t2.totalTokens);
        // Exact conservation: T1 + Review + T2 === cumulative
        expect(
          (turn1Line?.totalTokens ?? 0)
          + (reviewLine?.totalTokens ?? 0)
          + (turn2Line?.totalTokens ?? 0),
        ).toBe(cumAfterT2.totalTokens);
      } finally {
        await harness.cleanup();
      }
    });

    it("persists detached review usage arriving before review/start resolves (early usage + early terminal)", async () => {
      const startReviewDelay = createDeferred<void>();
      const harness = await createCodexTestHarness({
        startReviewDelay: startReviewDelay.promise,
        startReviewResult: {
          threadId: "thread-parent",
          reviewThreadId: "thread-review-detached",
          turnId: "review-turn-detached",
        },
      });
      try {
        const { codexClient, overlayStore, registry } = harness;

        const startPromise = registry.startReview({
          backend: "codex",
          threadId: "thread-parent",
          target: { type: "uncommittedChanges" },
          delivery: "detached",
        });

        // Allow startReview to reach startReviewDelay
        await Promise.resolve();
        await Promise.resolve();

        const reviewTokens = makeBreakdown(1_200_000, 800_000, 25_000);
        await codexClient.emit({
          method: "turn/started",
          params: { threadId: "thread-review-detached", turn: { id: "review-turn-detached" } },
        });
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-review-detached",
            turnId: "review-turn-detached",
            model: "gpt-5.4",
            tokenUsage: { total: reviewTokens, last: reviewTokens },
          },
        });
        await codexClient.emit({
          method: "turn/completed",
          params: {
            threadId: "thread-review-detached",
            turnId: "review-turn-detached",
            turn: { id: "review-turn-detached", status: "completed", output: [] },
          },
        });

        startReviewDelay.resolve();
        await startPromise;

        const { lines: parentLines } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "thread-parent",
        });
        const reviewLine = parentLines.find(
          (line) => line.sourceItemId === "review:review-turn-detached",
        );
        expect(reviewLine).toBeDefined();
        expect(reviewLine?.totalTokens).toBe(reviewTokens.totalTokens);
      } finally {
        await harness.cleanup();
      }
    });

    it("persists late post-terminal inner-turn-ID review usage even after active interrupt mapping clears", async () => {
      const harness = await createCodexTestHarness({
        startReviewResult: {
          threadId: "thread-parent",
          reviewThreadId: "thread-parent",
          turnId: "outer-late-review-turn",
        },
      });
      try {
        const { codexClient, overlayStore, registry } = harness;
        await registry.startReview({
          backend: "codex",
          threadId: "thread-parent",
          target: { type: "uncommittedChanges" },
          delivery: "inline",
        });

        await codexClient.emit({
          method: "turn/started",
          params: { threadId: "thread-parent", turn: { id: "inner-late-review-turn" } },
        });
        await codexClient.emit({
          method: "turn/completed",
          params: {
            threadId: "thread-parent",
            turnId: "inner-late-review-turn",
            turn: { id: "inner-late-review-turn", status: "completed", output: [] },
          },
        });

        // Late usage arrives AFTER turn/completed cleared active interrupt state.
        const lateReviewTokens = makeBreakdown(600_000, 420_000, 15_000);
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-parent",
            turnId: "inner-late-review-turn",
            model: "gpt-5.4",
            tokenUsage: { total: lateReviewTokens, last: lateReviewTokens },
          },
        });

        const { lines } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "thread-parent",
        });
        const reviewLine = lines.find(
          (line) => line.sourceItemId === "review:outer-late-review-turn",
        );
        expect(reviewLine).toBeDefined();
        expect(reviewLine?.totalTokens).toBe(lateReviewTokens.totalTokens);
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe("Invariant 3: pre-compaction request conservation", () => {
    it("does not poison baseline or drop pre-compaction tokens on empty-last post-compaction snapshot", async () => {
      const harness = await createCodexTestHarness();
      try {
        const { threadUsageLedger } = harness.modules;
        const preCompactTotal = makeBreakdown(240_000, 180_000, 7_000);
        const emptyLast = makeBreakdown(0, 0, 0);

        // Cold-baseline notification arriving with empty last (post-compaction recompute)
        const derived = threadUsageLedger.deriveLiveThreadTokenUsage({
          backend: "codex",
          threadId: "thread-compact-empty",
          turnId: "turn-pre-compact",
          observationSequence: 1,
          tokenUsage: { total: preCompactTotal, last: emptyLast },
        });
        expect(totalTokensOf(derived?.turnTokenUsage)).toBe(preCompactTotal.totalTokens);

        // Request usage fold also must not drop request count on empty-last cumulative advance
        const initialFold = foldLiveThreadRequestUsage({
          current: undefined,
          observedAt: 1_000,
          tokenUsage: {
            total: makeBreakdown(100_000, 70_000, 2_000),
            last: makeBreakdown(100_000, 70_000, 2_000),
          },
        });
        const afterEmptyLast = foldLiveThreadRequestUsage({
          current: initialFold,
          observedAt: 2_000,
          tokenUsage: {
            total: preCompactTotal,
            last: emptyLast,
          },
        });
        expect(afterEmptyLast?.length).toBe(1);
        expect(afterEmptyLast?.cumulativeInputTokens).toBe(preCompactTotal.inputTokens);
      } finally {
        await harness.cleanup();
      }
    });

    it("preserves late pre-compaction request within successor turn baseline gap after cold restart", async () => {
      const db = openInMemoryStateDb();
      const overlayStore = new SqliteOverlayStore(db);
      try {
        const t1Req1 = makeBreakdown(200_000, 150_000, 5_000);
        const t1PreCompactReq2 = makeBreakdown(240_000, 190_000, 7_000);
        const t1Full = addBreakdowns(t1Req1, t1PreCompactReq2);
        const t2Req1 = makeBreakdown(80_000, 40_000, 3_000);
        const cumT2 = addBreakdowns(t1Full, t2Req1);

        // Session 1: Turn 1 emits request 1, then process restarts before
        // Turn 1's pre-compaction request 2 lands.
        const client1 = new MockBackendClient({
          threads: [
            {
              id: "thread-parent",
              source: "codex",
              title: "Parent thread",
              titleSource: "explicit",
              linkedDirectories: [],
            },
          ],
        });
        const registry1 = createDesktopBackendRegistry({
          codexClient: client1 as never,
          overlayStore,
        });
        try {
          await client1.emit({
            method: "turn/started",
            params: { threadId: "thread-parent", turn: { id: "turn-1" } },
          });
          await client1.emit({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "thread-parent",
              turnId: "turn-1",
              model: "gpt-5.4",
              tokenUsage: { total: t1Req1, last: t1Req1 },
            },
          });
          await client1.emit({
            method: "turn/completed",
            params: { threadId: "thread-parent", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
          });
        } finally {
          await registry1.close();
        }

        // Session 2 (cold memory): Turn 2 reports total = t1Full + t2Req1, last = t2Req1,
        // establishing a durable thread_usage_boundaries ceiling at t1Full for Turn 1.
        // Then Turn 1's late pre-compaction request 2 arrives with total = t1Full.
        const client2 = new MockBackendClient({
          threads: [
            {
              id: "thread-parent",
              source: "codex",
              title: "Parent thread",
              titleSource: "explicit",
              linkedDirectories: [],
            },
          ],
        });
        const registry2 = createDesktopBackendRegistry({
          codexClient: client2 as never,
          overlayStore,
        });
        try {
          await client2.emit({
            method: "turn/started",
            params: { threadId: "thread-parent", turn: { id: "turn-2" } },
          });
          await client2.emit({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "thread-parent",
              turnId: "turn-2",
              model: "gpt-5.4",
              tokenUsage: { total: cumT2, last: t2Req1 },
            },
          });
          await client2.emit({
            method: "turn/completed",
            params: { threadId: "thread-parent", turnId: "turn-2", turn: { id: "turn-2", status: "completed", output: [] } },
          });
          await client2.emit({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "thread-parent",
              turnId: "turn-1",
              model: "gpt-5.4",
              tokenUsage: { total: t1Full, last: t1PreCompactReq2 },
            },
          });
        } finally {
          await registry2.close();
        }

        const { lines } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "thread-parent",
        });
        const line1 = lines.find((line) => line.turnId === "turn-1");
        const line2 = lines.find((line) => line.turnId === "turn-2");
        expect(line1?.totalTokens).toBe(t1Full.totalTokens);
        expect(line2?.totalTokens).toBe(t2Req1.totalTokens);
        expect((line1?.totalTokens ?? 0) + (line2?.totalTokens ?? 0)).toBe(cumT2.totalTokens);
      } finally {
        db.close();
      }
    });

    it("attributes empty-string or omitted turnId during an active turn instead of dropping into no-turn", async () => {
      const harness = await createCodexTestHarness();
      try {
        const { codexClient, overlayStore } = harness;
        const req1 = makeBreakdown(150_000, 100_000, 4_000);
        const req2 = makeBreakdown(240_000, 180_000, 7_000);
        const total = addBreakdowns(req1, req2);

        await codexClient.emit({
          method: "turn/started",
          params: { threadId: "thread-parent", turn: { id: "turn-active-compact" } },
        });
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-parent",
            turnId: "turn-active-compact",
            model: "gpt-5.4",
            tokenUsage: { total: req1, last: req1 },
          },
        });
        // Pre-compaction notification arrives with empty string turnId while turn is still active
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-parent",
            turnId: "",
            model: "gpt-5.4",
            tokenUsage: { total, last: req2 },
          },
        });
        await codexClient.emit({
          method: "thread/compacted",
          params: { threadId: "thread-parent", turnId: "turn-active-compact" },
        });
        await codexClient.emit({
          method: "turn/completed",
          params: {
            threadId: "thread-parent",
            turnId: "turn-active-compact",
            turn: { id: "turn-active-compact", status: "completed", output: [] },
          },
        });

        const { lines } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "thread-parent",
        });
        expect(lines.some((line) => line.usageLineId.includes(":no-turn:"))).toBe(false);
        const activeLine = lines.find((line) => line.turnId === "turn-active-compact");
        expect(activeLine?.totalTokens).toBe(total.totalTokens);
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe("Invariant 4: guardian_review (codex-auto-review) and Codex-spawned subAgentReview capture", () => {
    it("captures live guardian_review sub-agent usage attributed to parent thread without double-counting child", async () => {
      const harness = await createCodexTestHarness();
      try {
        const { codexClient, db, overlayStore } = harness;

        await codexClient.emit({
          method: "thread/started",
          params: {
            threadId: "guardian-child-1",
            thread: {
              id: "guardian-child-1",
              parentThreadId: "thread-parent",
              model: "codex-auto-review",
              reasoningEffort: "low",
              source: { subAgent: { other: "guardian" } },
            },
          },
        });

        const guardianUsage = makeBreakdown(1_100_000, 759_000, 18_500, 4_000);
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "guardian-child-1",
            turnId: "guardian-turn-1",
            model: "codex-auto-review",
            tokenUsage: { total: guardianUsage, last: guardianUsage },
          },
        });
        await codexClient.emit({
          method: "turn/completed",
          params: {
            threadId: "guardian-child-1",
            turnId: "guardian-turn-1",
            turn: { id: "guardian-turn-1", status: "completed", output: [] },
          },
        });

        const { lines: parentLines } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "thread-parent",
        });
        const { lines: childLines } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "guardian-child-1",
        });

        const totalRows = (
          db.raw.prepare("SELECT COUNT(*) AS count FROM thread_usage_lines").get() as { count: number }
        ).count;
        expect(totalRows).toBe(1);
        expect(childLines.filter((line) => line.scope === "turn")).toHaveLength(0);
        const guardianLine = parentLines.find(
          (line) => line.sourceItemId === "system:codex-guardian:guardian-child-1",
        );
        expect(guardianLine).toBeDefined();
        expect(guardianLine?.model).toBe("codex-auto-review");
        expect(guardianLine?.reasoningEffort).toBe("low");
        expect(guardianLine?.inputTokens).toBe(1_100_000);
        expect(guardianLine?.cachedInputTokens).toBe(759_000);
        expect(guardianLine?.outputTokens).toBe(18_500);
        expect(guardianLine?.totalTokens).toBe(1_118_500);
        expect(guardianLine?.priceStatus).toBe("priced");
        expect(guardianLine?.totalCostMicros).toBe(0);
      } finally {
        await harness.cleanup();
      }
    });

    it("backfills guardian_review usage via Codex protocol after autoApprovalReview completion when no live child notifications fired", async () => {
      const guardianSummary: AppServerThreadSummary = {
        id: "guardian-child-backfill",
        source: "codex",
        title: "Guardian review",
        titleSource: "fallback",
        linkedDirectories: [],
        model: "codex-auto-review",
        reasoningEffort: "low",
        codexInternalSubAgent: {
          kind: "guardian_review",
          parentThreadId: "thread-parent",
        },
      };
      const harness = await createCodexTestHarness({
        nativeSubAgentThreads: [guardianSummary],
      });
      try {
        const { codexClient, overlayStore } = harness;
        const readPricingMock = vi.fn(async (threadId: string) => {
          if (threadId !== "guardian-child-backfill") return {};
          return {
            model: "codex-auto-review",
            tokens: {
              inputTokens: 1_100_000,
              cachedInputTokens: 759_000,
              uncachedInputTokens: 341_000,
              outputTokens: 18_500,
              totalTokens: 1_118_500,
            },
          };
        });
        (codexClient as unknown as { readThreadPricingSnapshot?: typeof readPricingMock }).readThreadPricingSnapshot = readPricingMock;

        const completedReviewNotification: AppServerNotification = {
          method: "item/completed",
          params: {
            threadId: "thread-parent",
            turnId: "parent-turn-guardian",
            item: {
              id: "auto-review-rev-1",
              type: "autoApprovalReview",
              text: "Auto review: Approved",
              data: {
                status: "completed",
                guardianReview: {
                  reviewId: "rev-1",
                  threadId: "thread-parent",
                  turnId: "parent-turn-guardian",
                  status: "approved",
                  actionSummary: "Shell command",
                },
              },
            },
          },
        };
        await codexClient.emit(completedReviewNotification);

        const { lines: parentLines } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "thread-parent",
        });
        expect(readPricingMock).toHaveBeenCalledWith("guardian-child-backfill", "full");
        const guardianLine = parentLines.find(
          (line) => line.sourceItemId === "system:codex-guardian:guardian-child-backfill",
        );
        expect(guardianLine).toBeDefined();
        expect(guardianLine?.model).toBe("codex-auto-review");
        expect(guardianLine?.inputTokens).toBe(1_100_000);
        expect(guardianLine?.cachedInputTokens).toBe(759_000);
        expect(guardianLine?.totalTokens).toBe(1_118_500);
        expect(guardianLine?.priceStatus).toBe("priced");
        expect(guardianLine?.totalCostMicros).toBe(0);
      } finally {
        await harness.cleanup();
      }
    });

    it("captures Codex-spawned subAgentReview child thread usage attributed to parent thread", async () => {
      const harness = await createCodexTestHarness();
      try {
        const { codexClient, db, overlayStore } = harness;

        await codexClient.emit({
          method: "thread/started",
          params: {
            threadId: "codex-review-child-1",
            thread: {
              id: "codex-review-child-1",
              parentThreadId: "thread-parent",
              model: "gpt-5.4",
              source: { subAgent: "review" },
            },
          },
        });

        const reviewUsage = makeBreakdown(2_600_000, 1_900_000, 45_000, 12_000);
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "codex-review-child-1",
            turnId: "codex-review-turn-1",
            model: "gpt-5.4",
            tokenUsage: { total: reviewUsage, last: reviewUsage },
          },
        });
        await codexClient.emit({
          method: "turn/completed",
          params: {
            threadId: "codex-review-child-1",
            turnId: "codex-review-turn-1",
            turn: { id: "codex-review-turn-1", status: "completed", output: [] },
          },
        });

        const { lines: parentLines } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "thread-parent",
        });
        const { lines: childLines } = await overlayStore.readThreadPricing({
          backend: "codex",
          threadId: "codex-review-child-1",
        });

        const totalRows = (
          db.raw.prepare("SELECT COUNT(*) AS count FROM thread_usage_lines").get() as { count: number }
        ).count;
        expect(totalRows).toBe(1);
        expect(childLines.filter((line) => line.scope === "turn")).toHaveLength(0);
        const reviewLine = parentLines.find(
          (line) => line.sourceItemId === "review:codex:codex-review-child-1",
        );
        expect(reviewLine).toBeDefined();
        expect(reviewLine?.model).toBe("gpt-5.4");
        expect(reviewLine?.totalTokens).toBe(reviewUsage.totalTokens);
        expect(reviewLine?.priceStatus).toBe("priced");
        expect(reviewLine?.totalCostMicros).toBeGreaterThan(0);
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe("Review-hardened edge invariants", () => {
    it("Finding 1: between-turn counter reset crossing old watermark does not undercount the new turn", async () => {
      const db = openInMemoryStateDb();
      const overlayStore = new SqliteOverlayStore(db);
      const t1 = makeBreakdown(190_000, 100_000, 10_000); // 200k
      const t2 = makeBreakdown(28_000, 10_000, 2_000); // 30k (counter reset between turns)
      const t3 = makeBreakdown(170_000, 90_000, 10_000); // 180k -> post-reset total = 210k > 200k!
      const t3Total = addBreakdowns(t2, t3); // 210k

      try {
        // Session 1: Turn 1 (200k) -> counter resets -> Turn 2 (30k)
        const client1 = new MockBackendClient({
          threads: [{ id: "thread-parent", source: "codex", title: "Parent", titleSource: "explicit", linkedDirectories: [] }],
        });
        const registry1 = createDesktopBackendRegistry({ codexClient: client1 as never, overlayStore });
        try {
          await client1.emit({ method: "turn/started", params: { threadId: "thread-parent", turn: { id: "turn-1" } } });
          await client1.emit({
            method: "thread/tokenUsage/updated",
            params: { threadId: "thread-parent", turnId: "turn-1", model: "gpt-5.4", tokenUsage: { total: t1, last: t1 } },
          });
          await client1.emit({ method: "turn/completed", params: { threadId: "thread-parent", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } } });

          await client1.emit({ method: "turn/started", params: { threadId: "thread-parent", turn: { id: "turn-2" } } });
          await client1.emit({
            method: "thread/tokenUsage/updated",
            params: { threadId: "thread-parent", turnId: "turn-2", model: "gpt-5.4", tokenUsage: { total: t2, last: t2 } },
          });
          await client1.emit({ method: "turn/completed", params: { threadId: "thread-parent", turnId: "turn-2", turn: { id: "turn-2", status: "completed", output: [] } } });
        } finally {
          await registry1.close();
        }

        // Verify readThreadLatestCumulativeUsage hydrates Turn 2 (30k), NOT pre-reset Turn 1 (200k).
        const latestCum = await overlayStore.readThreadLatestCumulativeUsage({
          backend: "codex",
          threadId: "thread-parent",
        });
        expect(latestCum?.turnId).toBe("turn-2");
        expect(latestCum?.totalTokens).toBe(30_000);

        // Session 2: Turn 3 crosses 200k watermark (total=210k, last=180k) AND Turn 4 resets directly to 210k (total=210k, last=210k).
        const client2 = new MockBackendClient({
          threads: [{ id: "thread-parent", source: "codex", title: "Parent", titleSource: "explicit", linkedDirectories: [] }],
        });
        const registry2 = createDesktopBackendRegistry({ codexClient: client2 as never, overlayStore });
        try {
          await client2.emit({ method: "turn/started", params: { threadId: "thread-parent", turn: { id: "turn-3" } } });
          await client2.emit({
            method: "thread/tokenUsage/updated",
            params: { threadId: "thread-parent", turnId: "turn-3", model: "gpt-5.4", tokenUsage: { total: t3Total, last: t3 } },
          });
          await client2.emit({ method: "turn/completed", params: { threadId: "thread-parent", turnId: "turn-3", turn: { id: "turn-3", status: "completed", output: [] } } });

          const t4Reset = makeBreakdown(205_000, 80_000, 15_000); // 220k > 210k, total === last
          await client2.emit({ method: "turn/started", params: { threadId: "thread-parent", turn: { id: "turn-4" } } });
          await client2.emit({
            method: "thread/tokenUsage/updated",
            params: { threadId: "thread-parent", turnId: "turn-4", model: "gpt-5.4", tokenUsage: { total: t4Reset, last: t4Reset } },
          });
          await client2.emit({ method: "turn/completed", params: { threadId: "thread-parent", turnId: "turn-4", turn: { id: "turn-4", status: "completed", output: [] } } });
        } finally {
          await registry2.close();
        }

        const { lines } = await overlayStore.readThreadPricing({ backend: "codex", threadId: "thread-parent" });
        expect(lines.find((line) => line.turnId === "turn-1")?.totalTokens).toBe(200_000);
        expect(lines.find((line) => line.turnId === "turn-2")?.totalTokens).toBe(30_000);
        expect(lines.find((line) => line.turnId === "turn-3")?.totalTokens).toBe(180_000);
        expect(lines.find((line) => line.turnId === "turn-4")?.totalTokens).toBe(220_000);
      } finally {
        db.close();
      }
    });

    it("Finding 2: early aliased inline review usage discards pending parent inner-turn line without double-counting", async () => {
      const startGate = createDeferred<void>();
      const startEntered = createDeferred<void>();
      const db = openInMemoryStateDb();
      const overlayStore = new SqliteOverlayStore(db);
      const codexClient = new MockBackendClient({
        threads: [{ id: "thread-parent", source: "codex", title: "Parent", titleSource: "explicit", linkedDirectories: [] }],
      });
      codexClient.startReview = async () => {
        startEntered.resolve();
        await startGate.promise;
        return {
          threadId: "thread-parent",
          reviewThreadId: "thread-parent",
          turnId: "outer-inline-review-turn",
        };
      };
      const registry = createDesktopBackendRegistry({ codexClient: codexClient as never, overlayStore });
      try {
        const startPromise = registry.startReview({
          backend: "codex",
          threadId: "thread-parent",
          target: { type: "uncommittedChanges" },
          delivery: "inline",
        });
        await startEntered.promise;

        const reviewReq = makeBreakdown(40_000, 10_000, 2_000);
        await codexClient.emit({
          method: "turn/started",
          params: { threadId: "thread-parent", turnId: "inner-inline-review-turn", turn: { id: "inner-inline-review-turn" } },
        });
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-parent",
            turnId: "inner-inline-review-turn",
            model: "gpt-5.4",
            tokenUsage: { total: reviewReq, last: reviewReq },
          },
        });
        startGate.resolve();
        await startPromise;
        await codexClient.emit({
          method: "turn/completed",
          params: {
            threadId: "thread-parent",
            turnId: "inner-inline-review-turn",
            turn: { id: "inner-inline-review-turn", status: "completed", output: [] },
          },
        });
        await registry.close();

        const { lines } = await overlayStore.readThreadPricing({ backend: "codex", threadId: "thread-parent" });
        expect(lines.filter((line) => line.scope === "turn")).toHaveLength(0);
        const monitorLines = lines.filter((line) => line.scope === "monitor");
        expect(monitorLines).toHaveLength(1);
        expect(monitorLines[0]?.totalTokens).toBe(reviewReq.totalTokens);
      } finally {
        await registry.close();
        db.close();
      }
    });

    it("Finding 3: SQLite merge preserves cost and pricingBasis for configured-provider and provider-reported rows", async () => {
      const db = openInMemoryStateDb();
      const overlayStore = new SqliteOverlayStore(db);
      try {
        const existingConfigured: ThreadUsageLineRecord = {
          backend: "codex",
          cacheWriteInputCostMicros: 0,
          cacheWriteInputTokens: 0,
          cachedInputCostMicros: 1_000,
          cachedInputTokens: 20_000,
          createdAt: 1_760_000_001_000,
          cumulativeCachedInputTokens: 20_000,
          cumulativeInputTokens: 50_000,
          cumulativeOutputTokens: 2_000,
          cumulativeReasoningOutputTokens: 0,
          cumulativeTotalTokens: 52_000,
          cumulativeUncachedInputTokens: 30_000,
          currency: "USD",
          inputTokens: 50_000,
          model: "custom-model",
          outputCostMicros: 4_000,
          outputTokens: 2_000,
          priceStatus: "priced",
          pricingBasis: "configured-provider",
          provider: "custom-gateway",
          reasoningOutputTokens: 0,
          scope: "turn",
          source: "live",
          status: "finalized",
          threadId: "thread-configured",
          totalCostMicros: 11_000,
          totalTokens: 52_000,
          turnId: "turn-1",
          uncachedInputCostMicros: 6_000,
          uncachedInputTokens: 30_000,
          usageLineId: "codex:thread-configured:turn-1:live-token-usage",
        };
        await overlayStore.upsertThreadUsageLine({ line: existingConfigured });

        // Stale snapshot (lower totalTokens and lower cumulative): must preserve existing cost & pricingBasis.
        const staleSnapshot: ThreadUsageLineRecord = {
          ...existingConfigured,
          cachedInputCostMicros: 500,
          cachedInputTokens: 10_000,
          cumulativeCachedInputTokens: 10_000,
          cumulativeInputTokens: 25_000,
          cumulativeOutputTokens: 1_000,
          cumulativeTotalTokens: 26_000,
          cumulativeUncachedInputTokens: 15_000,
          inputTokens: 25_000,
          outputCostMicros: 2_000,
          outputTokens: 1_000,
          totalCostMicros: 5_500,
          totalTokens: 26_000,
          uncachedInputCostMicros: 3_000,
          uncachedInputTokens: 15_000,
        };
        await overlayStore.upsertThreadUsageLine({ line: staleSnapshot });
        const afterStale = (await overlayStore.readThreadPricing({ backend: "codex", threadId: "thread-configured" })).lines[0];
        expect(afterStale?.totalTokens).toBe(52_000);
        expect(afterStale?.totalCostMicros).toBe(11_000);
        expect(afterStale?.pricingBasis).toBe("configured-provider");

        // Cold-restart single-request delta on configured-provider: must add costs and preserve pricingBasis.
        const coldDelta: ThreadUsageLineRecord = {
          ...existingConfigured,
          cachedInputCostMicros: 500,
          cachedInputTokens: 10_000,
          cumulativeCachedInputTokens: 30_000,
          cumulativeInputTokens: 75_000,
          cumulativeOutputTokens: 3_000,
          cumulativeTotalTokens: 78_000,
          cumulativeUncachedInputTokens: 45_000,
          inputTokens: 25_000,
          outputCostMicros: 2_000,
          outputTokens: 1_000,
          totalCostMicros: 5_500,
          totalTokens: 26_000,
          uncachedInputCostMicros: 3_000,
          uncachedInputTokens: 15_000,
        };
        await overlayStore.upsertThreadUsageLine({ line: coldDelta });
        const afterDelta = (await overlayStore.readThreadPricing({ backend: "codex", threadId: "thread-configured" })).lines[0];
        expect(afterDelta?.totalTokens).toBe(78_000);
        expect(afterDelta?.totalCostMicros).toBe(16_500);
        expect(afterDelta?.pricingBasis).toBe("configured-provider");
      } finally {
        db.close();
      }
    });

    it("Finding 4: overlapping autoApprovalReview triggers run a trailing reconciliation pass instead of dropping the second child", async () => {
      const db = openInMemoryStateDb();
      const overlayStore = new SqliteOverlayStore(db);
      const discovered: AppServerThreadSummary[] = [
        {
          id: "guardian-overlap-1",
          source: "codex",
          title: "Guardian 1",
          titleSource: "fallback",
          linkedDirectories: [],
          model: "codex-auto-review",
          reasoningEffort: "low",
          updatedAt: 1_760_000_001_000,
          codexInternalSubAgent: { kind: "guardian_review", parentThreadId: "thread-parent" },
        },
      ];
      const firstSnapEntered = createDeferred<void>();
      const firstSnapGate = createDeferred<void>();
      const client = new MockBackendClient({
        threads: [{ id: "thread-parent", source: "codex", title: "Parent", titleSource: "explicit", linkedDirectories: [] }],
        nativeSubAgentThreads: discovered,
      });
      (client as unknown as { readThreadPricingSnapshot?: (id: string) => Promise<unknown> }).readThreadPricingSnapshot = vi.fn(
        async (threadId: string) => {
          if (threadId === "guardian-overlap-1") {
            firstSnapEntered.resolve();
            await firstSnapGate.promise;
          }
          return {
            model: "codex-auto-review",
            tokens: { inputTokens: 10_000, cachedInputTokens: 5_000, uncachedInputTokens: 5_000, outputTokens: 200, totalTokens: 10_200 },
          };
        },
      );
      const registry = createDesktopBackendRegistry({ codexClient: client as never, overlayStore });
      try {
        const subAgents = registryModules(registry).subAgentMonitorService;
        const firstPass = subAgents.reconcileCodexInternalSubAgentsForParent("thread-parent");
        await firstSnapEntered.promise;

        // Second Guardian completes while first reconciliation is awaiting snapshot #1.
        discovered.push({
          id: "guardian-overlap-2",
          source: "codex",
          title: "Guardian 2",
          titleSource: "fallback",
          linkedDirectories: [],
          model: "codex-auto-review",
          reasoningEffort: "low",
          updatedAt: 1_760_000_002_000,
          codexInternalSubAgent: { kind: "guardian_review", parentThreadId: "thread-parent" },
        });
        const secondPass = subAgents.reconcileCodexInternalSubAgentsForParent("thread-parent");
        firstSnapGate.resolve();
        await Promise.all([firstPass, secondPass]);

        const { lines } = await overlayStore.readThreadPricing({ backend: "codex", threadId: "thread-parent" });
        expect(lines.find((line) => line.sourceItemId === "system:codex-guardian:guardian-overlap-1")?.totalTokens).toBe(10_200);
        expect(lines.find((line) => line.sourceItemId === "system:codex-guardian:guardian-overlap-2")?.totalTokens).toBe(10_200);
      } finally {
        await registry.close();
        db.close();
      }
    });

    it("Finding 5: same-second updatedAt truncation does not skip updated Guardian usage and flushes held live usage", async () => {
      const db = openInMemoryStateDb();
      const overlayStore = new SqliteOverlayStore(db);
      const truncatedNowSecMs = Math.floor(Date.now() / 1_000) * 1_000;
      const childId = "guardian-same-sec-1";
      const discovered: AppServerThreadSummary[] = [
        {
          id: childId,
          source: "codex",
          title: "Guardian same-sec",
          titleSource: "fallback",
          linkedDirectories: [],
          model: "codex-auto-review",
          reasoningEffort: "low",
          updatedAt: truncatedNowSecMs,
          codexInternalSubAgent: { kind: "guardian_review", parentThreadId: "thread-parent" },
        },
      ];
      let snapshotTokens = 10_200;
      const client = new MockBackendClient({
        threads: [{ id: "thread-parent", source: "codex", title: "Parent", titleSource: "explicit", linkedDirectories: [] }],
        nativeSubAgentThreads: discovered,
      });
      (client as unknown as { readThreadPricingSnapshot?: () => Promise<unknown> }).readThreadPricingSnapshot = vi.fn(
        async () => ({
          model: "codex-auto-review",
          tokens: {
            inputTokens: snapshotTokens - 200,
            cachedInputTokens: 5_000,
            uncachedInputTokens: snapshotTokens - 5_200,
            outputTokens: 200,
            totalTokens: snapshotTokens,
          },
        }),
      );
      const registry = createDesktopBackendRegistry({ codexClient: client as never, overlayStore });
      try {
        const subAgents = registryModules(registry).subAgentMonitorService;
        // Reconcile #1 during current second.
        await subAgents.reconcileCodexInternalSubAgentsForParent("thread-parent");
        expect(
          (await overlayStore.readThreadPricing({ backend: "codex", threadId: "thread-parent" })).lines
            .find((line) => line.sourceItemId === `system:codex-guardian:${childId}`)?.totalTokens,
        ).toBe(10_200);

        // Second review on same Guardian within the SAME Unix second (same truncated updatedAt!).
        snapshotTokens = 25_400;
        await subAgents.reconcileCodexInternalSubAgentsForParent("thread-parent");
        expect(
          (await overlayStore.readThreadPricing({ backend: "codex", threadId: "thread-parent" })).lines
            .find((line) => line.sourceItemId === `system:codex-guardian:${childId}`)?.totalTokens,
        ).toBe(25_400);
      } finally {
        await registry.close();
        db.close();
      }
    });

    it("Finding 7: post-restart turnless usage does not misattribute to hydrated completed or inline-review turns", async () => {
      const db = openInMemoryStateDb();
      const overlayStore = new SqliteOverlayStore(db);
      const reviewReq = makeBreakdown(20_000, 5_000, 1_000);
      try {
        const client1 = new MockBackendClient({
          threads: [{ id: "thread-parent", source: "codex", title: "Parent", titleSource: "explicit", linkedDirectories: [] }],
        });
        client1.startReview = async () => ({
          threadId: "thread-parent",
          reviewThreadId: "thread-parent",
          turnId: "outer-review-1",
        });
        const registry1 = createDesktopBackendRegistry({ codexClient: client1 as never, overlayStore });
        try {
          await registry1.startReview({
            backend: "codex",
            threadId: "thread-parent",
            target: { type: "uncommittedChanges" },
            delivery: "inline",
          });
          await client1.emit({
            method: "thread/tokenUsage/updated",
            params: { threadId: "thread-parent", turnId: "outer-review-1", model: "gpt-5.4", tokenUsage: { total: reviewReq, last: reviewReq } },
          });
          await client1.emit({
            method: "turn/completed",
            params: { threadId: "thread-parent", turnId: "outer-review-1", turn: { id: "outer-review-1", status: "completed", output: [] } },
          });
        } finally {
          await registry1.close();
        }

        // Restart owner: readThreadLatestCumulativeUsage hydrates inline review row (observationSequence: 0).
        // A turnless notification must NOT create a scope:'turn' row using "outer-review-1".
        const client2 = new MockBackendClient({
          threads: [{ id: "thread-parent", source: "codex", title: "Parent", titleSource: "explicit", linkedDirectories: [] }],
        });
        const registry2 = createDesktopBackendRegistry({ codexClient: client2 as never, overlayStore });
        try {
          const orphanReq = makeBreakdown(10_000, 2_000, 500);
          await client2.emit({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "thread-parent",
              turnId: "",
              model: "gpt-5.4",
              tokenUsage: { total: addBreakdowns(reviewReq, orphanReq), last: orphanReq },
            },
          });
        } finally {
          await registry2.close();
        }

        const { lines } = await overlayStore.readThreadPricing({ backend: "codex", threadId: "thread-parent" });
        expect(lines.find((line) => line.scope === "turn" && line.turnId === "outer-review-1")).toBeUndefined();
      } finally {
        db.close();
      }
    });

    it("Finding 8: compaction reset flag is armed synchronously before awaiting flush", async () => {
      const harness = await createCodexTestHarness();
      try {
        const { codexClient, overlayStore, registry } = harness;
        const flushGate = createDeferred<void>();
        const origUpsertLines = overlayStore.upsertThreadUsageLines.bind(overlayStore);
        let blockedOnce = false;
        overlayStore.upsertThreadUsageLines = async (params) => {
          if (!blockedOnce) {
            blockedOnce = true;
            await flushGate.promise;
          }
          return await origUpsertLines(params);
        };

        const req1 = makeBreakdown(50_000, 10_000, 2_000);
        const req2PostReset = makeBreakdown(20_000, 5_000, 1_000);

        await codexClient.emit({ method: "turn/started", params: { threadId: "thread-parent", turn: { id: "turn-race" } } });
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: { threadId: "thread-parent", turnId: "turn-race", model: "gpt-5.4", tokenUsage: { total: req1, last: req1 } },
        });

        // Fire thread/compacted WITHOUT awaiting it (flush is blocked on flushGate),
        // and immediately deliver the post-compaction reset tokenUsage update.
        const compactPromise = codexClient.emit({
          method: "thread/compacted",
          params: { threadId: "thread-parent", turnId: "turn-race" },
        });
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-parent",
            turnId: "turn-race",
            model: "gpt-5.4",
            tokenUsage: { total: req2PostReset, last: req2PostReset },
          },
        });
        flushGate.resolve();
        await compactPromise;
        await codexClient.emit({
          method: "turn/completed",
          params: { threadId: "thread-parent", turnId: "turn-race", turn: { id: "turn-race", status: "completed", output: [] } },
        });
        await registry.close();

        const { lines } = await overlayStore.readThreadPricing({ backend: "codex", threadId: "thread-parent" });
        expect(lines.find((line) => line.turnId === "turn-race")?.totalTokens).toBe(
          req1.totalTokens + req2PostReset.totalTokens,
        );
      } finally {
        await harness.cleanup();
      }
    });
  });
});
