import { rmSync } from "node:fs";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import {
  measureSqliteWrites,
  resetSqliteWriteMetrics,
  SQLITE_WRITE_METRICS_ENV,
} from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { MockBackendClient, TEST_TASK_MONITOR_MODELS } from "./helpers/backend-registry-fixture";
import { createTempStateDb } from "./sqlite-test-utils";

describe("buffered managed review and task monitor streaming usage write budgets", () => {
  let stateDb: StateDb;
  let store: SqliteOverlayStore;
  let tempDir: string;

  beforeEach(() => {
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const fixture = createTempStateDb("pwragent-subagent-usage-budget-");
    tempDir = fixture.tempDir;
    stateDb = StateDb.open(fixture.dbPath);
    store = new SqliteOverlayStore(stateDb);
    resetSqliteWriteMetrics();
  });

  afterEach(() => {
    delete process.env[SQLITE_WRITE_METRICS_ENV];
    stateDb.close();
    rmSync(tempDir, { recursive: true, force: true });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ["in one burst", 0],
    ["a second or more apart", 1_100],
  ] as const)(
    "buffers 30 streaming usage updates for an active managed review, updates %s",
    async (_case, gapMs) => {
      vi.useFakeTimers();
      const codexClient = new MockBackendClient({
        initializeResult: { methods: ["thread/start", "turn/start"] },
        startThreadResult: { threadId: "managed-review-child" },
      });
      const registry = createDesktopBackendRegistry({
        codexClient,
        overlayStore: store,
        resolveManagedReviewEnabled: () => true,
      });
      const { threadUsageLedger } = registryModules(registry);
      try {
        const response = await registry.startReview({
          runMode: "pwragent-sub-agent",
          backend: "codex",
          threadId: "thread-parent",
          target: { type: "baseBranch", branch: "main" },
          delivery: "inline",
        });
        const monitorId = `review:${response.turnId}`;
        stateDb.raw.pragma("wal_autocheckpoint=0");
        stateDb.raw.pragma("wal_checkpoint(TRUNCATE)");
        resetSqliteWriteMetrics();

        const { writes } = await measureSqliteWrites(async () => {
          for (let step = 1; step <= 30; step += 1) {
            await codexClient.emit({
              method: "thread/tokenUsage/updated",
              params: {
                threadId: response.reviewThreadId,
                turnId: response.turnId,
                model: "gpt-5.5",
                tokenUsage: {
                  total: {
                    inputTokens: step * 1_000,
                    cachedInputTokens: step * 200,
                    outputTokens: step * 50,
                    reasoningOutputTokens: step * 10,
                  },
                  last: {
                    inputTokens: 1_000,
                    cachedInputTokens: 200,
                    outputTokens: 50,
                    reasoningOutputTokens: 10,
                  },
                },
              },
            });
            if (gapMs > 0) {
              await vi.advanceTimersByTimeAsync(gapMs);
            }
          }

          // Streaming updates stay in memory until turn end; live reads stay current.
          const storedCardBefore = await store.getThreadSubAgent({
            backend: "codex",
            threadId: "thread-parent",
            monitorId,
          });
          expect(storedCardBefore?.monitorUsage).toBeUndefined();
          expect(
            (await store.readThreadPricing({ backend: "codex", threadId: "thread-parent" })).lines,
          ).toEqual([]);
          expect(
            (await threadUsageLedger.readThreadPricingWithLiveTokenMiser({
              backend: "codex",
              threadId: "thread-parent",
            })).lines.find((line) => line.sourceItemId === monitorId),
          ).toMatchObject({
            model: "gpt-5.5",
            priceStatus: "priced",
            inputTokens: 30_000,
            cachedInputTokens: 6_000,
            outputTokens: 1_500,
          });
          expect(
            threadUsageLedger.mergeLiveTokenMiserSubAgents("thread-parent", [storedCardBefore!])[0],
          ).toMatchObject({
            monitorId,
            monitorUsage: {
              tokenUsage: expect.objectContaining({
                inputTokens: 30_000,
                outputTokens: 1_500,
              }),
            },
          });

          await codexClient.emit({
            method: "turn/completed",
            params: {
              threadId: response.reviewThreadId,
              turnId: response.turnId,
              turn: {
                id: response.turnId,
                status: "completed",
                output: [{
                  type: "text",
                  text: JSON.stringify({
                    findings: [],
                    overall_correctness: "patch is correct",
                    overall_explanation: "No blocking findings.",
                    overall_confidence_score: 0.98,
                  }),
                }],
              },
            },
          });
        });

        const storedCard = await store.getThreadSubAgent({
          backend: "codex",
          threadId: "thread-parent",
          monitorId,
        });
        expect(storedCard).toMatchObject({
          monitorId,
          status: "success",
          monitorUsage: {
            tokenUsage: expect.objectContaining({
              inputTokens: 30_000,
              outputTokens: 1_500,
            }),
          },
        });
        const storedPricing = await store.readThreadPricing({
          backend: "codex",
          threadId: "thread-parent",
        });
        const livePricing = await threadUsageLedger.readThreadPricingWithLiveTokenMiser({
          backend: "codex",
          threadId: "thread-parent",
        });
        const reviewLine = storedPricing.lines.find((line) => line.sourceItemId === monitorId);
        expect(reviewLine).toMatchObject({
          model: "gpt-5.5",
          priceStatus: "priced",
          inputTokens: 30_000,
          cachedInputTokens: 6_000,
          outputTokens: 1_500,
        });
        expect(livePricing.lines.find((line) => line.sourceItemId === monitorId)).toMatchObject({
          usageLineId: reviewLine!.usageLineId,
          totalTokens: reviewLine!.totalTokens,
          totalCostMicros: reviewLine!.totalCostMicros,
        });
        const activity = await registry.readUsageActivity({
          from: Date.now() - 60_000,
          to: Date.now() + 60_000,
        });
        expect(activity.rows.find((row) => row.line.usageLineId === reviewLine!.usageLineId)?.line).toMatchObject({
          usageLineId: reviewLine!.usageLineId,
          inputTokens: 30_000,
          outputTokens: 1_500,
          totalTokens: reviewLine!.totalTokens,
          totalCostMicros: reviewLine!.totalCostMicros,
        });

        expectSqliteWriteBudget({
          scenario: gapMs > 0
            ? "managed-review-usage-spaced"
            : "managed-review-usage-burst",
          note: gapMs > 0
            ? "30 managed review streaming usage updates 1.1s apart plus turn/completed: 0 streaming commits and 3 terminal commits (usage line, terminal card, managed review entry); was 62 commits (~1.22 MB WAL)."
            : "30 managed review streaming usage updates in one burst plus turn/completed: 0 streaming commits and 3 terminal commits (usage line, terminal card, managed review entry); was 62 commits (~1.22 MB WAL).",
          writes,
        });
      } finally {
        vi.useRealTimers();
        await registry.close();
      }
    },
  );

  it.each([
    ["in one burst", 0],
    ["a second or more apart", 1_100],
  ] as const)(
    "buffers 30 streaming usage updates for an active task monitor, updates %s",
    async (_case, gapMs) => {
      vi.useFakeTimers();
      const codexClient = new MockBackendClient({
        initializeResult: { methods: ["thread/start", "turn/start", "model/list"] },
        models: TEST_TASK_MONITOR_MODELS,
        startThreadResult: { threadId: "monitor-thread" },
        startTurnResults: [{ threadId: "monitor-thread", turnId: "monitor-turn" }],
      });
      const registry = createDesktopBackendRegistry({
        codexClient,
        overlayStore: store,
      });
      const { threadUsageLedger } = registryModules(registry);
      try {
        await codexClient.emit({
          method: "turn/started",
          params: {
            threadId: "thread-parent",
            turnId: "turn-1",
            turn: { id: "turn-1", status: "inProgress" },
          },
        });
        const delegationResponse = await codexClient.emitRequest({
          method: "item/tool/call",
          params: {
            threadId: "thread-parent",
            turnId: "turn-1",
            callId: "call-1",
            requestId: "call-1",
            namespace: "pwragent_task_monitors",
            tool: "create_monitor_delegation",
            arguments: {
              task: "Watch PR #123 checks until they finish.",
              finalHandoffPrompt: "Tell me whether to merge.",
            },
          },
        } as AppServerPendingRequestNotification);
        const monitorId = JSON.parse(
          (delegationResponse as { contentItems: Array<{ text: string }> })
            .contentItems[0]?.text ?? "{}",
        ).monitorId as string;

        stateDb.raw.pragma("wal_autocheckpoint=0");
        stateDb.raw.pragma("wal_checkpoint(TRUNCATE)");
        resetSqliteWriteMetrics();

        const { writes } = await measureSqliteWrites(async () => {
          for (let step = 1; step <= 30; step += 1) {
            await codexClient.emit({
              method: "thread/tokenUsage/updated",
              params: {
                threadId: "monitor-thread",
                turnId: "monitor-turn",
                tokenUsage: {
                  total: {
                    inputTokens: step * 1_000,
                    cachedInputTokens: step * 200,
                    outputTokens: step * 50,
                    reasoningOutputTokens: step * 10,
                  },
                  last: {
                    inputTokens: 1_000,
                    cachedInputTokens: 200,
                    outputTokens: 50,
                    reasoningOutputTokens: 10,
                  },
                },
              },
            });
            if (gapMs > 0) {
              await vi.advanceTimersByTimeAsync(gapMs);
            }
          }

          const storedCardBefore = await store.getThreadSubAgent({
            backend: "codex",
            threadId: "thread-parent",
            monitorId,
          });
          expect(storedCardBefore?.monitorUsage).toBeUndefined();
          expect(
            (await store.readThreadPricing({ backend: "codex", threadId: "thread-parent" })).lines,
          ).toEqual([]);
          expect(
            (await threadUsageLedger.readThreadPricingWithLiveTokenMiser({
              backend: "codex",
              threadId: "thread-parent",
            })).lines.find((line) => line.sourceItemId === monitorId),
          ).toMatchObject({
            priceStatus: "priced",
            inputTokens: 30_000,
            cachedInputTokens: 6_000,
            outputTokens: 1_500,
          });
          expect(
            threadUsageLedger.mergeLiveTokenMiserSubAgents("thread-parent", [storedCardBefore!])[0],
          ).toMatchObject({
            monitorId,
            monitorUsage: {
              tokenUsage: expect.objectContaining({
                inputTokens: 30_000,
                outputTokens: 1_500,
              }),
            },
          });

          await codexClient.emitRequest({
            method: "item/tool/call",
            params: {
              threadId: "monitor-thread",
              turnId: "monitor-turn",
              callId: "call-complete",
              requestId: "call-complete",
              namespace: "pwragent_task_monitors",
              tool: "complete_monitoring",
              arguments: {
                monitorId,
                outcome: "success",
                summary: "All checks passed.",
              },
            },
          } as AppServerPendingRequestNotification);
          await codexClient.emit({
            method: "turn/completed",
            params: {
              threadId: "monitor-thread",
              turnId: "monitor-turn",
              turn: { id: "monitor-turn", status: "completed", output: [] },
            },
          });
        });

        const storedCard = await store.getThreadSubAgent({
          backend: "codex",
          threadId: "thread-parent",
          monitorId,
        });
        expect(storedCard).toMatchObject({
          monitorId,
          status: "success",
          monitorUsage: {
            tokenUsage: expect.objectContaining({
              inputTokens: 30_000,
              outputTokens: 1_500,
            }),
          },
        });
        const storedPricing = await store.readThreadPricing({
          backend: "codex",
          threadId: "thread-parent",
        });
        const monitorLine = storedPricing.lines.find((line) => line.sourceItemId === monitorId);
        expect(monitorLine).toMatchObject({
          priceStatus: "priced",
          inputTokens: 30_000,
          cachedInputTokens: 6_000,
          outputTokens: 1_500,
        });
        const activity = await registry.readUsageActivity({
          from: Date.now() - 60_000,
          to: Date.now() + 60_000,
        });
        expect(activity.rows.find((row) => row.line.usageLineId === monitorLine!.usageLineId)?.line).toMatchObject({
          usageLineId: monitorLine!.usageLineId,
          inputTokens: 30_000,
          outputTokens: 1_500,
          totalTokens: monitorLine!.totalTokens,
          totalCostMicros: monitorLine!.totalCostMicros,
        });

        expectSqliteWriteBudget({
          scenario: gapMs > 0
            ? "task-monitor-usage-spaced"
            : "task-monitor-usage-burst",
          note: gapMs > 0
            ? "30 task monitor streaming usage updates 1.1s apart plus complete_monitoring and turn/completed: 0 streaming commits and 2 completion commits (usage line + terminal card); was 61 commits (~1.22 MB WAL)."
            : "30 task monitor streaming usage updates in one burst plus complete_monitoring and turn/completed: 0 streaming commits and 2 completion commits (usage line + terminal card); was 61 commits (~1.22 MB WAL).",
          writes,
        });
      } finally {
        vi.useRealTimers();
        await registry.close();
      }
    },
  );

  it("batches active managed review and task monitor usage on shutdown close", async () => {
    let startedThreads = 0;
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "model/list"] },
      models: TEST_TASK_MONITOR_MODELS,
    });
    codexClient.startThread = async () => {
      startedThreads += 1;
      return { threadId: startedThreads === 1 ? "review-child-shutdown" : "monitor-child-shutdown" };
    };
    codexClient.startTurn = async ({ threadId }) => ({
      threadId,
      turnId: threadId === "review-child-shutdown" ? "review-turn-shutdown" : "monitor-turn-shutdown",
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: store,
      resolveManagedReviewEnabled: () => true,
      runningTurnShutdownStopTimeoutMs: 10,
    });
    const review = await registry.startReview({
      runMode: "pwragent-sub-agent",
      backend: "codex",
      threadId: "thread-parent",
      target: { type: "baseBranch", branch: "main" },
      delivery: "inline",
    });
    const reviewMonitorId = `review:${review.turnId}`;
    await codexClient.emit({
      method: "turn/started",
      params: {
        threadId: "thread-parent",
        turnId: "turn-parent",
        turn: { id: "turn-parent", status: "inProgress" },
      },
    });
    const delegationResponse = await codexClient.emitRequest({
      method: "item/tool/call",
      params: {
        threadId: "thread-parent",
        turnId: "turn-parent",
        callId: "call-shutdown",
        requestId: "call-shutdown",
        namespace: "pwragent_task_monitors",
        tool: "create_monitor_delegation",
        arguments: {
          task: "Watch deployment until healthy.",
          finalHandoffPrompt: "Report deployment health.",
        },
      },
    } as AppServerPendingRequestNotification);
    const taskMonitorId = JSON.parse(
      (delegationResponse as { contentItems: Array<{ text: string }> })
        .contentItems[0]?.text ?? "{}",
    ).monitorId as string;

    stateDb.raw.pragma("wal_autocheckpoint=0");
    stateDb.raw.pragma("wal_checkpoint(TRUNCATE)");
    resetSqliteWriteMetrics();

    const { writes } = await measureSqliteWrites(async () => {
      for (let step = 1; step <= 20; step += 1) {
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: review.reviewThreadId,
            turnId: review.turnId,
            model: "gpt-5.5",
            tokenUsage: {
              total: { inputTokens: step * 500, cachedInputTokens: 0, outputTokens: step * 25 },
              last: { inputTokens: 500, cachedInputTokens: 0, outputTokens: 25 },
            },
          },
        });
        await codexClient.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "monitor-child-shutdown",
            turnId: "monitor-turn-shutdown",
            tokenUsage: {
              total: { inputTokens: step * 750, cachedInputTokens: 0, outputTokens: step * 30 },
              last: { inputTokens: 750, cachedInputTokens: 0, outputTokens: 30 },
            },
          },
        });
      }
      await registry.close();
    });

    const storedPricing = await store.readThreadPricing({
      backend: "codex",
      threadId: "thread-parent",
    });
    const reviewLine = storedPricing.lines.find((line) => line.sourceItemId === reviewMonitorId);
    const monitorLine = storedPricing.lines.find((line) => line.sourceItemId === taskMonitorId);
    expect(reviewLine).toMatchObject({ inputTokens: 10_000, outputTokens: 500, priceStatus: "priced" });
    expect(monitorLine).toMatchObject({ inputTokens: 15_000, outputTokens: 600, priceStatus: "priced" });
    const activity = await store.readUsageActivity({
      from: Date.now() - 60_000,
      to: Date.now() + 60_000,
    });
    expect(activity.rows.find((row) => row.line.usageLineId === reviewLine!.usageLineId)?.line).toMatchObject({
      inputTokens: 10_000,
      outputTokens: 500,
      totalCostMicros: reviewLine!.totalCostMicros,
    });
    expect(activity.rows.find((row) => row.line.usageLineId === monitorLine!.usageLineId)?.line).toMatchObject({
      inputTokens: 15_000,
      outputTokens: 600,
      totalCostMicros: monitorLine!.totalCostMicros,
    });
    expect(await store.getThreadSubAgent({
      backend: "codex",
      threadId: "thread-parent",
      monitorId: reviewMonitorId,
    })).toMatchObject({
      monitorUsage: { tokenUsage: expect.objectContaining({ inputTokens: 10_000, outputTokens: 500 }) },
    });
    expect(await store.getThreadSubAgent({
      backend: "codex",
      threadId: "thread-parent",
      monitorId: taskMonitorId,
    })).toMatchObject({
      monitorUsage: { tokenUsage: expect.objectContaining({ inputTokens: 15_000, outputTokens: 600 }) },
    });

    expectSqliteWriteBudget({
      scenario: "subagent-usage-shutdown-flush",
      note: "20 streaming updates on an active managed review plus 20 on an active task monitor on the same parent, flushed at registry.close(): 0 streaming commits and 2 batched shutdown commits (1 usage lines batch + 1 parent cards batch); was 80 commits.",
      writes,
    });
  });
});
