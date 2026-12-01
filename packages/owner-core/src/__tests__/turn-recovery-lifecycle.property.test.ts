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
          };

          for (const op of ops) {
            switch (op.kind) {
              case "fail-transient": {
                const turnId = op.duplicateTurnId && lastTurnId ? lastTurnId : `turn-${++turnCounter}`;
                lastTurnId = turnId;
                const failure: TurnRecoveryFailureClassification = {
                  kind: "transient-error",
                  message: "503 Service Unavailable",
                };
                apply({ kind: "turn-failed", failure, turnId, now, jitter: op.jitter, context });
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
                now += op.deltaMs;
                apply({ kind: "tick", now, context });
                break;
              }
              case "clock-jump": {
                const prevNow = now;
                now += op.deltaMs;
                if (now < prevNow) {
                  sawBackwardJumpSinceDispatch = true;
                }
                apply({ kind: "tick", now, context });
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
                break;
              }
              case "arm":
                apply({ kind: "arm", now, context });
                break;
              case "disarm":
                apply({ kind: "disarm" });
                break;
              case "retry-now":
                apply({ kind: "retry-now", now, context });
                if (pendingDispatch?.manual) {
                  resetEpisode();
                  pendingDispatch = {
                    kind: "dispatch-recovery",
                    mode: state.mode ?? "transient-error",
                    attempt: 1,
                    maxAttempts: 1,
                    promptText: "Continue where you left off.",
                    manual: true,
                  };
                }
                break;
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
                  apply({ kind: "dispatch-deferred", now, retryAfterMs: op.retryAfterMs });
                }
                break;
              case "refuse":
                if (state.phase === "dispatching") {
                  pendingDispatch = undefined;
                  apply({ kind: "dispatch-refused", reason: "Policy blocked" });
                  expect(state).toEqual(INITIAL_TURN_RECOVERY_STATE);
                  resetEpisode();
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
                apply({ kind: "policy-updated", policy });
                break;
              case "toggle-transient-policy":
                policy = { ...policy, transientErrorAutoRetry: op.enabled };
                apply({ kind: "policy-updated", policy });
                break;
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
});
