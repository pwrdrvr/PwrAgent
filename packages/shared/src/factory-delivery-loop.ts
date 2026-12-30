import type {
  FactoryDeliveryLoopStageWipCaps,
  FactoryDeliveryLoopWipStage,
  FactoryExecutionLease,
  FactoryExecutionTarget,
  FactoryItemPlacementOverride,
  FactoryLeaseReclaimEntry,
  FactoryLeaseReclaimResult,
  FactoryPlacementBlockReason,
  FactoryPlacementExplanation,
  FactoryPlacementHolder,
  FactoryPlacementHostSummary,
  FactoryPlacementPolicy,
} from "./factory-placement";

export {
  DEFAULT_FACTORY_STAGE_WIP_CAPS,
  FACTORY_EXECUTION_TARGET_ISOLATION_RANK,
  FACTORY_EXECUTION_TARGETS,
  FACTORY_PEER_REACH_STATES,
  FACTORY_PLACEMENT_BLOCK_REASONS,
  FACTORY_WIP_STAGES,
  isFactoryExecutionTarget,
  isFactoryPlacementBlockReason,
  MAX_FACTORY_STAGE_WIP_CAP,
  type FactoryDeliveryLoopStageWipCaps,
  type FactoryDeliveryLoopWipStage,
  type FactoryExecutionLease,
  type FactoryExecutionTarget,
  type FactoryHostResources,
  type FactoryItemPlacementOverride,
  type FactoryLeaseReclaimDisposition,
  type FactoryLeaseReclaimEntry,
  type FactoryLeaseReclaimResult,
  type FactoryPeerReachState,
  type FactoryPlacementBlockReason,
  type FactoryPlacementExplanation,
  type FactoryPlacementHolder,
  type FactoryPlacementHostSummary,
  type FactoryPlacementPolicy,
} from "./factory-placement";

export const FACTORY_DELIVERY_LOOP_STATES = [
  "backlog",
  "todo",
  "in_progress",
  "pending_ci",
  "applying_feedback",
  "ready_for_owner_review",
  "external_review_required",
  "approved",
  "input_required",
  "deferred",
  "waiting_on_subtasks",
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

export const FACTORY_DELIVERY_LOOP_PAUSED_STATES: ReadonlySet<FactoryDeliveryLoopState> = new Set([
  "input_required",
  "deferred",
  "waiting_on_subtasks",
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
    case "deferred":
      return "backlog";
    case "todo":
    case "waiting_on_subtasks":
      return "todo";
    case "in_progress":
      return "in_progress";
    case "pending_ci":
    case "applying_feedback":
    case "ready_for_owner_review":
    case "external_review_required":
    case "approved":
      return "in_review";
    case "input_required":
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

export const FACTORY_DELIVERY_LOOP_DISPOSITIONS = [
  "pr_opened",
  "no_change_needed",
  "duplicate",
  "blocked_needs_input",
  "deferred",
  "split_into_subtasks",
  "escalated",
] as const;

export type FactoryDeliveryLoopDispositionKind = (typeof FACTORY_DELIVERY_LOOP_DISPOSITIONS)[number];

export interface FactoryDeliveryLoopSubtaskProposal {
  key?: string;
  title: string;
  description?: string;
  dependsOn?: string[];
  /** Materialized tracker/local issue ID once created by owner code. */
  createdIssueId?: string;
}

export interface FactoryDeliveryLoopRunDisposition {
  disposition: FactoryDeliveryLoopDispositionKind;
  summary: string;
  /** Supporting verification evidence (required for `no_change_needed`). */
  evidence?: string;
  /** Canonical issue key/ID or PR ref (required for `duplicate`). */
  duplicateOf?: string;
  /** Explicit operator question or missing prerequisite (required for `blocked_needs_input`). */
  question?: string;
  /** Resume condition or park reason (required for `deferred`). */
  resumeCondition?: string;
  /** Structured child subtask proposals (required for `split_into_subtasks`). */
  subtasks?: FactoryDeliveryLoopSubtaskProposal[];
  /** Explicit failure class (`infra` vs `functional`, required for `escalated`). */
  failureClass?: FactoryDeliveryLoopFailureClass;
  /** Optional PR metadata when `disposition === "pr_opened"`. */
  prNumber?: number;
  prUrl?: string;
  branch?: string;
  headSha?: string;
  /** Unique task/turn classification ID that produced this disposition (idempotency guard). */
  taskClassificationId?: string;
  /** Timestamp when owner code validated and recorded this disposition. */
  recordedAt?: number;
  /** Issue updatedAt watermark when a blocking/paused disposition was recorded. */
  issueUpdatedAtWhenRecorded?: number;
  /** Deterministic content fingerprint of title+description when recorded, so tracker edits unblock `input_required` without self-triggering on comments/status writes. */
  issueContentFingerprint?: string;
}

export const FACTORY_DELIVERY_LOOP_INTAKE_TRIAGE_OUTCOMES = [
  "agent_ready",
  "answer_only",
  "duplicate",
  "spec_needed",
  "needs_human",
] as const;

export type FactoryDeliveryLoopIntakeTriageOutcome = (typeof FACTORY_DELIVERY_LOOP_INTAKE_TRIAGE_OUTCOMES)[number];

export interface FactoryDeliveryLoopIntakeTriageRecord {
  outcome: FactoryDeliveryLoopIntakeTriageOutcome;
  route: "agent-ready" | "needs-human" | "unclear" | "duplicate";
  kind: "question" | "bug" | "feature" | "chore";
  sensitive: "none" | "auth" | "permissions" | "payments" | "pii" | "migration" | "infra" | "secrets";
  specNeeded: number;
  answerOnly?: number;
  duplicateOf?: string;
  overriddenBySensitive: boolean;
  labelApplied?: string;
  reason: string;
  triagedAt: number;
  /** Deterministic content fingerprint of title+description at triage time (prevents re-triage on idle ticks). */
  contentFingerprint?: string;
}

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
  /** Optional per-stage concurrency caps & reserved review slots (Symphony max_concurrent_agents_by_state). */
  stageWip?: FactoryDeliveryLoopStageWipCaps;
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

export const FACTORY_TRACKER_KINDS = [
  "local",
  "github",
  "linear",
  "atlassian",
] as const;

export type FactoryTrackerKind = (typeof FACTORY_TRACKER_KINDS)[number];

export interface FactoryDeliveryLoopTrackerAvailability {
  local: boolean;
  github: boolean;
  linear: boolean;
  /** True only when an enabled Atlassian Rovo MCP connection exists on this machine. */
  atlassian: boolean;
}

/**
 * Which trackers are connected for a project, for every tracker kind. Surfaces
 * show a tracker's card, scope controls and metadata reads only when this is
 * true; an unconnected tracker gets at most a pointer to Settings.
 */
export function resolveFactoryTrackerAvailability(
  snapshot: Pick<FactoryDeliveryLoopSnapshot, "availableTrackers" | "githubConnected" | "linearConnected" | "atlassianConnected">,
): Record<FactoryTrackerKind, boolean> {
  const reported: Partial<Record<FactoryTrackerKind, boolean>> = snapshot.availableTrackers ?? {};
  const legacy: Partial<Record<FactoryTrackerKind, boolean>> = {
    local: true,
    github: snapshot.githubConnected ?? false,
    linear: snapshot.linearConnected,
    atlassian: snapshot.atlassianConnected ?? false,
  };
  return Object.fromEntries(
    FACTORY_TRACKER_KINDS.map((kind) => [kind, reported[kind] ?? legacy[kind] ?? false]),
  ) as Record<FactoryTrackerKind, boolean>;
}

/**
 * Where an effective intake setting came from: this profile (Delivery loop
 * state or `config.toml`), the repository's `.pwragent/FACTORY.md`, or the
 * built-in default.
 */
export type FactoryDeliveryLoopConfigSource = "profile" | "repo" | "default";

export interface FactoryDeliveryLoopConfigSources {
  worktreePoolSize?: FactoryDeliveryLoopConfigSource;
  trackers: FactoryDeliveryLoopConfigSource;
  redMain: FactoryDeliveryLoopConfigSource;
  linearScope?: FactoryDeliveryLoopConfigSource;
  linearScopeOverridesPolicy?: boolean;
  atlassianScope?: FactoryDeliveryLoopConfigSource;
  atlassianScopeOverridesPolicy?: boolean;
  /**
   * Present when the Delivery loop's stored profile choice overrides a value
   * the repository's `.pwragent/FACTORY.md` declares. `set_trackers` with
   * `null` for that setting clears the override, and the repo value applies.
   */
  overridesRepo?: {
    trackers: boolean;
    redMain: boolean;
  };
}

export const MAX_FACTORY_WORKTREE_POOL_SIZE = 8;
export const FACTORY_WORKTREE_SNAPSHOT_REF_PREFIX = "refs/pwragent/snapshots/factory-";

export function isFactoryWorktreePoolSize(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_FACTORY_WORKTREE_POOL_SIZE;
}

export type FactoryWorktreePoolSlotState = "idle" | "leased" | "dirty_quarantined" | "resetting";

export interface FactoryWorktreePoolSnapshot {
  slots: Array<{ state: FactoryWorktreePoolSlotState; bytes?: number; path: string }>;
  /** A saved capacity change whose checkout cleanup could not finish. */
  cleanupWarning?: string;
}

export interface FactoryDeliveryLoopConfig {
  projectKey: string;
  /** Completion receipt from the last successful guided workflow and intake save. */
  workflowSavedAt?: number;
  authoritySaved?: boolean;
  worktreePoolSize?: number;
  enrolled: boolean;
  mode: FactoryDeliveryLoopMode;
  /** A stored null explicitly clears the policy default for this field. */
  linearTeamKey?: string | null;
  /** Project name, identifier, UUID, or null for a team-wide override. */
  linearProjectId?: string | null;
  /**
   * Atlassian cloud site (`example.atlassian.net`) or cloud ID. A stored null
   * explicitly clears the repository default.
   */
  atlassianSite?: string | null;
  /** Jira project key (`PROJ`). A stored null explicitly clears the repository default. */
  atlassianProjectKey?: string | null;
  /** Extra JQL ANDed onto the project scope. A stored null clears the repository default. */
  atlassianJql?: string | null;
  /** Profile-local opt-in tracker sources. When omitted, all available trackers are active. */
  enabledTrackers?: FactoryTrackerKind[];
  /** When true, failed default-branch GitHub Actions runs enter unified GitHub intake. */
  redMainEnabled?: boolean;
  releaseLabel: string;
  preflightEnabled: boolean;
  /** When true, runs Jev/System One intake triage before spinning up a builder worktree. */
  intakeTriageEnabled?: boolean;
  /** Threshold above which Jev `spec_needed` routes to `input_required` instead of building. Defaults to 0.7. */
  specNeededThreshold?: number;
  ownerLogins: string[];
  requiredChecks: string[];
  ignoredChecks: string[];
  reviewGateEnabled: boolean;
  requireExplicitBranchName: boolean;
  tickIntervalMs: number;
  caps: FactoryDeliveryLoopCaps;
  /** Optional project-level Federation placement & Contained Outpost isolation policy. */
  placement?: FactoryPlacementPolicy;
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
  /** Tracker identifiers explicitly linked by the PR or its closing-issue relationships. */
  issueReferences?: string[];
  repositoryKey?: string;
  headCommittedAt?: number;
  mergeableState: "clean" | "dirty" | "conflicting" | "blocked" | "unknown";
  autoMergeArmed: boolean;
  checks: FactoryDeliveryLoopCheckRun[];
  reviews: FactoryDeliveryLoopReview[];
  reviewThreads: FactoryDeliveryLoopReviewThread[];
  externalTeamsPending?: string[];
  /** GitHub login of the PR author, when known. */
  authorLogin?: string;
  /** GitHub author association of the PR author, used for untrusted 3rd-party PR isolation. */
  authorAssociation?: FactoryGitHubAuthorAssociation;
  /** True when the PR head comes from an external fork repository. */
  isCrossRepository?: boolean;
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
  /** Federation instanceId executing this task (local or remote peer/Outpost). */
  hostInstanceId?: string;
  /** Physical machineId executing this task. */
  machineId?: string;
  /** Owner project key (`directory:...`) on the executing host. */
  ownerProjectKey?: string;
  /** True when executing inside a verified Contained Outpost. */
  isContainedOutpost?: boolean;
  /** Active lease CAS generation bound to this live task. */
  leaseGeneration?: number;
  /** Active lease expiration timestamp bound to this live task. */
  leaseExpiresAt?: number;
  targetHeadOid?: string;
  failureReason?: string;
  madeProgress?: boolean;
  output?: unknown;
  /** Assistant message ID observed at completion (guards reused threads from re-reading prior-turn replies). */
  assistantMessageId?: string;
  /** Prior-turn assistant message ID on a reused thread so stale transcripts cannot impersonate the current turn. */
  previousAssistantMessageId?: string;
  /** Owner-validated structured finished-run disposition, when present. */
  disposition?: FactoryDeliveryLoopRunDisposition;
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
  "atlassian",
] as const;

export type FactoryDeliveryLoopIssueSource = (typeof FACTORY_DELIVERY_LOOP_ISSUE_SOURCES)[number];

export interface FactoryDeliveryLoopRedMainMetadata {
  repository: string;
  workflowName: string;
  runId: string;
  branch?: string;
  headSha?: string;
  url?: string;
}

export interface FactoryDeliveryLoopIssueInput {
  id: string;
  key: string;
  title: string;
  description?: string;
  /** Origin of this work item. Defaults to `"linear"` when omitted. */
  source?: FactoryDeliveryLoopIssueSource;
  /** Work-item kind (standard issue, local to-do, local brief, or red-main CI failure). */
  kind?: "issue" | "todo" | "brief" | "red_main";
  /** Optional external tracker or CI run URL for opening in Linear, Jira, or GitHub. */
  externalUrl?: string;
  /** Optional GitHub Actions red-main metadata when `kind === "red_main"`. */
  redMain?: FactoryDeliveryLoopRedMainMetadata;
  /** Underlying local `ThreadTodo` id when `source === "local_todo"`. */
  sourceTodoId?: string;
  /** Optional raising thread reference for local work items. */
  sourceThreadUrl?: string;
  state: FactoryDeliveryLoopState;
  /**
   * Jira only: the Jira status `state` was last reconciled with, normally
   * the one Factory moved the issue to. A finer local state survives a sync
   * only while Jira still shows this status; any other status means someone
   * moved the issue, and Jira wins.
   */
  jiraStatusName?: string;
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
  /** The operator handed off an existing workspace. Factory must never replace or clean it up. */
  adoptedThread?: true;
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
  /** Latest owner-validated finished-run disposition recorded durably on this work item. */
  lastDisposition?: FactoryDeliveryLoopRunDisposition;
  /** Latest owner-validated Jev/System One intake triage decision recorded on this work item. */
  intakeTriage?: FactoryDeliveryLoopIntakeTriageRecord;
  /** Timestamp of latest operator reply that should unblock an `input_required` work item. */
  operatorReplyAt?: number;
  /** Optional concise operator reply note captured when unblocking `input_required`. */
  operatorReplyText?: string;
  /** Optional external tracker issue/PR author login for 3rd-party isolation detection. */
  authorLogin?: string;
  /** Optional GitHub author association on the issue/PR. */
  authorAssociation?: FactoryGitHubAuthorAssociation;
  /** Explicit flag indicating an untrusted 3rd-party external contributor. */
  isExternalContributor?: boolean;
  /** Optional per-item execution target override (e.g. "run this item in an outpost"). */
  placementOverride?: FactoryItemPlacementOverride;
  /** Active durable execution lease when claimed by a local or federated worker. */
  executionLease?: FactoryExecutionLease;
  /** Highest monotonically issued lease generation for this work item (preserved across reclaims). */
  leaseGeneration?: number;
  /** Key of the newest remote dispatch whose thread this item has recorded. */
  lastDispatchKey?: string;
  /** Fail-closed placement block reason when dispatch is waiting on isolation/capacity/Refinery. */
  placementBlockedReason?: FactoryPlacementBlockReason;
  /** Human-readable explanation when placement blocked dispatch. */
  placementBlockedDetail?: string;
}

export type FactoryDeliveryLoopActionKind =
  | "wait"
  | "hold"
  | "cancel_task"
  | "dispatch_triage"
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
  dispatchHold?: FactoryDeliveryLoopDispatchHold;
  deferredByTickCap: boolean;
  /** True when deferred specifically by per-stage WIP caps or reserved review slots. */
  deferredByWipCap?: boolean;
  /** WIP stage bucket for dispatch actions (`implement` | `fix` | `review` | `preflight`). */
  wipStage?: FactoryDeliveryLoopWipStage;
  /** Resolved placement & Contained Outpost isolation requirement for this dispatch action. */
  placementRequirement?: {
    executionTarget: FactoryExecutionTarget;
    pinnedInstanceId?: string;
    requiredContainedOutpost: boolean;
    externalContributorTriggered: boolean;
  };
  /** Non-empty when placement failed closed (e.g. no Contained Outpost available). */
  placementBlockedReason?: FactoryPlacementBlockReason;
  /** Why each machine was or was not chosen when this action was dispatched. */
  placementExplanations?: FactoryPlacementExplanation[];
  /** The machine this action waits for. An operator can take the item over from it. */
  placementHeldBy?: FactoryPlacementHolder;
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
  /** Owner-validated finished-run disposition to persist durably on this work item. */
  recordedDisposition?: FactoryDeliveryLoopRunDisposition;
  /** When true, clears active pause/blocking disposition metadata after an unblock transition. */
  clearBlockedDisposition?: boolean;
  /** Canonical duplicate reference to link on tracker/work item (code-owned write). */
  duplicateOf?: string;
  /** Code-owned tracker label to apply (never mutated directly by the model). */
  triageLabelToApply?: string;
  /** Intake triage routing outcome when settled from triage. */
  triageOutcome?: FactoryDeliveryLoopIntakeTriageOutcome;
}

export interface FactoryDeliveryLoopTickControls {
  ok: boolean;
  issuesRead: number;
  errors: string[];
}

export const FACTORY_DELIVERY_LOOP_CHECKS = [
  { id: "paused", label: "Delivery loop" },
  { id: "owner", label: "Factory owner" },
  { id: "sync", label: "Trackers in sync" },
  { id: "refinery", label: "Refinery authority" },
  { id: "harness", label: "Harness available" },
  { id: "ready", label: "Ready work" },
  { id: "capacity", label: "Capacity" },
] as const;

export function factoryPlacementBlockCheck(reason: FactoryPlacementBlockReason): "capacity" | "harness" {
  return reason === "no_eligible_host_with_capacity" || reason === "hosts_not_accepting_work" ? "capacity" : "harness";
}

export interface FactoryDeliveryLoopBlocker {
  check: typeof FACTORY_DELIVERY_LOOP_CHECKS[number]["id"];
  detail: string;
  fix: "go_live" | "take_over" | "retry_sync" | "reconnect" | "configure_harness" | "add_work" | "raise_cap" | "review_capacity";
}

export interface FactoryDeliveryLoopTickResult {
  dryRun: boolean;
  blockedBy?: FactoryDeliveryLoopBlocker;
  evaluatedAt: number;
  controls: FactoryDeliveryLoopTickControls;
  actions: FactoryDeliveryLoopPlannedAction[];
  /** Issue IDs whose dispatch port accepted a turn during this live tick. */
  dispatchedIssueIds?: string[];
  tickBudgetUsed: FactoryDeliveryLoopPerTickCaps;
  /** Per-stage active WIP occupancy and effective caps evaluated during this tick. */
  wipOccupancy?: {
    active: Record<FactoryDeliveryLoopWipStage, number> & { total: number };
    /** Projected per-stage occupancy including planned dispatches within this tick (not yet running). */
    planned?: Record<FactoryDeliveryLoopWipStage, number> & { total: number };
    caps?: FactoryDeliveryLoopStageWipCaps;
  };
  /** Bounded stale-lease reclamation entries observed/applied during this tick, if any. */
  reclaimedLeases?: FactoryLeaseReclaimEntry[];
  cycleGroups: string[][];
}

export interface FactoryLinearIssueCounts {
  todo: number;
  otherStatuses: Array<{ name: string; count: number }>;
  /** Counts describe the fetched page when Linear has more results. */
  truncated: boolean;
}

export interface FactoryLinearScopeOptions {
  teams?: Array<{ key: string; name: string }>;
  projects?: Array<{ id: string; name: string; identifier?: string; url?: string }>;
}

/** Jira issue counts for the configured scope, grouped like `FactoryLinearIssueCounts`. */
export type FactoryAtlassianIssueCounts = FactoryLinearIssueCounts;

export interface FactoryAtlassianSiteOption {
  /** Atlassian cloud ID. */
  id: string;
  /** Site host, e.g. `example.atlassian.net`. */
  site: string;
  name: string;
}

export interface FactoryAtlassianScopeOptions {
  sites?: FactoryAtlassianSiteOption[];
  projects?: Array<{ key: string; name: string }>;
  confluenceSpaces?: Array<{ key: string; name: string }>;
}

/** Confluence PRD context the repository's `.pwragent/FACTORY.md` points at. */
export interface FactoryAtlassianPrdScope {
  confluenceSpace?: string;
  /** Page IDs or page URLs. */
  prdPages: string[];
}

export interface FactoryDeliveryLoopExternalThread {
  threadRef: string;
  title: string;
  hostLabel: string;
  status: "active" | "idle" | "offline";
  issueKeys: string[];
  adoptableIssueKeys: string[];
}

/** Repository-scoped ownership evidence from the thread's owner. */
export interface FactoryRepoPullRequest {
  number: number;
  repositoryKey?: string;
  url?: string;
  title?: string;
  headBranch?: string;
  issueReferences?: readonly string[];
}

export interface FactoryRepoThread {
  threadRef: string;
  title: string;
  hostLabel: string;
  status: FactoryDeliveryLoopExternalThread["status"];
  worktreePath?: string;
  adoptionAllowed?: boolean;
  /** Local-only hold reason when an offline or unverified peer owns a matching branch or open PR. */
  offlineHoldReason?: string;
  branches: readonly string[];
  issueReferences: readonly string[];
  pullRequests: readonly FactoryRepoPullRequest[];
}

export type FactoryDeliveryLoopDispatchHold =
  | { kind: "external_thread"; reason: string; threadRef: string }
  | { kind: "open_pr"; reason: string; prNumber: number; prUrl?: string }
  | { kind: "tracker_in_progress"; reason: string }
  | { kind: "adopted_thread"; reason: string; active?: boolean };

export interface FactoryDeliveryLoopSnapshot {
  projectKey: string;
  linearConnected: boolean;
  linearIssueCounts?: FactoryLinearIssueCounts;
  linearReadFailed?: boolean;
  githubConnected?: boolean;
  /** Present only on machines with an Atlassian Rovo MCP connection. */
  atlassianConnected?: boolean;
  atlassianIssueCounts?: FactoryAtlassianIssueCounts;
  atlassianReadFailed?: boolean;
  /** Confluence PRD pages and space from repository policy, when any are declared. */
  atlassianPrdScope?: FactoryAtlassianPrdScope;
  availableTrackers?: FactoryDeliveryLoopTrackerAvailability;
  /** Provenance of the effective tracker selection and red-main intake. */
  configSources?: FactoryDeliveryLoopConfigSources;
  worktreePool?: FactoryWorktreePoolSnapshot;
  liveExecutionAvailable: boolean;
  config: FactoryDeliveryLoopConfig;
  issues: FactoryDeliveryLoopIssueInput[];
  externalThreads?: FactoryDeliveryLoopExternalThread[];
  dispatchHoldsByIssueId?: Record<string, FactoryDeliveryLoopDispatchHold>;
  lastTick?: FactoryDeliveryLoopTickResult;
  /** Latest stale-lease reclaim / dry-run result, when available. */
  lastReclaim?: FactoryLeaseReclaimResult;
  /** Candidate local + Federation placement hosts observed for this project. */
  placementHosts?: FactoryPlacementHostSummary[];
  /** Ordered node IDs currently on the persisted work-item DAG ready front. */
  readyFrontIds?: string[];
}

export type FactoryDeliveryLoopCommand =
  | { action: "adopt_thread"; projectKey: string; threadRef: string; issueKeys: string[] }
  | {
    action: "snapshot";
    projectKey: string;
    linearTeamKey?: string;
    /** When true, performs a read-only tracker sync (0 SQLite commits) to hydrate live Backlog intake. */
    refresh?: boolean;
    inspectWorktreePool?: boolean;
    cached?: boolean;
  }
  | { action: "set_worktree_pool_size"; projectKey: string; worktreePoolSize: number }
  | { action: "purge_worktree_pool"; projectKey: string }
  | {
    action: "enroll";
    projectKey: string;
    linearTeamKey?: string;
    linearProjectId?: string;
    enabledTrackers?: FactoryTrackerKind[];
  }
  | {
    action: "set_enrolled";
    projectKey: string;
    enrolled: boolean;
  }
  | {
    action: "set_trackers";
    projectKey: string;
    completeWorkflowSetup?: boolean;
    /**
     * Omit to leave the tracker selection (and its provenance) unchanged.
     * `null` clears the profile choice so the repository or built-in default
     * applies again.
     */
    enabledTrackers?: FactoryTrackerKind[] | null;
    /** Omit to leave red-main intake unchanged; `null` clears the profile choice. */
    redMainEnabled?: boolean | null;
  }
  | {
    /** Changes only the Linear team; enrollment and mode stay as they are. */
    action: "set_linear_team";
    projectKey: string;
    linearTeamKey: string;
  }
  | {
    /** Omit either field to retain it. Null explicitly clears it. */
    action: "set_linear_scope";
    projectKey: string;
    linearTeamKey?: string | null;
    linearProjectId?: string | null;
    usePolicyDefaults?: true;
  }
  | {
    /**
     * Changes only the Jira scope; enrollment and mode stay as they are.
     * Omit a field to retain it, send null to clear it, or send
     * `usePolicyDefaults` to return to the repository's values.
     */
    action: "set_atlassian_scope";
    projectKey: string;
    atlassianSite?: string | null;
    atlassianProjectKey?: string | null;
    atlassianJql?: string | null;
    usePolicyDefaults?: true;
  }
  | {
    action: "set_mode";
    completeAuthoritySetup?: boolean;
    projectKey: string;
    mode: FactoryDeliveryLoopMode;
  }
  | {
    action: "set_preflight";
    projectKey: string;
    enabled: boolean;
  }
  | {
    action: "set_intake_triage";
    projectKey: string;
    enabled: boolean;
    specNeededThreshold?: number;
  }
  | {
    action: "record_operator_reply";
    projectKey: string;
    issueId: string;
    replyText?: string;
  }
  | {
    action: "update_caps";
    projectKey: string;
    caps: Partial<Omit<FactoryDeliveryLoopCaps, "perTick" | "stageWip">> & {
      perTick?: Partial<FactoryDeliveryLoopPerTickCaps>;
      stageWip?: Partial<FactoryDeliveryLoopStageWipCaps>;
    };
  }
  | {
    action: "set_placement_policy";
    projectKey: string;
    /** `null` clears profile-stored placement override so repo/default policy applies. */
    placement: FactoryPlacementPolicy | null;
  }
  | {
    action: "set_item_placement";
    projectKey: string;
    issueId: string;
    /** `null` clears the per-item override so the project placement policy applies. */
    override: FactoryItemPlacementOverride | null;
  }
  | {
    action: "reclaim_leases";
    projectKey: string;
    /** When true, computes stale-lease reclaim plan with zero mutations and zero SQLite writes. */
    dryRun?: boolean;
    /** Optional max expired leases to inspect/reclaim in this pass. */
    maxReclaim?: number;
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
    /** Evaluate only these work items after refreshing the whole project's ownership evidence. */
    issueIds?: string[];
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
  placementOverride?: FactoryItemPlacementOverride;
  isExternalContributor?: boolean;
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

/* -------------------------------------------------------------------------- */
/* Owner-validated structured finished-run dispositions (PWR-299)             */
/* -------------------------------------------------------------------------- */

const VALID_DISPOSITION_SET = new Set<string>(FACTORY_DELIVERY_LOOP_DISPOSITIONS);
const MAX_DISPOSITION_SUMMARY_LEN = 2000;
const MAX_DISPOSITION_DETAIL_LEN = 4000;
const MAX_DISPOSITION_SUBTASKS = 20;
const MAX_SUBTASK_TITLE_LEN = 512;
const MAX_SUBTASK_DESC_LEN = 4000;

export const FACTORY_DELIVERY_LOOP_DISPOSITION_OUTPUT_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["disposition", "summary"],
  properties: {
    disposition: { type: "string", enum: [...FACTORY_DELIVERY_LOOP_DISPOSITIONS] },
    summary: { type: "string", minLength: 1, maxLength: MAX_DISPOSITION_SUMMARY_LEN },
    evidence: { type: "string", minLength: 1, maxLength: MAX_DISPOSITION_DETAIL_LEN },
    duplicateOf: { type: "string", minLength: 1, maxLength: 256 },
    question: { type: "string", minLength: 1, maxLength: MAX_DISPOSITION_SUMMARY_LEN },
    resumeCondition: { type: "string", minLength: 1, maxLength: MAX_DISPOSITION_SUMMARY_LEN },
    subtasks: {
      type: "array",
      minItems: 1,
      maxItems: MAX_DISPOSITION_SUBTASKS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          key: { type: "string", minLength: 1, maxLength: 64 },
          title: { type: "string", minLength: 1, maxLength: MAX_SUBTASK_TITLE_LEN },
          description: { type: "string", maxLength: MAX_SUBTASK_DESC_LEN },
          dependsOn: { type: "array", maxItems: MAX_DISPOSITION_SUBTASKS, items: { type: "string", minLength: 1, maxLength: 128 } },
          createdIssueId: { type: "string", minLength: 1, maxLength: 256 },
        },
      },
    },
    failureClass: { type: "string", enum: ["infra", "functional"] },
    prNumber: { type: "integer", minimum: 1 },
    prUrl: { type: "string", maxLength: 1024 },
    branch: { type: "string", minLength: 1, maxLength: 256 },
    headSha: { type: "string", pattern: "^[0-9a-fA-F]{7,40}$" },
  },
};

export type FactoryDeliveryLoopDispositionValidationResult =
  | { ok: true; value: FactoryDeliveryLoopRunDisposition }
  | { ok: false; errors: string[] };

/**
 * Deterministic 64-bit-ish (two 32-bit FNV-1a lanes) fingerprint over an issue's
 * title and description so blocked/triaged items detect real specification edits
 * without self-triggering when owner code posts comments or updates workflow state.
 */
export function computeDeliveryLoopContentFingerprint(
  title: string,
  description?: string,
): string {
  const normalized = `${title.trim()}\u0000${(description ?? "").trim()}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x84222325;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function validateDeliveryLoopRunDisposition(
  raw: unknown,
  context?: {
    issueId?: string;
    issueKey?: string;
  },
): FactoryDeliveryLoopDispositionValidationResult {
  if (!isPlainRecord(raw)) {
    return { ok: false, errors: ["Run disposition must be a JSON object."] };
  }

  const errors: string[] = [];
  const rawKind = typeof raw.disposition === "string" ? raw.disposition.trim() : "";
  if (!VALID_DISPOSITION_SET.has(rawKind)) {
    errors.push(
      `disposition must be one of ${FACTORY_DELIVERY_LOOP_DISPOSITIONS.join(", ")}.`,
    );
  }
  if (!isNonEmptyString(raw.summary)) {
    errors.push("disposition.summary must be a non-empty string.");
  }

  const disposition = rawKind as FactoryDeliveryLoopDispositionKind;
  const summary = typeof raw.summary === "string" ? raw.summary.trim().slice(0, MAX_DISPOSITION_SUMMARY_LEN) : "";

  let evidence: string | undefined;
  let duplicateOf: string | undefined;
  let question: string | undefined;
  let resumeCondition: string | undefined;
  let subtasks: FactoryDeliveryLoopSubtaskProposal[] | undefined;
  let failureClass: FactoryDeliveryLoopFailureClass | undefined;
  let prNumber: number | undefined;
  let prUrl: string | undefined;
  let branch: string | undefined;
  let headSha: string | undefined;

  if (disposition === "no_change_needed") {
    if (!isNonEmptyString(raw.evidence)) {
      errors.push("no_change_needed requires non-empty evidence.");
    } else {
      evidence = raw.evidence.trim().slice(0, MAX_DISPOSITION_DETAIL_LEN);
    }
  } else if (raw.evidence !== undefined) {
    if (typeof raw.evidence !== "string") {
      errors.push("disposition.evidence must be a string when provided.");
    } else if (raw.evidence.trim().length > 0) {
      evidence = raw.evidence.trim().slice(0, MAX_DISPOSITION_DETAIL_LEN);
    }
  }

  if (disposition === "duplicate") {
    const candidateDup = isNonEmptyString(raw.duplicateOf)
      ? raw.duplicateOf.trim()
      : isNonEmptyString(raw.duplicate_of)
        ? raw.duplicate_of.trim()
        : undefined;
    if (!candidateDup) {
      errors.push("duplicate requires a non-empty duplicateOf canonical issue or PR reference.");
    } else if (candidateDup.length > 256) {
      errors.push("duplicate.duplicateOf exceeds 256 characters.");
    } else if (
      (context?.issueKey && candidateDup.toLowerCase() === context.issueKey.trim().toLowerCase())
      || (context?.issueId && candidateDup.toLowerCase() === context.issueId.trim().toLowerCase())
    ) {
      errors.push("duplicate.duplicateOf cannot reference the work item itself.");
    } else {
      duplicateOf = candidateDup;
    }
  }

  if (disposition === "blocked_needs_input") {
    const candidateQuestion = isNonEmptyString(raw.question)
      ? raw.question.trim()
      : undefined;
    if (!candidateQuestion) {
      errors.push("blocked_needs_input requires a non-empty operator question or missing prerequisite.");
    } else {
      question = candidateQuestion.slice(0, MAX_DISPOSITION_SUMMARY_LEN);
    }
  }

  if (disposition === "deferred") {
    const candidateResume = isNonEmptyString(raw.resumeCondition)
      ? raw.resumeCondition.trim()
      : isNonEmptyString(raw.resume_condition)
        ? raw.resume_condition.trim()
        : undefined;
    if (!candidateResume) {
      errors.push("deferred requires a non-empty resumeCondition or park reason.");
    } else {
      resumeCondition = candidateResume.slice(0, MAX_DISPOSITION_SUMMARY_LEN);
    }
  }

  if (disposition === "split_into_subtasks") {
    if (!Array.isArray(raw.subtasks) || raw.subtasks.length === 0) {
      errors.push("split_into_subtasks requires a non-empty subtasks array.");
    } else if (raw.subtasks.length > MAX_DISPOSITION_SUBTASKS) {
      errors.push(`split_into_subtasks accepts at most ${MAX_DISPOSITION_SUBTASKS} subtasks.`);
    } else {
      subtasks = [];
      for (let idx = 0; idx < raw.subtasks.length; idx += 1) {
        const entry = raw.subtasks[idx];
        if (!isPlainRecord(entry) || !isNonEmptyString(entry.title)) {
          errors.push(`split_into_subtasks.subtasks[${idx}] must be an object with a non-empty title.`);
          break;
        }
        if (entry.key !== undefined && !isNonEmptyString(entry.key)) {
          errors.push(`split_into_subtasks.subtasks[${idx}].key must be a non-empty string when provided.`);
          break;
        }
        if (entry.description !== undefined && typeof entry.description !== "string") {
          errors.push(`split_into_subtasks.subtasks[${idx}].description must be a string when provided.`);
          break;
        }
        if (entry.dependsOn !== undefined && (!isStringArray(entry.dependsOn, 0) || entry.dependsOn.length > MAX_DISPOSITION_SUBTASKS)) {
          errors.push(`split_into_subtasks.subtasks[${idx}].dependsOn must be a string array when provided.`);
          break;
        }
        if (entry.createdIssueId !== undefined && !isNonEmptyString(entry.createdIssueId)) {
          errors.push(`split_into_subtasks.subtasks[${idx}].createdIssueId must be a non-empty string when provided.`);
          break;
        }
        subtasks.push({
          ...(typeof entry.key === "string" ? { key: entry.key.trim().slice(0, 64) } : {}),
          title: entry.title.trim().slice(0, MAX_SUBTASK_TITLE_LEN),
          ...(typeof entry.description === "string" && entry.description.trim().length > 0
            ? { description: entry.description.trim().slice(0, MAX_SUBTASK_DESC_LEN) }
            : {}),
          ...(Array.isArray(entry.dependsOn) && entry.dependsOn.length > 0
            ? { dependsOn: (entry.dependsOn as string[]).map((d) => d.trim().slice(0, 128)) }
            : {}),
          ...(typeof entry.createdIssueId === "string"
            ? { createdIssueId: entry.createdIssueId.trim().slice(0, 256) }
            : {}),
        });
      }
    }
  }

  if (disposition === "escalated") {
    const rawClass = typeof raw.failureClass === "string"
      ? raw.failureClass.trim()
      : typeof raw.failure_class === "string"
        ? raw.failure_class.trim()
        : "";
    if (rawClass !== "infra" && rawClass !== "functional") {
      errors.push("escalated requires failureClass to be 'infra' or 'functional'.");
    } else {
      failureClass = rawClass;
    }
  }

  if (disposition === "pr_opened") {
    if (raw.prNumber !== undefined) {
      if (typeof raw.prNumber !== "number" || !Number.isSafeInteger(raw.prNumber) || raw.prNumber < 1) {
        errors.push("pr_opened.prNumber must be a positive integer when provided.");
      } else {
        prNumber = raw.prNumber;
      }
    }
    if (raw.prUrl !== undefined) {
      if (typeof raw.prUrl !== "string" || raw.prUrl.trim().length === 0 || raw.prUrl.length > 1024) {
        errors.push("pr_opened.prUrl must be a non-empty string when provided.");
      } else {
        prUrl = raw.prUrl.trim();
      }
    }
    if (raw.branch !== undefined) {
      if (!isNonEmptyString(raw.branch) || raw.branch.length > 256) {
        errors.push("pr_opened.branch must be a non-empty string when provided.");
      } else {
        branch = raw.branch.trim();
      }
    }
    if (raw.headSha !== undefined) {
      if (typeof raw.headSha !== "string" || !HEX_SHA_RE.test(raw.headSha.trim())) {
        errors.push("pr_opened.headSha must be a 7-40 hex character commit SHA when provided.");
      } else {
        headSha = raw.headSha.trim().toLowerCase();
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const value: FactoryDeliveryLoopRunDisposition = {
    disposition,
    summary,
    ...(evidence !== undefined ? { evidence } : {}),
    ...(duplicateOf !== undefined ? { duplicateOf } : {}),
    ...(question !== undefined ? { question } : {}),
    ...(resumeCondition !== undefined ? { resumeCondition } : {}),
    ...(subtasks !== undefined ? { subtasks } : {}),
    ...(failureClass !== undefined ? { failureClass } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prUrl !== undefined ? { prUrl } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
    ...(isNonEmptyString(raw.taskClassificationId) ? { taskClassificationId: raw.taskClassificationId.trim().slice(0, 512) } : {}),
    ...(typeof raw.recordedAt === "number" && Number.isFinite(raw.recordedAt) ? { recordedAt: raw.recordedAt } : {}),
    ...(typeof raw.issueUpdatedAtWhenRecorded === "number" && Number.isFinite(raw.issueUpdatedAtWhenRecorded)
      ? { issueUpdatedAtWhenRecorded: raw.issueUpdatedAtWhenRecorded }
      : {}),
    ...(isNonEmptyString(raw.issueContentFingerprint)
      ? { issueContentFingerprint: raw.issueContentFingerprint.trim().slice(0, 64) }
      : {}),
  };
  return { ok: true, value };
}
