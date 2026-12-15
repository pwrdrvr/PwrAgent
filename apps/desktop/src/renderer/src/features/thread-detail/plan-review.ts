import type {
  AppServerPendingRequestNotification,
  AppServerThreadEntry,
  AppServerThreadPlanEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { PendingRequestAction } from "@pwragent/shared/pending-request-response";
import type { SavePlanToWorkspaceResponse } from "../../../../shared/plan-workspace-save";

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

/**
 * Each proposal's review state, keyed by entry id. Derived only from the
 * entries and the thread's run state, so a live window and a cold
 * `thread/read` replay of the same transcript agree. One backward pass.
 */
export function derivePlanReviewStates(
  entries: readonly AppServerThreadEntry[],
  context: PlanReviewContext,
): Map<string, PlanReviewState> {
  const states = new Map<string, PlanReviewState>();
  let nextUserText: string | undefined;
  let workAfter = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type === "message" && entry.role === "user") {
      nextUserText = entry.text;
      continue;
    }
    if (isPlanProposal(entry)) {
      states.set(entry.id, reviewStateFor(entry, nextUserText, workAfter, context));
    }
    if (isWorkAfterPlan(entry)) {
      workAfter = true;
    }
  }
  return states;
}

function reviewStateFor(
  entry: AppServerThreadPlanEntry,
  nextUserText: string | undefined,
  workAfter: boolean,
  context: PlanReviewContext,
): PlanReviewState {
  if (nextUserText !== undefined) {
    return readPlanReplyDecision(nextUserText) ?? "none";
  }
  if (workAfter) return "none";
  if (context.localReply?.planId === entry.id) return context.localReply.decision;
  if (context.threadRunning || context.hasPendingRequest) return "none";
  return "pending";
}

/** Grok's request to leave plan mode, which the plan card answers. */
export const GROK_EXIT_PLAN_MODE_METHOD = "_x.ai/exit_plan_mode";

export type PlanReviewRequest = {
  requestId: string;
  markdown: string;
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

/** What a thread view gives its transcript for proposed plans. */
export type TranscriptPlanReviewHandlers = {
  /** Sends the approval reply; true once the composer took it. */
  onApprove?: () => Promise<boolean>;
  /** Sends the revision reply in Plan mode; true once the composer took it. */
  onRequestChanges?: (feedback: string) => Promise<boolean>;
  /** Saves into the working folder of a thread on this machine. */
  onSave?: (markdown: string) => Promise<SavePlanToWorkspaceResponse>;
};
