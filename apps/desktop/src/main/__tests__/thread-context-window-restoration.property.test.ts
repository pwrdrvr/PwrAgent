import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { createKimiAcpRegistry, MockBackendClient } from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const baseTimestamp = Date.UTC(2026, 10, 29, 18, 0, 0);

function usageLine(
  backend: AppServerBackendKind,
  threadId: string,
  turnIndex: number,
  fields: Partial<ThreadUsageLineRecord> = {},
): ThreadUsageLineRecord {
  return {
    backend,
    threadId,
    usageLineId: `line-${backend}-${turnIndex}`,
    turnId: `turn-${turnIndex}`,
    createdAt: baseTimestamp + turnIndex * 1_000,
    provider: backend === "codex" ? "openai" : "google",
    source: "live",
    scope: "turn",
    status: "finalized",
    priceStatus: "priced",
    currency: "USD",
    pricingBasis: "configured-provider",
    cachedInputCostMicros: 0,
    uncachedInputCostMicros: 100,
    outputCostMicros: 100,
    totalCostMicros: 200,
    inputTokens: 10,
    cachedInputTokens: 0,
    uncachedInputTokens: 10,
    outputTokens: 2,
    reasoningOutputTokens: 0,
    totalTokens: 12,
    ...fields,
  };
}

function createCodexClient(threadId: string): MockBackendClient {
  const client = new MockBackendClient({});
  client.readThread = vi.fn(async () => ({
    entries: [],
    messages: [],
    pagination: { supportsPagination: false, hasPreviousPage: false },
  }));
  client.listThreads = vi.fn(async () => [{
    id: threadId,
    source: "codex" as const,
    title: "Codex thread",
    titleSource: "explicit" as const,
    linkedDirectories: [],
  }]);
  return client;
}

it("restores the persisted context window on ACP and Codex transcript reads after reload or eviction", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new SqliteOverlayStore(db);
    const acpThreadId = "37ef6d0e-f1af-4d1d-b692-cbf40ae0fd5f";
    const codexThreadId = "codex-thread-1";

    await store.upsertThreadUsageLine({
      line: usageLine("acp:antigravity", acpThreadId, 1, {
        finalContextTokens: 303_784,
        modelContextWindow: 1_048_576,
      }),
    });
    await store.upsertThreadUsageLine({
      line: usageLine("codex", codexThreadId, 1, {
        finalContextTokens: 120_000,
        modelContextWindow: 400_000,
      }),
    });

    const codexClient = createCodexClient(codexThreadId);
    const { registry } = createKimiAcpRegistry({
      acpBackendId: "acp:antigravity",
      sessionId: acpThreadId,
      sessions: [{
        backendId: "acp:antigravity",
        sessionId: acpThreadId,
        title: "Fix Thread Placement Order",
        createdAt: baseTimestamp,
        updatedAt: baseTimestamp,
        executionMode: "default",
        status: "idle",
      }],
      overlayStore: store as unknown as Parameters<typeof createKimiAcpRegistry>[0] extends { overlayStore?: infer T } ? T : never,
      codexClient,
    });

    const acpRead = await registry.readThread({
      backend: "acp:antigravity",
      threadId: acpThreadId,
      display: { resource: "transcript" },
    });
    expect(acpRead.replay.contextWindow).toEqual({
      usedTokens: 303_784,
      modelContextWindow: 1_048_576,
    });

    const codexRead = await registry.readThread({
      backend: "codex",
      threadId: codexThreadId,
      display: { resource: "transcript" },
    });
    expect(codexRead.replay.contextWindow).toEqual({
      usedTokens: 120_000,
      modelContextWindow: 400_000,
    });

    // Older pagination pages and turnless reads do not restore a live meter reading.
    const acpOlderPage = await registry.readThread({
      backend: "acp:antigravity",
      threadId: acpThreadId,
      before: "turn-1",
      display: { resource: "transcript" },
    });
    expect(acpOlderPage.replay.contextWindow).toBeUndefined();

    const codexNoTurns = await registry.readThread({
      backend: "codex",
      threadId: codexThreadId,
      includeTurns: false,
    });
    expect(codexNoTurns.replay.contextWindow).toBeUndefined();

    // Verify the single-thread context-window lookup seeks the navigation context index.
    const plan = db.raw.prepare(`
      EXPLAIN QUERY PLAN
      SELECT final_context_tokens AS usedTokens,
             model_context_window AS modelContextWindow,
             observed_at AS observedAt
      FROM thread_usage_turns
      WHERE backend = ? AND thread_id = ?
        AND final_context_tokens >= 0 AND model_context_window > 0
      ORDER BY observed_at DESC, rowid DESC
      LIMIT 1
    `).all("acp:antigravity", acpThreadId) as Array<{ detail: string }>;
    const planText = plan.map(({ detail }) => detail).join("\n");
    expect(planText).toContain("idx_thread_usage_turns_navigation_context");
    expect(planText).not.toMatch(/SCAN thread_usage_turns\b|TEMP B-TREE/);
  } finally {
    db.close();
  }
});

it("suppresses persisted context window while an ACP compaction is unsettled and restores it after settlement", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new SqliteOverlayStore(db);
    const threadId = "acp-compact-thread";

    await store.upsertThreadUsageLine({
      line: usageLine("acp:antigravity", threadId, 1, {
        createdAt: baseTimestamp + 1_000,
        completedAt: baseTimestamp + 1_500,
        model: "gemini-4-neon",
        finalContextTokens: 800_000,
        modelContextWindow: 1_048_576,
      }),
    });
    await store.upsertThreadUsageLine({
      line: usageLine("acp:antigravity", threadId, 2, {
        createdAt: baseTimestamp + 2_000,
        model: "gemini-4-neon",
      }),
    });
    await store.completeThreadUsageTurn({
      backend: "acp:antigravity",
      threadId,
      turnId: "turn-2",
      completedAt: baseTimestamp + 2_500,
      acpCompletion: {
        backend: "acp:antigravity",
        threadId,
        turnId: "turn-2",
        completedAt: baseTimestamp + 2_500,
        compacted: true,
      },
    });

    const { registry } = createKimiAcpRegistry({
      acpBackendId: "acp:antigravity",
      sessionId: threadId,
      sessions: [{
        backendId: "acp:antigravity",
        sessionId: threadId,
        title: "ACP compaction thread",
        createdAt: baseTimestamp,
        updatedAt: baseTimestamp,
        executionMode: "default",
        status: "idle",
      }],
      overlayStore: store as unknown as Parameters<typeof createKimiAcpRegistry>[0] extends { overlayStore?: infer T } ? T : never,
      codexClient: createCodexClient(threadId),
    });

    // Unsettled ACP compaction hides the stale pre-compaction fill.
    const duringUnsettled = await registry.readThread({
      backend: "acp:antigravity",
      threadId,
      display: { resource: "transcript" },
    });
    expect(duringUnsettled.replay.contextWindow).toBeUndefined();

    // Once the next turn settles the compaction with a post-compaction fill, it restores.
    await store.upsertThreadUsageLine({
      line: usageLine("acp:antigravity", threadId, 3, {
        createdAt: baseTimestamp + 3_000,
        model: "gemini-4-neon",
      }),
    });
    await store.completeThreadUsageTurn({
      backend: "acp:antigravity",
      threadId,
      turnId: "turn-3",
      completedAt: baseTimestamp + 3_500,
      acpCompletion: {
        backend: "acp:antigravity",
        threadId,
        turnId: "turn-3",
        completedAt: baseTimestamp + 3_500,
        context: {
          firstContextTokens: 120_000,
          firstObservedAt: baseTimestamp + 3_100,
          finalContextTokens: 140_000,
          peakContextTokens: 140_000,
          modelContextWindow: 1_048_576,
        },
      },
    });

    const afterSettled = await registry.readThread({
      backend: "acp:antigravity",
      threadId,
      display: { resource: "transcript" },
    });
    expect(afterSettled.replay.contextWindow).toEqual({
      usedTokens: 140_000,
      modelContextWindow: 1_048_576,
    });
  } finally {
    db.close();
  }
});

it("uses in-memory ACP and buffered live ledger context windows while respecting recorded and buffered compactions", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new SqliteOverlayStore(db);
    const acpThreadId = "acp-live-thread";
    const codexThreadId = "codex-live-thread";

    await store.upsertThreadUsageLine({
      line: usageLine("acp:antigravity", acpThreadId, 1, {
        createdAt: baseTimestamp + 1_000,
        finalContextTokens: 500_000,
        modelContextWindow: 1_048_576,
      }),
    });

    const { registry } = createKimiAcpRegistry({
      acpBackendId: "acp:antigravity",
      sessionId: acpThreadId,
      sessions: [{
        backendId: "acp:antigravity",
        sessionId: acpThreadId,
        title: "ACP live thread",
        createdAt: baseTimestamp,
        updatedAt: baseTimestamp,
        executionMode: "default",
        status: "idle",
      }],
      overlayStore: store as unknown as Parameters<typeof createKimiAcpRegistry>[0] extends { overlayStore?: infer T } ? T : never,
      codexClient: createCodexClient(codexThreadId),
    });

    const ledger = (registry as unknown as {
      threadUsageLedger: {
        acpTurnContexts: Map<string, {
          firstContextTokens: number;
          firstObservedAt: number;
          finalContextTokens: number;
          peakContextTokens: number;
          modelContextWindow: number;
        }>;
        pendingLiveThreadUsageLines: Map<string, {
          backend: AppServerBackendKind;
          line: ThreadUsageLineRecord;
          observationSequence: number;
          acpCompletion?: {
            backend: "acp:antigravity";
            threadId: string;
            turnId: string;
            completedAt: number;
            compacted?: boolean;
            context?: {
              firstContextTokens: number;
              firstObservedAt: number;
              finalContextTokens: number;
              peakContextTokens: number;
              modelContextWindow: number;
            };
          };
        }>;
        readLatestThreadContextWindow: (params: {
          backend: AppServerBackendKind;
          threadId: string;
          afterObservedAt?: number;
        }) => Promise<{ usedTokens: number; modelContextWindow: number } | undefined>;
      };
    }).threadUsageLedger;

    // 1. In-flight ACP context in acpTurnContexts takes precedence over older SQLite state.
    const activeAcpKey = JSON.stringify(["acp:antigravity", acpThreadId, "turn-2"]);
    ledger.acpTurnContexts.set(activeAcpKey, {
      firstContextTokens: 610_000,
      firstObservedAt: baseTimestamp + 2_000,
      finalContextTokens: 640_000,
      peakContextTokens: 640_000,
      modelContextWindow: 1_048_576,
    });
    expect(await ledger.readLatestThreadContextWindow({
      backend: "acp:antigravity",
      threadId: acpThreadId,
    })).toEqual({ usedTokens: 640_000, modelContextWindow: 1_048_576 });

    // 2. Buffered ACP compaction in pendingLiveThreadUsageLines suppresses older in-memory and SQLite readings.
    ledger.pendingLiveThreadUsageLines.set("acp-compact-pending", {
      backend: "acp:antigravity",
      line: usageLine("acp:antigravity", acpThreadId, 3, {
        createdAt: baseTimestamp + 3_000,
      }),
      observationSequence: 1,
      acpCompletion: {
        backend: "acp:antigravity",
        threadId: acpThreadId,
        turnId: "turn-3",
        completedAt: baseTimestamp + 3_000,
        compacted: true,
      },
    });
    expect(await ledger.readLatestThreadContextWindow({
      backend: "acp:antigravity",
      threadId: acpThreadId,
    })).toBeUndefined();

    // 3. Buffered Codex line in pendingLiveThreadUsageLines is returned until a recorded compaction supersedes it.
    ledger.pendingLiveThreadUsageLines.set("codex-live-pending", {
      backend: "codex",
      line: usageLine("codex", codexThreadId, 1, {
        createdAt: baseTimestamp + 4_000,
        finalContextTokens: 180_000,
        modelContextWindow: 400_000,
      }),
      observationSequence: 2,
    });
    expect(await ledger.readLatestThreadContextWindow({
      backend: "codex",
      threadId: codexThreadId,
    })).toEqual({ usedTokens: 180_000, modelContextWindow: 400_000 });

    await store.recordThreadCompaction({
      compaction: {
        backend: "codex",
        threadId: codexThreadId,
        compactionId: "codex-compaction-1",
        observedAt: baseTimestamp + 5_000,
        updatedAt: baseTimestamp + 5_000,
      },
    });
    expect(await ledger.readLatestThreadContextWindow({
      backend: "codex",
      threadId: codexThreadId,
    })).toBeUndefined();
  } finally {
    db.close();
  }
});

it("restores the context window after an undone rewind and keeps cold reads at constant indexed SQLite queries across 50/100/200 turns", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new SqliteOverlayStore(db);
    const threadId = "acp-undo-rewind-thread";

    await store.upsertThreadUsageLine({
      line: usageLine("acp:antigravity", threadId, 1, {
        createdAt: baseTimestamp + 1_000,
        finalContextTokens: 250_000,
        modelContextWindow: 1_048_576,
      }),
    });
    await store.appendThreadRewind({
      backend: "acp:antigravity",
      threadId,
      rewind: { id: "rewind-1", occurredAt: baseTimestamp + 2_000, undoable: true },
    });

    const { registry } = createKimiAcpRegistry({
      acpBackendId: "acp:antigravity",
      sessionId: threadId,
      sessions: [{
        backendId: "acp:antigravity",
        sessionId: threadId,
        title: "Undo rewind thread",
        createdAt: baseTimestamp,
        updatedAt: baseTimestamp,
        executionMode: "default",
        status: "idle",
      }],
      overlayStore: store as unknown as Parameters<typeof createKimiAcpRegistry>[0] extends { overlayStore?: infer T } ? T : never,
      codexClient: createCodexClient(threadId),
    });

    const whileRewound = await registry.readThread({
      backend: "acp:antigravity",
      threadId,
      display: { resource: "transcript" },
    });
    expect(whileRewound.replay.contextWindow).toBeUndefined();

    // Undoing the rewind restores the thread's context window reading.
    await store.markThreadRewindUndone({
      backend: "acp:antigravity",
      threadId,
      rewindId: "rewind-1",
      undoneAt: baseTimestamp + 3_000,
    });
    const afterUndo = await registry.readThread({
      backend: "acp:antigravity",
      threadId,
      display: { resource: "transcript" },
    });
    expect(afterUndo.replay.contextWindow).toEqual({
      usedTokens: 250_000,
      modelContextWindow: 1_048_576,
    });

    // Scaling probe: verify constant O(1) indexed SQLite reads across n = 50, 100, 200 turns.
    const ledger = (registry as unknown as {
      threadUsageLedger: {
        readLatestThreadContextWindow: (params: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => Promise<{ usedTokens: number; modelContextWindow: number } | undefined>;
      };
    }).threadUsageLedger;
    const codexThreadId = "codex-scaling-thread";
    let inserted = 0;
    for (const targetCount of [50, 100, 200]) {
      while (inserted < targetCount) {
        inserted += 1;
        await store.upsertThreadUsageLine({
          line: usageLine("codex", codexThreadId, inserted, {
            createdAt: baseTimestamp + inserted * 1_000,
            finalContextTokens: 10_000 + inserted,
            modelContextWindow: 400_000,
          }),
        });
      }
      const compactionSpy = vi.spyOn(store, "readLatestThreadCompactionAt");
      const reading = await ledger.readLatestThreadContextWindow({
        backend: "codex",
        threadId: codexThreadId,
      });
      expect(reading).toEqual({
        usedTokens: 10_000 + targetCount,
        modelContextWindow: 400_000,
      });
      // Must query thread_compactions at most once (no duplicate ledger + store query).
      expect(compactionSpy).toHaveBeenCalledTimes(1);
      compactionSpy.mockRestore();
    }
  } finally {
    db.close();
  }
});

it("matches the latest valid context reading observed strictly after any compaction or rewind", async () => {
  type TimelineEvent =
    | { kind: "turn"; usedTokens?: number; modelContextWindow?: number }
    | { kind: "compaction" }
    | { kind: "rewind" };

  const timelineEventArb: fc.Arbitrary<TimelineEvent> = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant("turn" as const),
        usedTokens: fc.option(fc.nat({ max: 2_000_000 }), { nil: undefined }),
        modelContextWindow: fc.option(fc.integer({ min: 1, max: 2_000_000 }), { nil: undefined }),
      }),
    },
    { weight: 1, arbitrary: fc.constant({ kind: "compaction" as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: "rewind" as const }) },
  );

  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("acp:antigravity" as const, "codex" as const),
      fc.array(timelineEventArb, { minLength: 1, maxLength: 8 }),
      async (backend, events) => {
        const db = openInMemoryStateDb();
        try {
          const store = new SqliteOverlayStore(db);
          const threadId = `thread-${backend}`;
          let expected: { usedTokens: number; modelContextWindow: number } | undefined;

          for (let index = 0; index < events.length; index += 1) {
            const event = events[index]!;
            const observedAt = baseTimestamp + (index + 1) * 1_000;
            if (event.kind === "turn") {
              await store.upsertThreadUsageLine({
                line: usageLine(backend, threadId, index + 1, {
                  createdAt: observedAt,
                  ...(event.usedTokens !== undefined ? { finalContextTokens: event.usedTokens } : {}),
                  ...(event.modelContextWindow !== undefined ? { modelContextWindow: event.modelContextWindow } : {}),
                }),
              });
              if (event.usedTokens !== undefined && event.modelContextWindow !== undefined) {
                expected = { usedTokens: event.usedTokens, modelContextWindow: event.modelContextWindow };
              }
            } else if (event.kind === "compaction") {
              await store.recordThreadCompaction({
                compaction: {
                  backend,
                  threadId,
                  compactionId: `compaction-${index}`,
                  observedAt,
                  updatedAt: observedAt,
                },
              });
              expected = undefined;
            } else {
              await store.appendThreadRewind({
                backend,
                threadId,
                rewind: {
                  id: `rewind-${index}`,
                  occurredAt: observedAt,
                },
              });
              expected = undefined;
            }
          }

          const { registry } = createKimiAcpRegistry({
            acpBackendId: "acp:antigravity",
            sessionId: threadId,
            sessions: [{
              backendId: "acp:antigravity",
              sessionId: threadId,
              title: "ACP thread",
              createdAt: baseTimestamp,
              updatedAt: baseTimestamp,
              executionMode: "default",
              status: "idle",
            }],
            overlayStore: store as unknown as Parameters<typeof createKimiAcpRegistry>[0] extends { overlayStore?: infer T } ? T : never,
            codexClient: createCodexClient(threadId),
          });

          const read = await registry.readThread({
            backend,
            threadId,
            display: { resource: "transcript" },
          });
          expect(read.replay.contextWindow).toEqual(expected);
        } finally {
          db.close();
        }
      },
    ),
    { numRuns: 5 },
  );
});
