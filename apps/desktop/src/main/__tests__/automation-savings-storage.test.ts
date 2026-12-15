import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { automationSavings } from "@pwragent/owner-core/automation-savings-ledger";
import { savingsPresets } from "@pwragent/shared/automation-savings";
import { AutomationSavingsStore, expireSavingsSql } from "@pwragent/sqlite-storage/automation-savings-store";
import { AutomationStore, dreamingScheduleSql } from "@pwragent/sqlite-storage/automation-store";
import { readAutomationSavings } from "../automation-savings/summary";
import * as appState from "../state/app-state";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { savingsWorker } from "./helpers/savings-worker";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const day = 86_400_000;
const now = Date.UTC(2026, 11, 15, 12);
const first = Date.UTC(2026, 11, 15) - 89 * day;
const event = { kind: "script" as const, slug: "ci", runId: "one", units: 1, measuredMicros: 0, estimatedMicros: 0 };
let tempDir: string;
let dbPath: string;
let db: StateDb;
let ledger: AutomationSavingsStore;

beforeEach(() => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  ({ dbPath, tempDir } = createTempStateDb("savings-storage-"));
  db = StateDb.open(dbPath);
  ledger = new AutomationSavingsStore(db);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  db.close();
  removeTempStateDbDir(tempDir);
});

it("reads just the preferred Dreaming schedule without hydrating unrelated automations or any run history", () => {
  const store = new AutomationStore(db);
  for (const [i, status] of (["enabled", "enabled", "paused", "deleted"] as const).entries()) {
    store.createAutomation({
      backend: "codex", threadId: String(i), name: "Optimize", taskPrompt: "private",
      schedule: { kind: "interval", every: 1, unit: "hours" }, status, now: now + i,
      executionMode: "script", scriptSlug: "dreaming", nextRunAt: now + day,
    });
  }
  db.raw.prepare("UPDATE automations SET payload = 'broken' WHERE thread_id = '0'").run();
  const plan = JSON.stringify(db.raw.prepare("EXPLAIN QUERY PLAN " + dreamingScheduleSql).all());
  expect(plan).toContain("automation_dreaming_schedule");
  expect(plan).not.toContain("TEMP B-TREE");
  const result = store.dreamingSchedule();
  expect(result).toEqual({ backend: "codex", threadId: "1", status: "enabled", nextRunAt: now + day });
  db.raw.prepare("UPDATE automations SET status = 'deleted' WHERE thread_id = '1'").run();
  expect(store.dreamingSchedule()).toMatchObject({ threadId: "2", status: "paused" });
});

it("expires the oldest 1024 receipts per sweep, preserves the entire 90th UTC day and leaves idle sweeps clean", async () => {
  const plan = db.raw.prepare("EXPLAIN QUERY PLAN " + expireSavingsSql).all(first) as { detail: string }[];
  expect(plan.map(p => p.detail).filter(detail => detail.includes("automation_savings"))).toEqual([
    expect.stringContaining("SEARCH automation_savings USING PRIMARY KEY (at=? AND id=?)"),
    expect.stringContaining("SEARCH automation_savings USING PRIMARY KEY (at<?)"),
  ]);
  db.raw.transaction(() => {
    for (let i = 0; i <= 1025; i++) ledger.record(String(i), { ...event, at: first - i });
  })();
  const sweep = await measureSqliteWrites(async () => db.cleanupExpired(now, 0));
  expect(ledger.read(0, now, 3).map(e => e.at)).toEqual([first, first - 1]);
  db.cleanupExpired(now, 0);
  expect(ledger.read(0, now, 3).map(e => e.at)).toEqual([first]);
  const idle = await measureSqliteWrites(async () => db.cleanupExpired(now, 0));
  expect(idle.writes.walBytes).toBe(0);
  expect(idle.writes.tables.map(row => row.table)).not.toContain("automation_savings");
  expectSqliteWriteBudget({ scenario: "savings-expiry", note: "One bounded batch inside existing hourly cleanup", writes: sweep.writes });
});

it("shares one off-thread read across concurrent callers and presets, invalidating on local and remote writes and UTC rollover", async () => {
  const peer = StateDb.open(dbPath);
  try {
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
    const resolve = await savingsWorker(tempDir);
    const read = vi.spyOn(AutomationSavingsStore.prototype, "read");
    ledger.record("first", { ...event, at: first });
    expect((await readAutomationSavings({ days: 7 })).substitutions).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
    const expected = savingsPresets.map(baseline => automationSavings(ledger, { baseline, days: 90 }, now));
    read.mockClear();
    const results = await Promise.all(savingsPresets.map(baseline => readAutomationSavings({ baseline, days: 90 })));
    expect(results).toEqual(expected);
    results[1]!.daily.length = 0;
    db.setMeta("unrelated", "background write");
    expect(await readAutomationSavings({ days: 90 })).toEqual(expected[1]);
    expect(read).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
    ledger.record("second", { ...event, at: now });
    // Commit while the previous revision is in flight. The first reader
    // may observe either snapshot. All later callers must see the new one.
    const pending = readAutomationSavings({ days: 90 });
    new AutomationSavingsStore(peer).record("third", { ...event, at: now });
    const burst = Promise.all(savingsPresets.map(baseline => readAutomationSavings({ days: 90, baseline })));
    expect([2, 3]).toContain((await pending).substitutions);
    expect((await burst).map(result => result.substitutions)).toEqual([3, 3, 3, 3]);
    vi.mocked(Date.now).mockReturnValue(now + day);
    expect((await readAutomationSavings({ days: 90 })).substitutions).toBe(2);
    expect(resolve).toHaveBeenCalledTimes(4);
  } finally {
    peer.close();
  }
});
