import type { PrSummary } from "./contracts/navigation";

export function resolveLifecycleState(pr: PrSummary): NonNullable<PrSummary["lifecycleState"]> {
  return pr.lifecycleState ?? (pr.state === "merged" || pr.state === "closed" ? pr.state : "open");
}

export function resolveCheckState(pr: PrSummary): NonNullable<PrSummary["checkState"]> {
  if (pr.checkState) return pr.checkState;
  const state = pr.state;
  return state === "passing" || state === "failing" || state === "pending" ? state : "unknown";
}

/** A fresh attachment with no status signal. */
export function isPrStatusUnknown(pr: PrSummary): boolean {
  return pr.state === "unknown" && !pr.checkState && !pr.lifecycleState && !pr.reviewState && !pr.mergeState;
}

/** Least-ready open PR first, then merged before closed. */
export function pullRequestRollupPriority(pr: PrSummary): number {
  const lifecycle = resolveLifecycleState(pr);
  if (lifecycle === "merged") return 6;
  if (lifecycle === "closed") return 7;
  const draft = pr.reviewState === "draft" ? 0 : 0.5;
  if (pr.mergeState === "conflicting") return draft;
  switch (resolveCheckState(pr)) {
    case "failing":
      return (pr.checksStillRunning ? 2 : 1) + draft;
    case "pending":
      return 3 + draft;
    case "passing":
      return 4 + draft;
    case "unknown":
      return 5 + draft;
  }
}

/** Newest open PRs first, then newest finished PRs. The caller breaks ties by attachment order. */
export function comparePullRequestStack(left: PrSummary, right: PrSummary): number {
  const leftOpen = resolveLifecycleState(left) === "open";
  const rightOpen = resolveLifecycleState(right) === "open";
  if (leftOpen !== rightOpen) return leftOpen ? -1 : 1;
  const leftTime = leftOpen ? left.createdAt ?? Infinity : left.mergedAt ?? left.closedAt ?? -Infinity;
  const rightTime = rightOpen ? right.createdAt ?? Infinity : right.mergedAt ?? right.closedAt ?? -Infinity;
  return (rightTime - leftTime) || 0;
}

/**
 * Picks the primary PR for a thread. Open PRs always beat terminal (merged or
 * closed) PRs. Among open PRs, an unheld PR beats one held by a lower stack
 * layer; when every open PR is held, the newest held open PR still leads
 * rather than falling back to a terminal PR.
 */
export function selectLeadPullRequest(
  prs: readonly PrSummary[],
  isHeld?: (pr: PrSummary) => boolean,
): PrSummary | undefined {
  if (prs.length === 0) return undefined;
  const ordered = prs.toReversed().sort(comparePullRequestStack);
  const open = ordered.filter((pr) => resolveLifecycleState(pr) === "open");
  if (open.length > 0) {
    return (isHeld ? open.find((pr) => !isHeld(pr)) : undefined) ?? open[0];
  }
  return ordered[0];
}

/**
 * Filters a PR set to the PRs that supply its rollup status signal. When any
 * PR is open, terminal PRs are excluded so a held open PR never collapses the
 * rollup to a terminal ("all merged" / "all closed") signal. Returns an empty
 * array when every open PR in the set is held by a lower stack layer.
 */
export function selectSignalPullRequests(
  prs: readonly PrSummary[],
  isHeld?: (pr: PrSummary) => boolean,
): PrSummary[] {
  const open = prs.filter((pr) => resolveLifecycleState(pr) === "open");
  if (open.length === 0) return [...prs];
  return isHeld ? open.filter((pr) => !isHeld(pr)) : open;
}
