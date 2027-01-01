import { describeMergeQueueState, isMergeQueueActive } from "@pwragent/shared/pr-merge-queue";
import {
  isPrDetailsUnloaded,
  isPrStatusUnknown,
  resolveCheckState,
  resolveLifecycleState,
  type PrDetailsUnloadedOptions,
} from "@pwragent/shared/pull-request-rollup";
import { type PrSummary } from "@pwragent/shared/contracts/navigation";

export {
  isPrDetailsUnloaded,
  isPrStatusUnknown,
  resolveCheckState,
  resolveLifecycleState,
  type PrDetailsUnloadedOptions,
};

/**
 * Shared reading of a `PrSummary`'s display state.
 *
 * Lifted out of `PrChip.tsx` so the chip and its hover card resolve lifecycle,
 * check state, and the status sentence through the same functions. If those two
 * surfaces ever disagree about a PR, it should be because someone changed one of
 * these — not because a second copy drifted.
 */

export type PrChipDotState =
  | NonNullable<PrSummary["checkState"]>
  | "merged"
  | "closed";

export function resolveChipState(
  pr: PrSummary,
  options?: PrDetailsUnloadedOptions,
): PrChipDotState {
  if (isPrDetailsUnloaded(pr, options)) {
    return "unknown";
  }
  const lifecycleState = resolveLifecycleState(pr);
  if (lifecycleState === "merged" || lifecycleState === "closed") {
    return lifecycleState;
  }
  return resolveCheckState(pr, options);
}

/**
 * Everything the chip's classes say about a PR, resolved once.
 *
 * The composer renders its PR chips through Tiptap's DOM specs, which cannot
 * mount `PrChip` and never see a `PrSummary` again after the chip is minted.
 * Deriving both surfaces from this one function is what keeps a composer chip
 * the same color as the sidebar chip for the same PR.
 */
export type PrChipPresentation = {
  chipState: PrChipDotState;
  hasFailingChecksStillRunning: boolean;
  isConflicting: boolean;
  isDraft: boolean;
};

export function resolvePrChipPresentation(
  pr: PrSummary,
  options?: {
    /**
     * The chip sits next to explicit status pills (the Pull Requests card), so
     * draft + merge conflict belong to those pills and are dropped here.
     */
    withStatusPills?: boolean;
  } & PrDetailsUnloadedOptions,
): PrChipPresentation {
  if (isPrDetailsUnloaded(pr, options)) {
    return {
      chipState: "unknown",
      hasFailingChecksStillRunning: false,
      isConflicting: false,
      isDraft: false,
    };
  }
  // Draft and merge-conflict ride ALONGSIDE the check-state dot color rather
  // than replacing it: an OPEN draft keeps its real status color and gains a
  // separate affordance bar, and a conflict recolors the dot red (see the
  // `.pr-chip--draft` / `.pr-chip--conflicting` rules in app.css). Both only
  // apply while the PR is open — a merged/closed chip owns its own dot color.
  const isOpen = resolveLifecycleState(pr) === "open";
  const surfaceAffordances = isOpen && !options?.withStatusPills;
  return {
    chipState: resolveChipState(pr, options),
    hasFailingChecksStillRunning:
      isOpen
      && resolveCheckState(pr, options) === "failing"
      && pr.checksStillRunning === true,
    isConflicting: surfaceAffordances && pr.mergeState === "conflicting",
    isDraft: surfaceAffordances && pr.reviewState === "draft",
  };
}

/**
 * The `pr-chip--*` modifiers for a presentation, WITHOUT the base `pr-chip`
 * class. Kept separate so the composer can store the modifiers on its mention
 * node and still compose them with its own chip classes.
 */
export function prChipModifierClasses(
  presentation: PrChipPresentation,
): string[] {
  return [
    `pr-chip--${presentation.chipState}`,
    presentation.hasFailingChecksStillRunning ? "pr-chip--checks-running" : "",
    presentation.isDraft ? "pr-chip--draft" : "",
    presentation.isConflicting ? "pr-chip--conflicting" : "",
  ].filter(Boolean);
}

/** The modifiers a `pr-chip` element already carries, in stored order. */
export function readPrChipModifierClasses(className: string): string[] {
  return className
    .split(/\s+/)
    .filter((entry) => entry.startsWith("pr-chip--"));
}

/**
 * The full status sentence: review state, merge conflict, and check state,
 * separated by middots. Used verbatim as the chip's accessible name and as the
 * hover card's status line.
 */
export function prStatusLabel(
  pr: PrSummary,
  options?: PrDetailsUnloadedOptions,
): string {
  if (isPrDetailsUnloaded(pr, options)) {
    return "status unknown";
  }

  const lifecycleState = resolveLifecycleState(pr);
  const parts: string[] = [];
  if (lifecycleState === "merged") {
    return pr.mergeQueue?.state === "merged_by_queue" ? describeMergeQueueState(pr.mergeQueue)! : "merged";
  } else if (lifecycleState === "closed") {
    return "closed without merge";
  } else if (pr.reviewState === "draft") {
    parts.push("draft");
  } else {
    parts.push("ready for review");
  }

  if (pr.mergeState === "conflicting") {
    parts.push("merge conflict");
  }

  const queue = describeMergeQueueState(pr.mergeQueue);
  if (queue) {
    parts.push(queue);
  }

  parts.push(checkStateTooltipLabel(resolveCheckState(pr, options), pr.checksStillRunning));
  return parts.join(" · ");
}

/**
 * The chip's merge queue badge, while the PR is in the queue or was removed
 * from it. Undefined otherwise: a PR that is merely not queued, or merged,
 * draws nothing.
 */
export type PrChipQueueBadge = {
  state: NonNullable<PrSummary["mergeQueue"]>["state"];
  /** The place number, while waiting or tested. */
  position?: number;
};

export function resolvePrChipQueueBadge(pr: PrSummary): PrChipQueueBadge | undefined {
  const queue = pr.mergeQueue;
  if (!queue || resolveLifecycleState(pr) !== "open") return undefined;
  if (!isMergeQueueActive(queue) && queue.state !== "removed") return undefined;
  const numbered = queue.state === "queued" || queue.state === "group_checks_running";
  return {
    state: queue.state,
    ...(numbered && queue.position ? { position: queue.position } : {}),
  };
}

/**
 * The one-word lifecycle the dot color cannot say out loud. Draft outranks
 * "open" because it is the more specific fact about an open PR.
 */
export function prPhaseLabel(
  pr: PrSummary,
  options?: PrDetailsUnloadedOptions,
): string | undefined {
  if (isPrDetailsUnloaded(pr, options)) {
    return undefined;
  }
  const lifecycleState = resolveLifecycleState(pr);
  if (lifecycleState !== "open") {
    return lifecycleState;
  }
  return pr.reviewState === "draft" ? "draft" : "open";
}

export function checkStateTooltipLabel(
  state: NonNullable<PrSummary["checkState"]>,
  checksStillRunning: boolean | undefined,
): string {
  switch (state) {
    case "passing":
      return "checks passing";
    case "failing":
      return checksStillRunning
        ? "checks failing · checks still running"
        : "checks failing";
    case "pending":
      return "checks pending";
    case "unknown":
      return "status unknown";
  }
}
