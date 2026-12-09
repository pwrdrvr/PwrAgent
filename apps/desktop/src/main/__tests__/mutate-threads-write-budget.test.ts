import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { getDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { markLocalThreadsSeen } from "../app-server/mark-local-thread-seen";
import { setLocalThreadsSettled } from "../app-server/thread-settle-service";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { CountingBackendClient } from "./fixtures/thread-read-harness";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const serviceBindings = vi.hoisted(() => ({
  registry: undefined as DesktopBackendRegistry | undefined,
  overlayStore: undefined as SqliteOverlayStore | undefined,
}));

vi.mock("../app-server/backend-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-server/backend-registry")>()),
  getDesktopBackendRegistry: () => serviceBindings.registry,
  getExistingDesktopBackendRegistry: () => serviceBindings.registry,
}));
vi.mock("../storage/desktop-overlay-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../storage/desktop-overlay-store")>()),
  getDesktopOverlayStore: () => serviceBindings.overlayStore,
}));

const openRegistries: DesktopBackendRegistry[] = [];
const openDbs: Array<{ db: StateDb; tempDir: string }> = [];

afterEach(async () => {
  await Promise.all(openRegistries.splice(0).map((registry) => registry.close()));
  for (const { db, tempDir } of openDbs.splice(0)) {
    db.close();
    removeTempStateDbDir(tempDir);
  }
  serviceBindings.registry = undefined;
  serviceBindings.overlayStore = undefined;
  resetAppServerServiceForTests();
  vi.unstubAllEnvs();
});

function makeThreadSummary(id: string, overrides: Partial<AppServerThreadSummary> = {}): AppServerThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    source: "codex",
    updatedAt: 5_000,
    linkedDirectories: [],
    ...overrides,
  };
}

describe("mutate_threads SQLite write budget", () => {
  it("batches SQLite commits for bulk settled, pinned, unread, and locked mutations", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("pwragent-bulk-mutate-");
    const db = StateDb.open(temp.dbPath);
    openDbs.push({ db, tempDir: temp.tempDir });
    const overlayStore = new SqliteOverlayStore(db);

    const threadIds = Array.from({ length: 25 }, (_, i) => `wave-thread-${i + 1}`);
    const activeThreads = [
      makeThreadSummary("caller-thread"),
      ...threadIds.map((id) => makeThreadSummary(id, { updatedAt: 10_000 })),
    ];
    // Seed initial thread overlay rows outside measurement so the budget tracks
    // only the bulk mutations themselves.
    for (const id of threadIds) {
      await overlayStore.setThreadExecutionMode({
        backend: "codex",
        threadId: id,
        executionMode: "default",
      });
    }

    const codexClient = new CountingBackendClient(activeThreads);
    const claudeStore = new ClaudeSessionStore("/contrived/claude");
    vi.spyOn(claudeStore, "list").mockResolvedValue([]);
    const registry = createDesktopBackendRegistry({
      codexClient: codexClient as never,
      overlayStore,
      claudeBackendOptions: { store: claudeStore },
    });
    openRegistries.push(registry);

    registry.setAgentThreadActions({
      archiveThread: vi.fn(),
      setThreadPin: vi.fn(),
      markThreadSeen: vi.fn(),
      setThreadsSettled: async ({ threads, settled }) => {
        const changed = overlayStore.setThreadsSettled({ threads, settled, at: Date.now(), captureUndo: true });
        const changedMap = new Map(changed.map((c) => [`${c.backend}:${c.threadId}`, c]));
        return threads.map((t) => {
          const hit = changedMap.get(`${t.backend}:${t.threadId}`);
          return {
            backend: t.backend,
            threadId: t.threadId,
            ...(hit?.settledAt !== undefined ? { settledAt: hit.settledAt } : {}),
            changed: Boolean(hit),
          };
        });
      },
      setThreadsPin: async ({ threads, pinned }) =>
        overlayStore.setThreadsPin({ threads, pinned }).map((entry) => ({
          backend: entry.state.backend,
          threadId: entry.state.threadId,
          ...(entry.state.pinnedRank ? { pinnedRank: entry.state.pinnedRank } : {}),
          changed: entry.changed,
        })),
      markThreadsSeen: async ({ threads }) => overlayStore.markThreadsSeen(threads),
    });

    const targets = threadIds.map((threadId) => ({ backend: "codex" as const, threadId }));
    const callBulk = async (args: Record<string, unknown>) =>
      await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
        operation: "mutate_threads",
        context: { backend: "codex", threadId: "caller-thread" },
        args: { targets, ...args } as never,
      });

    const { writes } = await measureSqliteWrites(async () => {
      // 1. Bulk settle 25 threads -> 1 SQLite commit.
      const settled = await callBulk({ settled: true });
      expect(settled.ok && "bulkMutation" in settled.data && settled.data.bulkMutation.summary.applied).toBe(25);
      // 2. Idempotent repeat settle -> 0 SQLite commits.
      const repeatSettled = await callBulk({ settled: true });
      expect(repeatSettled.ok && "bulkMutation" in repeatSettled.data && repeatSettled.data.bulkMutation.summary.skipped).toBe(25);
      // 3. Bulk pin 25 threads -> 1 SQLite commit (also un-settles them).
      const pinned = await callBulk({ pinned: true });
      expect(pinned.ok && "bulkMutation" in pinned.data && pinned.data.bulkMutation.summary.applied).toBe(25);
      // 4. Bulk mark unread -> 1 SQLite commit.
      const unread = await callBulk({ unread: true });
      expect(unread.ok && "bulkMutation" in unread.data && unread.data.bulkMutation.summary.applied).toBe(25);
      // 5. Bulk lock 25 threads -> 1 SQLite commit.
      const locked = await callBulk({ locked: true, lockNote: "Wave frozen" });
      expect(locked.ok && "bulkMutation" in locked.data && locked.data.bulkMutation.summary.applied).toBe(25);
      // 6. Idempotent repeat lock -> 0 SQLite commits.
      const repeatLocked = await callBulk({ locked: true, lockNote: "Wave frozen" });
      expect(repeatLocked.ok && "bulkMutation" in repeatLocked.data && repeatLocked.data.bulkMutation.summary.skipped).toBe(25);
      // 7. Bulk unlock 25 threads -> 1 SQLite commit.
      const unlocked = await callBulk({ locked: false });
      expect(unlocked.ok && "bulkMutation" in unlocked.data && unlocked.data.bulkMutation.summary.applied).toBe(25);
    });

    // 5 batched commits for 175 per-thread operations (125 writes + 50 idempotent skips).
    expect(writes.commits).toBe(5);
    expectSqliteWriteBudget({
      scenario: "bulk-mutate-threads-25-batched",
      note: "Five batched SQLite commits across 25 threads (settle, pin, unread, lock, unlock) plus two 25-thread idempotent repeats (0 commits); 125 row writes in 5 commits instead of 125.",
      writes,
    });

    // Idempotent unread repeat skips all 25 targets with 0 SQLite commits.
    const { writes: repeatUnreadWrites } = await measureSqliteWrites(async () => {
      const repeatUnread = await callBulk({ unread: true });
      expect(repeatUnread.ok && "bulkMutation" in repeatUnread.data && repeatUnread.data.bulkMutation.summary).toEqual({
        total: 25,
        applied: 0,
        skipped: 25,
        failed: 0,
        cleanupPending: 0,
      });
    });
    expect(repeatUnreadWrites.commits).toBe(0);
  });

  it("scans pin ranks once in setThreadsPin and recomputes fresh state inside IMMEDIATE transactions", async () => {
    const temp = createTempStateDb("pwragent-bulk-sqlite-fresh-");
    const db = StateDb.open(temp.dbPath);
    openDbs.push({ db, tempDir: temp.tempDir });
    const overlayStore = new SqliteOverlayStore(db);

    // 1. setThreadsPin reads pin ranks once for an entire multi-thread pin batch.
    const scanSpy = vi.spyOn(
      overlayStore as unknown as { readThreadPinRanks: () => string[] },
      "readThreadPinRanks",
    );
    const pinBatch = overlayStore.setThreadsPin({
      threads: Array.from({ length: 10 }, (_, i) => ({ backend: "codex" as const, threadId: `pin-${i}` })),
      pinned: true,
    });
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(pinBatch.every((entry) => entry.changed && Boolean(entry.state.pinnedRank))).toBe(true);
    expect(new Set(pinBatch.map((entry) => entry.state.pinnedRank)).size).toBe(10);

    // 2. Duplicate entries in setThreadsLock and markThreadsSeen re-check the
    // freshly written row inside the IMMEDIATE transaction so the second entry
    // reports changed: false.
    const lock = { lockedAt: 100, source: "agent_tool" as const, note: "Same" };
    const lockResults = overlayStore.setThreadsLock([
      { backend: "codex", threadId: "dup-lock", lock },
      { backend: "codex", threadId: "dup-lock", lock },
    ]);
    expect(lockResults.map((r) => r.changed)).toEqual([true, false]);

    const seenResults = overlayStore.markThreadsSeen([
      { backend: "codex", threadId: "dup-seen", seenAt: 500, seenUpdatedAt: 400 },
      { backend: "codex", threadId: "dup-seen", seenAt: 500, seenUpdatedAt: 400 },
    ]);
    expect(seenResults.map((r) => r.changed)).toEqual([true, false]);
  });

  it("exercises setLocalThreadsSettled, DesktopAppServerService.setThreadsPin, and markLocalThreadsSeen directly with lifecycle isolation", async () => {
    const temp = createTempStateDb("pwragent-bulk-wrappers-");
    const db = StateDb.open(temp.dbPath);
    openDbs.push({ db, tempDir: temp.tempDir });
    const overlayStore = new SqliteOverlayStore(db);

    // Seed parent with a working child, an idle pinned thread, a plain idle thread,
    // and a thread whose lifecycle admission throws.
    await overlayStore.setThreadPin({ backend: "codex", threadId: "idle-pinned", pinned: true });
    await overlayStore.setThreadParent({
      backend: "codex",
      threadId: "working-child",
      parentThreadId: "parent-with-working-child",
      parentThreadBackend: "codex",
    });

    const activeThreads = [
      makeThreadSummary("idle-pinned", { updatedAt: 9_000 }),
      makeThreadSummary("idle-plain", { updatedAt: 9_000 }),
      makeThreadSummary("reserved-thread", { updatedAt: 9_000 }),
      makeThreadSummary("parent-with-working-child", { updatedAt: 9_000 }),
      makeThreadSummary("working-child", { updatedAt: 9_000 }),
    ];
    const codexClient = new CountingBackendClient(activeThreads);
    const claudeStore = new ClaudeSessionStore("/contrived/claude");
    vi.spyOn(claudeStore, "list").mockResolvedValue([]);
    const registry = createDesktopBackendRegistry({
      codexClient: codexClient as never,
      overlayStore,
      claudeBackendOptions: { store: claudeStore },
    });
    openRegistries.push(registry);
    serviceBindings.registry = registry;
    serviceBindings.overlayStore = overlayStore;

    // Mark working-child active so parent-with-working-child refuses with subthread-working.
    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: { threadId: "working-child", turnId: "turn-child", turn: { id: "turn-child" } },
      },
    });

    const origLifecycle = registry.withThreadLifecycleMutation.bind(registry);
    vi.spyOn(registry, "withThreadLifecycleMutation").mockImplementation(async (identity, work) => {
      if (identity.threadId === "reserved-thread") {
        throw new Error("Archive cleanup reserved this thread.");
      }
      return await origLifecycle(identity, work);
    });

    const events: AgentEvent[] = [];
    registry.onEvent((event) => { events.push(event); });

    // 1. setLocalThreadsSettled: isolates subthread-working refusal AND reserved-thread error
    // while settling idle-pinned & idle-plain together and publishing batched notifications.
    const settleOutcomes = await setLocalThreadsSettled({
      threads: [
        { backend: "codex", threadId: "idle-pinned", seenUpdatedAt: 9_000 },
        { backend: "codex", threadId: "idle-plain", seenUpdatedAt: 9_000 },
        { backend: "codex", threadId: "parent-with-working-child", seenUpdatedAt: 9_000 },
        { backend: "codex", threadId: "reserved-thread", seenUpdatedAt: 9_000 },
      ],
      settled: true,
    });
    expect(settleOutcomes).toMatchObject([
      { threadId: "idle-pinned", changed: true },
      { threadId: "idle-plain", changed: true },
      { threadId: "parent-with-working-child", changed: false, refusal: "subthread-working" },
      { threadId: "reserved-thread", changed: false, error: "Archive cleanup reserved this thread." },
    ]);
    expect(events.filter((e) => e.notification.method === "thread/pin/removed").map((e) => e.notification.params))
      .toEqual([{ threadId: "idle-pinned" }]);
    expect(events.filter((e) => e.notification.method === "thread/settled/updated").map((e) => e.notification.params))
      .toEqual([expect.objectContaining({ threadIds: ["idle-pinned", "idle-plain"] })]);

    // 2. DesktopAppServerService.setThreadsPin: pins idle-plain, isolates reserved-thread,
    // emits thread/pin/added only for changed rows.
    events.length = 0;
    const appServerService = getDesktopAppServerService();
    const pinOutcomes = await appServerService.setThreadsPin({
      threads: [
        { backend: "codex", threadId: "idle-plain" },
        { backend: "codex", threadId: "reserved-thread" },
      ],
      pinned: true,
    });
    expect(pinOutcomes).toMatchObject([
      { threadId: "idle-plain", changed: true, pinnedRank: expect.any(String) },
      { threadId: "reserved-thread", changed: false, error: "Archive cleanup reserved this thread." },
    ]);
    expect(events.filter((e) => e.notification.method === "thread/pin/added")).toHaveLength(1);

    // 3. markLocalThreadsSeen: marks idle-plain unread, skips already-seen idle-pinned,
    // isolates reserved-thread, emits navigation/thread/seen only for changed rows.
    events.length = 0;
    const seenOutcomes = await markLocalThreadsSeen([
      { backend: "codex", threadId: "idle-plain", seenUpdatedAt: 8_999 },
      { backend: "codex", threadId: "idle-pinned", seenUpdatedAt: 9_000 },
      { backend: "codex", threadId: "reserved-thread", seenUpdatedAt: 8_999 },
    ]);
    expect(seenOutcomes).toMatchObject([
      { threadId: "idle-plain", changed: true },
      { threadId: "idle-pinned", changed: false },
      { threadId: "reserved-thread", changed: false, error: "Archive cleanup reserved this thread." },
    ]);
    expect(events.filter((e) => e.notification.method === "navigation/thread/seen").map((e) => e.notification.params))
      .toEqual([{ threadId: "idle-plain", seenUpdatedAt: 8_999 }]);

    // 4. Direct duplicate-input calls report exact per-index changed flags:
    // index 0 changed=true, duplicate index 1 changed=false (never clobbered).
    const dupPin = await appServerService.setThreadsPin({
      threads: [
        { backend: "codex", threadId: "idle-pinned" },
        { backend: "codex", threadId: "idle-pinned" },
      ],
      pinned: true,
    });
    expect(dupPin.map((o) => o.changed)).toEqual([true, false]);

    const dupSettle = await setLocalThreadsSettled({
      threads: [
        { backend: "codex", threadId: "idle-pinned", seenUpdatedAt: 9_000 },
        { backend: "codex", threadId: "idle-pinned", seenUpdatedAt: 9_000 },
      ],
      settled: true,
    });
    expect(dupSettle.map((o) => o.changed)).toEqual([true, false]);

    const dupSeen = await markLocalThreadsSeen([
      { backend: "codex", threadId: "idle-pinned", seenUpdatedAt: 8_999 },
      { backend: "codex", threadId: "idle-pinned", seenUpdatedAt: 8_999 },
    ]);
    expect(dupSeen.map((o) => o.changed)).toEqual([true, false]);

    const dupLock = await registry.setThreadsLock(
      {
        threads: [
          { backend: "codex", threadId: "idle-pinned" },
          { backend: "codex", threadId: "idle-pinned" },
        ],
        locked: true,
        note: "Dup lock",
      },
      { source: "agent_tool" },
    );
    expect(dupLock.map((o) => o.changed)).toEqual([true, false]);
  });
});
