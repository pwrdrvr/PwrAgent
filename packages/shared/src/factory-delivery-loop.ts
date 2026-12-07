export const FACTORY_DELIVERY_LOOP_STATES = [
  "backlog",
  "todo",
  "in_progress",
  "pending_ci",
  "applying_feedback",
  "ready_for_owner_review",
  "external_review_required",
  "approved",
  "requires_human",
  "done",
  "canceled",
  "duplicate",
] as const;

export type FactoryDeliveryLoopState = (typeof FACTORY_DELIVERY_LOOP_STATES)[number];

export const FACTORY_DELIVERY_LOOP_TERMINAL_STATES: ReadonlySet<FactoryDeliveryLoopState> = new Set([
  "done",
  "canceled",
  "duplicate",
]);

export const FACTORY_DELIVERY_LOOP_COLUMNS = [
  { key: "backlog", label: "Backlog", gate: false },
  { key: "todo", label: "Todo", gate: true },
  { key: "in_progress", label: "In progress", gate: false },
  { key: "in_review", label: "In review", gate: false },
  { key: "requires_human", label: "Requires human", gate: false },
  { key: "done", label: "Done", gate: false },
] as const;

export type FactoryDeliveryLoopColumnKey = (typeof FACTORY_DELIVERY_LOOP_COLUMNS)[number]["key"];

export function mapDeliveryStateToColumn(state: FactoryDeliveryLoopState): FactoryDeliveryLoopColumnKey {
  switch (state) {
    case "backlog":
      return "backlog";
    case "todo":
      return "todo";
    case "in_progress":
      return "in_progress";
    case "pending_ci":
    case "applying_feedback":
    case "ready_for_owner_review":
    case "external_review_required":
    case "approved":
      return "in_review";
    case "requires_human":
      return "requires_human";
    case "done":
    case "canceled":
    case "duplicate":
      return "done";
  }
}

export type FactoryDeliveryLoopMode = "dry_run" | "live";

export type FactoryDeliveryLoopAttemptCategory =
  | "implement"
  | "ci_fix"
  | "review_fix"
  | "merge_queue_fix"
  | "no_ci"
  | "reviewer_boot";

export type FactoryDeliveryLoopFailureClass = "infra" | "functional";

export type FactoryGitHubAuthorAssociation =
  | "OWNER"
  | "MEMBER"
  | "COLLABORATOR"
  | "CONTRIBUTOR"
  | "FIRST_TIME_CONTRIBUTOR"
  | "FIRST_TIMER"
  | "MANNEQUIN"
  | "NONE";

export const TRUSTED_AUTHOR_ASSOCIATIONS: ReadonlySet<FactoryGitHubAuthorAssociation> = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

export interface FactoryDeliveryLoopPerTickCaps {
  implement: number;
  fix: number;
  reviewer: number;
  preflight: number;
  notifications: number;
}

export interface FactoryDeliveryLoopCaps {
  implement: number;
  ciFix: number;
  reviewFix: number;
  mergeQueueFix: number;
  noCiTicks: number;
  totalAttempts: number;
  reviewerBootRetries: number;
  infraFailures: number;
  perTick: FactoryDeliveryLoopPerTickCaps;
}

export const DEFAULT_FACTORY_DELIVERY_LOOP_CAPS: FactoryDeliveryLoopCaps = {
  implement: 5,
  ciFix: 5,
  reviewFix: 5,
  mergeQueueFix: 5,
  noCiTicks: 3,
  totalAttempts: 25,
  reviewerBootRetries: 2,
  infraFailures: 5,
  perTick: {
    implement: 2,
    fix: 3,
    reviewer: 3,
    preflight: 3,
    notifications: 5,
  },
};

export interface FactoryDeliveryLoopConfig {
  projectKey: string;
  enrolled: boolean;
  mode: FactoryDeliveryLoopMode;
  linearTeamKey?: string;
  linearProjectId?: string;
  releaseLabel: string;
  preflightEnabled: boolean;
  ownerLogins: string[];
  requiredChecks: string[];
  ignoredChecks: string[];
  reviewGateEnabled: boolean;
  requireExplicitBranchName: boolean;
  tickIntervalMs: number;
  caps: FactoryDeliveryLoopCaps;
  updatedAt: number;
}

export function defaultFactoryDeliveryLoopConfig(
  projectKey: string,
  options?: {
    linearTeamKey?: string;
    linearProjectId?: string;
    now?: number;
  },
): FactoryDeliveryLoopConfig {
  return {
    projectKey,
    enrolled: false,
    mode: "dry_run",
    ...(options?.linearTeamKey ? { linearTeamKey: options.linearTeamKey } : {}),
    ...(options?.linearProjectId ? { linearProjectId: options.linearProjectId } : {}),
    releaseLabel: "factory",
    preflightEnabled: true,
    ownerLogins: [],
    requiredChecks: [],
    ignoredChecks: [],
    reviewGateEnabled: true,
    requireExplicitBranchName: false,
    tickIntervalMs: 120_000,
    caps: {
      ...DEFAULT_FACTORY_DELIVERY_LOOP_CAPS,
      perTick: { ...DEFAULT_FACTORY_DELIVERY_LOOP_CAPS.perTick },
    },
    updatedAt: options?.now ?? 0,
  };
}

export interface FactoryDeliveryLoopFailureEvent {
  at: number;
  taskId?: string;
  category: FactoryDeliveryLoopAttemptCategory;
  classification: FactoryDeliveryLoopFailureClass;
  reason: string;
  refundedCategory?: FactoryDeliveryLoopAttemptCategory;
  durationMs?: number;
}

export interface FactoryDeliveryLoopIssueAttempts {
  implement: number;
  ciFix: number;
  reviewFix: number;
  mergeQueueFix: number;
  noCiTicks: number;
  reviewerBootRetries: number;
  total: number;
  infra: number;
  refundedTotal: number;
  refundedBy: Partial<Record<FactoryDeliveryLoopAttemptCategory, number>>;
  failureLog: FactoryDeliveryLoopFailureEvent[];
  lastClassifiedTaskId?: string;
  resetCount: number;
}

export function createEmptyDeliveryLoopAttempts(): FactoryDeliveryLoopIssueAttempts {
  return {
    implement: 0,
    ciFix: 0,
    reviewFix: 0,
    mergeQueueFix: 0,
    noCiTicks: 0,
    reviewerBootRetries: 0,
    total: 0,
    infra: 0,
    refundedTotal: 0,
    refundedBy: {},
    failureLog: [],
    resetCount: 0,
  };
}

export interface FactoryDeliveryLoopBlockingIssueRef {
  id: string;
  key: string;
  state: FactoryDeliveryLoopState;
}

export interface FactoryDeliveryLoopCheckRun {
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "neutral" | "cancelled" | "skipped" | "timed_out" | "action_required";
  isRequired?: boolean;
}

export interface FactoryDeliveryLoopReview {
  id: string;
  authorLogin: string;
  authorAssociation: FactoryGitHubAuthorAssociation;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  commitOid?: string;
  body: string;
  submittedAt: number;
  isBot?: boolean;
}

export interface FactoryDeliveryLoopReviewComment {
  id: string;
  authorLogin: string;
  authorAssociation: FactoryGitHubAuthorAssociation;
  isBot?: boolean;
  body: string;
  createdAt: number;
}

export interface FactoryDeliveryLoopReviewThread {
  id: string;
  isResolved: boolean;
  commentCount: number;
  comments: FactoryDeliveryLoopReviewComment[];
}

export interface FactoryDeliveryLoopPullRequest {
  number: number;
  url: string;
  title: string;
  state: "open" | "closed" | "merged";
  headBranch: string;
  headOid: string;
  headCommittedAt?: number;
  mergeableState: "clean" | "dirty" | "conflicting" | "blocked" | "unknown";
  autoMergeArmed: boolean;
  checks: FactoryDeliveryLoopCheckRun[];
  reviews: FactoryDeliveryLoopReview[];
  reviewThreads: FactoryDeliveryLoopReviewThread[];
  externalTeamsPending?: string[];
}

export type FactoryDeliveryLoopTaskRole = "builder" | "fixer" | "reviewer" | "researcher";

export interface FactoryDeliveryLoopLiveTask {
  taskId: string;
  /** Per-turn unique run key (separate from reusable `taskId` thread identity) used to deduplicate failure classification. */
  runId?: string;
  role: FactoryDeliveryLoopTaskRole;
  category: FactoryDeliveryLoopAttemptCategory | "preflight";
  startedAt: number;
  lastUpdatedAt: number;
  status: "running" | "completed" | "failed" | "cancelled" | "superseded";
  hostLabel?: string;
  targetHeadOid?: string;
  failureReason?: string;
  madeProgress?: boolean;
  output?: unknown;
}

export interface FactoryDeliveryLoopAutoMergeDisarm {
  prNumber: number;
  previousHeadOid?: string;
  currentHeadOid: string;
  reason: string;
  disarmedAt: number;
}

export interface FactoryDeliveryLoopQuotedComment {
  authorLogin: string;
  prNumber?: number;
  source: "review" | "review_thread" | "issue_comment";
  createdAt: number;
  quotedBody: string;
  fencedData: string;
}

export type FactoryDeliveryLoopPreflightStatus = "none" | "running" | "posted" | "skipped";

export const FACTORY_DELIVERY_LOOP_ISSUE_SOURCES = [
  "linear",
  "local_todo",
  "local_brief",
  "github",
] as const;

export type FactoryDeliveryLoopIssueSource = (typeof FACTORY_DELIVERY_LOOP_ISSUE_SOURCES)[number];

export interface FactoryDeliveryLoopIssueInput {
  id: string;
  key: string;
  title: string;
  description?: string;
  /** Origin of this work item. Defaults to `"linear"` when omitted. */
  source?: FactoryDeliveryLoopIssueSource;
  /** Underlying local `ThreadTodo` id when `source === "local_todo"`. */
  sourceTodoId?: string;
  /** Optional raising thread reference for local work items. */
  sourceThreadUrl?: string;
  state: FactoryDeliveryLoopState;
  labels: string[];
  branchName?: string;
  releasedAt?: number;
  updatedAt: number;
  blockedBy: FactoryDeliveryLoopBlockingIssueRef[];
  preflightStatus: FactoryDeliveryLoopPreflightStatus;
  pr?: FactoryDeliveryLoopPullRequest;
  /**
   * Thread reference (raw Codex threadId or PwrAgent thread URL) that owns
   * this work item's isolated implementation/fix worktree. Follow-up
   * implement, CI fix, review fix, and merge-queue fix dispatches resume
   * this thread instead of spawning duplicate worktrees.
   */
  owningThreadId?: string;
  /** Isolated worktree directory path bound to `owningThreadId`, when known. */
  owningWorktreePath?: string;
  /** Timestamp when a terminal worktree was safely cleaned up (idempotency guard). */
  worktreeCleanedUpAt?: number;
  liveTask?: FactoryDeliveryLoopLiveTask;
  lastCompletedTask?: FactoryDeliveryLoopLiveTask;
  agentReviewedHeadOid?: string;
  agentReviewVerdict?: "approve" | "request_changes";
  autoMergeDisarmed?: FactoryDeliveryLoopAutoMergeDisarm;
  attempts: FactoryDeliveryLoopIssueAttempts;
  previousStateBeforeEscalation?: FactoryDeliveryLoopState;
  untrustedComments?: FactoryDeliveryLoopQuotedComment[];
  /** Precomputed persisted DAG blocked state (includes transitive parent-child and waits-for gates). */
  dagBlocked?: boolean;
  /** Concise human-readable reason from the persisted DAG fixpoint when `dagBlocked` is true. */
  dagBlockedReason?: string;
  /** Display keys of effective blockers from the persisted DAG fixpoint. */
  dagBlockerKeys?: string[];
  /** Parent work-item ID when linked by a `parent-child` edge in the DAG. */
  parentId?: string;
  /** Parent work-item display key when linked by a `parent-child` edge in the DAG. */
  parentKey?: string;
  /** Active claimant ID when claimed via atomic `ClaimNext`. */
  claimedBy?: string;
}

export type FactoryDeliveryLoopActionKind =
  | "wait"
  | "hold"
  | "cancel_task"
  | "dispatch_preflight"
  | "dispatch_implement"
  | "dispatch_ci_fix"
  | "dispatch_review_fix"
  | "dispatch_merge_queue_fix"
  | "dispatch_review"
  | "transition_state"
  | "arm_auto_merge"
  | "escalate";

export interface FactoryDeliveryLoopCancelTaskIntent {
  taskId: string;
  /** Per-turn classification identity for the cancelled task so future turns on a reused thread remain classifiable. */
  classificationId?: string;
  role: FactoryDeliveryLoopTaskRole;
  category: FactoryDeliveryLoopAttemptCategory | "preflight";
  reason: string;
  /** True when the work item reached a terminal state and its owning worktree should be cleaned up. */
  cleanupWorktree: boolean;
  owningThreadId?: string;
}

export interface FactoryDeliveryLoopPlannedAction {
  issueId: string;
  issueKey: string;
  state: FactoryDeliveryLoopState;
  nextState: FactoryDeliveryLoopState;
  action: FactoryDeliveryLoopActionKind;
  label: string;
  dryRunLabel: string;
  reason: string;
  deferredByTickCap: boolean;
  disarmAutoMerge: boolean;
  autoMergeDisarmed?: FactoryDeliveryLoopAutoMergeDisarm;
  /** Non-empty when a running turn must be interrupted (and optionally its terminal worktree cleaned up). */
  cancelTask?: FactoryDeliveryLoopCancelTaskIntent;
  /** Non-empty when a terminal work item has an idle owning worktree that should be safely archived/cleaned up. */
  cleanupWorktreeThreadId?: string;
  /** Existing owning thread reference to reuse when dispatching a worktree-backed builder/fixer turn. */
  reuseOwningThreadId?: string;
  refundApplied?: {
    category: FactoryDeliveryLoopAttemptCategory;
    reason: string;
  };
  failureClassification?: FactoryDeliveryLoopFailureEvent;
  nextAttempts: FactoryDeliveryLoopIssueAttempts;
  quotedUntrustedComments: FactoryDeliveryLoopQuotedComment[];
  sanitizedPromptBrief?: string;
  blockedByKeys: string[];
  cycleDetected?: string[];
  dispatchCategory?: FactoryDeliveryLoopAttemptCategory | "preflight";
  notifyEscalation?: boolean;
}

export interface FactoryDeliveryLoopTickControls {
  ok: boolean;
  issuesRead: number;
  errors: string[];
}

export interface FactoryDeliveryLoopTickResult {
  dryRun: boolean;
  evaluatedAt: number;
  controls: FactoryDeliveryLoopTickControls;
  actions: FactoryDeliveryLoopPlannedAction[];
  tickBudgetUsed: FactoryDeliveryLoopPerTickCaps;
  cycleGroups: string[][];
}

export interface FactoryDeliveryLoopSnapshot {
  projectKey: string;
  linearConnected: boolean;
  liveExecutionAvailable: boolean;
  config: FactoryDeliveryLoopConfig;
  issues: FactoryDeliveryLoopIssueInput[];
  lastTick?: FactoryDeliveryLoopTickResult;
  /** Ordered node IDs currently on the persisted work-item DAG ready front. */
  readyFrontIds?: string[];
}

export type FactoryDeliveryLoopCommand =
  | {
    action: "snapshot";
    projectKey: string;
    linearTeamKey?: string;
  }
  | {
    action: "enroll";
    projectKey: string;
    linearTeamKey?: string;
    linearProjectId?: string;
  }
  | {
    action: "set_enrolled";
    projectKey: string;
    enrolled: boolean;
  }
  | {
    action: "set_mode";
    projectKey: string;
    mode: FactoryDeliveryLoopMode;
  }
  | {
    action: "set_preflight";
    projectKey: string;
    enabled: boolean;
  }
  | {
    action: "update_caps";
    projectKey: string;
    caps: Partial<Omit<FactoryDeliveryLoopCaps, "perTick">> & {
      perTick?: Partial<FactoryDeliveryLoopPerTickCaps>;
    };
  }
  | {
    action: "add_owner_login";
    projectKey: string;
    login: string;
  }
  | {
    action: "remove_owner_login";
    projectKey: string;
    login: string;
  }
  | {
    action: "evaluate_tick";
    projectKey: string;
    issues?: FactoryDeliveryLoopIssueInput[];
    dryRunOverride?: boolean;
  }
  | {
    action: "upsert_local_item";
    projectKey: string;
    item: FactoryDeliveryLoopLocalItemInput;
  }
  | {
    action: "transition_local_item";
    projectKey: string;
    issueId: string;
    nextState: FactoryDeliveryLoopState;
    blockedBy?: FactoryDeliveryLoopBlockingIssueRef[];
  };

export interface FactoryDeliveryLoopLocalItemInput {
  id: string;
  key?: string;
  title: string;
  description?: string;
  source?: "local_todo" | "local_brief";
  sourceTodoId?: string;
  sourceThreadUrl?: string;
  state?: FactoryDeliveryLoopState;
  labels?: string[];
  branchName?: string;
  blockedBy?: FactoryDeliveryLoopBlockingIssueRef[];
  preflightStatus?: FactoryDeliveryLoopPreflightStatus;
}

/* -------------------------------------------------------------------------- */
/* Schema-validated station handoffs (outputSchema)                           */
/* -------------------------------------------------------------------------- */

export const FACTORY_DELIVERY_STATIONS = [
  "classify",
  "plan",
  "implement",
  "review",
  "ci-fix",
] as const;

export type FactoryDeliveryStationName = (typeof FACTORY_DELIVERY_STATIONS)[number];

export interface FactoryClassifyStationOutput {
  actionable: boolean;
  type: "bug" | "feature" | "chore" | "docs";
  priority: "low" | "medium" | "high";
  size: "s" | "m" | "l";
  reason?: string;
}

export interface FactoryPlanStationOutput {
  acceptanceCriteria: string[];
  steps: string[];
  risks?: string[];
}

export interface FactoryImplementStationOutput {
  prNumber: number;
  branch: string;
  headSha: string;
  prUrl?: string;
  checks?: string;
}

export interface FactoryReviewStationCriterion {
  criterion: string;
  pass: boolean;
  evidence?: string;
}

export interface FactoryReviewStationOutput {
  verdict: "approve" | "request_changes";
  headSha: string;
  summary: string;
  criteria?: FactoryReviewStationCriterion[];
  findings?: string[];
}

export interface FactoryCiFixStationOutput {
  action: "pushed" | "handed_off" | "stale";
  attempt?: number;
  headSha?: string;
  cause?: string;
}

export interface FactoryDeliveryStationOutputMap {
  classify: FactoryClassifyStationOutput;
  plan: FactoryPlanStationOutput;
  implement: FactoryImplementStationOutput;
  review: FactoryReviewStationOutput;
  "ci-fix": FactoryCiFixStationOutput;
}

export const FACTORY_DELIVERY_STATION_OUTPUT_SCHEMAS: Record<
  FactoryDeliveryStationName,
  Readonly<Record<string, unknown>>
> = {
  classify: {
    type: "object",
    additionalProperties: false,
    required: ["actionable", "type", "priority", "size"],
    properties: {
      actionable: { type: "boolean" },
      type: { type: "string", enum: ["bug", "feature", "chore", "docs"] },
      priority: { type: "string", enum: ["low", "medium", "high"] },
      size: { type: "string", enum: ["s", "m", "l"] },
      reason: { type: "string" },
    },
  },
  plan: {
    type: "object",
    additionalProperties: false,
    required: ["acceptanceCriteria", "steps"],
    properties: {
      acceptanceCriteria: { type: "array", minItems: 1, items: { type: "string" } },
      steps: { type: "array", minItems: 1, items: { type: "string" } },
      risks: { type: "array", items: { type: "string" } },
    },
  },
  implement: {
    type: "object",
    additionalProperties: false,
    required: ["prNumber", "branch", "headSha"],
    properties: {
      prNumber: { type: "integer", minimum: 1 },
      branch: { type: "string", minLength: 1 },
      headSha: { type: "string", pattern: "^[0-9a-fA-F]{7,40}$" },
      prUrl: { type: "string" },
      checks: { type: "string" },
    },
  },
  review: {
    type: "object",
    additionalProperties: false,
    required: ["verdict", "headSha", "summary"],
    properties: {
      verdict: { type: "string", enum: ["approve", "request_changes"] },
      headSha: { type: "string", pattern: "^[0-9a-fA-F]{7,40}$" },
      summary: { type: "string", minLength: 1 },
      criteria: {
        type: "array",
        items: {
          type: "object",
          required: ["criterion", "pass"],
          properties: {
            criterion: { type: "string" },
            pass: { type: "boolean" },
            evidence: { type: "string" },
          },
        },
      },
      findings: { type: "array", items: { type: "string" } },
    },
  },
  "ci-fix": {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["pushed", "handed_off", "stale"] },
      attempt: { type: "integer", minimum: 1 },
      headSha: { type: "string", pattern: "^[0-9a-fA-F]{7,40}$" },
      cause: { type: "string" },
    },
  },
};

const HEX_SHA_RE = /^[0-9a-fA-F]{7,40}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown, minItems = 0): value is string[] {
  return Array.isArray(value)
    && value.length >= minItems
    && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

export type FactoryStationValidationResult<K extends FactoryDeliveryStationName> =
  | { ok: true; value: FactoryDeliveryStationOutputMap[K] }
  | { ok: false; errors: string[] };

export function validateDeliveryStationOutput<K extends FactoryDeliveryStationName>(
  station: K,
  raw: unknown,
): FactoryStationValidationResult<K> {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: [`Station '${station}' output must be a JSON object.`] };
  }
  const errors: string[] = [];
  if (station === "classify") {
    if (typeof raw.actionable !== "boolean") errors.push("classify.actionable must be a boolean.");
    if (raw.type !== "bug" && raw.type !== "feature" && raw.type !== "chore" && raw.type !== "docs") {
      errors.push("classify.type must be one of bug, feature, chore, docs.");
    }
    if (raw.priority !== "low" && raw.priority !== "medium" && raw.priority !== "high") {
      errors.push("classify.priority must be one of low, medium, high.");
    }
    if (raw.size !== "s" && raw.size !== "m" && raw.size !== "l") {
      errors.push("classify.size must be one of s, m, l.");
    }
    if (raw.reason !== undefined && typeof raw.reason !== "string") {
      errors.push("classify.reason must be a string when provided.");
    }
    if (errors.length > 0) return { ok: false, errors };
    const value: FactoryClassifyStationOutput = {
      actionable: raw.actionable as boolean,
      type: raw.type as FactoryClassifyStationOutput["type"],
      priority: raw.priority as FactoryClassifyStationOutput["priority"],
      size: raw.size as FactoryClassifyStationOutput["size"],
      ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    };
    return { ok: true, value: value as FactoryDeliveryStationOutputMap[K] };
  }

  if (station === "plan") {
    if (!isStringArray(raw.acceptanceCriteria, 1)) {
      errors.push("plan.acceptanceCriteria must be a non-empty array of strings.");
    }
    if (!isStringArray(raw.steps, 1)) {
      errors.push("plan.steps must be a non-empty array of strings.");
    }
    if (raw.risks !== undefined && !isStringArray(raw.risks, 0)) {
      errors.push("plan.risks must be an array of strings when provided.");
    }
    if (errors.length > 0) return { ok: false, errors };
    const value: FactoryPlanStationOutput = {
      acceptanceCriteria: [...(raw.acceptanceCriteria as string[])],
      steps: [...(raw.steps as string[])],
      ...(raw.risks !== undefined ? { risks: [...(raw.risks as string[])] } : {}),
    };
    return { ok: true, value: value as FactoryDeliveryStationOutputMap[K] };
  }

  if (station === "implement") {
    if (typeof raw.prNumber !== "number" || !Number.isSafeInteger(raw.prNumber) || raw.prNumber < 1) {
      errors.push("implement.prNumber must be a positive integer.");
    }
    if (!isNonEmptyString(raw.branch)) {
      errors.push("implement.branch must be a non-empty string.");
    }
    if (typeof raw.headSha !== "string" || !HEX_SHA_RE.test(raw.headSha.trim())) {
      errors.push("implement.headSha must be a 7-40 hex character commit SHA.");
    }
    if (raw.prUrl !== undefined && typeof raw.prUrl !== "string") {
      errors.push("implement.prUrl must be a string when provided.");
    }
    if (raw.checks !== undefined && typeof raw.checks !== "string") {
      errors.push("implement.checks must be a string when provided.");
    }
    if (errors.length > 0) return { ok: false, errors };
    const value: FactoryImplementStationOutput = {
      prNumber: raw.prNumber as number,
      branch: (raw.branch as string).trim(),
      headSha: (raw.headSha as string).trim().toLowerCase(),
      ...(typeof raw.prUrl === "string" ? { prUrl: raw.prUrl.trim() } : {}),
      ...(typeof raw.checks === "string" ? { checks: raw.checks } : {}),
    };
    return { ok: true, value: value as FactoryDeliveryStationOutputMap[K] };
  }

  if (station === "review") {
    if (raw.verdict !== "approve" && raw.verdict !== "request_changes") {
      errors.push("review.verdict must be approve or request_changes.");
    }
    if (typeof raw.headSha !== "string" || !HEX_SHA_RE.test(raw.headSha.trim())) {
      errors.push("review.headSha must be a 7-40 hex character commit SHA.");
    }
    if (!isNonEmptyString(raw.summary)) {
      errors.push("review.summary must be a non-empty string.");
    }
    let criteria: FactoryReviewStationCriterion[] | undefined;
    if (raw.criteria !== undefined) {
      if (!Array.isArray(raw.criteria)) {
        errors.push("review.criteria must be an array when provided.");
      } else {
        criteria = [];
        for (const item of raw.criteria) {
          if (!isPlainRecord(item) || !isNonEmptyString(item.criterion) || typeof item.pass !== "boolean") {
            errors.push("Each review.criteria item must include criterion (string) and pass (boolean).");
            break;
          }
          criteria.push({
            criterion: item.criterion.trim(),
            pass: item.pass,
            ...(typeof item.evidence === "string" ? { evidence: item.evidence } : {}),
          });
        }
      }
    }
    if (raw.findings !== undefined && !isStringArray(raw.findings, 0)) {
      errors.push("review.findings must be an array of strings when provided.");
    }
    if (errors.length > 0) return { ok: false, errors };
    const value: FactoryReviewStationOutput = {
      verdict: raw.verdict as FactoryReviewStationOutput["verdict"],
      headSha: (raw.headSha as string).trim().toLowerCase(),
      summary: (raw.summary as string).trim(),
      ...(criteria ? { criteria } : {}),
      ...(raw.findings !== undefined ? { findings: [...(raw.findings as string[])] } : {}),
    };
    return { ok: true, value: value as FactoryDeliveryStationOutputMap[K] };
  }

  // "ci-fix"
  if (raw.action !== "pushed" && raw.action !== "handed_off" && raw.action !== "stale") {
    errors.push("ci-fix.action must be pushed, handed_off, or stale.");
  }
  if (raw.attempt !== undefined && (typeof raw.attempt !== "number" || !Number.isSafeInteger(raw.attempt) || raw.attempt < 1)) {
    errors.push("ci-fix.attempt must be a positive integer when provided.");
  }
  if (raw.headSha !== undefined && (typeof raw.headSha !== "string" || !HEX_SHA_RE.test(raw.headSha.trim()))) {
    errors.push("ci-fix.headSha must be a 7-40 hex character commit SHA when provided.");
  }
  if (raw.cause !== undefined && typeof raw.cause !== "string") {
    errors.push("ci-fix.cause must be a string when provided.");
  }
  if (errors.length > 0) return { ok: false, errors };
  const value: FactoryCiFixStationOutput = {
    action: raw.action as FactoryCiFixStationOutput["action"],
    ...(typeof raw.attempt === "number" ? { attempt: raw.attempt } : {}),
    ...(typeof raw.headSha === "string" ? { headSha: raw.headSha.trim().toLowerCase() } : {}),
    ...(typeof raw.cause === "string" ? { cause: raw.cause } : {}),
  };
  return { ok: true, value: value as FactoryDeliveryStationOutputMap[K] };
}
