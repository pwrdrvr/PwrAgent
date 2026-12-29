import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { StateDb } from "../state/state-db";
import { readStorageMaintenance, STORAGE_GRACE_MS, setStorageHistoryPreference } from "../state/storage-maintenance";
import { retireLegacyToolHistory } from "../state/legacy-tool-history";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const now = STORAGE_GRACE_MS * 2;
const opts = { now, hostPid: process.pid, warningPercent: 25 };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.unstubAllEnvs();
});

function fixture() {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("legacy-tools-");
  const state = StateDb.open(dbPath);
  cleanup.push(() => { state.close(); removeTempStateDbDir(tempDir); });
  const db = state.raw;
  const insert = db.prepare(`INSERT INTO thread_tool_invocations (
    invocation_id,backend,thread_id,turn_id,item_id,tool_name,category,status,observed_at,updated_at,
    output_chars,output_lines,estimated_output_tokens,warning_lines,error_lines,info_lines,debug_lines,output_truncated,noisy
  ) VALUES (?,'codex','shared',?,?,'commandExecution','shell','completed',?,?,?,0,0,0,0,0,0,0,0)`);
  const add = (id: string, turn = id, size = 10, at = 1) => insert.run(id, turn, id, at, at, size);
  const rows = () => db.prepare("SELECT item_id FROM thread_tool_invocations ORDER BY item_id").pluck().all();
  return { db, dbPath, add, rows };
}

it("retires routine rows once and preserves original later-call counts including tied times", async () => {
  const { db, dbPath, add, rows } = fixture();
  setStorageHistoryPreference(db, false);
  add("ordinary");
  add("z", "mixed", 10_000);
  add("y", "mixed");
  add("x", "mixed", 40_000);
  add("a", "mixed", 1, 2);
  add("recent", "recent", 1, now);
  add("old", "recent");
  const { writes } = await measureSqliteWrites(() => retireLegacyToolHistory(db, opts));
  expect(rows()).toEqual(["old", "recent", "x", "z"]);
  expect(readStorageMaintenance(db)).toMatchObject({ historyEnabled: false, legacyToolHistoryRetired: true });
  const saved = db.prepare("SELECT replays FROM thread_tool_turn_summaries").pluck().get() as string;
  expect(new Map(JSON.parse(saved))).toEqual(new Map([["z", 3], ["x", 1]]));
  expectSqliteWriteBudget({ scenario: "legacy-tool-retirement", writes, note: "One startup transaction for replay counts, routine rows and completion" });
  setStorageHistoryPreference(db, true);
  const reopened = StateDb.open(dbPath);
  try {
    const prepare = vi.spyOn(reopened.raw, "prepare");
    const repeat = await measureSqliteWrites(() => retireLegacyToolHistory(reopened.raw, { ...opts, now: now * 5 }));
    expect(prepare.mock.calls.some(([sql]) => String(sql).includes("thread_tool_invocations"))).toBe(false);
    expectSqliteWriteBudget({ scenario: "legacy-tool-retirement-repeat", writes: repeat.writes, note: "Completed retirement skips later startup scans and writes" });
    expect(rows()).toEqual(["old", "recent", "x", "z"]);
  } finally { reopened.close(); }
});

it("preserves protected evidence, scopes turn ownership and leaves existing summaries alone", () => {
  const { db, add, rows } = fixture();
  for (const id of ["analysis", "legacy", "unknown", "active", "history", "incident", "alert", "saved", "truncated", "noisy", "remove"]) add(id);
  db.exec(`
    UPDATE thread_tool_invocations SET backend='claude', turn_id='remove' WHERE item_id='analysis';
    INSERT INTO thread_tool_analysis (backend,thread_id,analyzer_version,analyzed_at,completeness,entry_count,invocation_count,missing_output_count,page_count)
      VALUES ('claude','shared','v1',0,'complete',0,0,0,0);
    INSERT INTO token_miser_objects VALUES ('obj','shared',0,'{"turnId":"legacy","threadId":"shared"}');
    INSERT INTO token_miser_objects VALUES ('other','other',0,'{"turnId":"remove","threadId":"other"}');
    INSERT INTO token_miser_objects VALUES ('broken','unknown',0,'legacy data');
    UPDATE thread_tool_invocations SET thread_id='unknown' WHERE item_id='unknown';
    UPDATE thread_tool_invocations SET status='in_progress' WHERE item_id='active';
    UPDATE thread_tool_invocations SET source='history' WHERE item_id='history';
    UPDATE thread_tool_invocations SET incident_only=1 WHERE item_id='incident';
    UPDATE thread_tool_invocations SET output_truncated=1 WHERE item_id='truncated';
    UPDATE thread_tool_invocations SET noisy=1 WHERE item_id='noisy';
    INSERT INTO thread_tool_invocation_alerts (
      alert_id,backend,thread_id,kind,severity,tool_name,first_observed_at,last_observed_at,invocation_count,
      total_output_chars,estimated_output_tokens,message,suggested_prompt,created_at,updated_at,invocation_ids
    ) VALUES ('id','codex','shared','warning','warning','shell',1,1,1,0,0,'msg','prompt',1,1,'["alert"]');
    INSERT INTO thread_tool_turn_summaries VALUES ('codex','shared','saved','[]','[]');
  `);
  const before = rows();
  retireLegacyToolHistory(db, opts);
  expect(rows()).toEqual(before.filter(id => id !== "remove"));
  expect(db.prepare("SELECT turn_id FROM thread_tool_turn_summaries").pluck().all()).toEqual(["saved"]);
});

it("rolls the marker, counts and deletions back together on interruption and can retry", () => {
  const { db, add, rows } = fixture();
  add("big", "mixed", 40_000);
  add("small", "mixed");
  db.exec(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON meta WHEN NEW.key='storage_maintenance_v1'
    BEGIN SELECT RAISE(ABORT, 'cancelled'); END`);
  expect(() => retireLegacyToolHistory(db, opts)).toThrow("cancelled");
  expect(rows()).toEqual(["big", "small"]);
  expect(db.prepare("SELECT count(*) FROM thread_tool_turn_summaries").pluck().get()).toBe(0);
  expect(readStorageMaintenance(db).legacyToolHistoryRetired).toBeUndefined();
  db.exec("DROP TRIGGER interrupt");
  retireLegacyToolHistory(db, opts);
  expect(rows()).toEqual(["big"]);
});

it("defers without a receipt until exclusive access and disk headroom are available", () => {
  const { db, dbPath, add, rows } = fixture();
  add("old");
  db.prepare(`INSERT INTO app_runtime_instances (
    instance_id, profile_name, process_id, started_at, heartbeat_at, desired_messaging_enabled, effective_messaging_enabled
  ) VALUES ('peer','fixture',?,1,1,0,0)`).run(process.pid);
  expect(retireLegacyToolHistory(db, { ...opts, hostPid: -1 })).toBe("busy");
  const disk = fs.statfsSync(dbPath);
  const space = vi.spyOn(fs, "statfsSync").mockReturnValue({ ...disk, bavail: 1 });
  try {
    expect(retireLegacyToolHistory(db, opts)).toBe("low-disk");
  } finally { space.mockRestore(); }
  expect(readStorageMaintenance(db).legacyToolHistoryRetired).toBeUndefined();
  expect(rows()).toEqual(["old"]);
  expect(retireLegacyToolHistory(db, opts)).toBe(1);
});

it("records an empty pass and never revisits calls arriving later", () => {
  const { db, add, rows } = fixture();
  expect(retireLegacyToolHistory(db, opts)).toBe(0);
  add("late");
  expect(retireLegacyToolHistory(db, { ...opts, now: now * 2 })).toBe(0);
  expect(rows()).toEqual(["late"]);
});
