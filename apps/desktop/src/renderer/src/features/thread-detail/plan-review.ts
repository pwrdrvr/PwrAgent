import type {
  AppServerThreadEntry,
  AppServerThreadPlanEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { readPlanReplyDecision } from "@pwragent/shared/plan-review-replies";
import type { SavePlanToWorkspaceResponse } from "../../../../shared/plan-workspace-save";
import { commonTranscriptPrefixLength } from "../../lib/transcript-append";

/**
 * Where the operator stands on a proposed plan.
 * - `pending`: the newest proposal, nothing has answered it, and the thread
 *   is idle, so the card offers Approve and Request changes.
 * - `approved`: the reply after the plan is the approval reply.
 * - `changes-requested`: the reply after the plan asks for a revision.
 * - `none`: a progress checklist, a plan answered some other way, a plan a
 *   newer proposal replaced, or one followed by work. Read-only.
 */
export type PlanReviewState = "pending" | "approved" | "changes-requested" | "none";

// The replies Approve and Request changes send. The owner reads them too.
export {
  PLAN_APPROVAL_TEXT,
  PLAN_REVISION_PREFIX,
  planRevisionText,
  readPlanReplyDecision,
} from "@pwragent/shared/plan-review-replies";

/**
 * A plan the agent proposes for review: Codex's plan item, Claude's
 * ExitPlanMode plan, or an ACP markdown plan. A `turn/plan/updated` checklist
 * reports progress on work already under way and is never reviewed.
 */
export function isPlanProposal(entry: AppServerThreadEntry): entry is AppServerThreadPlanEntry {
  return entry.type === "plan" && Boolean(entry.markdown?.trim());
}

/** Work that shows the agent moved past a plan without an operator reply. */
function isWorkAfterPlan(entry: AppServerThreadEntry): boolean {
  return entry.type === "activity" || entry.type === "review" || isPlanProposal(entry);
}

export type PlanReviewContext = {
  /** A turn is running or starting; a plan never asks for a decision then. */
  threadRunning: boolean;
  /** The agent is waiting on another request; answer that one first. */
  hasPendingRequest: boolean;
  /**
   * A reply this window sent that the transcript does not show yet. It
   * stands in for the transcript's message only until that message arrives.
   */
  localReply?: { planId: string; decision: "approved" | "changes-requested" };
};

type ResolvedPlanState = Exclude<PlanReviewState, "pending">;

/** Plan ids, newest first. Folds share their tails, so a step never copies one. */
type PlanIds = { readonly id: string; readonly older: PlanIds } | undefined;

/** The proposals one user reply answered, newest reply first. */
type AnsweredPlans = {
  readonly plans: PlanIds;
  readonly state: ResolvedPlanState;
  readonly older: AnsweredPlans;
} | undefined;

/**
 * What the transcript so far says about its proposals: the ones each user
 * reply answered; the unanswered ones work has already followed; and the
 * newest proposal when nothing has followed it, the only one that can still
 * ask for a decision. Folding forward lets a live window resume from the
 * part of the transcript a streamed delta left unchanged, and each step costs
 * the same however long the history is.
 */
export type PlanReviewFold = {
  readonly answered: AnsweredPlans;
  readonly passed: PlanIds;
  readonly fresh?: string;
};

export const EMPTY_PLAN_REVIEW_FOLD: PlanReviewFold = { answered: undefined, passed: undefined };

/** Folds one more entry. Returns `fold` itself when the entry changes nothing. */
export function foldPlanReviewEntry(fold: PlanReviewFold, entry: AppServerThreadEntry): PlanReviewFold {
  const passed = fold.fresh === undefined ? fold.passed : { id: fold.fresh, older: fold.passed };
  if (entry.type === "message" && entry.role === "user") {
    if (passed === undefined) return fold;
    const state = readPlanReplyDecision(entry.text) ?? "none";
    return { answered: { plans: passed, state, older: fold.answered }, passed: undefined };
  }
  if (isPlanProposal(entry)) return { answered: fold.answered, passed, fresh: entry.id };
  // Streamed work after work keeps the fold, so nothing downstream recomputes.
  if (fold.fresh === undefined || !isWorkAfterPlan(entry)) return fold;
  return { answered: fold.answered, passed };
}

export function planReviewStatesFromFold(
  fold: PlanReviewFold,
  context: PlanReviewContext,
): Map<string, PlanReviewState> {
  // Newest first, keeping the first state seen: a later fact about an id wins.
  const states = new Map<string, PlanReviewState>();
  const add = (plans: PlanIds, state: PlanReviewState) => {
    for (let plan = plans; plan; plan = plan.older) {
      if (!states.has(plan.id)) states.set(plan.id, state);
    }
  };
  if (fold.fresh !== undefined) {
    states.set(fold.fresh, context.localReply?.planId === fold.fresh
      ? context.localReply.decision
      : context.threadRunning || context.hasPendingRequest ? "none" : "pending");
  }
  add(fold.passed, "none");
  for (let answered = fold.answered; answered; answered = answered.older) add(answered.plans, answered.state);
  return states;
}

/**
 * Each proposal's review state, keyed by entry id. Derived only from the
 * entries and the thread's run state, so a live window and a cold
 * `thread/read` replay of the same transcript agree.
 */
export function derivePlanReviewStates(
  entries: readonly AppServerThreadEntry[],
  context: PlanReviewContext,
): Map<string, PlanReviewState> {
  let fold = EMPTY_PLAN_REVIEW_FOLD;
  for (const entry of entries) fold = foldPlanReviewEntry(fold, entry);
  return planReviewStatesFromFold(fold, context);
}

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
