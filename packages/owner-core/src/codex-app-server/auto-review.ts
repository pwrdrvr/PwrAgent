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

function summarizeWireGuardianAction(action: unknown): string {
  if (!action || typeof action !== "object" || Array.isArray(action)) {
    return "Action";
  }
  const record = action as Record<string, unknown>;
  const kind = typeof record.type === "string" ? record.type : "";
  switch (kind) {
    case "command":
      return typeof record.command === "string" && record.command.trim()
        ? record.command.trim()
        : "Shell command";
    case "execve": {
      const argv = Array.isArray(record.argv)
        ? record.argv.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
        : [];
      if (argv.length > 0) return argv.join(" ");
      return typeof record.program === "string" && record.program.trim()
        ? record.program.trim()
        : "Program";
    }
    case "apply_patch": {
      const files = Array.isArray(record.files)
        ? record.files.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
        : [];
      return files.length === 1 ? `Apply patch to ${files[0]}` : `Apply patch to ${files.length} files`;
    }
    case "network_access": {
      const target = typeof record.target === "string" && record.target.trim()
        ? record.target.trim()
        : typeof record.host === "string" && record.host.trim()
          ? record.host.trim()
          : undefined;
      return target ? `Network access to ${target}` : "Network access";
    }
    case "mcp_tool_call": {
      if (typeof record.tool_title === "string" && record.tool_title.trim()) {
        return record.tool_title.trim();
      }
      const server = typeof record.connector_name === "string" && record.connector_name.trim()
        ? record.connector_name.trim()
        : typeof record.server === "string" && record.server.trim()
          ? record.server.trim()
          : "mcp";
      const toolName = typeof record.tool_name === "string" && record.tool_name.trim()
        ? record.tool_name.trim()
        : "tool";
      return `${server}/${toolName}`;
    }
    default:
      return "Action";
  }
}

/**
 * Emit a normalized `autoApprovalReview` completion after an operator approves
 * a Guardian-denied action via `thread/approveGuardianDeniedAction`, so local
 * windows, federated viewers, and messaging surfaces reconcile immediately.
 */
export function buildGuardianOverrideApprovedNotification(params: {
  threadId: string;
  event: Record<string, unknown>;
}): AppServerNotification | undefined {
  const reviewId = typeof params.event.id === "string" ? params.event.id.trim() : "";
  if (!reviewId || !params.threadId.trim()) {
    return undefined;
  }
  const turnId = typeof params.event.turn_id === "string" && params.event.turn_id.trim()
    ? params.event.turn_id.trim()
    : undefined;
  const riskLevel = typeof params.event.risk_level === "string" && params.event.risk_level.trim()
    ? params.event.risk_level.trim()
    : undefined;
  const userAuthorization = typeof params.event.user_authorization === "string"
    && params.event.user_authorization.trim()
    ? params.event.user_authorization.trim()
    : undefined;
  const rationale = typeof params.event.rationale === "string" && params.event.rationale.trim()
    ? params.event.rationale.trim()
    : undefined;
  const actionSummary = summarizeWireGuardianAction(params.event.action);
  const detail = [
    actionSummary,
    riskLevel ? `Risk: ${riskLevel}` : undefined,
    userAuthorization ? `Authorization: ${userAuthorization}` : undefined,
    rationale,
  ].filter(Boolean).join("\n\n");
  const guardianReview: AppServerThreadGuardianReviewDetail = {
    reviewId,
    threadId: params.threadId,
    ...(turnId ? { turnId } : {}),
    status: "approved",
    actionSummary,
    ...(riskLevel ? { riskLevel } : {}),
    ...(userAuthorization ? { userAuthorization } : {}),
    ...(rationale ? { rationale } : {}),
    decisionSource: "user",
  };
  return {
    method: "item/completed",
    params: {
      threadId: params.threadId,
      ...(turnId ? { turnId } : {}),
      item: {
        id: `auto-review-${reviewId}`,
        type: "autoApprovalReview",
        text: "Auto review: Approved",
        data: {
          detail,
          guardianReview,
          status: "completed",
        },
      },
    },
  };
}
