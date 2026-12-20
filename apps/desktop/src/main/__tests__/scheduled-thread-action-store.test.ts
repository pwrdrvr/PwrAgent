import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
import { MemoryScheduledThreadActionPayloadStore } from "../storage/scheduled-thread-action-payload-store";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { openInMemoryStateDb } from "./sqlite-test-utils";

let stateDb: StateDb;
let store: ScheduledThreadActionStore;

beforeEach(() => {
  stateDb = openInMemoryStateDb();
  store = new ScheduledThreadActionStore(stateDb);
});

afterEach(() => {
  stateDb.close();
});

describe("ScheduledThreadActionStore", () => {
  it("loads one review payload across a mixed thread's scheduled backlog", () => {
    const payloads = new MemoryScheduledThreadActionPayloadStore();
    const actions = new ScheduledThreadActionStore(stateDb, payloads);
    const thread = { backend: "codex", threadId: "thread" } as const;
    actions.create({ ...thread, id: "review", kind: "review", origin: "messaging", scheduledFor: 100, now: 1,
      displayText: "Review", review: { target: { type: "uncommittedChanges" }, todo: { id: "todo" } } });
    const read = vi.spyOn(payloads, "read");
    let index = 0;
    for (const backlog of [8, 16, 32]) {
      for (; index < backlog; index++) {
        actions.create({ ...thread, id: `reply-${index}`, kind: "turn", origin: "desktop", scheduledFor: 100, now: 1,
          displayText: "Reply", turn: { input: [{ type: "text", text: "Reply" }] } });
      }
      read.mockClear();
      const listed = actions.list({ ...thread, kind: "review" });
      expect.soft(read.mock.calls.length, `payload reads with ${backlog} unrelated actions`).toBe(1);
      expect.soft(listed.map((action) => action.id)).toEqual(["review"]);
    }
  });

  it("reads bounded wake previews once per immutable payload and skips hidden history", () => {
    const payloads = new MemoryScheduledThreadActionPayloadStore();
    const previews = new ScheduledThreadActionStore(stateDb, payloads);
    const create = (id: string, displayText = id) => previews.create({ id, backend: "codex", threadId: "selected",
      kind: "turn", origin: "desktop", scheduledFor: 100, displayText,
      turn: { input: [{ type: "text", text: displayText }] }, now: 1 });
    create("active");
    create("ended");
    previews.cancel("ended", 2);
    const read = vi.spyOn(payloads, "read");
    const selected = { backend: "codex", threadId: "selected", endedLimit: 0 };
    expect(previews.listPendingWakes(selected).actions.map((action) => action.id)).toEqual(["active"]);
    for (let i = 0; i < 50; i += 1) previews.listPendingWakes(selected);
    expect(read).toHaveBeenCalledTimes(1);
    expect(previews.ownsPendingWake(selected, "active")).toBe(true);
    expect(previews.ownsPendingWake({ ...selected, threadId: "other" }, "active")).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(previews.listPendingWakes({ ...selected, endedLimit: 8 }).actions.map((action) => action.id)).toEqual(["active", "ended"]);
    expect(read).toHaveBeenCalledTimes(2);
    previews.update("active", { displayText: "Changed", now: 3 });
    expect(previews.listPendingWakes(selected).actions[0]?.displayText).toBe("Changed");
    create("large", "x".repeat(300 * 1024));
    const incomplete = previews.listPendingWakes(selected);
    expect(incomplete.incomplete).toBe(true);
    expect(incomplete.actions).toContainEqual(expect.objectContaining({ id: "large", displayText: "" }));
    expect(incomplete.actions.every((action) => !("turn" in action))).toBe(true);
  });

  it("retains a held action's queue identity in its compact wake summary", () => {
    store.create({ id: "held-summary", backend: "codex", threadId: "selected", kind: "turn",
      origin: "desktop", scheduledFor: 1, displayText: "Follow up", now: 1 });
    store.claim("held-summary", claim(2));
    store.markHeld("held-summary", "held-queue-entry", "Thread locked", 3, "instance-1");
    expect(store.listPendingWakes({ backend: "codex", threadId: "selected", endedLimit: 0 }).actions)
      .toEqual([expect.objectContaining({ id: "held-summary", status: "held", queueEntryId: "held-queue-entry" })]);
  });

  it("caps active wake reads and marks omitted rows incomplete", () => {
    for (let i = 0; i < 105; i += 1) store.create({ id: `many-${i}`, backend: "codex", threadId: "many",
      kind: "turn", origin: "desktop", scheduledFor: i, displayText: "Scheduled", now: 1 });
    const result = store.listPendingWakes({ backend: "codex", threadId: "many", endedLimit: 0 });
    expect(result.actions).toHaveLength(100);
    expect(result.incomplete).toBe(true);
  });

  const claim = (now: number, ownerId = "instance-1") => ({
    now,
    ownerId,
    leaseExpiresAt: now + 30_000,
  });

  it("keeps both notice payloads readable when a recovery batch rolls back", () => {
    const payloads = new MemoryScheduledThreadActionPayloadStore();
    const notices = new ScheduledThreadActionStore(stateDb, payloads);
    const ids = ["notice-a", "notice-b"];
    for (const id of ids) {
      notices.create({
        id, backend: "codex", threadId: "thread-1", kind: "notification", origin: "agent",
        scheduledFor: 1, now: 1, displayText: id,
        notification: { title: id, body: "Pending notice", urgency: "normal" },
      });
      expect(notices.claim(id, claim(2))?.status).toBe("dispatching");
    }

    // A failed replacement later in the batch must leave earlier payloads
    // available at the refs the SQLite rollback restores.
    const write = payloads.write.bind(payloads);
    const failSecondWrite = vi.spyOn(payloads, "write")
      .mockImplementationOnce(write)
      .mockImplementationOnce(() => { throw new Error("Unable to store notice payload"); });
    expect(() => notices.recoverExpiredClaims(40_000)).toThrow("Unable to store notice payload");
    failSecondWrite.mockRestore();

    for (const id of ids) {
      expect(notices.get(id)).toMatchObject({ status: "dispatching", notification: { title: id } });
    }
    expect(notices.recoverExpiredClaims(40_000).map((action) => action.status)).toEqual(["failed", "failed"]);
  });

  it("persists scheduled actions and filters them by thread", () => {
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 20_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });
    store.create({
      id: "scheduled-2",
      backend: "codex",
      threadId: "thread-2",
      kind: "review",
      origin: "desktop",
      scheduledFor: 30_000,
      displayText: "/review",
      review: { target: { type: "uncommittedChanges" } },
      now: 2_000,
    });

    expect(store.list({ backend: "codex", threadId: "thread-1" })).toEqual([
      expect.objectContaining({
        id: "scheduled-1",
        status: "scheduled",
        displayText: "Follow up",
      }),
    ]);
    expect(store.nextScheduledAt()).toBe(20_000);
  });

  it("persists manual-release actions without automatically claiming them", () => {
    const action = store.create({
      id: "held-1",
      backend: "acp:grok",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 1_000,
      manualReleaseRequired: true,
      displayText: "Try again",
      turn: { input: [{ type: "text", text: "Try again" }] },
      now: 1_000,
    });

    expect(action).toMatchObject({
      status: "held",
      manualReleaseRequired: true,
    });
    expect(store.claimNextDue(claim(2_000))).toBeUndefined();
    expect(store.nextScheduledAt()).toBeUndefined();
    expect(store.claim("held-1", claim(2_000))).toMatchObject({
      status: "dispatching",
    });
    // Claimed and not yet released: nothing started, so it waits again.
    expect(store.recoverExpiredClaims(40_000)).toEqual([
      expect.objectContaining({
        id: "held-1",
        queueEntryId: undefined,
        status: "held",
      }),
    ]);
    expect(store.claimNextDue(claim(40_000))).toBeUndefined();
    // Queued for its release, which may already have started the turn: it
    // fails visibly instead of waiting to be sent a second time.
    expect(store.claim("held-1", claim(41_000))).toMatchObject({ status: "dispatching" });
    store.markQueued("held-1", "queue-1", 41_001, "instance-1");
    expect(store.recoverExpiredClaims(80_000)).toEqual([
      expect.objectContaining({
        id: "held-1",
        queueEntryId: undefined,
        status: "failed",
      }),
    ]);
  });

  it("lets one owner take a held action from a dead holder, and none from a live one", () => {
    const create = (id: string) => store.create({
      id, backend: "codex", threadId: "thread-1", kind: "turn", origin: "desktop", scheduledFor: 1_000,
      displayText: "Locked", turn: { input: [{ type: "text", text: "Locked" }] }, now: 1_000,
    });
    create("locked-1");
    store.claim("locked-1", claim(2_000));
    expect(store.markHeld("locked-1", "queue-1", "This thread is locked.", 2_001, "instance-1",
      { holderId: "instance-1", cause: "thread_lock" }))
      .toMatchObject({ status: "held", queueEntryId: "queue-1", manualReleaseRequired: true, holdCause: "thread_lock" });
    expect(store.get("locked-1")).toMatchObject({ holdCause: "thread_lock" });
    expect(store.listHeldHolds()).toEqual([
      { id: "locked-1", updatedAt: 2_001, holderId: "instance-1", errorMessage: "This thread is locked." },
    ]);

    // Two owners that both judged the holder dead: the first claim wins.
    const second = { ...claim(3_000), ownerId: "instance-2" };
    const third = { ...claim(3_000), ownerId: "instance-3" };
    const readmitted = store.claimHeld("locked-1", "instance-1", second, { readmit: true });
    expect(readmitted).toMatchObject({ status: "dispatching", queueEntryId: undefined, manualReleaseRequired: false });
    expect(readmitted?.holdCause).toBeUndefined();
    expect(store.claimHeld("locked-1", "instance-1", third, { readmit: true })).toBeUndefined();
    expect(store.markHeld("locked-1", "queue-1", "This thread is locked.", 3_001, "instance-2",
      { holderId: "instance-2", cause: "thread_lock" }))
      .toMatchObject({ status: "held" });
    // A stale view of the holder cannot take it from its new, live holder.
    expect(store.claimHeld("locked-1", "instance-1", third, { readmit: true })).toBeUndefined();
    expect(store.listHeldHolds("locked-1")).toEqual([
      { id: "locked-1", updatedAt: 3_001, holderId: "instance-2", errorMessage: "This thread is locked." },
    ]);
    expect(store.listHeldHolds("another")).toEqual([]);

    // An unlock's release takes a lease before the queue starts the entry.
    expect(store.markHeldQueued("locked-1", "queue-other", claim(4_000))).toBeUndefined();
    expect(store.markHeldQueued("locked-1", "queue-1", claim(4_000))).toMatchObject({
      status: "queued", errorMessage: undefined,
    });
    expect(store.expiredClaimOwnerIds(40_000)).toEqual(["instance-1"]);
    expect(store.recoverExpiredClaims(40_000)).toEqual([
      expect.objectContaining({ id: "locked-1", status: "failed" }),
    ]);
  });

  it("lists retained failures without hydrating unrelated terminal history", () => {
    for (const [id, scheduledFor] of [
      ["active", 10_000],
      ["failed", 20_000],
      ["cancelled", 30_000],
    ] as const) {
      store.create({
        id,
        backend: "codex",
        threadId: "thread-1",
        kind: "turn",
        origin: "desktop",
        scheduledFor,
        displayText: id,
        turn: { input: [{ type: "text", text: id }] },
        now: 1_000,
      });
    }
    store.claim("failed", claim(2_000));
    store.markFailed("failed", "backend offline", 3_000, "instance-1");
    store.cancel("cancelled", 4_000);

    expect(store.list({ includeFailed: true })).toEqual([
      expect.objectContaining({ id: "active", status: "scheduled" }),
      expect.objectContaining({ id: "failed", status: "failed" }),
    ]);
  });

  it("atomically claims due actions once", () => {
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "First",
      turn: { input: [{ type: "text", text: "First" }] },
      now: 1_000,
    });
    store.create({
      id: "scheduled-2",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 20_000,
      displayText: "Second",
      turn: { input: [{ type: "text", text: "Second" }] },
      now: 2_000,
    });

    expect(store.claimNextDue(claim(15_000))).toMatchObject({
      id: "scheduled-1",
      status: "dispatching",
    });
    expect(store.claimNextDue(claim(15_000))).toBeUndefined();
    expect(store.get("scheduled-2")).toMatchObject({ status: "scheduled" });
  });

  it("updates and cancels only actions that have not dispatched", () => {
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "Original",
      turn: { input: [{ type: "text", text: "Original" }] },
      now: 1_000,
    });

    expect(store.update("scheduled-1", {
      scheduledFor: 12_000,
      displayText: "Updated",
      turn: { input: [{ type: "text", text: "Updated" }] },
      now: 2_000,
    })).toMatchObject({
      scheduledFor: 12_000,
      displayText: "Updated",
    });
    expect(store.cancel("scheduled-1", 3_000)).toMatchObject({
      status: "cancelled",
    });
    expect(store.update("scheduled-1", {
      displayText: "Too late",
      now: 4_000,
    })).toBeUndefined();
  });

  it("recovers registry-queued work after a main-process restart", () => {
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });
    store.claim("scheduled-1", claim(10_000));
    store.markQueued("scheduled-1", "queue-1", 10_001, "instance-1");

    expect(store.recoverExpiredClaims(20_000)).toEqual([]);
    expect(store.expiredClaimOwnerIds(40_000)).toEqual(["instance-1"]);
    expect(
      store.recoverExpiredClaims(40_000, new Set(["instance-1"])),
    ).toEqual([]);
    expect(store.recoverExpiredClaims(40_000)).toEqual([
      expect.objectContaining({
        id: "scheduled-1",
        queueEntryId: undefined,
        status: "scheduled",
      }),
    ]);
    expect(store.claimNextDue(claim(40_000))).toMatchObject({
      id: "scheduled-1",
      status: "dispatching",
    });
  });

  it("does not automatically replay an ambiguous interrupted dispatch", () => {
    store.create({
      id: "scheduled-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 10_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
      now: 1_000,
    });
    store.claim("scheduled-1", claim(10_000));

    expect(store.recoverExpiredClaims(20_000)).toEqual([]);
    expect(store.recoverExpiredClaims(40_000)).toEqual([
      expect.objectContaining({
        id: "scheduled-1",
        status: "failed",
        errorMessage: expect.stringContaining("Check the thread"),
      }),
    ]);
    expect(store.claimNextDue(claim(40_000))).toBeUndefined();
  });

  it("keeps accepted prompt and attachment content out of desktop SQLite", () => {
    const temporaryDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-scheduled-store-"),
    );
    const diskDb = StateDb.open(path.join(temporaryDirectory, "state.db"));
    try {
      const diskStore = new ScheduledThreadActionStore(diskDb);
      const sensitiveText = "sqlite-boundary-secret-6f8182";
      diskStore.create({
        id: "scheduled-sensitive",
        backend: "codex",
        threadId: "thread-1",
        kind: "turn",
        origin: "desktop",
        scheduledFor: 10_000,
        displayText: sensitiveText,
        imageAttachments: [{
          id: "image-1",
          name: "private.png",
          size: 17,
          type: "image/png",
          url: "data:image/png;base64,c2Vuc2l0aXZlLWltYWdl",
        }],
        turn: { input: [{ type: "text", text: sensitiveText }] },
        now: 1_000,
      });

      const row = diskDb.raw.prepare(
        "SELECT * FROM scheduled_thread_actions WHERE action_id = ?",
      ).get("scheduled-sensitive");
      const serializedRow = JSON.stringify(row);
      expect(serializedRow).not.toContain(sensitiveText);
      expect(serializedRow).not.toContain("c2Vuc2l0aXZlLWltYWdl");
      expect(diskStore.get("scheduled-sensitive")?.displayText).toBe(sensitiveText);
    } finally {
      diskDb.close();
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("moves legacy SQLite payload content into the approved payload store", () => {
    const temporaryDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-scheduled-migration-"),
    );
    const dbPath = path.join(temporaryDirectory, "state.db");
    let legacyDb = StateDb.open(dbPath);
    try {
      legacyDb.raw.exec(`
        DROP TABLE scheduled_thread_actions;
        CREATE TABLE scheduled_thread_actions (
          action_id TEXT PRIMARY KEY,
          backend TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          origin TEXT NOT NULL,
          status TEXT NOT NULL,
          scheduled_for INTEGER NOT NULL,
          queue_entry_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          payload TEXT NOT NULL
        );
        PRAGMA user_version = 39;
      `);
      const sensitiveText = "legacy-sqlite-prompt-eaa631";
      legacyDb.raw.prepare(
        `INSERT INTO scheduled_thread_actions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "scheduled-legacy",
        "codex",
        "thread-1",
        "turn",
        "desktop",
        "scheduled",
        10_000,
        null,
        1_000,
        1_000,
        JSON.stringify({
          id: "scheduled-legacy",
          backend: "codex",
          threadId: "thread-1",
          kind: "turn",
          origin: "desktop",
          status: "scheduled",
          scheduledFor: 10_000,
          displayText: sensitiveText,
          turn: { input: [{ type: "text", text: sensitiveText }] },
          createdAt: 1_000,
          updatedAt: 1_000,
        }),
      );
      legacyDb.close();

      legacyDb = StateDb.open(dbPath);
      const migratedStore = new ScheduledThreadActionStore(legacyDb);
      const row = legacyDb.raw.prepare(
        "SELECT payload, payload_ref FROM scheduled_thread_actions WHERE action_id = ?",
      ).get("scheduled-legacy") as { payload: string; payload_ref: string };

      expect(row.payload).toBe("{}");
      expect(row.payload_ref).toMatch(/\.json$/);
      expect(migratedStore.get("scheduled-legacy")?.displayText).toBe(sensitiveText);
    } finally {
      legacyDb.close();
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });
});


it("pages scheduled inputs under the wire budget and rejects stale cursors with zero read writes", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const db = openInMemoryStateDb();
  const paged = new ScheduledThreadActionStore(db);
  try {
    for (let i = 0; i < 205; i += 1) paged.create({
      id: `page-${i}`, backend: "codex", threadId: `thread-${i}`, kind: "turn", origin: "desktop",
      scheduledFor: 1_000, now: 1_000, displayText: "a".repeat(4_000),
      turn: { input: [{ type: "text", text: "b".repeat(4_000) }] },
    });
    const { writes } = await measureSqliteWrites(async () => {
      const ids = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = paged.listProjectionPage({ projectionProtocol: 2, cursor });
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(252 * 1024);
        expect(page.actions.length).toBeLessThanOrEqual(100);
        for (const action of page.actions) { expect(ids.has(action.id)).toBe(false); ids.add(action.id); }
        cursor = page.nextCursor;
      } while (cursor);
      expect(ids.size).toBe(205);
      expect(paged.observeExternalProjectionChange()).toBe(false);
      expect(paged.observeExternalProjectionChange()).toBe(false);
    });
    expectSqliteWriteBudget({ scenario: "scheduled-bounded-projection-reads", writes,
      note: "205 payload-backed schedules, complete bounded paging and external version observation: zero commits; 0 MB/day added WAL" });
    const first = paged.listProjectionPage({ projectionProtocol: 2 });
    paged.update("page-0", { displayText: "changed", now: 2_000 });
    expect(() => paged.listProjectionPage({ projectionProtocol: 2, cursor: first.nextCursor })).toThrow("navigation_cursor_expired");
    paged.update("page-0", { displayText: "x".repeat(300_000), now: 3_000 });
    expect(() => paged.listProjectionPage({ projectionProtocol: 2 })).toThrow("budget");
  } finally { db.close(); vi.unstubAllEnvs(); }
});

it("observes cross-process scheduled changes without publishing unrelated SQLite changes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-page-version-"));
  const ownerDb = StateDb.open(path.join(directory, "state.db"));
  const writerDb = StateDb.open(path.join(directory, "state.db"));
  try {
    const owner = new ScheduledThreadActionStore(ownerDb);
    const writer = new ScheduledThreadActionStore(writerDb);
    expect(owner.observeExternalProjectionChange()).toBe(false);
    writer.create({ id: "external", backend: "codex", threadId: "thread-1", kind: "turn", origin: "desktop",
      scheduledFor: 1_000, now: 1_000, displayText: "External process", turn: { input: [] } });
    expect(owner.observeExternalProjectionChange()).toBe(true);
    expect(owner.observeExternalProjectionChange()).toBe(false);
    writerDb.raw.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("unrelated-test", "1");
    expect(owner.observeExternalProjectionChange()).toBe(false);
  } finally { ownerDb.close(); writerDb.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});
