import type {
  AppServerNotification,
  AppServerThreadGuardianReviewDetail,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  GuardianApprovalReviewAction,
  GuardianApprovalReviewStatus,
  ItemGuardianApprovalReviewCompletedNotification,
  ItemGuardianApprovalReviewStartedNotification,
} from "@pwrdrvr/codex-app-server-protocol/v2";

const REVIEW_LABELS: Record<GuardianApprovalReviewStatus, string> = {
  inProgress: "Reviewing",
  approved: "Approved",
  denied: "Denied",
  timedOut: "Timed out",
  aborted: "Aborted",
};

const REVIEW_DETAIL_STATUS: Record<
  GuardianApprovalReviewStatus,
  AppServerThreadGuardianReviewDetail["status"]
> = {
  inProgress: "in_progress",
  approved: "approved",
  denied: "denied",
  timedOut: "timed_out",
  aborted: "aborted",
};

const APPROVABLE_GUARDIAN_ACTION_TYPES = new Set([
  "command",
  "execve",
  "applyPatch",
  "networkAccess",
  "mcpToolCall",
]);

const SNAKE_ENUM_FIELDS = new Set(["type", "source", "protocol"]);

function toSnakeCase(value: string): string {
  return value.replace(/[A-Z]/g, (character) => `_${character.toLowerCase()}`);
}

function summarizeGuardianAction(action: GuardianApprovalReviewAction | undefined): string {
  if (!action) {
    return "Action";
  }
  switch (action.type) {
    case "command":
      return action.command.trim() || "Shell command";
    case "execve": {
      const argv = Array.isArray(action.argv)
        ? action.argv.filter((entry) => typeof entry === "string" && entry.length > 0)
        : [];
      return argv.length > 0 ? argv.join(" ") : action.program;
    }
    case "writeStdin":
      return `Send input to terminal ${action.processId}`.trim();
    case "applyPatch": {
      const count = Array.isArray(action.files) ? action.files.length : 0;
      if (count === 1 && typeof action.files[0] === "string") {
        return `Apply patch to ${action.files[0]}`;
      }
      return `Apply patch to ${count} files`;
    }
    case "networkAccess":
      return action.target ? `Network access to ${action.target}` : `Network access to ${action.host}`;
    case "mcpToolCall":
      return action.toolTitle?.trim()
        || `${action.connectorName ?? action.server}/${action.toolName}`;
    case "requestPermissions":
      return action.reason?.trim()
        ? `Permission request: ${action.reason.trim()}`
        : "Permission request";
  }
}

function serializeGuardianActionForOverride(
  action: GuardianApprovalReviewAction | undefined,
): Record<string, unknown> | undefined {
  if (!action || !APPROVABLE_GUARDIAN_ACTION_TYPES.has(action.type)) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(action).map(([key, value]) => [
      toSnakeCase(key),
      SNAKE_ENUM_FIELDS.has(key) && typeof value === "string"
        ? toSnakeCase(value)
        : value,
    ]),
  );
}

/**
 * Rebuild Codex's snake_case `GuardianAssessmentEvent` accepted by
 * `thread/approveGuardianDeniedAction` from a completed denied auto-review
 * notification. Returns `undefined` when the review is not denied or the
 * action kind cannot be safely replayed as an operator override.
 */
export function buildGuardianAssessmentEvent(
  params: ItemGuardianApprovalReviewCompletedNotification,
): Record<string, unknown> | undefined {
  if (params.review.status !== "denied" || !params.reviewId.trim()) {
    return undefined;
  }
  const serializedAction = serializeGuardianActionForOverride(params.action);
  if (!serializedAction) {
    return undefined;
  }
  const rationale = params.review.rationale?.trim();
  return {
    id: params.reviewId,
    ...(params.targetItemId ? { target_item_id: params.targetItemId } : {}),
    turn_id: params.turnId ?? "",
    started_at_ms: params.startedAtMs,
    ...(typeof params.completedAtMs === "number"
      ? { completed_at_ms: params.completedAtMs }
      : {}),
    status: "denied",
    ...(params.review.riskLevel ? { risk_level: params.review.riskLevel } : {}),
    ...(params.review.userAuthorization
      ? { user_authorization: params.review.userAuthorization }
      : {}),
    ...(rationale ? { rationale } : {}),
    action: serializedAction,
  };
}

/** Translate Codex's review events into live transcript activity, never approvals. */
export function normalizeAutoReviewNotification(
  method: string,
  value: unknown,
): AppServerNotification | undefined {
  if (method !== "item/autoApprovalReview/started"
    && method !== "item/autoApprovalReview/completed") {
    return undefined;
  }
  const params = value as
    | ItemGuardianApprovalReviewStartedNotification
    | ItemGuardianApprovalReviewCompletedNotification
    | undefined;
  if (!params?.threadId || !params.reviewId || !params.review?.status) {
    return undefined;
  }
  const label = REVIEW_LABELS[params.review.status];
  if (!label) return undefined;
  const completed = method === "item/autoApprovalReview/completed";
  const actionSummary = summarizeGuardianAction(params.action);
  const rationale = params.review.rationale?.trim() || undefined;
  const detail = [
    actionSummary,
    params.review.riskLevel ? `Risk: ${params.review.riskLevel}` : undefined,
    params.review.userAuthorization ? `Authorization: ${params.review.userAuthorization}` : undefined,
    rationale,
  ].filter(Boolean).join("\n\n");
  const approvalEvent = completed
    ? buildGuardianAssessmentEvent(params as ItemGuardianApprovalReviewCompletedNotification)
    : undefined;
  const decisionSource = completed && "decisionSource" in params
    ? params.decisionSource
    : undefined;
  const guardianReview: AppServerThreadGuardianReviewDetail = {
    reviewId: params.reviewId,
    threadId: params.threadId,
    ...(params.turnId ? { turnId: params.turnId } : {}),
    status: REVIEW_DETAIL_STATUS[params.review.status],
    actionSummary,
    ...(params.review.riskLevel ? { riskLevel: params.review.riskLevel } : {}),
    ...(params.review.userAuthorization
      ? { userAuthorization: params.review.userAuthorization }
      : {}),
    ...(rationale ? { rationale } : {}),
    ...(decisionSource ? { decisionSource } : {}),
    ...(approvalEvent ? { approvalEvent } : {}),
  };
  return {
    method: completed ? "item/completed" : "item/started",
    params: {
      threadId: params.threadId,
      turnId: params.turnId,
      item: {
        id: `auto-review-${params.reviewId}`,
        type: "autoApprovalReview",
        text: `Auto review: ${label}`,
        data: {
          detail,
          guardianReview,
          status: params.review.status === "inProgress" ? "in_progress"
            : params.review.status === "approved" ? "completed"
              : params.review.status === "aborted" ? "cancelled" : "failed",
        },
      },
    },
  };
}
