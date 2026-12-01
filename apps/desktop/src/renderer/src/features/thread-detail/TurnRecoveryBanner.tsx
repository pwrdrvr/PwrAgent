import { useEffect, useState } from "react";
import {
  isTurnRecoveryBannerVisible,
  type AppServerThreadTurnRecoveryStatus,
  type ThreadTurnRecoveryAction,
} from "@pwragent/shared/turn-recovery";

const resetTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

/** Formats a non-negative millisecond countdown for tabular display. */
export function formatTurnRecoveryCountdown(remainingMs: number): string {
  const clamped = Math.max(0, Math.ceil(remainingMs / 1_000));
  if (clamped === 0) return "0s";
  const hours = Math.floor(clamped / 3_600);
  const minutes = Math.floor((clamped % 3_600) / 60);
  const seconds = clamped % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${String(minutes).padStart(2, "0")}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  return `${seconds}s`;
}

function formatResetClockTime(resetAt: number): string | undefined {
  if (!Number.isFinite(resetAt)) return undefined;
  try {
    return resetTimeFormatter.format(new Date(resetAt));
  } catch {
    return undefined;
  }
}

export type TurnRecoveryBannerProps = {
  status?: AppServerThreadTurnRecoveryStatus;
  /** False for read-only federated viewers without `turn_control`. */
  canControl?: boolean;
  onAction?: (action: ThreadTurnRecoveryAction) => Promise<void> | void;
  /** Test seam for deterministic countdown rendering. */
  now?: () => number;
};

/**
 * Compact inline transcript banner surfaced above the composer whenever a
 * thread has an armed, offered, dispatching, or exhausted turn recovery.
 */
export function TurnRecoveryBanner(props: TurnRecoveryBannerProps) {
  const readNow = props.now ?? Date.now;
  const [tickNow, setTickNow] = useState<number>(() => readNow());
  const [pendingAction, setPendingAction] = useState<ThreadTurnRecoveryAction>();
  const [actionError, setActionError] = useState<string>();

  const status = props.status;
  const visible = isTurnRecoveryBannerVisible(status);
  const targetTimestamp = visible
    ? status.phase === "armed"
      ? status.scheduledAt
      : status.phase === "offered"
        ? (status.resetAt ?? status.scheduledAt)
        : undefined
    : undefined;

  useEffect(() => {
    setActionError(undefined);
    setPendingAction(undefined);
  }, [status?.phase, status?.mode, status?.attempt, status?.scheduledAt]);

  useEffect(() => {
    if (!visible || targetTimestamp === undefined) return;
    setTickNow(readNow());
    const interval = window.setInterval(() => {
      setTickNow(readNow());
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [visible, targetTimestamp, readNow]);

  if (!visible) return null;

  const isRateLimit = status.mode === "rate-limit";
  const isArmed = status.phase === "armed";
  const isOffered = status.phase === "offered";
  const isDispatching = status.phase === "dispatching";
  const isExhausted = status.phase === "exhausted";
  const canControl = props.canControl !== false && Boolean(props.onAction);

  const remainingMs = targetTimestamp !== undefined ? Math.max(0, targetTimestamp - tickNow) : undefined;
  const countdown = remainingMs !== undefined ? formatTurnRecoveryCountdown(remainingMs) : undefined;
  const resetClock = status.resetAt !== undefined ? formatResetClockTime(status.resetAt) : undefined;

  const headline = (() => {
    if (isDispatching) {
      return isRateLimit ? "Continuing after rate limit…" : "Retrying interrupted turn…";
    }
    if (isExhausted) {
      const count = status.attempt ?? status.maxAttempts ?? 0;
      const noun = count === 1 ? "attempt" : "attempts";
      return isRateLimit
        ? `Auto-continue stopped after ${count} ${noun}`
        : `Auto-retry stopped after ${count} ${noun}`;
    }
    if (isRateLimit) {
      if (isArmed) {
        return remainingMs !== undefined && remainingMs > 0
          ? "Rate limit reached — auto-continuing in"
          : "Rate limit reached — continuing shortly";
      }
      return remainingMs !== undefined && remainingMs > 0
        ? "Rate limit reached — resets in"
        : "Rate limit reached";
    }
    return remainingMs !== undefined && remainingMs > 0
      ? "Temporary error — retrying in"
      : "Temporary error — retrying shortly";
  })();

  const showCountdownInline = Boolean(
    !isDispatching && !isExhausted && countdown && remainingMs !== undefined && remainingMs > 0,
  );

  const metaParts: string[] = [];
  if (
    status.attempt !== undefined
    && status.maxAttempts !== undefined
    && !isExhausted
    && (!isOffered || status.attempt > 1)
  ) {
    metaParts.push(`Attempt ${status.attempt} of ${status.maxAttempts}`);
  }
  if (isRateLimit && resetClock && !isExhausted) {
    metaParts.push(`Resets ${resetClock}`);
  } else if (status.reason && !isRateLimit) {
    metaParts.push(status.reason);
  }
  if (!canControl && !isDispatching) {
    metaParts.push("View only");
  }

  const dotTone = isExhausted
    ? "turn-recovery-banner__dot--error"
    : isDispatching
      ? "turn-recovery-banner__dot--active"
      : "turn-recovery-banner__dot--warning";

  const runAction = async (action: ThreadTurnRecoveryAction) => {
    if (!props.onAction || pendingAction) return;
    setPendingAction(action);
    setActionError(undefined);
    try {
      await props.onAction(action);
    } catch (error: unknown) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setPendingAction(undefined);
    }
  };

  return (
    <div
      className={`turn-recovery-banner${isExhausted ? " turn-recovery-banner--exhausted" : ""}`}
      data-mode={status.mode}
      data-phase={status.phase}
      data-testid="turn-recovery-banner"
      role="status"
    >
      <div className="turn-recovery-banner__body">
        <span aria-hidden="true" className={`status-dot turn-recovery-banner__dot ${dotTone}`} />
        <div className="turn-recovery-banner__copy">
          <p className="turn-recovery-banner__headline">
            <span>{headline}</span>
            {showCountdownInline ? (
              <span
                className="turn-recovery-banner__countdown"
                data-testid="turn-recovery-countdown"
              >
                {countdown}
              </span>
            ) : null}
          </p>
          {metaParts.length > 0 ? (
            <p className="turn-recovery-banner__meta">{metaParts.join(" · ")}</p>
          ) : null}
          {actionError ? (
            <p className="turn-recovery-banner__error" role="alert">
              {actionError}
            </p>
          ) : null}
        </div>
      </div>

      {canControl ? (
        <div className="turn-recovery-banner__actions">
          {isRateLimit && (isArmed || isOffered) ? (
            <button
              aria-checked={isArmed}
              className={`turn-recovery-banner__toggle${isArmed ? " is-armed" : ""}`}
              data-testid="turn-recovery-opt-in"
              disabled={pendingAction !== undefined}
              role="switch"
              type="button"
              onClick={() => void runAction(isArmed ? "disarm" : "arm")}
            >
              <span aria-hidden="true" className="turn-recovery-banner__toggle-track">
                <span className="turn-recovery-banner__toggle-thumb" />
              </span>
              <span>Auto-continue</span>
            </button>
          ) : null}
          <button
            className="button button--secondary turn-recovery-banner__button"
            data-testid="turn-recovery-retry-now"
            disabled={isDispatching || pendingAction !== undefined}
            type="button"
            onClick={() => void runAction("retry-now")}
          >
            Retry now
          </button>
          <button
            className="button button--ghost turn-recovery-banner__button"
            data-testid="turn-recovery-cancel"
            disabled={isDispatching || pendingAction !== undefined}
            type="button"
            onClick={() => void runAction("cancel")}
          >
            {isArmed ? "Cancel" : "Dismiss"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
