import type { StartReviewRequest } from "@pwragent/shared/contracts/agent";

export function authenticateClaudeReviewSource(
  backend: StartReviewRequest["backend"],
  runMode: StartReviewRequest["runMode"],
  source: StartReviewRequest["messagingSource"],
  sourceInstanceId: string,
): NonNullable<StartReviewRequest["messagingSource"]> {
  if (backend !== "claude" || runMode !== "claude-code-review"
    || typeof source?.ownerId !== "string" || !source.ownerId
    || typeof source.requestId !== "string" || !source.requestId
    || (source.instanceId !== undefined && source.instanceId !== sourceInstanceId)) {
    throw new Error("The messaging contact's permissions could not be preserved for this review.");
  }
  return { ...source, instanceId: sourceInstanceId };
}
