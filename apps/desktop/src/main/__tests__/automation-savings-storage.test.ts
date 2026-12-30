import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { automationSavings } from "@pwragent/owner-core/automation-savings-ledger";
import { savingsPresets } from "@pwragent/shared/automation-savings";
import { AutomationSavingsStore, dreamingSample, expireSavingsSql } from "@pwragent/sqlite-storage/automation-savings-store";
import { AutomationStore, dreamingScheduleSql, dreamingSchedulesSql } from "@pwragent/sqlite-storage/automation-store";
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

it("preserves unknown cache discounts on a legacy ledger and distinguishes a priced zero after reopening", () => {
  ledger.record("old", { ...event, at: now });
  db.raw.exec("ALTER TABLE automation_savings DROP COLUMN cache_saved");
  db.raw.exec("ALTER TABLE thread_usage_lines DROP COLUMN cache_reads_reported");
  db.close();
  db = StateDb.open(dbPath);
  ledger = new AutomationSavingsStore(db);
  expect(ledger.read(now, now, 1)[0]?.promptCacheSavedMicros).toBeUndefined();
  ledger.record("new", { ...event, at: now + 1, promptCacheSavedMicros: 0 });
  expect(ledger.read(now, now + 1, 2).map(row => row.promptCacheSavedMicros)).toEqual([0, undefined]);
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
  for (const sql of [dreamingScheduleSql, dreamingSchedulesSql]) {
    const plan = JSON.stringify(db.raw.prepare("EXPLAIN QUERY PLAN " + sql).all());
    expect(plan).toContain("automation_dreaming_schedule");
    expect(plan).not.toContain("TEMP B-TREE");
  }
  const result = store.dreamingSchedule();
  expect(result).toEqual({ id: expect.any(String), backend: "codex", threadId: "1", status: "enabled",
    schedule: { kind: "interval", every: 1, unit: "hours" }, nextRunAt: now + day });
  db.raw.prepare("UPDATE automations SET status = 'deleted' WHERE thread_id = '1'").run();
  expect(store.dreamingSchedule()).toMatchObject({ threadId: "2", status: "paused" });
});

it("keeps the exact Dreaming scope through pause and reopen without exposing the rest of the script input", () => {
  const store = new AutomationStore(db);
  const schedule = { kind: "interval", every: 24, unit: "hours" } as const;
  const projectKey = "directory:/work/Code with spaces";
  const record = store.createAutomation({
    backend: "codex", threadId: "local", name: "Optimize", taskPrompt: "private", schedule,
    executionMode: "script", scriptSlug: "dreaming", scriptInput: { projectKey, privateNote: "hidden" }, now,
  });
  const expected = { id: record.id, backend: record.backend, threadId: record.threadId, schedule, projectKey };
  expect(store.dreamingSchedule()).toEqual({ ...expected, status: "enabled" });
  store.pauseAutomation(record.id, now + 1);
  db.close();
  db = StateDb.open(dbPath);
  expect(new AutomationStore(db).dreamingSchedule()).toEqual({ ...expected, status: "paused" });
});

it("lists distinct schedules in priority order, reports incomplete reads and never widens invalid scope to the whole profile", () => {
  const store = new AutomationStore(db);
  const create = (i: number, scriptInput?: Record<string, unknown>) => store.createAutomation({
    backend: "codex", threadId: String(i), name: "Optimize", taskPrompt: "private",
    schedule: { kind: "interval", every: 1, unit: "hours" }, status: i === 2 ? "paused" : "enabled",
    executionMode: "script", scriptSlug: "dreaming", scriptInput, now: now + i,
  });
  create(1);
  create(2, { projectKey: "directory:/work/A" });
  create(3, { targetProjectKey: "directory:/work/B" });
  const expected = [
    ["3", undefined, "directory:/work/B"],
    ["1", undefined, undefined],
    ["2", "directory:/work/A", undefined],
  ];
  const inspect = () => {
    const { schedules, truncated } = store.dreamingSchedules();
    return { truncated, scopes: schedules.map(s => [s.threadId, s.projectKey, s.targetProjectKey]) };
  };
  expect(inspect()).toEqual({ truncated: false, scopes: expected });
  create(4, { projectKey: 1 });
  create(5, { projectKey: "directory:/A", targetProjectKey: "directory:/B" });
  expect(inspect()).toEqual({ truncated: true, scopes: expected });
  expect(store.dreamingSchedule()?.threadId).toBe("3");
  db.raw.transaction(() => {
    for (let i = 6; i < 135; i++) create(i, { projectKey: "directory:/work/" + i });
  })();
  const page = inspect();
  expect(page.truncated).toBe(true);
  expect(page.scopes).toHaveLength(128);
  expect(page.scopes.at(-1)).toEqual(["7", "directory:/work/7", undefined]);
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

it("ranks repeated tool pairs across distinct turns, rejects shell frequency alone and tracks sampled changes without idle writes", async () => {
  const insert = db.raw.prepare("INSERT INTO token_miser_objects(object_id, thread_id, created_at, payload) VALUES (?, 't', ?, ?)");
  let id = 0;
  const tool = (turnId: string, toolName: string, at = now, retrievalRequestUncachedTokens = 25000) =>
    insert.run(String(++id), at, JSON.stringify({ turnId, toolName, retrievalRequestUncachedTokens }));
  tool("a", "Bash");
  tool("a", "Bash");
  tool("b", "Read");
  expect(ledger.signals(now)).toEqual([]);
  tool("b", "Bash");
  tool("b", "Read");
  tool("b", "Bash");
  expect(ledger.signals(now)).toEqual([]);
  tool("c", "Read");
  tool("c", "Bash");
  expect(dreamingSample(db.raw, now, [], true).preview).toMatchObject({ estimatedUsd: 0.001, sampled: false,
    candidates: [{ source: "token_miser", slug: "Read_then_Bash", runs: 2, tokens: 75000 }] });
  const { writes } = await measureSqliteWrites(async () => ledger.track(dreamingSample(db.raw, now, [], false, { id: "card", source: "token_miser", slug: "Read_then_Bash" }).study!));
  expectSqliteWriteBudget({ scenario: "savings-track", note: "One operator-confirmed adoption baseline", writes });
  for (const turn of ["after1", "after2"]) {
    tool(turn, "Read", now + 1);
    tool(turn, "Bash", now + 2, 500);
  }
  expect(dreamingSample(db.raw, now + 5, ledger.studies(), true).preview?.candidates).toEqual([]);
  const idle = await measureSqliteWrites(async () => dreamingSample(db.raw, now + 5, ledger.studies(), false));
  expect(idle.writes.commits).toBe(0);
  expect(dreamingSample(db.raw, now + 5, ledger.studies(), false).evaluations).toMatchObject([
    { id: "card", status: "improved", metric: "tokens", before: 37500, after: 500, afterRuns: 2 },
  ]);
  const end = now + 7 * day;
  const results = dreamingSample(db.raw, end, ledger.studies(), true).evaluations;
  const sealed = await measureSqliteWrites(async () => ledger.finishStudies(results, end));
  expectSqliteWriteBudget({ scenario: "savings-evaluation", note: "One scan seals completed studies together", writes: sealed.writes });
  db.raw.prepare("DELETE FROM token_miser_objects").run();
  expect(dreamingSample(db.raw, end + day, ledger.studies(), true).evaluations).toEqual(results);
  expect((await measureSqliteWrites(async () => ledger.finishStudies(results, end + day))).writes.commits).toBe(0);
});
