import {
  EMPTY_PLAN_REVIEW_FOLD,
  foldPlanReviewEntry,
  type PlanReviewFold,
} from "@pwragent/shared/plan-review";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { SavePlanToWorkspaceResponse } from "../../../../shared/plan-workspace-save";
import { commonTranscriptPrefixLength } from "../../lib/transcript-append";

// The review rules live in @pwragent/shared, so a messaging conversation
// reads a plan's state from the transcript exactly as this card does.
export {
  derivePlanReviewStates,
  EMPTY_PLAN_REVIEW_FOLD,
  foldPlanReviewEntry,
  isPlanProposal,
  planReviewStatesFromFold,
  type PlanReviewContext,
  type PlanReviewFold,
  type PlanReviewState,
} from "@pwragent/shared/plan-review";

// The replies Approve and Request changes send. The owner reads them too.
export {
  PLAN_APPROVAL_TEXT,
  PLAN_REVISION_PREFIX,
  planRevisionText,
  readPlanReplyDecision,
} from "@pwragent/shared/plan-review-replies";

/**
 * A folder for one transcript as it streams. Each call resumes from a
 * checkpoint one entry short of the previous call's end, the part a tail
 * replacement or an append leaves in place, so a streamed delta reads only
 * the entries it changed. Any other change folds from the start.
 */
export function createPlanReviewFolder(): (entries: readonly AppServerThreadEntry[]) => PlanReviewFold {
  let previous: readonly AppServerThreadEntry[] | undefined;
  let checkpoint = EMPTY_PLAN_REVIEW_FOLD;
  let checkpointLength = 0;
  let result = EMPTY_PLAN_REVIEW_FOLD;
  // A refolded tail that says what the last call said returns that fold, so
  // streamed work after a proposal does not recompute every plan's state.
  const sameAsResult = (fold: PlanReviewFold): boolean =>
    fold === result
    || (fold.answered === result.answered && fold.fresh === result.fresh
      && (fold.passed === result.passed
        || (fold.passed?.id === result.passed?.id && fold.passed?.older === result.passed?.older)));
  const unchangedThroughCheckpoint = (entries: readonly AppServerThreadEntry[]): boolean => {
    if (!previous || entries.length < checkpointLength) return false;
    // Compares array slots only, so the entries themselves are not read.
    for (let index = commonTranscriptPrefixLength(previous, entries); index < checkpointLength; index += 1) {
      if (previous[index] !== entries[index]) return false;
    }
    return true;
  };
  return (entries) => {
    let fold = EMPTY_PLAN_REVIEW_FOLD;
    let index = 0;
    if (unchangedThroughCheckpoint(entries)) {
      fold = checkpoint;
      index = checkpointLength;
    }
    const settled = Math.max(entries.length - 1, index);
    for (; index < settled; index += 1) fold = foldPlanReviewEntry(fold, entries[index]);
    previous = entries;
    checkpoint = fold;
    checkpointLength = settled;
    for (; index < entries.length; index += 1) fold = foldPlanReviewEntry(fold, entries[index]);
    if (!sameAsResult(fold)) result = fold;
    return result;
  };
}

/** An unsent Request changes note, kept while the plan's row is windowed out. */
export type PlanFeedbackDraft = { editing: boolean; text: string };

/** The transcript's unsent plan notes, by plan id. Viewer-local; never sent anywhere. */
export type PlanFeedbackDrafts = {
  read(planId: string): PlanFeedbackDraft | undefined;
  write(planId: string, draft: PlanFeedbackDraft | undefined): void;
};

/** What a thread view gives its transcript for proposed plans. */
export type TranscriptPlanReviewHandlers = {
  /** Sends the approval reply; true once the composer took it. */
  onApprove?: () => Promise<boolean>;
  /** Sends the revision reply in Plan mode; true once the composer took it. */
  onRequestChanges?: (feedback: string) => Promise<boolean>;
  /** Saves into the working folder of a thread on this machine. */
  onSave?: (markdown: string) => Promise<SavePlanToWorkspaceResponse>;
};
