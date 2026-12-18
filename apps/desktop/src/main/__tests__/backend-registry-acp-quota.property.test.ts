import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import { AcpAgentClient } from "../acp/acp-client";
import { AcpQuotaHolds, acpQuotaDelayMs } from "../acp/acp-quota-holds";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { usageAccountKey } from "../usage-account-identity";
import { ScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
import { createAcpQuotaHoldStorage } from "../storage/desktop-runtime-storage";
import { RestartContinuationStore } from "../state/restart-continuation-store";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";

describe("ACP account quota holds", () => {
  it.each([
    { name: "marks queues once for overlapping quota responses", backend: "acp:gemini" as const, verifySignIn: false },
    { name: "ignores a late quota response from before a verified sign-in", backend: "acp:antigravity" as const, verifySignIn: true },
  ])("$name", async ({ backend, verifySignIn }) => {
    const transport = new FakeAcpAgentTransport();
    const nativePrompts = new Map<unknown, PromiseWithResolvers<unknown>>();
    const failures = new Map<string, PromiseWithResolvers<void>>();
    let sessionCount = 0;
    const request = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
      if (method === "session/new") return { sessionId: `overlap-${++sessionCount}` };
      if (method !== "session/prompt") return await request(method, params, timeout);
      const prompt = Promise.withResolvers<unknown>();
      nativePrompts.set(params?.sessionId, prompt);
      return await prompt.promise;
    });
    const quotaPasses = vi.spyOn(ThreadTurnQueue.prototype, "holdBackendForQuota");
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: createAcpAgentStoreMock([{ ...createKimiAgentRecord(backend), registryId: backend.slice(4) }]),
      acpSessionStore: createAcpSessionStoreMock([]),
      threadTitleGenerationService: null,
      createAcpTransport: () => transport,
    });
    registry.onEvent(({ notification }) => {
      if (notification.method === "turn/failed") failures.get(notification.params.threadId)?.resolve();
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const waits = 2;
      const reports = 2;
      const waiting: string[] = [];
      const input: AppServerTurnInputItem[] = [{ type: "text", text: "Run the task" }];
      for (let index = 0; index < waits + reports; index++) {
        const { threadId } = await registry.startThread({ backend, cwd: "/repo", executionMode: "default" });
        await registry.startTurn({ backend, threadId, input });
        if (index < waits) {
          await registry.submitTurn({ backend, threadId, input, queueEntryId: `waiting-${index}` });
          waiting.push(threadId);
        } else {
          failures.set(threadId, Promise.withResolvers<void>());
        }
      }
      let offset = waits;
      for (const failure of failures.values()) {
        vi.setSystemTime(Date.now() + 1);
        nativePrompts.get(`overlap-${++offset}`)!.reject(new Error("json-rpc error (429): Rate limit exceeded."));
        await failure.promise;
        if (verifySignIn && offset === waits + 1) registry.confirmAntigravitySignIn();
      }
      const lastExpiry = (await registry.listBackends({ includeUnavailable: true })).backends
        .find(({ kind }) => kind === backend)?.quotaHeldUntil;
      expect(lastExpiry).toBe(verifySignIn ? undefined : Date.now() + 60_000);
      for (const threadId of waiting) {
        expect(registry.getQueuedTurnsForThread({ backend, threadId })).toMatchObject([{ manualReleaseRequired: true }]);
      }
      expect(quotaPasses).toHaveBeenCalledTimes(1);
    } finally {
      for (const prompt of nativePrompts.values()) prompt.resolve({ stopReason: "cancelled" });
      vi.useRealTimers();
      await registry.close();
      quotaPasses.mockRestore();
    }
  });

  it("restores the cooldown and retries a held scheduled action after quiet restart", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("acp-quota-restart-");
    const db = StateDb.open(temp.dbPath);
    const quotaHoldStorage = createAcpQuotaHoldStorage(db);
    const actions = new ScheduledThreadActionStore(db);
    const restartStore = new RestartContinuationStore(db.raw, { processId: 4_242, processAlive: () => false });
    const backend = "acp:gemini" as const;
    const sessions = createAcpSessionStoreMock([]);
    const agent = createAcpAgentStoreMock([{ ...createKimiAgentRecord(backend), registryId: "gemini" }]);
    const nativePrompts = new Map<unknown, PromiseWithResolvers<unknown>>();
    const sentAfterRestart: unknown[] = [];
    const transport = (restarted: boolean) => {
      const agentTransport = new FakeAcpAgentTransport({
        initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      });
      const request = agentTransport.request.bind(agentTransport);
      let sessionCount = 0;
      vi.spyOn(agentTransport, "request").mockImplementation(async (method, params, timeout) => {
        if (method === "session/new") return { sessionId: `session-${++sessionCount}` };
        if (method !== "session/prompt") return await request(method, params, timeout);
        if (restarted) {
          sentAfterRestart.push(params?.sessionId);
          return { stopReason: "cancelled" };
        }
        const prompt = Promise.withResolvers<unknown>();
        nativePrompts.set(params?.sessionId, prompt);
        return await prompt.promise;
      });
      return agentTransport;
    };
    const launch = (id: string, restarted: boolean) => {
      const registry = createDesktopBackendRegistry({
        codexClient: new MockBackendClient({ threads: [] }), overlayStore: createOverlayStoreMock(),
        acpAgentStore: agent, acpSessionStore: sessions, createAcpTransport: () => transport(restarted),
        threadTitleGenerationService: null, runtimeInstanceId: id, acpQuotaHoldStorage: quotaHoldStorage,
        restartContinuationStore: restartStore, resolveLiveProfileRuntimeInstanceIds: () => [],
        restartDispatchPlan: { jitterMs: 0 },
      });
      const scheduler = new ScheduledThreadActionService({
        registry, store: actions, ownerId: id, isOwnerAlive: () => false,
        setTimer: () => ({}) as ReturnType<typeof setTimeout>, clearTimer: () => undefined,
      });
      scheduler.start();
      return { registry, scheduler };
    };
    const old = launch("quota-old", false);
    let current: ReturnType<typeof launch> | undefined;
    try {
      const limited = await old.registry.startThread({ backend, cwd: "/repo", executionMode: "default" });
      const running = await old.registry.startThread({ backend, cwd: "/repo", executionMode: "default" });
      const input: AppServerTurnInputItem[] = [{ type: "text", text: "Continue the task" }];
      await old.registry.startTurn({ backend, threadId: limited.threadId, input });
      await old.registry.startTurn({ backend, threadId: running.threadId, input });
      const held = Promise.withResolvers<void>();
      let followUpId: string | undefined;
      old.registry.onEvent(({ notification }) => {
        if (notification.method === "thread/scheduledAction/updated"
          && followUpId && actions.get(followUpId)?.status === "held") held.resolve();
      });
      const followUp = await old.scheduler.createAgentFollowUp({
        backend, threadId: limited.threadId, scheduledFor: Date.now() + 60_000, prompt: "Wake up",
      });
      followUpId = followUp.id;
      await vi.advanceTimersByTimeAsync(60_000);
      await old.scheduler.evaluateDueActions();
      expect(actions.get(followUp.id)?.status).toBe("queued");
      const deadline = Date.now() + 60_000;
      const { writes } = await measureSqliteWrites(async () => {
        nativePrompts.get("session-1")!.reject(new Error("json-rpc error (429): Rate limit exceeded."));
        await held.promise;
      });
      expectSqliteWriteBudget({
        scenario: "acp-quota-deadline-and-scheduled-hold",
        note: "One quota response persists its deadline and holds one queued action. At 10 reports/day this path adds about 0.29 MB/day of WAL. Setup excluded.",
        writes,
      });
      const targets = old.registry.beginQuietRestart();
      expect(targets).toContainEqual(expect.objectContaining({ backend, threadId: running.threadId }));
      old.registry.saveRestartContinuations(targets, Date.now(), true);
      // A previous build could also save a competing paused copy of the
      // scheduled hold. The restarted owner must leave it to the scheduler.
      restartStore.saveAll("quota-old", [{
        id: actions.get(followUp.id)!.queueEntryId!, backend, threadId: limited.threadId,
        kind: "queued", input, createdAt: Date.now(), queued: { origin: "scheduled", paused: true },
      }]);
      old.scheduler.dispose();
      for (const prompt of nativePrompts.values()) prompt.resolve({ stopReason: "cancelled" });
      await old.registry.close();

      current = launch("quota-new", true);
      const summary = (await current.registry.listBackends({ includeUnavailable: true })).backends.find(({ kind }) => kind === backend);
      expect(summary?.quotaHeldUntil).toBe(deadline);
      expect(current.registry.getQueuedTurnsForThread({ backend, threadId: limited.threadId })).toEqual([]);
      current.registry.beginRestartContinuationDispatch();
      await vi.advanceTimersByTimeAsync(1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sentAfterRestart).toEqual([]);
      expect(current.registry.getQueuedTurnsForThread({ backend, threadId: running.threadId }))
        .toMatchObject([{ manualReleaseRequired: true }]);
      await vi.advanceTimersByTimeAsync(deadline - Date.now());
      expect(sentAfterRestart).toEqual([]);
      expect((await current.scheduler.sendNow({ id: followUp.id })).action.status).toBe("started");
      expect(sentAfterRestart).toEqual(["session-1"]);
    } finally {
      old.scheduler.dispose();
      current?.scheduler.dispose();
      for (const prompt of nativePrompts.values()) prompt.resolve({ stopReason: "cancelled" });
      vi.useRealTimers();
      await current?.registry.close();
      await old.registry.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("persists a verified Antigravity sign-in without letting an older owner reapply its hold", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("acp-quota-sign-in-");
    const db = StateDb.open(temp.dbPath);
    const storage = createAcpQuotaHoldStorage(db);
    const previous = new AcpQuotaHolds(() => undefined, storage);
    const current = new AcpQuotaHolds(() => undefined, storage);
    const reopened = new AcpQuotaHolds(() => undefined, storage);
    try {
      const backend = "acp:antigravity";
      const previousSignIn = previous.signIn(backend);
      previous.record(backend, undefined, 60_000, previousSignIn);
      const gemini = previous.record("acp:gemini", undefined, 600_000);
      current.restore();
      const { writes } = await measureSqliteWrites(() => current.confirmAntigravitySignIn());
      expectSqliteWriteBudget({
        scenario: "acp-quota-sign-in-generation",
        note: "One verified Antigravity sign-in persists the new generation and removes its previous deadlines. Setup excluded.",
        writes,
      });
      expect(previous.record(backend, undefined, 120_000, previousSignIn)).toBeUndefined();
      reopened.restore();
      expect(reopened.until(backend, undefined)).toBeUndefined();
      expect(reopened.until("acp:gemini", undefined)).toBe(gemini);
    } finally {
      previous.close();
      current.close();
      reopened.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["gemini-4-neon", "claude-sonnet-5-5"],
    ["claude-opus-5-5", "gemini-4-hydrogen"],
  ])("a 429 for %s admits a turn on %s through the registry and ACP transport", async (limited, available) => {
    const backend = "acp:antigravity";
    const input: AppServerTurnInputItem[] = [{ type: "text", text: "Run the task" }];
    const transport = new FakeAcpAgentTransport();
    const request = transport.request.bind(transport);
    const prompts: unknown[] = [];
    let sessionCount = 0;
    const selected = new Map<unknown, string>();
    const menu = (model: string) => ({ configOptions: [{
      id: "model", name: "Model", category: "model", type: "select", currentValue: model,
      options: [limited, available].map(value => ({ value, name: value })),
    }] });
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
      if (method === "session/new") {
        const sessionId = `pool-${++sessionCount}`;
        selected.set(sessionId, limited);
        return { sessionId, ...menu(limited) };
      }
      if (method === "session/set_config_option" && params?.configId === "model") {
        selected.set(params.sessionId, String(params.value));
        return menu(String(params.value));
      }
      if (method === "session/load") return menu(selected.get(params?.sessionId)!);
      if (method === "session/prompt") {
        prompts.push(params?.sessionId);
        if (params?.sessionId === "pool-1") throw new Error("json-rpc error (429): Rate limit exceeded.");
        return { stopReason: "cancelled" };
      }
      return await request(method, params, timeout);
    });
    const sessions = createAcpSessionStoreMock([]);
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }), overlayStore: createOverlayStoreMock(),
      acpAgentStore: createAcpAgentStoreMock([{ ...createKimiAgentRecord(backend, {
        schemaVersion: 1, status: "discovered",
        models: { currentModelId: limited, availableModels: [limited, available].map(id => ({ id })) },
      }), registryId: "antigravity" }]),
      acpSessionStore: sessions, createAcpTransport: () => transport,
      threadTitleGenerationService: null,
    });
    const failed = Promise.withResolvers<void>();
    registry.onEvent(({ notification }) => { if (notification.method === "turn/failed") failed.resolve(); });
    try {
      const start = (model: string) => registry.startThread({ backend, model, cwd: "/repo", executionMode: "default" });
      const first = await start(limited);
      const second = await start(available);
      await registry.submitTurn({ backend, threadId: first.threadId, input });
      await failed.promise;
      expect([first, second].map(thread => sessions.getSession(backend, thread.threadId)?.acpRuntime?.currentModelId)).toEqual([limited, available]);
      expect(await registry.submitTurn({ backend, threadId: first.threadId, input })).toMatchObject({ status: "queued" });
      expect(await registry.submitTurn({ backend, threadId: second.threadId, input })).toMatchObject({ status: "started" });
      expect(prompts).toEqual(["pool-1", "pool-2"]);
      const ref = { backend, threadId: second.threadId } as const;
      expect(await registry.submitTurn({ ...ref, input, model: limited })).toMatchObject({ status: "queued" });
      const queued = registry.getQueuedTurnsForThread(ref);
      expect(queued).toMatchObject([{ model: limited, manualReleaseRequired: true }]);
      expect(Object.values(registry.getQueuedTurnsSnapshot())).toContainEqual(queued);
    } finally {
      await registry.close();
    }
  });

  it("atomically clears recovered pools and preserves a sibling extension across restart", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("acp-quota-clear-");
    const db = StateDb.open(temp.dbPath);
    const storage = createAcpQuotaHoldStorage(db);
    const changed = vi.fn();
    const holds = new AcpQuotaHolds(changed, storage);
    const siblingDb = StateDb.open(temp.dbPath);
    const sibling = new AcpQuotaHolds(() => {}, createAcpQuotaHoldStorage(siblingDb));
    const reopened = new AcpQuotaHolds(() => {}, storage);
    const backend = "acp:antigravity";
    try {
      holds.record(backend, undefined, 60_000, undefined, "gemini");
      holds.record(backend, undefined, 120_000, undefined, "claude-gpt");
      const beforeRead = holds.snapshot(backend, undefined);
      const extended = sibling.record(backend, undefined, 180_000, undefined, "claude-gpt");
      holds.clear(backend, undefined, beforeRead);
      expect(holds.until(backend, undefined, "gemini")).toBeUndefined();
      expect(holds.until(backend, undefined, "claude-gpt")).toBe(extended);
      holds.record(backend, undefined, 60_000, undefined, "gemini");
      const next = holds.snapshot(backend, undefined);
      changed.mockClear();
      const { writes } = await measureSqliteWrites(() => {
        holds.clear(backend, undefined, next);
        holds.clear(backend, undefined, next);
      });
      expectSqliteWriteBudget({
        scenario: "antigravity-quota-reset",
        note: "One commit clears two recovered pools. A repeated clear writes nothing.",
        writes,
      });
      expect(changed).toHaveBeenCalledExactlyOnceWith({ backend, account: undefined, entered: false });
      expect(sibling.until(backend, undefined, "claude-gpt")).toBeUndefined();
      reopened.restore();
      expect(reopened.until(backend, undefined)).toBeUndefined();
    } finally {
      siblingDb.close();
      holds.close();
      sibling.close();
      reopened.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("keeps a sibling rejection with an earlier reset that arrived during a usage read", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("acp-quota-observation-");
    const db = StateDb.open(temp.dbPath);
    const storage = createAcpQuotaHoldStorage(db);
    const reader = new AcpQuotaHolds(() => {}, storage);
    const writer = new AcpQuotaHolds(() => {}, storage);
    const backend = "acp:antigravity";
    try {
      const deadline = reader.record(backend, undefined, 120_000, undefined, "gemini");
      const snapshot = reader.snapshot(backend, undefined);
      const { writes } = await measureSqliteWrites(() => {
        writer.record(backend, undefined, 60_000, undefined, "gemini");
        reader.clear(backend, undefined, snapshot);
      });
      expect(reader.until(backend, undefined, "gemini")).toBe(deadline);
      expectSqliteWriteBudget({
        scenario: "antigravity-quota-repeat-rejection",
        note: "One later rejection persists new evidence. A stale clear commits nothing.",
        writes,
      });
    } finally {
      reader.close();
      writer.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  });

  async function replayAcpQuotaHold(
    seconds: number,
    backend: "acp:antigravity" | "acp:gemini",
    options: { bare429?: boolean; switchAccount?: boolean; dispatchRace?: boolean; scheduled?: boolean; retryTwice?: boolean;
      unverifiedText?: boolean } = {},
  ) {
    const transport = new FakeAcpAgentTransport();
    const firstPrompt = Promise.withResolvers<unknown>();
    const retriedPrompt = Promise.withResolvers<unknown>();
    const request = transport.request.bind(transport);
    let sessionCount = 0;
    let account = "first-account";
    const prompts: unknown[] = [];
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
      if (method === "session/new") return { sessionId: `quota-session-${++sessionCount}` };
      if (method !== "session/prompt") return await request(method, params, timeout);
      prompts.push(params?.sessionId);
      if (prompts.length === 1) return await firstPrompt.promise;
      if (options.retryTwice && params?.sessionId === "quota-session-2"
        && prompts.filter((sessionId) => sessionId === "quota-session-2").length === 1) return await retriedPrompt.promise;
      return { stopReason: "cancelled" };
    });
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: createAcpAgentStoreMock([{ ...createKimiAgentRecord(backend), registryId: backend.slice(4) }]),
      acpSessionStore: createAcpSessionStoreMock([]),
      threadTitleGenerationService: null,
      createAcpTransport: () => transport,
      resolveUsageAccountGroups: () => ({ [backend]: account }),
    });
    const settling = Promise.withResolvers<void>();
    const sameThreadDelivered = Promise.withResolvers<void>();
    const scheduledHeld = Promise.withResolvers<void>();
    const firstRetrySettled = Promise.withResolvers<void>();
    const expectedTerminal = backend === "acp:antigravity" ? "turn/completed" : "turn/failed";
    registry.onEvent(({ backend: owner, notification }) => {
      if (owner !== backend) return;
      if (notification.method === expectedTerminal) settling.resolve();
      if (notification.method === "thread/turnQueue/updated" && notification.params.status === "started"
        && notification.params.queueEntryId === "same-thread") {
        sameThreadDelivered.resolve();
      }
      if (notification.method === "thread/turnQueue/updated" && notification.params.status === "terminal"
        && notification.params.queueEntryId === "after-quota") {
        firstRetrySettled.resolve();
      }
      if (notification.method === "thread/scheduledAction/updated") {
        const action = notification.params.action;
        if (action && typeof action === "object" && "status" in action && action.status === "held") {
          scheduledHeld.resolve();
        }
      }
    });
    if (options.scheduled) vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = options.scheduled ? createTempStateDb("acp-quota-scheduled-") : undefined;
    const db = temp ? StateDb.open(temp.dbPath) : undefined;
    const actions = db ? new ScheduledThreadActionStore(db) : undefined;
    const scheduler = actions ? new ScheduledThreadActionService({
      registry, store: actions, ownerId: "quota-test-owner",
      setTimer: () => ({}) as ReturnType<typeof setTimeout>,
      clearTimer: () => undefined,
    }) : undefined;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const first = await registry.startThread({ backend, cwd: "/repo", executionMode: "default" });
      const second = await registry.startThread({ backend, cwd: "/repo", executionMode: "default" });
      const firstThread = { backend, threadId: first.threadId };
      const secondThread = { backend, threadId: second.threadId };
      const input: AppServerTurnInputItem[] = [{ type: "text", text: "Run the task" }];
      await registry.submitTurn({ backend, threadId: first.threadId, input });
      expect(await registry.submitTurn({
        backend, threadId: first.threadId, input, queueEntryId: "same-thread",
      })).toMatchObject({ status: "queued" });
      scheduler?.start();
      const scheduled = scheduler && await scheduler.createAgentFollowUp({
        ...firstThread, scheduledFor: Date.now() + 60_000, prompt: "Scheduled wake-up",
      });
      if (scheduled) {
        await vi.advanceTimersByTimeAsync(60_000);
        await scheduler!.evaluateDueActions();
        expect(actions?.get(scheduled.id)?.status).toBe("queued");
      }
      if (backend === "acp:antigravity" && !options.unverifiedText) {
        const planLimits = registryModules(registry).planLimits;
        planLimits.record(backend, {
          limits: [{ name: "5h Gemini limit", usedPercent: 100, resetAt: Date.now() + (180 + seconds) * 1000 }],
          account: usageAccountKey(undefined, account), dated: true, precise: true,
        });
      }
      if (options.switchAccount) account = "second-account";
      function finishFirstPrompt() {
        if (backend === "acp:antigravity") {
          // The incident's rollout recorded a quota warning after partial output.
          for (const text of [
            "Part of the answer.",
            `\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3m${seconds}s.\n`,
          ]) {
            transport.emitSessionUpdate("quota-session-1", {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text },
            });
          }
          firstPrompt.resolve({ stopReason: "end_turn" });
        } else {
          // Agent transport currently formats the JSON-RPC envelope this way.
          const data = { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: `${180 + seconds}s` }] };
          firstPrompt.reject(new Error(options.bare429
            ? "json-rpc error (429): Rate limit exceeded. Try again later."
            : `json-rpc error (429): Quota exhausted: ${JSON.stringify(data)}`));
        }
      }
      const submitSecond = () => registry.submitTurn({
        backend, threadId: second.threadId, input, queueEntryId: "after-quota", origin: "automation",
      });
      let queuedDuringDispatch: Awaited<ReturnType<typeof submitSecond>> | undefined;
      if (options.dispatchRace) {
        // Antigravity publishes turn/started at dispatch. Use prompt preparation
        // to settle the first turn after admission and before the second write.
        const startPrompt = AcpAgentClient.prototype.startPrompt;
        using start = vi.spyOn(AcpAgentClient.prototype, "startPrompt").mockImplementationOnce(function (this: AcpAgentClient, params) {
          return startPrompt.call(this, {
            ...params,
            readAgentMemory: async () => {
              finishFirstPrompt();
              await settling.promise;
              return undefined;
            },
          });
        });
        queuedDuringDispatch = await submitSecond();
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ sessionId: second.threadId }));
      } else if (scheduled) {
        const { writes } = await measureSqliteWrites(async () => {
          finishFirstPrompt();
          await settling.promise;
          await scheduledHeld.promise;
        });
        expectSqliteWriteBudget({ scenario: "acp-quota-hold-scheduled-queue", writes,
          note: "One queued scheduled action becomes held for quota. At 10 holds/day the measured WAL is about 0.21 MB/day. Setup excluded." });
      } else {
        finishFirstPrompt();
      }
      await settling.promise;
      const now = Date.now();
      const delay = options.bare429 ? 60_000 : (180 + seconds) * 1000;
      if (options.unverifiedText) {
        const summary = (await registry.listBackends({ includeUnavailable: true })).backends.find(({ kind }) => kind === backend);
        expect(summary?.quotaHeldUntil).toBeUndefined();
        expect(await submitSecond()).toMatchObject({ status: "started" });
        return;
      }
      if (options.switchAccount) {
        const secondAccountSummary = (await registry.listBackends({ includeUnavailable: true })).backends
          .find(({ kind }) => kind === backend);
        expect(secondAccountSummary?.quotaHeldUntil).toBeUndefined();
        await sameThreadDelivered.promise;
        account = "first-account";
      }
      const queued = queuedDuringDispatch ?? await submitSecond();
      expect(queued.status).toBe("queued");
      await registry.submitTurn({
        backend, threadId: second.threadId, input, queueEntryId: "another-automation", origin: "automation",
      });
      const summary = (await registry.listBackends({ includeUnavailable: true })).backends
        .find(({ kind }) => kind === backend);
      expect(summary).toMatchObject({ quotaHeldUntil: now + delay });
      await vi.advanceTimersByTimeAsync(delay - 1);
      const forcedRetry = await registry.releaseQueuedTurnWithDisposition("after-quota");
      expect(forcedRetry.disposition).toBe("busy");
      const beforeReset = options.switchAccount ? ["quota-session-1", "quota-session-1"] : ["quota-session-1"];
      expect(prompts).toEqual(beforeReset);
      if (scheduled) {
        const { writes } = await measureSqliteWrites(async () => {
          await vi.advanceTimersByTimeAsync(1);
          await scheduler!.evaluateDueActions();
        });
        expect(writes.commits).toBe(0);
      } else {
        await vi.advanceTimersByTimeAsync(1);
      }
      // Expiry opens the provider gate. Previously held turns, including
      // automation turns, must still need an explicit Retry.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(prompts).toEqual(beforeReset);
      if (scheduled) {
        expect(actions?.get(scheduled.id)).toMatchObject({ status: "held", manualReleaseRequired: true });
      }
      expect(registry.getQueuedTurnsForThread(secondThread)).toMatchObject([
        { queueEntryId: "after-quota", manualReleaseRequired: true },
        { queueEntryId: "another-automation", manualReleaseRequired: true },
      ]);
      if (!options.switchAccount) {
        expect(await registry.releaseQueuedTurnWithDisposition("same-thread")).toMatchObject({ disposition: "started" });
      }
      expect(await registry.releaseQueuedTurnWithDisposition("after-quota")).toMatchObject({ disposition: "started" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect([...prompts].sort()).toEqual(["quota-session-1", "quota-session-1", "quota-session-2"]);
      expect(registry.getQueuedTurnsForThread(secondThread)).toMatchObject([
        { queueEntryId: "another-automation", manualReleaseRequired: true },
      ]);
      if (options.retryTwice) {
        transport.emitSessionUpdate("quota-session-2", {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Retry finished." },
        });
        retriedPrompt.resolve({ stopReason: "end_turn" });
        await firstRetrySettled.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(1);
        expect(await registry.releaseQueuedTurnWithDisposition("another-automation")).toMatchObject({ disposition: "started" });
      }
    } finally {
      scheduler?.dispose();
      vi.useRealTimers();
      firstPrompt.resolve({ stopReason: "cancelled" });
      retriedPrompt.resolve({ stopReason: "cancelled" });
      await registry.close();
      db?.close();
      if (temp) removeTempStateDbDir(temp.tempDir);
      if (options.scheduled) vi.unstubAllEnvs();
    }
  }

  it("holds other Antigravity threads after a quota warning in a completed prompt", async () => {
    await replayAcpQuotaHold(28, "acp:antigravity");
  });

  it("does not block Antigravity when assistant output quotes an uncorroborated quota warning", async () => {
    await replayAcpQuotaHold(28, "acp:antigravity", { unverifiedText: true });
  });

  it("holds other Gemini CLI threads after a structured quota rejection", async () => {
    await replayAcpQuotaHold(12, "acp:gemini");
  });

  it("allows a manual retry of a bare Gemini CLI 429 after the one-minute backoff", async () => {
    await replayAcpQuotaHold(12, "acp:gemini", { bare429: true });
  });

  it("applies a late response to the account that dispatched its prompt", async () => {
    await replayAcpQuotaHold(28, "acp:antigravity", { switchAccount: true });
  });

  it("restores an admitted turn when another thread reports quota before the prompt is written", async () => {
    await replayAcpQuotaHold(28, "acp:antigravity", { dispatchRace: true });
  });

  it("holds an already queued scheduled wake-up through later scheduler evaluations", async () => {
    await replayAcpQuotaHold(28, "acp:antigravity", { scheduled: true });
  });

  it("requires a separate Retry for each held automation turn", async () => {
    await replayAcpQuotaHold(28, "acp:antigravity", { retryTwice: true });
  });

  it("ignores quota wording away from the provider's terminal warning and unrelated RPC errors", () => {
    const text = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3m28s.";
    expect(acpQuotaDelayMs("acp:antigravity", { text: `An example: ${text}\nBack to the answer.` })).toBeUndefined();
    expect(acpQuotaDelayMs("acp:gemini", { text })).toBeUndefined();
    expect(acpQuotaDelayMs("acp:gemini", { error: new Error("json-rpc error (-32603): Request mentioned 429.") })).toBeUndefined();
  });

  it("dispatches held work only after both quota reset and explicit Retry", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 59 }),
      fc.constantFrom("acp:antigravity" as const, "acp:gemini" as const),
      (seconds, backend) => replayAcpQuotaHold(seconds, backend),
    ), { numRuns: 5 });
  });
});
