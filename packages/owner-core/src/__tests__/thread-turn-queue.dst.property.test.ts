import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerBackendKind,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  buildThreadIdentityKey,
  parseThreadIdentityKey,
} from "@pwragent/shared/contracts/navigation";
import { ProviderConcurrencyScheduler } from "../provider-concurrency-scheduler";
import {
  QUOTA_HOLD_REASON,
  ThreadTurnQueue,
  ThreadTurnQueueDispatchBusy,
  ThreadTurnQueueDispatchCancelled,
  ThreadTurnQueueDispatchDeferred,
  type ThreadTurnQueueEntry,
  type ThreadTurnQueueLifecycleEvent,
} from "../thread-turn-queue";

const BACKEND: AppServerBackendKind = "codex";
const THREAD_IDS = ["thread-a", "thread-b"] as const;
type SimThreadId = (typeof THREAD_IDS)[number];

function dstRunCount(defaultRuns: number): number {
  const raw = process.env.MBT_RUNS;
  if (!raw) return defaultRuns;
  const count = Math.trunc(Number(raw));
  return Number.isFinite(count) && count >= 1 ? count : defaultRuns;
}

async function drainSchedulerUntil(
  scheduler: fc.Scheduler,
  done: () => boolean,
  maxSteps = 800,
): Promise<void> {
  for (let step = 0; step < maxSteps && !done(); step += 1) {
    if (scheduler.count() > 0) {
      await scheduler.waitOne();
    } else {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  if (!done()) {
    throw new Error(`DST scheduler timed out draining tasks after ${maxSteps} steps`);
  }
}

type StartOutcome =
  | "ok"
  | "early_complete"
  | "early_fail"
  | "instant_complete_on_microtask"
  | "busy"
  | "deferred"
  | "cancelled"
  | "error";

type SteerOutcome = "ok" | "retry" | "none" | "error";

type SimOp =
  | {
      kind: "submit";
      thread: SimThreadId;
      mode: "manual" | "agent" | "review_auto_fix";
      refuseDispatch: boolean;
      asyncPrepareInput: boolean;
      reviewAsync: boolean;
    }
  | {
      kind: "submitSteer";
      thread: SimThreadId;
      combinable: boolean;
      deferStart: boolean;
      asyncPrepareInput: boolean;
    }
  | {
      kind: "submitHeld";
      thread: SimThreadId;
      reason: "lock-a" | "lock-b";
    }
  | {
      kind: "submitIfIdle";
      thread: SimThreadId;
      bypassWaitingQueue: boolean;
    }
  | {
      kind: "cancel";
      thread: SimThreadId;
      pick: number;
    }
  | {
      kind: "setPaused";
      thread: SimThreadId;
      pick: number;
      paused: boolean;
    }
  | {
      kind: "move";
      thread: SimThreadId;
      fromPick: number;
      toPick: number;
    }
  | {
      kind: "releaseEntry";
      thread: SimThreadId;
      pick: number;
    }
  | {
      kind: "startNow";
      thread: SimThreadId;
      pick: number;
    }
  | {
      kind: "releaseHold";
      thread: SimThreadId;
      reason: "lock-a" | "lock-b" | "all";
    }
  | {
      kind: "submitProjectHeld";
      thread: SimThreadId;
    }
  | {
      kind: "setQuotaHeld";
      held: boolean;
    }
  | {
      kind: "completeTurn";
      thread: SimThreadId;
      status:
        | "turn/completed"
        | "turn/failed"
        | "turn/cancelled"
        | "idle_unidentified"
        | "idle_then_failed";
    }
  | {
      kind: "yieldMacrotask";
    }
  | {
      kind: "setCap";
      cap: 1 | 2 | null;
    }
  | {
      kind: "setDispatchHeld";
      held: boolean;
    }
  | {
      kind: "setExternalActive";
      thread: SimThreadId;
      active: boolean;
    }
  | {
      kind: "clockJump";
      deltaMs: number;
    };

const threadArb = fc.constantFrom<SimThreadId>(...THREAD_IDS);

const opArb: fc.Arbitrary<SimOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("submit" as const),
      thread: threadArb,
      mode: fc.constantFrom("manual" as const, "agent" as const, "review_auto_fix" as const),
      refuseDispatch: fc.boolean().map((v) => v && false), // exercised selectively below
      asyncPrepareInput: fc.boolean(),
      reviewAsync: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("submit" as const),
      thread: threadArb,
      mode: fc.constant("manual" as const),
      refuseDispatch: fc.constant(true),
      asyncPrepareInput: fc.constant(false),
      reviewAsync: fc.constant(false),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("submitSteer" as const),
      thread: threadArb,
      combinable: fc.boolean(),
      deferStart: fc.boolean(),
      asyncPrepareInput: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("submitHeld" as const),
      thread: threadArb,
      reason: fc.constantFrom("lock-a" as const, "lock-b" as const),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("submitProjectHeld" as const),
      thread: threadArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("setQuotaHeld" as const),
      held: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("submitIfIdle" as const),
      thread: threadArb,
      bypassWaitingQueue: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("cancel" as const),
      thread: threadArb,
      pick: fc.integer({ min: 0, max: 5 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("setPaused" as const),
      thread: threadArb,
      pick: fc.integer({ min: 0, max: 5 }),
      paused: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("move" as const),
      thread: threadArb,
      fromPick: fc.integer({ min: 0, max: 5 }),
      toPick: fc.integer({ min: 0, max: 6 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("releaseEntry" as const),
      thread: threadArb,
      pick: fc.integer({ min: 0, max: 3 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("startNow" as const),
      thread: threadArb,
      pick: fc.integer({ min: 0, max: 3 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("releaseHold" as const),
      thread: threadArb,
      reason: fc.constantFrom("lock-a" as const, "lock-b" as const, "all" as const),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("completeTurn" as const),
      thread: threadArb,
      status: fc.constantFrom(
        "turn/completed" as const,
        "turn/failed" as const,
        "turn/cancelled" as const,
        "idle_unidentified" as const,
        "idle_then_failed" as const,
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("yieldMacrotask" as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("setCap" as const),
      cap: fc.constantFrom(1 as const, 2 as const, null),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("setDispatchHeld" as const),
      held: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("setExternalActive" as const),
      thread: threadArb,
      active: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("clockJump" as const),
      deltaMs: fc.integer({ min: -5_000, max: 15_000 }),
    }),
  },
);

const startOutcomeArb = fc.constantFrom<StartOutcome>(
  "ok",
  "ok",
  "ok",
  "early_complete",
  "early_fail",
  "instant_complete_on_microtask",
  "busy",
  "deferred",
  "cancelled",
  "error",
);

const steerOutcomeArb = fc.constantFrom<SteerOutcome>("ok", "ok", "retry", "none", "error");

function textInput(text: string): AppServerTurnInputItem[] {
  return [{ type: "text", text }];
}

function firstText(input: readonly AppServerTurnInputItem[]): string | undefined {
  const item = input[0];
  return item?.type === "text" ? item.text : undefined;
}

describe("ThreadTurnQueue + ProviderConcurrencyScheduler DST", () => {
  it("preserves slot conservation, single-turn mutual exclusion, lifecycle ordering, and liveness under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom<1 | 2>(1, 2),
        fc.array(opArb, { minLength: 6, maxLength: 20 }),
        fc.array(startOutcomeArb, { minLength: 10, maxLength: 30 }),
        fc.array(steerOutcomeArb, { minLength: 6, maxLength: 20 }),
        async (scheduler, initialCap, ops, startOutcomes, steerOutcomes) => {
          let nowMs = 1_700_000_000_000;
          let nextEntryNum = 1;
          let nextTurnNum = 1;
          let startOutcomeCursor = 0;
          let steerOutcomeCursor = 0;
          let dispatchHeld = false;
          let quotaHeld = false;

          const externalActive = new Set<string>();
          // Active backend turns keyed by threadKey -> turnId
          const activeBackendTurns = new Map<string, string>();
          // Entries that were queued when a turn/failed arrived and must not
          // auto-start until an explicit releaseEntry/releaseHold clears them.
          const failureProtectedEntries = new Set<string>();
          // Turn IDs whose terminal was already emitted to queue.releaseThread
          const terminatedTurns = new Set<string>();
          // Entries flagged for prepareDispatch refusal, async prepareInput, async review
          const refuseDispatchIds = new Set<string>();
          const asyncPrepareInputIds = new Set<string>();
          const asyncReviewIds = new Set<string>();

          // Oracle / invariant trackers
          const startedEntries = new Map<string, { turnId: string; kind: "start" | "steer"; text?: string }>();
          const terminalCountByEntry = new Map<string, number>();
          const cancelledEntries = new Set<string>();
          const lifecycleEvents: ThreadTurnQueueLifecycleEvent[] = [];
          const invariantErrors: string[] = [];

          const recordViolation = (message: string): void => {
            invariantErrors.push(message);
          };

          const queueRef: { current?: ThreadTurnQueue } = {};
          const providerConcurrency = new ProviderConcurrencyScheduler({
            initialPolicies: {
              [BACKEND]: {
                provider: BACKEND,
                mode: "inherit_policy",
                maxConcurrentTurns: initialCap,
              },
            },
            onAdmitted: (entries) => {
              for (const entry of entries) {
                const parsed = parseThreadIdentityKey(entry.threadKey);
                if (parsed && queueRef.current) {
                  queueRef.current.drainAdmittedSlot(parsed);
                } else {
                  providerConcurrency.releaseSlot(entry.provider, entry.threadKey, "cancelled");
                }
              }
            },
          });

          const nextStartOutcome = (): StartOutcome => {
            const outcome = startOutcomes[startOutcomeCursor % startOutcomes.length] ?? "ok";
            startOutcomeCursor += 1;
            return outcome;
          };

          const nextSteerOutcome = (): SteerOutcome => {
            const outcome = steerOutcomes[steerOutcomeCursor % steerOutcomes.length] ?? "ok";
            steerOutcomeCursor += 1;
            return outcome;
          };

          let pendingReleases = 0;
          const pendingBackgroundReleases: Promise<void>[] = [];
          const trackBackgroundRelease = (promise: Promise<void>): void => {
            pendingReleases += 1;
            pendingBackgroundReleases.push(
              promise.finally(() => {
                pendingReleases -= 1;
              }),
            );
          };

          const queue = new ThreadTurnQueue({
            providerConcurrency,
            now: () => nowMs,
            isThreadActive: ({ backend, threadId }) => {
              const key = buildThreadIdentityKey(backend, threadId);
              return externalActive.has(key) || activeBackendTurns.has(key);
            },
            hasActiveTurn: ({ backend, threadId }) =>
              activeBackendTurns.has(buildThreadIdentityKey(backend, threadId)),
            isDispatchHeld: () => dispatchHeld,
            isQuotaHeld: () => quotaHeld,
            prepareDispatch: (entry) => (refuseDispatchIds.has(entry.id) ? "refused-by-policy" : entry),
            prepareInput: (entry) => {
              if (!asyncPrepareInputIds.has(entry.id)) return undefined;
              return scheduler
                .schedule(Promise.resolve(), `prepareInput:${entry.id}`)
                .then(() => textInput(`refreshed:${entry.id}`));
            },
            reviewQueuedDispatch: (entry) => {
              if (!asyncReviewIds.has(entry.id)) return undefined;
              return scheduler.schedule(Promise.resolve(), `review:${entry.id}`);
            },
            canSteerThread: (entry) => {
              const key = buildThreadIdentityKey(entry.backend, entry.threadId);
              return activeBackendTurns.has(key);
            },
            prepareSteer: async (entry) => {
              const key = buildThreadIdentityKey(entry.backend, entry.threadId);
              const targetTurnId = activeBackendTurns.get(key);
              if (!targetTurnId) return undefined;
              await scheduler.schedule(Promise.resolve(), `prepareSteer:${entry.id}`);
              if (activeBackendTurns.get(key) !== targetTurnId) return undefined;
              return async (delivery) => {
                await scheduler.schedule(Promise.resolve(), `steerTurn:${delivery.id}`);
                const outcome = nextSteerOutcome();
                if (outcome === "retry") return "retry";
                if (outcome === "none") return undefined;
                if (outcome === "error") throw new Error("steer-failed");
                const liveTurnId = activeBackendTurns.get(key);
                if (!liveTurnId) return undefined;
                const memberIds = delivery.deliveredEntryIds ?? [delivery.id];
                for (const id of memberIds) {
                  if (startedEntries.has(id)) {
                    recordViolation(`Double delivery of entry ${id} via steerTurn`);
                  }
                  startedEntries.set(id, { turnId: liveTurnId, kind: "steer" });
                }
                return { backend: delivery.backend, threadId: delivery.threadId, turnId: liveTurnId };
              };
            },
            startTurn: async (entry) => {
              const key = buildThreadIdentityKey(entry.backend, entry.threadId);
              if (activeBackendTurns.has(key)) {
                recordViolation(
                  `Double startTurn on ${key}: entry ${entry.id} started while ${activeBackendTurns.get(key)} is active`,
                );
              }
              const turnId = `turn-${nextTurnNum++}`;
              const outcome = nextStartOutcome();

              await scheduler.schedule(Promise.resolve(), `startTurn:begin:${entry.id}`);

              if (outcome === "busy") {
                throw new ThreadTurnQueueDispatchBusy("thread-busy");
              }
              if (outcome === "deferred") {
                throw new ThreadTurnQueueDispatchDeferred(nowMs + 60_000);
              }
              if (outcome === "cancelled") {
                throw new ThreadTurnQueueDispatchCancelled("goal-cancelled");
              }
              if (outcome === "error") {
                throw new Error("provider-start-error");
              }

              // Re-check mutual exclusion right when backend accepts the turn
              if (activeBackendTurns.has(key)) {
                recordViolation(
                  `Concurrent backend turn accepted on ${key}: ${turnId} overlapped ${activeBackendTurns.get(key)}`,
                );
              }
              activeBackendTurns.set(key, turnId);

              const memberIds = entry.deliveredEntryIds ?? [entry.id];
              for (const id of memberIds) {
                if (failureProtectedEntries.has(id)) {
                  recordViolation(`Entry ${id} auto-started after turn/failed without explicit release`);
                }
                if (startedEntries.has(id)) {
                  recordViolation(`Entry ${id} accepted twice by startTurn`);
                }
                startedEntries.set(id, {
                  turnId,
                  kind: "start",
                  text: memberIds.length === 1 ? firstText(entry.input) : undefined,
                });
              }

              if (outcome === "early_complete" || outcome === "early_fail") {
                // Backend emits terminal BEFORE startTurn resolves!
                activeBackendTurns.delete(key);
                terminatedTurns.add(turnId);
                const status = outcome === "early_fail" ? "turn/failed" : "turn/completed";
                if (outcome === "early_fail") {
                  for (const queued of queue.getQueuedEntries({ backend: entry.backend, threadId: entry.threadId })) {
                    failureProtectedEntries.add(queued.id);
                  }
                }
                trackBackgroundRelease(
                  queue.releaseThread({
                    backend: entry.backend,
                    threadId: entry.threadId,
                    turnId,
                    status,
                    ...(outcome === "early_fail" ? { errorMessage: "early-turn-failed" } : {}),
                  }),
                );
                await scheduler.schedule(Promise.resolve(), `startTurn:ackAfterEarly:${entry.id}`);
              } else if (outcome === "instant_complete_on_microtask") {
                // Backend emits terminal right after started publication, racing with
                // releaseThread's outer finally releasing `releasingKeys`.
                trackBackgroundRelease(
                  scheduler
                    .schedule(Promise.resolve(), `startTurn:microtaskComplete:${entry.id}`)
                    .then(async () => {
                      if (activeBackendTurns.get(key) !== turnId) return;
                      activeBackendTurns.delete(key);
                      terminatedTurns.add(turnId);
                      await queue.releaseThread({
                        backend: entry.backend,
                        threadId: entry.threadId,
                        turnId,
                        status: "turn/completed",
                      });
                    }),
                );
              }

              return { backend: entry.backend, threadId: entry.threadId, turnId };
            },
            onLifecycle: async (event) => {
              await scheduler.schedule(Promise.resolve(), `lifecycle:${event.type}:${event.entry.id}`);
              lifecycleEvents.push(event);
              if (event.type === "cancelled") {
                cancelledEntries.add(event.entry.id);
              } else if (event.type === "started") {
                if (cancelledEntries.has(event.entry.id)) {
                  recordViolation(`Entry ${event.entry.id} received started after cancelled`);
                }
              } else if (event.type === "terminal") {
                const count = (terminalCountByEntry.get(event.entry.id) ?? 0) + 1;
                terminalCountByEntry.set(event.entry.id, count);
                if (count > 1) {
                  recordViolation(`Entry ${event.entry.id} received duplicate terminal (${count})`);
                }
                const startSeenBefore = lifecycleEvents.some(
                  (prior) => prior.type === "started" && prior.entry.id === event.entry.id,
                );
                if (!startSeenBefore) {
                  recordViolation(`Entry ${event.entry.id} received terminal before started`);
                }
                if (asyncPrepareInputIds.has(event.entry.id)) {
                  const text = firstText(event.entry.input);
                  if (text !== `refreshed:${event.entry.id}`) {
                    recordViolation(
                      `Entry ${event.entry.id} terminal event had stale input "${text}" instead of refreshed input`,
                    );
                  }
                }
              }
            },
          });
          queueRef.current = queue;

          const checkStructuralInvariants = (): void => {
            for (const threadId of THREAD_IDS) {
              const queued = queue.getQueuedEntries({ backend: BACKEND, threadId });
              const ids = new Set<string>();
              for (const entry of queued) {
                if (ids.has(entry.id)) {
                  recordViolation(`Duplicate entry id ${entry.id} in FIFO for ${threadId}`);
                }
                ids.add(entry.id);
              }
            }
          };

          let pendingOps = 0;
          const opPromises: Promise<void>[] = [];

          const spawnOp = (label: string, fn: () => Promise<void> | void): void => {
            pendingOps += 1;
            const promise = scheduler
              .schedule(Promise.resolve(), label)
              .then(async () => {
                try {
                  await fn();
                  checkStructuralInvariants();
                } catch {
                  // Expected domain rejections (e.g., ThreadTurnQueueDispatchRefused / provider error)
                } finally {
                  pendingOps -= 1;
                }
              });
            opPromises.push(promise);
          };

          const pickQueued = (threadId: SimThreadId, pick: number): ThreadTurnQueueEntry | undefined => {
            const entries = queue.getQueuedEntries({ backend: BACKEND, threadId });
            if (entries.length === 0) return undefined;
            return entries[pick % entries.length];
          };

          for (const [index, op] of ops.entries()) {
            spawnOp(`op:${index}:${op.kind}`, async () => {
              const thread = "thread" in op ? op.thread : THREAD_IDS[0];
              const key = buildThreadIdentityKey(BACKEND, thread);

              switch (op.kind) {
                case "submit": {
                  const id = `e-${nextEntryNum++}`;
                  if (op.refuseDispatch) refuseDispatchIds.add(id);
                  if (op.asyncPrepareInput) asyncPrepareInputIds.add(id);
                  if (op.reviewAsync) asyncReviewIds.add(id);
                  await queue.submit({
                    id,
                    backend: BACKEND,
                    threadId: thread,
                    origin: op.mode === "agent" ? "automation" : "manual",
                    ...(op.mode === "agent"
                      ? { messageOrigin: { kind: "agent" as const } }
                      : op.mode === "review_auto_fix"
                        ? {
                            messageOrigin: {
                              kind: "pwragent" as const,
                              reviewAutoFix: { reviewId: `r-${id}`, findingCount: 1 },
                            },
                          }
                        : {}),
                    input: textInput(`msg:${id}`),
                  });
                  break;
                }
                case "submitSteer": {
                  const id = `s-${nextEntryNum++}`;
                  if (op.asyncPrepareInput) asyncPrepareInputIds.add(id);
                  await queue.submitSteer(
                    {
                      id,
                      backend: BACKEND,
                      threadId: thread,
                      origin: op.combinable ? "automation" : "manual",
                      ...(op.combinable ? { messageOrigin: { kind: "agent" as const } } : {}),
                      input: textInput(`steer:${id}`),
                    },
                    { deferStart: op.deferStart },
                  );
                  break;
                }
                case "submitHeld": {
                  const id = `h-${nextEntryNum++}`;
                  await queue.submitHeld(
                    {
                      id,
                      backend: BACKEND,
                      threadId: thread,
                      origin: "manual",
                      input: textInput(`held:${id}`),
                    },
                    op.reason,
                  );
                  break;
                }
                case "submitProjectHeld": {
                  const id = `p-${nextEntryNum++}`;
                  await queue.submitProjectHeld(
                    {
                      id,
                      backend: BACKEND,
                      threadId: thread,
                      origin: "automation",
                      input: textInput(`proj-held:${id}`),
                    },
                    {
                      reason: "Project paused",
                      projectHold: {
                        directoryKey: "directory:/tmp/proj",
                        source: "monitor",
                        summary: "Paused project wake",
                      },
                    },
                  );
                  break;
                }
                case "setQuotaHeld": {
                  quotaHeld = op.held;
                  if (!quotaHeld) {
                    for (const t of THREAD_IDS) {
                      for (const queued of queue.getQueuedEntries({ backend: BACKEND, threadId: t })) {
                        failureProtectedEntries.delete(queued.id);
                      }
                      await queue.releaseHold(
                        { backend: BACKEND, threadId: t },
                        (reason) => reason === QUOTA_HOLD_REASON,
                      );
                    }
                  }
                  break;
                }
                case "submitIfIdle": {
                  const id = `i-${nextEntryNum++}`;
                  await queue.submitIfIdle(
                    {
                      id,
                      backend: BACKEND,
                      threadId: thread,
                      origin: "manual",
                      input: textInput(`idle:${id}`),
                    },
                    { bypassWaitingQueue: op.bypassWaitingQueue },
                  );
                  break;
                }
                case "cancel": {
                  const entry = pickQueued(thread, op.pick);
                  if (entry) {
                    queue.cancelEntryWithDisposition(entry.id, "user-cancelled");
                  }
                  break;
                }
                case "setPaused": {
                  const entry = pickQueued(thread, op.pick);
                  if (entry) {
                    await queue.setEntryPaused(entry.id, op.paused);
                  }
                  break;
                }
                case "move": {
                  const entries = queue.getQueuedEntries({ backend: BACKEND, threadId: thread });
                  if (entries.length >= 2) {
                    const from = entries[op.fromPick % entries.length]!;
                    const targetIdx = op.toPick % (entries.length + 1);
                    const anchor = targetIdx < entries.length ? entries[targetIdx]!.id : undefined;
                    await queue.moveEntry(from.id, anchor);
                  }
                  break;
                }
                case "releaseEntry": {
                  const entry = pickQueued(thread, op.pick);
                  if (entry) {
                    for (const queued of queue.getQueuedEntries({ backend: BACKEND, threadId: thread })) {
                      failureProtectedEntries.delete(queued.id);
                    }
                    await queue.releaseEntryWithDisposition(entry.id);
                  }
                  break;
                }
                case "startNow": {
                  const entry = pickQueued(thread, op.pick);
                  if (entry) {
                    await queue.startNow(entry.id);
                  }
                  break;
                }
                case "releaseHold": {
                  if (op.reason === "all") {
                    for (const queued of queue.getQueuedEntries({ backend: BACKEND, threadId: thread })) {
                      failureProtectedEntries.delete(queued.id);
                    }
                  }
                  await queue.releaseHold(
                    { backend: BACKEND, threadId: thread },
                    (reason) => op.reason === "all" || reason === op.reason,
                  );
                  break;
                }
                case "completeTurn": {
                  const activeTurnId = activeBackendTurns.get(key);
                  if (op.status === "idle_unidentified") {
                    if (activeTurnId) {
                      activeBackendTurns.delete(key);
                    }
                    await queue.releaseThread({ backend: BACKEND, threadId: thread });
                  } else if (op.status === "idle_then_failed") {
                    if (activeTurnId) {
                      activeBackendTurns.delete(key);
                      terminatedTurns.add(activeTurnId);
                      for (const queued of queue.getQueuedEntries({ backend: BACKEND, threadId: thread })) {
                        failureProtectedEntries.add(queued.id);
                      }
                      const idlePromise = queue.releaseThread({ backend: BACKEND, threadId: thread });
                      const failPromise = queue.releaseThread({
                        backend: BACKEND,
                        threadId: thread,
                        turnId: activeTurnId,
                        status: "turn/failed",
                        errorMessage: "turn-failed-after-idle",
                      });
                      await Promise.all([idlePromise, failPromise]);
                    }
                  } else if (activeTurnId) {
                    activeBackendTurns.delete(key);
                    terminatedTurns.add(activeTurnId);
                    if (op.status === "turn/failed") {
                      for (const queued of queue.getQueuedEntries({ backend: BACKEND, threadId: thread })) {
                        failureProtectedEntries.add(queued.id);
                      }
                    }
                    await queue.releaseThread({
                      backend: BACKEND,
                      threadId: thread,
                      turnId: activeTurnId,
                      status: op.status,
                      ...(op.status === "turn/failed" ? { errorMessage: "turn-failed" } : {}),
                    });
                  }
                  break;
                }
                case "yieldMacrotask": {
                  await new Promise<void>((resolve) => setImmediate(resolve));
                  break;
                }
                case "setCap": {
                  providerConcurrency.setCap(BACKEND, op.cap);
                  break;
                }
                case "setDispatchHeld": {
                  dispatchHeld = op.held;
                  if (!dispatchHeld) queue.drainAll();
                  break;
                }
                case "setExternalActive": {
                  if (op.active) {
                    externalActive.add(key);
                  } else {
                    externalActive.delete(key);
                    queue.scheduleThreadDrain({ backend: BACKEND, threadId: thread });
                  }
                  break;
                }
                case "clockJump": {
                  nowMs += op.deltaMs;
                  break;
                }
              }
            });
          }

          try {
            // Phase 1: run all generated operations under fc.scheduler
            await drainSchedulerUntil(
              scheduler,
              () => pendingOps === 0 && pendingReleases === 0 && scheduler.count() === 0,
            );
            await Promise.all(opPromises);
            await Promise.allSettled(pendingBackgroundReleases);

            // Phase 2: lift ONLY external gates that were actually held (do not
            // call a blanket drainAll() that would mask internal lost wakeups!)
            if (quotaHeld) {
              quotaHeld = false;
            }
            if (dispatchHeld) {
              dispatchHeld = false;
              queue.drainAll();
            }
            if (externalActive.size > 0) {
              const previouslyActive = [...externalActive];
              externalActive.clear();
              for (const key of previouslyActive) {
                const parsed = parseThreadIdentityKey(key);
                if (parsed) queue.scheduleThreadDrain(parsed);
              }
            }
            if (providerConcurrency.statusForProvider(BACKEND).effectiveCap === 0) {
              providerConcurrency.setCap(BACKEND, Math.max(initialCap, 1));
            }

            for (let round = 0; round < 30; round += 1) {
              await drainSchedulerUntil(
                scheduler,
                () => scheduler.count() === 0 && !queue.hasDispatchInProgress() || activeBackendTurns.size > 0,
              );
              if (activeBackendTurns.size === 0 && !queue.hasDispatchInProgress() && scheduler.count() === 0) {
                // One extra macrotask tick for any pending setImmediate drain
                await new Promise<void>((resolve) => setImmediate(resolve));
                if (activeBackendTurns.size === 0 && !queue.hasDispatchInProgress() && scheduler.count() === 0) {
                  break;
                }
              }
              const toFinish = [...activeBackendTurns.entries()];
              for (const [key, turnId] of toFinish) {
                activeBackendTurns.delete(key);
                terminatedTurns.add(turnId);
                const parsed = parseThreadIdentityKey(key)!;
                trackBackgroundRelease(
                  queue.releaseThread({
                    backend: parsed.backend,
                    threadId: parsed.threadId,
                    turnId,
                    status: "turn/completed",
                  }),
                );
              }
              await drainSchedulerUntil(
                scheduler,
                () => pendingReleases === 0 && scheduler.count() === 0,
              );
            }
            await drainSchedulerUntil(
              scheduler,
              () => pendingReleases === 0 && scheduler.count() === 0,
            );
            await Promise.allSettled(pendingBackgroundReleases);

            // --- Universal Quiescence Invariants ---
            // Invariant I0: no mid-run invariant violations
            expect(invariantErrors).toEqual([]);

            // Invariant I1a: Zero leaked provider concurrency slots at quiescence
            const status = providerConcurrency.statusForProvider(BACKEND);
            expect(
              status.inFlightCount,
              `Leaked provider concurrency slots: inFlight=${JSON.stringify([...(providerConcurrency.getState().inFlightByProvider.get(BACKEND) ?? [])])}`,
            ).toBe(0);

            // Invariant I1b: Zero orphaned wait entries in providerConcurrency
            const allQueuedIds = new Set<string>();
            const unheldUnpausedQueuedIds = new Set<string>();
            for (const threadId of THREAD_IDS) {
              for (const entry of queue.getQueuedEntries({ backend: BACKEND, threadId })) {
                allQueuedIds.add(entry.id);
                if (!entry.paused && !entry.manualReleaseRequired) {
                  unheldUnpausedQueuedIds.add(entry.id);
                }
              }
            }
            for (const waiting of providerConcurrency.listWaitingForProvider(BACKEND)) {
              expect(
                allQueuedIds.has(waiting.id),
                `Orphaned providerConcurrency wait entry ${waiting.id} is no longer queued`,
              ).toBe(true);
              expect(
                unheldUnpausedQueuedIds.has(waiting.id),
                `ProviderConcurrency wait entry ${waiting.id} is paused or manually held`,
              ).toBe(true);
            }

            // Invariant I3: Liveness — no unheld, unpaused head entry stranded in an idle thread
            for (const threadId of THREAD_IDS) {
              const queued = queue.getQueuedEntries({ backend: BACKEND, threadId });
              const firstWaiting = queued.find((entry) => !entry.paused);
              if (firstWaiting) {
                expect(
                  firstWaiting.manualReleaseRequired,
                  `Stranded unheld waiting entry ${firstWaiting.id} in idle thread ${threadId} (queue=${JSON.stringify(queued.map((e) => ({ id: e.id, paused: e.paused, held: e.manualReleaseRequired, reason: e.holdReason })))})`,
                ).toBe(true);
              }
            }

            // Invariant I4: Every startTurn-accepted entry received exactly one terminal event
            for (const [entryId, info] of startedEntries) {
              if (info.kind === "start" && terminatedTurns.has(info.turnId)) {
                expect(
                  terminalCountByEntry.get(entryId) ?? 0,
                  `Start-accepted entry ${entryId} (turn ${info.turnId}) missing terminal event`,
                ).toBe(1);
              }
            }

            // Invariant I5: No queue is stuck in hasDispatchInProgress() at quiescence
            expect(queue.hasDispatchInProgress()).toBe(false);
          } finally {
            queue.close();
          }
        },
      ),
      { numRuns: dstRunCount(60) },
    );
  });

  it("releases provider concurrency slot and preserves refreshed prepareInput on early terminal before startTurn resolves", async () => {
    const events: ThreadTurnQueueLifecycleEvent[] = [];
    const providerConcurrency = new ProviderConcurrencyScheduler({
      initialPolicies: {
        [BACKEND]: { provider: BACKEND, mode: "inherit_policy", maxConcurrentTurns: 1 },
      },
    });
    const queueRef: { current?: ThreadTurnQueue } = {};
    const queue = new ThreadTurnQueue({
      providerConcurrency,
      prepareInput: async (entry) => textInput(`refreshed:${entry.id}`),
      startTurn: async (entry) => {
        await queueRef.current?.releaseThread({
          backend: entry.backend,
          threadId: entry.threadId,
          turnId: `turn-${entry.id}`,
          status: "turn/completed",
        });
        return { backend: entry.backend, threadId: entry.threadId, turnId: `turn-${entry.id}` };
      },
      onLifecycle: (event) => {
        events.push(event);
      },
    });
    queueRef.current = queue;
    try {
      const result = await queue.submit({
        id: "early-1",
        backend: BACKEND,
        threadId: "t1",
        origin: "manual",
        input: textInput("stale"),
      });
      expect(result.status).toBe("started");
      expect(providerConcurrency.statusForProvider(BACKEND).inFlightCount).toBe(0);
      expect(events.map((event) => event.type)).toEqual(["started", "terminal"]);
      expect(firstText(events[0]!.entry.input)).toBe("refreshed:early-1");
      expect(firstText(events[1]!.entry.input)).toBe("refreshed:early-1");
    } finally {
      queue.close();
    }
  });

  it("buffers unidentified idle release during started publication so terminal never precedes started and late turn/failed still installs failure hold", async () => {
    const eventOrder: string[] = [];
    const startedIds: string[] = [];
    let releaseStarted!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      releaseStarted = resolve;
    });
    let releaseTerminal!: () => void;
    const terminalGate = new Promise<void>((resolve) => {
      releaseTerminal = resolve;
    });
    let terminalEnteredCount = 0;
    let terminalEntered!: () => void;
    const terminalEnteredPromise = new Promise<void>((resolve) => {
      terminalEntered = resolve;
    });

    let activeReviewDuringTerminalExclude: boolean | undefined;
    let activeReviewDuringTerminalInclude: boolean | undefined;
    const queueRef: { current?: ThreadTurnQueue } = {};
    const queue = new ThreadTurnQueue({
      startTurn: async (entry) => {
        startedIds.push(entry.id);
        return { backend: BACKEND, threadId: "t1", turnId: `turn-${entry.id}` };
      },
      onLifecycle: async (event) => {
        if (event.type === "started" && event.entry.id === "e1") {
          await startedGate;
        }
        if (event.type === "terminal" && event.entry.id === "e1") {
          activeReviewDuringTerminalExclude = queueRef.current?.hasActiveReviewAutoFix(
            { backend: BACKEND, threadId: "t1" },
            { includePublishingTerminal: false },
          );
          activeReviewDuringTerminalInclude = queueRef.current?.hasActiveReviewAutoFix(
            { backend: BACKEND, threadId: "t1" },
            { includePublishingTerminal: true },
          );
          terminalEnteredCount += 1;
          terminalEntered();
          await terminalGate;
        }
        eventOrder.push(`${event.type}:${event.entry.id}`);
      },
    });
    queueRef.current = queue;
    try {
      const submit1 = queue.submit({
        id: "e1",
        backend: BACKEND,
        threadId: "t1",
        origin: "manual",
        messageOrigin: {
          kind: "pwragent",
          reviewAutoFix: { reviewId: "rev-1", findingCount: 1 },
        },
        input: textInput("first"),
      });
      await Promise.resolve();
      await queue.submit({
        id: "e2",
        backend: BACKEND,
        threadId: "t1",
        origin: "manual",
        input: textInput("second"),
      });

      // Unidentified status->idle arrives while e1's started publication is still awaiting.
      const idleRelease = queue.releaseThread({ backend: BACKEND, threadId: "t1" });
      await Promise.resolve();
      expect(terminalEnteredCount).toBe(0);

      releaseStarted();
      await idleRelease;
      await terminalEnteredPromise;

      expect(activeReviewDuringTerminalExclude).toBe(false);
      expect(activeReviewDuringTerminalInclude).toBe(true);

      // Authoritative turn/failed arrives while buffered idle release is settling e1.
      await queue.releaseThread({
        backend: BACKEND,
        threadId: "t1",
        turnId: "turn-e1",
        status: "turn/failed",
        errorMessage: "Late failure during idle settle",
      });
      releaseTerminal();
      await submit1;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(eventOrder.indexOf("started:e1")).toBeGreaterThanOrEqual(0);
      expect(eventOrder.indexOf("terminal:e1")).toBeGreaterThan(eventOrder.indexOf("started:e1"));
      expect(startedIds).toEqual(["e1"]);
      const queued = queue.getQueuedEntries({ backend: BACKEND, threadId: "t1" });
      expect(queued).toHaveLength(1);
      expect(queued[0]?.manualReleaseRequired).toBe(true);
      expect(queued[0]?.holdReason).toBe("Late failure during idle settle");
    } finally {
      queue.close();
    }
  });

  it("releases pre-admitted slot on non-turn blockers, retains it for external active turns, and consumes it on direct submit failure", async () => {
    const externalBlockers = new Set<string>();
    const activeTurnThreads = new Set<string>();
    let failNextStartAfterMacrotask = false;
    const queueRef: { current?: ThreadTurnQueue } = {};
    const providerConcurrency = new ProviderConcurrencyScheduler({
      initialPolicies: {
        [BACKEND]: { provider: BACKEND, mode: "inherit_policy", maxConcurrentTurns: 1 },
      },
      onAdmitted: (entries) => {
        for (const entry of entries) {
          const parsed = parseThreadIdentityKey(entry.threadKey);
          if (parsed) queueRef.current?.drainAdmittedSlot(parsed);
        }
      },
    });
    const queue = new ThreadTurnQueue({
      providerConcurrency,
      isThreadActive: ({ backend, threadId }) =>
        externalBlockers.has(buildThreadIdentityKey(backend, threadId))
        || activeTurnThreads.has(buildThreadIdentityKey(backend, threadId)),
      hasActiveTurn: ({ backend, threadId }) =>
        activeTurnThreads.has(buildThreadIdentityKey(backend, threadId)),
      startTurn: async (entry) => {
        if (failNextStartAfterMacrotask) {
          failNextStartAfterMacrotask = false;
          // Yield a macrotask so drainAdmittedSlot's scheduled startNext runs while
          // this direct submit is still in `admissions` (exposing any missing
          // preAdmittedSlots consumption in tryAcquireConcurrencySlot).
          await new Promise<void>((resolve) => setImmediate(resolve));
          throw new Error("provider-failed");
        }
        activeTurnThreads.add(buildThreadIdentityKey(entry.backend, entry.threadId));
        return { backend: entry.backend, threadId: entry.threadId, turnId: `turn-${entry.id}` };
      },
    });
    queueRef.current = queue;
    try {
      const threadAKey = buildThreadIdentityKey(BACKEND, "thread-a");
      const threadBKey = buildThreadIdentityKey(BACKEND, "thread-b");

      // 1. Non-turn active blocker (e.g. checkout restore / workspace move) blocks thread-a.
      await queue.submit({ id: "b1", backend: BACKEND, threadId: "thread-b", origin: "manual", input: textInput("b1") });
      await queue.submit({ id: "a1", backend: BACKEND, threadId: "thread-a", origin: "manual", input: textInput("a1") });
      expect(providerConcurrency.statusForProvider(BACKEND).queuedCount).toBe(1);

      externalBlockers.add(threadAKey);
      activeTurnThreads.delete(threadBKey);
      await queue.releaseThread({
        backend: BACKEND,
        threadId: "thread-b",
        turnId: "turn-b1",
        status: "turn/completed",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      // Pre-admitted slot on thread-a must have been released instead of leaking.
      expect(providerConcurrency.statusForProvider(BACKEND).inFlightCount).toBe(0);

      // 2. External active turn starts on thread-a before drainAdmittedSlot's setImmediate runs:
      //    releasePreAdmittedSlot must NOT evict the live external turn's slot!
      externalBlockers.delete(threadAKey);
      providerConcurrency.markInFlight(BACKEND, threadAKey);
      queue.drainAdmittedSlot({ backend: BACKEND, threadId: "thread-a" });
      activeTurnThreads.add(threadAKey);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(providerConcurrency.isThreadInFlight(BACKEND, threadAKey)).toBe(true);
      expect(providerConcurrency.statusForProvider(BACKEND).inFlightCount).toBe(1);
      // Clean up external turn as turnState.onTurnUnregistered would.
      activeTurnThreads.delete(threadAKey);
      providerConcurrency.releaseSlot(BACKEND, threadAKey, "completed");
      expect(providerConcurrency.statusForProvider(BACKEND).inFlightCount).toBe(0);

      // 3. Cancel a1 and submit a2 directly while pre-admitted slot is pending before setImmediate.
      //    startTurn yields a macrotask before failing so drainAdmittedSlot's drain runs while
      //    a2 is still in admissions; without tryAcquireConcurrencySlot consuming preAdmittedSlots,
      //    a2 would leave the slot permanently leaked.
      queue.cancelEntry("a1", "cancelled");
      providerConcurrency.markInFlight(BACKEND, threadAKey);
      queue.drainAdmittedSlot({ backend: BACKEND, threadId: "thread-a" });
      failNextStartAfterMacrotask = true;
      await expect(
        queue.submit({ id: "a2", backend: BACKEND, threadId: "thread-a", origin: "manual", input: textInput("a2") }),
      ).rejects.toThrow("provider-failed");
      expect(providerConcurrency.statusForProvider(BACKEND).inFlightCount).toBe(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(providerConcurrency.statusForProvider(BACKEND).inFlightCount).toBe(0);
    } finally {
      queue.close();
    }
  });

  it("preserves turn/failed failure hold when identified failure arrives while an unidentified idle release is settling", async () => {
    const started: string[] = [];
    let releaseTerminalObserver!: () => void;
    const terminalObserverGate = new Promise<void>((resolve) => {
      releaseTerminalObserver = resolve;
    });
    const queue = new ThreadTurnQueue({
      startTurn: async (entry) => {
        started.push(entry.id);
        return { backend: BACKEND, threadId: "t1", turnId: `turn-${entry.id}` };
      },
      onLifecycle: async (event) => {
        if (event.type === "terminal" && event.entry.id === "e1") {
          await terminalObserverGate;
        }
      },
    });
    try {
      await queue.submit({ id: "e1", backend: BACKEND, threadId: "t1", origin: "manual", input: textInput("first") });
      await queue.submit({ id: "e2", backend: BACKEND, threadId: "t1", origin: "manual", input: textInput("second") });

      // Unidentified status->idle arrives first and pauses in terminal observer.
      const idleRelease = queue.releaseThread({ backend: BACKEND, threadId: "t1" });
      // Before idle release finishes settling, the authoritative turn/failed arrives.
      const failRelease = queue.releaseThread({
        backend: BACKEND,
        threadId: "t1",
        turnId: "turn-e1",
        status: "turn/failed",
        errorMessage: "Turn 1 failed",
      });
      releaseTerminalObserver();
      await Promise.all([idleRelease, failRelease]);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(started).toEqual(["e1"]);
      const queued = queue.getQueuedEntries({ backend: BACKEND, threadId: "t1" });
      expect(queued).toHaveLength(1);
      expect(queued[0]?.id).toBe("e2");
      expect(queued[0]?.manualReleaseRequired).toBe(true);
      expect(queued[0]?.holdReason).toBe("Turn 1 failed");
    } finally {
      queue.close();
    }
  });

  it("settles identified terminal for a distinct active turn arriving while prior releaseThread is awaiting reviewQueuedDispatch", async () => {
    const started: string[] = [];
    const terminals: string[] = [];
    let activeTurnId: string | undefined;
    let releaseReview!: () => void;
    const reviewGate = new Promise<void>((resolve) => {
      releaseReview = resolve;
    });
    let reviewStarted!: () => void;
    const reviewStartedPromise = new Promise<void>((resolve) => {
      reviewStarted = resolve;
    });

    const providerConcurrency = new ProviderConcurrencyScheduler({
      initialPolicies: {
        [BACKEND]: { provider: BACKEND, mode: "inherit_policy", maxConcurrentTurns: 2 },
      },
    });

    const queue = new ThreadTurnQueue({
      providerConcurrency,
      isThreadActive: () => activeTurnId !== undefined,
      reviewQueuedDispatch: (entry) => {
        if (entry.id !== "e2") return undefined;
        reviewStarted();
        return reviewGate;
      },
      startTurn: async (entry) => {
        started.push(entry.id);
        activeTurnId = `turn-${entry.id}`;
        return { backend: BACKEND, threadId: "t1", turnId: activeTurnId };
      },
      onLifecycle: (event) => {
        if (event.type === "terminal") terminals.push(event.entry.id);
      },
    });
    try {
      await queue.submit({ id: "e1", backend: BACKEND, threadId: "t1", origin: "manual", input: textInput("first") });
      await queue.submit({ id: "e2", backend: BACKEND, threadId: "t1", origin: "manual", input: textInput("second") });

      // Turn 1 finishes; releaseThread enters startNext(t1) and awaits reviewQueuedDispatch(e2).
      activeTurnId = undefined;
      const release1 = queue.releaseThread({
        backend: BACKEND,
        threadId: "t1",
        turnId: "turn-e1",
        status: "turn/completed",
      });
      await reviewStartedPromise;

      // While release1 still holds releasingCounts across reviewQueuedDispatch(e2),
      // an urgent review Auto-fix starts via submitIfIdle(bypassWaitingQueue) and completes.
      const urgent = await queue.submitIfIdle(
        { id: "autofix", backend: BACKEND, threadId: "t1", origin: "manual", input: textInput("fix") },
        { bypassWaitingQueue: true },
      );
      expect(urgent.status).toBe("started");
      activeTurnId = undefined;
      await queue.releaseThread({
        backend: BACKEND,
        threadId: "t1",
        turnId: "turn-autofix",
        status: "turn/completed",
      });

      releaseReview();
      await release1;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(terminals).toContain("autofix");
      expect(started).toEqual(["e1", "autofix", "e2"]);
      activeTurnId = undefined;
      await queue.releaseThread({
        backend: BACKEND,
        threadId: "t1",
        turnId: "turn-e2",
        status: "turn/completed",
      });
      expect(providerConcurrency.statusForProvider(BACKEND).inFlightCount).toBe(0);
    } finally {
      queue.close();
    }
  });

  it("schedules a drain when cancelling a held entry behind a paused entry", async () => {
    const antigravityStarted: string[] = [];
    const agQueue = new ThreadTurnQueue({
      isQuotaHeld: (_backend, entry) => entry.model === "limited-model",
      startTurn: async (entry) => {
        antigravityStarted.push(entry.id);
        return { backend: "acp:antigravity", threadId: "t1", turnId: `turn-${entry.id}` };
      },
    });
    try {
      await agQueue.submitProjectHeld(
        { id: "paused-0", backend: "acp:antigravity", threadId: "t1", origin: "automation", input: textInput("p0") },
        {
          reason: "Paused project",
          projectHold: { directoryKey: "directory:/tmp/p", source: "monitor", summary: "paused" },
        },
      );
      await agQueue.submit({
        id: "held-1",
        backend: "acp:antigravity",
        threadId: "t1",
        origin: "manual",
        model: "limited-model",
        input: textInput("h1"),
      });
      await agQueue.submit({
        id: "waiting-2",
        backend: "acp:antigravity",
        threadId: "t1",
        origin: "manual",
        model: "healthy-model",
        input: textInput("w2"),
      });
      expect(antigravityStarted).toEqual([]);

      // Cancel held-1 at index 1 (behind paused-0 at index 0).
      agQueue.cancelEntry("held-1", "cancelled");
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(antigravityStarted).toEqual(["waiting-2"]);
    } finally {
      agQueue.close();
    }
  });

  it("cancels orphaned concurrency waits when steering and re-checks cap if a pre-admitted slot was released during reviewQueuedDispatch", async () => {
    const activeThreads = new Set<string>();
    const started: string[] = [];
    let releaseReview!: () => void;
    const reviewGate = new Promise<void>((resolve) => {
      releaseReview = resolve;
    });
    let reviewStarted!: () => void;
    const reviewStartedPromise = new Promise<void>((resolve) => {
      reviewStarted = resolve;
    });
    const queueRef: { current?: ThreadTurnQueue } = {};
    const providerConcurrency = new ProviderConcurrencyScheduler({
      initialPolicies: {
        [BACKEND]: { provider: BACKEND, mode: "inherit_policy", maxConcurrentTurns: 1 },
      },
      onAdmitted: (entries) => {
        for (const entry of entries) {
          const parsed = parseThreadIdentityKey(entry.threadKey);
          if (parsed) queueRef.current?.drainAdmittedSlot(parsed);
        }
      },
    });
    const queue = new ThreadTurnQueue({
      providerConcurrency,
      isThreadActive: ({ backend, threadId }) =>
        activeThreads.has(buildThreadIdentityKey(backend, threadId)),
      canSteerThread: ({ backend, threadId }) =>
        activeThreads.has(buildThreadIdentityKey(backend, threadId)),
      steerTurn: async (entry) => ({
        backend: entry.backend,
        threadId: entry.threadId,
        turnId: "steered-turn",
      }),
      reviewQueuedDispatch: (entry) => {
        if (entry.id !== "a1") return undefined;
        reviewStarted();
        return reviewGate;
      },
      startTurn: async (entry) => {
        started.push(entry.id);
        activeThreads.add(buildThreadIdentityKey(entry.backend, entry.threadId));
        return { backend: entry.backend, threadId: entry.threadId, turnId: `turn-${entry.id}` };
      },
    });
    queueRef.current = queue;
    try {
      // Part 1: steer after concurrency wait cancels wait entry instead of leaving it orphaned.
      await queue.submit({ id: "b1", backend: BACKEND, threadId: "thread-b", origin: "manual", input: textInput("b1") });
      await queue.submitSteer({ id: "s1", backend: BACKEND, threadId: "thread-a", origin: "manual", input: textInput("s1") });
      expect(providerConcurrency.waitStateForEntry("s1")).toBeDefined();
      // Thread-a becomes active externally (steerable); drain steers s1.
      activeThreads.add(buildThreadIdentityKey(BACKEND, "thread-a"));
      queue.scheduleThreadDrain({ backend: BACKEND, threadId: "thread-a" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(providerConcurrency.waitStateForEntry("s1")).toBeUndefined();
      activeThreads.delete(buildThreadIdentityKey(BACKEND, "thread-a"));

      // Part 2: a1 waits in concurrency queue; b1 finishes -> pre-admits a1 -> a1 enters reviewQueuedDispatch.
      await queue.submit({ id: "a1", backend: BACKEND, threadId: "thread-a", origin: "manual", input: textInput("a1") });
      activeThreads.delete(buildThreadIdentityKey(BACKEND, "thread-b"));
      await queue.releaseThread({ backend: BACKEND, threadId: "thread-b", turnId: "turn-b1", status: "turn/completed" });
      await reviewStartedPromise;

      // While a1 awaits reviewQueuedDispatch, autofix runs and finishes on thread-a,
      // releasing thread-a's slot, and thread-b grabs the cap=1 slot!
      const autofix = await queue.submitIfIdle(
        { id: "autofix", backend: BACKEND, threadId: "thread-a", origin: "manual", input: textInput("fix") },
        { bypassWaitingQueue: true },
      );
      expect(autofix.status).toBe("started");
      activeThreads.delete(buildThreadIdentityKey(BACKEND, "thread-a"));
      await queue.releaseThread({ backend: BACKEND, threadId: "thread-a", turnId: "turn-autofix", status: "turn/completed" });
      const b2 = await queue.submit({ id: "b2", backend: BACKEND, threadId: "thread-b", origin: "manual", input: textInput("b2") });
      expect(b2.status).toBe("started");
      expect(providerConcurrency.statusForProvider(BACKEND).inFlightCount).toBe(1);

      // Now a1's review completes: a1 must NOT bypass cap=1!
      releaseReview();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(started).toEqual(["b1", "autofix", "b2"]);
      expect(providerConcurrency.statusForProvider(BACKEND).inFlightCount).toBe(1);
      expect(providerConcurrency.waitStateForEntry("a1")).toBeDefined();

      // Completing b2 admits and starts a1 cleanly.
      activeThreads.delete(buildThreadIdentityKey(BACKEND, "thread-b"));
      await queue.releaseThread({ backend: BACKEND, threadId: "thread-b", turnId: "turn-b2", status: "turn/completed" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(started).toEqual(["b1", "autofix", "b2", "a1"]);
      activeThreads.delete(buildThreadIdentityKey(BACKEND, "thread-a"));
      await queue.releaseThread({ backend: BACKEND, threadId: "thread-a", turnId: "turn-a1", status: "turn/completed" });
      expect(providerConcurrency.statusForProvider(BACKEND).inFlightCount).toBe(0);
    } finally {
      queue.close();
    }
  });
});
