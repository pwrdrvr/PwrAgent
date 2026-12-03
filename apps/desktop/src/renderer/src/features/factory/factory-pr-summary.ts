import type { PrChipState, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { FactoryDeliveryLoopPullRequest } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryEvidenceSnapshot, FactoryProjectPullRequest } from "@pwragent/shared/factory-projection";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";

/**
 * Factory's pull requests, read as the `PrSummary` the shared `PrChip` draws.
 *
 * Every field comes from data Factory already holds — the owner's project
 * projection (GitHub list + cached PR status registry state) or the delivery
 * loop's read — so a chip on the board costs no extra forge request. A field
 * Factory did not observe stays absent, which the chip and its card read as
 * "not known", never as a negative.
 */

const PULL_REQUEST_URL = /^https:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/pull\/([1-9][0-9]*)\/?(?:[?#].*)?$/i;

export type FactoryPrIdentity = { provider: string; org: string; repo: string; number: number };

/** The forge, repository and number a pull request URL names. */
export function parseFactoryPrUrl(url: string | undefined): FactoryPrIdentity | undefined {
  const match = url ? PULL_REQUEST_URL.exec(url.trim()) : null;
  if (!match) return undefined;
  return { provider: match[1]!.toLowerCase(), org: match[2]!, repo: match[3]!, number: Number(match[4]) };
}

/** The key a chip lookup uses: the normalized PR URL. */
export function factoryPrKey(url: string | undefined): string | undefined {
  return normalizeFactoryPrUrl(url);
}

function evidenceCheckState(ci: FactoryEvidenceSnapshot["ci"]): PrChipState {
  switch (ci) {
    case "passed": return "passing";
    case "failed": return "failing";
    case "pending": return "pending";
    // Disagreeing or missing sources are not a check verdict.
    case "conflict":
    case "inconclusive":
    case "absent": return "unknown";
  }
}

function activityCheckState(checks: NonNullable<FactoryProjectPullRequest["activity"]>["checks"]): PrChipState {
  switch (checks) {
    case "passed": return "passing";
    case "failed": return "failing";
    case "pending": return "pending";
    default: return "unknown";
  }
}

/**
 * A board PR as a chip summary. Evidence, when this PR was opened, describes
 * the current head and outranks the list's check rollup.
 */
export function factoryPrSummary(
  pr: FactoryProjectPullRequest,
  evidence?: FactoryEvidenceSnapshot,
): PrSummary | undefined {
  const identity = parseFactoryPrUrl(pr.url);
  if (!identity) return undefined;
  const scoped = evidence && evidence.pullRequest.number === pr.number ? evidence : undefined;
  const checkState = scoped ? evidenceCheckState(scoped.ci) : activityCheckState(pr.activity?.checks);
  const revision = scoped?.revision ?? pr.revision ?? undefined;
  const local = pr.localState;
  const size = pr.activity?.size;
  return {
    provider: identity.provider,
    org: identity.org,
    repo: identity.repo,
    number: pr.number,
    url: pr.url,
    title: pr.title,
    state: checkState,
    checkState,
    lifecycleState: pr.lifecycle,
    reviewState: pr.draft ? "draft" : "ready_for_review",
    ...(local?.mergeable ? { mergeState: local.mergeable } : {}),
    ...(local?.mergeQueueState ? { mergeQueue: { kind: "merge_queue" as const, state: local.mergeQueueState } } : {}),
    ...(revision ? { headSha: revision.headOid, baseSha: revision.baseOid } : {}),
    ...(size ? { additions: size.additions, deletions: size.deletions, changedFiles: size.files } : {}),
  };
}

const FAILED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required"]);
const SKIPPED_CONCLUSIONS = new Set(["skipped", "neutral"]);

/** A delivery-loop PR as a chip summary, from the loop's own GitHub read. */
export function deliveryLoopPrSummary(pr: FactoryDeliveryLoopPullRequest): PrSummary | undefined {
  const identity = parseFactoryPrUrl(pr.url);
  if (!identity) return undefined;
  const running = pr.checks.some((check) => check.status !== "completed");
  const failed = pr.checks.some((check) => check.status === "completed" && FAILED_CONCLUSIONS.has(check.conclusion ?? ""));
  const checkState: PrChipState = failed ? "failing" : running ? "pending" : pr.checks.length > 0 ? "passing" : "unknown";
  const allSkipped = pr.checks.length > 0
    && pr.checks.every((check) => check.status === "completed" && SKIPPED_CONCLUSIONS.has(check.conclusion ?? ""));
  const mergeState = pr.mergeableState === "conflicting" || pr.mergeableState === "dirty"
    ? "conflicting" as const
    : pr.mergeableState === "clean" ? "mergeable" as const : "unknown" as const;
  return {
    provider: identity.provider,
    org: identity.org,
    repo: identity.repo,
    number: pr.number,
    url: pr.url,
    title: pr.title,
    state: checkState,
    checkState,
    ...(failed && running ? { checksStillRunning: true } : {}),
    ...(allSkipped ? { checksAllSkipped: true as const } : {}),
    lifecycleState: pr.state,
    mergeState,
    headSha: pr.headOid,
    headRefName: pr.headBranch,
  };
}

/**
 * A PR Factory knows only by URL (a to-do card, a remembered handoff): the
 * chip opens it and names it, and says its status is unknown.
 */
export function factoryPrSummaryFromUrl(url: string, title?: string): PrSummary | undefined {
  const identity = parseFactoryPrUrl(url);
  if (!identity) return undefined;
  return {
    provider: identity.provider,
    org: identity.org,
    repo: identity.repo,
    number: identity.number,
    url,
    ...(title ? { title } : {}),
    state: "unknown",
  };
}

/** Every board PR's chip summary, keyed by normalized URL. */
export function factoryPrSummaries(
  rows: readonly { pr?: FactoryProjectPullRequest; evidence?: FactoryEvidenceSnapshot }[],
): ReadonlyMap<string, PrSummary> {
  const summaries = new Map<string, PrSummary>();
  for (const row of rows) {
    if (!row.pr) continue;
    const key = factoryPrKey(row.pr.url);
    const summary = key ? factoryPrSummary(row.pr, row.evidence) : undefined;
    if (key && summary) summaries.set(key, summary);
  }
  return summaries;
}
