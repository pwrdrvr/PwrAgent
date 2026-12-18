import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isThreadSnoozed, isThreadWoken } from "@pwragent/shared/contracts/thread-snooze";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

/**
 * Snooze against the owner's real SQLite store:
 * - Snooze keeps `pinnedRank` intact and restores that exact pinned slot on
 *   wake or Unsnooze.
 * - Waking writes nothing (0 commits): `now >= snoozedUntil` wakes in memory.
 * - Viewing/marking read a woken thread writes `lastSeenAt >= snoozedUntil`
 *   even inside the stamp freshness interval, clearing the Woke marker.
 * - Snooze and Settle are mutually exclusive; archive/restore clears snooze.
 */

const THREADS = ["a", "b", "c", "d"] as const;
type ThreadId = (typeof THREADS)[number];
type Model = Record<ThreadId, {
  pinnedRank?: string;
  settled: boolean;
  snoozedUntil?: number;
  snoozedAt?: number;
}>;

type Command =
  | { kind: "pin"; thread: ThreadId }
  | { kind: "unpin"; thread: ThreadId }
  | { kind: "snooze"; thread: ThreadId; duration: number }
  | { kind: "unsnooze"; thread: ThreadId }
  | { kind: "settle"; thread: ThreadId }
  | { kind: "archive"; thread: ThreadId }
  | { kind: "restore"; thread: ThreadId };

const thread = fc.constantFrom(...THREADS);
const command: fc.Arbitrary<Command> = fc.oneof(
  thread.map((id) => ({ kind: "pin" as const, thread: id })),
  thread.map((id) => ({ kind: "unpin" as const, thread: id })),
  fc.record({
    kind: fc.constant("snooze" as const),
    thread,
    duration: fc.constantFrom(60_000, 3_600_000, 86_400_000),
  }),
  thread.map((id) => ({ kind: "unsnooze" as const, thread: id })),
  thread.map((id) => ({ kind: "settle" as const, thread: id })),
  thread.map((id) => ({ kind: "archive" as const, thread: id })),
  thread.map((id) => ({ kind: "restore" as const, thread: id })),
);

describe("Snooze state on the owner's store", () => {
  let db: StateDb;
  let store: SqliteOverlayStore;
  let tempDir: string;
  beforeEach(() => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("pwragent-thread-snooze-");
    tempDir = temp.tempDir;
    db = StateDb.open(temp.dbPath);
    store = new SqliteOverlayStore(db);
  });
  afterEach(() => {
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  });

  const read = async (id: ThreadId) => await store.getThreadOverlayState({ backend: "codex", threadId: id });

  it("preserves pinnedRank across Snooze and restores it on Unsnooze or wake", async () => {
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 25, size: "max" }), async (commands) => {
      for (const id of THREADS) {
        await store.setThreadPin({ backend: "codex", threadId: id, pinned: false });
        store.setThreadsSettled({ threads: [{ backend: "codex", threadId: id }], settled: false, at: 1 });
        store.setThreadsSnoozed({ threads: [{ backend: "codex", threadId: id }], snoozedUntil: undefined, at: 1 });
      }
      const model: Model = Object.fromEntries(THREADS.map((id) => [id, { settled: false }])) as Model;
      let clock = 10_000;
      for (const step of commands) {
        clock += 100;
        switch (step.kind) {
          case "pin": {
            const overlay = await store.setThreadPin({ backend: "codex", threadId: step.thread, pinned: true });
            model[step.thread] = { ...model[step.thread], pinnedRank: overlay.pinnedRank, settled: false };
            break;
          }
          case "unpin": {
            await store.setThreadPin({ backend: "codex", threadId: step.thread, pinned: false });
            model[step.thread] = { ...model[step.thread], pinnedRank: undefined };
            break;
          }
          case "snooze": {
            const until = clock + step.duration;
            const prev = model[step.thread];
            const { writes } = await measureSqliteWrites(() => store.setThreadsSnoozed({
              threads: [{ backend: "codex", threadId: step.thread }],
              snoozedUntil: until,
              at: clock,
            }));
            const changed = prev.snoozedUntil !== until || prev.settled;
            expect(writes.commits).toBe(changed ? 1 : 0);
            // Pin slot is preserved verbatim.
            model[step.thread] = {
              pinnedRank: prev.pinnedRank,
              settled: false,
              snoozedUntil: until,
              snoozedAt: changed ? clock : prev.snoozedAt,
            };
            break;
          }
          case "unsnooze": {
            const prev = model[step.thread];
            const { writes } = await measureSqliteWrites(() => store.setThreadsSnoozed({
              threads: [{ backend: "codex", threadId: step.thread }],
              snoozedUntil: undefined,
              at: clock,
            }));
            const changed = prev.snoozedUntil !== undefined || prev.snoozedAt !== undefined;
            expect(writes.commits).toBe(changed ? 1 : 0);
            model[step.thread] = {
              ...prev,
              snoozedUntil: undefined,
              snoozedAt: undefined,
            };
            break;
          }
          case "settle": {
            store.setThreadsSettled({ threads: [{ backend: "codex", threadId: step.thread }], settled: true, at: clock });
            model[step.thread] = { pinnedRank: undefined, settled: true, snoozedUntil: undefined, snoozedAt: undefined };
            break;
          }
          case "archive": {
            await store.setThreadArchiveTombstone({ backend: "codex", threadId: step.thread, archivedAt: clock });
            model[step.thread] = { ...model[step.thread], settled: false, snoozedUntil: undefined, snoozedAt: undefined };
            break;
          }
          case "restore": {
            await store.setThreadArchiveTombstone({ backend: "codex", threadId: step.thread, restoredAt: clock });
            model[step.thread] = { ...model[step.thread], settled: false, snoozedUntil: undefined, snoozedAt: undefined };
            break;
          }
        }
        for (const id of THREADS) {
          const overlay = await read(id);
          expect(overlay?.pinnedRank).toBe(model[id].pinnedRank);
          expect(overlay?.settledAt !== undefined).toBe(model[id].settled);
          expect(overlay?.snoozedUntil).toBe(model[id].snoozedUntil);
          expect(overlay?.snoozedAt).toBe(model[id].snoozedAt);
          expect(overlay?.settledAt !== undefined && overlay?.snoozedUntil !== undefined).toBe(false);
        }
      }
    }), {
      numRuns: 5,
      examples: [
        // Pin → Snooze → Unsnooze keeps the exact pinnedRank throughout.
        [[{ kind: "pin", thread: "a" }, { kind: "snooze", thread: "a", duration: 60_000 }, { kind: "unsnooze", thread: "a" }]],
        // Settle → Snooze clears settle; Snooze → Settle clears snooze and pin.
        [[{ kind: "settle", thread: "b" }, { kind: "snooze", thread: "b", duration: 60_000 }, { kind: "settle", thread: "b" }]],
        // Archive clears snooze; repeated unsnooze is a 0-commit no-op.
        [[{ kind: "snooze", thread: "c", duration: 60_000 }, { kind: "archive", thread: "c" }, { kind: "unsnooze", thread: "c" }]],
      ],
    });
  });

  it("wakes with zero SQLite commits and clears Woke on putThreadSeen even within stamp interval", async () => {
    const pinned = await store.setThreadPin({ backend: "codex", threadId: "a", pinned: true });
    const snoozedAt = 100_000;
    const snoozedUntil = 105_000;
    await store.markThreadSeen({ backend: "codex", threadId: "a", seenAt: 102_000, seenUpdatedAt: 50 });
    store.setThreadsSnoozed({ threads: [{ backend: "codex", threadId: "a" }], snoozedUntil, at: snoozedAt });

    // Waking is pure read-time evaluation: zero commits!
    const { result: wokeState, writes: wakeWrites } = await measureSqliteWrites(async () => {
      const overlay = await read("a");
      const summary = {
        snoozedUntil: overlay?.snoozedUntil,
        settledAt: overlay?.settledAt,
        inbox: { inInbox: false, lastSeenAt: overlay?.lastSeenAt },
      };
      return {
        pinnedRank: overlay?.pinnedRank,
        snoozedBefore: isThreadSnoozed(summary, snoozedUntil - 1),
        snoozedAfter: isThreadSnoozed(summary, snoozedUntil),
        wokeAfter: isThreadWoken(summary, snoozedUntil),
      };
    });
    expect(wakeWrites.commits).toBe(0);
    expect(wokeState).toEqual({
      pinnedRank: pinned.pinnedRank,
      snoozedBefore: true,
      snoozedAfter: false,
      wokeAfter: true,
    });

    // Viewing the woken thread only 3 seconds after previous seenAt (inside the 15s stamp window)
    // STILL writes lastSeenAt >= snoozedUntil so the Woke marker clears cleanly.
    const seenAfterWake = snoozedUntil + 100;
    await store.markThreadSeen({ backend: "codex", threadId: "a", seenAt: seenAfterWake, seenUpdatedAt: 50 });
    const afterSeen = await read("a");
    expect(afterSeen?.lastSeenAt).toBe(seenAfterWake);
    expect(isThreadWoken({
      snoozedUntil: afterSeen?.snoozedUntil,
      settledAt: afterSeen?.settledAt,
      inbox: { inInbox: false, lastSeenAt: afterSeen?.lastSeenAt },
    }, seenAfterWake)).toBe(false);
  });

  it("snoozes, unsnoozes, and wakes within the SQLite write budget (zero writes on wake)", async () => {
    await store.setThreadPin({ backend: "codex", threadId: "a", pinned: true });
    await store.markThreadSeen({ backend: "codex", threadId: "a", seenAt: 100, seenUpdatedAt: 10 });
    const { writes } = await measureSqliteWrites(async () => {
      // 1) Snooze one pinned thread (1 commit, pin kept).
      store.setThreadsSnoozed({ threads: [{ backend: "codex", threadId: "a" }], snoozedUntil: 500, at: 200 });
      // 2) Repeat with same wake time (0 commits).
      store.setThreadsSnoozed({ threads: [{ backend: "codex", threadId: "a" }], snoozedUntil: 500, at: 250 });
      // 3) Read at wake time (0 commits).
      const woke = await read("a");
      expect(woke?.snoozedUntil).toBe(500);
      // 4) Mark woken thread seen (1 commit).
      await store.markThreadSeen({ backend: "codex", threadId: "a", seenAt: 600, seenUpdatedAt: 10 });
      // 5) Explicit unsnooze (1 commit), then repeat unsnooze (0 commits).
      store.setThreadsSnoozed({ threads: [{ backend: "codex", threadId: "a" }], snoozedUntil: undefined, at: 700 });
      store.setThreadsSnoozed({ threads: [{ backend: "codex", threadId: "a" }], snoozedUntil: undefined, at: 800 });
    });
    expectSqliteWriteBudget({
      note: "Snooze pinned thread (1 commit), repeat no-op (0), wake read (0), mark woken seen (1), unsnooze (1), repeat unsnooze (0). ~12 KB WAL per write: at 50 snooze/unsnooze actions/day, ~0.6 MB/day; 0 writes on wake and 0 idle writes.",
      scenario: "thread-snooze-actions",
      writes,
    });
  });

  it("saves a Snoozed fold in one commit without touching Unpinned or Settled folds", async () => {
    const { writes } = await measureSqliteWrites(async () => {
      await store.setDirectoryThreadsCollapsed({ directoryKey: "directory:/repo", collapsed: false, section: "snoozed" });
    });
    const overlay = await store.getDirectoryOverlayState({ directoryKey: "directory:/repo" });
    expect(overlay).toMatchObject({ snoozedCollapsed: false });
    expect(overlay?.directoryThreadsCollapsed).toBeUndefined();
    expect(overlay?.settledCollapsed).toBeUndefined();
    expectSqliteWriteBudget({
      note: "Open one project's Snoozed section: one commit, as Unpinned/Settled folds. ~8 KB WAL per toggle: at 50 toggles/day, ~0.4 MB/day; no idle writes.",
      scenario: "snoozed-section-fold",
      writes,
    });
  });
});
