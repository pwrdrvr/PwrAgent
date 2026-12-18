/**
 * The replies a proposed plan is answered with. The transcript keeps them, so
 * a cold reload reads the same decision a live window drew, and the owner can
 * tell an approval from any other reply (Grok's exit_plan_mode reads it).
 */

import type { AppServerCollaborationModeRequest } from "./contracts/agent";

/** The collaboration mode a Plan send, and a Request changes reply, asks the backend for. */
export const PLAN_COLLABORATION_MODE = {
  mode: "plan",
  settings: {
    developerInstructions: null,
  },
} as const satisfies AppServerCollaborationModeRequest;

/** Backends whose turns take Plan: Codex's collaboration mode, Claude's plan permission mode. */
export const PLAN_MODE_BACKENDS: ReadonlySet<string> = new Set(["codex", "claude"]);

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
