import {
  FACTORY_WALKTHROUGH_QUEUES,
  type FactoryAutopilotLane,
  type FactoryClientMergeQueueEntry,
  type FactoryLinkedThreadInfo,
  type FactoryPrMergeableState,
  type FactoryWalkthroughQueueId,
} from "./factory-autopilot";

export { FACTORY_WALKTHROUGH_QUEUES };

export const FACTORY_WALKTHROUGH_QUEUE_META: Record<
  FactoryWalkthroughQueueId,
  { label: string; shortLabel: string; description: string }
> = {
  needs_you: {
    label: "Review needs you",
    shortLabel: "Needs you",
    description: "Failing checks, conflicts, requested changes, and blocked runs waiting on your decision.",
  },
  ready_to_merge: {
    label: "Review ready to merge / deploy",
    shortLabel: "Ready to merge",
    description: "Open non-draft PRs with green checks or armed auto-merge ready for final clearance or squash merge.",
  },
  backlog: {
    label: "Review backlog / next up",
    shortLabel: "Backlog / next up",
    description: "Draft PRs, running checks, active threads, local branches, and intake items.",
  },
};

/**
 * Normalizes a GitHub/GitLab pull-request URL into a canonical lowercase key
 * so overlay attachments, forge inventory, and autopilot runs agree regardless
 * of trailing slashes, query/hash suffixes, or owner/repo casing.
 */
export function normalizeFactoryPrUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  const withoutHash = trimmed.split("#", 1)[0] ?? trimmed;
  const withoutQuery = withoutHash.split("?", 1)[0] ?? withoutHash;
  const cleaned = withoutQuery.replace(/\/+$/, "").toLowerCase();
  return cleaned || undefined;
}

/**
 * Returns true if and only if `prUrl` is the sole remaining non-terminal (open)
 * PR attached to the thread. When the thread has any other open PR, returns
 * false so Close & Settle is never offered prematurely.
 */
export function isLastNonTerminalPrOnThread(
  prUrl: string | undefined,
  threadOpenPrUrls: readonly string[],
): boolean {
  const target = normalizeFactoryPrUrl(prUrl);
  if (!target) return false;
  const uniqueOpen = new Set<string>();
  for (const raw of threadOpenPrUrls) {
    const normalized = normalizeFactoryPrUrl(raw);
    if (normalized) uniqueOpen.add(normalized);
  }
  return uniqueOpen.size === 1 && uniqueOpen.has(target);
}

export interface FactoryWalkthroughCandidate {
  key: string;
  lane: FactoryAutopilotLane;
  prNumber?: number;
  prUrl?: string;
  prLifecycle?: "open" | "closed" | "merged";
  prDraft?: boolean;
  checksPassed?: boolean;
  checksPending?: boolean;
  reviewApproved?: boolean;
  mergeableState?: FactoryPrMergeableState;
  queuedInMergeQueue?: boolean;
  clientMergeQueue?: FactoryClientMergeQueueEntry;
  runSnoozedUntil?: number;
  linkedThread?: FactoryLinkedThreadInfo;
}

export function effectiveSnoozedUntil(
  item: Pick<FactoryWalkthroughCandidate, "runSnoozedUntil" | "linkedThread">,
): number | undefined {
  const a = item.runSnoozedUntil;
  const b = item.linkedThread?.snoozedUntil;
  if (a !== undefined && b !== undefined) return Math.max(a, b);
  return a ?? b;
}

export function isWalkthroughItemSnoozed(
  item: Pick<FactoryWalkthroughCandidate, "runSnoozedUntil" | "linkedThread">,
  now: number,
): boolean {
  const until = effectiveSnoozedUntil(item);
  return until !== undefined && until > now;
}

/**
 * Deterministic semi-auto walkthrough queue assignment:
 * 1. `needs_you`: anything in the `Needs you` lane (failed checks, conflicts,
 *    changes requested, seats/spec/round-cap/dispatch blockers).
 * 2. `ready_to_merge`: open, non-draft PRs that are not blocked and either have
 *    passing checks, are armed in the client-side auto-merge queue, are queued
 *    in GitHub's merge queue, or have approved review with non-pending checks.
 * 3. `backlog`: drafts, pending/running checks, active agents working, local
 *    branches, and intake items.
 */
export function classifyWalkthroughQueue(item: FactoryWalkthroughCandidate): FactoryWalkthroughQueueId | undefined {
  if (item.prLifecycle === "closed" || item.prLifecycle === "merged") return undefined;
  if (item.lane === "Needs you") return "needs_you";
  if (item.mergeableState === "conflicting" || item.mergeableState === "dirty") {
    return "needs_you";
  }
  const isOpenNonDraftPr = item.prNumber !== undefined
    && !item.prDraft
    && (item.prLifecycle === undefined || item.prLifecycle === "open");
  if (
    isOpenNonDraftPr
    && item.lane !== "Agents working"
    && (
      item.checksPassed === true
      || item.clientMergeQueue?.status === "waiting"
      || item.queuedInMergeQueue === true
      || (item.reviewApproved === true && item.checksPending !== true)
    )
  ) {
    return "ready_to_merge";
  }
  return "backlog";
}

export interface FactoryWalkthroughPartition<T extends FactoryWalkthroughCandidate> {
  queues: Record<FactoryWalkthroughQueueId, T[]>;
  snoozed: T[];
  passedKeys: string[];
}

/**
 * Partitions rows into the three operator walkthrough queues while separating
 * snoozed items (thread snooze or run snooze) and session-passed keys.
 */
export function partitionWalkthroughQueues<T extends FactoryWalkthroughCandidate>(
  items: readonly T[],
  options: {
    now: number;
    passedKeys?: ReadonlySet<string>;
  },
): FactoryWalkthroughPartition<T> {
  const queues: Record<FactoryWalkthroughQueueId, T[]> = {
    needs_you: [],
    ready_to_merge: [],
    backlog: [],
  };
  const snoozed: T[] = [];
  const passedKeys: string[] = [];

  for (const item of items) {
    // Terminal closed/merged PRs do not appear in active semi-auto walkthrough queues.
    if (item.prLifecycle === "closed" || item.prLifecycle === "merged") continue;
    if (isWalkthroughItemSnoozed(item, options.now)) {
      snoozed.push(item);
      continue;
    }
    if (options.passedKeys?.has(item.key)) {
      passedKeys.push(item.key);
      continue;
    }
    const queueId = classifyWalkthroughQueue(item);
    if (!queueId) continue;
    queues[queueId].push(item);
  }

  // Within Ready to merge, prioritize PRs already armed for auto-merge or approved,
  // then clean checks-passed PRs.
  queues.ready_to_merge.sort((a, b) => readyPriority(b) - readyPriority(a));

  return { queues, snoozed, passedKeys };
}

function readyPriority(item: FactoryWalkthroughCandidate): number {
  let score = 0;
  if (item.queuedInMergeQueue) score += 8;
  if (item.clientMergeQueue?.status === "waiting") score += 4;
  if (item.reviewApproved) score += 2;
  if (item.checksPassed) score += 1;
  return score;
}
