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

function activityCheckState(checks: NonNullable<FactoryProjectPullRequest["activity"]>["checks"]): PrChipState {
  switch (checks) {
    case "passed": return "passing";
    case "failed": return "failing";
    case "pending": return "pending";
    default: return "unknown";
  }
}

function isEvidenceForCurrentHead(
  pr: FactoryProjectPullRequest,
  evidence: FactoryEvidenceSnapshot,
): boolean {
  if (evidence.pullRequest.number !== pr.number) return false;
  const prHead = pr.revision?.headOid;
  const evidenceHead = evidence.revision?.headOid;
  if (prHead && evidenceHead && prHead !== evidenceHead) return false;
  return true;
}

function resolveEvidenceCheckState(
  pr: FactoryProjectPullRequest,
  evidence: FactoryEvidenceSnapshot,
): PrChipState {
  // Fork PRs (`outside_scope`) and missing-revision PRs (`absent`) skip
  // Factory's required-check verification; keep GitHub's own rollup.
  if (evidence.revisionState === "outside_scope" || evidence.revisionState === "absent") {
    return activityCheckState(pr.activity?.checks ?? evidence.pullRequest.activity?.checks);
  }
  switch (evidence.ci) {
    case "passed": return "passing";
    case "failed": return "failing";
    case "pending": return "pending";
    case "inconclusive": {
      // With no operator-selected required checks, `deriveFactoryEvidence`
      // remains inconclusive even when GitHub's check rollup succeeded at this
      // exact head. Preserve the passing rollup so opening a PR never turns
      // its green chip grey.
      const head = evidence.revision?.headOid;
      const rollup = pr.activity?.checks ?? evidence.pullRequest.activity?.checks;
      const headMatches = Boolean(
        head
        && (pr.revision?.headOid === head
          || (!pr.revision && evidence.pullRequest.revision?.headOid === head)),
      );
      if (rollup === "passed" && headMatches && !evidence.receipts.some((receipt) => receipt.required)) {
        return "passing";
      }
      return "unknown";
    }
    case "conflict": {
      // If GitHub itself reported a failing test check on this head (e.g. a
      // fresh failure disagreeing with a stale passing cache), surface failing.
      if (evidence.receipts.some((receipt) => receipt.kind === "test" && receipt.status === "failed")) {
        return "failing";
      }
      return "unknown";
    }
    case "absent": return "unknown";
  }
}

function resolveFactoryMergeState(
  pr: FactoryProjectPullRequest,
  scoped: FactoryEvidenceSnapshot | undefined,
): PrSummary["mergeState"] {
  if (pr.lifecycle !== "open") return undefined;
  const local = pr.localState?.mergeable;
  if (local === "conflicting" || local === "mergeable") return local;
  const inv = pr.activity?.mergeable ?? scoped?.pullRequest.activity?.mergeable;
  if (inv === "conflicting") return "conflicting";
  if (inv === "clean" || inv === "mergeable") return "mergeable";
  if (local === "unknown" || inv === "unknown" || inv === "blocked") return "unknown";
  return undefined;
}

/**
 * A board PR as a chip summary. Evidence for the current head outranks the
 * list's check rollup without dropping a passing rollup when no required checks
 * were requested or when evidence is unusable (fork / missing revision).
 */
export function factoryPrSummary(
  pr: FactoryProjectPullRequest,
  evidence?: FactoryEvidenceSnapshot,
): PrSummary | undefined {
  const identity = parseFactoryPrUrl(pr.url);
  if (!identity) return undefined;
  const scoped = evidence && isEvidenceForCurrentHead(pr, evidence) ? evidence : undefined;
  const checkState = scoped
    ? resolveEvidenceCheckState(pr, scoped)
    : activityCheckState(pr.activity?.checks);
  const revision = scoped?.revision ?? pr.revision ?? undefined;
  const local = pr.localState;
  const size = pr.activity?.size ?? scoped?.pullRequest.activity?.size;
  const mergeState = resolveFactoryMergeState(pr, scoped);
  const mergeQueue = local?.mergeQueue
    ?? (local?.mergeQueueState ? { kind: "merge_queue" as const, state: local.mergeQueueState } : undefined);
  const headRefName = pr.headRefName ?? scoped?.pullRequest.headRefName;
  const baseRefName = pr.baseRefName ?? scoped?.pullRequest.baseRefName;
  const createdAt = pr.createdAt ?? scoped?.pullRequest.createdAt;
  const mergedAt = pr.mergedAt ?? scoped?.pullRequest.mergedAt;
  const closedAt = pr.closedAt ?? scoped?.pullRequest.closedAt;
  const commitCount = pr.commitCount ?? scoped?.pullRequest.commitCount;
  const checksStillRunning = checkState === "failing" && (
    local?.checksStillRunning === true
    || Boolean(scoped?.receipts.some((receipt) => receipt.kind === "test" && receipt.status === "pending"))
  );
  const labels = local?.labels?.length ? [...local.labels] : undefined;
  return {
    provider: identity.provider,
    org: identity.org,
    repo: identity.repo,
    number: pr.number,
    url: pr.url,
    title: pr.title,
    state: checkState,
    checkState,
    ...(checksStillRunning ? { checksStillRunning: true } : {}),
    lifecycleState: pr.lifecycle,
    reviewState: pr.draft ? "draft" : "ready_for_review",
    ...(mergeState ? { mergeState } : {}),
    ...(mergeQueue ? { mergeQueue } : {}),
    ...(headRefName ? { headRefName } : {}),
    ...(baseRefName ? { baseRefName } : {}),
    ...(revision ? { headSha: revision.headOid, baseSha: revision.baseOid } : {}),
    ...(size ? { additions: size.additions, deletions: size.deletions, changedFiles: size.files } : {}),
    ...(commitCount !== undefined ? { commitCount } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(mergedAt !== undefined ? { mergedAt } : {}),
    ...(closedAt !== undefined ? { closedAt } : {}),
    ...(labels ? { labels } : {}),
  };
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameMergeQueue(a: PrSummary["mergeQueue"], b: PrSummary["mergeQueue"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind
    && a.state === b.state
    && a.position === b.position
    && a.enqueuedAt === b.enqueuedAt
    && a.removedAt === b.removedAt
    && a.removedReason === b.removedReason
    && a.removedReasonText === b.removedReasonText;
}

/** Structural equality for every field `PrChip` and `PrStatusCard` display. */
export function sameFactoryPrSummary(left: PrSummary | undefined, right: PrSummary | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.provider === right.provider
    && left.org === right.org
    && left.repo === right.repo
    && left.number === right.number
    && left.url === right.url
    && left.title === right.title
    && left.state === right.state
    && left.checkState === right.checkState
    && left.checksStillRunning === right.checksStillRunning
    && left.checksAllSkipped === right.checksAllSkipped
    && left.lifecycleState === right.lifecycleState
    && left.reviewState === right.reviewState
    && left.mergeState === right.mergeState
    && left.headRefName === right.headRefName
    && left.baseRefName === right.baseRefName
    && left.headSha === right.headSha
    && left.baseSha === right.baseSha
    && left.additions === right.additions
    && left.deletions === right.deletions
    && left.changedFiles === right.changedFiles
    && left.commitCount === right.commitCount
    && left.createdAt === right.createdAt
    && left.mergedAt === right.mergedAt
    && left.closedAt === right.closedAt
    && left.viewerCanMerge === right.viewerCanMerge
    && left.mergeProtectionBlocked === right.mergeProtectionBlocked
    && left.viewerCanMergeAsAdmin === right.viewerCanMergeAsAdmin
    && sameMergeQueue(left.mergeQueue, right.mergeQueue)
    && sameStringList(left.allowedMergeMethods, right.allowedMergeMethods)
    && sameStringList(left.labels, right.labels);
}

function isMergedLifecycle(lifecycle: PrSummary["lifecycleState"]): boolean {
  return lifecycle === "merged";
}

/**
 * Reconciles a board/surface `PrSummary` with a live `pullRequest/status/updated`
 * observation from the owner's PR status registry.
 *
 * - Merged observations (`merged`) are irreversible and always win over non-merged states.
 * - Open and closed observations are ordered strictly by `observedAt` so closed PRs can reopen.
 * - Otherwise the fresher observation owns mutable status fields (including cleared `mergeQueue`
 *   and `labels`), while missing immutable/head-scoped display metadata (`headRefName`,
 *   `commitCount`, `createdAt`, diff stats) is backfilled when both describe the same head.
 */
export function mergeFactoryPrSummary(
  base: PrSummary,
  live: PrSummary,
  options: { baseObservedAt: number; liveObservedAt: number },
): PrSummary {
  const sameHead = Boolean(!base.headSha || !live.headSha || base.headSha === live.headSha);
  const liveMerged = isMergedLifecycle(live.lifecycleState);
  const baseMerged = isMergedLifecycle(base.lifecycleState);
  const preferLive = (liveMerged && !baseMerged)
    || (liveMerged === baseMerged && options.liveObservedAt >= options.baseObservedAt);
  const primary = preferLive ? live : base;
  const secondary = preferLive ? base : live;
  const merged: PrSummary = {
    ...primary,
    url: base.url,
    ...(!primary.title && secondary.title ? { title: secondary.title } : {}),
    ...(!primary.headRefName && secondary.headRefName ? { headRefName: secondary.headRefName } : {}),
    ...(!primary.baseRefName && secondary.baseRefName ? { baseRefName: secondary.baseRefName } : {}),
    ...(primary.createdAt === undefined && secondary.createdAt !== undefined ? { createdAt: secondary.createdAt } : {}),
    ...(primary.lifecycleState === "merged" && primary.mergedAt === undefined && secondary.mergedAt !== undefined
      ? { mergedAt: secondary.mergedAt }
      : {}),
    ...(primary.lifecycleState === "closed" && primary.closedAt === undefined && secondary.closedAt !== undefined
      ? { closedAt: secondary.closedAt }
      : {}),
    ...(sameHead && primary.commitCount === undefined && secondary.commitCount !== undefined ? { commitCount: secondary.commitCount } : {}),
    ...(sameHead && primary.additions === undefined && secondary.additions !== undefined && secondary.deletions !== undefined
      ? { additions: secondary.additions, deletions: secondary.deletions }
      : {}),
    ...(sameHead && primary.changedFiles === undefined && secondary.changedFiles !== undefined ? { changedFiles: secondary.changedFiles } : {}),
  };
  return sameFactoryPrSummary(base, merged) ? base : sameFactoryPrSummary(live, merged) ? live : merged;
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
