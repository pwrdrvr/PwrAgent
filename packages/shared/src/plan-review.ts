import type {
  AppServerThreadEntry,
  AppServerThreadPlanEntry,
} from "./contracts/normalized-app-server";
import { readPlanReplyDecision } from "./plan-review-replies";

/**
 * Where the operator stands on a proposed plan. Desktop's plan card and a
 * messaging conversation read it from the same transcript with these rules,
 * so a reply sent from either marks the plan the same way in both.
 * - `pending`: the newest proposal, nothing has answered it, and the thread
 *   is idle, so it offers Approve and Request changes.
 * - `approved`: the reply after the plan is the approval reply.
 * - `changes-requested`: the reply after the plan asks for a revision.
 * - `none`: a progress checklist, a plan answered some other way, a plan a
 *   newer proposal replaced, or one followed by work. Read-only.
 */
export type PlanReviewState = "pending" | "approved" | "changes-requested" | "none";

/**
 * A plan the agent proposes for review: Codex's plan item, Claude's
 * ExitPlanMode plan, an ACP markdown plan, or Grok's plan. A
 * `turn/plan/updated` checklist reports progress on work already under way
 * and is never reviewed.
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
 * The proposal still waiting on the operator once the thread is idle: the
 * newest one, when nothing has followed it. Any tail of the transcript that
 * includes it gives the same answer, because only the entries after a
 * proposal decide whether it is still fresh.
 */
export function pendingPlanProposal(
  entries: readonly AppServerThreadEntry[],
): AppServerThreadPlanEntry | undefined {
  let fold = EMPTY_PLAN_REVIEW_FOLD;
  for (const entry of entries) fold = foldPlanReviewEntry(fold, entry);
  if (fold.fresh === undefined) return undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.id === fold.fresh && isPlanProposal(entry)) return entry;
  }
  return undefined;
}
