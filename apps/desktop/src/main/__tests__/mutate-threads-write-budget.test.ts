import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { CountingBackendClient } from "./fixtures/thread-read-harness";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const openRegistries: DesktopBackendRegistry[] = [];
const openDbs: Array<{ db: StateDb; tempDir: string }> = [];

afterEach(async () => {
  await Promise.all(openRegistries.splice(0).map((registry) => registry.close()));
  for (const { db, tempDir } of openDbs.splice(0)) {
    db.close();
    removeTempStateDbDir(tempDir);
  }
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
  });
});
