/**
 * The replies a proposed plan is answered with. The transcript keeps them, so
 * a cold reload reads the same decision a live window drew, and the owner can
 * tell an approval from any other reply (Grok's exit_plan_mode reads it).
 */

/** The reply Approve sends. */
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
