import type { SetupProposal } from "@pwragent/shared/setup-proposal";

/** Ignore minor sub-2s transport/clock jitter when computing owner-vs-viewer clock offset. */
export const SETUP_CLOCK_SKEW_TOLERANCE_MS = 2_000;

export interface SetupProposalTiming {
  remainingMs: number;
  expired: boolean;
  /** Deadline projected onto the viewer's local clock (`viewerNow + remainingMs` when skewed). */
  localDeadlineMs: number;
  /** Configured review window length in whole minutes (normally 15). */
  windowMinutes: number;
  /** Estimated `ownerNow - viewerNow` offset in milliseconds (0 within tolerance). */
  clockOffsetMs: number;
  /** True when viewer and owner clocks differ by at least one minute. */
  clockSkewDetected: boolean;
}

/**
 * Compute remaining time and local deadline in the owning instance's clock
 * frame when `ownerNow` is supplied, preventing viewer clock skew from making
 * a 15-minute proposal look prematurely expired or days away.
 */
export function computeSetupTiming(
  proposal: Pick<SetupProposal, "createdAt" | "expiresAt" | "ownerNow">,
  viewerNow: number,
  observedAt?: number,
): SetupProposalTiming {
  const referenceLocal = observedAt ?? viewerNow;
  const rawOffset = proposal.ownerNow !== undefined
    ? proposal.ownerNow - referenceLocal
    : 0;
  const clockOffsetMs = Math.abs(rawOffset) <= SETUP_CLOCK_SKEW_TOLERANCE_MS ? 0 : rawOffset;
  const elapsedMs = observedAt !== undefined ? Math.max(0, viewerNow - observedAt) : 0;
  const effectiveOwnerNow = proposal.ownerNow !== undefined
    ? proposal.ownerNow + elapsedMs
    : viewerNow;
  const remainingMs = proposal.expiresAt - effectiveOwnerNow;
  const expired = remainingMs <= 0 || effectiveOwnerNow < proposal.createdAt;
  const localDeadlineMs = clockOffsetMs === 0
    ? proposal.expiresAt
    : proposal.expiresAt - rawOffset;
  const windowMinutes = Math.max(1, Math.round((proposal.expiresAt - proposal.createdAt) / 60_000));
  return {
    remainingMs,
    expired,
    localDeadlineMs,
    windowMinutes,
    clockOffsetMs,
    clockSkewDetected: Math.abs(clockOffsetMs) >= 60_000,
  };
}

/**
 * Format an absolute local deadline with named month, 4-digit year, local time,
 * and explicit time zone abbreviation (e.g. `Dec 22, 2026, 4:39 PM EST`).
 * Never uses `dateStyle: "short"`, whose 2-digit year (`12/22/26`) can be
 * misread as a day four days later.
 */
export function formatSetupLocalDeadline(
  ms: number,
  options?: { locale?: string; timeZone?: string },
): string {
  return new Intl.DateTimeFormat(options?.locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    ...(options?.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(new Date(ms));
}

/** Compact remaining duration shown alongside the absolute local deadline. */
export function formatSetupRemainingTime(remainingMs: number): string {
  if (remainingMs <= 0) return "Expired";
  if (remainingMs < 60_000) return "<1m left";
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m left`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m left` : `${hours}h left`;
}

/** Explicit copy explaining that refreshing creates a fresh version without granting or raising the cap. */
export function setupRefreshCapExplanation(plan: Pick<SetupProposal["plan"], "spending">): string {
  if (!plan.spending || plan.spending.currentDailyUsd === 0) {
    return "Refreshing creates a fresh version for review and does not approve changes or raise the $0 spending cap.";
  }
  return "Refreshing creates a fresh version for review and does not approve changes or raise your spending cap.";
}
