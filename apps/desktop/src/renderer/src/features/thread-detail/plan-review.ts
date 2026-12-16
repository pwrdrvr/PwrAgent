import type {
  AppServerPendingRequestNotification,
  AppServerThreadEntry,
  AppServerThreadPlanEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { PendingRequestAction } from "@pwragent/shared/pending-request-response";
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

/**
 * The reply Approve sends. The transcript keeps it, so a cold reload reads
 * the same decision a live window drew.
 */
export const PLAN_APPROVAL_TEXT = "Implement the plan.";

/** The first line of the reply Request changes sends, ahead of the notes. */
export const PLAN_REVISION_PREFIX = "Revise the plan before implementing it:";

export function planRevisionText(feedback: string): string {
  return `${PLAN_REVISION_PREFIX}\n\n${feedback.trim()}`;
}

/** The decision a user message records about the plan before it, if any. */
export function readPlanReplyDecision(text: string): "approved" | "changes-requested" | undefined {
  const trimmed = text.trim();
  if (trimmed === PLAN_APPROVAL_TEXT) return "approved";
  if (trimmed.startsWith(PLAN_REVISION_PREFIX)) return "changes-requested";
  return undefined;
}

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

/**
 * What the transcript so far says about its proposals: the ones a user reply
 * has answered, and the ones after the last reply, with whether work has
 * followed each. Folding forward lets a live window resume from the part of
 * the transcript a streamed delta left unchanged instead of reading it all.
 */
export type PlanReviewFold = {
  readonly resolved: ReadonlyMap<string, ResolvedPlanState>;
  readonly open: ReadonlyArray<{ readonly id: string; readonly workAfter: boolean }>;
};

export const EMPTY_PLAN_REVIEW_FOLD: PlanReviewFold = { resolved: new Map(), open: [] };

/** Folds one more entry. Returns `fold` itself when the entry changes nothing. */
export function foldPlanReviewEntry(fold: PlanReviewFold, entry: AppServerThreadEntry): PlanReviewFold {
  if (entry.type === "message" && entry.role === "user") {
    if (fold.open.length === 0) return fold;
    const decision = readPlanReplyDecision(entry.text) ?? "none";
    const resolved = new Map(fold.resolved);
    for (const plan of fold.open) resolved.set(plan.id, decision);
    return { resolved, open: [] };
  }
  const proposal = isPlanProposal(entry);
  if (!proposal && !isWorkAfterPlan(entry)) return fold;
  const open = fold.open.map((plan) => (plan.workAfter ? plan : { id: plan.id, workAfter: true }));
  if (proposal) open.push({ id: entry.id, workAfter: false });
  return { resolved: fold.resolved, open };
}

export function planReviewStatesFromFold(
  fold: PlanReviewFold,
  context: PlanReviewContext,
): Map<string, PlanReviewState> {
  const states = new Map<string, PlanReviewState>(fold.resolved);
  for (const plan of fold.open) {
    states.set(plan.id, plan.workAfter
      ? "none"
      : context.localReply?.planId === plan.id
        ? context.localReply.decision
        : context.threadRunning || context.hasPendingRequest ? "none" : "pending");
  }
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
    return fold;
  };
}

/** Grok's request to leave plan mode, which the plan card answers. */
export const GROK_EXIT_PLAN_MODE_METHOD = "_x.ai/exit_plan_mode";

export type PlanReviewRequest = {
  requestId: string;
  markdown: string;
  /** False when Grok sent no plan and `markdown` is only the card's placeholder. */
  hasPlan: boolean;
};

export function readPlanReviewRequest(
  request: AppServerPendingRequestNotification | undefined,
): PlanReviewRequest | undefined {
  if (!request || request.params.acpMethod !== GROK_EXIT_PLAN_MODE_METHOD) return undefined;
  const markdown = typeof request.params.acpPlanMarkdown === "string"
    ? request.params.acpPlanMarkdown.trim()
    : "";
  return {
    requestId: request.params.requestId,
    markdown: markdown || "Grok has finished planning and is ready to start the work.",
    hasPlan: markdown.length > 0,
  };
}

/** Approve answers Grok's request; Grok leaves plan mode and starts. */
export function planReviewApproveAction(): PendingRequestAction {
  return {
    id: "plan-review:approve",
    label: "Approve",
    decision: "accept",
    style: "primary",
    fallbackText: "1",
    response: { decision: "accept" },
  };
}

/** Request changes declines with the notes; Grok keeps planning. */
export function planReviewRequestChangesAction(feedback: string): PendingRequestAction {
  return {
    id: "plan-review:request-changes",
    label: "Request changes",
    decision: "decline",
    style: "secondary",
    fallbackText: "2",
    response: { decision: "decline", feedback: feedback.trim() },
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
