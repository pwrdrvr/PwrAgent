import type {
  PrChipState,
  PrLifecycleState,
  PrMergeQueueState,
  PrMergeState,
  PrReviewState,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { buildPullRequestStatusKey } from "@pwragent/shared/contracts/navigation";

/**
 * A PR status transition — the typed record of a meaningful field flipping
 * between two observations of the same PR.
 *
 * This is the seam between PR observation and event consumers. The bounded
 * auto-dispatch coordinator consumes actionable background-poll transitions;
 * other subscribers can observe the same record without coupling policy to
 * the poller. The source can later move from polling to webhooks without
 * changing fingerprint or dispatch semantics.
 */

export type PrStatusFieldChange<T> = {
  from: T;
  to: T;
};

/**
 * Which fields flipped. Only changed fields are present — an absent key means
 * that field did not move. At least one key is always present (a transition
 * with no changes is never emitted).
 */
export type PrStatusTransitionChanges = {
  baseRefName?: PrStatusFieldChange<string>;
  baseSha?: PrStatusFieldChange<string>;
  checkState?: PrStatusFieldChange<PrChipState | undefined>;
  headSha?: PrStatusFieldChange<string | undefined>;
  lifecycleState?: PrStatusFieldChange<PrLifecycleState | undefined>;
  mergeState?: PrStatusFieldChange<PrMergeState | undefined>;
  mergeQueueState?: PrStatusFieldChange<PrMergeQueueState | undefined>;
  reviewState?: PrStatusFieldChange<PrReviewState | undefined>;
  title?: PrStatusFieldChange<string | undefined>;
  viewerCanMerge?: PrStatusFieldChange<boolean | undefined>;
};

export type PrStatusTransition = {
  /** `provider/org/repo#number` — the same key the status registry uses. */
  prKey: string;
  url: string;
  title?: string;
  /** Full current status snapshot used to derive fingerprints and repair prompts. */
  pr: PrSummary;
  /** Exact head commit for this observation. Missing heads are not auto-dispatched. */
  headSha?: string;
  /**
   * Commits known for this PR. The poller only fetches the head commit, so
   * this is usually a single SHA; the `gh` path can carry more. `headSha`
   * separately identifies the exact commit used by auto-dispatch fingerprints.
   */
  commitShas?: string[];
  changed: PrStatusTransitionChanges;
  /** Thread keys (`backend:threadId`) that display this PR. May be empty. */
  threadKeys: string[];
};

/**
 * The PR fields a transition tracks. `headSha` is included because a new head
 * materially re-arms bounded auto-dispatch even when a poll misses the brief
 * pending-check state between two failing observations. Historical
 * `commitShas` remain context only.
 */
const TRACKED_FIELDS = [
  "baseRefName",
  "baseSha",
  "checkState",
  "headSha",
  "lifecycleState",
  "mergeState",
  "mergeQueueState",
  "reviewState",
  "title",
  "viewerCanMerge",
] as const;

/**
 * Read the canonical check state. `PrSummary.state` is a deprecated alias that
 * can still hold legacy chip values (`merged`/`draft`/`closed`) on old rows, so
 * prefer `checkState` and never treat a legacy `state` as a check value.
 */
function readCheckState(pr: PrSummary): PrChipState | undefined {
  if (pr.checkState) {
    return pr.checkState;
  }
  if (pr.state === "failing" || pr.state === "passing" || pr.state === "pending" || pr.state === "unknown") {
    return pr.state;
  }
  return undefined;
}

function readField(
  pr: PrSummary,
  field: (typeof TRACKED_FIELDS)[number],
): PrChipState | PrLifecycleState | PrMergeState | PrMergeQueueState | PrReviewState | string | boolean | undefined {
  if (field === "checkState") {
    return readCheckState(pr);
  }
  if (field === "mergeQueueState") {
    return pr.mergeQueue?.state;
  }
  return pr[field];
}

/**
 * Compute the transition between a previous and next observation of one PR, or
 * `undefined` if nothing meaningful changed.
 *
 * Returns `undefined` when `previous` is missing: a PR appearing for the first
 * time (initial load, discovery) has no "from" and is not a CI event, so this
 * never fires a flood of transitions on boot.
 */
export function computePrStatusTransition(
  previous: PrSummary | undefined,
  next: PrSummary,
  threadKeys: string[] = [],
): PrStatusTransition | undefined {
  if (!previous) {
    return undefined;
  }

  const changed: PrStatusTransitionChanges = {};
  for (const field of TRACKED_FIELDS) {
    const from = readField(previous, field);
    const to = readField(next, field);
    // Older durable cache rows predate `headSha`. Treat the first populated
    // head as hydration, not a new event, so an upgrade cannot auto-dispatch
    // every already-failing PR on its first poll.
    if ((field === "headSha" || field === "baseRefName" || field === "baseSha") && (!from || !to)) {
      continue;
    }
    // `undefined` and `true` both treat a PR as merge-permitted; only crossing
    // into or out of `false` changes merge eligibility.
    if (field === "viewerCanMerge" && (from !== false) === (to !== false)) {
      continue;
    }
    if (from !== to) {
      // The union type is safe here: `field` selects matching from/to types.
      (changed as Record<string, PrStatusFieldChange<unknown>>)[field] = { from, to };
    }
  }

  if (Object.keys(changed).length === 0) {
    return undefined;
  }

  return {
    prKey: buildPullRequestStatusKey(next),
    url: next.url,
    ...(next.title ? { title: next.title } : {}),
    pr: next,
    ...(next.headSha ? { headSha: next.headSha } : {}),
    ...(next.commitShas && next.commitShas.length > 0
      ? { commitShas: next.commitShas }
      : {}),
    changed,
    threadKeys,
  };
}

/** A moving target branch invalidates diff evidence without changing visible PR status. */
export function isBaseOnlyTransition(transition: PrStatusTransition): boolean {
  return Boolean(transition.changed.baseSha) && Object.keys(transition.changed).length === 1;
}

/** Compact one-line description of a transition for structured logs. */
export function summarizePrStatusTransition(
  transition: PrStatusTransition,
): Record<string, unknown> {
  const changes: Record<string, string> = {};
  for (const [field, change] of Object.entries(transition.changed)) {
    if (change) {
      changes[field] = `${String(change.from ?? "∅")}→${String(change.to ?? "∅")}`;
    }
  }
  return {
    prKey: transition.prKey,
    threadCount: transition.threadKeys.length,
    changes,
  };
}
