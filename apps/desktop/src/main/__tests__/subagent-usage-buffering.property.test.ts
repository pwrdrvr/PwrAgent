import fc from "fast-check";
import type {
  AcpBackendId,
  AppServerPendingRequestNotification,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import type { ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import { describe, expect, it, vi } from "vitest";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { TurnRoutingStore } from "@pwragent/sqlite-storage/turn-routing-store";
import { TurnRoutingService } from "../turn-routing";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import {
  createDeferred,
  createKimiAcpRegistry,
  MockBackendClient,
  TEST_TASK_MONITOR_MODELS,
} from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

type ReviewTerminalMethod = "turn/completed" | "turn/failed" | "turn/cancelled";
type MonitorSettleMode = "complete" | "stop" | "recovery";

type ScenarioCommand =
  | { kind: "reviewUsage"; deltaInput: number; deltaOutput: number }
  | { kind: "monitorUsage"; deltaInput: number; deltaOutput: number }
  | { kind: "monitorProgress"; message: string }
  | { kind: "checkLive" }
  | { kind: "settleReview"; method: ReviewTerminalMethod }
  | { kind: "settleMonitor"; mode: MonitorSettleMode };

const scenarioCommand: fc.Arbitrary<ScenarioCommand> = fc.oneof(
  fc.record({
    kind: fc.constant("reviewUsage" as const),
    deltaInput: fc.integer({ min: 100, max: 2_000 }),
    deltaOutput: fc.integer({ min: 10, max: 200 }),
  }),
  fc.record({
    kind: fc.constant("monitorUsage" as const),
    deltaInput: fc.integer({ min: 100, max: 2_000 }),
    deltaOutput: fc.integer({ min: 10, max: 200 }),
  }),
  fc.record({
    kind: fc.constant("monitorProgress" as const),
    message: fc.constantFrom("checks pending", "build running", "tests queued"),
  }),
  fc.constant({ kind: "checkLive" as const }),
  fc.record({
    kind: fc.constant("settleReview" as const),
    method: fc.constantFrom("turn/completed" as const, "turn/failed" as const, "turn/cancelled" as const),
  }),
  fc.record({
    kind: fc.constant("settleMonitor" as const),
    mode: fc.constantFrom("complete" as const, "stop" as const, "recovery" as const),
  }),
);

type ModelTurnTotals = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
};

const TERMINAL_STATUS_BY_REVIEW_METHOD: Record<ReviewTerminalMethod, ThreadSubAgentSummary["status"]> = {
  "turn/completed": "success",
  "turn/failed": "failed",
  "turn/cancelled": "cancelled",
};

async function replayBufferedSubAgentUsage(commands: readonly ScenarioCommand[]): Promise<void> {
  const stateDb = openInMemoryStateDb();
  const store = new SqliteOverlayStore(stateDb);
  let startedThreads = 0;
  let monitorTurnSequence = 0;
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt", "model/list"] },
    models: TEST_TASK_MONITOR_MODELS,
  });
  codexClient.startThread = async () => {
    startedThreads += 1;
    return { threadId: startedThreads === 1 ? "mbt-review-thread" : "mbt-monitor-thread" };
  };
  codexClient.startTurn = async ({ threadId }) => {
    if (threadId === "mbt-review-thread") {
      return { threadId, turnId: "mbt-review-turn" };
    }
    monitorTurnSequence += 1;
    return { threadId, turnId: `mbt-monitor-turn-${monitorTurnSequence}` };
  };
  const turnRouting = new TurnRoutingService(new TurnRoutingStore(stateDb), undefined, async () => undefined, () => true);
  const routes = vi.spyOn(turnRouting, "route");
  const accepted = vi.spyOn(turnRouting, "accepted");
  const registry = createDesktopBackendRegistry({
    codexClient, turnRouting,
    overlayStore: store,
    resolveManagedReviewEnabled: () => true,
    runningTurnShutdownStopTimeoutMs: 10,
  });
  const { threadUsageLedger } = registryModules(registry);

  let closed = false;
  try {
    const review = await registry.startReview({
      runMode: "pwragent-sub-agent",
      backend: "codex",
      threadId: "mbt-parent",
      target: { type: "baseBranch", branch: "main" },
      delivery: "inline",
    });
    const reviewMonitorId = `review:${review.turnId}`;

    await codexClient.emit({
      method: "turn/started",
      params: {
        threadId: "mbt-parent",
        turnId: "parent-turn-1",
        turn: { id: "parent-turn-1", status: "inProgress" },
      },
    });
    const delegationResponse = await codexClient.emitRequest({
      method: "item/tool/call",
      params: {
        threadId: "mbt-parent",
        turnId: "parent-turn-1",
        callId: "call-create-monitor",
        requestId: "call-create-monitor",
        namespace: "pwragent_task_monitors",
        tool: "create_monitor_delegation",
        arguments: {
          task: "Monitor MBT CI pipeline.",
          finalHandoffPrompt: "Report pipeline status.",
        },
      },
    } as AppServerPendingRequestNotification);
    const taskMonitorId = JSON.parse(
      (delegationResponse as { contentItems: Array<{ text: string }> })
        .contentItems[0]?.text ?? "{}",
    ).monitorId as string;

    // Model state (oracle).
    let reviewSettledStatus: ThreadSubAgentSummary["status"] | undefined;
    let reviewTotals: ModelTurnTotals | undefined;
    let reviewUsageEverObserved = false;

    let monitorSettledStatus: ThreadSubAgentSummary["status"] | undefined;
    let monitorCurrentTurnId = "mbt-monitor-turn-1";
    let monitorRecoveryUsed = false;
    let monitorCompletedViaTool = false;
    const monitorTurnTotals = new Map<string, ModelTurnTotals>();
    let monitorLatestTotals: ModelTurnTotals | undefined;
    let toolCallSeq = 0;

    const assertLiveParity = async (label: string) => {
      const livePricing = await threadUsageLedger.readThreadPricingWithLiveTokenMiser({
        backend: "codex",
        threadId: "mbt-parent",
      });
      const storedCards = await store.listThreadSubAgents({
        backend: "codex",
        threadId: "mbt-parent",
      });
      const mergedCards = threadUsageLedger.mergeLiveTokenMiserSubAgents("mbt-parent", storedCards, "codex");

      if (reviewTotals) {
        const reviewLine = livePricing.lines.find((line) => line.sourceItemId === reviewMonitorId);
        expect({ label, reviewLine }).toMatchObject({
          label,
          reviewLine: {
            inputTokens: reviewTotals.inputTokens,
            outputTokens: reviewTotals.outputTokens,
            priceStatus: "priced",
          },
        });
        const reviewCard = mergedCards.find((card) => card.monitorId === reviewMonitorId);
        expect({ label, reviewCard }).toMatchObject({
          label,
          reviewCard: {
            status: reviewSettledStatus ?? "running",
            monitorUsage: {
              tokenUsage: expect.objectContaining({
                inputTokens: reviewTotals.inputTokens,
                outputTokens: reviewTotals.outputTokens,
              }),
            },
          },
        });
      }

      for (const [turnId, totals] of monitorTurnTotals) {
        const line = livePricing.lines.find(
          (candidate) => candidate.sourceItemId === taskMonitorId && candidate.turnId === turnId,
        );
        expect({ label, turnId, line }).toMatchObject({
          label,
          turnId,
          line: {
            inputTokens: totals.inputTokens,
            outputTokens: totals.outputTokens,
            priceStatus: "priced",
          },
        });
      }
      if (monitorLatestTotals) {
        const monitorCard = mergedCards.find((card) => card.monitorId === taskMonitorId);
        expect({ label, monitorCard }).toMatchObject({
          label,
          monitorCard: {
            status: monitorSettledStatus ?? "running",
            monitorUsage: {
              tokenUsage: expect.objectContaining({
                inputTokens: monitorLatestTotals.inputTokens,
                outputTokens: monitorLatestTotals.outputTokens,
              }),
            },
          },
        });
      }
    };

    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "reviewUsage") {
        // After a terminal event, only model a late update if usage matches the
        // same incremental review turn.
        const prev = reviewTotals ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
        const next: ModelTurnTotals = {
          inputTokens: prev.inputTokens + cmd.deltaInput,
          cachedInputTokens: prev.cachedInputTokens,
          outputTokens: prev.outputTokens + cmd.deltaOutput,
          reasoningOutputTokens: prev.reasoningOutputTokens,
        };
        reviewTotals = next;
        reviewUsageEverObserved = true;
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: review.reviewThreadId,
            turnId: review.turnId,
            model: "gpt-5.5",
            tokenUsage: {
              total: next,
              last: {
                inputTokens: cmd.deltaInput,
                cachedInputTokens: 0,
                outputTokens: cmd.deltaOutput,
                reasoningOutputTokens: 0,
              },
            },
          },
        });
      } else if (cmd.kind === "monitorUsage") {
        // After stopSubAgent or fallback completion the monitor is unregistered
        // (no completedTaskMonitorsByThread entry), so skip impossible late events.
        if (monitorSettledStatus && !monitorCompletedViaTool) {
          continue;
        }
        const prev = monitorTurnTotals.get(monitorCurrentTurnId)
          ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
        const next: ModelTurnTotals = {
          inputTokens: prev.inputTokens + cmd.deltaInput,
          cachedInputTokens: prev.cachedInputTokens,
          outputTokens: prev.outputTokens + cmd.deltaOutput,
          reasoningOutputTokens: prev.reasoningOutputTokens,
        };
        monitorTurnTotals.set(monitorCurrentTurnId, next);
        monitorLatestTotals = next;
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "mbt-monitor-thread",
            turnId: monitorCurrentTurnId,
            tokenUsage: {
              total: next,
              last: {
                inputTokens: cmd.deltaInput,
                cachedInputTokens: 0,
                outputTokens: cmd.deltaOutput,
                reasoningOutputTokens: 0,
              },
            },
          },
        });
      } else if (cmd.kind === "monitorProgress") {
        if (monitorSettledStatus) continue;
        toolCallSeq += 1;
        await codexClient.emitRequest({
          method: "item/tool/call",
          params: {
            threadId: "mbt-monitor-thread",
            turnId: monitorCurrentTurnId,
            callId: `call-progress-${toolCallSeq}`,
            requestId: `call-progress-${toolCallSeq}`,
            namespace: "pwragent_task_monitors",
            tool: "inject_progress",
            arguments: {
              monitorId: taskMonitorId,
              status: "running",
              message: cmd.message,
            },
          },
        } as AppServerPendingRequestNotification);
      } else if (cmd.kind === "checkLive") {
        await assertLiveParity(`step-${step}`);
      } else if (cmd.kind === "settleReview") {
        if (reviewSettledStatus) continue;
        reviewSettledStatus = TERMINAL_STATUS_BY_REVIEW_METHOD[cmd.method];
        if (cmd.method === "turn/completed") {
          await codexClient.emit({
            method: "turn/completed",
            params: {
              threadId: review.reviewThreadId,
              turnId: review.turnId,
              turn: {
                id: review.turnId,
                status: "completed",
                output: [{
                  type: "text",
                  text: JSON.stringify({
                    findings: [],
                    overall_correctness: "patch is correct",
                    overall_explanation: "Clean.",
                    overall_confidence_score: 0.95,
                  }),
                }],
              },
            },
          });
        } else if (cmd.method === "turn/failed") {
          await codexClient.emit({
            method: "turn/failed",
            params: {
              threadId: review.reviewThreadId,
              turnId: review.turnId,
              turn: {
                id: review.turnId,
                status: "failed",
                error: { message: "simulated review failure" },
              },
            },
          });
        } else {
          await codexClient.emit({
            method: "turn/cancelled",
            params: {
              threadId: review.reviewThreadId,
              turnId: review.turnId,
              turn: {
                id: review.turnId,
                status: "cancelled",
              },
            },
          });
        }
      } else if (cmd.kind === "settleMonitor") {
        if (monitorSettledStatus) continue;
        if (cmd.mode === "complete") {
          toolCallSeq += 1;
          await codexClient.emitRequest({
            method: "item/tool/call",
            params: {
              threadId: "mbt-monitor-thread",
              turnId: monitorCurrentTurnId,
              callId: `call-complete-${toolCallSeq}`,
              requestId: `call-complete-${toolCallSeq}`,
              namespace: "pwragent_task_monitors",
              tool: "complete_monitoring",
              arguments: {
                monitorId: taskMonitorId,
                outcome: "success",
                summary: "Checks passed.",
              },
            },
          } as AppServerPendingRequestNotification);
          monitorSettledStatus = "success";
          monitorCompletedViaTool = true;
        } else if (cmd.mode === "stop") {
          await registry.stopSubAgent({
            backend: "codex",
            threadId: "mbt-parent",
            monitorId: taskMonitorId,
          });
          monitorSettledStatus = "cancelled";
          monitorCompletedViaTool = false;
        } else if (cmd.mode === "recovery") {
          const endingTurnId = monitorCurrentTurnId;
          await codexClient.emit({
            method: "turn/completed",
            params: {
              threadId: "mbt-monitor-thread",
              turnId: endingTurnId,
              turn: { id: endingTurnId, status: "completed", output: [] },
            },
          });
          if (!monitorRecoveryUsed) {
            monitorRecoveryUsed = true;
            monitorCurrentTurnId = `mbt-monitor-turn-${monitorTurnSequence}`;
          } else {
            monitorSettledStatus = "failure";
            monitorCompletedViaTool = false;
          }
        }
      }
    }

    await assertLiveParity("before-close");
    const monitorRoutes = routes.mock.calls.filter(([request]) => request.routing?.role === "monitor");
    expect(monitorRoutes).toHaveLength(monitorTurnSequence);
    for (const [index, [request]] of monitorRoutes.entries()) {
      expect(accepted.mock.calls.find(([original]) => original === request)?.[1]).toMatchObject({
        backend: "codex", threadId: "mbt-monitor-thread", turnId: "mbt-monitor-turn-" + (index + 1),
      });
    }
    // Flush on shutdown (covers both mid-turn shutdown and post-settlement close).
    await registry.close();
    closed = true;

    // After close, SQLite readThreadPricing, readUsageActivity, and stored cards
    // must all agree with the oracle.
    const storedPricing = await store.readThreadPricing({
      backend: "codex",
      threadId: "mbt-parent",
    });
    const storedActivity = await store.readUsageActivity({
      from: Date.now() - 60_000,
      to: Date.now() + 60_000,
    });
    const activityById = new Map(storedActivity.rows.map((row) => [row.line.usageLineId, row.line]));

    if (reviewUsageEverObserved && reviewTotals) {
      const reviewLine = storedPricing.lines.find((line) => line.sourceItemId === reviewMonitorId);
      expect(reviewLine).toMatchObject({
        inputTokens: reviewTotals.inputTokens,
        outputTokens: reviewTotals.outputTokens,
        priceStatus: "priced",
      });
      expect(activityById.get(reviewLine!.usageLineId)).toMatchObject({
        usageLineId: reviewLine!.usageLineId,
        inputTokens: reviewTotals.inputTokens,
        outputTokens: reviewTotals.outputTokens,
        totalTokens: reviewLine!.totalTokens,
        totalCostMicros: reviewLine!.totalCostMicros,
      });
      const reviewCard = await store.getThreadSubAgent({
        backend: "codex",
        threadId: "mbt-parent",
        monitorId: reviewMonitorId,
      });
      expect(reviewCard).toMatchObject({
        status: reviewSettledStatus ?? "running",
        monitorUsage: {
          tokenUsage: expect.objectContaining({
            inputTokens: reviewTotals.inputTokens,
            outputTokens: reviewTotals.outputTokens,
          }),
        },
      });
    }

    for (const [turnId, totals] of monitorTurnTotals) {
      const monitorLine = storedPricing.lines.find(
        (line) => line.sourceItemId === taskMonitorId && line.turnId === turnId,
      );
      expect(monitorLine).toMatchObject({
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        priceStatus: "priced",
      });
      expect(activityById.get(monitorLine!.usageLineId)).toMatchObject({
        usageLineId: monitorLine!.usageLineId,
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        totalTokens: monitorLine!.totalTokens,
        totalCostMicros: monitorLine!.totalCostMicros,
      });
    }
    if (monitorLatestTotals) {
      const monitorCard = await store.getThreadSubAgent({
        backend: "codex",
        threadId: "mbt-parent",
        monitorId: taskMonitorId,
      });
      expect(monitorCard).toMatchObject({
        status: monitorSettledStatus ?? "running",
        monitorUsage: {
          tokenUsage: expect.objectContaining({
            inputTokens: monitorLatestTotals.inputTokens,
            outputTokens: monitorLatestTotals.outputTokens,
          }),
        },
      });
    }
  } finally {
    if (!closed) {
      await registry.close();
    }
    stateDb.close();
  }
}

describe("buffered managed review and task monitor usage MBT", () => {
  it("preserves ordering, terminal status, shutdown flush, and readThreadPricing/readUsageActivity parity", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(scenarioCommand, { minLength: 4, maxLength: 18, size: "max" }),
        replayBufferedSubAgentUsage,
      ),
      { numRuns: 5 },
    );
  });

  it("pinned: mid-turn shutdown flushes active review and monitor with pricing/activity parity", async () => {
    await replayBufferedSubAgentUsage([
      { kind: "reviewUsage", deltaInput: 1_200, deltaOutput: 80 },
      { kind: "monitorUsage", deltaInput: 900, deltaOutput: 45 },
      { kind: "reviewUsage", deltaInput: 800, deltaOutput: 40 },
      { kind: "checkLive" },
    ]);
  });

  it("pinned: late review usage after turn/completed persists without regressing terminal status", async () => {
    await replayBufferedSubAgentUsage([
      { kind: "reviewUsage", deltaInput: 1_000, deltaOutput: 50 },
      { kind: "settleReview", method: "turn/completed" },
      { kind: "reviewUsage", deltaInput: 500, deltaOutput: 25 },
      { kind: "checkLive" },
    ]);
  });

  it("pinned: task monitor recovery turn persists both Turn 1 and Turn 2 usage with parity", async () => {
    await replayBufferedSubAgentUsage([
      { kind: "monitorUsage", deltaInput: 1_000, deltaOutput: 50 },
      { kind: "settleMonitor", mode: "recovery" },
      { kind: "monitorUsage", deltaInput: 600, deltaOutput: 30 },
      { kind: "settleMonitor", mode: "complete" },
      { kind: "monitorUsage", deltaInput: 200, deltaOutput: 10 },
      { kind: "checkLive" },
    ]);
  });

  it("pinned: out-of-order async usageAccountForTurn resolution never lets an older update overwrite a newer one", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start"] },
      startThreadResult: { threadId: "race-review-child" },
      startTurnResults: [{ threadId: "race-review-child", turnId: "race-review-turn" }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      resolveManagedReviewEnabled: () => true,
    });
    const { threadUsageLedger } = registryModules(registry);
    const firstAccount = createDeferred<string | undefined>();
    const secondAccount = createDeferred<string | undefined>();
    let calls = 0;
    vi.spyOn(threadUsageLedger, "usageAccountForTurn").mockImplementation(async () => {
      calls += 1;
      return calls === 1 ? await firstAccount.promise : await secondAccount.promise;
    });
    try {
      const review = await registry.startReview({
        runMode: "pwragent-sub-agent",
        backend: "codex",
        threadId: "race-parent",
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      });
      const monitorId = `review:${review.turnId}`;
      const emitUsage = (inputTokens: number, outputTokens: number) =>
        codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: review.reviewThreadId,
            turnId: review.turnId,
            model: "gpt-5.5",
            tokenUsage: {
              total: { inputTokens, cachedInputTokens: 0, outputTokens },
              last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
            },
          },
        });

      const first = emitUsage(1_000, 50);
      const second = emitUsage(2_000, 100);
      // Newer event resolves its account lookup BEFORE the older event.
      secondAccount.resolve("acct-1");
      await second;
      firstAccount.resolve("acct-1");
      await first;

      const liveLine = (await threadUsageLedger.readThreadPricingWithLiveTokenMiser({
        backend: "codex",
        threadId: "race-parent",
      })).lines.find((line) => line.sourceItemId === monitorId);
      expect(liveLine).toMatchObject({ inputTokens: 2_000, outputTokens: 100 });

      await codexClient.emit({
        method: "turn/completed",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          turn: {
            id: review.turnId,
            status: "completed",
            output: [{
              type: "text",
              text: JSON.stringify({
                findings: [],
                overall_correctness: "patch is correct",
                overall_explanation: "Clean.",
                overall_confidence_score: 0.99,
              }),
            }],
          },
        },
      });
      const storedLine = (await store.readThreadPricing({
        backend: "codex",
        threadId: "race-parent",
      })).lines.find((line) => line.sourceItemId === monitorId);
      expect(storedLine).toMatchObject({ inputTokens: 2_000, outputTokens: 100 });
    } finally {
      vi.restoreAllMocks();
      await registry.close();
      stateDb.close();
    }
  });

  it("pinned: transient flush failure keeps buffered usage live and succeeds on shutdown retry", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start"] },
      startThreadResult: { threadId: "retry-review-child" },
      startTurnResults: [{ threadId: "retry-review-child", turnId: "retry-review-turn" }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      resolveManagedReviewEnabled: () => true,
    });
    const { threadUsageLedger } = registryModules(registry);
    let closed = false;
    try {
      const review = await registry.startReview({
        runMode: "pwragent-sub-agent",
        backend: "codex",
        threadId: "retry-parent",
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      });
      const monitorId = `review:${review.turnId}`;
      await codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          model: "gpt-5.5",
          tokenUsage: {
            total: { inputTokens: 4_000, cachedInputTokens: 0, outputTokens: 200 },
            last: { inputTokens: 4_000, cachedInputTokens: 0, outputTokens: 200 },
          },
        },
      });

      const realUpsert = store.upsertThreadUsageLines.bind(store);
      let failRemaining = 2;
      vi.spyOn(store, "upsertThreadUsageLines").mockImplementation(async (params) => {
        if (failRemaining > 0) {
          failRemaining -= 1;
          throw new Error("SQLITE_BUSY simulated");
        }
        return await realUpsert(params);
      });

      await codexClient.emit({
        method: "turn/completed",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          turn: {
            id: review.turnId,
            status: "completed",
            output: [{
              type: "text",
              text: JSON.stringify({
                findings: [],
                overall_correctness: "patch is correct",
                overall_explanation: "Clean.",
                overall_confidence_score: 0.99,
              }),
            }],
          },
        },
      });
      // Because the usage write failed transiently, the line remains live in memory.
      expect(
        (await store.readThreadPricing({ backend: "codex", threadId: "retry-parent" }))
          .lines.find((line) => line.sourceItemId === monitorId),
      ).toBeUndefined();
      expect(
        (await threadUsageLedger.readThreadPricingWithLiveTokenMiser({
          backend: "codex",
          threadId: "retry-parent",
        })).lines.find((line) => line.sourceItemId === monitorId),
      ).toMatchObject({ inputTokens: 4_000, outputTokens: 200 });

      // Shutdown retries the buffered line and makes it durable.
      await registry.close();
      closed = true;
      const storedLine = (await store.readThreadPricing({
        backend: "codex",
        threadId: "retry-parent",
      })).lines.find((line) => line.sourceItemId === monitorId);
      expect(storedLine).toMatchObject({ inputTokens: 4_000, outputTokens: 200 });
      const activity = await store.readUsageActivity({
        from: Date.now() - 60_000,
        to: Date.now() + 60_000,
      });
      expect(activity.rows.find((row) => row.line.usageLineId === storedLine!.usageLineId)?.line)
        .toMatchObject({ inputTokens: 4_000, outputTokens: 200 });
    } finally {
      vi.restoreAllMocks();
      if (!closed) {
        await registry.close();
      }
      stateDb.close();
    }
  });

  it("pinned: non-Token-Miser ACP managed review serves live pricing and cards before terminal parity", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const acpBackendId = "acp:grok" as AcpBackendId;
    const parentThreadId = "grok-parent-buffered";
    const sessions: AcpSessionMetadata[] = [{
      backendId: acpBackendId,
      sessionId: parentThreadId,
      title: "Grok buffered review parent",
      cwd: "/repo/worktree",
      createdAt: 1_000,
      updatedAt: 1_000,
      executionMode: "default",
      status: "idle",
    }];
    const { registry } = createKimiAcpRegistry({
      acpBackendId,
      overlayStore: store,
      sessionId: parentThreadId,
      sessions,
      startPrompt: (params) => ({
        sessionId: params.sessionId,
        turnId: "grok-review-turn-1",
      }),
    });
    const { threadUsageLedger } = registryModules(registry);
    try {
      const review = await registry.startReview({
        backend: acpBackendId,
        threadId: parentThreadId,
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      });
      const monitorId = `review:${review.turnId}`;
      await registry.publishLocalEvent({
        backend: acpBackendId,
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: review.reviewThreadId,
            turnId: review.turnId,
            model: "grok-4",
            tokenUsage: {
              total: { inputTokens: 2_500, cachedInputTokens: 500, outputTokens: 120 },
              last: { inputTokens: 2_500, cachedInputTokens: 500, outputTokens: 120 },
            },
          },
        },
      });
      // Still in memory (not yet written to SQLite).
      expect(
        (await store.readThreadPricing({ backend: acpBackendId, threadId: parentThreadId })).lines,
      ).toEqual([]);
      // Live reads on non-Token-Miser backend still see both pricing and card usage.
      expect(
        (await threadUsageLedger.readThreadPricingWithLiveTokenMiser({
          backend: acpBackendId,
          threadId: parentThreadId,
        })).lines.find((line) => line.sourceItemId === monitorId),
      ).toMatchObject({ inputTokens: 2_500, outputTokens: 120 });
      const liveDisplay = await registry.readThread({
        backend: acpBackendId,
        threadId: parentThreadId,
        display: { resource: "pricing" },
      });
      expect(liveDisplay.display?.pricing?.summary?.totalTokens).toBe(2_620);
      const liveCardDisplay = await registry.readThread({
        backend: acpBackendId,
        threadId: parentThreadId,
        display: { resource: "subagent", monitorId },
      });
      expect(liveCardDisplay.display?.subAgent?.monitorUsage?.tokenUsage)
        .toMatchObject({ inputTokens: 2_500, outputTokens: 120 });

      await registry.publishLocalEvent({
        backend: acpBackendId,
        notification: {
          method: "turn/completed",
          params: {
            threadId: review.reviewThreadId,
            turnId: review.turnId,
            turn: {
              id: review.turnId,
              status: "completed",
              output: [{
                type: "text",
                text: JSON.stringify({
                  findings: [],
                  overall_correctness: "patch is correct",
                  overall_explanation: "Clean.",
                  overall_confidence_score: 0.99,
                }),
              }],
            },
          },
        },
      });

      const storedLine = (await store.readThreadPricing({
        backend: acpBackendId,
        threadId: parentThreadId,
      })).lines.find((line) => line.sourceItemId === monitorId);
      expect(storedLine).toMatchObject({ inputTokens: 2_500, outputTokens: 120 });
      const activity = await registry.readUsageActivity({
        from: Date.now() - 60_000,
        to: Date.now() + 60_000,
      });
      expect(activity.rows.find((row) => row.line.usageLineId === storedLine!.usageLineId)?.line)
        .toMatchObject({ inputTokens: 2_500, outputTokens: 120 });
    } finally {
      await registry.close();
      stateDb.close();
    }
  });

  it("pinned: emits thread/subAgents/updated with navigationChanged=false when buffering live review and monitor usage", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    let startedThreads = 0;
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "model/list"] },
      models: TEST_TASK_MONITOR_MODELS,
    });
    codexClient.startThread = async () => {
      startedThreads += 1;
      return { threadId: startedThreads === 1 ? "notify-review-child" : "notify-monitor-child" };
    };
    codexClient.startTurn = async ({ threadId }) => ({
      threadId,
      turnId: threadId === "notify-review-child" ? "notify-review-turn" : "notify-monitor-turn",
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      resolveManagedReviewEnabled: () => true,
      runningTurnShutdownStopTimeoutMs: 10,
    });
    const subAgentEvents: Array<{ threadId: string; navigationChanged?: unknown }> = [];
    registry.onEvent((event) => {
      if (event.notification.method === "thread/subAgents/updated") {
        subAgentEvents.push({
          threadId: event.notification.params.threadId,
          navigationChanged: event.notification.params.navigationChanged,
        });
      }
    });
    try {
      const review = await registry.startReview({
        runMode: "pwragent-sub-agent",
        backend: "codex",
        threadId: "notify-parent",
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      });
      await codexClient.emit({
        method: "turn/started",
        params: {
          threadId: "notify-parent",
          turnId: "notify-parent-turn",
          turn: { id: "notify-parent-turn", status: "inProgress" },
        },
      });
      await codexClient.emitRequest({
        method: "item/tool/call",
        params: {
          threadId: "notify-parent",
          turnId: "notify-parent-turn",
          callId: "call-notify-monitor",
          requestId: "call-notify-monitor",
          namespace: "pwragent_task_monitors",
          tool: "create_monitor_delegation",
          arguments: {
            task: "Watch CI.",
            finalHandoffPrompt: "Report CI.",
          },
        },
      } as AppServerPendingRequestNotification);
      subAgentEvents.length = 0;

      await codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          model: "gpt-5.5",
          tokenUsage: {
            total: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
            last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
          },
        },
      });
      await codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "notify-monitor-child",
          turnId: "notify-monitor-turn",
          tokenUsage: {
            total: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 40 },
            last: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 40 },
          },
        },
      });

      expect(subAgentEvents).toEqual([
        { threadId: "notify-parent", navigationChanged: false },
        { threadId: "notify-parent", navigationChanged: false },
      ]);
    } finally {
      await registry.close();
      stateDb.close();
    }
  });

  it.each([
    ["interruptTurn emits turn/cancelled before resolving", true],
    ["interruptTurn resolves without turn/cancelled", false],
  ] as const)(
    "pinned: stopSubAgent on an active managed review preserves monitorUsage and flushes usage lines (%s)",
    async (_label, emitCancelledDuringInterrupt) => {
      const stateDb = openInMemoryStateDb();
      const store = new SqliteOverlayStore(stateDb);
      const codexClient = new MockBackendClient({
        initializeResult: { methods: ["thread/start", "turn/start", "turn/interrupt"] },
        startThreadResult: { threadId: "stop-review-child" },
        startTurnResults: [{ threadId: "stop-review-child", turnId: "stop-review-turn" }],
      });
      codexClient.interruptTurn = async ({ threadId, turnId }) => {
        if (emitCancelledDuringInterrupt) {
          await codexClient.emit({
            method: "turn/cancelled",
            params: {
              threadId,
              turnId,
              turn: { id: turnId, status: "cancelled" },
            },
          });
        }
        return { threadId, turnId };
      };
      const registry = createDesktopBackendRegistry({
        codexClient,
        overlayStore: store,
        resolveManagedReviewEnabled: () => true,
        runningTurnShutdownStopTimeoutMs: 10,
      });
      try {
        const review = await registry.startReview({
          runMode: "pwragent-sub-agent",
          backend: "codex",
          threadId: "stop-review-parent",
          target: { type: "baseBranch", branch: "main" },
          delivery: "inline",
        });
        const monitorId = `review:${review.turnId}`;
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: review.reviewThreadId,
            turnId: review.turnId,
            model: "gpt-5.5",
            tokenUsage: {
              total: { inputTokens: 3_500, cachedInputTokens: 500, outputTokens: 175 },
              last: { inputTokens: 3_500, cachedInputTokens: 500, outputTokens: 175 },
            },
          },
        });

        await registry.stopSubAgent({
          backend: "codex",
          threadId: "stop-review-parent",
          monitorId,
        });

        const storedCard = await store.getThreadSubAgent({
          backend: "codex",
          threadId: "stop-review-parent",
          monitorId,
        });
        expect(storedCard).toMatchObject({
          monitorId,
          status: "cancelled",
          outcome: "cancelled",
          monitorUsage: {
            tokenUsage: expect.objectContaining({ inputTokens: 3_500, outputTokens: 175 }),
          },
        });
        const storedLine = (await store.readThreadPricing({
          backend: "codex",
          threadId: "stop-review-parent",
        })).lines.find((line) => line.sourceItemId === monitorId);
        expect(storedLine).toMatchObject({
          inputTokens: 3_500,
          outputTokens: 175,
          priceStatus: "priced",
        });
        const activity = await registry.readUsageActivity({
          from: Date.now() - 60_000,
          to: Date.now() + 60_000,
        });
        expect(activity.rows.find((row) => row.line.usageLineId === storedLine!.usageLineId)?.line)
          .toMatchObject({ inputTokens: 3_500, outputTokens: 175 });
      } finally {
        await registry.close();
        stateDb.close();
      }
    },
  );

  it("pinned: markLiveTaskMonitorCardPersisted with undefined usage does not clear cardDirty when newer usage is buffered", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start"] },
      startThreadResult: { threadId: "dirty-review-child" },
      startTurnResults: [{ threadId: "dirty-review-child", turnId: "dirty-review-turn" }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      resolveManagedReviewEnabled: () => true,
      runningTurnShutdownStopTimeoutMs: 10,
    });
    const { subAgentMonitorService } = registryModules(registry);
    let closed = false;
    try {
      const review = await registry.startReview({
        runMode: "pwragent-sub-agent",
        backend: "codex",
        threadId: "dirty-parent",
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      });
      const monitorId = `review:${review.turnId}`;
      await codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          model: "gpt-5.5",
          tokenUsage: {
            total: { inputTokens: 2_000, cachedInputTokens: 0, outputTokens: 100 },
            last: { inputTokens: 2_000, cachedInputTokens: 0, outputTokens: 100 },
          },
        },
      });
      // Simulate an earlier pre-usage card write completing after streaming usage buffered.
      subAgentMonitorService.markLiveTaskMonitorCardPersisted({
        parentBackend: "codex",
        parentThreadId: "dirty-parent",
        monitorId,
        monitorUsage: undefined,
      });

      await registry.close();
      closed = true;

      const storedCard = await store.getThreadSubAgent({
        backend: "codex",
        threadId: "dirty-parent",
        monitorId,
      });
      expect(storedCard?.monitorUsage?.tokenUsage).toMatchObject({
        inputTokens: 2_000,
        outputTokens: 100,
      });
    } finally {
      if (!closed) {
        await registry.close();
      }
      stateDb.close();
    }
  });

  it("pinned: usage arriving during finishTaskMonitorDelegation is persisted immediately rather than stranded until shutdown", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "model/list"] },
      models: TEST_TASK_MONITOR_MODELS,
      startThreadResult: { threadId: "finishing-monitor-child" },
      startTurnResults: [{ threadId: "finishing-monitor-child", turnId: "finishing-monitor-turn" }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      runningTurnShutdownStopTimeoutMs: 10,
    });
    const { subAgentMonitorService } = registryModules(registry);
    try {
      await codexClient.emit({
        method: "turn/started",
        params: {
          threadId: "finishing-parent",
          turnId: "finishing-parent-turn",
          turn: { id: "finishing-parent-turn", status: "inProgress" },
        },
      });
      const delegationResponse = await codexClient.emitRequest({
        method: "item/tool/call",
        params: {
          threadId: "finishing-parent",
          turnId: "finishing-parent-turn",
          callId: "call-finishing-create",
          requestId: "call-finishing-create",
          namespace: "pwragent_task_monitors",
          tool: "create_monitor_delegation",
          arguments: {
            task: "Watch CI.",
            finalHandoffPrompt: "Report CI.",
          },
        },
      } as AppServerPendingRequestNotification);
      const monitorId = JSON.parse(
        (delegationResponse as { contentItems: Array<{ text: string }> })
          .contentItems[0]?.text ?? "{}",
      ).monitorId as string;

      // Finish the parent turn so the monitor fallback can wake the parent directly.
      await codexClient.emit({
        method: "turn/completed",
        params: {
          threadId: "finishing-parent",
          turnId: "finishing-parent-turn",
          turn: { id: "finishing-parent-turn", status: "completed", output: [] },
        },
      });
      // Initial streaming update buffered before fallback finalization.
      await codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "finishing-monitor-child",
          turnId: "finishing-monitor-turn",
          tokenUsage: {
            total: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
            last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
          },
        },
      });

      // Pause inside finishTaskMonitorDelegation after the terminal flush/card write
      // and before taskMonitorDelegations.delete.
      const wakeGate = createDeferred<void>();
      const wakeReached = createDeferred<void>();
      const realStartTurn = codexClient.startTurn.bind(codexClient);
      codexClient.startTurn = async (params) => {
        if (params.threadId === "finishing-parent") {
          wakeReached.resolve();
          await wakeGate.promise;
        }
        return await realStartTurn(params);
      };

      const record = subAgentMonitorService.taskMonitorDelegationRecords.get(monitorId)!;
      record.recoveryAttempted = true;
      const fallbackDone = codexClient.emit({
        method: "turn/completed",
        params: {
          threadId: "finishing-monitor-child",
          turnId: "finishing-monitor-turn",
          turn: { id: "finishing-monitor-turn", status: "completed", output: [] },
        },
      });
      await wakeReached.promise;

      // Usage arrives while finishTaskMonitorDelegation is awaiting parent wake.
      await codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "finishing-monitor-child",
          turnId: "finishing-monitor-turn",
          tokenUsage: {
            total: { inputTokens: 2_500, cachedInputTokens: 0, outputTokens: 125 },
            last: { inputTokens: 1_500, cachedInputTokens: 0, outputTokens: 75 },
          },
        },
      });
      wakeGate.resolve();
      await fallbackDone;

      // Must be persisted immediately without waiting for registry.close().
      const storedLine = (await store.readThreadPricing({
        backend: "codex",
        threadId: "finishing-parent",
      })).lines.find((line) => line.sourceItemId === monitorId);
      expect(storedLine).toMatchObject({ inputTokens: 2_500, outputTokens: 125 });
      const storedCard = await store.getThreadSubAgent({
        backend: "codex",
        threadId: "finishing-parent",
        monitorId,
      });
      expect(storedCard).toMatchObject({
        status: "failure",
        monitorUsage: {
          tokenUsage: expect.objectContaining({ inputTokens: 2_500, outputTokens: 125 }),
        },
      });
      const activity = await registry.readUsageActivity({
        from: Date.now() - 60_000,
        to: Date.now() + 60_000,
      });
      expect(activity.rows.find((row) => row.line.usageLineId === storedLine!.usageLineId)?.line)
        .toMatchObject({ inputTokens: 2_500, outputTokens: 125 });
    } finally {
      await registry.close();
      stateDb.close();
    }
  });

  it("pinned: immediate fallback ignores stale older sequence when newer usage remains buffered after transient flush failure", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start"] },
      startThreadResult: { threadId: "stale-fb-review-child" },
      startTurnResults: [{ threadId: "stale-fb-review-child", turnId: "stale-fb-review-turn" }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      resolveManagedReviewEnabled: () => true,
      runningTurnShutdownStopTimeoutMs: 10,
    });
    const { threadUsageLedger } = registryModules(registry);
    const firstAccount = createDeferred<string | undefined>();
    const secondAccount = createDeferred<string | undefined>();
    let accountCalls = 0;
    vi.spyOn(threadUsageLedger, "usageAccountForTurn").mockImplementation(async () => {
      accountCalls += 1;
      return accountCalls === 1 ? await firstAccount.promise : await secondAccount.promise;
    });
    let closed = false;
    try {
      const review = await registry.startReview({
        runMode: "pwragent-sub-agent",
        backend: "codex",
        threadId: "stale-fb-parent",
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      });
      const monitorId = `review:${review.turnId}`;

      // Event 1 (seq=1, 1,000 tokens) stalls in usageAccountForTurn.
      const firstUsage = codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          model: "gpt-5.5",
          tokenUsage: {
            total: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
            last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
          },
        },
      });
      // Event 2 (seq=2, 2,000 tokens) resolves and buffers.
      const secondUsage = codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          model: "gpt-5.5",
          tokenUsage: {
            total: { inputTokens: 2_000, cachedInputTokens: 0, outputTokens: 100 },
            last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
          },
        },
      });
      secondAccount.resolve("acct-1");
      await secondUsage;

      // Transient SQLite failures on terminal + post-finishReview flushes leave seq=2 buffered.
      const realUpsert = store.upsertThreadUsageLines.bind(store);
      let failRemaining = 2;
      vi.spyOn(store, "upsertThreadUsageLines").mockImplementation(async (params) => {
        if (failRemaining > 0) {
          failRemaining -= 1;
          throw new Error("SQLITE_BUSY simulated");
        }
        return await realUpsert(params);
      });

      // Terminal finishes the review card with 2,000 tokens (while seq=1 is still awaiting).
      await registryModules(registry).subAgentMonitorService.persistLiveTaskMonitorUsage({
        backend: "codex",
        threadId: review.reviewThreadId,
        turnId: review.turnId,
        persistCards: false,
      });
      await registryModules(registry).managedReviewService.completeReviewSubAgent({
        backend: "codex",
        threadId: review.reviewThreadId,
        turnId: review.turnId,
        method: "turn/completed",
      });

      // Now stale event 1 (seq=1) resumes, sees review is no longer active, and enters
      // persistImmediateReviewUsage — it must NOT overwrite the 2,000-token card or line.
      firstAccount.resolve("acct-1");
      await firstUsage;

      expect(await store.getThreadSubAgent({
        backend: "codex",
        threadId: "stale-fb-parent",
        monitorId,
      })).toMatchObject({
        status: "success",
        monitorUsage: {
          tokenUsage: expect.objectContaining({ inputTokens: 2_000, outputTokens: 100 }),
        },
      });

      await registry.close();
      closed = true;

      expect(
        (await store.readThreadPricing({ backend: "codex", threadId: "stale-fb-parent" }))
          .lines.find((line) => line.sourceItemId === monitorId),
      ).toMatchObject({ inputTokens: 2_000, outputTokens: 100 });
      expect(await store.getThreadSubAgent({
        backend: "codex",
        threadId: "stale-fb-parent",
        monitorId,
      })).toMatchObject({
        status: "success",
        monitorUsage: {
          tokenUsage: expect.objectContaining({ inputTokens: 2_000, outputTokens: 100 }),
        },
      });
    } finally {
      vi.restoreAllMocks();
      if (!closed) {
        await registry.close();
      }
      stateDb.close();
    }
  });

  it("clears stale buffered monitorUsage when a newer totalUsage snapshot is persisted at completion", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const acpBackendId = "acp:grok" as AcpBackendId;
    const parentThreadId = "acp-mon-parent";
    const sessions: AcpSessionMetadata[] = [{
      backendId: acpBackendId,
      sessionId: parentThreadId,
      title: "ACP monitor parent",
      cwd: "/repo/worktree",
      createdAt: 1_000,
      updatedAt: 1_000,
      executionMode: "default",
      status: "idle",
    }];
    const { registry } = createKimiAcpRegistry({
      acpBackendId,
      overlayStore: store,
      sessionId: parentThreadId,
      sessions,
      startPrompt: (params) => ({
        sessionId: params.sessionId,
        turnId: "acp-mon-turn",
      }),
    });
    const { subAgentMonitorService, threadUsageLedger } = registryModules(registry);
    let closed = false;
    try {
      await registry.publishLocalEvent({
        backend: acpBackendId,
        notification: {
          method: "turn/started",
          params: {
            threadId: parentThreadId,
            turnId: "acp-mon-parent-turn",
            turn: { id: "acp-mon-parent-turn", status: "inProgress" },
          },
        },
      });
      const delegationResponse = await subAgentMonitorService.handleAgentTaskMonitorRequest({
        operation: "create_monitor_delegation",
        context: {
          backend: acpBackendId,
          threadId: parentThreadId,
          turnId: "acp-mon-parent-turn",
        },
        args: {
          task: "Watch build",
          finalHandoffPrompt: "Report build status.",
        },
      });
      expect(delegationResponse.ok).toBe(true);
      if (
        !delegationResponse.ok
        || !("monitorThreadId" in delegationResponse.data)
        || !delegationResponse.data.monitorThreadId
        || !delegationResponse.data.monitorTurnId
      ) {
        throw new Error("Expected monitor delegation creation to succeed");
      }
      const monitorId = delegationResponse.data.monitorId;
      const monitorThreadId = delegationResponse.data.monitorThreadId;
      const monitorTurnId = delegationResponse.data.monitorTurnId;

      // Event 1: last-only usage buffers usage1 (1,000 input / 50 output).
      await registry.publishLocalEvent({
        backend: acpBackendId,
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: monitorThreadId,
            turnId: monitorTurnId,
            model: "grok-4",
            tokenUsage: {
              last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
            },
          },
        },
      });
      // Event 2: totalUsage updates monitorRecord.latestUsage to usage2 (2,500 input / 150 output)
      // and returns early (!shouldPersistUsage).
      await registry.publishLocalEvent({
        backend: acpBackendId,
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: monitorThreadId,
            turnId: monitorTurnId,
            model: "grok-4",
            tokenUsage: {
              total: { inputTokens: 3_500, cachedInputTokens: 0, outputTokens: 200 },
              last: { inputTokens: 2_500, cachedInputTokens: 0, outputTokens: 150 },
            },
          },
        },
      });

      // Live read must already show usage2, not stale usage1.
      const liveCards = threadUsageLedger.mergeLiveTokenMiserSubAgents(
        parentThreadId,
        await store.getThreadSubAgents({ backend: acpBackendId, threadId: parentThreadId, monitorIds: [monitorId] }),
        acpBackendId,
      );
      expect(liveCards.find((card) => card.monitorId === monitorId)?.monitorUsage?.tokenUsage)
        .toMatchObject({ inputTokens: 2_500, outputTokens: 150 });

      // Completing the monitor writes usage2 and runs the post-delete safety flush;
      // SQLite must keep usage2 and clear the buffered entry.
      await subAgentMonitorService.handleAgentTaskMonitorRequest({
        operation: "complete_monitoring",
        context: {
          backend: acpBackendId,
          threadId: monitorThreadId,
          turnId: monitorTurnId,
        },
        args: {
          monitorId,
          outcome: "success",
          summary: "Build green",
        },
      });
      expect(subAgentMonitorService.liveTaskMonitorUsageIds(acpBackendId, parentThreadId)).toEqual([]);
      expect(await store.getThreadSubAgent({
        backend: acpBackendId,
        threadId: parentThreadId,
        monitorId,
      })).toMatchObject({
        status: "success",
        monitorUsage: {
          tokenUsage: expect.objectContaining({ inputTokens: 2_500, outputTokens: 150 }),
        },
      });

      await registry.close();
      closed = true;

      expect(await store.getThreadSubAgent({
        backend: acpBackendId,
        threadId: parentThreadId,
        monitorId,
      })).toMatchObject({
        status: "success",
        monitorUsage: {
          tokenUsage: expect.objectContaining({ inputTokens: 2_500, outputTokens: 150 }),
        },
      });
    } finally {
      if (!closed) {
        await registry.close();
      }
      stateDb.close();
    }
  });

  it("clears stale buffered review monitorUsage when a newer async usage event resolves across review terminal", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start"] },
      startThreadResult: { threadId: "stale-rev-child" },
      startTurnResults: [{ threadId: "stale-rev-child", turnId: "stale-rev-turn" }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      resolveManagedReviewEnabled: () => true,
      runningTurnShutdownStopTimeoutMs: 10,
    });
    const { managedReviewService, subAgentMonitorService, threadUsageLedger } = registryModules(registry);
    const secondAccount = createDeferred<string | undefined>();
    let accountCalls = 0;
    vi.spyOn(threadUsageLedger, "usageAccountForTurn").mockImplementation(async () => {
      accountCalls += 1;
      return accountCalls === 1 ? "acct-1" : await secondAccount.promise;
    });
    let closed = false;
    try {
      const review = await registry.startReview({
        runMode: "pwragent-sub-agent",
        backend: "codex",
        threadId: "stale-rev-parent",
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      });
      const monitorId = `review:${review.turnId}`;

      // Event 1 (seq=1, 1,000 tokens) buffers.
      await codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          model: "gpt-5.5",
          tokenUsage: {
            total: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
            last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
          },
        },
      });

      // Event 2 (seq=2, 2,000 tokens) synchronously sets latestUsage=usage2 and stalls in usageAccountForTurn.
      const secondUsage = codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          model: "gpt-5.5",
          tokenUsage: {
            total: { inputTokens: 2_000, cachedInputTokens: 0, outputTokens: 100 },
            last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
          },
        },
      });

      // Terminal flushes line1 (persistCards: false), then completeReviewSubAgent persists usage2.
      await subAgentMonitorService.persistLiveTaskMonitorUsage({
        backend: "codex",
        threadId: review.reviewThreadId,
        turnId: review.turnId,
        persistCards: false,
      });
      await managedReviewService.completeReviewSubAgent({
        backend: "codex",
        threadId: review.reviewThreadId,
        turnId: review.turnId,
        method: "turn/completed",
      });

      // Event 2 resumes into persistImmediateReviewUsage and writes line2.
      secondAccount.resolve("acct-1");
      await secondUsage;

      // No stale usage1 entry may remain buffered, and shutdown must not regress SQLite.
      expect(subAgentMonitorService.liveTaskMonitorUsageIds("codex", "stale-rev-parent")).toEqual([]);
      const liveCardsBeforeClose = threadUsageLedger.mergeLiveTokenMiserSubAgents(
        "stale-rev-parent",
        await store.getThreadSubAgents({ backend: "codex", threadId: "stale-rev-parent", monitorIds: [monitorId] }),
        "codex",
      );
      expect(liveCardsBeforeClose.find((card) => card.monitorId === monitorId)?.monitorUsage?.tokenUsage)
        .toMatchObject({ inputTokens: 2_000, outputTokens: 100 });

      await registry.close();
      closed = true;

      expect(await store.getThreadSubAgent({
        backend: "codex",
        threadId: "stale-rev-parent",
        monitorId,
      })).toMatchObject({
        status: "success",
        monitorUsage: {
          tokenUsage: expect.objectContaining({ inputTokens: 2_000, outputTokens: 100 }),
        },
      });
      expect(
        (await store.readThreadPricing({ backend: "codex", threadId: "stale-rev-parent" }))
          .lines.find((line) => line.sourceItemId === monitorId),
      ).toMatchObject({ inputTokens: 2_000, outputTokens: 100 });
    } finally {
      vi.restoreAllMocks();
      if (!closed) {
        await registry.close();
      }
      stateDb.close();
    }
  });

  it("serializes persistTaskMonitorSubAgent so immediate usage cannot clobber terminal card status back to running", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "model/list"] },
      models: TEST_TASK_MONITOR_MODELS,
      startThreadResult: { threadId: "race-mon-child" },
      startTurnResults: [{ threadId: "race-mon-child", turnId: "race-mon-turn" }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      runningTurnShutdownStopTimeoutMs: 10,
    });
    const { threadUsageLedger } = registryModules(registry);
    const usageAccount = createDeferred<string | undefined>();
    vi.spyOn(threadUsageLedger, "usageAccountForTurn").mockImplementation(async () => await usageAccount.promise);
    let closed = false;
    try {
      await codexClient.emit({
        method: "turn/started",
        params: {
          threadId: "race-mon-parent",
          turnId: "race-mon-parent-turn",
          turn: { id: "race-mon-parent-turn", status: "inProgress" },
        },
      });
      const delegationResponse = await codexClient.emitRequest({
        method: "item/tool/call",
        params: {
          threadId: "race-mon-parent",
          turnId: "race-mon-parent-turn",
          callId: "call-race-mon-create",
          requestId: "call-race-mon-create",
          namespace: "pwragent_task_monitors",
          tool: "create_monitor_delegation",
          arguments: {
            task: "Watch deploy",
            finalHandoffPrompt: "Report deploy.",
          },
        },
      } as AppServerPendingRequestNotification);
      const monitorId = JSON.parse(
        (delegationResponse as { contentItems: Array<{ text: string }> })
          .contentItems[0]?.text ?? "{}",
      ).monitorId as string;

      // Start a streaming usage event that pauses in usageAccountForTurn.
      const pendingUsage = codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "race-mon-child",
          turnId: "race-mon-turn",
          model: "gpt-5.5",
          tokenUsage: {
            total: { inputTokens: 1_500, cachedInputTokens: 0, outputTokens: 75 },
            last: { inputTokens: 1_500, cachedInputTokens: 0, outputTokens: 75 },
          },
        },
      });

      // Pause the terminal persistTaskMonitorSubAgent right after its getThreadSubAgent read.
      const realGet = store.getThreadSubAgent.bind(store);
      const terminalReadEntered = createDeferred<void>();
      const releaseTerminalRead = createDeferred<void>();
      let pausedOnce = false;
      vi.spyOn(store, "getThreadSubAgent").mockImplementation(async (params) => {
        const result = await realGet(params);
        if (!pausedOnce && params.monitorId === monitorId && result?.status === "running") {
          pausedOnce = true;
          terminalReadEntered.resolve();
          await releaseTerminalRead.promise;
        }
        return result;
      });

      const completionPromise = codexClient.emitRequest({
        method: "item/tool/call",
        params: {
          threadId: "race-mon-child",
          turnId: "race-mon-turn",
          callId: "call-race-mon-complete",
          requestId: "call-race-mon-complete",
          namespace: "pwragent_task_monitors",
          tool: "complete_monitoring",
          arguments: {
            monitorId,
            outcome: "success",
            summary: "Deploy succeeded",
          },
        },
      } as AppServerPendingRequestNotification);
      await terminalReadEntered.promise;

      // Resume the usage event while the terminal card write holds the card lock.
      usageAccount.resolve("acct-1");
      await Promise.resolve();
      await Promise.resolve();

      // Release the terminal card write; the queued usage write must read the terminal
      // card rather than the stale "running" card.
      releaseTerminalRead.resolve();
      await Promise.all([completionPromise, pendingUsage]);

      expect(await store.getThreadSubAgent({
        backend: "codex",
        threadId: "race-mon-parent",
        monitorId,
      })).toMatchObject({
        status: "success",
        outcome: "success",
        lastMessage: "Deploy succeeded",
        monitorUsage: {
          tokenUsage: expect.objectContaining({ inputTokens: 1_500, outputTokens: 75 }),
        },
      });
    } finally {
      vi.restoreAllMocks();
      if (!closed) {
        await registry.close();
        closed = true;
      }
      stateDb.close();
    }
  });

  it("flushes review usage buffered between usage-terminal flush and completeReviewSubAgent finishReview", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start"] },
      startThreadResult: { threadId: "gap-rev-child" },
      startTurnResults: [{ threadId: "gap-rev-child", turnId: "gap-rev-turn" }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      resolveManagedReviewEnabled: () => true,
      runningTurnShutdownStopTimeoutMs: 10,
    });
    const { managedReviewService, subAgentMonitorService } = registryModules(registry);
    let closed = false;
    try {
      const review = await registry.startReview({
        runMode: "pwragent-sub-agent",
        backend: "codex",
        threadId: "gap-rev-parent",
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      });
      const monitorId = `review:${review.turnId}`;

      // Event 1 buffers and flushes during usageObservers.terminal (persistCards: false).
      await codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          model: "gpt-5.5",
          tokenUsage: {
            total: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
            last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
          },
        },
      });
      await subAgentMonitorService.persistLiveTaskMonitorUsage({
        backend: "codex",
        threadId: review.reviewThreadId,
        turnId: review.turnId,
        persistCards: false,
      });

      // Event 2 arrives AFTER usage-terminal flush but BEFORE completeReviewSubAgent calls finishReview.
      await codexClient.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: review.reviewThreadId,
          turnId: review.turnId,
          model: "gpt-5.5",
          tokenUsage: {
            total: { inputTokens: 2_500, cachedInputTokens: 0, outputTokens: 150 },
            last: { inputTokens: 1_500, cachedInputTokens: 0, outputTokens: 100 },
          },
        },
      });

      // completeReviewSubAgent finishes the review, persists the card, and flushes any gap usage.
      await managedReviewService.completeReviewSubAgent({
        backend: "codex",
        threadId: review.reviewThreadId,
        turnId: review.turnId,
        method: "turn/completed",
      });

      // BEFORE shutdown: nothing remains buffered, and SQLite pricing + readUsageActivity already have Event 2.
      expect(subAgentMonitorService.liveTaskMonitorUsageIds("codex", "gap-rev-parent")).toEqual([]);
      expect(subAgentMonitorService.hasLiveTaskMonitorPricingLines("codex", "gap-rev-parent")).toBe(false);
      expect(
        (await store.readThreadPricing({ backend: "codex", threadId: "gap-rev-parent" }))
          .lines.find((line) => line.sourceItemId === monitorId),
      ).toMatchObject({ inputTokens: 2_500, outputTokens: 150 });
      const now = Date.now();
      const activity = await store.readUsageActivity({ from: now - 60_000, to: now + 60_000 });
      expect(activity.rows.find((row) => row.line.sourceItemId === monitorId)?.line)
        .toMatchObject({ inputTokens: 2_500, outputTokens: 150 });
      expect(await store.getThreadSubAgent({
        backend: "codex",
        threadId: "gap-rev-parent",
        monitorId,
      })).toMatchObject({
        status: "success",
        monitorUsage: {
          tokenUsage: expect.objectContaining({ inputTokens: 2_500, outputTokens: 150 }),
        },
      });
    } finally {
      if (!closed) {
        await registry.close();
        closed = true;
      }
      stateDb.close();
    }
  });
});
