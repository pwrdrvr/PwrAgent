/**
 * The owner's turn-recovery lifecycle for one thread, as a pure reducer.
 *
 * Governs two recovery modes after a failed turn:
 *
 * - `rate-limit`: arms an opt-in / cancellable continuation
 *   (`"Continue where you left off."`) scheduled for `usageLimitResetAt` plus
 *   a small buffer and jitter. When `rateLimitAutoContinue` is disabled in
 *   settings, enters `offered` so the operator sees the reset countdown and
 *   can opt in inline without any timer running.
 * - `transient-error`: bounded exponential-backoff auto-retry with jitter and
 *   hard ceiling for transient 5xx / overload / transport drop failures.
 *
 * Nothing here is persisted to SQLite: a restart begins every thread cleanly
 * in `idle`, avoiding stale automatic retries or per-tick write volume.
 *
 * Invariants:
 * - Bounded attempts per mode AND bounded total automatic attempts per episode
 *   (reset only on clean `turn-completed` or explicit operator action).
 * - Cooldown floor between consecutive automatic dispatches.
 * - At most one recovery dispatch in flight at a time (`phase: "dispatching"`).
 * - Duplicate terminal failures for the same `turnId` do not double-count.
 * - Immediate disarmament on operator reply, user cancel, archive, settle,
 *   manual retry, non-retryable error, or another non-recovery turn starting.
 * - Safe against backward and forward wall-clock jumps and non-finite inputs.
 */

import {
  DEFAULT_RATE_LIMIT_AUTO_CONTINUE,
  DEFAULT_TRANSIENT_ERROR_AUTO_RETRY,
  TURN_RECOVERY_CONTINUATION_TEXT,
  TURN_RECOVERY_DEFERRED_RETRY_MS,
  TURN_RECOVERY_MIN_COOLDOWN_MS,
  TURN_RECOVERY_RATE_LIMIT_BUFFER_MS,
  TURN_RECOVERY_RATE_LIMIT_FALLBACK_DELAY_MS,
  TURN_RECOVERY_RATE_LIMIT_JITTER_MS,
  TURN_RECOVERY_RATE_LIMIT_MAX_ATTEMPTS,
  TURN_RECOVERY_RATE_LIMIT_MAX_WAIT_MS,
  TURN_RECOVERY_TRANSIENT_BASE_DELAY_MS,
  TURN_RECOVERY_TRANSIENT_JITTER_RATIO,
  TURN_RECOVERY_TRANSIENT_MAX_ATTEMPTS,
  TURN_RECOVERY_TRANSIENT_MAX_DELAY_MS,
  type AppServerThreadTurnRecoveryStatus,
  type TurnRecoveryMode,
  type TurnRecoveryPhase,
} from "@pwragent/shared/turn-recovery";

export type TurnRecoveryFailureClassification =
  | {
      kind: "rate-limit";
      message: string;
      reason?: string;
      /** Provider-reported epoch ms when the usage/rate limit resets. */
      resetAt?: number;
      /** Optional explicit retry-after delay in ms when no absolute resetAt exists. */
      retryAfterMs?: number;
    }
  | {
      kind: "transient-error";
      message: string;
      reason?: string;
      /** Optional server-suggested retry-after delay in ms (clamped to ceiling). */
      retryAfterMs?: number;
    }
  | {
      kind: "non-retryable";
      message: string;
      reason?: string;
    };

export type TurnRecoveryPolicy = {
  rateLimitAutoContinue: boolean;
  transientErrorAutoRetry: boolean;
  transientMaxAttempts: number;
  rateLimitMaxAttempts: number;
  transientBaseDelayMs: number;
  transientMaxDelayMs: number;
  transientJitterRatio: number;
  rateLimitBufferMs: number;
  rateLimitJitterMs: number;
  rateLimitFallbackDelayMs: number;
  rateLimitMaxWaitMs: number;
  minCooldownMs: number;
  deferredRetryMs: number;
};

export const DEFAULT_TURN_RECOVERY_POLICY: TurnRecoveryPolicy = {
  rateLimitAutoContinue: DEFAULT_RATE_LIMIT_AUTO_CONTINUE,
  transientErrorAutoRetry: DEFAULT_TRANSIENT_ERROR_AUTO_RETRY,
  transientMaxAttempts: TURN_RECOVERY_TRANSIENT_MAX_ATTEMPTS,
  rateLimitMaxAttempts: TURN_RECOVERY_RATE_LIMIT_MAX_ATTEMPTS,
  transientBaseDelayMs: TURN_RECOVERY_TRANSIENT_BASE_DELAY_MS,
  transientMaxDelayMs: TURN_RECOVERY_TRANSIENT_MAX_DELAY_MS,
  transientJitterRatio: TURN_RECOVERY_TRANSIENT_JITTER_RATIO,
  rateLimitBufferMs: TURN_RECOVERY_RATE_LIMIT_BUFFER_MS,
  rateLimitJitterMs: TURN_RECOVERY_RATE_LIMIT_JITTER_MS,
  rateLimitFallbackDelayMs: TURN_RECOVERY_RATE_LIMIT_FALLBACK_DELAY_MS,
  rateLimitMaxWaitMs: TURN_RECOVERY_RATE_LIMIT_MAX_WAIT_MS,
  minCooldownMs: TURN_RECOVERY_MIN_COOLDOWN_MS,
  deferredRetryMs: TURN_RECOVERY_DEFERRED_RETRY_MS,
};

/** What the owner knows about the thread right now. */
export type TurnRecoveryContext = {
  turnRunning: boolean;
  hasQueuedWork?: boolean;
  archived?: boolean;
  settled?: boolean;
  locked?: boolean;
};

/**
 * Failure streak preserved across an accepted automatic recovery turn until
 * that turn either completes cleanly or is cleared by operator action.
 */
export type TurnRecoveryStreak = {
  mode: TurnRecoveryMode;
  /** Number of automatic attempts used for `mode` in this episode. */
  attempt: number;
  /** Automatic rate-limit attempts used in this episode. */
  rateLimitAttempts: number;
  /** Automatic transient-error attempts used in this episode. */
  transientAttempts: number;
  /** Total automatic attempts used across all modes in this episode. */
  totalAttempts: number;
  /** Wall-clock epoch ms of the most recent automatic dispatch. */
  lastDispatchedAt?: number;
  /** Turn id of the currently running automatic recovery turn, when known. */
  activeRecoveryTurnId?: string;
  /** Most recent failed turn id already counted in this episode. */
  lastFailedTurnId?: string;
};

export type TurnRecoveryState = {
  phase: TurnRecoveryPhase;
  mode?: TurnRecoveryMode;
  attempt?: number;
  maxAttempts?: number;
  rateLimitAttempts?: number;
  transientAttempts?: number;
  totalAttempts?: number;
  armedAt?: number;
  scheduledAt?: number;
  /** Bounded original wait duration in ms (used to recover from backward clock jumps). */
  waitDurationMs?: number;
  /** Provider-reported absolute reset epoch ms for rate-limit mode. */
  resetAt?: number;
  /** Concise human-readable reason for the failure/recovery. */
  reason?: string;
  lastDispatchedAt?: number;
  lastFailedTurnId?: string;
  manualDispatch?: boolean;
  /** Phase before an operator-initiated dispatch (`retry-now` or immediate `arm`), restored if refused or busy. */
  priorPhase?: "offered" | "armed" | "exhausted";
  /** Consecutive busy/deferred retries without an explicit retry-after, used for bounded backoff. */
  deferredCount?: number;
  /** Preserved while an accepted automatic recovery turn is running. */
  streak?: TurnRecoveryStreak;
};

export type TurnRecoveryInput =
  | {
      kind: "turn-failed";
      failure: TurnRecoveryFailureClassification;
      turnId?: string;
      now: number;
      /** Deterministic uniform scalar in `[0, 1)` for jitter computation. */
      jitter?: number;
      context: TurnRecoveryContext;
    }
  | {
      kind: "tick";
      now: number;
      context: TurnRecoveryContext;
    }
  | {
      kind: "arm";
      now: number;
      context: TurnRecoveryContext;
    }
  | {
      kind: "disarm";
    }
  | {
      kind: "retry-now";
      now: number;
      context: TurnRecoveryContext;
    }
  | {
      kind: "dispatch-accepted";
      turnId?: string;
    }
  | {
      kind: "dispatch-deferred";
      now: number;
      retryAfterMs?: number;
    }
  | {
      kind: "dispatch-refused";
      now?: number;
      reason?: string;
    }
  | {
      kind: "rate-limit-reset-updated";
      resetAt: number;
      now: number;
      jitter?: number;
    }
  | {
      kind: "turn-started";
      turnId?: string;
      isRecoveryTurn?: boolean;
    }
  | {
      kind: "turn-completed";
      turnId?: string;
    }
  | {
      kind: "turn-cancelled";
      turnId?: string;
    }
  | { kind: "operator-message" }
  | { kind: "cancel" }
  | { kind: "archive" }
  | { kind: "settle" }
  | { kind: "policy-updated"; policy: Partial<Pick<TurnRecoveryPolicy, "rateLimitAutoContinue" | "transientErrorAutoRetry">> }
  | { kind: "reset" };

export type TurnRecoveryCommand = {
  kind: "dispatch-recovery";
  mode: TurnRecoveryMode;
  attempt: number;
  maxAttempts: number;
  promptText: string;
  manual: boolean;
};

export type TurnRecoveryStep = {
  state: TurnRecoveryState;
  command?: TurnRecoveryCommand;
};

export const INITIAL_TURN_RECOVERY_STATE: TurnRecoveryState = { phase: "idle" };

function normalizeJitter(jitter: number | undefined): number {
  if (jitter === undefined || !Number.isFinite(jitter)) return 0;
  if (jitter <= 0) return 0;
  if (jitter >= 1) return 1 - Number.EPSILON;
  return jitter;
}

function normalizePositiveInt(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 0 ? 0 : floored;
}

function normalizeNonNegativeMs(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function resolvePolicy(overrides?: Partial<TurnRecoveryPolicy>): TurnRecoveryPolicy {
  if (!overrides) return DEFAULT_TURN_RECOVERY_POLICY;
  const base = DEFAULT_TURN_RECOVERY_POLICY;
  const transientBaseDelayMs = normalizeNonNegativeMs(
    overrides.transientBaseDelayMs ?? base.transientBaseDelayMs,
    base.transientBaseDelayMs,
  );
  const transientMaxDelayMs = Math.max(
    transientBaseDelayMs,
    normalizeNonNegativeMs(
      overrides.transientMaxDelayMs ?? base.transientMaxDelayMs,
      base.transientMaxDelayMs,
    ),
  );
  const transientJitterRatio =
    overrides.transientJitterRatio !== undefined
    && Number.isFinite(overrides.transientJitterRatio)
    && overrides.transientJitterRatio >= 0
      ? Math.min(overrides.transientJitterRatio, 1)
      : base.transientJitterRatio;
  return {
    rateLimitAutoContinue: overrides.rateLimitAutoContinue ?? base.rateLimitAutoContinue,
    transientErrorAutoRetry: overrides.transientErrorAutoRetry ?? base.transientErrorAutoRetry,
    transientMaxAttempts: normalizePositiveInt(
      overrides.transientMaxAttempts ?? base.transientMaxAttempts,
      base.transientMaxAttempts,
    ),
    rateLimitMaxAttempts: normalizePositiveInt(
      overrides.rateLimitMaxAttempts ?? base.rateLimitMaxAttempts,
      base.rateLimitMaxAttempts,
    ),
    transientBaseDelayMs,
    transientMaxDelayMs,
    transientJitterRatio,
    rateLimitBufferMs: normalizeNonNegativeMs(
      overrides.rateLimitBufferMs ?? base.rateLimitBufferMs,
      base.rateLimitBufferMs,
    ),
    rateLimitJitterMs: normalizeNonNegativeMs(
      overrides.rateLimitJitterMs ?? base.rateLimitJitterMs,
      base.rateLimitJitterMs,
    ),
    rateLimitFallbackDelayMs: normalizeNonNegativeMs(
      overrides.rateLimitFallbackDelayMs ?? base.rateLimitFallbackDelayMs,
      base.rateLimitFallbackDelayMs,
    ),
    rateLimitMaxWaitMs: Math.max(
      1_000,
      normalizeNonNegativeMs(
        overrides.rateLimitMaxWaitMs ?? base.rateLimitMaxWaitMs,
        base.rateLimitMaxWaitMs,
      ),
    ),
    minCooldownMs: normalizeNonNegativeMs(
      overrides.minCooldownMs ?? base.minCooldownMs,
      base.minCooldownMs,
    ),
    deferredRetryMs: Math.max(
      1_000,
      normalizeNonNegativeMs(
        overrides.deferredRetryMs ?? base.deferredRetryMs,
        base.deferredRetryMs,
      ),
    ),
  };
}

function isBlockedByContext(context: TurnRecoveryContext): boolean {
  return Boolean(context.archived || context.settled || context.locked);
}

/**
 * Exponential backoff `base * 2^(attempt - 1)` with bounded additive jitter,
 * clamped to `transientMaxDelayMs`. Respects an optional server `retryAfterMs`
 * without exceeding the hard ceiling.
 */
export function computeTransientBackoffDelayMs(params: {
  attempt: number;
  jitter?: number;
  retryAfterMs?: number;
  policy?: Partial<TurnRecoveryPolicy>;
}): number {
  const policy = resolvePolicy(params.policy);
  const safeAttempt = Math.max(1, Math.floor(params.attempt));
  const exponent = Math.min(safeAttempt - 1, 20);
  const exponential = Math.min(
    policy.transientBaseDelayMs * Math.pow(2, exponent),
    policy.transientMaxDelayMs,
  );
  const suggested =
    params.retryAfterMs !== undefined
    && Number.isFinite(params.retryAfterMs)
    && params.retryAfterMs > 0
      ? Math.min(Math.ceil(params.retryAfterMs), policy.transientMaxDelayMs)
      : 0;
  const base = Math.max(exponential, suggested);
  const jitterSpan = Math.floor(base * policy.transientJitterRatio);
  const jitterOffset = Math.floor(normalizeJitter(params.jitter) * (jitterSpan + 1));
  return Math.min(base + jitterOffset, policy.transientMaxDelayMs);
}

/**
 * Computes the scheduled dispatch timestamp for a rate-limit continuation:
 * - When `resetAt` is a valid future epoch ms, schedules at
 *   `resetAt + buffer + jitter`, clamped to `now + rateLimitMaxWaitMs`.
 * - When `retryAfterMs` is given, schedules at `now + retryAfterMs + jitter`.
 * - Otherwise falls back to scaled backoff from `rateLimitFallbackDelayMs`.
 */
export function computeRateLimitSchedule(params: {
  now: number;
  attempt: number;
  resetAt?: number;
  retryAfterMs?: number;
  jitter?: number;
  cooldownFloor?: number;
  policy?: Partial<TurnRecoveryPolicy>;
}): { scheduledAt: number; resetAt?: number; waitDurationMs: number } {
  const policy = resolvePolicy(params.policy);
  const jitterOffset = Math.floor(normalizeJitter(params.jitter) * (policy.rateLimitJitterMs + 1));
  const maxScheduledAt = params.now + policy.rateLimitMaxWaitMs;
  const minFloor = Math.max(
    params.now + policy.minCooldownMs,
    params.cooldownFloor ?? 0,
  );

  let target: number;
  let validResetAt: number | undefined;

  if (
    params.resetAt !== undefined
    && Number.isFinite(params.resetAt)
    && params.resetAt > params.now
  ) {
    validResetAt = Math.min(Math.ceil(params.resetAt), maxScheduledAt);
    target = validResetAt + policy.rateLimitBufferMs + jitterOffset;
  } else if (
    params.retryAfterMs !== undefined
    && Number.isFinite(params.retryAfterMs)
    && params.retryAfterMs > 0
  ) {
    const clampedRetry = Math.min(Math.ceil(params.retryAfterMs), policy.rateLimitMaxWaitMs);
    validResetAt = params.now + clampedRetry;
    target = validResetAt + policy.rateLimitBufferMs + jitterOffset;
  } else {
    const safeAttempt = Math.max(1, Math.floor(params.attempt));
    const exponent = Math.min(safeAttempt - 1, 10);
    const fallbackDelay = Math.min(
      policy.rateLimitFallbackDelayMs * Math.pow(2, exponent),
      policy.rateLimitMaxWaitMs,
    );
    target = params.now + fallbackDelay + jitterOffset;
  }

  const scheduledAt = Math.min(Math.max(target, minFloor), maxScheduledAt);
  return {
    scheduledAt,
    ...(validResetAt !== undefined ? { resetAt: validResetAt } : {}),
    waitDurationMs: Math.max(0, scheduledAt - params.now),
  };
}

function cooldownFloorFor(
  lastDispatchedAt: number | undefined,
  now: number,
  policy: TurnRecoveryPolicy,
): number {
  if (lastDispatchedAt === undefined || !Number.isFinite(lastDispatchedAt)) {
    return now;
  }
  // If clock jumped backwards past lastDispatchedAt, do not stall until the
  // old future timestamp; apply a fresh minimum cooldown from `now`.
  if (now < lastDispatchedAt) {
    return now + policy.minCooldownMs;
  }
  return Math.max(now, lastDispatchedAt + policy.minCooldownMs);
}

function maxAttemptsForMode(mode: TurnRecoveryMode, policy: TurnRecoveryPolicy): number {
  return mode === "rate-limit" ? policy.rateLimitMaxAttempts : policy.transientMaxAttempts;
}

function maxEpisodeAttempts(policy: TurnRecoveryPolicy): number {
  return policy.rateLimitMaxAttempts + policy.transientMaxAttempts;
}

const MAX_DEFERRED_BACKOFF_MS = 30_000;

function computeDeferredBackoffMs(
  deferredCount: number,
  policy: TurnRecoveryPolicy,
): number {
  const exponent = Math.min(Math.max(0, deferredCount - 1), 3);
  const ceiling = Math.min(
    Math.max(policy.deferredRetryMs, MAX_DEFERRED_BACKOFF_MS),
    policy.rateLimitMaxWaitMs,
  );
  return Math.min(policy.deferredRetryMs * Math.pow(2, exponent), ceiling);
}

function reanchorLastDispatchedAt(
  lastDispatchedAt: number | undefined,
  now: number,
): number | undefined {
  if (lastDispatchedAt === undefined || !Number.isFinite(lastDispatchedAt)) {
    return lastDispatchedAt;
  }
  return now < lastDispatchedAt ? now : lastDispatchedAt;
}

function reanchorBackwardClockJump(
  state: TurnRecoveryState,
  now: number,
  policy: TurnRecoveryPolicy,
): TurnRecoveryState {
  const lastDispatchedAt = reanchorLastDispatchedAt(state.lastDispatchedAt, now);
  const base =
    lastDispatchedAt !== state.lastDispatchedAt
      ? { ...state, lastDispatchedAt }
      : state;
  if (base.armedAt === undefined || now >= base.armedAt) {
    return base;
  }
  const floor = cooldownFloorFor(base.lastDispatchedAt, now, policy);
  const maxWait = base.mode === "rate-limit"
    ? policy.rateLimitMaxWaitMs
    : policy.transientMaxDelayMs;
  if (base.mode === "rate-limit" && base.resetAt !== undefined) {
    const maxScheduledAt = now + maxWait;
    const clampedTarget = base.scheduledAt !== undefined
      ? Math.min(base.scheduledAt, maxScheduledAt)
      : maxScheduledAt;
    const scheduledAt = Math.min(Math.max(clampedTarget, floor), maxScheduledAt);
    return {
      ...base,
      armedAt: now,
      scheduledAt,
      waitDurationMs: Math.max(0, scheduledAt - now),
    };
  }
  const reanchoredWait = Math.min(base.waitDurationMs ?? maxWait, maxWait);
  const scheduledAt = Math.max(now + reanchoredWait, floor);
  return {
    ...base,
    armedAt: now,
    scheduledAt,
    waitDurationMs: Math.max(0, scheduledAt - now),
  };
}

function dispatchCommand(
  state: TurnRecoveryState,
  now: number,
  manual: boolean,
  priorPhaseOverride?: "offered" | "armed" | "exhausted",
): TurnRecoveryStep {
  if (!state.mode) return { state: INITIAL_TURN_RECOVERY_STATE };
  const attempt = state.attempt ?? 1;
  const maxAttempts = state.maxAttempts ?? 1;
  const priorPhase =
    priorPhaseOverride
    ?? (manual && (state.phase === "offered" || state.phase === "armed" || state.phase === "exhausted")
      ? state.phase
      : undefined);
  return {
    state: {
      ...state,
      phase: "dispatching",
      ...(manual ? {} : { lastDispatchedAt: now }),
      manualDispatch: manual,
      ...(priorPhase ? { priorPhase } : { priorPhase: undefined }),
      streak: undefined,
    },
    command: {
      kind: "dispatch-recovery",
      mode: state.mode,
      attempt,
      maxAttempts,
      promptText: TURN_RECOVERY_CONTINUATION_TEXT,
      manual,
    },
  };
}

export function stepTurnRecovery(
  state: TurnRecoveryState,
  input: TurnRecoveryInput,
  policyOverrides?: Partial<TurnRecoveryPolicy>,
): TurnRecoveryStep {
  const policy = resolvePolicy(policyOverrides);

  switch (input.kind) {
    case "reset":
    case "cancel":
    case "operator-message":
    case "archive":
    case "settle":
    case "turn-completed":
    case "turn-cancelled":
      return { state: INITIAL_TURN_RECOVERY_STATE };

    case "turn-started": {
      if (input.isRecoveryTurn) {
        if (state.streak) {
          return {
            state: {
              ...state,
              streak: {
                ...state.streak,
                ...(input.turnId ? { activeRecoveryTurnId: input.turnId } : {}),
              },
            },
          };
        }
        return { state };
      }
      // Any non-recovery turn (operator, automation, scheduled) supersedes recovery.
      return { state: INITIAL_TURN_RECOVERY_STATE };
    }

    case "policy-updated": {
      if (
        state.phase === "armed"
        && state.mode === "transient-error"
        && input.policy.transientErrorAutoRetry === false
      ) {
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }
      if (
        state.phase === "armed"
        && state.mode === "rate-limit"
        && input.policy.rateLimitAutoContinue === false
      ) {
        return { state: { ...state, phase: "offered" } };
      }
      return { state };
    }

    case "disarm": {
      if (state.phase === "armed" && state.mode === "rate-limit") {
        return { state: { ...state, phase: "offered" } };
      }
      return { state };
    }

    case "arm": {
      if (state.phase !== "offered" || state.mode !== "rate-limit") {
        return { state };
      }
      if (!Number.isFinite(input.now)) return { state };
      if (isBlockedByContext(input.context)) {
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }
      const current = reanchorBackwardClockJump(state, input.now, policy);
      const floor = cooldownFloorFor(current.lastDispatchedAt, input.now, policy);
      let scheduledAt = Math.min(
        Math.max(current.scheduledAt ?? input.now, floor),
        input.now + policy.rateLimitMaxWaitMs,
      );
      if (input.now >= scheduledAt && (input.context.turnRunning || input.context.hasQueuedWork)) {
        // Defer past active/queued work so the controller never enters a 0 ms timer loop.
        scheduledAt = input.now + policy.deferredRetryMs;
      }
      const armedState: TurnRecoveryState = {
        ...current,
        phase: "armed",
        armedAt: input.now,
        scheduledAt,
        waitDurationMs: Math.max(0, scheduledAt - input.now),
        deferredCount: undefined,
      };
      if (!input.context.turnRunning && !input.context.hasQueuedWork && input.now >= scheduledAt) {
        return dispatchCommand(armedState, input.now, false, "offered");
      }
      return { state: armedState };
    }

    case "retry-now": {
      if (
        state.phase !== "armed"
        && state.phase !== "offered"
        && state.phase !== "exhausted"
      ) {
        return { state };
      }
      if (!Number.isFinite(input.now)) return { state };
      if (isBlockedByContext(input.context)) {
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }
      if (input.context.turnRunning) {
        // Leave state intact so the caller can surface an actionable error.
        return { state };
      }
      return dispatchCommand(state, input.now, true);
    }

    case "dispatch-accepted": {
      if (state.phase !== "dispatching") return { state };
      if (state.manualDispatch || !state.mode) {
        // Manual retry disarms recovery and resets the automatic streak cleanly.
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }
      const rateLimitAttempts =
        state.rateLimitAttempts ?? (state.mode === "rate-limit" ? (state.attempt ?? 1) : 0);
      const transientAttempts =
        state.transientAttempts ?? (state.mode === "transient-error" ? (state.attempt ?? 1) : 0);
      return {
        state: {
          phase: "idle",
          streak: {
            mode: state.mode,
            attempt: state.attempt ?? 1,
            rateLimitAttempts,
            transientAttempts,
            totalAttempts: state.totalAttempts ?? (rateLimitAttempts + transientAttempts),
            ...(state.lastDispatchedAt !== undefined ? { lastDispatchedAt: state.lastDispatchedAt } : {}),
            ...(input.turnId ? { activeRecoveryTurnId: input.turnId } : {}),
            ...(state.lastFailedTurnId ? { lastFailedTurnId: state.lastFailedTurnId } : {}),
          },
        },
      };
    }

    case "dispatch-deferred": {
      if (state.phase !== "dispatching") return { state };
      if (!state.mode) {
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }
      const hasExplicitRetryAfter =
        input.retryAfterMs !== undefined
        && Number.isFinite(input.retryAfterMs)
        && input.retryAfterMs > 0;
      const nextDeferredCount = hasExplicitRetryAfter ? 0 : (state.deferredCount ?? 0) + 1;
      const deferMs = hasExplicitRetryAfter
        ? Math.min(Math.ceil(input.retryAfterMs!), policy.rateLimitMaxWaitMs)
        : computeDeferredBackoffMs(nextDeferredCount, policy);
      if (state.manualDispatch) {
        const restoredPhase = state.priorPhase ?? "offered";
        if (restoredPhase === "armed" && state.mode === "transient-error" && !policy.transientErrorAutoRetry) {
          return { state: INITIAL_TURN_RECOVERY_STATE };
        }
        const hasNow = Number.isFinite(input.now);
        const reanchoredLastDispatchedAt = hasNow
          ? reanchorLastDispatchedAt(state.lastDispatchedAt, input.now)
          : state.lastDispatchedAt;
        const baseState = hasNow
          ? restoredPhase === "armed"
            ? reanchorBackwardClockJump(state, input.now, policy)
            : reanchoredLastDispatchedAt !== state.lastDispatchedAt
              ? { ...state, lastDispatchedAt: reanchoredLastDispatchedAt }
              : state
          : state;
        const floor = hasNow
          ? cooldownFloorFor(baseState.lastDispatchedAt, input.now, policy)
          : input.now;
        const needsRebump =
          restoredPhase === "armed"
          && hasNow
          && ((baseState.scheduledAt ?? input.now) <= input.now
            || (baseState.scheduledAt ?? input.now) < floor);
        const scheduledAt = needsRebump
          ? Math.max(input.now + deferMs, floor)
          : baseState.scheduledAt;
        return {
          state: {
            ...baseState,
            phase: restoredPhase,
            manualDispatch: undefined,
            priorPhase: undefined,
            ...(needsRebump
              ? {
                  armedAt: input.now,
                  scheduledAt,
                  waitDurationMs: Math.max(0, scheduledAt! - input.now),
                  deferredCount: nextDeferredCount || undefined,
                }
              : {}),
          },
        };
      }
      if (state.mode === "transient-error" && !policy.transientErrorAutoRetry) {
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }
      if (!Number.isFinite(input.now)) {
        return { state: { ...state, phase: "armed", priorPhase: undefined } };
      }
      const lastDispatchedAt = reanchorLastDispatchedAt(state.lastDispatchedAt, input.now);
      const floor = cooldownFloorFor(lastDispatchedAt, input.now, policy);
      const scheduledAt = Math.max(input.now + deferMs, floor);
      return {
        state: {
          ...state,
          phase: "armed",
          priorPhase: undefined,
          armedAt: input.now,
          scheduledAt,
          waitDurationMs: Math.max(0, scheduledAt - input.now),
          deferredCount: nextDeferredCount || undefined,
          ...(lastDispatchedAt !== undefined ? { lastDispatchedAt } : {}),
        },
      };
    }

    case "dispatch-refused": {
      if (state.phase !== "dispatching") return { state };
      if ((state.manualDispatch || state.priorPhase !== undefined) && state.mode) {
        const restoredPhase = state.priorPhase ?? "offered";
        if (restoredPhase === "armed" && state.mode === "transient-error" && !policy.transientErrorAutoRetry) {
          return { state: INITIAL_TURN_RECOVERY_STATE };
        }
        const hasNow = input.now !== undefined && Number.isFinite(input.now);
        const reanchoredLastDispatchedAt = hasNow
          ? reanchorLastDispatchedAt(state.lastDispatchedAt, input.now!)
          : state.lastDispatchedAt;
        const baseState = hasNow
          ? restoredPhase === "armed"
            ? reanchorBackwardClockJump(state, input.now!, policy)
            : reanchoredLastDispatchedAt !== state.lastDispatchedAt
              ? { ...state, lastDispatchedAt: reanchoredLastDispatchedAt }
              : state
          : state;
        const floor = hasNow
          ? cooldownFloorFor(baseState.lastDispatchedAt, input.now!, policy)
          : 0;
        const needsRebump =
          restoredPhase === "armed"
          && hasNow
          && ((baseState.scheduledAt ?? input.now!) <= input.now!
            || (baseState.scheduledAt ?? input.now!) < floor);
        const rebumpScheduledAt = hasNow
          ? Math.max(input.now! + policy.deferredRetryMs, floor)
          : undefined;
        return {
          state: {
            ...baseState,
            phase: restoredPhase,
            manualDispatch: undefined,
            priorPhase: undefined,
            ...(needsRebump
              ? {
                  armedAt: input.now!,
                  scheduledAt: rebumpScheduledAt,
                  waitDurationMs: Math.max(0, rebumpScheduledAt! - input.now!),
                }
              : {}),
          },
        };
      }
      return { state: INITIAL_TURN_RECOVERY_STATE };
    }

    case "rate-limit-reset-updated": {
      if (
        (state.phase !== "armed" && state.phase !== "offered")
        || state.mode !== "rate-limit"
      ) {
        return { state };
      }
      if (!Number.isFinite(input.now) || !Number.isFinite(input.resetAt) || input.resetAt <= input.now) {
        return { state };
      }
      const lastDispatchedAt = reanchorLastDispatchedAt(state.lastDispatchedAt, input.now);
      const floor = cooldownFloorFor(lastDispatchedAt, input.now, policy);
      const schedule = computeRateLimitSchedule({
        now: input.now,
        attempt: state.attempt ?? 1,
        resetAt: input.resetAt,
        jitter: input.jitter,
        cooldownFloor: floor,
        policy,
      });
      return {
        state: {
          ...state,
          armedAt: input.now,
          scheduledAt: schedule.scheduledAt,
          waitDurationMs: schedule.waitDurationMs,
          deferredCount: undefined,
          ...(lastDispatchedAt !== undefined ? { lastDispatchedAt } : {}),
          ...(schedule.resetAt !== undefined ? { resetAt: schedule.resetAt } : {}),
        },
      };
    }

    case "tick": {
      if (state.phase !== "armed" || !state.mode) return { state };
      if (!Number.isFinite(input.now)) return { state };
      if (state.mode === "transient-error" && !policy.transientErrorAutoRetry) {
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }
      if (isBlockedByContext(input.context)) {
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }

      // Guard against backward wall-clock jumps so retries never stall indefinitely.
      const current = reanchorBackwardClockJump(state, input.now, policy);

      const floor = cooldownFloorFor(current.lastDispatchedAt, input.now, policy);
      const scheduledAt = Math.max(current.scheduledAt ?? input.now, floor);

      if (input.context.turnRunning || input.context.hasQueuedWork) {
        if (input.now >= scheduledAt) {
          // Advance past `now` with bounded backoff so the controller never enters a 0 ms busy-spin loop.
          const nextDeferredCount = (current.deferredCount ?? 0) + 1;
          const deferMs = computeDeferredBackoffMs(nextDeferredCount, policy);
          const deferredAt = input.now + deferMs;
          return {
            state: {
              ...current,
              armedAt: input.now,
              scheduledAt: deferredAt,
              waitDurationMs: deferMs,
              deferredCount: nextDeferredCount,
            },
          };
        }
        return scheduledAt !== current.scheduledAt
          ? {
              state: {
                ...current,
                armedAt: input.now,
                scheduledAt,
                waitDurationMs: Math.max(0, scheduledAt - input.now),
              },
            }
          : { state: current };
      }

      if (input.now < scheduledAt) {
        return scheduledAt !== current.scheduledAt
          ? {
              state: {
                ...current,
                armedAt: input.now,
                scheduledAt,
                waitDurationMs: Math.max(0, scheduledAt - input.now),
              },
            }
          : { state: current };
      }

      return dispatchCommand(current, input.now, false);
    }

    case "turn-failed": {
      if (!Number.isFinite(input.now)) return { state };
      if (input.failure.kind === "non-retryable") {
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }
      if (isBlockedByContext(input.context)) {
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }

      // Deduplicate duplicate terminal notifications for the same failed turn.
      const prevFailedTurnId = state.lastFailedTurnId ?? state.streak?.lastFailedTurnId;
      if (input.turnId && prevFailedTurnId === input.turnId) {
        return { state };
      }

      // If a recovery dispatch is still awaiting provider acceptance, do not
      // treat an unrelated earlier turn's stale failure as failing the new dispatch.
      if (state.phase === "dispatching") {
        return { state };
      }

      const mode: TurnRecoveryMode = input.failure.kind;
      const modeMax = maxAttemptsForMode(mode, policy);
      const episodeMax = maxEpisodeAttempts(policy);

      // Carry forward per-mode and episode-total attempt counts across mode
      // switches so alternating failure kinds cannot bypass per-mode caps.
      const prevRateLimitAttempts =
        state.rateLimitAttempts
        ?? state.streak?.rateLimitAttempts
        ?? (state.mode === "rate-limit" ? (state.attempt ?? 0) : 0);
      const prevTransientAttempts =
        state.transientAttempts
        ?? state.streak?.transientAttempts
        ?? (state.mode === "transient-error" ? (state.attempt ?? 0) : 0);
      const prevModeAttempts =
        mode === "rate-limit" ? prevRateLimitAttempts : prevTransientAttempts;
      const prevTotalAttempts =
        state.totalAttempts
        ?? state.streak?.totalAttempts
        ?? (prevRateLimitAttempts + prevTransientAttempts);
      const lastDispatchedAt = reanchorLastDispatchedAt(
        state.lastDispatchedAt ?? state.streak?.lastDispatchedAt,
        input.now,
      );

      const nextAttempt = prevModeAttempts + 1;
      const nextTotalAttempts = prevTotalAttempts + 1;
      const nextRateLimitAttempts =
        mode === "rate-limit" ? nextAttempt : prevRateLimitAttempts;
      const nextTransientAttempts =
        mode === "transient-error" ? nextAttempt : prevTransientAttempts;

      if (mode === "transient-error" && !policy.transientErrorAutoRetry) {
        return { state: INITIAL_TURN_RECOVERY_STATE };
      }

      if (modeMax === 0 || nextAttempt > modeMax || nextTotalAttempts > episodeMax) {
        // Surface an exhausted banner whenever at least one automatic attempt
        // ran in this episode, including when episodeMax is reached on a mode switch.
        if (prevTotalAttempts === 0) {
          return { state: INITIAL_TURN_RECOVERY_STATE };
        }
        return {
          state: {
            phase: "exhausted",
            mode,
            attempt: prevModeAttempts > 0 ? prevModeAttempts : prevTotalAttempts,
            maxAttempts: prevModeAttempts > 0 ? modeMax : episodeMax,
            rateLimitAttempts: prevRateLimitAttempts,
            transientAttempts: prevTransientAttempts,
            totalAttempts: prevTotalAttempts,
            armedAt: input.now,
            reason: input.failure.reason ?? input.failure.message,
            ...(lastDispatchedAt !== undefined ? { lastDispatchedAt } : {}),
            ...(input.turnId ? { lastFailedTurnId: input.turnId } : {}),
          },
        };
      }

      const floor = cooldownFloorFor(lastDispatchedAt, input.now, policy);

      if (input.failure.kind === "transient-error") {
        const delayMs = computeTransientBackoffDelayMs({
          attempt: nextAttempt,
          jitter: input.jitter,
          retryAfterMs: input.failure.retryAfterMs,
          policy,
        });
        const scheduledAt = Math.max(input.now + delayMs, floor);
        return {
          state: {
            phase: "armed",
            mode: "transient-error",
            attempt: nextAttempt,
            maxAttempts: modeMax,
            rateLimitAttempts: nextRateLimitAttempts,
            transientAttempts: nextTransientAttempts,
            totalAttempts: nextTotalAttempts,
            armedAt: input.now,
            scheduledAt,
            waitDurationMs: Math.max(0, scheduledAt - input.now),
            reason: input.failure.reason ?? input.failure.message,
            ...(lastDispatchedAt !== undefined ? { lastDispatchedAt } : {}),
            ...(input.turnId ? { lastFailedTurnId: input.turnId } : {}),
          },
        };
      }

      // Rate-limit mode: compute reset schedule and enter `armed` if opted in,
      // or `offered` if auto-continue is disabled in settings.
      const schedule = computeRateLimitSchedule({
        now: input.now,
        attempt: nextAttempt,
        resetAt: input.failure.resetAt,
        retryAfterMs: input.failure.retryAfterMs,
        jitter: input.jitter,
        cooldownFloor: floor,
        policy,
      });
      return {
        state: {
          phase: policy.rateLimitAutoContinue ? "armed" : "offered",
          mode: "rate-limit",
          attempt: nextAttempt,
          maxAttempts: modeMax,
          rateLimitAttempts: nextRateLimitAttempts,
          transientAttempts: nextTransientAttempts,
          totalAttempts: nextTotalAttempts,
          armedAt: input.now,
          scheduledAt: schedule.scheduledAt,
          waitDurationMs: schedule.waitDurationMs,
          ...(schedule.resetAt !== undefined ? { resetAt: schedule.resetAt } : {}),
          reason: input.failure.reason ?? input.failure.message,
          ...(lastDispatchedAt !== undefined ? { lastDispatchedAt } : {}),
          ...(input.turnId ? { lastFailedTurnId: input.turnId } : {}),
        },
      };
    }
  }
}

/** Projects internal reducer state into the public IPC/Federation status snapshot. */
export function projectTurnRecoveryStatus(
  threadId: string,
  state: TurnRecoveryState,
): AppServerThreadTurnRecoveryStatus | undefined {
  if (state.phase === "idle" || !state.mode) {
    return undefined;
  }
  return {
    threadId,
    phase: state.phase,
    mode: state.mode,
    ...(state.attempt !== undefined ? { attempt: state.attempt } : {}),
    ...(state.maxAttempts !== undefined ? { maxAttempts: state.maxAttempts } : {}),
    ...(state.scheduledAt !== undefined ? { scheduledAt: state.scheduledAt } : {}),
    ...(state.resetAt !== undefined ? { resetAt: state.resetAt } : {}),
    ...(state.reason ? { reason: state.reason } : {}),
    ...(state.armedAt !== undefined ? { armedAt: state.armedAt } : {}),
  };
}
