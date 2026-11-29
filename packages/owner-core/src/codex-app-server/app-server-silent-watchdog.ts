/**
 * Pure accepted-turn silent-hang watchdog for a Codex App Server process.
 *
 * After `turn/start` accepts a turn, a healthy Codex App Server begins
 * emitting turn progress (items, deltas, token usage, plan/diff updates, or
 * server requests). A wedged process can accept `turn/start` and then emit
 * nothing at all.
 *
 * Active-turn safety rules:
 * - Never flag a hang while any server request (approval, user input,
 *   elicitation) is unanswered; resolving a request resets the silence clock.
 * - Never flag a hang while any turn is held in upstream safety buffering.
 * - Never flag a hang while any tracked turn has already made post-acceptance
 *   progress (e.g., running a long command or streaming output).
 * - Never flag a hang while the process has emitted inbound wire traffic
 *   within `timeoutMs` (another active turn proves the process is alive).
 * - Never flag an idle process with zero tracked turns (idle recycle owns
 *   idle servers).
 *
 * Pure: no timers, no I/O, no SQLite writes.
 */

export const DEFAULT_CODEX_TURN_SILENT_WATCHDOG_MS = 120_000;

export type CodexAcceptedTurnWatchEntry = {
  threadId: string;
  turnId: string;
  acceptedAt: number;
  /** True once this turn has produced any post-acceptance progress event. */
  sawProgress: boolean;
  /** True while upstream safety buffering is holding output for this turn. */
  safetyBuffering: boolean;
};

export type CodexSilentWatchdogState = {
  /** Active turns by thread id. */
  turns: Record<string, CodexAcceptedTurnWatchEntry>;
  /**
   * Turns whose first progress arrived before `turn/start`'s RPC response
   * returned, keyed by `threadId` -> `turnId` (or `"*"` when turnId was absent).
   */
  earlyProgress: Record<string, string>;
  /**
   * Turns whose terminal event arrived before `turn/start`'s RPC response
   * returned, keyed by `threadId` -> `turnId`.
   */
  earlyEnded: Record<string, string>;
  /** Timestamp of the most recent inbound wire activity from this process. */
  lastInboundActivityAt?: number;
  /** Count of unanswered server requests (approvals, user input, elicitations). */
  pendingServerRequests: number;
};

export const INITIAL_CODEX_SILENT_WATCHDOG_STATE: CodexSilentWatchdogState = {
  turns: {},
  earlyProgress: {},
  earlyEnded: {},
  pendingServerRequests: 0,
};

export type CodexSilentWatchdogInput =
  | { kind: "turn-accepted"; threadId: string; turnId: string; now: number }
  | { kind: "turn-progress"; threadId: string; turnId?: string; now: number }
  | { kind: "turn-safety-buffering"; threadId: string; buffering: boolean; now: number }
  | { kind: "turn-ended"; threadId: string; turnId?: string; now: number }
  | { kind: "inbound-activity"; now: number }
  | { kind: "server-request-opened"; threadId?: string; now: number }
  | { kind: "server-request-resolved"; now: number }
  | { kind: "reset" };

export type CodexSilentWatchdogDecision =
  | { kind: "disabled" }
  | { kind: "healthy" }
  | {
      kind: "blocked";
      reason: "pending-server-request" | "safety-buffering" | "active-progress" | "process-active";
    }
  | {
      kind: "silent-hang";
      silentMs: number;
      hungTurns: ReadonlyArray<{ threadId: string; turnId: string; silentMs: number }>;
    };

function bumpActivity(current: number | undefined, now: number): number | undefined {
  if (!Number.isFinite(now)) return current;
  return current === undefined ? now : Math.max(current, now);
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const copy = { ...record };
  delete copy[key];
  return copy;
}

export function stepCodexSilentWatchdog(
  state: CodexSilentWatchdogState,
  input: CodexSilentWatchdogInput,
): CodexSilentWatchdogState {
  switch (input.kind) {
    case "reset":
      return INITIAL_CODEX_SILENT_WATCHDOG_STATE;

    case "inbound-activity":
      return {
        ...state,
        lastInboundActivityAt: bumpActivity(state.lastInboundActivityAt, input.now),
      };

    case "turn-accepted": {
      const lastInboundActivityAt = bumpActivity(state.lastInboundActivityAt, input.now);
      // Terminal notification already arrived before the RPC response returned.
      if (state.earlyEnded[input.threadId] === input.turnId) {
        return {
          ...state,
          earlyEnded: omitKey(state.earlyEnded, input.threadId),
          earlyProgress: omitKey(state.earlyProgress, input.threadId),
          lastInboundActivityAt,
        };
      }
      const earlyProgressId = state.earlyProgress[input.threadId];
      const sawProgress = earlyProgressId === "*" || earlyProgressId === input.turnId;
      return {
        ...state,
        turns: {
          ...state.turns,
          [input.threadId]: {
            threadId: input.threadId,
            turnId: input.turnId,
            acceptedAt: Number.isFinite(input.now) ? input.now : 0,
            sawProgress,
            safetyBuffering: false,
          },
        },
        earlyProgress: omitKey(state.earlyProgress, input.threadId),
        earlyEnded: omitKey(state.earlyEnded, input.threadId),
        lastInboundActivityAt,
      };
    }

    case "turn-progress": {
      const lastInboundActivityAt = bumpActivity(state.lastInboundActivityAt, input.now);
      const existing = state.turns[input.threadId];
      if (!existing) {
        return {
          ...state,
          earlyProgress: {
            ...state.earlyProgress,
            [input.threadId]: input.turnId ?? "*",
          },
          lastInboundActivityAt,
        };
      }
      if (input.turnId && input.turnId !== existing.turnId) {
        return { ...state, lastInboundActivityAt };
      }
      if (existing.sawProgress) {
        return { ...state, lastInboundActivityAt };
      }
      return {
        ...state,
        turns: {
          ...state.turns,
          [input.threadId]: { ...existing, sawProgress: true },
        },
        lastInboundActivityAt,
      };
    }

    case "turn-safety-buffering": {
      const lastInboundActivityAt = bumpActivity(state.lastInboundActivityAt, input.now);
      const existing = state.turns[input.threadId];
      if (!existing) return { ...state, lastInboundActivityAt };
      return {
        ...state,
        turns: {
          ...state.turns,
          [input.threadId]: {
            ...existing,
            safetyBuffering: input.buffering,
          },
        },
        lastInboundActivityAt,
      };
    }

    case "turn-ended": {
      const lastInboundActivityAt = bumpActivity(state.lastInboundActivityAt, input.now);
      const existing = state.turns[input.threadId];
      if (!existing) {
        return {
          ...state,
          ...(input.turnId
            ? { earlyEnded: { ...state.earlyEnded, [input.threadId]: input.turnId } }
            : {}),
          earlyProgress: omitKey(state.earlyProgress, input.threadId),
          lastInboundActivityAt,
        };
      }
      if (input.turnId && input.turnId !== existing.turnId) {
        return { ...state, lastInboundActivityAt };
      }
      return {
        ...state,
        turns: omitKey(state.turns, input.threadId),
        earlyProgress: omitKey(state.earlyProgress, input.threadId),
        earlyEnded: omitKey(state.earlyEnded, input.threadId),
        lastInboundActivityAt,
      };
    }

    case "server-request-opened": {
      const lastInboundActivityAt = bumpActivity(state.lastInboundActivityAt, input.now);
      const existing = input.threadId ? state.turns[input.threadId] : undefined;
      return {
        ...state,
        pendingServerRequests: state.pendingServerRequests + 1,
        ...(existing && !existing.sawProgress
          ? {
              turns: {
                ...state.turns,
                [existing.threadId]: { ...existing, sawProgress: true },
              },
            }
          : {}),
        lastInboundActivityAt,
      };
    }

    case "server-request-resolved":
      return {
        ...state,
        pendingServerRequests: Math.max(0, state.pendingServerRequests - 1),
        lastInboundActivityAt: bumpActivity(state.lastInboundActivityAt, input.now),
      };
  }
}

export function evaluateCodexSilentWatchdog(params: {
  state: CodexSilentWatchdogState;
  now: number;
  timeoutMs: number;
}): CodexSilentWatchdogDecision {
  const { state, now, timeoutMs } = params;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(now)) {
    return { kind: "disabled" };
  }
  const entries = Object.values(state.turns);
  if (entries.length === 0) return { kind: "healthy" };
  if (state.pendingServerRequests > 0) {
    return { kind: "blocked", reason: "pending-server-request" };
  }
  if (entries.some((entry) => entry.safetyBuffering)) {
    return { kind: "blocked", reason: "safety-buffering" };
  }
  if (entries.some((entry) => entry.sawProgress)) {
    return { kind: "blocked", reason: "active-progress" };
  }
  const processSilentMs = state.lastInboundActivityAt !== undefined
    ? now - state.lastInboundActivityAt
    : 0;
  if (processSilentMs < timeoutMs) {
    return { kind: "blocked", reason: "process-active" };
  }
  const hungTurns = entries
    .filter((entry) => !entry.sawProgress && now - entry.acceptedAt >= timeoutMs)
    .map((entry) => ({
      threadId: entry.threadId,
      turnId: entry.turnId,
      silentMs: now - entry.acceptedAt,
    }));
  if (hungTurns.length === 0) return { kind: "healthy" };
  return {
    kind: "silent-hang",
    silentMs: processSilentMs,
    hungTurns,
  };
}
