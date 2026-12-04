import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TURN_RECOVERY_POLICY,
  INITIAL_TURN_RECOVERY_STATE,
  computeRateLimitSchedule,
  computeTransientBackoffDelayMs,
  projectTurnRecoveryStatus,
  stepTurnRecovery,
  type TurnRecoveryCommand,
  type TurnRecoveryContext,
  type TurnRecoveryFailureClassification,
  type TurnRecoveryInput,
  type TurnRecoveryPolicy,
  type TurnRecoveryState,
} from "../turn-recovery-lifecycle";

type ModelOp =
  | { kind: "fail-transient"; duplicateTurnId: boolean; jitter: number }
  | { kind: "fail-rate-limit"; hasResetAt: boolean; resetDeltaMs: number; duplicateTurnId: boolean; jitter: number }
  | { kind: "fail-non-retryable" }
  | { kind: "tick"; deltaMs: number }
  | { kind: "clock-jump"; deltaMs: number }
  | { kind: "arm" }
  | { kind: "disarm" }
  | { kind: "retry-now" }
  | { kind: "accept" }
  | { kind: "defer"; retryAfterMs?: number }
  | { kind: "refuse" }
  | { kind: "rate-limit-reset-updated"; resetDeltaMs: number; jitter: number }
  | { kind: "turn-started-other" }
  | { kind: "turn-completed" }
  | { kind: "turn-cancelled" }
  | { kind: "operator-message" }
  | { kind: "cancel" }
  | { kind: "archive" }
  | { kind: "settle" }
  | { kind: "reset" }
  | { kind: "toggle-rate-limit-policy"; enabled: boolean }
  | { kind: "toggle-transient-policy"; enabled: boolean }
  | { kind: "set-context"; turnRunning: boolean; hasQueuedWork: boolean; locked: boolean };

const modelOpArb: fc.Arbitrary<ModelOp> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("fail-transient" as const),
      duplicateTurnId: fc.boolean(),
      jitter: fc.double({ min: 0, max: 0.999999, noNaN: true }),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("fail-rate-limit" as const),
      hasResetAt: fc.boolean(),
      resetDeltaMs: fc.integer({ min: 1_000, max: 300_000 }),
      duplicateTurnId: fc.boolean(),
      jitter: fc.double({ min: 0, max: 0.999999, noNaN: true }),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "fail-non-retryable" as const }) },
  {
    weight: 8,
    arbitrary: fc.integer({ min: 0, max: 120_000 }).map((deltaMs) => ({
      kind: "tick" as const,
      deltaMs,
    })),
  },
  {
    weight: 3,
    arbitrary: fc.integer({ min: -3_600_000, max: 3_600_000 }).map((deltaMs) => ({
      kind: "clock-jump" as const,
      deltaMs,
    })),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "arm" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "disarm" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "retry-now" as const }) },
  { weight: 5, arbitrary: fc.constant({ kind: "accept" as const }) },
  {
    weight: 2,
    arbitrary: fc.option(fc.integer({ min: 1_000, max: 15_000 }), { nil: undefined }).map((retryAfterMs) => ({
      kind: "defer" as const,
      retryAfterMs,
    })),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "refuse" as const }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("rate-limit-reset-updated" as const),
      resetDeltaMs: fc.integer({ min: 5_000, max: 180_000 }),
      jitter: fc.double({ min: 0, max: 0.999999, noNaN: true }),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "turn-started-other" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "turn-completed" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "turn-cancelled" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "operator-message" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "cancel" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "archive" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "settle" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "reset" as const }) },
  {
    weight: 1,
    arbitrary: fc.boolean().map((enabled) => ({ kind: "toggle-rate-limit-policy" as const, enabled })),
  },
  {
    weight: 1,
    arbitrary: fc.boolean().map((enabled) => ({ kind: "toggle-transient-policy" as const, enabled })),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("set-context" as const),
      turnRunning: fc.boolean(),
      hasQueuedWork: fc.boolean(),
      locked: fc.boolean(),
    }),
  },
);

describe("turn-recovery-lifecycle properties", () => {
  it("enforces bounded attempts, cooldowns, single in-flight dispatch, and immediate disarmament", () => {
    const policyBase: TurnRecoveryPolicy = {
      ...DEFAULT_TURN_RECOVERY_POLICY,
      rateLimitAutoContinue: true,
      transientErrorAutoRetry: true,
    };

    fc.assert(
      fc.property(
        fc.array(modelOpArb, { minLength: 15, maxLength: 60, size: "max" }),
        fc.boolean(),
        (ops, initialRateLimitAutoContinue) => {
          let state: TurnRecoveryState = INITIAL_TURN_RECOVERY_STATE;
          let policy: TurnRecoveryPolicy = {
            ...policyBase,
            rateLimitAutoContinue: initialRateLimitAutoContinue,
          };
          let now = 1_700_000_000_000;
          let turnCounter = 0;
          let lastTurnId: string | undefined;
          let context: TurnRecoveryContext = {
            turnRunning: false,
            hasQueuedWork: false,
            archived: false,
            settled: false,
            locked: false,
          };

          // Episode-scoped counters reset only on explicit episode boundaries.
          let autoDispatchesInEpisode = 0;
          let autoTransientDispatches = 0;
          let autoRateLimitDispatches = 0;
          let lastAutoDispatchNow: number | undefined;
          let sawBackwardJumpSinceDispatch = false;
          let pendingDispatch: TurnRecoveryCommand | undefined;

          const resetEpisode = () => {
            autoDispatchesInEpisode = 0;
            autoTransientDispatches = 0;
            autoRateLimitDispatches = 0;
            lastAutoDispatchNow = undefined;
            sawBackwardJumpSinceDispatch = false;
            pendingDispatch = undefined;
          };

          const apply = (input: TurnRecoveryInput) => {
            const prevPhase = state.phase;
            const step = stepTurnRecovery(state, input, policy);
            state = step.state;

            if (step.command) {
              // Invariant: never dispatch when already dispatching or when blocked.
              expect(prevPhase).not.toBe("dispatching");
              expect(pendingDispatch).toBeUndefined();
              expect(context.archived).toBeFalsy();
              expect(context.settled).toBeFalsy();
              expect(context.locked).toBeFalsy();
              expect(state.phase).toBe("dispatching");

              pendingDispatch = step.command;

              if (!step.command.manual) {
                // Invariant: never auto-dispatch while offered or exhausted.
                expect(prevPhase).not.toBe("exhausted");
                if (lastAutoDispatchNow !== undefined && !sawBackwardJumpSinceDispatch) {
                  expect(now - lastAutoDispatchNow).toBeGreaterThanOrEqual(policy.minCooldownMs);
                }
                autoDispatchesInEpisode += 1;
                if (step.command.mode === "transient-error") autoTransientDispatches += 1;
                if (step.command.mode === "rate-limit") autoRateLimitDispatches += 1;
                lastAutoDispatchNow = now;
                sawBackwardJumpSinceDispatch = false;

                // Invariant: strict per-mode and per-episode attempt bounds.
                expect(autoTransientDispatches).toBeLessThanOrEqual(policy.transientMaxAttempts);
                expect(autoRateLimitDispatches).toBeLessThanOrEqual(policy.rateLimitMaxAttempts);
                expect(autoDispatchesInEpisode).toBeLessThanOrEqual(
                  policy.transientMaxAttempts + policy.rateLimitMaxAttempts,
                );
              }
            }

            // Invariant: numeric fields are always finite when present.
            if (state.scheduledAt !== undefined) {
              expect(Number.isFinite(state.scheduledAt)).toBe(true);
            }
            if (state.resetAt !== undefined) {
              expect(Number.isFinite(state.resetAt)).toBe(true);
            }
            if (state.attempt !== undefined && state.maxAttempts !== undefined) {
              expect(state.attempt).toBeLessThanOrEqual(state.maxAttempts);
            }
            // Invariant: any armed state with a scheduledAt must actually dispatch
            // when an unblocked, idle tick reaches scheduledAt (no stale-cooldown livelock).
            if (state.phase === "armed" && state.scheduledAt !== undefined) {
              const probe = stepTurnRecovery(
                state,
                { kind: "tick", now: state.scheduledAt, context: { turnRunning: false } },
                policy,
              );
              expect(probe.command?.kind).toBe("dispatch-recovery");
            }
            return state;
          };

          for (const op of ops) {
            switch (op.kind) {
              case "fail-transient": {
                const turnId = op.duplicateTurnId && lastTurnId ? lastTurnId : `turn-${++turnCounter}`;
                const isDuplicate = op.duplicateTurnId && lastTurnId !== undefined
                  && (state.lastFailedTurnId ?? state.streak?.lastFailedTurnId) === turnId;
                const prevPhase = state.phase;
                lastTurnId = turnId;
                const failure: TurnRecoveryFailureClassification = {
                  kind: "transient-error",
                  message: "503 Service Unavailable",
                };
                apply({ kind: "turn-failed", failure, turnId, now, jitter: op.jitter, context });
                if (context.locked) {
                  expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                  resetEpisode();
                } else if (!isDuplicate && prevPhase !== "dispatching" && !policy.transientErrorAutoRetry) {
                  expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                  resetEpisode();
                }
                break;
              }
              case "fail-rate-limit": {
                const turnId = op.duplicateTurnId && lastTurnId ? lastTurnId : `turn-${++turnCounter}`;
                lastTurnId = turnId;
                const failure: TurnRecoveryFailureClassification = {
                  kind: "rate-limit",
                  message: "429 Too Many Requests",
                  ...(op.hasResetAt ? { resetAt: now + op.resetDeltaMs } : {}),
                };
                apply({ kind: "turn-failed", failure, turnId, now, jitter: op.jitter, context });
                if (context.locked) {
                  expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                  resetEpisode();
                }
                break;
              }
              case "fail-non-retryable": {
                const turnId = `turn-${++turnCounter}`;
                lastTurnId = turnId;
                apply({
                  kind: "turn-failed",
                  failure: { kind: "non-retryable", message: "401 Unauthorized" },
                  turnId,
                  now,
                  context,
                });
                expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                resetEpisode();
                break;
              }
              case "tick": {
                const wasArmed = state.phase === "armed" && state.mode !== undefined;
                now += op.deltaMs;
                apply({ kind: "tick", now, context });
                if (wasArmed && context.locked) {
                  expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                  resetEpisode();
                }
                // Invariant: an armed recovery deferred on tick never leaves scheduledAt <= now (no 0ms spin).
                if (state.phase === "armed" && state.scheduledAt !== undefined) {
                  expect(state.scheduledAt).toBeGreaterThan(now);
                }
                break;
              }
              case "clock-jump": {
                const wasArmed = state.phase === "armed" && state.mode !== undefined;
                const prevNow = now;
                now += op.deltaMs;
                if (now < prevNow) {
                  sawBackwardJumpSinceDispatch = true;
                }
                apply({ kind: "tick", now, context });
                if (wasArmed && context.locked) {
                  expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                  resetEpisode();
                }
                // Backward clock jump must not stall a transient retry past transientMaxDelayMs.
                if (
                  now < prevNow
                  && state.phase === "armed"
                  && state.mode === "transient-error"
                  && state.scheduledAt !== undefined
                ) {
                  expect(state.scheduledAt - now).toBeLessThanOrEqual(
                    Math.max(policy.transientMaxDelayMs, policy.minCooldownMs),
                  );
                }
                if (state.phase === "armed" && state.scheduledAt !== undefined) {
                  expect(state.scheduledAt).toBeGreaterThan(now);
                }
                break;
              }
              case "arm": {
                const wasOfferedRateLimit = state.phase === "offered" && state.mode === "rate-limit";
                apply({ kind: "arm", now, context });
                if (wasOfferedRateLimit && context.locked) {
                  expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                  resetEpisode();
                }
                if (state.phase === "armed" && state.scheduledAt !== undefined) {
                  expect(state.scheduledAt).toBeGreaterThan(now);
                }
                break;
              }
              case "disarm":
                apply({ kind: "disarm" });
                break;
              case "retry-now": {
                const canRetry =
                  state.phase === "armed"
                  || state.phase === "offered"
                  || state.phase === "exhausted";
                apply({ kind: "retry-now", now, context });
                if (canRetry && context.locked) {
                  expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                  resetEpisode();
                }
                break;
              }
              case "accept":
                if (state.phase === "dispatching") {
                  const wasManual = pendingDispatch?.manual === true;
                  pendingDispatch = undefined;
                  apply({ kind: "dispatch-accepted", turnId: `recovery-${++turnCounter}` });
                  expect(state.phase).toBe("idle");
                  if (wasManual) resetEpisode();
                }
                break;
              case "defer":
                if (state.phase === "dispatching") {
                  const wasManual = pendingDispatch?.manual === true;
                  // Deferred automatic dispatch did not actually send a turn,
                  // so undo the in-flight dispatch count to reflect actual sends.
                  if (!wasManual && pendingDispatch) {
                    autoDispatchesInEpisode = Math.max(0, autoDispatchesInEpisode - 1);
                    if (pendingDispatch.mode === "transient-error") {
                      autoTransientDispatches = Math.max(0, autoTransientDispatches - 1);
                    } else {
                      autoRateLimitDispatches = Math.max(0, autoRateLimitDispatches - 1);
                    }
                  }
                  pendingDispatch = undefined;
                  const nextState = apply({ kind: "dispatch-deferred", now, retryAfterMs: op.retryAfterMs });
                  if (
                    nextState.phase === "armed"
                    && nextState.mode === "transient-error"
                    && nextState.scheduledAt !== undefined
                  ) {
                    expect(nextState.scheduledAt - now).toBeLessThanOrEqual(
                      Math.max(policy.transientMaxDelayMs, policy.minCooldownMs),
                    );
                  }
                }
                break;
              case "refuse":
                if (state.phase === "dispatching") {
                  const wasManual = pendingDispatch?.manual === true;
                  const priorPhase = state.priorPhase;
                  const refusedDispatch = pendingDispatch;
                  pendingDispatch = undefined;
                  const nextState = apply({ kind: "dispatch-refused", now, reason: "Policy blocked" });
                  if (!wasManual && priorPhase === undefined) {
                    expect(nextState).toEqual(INITIAL_TURN_RECOVERY_STATE);
                    resetEpisode();
                  } else {
                    if (!wasManual && refusedDispatch) {
                      // Refused immediate `arm` dispatch did not send a turn and restored `offered`.
                      autoDispatchesInEpisode = Math.max(0, autoDispatchesInEpisode - 1);
                      if (refusedDispatch.mode === "transient-error") {
                        autoTransientDispatches = Math.max(0, autoTransientDispatches - 1);
                      } else {
                        autoRateLimitDispatches = Math.max(0, autoRateLimitDispatches - 1);
                      }
                    }
                    expect(nextState.phase).toBe(priorPhase ?? "offered");
                    if (nextState.phase === "armed" && nextState.scheduledAt !== undefined) {
                      expect(nextState.scheduledAt).toBeGreaterThan(now);
                      if (nextState.mode === "transient-error") {
                        expect(nextState.scheduledAt - now).toBeLessThanOrEqual(
                          Math.max(policy.transientMaxDelayMs, policy.minCooldownMs),
                        );
                      }
                    }
                  }
                }
                break;
              case "rate-limit-reset-updated":
                apply({
                  kind: "rate-limit-reset-updated",
                  resetAt: now + op.resetDeltaMs,
                  now,
                  jitter: op.jitter,
                });
                break;
              case "turn-started-other":
                apply({ kind: "turn-started", turnId: `other-${++turnCounter}`, isRecoveryTurn: false });
                expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                resetEpisode();
                break;
              case "turn-completed":
                apply({ kind: "turn-completed", turnId: lastTurnId });
                expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                resetEpisode();
                break;
              case "turn-cancelled":
                apply({ kind: "turn-cancelled", turnId: lastTurnId });
                expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                resetEpisode();
                break;
              case "operator-message":
                apply({ kind: "operator-message" });
                expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                resetEpisode();
                break;
              case "cancel":
                apply({ kind: "cancel" });
                expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                resetEpisode();
                break;
              case "archive":
                apply({ kind: "archive" });
                expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                resetEpisode();
                break;
              case "settle":
                apply({ kind: "settle" });
                expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                resetEpisode();
                break;
              case "reset":
                apply({ kind: "reset" });
                expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                resetEpisode();
                break;
              case "toggle-rate-limit-policy":
                policy = { ...policy, rateLimitAutoContinue: op.enabled };
                apply({ kind: "policy-updated", policy: { rateLimitAutoContinue: op.enabled } });
                break;
              case "toggle-transient-policy": {
                const wasArmedTransient = state.phase === "armed" && state.mode === "transient-error";
                policy = { ...policy, transientErrorAutoRetry: op.enabled };
                apply({ kind: "policy-updated", policy: { transientErrorAutoRetry: op.enabled } });
                if (wasArmedTransient && !op.enabled) {
                  expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                  resetEpisode();
                }
                break;
              }
              case "set-context":
                context = {
                  ...context,
                  turnRunning: op.turnRunning,
                  hasQueuedWork: op.hasQueuedWork,
                  locked: op.locked,
                };
                break;
            }
          }
        },
      ),
    );
  });

  it("reaches exact transient max-attempt bound and stops in exhausted without looping", () => {
    const context: TurnRecoveryContext = { turnRunning: false };
    let state = INITIAL_TURN_RECOVERY_STATE;
    let now = 1_700_000_000_000;
    let dispatched = 0;

    for (let i = 1; i <= 10; i++) {
      const failStep = stepTurnRecovery(state, {
        kind: "turn-failed",
        failure: { kind: "transient-error", message: "503 overloaded" },
        turnId: `t-${i}`,
        now,
        jitter: 0.5,
        context,
      });
      state = failStep.state;

      if (i <= DEFAULT_TURN_RECOVERY_POLICY.transientMaxAttempts) {
        expect(state.phase).toBe("armed");
        expect(state.attempt).toBe(i);
        now = state.scheduledAt!;
        const tickStep = stepTurnRecovery(state, { kind: "tick", now, context });
        expect(tickStep.command?.kind).toBe("dispatch-recovery");
        expect(tickStep.command?.manual).toBe(false);
        dispatched += 1;
        state = stepTurnRecovery(tickStep.state, {
          kind: "dispatch-accepted",
          turnId: `retry-${i}`,
        }).state;
        now += 1_500;
      } else {
        expect(state.phase).toBe("exhausted");
        const tickStep = stepTurnRecovery(state, { kind: "tick", now: now + 600_000, context });
        expect(tickStep.command).toBeUndefined();
      }
    }

    expect(dispatched).toBe(DEFAULT_TURN_RECOVERY_POLICY.transientMaxAttempts);
  });

  it("keeps rate-limit continuations opt-in (offered) until armed when policy is false", () => {
    const context: TurnRecoveryContext = { turnRunning: false };
    const now = 1_700_000_000_000;
    const resetAt = now + 120_000;

    const failed = stepTurnRecovery(
      INITIAL_TURN_RECOVERY_STATE,
      {
        kind: "turn-failed",
        failure: { kind: "rate-limit", message: "Usage limit reached", resetAt },
        turnId: "t-1",
        now,
        jitter: 0,
        context,
      },
      { rateLimitAutoContinue: false },
    );
    expect(failed.state.phase).toBe("offered");
    expect(failed.state.resetAt).toBe(resetAt);

    // Ticking past reset while offered must never auto-dispatch.
    const tickedOffered = stepTurnRecovery(
      failed.state,
      { kind: "tick", now: resetAt + 60_000, context },
      { rateLimitAutoContinue: false },
    );
    expect(tickedOffered.command).toBeUndefined();
    expect(tickedOffered.state.phase).toBe("offered");

    // Opting in before reset arms without dispatching yet.
    const armed = stepTurnRecovery(
      failed.state,
      { kind: "arm", now: now + 10_000, context },
      { rateLimitAutoContinue: false },
    );
    expect(armed.state.phase).toBe("armed");
    expect(armed.command).toBeUndefined();

    // Toggling off disarms back to offered.
    const disarmed = stepTurnRecovery(armed.state, { kind: "disarm" });
    expect(disarmed.state.phase).toBe("offered");

    // Opting in after scheduledAt dispatches immediately.
    const armedAfterReset = stepTurnRecovery(
      disarmed.state,
      { kind: "arm", now: resetAt + 60_000, context },
      { rateLimitAutoContinue: false },
    );
    expect(armedAfterReset.state.phase).toBe("dispatching");
    expect(armedAfterReset.command?.kind).toBe("dispatch-recovery");
    expect(armedAfterReset.command?.promptText).toBe("Continue where you left off.");
  });

  it("ignores duplicate turn-failed notifications for the same turnId", () => {
    const context: TurnRecoveryContext = { turnRunning: false };
    const now = 1_700_000_000_000;
    const first = stepTurnRecovery(INITIAL_TURN_RECOVERY_STATE, {
      kind: "turn-failed",
      failure: { kind: "transient-error", message: "502 Bad Gateway" },
      turnId: "dup-1",
      now,
      jitter: 0,
      context,
    });
    const duplicate = stepTurnRecovery(first.state, {
      kind: "turn-failed",
      failure: { kind: "transient-error", message: "502 Bad Gateway" },
      turnId: "dup-1",
      now: now + 50,
      jitter: 0,
      context,
    });
    expect(duplicate.state).toEqual(first.state);
    expect(duplicate.state.attempt).toBe(1);
  });

  it("bounds exponential backoff with jitter inside [base, maxDelay] for all attempts", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.option(fc.integer({ min: 0, max: 500_000 }), { nil: undefined }),
        (attempt, jitter, retryAfterMs) => {
          const delay = computeTransientBackoffDelayMs({ attempt, jitter, retryAfterMs });
          expect(delay).toBeGreaterThanOrEqual(DEFAULT_TURN_RECOVERY_POLICY.transientBaseDelayMs);
          expect(delay).toBeLessThanOrEqual(DEFAULT_TURN_RECOVERY_POLICY.transientMaxDelayMs);
        },
      ),
    );
  });

  it("clamps rate-limit schedules within [now + minCooldown, now + maxWait]", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: -100_000, max: 30 * 86_400_000 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (attempt, resetDelta, jitter) => {
          const now = 1_700_000_000_000;
          const schedule = computeRateLimitSchedule({
            now,
            attempt,
            resetAt: now + resetDelta,
            jitter,
          });
          expect(schedule.scheduledAt).toBeGreaterThanOrEqual(
            now + DEFAULT_TURN_RECOVERY_POLICY.minCooldownMs,
          );
          expect(schedule.scheduledAt).toBeLessThanOrEqual(
            now + DEFAULT_TURN_RECOVERY_POLICY.rateLimitMaxWaitMs,
          );
        },
      ),
    );
  });

  it("projects public status without leaking internal fields and returns undefined when idle", () => {
    expect(projectTurnRecoveryStatus("t1", INITIAL_TURN_RECOVERY_STATE)).toBeUndefined();
    const armed = stepTurnRecovery(
      INITIAL_TURN_RECOVERY_STATE,
      {
        kind: "turn-failed",
        failure: { kind: "transient-error", message: "503 overloaded", reason: "Temporary provider error" },
        turnId: "turn-1",
        now: 1_700_000_000_000,
        jitter: 0,
        context: { turnRunning: false },
      },
    );
    const status = projectTurnRecoveryStatus("thread-1", armed.state);
    expect(status).toMatchObject({
      threadId: "thread-1",
      phase: "armed",
      mode: "transient-error",
      attempt: 1,
      maxAttempts: 4,
      reason: "Temporary provider error",
    });
  });

  it("advances scheduledAt by deferredRetryMs when tick or arm defers on queued or active work", () => {
    const now = 1_700_000_000_000;
    const failed = stepTurnRecovery(INITIAL_TURN_RECOVERY_STATE, {
      kind: "turn-failed",
      failure: { kind: "transient-error", message: "503" },
      turnId: "t-1",
      now,
      jitter: 0,
      context: { turnRunning: false },
    });
    const dueNow = failed.state.scheduledAt!;

    const deferredTick = stepTurnRecovery(failed.state, {
      kind: "tick",
      now: dueNow,
      context: { turnRunning: false, hasQueuedWork: true },
    });
    expect(deferredTick.command).toBeUndefined();
    expect(deferredTick.state.phase).toBe("armed");
    expect(deferredTick.state.scheduledAt).toBe(dueNow + DEFAULT_TURN_RECOVERY_POLICY.deferredRetryMs);

    const offered = stepTurnRecovery(
      INITIAL_TURN_RECOVERY_STATE,
      {
        kind: "turn-failed",
        failure: { kind: "rate-limit", message: "429", resetAt: now + 10_000 },
        turnId: "t-rl",
        now,
        jitter: 0,
        context: { turnRunning: false },
      },
      { rateLimitAutoContinue: false },
    );
    const pastReset = offered.state.scheduledAt! + 5_000;
    const deferredArm = stepTurnRecovery(
      offered.state,
      { kind: "arm", now: pastReset, context: { turnRunning: true } },
      { rateLimitAutoContinue: false },
    );
    expect(deferredArm.command).toBeUndefined();
    expect(deferredArm.state.phase).toBe("armed");
    expect(deferredArm.state.scheduledAt).toBe(pastReset + DEFAULT_TURN_RECOVERY_POLICY.deferredRetryMs);
  });

  it("preserves per-mode attempt caps across mode switches and surfaces exhausted state", () => {
    const context: TurnRecoveryContext = { turnRunning: false };
    const policy: Partial<TurnRecoveryPolicy> = { rateLimitAutoContinue: true, transientErrorAutoRetry: true };
    let state = INITIAL_TURN_RECOVERY_STATE;
    let now = 1_700_000_000_000;

    // Exhaust all 3 rate-limit attempts.
    for (let i = 1; i <= 3; i++) {
      state = stepTurnRecovery(
        state,
        {
          kind: "turn-failed",
          failure: { kind: "rate-limit", message: "429", resetAt: now + 10_000 },
          turnId: `rl-${i}`,
          now,
          jitter: 0,
          context,
        },
        policy,
      ).state;
      now = state.scheduledAt!;
      const tick = stepTurnRecovery(state, { kind: "tick", now, context }, policy);
      expect(tick.command?.mode).toBe("rate-limit");
      state = stepTurnRecovery(tick.state, { kind: "dispatch-accepted", turnId: `rl-rec-${i}` }, policy).state;
      now += 2_000;
    }

    // Interleave a transient failure and dispatch.
    state = stepTurnRecovery(
      state,
      {
        kind: "turn-failed",
        failure: { kind: "transient-error", message: "503" },
        turnId: "tr-1",
        now,
        jitter: 0,
        context,
      },
      policy,
    ).state;
    expect(state.phase).toBe("armed");
    expect(state.attempt).toBe(1);
    now = state.scheduledAt!;
    const trTick = stepTurnRecovery(state, { kind: "tick", now, context }, policy);
    expect(trTick.command?.mode).toBe("transient-error");
    state = stepTurnRecovery(trTick.state, { kind: "dispatch-accepted", turnId: "tr-rec-1" }, policy).state;
    now += 2_000;

    // A 4th rate-limit failure must NOT reset rateLimitAttempts; it must enter exhausted.
    const fourthRateLimit = stepTurnRecovery(
      state,
      {
        kind: "turn-failed",
        failure: { kind: "rate-limit", message: "429", resetAt: now + 10_000 },
        turnId: "rl-4",
        now,
        jitter: 0,
        context,
      },
      policy,
    );
    expect(fourthRateLimit.state.phase).toBe("exhausted");
    expect(fourthRateLimit.state.mode).toBe("rate-limit");
    expect(fourthRateLimit.state.attempt).toBe(3);
  });

  it("does not disarm per-thread armed rate-limit recovery when only transientErrorAutoRetry changes", () => {
    const now = 1_700_000_000_000;
    const offered = stepTurnRecovery(
      INITIAL_TURN_RECOVERY_STATE,
      {
        kind: "turn-failed",
        failure: { kind: "rate-limit", message: "429", resetAt: now + 60_000 },
        turnId: "t1",
        now,
        jitter: 0,
        context: { turnRunning: false },
      },
      { rateLimitAutoContinue: false },
    );
    const armed = stepTurnRecovery(
      offered.state,
      { kind: "arm", now: now + 1_000, context: { turnRunning: false } },
      { rateLimitAutoContinue: false },
    );
    expect(armed.state.phase).toBe("armed");

    const afterTransientPatch = stepTurnRecovery(armed.state, {
      kind: "policy-updated",
      policy: { transientErrorAutoRetry: false },
    });
    expect(afterTransientPatch.state.phase).toBe("armed");
  });

  it("restores prior phase when manual retry-now dispatch is refused or deferred", () => {
    const now = 1_700_000_000_000;
    const offered = stepTurnRecovery(
      INITIAL_TURN_RECOVERY_STATE,
      {
        kind: "turn-failed",
        failure: { kind: "rate-limit", message: "429", resetAt: now + 60_000 },
        turnId: "t1",
        now,
        jitter: 0,
        context: { turnRunning: false },
      },
      { rateLimitAutoContinue: false },
    );
    const dispatching = stepTurnRecovery(offered.state, {
      kind: "retry-now",
      now: now + 1_000,
      context: { turnRunning: false },
    });
    expect(dispatching.state.phase).toBe("dispatching");
    expect(dispatching.command?.manual).toBe(true);

    const refused = stepTurnRecovery(dispatching.state, {
      kind: "dispatch-refused",
      now: now + 1_500,
      reason: "Model unavailable",
    });
    expect(refused.state.phase).toBe("offered");
    expect(refused.state.manualDispatch).toBeUndefined();

    const dispatchingAgain = stepTurnRecovery(refused.state, {
      kind: "retry-now",
      now: now + 2_000,
      context: { turnRunning: false },
    });
    const deferred = stepTurnRecovery(dispatchingAgain.state, {
      kind: "dispatch-deferred",
      now: now + 2_500,
    });
    expect(deferred.state.phase).toBe("offered");
  });

  it("backs off consecutive busy deferrals (5s -> 10s -> 20s -> 30s) and restores offered on immediate arm refusal", () => {
    let now = 1_700_000_000_000;
    let state = stepTurnRecovery(
      INITIAL_TURN_RECOVERY_STATE,
      {
        kind: "turn-failed",
        failure: { kind: "transient-error", message: "503" },
        turnId: "t1",
        now,
        jitter: 0,
        context: { turnRunning: false },
      },
      { transientBaseDelayMs: 2_000, deferredRetryMs: 5_000 },
    ).state;

    // Simulate 10 minutes of sustained busy holds (e.g., provider concurrency cap full).
    const delays: number[] = [];
    const end = now + 10 * 60_000;
    while (state.phase === "armed" && state.scheduledAt !== undefined && state.scheduledAt <= end) {
      now = state.scheduledAt;
      const tick = stepTurnRecovery(
        state,
        { kind: "tick", now, context: { turnRunning: false, hasQueuedWork: true } },
        { deferredRetryMs: 5_000 },
      );
      state = tick.state;
      delays.push((state.scheduledAt ?? now) - now);
    }
    expect(delays.slice(0, 5)).toEqual([5_000, 10_000, 20_000, 30_000, 30_000]);
    // Bounded backoff keeps 10 minutes of busy holds to <= 25 wakeups (vs 120 at fixed 5s).
    expect(delays.length).toBeLessThanOrEqual(25);

    // Operator clicking arm after reset has passed restores offered if dispatch is refused.
    const t0 = 1_700_000_000_000;
    const offered = stepTurnRecovery(
      INITIAL_TURN_RECOVERY_STATE,
      {
        kind: "turn-failed",
        failure: { kind: "rate-limit", message: "429", resetAt: t0 + 30_000 },
        turnId: "t2",
        now: t0,
        jitter: 0,
        context: { turnRunning: false },
      },
      { rateLimitAutoContinue: false },
    ).state;
    const armedNow = stepTurnRecovery(
      offered,
      { kind: "arm", now: t0 + 120_000, context: { turnRunning: false } },
      { rateLimitAutoContinue: false },
    );
    expect(armedNow.state.phase).toBe("dispatching");
    expect(armedNow.command?.kind).toBe("dispatch-recovery");

    const afterRefused = stepTurnRecovery(armedNow.state, {
      kind: "dispatch-refused",
      now: t0 + 120_100,
      reason: "Automation blocked by policy",
    });
    expect(afterRefused.state.phase).toBe("offered");
  });

  it("restores offered without exhausting rate-limit attempts when immediate arm past fallback reset is refused", () => {
    const policy: Partial<TurnRecoveryPolicy> = { rateLimitAutoContinue: false };
    const context: TurnRecoveryContext = { turnRunning: false };
    let now = 1_700_000_000_000;

    let state = stepTurnRecovery(
      INITIAL_TURN_RECOVERY_STATE,
      {
        kind: "turn-failed",
        failure: { kind: "rate-limit", message: "429 Too Many Requests" },
        turnId: "turn-1",
        now,
        jitter: 0,
        context,
      },
      policy,
    ).state;
    expect(state.phase).toBe("offered");

    // Advance past the 60s fallback schedule; tick on offered is a no-op.
    now += DEFAULT_TURN_RECOVERY_POLICY.rateLimitFallbackDelayMs;
    state = stepTurnRecovery(state, { kind: "tick", now, context }, policy).state;
    expect(state.phase).toBe("offered");

    // Clicking arm dispatches immediately (manual: false, priorPhase: "offered");
    // refusal restores offered rather than resetting to idle.
    const armed = stepTurnRecovery(state, { kind: "arm", now, context }, policy);
    expect(armed.state.phase).toBe("dispatching");
    expect(armed.command).toMatchObject({
      kind: "dispatch-recovery",
      mode: "rate-limit",
      attempt: 1,
      manual: false,
    });

    const refused = stepTurnRecovery(
      armed.state,
      { kind: "dispatch-refused", now, reason: "Policy blocked" },
      policy,
    );
    expect(refused.state.phase).toBe("offered");
    expect(refused.state.attempt).toBe(1);
    expect(refused.state.priorPhase).toBeUndefined();
  });

  it("reanchors armedAt and lastDispatchedAt on backward clock jumps so ticks dispatch without livelocking", () => {
    const context: TurnRecoveryContext = { turnRunning: false };
    let now = 1_700_000_000_000;

    let state = stepTurnRecovery(INITIAL_TURN_RECOVERY_STATE, {
      kind: "turn-failed",
      failure: { kind: "transient-error", message: "503 Service Unavailable" },
      turnId: "turn-1",
      now,
      jitter: 0,
      context,
    }).state;

    now += DEFAULT_TURN_RECOVERY_POLICY.transientBaseDelayMs;
    const dispatched = stepTurnRecovery(state, { kind: "tick", now, context });
    expect(dispatched.command?.kind).toBe("dispatch-recovery");
    state = stepTurnRecovery(dispatched.state, {
      kind: "dispatch-accepted",
      turnId: "recovery-1",
    }).state;

    // 1. Failure after a backward clock jump past lastDispatchedAt must reanchor lastDispatchedAt
    // so ticking at the scheduled retry time dispatches immediately instead of livelocking until the old clock.
    const jumpedAfterAccept = now - 59_001;
    const failedAfterJump = stepTurnRecovery(state, {
      kind: "turn-failed",
      failure: { kind: "transient-error", message: "503 Service Unavailable" },
      turnId: "turn-2",
      now: jumpedAfterAccept,
      jitter: 0,
      context,
    }).state;
    expect(failedAfterJump.phase).toBe("armed");
    expect(failedAfterJump.scheduledAt! - jumpedAfterAccept).toBeLessThanOrEqual(
      DEFAULT_TURN_RECOVERY_POLICY.transientMaxDelayMs,
    );
    const dispatchAfterJumpFailure = stepTurnRecovery(failedAfterJump, {
      kind: "tick",
      now: failedAfterJump.scheduledAt!,
      context,
    });
    expect(dispatchAfterJumpFailure.command?.kind).toBe("dispatch-recovery");

    // 2. Backward jump while already armed (carrying a future lastDispatchedAt) must reanchor
    // armedAt, scheduledAt, and lastDispatchedAt so the next tick at scheduledAt dispatches.
    const armedBeforeJump = stepTurnRecovery(state, {
      kind: "turn-failed",
      failure: { kind: "transient-error", message: "503 Service Unavailable" },
      turnId: "turn-3",
      now,
      jitter: 0,
      context,
    }).state;
    const jumpedWhileArmed = now - 59_001;
    const reanchored = stepTurnRecovery(armedBeforeJump, {
      kind: "tick",
      now: jumpedWhileArmed,
      context,
    }).state;
    expect(reanchored.phase).toBe("armed");
    expect(reanchored.armedAt).toBe(jumpedWhileArmed);
    expect(reanchored.scheduledAt).toBeGreaterThan(jumpedWhileArmed);
    expect(reanchored.scheduledAt! - jumpedWhileArmed).toBeLessThanOrEqual(
      Math.max(DEFAULT_TURN_RECOVERY_POLICY.transientMaxDelayMs, DEFAULT_TURN_RECOVERY_POLICY.minCooldownMs),
    );
    const dispatchAfterReanchor = stepTurnRecovery(reanchored, {
      kind: "tick",
      now: reanchored.scheduledAt!,
      context,
    });
    expect(dispatchAfterReanchor.command?.kind).toBe("dispatch-recovery");

    // 3. When tick bumps scheduledAt to cooldownFloor, armedAt refreshes so a subsequent backward jump still dispatches on time.
    const customPolicy: Partial<TurnRecoveryPolicy> = {
      transientBaseDelayMs: 500,
      minCooldownMs: 5_000,
    };
    const armedShortDelay = stepTurnRecovery(
      state,
      {
        kind: "turn-failed",
        failure: { kind: "transient-error", message: "503 Service Unavailable" },
        turnId: "turn-4",
        now: now + 1_000,
        jitter: 0,
        context,
      },
      customPolicy,
    ).state;
    const floorBumped = stepTurnRecovery(
      { ...armedShortDelay, scheduledAt: now + 2_000 },
      { kind: "tick", now: now + 2_500, context },
      customPolicy,
    ).state;
    expect(floorBumped.phase).toBe("armed");
    expect(floorBumped.armedAt).toBe(now + 2_500);
    const backAfterFloorBump = stepTurnRecovery(
      floorBumped,
      { kind: "tick", now: now - 50_000, context },
      customPolicy,
    ).state;
    expect(backAfterFloorBump.phase).toBe("armed");
    expect(backAfterFloorBump.scheduledAt! - (now - 50_000)).toBeLessThanOrEqual(
      Math.max(DEFAULT_TURN_RECOVERY_POLICY.transientMaxDelayMs, customPolicy.minCooldownMs!),
    );
    const dispatchAfterFloorJump = stepTurnRecovery(
      backAfterFloorBump,
      { kind: "tick", now: backAfterFloorBump.scheduledAt!, context },
      customPolicy,
    );
    expect(dispatchAfterFloorJump.command?.kind).toBe("dispatch-recovery");
  });

  it("reanchors transient retries on dispatch-deferred and dispatch-refused after a backward clock jump while dispatching", () => {
    const context: TurnRecoveryContext = { turnRunning: false };
    const t0 = 1_700_000_000_000;
    const armed = stepTurnRecovery(INITIAL_TURN_RECOVERY_STATE, {
      kind: "turn-failed",
      failure: { kind: "transient-error", message: "503 Service Unavailable" },
      turnId: "turn-1",
      now: t0,
      jitter: 0,
      context,
    }).state;

    // Manual retry-now followed by backward jump and dispatch-deferred / dispatch-refused.
    const manualDispatching = stepTurnRecovery(armed, {
      kind: "retry-now",
      now: t0,
      context,
    }).state;
    const jumpedNow = t0 - 58_001;

    const deferredManual = stepTurnRecovery(manualDispatching, {
      kind: "dispatch-deferred",
      now: jumpedNow,
    }).state;
    expect(deferredManual.phase).toBe("armed");
    expect(deferredManual.scheduledAt! - jumpedNow).toBeLessThanOrEqual(
      DEFAULT_TURN_RECOVERY_POLICY.transientMaxDelayMs,
    );
    expect(
      stepTurnRecovery(deferredManual, { kind: "tick", now: deferredManual.scheduledAt!, context }).command?.kind,
    ).toBe("dispatch-recovery");

    const refusedManual = stepTurnRecovery(manualDispatching, {
      kind: "dispatch-refused",
      now: jumpedNow,
      reason: "Model unavailable",
    }).state;
    expect(refusedManual.phase).toBe("armed");
    expect(refusedManual.scheduledAt! - jumpedNow).toBeLessThanOrEqual(
      DEFAULT_TURN_RECOVERY_POLICY.transientMaxDelayMs,
    );
    expect(
      stepTurnRecovery(refusedManual, { kind: "tick", now: refusedManual.scheduledAt!, context }).command?.kind,
    ).toBe("dispatch-recovery");

    // Automatic tick dispatch followed by backward jump and dispatch-deferred must not pin to stale scheduledAt
    // or livelock on stale lastDispatchedAt.
    const autoDispatching = stepTurnRecovery(armed, {
      kind: "tick",
      now: armed.scheduledAt!,
      context,
    }).state;
    expect(autoDispatching.phase).toBe("dispatching");
    const hourBack = armed.scheduledAt! - 3_600_000;
    const deferredAuto = stepTurnRecovery(autoDispatching, {
      kind: "dispatch-deferred",
      now: hourBack,
    }).state;
    expect(deferredAuto.phase).toBe("armed");
    expect(deferredAuto.scheduledAt).toBe(hourBack + DEFAULT_TURN_RECOVERY_POLICY.deferredRetryMs);
    expect(
      stepTurnRecovery(deferredAuto, { kind: "tick", now: deferredAuto.scheduledAt!, context }).command?.kind,
    ).toBe("dispatch-recovery");
  });

  it("disarms an in-flight dispatch immediately when a locked context reports turn-failed", () => {
    const policy: Partial<TurnRecoveryPolicy> = { rateLimitAutoContinue: true };
    const t0 = 1_700_000_000_000;
    const armed = stepTurnRecovery(
      INITIAL_TURN_RECOVERY_STATE,
      {
        kind: "turn-failed",
        failure: { kind: "rate-limit", message: "429 Too Many Requests" },
        turnId: "turn-1",
        now: t0,
        jitter: 0,
        context: { turnRunning: false },
      },
      policy,
    ).state;
    const dispatching = stepTurnRecovery(
      armed,
      { kind: "tick", now: armed.scheduledAt!, context: { turnRunning: false } },
      policy,
    ).state;
    expect(dispatching.phase).toBe("dispatching");

    const disarmed = stepTurnRecovery(
      dispatching,
      {
        kind: "turn-failed",
        failure: { kind: "transient-error", message: "503 Service Unavailable" },
        turnId: "turn-2",
        now: armed.scheduledAt!,
        jitter: 0,
        context: { turnRunning: false, locked: true },
      },
      policy,
    ).state;
    expect(disarmed).toEqual(INITIAL_TURN_RECOVERY_STATE);

    const lateAccept = stepTurnRecovery(disarmed, {
      kind: "dispatch-accepted",
      turnId: "recovery-1",
    }).state;
    expect(lateAccept).toEqual(INITIAL_TURN_RECOVERY_STATE);
  });
});
