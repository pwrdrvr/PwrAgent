import { expect, it } from "vitest";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import { reserveFactoryLaunchControl } from "../factory/factory-launch-controls";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("claims one running turn across two WAL connections, replay and a restart with tied timestamps", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-owner-admission-");
  const db = StateDb.open(dbPath);
  const peer = StateDb.open(dbPath);
  try {
    const { ports, events, errors, item } = automaticFixture();
    const first = new SqliteFactoryWorkflowRunStore(db);
    const second = new SqliteFactoryWorkflowRunStore(peer);
    ports.store = first;
    const complete = ports.owner.advance;
    let settle = false;
    ports.owner.advance = async (input) => {
      if (settle) return complete(input);
      events.push(input);
      return { status: "running", turnId: "one" };
    };
    const { writes } = await measureSqliteWrites(async () => {
      const owner = createFactoryAutomaticScheduler(ports);
      owner.request();
      await owner.drain();
      const claimed = item().run!;
      expect(claimed.running?.turnId).toBe("one");
      expect(second.compareAndSet(undefined, claimed)).toBe(false);
      owner.dispose();
      ports.store = second;
      const restart = createFactoryAutomaticScheduler(ports);
      restart.request();
      await restart.drain();
      expect(events.map((event) => event.resume)).toEqual([false, true]);
      expect(events[1]?.claimId).toBe(events[0]?.claimId);
      settle = true;
      restart.request();
      await restart.drain();
      expect(first.compareAndSet(claimed, { ...claimed, heldUntil: 999 })).toBe(false);
      expect(item().run?.done.map((entry) => entry.stepId)).toEqual(["investigate", "review", "rebase", "verify", "open_pr"]);
      expect(errors).toEqual([]);
    });
    expect(writes.walSampleErrors).toBe(0);
    expectSqliteWriteBudget({
      scenario: "factory-launch-owner",
      note: "Five claim and completion pairs plus one turn ID. Duplicate observations and stale competing writes cost zero.",
      writes,
    });
  } finally {
    db.close();
    peer.close();
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    removeTempStateDbDir(tempDir);
  }
});

it("reserves Commit before Git, carries a concurrent hold through settlement and rejects another initiator", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const { dbPath, tempDir } = createTempStateDb("factory-control-");
  const db = StateDb.open(dbPath);
  const peer = StateDb.open(dbPath);
  try {
    const { ports, item, identity, projectKey, events } = automaticFixture();
    const first = new SqliteFactoryWorkflowRunStore(db);
    const second = new SqliteFactoryWorkflowRunStore(peer);
    ports.store = second;
    const request = { ...identity, projectKey, stepId: "commit", override: "commit_only" as const };
    const { writes } = await measureSqliteWrites(async () => {
      const original = item();
      const manual = reserveFactoryLaunchControl(original, request, first);
      expect(() => reserveFactoryLaunchControl(original, request, second)).toThrow("busy");
      const owner = createFactoryAutomaticScheduler(ports);
      owner.request();
      await owner.drain();
      expect(events).toHaveLength(0);
      const active = item().run!;
      expect(active.running?.manualActionId).toBeTruthy();
      const hold = reserveFactoryLaunchControl(item(), { ...request, override: "hold" }, second);
      hold.saveWorkflowRun({ ...active, heldUntil: 1000 });
      hold.finish();
      manual.saveWorkflowRun({ ...active, done: [{ stepId: "commit", at: 101, headOid: "actual" }] });
      manual.finish();
      expect(item().run).toMatchObject({ heldUntil: 1000, done: [{ headOid: "actual" }] });
      expect(item().run?.running).toBeUndefined();
    });
    expect(writes.walSampleErrors).toBe(0);
    expectSqliteWriteBudget({
      scenario: "factory-launch-manual-commit",
      note: "One Commit reservation, concurrent operator hold and settlement. Rejected competing initiators cost zero.",
      writes,
    });
  } finally {
    db.close();
    peer.close();
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
    removeTempStateDbDir(tempDir);
  }
});
