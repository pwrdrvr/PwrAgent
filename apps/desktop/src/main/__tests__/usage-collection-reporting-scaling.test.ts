import path from "node:path";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { initializeDesktopConfigStore } from "../settings/config-store/desktop-config-store-singleton";
import {
  disposeDesktopSettingsService,
  initializeDesktopSettingsService,
} from "../settings/desktop-settings-singleton";
import { disposeAppState, initializeAppState } from "../state/app-state";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import {
  measureSqliteWrites,
  resetSqliteWriteMetrics,
  SQLITE_WRITE_METRICS_ENV,
} from "../state/sqlite-write-metrics";
import type { TokenMiserStore } from "../token-miser/token-miser-store";
import {
  createTempStateDb,
  openFreshStateDb,
  openInMemoryStateDb,
  removeTempStateDbDir,
} from "./sqlite-test-utils";

const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../log", () => ({ getMainLogger: () => logger }));

const EPOCH = Date.UTC(2026, 10, 1, 12, 0, 0);

describe("usage collection, storage, and reporting scaling and disk-thrashing probes", () => {
  const tempDirs: string[] = [];
  const dbs: StateDb[] = [];
  const registries: DesktopBackendRegistry[] = [];
  let appStateInitialized = false;

  afterEach(async () => {
    for (const registry of registries.splice(0)) {
      await registry.close();
    }
    if (appStateInitialized) {
      disposeDesktopSettingsService();
      disposeAppState();
      appStateInitialized = false;
    }
    for (const db of dbs.splice(0)) {
      db.close();
    }
    for (const dir of tempDirs.splice(0)) {
      removeTempStateDbDir(dir);
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function openMeasuredStore(prefix: string) {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const fixture = createTempStateDb(prefix);
    tempDirs.push(fixture.tempDir);
    const stateDb = openFreshStateDb(fixture.dbPath);
    dbs.push(stateDb);
    const store = new SqliteOverlayStore(stateDb);
    return { fixture, stateDb, store };
  }

  function createWiredTokenMiserRegistry(prefix: string) {
    const fixture = createTempStateDb(prefix);
    tempDirs.push(fixture.tempDir);
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    vi.stubEnv("PWRAGENT_HOME", path.join(fixture.tempDir, "home"));
    const profile = initializeAppState();
    initializeDesktopConfigStore();
    initializeDesktopSettingsService();
    appStateInitialized = true;
    const registry = createDesktopBackendRegistry({
      overlayStore: profile.overlayStore,
      mcpConnectionService: null,
      resolveTokenMiserEnabled: () => true,
      runtimeInstanceId: "runtime-self",
    });
    registries.push(registry);
    const tokenMiserStore = (registry as unknown as { tokenMiserStore?: TokenMiserStore }).tokenMiserStore!;
    expect(tokenMiserStore).toBeDefined();
    return {
      fixture,
      overlayStore: profile.overlayStore,
      registry,
      stateDb: profile.stateDb,
      tokenMiserStore,
    };
  }

  it("Bug A1: batches Token Miser compaction stops into one SQLite commit without per-gate live pricing publishes", async () => {
    const { overlayStore, registry, tokenMiserStore } = createWiredTokenMiserRegistry("tm-compact-");
    const ledger = registryModules(registry).threadUsageLedger;
    const gateCount = 12;
    const createdAt = EPOCH;

    for (let i = 0; i < gateCount; i++) {
      await tokenMiserStore.store({
        threadId: "thread-compact",
        turnId: `turn-${i}`,
        toolUseId: `tool-${i}`,
        toolName: "exec_command",
        output: `large output ${i}`.repeat(400),
        replacementCharacters: 120,
        summary: { summary: "summary", usefulDetails: [] },
        now: createdAt + i,
      });
    }
    await ledger.flushPendingTokenMiserLedger({ backend: "codex", threadId: "thread-compact" });
    // Wait for any live publish triggered by initial store() calls to settle.
    await (ledger as unknown as { tokenMiserLivePublishChain: Promise<unknown> }).tokenMiserLivePublishChain;

    const pricingReads = vi.spyOn(overlayStore, "readTokenMiserGatePricingLines");
    const pricingEvents: string[] = [];
    registry.onEvent((event) => {
      if (
        event.notification.method === "thread/pricing/updated"
        || event.notification.method === "thread/subAgents/updated"
      ) {
        pricingEvents.push(event.notification.method);
      }
    });

    const runExclusiveSpy = vi.spyOn(
      (tokenMiserStore as unknown as { storage: { runExclusive: (fn: () => void) => void } }).storage,
      "runExclusive",
    );
    resetSqliteWriteMetrics();
    const { writes } = await measureSqliteWrites(async () => {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            item: { id: "compact-item-1", type: "ContextCompaction" },
            threadId: "thread-compact",
            turnId: "turn-compact",
          },
        } as unknown as AgentEvent["notification"],
      });
    });

    // All 12 gates stop in ONE exclusive SQLite transaction (not 12 separate commits).
    expect(runExclusiveSpy).toHaveBeenCalledTimes(1);
    const tmTable = writes.tables.find((entry) => entry.table === "token_miser_objects");
    expect(tmTable?.rowsChanged).toBe(gateCount);
    // Stopping replay tracking changes no gate card or usage line projection,
    // so it must not fan out G live pricing reads / 2G notifications.
    expect(pricingReads).not.toHaveBeenCalled();
    expect(pricingEvents).toEqual([]);
  });

  it("Bug A2: does not re-poison pendingTokenMiserInterceptions on flushThread after turn-end ledger flush", async () => {
    const { registry, tokenMiserStore } = createWiredTokenMiserRegistry("tm-flush-poison-");
    const ledger = registryModules(registry).threadUsageLedger;
    const entry = await tokenMiserStore.store({
      threadId: "thread-poison",
      turnId: "turn-1",
      toolUseId: "tool-1",
      toolName: "exec_command",
      output: "x".repeat(4_000),
      replacementCharacters: 100,
      summary: { summary: "summary", usefulDetails: [] },
      now: EPOCH,
    });

    // Simulate a parent model request updating replay counters in RAM.
    await tokenMiserStore.recordParentModelRequest({
      objectId: entry.objectId,
      cumulativeInputTokens: 10_000,
      requestEpoch: "1",
    });

    // Turn ends: flushPendingTokenMiserLedger persists and clears pending gates,
    // then tokenMiserStore.flushThread commits replayUpdates to SQLite ("flushed").
    await ledger.flushPendingTokenMiserLedger({ backend: "codex", threadId: "thread-poison" });
    await tokenMiserStore.flushThread("thread-poison");

    const pendingMap = (ledger as unknown as {
      pendingTokenMiserInterceptions: Map<string, unknown>;
    }).pendingTokenMiserInterceptions;
    expect(pendingMap.size).toBe(0);
  });

  it("Bug B1/B2: batches persistReplayUsageLines into one commit and skips no-op replay and superseding writes", async () => {
    const { store } = openMeasuredStore("replay-batch-");
    const registry = createDesktopBackendRegistry({
      codexClient: {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: () => () => {},
        onPendingRequest: () => () => {},
      } as never,
      overlayStore: store,
      runtimeInstanceId: "runtime-self",
    });
    registries.push(registry);
    const ledger = registryModules(registry).threadUsageLedger;

    const makeReplay = (count: number): AppServerThreadReplay => ({
      entries: Array.from({ length: count }, (_, i) => ({
        type: "activity",
        id: `usage-${i}`,
        kind: "usage",
        status: "completed",
        summary: "Token usage",
        details: [],
        createdAt: EPOCH + i * 1_000,
        usageLine: {
          usageLineId: `codex:thread-replay:turn-${i}:hydration-usage`,
          provider: "openai",
          backend: "codex",
          threadId: "thread-replay",
          turnId: `turn-${i}`,
          scope: "turn",
          source: "hydration",
          status: "finalized",
          model: "gpt-5.4",
          currency: "USD",
          priceStatus: "priced",
          pricingBasis: "provider-reported",
          createdAt: EPOCH + i * 1_000,
          inputTokens: 1_000 + i * 10,
          uncachedInputTokens: 800 + i * 10,
          cachedInputTokens: 200,
          outputTokens: 50,
          reasoningOutputTokens: 0,
          totalTokens: 1_050 + i * 10,
          uncachedInputCostMicros: 1_000,
          cachedInputCostMicros: 100,
          outputCostMicros: 200,
          totalCostMicros: 1_300,
        },
      })) as unknown as AppServerThreadReplay["entries"],
      messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: false },
    });

    // First open of a 24-turn thread: should batch into 1 SQLite commit, not 24.
    const replay = makeReplay(24);
    resetSqliteWriteMetrics();
    const first = await measureSqliteWrites(() => ledger.persistReplayUsageLines(replay));
    expect(first.writes.commits).toBe(1);

    // Repeated open of the exact same unchanged replay: zero rows changed,
    // zero WAL bytes, and zero write statements on thread_usage_lines.
    resetSqliteWriteMetrics();
    const second = await measureSqliteWrites(() => ledger.persistReplayUsageLines(replay));
    expect(second.writes.rowsChanged).toBe(0);
    expect(second.writes.walBytes).toBe(0);
    expect(second.writes.tables.find((entry) => entry.table === "thread_usage_lines")).toBeUndefined();

    // Hydration/backfill row superseding a live row: repeated hydration must not rewrite unchanged rows.
    const liveLine: ThreadUsageLineRecord = {
      usageLineId: "codex:thread-sup:turn-1:live-token-usage",
      provider: "openai",
      backend: "codex",
      threadId: "thread-sup",
      turnId: "turn-1",
      scope: "turn",
      source: "live",
      status: "pending",
      model: "gpt-5.4",
      currency: "USD",
      priceStatus: "priced",
      pricingBasis: "provider-reported",
      createdAt: EPOCH,
      inputTokens: 1_000,
      uncachedInputTokens: 800,
      cachedInputTokens: 200,
      outputTokens: 50,
      reasoningOutputTokens: 0,
      totalTokens: 1_050,
      uncachedInputCostMicros: 1_000,
      cachedInputCostMicros: 100,
      outputCostMicros: 200,
      totalCostMicros: 1_300,
    };
    const hydrationLine: ThreadUsageLineRecord = {
      ...liveLine,
      usageLineId: "codex:thread-sup:turn-1:hydration-usage",
      scope: "latest-request",
      source: "hydration",
      status: "finalized",
    };
    await store.upsertThreadUsageLines({ lines: [liveLine] });
    await store.upsertThreadUsageLines({ lines: [hydrationLine], fromReplay: true });

    resetSqliteWriteMetrics();
    const repeatHydration = await measureSqliteWrites(() =>
      store.upsertThreadUsageLines({ lines: [hydrationLine], fromReplay: true }),
    );
    expect(repeatHydration.writes.rowsChanged).toBe(0);
    expect(repeatHydration.writes.walBytes).toBe(0);
    expect(
      repeatHydration.writes.tables.find((entry) => entry.table === "thread_usage_lines"),
    ).toBeUndefined();
  });

  it("Bug C1: isolates tool invocation delta flushes per invocation and batches concurrent delta writes", async () => {
    const { store } = openMeasuredStore("tool-delta-");
    const registry = createDesktopBackendRegistry({
      codexClient: {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: () => () => {},
        onPendingRequest: () => () => {},
      } as never,
      overlayStore: store,
      runtimeInstanceId: "runtime-self",
    });
    registries.push(registry);
    const ledger = registryModules(registry).threadUsageLedger;

    // 1. Thread A streams deltas; Thread B starts an unrelated tool.
    // Thread B's lifecycle events must NOT prematurely flush Thread A's pending delta.
    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "item/commandExecution/outputDelta",
        params: {
          threadId: "thread-a",
          turnId: "turn-a",
          itemId: "cmd-a",
          delta: "chunk-1\n",
        },
      } as unknown as AgentEvent["notification"],
    });
    const pendingDeltas = (ledger as unknown as {
      pendingToolInvocationDeltas: Map<string, unknown>;
    }).pendingToolInvocationDeltas;
    expect(pendingDeltas.size).toBe(1);

    resetSqliteWriteMetrics();
    const unrelatedLifecycle = await measureSqliteWrites(async () => {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-b",
            turnId: "turn-b",
            item: { id: "cmd-b", type: "commandExecution", command: "ls", status: "inProgress" },
          },
        } as unknown as AgentEvent["notification"],
      });
    });
    expect(pendingDeltas.size).toBe(1);
    expect(unrelatedLifecycle.writes.commits).toBe(1);

    // 2. Completing cmd-a should absorb its pending delta into a SINGLE commit,
    // not flush delta (commit 1) + persist boundary (commit 2).
    resetSqliteWriteMetrics();
    const completion = await measureSqliteWrites(async () => {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-a",
            turnId: "turn-a",
            item: {
              id: "cmd-a",
              type: "commandExecution",
              command: "echo hi",
              status: "completed",
              exitCode: 0,
              aggregatedOutput: "",
            },
          },
        } as unknown as AgentEvent["notification"],
      });
    });
    expect(completion.writes.commits).toBe(1);
    const accountingA = await store.readThreadToolAccounting({ backend: "codex", threadId: "thread-a" });
    expect(accountingA.invocations[0]?.outputChars).toBe("chunk-1\n".length);

    // 3. K=8 concurrent streaming commands flushed together must take 1 SQLite commit, not 8.
    for (let i = 0; i < 8; i++) {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "item/commandExecution/outputDelta",
          params: {
            threadId: `thread-k-${i}`,
            turnId: `turn-k-${i}`,
            itemId: `cmd-k-${i}`,
            delta: `line-${i}\n`,
          },
        } as unknown as AgentEvent["notification"],
      });
    }
    resetSqliteWriteMetrics();
    const batchFlush = await measureSqliteWrites(() => ledger.flushStreamedToolInvocationDeltas());
    expect(batchFlush.writes.commits).toBe(1);
  });

  it("Bug D1: preserves rate_limit_snapshot when turn/completed flushes a buffered live usage line", async () => {
    const stateDb = openInMemoryStateDb();
    dbs.push(stateDb);
    const store = new SqliteOverlayStore(stateDb);
    const registry = createDesktopBackendRegistry({
      codexClient: {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: () => () => {},
        onPendingRequest: () => () => {},
        readAccount: async () => ({
          type: "chatgpt",
          accountId: "acct-1",
          email: "user@example.com",
          planType: "pro",
        }),
        readRateLimits: async () => [
          {
            name: "5-hour limit",
            limitId: "codex",
            windowKey: "primary",
            usedPercent: 42,
            windowMinutes: 300,
            resetAt: Date.now() + 3_600_000,
          },
        ],
      } as never,
      overlayStore: store,
      runtimeInstanceId: "runtime-self",
    });
    registries.push(registry);

    Object.assign(registry, {
      codexBackendSummary: { kind: "codex", label: "Codex", available: true, rateLimits: [] },
    });
    await (registry as unknown as { refreshCodexQuotas(): Promise<void> }).refreshCodexQuotas();

    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: { threadId: "thread-limit", turnId: "turn-1", turn: { id: "turn-1", status: "inProgress" } },
      } as unknown as AgentEvent["notification"],
    });
    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "thread-limit",
          turnId: "turn-1",
          tokenUsage: {
            last: { inputTokens: 1_000, cachedInputTokens: 100, outputTokens: 20, totalTokens: 1_020 },
            total: { inputTokens: 1_000, cachedInputTokens: 100, outputTokens: 20, totalTokens: 1_020 },
          },
        },
      } as unknown as AgentEvent["notification"],
    });
    await registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "turn/completed",
        params: { threadId: "thread-limit", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
      } as unknown as AgentEvent["notification"],
    });

    const row = stateDb.raw
      .prepare("SELECT completed_at, rate_limit_snapshot FROM thread_usage_turns WHERE turn_id = ?")
      .get("turn-1") as { completed_at: number | null; rate_limit_snapshot: string | null } | undefined;
    expect(row?.completed_at).not.toBeNull();
    expect(row?.rate_limit_snapshot).not.toBeNull();
    expect(JSON.parse(row!.rate_limit_snapshot!).limits[0]?.usedPercent).toBe(42);
  });

  it("Bug F1: boundPrecedingThreadUsageSync avoids O(U * T^2) rescanning across repeated live updates", async () => {
    const stateDb = openInMemoryStateDb();
    dbs.push(stateDb);
    const store = new SqliteOverlayStore(stateDb);

    let predecessorScans = 0;
    let boundaryInserts = 0;
    const origPrepare = stateDb.raw.prepare.bind(stateDb.raw);
    vi.spyOn(stateDb.raw, "prepare").mockImplementation((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes("FROM thread_usage_lines l") && sql.includes("thread_usage_boundaries")) {
        const origGet = stmt.get.bind(stmt);
        stmt.get = ((...args: unknown[]) => {
          predecessorScans += 1;
          return origGet(...args);
        }) as typeof stmt.get;
      }
      if (sql.includes("INSERT OR IGNORE INTO thread_usage_boundaries")) {
        const origRun = stmt.run.bind(stmt);
        stmt.run = ((...args: unknown[]) => {
          boundaryInserts += 1;
          return origRun(...args);
        }) as typeof stmt.run;
      }
      return stmt;
    });

    let cumulative = 0;
    const turns = 60;
    const updatesPerTurn = 4;
    for (let t = 0; t < turns; t++) {
      const turnStartCum = cumulative;
      for (let u = 1; u <= updatesPerTurn; u++) {
        const turnTokens = u * 100;
        cumulative = turnStartCum + turnTokens;
        await store.upsertThreadUsageLines({
          lines: [{
            usageLineId: `codex:thread-quad:turn-${t}:live-token-usage`,
            provider: "openai",
            backend: "codex",
            threadId: "thread-quad",
            turnId: `turn-${t}`,
            scope: "turn",
            source: "live",
            status: "pending",
            model: "gpt-5.4",
            currency: "USD",
            priceStatus: "priced",
            pricingBasis: "provider-reported",
            createdAt: EPOCH + t * 10_000,
            inputTokens: turnTokens,
            uncachedInputTokens: turnTokens,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: turnTokens,
            cumulativeTotalTokens: cumulative,
            uncachedInputCostMicros: turnTokens,
            cachedInputCostMicros: 0,
            outputCostMicros: 0,
            totalCostMicros: turnTokens,
          }],
        });
      }
    }

    expect(boundaryInserts).toBe(turns - 1);
    expect(predecessorScans).toBeLessThanOrEqual(turns);
  });

  it("Bug F2: readThreadSpendMicros does not loop repriceThreadUsageHistory on permanently unpriceable modeled rows", async () => {
    const stateDb = openInMemoryStateDb();
    dbs.push(stateDb);
    const store = new SqliteOverlayStore(stateDb);

    await store.upsertThreadUsageLines({
      lines: [{
        usageLineId: "codex:thread-unpriced:turn-1:live-token-usage",
        provider: "openai",
        backend: "codex",
        threadId: "thread-unpriced",
        turnId: "turn-1",
        scope: "turn",
        source: "live",
        status: "finalized",
        model: "custom-local-unpriceable-model",
        currency: "USD",
        priceStatus: "unpriced",
        createdAt: EPOCH,
        inputTokens: 1_000,
        uncachedInputTokens: 1_000,
        cachedInputTokens: 0,
        outputTokens: 50,
        reasoningOutputTokens: 0,
        totalTokens: 1_050,
        uncachedInputCostMicros: 0,
        cachedInputCostMicros: 0,
        outputCostMicros: 0,
        totalCostMicros: 0,
      }],
    });

    const repriceSpy = vi.spyOn(
      store as unknown as { repriceThreadUsageHistory: (...args: unknown[]) => unknown },
      "repriceThreadUsageHistory",
    );
    for (let i = 0; i < 5; i++) {
      await store.readThreadSpendMicros({
        backend: "codex",
        threadId: "thread-unpriced",
        localModelIds: [],
        liveLines: [],
      });
    }
    expect(repriceSpy).toHaveBeenCalledTimes(1);
  });

  it("Bug G1: readUsageActivity cache survives unrelated SQLite writes and alternating query windows", async () => {
    const stateDb = openInMemoryStateDb();
    dbs.push(stateDb);
    const store = new SqliteOverlayStore(stateDb);

    const materializeSpy = vi.spyOn(
      store as unknown as { materializeUsageActivity: (...args: unknown[]) => unknown },
      "materializeUsageActivity",
    );
    const windowA = { from: EPOCH - 86_400_000, to: EPOCH };
    const windowB = { from: EPOCH - 8 * 86_400_000, to: EPOCH };

    await store.readUsageActivity(windowA);
    expect(materializeSpy).toHaveBeenCalledTimes(1);

    await store.upsertThreadToolInvocation({
      invocation: {
        invocationId: "inv-unrelated",
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "item-1",
        toolName: "exec_command",
        category: "shell",
        status: "completed",
        observedAt: EPOCH,
        updatedAt: EPOCH,
        outputChars: 10,
        outputLines: 1,
        estimatedOutputTokens: 3,
        warningLines: 0,
        errorLines: 0,
        infoLines: 0,
        debugLines: 0,
        outputTruncated: false,
        outputState: "available",
        source: "live",
        noisy: false,
      },
    });
    await store.readUsageActivity(windowA);
    expect(materializeSpy).toHaveBeenCalledTimes(1);

    await store.readUsageActivity(windowB);
    expect(materializeSpy).toHaveBeenCalledTimes(2);
    await store.readUsageActivity(windowA);
    await store.readUsageActivity(windowB);
    expect(materializeSpy).toHaveBeenCalledTimes(2);
  });

  it("Bug G2: analyzeThreadToolHistory and analyzeUsageActivity skip unused pricing and tool accounting reads", async () => {
    const stateDb = openInMemoryStateDb();
    dbs.push(stateDb);
    const store = new SqliteOverlayStore(stateDb);

    let pageCalls = 0;
    const registry = createDesktopBackendRegistry({
      codexClient: {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        readThread: async (req: { before?: string }) => {
          pageCalls += 1;
          const pageIndex = req.before === "cursor-1" ? 2 : req.before === "cursor-2" ? 3 : 1;
          return {
            entries: [{
              type: "message",
              id: `msg-${pageCalls}`,
              role: "assistant",
              text: `Response page ${pageIndex}`,
              turn: { id: `turn-${pageIndex}`, status: "completed" },
            }],
            messages: [],
            pagination: {
              supportsPagination: true,
              hasPreviousPage: pageIndex < 3,
              ...(pageIndex < 3 ? { previousCursor: `cursor-${pageIndex}` } : {}),
            },
          };
        },
        generateStructuredObject: async () => ({
          status: "ok",
          model: "gpt-5.4-mini",
          object: { analysis: "Concise usage analysis." },
        }),
        onNotification: () => () => {},
        onPendingRequest: () => () => {},
      } as never,
      overlayStore: store,
      runtimeInstanceId: "runtime-self",
    });
    registries.push(registry);

    const pricingSpy = vi.spyOn(store, "readThreadPricing");
    const toolAccountingSpy = vi.spyOn(store, "readThreadToolAccounting");

    await registry.analyzeThreadToolHistory({ backend: "codex", threadId: "thread-hist" });
    // 3 pages read, zero pricing reads during paging, and tool accounting is
    // only read after persisting the analysis (readback + emit), never per page.
    expect(pageCalls).toBe(3);
    expect(pricingSpy).not.toHaveBeenCalled();
    expect(toolAccountingSpy).toHaveBeenCalledTimes(2);

    pricingSpy.mockClear();
    toolAccountingSpy.mockClear();
    await registry.analyzeUsageActivity({
      backend: "codex",
      threadId: "thread-hist",
      turnId: "turn-2",
      model: "gpt-5.4-mini",
      entryLimit: 20,
      characterLimit: 4_000,
    });

    expect(pricingSpy).not.toHaveBeenCalled();
    expect(toolAccountingSpy).not.toHaveBeenCalled();
  });

  it("Review #1: multi-line Codex batch bounds predecessors inserted earlier in the same batch", async () => {
    const stateDb = openInMemoryStateDb();
    dbs.push(stateDb);
    const store = new SqliteOverlayStore(stateDb);

    const makeCodexTurn = (turnId: string, createdAt: number, totalTokens: number, cumulativeTotalTokens: number): ThreadUsageLineRecord => ({
      usageLineId: `codex:thread-batch-bound:${turnId}:live-token-usage`,
      provider: "openai",
      backend: "codex",
      threadId: "thread-batch-bound",
      turnId,
      scope: "turn",
      source: "live",
      status: "pending",
      model: "gpt-5.4",
      currency: "USD",
      priceStatus: "priced",
      pricingBasis: "provider-reported",
      createdAt,
      inputTokens: totalTokens,
      uncachedInputTokens: totalTokens,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens,
      cumulativeTotalTokens,
      uncachedInputCostMicros: totalTokens,
      cachedInputCostMicros: 0,
      outputCostMicros: 0,
      totalCostMicros: totalTokens,
    });

    await store.upsertThreadUsageLines({
      lines: [
        makeCodexTurn("turn-1", EPOCH, 100, 100),
        makeCodexTurn("turn-2", EPOCH + 1_000, 150, 250),
      ],
    });

    const boundaries = stateDb.raw
      .prepare("SELECT turn_id, cumulative_total_tokens FROM thread_usage_boundaries WHERE thread_id = ?")
      .all("thread-batch-bound") as Array<{ turn_id: string; cumulative_total_tokens: number }>;
    expect(boundaries).toEqual([{ turn_id: "turn-1", cumulative_total_tokens: 100 }]);
  });

  it("Review #3: rolled-back upsert transaction does not poison codexUsageBoundaryMemo", async () => {
    const stateDb = openInMemoryStateDb();
    dbs.push(stateDb);
    const store = new SqliteOverlayStore(stateDb);

    const turn1: ThreadUsageLineRecord = {
      usageLineId: "codex:thread-rollback:turn-1:live-token-usage",
      provider: "openai",
      backend: "codex",
      threadId: "thread-rollback",
      turnId: "turn-1",
      scope: "turn",
      source: "live",
      status: "pending",
      model: "gpt-5.4",
      currency: "USD",
      priceStatus: "priced",
      pricingBasis: "provider-reported",
      createdAt: EPOCH,
      inputTokens: 100,
      uncachedInputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 100,
      cumulativeTotalTokens: 100,
      uncachedInputCostMicros: 100,
      cachedInputCostMicros: 0,
      outputCostMicros: 0,
      totalCostMicros: 100,
    };
    const turn2: ThreadUsageLineRecord = {
      ...turn1,
      usageLineId: "codex:thread-rollback:turn-2:live-token-usage",
      turnId: "turn-2",
      createdAt: EPOCH + 1_000,
      inputTokens: 150,
      uncachedInputTokens: 150,
      totalTokens: 150,
      cumulativeTotalTokens: 250,
      uncachedInputCostMicros: 150,
      totalCostMicros: 150,
    };
    await store.upsertThreadUsageLines({ lines: [turn1] });

    // Force the transaction inserting turn-2 to abort AFTER boundPrecedingThreadUsageSync runs
    // and BEFORE any table tracked by sqliteUsageLedgerVersions is modified.
    stateDb.raw.exec(`
      CREATE TEMP TRIGGER fail_turn2_insert
      BEFORE INSERT ON thread_usage_turns
      WHEN NEW.turn_id = 'turn-2'
      BEGIN
        SELECT RAISE(ABORT, 'simulated rollback');
      END;
    `);
    await expect(store.upsertThreadUsageLines({ lines: [turn2] })).rejects.toThrow("simulated rollback");
    stateDb.raw.exec("DROP TRIGGER fail_turn2_insert;");

    const afterRollback = stateDb.raw
      .prepare("SELECT turn_id FROM thread_usage_boundaries WHERE thread_id = ?")
      .all("thread-rollback");
    expect(afterRollback).toEqual([]);

    // Retrying turn-2 must still create turn-1's boundary (not hit a stale pre-commit memo).
    await store.upsertThreadUsageLines({ lines: [turn2] });
    const afterRetry = stateDb.raw
      .prepare("SELECT turn_id, cumulative_total_tokens FROM thread_usage_boundaries WHERE thread_id = ?")
      .all("thread-rollback") as Array<{ turn_id: string; cumulative_total_tokens: number }>;
    expect(afterRetry).toEqual([{ turn_id: "turn-1", cumulative_total_tokens: 100 }]);
  });

  it("Review #4: item/completed waits for an in-flight alert-boundary write for the same invocation", async () => {
    const stateDb = openInMemoryStateDb();
    dbs.push(stateDb);
    const store = new SqliteOverlayStore(stateDb);
    const registry = createDesktopBackendRegistry({
      codexClient: {
        close: async () => {},
        getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [],
        onNotification: () => () => {},
        onPendingRequest: () => () => {},
      } as never,
      overlayStore: store,
      runtimeInstanceId: "runtime-self",
      resolveToolOutputAlertPolicy: () => ({
        outputCapHitsEnabled: true,
        repeatedLargeOutputsEnabled: true,
        repeatedLargeOutputMinimumCalls: 1,
        repeatedLargeOutputMinimumPercent: 10,
        repeatedQueuedChecksEnabled: true,
      }),
    });
    registries.push(registry);

    const origPersist = store.persistThreadToolInvocationBoundary.bind(store);
    const callOrder: string[] = [];
    let releaseAlertBoundary!: () => void;
    let alertBoundaryStarted!: () => void;
    const alertBoundaryStartedPromise = new Promise<void>((resolve) => {
      alertBoundaryStarted = resolve;
    });
    vi.spyOn(store, "persistThreadToolInvocationBoundary").mockImplementation(async (params) => {
      const label = params.invocation.status;
      callOrder.push(`start:${label}`);
      if (label === "in_progress") {
        alertBoundaryStarted();
        await new Promise<void>((resolve) => {
          releaseAlertBoundary = resolve;
        });
      }
      const result = await origPersist(params);
      callOrder.push(`end:${label}`);
      return result;
    });

    // Cross the large-output alert threshold so persistStreamedToolInvocationAlertBoundary runs.
    const alertEmit = registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "item/commandExecution/outputDelta",
        params: {
          threadId: "thread-alert-order",
          turnId: "turn-1",
          itemId: "cmd-alert",
          delta: "x".repeat(40_000),
        },
      } as unknown as AgentEvent["notification"],
    });
    await alertBoundaryStartedPromise;

    // While the alert boundary write is still in flight, emit item/completed for the same invocation.
    const completedEmit = registry.publishLocalEvent({
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-alert-order",
          turnId: "turn-1",
          item: {
            id: "cmd-alert",
            type: "commandExecution",
            command: "cat big.log",
            status: "completed",
            exitCode: 0,
            aggregatedOutput: "",
          },
        },
      } as unknown as AgentEvent["notification"],
    });

    try {
      // Yield a macrotask so an unguarded item/completed would overtake the in-flight alert boundary.
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(callOrder).toEqual(["start:in_progress"]);
    } finally {
      releaseAlertBoundary?.();
    }
    await Promise.all([alertEmit, completedEmit]);

    expect(callOrder).toEqual([
      "start:in_progress",
      "end:in_progress",
      "start:completed",
      "end:completed",
    ]);
    const accounting = await store.readThreadToolAccounting({
      backend: "codex",
      threadId: "thread-alert-order",
    });
    expect(accounting.invocations[0]?.status).toBe("completed");
  });

  it("gates logUnpricedThreadUsageLine after live-usage coalescing so pre-flush bursts log once", async () => {
    const { registry } = createWiredTokenMiserRegistry("unpriced-log-gate-");
    const ledger = registryModules(registry).threadUsageLedger;
    logger.warn.mockClear();

    // Emit 12 rapid unpriced live usage events for the same turn before flush.
    for (let i = 1; i <= 12; i += 1) {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-unpriced-burst",
            turnId: "turn-unpriced-1",
            model: "unknown-private-model-xyz",
            tokenUsage: {
              last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
              total: { inputTokens: i * 100, outputTokens: i * 20, totalTokens: i * 120 },
            },
          },
        } as unknown as AgentEvent["notification"],
      });
    }

    const unpricedWarns = () =>
      logger.warn.mock.calls.filter(([msg]) => msg === "thread usage line persisted without list price");
    // Nothing logged while observations are still coalescing in memory.
    expect(unpricedWarns()).toHaveLength(0);

    await ledger.flushLiveThreadUsageLines();
    // Exactly one warning for the coalesced persisted row (not 12).
    expect(unpricedWarns()).toHaveLength(1);
  });

  it("avoids deferred-to-write SQLITE_BUSY_SNAPSHOT on cold readThreadPricingPage lazy-reprice paths", async () => {
    const { fixture, stateDb, store } = openMeasuredStore("cold-pricing-page-reprice-");
    const otherDb = openFreshStateDb(fixture.dbPath);
    dbs.push(otherDb);

    const threadId = "thread-cold-reprice";
    const usageLineId = "codex:thread-cold-reprice:turn-1:live-token-usage";
    await store.upsertThreadUsageLine({
      line: {
        backend: "codex",
        cacheWriteInputCostMicros: 0,
        cacheWriteInputTokens: 0,
        cachedInputCostMicros: 0,
        cachedInputTokens: 0,
        createdAt: EPOCH,
        currency: "USD",
        inputTokens: 10_000,
        model: "unknown-legacy-model",
        outputCostMicros: 0,
        outputTokens: 500,
        priceStatus: "unpriced",
        priceUnavailableReason: "missing-rate",
        provider: "openai",
        reasoningOutputTokens: 0,
        scope: "turn",
        settingsConfidence: "fallback",
        settingsSource: "thread-overlay",
        source: "live",
        sourceItemId: "thread-token-usage",
        status: "pending",
        threadId,
        totalCostMicros: 0,
        totalTokens: 10_500,
        turnId: "turn-1",
        turnUsageAttributed: true,
        uncachedInputCostMicros: 0,
        uncachedInputTokens: 10_000,
        usageLineId,
      },
    });
    // Simulate a catalog update making an already-persisted unpriced row repairable.
    stateDb.raw.prepare("UPDATE thread_usage_lines SET model = 'gpt-5.5' WHERE usage_line_id = ?").run(usageLineId);
    expect((stateDb.raw.prepare("SELECT price_status FROM thread_usage_lines WHERE usage_line_id = ?").get(usageLineId) as { price_status: string }).price_status).toBe("unpriced");

    // Spy on persistThreadUsagePricingRepairsSync to assert it never runs inside an outer read transaction.
    const origPersistRepairs = (store as unknown as {
      persistThreadUsagePricingRepairsSync: (...args: unknown[]) => void;
    }).persistThreadUsagePricingRepairsSync.bind(store);
    const inTransactionAtRepair: boolean[] = [];
    vi.spyOn(store as unknown as {
      persistThreadUsagePricingRepairsSync: (...args: unknown[]) => void;
    }, "persistThreadUsagePricingRepairsSync").mockImplementation((...args: unknown[]) => {
      inTransactionAtRepair.push(stateDb.raw.inTransaction);
      return origPersistRepairs(...args);
    });

    // Simulate a concurrent writer committing on another connection during the snapshot read.
    const origAttach = (store as unknown as {
      attachUsageTurnMetadataSync: (...args: unknown[]) => void;
    }).attachUsageTurnMetadataSync.bind(store);
    let committedPeerWriteDuringRead = false;
    vi.spyOn(store as unknown as {
      attachUsageTurnMetadataSync: (...args: unknown[]) => void;
    }, "attachUsageTurnMetadataSync").mockImplementation((...args: unknown[]) => {
      if (stateDb.raw.inTransaction && !committedPeerWriteDuringRead) {
        committedPeerWriteDuringRead = true;
        otherDb.raw.prepare("UPDATE thread_usage_lines SET updated_at = updated_at + 1 WHERE usage_line_id = ?").run(usageLineId);
      }
      return origAttach(...args);
    });

    // Cold readThreadPricingPage must reprice outside the deferred read transaction, avoiding SQLITE_BUSY_SNAPSHOT.
    const page = await store.readThreadPricingPage({
      backend: "codex",
      threadId,
      offset: 0,
      limit: 20,
    });
    expect(page).toBeDefined();
    expect(page!.lines.find((line) => line.usageLineId === usageLineId)?.priceStatus).toBe("priced");
    expect(inTransactionAtRepair).toEqual([false]);

    // Also verify the concurrent-insert race: another connection inserts a new unpriced repairable row
    // right between pre-transaction reprice and the read transaction, then commits another write during the read.
    const racedLineId = "codex:thread-cold-reprice:turn-2:live-token-usage";
    const racedStore = new SqliteOverlayStore(otherDb);
    const origReprice = (store as unknown as {
      repriceThreadUsageHistory: (...args: unknown[]) => Promise<void> | void;
    }).repriceThreadUsageHistory.bind(store);
    let injectedRaceRow = false;
    vi.spyOn(store as unknown as {
      firstUnpricedBatchHasModel: (...args: unknown[]) => boolean;
    }, "firstUnpricedBatchHasModel").mockImplementationOnce(() => false);
    committedPeerWriteDuringRead = false;
    // Evict openPricingPages so the next read is cold again and enters readStoredThreadPricing.
    const openPages = (store as unknown as { openPricingPages: Map<string, { stop: () => void }> }).openPricingPages;
    for (const entry of openPages.values()) entry.stop();
    openPages.clear();
    // Insert the new unpriced repairable row via the peer connection.
    await racedStore.upsertThreadUsageLine({
      line: {
        backend: "codex",
        cacheWriteInputCostMicros: 0,
        cacheWriteInputTokens: 0,
        cachedInputCostMicros: 0,
        cachedInputTokens: 0,
        createdAt: EPOCH + 10_000,
        currency: "USD",
        inputTokens: 5_000,
        model: "unknown-legacy-model",
        outputCostMicros: 0,
        outputTokens: 250,
        priceStatus: "unpriced",
        priceUnavailableReason: "missing-rate",
        provider: "openai",
        reasoningOutputTokens: 0,
        scope: "turn",
        settingsConfidence: "fallback",
        settingsSource: "thread-overlay",
        source: "live",
        sourceItemId: "thread-token-usage",
        status: "pending",
        threadId,
        totalCostMicros: 0,
        totalTokens: 5_250,
        turnId: "turn-2",
        turnUsageAttributed: true,
        uncachedInputCostMicros: 0,
        uncachedInputTokens: 5_000,
        usageLineId: racedLineId,
      },
    });
    otherDb.raw.prepare("UPDATE thread_usage_lines SET model = 'gpt-5.5' WHERE usage_line_id = ?").run(racedLineId);
    expect((otherDb.raw.prepare("SELECT price_status FROM thread_usage_lines WHERE usage_line_id = ?").get(racedLineId) as { price_status: string }).price_status).toBe("unpriced");
    vi.spyOn(store as unknown as {
      repriceThreadUsageHistory: (...args: unknown[]) => Promise<void> | void;
    }, "repriceThreadUsageHistory").mockImplementation((...args: unknown[]) => {
      injectedRaceRow = true;
      return origReprice(...args);
    });

    const racedPage = await store.readThreadPricingPage({
      backend: "codex",
      threadId,
      offset: 0,
      limit: 20,
    });
    expect(injectedRaceRow).toBe(true);
    expect(racedPage?.lines.find((line) => line.usageLineId === racedLineId)?.priceStatus).toBe("priced");
    expect(inTransactionAtRepair.every((inTx) => inTx === false)).toBe(true);
  });
});
