import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, resetSqliteWriteMetrics, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, openFreshStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const epoch = Date.UTC(2026, 10, 1);
const historyTurns = 256;
const flushes = 24;
const observationsPerTurn = 4;

function usageLine(turn: number, observation: number, child: boolean, priced: boolean): ThreadUsageLineRecord {
  const threadId = child ? "child" : "root";
  const usageLineId = `codex:${threadId}:turn-${turn}:live-token-usage`;
  const inputTokens = 100 * (observation + 1);
  return {
    backend: "codex", threadId, ...(child ? { parentThreadId: "root" } : {}), turnId: `turn-${turn}`,
    usageLineId, provider: "openai", scope: "turn", source: "live", status: "pending",
    model: priced ? "gpt-5.5" : "unpriced-fixture", currency: "USD", priceStatus: priced ? "priced" : "unpriced",
    ...(priced ? { pricingBasis: "provider-reported" } : {}),
    createdAt: epoch + turn * 10_000, inputTokens, uncachedInputTokens: inputTokens, cachedInputTokens: 0,
    outputTokens: 10, reasoningOutputTokens: 0, totalTokens: inputTokens + 10,
    uncachedInputCostMicros: priced ? inputTokens : 0, cachedInputCostMicros: 0,
    outputCostMicros: 0, totalCostMicros: priced ? inputTokens : 0,
  };
}

async function measureFlushes(indexed: boolean, child: boolean, priced: boolean) {
  const fixture = createTempStateDb("usage-index-wal-");
  const state = openFreshStateDb(fixture.dbPath);
  try {
    if (!indexed) {
      state.raw.exec(`
        DROP INDEX idx_thread_usage_lines_child_turn;
        DROP INDEX idx_thread_usage_lines_unpriced_thread;
        DROP INDEX idx_thread_usage_lines_unpriced_parent;
      `);
    }
    const store = new SqliteOverlayStore(state);
    const seeded = await store.upsertThreadUsageLines({
      lines: Array.from({ length: historyTurns }, (_, turn) => usageLine(turn, 0, child, priced)),
    });
    expect(seeded.lines.every((line) => line.priceStatus === (priced ? "priced" : "unpriced"))).toBe(true);
    state.raw.pragma("wal_autocheckpoint=0");
    state.raw.pragma("wal_checkpoint(TRUNCATE)");

    return await measureSqliteWrites(async () => {
      for (let flush = 0; flush < flushes; flush++) {
        const turn = historyTurns + Math.floor(flush / observationsPerTurn);
        const observation = flush % observationsPerTurn;
        await store.upsertThreadUsageLines({ lines: [usageLine(turn, observation, child, priced)] });
      }
    });
  } finally {
    state.close();
    removeTempStateDbDir(fixture.tempDir);
  }
}

it.each([
  { name: "priced-root", child: false, priced: true },
  { name: "unpriced-root", child: false, priced: false },
  { name: "priced-child", child: true, priced: true },
  { name: "unpriced-child", child: true, priced: false },
])("budgets steady-state usage flushes for $name rows", async ({ name, child, priced }) => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  try {
    const { writes: control } = await measureFlushes(false, child, priced);
    const { writes } = await measureFlushes(true, child, priced);
    // Adding indexes affects pages written by existing commits.
    expect(writes.commits).toBe(flushes);
    expect({ commits: writes.commits, statements: writes.statements, rows: writes.rowsChanged })
      .toEqual({ commits: control.commits, statements: control.statements, rows: control.rowsChanged });
    expect(control.walBytes).toBeGreaterThan(0);
    expectSqliteWriteBudget({
      scenario: `thread-usage-indexes-${name}`,
      note: `24 single-line usage flushes across six turns, with four observations per turn and a 256-turn ledger. Control with the three indexes dropped wrote ${control.walBytes} WAL bytes.`,
      writes,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

function writtenPages(wal: Buffer): number[] {
  const result: number[] = [];
  if (wal.length >= 32) {
    const frameSize = wal.readUInt32BE(8) + 24;
    for (let offset = 32; offset + frameSize <= wal.length; offset += frameSize) {
      result.push(wal.readUInt32BE(offset));
    }
  }
  return result;
}

it("persists changing live usage without rewriting stable turn or identity pages", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const fixture = createTempStateDb("stable-usage-wal-");
  const state = openFreshStateDb(fixture.dbPath);
  const store = new SqliteOverlayStore(state);
  const db = state.raw;
  const initial = usageLine(0, 0, false, true);
  const next = usageLine(0, 1, false, true);
  const identity = { backend: "codex", threadId: next.threadId } as const;
  const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
  try {
    db.pragma("wal_autocheckpoint=0");
    await store.upsertThreadUsageLines({ lines: [initial] });
    const stable = new Set((db.prepare(
      "SELECT pageno FROM dbstat WHERE name IN ('thread_usage_turns', 'idx_thread_usage_lines_identity', 'idx_thread_usage_lines_thread')",
    ).all() as Array<{ pageno: number }>).map(({ pageno }) => pageno));
    expect(stable.size).toBeGreaterThan(0);
    db.pragma("wal_checkpoint(TRUNCATE)");
    resetSqliteWriteMetrics();

    clock.mockReturnValue(epoch + 1_000);
    const { writes } = await measureSqliteWrites(() => store.upsertThreadUsageLines({ lines: [next] }));
    const touched = writtenPages(readFileSync(fixture.dbPath + "-wal"));
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.filter((page) => stable.has(page))).toEqual([]);
    expect(await store.readThreadPricing(identity))
      .toMatchObject({ lines: [{ totalTokens: next.totalTokens, totalCostMicros: next.totalCostMicros }] });
    expectSqliteWriteBudget({ scenario: "stable-live-usage-change", note: "One changing live snapshot after seeding the turn. Stable turn and usage identity pages are untouched.", writes });

    db.pragma("wal_checkpoint(TRUNCATE)");
    resetSqliteWriteMetrics();
    clock.mockReturnValue(epoch + 2_000);
    const { writes: repeated } = await measureSqliteWrites(() => store.upsertThreadUsageLines({ lines: [next] }));
    expect(writtenPages(readFileSync(fixture.dbPath + "-wal"))).toEqual([]);
    expectSqliteWriteBudget({ scenario: "stable-live-usage-repeat", note: "Identical live usage snapshot in a later flush. No WAL frames.", writes: repeated });

    clock.mockReturnValue(epoch + 3_000);
    await store.upsertThreadUsageLines({ lines: [{ ...next, startedAt: epoch - 10, peakContextTokens: 300, modelContextWindow: 1_000 }] });
    const enriched = await store.readThreadPricing(identity);
    expect(enriched.lines[0]).toMatchObject({ startedAt: epoch - 10, peakContextTokens: 300, modelContextWindow: 1_000 });
  } finally {
    clock.mockRestore();
    state.close();
    removeTempStateDbDir(fixture.tempDir);
    vi.unstubAllEnvs();
  }
});

it("keeps a metadata-only usage refresh visible to a second connection's startup repair", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const fixture = createTempStateDb("usage-startup-peer-freshness-");
  const state = openFreshStateDb(fixture.dbPath);
  const peer = openFreshStateDb(fixture.dbPath);
  const store = new SqliteOverlayStore(state);
  const peerStore = new SqliteOverlayStore(peer);
  const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
  const initial = usageLine(0, 0, false, true);
  const observed = { ...initial, peakContextTokens: 300 };
  const lastWriteBefore = epoch + 1_000;
  try {
    await store.upsertThreadUsageLines({ lines: [initial] });
    state.raw.pragma("wal_autocheckpoint=0");
    state.raw.pragma("wal_checkpoint(TRUNCATE)");
    resetSqliteWriteMetrics();
    clock.mockReturnValue(lastWriteBefore);
    const { writes } = await measureSqliteWrites(() =>
      store.upsertThreadUsageLines({ lines: [observed] }));
    expectSqliteWriteBudget({
      scenario: "stable-live-usage-metadata-change",
      note: "A new peak context observation refreshes the turn and the live usage timestamp in the same transaction.",
      writes,
    });

    state.raw.pragma("wal_checkpoint(TRUNCATE)");
    clock.mockReturnValue(lastWriteBefore + 1);
    await store.upsertThreadUsageLines({ lines: [observed] });
    expect(writtenPages(readFileSync(fixture.dbPath + "-wal"))).toEqual([]);

    expect(await peerStore.repairUnfinishedThreadUsageTurns({ lastWriteBefore, limit: 10 }))
      .toEqual({ repaired: 0, remaining: false, datedByFirstWrite: 0 });
    expect(await peerStore.repairUnfinishedThreadUsageTurns({ lastWriteBefore: lastWriteBefore + 1, limit: 10 }))
      .toEqual({ repaired: 1, remaining: false, datedByFirstWrite: 0 });
  } finally {
    clock.mockRestore();
    peer.close();
    state.close();
    removeTempStateDbDir(fixture.tempDir);
    vi.unstubAllEnvs();
  }
});

it("batches hydration replay usage into one commit and writes zero WAL on repeat open", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const fixture = createTempStateDb("usage-replay-budget-");
  const state = openFreshStateDb(fixture.dbPath);
  const store = new SqliteOverlayStore(state);
  const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
  try {
    const liveSeed = Array.from({ length: 40 }, (_, turn) => ({
      ...usageLine(turn, 0, false, true),
      threadId: "replay-thread",
      usageLineId: `codex:replay-thread:turn-${turn}:live-token-usage`,
    }));
    await store.upsertThreadUsageLines({ lines: liveSeed });

    const hydrationLines: ThreadUsageLineRecord[] = Array.from({ length: 40 }, (_, turn) => ({
      ...usageLine(turn, 1, false, true),
      threadId: "replay-thread",
      usageLineId: `codex:replay-thread:turn-${turn}:hydration`,
      source: "hydration",
      status: "finalized",
      completedAt: epoch + turn * 10_000 + 500,
    }));

    state.raw.pragma("wal_autocheckpoint=0");
    state.raw.pragma("wal_checkpoint(TRUNCATE)");
    resetSqliteWriteMetrics();

    clock.mockReturnValue(epoch + 10_000);
    const { writes: firstReplay } = await measureSqliteWrites(() =>
      store.upsertThreadUsageLines({ lines: hydrationLines, fromReplay: true }),
    );
    expect(firstReplay.commits).toBe(1);
    expectSqliteWriteBudget({
      scenario: "thread-usage-replay-first-batch",
      note: "First batched hydration replay of a 40-turn thread superseding 40 live rows: 1 commit instead of 40.",
      writes: firstReplay,
    });

    state.raw.pragma("wal_checkpoint(TRUNCATE)");
    resetSqliteWriteMetrics();
    clock.mockReturnValue(epoch + 20_000);
    const { writes: repeatReplay } = await measureSqliteWrites(() =>
      store.upsertThreadUsageLines({ lines: hydrationLines, fromReplay: true }),
    );
    expect(repeatReplay.rowsChanged).toBe(0);
    expect(repeatReplay.walBytes).toBe(0);
    expect(writtenPages(readFileSync(fixture.dbPath + "-wal"))).toEqual([]);
    expectSqliteWriteBudget({
      scenario: "thread-usage-replay-repeat-noop",
      note: "Repeat hydration replay of an unchanged 40-turn thread with already-superseded live rows: 0 rows changed, 0 WAL frames.",
      writes: repeatReplay,
    });
  } finally {
    clock.mockRestore();
    state.close();
    removeTempStateDbDir(fixture.tempDir);
    vi.unstubAllEnvs();
  }
});
