import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AppServerBackendKind, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { AcpSessionStore } from "@pwragent/sqlite-storage/acp-session-store";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { MockBackendClient } from "./helpers/backend-registry-fixture";

const harness = vi.hoisted(() => ({
  cards: [] as ThreadTodo[],
  registry: undefined as ReturnType<typeof createDesktopBackendRegistry> | undefined,
  overlayStore: undefined as SqliteOverlayStore | undefined,
}));

vi.mock("../app-server/backend-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-server/backend-registry")>();
  return {
    ...actual,
    getDesktopBackendRegistry: () => {
      if (!harness.registry) throw new Error("Test registry not installed.");
      return harness.registry;
    },
  };
});
vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => {
    if (!harness.overlayStore) throw new Error("Test overlay store not installed.");
    return harness.overlayStore;
  },
}));
vi.mock("../thread-todos/thread-todo-runtime", () => ({
  getThreadTodoService: () => ({
    list: (request: { backend?: AppServerBackendKind; threadId?: string; status?: string } = {}) =>
      harness.cards.filter((card) =>
        (!request.backend || card.backend === request.backend)
        && (!request.threadId || card.threadId === request.threadId)
        && (!request.status || request.status === "all" || card.status === request.status)),
    withDispatchDefaults: async (todos: ThreadTodo[]) => todos,
    mergeMethodPreferences: () => ({}),
  }),
  listThreadTodoProjects: vi.fn(),
  listThreadTodoProjectCandidates: vi.fn(),
  raiseThreadTodoPlan: vi.fn(),
  setThreadTodoProject: vi.fn(),
  getThreadTodoFeed: vi.fn(),
}));
vi.mock("../thread-reviews/thread-review-runtime", () => ({
  getThreadReviewService: () => ({ list: () => [] }),
}));

import { localThreadTodoOperations } from "../thread-todos/thread-todo-operations";

function claudeUuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function makeCard(
  backend: AppServerBackendKind,
  threadId: string,
  id = `todo-${backend}-${threadId}`,
  status: ThreadTodo["status"] = "open",
): ThreadTodo {
  return {
    id,
    backend,
    threadId,
    kind: "reminder",
    status,
    title: `Card ${id}`,
    createdAt: 100,
    updatedAt: 100,
  };
}

function makeCodexSummary(id: string, title = `Codex ${id}`): AppServerThreadSummary {
  return {
    id,
    source: "codex",
    title,
    titleSource: "explicit",
    createdAt: 10,
    updatedAt: 20,
    linkedDirectories: [],
  };
}

describe("Single-thread listTodos O(1) owner lookup scaling", () => {
  it("keeps single-thread listTodos work O(1) across n, 2n, 4n profile threads and managed children", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-todo-scaling-"));
    const state = StateDb.open(":memory:");
    const overlayStore = new SqliteOverlayStore(state);
    const acpSessionStore = new AcpSessionStore(state);
    const claudeStore = new ClaudeSessionStore(path.join(tempDir, "claude-sessions"));
    const codexThreads: AppServerThreadSummary[] = [];
    const codexClient = new MockBackendClient({ threads: codexThreads });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      acpSessionStore,
      providerThreadSnapshotStore: null,
      retainedOwnerThreadStorage: null,
      messagingStore: null,
      threadTitleGenerationService: null,
      pdfToolMcpServer: null,
      discoverLocalAcpAgents: async () => [],
      claudeBackendOptions: { store: claudeStore },
    });
    harness.registry = registry;
    harness.overlayStore = overlayStore;

    const claudeActiveId = claudeUuid(9001);
    const claudeArchivedId = claudeUuid(9002);
    const claudeMissingId = claudeUuid(9003);
    const claudeManagedId = claudeUuid(9004);
    const claudeEphemeralId = claudeUuid(9005);

    try {
      let managedSqlRowsRead = 0;
      const rawPrepare = state.raw.prepare.bind(state.raw);
      vi.spyOn(state.raw, "prepare").mockImplementation((sql) => {
        const statement = rawPrepare(sql);
        if (/FROM thread_(?:navigation_relationships|sub_agents)\b/.test(sql)) {
          const all = statement.all.bind(statement);
          vi.spyOn(statement, "all").mockImplementation((...args: unknown[]) => {
            const rows = all(...args);
            managedSqlRowsRead += rows.length;
            return rows;
          });
        }
        return statement;
      });

      const fullManagedScanSpy = vi.spyOn(overlayStore, "readManagedSubAgentThreadKeys");
      const listThreadsSpy = vi.spyOn(registry, "listThreads");
      const codexListSpy = vi.spyOn(codexClient, "listThreads");
      const acpListSessionsSpy = vi.spyOn(acpSessionStore, "listSessions");
      const acpListInventorySpy = vi.spyOn(acpSessionStore, "listInventorySessions");
      const claudeListSpy = vi.spyOn(claudeStore, "list");

      const upsertThreadOverlay = state.raw.prepare(
        "INSERT OR REPLACE INTO threads(thread_id, payload) VALUES (?, ?)",
      );

      for (const size of [25, 50, 100]) {
        // Clear cached inventories between sizes so every n, 2n, 4n step exercises
        // fresh cold-cache sections (1-3) and a size-accurate warm cache (section 4).
        (registry as unknown as { invalidateThreadListCache(): void }).invalidateThreadListCache();

        // Grow profile thread inventory to size per backend (n, 2n, 4n).
        codexThreads.length = 0;
        for (let i = 0; i < size; i += 1) {
          codexThreads.push(makeCodexSummary(`codex-bg-${i}`));
          acpSessionStore.upsertSession({
            backendId: "acp:grok",
            sessionId: `acp-bg-${i}`,
            title: `ACP BG ${i}`,
            executionMode: "default",
            status: "idle",
            createdAt: 10,
            updatedAt: 20 + i,
          });
          await claudeStore.save({
            thread: {
              id: claudeUuid(i + 1),
              source: "claude",
              title: `Claude BG ${i}`,
              titleSource: "explicit",
              createdAt: 10,
              updatedAt: 20 + i,
              linkedDirectories: [],
            },
            cwd: "/workspace",
          });
          upsertThreadOverlay.run(`codex:parent-bg-${i}`, JSON.stringify({
            backend: "codex",
            threadId: `parent-bg-${i}`,
            subAgents: [{ monitorId: "worker", monitorThreadId: `child-bg-${i}` }],
          }));
        }

        // Target threads across all three backend families.
        codexThreads.push(makeCodexSummary("codex-active", "Active Codex Title"));
        codexThreads.push(makeCodexSummary("codex-managed", "Managed Codex Title"));
        codexThreads.push(makeCodexSummary("codex-tombstoned", "Tombstoned Codex Title"));
        upsertThreadOverlay.run("codex:parent-managed", JSON.stringify({
          backend: "codex",
          threadId: "parent-managed",
          subAgents: [
            { monitorId: "w-codex", monitorThreadId: "codex-managed", backend: "codex" },
            { monitorId: "w-acp", monitorThreadId: "acp-managed", backend: "acp:grok" },
            { monitorId: "w-claude", monitorThreadId: claudeManagedId, backend: "claude" },
          ],
        }));
        upsertThreadOverlay.run("codex:codex-tombstoned", JSON.stringify({
          backend: "codex",
          threadId: "codex-tombstoned",
          archiveTombstonedAt: 999,
        }));

        acpSessionStore.upsertSession({
          backendId: "acp:grok",
          sessionId: "acp-active",
          title: "Active ACP Title",
          executionMode: "default",
          status: "idle",
          createdAt: 10,
          updatedAt: 500,
        });
        acpSessionStore.upsertSession({
          backendId: "acp:grok",
          sessionId: "acp-archived",
          title: "Archived ACP Title",
          executionMode: "default",
          status: "idle",
          createdAt: 10,
          updatedAt: 500,
          archivedAt: 600,
        });
        acpSessionStore.upsertSession({
          backendId: "acp:grok",
          sessionId: "acp-managed",
          title: "Managed ACP Title",
          executionMode: "default",
          status: "idle",
          createdAt: 10,
          updatedAt: 500,
        });

        for (const [id, title, archivedAt] of [
          [claudeActiveId, "Active Claude Title", undefined],
          [claudeArchivedId, "Archived Claude Title", 600],
          [claudeManagedId, "Managed Claude Title", undefined],
        ] as const) {
          await claudeStore.save({
            thread: {
              id,
              source: "claude",
              title,
              titleSource: "explicit",
              createdAt: 10,
              updatedAt: 500,
              ...(archivedAt !== undefined ? { archivedAt } : {}),
              linkedDirectories: [],
            },
            cwd: "/workspace",
          });
        }
        claudeStore.holdEphemeral({
          thread: {
            id: claudeEphemeralId,
            source: "claude",
            title: "Ephemeral Claude Monitor",
            titleSource: "explicit",
            createdAt: 10,
            updatedAt: 500,
            linkedDirectories: [],
          },
          cwd: "/workspace",
        });

        harness.cards = [
          makeCard("acp:grok", "acp-active"),
          makeCard("acp:grok", "acp-active", "todo-acp-active-2"),
          makeCard("acp:grok", "acp-archived"),
          makeCard("acp:grok", "acp-missing"),
          makeCard("acp:grok", "acp-managed"),
          makeCard("claude", claudeActiveId),
          makeCard("claude", claudeArchivedId),
          makeCard("claude", claudeMissingId),
          makeCard("claude", claudeManagedId),
          makeCard("claude", claudeEphemeralId),
          makeCard("codex", "codex-active"),
          makeCard("codex", "codex-missing"),
          makeCard("codex", "codex-tombstoned"),
          makeCard("codex", "codex-managed"),
        ];

        const resetCounters = () => {
          managedSqlRowsRead = 0;
          fullManagedScanSpy.mockClear();
          listThreadsSpy.mockClear();
          codexListSpy.mockClear();
          acpListSessionsSpy.mockClear();
          acpListInventorySpy.mockClear();
          claudeListSpy.mockClear();
        };

        // 1. ACP single-thread queries (cold cache): strict O(1) across n, 2n, 4n.
        resetCounters();
        const acpActive = await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "acp:grok",
          threadId: "acp-active",
        });
        expect(acpActive.todos.map((t) => [t.id, t.threadTitle])).toEqual([
          ["todo-acp:grok-acp-active", "Active ACP Title"],
          ["todo-acp-active-2", "Active ACP Title"],
        ]);
        expect(fullManagedScanSpy).not.toHaveBeenCalled();
        expect(managedSqlRowsRead).toBe(0);
        expect(listThreadsSpy).not.toHaveBeenCalled();
        expect(acpListSessionsSpy).not.toHaveBeenCalled();
        expect(acpListInventorySpy).not.toHaveBeenCalled();
        expect(codexListSpy).not.toHaveBeenCalled();
        expect(claudeListSpy).not.toHaveBeenCalled();

        resetCounters();
        expect((await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "acp:grok",
          threadId: "acp-archived",
        })).todos).toEqual([]);
        expect((await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "acp:grok",
          threadId: "acp-missing",
        })).todos).toEqual([]);
        expect((await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "acp:grok",
          threadId: "acp-managed",
        })).todos).toEqual([]);
        expect(fullManagedScanSpy).not.toHaveBeenCalled();
        expect(managedSqlRowsRead).toBeLessThanOrEqual(1);
        expect(listThreadsSpy).not.toHaveBeenCalled();
        expect(acpListSessionsSpy).not.toHaveBeenCalled();

        // 2. Claude single-thread queries (cold cache): strict O(1) across n, 2n, 4n.
        resetCounters();
        const claudeActive = await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "claude",
          threadId: claudeActiveId,
        });
        expect(claudeActive.todos.map((t) => [t.threadId, t.threadTitle])).toEqual([[claudeActiveId, "Active Claude Title"]]);
        expect(fullManagedScanSpy).not.toHaveBeenCalled();
        expect(managedSqlRowsRead).toBe(0);
        expect(listThreadsSpy).not.toHaveBeenCalled();
        expect(claudeListSpy).not.toHaveBeenCalled();
        expect(codexListSpy).not.toHaveBeenCalled();

        resetCounters();
        expect((await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "claude",
          threadId: claudeArchivedId,
        })).todos).toEqual([]);
        expect((await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "claude",
          threadId: claudeMissingId,
        })).todos).toEqual([]);
        expect((await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "claude",
          threadId: claudeManagedId,
        })).todos).toEqual([]);
        expect((await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "claude",
          threadId: claudeEphemeralId,
        })).todos).toEqual([]);
        expect(fullManagedScanSpy).not.toHaveBeenCalled();
        expect(managedSqlRowsRead).toBeLessThanOrEqual(1);
        expect(listThreadsSpy).not.toHaveBeenCalled();
        expect(claudeListSpy).not.toHaveBeenCalled();

        // 3. Codex tombstoned and managed sub-agent queries (cold cache): strict O(1).
        resetCounters();
        expect((await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "codex",
          threadId: "codex-tombstoned",
        })).todos).toEqual([]);
        expect((await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "codex",
          threadId: "codex-managed",
        })).todos).toEqual([]);
        expect(fullManagedScanSpy).not.toHaveBeenCalled();
        expect(managedSqlRowsRead).toBeLessThanOrEqual(1);
        expect(listThreadsSpy).not.toHaveBeenCalled();
        expect(codexListSpy).not.toHaveBeenCalled();

        // 4. Codex warm-cache active and absent/archived queries: strict O(1), zero inventory scan.
        const warmed = await registry.listThreads({ callerReason: "navigation-snapshot", enrichDirectories: true });
        const expectedCodexRows = size + 2; // size background + codex-active + codex-managed (codex-tombstoned hidden)
        expect(warmed.filter((row) => row.source === "codex")).toHaveLength(expectedCodexRows);
        const scannedBackendSets: Array<Set<AppServerBackendKind>> = [];
        const scannedRowCounts: number[] = [];
        const findRowSpy = vi.spyOn(
          registry as unknown as {
            findThreadListRow(
              threads: AppServerThreadSummary[],
              threadId: string,
              backend?: AppServerBackendKind,
            ): AppServerThreadSummary | undefined;
          },
          "findThreadListRow",
        ).mockImplementation(function (
          this: unknown,
          threads: AppServerThreadSummary[],
          threadId: string,
          backend?: AppServerBackendKind,
        ) {
          scannedBackendSets.push(new Set(threads.map((row) => row.source)));
          scannedRowCounts.push(threads.length);
          return (Object.getPrototypeOf(registry) as {
            findThreadListRow(
              threads: AppServerThreadSummary[],
              threadId: string,
              backend?: AppServerBackendKind,
            ): AppServerThreadSummary | undefined;
          }).findThreadListRow.call(this, threads, threadId, backend);
        });
        resetCounters();
        const codexActive = await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "codex",
          threadId: "codex-active",
        });
        expect(codexActive.todos.map((t) => [t.threadId, t.threadTitle])).toEqual([["codex-active", "Active Codex Title"]]);
        expect((await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "codex",
          threadId: "codex-missing",
        })).todos).toEqual([]);
        // Must check only the Codex-specific cached list (never Claude-only or the 3T aggregate "all" list),
        // and each size iteration must inspect its own fresh size-grown Codex cache.
        expect(scannedBackendSets).toEqual([new Set(["codex"]), new Set(["codex"])]);
        expect(scannedRowCounts).toEqual([expectedCodexRows, expectedCodexRows]);
        findRowSpy.mockRestore();
        expect(fullManagedScanSpy).not.toHaveBeenCalled();
        expect(managedSqlRowsRead).toBe(0);
        expect(listThreadsSpy).not.toHaveBeenCalled();
        expect(codexListSpy).not.toHaveBeenCalled();
        expect(claudeListSpy).not.toHaveBeenCalled();
        expect(acpListSessionsSpy).not.toHaveBeenCalled();
      }
    } finally {
      harness.registry = undefined;
      harness.overlayStore = undefined;
      harness.cards = [];
      vi.restoreAllMocks();
      await registry.close();
      state.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
