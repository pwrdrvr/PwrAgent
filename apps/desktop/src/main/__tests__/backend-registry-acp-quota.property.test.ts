import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import { acpQuotaDelayMs } from "../acp/acp-quota-holds";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { ScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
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
  it("marks existing queues once for overlapping quota responses", async () => {
    const backend = "acp:gemini" as const;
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
      acpAgentStore: createAcpAgentStoreMock([{ ...createKimiAgentRecord(backend), registryId: "gemini" }]),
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
      }
      const lastExpiry = (await registry.listBackends({ includeUnavailable: true })).backends
        .find(({ kind }) => kind === backend)?.quotaHeldUntil;
      expect(lastExpiry).toBe(Date.now() + 60_000);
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

  async function replayAcpQuotaHold(
    seconds: number,
    backend: "acp:antigravity" | "acp:gemini",
    options: { bare429?: boolean; switchAccount?: boolean; dispatchRace?: boolean; scheduled?: boolean; retryTwice?: boolean } = {},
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
    let respondDuringDispatch: (() => void) | undefined;
    const expectedTerminal = backend === "acp:antigravity" ? "turn/completed" : "turn/failed";
    registry.onEvent(({ backend: owner, notification }) => {
      if (owner !== backend) return;
      if (notification.method === "turn/started" && respondDuringDispatch) {
        const respond = respondDuringDispatch;
        respondDuringDispatch = undefined;
        respond();
      }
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
      let pending: ReturnType<typeof submitSecond> | undefined;
      if (options.dispatchRace) {
        // Publish the quota rejection between queue admission and the second
        // turn's ACP session/prompt request.
        respondDuringDispatch = finishFirstPrompt;
        pending = submitSecond();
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
      if (options.switchAccount) {
        const secondAccountSummary = (await registry.listBackends({ includeUnavailable: true })).backends
          .find(({ kind }) => kind === backend);
        expect(secondAccountSummary?.quotaHeldUntil).toBeUndefined();
        await sameThreadDelivered.promise;
        account = "first-account";
      }
      const queued = await (pending ?? submitSecond());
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
