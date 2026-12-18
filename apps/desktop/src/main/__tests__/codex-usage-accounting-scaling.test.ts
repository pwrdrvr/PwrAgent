import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerNotification,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import {
  measureSqliteWrites,
  resetSqliteWriteMetrics,
  SQLITE_WRITE_METRICS_ENV,
} from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { createTempStateDb, openInMemoryStateDb } from "./sqlite-test-utils";

async function measureGuardianReconciliationScaling(k: number): Promise<{
  listCalls: number;
  snapshotCalls: number;
  upsertedRows: number;
  sqliteCommits: number;
  totalGuardianTokens: number;
}> {
  const db = openInMemoryStateDb();
  const overlayStore = new SqliteOverlayStore(db);
  const parentThreadId = "scaling-parent";
  const discovered: AppServerThreadSummary[] = [];
  const snapshots = new Map<string, { model: string; tokens: { inputTokens: number; cachedInputTokens: number; uncachedInputTokens: number; outputTokens: number; totalTokens: number } }>();

  let upsertedRows = 0;
  const origUpsertLines = overlayStore.upsertThreadUsageLines.bind(overlayStore);
  overlayStore.upsertThreadUsageLines = async (params) => {
    upsertedRows += params.lines.length;
    return await origUpsertLines(params);
  };

  const client = new MockBackendClient({
    threads: [
      {
        id: parentThreadId,
        source: "codex",
        title: "Scaling parent",
        titleSource: "explicit",
        linkedDirectories: [],
      },
    ],
    nativeSubAgentThreads: discovered,
  });
  const listSpy = vi.spyOn(client, "listNativeSubAgentThreads");
  const snapshotSpy = vi.fn(async (threadId: string) => {
    const snap = snapshots.get(threadId);
    return snap ?? {};
  });
  (client as unknown as {
    readThreadPricingSnapshot?: (threadId: string, mode?: string) => Promise<unknown>;
  }).readThreadPricingSnapshot = snapshotSpy;

  const registry = createDesktopBackendRegistry({
    codexClient: client as never,
    overlayStore,
  });

  try {
    resetSqliteWriteMetrics();
    const { writes } = await measureSqliteWrites(async () => {
      for (let i = 1; i <= k; i += 1) {
        const childId = `guardian-scaling-${i}`;
        discovered.push({
          id: childId,
          source: "codex",
          title: `Guardian ${i}`,
          titleSource: "fallback",
          linkedDirectories: [],
          model: "codex-auto-review",
          reasoningEffort: "low",
          updatedAt: 1_760_000_000_000 + i * 1_000,
          codexInternalSubAgent: {
            kind: "guardian_review",
            parentThreadId,
          },
        });
        snapshots.set(childId, {
          model: "codex-auto-review",
          tokens: {
            inputTokens: 20_000,
            cachedInputTokens: 12_000,
            uncachedInputTokens: 8_000,
            outputTokens: 500,
            totalTokens: 20_500,
          },
        });
        const notice: AppServerNotification = {
          method: "item/completed",
          params: {
            threadId: parentThreadId,
            turnId: `parent-turn-${i}`,
            item: {
              id: `auto-review-${i}`,
              type: "autoApprovalReview",
              text: "Auto review: Approved",
              data: {
                status: "completed",
                guardianReview: {
                  reviewId: `rev-${i}`,
                  threadId: parentThreadId,
                  status: "approved",
                  actionSummary: "Shell command",
                },
              },
            },
          },
        };
        await client.emit(notice);
      }
    });

    const pricing = await overlayStore.readThreadPricing({
      backend: "codex",
      threadId: parentThreadId,
    });
    const totalGuardianTokens = pricing.lines
      .filter((line) => line.sourceItemId?.startsWith("system:codex-guardian:"))
      .reduce((acc, line) => acc + line.totalTokens, 0);

    return {
      listCalls: listSpy.mock.calls.length,
      snapshotCalls: snapshotSpy.mock.calls.length,
      upsertedRows,
      sqliteCommits: writes.commits,
      totalGuardianTokens,
    };
  } finally {
    await registry.close();
    db.close();
  }
}

async function measureCompactionFlushScaling(activeThreadCount: number): Promise<{
  flushedRowsOnCompaction: number;
  sqliteCommitsOnCompaction: number;
  remainingPendingCount: number;
}> {
  const db = openInMemoryStateDb();
  const overlayStore = new SqliteOverlayStore(db);
  const threads: AppServerThreadSummary[] = Array.from({ length: activeThreadCount }, (_, idx) => ({
    id: `active-thread-${idx}`,
    source: "codex" as const,
    title: `Active thread ${idx}`,
    titleSource: "explicit" as const,
    linkedDirectories: [],
  }));
  const client = new MockBackendClient({ threads });
  const registry = createDesktopBackendRegistry({
    codexClient: client as never,
    overlayStore,
  });

  try {
    for (let idx = 0; idx < activeThreadCount; idx += 1) {
      const threadId = `active-thread-${idx}`;
      const turnId = `turn-${idx}`;
      await client.emit({
        method: "turn/started",
        params: { threadId, turnId, turn: { id: turnId } },
      });
      await client.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId,
          turnId,
          model: "gpt-5.4",
          tokenUsage: {
            total: {
              inputTokens: 10_000,
              cachedInputTokens: 4_000,
              outputTokens: 500,
              reasoningOutputTokens: 0,
              totalTokens: 10_500,
            },
            last: {
              inputTokens: 10_000,
              cachedInputTokens: 4_000,
              outputTokens: 500,
              reasoningOutputTokens: 0,
              totalTokens: 10_500,
            },
          },
        },
      });
    }

    let flushedRowsOnCompaction = 0;
    const origUpsertLines = overlayStore.upsertThreadUsageLines.bind(overlayStore);
    overlayStore.upsertThreadUsageLines = async (params) => {
      flushedRowsOnCompaction += params.lines.length;
      return await origUpsertLines(params);
    };

    resetSqliteWriteMetrics();
    const { writes } = await measureSqliteWrites(async () => {
      await client.emit({
        method: "thread/compacted",
        params: {
          threadId: "active-thread-0",
          turnId: "turn-0",
        },
      });
    });

    const remainingPendingCount =
      registryModules(registry).threadUsageLedger.pendingLiveThreadUsageLineRecords.size;

    return {
      flushedRowsOnCompaction,
      sqliteCommitsOnCompaction: writes.commits,
      remainingPendingCount,
    };
  } finally {
    await registry.close();
    db.close();
  }
}

async function measureMultiRequestLookupScaling(requestCount: number): Promise<{
  latestCumulativeReads: number;
  turnUsageReads: number;
  recordedTokens: number;
}> {
  const db = openInMemoryStateDb();
  const overlayStore = new SqliteOverlayStore(db);
  const threadId = "multi-req-scaling";
  const turnId = "turn-1";
  const client = new MockBackendClient({
    threads: [
      {
        id: threadId,
        source: "codex",
        title: "Multi-request scaling",
        titleSource: "explicit",
        linkedDirectories: [],
      },
    ],
  });
  const latestSpy = vi.spyOn(overlayStore, "readThreadLatestCumulativeUsage");
  const turnSpy = vi.spyOn(overlayStore, "readThreadTurnUsageLines");
  const registry = createDesktopBackendRegistry({
    codexClient: client as never,
    overlayStore,
  });

  try {
    await client.emit({
      method: "turn/started",
      params: { threadId, turnId, turn: { id: turnId } },
    });
    let cumInput = 0;
    let cumOutput = 0;
    for (let i = 1; i <= requestCount; i += 1) {
      cumInput += 10_000;
      cumOutput += 500;
      await client.emit({
        method: "thread/tokenUsage/updated",
        params: {
          threadId,
          turnId,
          model: "gpt-5.4",
          tokenUsage: {
            total: {
              inputTokens: cumInput,
              cachedInputTokens: Math.floor(cumInput * 0.5),
              outputTokens: cumOutput,
              reasoningOutputTokens: 0,
              totalTokens: cumInput + cumOutput,
            },
            last: {
              inputTokens: 10_000,
              cachedInputTokens: 5_000,
              outputTokens: 500,
              reasoningOutputTokens: 0,
              totalTokens: 10_500,
            },
          },
        },
      });
    }
    const latestCumulativeReads = latestSpy.mock.calls.length;
    const turnUsageReads = turnSpy.mock.calls.length;
    await client.emit({
      method: "turn/completed",
      params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
    });
    const pricing = await overlayStore.readThreadPricing({ backend: "codex", threadId });
    const row = pricing.lines.find((line) => line.scope === "turn" && line.turnId === turnId);
    return {
      latestCumulativeReads,
      turnUsageReads,
      recordedTokens: row?.totalTokens ?? 0,
    };
  } finally {
    await registry.close();
    db.close();
  }
}

describe("Codex usage accounting scaling probes (n / 2n / 4n)", () => {
  const prevMetricsEnv = process.env[SQLITE_WRITE_METRICS_ENV];

  beforeEach(() => {
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    resetSqliteWriteMetrics();
  });

  afterEach(() => {
    if (prevMetricsEnv === undefined) {
      delete process.env[SQLITE_WRITE_METRICS_ENV];
    } else {
      process.env[SQLITE_WRITE_METRICS_ENV] = prevMetricsEnv;
    }
    resetSqliteWriteMetrics();
  });

  it("reconcileCodexInternalSubAgentsForParent scales linearly O(K) instead of quadratic O(K^2)", async () => {
    const s4 = await measureGuardianReconciliationScaling(4);
    const s8 = await measureGuardianReconciliationScaling(8);
    const s16 = await measureGuardianReconciliationScaling(16);

    expect(s4.totalGuardianTokens).toBe(4 * 20_500);
    expect(s8.totalGuardianTokens).toBe(8 * 20_500);
    expect(s16.totalGuardianTokens).toBe(16 * 20_500);

    // Exact linear 1 snapshot read and 1 upserted row per new Guardian sub-agent (NOT K*(K+1)/2).
    expect(s4.snapshotCalls).toBe(4);
    expect(s8.snapshotCalls).toBe(8);
    expect(s16.snapshotCalls).toBe(16);

    expect(s4.upsertedRows).toBe(4);
    expect(s8.upsertedRows).toBe(8);
    expect(s16.upsertedRows).toBe(16);

    expect(s8.sqliteCommits / s4.sqliteCommits).toBeCloseTo(2, 1);
    expect(s16.sqliteCommits / s8.sqliteCommits).toBeCloseTo(2, 1);
  });

  it("reconcileCodexInternalSubAgentsForParent re-reads when an existing child's updatedAt advances", async () => {
    const db = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(db);
    const parentThreadId = "scaling-parent-update";
    const childId = "guardian-updating-1";
    const discovered: AppServerThreadSummary[] = [
      {
        id: childId,
        source: "codex",
        title: "Guardian 1",
        titleSource: "fallback",
        linkedDirectories: [],
        model: "codex-auto-review",
        reasoningEffort: "low",
        updatedAt: 1_760_000_001_000,
        codexInternalSubAgent: {
          kind: "guardian_review",
          parentThreadId,
        },
      },
    ];
    let currentTokens = 20_500;
    const client = new MockBackendClient({
      threads: [
        {
          id: parentThreadId,
          source: "codex",
          title: "Scaling parent",
          titleSource: "explicit",
          linkedDirectories: [],
        },
      ],
      nativeSubAgentThreads: discovered,
    });
    const snapshotSpy = vi.fn(async () => ({
      model: "codex-auto-review",
      tokens: {
        inputTokens: currentTokens - 500,
        cachedInputTokens: 10_000,
        uncachedInputTokens: currentTokens - 10_500,
        outputTokens: 500,
        totalTokens: currentTokens,
      },
    }));
    (client as unknown as {
      readThreadPricingSnapshot?: (threadId: string, mode?: string) => Promise<unknown>;
    }).readThreadPricingSnapshot = snapshotSpy;

    const registry = createDesktopBackendRegistry({
      codexClient: client as never,
      overlayStore,
    });
    try {
      const subAgents = registryModules(registry).subAgentMonitorService;
      await subAgents.reconcileCodexInternalSubAgentsForParent(parentThreadId);
      expect(snapshotSpy).toHaveBeenCalledTimes(1);

      // Same updatedAt: skipped without RPC.
      await subAgents.reconcileCodexInternalSubAgentsForParent(parentThreadId);
      expect(snapshotSpy).toHaveBeenCalledTimes(1);

      // updatedAt advances with second call: re-read and persisted.
      discovered[0] = { ...discovered[0]!, updatedAt: 1_760_000_005_000 };
      currentTokens = 41_000;
      await subAgents.reconcileCodexInternalSubAgentsForParent(parentThreadId);
      expect(snapshotSpy).toHaveBeenCalledTimes(2);

      const pricing = await overlayStore.readThreadPricing({
        backend: "codex",
        threadId: parentThreadId,
      });
      const row = pricing.lines.find(
        (line) => line.sourceItemId === `system:codex-guardian:${childId}`,
      );
      expect(row?.totalTokens).toBe(41_000);
    } finally {
      await registry.close();
      db.close();
    }
  });

  it("compaction boundary flushes O(1) rows for the compacting thread instead of O(T) across all active threads", async () => {
    const t10 = await measureCompactionFlushScaling(10);
    const t20 = await measureCompactionFlushScaling(20);
    const t40 = await measureCompactionFlushScaling(40);

    expect(t10.flushedRowsOnCompaction).toBe(1);
    expect(t20.flushedRowsOnCompaction).toBe(1);
    expect(t40.flushedRowsOnCompaction).toBe(1);

    expect(t10.remainingPendingCount).toBe(9);
    expect(t20.remainingPendingCount).toBe(19);
    expect(t40.remainingPendingCount).toBe(39);

    expect(t10.sqliteCommitsOnCompaction).toBe(t40.sqliteCommitsOnCompaction);
  });

  it("multi-request turn cold hydration performs O(1) SQLite lookups regardless of request count N", async () => {
    const n20 = await measureMultiRequestLookupScaling(20);
    const n40 = await measureMultiRequestLookupScaling(40);
    const n80 = await measureMultiRequestLookupScaling(80);

    expect(n20.recordedTokens).toBe(20 * 10_500);
    expect(n40.recordedTokens).toBe(40 * 10_500);
    expect(n80.recordedTokens).toBe(80 * 10_500);

    expect(n20.latestCumulativeReads).toBe(1);
    expect(n40.latestCumulativeReads).toBe(1);
    expect(n80.latestCumulativeReads).toBe(1);

    expect(n20.turnUsageReads).toBe(1);
    expect(n40.turnUsageReads).toBe(1);
    expect(n80.turnUsageReads).toBe(1);
  });

  it("enforces checked-in SQLite write budgets for Guardian backfill and scoped compaction flush", async () => {
    const fixture = createTempStateDb("pwragent-codex-usage-accounting-budget-");
    const stateDb = StateDb.open(fixture.dbPath);
    const overlayStore = new SqliteOverlayStore(stateDb);
    const parentThreadId = "budget-parent";
    const discovered: AppServerThreadSummary[] = [];
    const client = new MockBackendClient({
      threads: [
        { id: parentThreadId, source: "codex", title: "Budget parent", titleSource: "explicit", linkedDirectories: [] },
        { id: "budget-other-thread", source: "codex", title: "Other", titleSource: "explicit", linkedDirectories: [] },
      ],
      nativeSubAgentThreads: discovered,
    });
    (client as unknown as { readThreadPricingSnapshot?: () => Promise<unknown> }).readThreadPricingSnapshot = vi.fn(
      async () => ({
        model: "codex-auto-review",
        tokens: {
          inputTokens: 20_000,
          cachedInputTokens: 12_000,
          uncachedInputTokens: 8_000,
          outputTokens: 500,
          totalTokens: 20_500,
        },
      }),
    );
    const registry = createDesktopBackendRegistry({
      codexClient: client as never,
      overlayStore,
    });

    try {
      // 1. Guardian autoApprovalReview backfill write budget (1 item/completed -> 1 Guardian usage row).
      discovered.push({
        id: "guardian-budget-1",
        source: "codex",
        title: "Guardian budget",
        titleSource: "fallback",
        linkedDirectories: [],
        model: "codex-auto-review",
        reasoningEffort: "low",
        updatedAt: 1_760_000_001_000,
        codexInternalSubAgent: { kind: "guardian_review", parentThreadId },
      });
      stateDb.raw.pragma("wal_autocheckpoint=0");
      stateDb.raw.pragma("wal_checkpoint(TRUNCATE)");
      resetSqliteWriteMetrics();

      const guardianMeasurement = await measureSqliteWrites(async () => {
        await client.emit({
          method: "item/completed",
          params: {
            threadId: parentThreadId,
            turnId: "budget-turn-1",
            item: {
              id: "auto-review-budget-1",
              type: "autoApprovalReview",
              text: "Auto review: Approved",
              data: {
                status: "completed",
                guardianReview: {
                  reviewId: "rev-budget-1",
                  threadId: parentThreadId,
                  status: "approved",
                  actionSummary: "Shell command",
                },
              },
            },
          },
        });
      });
      expectSqliteWriteBudget({
        note: "1 Codex item/completed (autoApprovalReview) backfilling 1 new Guardian sub-agent usage line",
        scenario: "codex-guardian-auto-approval-review-backfill",
        writes: guardianMeasurement.writes,
      });

      // 2. Scoped compaction flush write budget (2 active threads pending, 1 thread compacts -> only compacting thread flushed + compaction marker).
      for (const [tid, turnId] of [
        [parentThreadId, "budget-turn-2"],
        ["budget-other-thread", "other-turn-1"],
      ] as const) {
        await client.emit({ method: "turn/started", params: { threadId: tid, turnId, turn: { id: turnId } } });
        await client.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId: tid,
            turnId,
            model: "gpt-5.4",
            tokenUsage: {
              total: { inputTokens: 10_000, cachedInputTokens: 4_000, outputTokens: 500, reasoningOutputTokens: 0, totalTokens: 10_500 },
              last: { inputTokens: 10_000, cachedInputTokens: 4_000, outputTokens: 500, reasoningOutputTokens: 0, totalTokens: 10_500 },
            },
          },
        });
      }
      stateDb.raw.pragma("wal_checkpoint(TRUNCATE)");
      resetSqliteWriteMetrics();

      const compactionMeasurement = await measureSqliteWrites(async () => {
        await client.emit({
          method: "thread/compacted",
          params: { threadId: parentThreadId, turnId: "budget-turn-2" },
        });
      });
      expectSqliteWriteBudget({
        note: "1 Codex thread/compacted flushing only the compacting thread's pending usage line plus recording the compaction marker while another active thread remains buffered",
        scenario: "codex-compaction-scoped-usage-flush",
        writes: compactionMeasurement.writes,
      });
    } finally {
      await registry.close();
      stateDb.close();
      rmSync(fixture.tempDir, { recursive: true, force: true });
    }
  });
});
