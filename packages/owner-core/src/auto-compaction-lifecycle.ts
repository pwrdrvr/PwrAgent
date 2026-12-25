/**
 * The owner's auto-compaction lifecycle for one thread, as a pure reducer.
 *
 * The owner feeds it what it observes (context fill reports, turns starting
 * and ending, provider compactions, and the answers to its own requests) and
 * carries out the command it returns. Nothing here is persisted: a restart
 * starts every thread at `armed`, and the next fill report re-evaluates it.
 *
 * Phases:
 *
 * - `armed`: the fill is below the trigger, or nothing has been reported.
 * - `due`: the fill passed the trigger and a compaction is wanted, but no
 *   opening exists yet: a turn runs that cannot be steered, or a gate holds
 *   the thread.
 * - `steering` / `starting`: a steered `/compact` or a compaction turn was
 *   requested and has not been answered. Nothing else is requested meanwhile.
 * - `compacting`: the request was accepted. Waiting for evidence: a fill
 *   below the trigger, or the provider reporting a compaction.
 * - `resume`: a steered compaction worked. The turn it was steered into ends
 *   early, so one continuation is sent when it does.
 * - `verifying`: a deferred-fill provider (such as Antigravity `agy acp`)
 *   finished its `/compact` turn cleanly, so any steered continuation has
 *   already been sent; waiting for the next turn's fill report to confirm the
 *   drop (`armed`) or hold (`no-shrink`).
 * - `held`: compaction ran without bringing the fill down, the provider
 *   refused it three times, or the thread has no way to compact. Nothing is
 *   requested until the fill falls below `rearmTokens`, the provider reports a
 *   compaction, or the owner resets the thread.
 *
 * Within one episode (from leaving `armed` until returning to it) the reducer
 * requests at most one steer and one compaction turn that the provider
 * accepts, and it never has two requests open at once.
 */

import type { IdleAutoCompactionPolicy } from "@pwragent/shared/auto-compaction";

export type AutoCompactionPhase =
  | "armed"
  | "due"
  | "steering"
  | "starting"
  | "compacting"
  | "resume"
  | "verifying"
  | "held";

export type AutoCompactionHeldReason = "no-shrink" | "refused" | "unsupported";
export type AutoCompactionTurnEndOutcome = "completed" | "failed" | "cancelled";
export type AutoCompactionReason = "threshold" | "idle-cache-expiry" | "pre-sleep";
export type IdleCompactionPolicy = IdleAutoCompactionPolicy;

function isProactiveCompactionReason(reason: AutoCompactionReason | undefined): boolean {
  return reason === "idle-cache-expiry" || reason === "pre-sleep";
}

function isOwnRunningCompactionTurn(
  state: AutoCompactionState,
  context: AutoCompactionContext,
): boolean {
  return context.turnRunning
    && state.ignoreTurnEndCompactionTurn === true
    && state.ignoreTurnEndId !== undefined
    && (
      state.ignoreTurnEndId === "*"
      || context.turnId === undefined
      || context.turnId === state.ignoreTurnEndId
    );
}

export type IdleCompactionWindow =
  | { kind: "disabled" }
  | { kind: "too-small" }
  | { kind: "wait"; compactAt: number; expiresAt: number; delayMs: number }
  | { kind: "due"; compactAt: number; expiresAt: number; remainingWarmMs: number }
  | { kind: "expired"; expiresAt: number };

/**
 * Evaluates where `now` falls in a thread's prompt-cache TTL window.
 *
 * Compaction is only due inside the warm lead window `[expiresAt - leadMs, expiresAt)`.
 * Before that window, the thread stays idle without disturbing active prompt-cache reuse.
 * At or after `expiresAt`, the cache is already cold so idle compaction must not fire.
 */
export function evaluateIdleCompactionWindow(params: {
  lastActivityAt: number | undefined;
  usedTokens: number | undefined;
  now: number;
  policy: IdleCompactionPolicy | undefined;
}): IdleCompactionWindow {
  const { lastActivityAt, usedTokens, now, policy } = params;
  if (
    !policy
    || lastActivityAt === undefined
    || !Number.isFinite(lastActivityAt)
    || !Number.isFinite(now)
    || !Number.isFinite(policy.cacheTtlMs)
    || policy.cacheTtlMs <= 0
    || !Number.isFinite(policy.leadMs)
    || policy.leadMs <= 0
    || policy.leadMs >= policy.cacheTtlMs
    || !Number.isFinite(policy.minTokens)
    || policy.minTokens < 0
  ) {
    return { kind: "disabled" };
  }
  if (usedTokens === undefined || !Number.isFinite(usedTokens) || usedTokens < policy.minTokens) {
    return { kind: "too-small" };
  }
  const expiresAt = lastActivityAt + policy.cacheTtlMs;
  const compactAt = expiresAt - policy.leadMs;
  if (now < compactAt) {
    return { kind: "wait", compactAt, expiresAt, delayMs: compactAt - now };
  }
  if (now >= expiresAt) {
    return { kind: "expired", expiresAt };
  }
  return { kind: "due", compactAt, expiresAt, remainingWarmMs: expiresAt - now };
}

export type PreSleepWarmWindow =
  | { kind: "no-activity" }
  | { kind: "warm"; expiresAt: number; remainingWarmMs: number }
  | { kind: "expired"; expiresAt: number }
  | { kind: "clock-skew" };

/**
 * Evaluates whether an idle thread's prompt cache is still warm enough for
 * immediate `pre-sleep` compaction when a wait barrier is registered.
 *
 * Pre-sleep compaction while idle is allowed only when a completed turn
 * anchored `lastActivityAt` and `now` lies within `[lastActivityAt, lastActivityAt + warmCacheWindowMs)`.
 */
export function evaluatePreSleepWarmWindow(params: {
  lastActivityAt: number | undefined;
  now: number | undefined;
  warmCacheWindowMs: number | undefined;
}): PreSleepWarmWindow {
  const { lastActivityAt, now, warmCacheWindowMs } = params;
  if (
    lastActivityAt === undefined
    || !Number.isFinite(lastActivityAt)
    || now === undefined
    || !Number.isFinite(now)
    || warmCacheWindowMs === undefined
    || !Number.isFinite(warmCacheWindowMs)
    || warmCacheWindowMs <= 0
  ) {
    return { kind: "no-activity" };
  }
  if (now < lastActivityAt) {
    return { kind: "clock-skew" };
  }
  const expiresAt = lastActivityAt + warmCacheWindowMs;
  if (now >= expiresAt) {
    return { kind: "expired", expiresAt };
  }
  return { kind: "warm", expiresAt, remainingWarmMs: expiresAt - now };
}

export type AutoCompactionState = {
  phase: AutoCompactionPhase;
  /** The last fill reported, in tokens. */
  lastFill?: number;
  /** Timestamp of the last completed non-compaction turn, for idle pre-expiry compaction. */
  lastActivityAt?: number;
  /** A waiting agent dependency was registered during the running turn; compact while warm on clean turn end. */
  preSleepPending?: boolean;
  /** Minimum fill tokens required for the pending pre-sleep compaction. */
  preSleepTriggerTokens?: number;
  /**
   * Compaction turn id whose trailing `turn-ended` must not re-arm idle compaction
   * after the episode already settled to `armed` via `compaction-observed` or lowered fill.
   * `"*"` matches an unnamed running compaction turn until the next turn start or end.
   */
  ignoreTurnEndId?: string;
  /** True when `ignoreTurnEndId` is our own started compaction turn (must never arm pre-sleep). */
  ignoreTurnEndCompactionTurn?: boolean;
  triggerTokens?: number;
  rearmTokens?: number;
  /** False when the rule says to wait for the turn instead of steering. */
  allowSteer?: boolean;
  /** Why the active compaction episode was triggered. */
  reason?: AutoCompactionReason;
  /** How the open or accepted request was made. */
  via?: "steer" | "start";
  /** This episode used its steer: accepted, refused, or found ineffective. */
  steerUsed?: boolean;
  /** This episode started a compaction turn the provider accepted. */
  startUsed?: boolean;
  /** Refused requests this episode. */
  refusals?: number;
  /** The turn the request was steered into, or the compaction turn. */
  turnId?: string;
  /** That turn has ended. */
  turnEnded?: boolean;
  /** How that turn ended when recorded before acceptance. */
  turnEndOutcome?: AutoCompactionTurnEndOutcome;
  /** In `verifying`, a subsequent turn has started so a high fill proves no-shrink. */
  sawNextTurn?: boolean;
  /** The fill when the request was made. */
  dispatchedAtTokens?: number;
  /**
   * The fill dropped, or the provider reported a compaction, while a request
   * was unanswered. The answer then settles the episode.
   */
  evidence?: boolean;
  /**
   * A deferred-fill provider emitted its compaction summarization call fill
   * (`source: "compaction"`) during this open compaction, so a subsequent
   * ordinary fill inside the same turn is guaranteed to be post-compaction.
   */
  sawCompactionSummary?: boolean;
  /**
   * Post-compaction fill arrived inside the running turn while the compaction
   * request was still unanswered, proving the turn already continued work.
   */
  continuedInTurn?: boolean;
  heldReason?: AutoCompactionHeldReason;
};

/** What the owner can do for this thread right now. */
export type AutoCompactionContext = {
  /** A turn is running. */
  turnRunning: boolean;
  /** The running turn's id, when known. */
  turnId?: string;
  /** The provider takes a steered `/compact` into a running turn. */
  canSteer: boolean;
  /**
   * Whether an idle compaction can start: `yes`; `blocked` while a gate holds
   * the thread (a lock, a paused project, a restart); or `unsupported` when
   * the provider has no way to compact.
   */
  canStart: "yes" | "blocked" | "unsupported";
  /**
   * True when the provider emits no compaction event and reports the compacted
   * context fill only on the next turn's model call (Antigravity `agy acp`
   * emits the summarization call's higher `usage_update` as `/compact` ends).
   */
  reportsFillOnNextTurn?: boolean;
};

export type AutoCompactionThresholdInput = {
  triggerTokens: number;
  rearmTokens: number;
  /** `wait` never steers. */
  duringTurn: "steer" | "wait";
  /** Live pre-sleep threshold for pending wait barriers, updated as rules or models change. */
  preSleepTriggerTokens?: number;
};

export type AutoCompactionInput =
  | {
      kind: "fill";
      usedTokens: number;
      /** Undefined when no enabled rule matches this thread. */
      threshold?: AutoCompactionThresholdInput;
      context: AutoCompactionContext;
    }
  | { kind: "turn-started"; turnId: string }
  | {
      kind: "turn-ended";
      turnId?: string;
      /** Defaults to `completed` when omitted. */
      outcome?: AutoCompactionTurnEndOutcome;
      /** Wall-clock timestamp for arming prompt-cache-aware idle compaction. */
      now?: number;
      context: AutoCompactionContext;
    }
  | {
      kind: "idle-tick";
      now: number;
      policy?: IdleCompactionPolicy;
      context: AutoCompactionContext;
    }
  | {
      /** A waiting agent dependency barrier was registered on this thread. */
      kind: "wait-registered";
      /** Minimum context tokens before pre-sleep compaction triggers while warm. */
      preSleepTriggerTokens?: number;
      /** Wall-clock timestamp for verifying the prompt cache is still warm when idle. */
      now?: number;
      /** Prompt-cache TTL window (ms) within which an idle thread is still warm. */
      warmCacheWindowMs?: number;
      context: AutoCompactionContext;
    }
  | { kind: "compaction-observed"; context: AutoCompactionContext }
  | { kind: "compaction-summary-observed"; turnId?: string }
  | { kind: "dispatch-accepted"; turnId?: string; context: AutoCompactionContext }
  | { kind: "dispatch-refused"; context: AutoCompactionContext }
  /**
   * The thread was busy (a lock, a queued message that started first, an
   * archive). Not a refusal: the request waits for the next opening.
   */
  | { kind: "dispatch-deferred" }
  /** The compaction's turn ended a while ago and no evidence came. */
  | { kind: "settle-timeout"; context: AutoCompactionContext }
  | { kind: "reset" };

export type AutoCompactionCommand =
  | { kind: "steer-compact"; turnId: string; usedTokens: number; triggerTokens: number }
  | { kind: "start-compact"; usedTokens: number; triggerTokens: number; reason?: AutoCompactionReason }
  | { kind: "start-continuation" };

export type AutoCompactionStep = {
  state: AutoCompactionState;
  command?: AutoCompactionCommand;
};

export const AUTO_COMPACTION_MAX_REFUSALS = 3;

export const INITIAL_AUTO_COMPACTION_STATE: AutoCompactionState = { phase: "armed" };

/** A new episode: keeps the last reading and threshold, forgets the rest. */
function armed(
  state: AutoCompactionState,
  options: {
    clearFill?: boolean;
    clearActivity?: boolean;
    clearPreSleep?: boolean;
    ignoreTurnEndId?: string;
    ignoreTurnEndCompactionTurn?: boolean;
    clearIgnoreTurnEnd?: boolean;
  } = {},
): AutoCompactionState {
  const ignoreTurnEndId = options.ignoreTurnEndId !== undefined
    ? options.ignoreTurnEndId
    : options.clearIgnoreTurnEnd
      ? undefined
      : state.ignoreTurnEndId;
  const ignoreTurnEndCompactionTurn = ignoreTurnEndId !== undefined
    ? (options.ignoreTurnEndId !== undefined
        ? options.ignoreTurnEndCompactionTurn === true
        : state.ignoreTurnEndCompactionTurn === true)
    : false;
  return {
    phase: "armed",
    ...(!options.clearFill && state.lastFill !== undefined ? { lastFill: state.lastFill } : {}),
    ...(!options.clearActivity && state.lastActivityAt !== undefined
      ? { lastActivityAt: state.lastActivityAt }
      : {}),
    ...(!options.clearPreSleep && state.preSleepPending
      ? {
          preSleepPending: true,
          ...(state.preSleepTriggerTokens !== undefined
            ? { preSleepTriggerTokens: state.preSleepTriggerTokens }
            : {}),
        }
      : {}),
    ...(ignoreTurnEndId !== undefined ? { ignoreTurnEndId } : {}),
    ...(ignoreTurnEndCompactionTurn ? { ignoreTurnEndCompactionTurn: true } : {}),
    ...(state.triggerTokens !== undefined ? { triggerTokens: state.triggerTokens } : {}),
    ...(state.rearmTokens !== undefined ? { rearmTokens: state.rearmTokens } : {}),
    ...(state.allowSteer !== undefined ? { allowSteer: state.allowSteer } : {}),
  };
}

function held(state: AutoCompactionState, reason: AutoCompactionHeldReason): AutoCompactionState {
  return { ...armed(state, { clearActivity: true, clearPreSleep: true, clearIgnoreTurnEnd: true }), phase: "held", heldReason: reason };
}

/**
 * Leave `due` when an opening exists. A steer goes only into a running turn
 * whose id is known; a compaction turn starts only on an idle thread.
 */
function dispatch(state: AutoCompactionState, context: AutoCompactionContext): AutoCompactionStep {
  if (state.lastFill === undefined || state.triggerTokens === undefined || state.lastFill < state.triggerTokens) {
    return { state: armed(state) };
  }
  const due: AutoCompactionState = {
    ...state,
    phase: "due",
    lastActivityAt: undefined,
    preSleepPending: context.turnRunning ? state.preSleepPending : undefined,
    preSleepTriggerTokens: context.turnRunning && state.preSleepPending ? state.preSleepTriggerTokens : undefined,
    ignoreTurnEndId: undefined,
    ignoreTurnEndCompactionTurn: undefined,
    reason: undefined,
    via: undefined,
    turnId: undefined,
    turnEnded: undefined,
    turnEndOutcome: undefined,
    sawNextTurn: undefined,
    dispatchedAtTokens: undefined,
    evidence: undefined,
    sawCompactionSummary: undefined,
    continuedInTurn: undefined,
    heldReason: undefined,
  };
  const usedTokens = state.lastFill ?? 0;
  const triggerTokens = state.triggerTokens ?? 0;
  if (context.turnRunning) {
    if (state.allowSteer !== false && context.canSteer && context.turnId && !state.steerUsed) {
      return {
        state: {
          ...due,
          preSleepPending: undefined,
          preSleepTriggerTokens: undefined,
          phase: "steering",
          reason: "threshold",
          via: "steer",
          turnId: context.turnId,
          turnEnded: false,
          dispatchedAtTokens: usedTokens,
        },
        command: { kind: "steer-compact", turnId: context.turnId, usedTokens, triggerTokens },
      };
    }
    return { state: due };
  }
  if (state.startUsed) {
    // This episode's compaction turn already ran without bringing it down.
    return { state: held(state, "no-shrink") };
  }
  if (context.canStart === "unsupported") return { state: held(state, "unsupported") };
  if (context.canStart === "blocked") return { state: due };
  return {
    state: {
      ...due,
      preSleepPending: undefined,
      preSleepTriggerTokens: undefined,
      phase: "starting",
      reason: "threshold",
      via: "start",
      dispatchedAtTokens: usedTokens,
    },
    command: { kind: "start-compact", usedTokens, triggerTokens },
  };
}

/** The fill came down, or the provider reported a compaction. */
function completed(
  state: AutoCompactionState,
  context: AutoCompactionContext,
  options: { clearFill?: boolean } = {},
): AutoCompactionStep {
  const ignoreTurnEndId = !state.turnEnded
    ? (state.turnId ?? (context.turnRunning ? (context.turnId ?? "*") : undefined))
    : undefined;
  const ignoreTurnEndCompactionTurn = ignoreTurnEndId !== undefined && state.via === "start";
  const done = armed(state, {
    clearFill: options.clearFill,
    clearActivity: true,
    clearPreSleep: true,
    ...(ignoreTurnEndId !== undefined
      ? { ignoreTurnEndId, ignoreTurnEndCompactionTurn }
      : { clearIgnoreTurnEnd: true }),
  });
  if (state.via !== "steer") return { state: done };
  if (state.turnEnded && state.turnEndOutcome !== undefined && state.turnEndOutcome !== "completed") {
    return { state: done };
  }
  if (!context.turnRunning) {
    return { state: done, command: { kind: "start-continuation" } };
  }
  // Still in the steered turn: continue when it ends. In a later turn, that
  // turn carries the work on, so nothing is sent.
  return state.turnEnded
    ? { state: done }
    : {
        state: {
          ...armed(state, { clearFill: options.clearFill, clearActivity: true, clearPreSleep: true, clearIgnoreTurnEnd: true }),
          phase: "resume",
        },
      };
}

/**
 * A deferred-fill provider completed `/compact` cleanly. Continue a steered
 * turn right away, then verify the actual compacted fill on the next turn.
 * Always clears the stale pre-compaction / summarization `lastFill` so no
 * subsequent trigger can fire using pre-compaction tokens before a fresh fill arrives.
 */
function finishDeferredCompaction(
  state: AutoCompactionState,
  context: AutoCompactionContext,
): AutoCompactionStep {
  if (isProactiveCompactionReason(state.reason)) {
    // Proactive pre-expiry / pre-sleep compactions never retry or hold on
    // no-shrink; re-arm immediately so a later user turn above the threshold
    // compacts normally.
    return { state: armed(state, { clearFill: true, clearActivity: true, clearPreSleep: true, clearIgnoreTurnEnd: true }) };
  }
  const next: AutoCompactionState = {
    ...armed(state, { clearFill: true, clearActivity: true, clearPreSleep: true, clearIgnoreTurnEnd: true }),
    phase: "verifying",
    ...(state.reason ? { reason: state.reason } : {}),
    ...(state.via ? { via: state.via } : {}),
    ...(state.dispatchedAtTokens !== undefined ? { dispatchedAtTokens: state.dispatchedAtTokens } : {}),
    ...(context.turnRunning ? { sawNextTurn: true } : {}),
  };
  if (state.via === "steer" && !context.turnRunning) {
    return { state: next, command: { kind: "start-continuation" } };
  }
  return { state: next };
}

/** A compaction ran and the fill is still at or above the trigger. */
function retryOrHold(state: AutoCompactionState, context: AutoCompactionContext): AutoCompactionStep {
  if (state.via === "steer" && !state.startUsed) {
    // The agent likely read the steered `/compact` as text. Try once more as
    // a compaction turn of its own.
    return dispatch({ ...state, steerUsed: true }, context);
  }
  return { state: held(state, "no-shrink") };
}

export function stepAutoCompaction(
  state: AutoCompactionState,
  input: AutoCompactionInput,
): AutoCompactionStep {
  switch (input.kind) {
    case "reset":
      return { state: INITIAL_AUTO_COMPACTION_STATE };

    case "fill": {
      const threshold = input.threshold;
      if (!threshold) {
        // No enabled threshold rule. An open request keeps its tracking so its
        // answer is still recorded; idle cache-expiry compactions settle on
        // drop; anything else rests while keeping the idle activity anchor.
        if (state.phase === "steering" || state.phase === "starting") {
          if (input.context.reportsFillOnNextTurn) {
            if (state.evidence) return { state };
            if (
              !state.turnEnded
              && input.context.turnRunning
              && state.sawCompactionSummary
              && isProactiveCompactionReason(state.reason)
            ) {
              return { state: { ...state, lastFill: input.usedTokens, evidence: true, continuedInTurn: true } };
            }
          }
          return { state: { ...state, lastFill: input.usedTokens } };
        }
        if (state.phase === "compacting") {
          const next = { ...state, lastFill: input.usedTokens };
          if (isProactiveCompactionReason(state.reason)) {
            if (input.context.reportsFillOnNextTurn && !state.turnEnded && !state.sawCompactionSummary) {
              return { state: next };
            }
            if (state.sawCompactionSummary && !state.turnEnded) {
              return { state: armed(next, { clearActivity: true, clearPreSleep: true, clearIgnoreTurnEnd: true }) };
            }
            if (state.dispatchedAtTokens !== undefined && input.usedTokens < state.dispatchedAtTokens) {
              return completed(next, input.context);
            }
            return next.turnEnded ? { state: armed(next, { clearActivity: true, clearPreSleep: true }) } : { state: next };
          }
          const ignoreTurnEndId = !state.turnEnded
            ? (state.turnId ?? (input.context.turnRunning ? (input.context.turnId ?? "*") : undefined))
            : undefined;
          return {
            state: armed(next, {
              clearFill: input.context.reportsFillOnNextTurn && !state.turnEnded && state.via === "start",
              clearActivity: true,
              clearPreSleep: true,
              ...(ignoreTurnEndId !== undefined
                ? { ignoreTurnEndId, ignoreTurnEndCompactionTurn: state.via === "start" }
                : { clearIgnoreTurnEnd: true }),
            }),
          };
        }
        const keepPriorFill = isOwnRunningCompactionTurn(state, input.context) && input.context.reportsFillOnNextTurn;
        return {
          state: {
            phase: "armed",
            ...(keepPriorFill
              ? (state.lastFill !== undefined ? { lastFill: state.lastFill } : {})
              : { lastFill: input.usedTokens }),
            ...(state.lastActivityAt !== undefined ? { lastActivityAt: state.lastActivityAt } : {}),
            ...(state.ignoreTurnEndId !== undefined ? { ignoreTurnEndId: state.ignoreTurnEndId } : {}),
            ...(state.ignoreTurnEndCompactionTurn ? { ignoreTurnEndCompactionTurn: true } : {}),
          },
        };
      }
      const next: AutoCompactionState = {
        ...state,
        lastFill: input.usedTokens,
        triggerTokens: threshold.triggerTokens,
        rearmTokens: threshold.rearmTokens,
        allowSteer: threshold.duringTurn !== "wait",
        ...(state.preSleepPending
          ? { preSleepTriggerTokens: threshold.preSleepTriggerTokens }
          : {}),
      };
      const below = input.usedTokens < threshold.triggerTokens;
      switch (state.phase) {
        case "armed":
          if (isOwnRunningCompactionTurn(state, input.context)) {
            const keepPriorFill = input.context.reportsFillOnNextTurn || !below;
            return {
              state: armed(keepPriorFill ? { ...next, lastFill: state.lastFill } : next),
            };
          }
          return below ? { state: armed(next) } : dispatch(next, input.context);
        case "due":
          return below ? { state: armed(next) } : dispatch(next, input.context);
        case "steering":
        case "starting": {
          if (input.context.reportsFillOnNextTurn) {
            if (state.evidence) {
              return { state: { ...next, lastFill: state.lastFill } };
            }
            if (!state.turnEnded && input.context.turnRunning) {
              if (state.phase === "steering" && below) {
                return { state: { ...next, evidence: true, continuedInTurn: true } };
              }
              if (state.sawCompactionSummary && (isProactiveCompactionReason(state.reason) || below)) {
                return { state: { ...next, evidence: true, continuedInTurn: true } };
              }
            }
            return { state: next };
          }
          const shrunk = isProactiveCompactionReason(state.reason)
            ? state.dispatchedAtTokens !== undefined && input.usedTokens < state.dispatchedAtTokens
            : below;
          return { state: shrunk ? { ...next, evidence: true } : next };
        }
        case "resume":
          return { state: next };
        case "compacting":
          if (input.context.reportsFillOnNextTurn && !next.turnEnded) {
            if (state.sawCompactionSummary) {
              if (isProactiveCompactionReason(state.reason) || below) {
                return { state: armed(next, { clearActivity: true, clearPreSleep: true, clearIgnoreTurnEnd: true }) };
              }
              return { state: held(next, "no-shrink") };
            }
            if (state.via === "steer" && below) {
              return { state: armed(next, { clearActivity: true, clearPreSleep: true, clearIgnoreTurnEnd: true }) };
            }
            return { state: next };
          }
          if (isProactiveCompactionReason(state.reason)) {
            if (state.dispatchedAtTokens !== undefined && input.usedTokens < state.dispatchedAtTokens) {
              return completed(next, input.context);
            }
            return next.turnEnded ? { state: armed(next, { clearActivity: true, clearPreSleep: true }) } : { state: next };
          }
          if (below) return completed(next, input.context);
          return next.turnEnded ? retryOrHold(next, input.context) : { state: next };
        case "verifying":
          if (below) return { state: armed(next, { clearActivity: true }) };
          return state.sawNextTurn || input.context.turnRunning
            ? { state: held(next, "no-shrink") }
            : { state: { ...next, lastFill: state.lastFill } };
        case "held":
          return input.usedTokens < threshold.rearmTokens ? { state: armed(next) } : { state: next };
      }
      return { state: next };
    }

    case "turn-started":
      if (state.phase === "resume") {
        // The next turn started without us and carries on the work.
        return { state: armed(state, { clearActivity: true, clearIgnoreTurnEnd: true }) };
      }
      if (state.phase === "verifying") {
        return {
          state: {
            ...state,
            sawNextTurn: true,
            lastActivityAt: undefined,
            preSleepPending: undefined,
            preSleepTriggerTokens: undefined,
          },
        };
      }
      if (
        (state.phase === "starting" || state.phase === "compacting")
        && state.via === "start"
        && state.turnId === undefined
      ) {
        // The compaction turn, before its request was answered with an id.
        return { state: { ...state, turnId: input.turnId, turnEnded: false } };
      }
      if (state.phase === "due" && state.preSleepPending) {
        return { state: { ...state, preSleepPending: undefined, preSleepTriggerTokens: undefined } };
      }
      if (state.phase === "armed" && (state.lastActivityAt !== undefined || state.ignoreTurnEndId !== undefined || state.preSleepPending)) {
        // A new turn makes the thread active; clear the previous idle anchor,
        // any stale pre-sleep flag, and any prior compaction turn-end suppression.
        return { state: armed(state, { clearActivity: true, clearPreSleep: true, clearIgnoreTurnEnd: true }) };
      }
      return { state };

    case "turn-ended": {
      const outcome = input.outcome ?? "completed";
      const activityTimestamp = outcome === "completed" && input.now !== undefined && Number.isFinite(input.now)
        ? input.now
        : undefined;
      switch (state.phase) {
        case "armed": {
          if (state.ignoreTurnEndId !== undefined) {
            const matchesIgnored = state.ignoreTurnEndId === "*"
              || input.turnId === undefined
              || input.turnId === state.ignoreTurnEndId;
            const cleared = armed(state, {
              clearActivity: matchesIgnored,
              clearPreSleep: true,
              clearIgnoreTurnEnd: true,
            });
            if (matchesIgnored) return { state: cleared };
            return activityTimestamp !== undefined
              ? { state: { ...cleared, lastActivityAt: activityTimestamp } }
              : { state: cleared };
          }
          if (state.preSleepPending) {
            const cleared = armed(state, { clearPreSleep: true });
            const usedTokens = state.lastFill;
            const triggerTokens = state.preSleepTriggerTokens;
            if (
              outcome === "completed"
              && !input.context.turnRunning
              && input.context.canStart === "yes"
              && usedTokens !== undefined
              && triggerTokens !== undefined
              && Number.isFinite(triggerTokens)
              && triggerTokens > 0
              && usedTokens >= triggerTokens
            ) {
              return {
                state: {
                  ...armed(cleared, { clearActivity: true, clearIgnoreTurnEnd: true }),
                  ...(activityTimestamp !== undefined ? { lastActivityAt: activityTimestamp } : {}),
                  phase: "starting",
                  reason: "pre-sleep",
                  via: "start",
                  dispatchedAtTokens: usedTokens,
                },
                command: {
                  kind: "start-compact",
                  usedTokens,
                  triggerTokens,
                  reason: "pre-sleep",
                },
              };
            }
            return activityTimestamp !== undefined
              ? { state: { ...cleared, lastActivityAt: activityTimestamp } }
              : { state: cleared };
          }
          return activityTimestamp !== undefined
            ? { state: { ...state, lastActivityAt: activityTimestamp } }
            : { state };
        }
        case "due":
          return dispatch(
            activityTimestamp !== undefined ? { ...state, lastActivityAt: activityTimestamp } : state,
            input.context,
          );
        case "resume":
          return outcome === "completed"
            ? { state: armed(state, { clearActivity: true, clearIgnoreTurnEnd: true }), command: { kind: "start-continuation" } }
            : { state: armed(state, { clearActivity: true, clearIgnoreTurnEnd: true }) };
        case "steering":
        case "starting":
        case "compacting": {
          const sameTurn = input.turnId === undefined
            || state.turnId === undefined
            || input.turnId === state.turnId;
          if (!sameTurn) return { state };
          if (state.phase === "compacting") {
            if (outcome !== "completed") {
              return { state: armed(state, { clearActivity: true }) };
            }
            if (input.context.reportsFillOnNextTurn) {
              return finishDeferredCompaction(state, input.context);
            }
          }
          return { state: { ...state, turnEnded: true, turnEndOutcome: outcome } };
        }
        case "verifying":
          return state.preSleepPending
            ? { state: { ...state, preSleepPending: undefined, preSleepTriggerTokens: undefined } }
            : { state };
        default:
          return { state };
      }
    }

    case "idle-tick": {
      if (state.phase !== "armed") return { state };
      if (input.context.turnRunning) {
        return state.lastActivityAt !== undefined
          ? { state: armed(state, { clearActivity: true }) }
          : { state };
      }
      const window = evaluateIdleCompactionWindow({
        lastActivityAt: state.lastActivityAt,
        usedTokens: state.lastFill,
        now: input.now,
        policy: input.policy,
      });
      if (window.kind === "expired") {
        return { state: armed(state, { clearActivity: true }) };
      }
      if (window.kind !== "due") return { state };
      if (input.context.canStart === "unsupported") {
        return { state: armed(state, { clearActivity: true }) };
      }
      if (input.context.canStart === "blocked") return { state };
      const usedTokens = state.lastFill ?? 0;
      const triggerTokens = input.policy!.minTokens;
      return {
        state: {
          ...armed(state, { clearIgnoreTurnEnd: true }),
          phase: "starting",
          reason: "idle-cache-expiry",
          via: "start",
          dispatchedAtTokens: usedTokens,
        },
        command: {
          kind: "start-compact",
          usedTokens,
          triggerTokens,
          reason: "idle-cache-expiry",
        },
      };
    }

    case "wait-registered": {
      const triggerTokens = input.preSleepTriggerTokens;
      const validTrigger = triggerTokens !== undefined && Number.isFinite(triggerTokens) && triggerTokens > 0
        ? triggerTokens
        : undefined;
      if (
        state.phase !== "armed"
        && !((state.phase === "verifying" || state.phase === "due") && input.context.turnRunning)
      ) {
        return { state };
      }
      if (input.context.turnRunning) {
        if (isOwnRunningCompactionTurn(state, input.context)) {
          // Do not arm pre-sleep on our own in-progress compaction turn.
          return { state };
        }
        return {
          state: {
            ...state,
            ignoreTurnEndId: undefined,
            ignoreTurnEndCompactionTurn: undefined,
            preSleepPending: true,
            ...(validTrigger !== undefined ? { preSleepTriggerTokens: validTrigger } : {}),
          },
        };
      }
      const warmWindow = evaluatePreSleepWarmWindow({
        lastActivityAt: state.lastActivityAt,
        now: input.now,
        warmCacheWindowMs: input.warmCacheWindowMs,
      });
      if (warmWindow.kind === "expired") {
        return { state: armed(state, { clearActivity: true, clearPreSleep: true }) };
      }
      if (warmWindow.kind !== "warm") {
        return { state };
      }
      const usedTokens = state.lastFill;
      if (
        validTrigger !== undefined
        && usedTokens !== undefined
        && usedTokens >= validTrigger
        && input.context.canStart === "yes"
      ) {
        return {
          state: {
            ...armed(state, { clearPreSleep: true, clearIgnoreTurnEnd: true }),
            phase: "starting",
            reason: "pre-sleep",
            via: "start",
            dispatchedAtTokens: usedTokens,
          },
          command: {
            kind: "start-compact",
            usedTokens,
            triggerTokens: validTrigger,
            reason: "pre-sleep",
          },
        };
      }
      return { state };
    }

    case "compaction-summary-observed":
      if (
        (state.phase === "steering" || state.phase === "starting" || state.phase === "compacting")
        && (input.turnId === undefined || state.turnId === undefined || input.turnId === state.turnId)
      ) {
        return { state: { ...state, sawCompactionSummary: true } };
      }
      return { state };

    case "compaction-observed":
      switch (state.phase) {
        case "compacting":
          return completed(state, input.context, { clearFill: true });
        case "steering":
        case "starting":
          // Evidence can arrive before the request's answer, which settles it.
          // Clear stale pre-compaction fill until a fresh post-compaction reading arrives.
          return { state: { ...state, lastFill: undefined, evidence: true, continuedInTurn: undefined, lastActivityAt: undefined } };
        case "resume":
          return { state: { ...state, lastFill: undefined } };
        case "armed":
        case "due":
        case "verifying":
        case "held": {
          // The provider compacted on its own; clear stale pre-compaction fill,
          // disarm idle compaction until new activity, and suppress the current
          // turn's own turn-ended if still running.
          const ownCompactionTurn = isOwnRunningCompactionTurn(state, input.context);
          const ignoreTurnEndId = input.context.turnRunning
            ? (input.context.turnId ?? (ownCompactionTurn ? state.ignoreTurnEndId : "*"))
            : undefined;
          return {
            state: armed(state, {
              clearFill: true,
              clearActivity: true,
              clearPreSleep: true,
              ...(ignoreTurnEndId !== undefined
                ? { ignoreTurnEndId, ignoreTurnEndCompactionTurn: ownCompactionTurn }
                : { clearIgnoreTurnEnd: true }),
            }),
          };
        }
        default:
          return { state };
      }

    case "dispatch-accepted": {
      if (state.phase !== "steering" && state.phase !== "starting") return { state };
      const sameTurn = state.via === "steer"
        ? true
        : state.turnId !== undefined
          && (input.turnId === undefined || input.turnId === state.turnId);
      const turnEnded = sameTurn && state.turnEnded === true;
      const turnEndOutcome = turnEnded ? state.turnEndOutcome : undefined;
      const sawCompactionSummary = sameTurn ? state.sawCompactionSummary : undefined;
      const continuedInTurn = sameTurn ? state.continuedInTurn : undefined;
      const accepted: AutoCompactionState = {
        ...state,
        phase: "compacting",
        lastActivityAt: undefined,
        ...(state.via === "steer" ? { steerUsed: true } : { startUsed: true }),
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        turnEnded,
        turnEndOutcome,
        sawCompactionSummary,
        evidence: undefined,
        continuedInTurn: undefined,
      };
      // Evidence that came first settles it now.
      if (state.evidence) {
        if (continuedInTurn) {
          return {
            state: armed(accepted, {
              clearActivity: true,
              clearPreSleep: true,
              clearIgnoreTurnEnd: true,
            }),
          };
        }
        if (!state.continuedInTurn) {
          return completed(accepted, input.context, { clearFill: input.context.reportsFillOnNextTurn === true });
        }
      }
      if (accepted.turnEnded) {
        if (accepted.turnEndOutcome !== undefined && accepted.turnEndOutcome !== "completed") {
          return { state: armed(accepted, { clearActivity: true }) };
        }
        if (accepted.turnEndOutcome === "completed" && input.context.reportsFillOnNextTurn) {
          return finishDeferredCompaction(accepted, input.context);
        }
      }
      return { state: accepted };
    }

    case "dispatch-refused": {
      if (state.phase !== "steering" && state.phase !== "starting") return { state };
      // The context came down anyway, by the provider's own compaction.
      if (state.evidence) {
        const ignoreTurnEndId = !state.continuedInTurn && input.context.turnRunning ? (input.context.turnId ?? "*") : undefined;
        return {
          state: armed(state, {
            clearActivity: true,
            ...(ignoreTurnEndId !== undefined ? { ignoreTurnEndId } : { clearIgnoreTurnEnd: true }),
          }),
        };
      }
      if (isProactiveCompactionReason(state.reason)) {
        // Consume the proactive attempt without retrying or holding threshold compaction.
        return { state: armed(state, { clearActivity: true, clearPreSleep: true, clearIgnoreTurnEnd: true }) };
      }
      const refusals = (state.refusals ?? 0) + 1;
      if (refusals >= AUTO_COMPACTION_MAX_REFUSALS) {
        return { state: held({ ...state, refusals }, "refused") };
      }
      // A refused steer is not steered again this episode.
      return dispatch(
        { ...state, refusals, ...(state.via === "steer" ? { steerUsed: true } : {}) },
        input.context,
      );
    }

    case "dispatch-deferred":
      if (state.phase !== "steering" && state.phase !== "starting") return { state };
      if (state.evidence) {
        const ignoreTurnEndId = !state.continuedInTurn && !state.turnEnded ? state.turnId : undefined;
        return {
          state: armed(state, {
            clearActivity: true,
            ...(ignoreTurnEndId !== undefined ? { ignoreTurnEndId } : { clearIgnoreTurnEnd: true }),
          }),
        };
      }
      if (isProactiveCompactionReason(state.reason)) {
        // If another turn started while our proactive compaction was in flight,
        // drop the stale idle anchor. Otherwise keep `lastActivityAt` intact so
        // warm idle-cache-expiry compaction can still run if the gate opens.
        return {
          state: armed(state, {
            clearActivity: state.turnId !== undefined,
            clearPreSleep: true,
          }),
        };
      }
      return {
        state: {
          ...state,
          phase: "due",
          via: undefined,
          turnId: undefined,
          turnEnded: undefined,
          turnEndOutcome: undefined,
          dispatchedAtTokens: undefined,
        },
      };

    case "settle-timeout":
      if (state.phase !== "compacting" || !state.turnEnded) return { state };
      if (isProactiveCompactionReason(state.reason)) {
        return { state: armed(state, { clearFill: true, clearActivity: true, clearPreSleep: true }) };
      }
      return state.lastFill !== undefined
        && state.triggerTokens !== undefined
        && state.lastFill < state.triggerTokens
        ? completed(state, input.context)
        : retryOrHold(state, input.context);
  }
}

/** Phases where a request is open or its evidence is awaited. */
export function isAutoCompactionInFlight(phase: AutoCompactionPhase): boolean {
  return phase === "steering" || phase === "starting" || phase === "compacting";
}
