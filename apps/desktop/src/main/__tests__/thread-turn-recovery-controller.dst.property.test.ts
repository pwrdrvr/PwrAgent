import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { BackendRateLimitSummary } from "@pwragent/shared/contracts/backend";
import {
  TURN_RECOVERY_RATE_LIMIT_MAX_ATTEMPTS,
  TURN_RECOVERY_TRANSIENT_MAX_ATTEMPTS,
  type DesktopTurnRecoverySettings,
  type ThreadTurnRecoveryAction,
} from "@pwragent/shared/turn-recovery";
import {
  DEFAULT_TURN_RECOVERY_POLICY,
  stepTurnRecovery,
  type TurnRecoveryContext,
  type TurnRecoveryState,
} from "@pwragent/owner-core/turn-recovery-lifecycle";
import {
  ThreadTurnRecoveryController,
  type TurnRecoveryDispatchResult,
} from "../app-server/thread-turn-recovery-controller";

const BACKEND = "codex" as const;
const THREAD_ID = "thread-rec-1";

function dstRunCount(defaultRuns: number): number {
  const raw = process.env.MBT_RUNS;
  if (!raw) return defaultRuns;
  const count = Math.trunc(Number(raw));
  return Number.isFinite(count) && count >= 1 ? count : defaultRuns;
}

type ScheduledTimer = {
  id: number;
  fireAt: number;
  callback: () => void;
  cancelled: boolean;
};

class VirtualTimerWheel {
  nowMs: number;
  private nextId = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  constructor(initialMs = 1_700_000_000_000) {
    this.nowMs = initialMs;
  }

  now = (): number => this.nowMs;

  setTimer = (callback: () => void, delayMs: number): unknown => {
    const id = this.nextId++;
    const timer: ScheduledTimer = {
      id,
      fireAt: this.nowMs + Math.max(0, delayMs),
      callback,
      cancelled: false,
    };
    this.timers.set(id, timer);
    return id;
  };

  clearTimer = (handle: unknown): void => {
    const id = handle as number;
    const timer = this.timers.get(id);
    if (timer) {
      timer.cancelled = true;
      this.timers.delete(id);
    }
  };

  get activeCount(): number {
    return this.timers.size;
  }

  advance(deltaMs: number): number {
    this.nowMs += deltaMs;
    return this.fireDue();
  }

  fireDue(): number {
    let fired = 0;
    for (let guard = 0; guard < 100; guard += 1) {
      const due = [...this.timers.values()]
        .filter((t) => !t.cancelled && t.fireAt <= this.nowMs)
        .sort((a, b) => a.fireAt - b.fireAt || a.id - b.id)[0];
      if (!due) break;
      this.timers.delete(due.id);
      if (due.cancelled) continue;
      fired += 1;
      due.callback();
    }
    return fired;
  }
}

async function drainSchedulerUntil(
  scheduler: fc.Scheduler,
  done: () => boolean,
  maxSteps = 800,
): Promise<void> {
  let idleTicks = 0;
  for (let step = 0; step < maxSteps; step += 1) {
    if (scheduler.count() > 0) {
      idleTicks = 0;
      await scheduler.waitOne();
    } else if (!done()) {
      idleTicks = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
    } else {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (done() && scheduler.count() === 0) {
        idleTicks += 1;
        if (idleTicks >= 2) return;
      } else {
        idleTicks = 0;
      }
    }
  }
  throw new Error(`DST scheduler timed out draining tasks after ${maxSteps} steps`);
}

type DispatchOutcome = "started" | "busy" | "throw";
type SimOp =
  | { kind: "turnFailed"; failureKind: "transient" | "rate_limit" | "non_retryable"; dupTurn: boolean }
  | { kind: "turnStarted"; turnId: string }
  | { kind: "turnCompleted" }
  | { kind: "turnCancelled" }
  | { kind: "operatorActivity" }
  | { kind: "control"; action: ThreadTurnRecoveryAction }
  | { kind: "toggleSettings"; transientErrorAutoRetry: boolean; rateLimitAutoContinue: boolean }
  | { kind: "rateLimitsUpdated"; offsetMs: number }
  | { kind: "advanceClock"; deltaMs: number }
  | { kind: "dispose" };

const opArb: fc.Arbitrary<SimOp> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("turnFailed" as const),
      failureKind: fc.constantFrom("transient" as const, "rate_limit" as const, "non_retryable" as const),
      dupTurn: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("turnStarted" as const),
      turnId: fc.constantFrom("t-ext-1", "t-ext-2"),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "turnCompleted" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "turnCancelled" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "operatorActivity" as const }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("control" as const),
      action: fc.constantFrom<ThreadTurnRecoveryAction>("arm", "disarm", "retry-now", "cancel"),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("toggleSettings" as const),
      transientErrorAutoRetry: fc.boolean(),
      rateLimitAutoContinue: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("rateLimitsUpdated" as const),
      offsetMs: fc.constantFrom(20_000, 90_000),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("advanceClock" as const),
      deltaMs: fc.constantFrom(-30_000, 5_000, 35_000, 120_000),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "dispose" as const }) },
);

describe("ThreadTurnRecoveryController + TurnRecoveryLifecycle DST", () => {
  it("preserves dispose fencing, policy adherence, single in-flight dispatch, episode caps, and timer hygiene under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 6, maxLength: 18 }),
        fc.array(fc.constantFrom<DispatchOutcome>("started", "busy", "throw"), { minLength: 4, maxLength: 10 }),
        async (scheduler, ops, dispatchOutcomes) => {
          const wheel = new VirtualTimerWheel(1_700_000_000_000);
          let settings: DesktopTurnRecoverySettings = {
            transientErrorAutoRetry: true,
            rateLimitAutoContinue: true,
          };
          let rateLimits: BackendRateLimitSummary[] = [];
          const context: TurnRecoveryContext = { turnRunning: false };
          let disposed = false;
          let inFlightDispatches = 0;
          let maxInFlightDispatches = 0;
          let acceptedAutoDispatches = 0;
          let resetOpsEmitted = 0;
          let dispatchCursor = 0;
          let turnSeq = 1;
          let lastFailedTurnId = "t-fail-1";
          const invariantErrors: string[] = [];

          const controller = new ThreadTurnRecoveryController({
            onEvent: () => () => {},
            resolveSettings: () => settings,
            resolveBackendRateLimits: () => rateLimits,
            resolveThreadModel: async () => {
              await scheduler.schedule(Promise.resolve(), "resolveModel");
              return "gpt-5.4";
            },
            resolveThreadContext: async () => {
              await scheduler.schedule(Promise.resolve(), "resolveContext");
              return context;
            },
            dispatchRecovery: async ({ manual }): Promise<TurnRecoveryDispatchResult> => {
              if (disposed) {
                invariantErrors.push("dispatchRecovery() invoked after dispose()");
              }
              inFlightDispatches += 1;
              maxInFlightDispatches = Math.max(maxInFlightDispatches, inFlightDispatches);
              const stateDuringDispatch = controller.stateFor(BACKEND, THREAD_ID);
              if ((stateDuringDispatch?.transientAttempts ?? 0) > TURN_RECOVERY_TRANSIENT_MAX_ATTEMPTS) {
                invariantErrors.push(
                  `transientAttempts (${stateDuringDispatch?.transientAttempts}) exceeded cap (${TURN_RECOVERY_TRANSIENT_MAX_ATTEMPTS})`,
                );
              }
              if ((stateDuringDispatch?.rateLimitAttempts ?? 0) > TURN_RECOVERY_RATE_LIMIT_MAX_ATTEMPTS) {
                invariantErrors.push(
                  `rateLimitAttempts (${stateDuringDispatch?.rateLimitAttempts}) exceeded cap (${TURN_RECOVERY_RATE_LIMIT_MAX_ATTEMPTS})`,
                );
              }
              const outcome = dispatchOutcomes[dispatchCursor++ % dispatchOutcomes.length] ?? "started";
              try {
                await scheduler.schedule(Promise.resolve(), `dispatchRecovery:${outcome}`);
                if (outcome === "throw") {
                  throw new Error("Dispatch refused by backend");
                }
                if (outcome === "busy") {
                  return { status: "busy", retryAfterMs: 2_000 };
                }
                if (manual) {
                  resetOpsEmitted += 1;
                } else {
                  acceptedAutoDispatches += 1;
                  const cap = TURN_RECOVERY_TRANSIENT_MAX_ATTEMPTS + TURN_RECOVERY_RATE_LIMIT_MAX_ATTEMPTS;
                  const maxAllowed = (1 + resetOpsEmitted) * cap;
                  if (acceptedAutoDispatches > maxAllowed) {
                    invariantErrors.push(
                      `Accepted auto dispatches (${acceptedAutoDispatches}) exceeded episode bound (${maxAllowed})`,
                    );
                  }
                }
                return { status: "started", turnId: `t-rec-${turnSeq++}` };
              } finally {
                inFlightDispatches -= 1;
              }
            },
            publish: async () => {
              if (disposed) {
                invariantErrors.push("publish() invoked after dispose()");
              }
              await scheduler.schedule(Promise.resolve(), "publish");
            },
            log: { info: () => {}, warn: () => {} },
            now: wheel.now,
            random: () => 0.25,
            setTimer: (cb, ms) => {
              if (disposed) {
                invariantErrors.push("setTimer() invoked after dispose()");
              }
              return wheel.setTimer(cb, ms);
            },
            clearTimer: wheel.clearTimer,
          });

          const emit = (notification: AgentEvent["notification"]): void => {
            controller.observe({ backend: BACKEND, notification });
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
                } catch {
                  // Expected control refusals (e.g. busy / turnRunning)
                } finally {
                  pendingOps -= 1;
                }
              });
            opPromises.push(promise);
          };

          for (const [idx, op] of ops.entries()) {
            spawnOp(`op:${idx}:${op.kind}`, async () => {
              switch (op.kind) {
                case "turnFailed": {
                  const turnId = op.dupTurn ? lastFailedTurnId : `t-fail-${++turnSeq}`;
                  lastFailedTurnId = turnId;
                  if (op.failureKind === "transient") {
                    emit({
                      method: "turn/failed",
                      params: {
                        threadId: THREAD_ID,
                        turnId,
                        turn: {
                          id: turnId,
                          status: "failed",
                          error: { message: "503 Service Unavailable", httpStatusCode: 503 },
                        },
                      },
                    });
                  } else if (op.failureKind === "rate_limit") {
                    emit({
                      method: "turn/failed",
                      params: {
                        threadId: THREAD_ID,
                        turnId,
                        turn: {
                          id: turnId,
                          status: "failed",
                          error: {
                            message: "Rate limit exceeded",
                            codexErrorInfo: "usageLimitExceeded",
                            rateLimitResetAt: wheel.nowMs + 30_000,
                          },
                        },
                      },
                    });
                  } else {
                    emit({
                      method: "turn/failed",
                      params: {
                        threadId: THREAD_ID,
                        turnId,
                        turn: {
                          id: turnId,
                          status: "failed",
                          error: { message: "Invalid API key", httpStatusCode: 401 },
                        },
                      },
                    });
                    resetOpsEmitted += 1;
                  }
                  break;
                }
                case "turnStarted": {
                  emit({
                    method: "turn/started",
                    params: { threadId: THREAD_ID, turnId: op.turnId, turn: { id: op.turnId } },
                  });
                  resetOpsEmitted += 1;
                  break;
                }
                case "turnCompleted": {
                  const turnId = `t-done-${turnSeq++}`;
                  emit({
                    method: "turn/completed",
                    params: {
                      threadId: THREAD_ID,
                      turnId,
                      turn: { id: turnId, status: "completed", output: [] },
                    },
                  });
                  resetOpsEmitted += 1;
                  break;
                }
                case "turnCancelled": {
                  const turnId = `t-can-${turnSeq++}`;
                  emit({
                    method: "turn/cancelled",
                    params: {
                      threadId: THREAD_ID,
                      turnId,
                      turn: { id: turnId, status: "cancelled" },
                    },
                  });
                  resetOpsEmitted += 1;
                  break;
                }
                case "operatorActivity": {
                  controller.observeOperatorActivity({ backend: BACKEND, threadId: THREAD_ID });
                  resetOpsEmitted += 1;
                  break;
                }
                case "control": {
                  await controller.control({ backend: BACKEND, threadId: THREAD_ID, action: op.action });
                  if (op.action === "cancel") resetOpsEmitted += 1;
                  break;
                }
                case "toggleSettings": {
                  settings = {
                    transientErrorAutoRetry: op.transientErrorAutoRetry,
                    rateLimitAutoContinue: op.rateLimitAutoContinue,
                  };
                  if (!op.transientErrorAutoRetry) resetOpsEmitted += 1;
                  controller.observeSettingsChanged(settings);
                  break;
                }
                case "rateLimitsUpdated": {
                  rateLimits = [
                    {
                      name: "5h limit",
                      limitId: "codex",
                      usedPercent: 100,
                      resetAt: wheel.nowMs + op.offsetMs,
                      windowMinutes: 300,
                    },
                  ];
                  emit({ method: "account/rateLimits/updated", params: {} } as unknown as AgentEvent["notification"]);
                  break;
                }
                case "advanceClock": {
                  wheel.advance(op.deltaMs);
                  break;
                }
                case "dispose": {
                  disposed = true;
                  controller.dispose();
                  break;
                }
              }
            });
          }

          await drainSchedulerUntil(
            scheduler,
            () => pendingOps === 0 && scheduler.count() === 0,
          );
          await Promise.all(opPromises);
          await controller.idle();

          // I1: Zero post-dispose side effects or timer leaks
          expect(invariantErrors).toEqual([]);
          expect(maxInFlightDispatches).toBeLessThanOrEqual(1);

          // I4: Timer hygiene
          const finalState = controller.stateFor(BACKEND, THREAD_ID);
          if (disposed || !finalState || finalState.phase !== "armed") {
            expect(
              wheel.activeCount,
              `Expected 0 timers when disposed=${disposed}, phase=${finalState?.phase ?? "evicted"}`,
            ).toBe(0);
          } else {
            expect(wheel.activeCount).toBeLessThanOrEqual(1);
            // I2: If transientErrorAutoRetry was disabled while armed/dispatching,
            // thread must not remain armed for transient-error!
            if (finalState.mode === "transient-error" && !settings.transientErrorAutoRetry) {
              expect(
                finalState.phase,
                `Thread remained armed in transient-error after transientErrorAutoRetry was disabled`,
              ).not.toBe("armed");
            }
          }

          disposed = true;
          controller.dispose();
          expect(wheel.activeCount).toBe(0);
        },
      ),
      { numRuns: dstRunCount(80) },
    );
  });

  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("fences dispose() during in-flight resolveThreadContext and publish so no timer, publish, or dispatch leaks", async () => {
    const wheel = new VirtualTimerWheel(1_700_000_000_000);
    const contextGate = deferred<TurnRecoveryContext>();
    const publishGate = deferred<void>();
    let disposed = false;
    const postDisposeCalls: string[] = [];

    const controller = new ThreadTurnRecoveryController({
      onEvent: () => () => {},
      resolveSettings: () => ({ transientErrorAutoRetry: true, rateLimitAutoContinue: true }),
      resolveBackendRateLimits: () => [],
      resolveThreadModel: async () => "gpt-5.4",
      resolveThreadContext: async () => await contextGate.promise,
      dispatchRecovery: async () => {
        if (disposed) postDisposeCalls.push("dispatchRecovery");
        return { status: "started", turnId: "t-rec" };
      },
      publish: async () => {
        if (disposed) postDisposeCalls.push("publish");
        await publishGate.promise;
      },
      log: { info: () => {}, warn: () => {} },
      now: wheel.now,
      random: () => 0,
      setTimer: (cb, ms) => {
        if (disposed) postDisposeCalls.push("setTimer");
        return wheel.setTimer(cb, ms);
      },
      clearTimer: wheel.clearTimer,
    });

    controller.observe({
      backend: BACKEND,
      notification: {
        method: "turn/failed",
        params: {
          threadId: THREAD_ID,
          turnId: "t-fail-1",
          turn: {
            id: "t-fail-1",
            status: "failed",
            error: { message: "503 Service Unavailable", httpStatusCode: 503 },
          },
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));

    disposed = true;
    controller.dispose();
    contextGate.resolve({ turnRunning: false });
    publishGate.resolve();
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
    }

    expect(postDisposeCalls).toEqual([]);
    expect(wheel.activeCount).toBe(0);
  });

  it("fences dispose() during publish before executeCommand calls dispatchRecovery()", async () => {
    const wheel = new VirtualTimerWheel(1_700_000_000_000);
    const publishGate = deferred<void>();
    let publishCount = 0;
    let dispatchCalls = 0;

    const controller = new ThreadTurnRecoveryController({
      onEvent: () => () => {},
      resolveSettings: () => ({ transientErrorAutoRetry: true, rateLimitAutoContinue: true }),
      resolveBackendRateLimits: () => [],
      resolveThreadModel: async () => "gpt-5.4",
      resolveThreadContext: async () => ({ turnRunning: false }),
      dispatchRecovery: async () => {
        dispatchCalls += 1;
        return { status: "started", turnId: "t-rec" };
      },
      publish: async () => {
        publishCount += 1;
        if (publishCount === 2) {
          // Second publish is phase="dispatching" right before executeCommand().
          await publishGate.promise;
        }
      },
      log: { info: () => {}, warn: () => {} },
      now: wheel.now,
      random: () => 0,
      setTimer: wheel.setTimer,
      clearTimer: wheel.clearTimer,
    });

    controller.observe({
      backend: BACKEND,
      notification: {
        method: "turn/failed",
        params: {
          threadId: THREAD_ID,
          turnId: "t-fail-1",
          turn: {
            id: "t-fail-1",
            status: "failed",
            error: { message: "503 Service Unavailable", httpStatusCode: 503 },
          },
        },
      },
    });
    await controller.idle();

    // Advance clock to fire timer -> enters phase="dispatching", suspends on publish().
    wheel.advance(5_000);
    await new Promise<void>((r) => setImmediate(r));

    controller.dispose();
    publishGate.resolve();
    for (let i = 0; i < 4; i += 1) {
      await new Promise<void>((r) => setImmediate(r));
    }

    expect(dispatchCalls).toBe(0);
    expect(wheel.activeCount).toBe(0);
  });

  it("transitions a dispatching rate-limit recovery to offered when rateLimitAutoContinue is disabled via observeSettingsChanged", async () => {
    const wheel = new VirtualTimerWheel(1_700_000_000_000);
    let settings: DesktopTurnRecoverySettings = {
      transientErrorAutoRetry: true,
      rateLimitAutoContinue: true,
    };
    const dispatchGate = deferred<TurnRecoveryDispatchResult>();

    const controller = new ThreadTurnRecoveryController({
      onEvent: () => () => {},
      resolveSettings: () => settings,
      resolveBackendRateLimits: () => [],
      resolveThreadModel: async () => "gpt-5.4",
      resolveThreadContext: async () => ({ turnRunning: false }),
      dispatchRecovery: async () => await dispatchGate.promise,
      publish: async () => {},
      log: { info: () => {}, warn: () => {} },
      now: wheel.now,
      random: () => 0,
      setTimer: wheel.setTimer,
      clearTimer: wheel.clearTimer,
    });

    try {
      controller.observe({
        backend: BACKEND,
        notification: {
          method: "turn/failed",
          params: {
            threadId: THREAD_ID,
            turnId: "t-rl-1",
            turn: {
              id: "t-rl-1",
              status: "failed",
              error: {
                message: "Rate limit exceeded",
                codexErrorInfo: "usageLimitExceeded",
                rateLimitResetAt: wheel.nowMs + 5_000,
              },
            },
          },
        },
      });
      await controller.idle();
      expect(controller.stateFor(BACKEND, THREAD_ID)?.phase).toBe("armed");

      // Fire timer -> enters phase="dispatching" and awaits dispatchRecovery().
      const scheduledAt = controller.stateFor(BACKEND, THREAD_ID)?.scheduledAt ?? wheel.nowMs;
      wheel.advance(Math.max(0, scheduledAt - wheel.nowMs));
      await new Promise<void>((r) => setImmediate(r));
      expect(controller.stateFor(BACKEND, THREAD_ID)?.phase).toBe("dispatching");

      // Disabling rateLimitAutoContinue via observeSettingsChanged while dispatching must
      // queue policy-updated so busy recovery lands in "offered", not "armed".
      settings = { transientErrorAutoRetry: true, rateLimitAutoContinue: false };
      controller.observeSettingsChanged({ rateLimitAutoContinue: false });
      dispatchGate.resolve({ status: "busy", retryAfterMs: 2_000 });
      await controller.idle();

      expect(controller.stateFor(BACKEND, THREAD_ID)?.phase).toBe("offered");
      expect(wheel.activeCount).toBe(0);
    } finally {
      controller.dispose();
    }
  });

  it("ignores a stale queued observeSettingsChanged false patch once the setting is re-enabled before dispatch settles", async () => {
    const wheel = new VirtualTimerWheel(1_700_000_000_000);
    let settings: DesktopTurnRecoverySettings = {
      transientErrorAutoRetry: true,
      rateLimitAutoContinue: true,
    };
    const dispatchGate = deferred<TurnRecoveryDispatchResult>();

    const controller = new ThreadTurnRecoveryController({
      onEvent: () => () => {},
      resolveSettings: () => settings,
      resolveBackendRateLimits: () => [],
      resolveThreadModel: async () => "gpt-5.4",
      resolveThreadContext: async () => ({ turnRunning: false }),
      dispatchRecovery: async () => await dispatchGate.promise,
      publish: async () => {},
      log: { info: () => {}, warn: () => {} },
      now: wheel.now,
      random: () => 0,
      setTimer: wheel.setTimer,
      clearTimer: wheel.clearTimer,
    });

    try {
      controller.observe({
        backend: BACKEND,
        notification: {
          method: "turn/failed",
          params: {
            threadId: THREAD_ID,
            turnId: "t-rl-toggle",
            turn: {
              id: "t-rl-toggle",
              status: "failed",
              error: {
                message: "Rate limit exceeded",
                codexErrorInfo: "usageLimitExceeded",
                rateLimitResetAt: wheel.nowMs + 5_000,
              },
            },
          },
        },
      });
      await controller.idle();

      const scheduledAt = controller.stateFor(BACKEND, THREAD_ID)?.scheduledAt ?? wheel.nowMs;
      wheel.advance(Math.max(0, scheduledAt - wheel.nowMs));
      await new Promise<void>((r) => setImmediate(r));
      expect(controller.stateFor(BACKEND, THREAD_ID)?.phase).toBe("dispatching");

      // Operator toggles rateLimitAutoContinue off and then back on while dispatch is in flight.
      settings = { transientErrorAutoRetry: true, rateLimitAutoContinue: false };
      controller.observeSettingsChanged({ rateLimitAutoContinue: false });
      settings = { transientErrorAutoRetry: true, rateLimitAutoContinue: true };
      controller.observeSettingsChanged({ rateLimitAutoContinue: true });

      dispatchGate.resolve({ status: "busy", retryAfterMs: 2_000 });
      await controller.idle();

      expect(controller.stateFor(BACKEND, THREAD_ID)?.phase).toBe("armed");
      expect(wheel.activeCount).toBe(1);
    } finally {
      controller.dispose();
    }
  });

  it("disarms directly on busy dispatch-deferred when transientErrorAutoRetry is false without publishing armed", async () => {
    const wheel = new VirtualTimerWheel(1_700_000_000_000);
    let settings: DesktopTurnRecoverySettings = {
      transientErrorAutoRetry: true,
      rateLimitAutoContinue: true,
    };
    const dispatchGate = deferred<TurnRecoveryDispatchResult>();
    const publishedPhasesAfterDispatching: string[] = [];
    let sawDispatching = false;

    const controller = new ThreadTurnRecoveryController({
      onEvent: () => () => {},
      resolveSettings: () => settings,
      resolveBackendRateLimits: () => [],
      resolveThreadModel: async () => "gpt-5.4",
      resolveThreadContext: async () => ({ turnRunning: false }),
      dispatchRecovery: async () => await dispatchGate.promise,
      publish: async (event) => {
        if (event.notification.method === "thread/turnRecovery/updated") {
          const phase = event.notification.params.phase;
          if (typeof phase === "string") {
            if (sawDispatching) publishedPhasesAfterDispatching.push(phase);
            if (phase === "dispatching") sawDispatching = true;
          }
        }
      },
      log: { info: () => {}, warn: () => {} },
      now: wheel.now,
      random: () => 0,
      setTimer: wheel.setTimer,
      clearTimer: wheel.clearTimer,
    });

    try {
      controller.observe({
        backend: BACKEND,
        notification: {
          method: "turn/failed",
          params: {
            threadId: THREAD_ID,
            turnId: "t-fail-1",
            turn: {
              id: "t-fail-1",
              status: "failed",
              error: { message: "503 Service Unavailable", httpStatusCode: 503 },
            },
          },
        },
      });
      await controller.idle();
      expect(controller.stateFor(BACKEND, THREAD_ID)?.phase).toBe("armed");

      wheel.advance(5_000);
      await new Promise<void>((r) => setImmediate(r));
      expect(controller.stateFor(BACKEND, THREAD_ID)?.phase).toBe("dispatching");

      // Flip policy directly without observeSettingsChanged() to independently falsify stepTurnRecovery().
      settings = { transientErrorAutoRetry: false, rateLimitAutoContinue: true };
      dispatchGate.resolve({ status: "busy", retryAfterMs: 2_000 });
      await controller.idle();

      expect(publishedPhasesAfterDispatching).toEqual(["idle"]);
      expect(controller.stateFor(BACKEND, THREAD_ID)).toBeUndefined();
      expect(wheel.activeCount).toBe(0);
    } finally {
      controller.dispose();
    }
  });

  it("disarms transient-error states when transientErrorAutoRetry is false on manual dispatch-deferred, dispatch-refused, and tick", () => {
    const now = 1_700_000_000_000;
    const disabledPolicy = {
      ...DEFAULT_TURN_RECOVERY_POLICY,
      transientErrorAutoRetry: false,
    };
    const armedTransient: TurnRecoveryState = {
      phase: "armed",
      mode: "transient-error",
      attempt: 1,
      maxAttempts: TURN_RECOVERY_TRANSIENT_MAX_ATTEMPTS,
      transientAttempts: 1,
      armedAt: now - 5_000,
      scheduledAt: now,
      waitDurationMs: 5_000,
    };
    const manualDispatchingTransient: TurnRecoveryState = {
      ...armedTransient,
      phase: "dispatching",
      manualDispatch: true,
      priorPhase: "armed",
    };

    const manualDeferred = stepTurnRecovery(
      manualDispatchingTransient,
      { kind: "dispatch-deferred", now, retryAfterMs: 2_000 },
      disabledPolicy,
    );
    expect(manualDeferred.state.phase).toBe("idle");

    const refused = stepTurnRecovery(
      manualDispatchingTransient,
      { kind: "dispatch-refused", now },
      disabledPolicy,
    );
    expect(refused.state.phase).toBe("idle");

    const ticked = stepTurnRecovery(
      armedTransient,
      { kind: "tick", now, context: { turnRunning: false } },
      disabledPolicy,
    );
    expect(ticked.state.phase).toBe("idle");
    expect(ticked.command).toBeUndefined();
  });

  it("returns { status: null } from control() when dispose() runs while apply() is suspended", async () => {
    const wheel = new VirtualTimerWheel(1_700_000_000_000);
    const dispatchGate = deferred<TurnRecoveryDispatchResult>();

    const controller = new ThreadTurnRecoveryController({
      onEvent: () => () => {},
      resolveSettings: () => ({ transientErrorAutoRetry: true, rateLimitAutoContinue: false }),
      resolveBackendRateLimits: () => [],
      resolveThreadModel: async () => "gpt-5.4",
      resolveThreadContext: async () => ({ turnRunning: false }),
      dispatchRecovery: async () => await dispatchGate.promise,
      publish: async () => {},
      log: { info: () => {}, warn: () => {} },
      now: wheel.now,
      random: () => 0,
      setTimer: wheel.setTimer,
      clearTimer: wheel.clearTimer,
    });

    controller.observe({
      backend: BACKEND,
      notification: {
        method: "turn/failed",
        params: {
          threadId: THREAD_ID,
          turnId: "t-ctrl-dispose",
          turn: {
            id: "t-ctrl-dispose",
            status: "failed",
            error: {
              message: "Rate limit exceeded",
              codexErrorInfo: "usageLimitExceeded",
              rateLimitResetAt: wheel.nowMs + 30_000,
            },
          },
        },
      },
    });
    await controller.idle();
    expect(controller.stateFor(BACKEND, THREAD_ID)?.phase).toBe("offered");

    const controlPromise = controller.control({
      backend: BACKEND,
      threadId: THREAD_ID,
      action: "retry-now",
    });
    await new Promise<void>((r) => setImmediate(r));
    expect(controller.stateFor(BACKEND, THREAD_ID)?.phase).toBe("dispatching");

    controller.dispose();
    dispatchGate.resolve({ status: "started", turnId: "t-rec-late" });
    const result = await controlPromise;

    expect(result).toEqual({ status: null });
    expect(wheel.activeCount).toBe(0);
  });
});
