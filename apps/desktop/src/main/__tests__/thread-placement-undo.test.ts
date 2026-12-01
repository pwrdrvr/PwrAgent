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

it("rejects an old Wake after another Snooze and Wake return to the same placement", async () => {
  // Two owner processes can write the same profile. The receipt must notice their
  // placement changes even when the pin, settle, and snooze fields are again empty.
  const other = StateDb.open(db.raw.name);
  try {
    const intervening = new SqliteOverlayStore(other);
    store.setThreadsSnoozed({ threads: [ref], snoozedUntil: 1_000, at: 10 });
    const [firstWake] = store.setThreadsSnoozed({ threads: [ref], at: 20, captureUndo: true });
    intervening.setThreadsSnoozed({ threads: [ref], snoozedUntil: 2_000, at: 30 });
    intervening.setThreadsSnoozed({ threads: [ref], at: 40 });
    expect(store.restoreThreadPlacements([firstWake!.undo!], 50)).toEqual([]);
    expect((await store.getThreadOverlayState(ref))?.snoozedUntil).toBeUndefined();
  } finally {
    other.close();
  }
});

it("restores only a missing archived viewer mount and mints a new mount identity", async () => {
  const peer = { ...ref, target: { scope: "remote" as const, instanceId: "peer-a" } };
  await store.addRemoteThreadPin({ ref: peer, instanceLabel: "Peer A" });
  await store.setRemoteThreadLocalPin({ ref: peer, pinnedRank: "100" });
  const original = (await store.readRemoteThreadPin(peer))!;
  const removed = await store.takeRemoteThreadPin(peer, original.mountToken!);
  expect(removed?.localPinnedRank).toBe("100");

  const { writes } = await measureSqliteWrites(async () => {
    expect(await store.restoreRemoteThreadPin(removed!)).toBe(true);
    expect(await store.restoreRemoteThreadPin(removed!)).toBe(false);
  });
  expectSqliteWriteBudget({
    scenario: "archive-undo-restore-viewer-mount",
    note: "Restore one missing viewer mount in one commit, with zero writes if the viewer already mounted it again.",
    writes,
  });
  expect(await store.readRemoteThreadPin(peer)).toMatchObject({ localPinnedRank: "100" });
  expect((await store.readRemoteThreadPin(peer))?.mountToken).not.toBe(original.mountToken);
  expect(await store.takeRemoteThreadPin(peer, original.mountToken!)).toBeUndefined();

  await store.setRemoteThreadLocalPin({ ref: peer, pinnedRank: "200" });
  expect(await store.restoreRemoteThreadPin(removed!)).toBe(false);
  expect((await store.readRemoteThreadPin(peer))?.localPinnedRank).toBe("200");
});

it("allows an earlier receipt after Undo actually reverses the later placement", async () => {
  store.setThreadsSnoozed({ threads: [ref], snoozedUntil: 1_000, at: 10 });
  const [wake] = store.setThreadsSnoozed({ threads: [ref], at: 20, captureUndo: true });
  const [settle] = store.setThreadsSettled({ threads: [ref], settled: true, at: 30, captureUndo: true });
  expect(store.restoreThreadPlacements([settle!.undo!], 40)).toHaveLength(1);
  expect(store.restoreThreadPlacements([wake!.undo!], 50)).toHaveLength(1);
  expect((await store.getThreadOverlayState(ref))?.snoozedUntil).toBe(1_000);
});
