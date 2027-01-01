import {
  normalizePullRequestProvider,
  type PrSummary,
  type PullRequestHostOutage,
  type PullRequestHostOutageReason,
} from "@pwragent/shared/contracts/navigation";
import {
  isPrDetailsUnloaded,
  resolveLifecycleState,
} from "@pwragent/shared/pull-request-rollup";

export type PrStatusCardNotice =
  | { kind: "outage"; lead: string; detail: string }
  | { kind: "unloaded"; detail: string };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Plain-English relative age for "Last checked …" in the PR hover card, using
 * one whole unit rounded down. Future timestamps and spans under a minute
 * clamp to "less than a minute ago".
 */
export function formatCheckedAge(checkedAt: number, now: number): string {
  const ageMs = now - checkedAt;
  if (!Number.isFinite(ageMs) || ageMs < MINUTE_MS) {
    return "less than a minute ago";
  }
  if (ageMs < HOUR_MS) {
    const minutes = Math.floor(ageMs / MINUTE_MS);
    return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  }
  if (ageMs < DAY_MS) {
    const hours = Math.floor(ageMs / HOUR_MS);
    return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  }
  const days = Math.floor(ageMs / DAY_MS);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/** "GitHub" for github.com; bare canonical hostname for GitHub Enterprise hosts. */
export function formatOutageHostLabel(provider: string): string {
  const normalized = normalizePullRequestProvider(provider);
  return normalized === "github.com" ? "GitHub" : normalized;
}

export function formatOutageLead(
  provider: string,
  reason: PullRequestHostOutageReason,
): string {
  const host = formatOutageHostLabel(provider);
  switch (reason) {
    case "unreachable":
      return `Can't reach ${host}.`;
    case "rate_limited":
      return `${host} is limiting requests.`;
    case "server_error":
      return `${host} is returning errors.`;
  }
}

/**
 * Decide which notice (if any) appears under the status line on `PrStatusCard`.
 *
 * - Terminal PRs (merged/closed, based on cached lifecycle) are not polled and
 *   suppress the outage notice.
 * - Never-read PRs always explain that their details haven't loaded yet,
 *   paired with the outage lead when their host is currently in an outage.
 * - Previously read open PRs show the outage lead with either the exact
 *   in-memory check age ("Last checked …") or a fallback ("This status may be
 *   out of date.") when no live check happened in this session.
 */
export function resolvePrStatusCardNotice(params: {
  pr: PrSummary;
  outage?: PullRequestHostOutage;
  checkedAt?: number;
  remote?: boolean;
  now: number;
}): PrStatusCardNotice | undefined {
  const { pr, outage, checkedAt, remote, now } = params;
  const unloaded = isPrDetailsUnloaded(pr, { checkedAt, remote });
  const lifecycle = resolveLifecycleState(pr);
  if (!unloaded && (lifecycle === "merged" || lifecycle === "closed")) {
    return undefined;
  }
  if (unloaded) {
    if (outage) {
      return {
        kind: "outage",
        lead: formatOutageLead(pr.provider, outage.reason),
        detail: "This PR's details haven't loaded yet.",
      };
    }
    return {
      kind: "unloaded",
      detail: "This PR's details haven't loaded yet.",
    };
  }
  if (outage) {
    const hasCheckedAt =
      typeof checkedAt === "number"
      && Number.isFinite(checkedAt)
      && checkedAt > 0;
    return {
      kind: "outage",
      lead: formatOutageLead(pr.provider, outage.reason),
      detail: hasCheckedAt
        ? `Last checked ${formatCheckedAge(checkedAt, now)}.`
        : "This status may be out of date.",
    };
  }
  return undefined;
}
