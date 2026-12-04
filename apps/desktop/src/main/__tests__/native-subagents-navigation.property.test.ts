import Database from "better-sqlite3";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderThreadSnapshot } from "@pwragent/owner-core/provider-thread-snapshot-storage";
import { projectNavigationQuery } from "@pwragent/owner-core/navigation-query-projection";
import type { AcpBackendId, AppServerBackendKind, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey, type NavigationQueryRequest, type ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import { NAVIGATION_LIVE_INDEX_RECONCILED_METHOD } from "@pwragent/shared/navigation-query-events";
import {
  ACP_NATIVE_SUBAGENT_MONITOR_ID_PREFIX,
  CLAUDE_NATIVE_SUBAGENT_MONITOR_ID_PREFIX,
  CODEX_NATIVE_SUBAGENT_MONITOR_ID_PREFIX,
} from "@pwragent/shared/subagent-kind";
import { CODEX_NATIVE_SUBAGENT_NAVIGATION_RETENTION_MS } from "@pwragent/shared/subagent-visibility";
import {
  disposeDesktopBackendRegistry,
  initializeDesktopBackendRegistry,
  type DesktopBackendRegistry,
} from "../app-server/backend-registry";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { NavigationDetailService } from "../app-server/navigation-detail-service";
import { loadSidebarNavigationQueryIndex } from "../app-server/navigation-query-source";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { installTestOwnerHost } from "../shell/testing/owner-host-fixture";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

/**
 * Cross-layer model-based bug hunt for native sub-agent navigation disclosure
 * (`Sub-agents (N)` in the sidebar and its expanded detail collection).
 *
 * Rules:
 * 1. Whenever a thread has visible native sub-agents (active, or finished
 *    within the navigation retention window), its projected sidebar row MUST
 *    report the exact visible count and `nativeSubAgentGroupPresent: true`
 *    across every navigation read path: initial listing, cold saved seed,
 *    external-commit SQLite reconciliation, Codex-only provider refresh,
 *    point-refresh (`thread/subAgents/updated` from Token Miser / system cards
 *    or `thread/started`), and search.
 * 2. `NavigationDetailService` MUST agree with the sidebar count for both the
 *    `collections` manifest and the paged `codexNativeSubAgents` collection,
 *    even when `ThreadInfoStore` holds a summary populated by a non-listing
 *    path.
 * 3. No event that leaves visible native sub-agents unchanged may transiently
 *    drop `nativeSubAgentCount` to 0 and restore it later ("wiggle").
 */

type TargetBackend = "claude" | "codex" | "acp:antigravity";

type Fixture = {
  registry: DesktopBackendRegistry;
  store: SqliteOverlayStore;
  detail: NavigationDetailService;
  externalDb: Database.Database;
  claudeThreadId: string;
  codexThreadId: string;
  acpThreadId: string;
  projectDir: string;
  readSidebarRows(options?: { awaitReconcile?: boolean }): Promise<Map<string, { nativeSubAgentCount: number; nativeSubAgentGroupPresent: boolean }>>;
  readDetailSubAgents(backend: AppServerBackendKind, threadId: string): Promise<{ manifestCount: number; ids: string[] }>;
  recordClaudeWorker(workerId: string, status: "running" | "success"): Promise<void>;
  recordAcpWorker(workerId: string, status: "running" | "success"): Promise<void>;
  persistCodexWorker(receiverThreadId: string, status: "running" | "success"): Promise<void>;
  writeTokenMiserCard(backend: AppServerBackendKind, threadId: string, gateIndex: number): Promise<void>;
  triggerExternalSqliteCommit(seq: number): void;
  triggerCodexOnlyRefresh(): Promise<void>;
  triggerThreadStarted(backend: AppServerBackendKind, threadId: string): Promise<void>;
  triggerProviderRefresh(backend: AppServerBackendKind): Promise<void>;
  close(): Promise<void>;
};

async function createFixture(): Promise<Fixture> {
  await installTestOwnerHost();
  const temp = createTempStateDb("native-subagents-mbt-");
  const db = StateDb.open(temp.dbPath);
  const externalDb = new Database(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(store);

  const projectDir = path.join(temp.tempDir, "PwrSnap");
  const claudeThreadId = "2a8c26c0-40f9-46a6-97e1-f78420974dcc";
  const codexThreadId = "codex-parent-thread";
  const acpThreadId = "acp-parent-thread";
  const acpBackendId: AcpBackendId = "acp:antigravity";
  const now = Date.now();

  const claudeStore = new ClaudeSessionStore(path.join(temp.tempDir, "claude-sessions"));
  await claudeStore.save({
    cwd: projectDir,
    thread: {
      id: claudeThreadId,
      source: "claude",
      title: "PwrSnap post-capture popover and tray",
      titleSource: "explicit",
      createdAt: now - 60_000,
      updatedAt: now - 1_000,
      projectKey: projectDir,
      linkedDirectories: [{ id: projectDir, label: "PwrSnap", path: projectDir, kind: "local" }],
      threadStatus: "idle",
    },
  });

  const codexThread: AppServerThreadSummary = {
    id: codexThreadId,
    source: "codex",
    title: "Codex parent thread",
    titleSource: "explicit",
    createdAt: now - 60_000,
    updatedAt: now - 1_000,
    projectKey: projectDir,
    linkedDirectories: [{ id: projectDir, label: "PwrSnap", path: projectDir, kind: "local" }],
    threadStatus: "idle",
  };

  const acpThread: AppServerThreadSummary = {
    id: acpThreadId,
    source: acpBackendId,
    title: "Antigravity parent thread",
    titleSource: "explicit",
    createdAt: now - 60_000,
    updatedAt: now - 1_000,
    projectKey: projectDir,
    linkedDirectories: [{ id: projectDir, label: "PwrSnap", path: projectDir, kind: "local" }],
    threadStatus: "idle",
  };

  const snapshots = new Map<string, ProviderThreadSnapshot>();
  snapshots.set("codex", { backend: "codex", observedAt: now, threads: [codexThread] });

  const codexClient = {
    close: async () => {},
    getInitializeResult: async () => ({ methods: [] }),
    listThreads: async () => [structuredClone(codexThread)],
    readThreadSummary: async (threadId: string) =>
      threadId === codexThreadId ? structuredClone(codexThread) : undefined,
    onNotification: () => () => {},
    onPendingRequest: () => () => {},
  };

  const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    codexClient: codexClient as never,
    overlayStore: store,
    agentToolMcpServer: null,
    pdfToolMcpServer: null,
    threadTitleGenerationService: null,
    claudeBackendOptions: { store: claudeStore },
    providerThreadSnapshotStore: {
      list: () => [...snapshots.values()],
      replace: (snapshot) => { snapshots.set(snapshot.backend, snapshot); },
    },
    discoverLocalAcpAgents: async () => [],
  }));

  // Expose one ACP session through the real AcpBackendAdapter so all ACP
  // listing / reconciliation / point-refresh paths run unmodified.
  const acpBackend = (registry as unknown as {
    acpBackend: {
      listSessions: () => unknown[];
      listAllSessions: () => unknown[];
      getSession: (backend: AcpBackendId, threadId: string) => unknown;
      sessionToThreadSummary: (session: unknown) => AppServerThreadSummary;
    };
  }).acpBackend;
  const acpSession = { backendId: acpBackendId, sessionId: acpThreadId, cwd: projectDir, title: acpThread.title };
  vi.spyOn(acpBackend, "listSessions").mockReturnValue([acpSession as never]);
  vi.spyOn(acpBackend, "listAllSessions").mockReturnValue([acpSession as never]);
  vi.spyOn(acpBackend, "getSession").mockImplementation((backend, threadId) =>
    backend === acpBackendId && threadId === acpThreadId ? (acpSession as never) : undefined);
  vi.spyOn(acpBackend, "sessionToThreadSummary").mockReturnValue(structuredClone(acpThread));
  vi.spyOn(registry as unknown as {
    listAllInstalledAcpThreads: () => Promise<AppServerThreadSummary[]>;
  }, "listAllInstalledAcpThreads").mockImplementation(async () =>
    await registryModules(registry).subAgentMonitorService.withAcpNativeSubAgents(acpBackendId, [structuredClone(acpThread)]));

  const detail = new NavigationDetailService(registry);
  let reconcileVersion = 0;
  const reconcileWaiters = new Set<() => void>();
  registry.onEvent((event) => {
    if (
      event.notification.method === "navigation/invalidated"
      && (event.notification.params as { sourceMethod?: string } | undefined)?.sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD
    ) {
      reconcileVersion += 1;
      for (const resolve of reconcileWaiters) resolve();
      reconcileWaiters.clear();
    }
  });

  async function waitForReconcile(previousVersion: number, timeoutMs = 2_000): Promise<boolean> {
    if (reconcileVersion > previousVersion) return true;
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        reconcileWaiters.delete(onReconcile);
        resolve(reconcileVersion > previousVersion);
      }, timeoutMs);
      const onReconcile = () => {
        clearTimeout(timer);
        resolve(true);
      };
      reconcileWaiters.add(onReconcile);
    });
  }

  async function readSidebarRows(options?: { awaitReconcile?: boolean }): Promise<Map<string, { nativeSubAgentCount: number; nativeSubAgentGroupPresent: boolean }>> {
    const project = (index: Awaited<ReturnType<typeof loadSidebarNavigationQueryIndex>>) => {
      const request: NavigationQueryRequest = {
        protocol: 2,
        consumer: "main-sidebar",
        query: { kind: "lens", lens: "recents" },
        pageSize: 50,
      };
      const page = projectNavigationQuery({ index, request });
      const rows = new Map<string, { nativeSubAgentCount: number; nativeSubAgentGroupPresent: boolean }>();
      for (const entry of page.entries) {
        rows.set(buildThreadIdentityKey(entry.row.source, entry.row.id), {
          nativeSubAgentCount: entry.row.nativeSubAgentCount ?? 0,
          nativeSubAgentGroupPresent: entry.row.nativeSubAgentGroupPresent,
        });
      }
      return rows;
    };
    const beforeReconcile = reconcileVersion;
    let index = await loadSidebarNavigationQueryIndex({ backend: "all", callerReason: "navigation-query" });
    if (index.coverage?.state === "checking" || options?.awaitReconcile) {
      await waitForReconcile(beforeReconcile);
      index = await loadSidebarNavigationQueryIndex({ backend: "all", callerReason: "navigation-query" });
    }
    return project(index);
  }

  async function readDetailSubAgents(backend: AppServerBackendKind, threadId: string) {
    const ref = { backend, threadId };
    const overview = await detail.readSelectedDetail({ protocol: 2, ref });
    const manifest = overview.collections?.find((entry) => entry.name === "codexNativeSubAgents");
    const collection = await detail.readSelectedDetail({
      protocol: 2,
      ref,
      collection: { name: "codexNativeSubAgents" },
    });
    const values = collection.collectionPage?.values.codexNativeSubAgents ?? [];
    return {
      manifestCount: manifest?.count ?? 0,
      ids: values.map((agent) => agent.threadId).sort(),
    };
  }

  async function recordClaudeWorker(workerId: string, status: "running" | "success"): Promise<void> {
    await registryModules(registry).subAgentMonitorService.recordClaudeSubAgents({
      threadId: claudeThreadId,
      subAgents: [{
        monitorId: `${CLAUDE_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}${workerId}`,
        taskId: workerId,
        task: `Competitor screenshot UX research ${workerId}`,
        status,
        agentName: "Explore",
        startedAt: Date.now() - 5_000,
      }],
    });
  }

  async function recordAcpWorker(workerId: string, status: "running" | "success"): Promise<void> {
    await registryModules(registry).subAgentMonitorService.recordAcpSubAgents({
      backend: acpBackendId,
      threadId: acpThreadId,
      subAgents: [{
        monitorId: `${ACP_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}${workerId}`,
        subAgentId: workerId,
        task: `ACP research worker ${workerId}`,
        displayTitle: `Research ${workerId}`,
        status,
        agentName: "Researcher",
        startedAt: Date.now() - 5_000,
      }],
    });
  }

  async function persistCodexWorker(receiverThreadId: string, status: "running" | "success"): Promise<void> {
    const ts = Date.now();
    const card: ThreadSubAgentSummary = {
      monitorId: `${CODEX_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}${receiverThreadId}`,
      monitorThreadId: receiverThreadId,
      backend: "codex",
      task: `Codex worker ${receiverThreadId}`,
      status,
      createdAt: ts - 5_000,
      updatedAt: ts,
      ...(status === "success" ? { completedAt: ts, outcome: "success" as const } : {}),
    };
    await store.upsertThreadSubAgent({ backend: "codex", threadId: codexThreadId, subAgent: card });
    await registry.publishLocalEvent({
      backend: "codex",
      notification: { method: "thread/subAgents/updated", params: { threadId: codexThreadId } },
    });
  }

  async function writeTokenMiserCard(backend: AppServerBackendKind, threadId: string, gateIndex: number): Promise<void> {
    const ts = Date.now();
    await store.upsertThreadSubAgent({
      backend,
      threadId,
      subAgent: {
        monitorId: `system:token-miser:gate-${gateIndex}`,
        backend,
        task: `Token Miser gate ${gateIndex}`,
        status: "success",
        createdAt: ts,
        updatedAt: ts,
        completedAt: ts,
        outcome: "success",
      },
    });
    await registry.publishLocalEvent({
      backend,
      notification: { method: "thread/subAgents/updated", params: { threadId } },
    });
  }

  function triggerExternalSqliteCommit(seq: number): void {
    externalDb.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run("external-peer-commit", String(seq));
  }

  async function triggerCodexOnlyRefresh(): Promise<void> {
    const publish = (registry as unknown as {
      publishRefreshedProviderThreadsToCache: (
        refreshes: readonly { backends: readonly AppServerBackendKind[]; threads: AppServerThreadSummary[] }[],
      ) => Promise<void>;
    }).publishRefreshedProviderThreadsToCache.bind(registry);
    await publish([{ backends: ["codex"], threads: [structuredClone(codexThread)] }]);
  }

  async function triggerThreadStarted(backend: AppServerBackendKind, threadId: string): Promise<void> {
    await registry.publishLocalEvent({
      backend,
      notification: { method: "thread/started", params: { threadId, thread: { id: threadId } } },
    });
  }

  async function triggerProviderRefresh(backend: AppServerBackendKind): Promise<void> {
    await registry.publishLocalEvent({
      backend,
      notification: { method: "navigation/providerThreads/refreshed", params: { failedProviders: 0, backend } },
    });
  }

  return {
    registry,
    store,
    detail,
    externalDb,
    claudeThreadId,
    codexThreadId,
    acpThreadId,
    projectDir,
    readSidebarRows,
    readDetailSubAgents,
    recordClaudeWorker,
    recordAcpWorker,
    persistCodexWorker,
    writeTokenMiserCard,
    triggerExternalSqliteCommit,
    triggerCodexOnlyRefresh,
    triggerThreadStarted,
    triggerProviderRefresh,
    async close() {
      await disposeDesktopBackendRegistry();
      resetDesktopOverlayStoreForTests();
      externalDb.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.restoreAllMocks();
    },
  };
}

afterEach(async () => {
  await disposeDesktopBackendRegistry();
  resetDesktopOverlayStoreForTests();
  vi.restoreAllMocks();
});

describe("Native sub-agents navigation disclosure (cross-layer MBT)", () => {
  it("pinned: live Claude worker recorded after initial sidebar load appears immediately and survives Token Miser events", async () => {
    const f = await createFixture();
    try {
      const claudeKey = buildThreadIdentityKey("claude", f.claudeThreadId);
      // Initial sidebar load caches the Claude thread with zero native sub-agents.
      const before = await f.readSidebarRows();
      expect(before.get(claudeKey)?.nativeSubAgentCount).toBe(0);

      // A native sub-agent starts on the already-cached thread, then Token Miser
      // writes a system gate card emitting another thread/subAgents/updated.
      await f.recordClaudeWorker("agent-1", "running");
      const afterWorker = await f.readSidebarRows();
      expect(afterWorker.get(claudeKey)?.nativeSubAgentCount).toBe(1);
      expect(afterWorker.get(claudeKey)?.nativeSubAgentGroupPresent).toBe(true);

      await f.triggerThreadStarted("claude", f.claudeThreadId);
      await f.writeTokenMiserCard("claude", f.claudeThreadId, 1);

      const afterTokenMiser = await f.readSidebarRows();
      expect(afterTokenMiser.get(claudeKey)?.nativeSubAgentCount).toBe(1);
      expect(afterTokenMiser.get(claudeKey)?.nativeSubAgentGroupPresent).toBe(true);

      const detail = await f.readDetailSubAgents("claude", f.claudeThreadId);
      expect(detail.manifestCount).toBe(1);
      expect(detail.ids).toEqual([`${CLAUDE_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}agent-1`]);
    } finally {
      await f.close();
    }
  });

  it("pinned: external SQLite commit (reconcileSqliteNavigationThreads) does not drop Claude Sub-agents from 1 to 0", async () => {
    const f = await createFixture();
    try {
      await f.recordClaudeWorker("agent-1", "running");
      const claudeKey = buildThreadIdentityKey("claude", f.claudeThreadId);

      const before = await f.readSidebarRows();
      expect(before.get(claudeKey)?.nativeSubAgentCount).toBe(1);

      // External profile write changes PRAGMA data_version -> LiveNavigationIndex
      // schedules "saved" gap -> registry.reconcileSqliteNavigationThreads.
      f.triggerExternalSqliteCommit(1);

      const after = await f.readSidebarRows({ awaitReconcile: true });
      expect(after.get(claudeKey)?.nativeSubAgentCount).toBe(1);
      expect(after.get(claudeKey)?.nativeSubAgentGroupPresent).toBe(true);
    } finally {
      await f.close();
    }
  });

  it("pinned: persisted Codex native sub-agent stays visible across live reads and external SQLite commits", async () => {
    const f = await createFixture();
    try {
      await f.persistCodexWorker("worker-1", "running");
      const codexKey = buildThreadIdentityKey("codex", f.codexThreadId);

      const before = await f.readSidebarRows();
      expect(before.get(codexKey)?.nativeSubAgentCount).toBe(1);
      expect(before.get(codexKey)?.nativeSubAgentGroupPresent).toBe(true);

      f.triggerExternalSqliteCommit(1);

      const after = await f.readSidebarRows({ awaitReconcile: true });
      expect(after.get(codexKey)?.nativeSubAgentCount).toBe(1);
      expect(after.get(codexKey)?.nativeSubAgentGroupPresent).toBe(true);

      const detail = await f.readDetailSubAgents("codex", f.codexThreadId);
      expect(detail.manifestCount).toBe(1);
      expect(detail.ids).toEqual(["worker-1"]);
    } finally {
      await f.close();
    }
  });

  it("pinned: readSavedNavigationThreads and Codex-only cache publish preserve Claude Sub-agents and detail collection", async () => {
    const f = await createFixture();
    try {
      await f.recordClaudeWorker("agent-1", "success");
      const claudeKey = buildThreadIdentityKey("claude", f.claudeThreadId);

      const saved = await f.registry.readSavedNavigationThreads();
      const savedClaude = saved?.find((row) => row.source === "claude" && row.id === f.claudeThreadId);
      expect(savedClaude?.codexNativeSubAgents).toHaveLength(1);

      await f.triggerCodexOnlyRefresh();
      await f.writeTokenMiserCard("claude", f.claudeThreadId, 2);

      const rows = await f.readSidebarRows();
      expect(rows.get(claudeKey)?.nativeSubAgentCount).toBe(1);
      expect(rows.get(claudeKey)?.nativeSubAgentGroupPresent).toBe(true);

      const detail = await f.readDetailSubAgents("claude", f.claudeThreadId);
      expect(detail.manifestCount).toBe(1);
      expect(detail.ids).toEqual([`${CLAUDE_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}agent-1`]);
    } finally {
      await f.close();
    }
  });

  it("pinned: live ACP worker recorded after initial sidebar load survives Token Miser events and external SQLite reconciliation", async () => {
    const f = await createFixture();
    try {
      const acpKey = buildThreadIdentityKey("acp:antigravity", f.acpThreadId);
      const initial = await f.readSidebarRows();
      expect(initial.get(acpKey)?.nativeSubAgentCount).toBe(0);

      await f.recordAcpWorker("acp-1", "running");
      const afterWorker = await f.readSidebarRows();
      expect(afterWorker.get(acpKey)?.nativeSubAgentCount).toBe(1);

      await f.triggerThreadStarted("acp:antigravity", f.acpThreadId);
      await f.writeTokenMiserCard("acp:antigravity", f.acpThreadId, 3);
      f.triggerExternalSqliteCommit(2);

      const after = await f.readSidebarRows({ awaitReconcile: true });
      expect(after.get(acpKey)?.nativeSubAgentCount).toBe(1);
      expect(after.get(acpKey)?.nativeSubAgentGroupPresent).toBe(true);

      const detail = await f.readDetailSubAgents("acp:antigravity", f.acpThreadId);
      expect(detail.manifestCount).toBe(1);
      expect(detail.ids).toEqual([`${ACP_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}acp-1`]);
    } finally {
      await f.close();
    }
  });

  it("pinned: listThreadSearchCandidates preserves native sub-agents for Claude and ACP threads", async () => {
    const f = await createFixture();
    try {
      await f.recordClaudeWorker("agent-1", "running");
      await f.recordAcpWorker("acp-1", "running");
      const claudeResults = await f.registry.listThreadSearchCandidates({ backend: "claude" });
      const claudeHit = claudeResults.find((row) => row.id === f.claudeThreadId);
      expect(claudeHit?.codexNativeSubAgents).toHaveLength(1);

      const acpResults = await f.registry.listThreadSearchCandidates({ backend: "acp:antigravity" });
      const acpHit = acpResults.find((row) => row.id === f.acpThreadId);
      expect(acpHit?.codexNativeSubAgents).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it("pinned: SQLite navigation join deduplicates live+persisted Codex workers, expires old terminal cards, and uses the harness lens index", async () => {
    const f = await createFixture();
    try {
      const now = 10_000_000_000;
      const expired = now - CODEX_NATIVE_SUBAGENT_NAVIGATION_RETENTION_MS - 1_000;
      await f.store.upsertThreadSubAgents({
        backend: "codex",
        threadId: f.codexThreadId,
        subAgents: [
          {
            monitorId: `${CODEX_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}shared-worker`,
            monitorThreadId: "shared-worker",
            backend: "codex",
            task: "Shared live + persisted worker",
            status: "running",
            createdAt: now - 5_000,
            updatedAt: now,
          },
          {
            monitorId: `${CODEX_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}expired-worker`,
            monitorThreadId: "expired-worker",
            backend: "codex",
            task: "Old finished worker",
            status: "success",
            createdAt: expired - 1_000,
            updatedAt: expired,
            completedAt: expired,
            outcome: "success",
          },
        ],
      });

      const projected = f.store.readNavigationQueryThreads({
        backend: "codex",
        inboxClock: { now, observeSnooze: () => {} },
        threads: [{
          id: f.codexThreadId,
          source: "codex",
          title: "Codex parent thread",
          titleSource: "explicit",
          linkedDirectories: [],
          codexNativeSubAgents: [{
            threadId: "shared-worker",
            title: "Shared live + persisted worker",
            createdAt: now - 5_000,
            updatedAt: now,
            threadStatus: "active",
          }],
        }],
      });
      // Live + persisted `shared-worker` deduplicates to 1; `expired-worker` is omitted.
      expect((projected.threads[0] as { nativeSubAgentCount?: number } | undefined)?.nativeSubAgentCount).toBe(1);

      // Even when a caller supplies an unhydrated provider row (omitting
      // `codexNativeSubAgents`), SQLite still joins the visible persisted worker.
      const unhydrated = f.store.readNavigationQueryThreads({
        backend: "codex",
        inboxClock: { now, observeSnooze: () => {} },
        threads: [{
          id: f.codexThreadId,
          source: "codex",
          title: "Codex parent thread",
          titleSource: "explicit",
          linkedDirectories: [],
        }],
      });
      expect((unhydrated.threads[0] as { nativeSubAgentCount?: number } | undefined)?.nativeSubAgentCount).toBe(1);

      // Verify the harness navigation join seeks `thread_sub_agents_by_lens_v3`
      // rather than scanning `thread_sub_agents`.
      const plan = f.externalDb.prepare(`EXPLAIN QUERY PLAN SELECT
        cards.thread_id AS thread_id,
        cards.monitor_id AS monitor_id,
        cards.monitor_thread_id AS monitor_thread_id,
        cards.status AS status
      FROM json_each(?) AS requested
      JOIN thread_sub_agents AS cards INDEXED BY thread_sub_agents_by_lens_v3
        ON cards.thread_id = requested.value
        AND (CASE
          WHEN substr(cards.monitor_id, 1, 19) = 'system:token-miser:' THEN 'token-miser'
          WHEN substr(cards.monitor_id, 1, 13) = 'codex-native:' THEN 'harness'
          WHEN substr(cards.monitor_id, 1, 14) = 'claude-native:' THEN 'harness'
          WHEN substr(cards.monitor_id, 1, 11) = 'acp-native:' THEN 'harness'
          ELSE 'pwragent' END) = 'harness'`).all(JSON.stringify([f.codexThreadId])) as Array<{ detail: string }>;
      expect(plan.some((step) => /USING (?:COVERING )?INDEX thread_sub_agents_by_lens_v3/.test(step.detail))).toBe(true);
    } finally {
      await f.close();
    }
  });

  it("pinned: deleting or expiring persisted workers clears LiveNavigationIndex sidebar counts immediately via SQLite re-projection", async () => {
    const f = await createFixture();
    try {
      await f.recordClaudeWorker("agent-del", "running");
      await f.recordAcpWorker("acp-del", "running");
      await f.persistCodexWorker("codex-del", "running");

      const claudeKey = buildThreadIdentityKey("claude", f.claudeThreadId);
      const acpKey = buildThreadIdentityKey("acp:antigravity", f.acpThreadId);
      const codexKey = buildThreadIdentityKey("codex", f.codexThreadId);

      const initial = await f.readSidebarRows();
      expect(initial.get(claudeKey)?.nativeSubAgentCount).toBe(1);
      expect(initial.get(acpKey)?.nativeSubAgentCount).toBe(1);
      expect(initial.get(codexKey)?.nativeSubAgentCount).toBe(1);

      // Delete Claude and Codex cards directly in SQLite (triggering observeVersion ->
      // refreshRows -> projectRows without a full provider listing or change.workers),
      // and age the ACP card past the 1-hour retention window.
      const expiredAt = Date.now() - CODEX_NATIVE_SUBAGENT_NAVIGATION_RETENTION_MS - 60_000;
      const raw = (f.store as unknown as { stateDb: { raw: Database.Database } }).stateDb.raw;
      raw.prepare("DELETE FROM thread_sub_agents WHERE monitor_id IN (?, ?)")
        .run(`${CLAUDE_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}agent-del`, `${CODEX_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}codex-del`);
      raw.prepare(`UPDATE thread_sub_agents
        SET status = 'success', updated_at = ?, completed_at = ?,
            card = json_set(card, '$.status', 'success', '$.updatedAt', ?, '$.completedAt', ?)
        WHERE monitor_id = ?`)
        .run(expiredAt, expiredAt, expiredAt, expiredAt, `${ACP_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}acp-del`);

      const after = await f.readSidebarRows();
      expect(after.get(claudeKey)?.nativeSubAgentCount).toBe(0);
      expect(after.get(claudeKey)?.nativeSubAgentGroupPresent).toBe(false);
      expect(after.get(codexKey)?.nativeSubAgentCount).toBe(0);
      expect(after.get(codexKey)?.nativeSubAgentGroupPresent).toBe(false);
      expect(after.get(acpKey)?.nativeSubAgentCount).toBe(0);
      expect(after.get(acpKey)?.nativeSubAgentGroupPresent).toBe(false);

      expect((await f.readDetailSubAgents("claude", f.claudeThreadId)).manifestCount).toBe(0);
      expect((await f.readDetailSubAgents("codex", f.codexThreadId)).manifestCount).toBe(0);
      expect((await f.readDetailSubAgents("acp:antigravity", f.acpThreadId)).manifestCount).toBe(0);
    } finally {
      await f.close();
    }
  });

  it("pinned: persistedCodexNativeSubAgentDisclosure and resolveNativeSubAgentsForThread prune expired cached Codex workers", async () => {
    const f = await createFixture();
    try {
      const expiredAt = Date.now() - CODEX_NATIVE_SUBAGENT_NAVIGATION_RETENTION_MS - 60_000;
      const staleCodexSummary: AppServerThreadSummary = {
        id: f.codexThreadId,
        source: "codex",
        title: "Codex parent thread",
        titleSource: "explicit",
        linkedDirectories: [],
        codexNativeSubAgents: [{
          threadId: "expired-cached-worker",
          title: "Old cached worker",
          createdAt: expiredAt - 5_000,
          updatedAt: expiredAt,
          threadStatus: "idle",
        }],
      };

      const [hydrated] = await registryModules(f.registry).subAgentMonitorService.withPersistedNativeSubAgents([staleCodexSummary]);
      expect(hydrated?.codexNativeSubAgents).toBeUndefined();

      const resolved = await f.registry.resolveNativeSubAgentsForThread(staleCodexSummary);
      expect(resolved).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it("property: sidebar count and detail collection never wiggle across interleaved worker, cache, and SQLite events", async () => {
    type Op =
      | { kind: "worker"; backend: TargetBackend; worker: string; status: "running" | "success" }
      | { kind: "tokenMiser"; backend: TargetBackend }
      | { kind: "threadStarted"; backend: TargetBackend }
      | { kind: "externalCommit" }
      | { kind: "savedSeed" }
      | { kind: "codexOnlyPublish" }
      | { kind: "providerRefresh"; backend: TargetBackend };

    const backendArb = fc.constantFrom<TargetBackend>("claude", "codex", "acp:antigravity");
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("worker" as const),
        backend: backendArb,
        worker: fc.constantFrom("w1", "w2"),
        status: fc.constantFrom<"running" | "success">("running", "success"),
      }),
      fc.record({ kind: fc.constant("tokenMiser" as const), backend: backendArb }),
      fc.record({ kind: fc.constant("threadStarted" as const), backend: backendArb }),
      fc.constant({ kind: "externalCommit" as const }),
      fc.constant({ kind: "savedSeed" as const }),
      fc.constant({ kind: "codexOnlyPublish" as const }),
      fc.record({ kind: fc.constant("providerRefresh" as const), backend: backendArb }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 10 }), async (ops) => {
        const f = await createFixture();
        const expectedIds: Record<TargetBackend, Set<string>> = {
          claude: new Set(),
          codex: new Set(),
          "acp:antigravity": new Set(),
        };
        const threadIds: Record<TargetBackend, string> = {
          claude: f.claudeThreadId,
          codex: f.codexThreadId,
          "acp:antigravity": f.acpThreadId,
        };
        const observedCounts: Record<TargetBackend, number> = {
          claude: 0,
          codex: 0,
          "acp:antigravity": 0,
        };
        let seq = 0;
        try {
          await f.readSidebarRows();
          for (const op of ops) {
            seq += 1;
            if (op.kind === "worker") {
              if (op.backend === "claude") {
                await f.recordClaudeWorker(op.worker, op.status);
                expectedIds.claude.add(`${CLAUDE_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}${op.worker}`);
              } else if (op.backend === "codex") {
                await f.persistCodexWorker(op.worker, op.status);
                expectedIds.codex.add(op.worker);
              } else {
                await f.recordAcpWorker(op.worker, op.status);
                expectedIds["acp:antigravity"].add(`${ACP_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}${op.worker}`);
              }
            } else if (op.kind === "tokenMiser") {
              await f.writeTokenMiserCard(op.backend, threadIds[op.backend], seq);
            } else if (op.kind === "threadStarted") {
              await f.triggerThreadStarted(op.backend, threadIds[op.backend]);
            } else if (op.kind === "externalCommit") {
              f.triggerExternalSqliteCommit(seq);
            } else if (op.kind === "savedSeed") {
              await f.registry.readSavedNavigationThreads();
            } else if (op.kind === "codexOnlyPublish") {
              await f.triggerCodexOnlyRefresh();
            } else if (op.kind === "providerRefresh") {
              await f.triggerProviderRefresh(op.backend);
            }

            // 1. Immediate observation: no already-visible disclosure may ever
            // transiently drop to 0 ("wiggle") while reconciliation is pending.
            const immediate = await f.readSidebarRows();
            for (const backend of ["claude", "codex", "acp:antigravity"] as const) {
              const key = buildThreadIdentityKey(backend, threadIds[backend]);
              const row = immediate.get(key);
              expect(row, `missing immediate sidebar row for ${key} after ${JSON.stringify(op)}`).toBeDefined();
              if (observedCounts[backend] > 0) {
                expect(
                  row!.nativeSubAgentCount,
                  `transient wiggle drop for ${key} after ${JSON.stringify(op)}`,
                ).toBeGreaterThanOrEqual(observedCounts[backend]);
                expect(row!.nativeSubAgentGroupPresent).toBe(true);
              }
            }

            // 2. Settled observation: once any async point refresh or gap
            // reconciliation finishes, sidebar counts and detail collections
            // must agree exactly with the oracle.
            let rows = immediate;
            const mismatch = (["claude", "codex", "acp:antigravity"] as const).some((backend) => {
              const key = buildThreadIdentityKey(backend, threadIds[backend]);
              return rows.get(key)?.nativeSubAgentCount !== expectedIds[backend].size;
            });
            if (mismatch || op.kind === "externalCommit" || op.kind === "providerRefresh") {
              rows = await f.readSidebarRows({ awaitReconcile: true });
            }
            for (const backend of ["claude", "codex", "acp:antigravity"] as const) {
              const key = buildThreadIdentityKey(backend, threadIds[backend]);
              const expected = [...expectedIds[backend]].sort();
              const row = rows.get(key);
              expect(row, `missing sidebar row for ${key} after ${JSON.stringify(op)}`).toBeDefined();
              expect(row?.nativeSubAgentCount, `sidebar count for ${key} after ${JSON.stringify(op)}`).toBe(expected.length);
              expect(Boolean(row?.nativeSubAgentGroupPresent), `disclosure presence for ${key} after ${JSON.stringify(op)}`).toBe(expected.length > 0);
              observedCounts[backend] = expected.length;
              if (expected.length > 0) {
                const detail = await f.readDetailSubAgents(backend, threadIds[backend]);
                expect(detail.manifestCount, `detail manifest count for ${key} after ${JSON.stringify(op)}`).toBe(expected.length);
                expect(detail.ids, `detail collection ids for ${key} after ${JSON.stringify(op)}`).toEqual(expected);
              }
            }
          }
        } finally {
          await f.close();
        }
      }),
      { numRuns: 5 },
    );
  });
});
