import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import type { ReadUsageActivityRequest } from "@pwragent/shared/contracts/usage-activity";
import { usageIncurredIn } from "@pwragent/shared/usage-timeline";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, resetSqliteWriteMetrics, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, openFreshStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Eastern time on Dec 29 2026, which is UTC-5. */
const eastern = (hour: number, minute: number) => Date.UTC(2026, 11, 29, hour + 5, minute);

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

function usageLine(costMicros: number, startedAt: number, overrides: Partial<ThreadUsageLineRecord> = {}): ThreadUsageLineRecord {
  // One micro-dollar per token keeps the cost and the token share the same number.
  return {
    backend: "codex", threadId: "orchard", turnId: "long", usageLineId: "long-line", usageTurnId: "long-turn", provider: "openai",
    scope: "turn", source: "live", status: "pending", turnUsageAttributed: true, model: "gpt-5.5", currency: "USD",
    priceStatus: "priced", pricingBasis: "provider-reported", createdAt: startedAt, startedAt,
    inputTokens: costMicros, uncachedInputTokens: costMicros, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0,
    totalTokens: costMicros, uncachedInputCostMicros: costMicros, cachedInputCostMicros: 0, outputCostMicros: 0,
    totalCostMicros: costMicros, ...overrides,
  };
}

/** The turn from the report: 3:05 to 10:01 PM, $255.42, reporting every seven minutes and finishing with a small one. */
async function longTurn(store: SqliteOverlayStore, until = eastern(22, 1)) {
  const start = eastern(15, 5);
  const reports: Array<{ at: number; cost: number }> = [];
  for (let at = start + MINUTE; at < eastern(21, 58); at += 7 * MINUTE) reports.push({ at, cost: 4_250_000 });
  reports.push({ at: eastern(22, 0) + 30_000, cost: 255_420_000 - reports.length * 4_250_000 });
  let total = 0;
  for (const report of reports.filter((item) => item.at <= until)) {
    vi.setSystemTime(report.at);
    total += report.cost;
    await store.upsertThreadUsageLines({ lines: [usageLine(total, start)] });
  }
  const used = (from: number, to: number) => reports.filter(({ at }) => at >= from && at < to && at <= until)
    .reduce((sum, { cost }) => sum + cost, 0);
  return { total, used, complete: () => store.completeThreadUsageTurn({
    backend: "codex", threadId: "orchard", turnId: "long", completedAt: eastern(22, 1) }) };
}

async function readLong(store: SqliteOverlayStore, request: ReadUsageActivityRequest) {
  const { rows } = await store.readUsageActivity({ includeTimeline: true, ...request });
  return rows.find((row) => row.line.usageLineId === "long-line")!;
}

it("puts only the 10–11 PM usage of a seven-hour turn in that hour, and splits it at the 8:40 PM reset", async () => {
  const store = new SqliteOverlayStore(openInMemoryStateDb());
  const turn = await longTurn(store);
  await turn.complete();
  expect(turn.total).toBe(255_420_000);

  const day = await readLong(store, { from: eastern(0, 0), to: eastern(23, 0) });
  expect(day.line).toMatchObject({ startedAt: eastern(15, 5), completedAt: eastern(22, 1), totalCostMicros: 255_420_000 });
  const lastHour = usageIncurredIn(day, eastern(22, 0), eastern(23, 0));
  expect(lastHour).toEqual({ costMicros: turn.used(eastern(22, 0), eastern(23, 0)), estimatedMicros: 0 });
  expect(lastHour.costMicros).toBeLessThan(5_000_000);
  // Every hour bar of the day is exact.
  for (let hour = 15; hour < 23; hour += 1) {
    expect(usageIncurredIn(day, eastern(hour, 0), eastern(hour + 1, 0)))
      .toEqual({ costMicros: turn.used(eastern(hour, 0), eastern(hour + 1, 0)), estimatedMicros: 0 });
  }

  const reset = eastern(20, 40);
  const sinceReset = await readLong(store, { from: reset, to: eastern(23, 0) });
  expect(usageIncurredIn(sinceReset, reset, eastern(23, 0)))
    .toEqual({ costMicros: turn.used(reset, eastern(23, 0)), estimatedMicros: 0 });
  // A reset between two steps leaves at most that step's usage to estimate.
  const offGrid = reset + 2.5 * MINUTE;
  const loose = usageIncurredIn(await readLong(store, { from: offGrid, to: eastern(23, 0) }), offGrid, eastern(23, 0));
  expect(Math.abs(loose.costMicros - turn.used(offGrid, eastern(23, 0)))).toBeLessThanOrEqual(4_250_000);
});

it("places a turn that is still running, before it has any end", async () => {
  const store = new SqliteOverlayStore(openInMemoryStateDb());
  const turn = await longTurn(store, eastern(21, 30));
  const row = await readLong(store, { from: eastern(20, 0), to: eastern(21, 35) });
  expect(row.line.completedAt).toBeUndefined();
  expect(usageIncurredIn(row, eastern(20, 0), eastern(21, 35)))
    .toEqual({ costMicros: turn.used(eastern(20, 0), eastern(21, 35)), estimatedMicros: 0 });
});

it("keeps a turn recorded before checkpoints readable, as an estimate", async () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  const turn = await longTurn(store);
  await turn.complete();
  db.raw.exec("DELETE FROM thread_usage_checkpoints");
  const row = await readLong(store, { from: eastern(22, 0), to: eastern(23, 0) });
  expect(row).not.toHaveProperty("checkpoints");
  const used = usageIncurredIn(row, eastern(22, 0), eastern(23, 0));
  expect(used.costMicros).toBeGreaterThan(0);
  expect(used.estimatedMicros).toBe(used.costMicros);
});

it("returns checkpoints only to a reader that asks, and drops them with their line", async () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  await longTurn(store);
  const window = { from: eastern(0, 0), to: eastern(23, 0) };
  const [plain] = (await store.readUsageActivity(window)).rows;
  expect(plain).not.toHaveProperty("checkpoints");
  const { checkpoints } = await readLong(store, window);
  // One per hour bar the turn reached, not one per 5-minute step.
  expect(checkpoints!.length).toBeLessThanOrEqual(8);
  expect(db.raw.prepare("SELECT COUNT(*) AS n FROM thread_usage_checkpoints").get()).toEqual({ n: 59 });
  db.raw.exec("DELETE FROM thread_usage_lines");
  expect(db.raw.prepare("SELECT COUNT(*) AS n FROM thread_usage_checkpoints").get()).toEqual({ n: 0 });
});

it("ignores replays, repeats and stale totals", async () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  const start = eastern(15, 0);
  const write = async (minute: number, cost: number, fromReplay = false, changed: Partial<ThreadUsageLineRecord> = {}) => {
    vi.setSystemTime(start + minute * MINUTE);
    await store.upsertThreadUsageLines({ lines: [usageLine(cost, start, changed)], fromReplay });
  };
  await write(1, 100);
  await write(12, 100);
  // The line itself changes here, but no usage was added.
  await write(17, 100, false, { modelLabel: "GPT-5.5 renamed", status: "finalized" });
  await write(22, 200, true);
  expect(db.raw.prepare("SELECT COUNT(*) AS n FROM thread_usage_checkpoints").get()).toEqual({ n: 0 });
  await write(32, 300);
  expect(db.raw.prepare("SELECT at, total_cost_micros AS cost FROM thread_usage_checkpoints").all())
    .toEqual([{ at: start + 32 * MINUTE, cost: 200 }]);
});

it("matches a raw report log for any mix of growth, repeats, replays, flush batches and reopened stores", async () => {
  const start = eastern(12, 0);
  const step = fc.record({
    kind: fc.constantFrom("grow", "grow", "grow", "repeat", "replay", "reopen"),
    turn: fc.integer({ min: 0, max: 2 }),
    // Seconds, sometimes past several 5-minute steps.
    wait: fc.oneof(fc.integer({ min: 0, max: 60 }), fc.integer({ min: 0, max: 2_400 })),
    cost: fc.integer({ min: 1, max: 1_000 }),
  });
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 40, size: "max" }), async (steps) => {
    const db = openInMemoryStateDb();
    let store = new SqliteOverlayStore(db);
    const totals = [0, 0, 0];
    const log: Array<{ turn: number; at: number; cost: number }> = [];
    const lineOf = (turn: number) => usageLine(totals[turn], start, { threadId: `t${turn}`, turnId: `u${turn}`, usageLineId: `l${turn}`, usageTurnId: `ut${turn}` });
    let at = start;
    for (const { kind, turn, wait, cost } of steps) {
      at += wait * 1_000;
      vi.setSystemTime(at);
      if (kind === "reopen") { store = new SqliteOverlayStore(db); continue; }
      if (kind === "grow") {
        // A flush carries every turn; only one of them moved.
        totals[turn] += cost;
        log.push({ turn, at, cost });
        await store.upsertThreadUsageLines({ lines: [0, 1, 2].filter((id) => totals[id]).map(lineOf) });
      } else if (totals[turn]) await store.upsertThreadUsageLines({ lines: [lineOf(turn)], fromReplay: kind === "replay" });
    }
    const from = eastern(0, 0);
    const to = eastern(23, 0) + 24 * HOUR;
    const { rows } = await store.readUsageActivity({ from, to, includeTimeline: true });
    for (const row of rows) {
      const own = log.filter((item) => `l${item.turn}` === row.line.usageLineId);
      for (let hour = eastern(12, 0); hour <= at; hour += HOUR) {
        const used = usageIncurredIn(row, hour, hour + HOUR);
        const reported = own.filter((item) => item.at >= hour && item.at < hour + HOUR).reduce((sum, item) => sum + item.cost, 0);
        // The span before a turn's first report is the only one not observed.
        if (own[0].at < start + HOUR) expect(used).toEqual({ costMicros: reported, estimatedMicros: 0 });
      }
    }
    expect(rows).toHaveLength(totals.filter(Boolean).length);
    db.close();
  }), { numRuns: 5 });
});

it("budgets one extra row per line per 5-minute step and no extra commit", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pwragent-usage-checkpoint-budget-");
  const state = openFreshStateDb(temp.dbPath);
  try {
    const store = new SqliteOverlayStore(state);
    const start = eastern(15, 0);
    vi.setSystemTime(start);
    await store.upsertThreadUsageLines({ lines: [usageLine(1_000, start)] });
    state.raw.pragma("wal_checkpoint(TRUNCATE)");
    resetSqliteWriteMetrics();
    const measure = (enabled: boolean, offset: number) => measureSqliteWrites(async () => {
      for (let second = 10; second <= 1_200; second += 10) {
        // The control holds the clock inside one step.
        vi.setSystemTime(start + offset + (enabled ? second * 1_000 : second));
        await store.upsertThreadUsageLines({ lines: [usageLine(1_000 + offset + second, start)] });
      }
    });
    const { writes: control } = await measure(false, 0);
    const { writes } = await measure(true, HOUR);
    expect(control.commits).toBe(120);
    expect(writes.commits).toBe(control.commits);
    // The jump to the later hour, then four step changes in 20 minutes.
    expect(writes.statements - control.statements).toBe(5);
    expect(writes.rowsChanged - control.rowsChanged).toBe(5);
    expectSqliteWriteBudget({
      scenario: "usage-checkpoints-long-turn",
      note: `A turn reporting every 10 seconds for 20 minutes: 120 flushes and 5 checkpoint rows, no added commit. Control inside one step wrote ${control.walBytes} WAL bytes. At most 12 rows per line per hour: 10 turns reporting for 8 hours add 960 rows a day.`,
      writes,
    });
  } finally {
    state.close();
    removeTempStateDbDir(temp.tempDir);
  }
});
