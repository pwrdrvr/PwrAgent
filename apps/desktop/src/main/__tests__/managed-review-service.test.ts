import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, StartReviewRequest } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { TaskMonitorUsageSnapshot } from "@pwragent/shared/contracts/task-monitor-tools";
import type { ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import type { BackendClient, ReviewTerminal } from "../app-server/backend-registry-types";
import { ManagedReviewService, type ManagedReviewServiceHost } from "../app-server/managed-review-service";
import type { RegistryContext } from "../app-server/registry-context";
import { reviewStartFailureFingerprint } from "../app-server/thread-orchestration-prompts";
import {
  buildActiveTurnKey,
  buildReviewSubAgentKey,
  reviewSubAgentId,
} from "../app-server/thread-turn-keys";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { registryContextStandIn } from "./helpers/registry-context-stand-in";

const THREAD = "thread-parent";
const REVIEW_TURN = "review-turn";
const REVIEW_REQUEST: StartReviewRequest = {
  backend: "codex",
  threadId: THREAD,
  target: { type: "uncommittedChanges" },
  delivery: "inline",
};

/**
 * Every awaited call a native Codex review start makes outside the module,
 * in the order it makes them. Each one is a point where a concurrent
 * notification can run.
 */
const START_STEPS = [
  "assertThreadNotLocked",
  "ensureCheckoutAwake",
  "flushQueuedAgentChange",
  "flushQueuedExecutionModeIfPresent",
  "getThreadOverlayState",
  "resolveThreadEnvironmentCwd",
  "getInitializeResult",
  "buildSupportedCodexTokenMiserConfig",
  "buildSupportedCodexDynamicToolsRefresh",
  "startReview",
  "resolveCodexThreadExecutionModeForActiveTurn",
  "getThreadSubAgent",
  "upsertThreadSubAgent",
  "emit",
] as const;
type StartStep = typeof START_STEPS[number];

/** The steps before the start records its review, where only retained evidence can carry a terminal. */
const PRE_RECORD_STEPS = START_STEPS.slice(0, START_STEPS.indexOf("resolveCodexThreadExecutionModeForActiveTurn"));

/**
 * A review service over an in-memory host whose turn-activity sets are real,
 * so the test reads what the registry would read. `onStep` runs inside each
 * awaited call, before it returns, as a concurrent notification would.
 * `storeGate` holds each card read and write until it resolves, so a test can
 * choose the order in which they take effect.
 */
function createReviewHarness(options: {
  failAt?: StartStep;
  onStep?: (step: StartStep) => Promise<void> | void;
  storeGate?: (step: "getThreadSubAgent" | "upsertThreadSubAgent") => Promise<unknown>;
} = {}) {
  const steps: StartStep[] = [];
  const step = async (name: StartStep): Promise<void> => {
    steps.push(name);
    await options.onStep?.(name);
    if (options.failAt === name) throw new Error(`fixture failure at ${name}`);
  };
  const cards = new Map<string, ThreadSubAgentSummary>();
  const cardWrites: ThreadSubAgentSummary[] = [];
  const events: AgentEvent[] = [];
  const client = {
    getInitializeResult: async () => {
      await step("getInitializeResult");
      return { methods: ["review/start", "thread/start", "turn/start"] };
    },
    startReview: async () => {
      await step("startReview");
      return { threadId: THREAD, reviewThreadId: THREAD, turnId: REVIEW_TURN };
    },
  } as unknown as BackendClient;
  const host = {
    registrySessionId: "session-fixture",
    reservedAcpStartThreadKeys: new Set<string>(),
    runtimeInstanceId: "runtime-fixture",
    threadTurnQueue: { releaseThread: vi.fn(async () => {}) },
    assertNotBootstrap: () => {},
    assertThreadOwnership: () => {},
    assertThreadNotLocked: async () => { await step("assertThreadNotLocked"); },
    ensureCheckoutAwake: async () => { await step("ensureCheckoutAwake"); },
    threadHasActiveTurn: (threadId: string) => busy(threadId),
    flushQueuedAgentChange: async () => { await step("flushQueuedAgentChange"); },
    flushQueuedExecutionModeIfPresent: async () => { await step("flushQueuedExecutionModeIfPresent"); },
    resolveTokenMiserEnabledForOverride: () => false,
    resolveCodexTokenMiserEnabledForOverride: () => false,
    resolveThreadEnvironmentCwd: async () => { await step("resolveThreadEnvironmentCwd"); return undefined; },
    getClient: () => client,
    threadStarts: { admit: async <T>(_identity: unknown, start: () => Promise<T>) => await start() },
    withCodexThreadClient: async <T>(_threadId: string, operation: (client: BackendClient, mode: "default") => Promise<T>) =>
      await operation(client, "default"),
    buildSupportedCodexTokenMiserConfig: async () => { await step("buildSupportedCodexTokenMiserConfig"); return undefined; },
    buildSupportedCodexDynamicToolsRefresh: async () => { await step("buildSupportedCodexDynamicToolsRefresh"); return undefined; },
    resolveCodexThreadExecutionModeForActiveTurn: async () => {
      await step("resolveCodexThreadExecutionModeForActiveTurn");
      return "default";
    },
    getActiveTurnForThread: () => undefined,
    getPendingTurnForThread: () => undefined,
    invalidateThreadListCache: () => {},
    drainPendingThreadWorkspaceMovesForTerminalTurn: () => {},
    scheduleQueuedAgentChange: () => {},
    submitTurn: vi.fn(async () => ({ status: "started" })),
  };
  // Admission reads the real activity owner, including native review ownership.
  function busy(threadId: string): boolean {
    return context.turnState.hasActiveTurn(threadId);
  }
  const context = {
    ...registryContextStandIn(),
    stores: {
      threads: {
        getThreadOverlayState: async ({ backend, threadId }: { backend: AppServerBackendKind; threadId: string }) => {
          await step("getThreadOverlayState");
          return { backend, threadId };
        },
      },
      subAgents: {
        getThreadSubAgent: async ({ monitorId }: { monitorId: string }) => {
          await step("getThreadSubAgent");
          await options.storeGate?.("getThreadSubAgent");
          return cards.get(monitorId);
        },
        listThreadSubAgents: async () => [...cards.values()],
        upsertThreadSubAgent: async ({ subAgent }: { subAgent: ThreadSubAgentSummary }) => {
          await step("upsertThreadSubAgent");
          await options.storeGate?.("upsertThreadSubAgent");
          cards.set(subAgent.monitorId, subAgent);
          cardWrites.push(subAgent);
        },
      },
    },
    providers: { acp: { supportsManagedReview: () => false } },
    lifecycle: { closed: false },
    emit: async (event: AgentEvent) => {
      events.push(event);
      await step("emit");
    },
  } as unknown as RegistryContext;
  const service = new ManagedReviewService(context, () => host as unknown as ManagedReviewServiceHost);
  return { service, host, activity: context.turnState, busy, steps, cards, cardWrites, events };
}

const reviewTerminal: ReviewTerminal = {
  backend: "codex",
  threadId: THREAD,
  turnId: REVIEW_TURN,
  method: "turn/completed",
};

const TERMINAL_CARD_STATUSES = new Set<ThreadSubAgentSummary["status"]>(["success", "failed", "failure", "cancelled"]);

const TERMINAL_CARD_STATUS_BY_METHOD = {
  "turn/completed": "success",
  "turn/failed": "failed",
  "turn/cancelled": "cancelled",
} as const;

const REVIEW_USAGE: TaskMonitorUsageSnapshot = { summary: "1 token", tokenUsage: { totalTokens: 1 } };

describe("ManagedReviewService", () => {
  it("reads neither its host nor its stores until a review runs", async () => {
    let bound = false;
    const context = {
      ...registryContextStandIn(),
      get stores() {
        if (!bound) throw new Error("store read while constructing");
        return { threads: { getThreadOverlayState: async () => undefined } };
      },
    } as unknown as RegistryContext;
    // The host the registry connects after construction, read on each call.
    let activeTurnId = "turn-before";
    const service = new ManagedReviewService(context, () => {
      if (!bound) throw new Error("host read while constructing");
      // Each read builds a new host, so a host kept from an earlier call goes stale.
      const turnId = activeTurnId;
      return {
        assertThreadNotLocked: async () => {},
        getActiveTurnForThread: () => ({ backend: "codex", threadId: THREAD, turnId }),
        resolveThreadEnvironmentCwd: async () => "/repo",
      } as unknown as ManagedReviewServiceHost;
    });
    bound = true;
    await expect(service.submitReview(REVIEW_REQUEST)).resolves.toMatchObject({
      status: "scheduled", invokingTurnId: "turn-before",
    });
    activeTurnId = "turn-after";
    await expect(service.submitReview(REVIEW_REQUEST)).resolves.toMatchObject({
      status: "scheduled", invokingTurnId: "turn-after",
    });
  });

  it("keeps the registry's review members as facades that forward every argument and the module's promise", async () => {
    const db = openInMemoryStateDb();
    const registry = createDesktopBackendRegistry({
      codexClient: {
        close: async () => {}, getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [], onNotification: () => () => {},
        onPendingRequest: () => () => {},
      } as never,
      overlayStore: new SqliteOverlayStore(db),
    });
    try {
      const reviews = registryModules(registry).managedReviewService;
      const started = Promise.resolve({ backend: "codex" as const, threadId: THREAD, reviewThreadId: THREAD, turnId: REVIEW_TURN });
      const prepared = Promise.resolve(REVIEW_REQUEST);
      const submitted = Promise.resolve({ status: "started" as const, response: { backend: "codex" as const, threadId: THREAD, reviewThreadId: THREAD, turnId: REVIEW_TURN } });
      const prepare = vi.spyOn(reviews, "prepareReviewRequest").mockReturnValue(prepared);
      const start = vi.spyOn(reviews, "startReview").mockReturnValue(started);
      const submit = vi.spyOn(reviews, "submitReview").mockReturnValue(submitted);
      const cancel = vi.spyOn(reviews, "cancelPendingReview").mockReturnValue(true);
      const attribution = { delegatedBy: { backend: "codex", threadId: "delegator" } } as never;
      const antigravityAccess = { mode: "plan", fullAccess: false } as const;

      // A caller snapshot is never trusted unless the owner says so.
      expect(registry.prepareReviewRequest(REVIEW_REQUEST)).toBe(prepared);
      expect(prepare).toHaveBeenLastCalledWith(REVIEW_REQUEST, false);
      expect(registry.prepareReviewRequest(REVIEW_REQUEST, true)).toBe(prepared);
      expect(prepare).toHaveBeenLastCalledWith(REVIEW_REQUEST, true);

      expect(registry.startReview(REVIEW_REQUEST)).toBe(started);
      expect(start).toHaveBeenLastCalledWith(REVIEW_REQUEST, false, undefined, undefined);
      expect(registry.startReview(REVIEW_REQUEST, true, attribution, antigravityAccess)).toBe(started);
      expect(start).toHaveBeenLastCalledWith(REVIEW_REQUEST, true, attribution, antigravityAccess);

      const keyed = { ...REVIEW_REQUEST, idempotencyKey: "key-1" };
      expect(registry.submitReview(keyed)).toBe(submitted);
      expect(submit).toHaveBeenLastCalledWith(keyed, false);

      expect(registry.cancelPendingReview("pending-review:fixture", "operator cancelled")).toBe(true);
      expect(cancel).toHaveBeenLastCalledWith("pending-review:fixture", "operator cancelled");
      await Promise.all([started, prepared, submitted]);
    } finally {
      await registry.close();
      db.close();
    }
  });

  it("lets the registry read its review records only through read-only views", async () => {
    const { service } = createReviewHarness();
    expect(service.activeReviewSubAgentRecords.size).toBe(0);
    const key = buildReviewSubAgentKey("codex", THREAD, REVIEW_TURN);
    expect(service.historicalReviewForTurn(key)).toBeUndefined();

    await service.startReview(REVIEW_REQUEST);

    const live = [...service.activeReviewSubAgentRecords.values()];
    expect(live).toEqual([expect.objectContaining({ mode: "native", parentThreadId: THREAD, turnId: REVIEW_TURN })]);
    expect(service.historicalReviewForTurn(key)).toBe(live[0]);
    expect(service.findReviewForParentTurn({ backend: "codex", parentThreadId: THREAD })).toBe(live[0]);

    await service.completeReviewSubAgent(reviewTerminal);
    // The live view drops a finished review; the by-turn view keeps it for usage reads.
    expect(service.activeReviewSubAgentRecords.size).toBe(0);
    expect(service.historicalReviewForTurn(key)).toBe(live[0]);
  });

  it("correlates an inner inline terminal after its live card settles until the interrupt mapping clears", async () => {
    const { service, activity } = createReviewHarness();
    await service.startReview(REVIEW_REQUEST);
    const outer = { threadId: THREAD, turnId: REVIEW_TURN };
    activity.setReviewInterrupt(outer, "inner");
    await service.completeReviewSubAgent(reviewTerminal);

    const event: AgentEvent = {
      backend: "codex",
      notification: {
        method: "turn/completed",
        params: { threadId: THREAD, turnId: "inner", turn: { id: "inner", status: "completed", output: [] } },
      },
    };
    expect(service.withReviewRuntimeMetadata(event)).toMatchObject({
      notification: { params: { turn: { id: "inner", rootTurnId: REVIEW_TURN } } },
    });
    activity.forgetReviewInterrupt(outer);
    expect(service.withReviewRuntimeMetadata(event)).toBe(event);
  });

  it("never leaves the thread idle mid-start and always releases its start reservation", async () => {
    await fc.assert(fc.asyncProperty(
      fc.option(fc.constantFrom(...START_STEPS), { nil: undefined }),
      async (failAt) => {
        const idleSteps: string[] = [];
        let reserved = false;
        let settled = false;
        const harness = createReviewHarness({
          failAt,
          onStep: (name) => {
            reserved ||= harness.activity.hasStartReservation(THREAD);
            // From the reservation until the start settles, a turn submitted
            // now must see this thread as busy.
            if (reserved && !settled && !harness.busy(THREAD)) idleSteps.push(name);
          },
        });
        const outcome = await harness.service.startReview(REVIEW_REQUEST).then(
          () => "started" as const,
          () => "failed" as const,
        );
        settled = true;

        expect(idleSteps).toEqual([]);
        expect(harness.activity.hasStartReservation(THREAD)).toBe(false);
        // The inline review is already accepted when its mode is refreshed.
        const startFails = failAt && failAt !== "resolveCodexThreadExecutionModeForActiveTurn";
        expect(outcome).toBe(startFails ? "failed" : "started");
        const turnKey = buildActiveTurnKey("codex", THREAD, REVIEW_TURN);
        if (failAt && PRE_RECORD_STEPS.includes(failAt)) {
          // The start never took effect: nothing of it may remain.
          expect(harness.activity.hasRegisteredTurn(turnKey)).toBe(false);
          expect(harness.service.findReviewForParentTurn({ backend: "codex", parentThreadId: THREAD })).toBeUndefined();
        } else {
          // The review turn is running; its terminal will clear it.
          expect(harness.activity.hasRegisteredTurn(turnKey)).toBe(true);
        }
      },
    ), { numRuns: 60 });
  });

  it("applies a review terminal that arrives while the start is still in flight, exactly once", async () => {
    await fc.assert(fc.asyncProperty(
      fc.option(fc.constantFrom(...PRE_RECORD_STEPS), { nil: undefined }),
      async (arrivesAt) => {
        let delivered = false;
        const harness = createReviewHarness({
          onStep: async (name) => {
            if (name !== arrivesAt || delivered) return;
            delivered = true;
            // What the event hub does with the review turn's terminal.
            await harness.service.completeReviewSubAgent(reviewTerminal);
          },
        });
        await harness.service.startReview(REVIEW_REQUEST);

        const card = harness.cards.get(reviewSubAgentId(REVIEW_TURN));
        const live = harness.service.findReviewForParentTurn({ backend: "codex", parentThreadId: THREAD });
        const turnKey = buildActiveTurnKey("codex", THREAD, REVIEW_TURN);
        if (arrivesAt === undefined) {
          expect(live).toBeDefined();
          expect(card?.status).toBe("running");
          expect(harness.activity.hasRegisteredTurn(turnKey)).toBe(true);
          expect(harness.host.threadTurnQueue.releaseThread).not.toHaveBeenCalled();
          return;
        }
        expect(live).toBeUndefined();
        expect(card?.status).toBe("success");
        expect(harness.activity.hasRegisteredTurn(turnKey)).toBe(false);
        expect(harness.activity.executionCount).toBe(0);
        expect(harness.activity.reviewKeys().length).toBe(0);
        expect(harness.activity.hasStartReservation(THREAD)).toBe(false);
        expect(harness.host.threadTurnQueue.releaseThread).toHaveBeenCalledTimes(1);
        expect(harness.host.threadTurnQueue.releaseThread).toHaveBeenCalledWith(expect.objectContaining({
          threadId: THREAD, turnId: REVIEW_TURN, status: "turn/completed",
        }));
      },
    ), { numRuns: 40 });
  });

  it("never moves a review card off its terminal status once the terminal is applied", async () => {
    await fc.assert(fc.asyncProperty(
      fc.scheduler(),
      fc.constantFrom(...Object.keys(TERMINAL_CARD_STATUS_BY_METHOD) as Array<keyof typeof TERMINAL_CARD_STATUS_BY_METHOD>),
      fc.boolean(),
      async (s, method, withUsage) => {
        // Every card read and write takes effect in an order the scheduler picks.
        const harness = createReviewHarness({ storeGate: (name) => s.schedule(Promise.resolve(), name) });
        const reviewKey = buildReviewSubAgentKey("codex", THREAD, REVIEW_TURN);
        // The transport hands over each notification without awaiting the last.
        const deliveries = [
          s.schedule(Promise.resolve(), "review terminal")
            .then(async () => await harness.service.completeReviewSubAgent({ ...reviewTerminal, method })),
        ];
        if (withUsage) {
          deliveries.push(s.schedule(Promise.resolve(), "review usage").then(async () => {
            // What the registry does with the review's token usage: the live
            // review's record, else the finished review's card.
            const record = harness.service.activeReviewSubAgentRecords.get(reviewKey);
            if (!record) {
              await harness.service.persistFinishedReviewUsage({
                backend: "codex",
                parentThreadId: THREAD,
                reviewBackend: "codex",
                reviewThreadId: THREAD,
                turnId: REVIEW_TURN,
                usage: REVIEW_USAGE,
              });
              return;
            }
            // A caller may still hold the record after the terminal ends it.
            await s.schedule(Promise.resolve(), "review usage write");
            await harness.service.persistReviewSubAgent(record, { monitorUsage: REVIEW_USAGE });
          }));
        }
        await s.waitFor(Promise.all([harness.service.startReview(REVIEW_REQUEST), ...deliveries]));

        const statuses = harness.cardWrites.map((card) => card.status);
        const firstTerminal = statuses.findIndex((status) => TERMINAL_CARD_STATUSES.has(status));
        expect(firstTerminal).toBeGreaterThanOrEqual(0);
        expect(statuses.slice(firstTerminal).filter((status) => !TERMINAL_CARD_STATUSES.has(status))).toEqual([]);
        expect(harness.cards.get(reviewSubAgentId(REVIEW_TURN))?.status).toBe(TERMINAL_CARD_STATUS_BY_METHOD[method]);
        expect(harness.service.findReviewForParentTurn({ backend: "codex", parentThreadId: THREAD })).toBeUndefined();
      },
    ), { numRuns: 200 });
  });
});

type ModelRecord = {
  invokingTurnId: string;
  idempotencyKey?: string;
  status: "scheduled" | "cancelled" | "starting" | "started" | "failed";
};

type PendingCommand =
  | { kind: "submit"; activeTurnId: string; idempotencyKey?: string }
  | { kind: "cancel"; index: number }
  | { kind: "rebind"; from: string; to: string }
  | { kind: "drain"; turnId: string; method: "turn/completed" | "turn/failed" | "turn/cancelled"; starts: boolean };

const TURNS = ["turn-a", "turn-b", REVIEW_TURN];
const pendingCommand: fc.Arbitrary<PendingCommand> = fc.oneof(
  fc.record({
    kind: fc.constant("submit" as const),
    activeTurnId: fc.constantFrom(...TURNS),
    idempotencyKey: fc.option(fc.constantFrom("key-1", "key-2"), { nil: undefined }),
  }),
  fc.record({ kind: fc.constant("cancel" as const), index: fc.nat({ max: 6 }) }),
  fc.record({ kind: fc.constant("rebind" as const), from: fc.constantFrom(...TURNS), to: fc.constantFrom(...TURNS) }),
  fc.record({
    kind: fc.constant("drain" as const),
    turnId: fc.constantFrom(...TURNS),
    method: fc.constantFrom("turn/completed" as const, "turn/failed" as const, "turn/cancelled" as const),
    starts: fc.boolean(),
  }),
);

describe("ManagedReviewService pending review starts", () => {
  it("schedules, cancels, rebinds and drains agent-requested reviews as the model does", async () => {
    await fc.assert(fc.asyncProperty(fc.array(pendingCommand, { maxLength: 24, size: "max" }), async (commands) => {
      const events: AgentEvent[] = [];
      let activeTurnId: string | undefined;
      let startsSucceed = true;
      const submitTurn = vi.fn(async () => ({ status: "started" }));
      const host = {
            reservedAcpStartThreadKeys: new Set<string>(),
        assertThreadNotLocked: async () => {},
        getActiveTurnForThread: () => activeTurnId ? { backend: "codex", threadId: THREAD, turnId: activeTurnId } : undefined,
        getPendingTurnForThread: () => undefined,
        submitTurn,
      } as unknown as ManagedReviewServiceHost;
      const context = {
      ...registryContextStandIn(),
        emit: async (event: AgentEvent) => { events.push(event); },
      } as unknown as RegistryContext;
      const service = new ManagedReviewService(context, () => host);
      const startReview = vi.spyOn(service, "startReview").mockImplementation(async () => {
        if (!startsSucceed) throw new Error("fixture start refused");
        return { backend: "codex", threadId: THREAD, reviewThreadId: THREAD, turnId: REVIEW_TURN };
      });

      const model: ModelRecord[] = [];
      const ids: string[] = [];
      const expectedEvents: Array<{ pendingReviewId: string; status: string }> = [];
      let expectedStarts = 0;
      let expectedNotices = 0;
      let lastNotice: string | undefined;

      for (const command of commands) {
        if (command.kind === "submit") {
          activeTurnId = command.activeTurnId;
          const existing = command.idempotencyKey
            ? model.findIndex((record) => record.idempotencyKey === command.idempotencyKey)
            : model.findIndex((record) => record.invokingTurnId === command.activeTurnId && record.status === "scheduled");
          const result = await service.submitReview({ ...REVIEW_REQUEST, idempotencyKey: command.idempotencyKey });
          if (result.status !== "scheduled") throw new Error("expected a scheduled review");
          if (existing >= 0) {
            expect(result.pendingReviewId).toBe(ids[existing]);
            expect(result.invokingTurnId).toBe(model[existing]!.invokingTurnId);
          } else {
            model.push({ invokingTurnId: command.activeTurnId, idempotencyKey: command.idempotencyKey, status: "scheduled" });
            ids.push(result.pendingReviewId);
            expect(result.invokingTurnId).toBe(command.activeTurnId);
          }
          continue;
        }
        if (command.kind === "cancel") {
          const id = ids[command.index] ?? `pending-review:unknown-${command.index}`;
          const record = model[command.index];
          const expected = record?.status === "scheduled";
          if (record && expected) record.status = "cancelled";
          expect(service.cancelPendingReview(id, "operator cancelled")).toBe(expected);
          continue;
        }
        if (command.kind === "rebind") {
          for (const record of model) {
            if (record.status === "scheduled" && record.invokingTurnId === command.from) record.invokingTurnId = command.to;
          }
          service.rebindPendingReviewStartsForStartedTurn({
            backend: "codex", threadId: THREAD, pendingTurnId: command.from, turnId: command.to,
          });
          continue;
        }
        activeTurnId = undefined;
        startsSucceed = command.starts;
        const candidates = model
          .map((record, index) => ({ record, index }))
          .filter(({ record }) => record.status === "scheduled" && record.invokingTurnId === command.turnId);
        const failures: Array<{ error: string; target: StartReviewRequest["target"] }> = [];
        for (const { record, index } of candidates) {
          if (command.method !== "turn/completed") {
            record.status = "cancelled";
            expectedEvents.push({ pendingReviewId: ids[index]!, status: "cancelled" });
            continue;
          }
          if (record.status !== "scheduled") continue;
          expectedStarts += 1;
          if (command.starts) {
            record.status = "started";
            expectedEvents.push({ pendingReviewId: ids[index]!, status: "started" });
            for (const waiting of candidates) {
              if (waiting.record !== record && waiting.record.status === "scheduled") waiting.record.invokingTurnId = REVIEW_TURN;
            }
            // The started review is now the thread's turn; the rest wait for it.
            break;
          }
          record.status = "failed";
          expectedEvents.push({ pendingReviewId: ids[index]!, status: "failed" });
          failures.push({ error: "fixture start refused", target: REVIEW_REQUEST.target });
        }
        if (failures.length > 0) {
          const fingerprint = reviewStartFailureFingerprint(failures);
          if (lastNotice !== fingerprint) {
            expectedNotices += 1;
            lastNotice = fingerprint;
          }
        } else {
          lastNotice = undefined;
        }
        await service.drainPendingReviewStartsForTerminalTurn({
          backend: "codex", threadId: THREAD, turnId: command.turnId, method: command.method,
        });
      }

      expect(events
        .filter((event) => event.notification.method === "thread/reviewStart/updated")
        .map((event) => {
          const params = event.notification.params as { pendingReviewId: string; status: string };
          return { pendingReviewId: params.pendingReviewId, status: params.status };
        })).toEqual(expectedEvents);
      expect(startReview).toHaveBeenCalledTimes(expectedStarts);
      expect(submitTurn).toHaveBeenCalledTimes(expectedNotices);
    }), { numRuns: 200 });
  });

  it("correlates inner inline Codex review events with the outer review rootTurnId", async () => {
    const harness = createReviewHarness();
    await harness.service.startReview(REVIEW_REQUEST);
    harness.activity.setReviewInterrupt(
      { threadId: THREAD, turnId: REVIEW_TURN },
      "inner-review-turn",
    );

    const startedEvent: AgentEvent = {
      backend: "codex",
      notification: {
        method: "turn/started",
        params: {
          threadId: THREAD,
          turnId: "inner-review-turn",
          turn: { id: "inner-review-turn", status: "inProgress" },
        },
      },
    };
    const decoratedStarted = harness.service.withReviewRuntimeMetadata(startedEvent);
    expect(decoratedStarted.notification).toMatchObject({
      method: "turn/started",
      params: {
        threadId: THREAD,
        turnId: "inner-review-turn",
        turn: { id: "inner-review-turn", rootTurnId: REVIEW_TURN },
      },
    });

    const promptEvent: AgentEvent = {
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: THREAD,
          turnId: "inner-review-turn",
          item: { id: "prompt-1", type: "userMessage", text: "Review the current code changes and provide prioritized findings." },
        },
      },
    };
    const decoratedPrompt = harness.service.withReviewRuntimeMetadata(promptEvent);
    expect(decoratedPrompt.notification).toMatchObject({
      method: "item/completed",
      params: {
        threadId: THREAD,
        turnId: "inner-review-turn",
        rootTurnId: REVIEW_TURN,
      },
    });

    const unrelatedPrompt: AgentEvent = {
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: THREAD,
          turnId: "ordinary-turn",
          item: { id: "prompt-2", type: "userMessage", text: "Hello" },
        },
      },
    };
    expect(harness.service.withReviewRuntimeMetadata(unrelatedPrompt)).toBe(unrelatedPrompt);

    const completedEvent: AgentEvent = {
      backend: "codex",
      notification: {
        method: "turn/completed",
        params: {
          threadId: THREAD,
          turnId: "inner-review-turn",
          turn: { id: "inner-review-turn", rootTurnId: null, status: "interrupted", output: [] },
        },
      },
    };
    const decoratedCompleted = harness.service.withReviewRuntimeMetadata(completedEvent);
    expect(decoratedCompleted.notification).toMatchObject({
      method: "turn/completed",
      params: {
        threadId: THREAD,
        turnId: "inner-review-turn",
        turn: { id: "inner-review-turn", rootTurnId: REVIEW_TURN },
      },
    });
  });

  it("propagates inner->outer inline Codex review correlation when inner turn starts before review/start resolves and on inner terminal", async () => {
    const harness = createReviewHarness({
      onStep: (step) => {
        if (step === "startReview") {
          harness.activity.registerTurn({
            backend: "codex",
            threadId: THREAD,
            turnId: "inner-early-turn",
          });
        }
      },
    });

    await harness.service.startReview(REVIEW_REQUEST);

    expect(harness.events).toContainEqual({
      backend: "codex",
      notification: {
        method: "thread/subAgents/updated",
        params: {
          threadId: THREAD,
          correlatedTurn: {
            turnId: "inner-early-turn",
            rootTurnId: REVIEW_TURN,
          },
        },
      },
    });

    const delivery = {
      event: {
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: THREAD,
            turnId: "inner-early-turn",
            turn: {
              id: "inner-early-turn",
              status: "interrupted",
              output: [],
            },
          },
        },
      } as AgentEvent,
    };
    await harness.service.turnEventObservers().terminal.onTurnTerminal?.(delivery as never);
    expect(delivery.event).toMatchObject({
      relatedReviewTurnId: REVIEW_TURN,
      notification: {
        method: "turn/completed",
        params: {
          threadId: THREAD,
          turnId: "inner-early-turn",
          turn: {
            id: "inner-early-turn",
            rootTurnId: REVIEW_TURN,
          },
        },
      },
    });
  });

  it("registers Token Miser retrieval tools for stock Codex v2 reviews without enabling legacy fork config", async () => {
    const harness = createReviewHarness();
    const prepareRuntime = vi.fn(async () => {});
    const buildConfig = vi.fn(async () => undefined);
    const buildDynamicTools = vi.fn(async () => undefined);
    Object.assign(harness.host, {
      resolveTokenMiserEnabledForOverride: () => false,
      resolveCodexTokenMiserEnabledForOverride: () => true,
      prepareTokenMiserRuntime: prepareRuntime,
      buildSupportedCodexTokenMiserConfig: buildConfig,
      buildSupportedCodexDynamicToolsRefresh: buildDynamicTools,
    });

    await harness.service.startReview(REVIEW_REQUEST);

    expect(prepareRuntime).toHaveBeenCalledTimes(1);
    expect(buildConfig).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    expect(buildDynamicTools).toHaveBeenCalledWith(expect.objectContaining({ tokenMiserEnabled: true }));
  });
});
