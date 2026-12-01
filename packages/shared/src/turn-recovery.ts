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

/**
 * Picks the earliest relevant future rate-limit reset timestamp from a backend's
 * protocol-reported rate-limit windows. Prefers exhausted windows (`usedPercent >= 100`)
 * and model-scoped matches when a model id is supplied.
 */
export function selectUsageLimitResetAt(params: {
  rateLimits?: readonly BackendRateLimitSummary[];
  now: number;
  model?: string;
}): number | undefined {
  const { rateLimits, now, model } = params;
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
  const matchesModel = (limit: BackendRateLimitSummary): boolean =>
    Boolean(
      modelLower
      && [limit.limitId, limit.limitName, limit.name].some((field) =>
        field?.toLowerCase().includes(modelLower),
      ),
    );

  // Prefer depleted windows first (they are the ones actually blocking turns).
  const depleted = candidates.filter(
    (limit) => typeof limit.usedPercent === "number" && limit.usedPercent >= 99.5,
  );
  const pool = depleted.length > 0 ? depleted : candidates;
  const modelSpecific = modelLower ? pool.filter(matchesModel) : [];
  const preferred = modelSpecific.length > 0 ? modelSpecific : pool;
  return Math.min(...preferred.map((limit) => limit.resetAt!));
}
