import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const ref = { backend: "codex" as const, threadId: "thread-a" };
let db: StateDb;
let store: SqliteOverlayStore;
let tempDir: string;

beforeEach(() => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pwragent-undo-placement");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
  store = new SqliteOverlayStore(db);
});

afterEach(() => {
  db.close();
  removeTempStateDbDir(tempDir);
  vi.unstubAllEnvs();
});

it.each(["pin", "read watermark", "snooze"] as const)("restores the prior %s when undoing Settle", async (field) => {
  if (field === "pin") await store.setThreadPin({ ...ref, pinned: true });
  if (field === "snooze") store.setThreadsSnoozed({ threads: [ref], snoozedUntil: 1_000, at: 10 });
  const read = async () => {
    const state = await store.getThreadOverlayState(ref);
    if (field === "pin") return state?.pinnedRank;
    if (field === "snooze") return state?.snoozedUntil;
    return state?.lastSeenUpdatedAt;
  };
  const baseline = await read();
  const [change] = store.setThreadsSettled({ threads: [{ ...ref, seenUpdatedAt: 21 }], settled: true, at: 25, captureUndo: true });
  expect(store.restoreThreadPlacements([change!.undo!], 26)).toHaveLength(1);
  expect(await read()).toBe(baseline);
  expect((await store.getThreadOverlayState(ref))?.settledAt).toBeUndefined();
});

it("keeps a later read and skips a superseding placement", async () => {
  const other = { ...ref, threadId: "thread-b" };
  const changes = store.setThreadsSettled({
    threads: [{ ...ref, seenUpdatedAt: 21 }, other], settled: true, at: 25, captureUndo: true,
  }).map(({ undo }) => undo!);
  await store.markThreadSeen({ ...ref, seenAt: 26, seenUpdatedAt: 24 });
  await store.setThreadPin({ ...other, pinned: true });
  expect(store.restoreThreadPlacements(changes, 27).map(({ threadId }) => threadId)).toEqual([ref.threadId]);
  expect((await store.getThreadOverlayState(ref))?.lastSeenUpdatedAt).toBe(24);
  expect((await store.getThreadOverlayState(other))?.pinnedRank).toBeDefined();
  expect(store.restoreThreadPlacements(changes, 28)).toEqual([]);
});

it("does not reapply a snooze whose original wake time passed", () => {
  store.setThreadsSnoozed({ threads: [ref], snoozedUntil: 100, at: 10 });
  const [wake] = store.setThreadsSnoozed({ threads: [ref], at: 40, captureUndo: true });
  expect(store.restoreThreadPlacements([wake!.undo!], 100)).toEqual([]);
});

it("writes one commit for a project-sized undo and zero on replay", async () => {
  const threads = Array.from({ length: 32 }, (_, index) => ({ ...ref, threadId: `thread-${index}` }));
  const changes = store.setThreadsSettled({ threads, settled: true, at: 25, captureUndo: true }).map(({ undo }) => undo!);
  const { writes } = await measureSqliteWrites(() => {
    expect(store.restoreThreadPlacements(changes, 26)).toHaveLength(threads.length);
    expect(store.restoreThreadPlacements(changes, 27)).toEqual([]);
  });
  expectSqliteWriteBudget({
    scenario: "thread-placement-undo-batch",
    note: "Undo a 32-thread project Settle in one commit, with no writes on replay.",
    writes,
  });
});

it("keeps a newer viewer pin through delayed Settle and Undo cleanup", async () => {
  const peer = { ...ref, target: { scope: "remote" as const, instanceId: "peer-a" } };
  await store.addRemoteThreadPin({ ref: peer, instanceLabel: "Peer A" });
  await store.setRemoteThreadLocalPin({ ref: peer, pinnedRank: "200" });

  await expect(store.setRemoteThreadLocalPin({ ref: peer, pinned: false, expectedPinnedRank: "100" }))
    .resolves.toEqual({ pinnedRank: "200", applied: false });
  await expect(store.setRemoteThreadLocalPin({ ref: peer, pinnedRank: "100", expectedPinnedRank: null }))
    .resolves.toEqual({ pinnedRank: "200", applied: false });

  const { writes } = await measureSqliteWrites(async () => {
    await expect(store.setRemoteThreadLocalPin({ ref: peer, pinned: false, expectedPinnedRank: "200" }))
      .resolves.toEqual({ applied: true });
    await expect(store.setRemoteThreadLocalPin({ ref: peer, pinnedRank: "200", expectedPinnedRank: null }))
      .resolves.toEqual({ pinnedRank: "200", applied: true });
  });
  expectSqliteWriteBudget({
    scenario: "peer-placement-undo-pin",
    note: "Clear a viewer-owned pin after peer Settle and put it back on Undo, one existing pin write per operator action.",
    writes,
  });
});
