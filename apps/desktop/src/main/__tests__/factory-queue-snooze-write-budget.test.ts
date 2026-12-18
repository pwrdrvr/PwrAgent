import { rm } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import {
  DEFAULT_FACTORY_QUEUE_SNOOZE_MS,
  isFactoryQueueSnoozeActive,
} from "@pwragent/shared/factory-proof";
import { SqliteFactoryQueueSnoozeStore } from "@pwragent/sqlite-storage/factory-queue-snooze-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb } from "./sqlite-test-utils";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const REPO_KEY = "github.com/northwind-labs/aster";
const NOW = 1_800_000_000_000;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

it("persists Queue snoozes across StateDb restarts, wakes on head advance or expiry with 0 SQLite writes, and keeps snooze/unsnooze commits bounded", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("pwragent-factory-snooze-budget-");
  let db = StateDb.open(dbPath);
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryQueueSnoozeStore(db);
  const until = NOW + DEFAULT_FACTORY_QUEUE_SNOOZE_MS;

  // Measure snooze (1 commit) + identical idempotent snooze (0 commits) + unsnooze (1 commit) + missing unsnooze (0 commits).
  const writeMeasurement = await measureSqliteWrites(() => {
    const first = store.snooze({
      repositoryKey: REPO_KEY,
      prNumber: 518,
      headOid: HEAD_A,
      snoozedUntil: until,
      now: NOW,
    });
    expect(first.headOid).toBe(HEAD_A);

    // Identical repeat snooze: 0 writes!
    const repeat = store.snooze({
      repositoryKey: REPO_KEY,
      prNumber: 518,
      headOid: HEAD_A,
      snoozedUntil: until,
      now: NOW + 1_000,
    });
    expect(repeat.snoozedAt).toBe(NOW);

    // Unsnooze removes row: 1 commit.
    expect(store.unsnooze({ repositoryKey: REPO_KEY, prNumber: 518 })).toBe(true);
    // Repeat unsnooze on missing row: 0 writes!
    expect(store.unsnooze({ repositoryKey: REPO_KEY, prNumber: 518 })).toBe(false);
  });

  expectSqliteWriteBudget({
    scenario: "factory-queue-snooze-upsert-idempotent-unsnooze",
    writes: writeMeasurement.writes,
    note: "Snooze (1 commit) + identical repeat (0) + unsnooze (1) + missing unsnooze (0) = 2 commits total",
  });
  expect(writeMeasurement.writes.commits).toBe(2);

  // Persist a snooze outside measurement, close & reopen DB to prove restart durability.
  store.snooze({
    repositoryKey: REPO_KEY,
    prNumber: 520,
    headOid: HEAD_A,
    snoozedUntil: until,
    now: NOW,
  });
  db.close();
  db = StateDb.open(dbPath);
  const reopenedStore = new SqliteFactoryQueueSnoozeStore(db);

  // Measure 50 list() reads + head-advance & time-expiry wake evaluations: MUST be 0 SQLite commits.
  const readMeasurement = await measureSqliteWrites(() => {
    for (let i = 0; i < 50; i += 1) {
      const active = reopenedStore.list(NOW + 60_000);
      expect(active).toHaveLength(1);
      expect(active[0]!.prNumber).toBe(520);
      expect(isFactoryQueueSnoozeActive(active[0]!, HEAD_A, NOW + 60_000)).toBe(true);
      // Head advanced -> auto-wakes with 0 writes!
      expect(isFactoryQueueSnoozeActive(active[0]!, HEAD_B, NOW + 60_000)).toBe(false);
      // Past snoozedUntil -> auto-wakes with 0 writes!
      expect(isFactoryQueueSnoozeActive(active[0]!, HEAD_A, until)).toBe(false);
      expect(reopenedStore.list(until)).toHaveLength(0);
    }
  });

  expectSqliteWriteBudget({
    scenario: "factory-queue-snooze-reads-and-wake",
    writes: readMeasurement.writes,
    note: "50 persisted Queue snooze reads + head-advance/expiry wake checks perform 0 SQLite commits (0 MB/day)",
  });
  expect(readMeasurement.writes.commits).toBe(0);
});
