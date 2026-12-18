import type { BackendRateLimitSummary } from "./contracts/backend";

export type TurnRecoveryMode = "rate-limit" | "transient-error";

export type TurnRecoveryPhase =
  | "idle"
  | "offered"
  | "armed"
  | "dispatching"
  | "exhausted";

export type DesktopTurnRecoverySettings = {
  /** Automatically schedule a continuation when a turn hits a provider usage/rate limit. */
  rateLimitAutoContinue: boolean;
  /** Automatically retry turns that fail due to transient 5xx, overload, or transport errors. */
  transientErrorAutoRetry: boolean;
};

export const DEFAULT_RATE_LIMIT_AUTO_CONTINUE = false;
export const DEFAULT_TRANSIENT_ERROR_AUTO_RETRY = true;

export const DEFAULT_DESKTOP_TURN_RECOVERY_SETTINGS: DesktopTurnRecoverySettings = {
  rateLimitAutoContinue: DEFAULT_RATE_LIMIT_AUTO_CONTINUE,
  transientErrorAutoRetry: DEFAULT_TRANSIENT_ERROR_AUTO_RETRY,
};

/** Exact prompt sent when continuing after a rate limit or retrying a transient turn failure. */
export const TURN_RECOVERY_CONTINUATION_TEXT = "Continue where you left off.";

export const TURN_RECOVERY_TRANSIENT_MAX_ATTEMPTS = 4;
export const TURN_RECOVERY_RATE_LIMIT_MAX_ATTEMPTS = 3;
export const TURN_RECOVERY_TRANSIENT_BASE_DELAY_MS = 2_000;
export const TURN_RECOVERY_TRANSIENT_MAX_DELAY_MS = 60_000;
export const TURN_RECOVERY_TRANSIENT_JITTER_RATIO = 0.25;
export const TURN_RECOVERY_RATE_LIMIT_BUFFER_MS = 15_000;
export const TURN_RECOVERY_RATE_LIMIT_JITTER_MS = 15_000;
export const TURN_RECOVERY_RATE_LIMIT_FALLBACK_DELAY_MS = 60_000;
export const TURN_RECOVERY_RATE_LIMIT_MAX_WAIT_MS = 7 * 86_400_000;
export const TURN_RECOVERY_MIN_COOLDOWN_MS = 1_000;
export const TURN_RECOVERY_DEFERRED_RETRY_MS = 5_000;

/** Action an operator (local or remote federated viewer) can perform on a thread's turn recovery. */
export type ThreadTurnRecoveryAction =
  | "retry-now"
  | "cancel"
  | "arm"
  | "disarm";

/**
 * The owner's transient, in-memory turn-recovery status for one thread.
 * Broadcast via `thread/turnRecovery/updated` and returned on `readThread`.
 * Contains no secrets or prompt contents.
 */
export type AppServerThreadTurnRecoveryStatus = {
  threadId: string;
  phase: TurnRecoveryPhase;
  mode?: TurnRecoveryMode;
  /** Current scheduled or exhausted attempt number (1-indexed). */
  attempt?: number;
  /** Maximum automatic attempts allowed for this mode. */
  maxAttempts?: number;
  /** Wall-clock epoch ms when the next automatic attempt will dispatch. */
  scheduledAt?: number;
  /** Provider-reported usage-limit reset epoch ms, when known. */
  resetAt?: number;
  /** Concise human-readable reason for the recovery (no credentials/secrets). */
  reason?: string;
  /** Timestamp when this recovery state was entered. */
  armedAt?: number;
};

export function isTurnRecoveryBannerVisible(
  status: AppServerThreadTurnRecoveryStatus | null | undefined,
): status is AppServerThreadTurnRecoveryStatus & {
  phase: "offered" | "armed" | "dispatching" | "exhausted";
  mode: TurnRecoveryMode;
} {
  return Boolean(
    status
    && status.mode
    && (status.phase === "offered"
      || status.phase === "armed"
      || status.phase === "dispatching"
      || status.phase === "exhausted"),
  );
}

const GLOBAL_RATE_LIMIT_IDS = new Set([
  "five_hour",
  "seven_day",
  "seven_day_oauth_apps",
  "seven_day_overage_included",
  "overage",
  "codex",
  "default",
  "primary",
  "secondary",
  "individual",
]);

function extractModelScopeToken(limit: BackendRateLimitSummary): string | undefined {
  const id = limit.limitId?.trim().toLowerCase();
  if (!id || GLOBAL_RATE_LIMIT_IDS.has(id)) return undefined;
  if (id.startsWith("model_scoped:")) {
    const scoped = id.slice("model_scoped:".length).trim();
    return scoped || undefined;
  }
  const sevenDayModel = /^seven_day_([a-z0-9._-]+)$/.exec(id);
  if (sevenDayModel?.[1]) {
    return sevenDayModel[1];
  }
  // Treat explicit model slugs / provider model families as model-scoped.
  if (
    /(?:opus|sonnet|haiku|claude|gpt|codex_|grok|gemini|o1|o3|o4)/i.test(id)
  ) {
    return id;
  }
  return undefined;
}

function isWindowDepleted(limit: BackendRateLimitSummary): boolean {
  return (
    (typeof limit.usedPercent === "number" && limit.usedPercent >= 99.5)
    || (typeof limit.remaining === "number" && limit.remaining <= 0)
  );
}

/**
 * Picks the blocking rate-limit reset timestamp from a backend's protocol-
 * reported rate-limit windows:
 * - Excludes model-scoped windows belonging to a different model when `model` is known.
 * - When one or more applicable windows are depleted (`usedPercent >= 99.5` or
 *   `remaining <= 0`), returns the **latest** reset among them (`Math.max`) so
 *   continuation waits until every blocking window has reset.
 * - When no applicable window is depleted, returns `undefined` if
 *   `requireDepleted` is set (preventing post-reset refreshes from pushing an
 *   armed continuation into the next fresh window), or falls back to the
 *   earliest applicable reset during initial failure classification.
 */
export function selectUsageLimitResetAt(params: {
  rateLimits?: readonly BackendRateLimitSummary[];
  now: number;
  model?: string;
  /** When true, ignore non-depleted windows (used for live post-failure refreshes). */
  requireDepleted?: boolean;
}): number | undefined {
  const { rateLimits, now, model, requireDepleted = false } = params;
  if (!rateLimits || rateLimits.length === 0 || !Number.isFinite(now)) {
    return undefined;
  }
  const candidates = rateLimits.filter(
    (limit) =>
      !limit.expires
      && limit.windowKey !== "credits"
      && limit.unlimited !== true
      && typeof limit.resetAt === "number"
      && Number.isFinite(limit.resetAt)
      && limit.resetAt > now
      && limit.resetAt - now <= TURN_RECOVERY_RATE_LIMIT_MAX_WAIT_MS,
  );
  if (candidates.length === 0) return undefined;

  const modelLower = model?.trim().toLowerCase();
  const matchesModelScope = (scopeToken: string): boolean =>
    Boolean(
      modelLower
      && (modelLower.includes(scopeToken) || scopeToken.includes(modelLower)),
    );

  // Exclude windows explicitly scoped to a different model; keep global windows
  // and windows matching this thread's model.
  const applicable = modelLower
    ? candidates.filter((limit) => {
        const scopeToken = extractModelScopeToken(limit);
        return scopeToken === undefined || matchesModelScope(scopeToken);
      })
    : candidates;
  if (applicable.length === 0) return undefined;

  const depleted = applicable.filter(isWindowDepleted);
  if (depleted.length > 0) {
    // Wait until ALL depleted blocking windows have reset.
    return Math.max(...depleted.map((limit) => limit.resetAt!));
  }
  if (requireDepleted) {
    return undefined;
  }

  const modelSpecific = modelLower
    ? applicable.filter((limit) => {
        const scopeToken = extractModelScopeToken(limit);
        if (scopeToken !== undefined) return matchesModelScope(scopeToken);
        return [limit.limitId, limit.limitName, limit.name].some((field) => {
          const lower = field?.trim().toLowerCase();
          return Boolean(lower && (lower.includes(modelLower) || modelLower.includes(lower)));
        });
      })
    : [];
  const preferred = modelSpecific.length > 0 ? modelSpecific : applicable;
  return Math.min(...preferred.map((limit) => limit.resetAt!));
}
