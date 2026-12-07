import {
  evaluateDeliveryLoopTick,
  isLocalDeliveryLoopIssue,
  isWorktreeBackedDeliveryLoopAction,
  type FactoryDeliveryLoopStore,
} from "@pwragent/owner-core/factory-delivery-loop";
import type { FactoryWorkItemDagStore } from "@pwragent/owner-core/factory-work-item-dag";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  FACTORY_DELIVERY_LOOP_ISSUE_SOURCES,
  FACTORY_DELIVERY_LOOP_STATES,
  type FactoryDeliveryLoopActionKind,
  type FactoryDeliveryLoopAttemptCategory,
  type FactoryDeliveryLoopBlockingIssueRef,
  type FactoryDeliveryLoopCaps,
  type FactoryDeliveryLoopCheckRun,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueAttempts,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopIssueSource,
  type FactoryDeliveryLoopLiveTask,
  type FactoryDeliveryLoopLocalItemInput,
  type FactoryDeliveryLoopMode,
  type FactoryDeliveryLoopPerTickCaps,
  type FactoryDeliveryLoopPlannedAction,
  type FactoryDeliveryLoopPreflightStatus,
  type FactoryDeliveryLoopPullRequest,
  type FactoryDeliveryLoopSnapshot,
  type FactoryDeliveryLoopState,
  type FactoryDeliveryLoopTaskRole,
  type FactoryDeliveryLoopTickResult,
  type FactoryGitHubAuthorAssociation,
} from "@pwragent/shared/factory-delivery-loop";
import { createFactoryDeliveryLoopStorage } from "../storage/factory-admission-storage";
import {
  projectDagReadinessOntoIssues,
  syncMutatedDeliveryLoopIssuesToDag,
} from "./factory-work-item-dag-hydration";

const GITHUB_LOGIN_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;

const VALID_STATES = new Set<string>(FACTORY_DELIVERY_LOOP_STATES);
const VALID_SOURCES = new Set<string>(FACTORY_DELIVERY_LOOP_ISSUE_SOURCES);
const VALID_PREFLIGHT_STATUSES = new Set<string>(["none", "running", "posted", "skipped"]);
const VALID_PR_STATES = new Set<string>(["open", "closed", "merged"]);
const VALID_MERGEABLE_STATES = new Set<string>(["clean", "dirty", "conflicting", "blocked", "unknown"]);
const VALID_CHECK_STATUSES = new Set<string>(["queued", "in_progress", "completed"]);
const VALID_CHECK_CONCLUSIONS = new Set<string>([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
]);
const VALID_REVIEW_STATES = new Set<string>(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]);
const VALID_AUTHOR_ASSOCIATIONS = new Set<string>([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
]);
const VALID_TASK_ROLES = new Set<string>(["builder", "fixer", "reviewer", "researcher"]);
const VALID_TASK_CATEGORIES = new Set<string>([
  "implement",
  "ci_fix",
  "review_fix",
  "merge_queue_fix",
  "no_ci",
  "reviewer_boot",
  "preflight",
]);
const VALID_TASK_STATUSES = new Set<string>(["running", "completed", "failed", "cancelled", "superseded"]);
const MAX_TICK_ISSUES = 500;
const DEFAULT_SCHEDULER_POLL_INTERVAL_MS = 15_000;

export interface FactoryDeliveryLoopSyncResult {
  issues: FactoryDeliveryLoopIssueInput[];
  warnings?: string[];
  /** True when the Linear sync returned the complete active issue set (not truncated or failed). */
  fullLinearSync?: boolean;
  /** Ordered ready-front node IDs hydrated from the work-item DAG. */
  readyFrontIds?: string[];
  /**
   * Deferred DAG persistence callback invoked by the runtime ONLY after
   * post-sync abort, config re-validation, owner lease, and warning checks pass.
   */
  commitDagSync?: () => {
    issues: FactoryDeliveryLoopIssueInput[];
    readyFrontIds?: string[];
    warnings?: string[];
  };
}

export interface FactoryDeliveryLoopDispatchResult {
  taskId?: string;
  /** Unique per-turn run identity so reused owning threads classify every turn independently. */
  runId?: string;
  hostLabel?: string;
  /** Owning thread reference for worktree-backed builder/fixer tasks. */
  owningThreadId?: string;
  /** Isolated worktree path bound to `owningThreadId`. */
  owningWorktreePath?: string;
  /** True when dispatch resumed an existing owning thread/worktree. */
  reusedOwningThread?: boolean;
}

export interface FactoryDeliveryLoopCancelTaskInput {
  projectKey: string;
  issueId: string;
  issueKey: string;
  source?: FactoryDeliveryLoopIssueSource;
  taskId: string;
  role: FactoryDeliveryLoopTaskRole;
  category: FactoryDeliveryLoopAttemptCategory | "preflight";
  reason: string;
  cleanupWorktree: boolean;
  owningThreadId?: string;
  owningWorktreePath?: string;
}

export interface FactoryDeliveryLoopCleanupWorktreeInput {
  projectKey: string;
  issueId: string;
  issueKey: string;
  source?: FactoryDeliveryLoopIssueSource;
  threadId: string;
  worktreePath?: string;
  reason: string;
}

export interface FactoryDeliveryLoopLivePorts {
  disarmAutoMerge?: (input: {
    projectKey: string;
    prNumber: number;
    headOid: string;
    reason: string;
  }) => Promise<void>;
  armAutoMerge?: (input: {
    projectKey: string;
    prNumber: number;
    headOid: string;
  }) => Promise<void>;
  dispatchTask?: (input: {
    projectKey: string;
    action: FactoryDeliveryLoopPlannedAction;
    issue: FactoryDeliveryLoopIssueInput;
  }) => Promise<FactoryDeliveryLoopDispatchResult | void>;
  /** Interrupt an actively running turn without deleting its worktree. */
  interruptTask?: (input: FactoryDeliveryLoopCancelTaskInput) => Promise<void>;
  /** Cancel an actively running task and optionally clean up its terminal worktree. */
  cancelTask?: (input: FactoryDeliveryLoopCancelTaskInput) => Promise<void>;
  /** Safely archive/clean up an owning non-primary worktree for a terminal work item. */
  cleanupWorktree?: (input: FactoryDeliveryLoopCleanupWorktreeInput) => Promise<void>;
  transitionIssueState?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source?: FactoryDeliveryLoopIssueSource;
    sourceTodoId?: string;
    teamKey?: string;
    previousState?: FactoryDeliveryLoopState;
    nextState: FactoryDeliveryLoopState;
    reason: string;
  }) => Promise<void>;
  postEscalationComment?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source?: FactoryDeliveryLoopIssueSource;
    sourceTodoId?: string;
    reason: string;
  }) => Promise<void>;
}

export interface FactoryDeliveryLoopRuntimeOptions {
  store?: FactoryDeliveryLoopStore;
  dagStore?: FactoryWorkItemDagStore;
  leaseHeld(): boolean;
  readLinearTeamKey?: (projectKey: string) => Promise<string | undefined>;
  syncProjectIssues?: (input: {
    projectKey: string;
    config: FactoryDeliveryLoopConfig;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    signal: AbortSignal;
    persistToDag?: boolean;
  }) => Promise<FactoryDeliveryLoopSyncResult>;
  ports?: FactoryDeliveryLoopLivePorts;
  schedulerPollIntervalMs?: number;
  onSchedulerError?: (projectKey: string, error: unknown) => void;
  now?: () => number;
}

export interface FactoryDeliveryLoopRuntime {
  command(rawRequest: unknown): Promise<FactoryDeliveryLoopSnapshot>;
  evaluateTick(input: {
    projectKey: string;
    issues?: readonly FactoryDeliveryLoopIssueInput[];
    dryRunOverride?: boolean;
  }): Promise<{ snapshot: FactoryDeliveryLoopSnapshot; tick: FactoryDeliveryLoopTickResult }>;
  start(): void;
  stop(): void;
  runScheduledSweep(): Promise<number>;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Factory delivery loop request.");
  }
  return value as Record<string, unknown>;
}

function requireText(value: unknown, field: string, maxLen = 512): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLen) {
    throw new Error(`Invalid Factory delivery loop ${field}.`);
  }
  return value.trim();
}

function optionalText(value: unknown, maxLen = 256): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : undefined;
}

function parseCapInt(value: unknown, field: string, min = 1, max = 200): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Cap '${field}' must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function parseMode(value: unknown): FactoryDeliveryLoopMode {
  if (value === "dry_run" || value === "live") return value;
  throw new Error("Delivery loop mode must be 'dry_run' or 'live'.");
}

function parseCapsPatch(raw: unknown): Partial<Omit<FactoryDeliveryLoopCaps, "perTick">> & {
  perTick?: Partial<FactoryDeliveryLoopPerTickCaps>;
} {
  const input = asRecord(raw);
  const patch: Partial<Omit<FactoryDeliveryLoopCaps, "perTick">> & {
    perTick?: Partial<FactoryDeliveryLoopPerTickCaps>;
  } = {};

  for (const key of [
    "implement",
    "ciFix",
    "reviewFix",
    "mergeQueueFix",
    "noCiTicks",
    "totalAttempts",
    "reviewerBootRetries",
    "infraFailures",
  ] as const) {
    if (input[key] !== undefined) {
      patch[key] = parseCapInt(input[key], key);
    }
  }

  if (input.perTick !== undefined) {
    const rawPerTick = asRecord(input.perTick);
    const perTickPatch: Partial<FactoryDeliveryLoopPerTickCaps> = {};
    for (const key of ["implement", "fix", "reviewer", "preflight", "notifications"] as const) {
      if (rawPerTick[key] !== undefined) {
        perTickPatch[key] = parseCapInt(rawPerTick[key], `perTick.${key}`, 1, 50);
      }
    }
    patch.perTick = perTickPatch;
  }

  return patch;
}

function parseFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid Factory delivery loop ${field}.`);
  }
  return value;
}

function parseNonNegInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid Factory delivery loop ${field}.`);
  }
  return value;
}

function parseState(value: unknown, field: string): FactoryDeliveryLoopState {
  if (typeof value !== "string" || !VALID_STATES.has(value)) {
    throw new Error(`Invalid Factory delivery loop ${field}.`);
  }
  return value as FactoryDeliveryLoopState;
}

function parseAttempts(raw: unknown, prefix: string): FactoryDeliveryLoopIssueAttempts {
  const input = asRecord(raw);
  const refundedRaw = asRecord(input.refundedBy);
  const refundedBy: Partial<Record<FactoryDeliveryLoopAttemptCategory, number>> = {};
  for (const [key, val] of Object.entries(refundedRaw)) {
    if (!VALID_TASK_CATEGORIES.has(key) || key === "preflight") {
      throw new Error(`Invalid Factory delivery loop ${prefix}.attempts.refundedBy key.`);
    }
    refundedBy[key as FactoryDeliveryLoopAttemptCategory] = parseNonNegInt(
      val,
      `${prefix}.attempts.refundedBy.${key}`,
    );
  }
  if (!Array.isArray(input.failureLog)) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.attempts.failureLog.`);
  }
  const failureLog = input.failureLog.map((entry, idx) => {
    const rec = asRecord(entry);
    if (typeof rec.category !== "string" || !VALID_TASK_CATEGORIES.has(rec.category) || rec.category === "preflight") {
      throw new Error(`Invalid Factory delivery loop ${prefix}.attempts.failureLog[${idx}].category.`);
    }
    if (rec.classification !== "infra" && rec.classification !== "functional") {
      throw new Error(`Invalid Factory delivery loop ${prefix}.attempts.failureLog[${idx}].classification.`);
    }
    const classification: "infra" | "functional" = rec.classification;
    return {
      at: parseFiniteNumber(rec.at, `${prefix}.attempts.failureLog[${idx}].at`),
      ...(rec.taskId !== undefined ? { taskId: requireText(rec.taskId, `${prefix}.attempts.failureLog[${idx}].taskId`, 256) } : {}),
      category: rec.category as FactoryDeliveryLoopAttemptCategory,
      classification,
      reason: requireText(rec.reason, `${prefix}.attempts.failureLog[${idx}].reason`, 1024),
      ...(rec.refundedCategory !== undefined
        ? {
          refundedCategory: (
            typeof rec.refundedCategory === "string"
            && VALID_TASK_CATEGORIES.has(rec.refundedCategory)
            && rec.refundedCategory !== "preflight"
          )
            ? rec.refundedCategory as FactoryDeliveryLoopAttemptCategory
            : (() => {
              throw new Error(`Invalid Factory delivery loop ${prefix}.attempts.failureLog[${idx}].refundedCategory.`);
            })(),
        }
        : {}),
      ...(rec.durationMs !== undefined ? { durationMs: parseFiniteNumber(rec.durationMs, `${prefix}.attempts.failureLog[${idx}].durationMs`) } : {}),
    };
  });
  return {
    implement: parseNonNegInt(input.implement, `${prefix}.attempts.implement`),
    ciFix: parseNonNegInt(input.ciFix, `${prefix}.attempts.ciFix`),
    reviewFix: parseNonNegInt(input.reviewFix, `${prefix}.attempts.reviewFix`),
    mergeQueueFix: parseNonNegInt(input.mergeQueueFix, `${prefix}.attempts.mergeQueueFix`),
    noCiTicks: parseNonNegInt(input.noCiTicks, `${prefix}.attempts.noCiTicks`),
    reviewerBootRetries: parseNonNegInt(input.reviewerBootRetries, `${prefix}.attempts.reviewerBootRetries`),
    total: parseNonNegInt(input.total, `${prefix}.attempts.total`),
    infra: parseNonNegInt(input.infra, `${prefix}.attempts.infra`),
    refundedTotal: parseNonNegInt(input.refundedTotal, `${prefix}.attempts.refundedTotal`),
    refundedBy,
    failureLog,
    ...(input.lastClassifiedTaskId !== undefined
      ? { lastClassifiedTaskId: requireText(input.lastClassifiedTaskId, `${prefix}.attempts.lastClassifiedTaskId`, 256) }
      : {}),
    resetCount: parseNonNegInt(input.resetCount, `${prefix}.attempts.resetCount`),
  };
}

function parseLiveTask(raw: unknown, field: string): FactoryDeliveryLoopLiveTask {
  const input = asRecord(raw);
  if (typeof input.role !== "string" || !VALID_TASK_ROLES.has(input.role)) {
    throw new Error(`Invalid Factory delivery loop ${field}.role.`);
  }
  if (typeof input.category !== "string" || !VALID_TASK_CATEGORIES.has(input.category)) {
    throw new Error(`Invalid Factory delivery loop ${field}.category.`);
  }
  if (typeof input.status !== "string" || !VALID_TASK_STATUSES.has(input.status)) {
    throw new Error(`Invalid Factory delivery loop ${field}.status.`);
  }
  return {
    taskId: requireText(input.taskId, `${field}.taskId`, 256),
    ...(input.runId !== undefined ? { runId: requireText(input.runId, `${field}.runId`, 512) } : {}),
    role: input.role as FactoryDeliveryLoopTaskRole,
    category: input.category as FactoryDeliveryLoopAttemptCategory | "preflight",
    startedAt: parseFiniteNumber(input.startedAt, `${field}.startedAt`),
    lastUpdatedAt: parseFiniteNumber(input.lastUpdatedAt, `${field}.lastUpdatedAt`),
    status: input.status as FactoryDeliveryLoopLiveTask["status"],
    ...(input.hostLabel !== undefined ? { hostLabel: requireText(input.hostLabel, `${field}.hostLabel`, 256) } : {}),
    ...(input.targetHeadOid !== undefined ? { targetHeadOid: requireText(input.targetHeadOid, `${field}.targetHeadOid`, 128) } : {}),
    ...(input.failureReason !== undefined ? { failureReason: requireText(input.failureReason, `${field}.failureReason`, 2048) } : {}),
    ...(typeof input.madeProgress === "boolean" ? { madeProgress: input.madeProgress } : {}),
    ...(input.output !== undefined ? { output: input.output } : {}),
  };
}

function parsePullRequest(raw: unknown, prefix: string): FactoryDeliveryLoopPullRequest {
  const input = asRecord(raw);
  const number = parseNonNegInt(input.number, `${prefix}.pr.number`);
  if (number < 1) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.pr.number.`);
  }
  if (typeof input.state !== "string" || !VALID_PR_STATES.has(input.state)) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.pr.state.`);
  }
  if (typeof input.mergeableState !== "string" || !VALID_MERGEABLE_STATES.has(input.mergeableState)) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.pr.mergeableState.`);
  }
  if (typeof input.autoMergeArmed !== "boolean") {
    throw new Error(`Invalid Factory delivery loop ${prefix}.pr.autoMergeArmed.`);
  }
  if (!Array.isArray(input.checks) || !Array.isArray(input.reviews) || !Array.isArray(input.reviewThreads)) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.pr collections.`);
  }
  const checks: FactoryDeliveryLoopCheckRun[] = input.checks.map((check, idx) => {
    const rec = asRecord(check);
    if (typeof rec.status !== "string" || !VALID_CHECK_STATUSES.has(rec.status)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.checks[${idx}].status.`);
    }
    if (rec.conclusion !== undefined && (typeof rec.conclusion !== "string" || !VALID_CHECK_CONCLUSIONS.has(rec.conclusion))) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.checks[${idx}].conclusion.`);
    }
    return {
      name: requireText(rec.name, `${prefix}.pr.checks[${idx}].name`, 256),
      status: rec.status as FactoryDeliveryLoopCheckRun["status"],
      ...(rec.conclusion !== undefined ? { conclusion: rec.conclusion as FactoryDeliveryLoopCheckRun["conclusion"] } : {}),
      ...(typeof rec.isRequired === "boolean" ? { isRequired: rec.isRequired } : {}),
    };
  });
  const reviews = input.reviews.map((review, idx) => {
    const rec = asRecord(review);
    if (typeof rec.authorAssociation !== "string" || !VALID_AUTHOR_ASSOCIATIONS.has(rec.authorAssociation)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviews[${idx}].authorAssociation.`);
    }
    if (typeof rec.state !== "string" || !VALID_REVIEW_STATES.has(rec.state)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviews[${idx}].state.`);
    }
    if (typeof rec.body !== "string") {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviews[${idx}].body.`);
    }
    return {
      id: requireText(rec.id, `${prefix}.pr.reviews[${idx}].id`, 256),
      authorLogin: requireText(rec.authorLogin, `${prefix}.pr.reviews[${idx}].authorLogin`, 128),
      authorAssociation: rec.authorAssociation as FactoryGitHubAuthorAssociation,
      state: rec.state as FactoryDeliveryLoopPullRequest["reviews"][number]["state"],
      ...(rec.commitOid !== undefined ? { commitOid: requireText(rec.commitOid, `${prefix}.pr.reviews[${idx}].commitOid`, 128) } : {}),
      body: rec.body,
      submittedAt: parseFiniteNumber(rec.submittedAt, `${prefix}.pr.reviews[${idx}].submittedAt`),
      ...(typeof rec.isBot === "boolean" ? { isBot: rec.isBot } : {}),
    };
  });
  const reviewThreads = input.reviewThreads.map((thread, idx) => {
    const rec = asRecord(thread);
    if (typeof rec.isResolved !== "boolean" || !Array.isArray(rec.comments)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviewThreads[${idx}].`);
    }
    return {
      id: requireText(rec.id, `${prefix}.pr.reviewThreads[${idx}].id`, 256),
      isResolved: rec.isResolved,
      commentCount: parseNonNegInt(rec.commentCount, `${prefix}.pr.reviewThreads[${idx}].commentCount`),
      comments: rec.comments.map((comment, cIdx) => {
        const c = asRecord(comment);
        if (typeof c.authorAssociation !== "string" || !VALID_AUTHOR_ASSOCIATIONS.has(c.authorAssociation)) {
          throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviewThreads[${idx}].comments[${cIdx}].authorAssociation.`);
        }
        if (typeof c.body !== "string") {
          throw new Error(`Invalid Factory delivery loop ${prefix}.pr.reviewThreads[${idx}].comments[${cIdx}].body.`);
        }
        return {
          id: requireText(c.id, `${prefix}.pr.reviewThreads[${idx}].comments[${cIdx}].id`, 256),
          authorLogin: requireText(c.authorLogin, `${prefix}.pr.reviewThreads[${idx}].comments[${cIdx}].authorLogin`, 128),
          authorAssociation: c.authorAssociation as FactoryGitHubAuthorAssociation,
          ...(typeof c.isBot === "boolean" ? { isBot: c.isBot } : {}),
          body: c.body,
          createdAt: parseFiniteNumber(c.createdAt, `${prefix}.pr.reviewThreads[${idx}].comments[${cIdx}].createdAt`),
        };
      }),
    };
  });
  let externalTeamsPending: string[] | undefined;
  if (input.externalTeamsPending !== undefined) {
    if (!Array.isArray(input.externalTeamsPending)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.pr.externalTeamsPending.`);
    }
    externalTeamsPending = input.externalTeamsPending.map((team, idx) =>
      requireText(team, `${prefix}.pr.externalTeamsPending[${idx}]`, 128));
  }
  return {
    number,
    url: requireText(input.url, `${prefix}.pr.url`, 1024),
    title: requireText(input.title, `${prefix}.pr.title`, 512),
    state: input.state as FactoryDeliveryLoopPullRequest["state"],
    headBranch: requireText(input.headBranch, `${prefix}.pr.headBranch`, 256),
    headOid: requireText(input.headOid, `${prefix}.pr.headOid`, 128),
    ...(input.headCommittedAt !== undefined ? { headCommittedAt: parseFiniteNumber(input.headCommittedAt, `${prefix}.pr.headCommittedAt`) } : {}),
    mergeableState: input.mergeableState as FactoryDeliveryLoopPullRequest["mergeableState"],
    autoMergeArmed: input.autoMergeArmed,
    checks,
    reviews,
    reviewThreads,
    ...(externalTeamsPending ? { externalTeamsPending } : {}),
  };
}

function parseIssueInputList(raw: unknown): FactoryDeliveryLoopIssueInput[] {
  if (!Array.isArray(raw)) {
    throw new Error("Factory delivery loop evaluate_tick 'issues' must be an array.");
  }
  if (raw.length > MAX_TICK_ISSUES) {
    throw new Error(`Factory delivery loop evaluate_tick accepts at most ${MAX_TICK_ISSUES} issues.`);
  }
  return raw.map((item, idx) => {
    const prefix = `issues[${idx}]`;
    const input = asRecord(item);
    if (!Array.isArray(input.labels)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.labels.`);
    }
    const labels = input.labels.map((label, lIdx) => {
      if (typeof label !== "string" || label.length > 128) {
        throw new Error(`Invalid Factory delivery loop ${prefix}.labels[${lIdx}].`);
      }
      return label;
    });
    if (!Array.isArray(input.blockedBy)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.blockedBy.`);
    }
    const blockedBy: FactoryDeliveryLoopBlockingIssueRef[] = input.blockedBy.map((ref, bIdx) => {
      const rec = asRecord(ref);
      return {
        id: requireText(rec.id, `${prefix}.blockedBy[${bIdx}].id`, 256),
        key: requireText(rec.key, `${prefix}.blockedBy[${bIdx}].key`, 64),
        state: parseState(rec.state, `${prefix}.blockedBy[${bIdx}].state`),
      };
    });
    if (typeof input.preflightStatus !== "string" || !VALID_PREFLIGHT_STATUSES.has(input.preflightStatus)) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.preflightStatus.`);
    }
    if (
      input.agentReviewVerdict !== undefined
      && input.agentReviewVerdict !== "approve"
      && input.agentReviewVerdict !== "request_changes"
    ) {
      throw new Error(`Invalid Factory delivery loop ${prefix}.agentReviewVerdict.`);
    }
    let autoMergeDisarmed: FactoryDeliveryLoopIssueInput["autoMergeDisarmed"];
    if (input.autoMergeDisarmed !== undefined) {
      const rec = asRecord(input.autoMergeDisarmed);
      autoMergeDisarmed = {
        prNumber: parseNonNegInt(rec.prNumber, `${prefix}.autoMergeDisarmed.prNumber`),
        ...(rec.previousHeadOid !== undefined
          ? { previousHeadOid: requireText(rec.previousHeadOid, `${prefix}.autoMergeDisarmed.previousHeadOid`, 128) }
          : {}),
        currentHeadOid: requireText(rec.currentHeadOid, `${prefix}.autoMergeDisarmed.currentHeadOid`, 128),
        reason: requireText(rec.reason, `${prefix}.autoMergeDisarmed.reason`, 1024),
        disarmedAt: parseFiniteNumber(rec.disarmedAt, `${prefix}.autoMergeDisarmed.disarmedAt`),
      };
    }
    let untrustedComments: FactoryDeliveryLoopIssueInput["untrustedComments"];
    if (input.untrustedComments !== undefined) {
      if (!Array.isArray(input.untrustedComments)) {
        throw new Error(`Invalid Factory delivery loop ${prefix}.untrustedComments.`);
      }
      untrustedComments = input.untrustedComments.map((comment, cIdx) => {
        const rec = asRecord(comment);
        if (rec.source !== "review" && rec.source !== "review_thread" && rec.source !== "issue_comment") {
          throw new Error(`Invalid Factory delivery loop ${prefix}.untrustedComments[${cIdx}].source.`);
        }
        if (typeof rec.quotedBody !== "string" || typeof rec.fencedData !== "string") {
          throw new Error(`Invalid Factory delivery loop ${prefix}.untrustedComments[${cIdx}].`);
        }
        return {
          authorLogin: requireText(rec.authorLogin, `${prefix}.untrustedComments[${cIdx}].authorLogin`, 128),
          ...(rec.prNumber !== undefined ? { prNumber: parseNonNegInt(rec.prNumber, `${prefix}.untrustedComments[${cIdx}].prNumber`) } : {}),
          source: rec.source,
          createdAt: parseFiniteNumber(rec.createdAt, `${prefix}.untrustedComments[${cIdx}].createdAt`),
          quotedBody: rec.quotedBody,
          fencedData: rec.fencedData,
        };
      });
    }
    return {
      id: requireText(input.id, `${prefix}.id`, 256),
      key: requireText(input.key, `${prefix}.key`, 64),
      title: requireText(input.title, `${prefix}.title`, 512),
      ...(input.description !== undefined
        ? {
          description: typeof input.description === "string" && input.description.length <= 16_384
            ? input.description
            : (() => {
              throw new Error(`Invalid Factory delivery loop ${prefix}.description.`);
            })(),
        }
        : {}),
      ...(input.source !== undefined
        ? {
          source: typeof input.source === "string" && VALID_SOURCES.has(input.source)
            ? input.source as FactoryDeliveryLoopIssueSource
            : (() => {
              throw new Error(`Invalid Factory delivery loop ${prefix}.source.`);
            })(),
        }
        : {}),
      ...(input.sourceTodoId !== undefined
        ? { sourceTodoId: requireText(input.sourceTodoId, `${prefix}.sourceTodoId`, 256) }
        : {}),
      ...(input.sourceThreadUrl !== undefined
        ? { sourceThreadUrl: requireText(input.sourceThreadUrl, `${prefix}.sourceThreadUrl`, 1024) }
        : {}),
      state: parseState(input.state, `${prefix}.state`),
      labels,
      ...(input.branchName !== undefined ? { branchName: requireText(input.branchName, `${prefix}.branchName`, 256) } : {}),
      ...(input.releasedAt !== undefined ? { releasedAt: parseFiniteNumber(input.releasedAt, `${prefix}.releasedAt`) } : {}),
      updatedAt: parseFiniteNumber(input.updatedAt, `${prefix}.updatedAt`),
      blockedBy,
      preflightStatus: input.preflightStatus as FactoryDeliveryLoopPreflightStatus,
      ...(input.pr !== undefined ? { pr: parsePullRequest(input.pr, prefix) } : {}),
      ...(input.owningThreadId !== undefined
        ? { owningThreadId: requireText(input.owningThreadId, `${prefix}.owningThreadId`, 1024) }
        : {}),
      ...(input.owningWorktreePath !== undefined
        ? { owningWorktreePath: requireText(input.owningWorktreePath, `${prefix}.owningWorktreePath`, 1024) }
        : {}),
      ...(input.worktreeCleanedUpAt !== undefined
        ? { worktreeCleanedUpAt: parseFiniteNumber(input.worktreeCleanedUpAt, `${prefix}.worktreeCleanedUpAt`) }
        : {}),
      ...(input.liveTask !== undefined ? { liveTask: parseLiveTask(input.liveTask, `${prefix}.liveTask`) } : {}),
      ...(input.lastCompletedTask !== undefined
        ? { lastCompletedTask: parseLiveTask(input.lastCompletedTask, `${prefix}.lastCompletedTask`) }
        : {}),
      ...(input.agentReviewedHeadOid !== undefined
        ? { agentReviewedHeadOid: requireText(input.agentReviewedHeadOid, `${prefix}.agentReviewedHeadOid`, 128) }
        : {}),
      ...(input.agentReviewVerdict !== undefined ? { agentReviewVerdict: input.agentReviewVerdict } : {}),
      ...(autoMergeDisarmed ? { autoMergeDisarmed } : {}),
      attempts: parseAttempts(input.attempts, prefix),
      ...(input.previousStateBeforeEscalation !== undefined
        ? { previousStateBeforeEscalation: parseState(input.previousStateBeforeEscalation, `${prefix}.previousStateBeforeEscalation`) }
        : {}),
      ...(untrustedComments ? { untrustedComments } : {}),
      ...(typeof input.dagBlocked === "boolean" ? { dagBlocked: input.dagBlocked } : {}),
      ...(input.dagBlockedReason !== undefined
        ? { dagBlockedReason: requireText(input.dagBlockedReason, `${prefix}.dagBlockedReason`, 512) }
        : {}),
      ...(Array.isArray(input.dagBlockerKeys)
        ? {
          dagBlockerKeys: input.dagBlockerKeys.map((key, kIdx) =>
            requireText(key, `${prefix}.dagBlockerKeys[${kIdx}]`, 128)),
        }
        : {}),
      ...(input.parentId !== undefined ? { parentId: requireText(input.parentId, `${prefix}.parentId`, 256) } : {}),
      ...(input.parentKey !== undefined ? { parentKey: requireText(input.parentKey, `${prefix}.parentKey`, 128) } : {}),
      ...(input.claimedBy !== undefined ? { claimedBy: requireText(input.claimedBy, `${prefix}.claimedBy`, 256) } : {}),
    };
  });
}

function parseBlockingRefs(raw: unknown, prefix: string): FactoryDeliveryLoopBlockingIssueRef[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid Factory delivery loop ${prefix}.`);
  }
  return raw.map((ref, idx) => {
    const rec = asRecord(ref);
    return {
      id: requireText(rec.id, `${prefix}[${idx}].id`, 256),
      key: requireText(rec.key, `${prefix}[${idx}].key`, 64),
      state: parseState(rec.state, `${prefix}[${idx}].state`),
    };
  });
}

function parseLocalItemInput(raw: unknown): FactoryDeliveryLoopLocalItemInput {
  const input = asRecord(raw);
  const id = requireText(input.id, "item.id", 256);
  const title = requireText(input.title, "item.title", 512);
  let source: "local_todo" | "local_brief" | undefined;
  if (input.source !== undefined) {
    if (input.source !== "local_todo" && input.source !== "local_brief") {
      throw new Error("Invalid Factory delivery loop item.source.");
    }
    source = input.source;
  }
  let labels: string[] | undefined;
  if (input.labels !== undefined) {
    if (!Array.isArray(input.labels)) {
      throw new Error("Invalid Factory delivery loop item.labels.");
    }
    labels = input.labels.map((label, idx) => {
      if (typeof label !== "string" || label.length > 128) {
        throw new Error(`Invalid Factory delivery loop item.labels[${idx}].`);
      }
      return label;
    });
  }
  let preflightStatus: FactoryDeliveryLoopPreflightStatus | undefined;
  if (input.preflightStatus !== undefined) {
    if (typeof input.preflightStatus !== "string" || !VALID_PREFLIGHT_STATUSES.has(input.preflightStatus)) {
      throw new Error("Invalid Factory delivery loop item.preflightStatus.");
    }
    preflightStatus = input.preflightStatus as FactoryDeliveryLoopPreflightStatus;
  }
  return {
    id,
    ...(input.key !== undefined ? { key: requireText(input.key, "item.key", 64) } : {}),
    title,
    ...(input.description !== undefined
      ? {
        description: typeof input.description === "string" && input.description.length <= 16_384
          ? input.description
          : (() => {
            throw new Error("Invalid Factory delivery loop item.description.");
          })(),
      }
      : {}),
    ...(source ? { source } : {}),
    ...(input.sourceTodoId !== undefined ? { sourceTodoId: requireText(input.sourceTodoId, "item.sourceTodoId", 256) } : {}),
    ...(input.sourceThreadUrl !== undefined ? { sourceThreadUrl: requireText(input.sourceThreadUrl, "item.sourceThreadUrl", 1024) } : {}),
    ...(input.state !== undefined ? { state: parseState(input.state, "item.state") } : {}),
    ...(labels ? { labels } : {}),
    ...(input.branchName !== undefined ? { branchName: requireText(input.branchName, "item.branchName", 256) } : {}),
    ...(input.blockedBy !== undefined ? { blockedBy: parseBlockingRefs(input.blockedBy, "item.blockedBy") } : {}),
    ...(preflightStatus ? { preflightStatus } : {}),
  };
}

function parseCommand(rawRequest: unknown): FactoryDeliveryLoopCommand {
  const input = asRecord(rawRequest);
  const action = requireText(input.action, "action", 64);
  const projectKey = requireText(input.projectKey, "projectKey", 512);

  switch (action) {
    case "snapshot":
      return {
        action: "snapshot",
        projectKey,
        linearTeamKey: optionalText(input.linearTeamKey, 64),
      };
    case "enroll":
      return {
        action: "enroll",
        projectKey,
        linearTeamKey: optionalText(input.linearTeamKey, 64),
        linearProjectId: optionalText(input.linearProjectId, 128),
      };
    case "set_enrolled":
      if (typeof input.enrolled !== "boolean") {
        throw new Error("set_enrolled requires a boolean 'enrolled' field.");
      }
      return { action: "set_enrolled", projectKey, enrolled: input.enrolled };
    case "set_mode":
      return { action: "set_mode", projectKey, mode: parseMode(input.mode) };
    case "set_preflight":
      if (typeof input.enabled !== "boolean") {
        throw new Error("set_preflight requires a boolean 'enabled' field.");
      }
      return { action: "set_preflight", projectKey, enabled: input.enabled };
    case "update_caps":
      return { action: "update_caps", projectKey, caps: parseCapsPatch(input.caps) };
    case "add_owner_login":
    case "remove_owner_login": {
      const login = requireText(input.login, "login", 64).replace(/^@/, "");
      if (!GITHUB_LOGIN_RE.test(login)) {
        throw new Error("GitHub login must contain 1-39 letters, digits, or hyphens.");
      }
      return { action, projectKey, login };
    }
    case "evaluate_tick":
      return {
        action: "evaluate_tick",
        projectKey,
        ...(input.issues !== undefined ? { issues: parseIssueInputList(input.issues) } : {}),
        ...(typeof input.dryRunOverride === "boolean" ? { dryRunOverride: input.dryRunOverride } : {}),
      };
    case "upsert_local_item":
      return {
        action: "upsert_local_item",
        projectKey,
        item: parseLocalItemInput(input.item),
      };
    case "transition_local_item":
      return {
        action: "transition_local_item",
        projectKey,
        issueId: requireText(input.issueId, "issueId", 256),
        nextState: parseState(input.nextState, "nextState"),
        ...(input.blockedBy !== undefined
          ? { blockedBy: parseBlockingRefs(input.blockedBy, "blockedBy") }
          : {}),
      };
    default:
      throw new Error(`Unsupported Factory delivery loop action '${action}'.`);
  }
}

function liveTaskSpecForAction(action: FactoryDeliveryLoopActionKind): {
  role: FactoryDeliveryLoopTaskRole;
  category: FactoryDeliveryLoopAttemptCategory | "preflight";
} | undefined {
  switch (action) {
    case "dispatch_preflight":
      return { role: "researcher", category: "preflight" };
    case "dispatch_implement":
      return { role: "builder", category: "implement" };
    case "dispatch_ci_fix":
      return { role: "fixer", category: "ci_fix" };
    case "dispatch_review_fix":
      return { role: "fixer", category: "review_fix" };
    case "dispatch_merge_queue_fix":
      return { role: "fixer", category: "merge_queue_fix" };
    case "dispatch_review":
      return { role: "reviewer", category: "reviewer_boot" };
    default:
      return undefined;
  }
}

function shortStableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

function hasLiveExecutionPorts(ports?: FactoryDeliveryLoopLivePorts): boolean {
  return Boolean(
    ports
    && (ports.disarmAutoMerge
      || ports.armAutoMerge
      || ports.dispatchTask
      || ports.interruptTask
      || ports.cancelTask
      || ports.cleanupWorktree
      || ports.transitionIssueState
      || ports.postEscalationComment),
  );
}

function applyPlannedActionToIssue(
  issue: FactoryDeliveryLoopIssueInput,
  planned: FactoryDeliveryLoopPlannedAction,
  now: number,
  dispatchMeta?: FactoryDeliveryLoopDispatchResult,
  dispatchSeq = 0,
): FactoryDeliveryLoopIssueInput {
  let preflightStatus = issue.preflightStatus;
  if (planned.action === "dispatch_preflight") {
    preflightStatus = "running";
  }

  const nextPr = issue.pr
    ? {
      ...issue.pr,
      autoMergeArmed: planned.disarmAutoMerge
        ? false
        : planned.action === "arm_auto_merge"
          ? true
          : issue.pr.autoMergeArmed,
    }
    : undefined;

  const autoMergeDisarmed = planned.autoMergeDisarmed
    ?? (planned.action === "arm_auto_merge" ? undefined : issue.autoMergeDisarmed);

  const previousStateBeforeEscalation = planned.action === "escalate"
    ? issue.state
    : planned.nextState !== "requires_human"
      ? undefined
      : issue.previousStateBeforeEscalation;

  const liveTaskSpec = !planned.deferredByTickCap ? liveTaskSpecForAction(planned.action) : undefined;
  const cancelledRunningTask = Boolean(planned.cancelTask);
  const dispatchedTaskId = liveTaskSpec
    ? (dispatchMeta?.taskId ?? `dl-${issue.id}-${planned.action}-${now}`)
    : undefined;
  const nextLiveTask: FactoryDeliveryLoopLiveTask | undefined = liveTaskSpec && dispatchedTaskId
    ? {
      taskId: dispatchedTaskId,
      runId: dispatchMeta?.runId ?? `${dispatchedTaskId}@${now}#${dispatchSeq}`,
      role: liveTaskSpec.role,
      category: planned.dispatchCategory ?? liveTaskSpec.category,
      startedAt: now,
      lastUpdatedAt: now,
      status: "running",
      ...(dispatchMeta?.hostLabel ? { hostLabel: dispatchMeta.hostLabel } : {}),
      ...(issue.pr?.headOid ? { targetHeadOid: issue.pr.headOid } : {}),
    }
    : (cancelledRunningTask || planned.action === "escalate")
      ? undefined
      : issue.liveTask;

  const nextLastCompletedTask: FactoryDeliveryLoopLiveTask | undefined = cancelledRunningTask && issue.liveTask
    ? {
      ...issue.liveTask,
      status: "cancelled",
      lastUpdatedAt: now,
      failureReason: planned.cancelTask!.reason,
      madeProgress: false,
    }
    : issue.lastCompletedTask;

  const cleanedUpWorktree = Boolean(planned.cancelTask?.cleanupWorktree || planned.cleanupWorktreeThreadId);
  const isWorktreeDispatch = Boolean(liveTaskSpec && isWorktreeBackedDeliveryLoopAction(planned.action));
  const nextOwningThreadId = cleanedUpWorktree
    ? undefined
    : isWorktreeDispatch
      ? (dispatchMeta?.owningThreadId ?? nextLiveTask?.taskId ?? issue.owningThreadId)
      : issue.owningThreadId;
  const nextOwningWorktreePath = cleanedUpWorktree
    ? undefined
    : isWorktreeDispatch
      ? (dispatchMeta?.owningWorktreePath ?? issue.owningWorktreePath)
      : issue.owningWorktreePath;
  const nextWorktreeCleanedUpAt = cleanedUpWorktree
    ? now
    : isWorktreeDispatch
      ? undefined
      : issue.worktreeCleanedUpAt;

  const changed = planned.nextState !== issue.state
    || preflightStatus !== issue.preflightStatus
    || planned.disarmAutoMerge
    || planned.action === "arm_auto_merge"
    || JSON.stringify(planned.nextAttempts) !== JSON.stringify(issue.attempts)
    || JSON.stringify(autoMergeDisarmed) !== JSON.stringify(issue.autoMergeDisarmed)
    || previousStateBeforeEscalation !== issue.previousStateBeforeEscalation
    || JSON.stringify(nextLiveTask) !== JSON.stringify(issue.liveTask)
    || JSON.stringify(nextLastCompletedTask) !== JSON.stringify(issue.lastCompletedTask)
    || nextOwningThreadId !== issue.owningThreadId
    || nextOwningWorktreePath !== issue.owningWorktreePath
    || nextWorktreeCleanedUpAt !== issue.worktreeCleanedUpAt;

  if (!changed) return issue;

  return {
    id: issue.id,
    key: issue.key,
    title: issue.title,
    ...(issue.description !== undefined ? { description: issue.description } : {}),
    ...(issue.source !== undefined ? { source: issue.source } : {}),
    ...(issue.sourceTodoId !== undefined ? { sourceTodoId: issue.sourceTodoId } : {}),
    ...(issue.sourceThreadUrl !== undefined ? { sourceThreadUrl: issue.sourceThreadUrl } : {}),
    state: planned.nextState,
    labels: issue.labels,
    ...(issue.branchName !== undefined ? { branchName: issue.branchName } : {}),
    ...(issue.releasedAt !== undefined ? { releasedAt: issue.releasedAt } : {}),
    updatedAt: now,
    blockedBy: issue.blockedBy,
    preflightStatus,
    ...(nextPr ? { pr: nextPr } : {}),
    ...(nextOwningThreadId ? { owningThreadId: nextOwningThreadId } : {}),
    ...(nextOwningWorktreePath ? { owningWorktreePath: nextOwningWorktreePath } : {}),
    ...(nextWorktreeCleanedUpAt !== undefined ? { worktreeCleanedUpAt: nextWorktreeCleanedUpAt } : {}),
    ...(nextLiveTask ? { liveTask: nextLiveTask } : {}),
    ...(nextLastCompletedTask ? { lastCompletedTask: nextLastCompletedTask } : {}),
    ...(issue.agentReviewedHeadOid ? { agentReviewedHeadOid: issue.agentReviewedHeadOid } : {}),
    ...(issue.agentReviewVerdict ? { agentReviewVerdict: issue.agentReviewVerdict } : {}),
    ...(autoMergeDisarmed ? { autoMergeDisarmed } : {}),
    attempts: planned.nextAttempts,
    ...(previousStateBeforeEscalation ? { previousStateBeforeEscalation } : {}),
    ...(issue.untrustedComments ? { untrustedComments: issue.untrustedComments } : {}),
    ...(issue.dagBlocked !== undefined ? { dagBlocked: issue.dagBlocked } : {}),
    ...(issue.dagBlockedReason !== undefined ? { dagBlockedReason: issue.dagBlockedReason } : {}),
    ...(issue.dagBlockerKeys !== undefined ? { dagBlockerKeys: issue.dagBlockerKeys } : {}),
    ...(issue.parentId !== undefined ? { parentId: issue.parentId } : {}),
    ...(issue.parentKey !== undefined ? { parentKey: issue.parentKey } : {}),
    ...(issue.claimedBy !== undefined ? { claimedBy: issue.claimedBy } : {}),
  };
}

export function createFactoryDeliveryLoopRuntime(
  options: FactoryDeliveryLoopRuntimeOptions,
): FactoryDeliveryLoopRuntime {
  const store = options.store ?? createFactoryDeliveryLoopStorage();
  const dagStore = options.dagStore;
  const now = options.now ?? Date.now;
  const liveExecutionAvailable = hasLiveExecutionPorts(options.ports);
  const pollIntervalMs = Math.max(100, options.schedulerPollIntervalMs ?? DEFAULT_SCHEDULER_POLL_INTERVAL_MS);
  const lastTickByProject = new Map<string, FactoryDeliveryLoopTickResult>();
  const lastSyncedIssuesByProject = new Map<string, FactoryDeliveryLoopIssueInput[]>();
  const lastScheduledAtByProject = new Map<string, number>();
  const inFlightByProject = new Set<string>();
  let dispatchRunSeq = 0;
  let schedulerTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let abortController = new AbortController();

  // Event-driven unblocking: invalidate cached project projections whenever the
  // persisted work-item DAG unblocks or cascades downstream dependents.
  const unsubscribeDag = dagStore?.subscribe((event) => {
    if (
      event.unblockedNodeIds.length > 0
      || event.cascadedNodes.length > 0
      || event.newlyBlockedNodeIds.length > 0
    ) {
      lastTickByProject.delete(event.projectKey);
      lastSyncedIssuesByProject.delete(event.projectKey);
    }
  });

  async function resolveConfig(projectKey: string, linearTeamKeyHint?: string): Promise<{
    config: FactoryDeliveryLoopConfig;
    linearConnected: boolean;
  }> {
    const stored = store.readConfig(projectKey);
    const policyTeamKey = linearTeamKeyHint ?? await options.readLinearTeamKey?.(projectKey);
    const effectiveTeamKey = stored?.linearTeamKey ?? policyTeamKey;
    const config = stored
      ? {
        ...stored,
        ...(effectiveTeamKey ? { linearTeamKey: effectiveTeamKey } : {}),
      }
      : defaultFactoryDeliveryLoopConfig(projectKey, {
        linearTeamKey: effectiveTeamKey,
        now: 0,
      });
    return {
      config,
      linearConnected: Boolean(effectiveTeamKey || stored?.enrolled),
    };
  }

  function requireLease(): void {
    if (!options.leaseHeld()) {
      throw new Error("Factory delivery loop mutations require the active owner profile lease.");
    }
  }

  function projectIssuesWithDag(
    projectKey: string,
    issues: FactoryDeliveryLoopIssueInput[],
  ): { issues: FactoryDeliveryLoopIssueInput[]; readyFrontIds?: string[] } {
    if (!dagStore) {
      return { issues };
    }
    const dagSnapshot = dagStore.getSnapshot(projectKey, { now: now() });
    if (dagSnapshot.nodes.length === 0) {
      return { issues };
    }
    const projected = projectDagReadinessOntoIssues({
      issues,
      nodes: dagSnapshot.nodes,
      edges: dagSnapshot.edges,
      now: now(),
    });
    return {
      issues: projected.issues,
      readyFrontIds: dagSnapshot.readyFrontIds,
    };
  }

  function buildSnapshot(
    projectKey: string,
    config: FactoryDeliveryLoopConfig,
    linearConnected: boolean,
    issues: FactoryDeliveryLoopIssueInput[],
    tick?: FactoryDeliveryLoopTickResult,
    readyFrontIdsOverride?: string[],
  ): FactoryDeliveryLoopSnapshot {
    let enrichedIssues = issues;
    let readyFrontIds = readyFrontIdsOverride;
    if (dagStore && readyFrontIds === undefined) {
      const projected = projectIssuesWithDag(projectKey, issues);
      enrichedIssues = projected.issues;
      readyFrontIds = projected.readyFrontIds;
    }
    return {
      projectKey,
      linearConnected,
      liveExecutionAvailable,
      config,
      issues: enrichedIssues,
      ...(tick ? { lastTick: tick } : {}),
      ...(readyFrontIds ? { readyFrontIds } : {}),
    };
  }

  async function evaluateTickInternal(input: {
    projectKey: string;
    issues?: readonly FactoryDeliveryLoopIssueInput[];
    dryRunOverride?: boolean;
  }): Promise<{ snapshot: FactoryDeliveryLoopSnapshot; tick: FactoryDeliveryLoopTickResult }> {
    const runSignal = abortController.signal;
    const initialResolved = await resolveConfig(input.projectKey);
    const persistedIssues = input.issues ? undefined : store.listIssues(input.projectKey);

    let currentIssues: FactoryDeliveryLoopIssueInput[];
    let syncWarnings: string[] = [];
    let hydratedFromSync = false;
    let fullLinearSync = false;
    let syncedReadyFrontIds: string[] | undefined;
    let commitDagSync: FactoryDeliveryLoopSyncResult["commitDagSync"];
    if (input.issues) {
      currentIssues = [...input.issues];
    } else if (options.syncProjectIssues) {
      // Never persist DAG mutations inside async syncProjectIssues: keep sync
      // strictly read-only until post-sync abort, config, lease, and warning checks pass.
      const synced = await options.syncProjectIssues({
        projectKey: input.projectKey,
        config: initialResolved.config,
        persistedIssues: persistedIssues ?? [],
        signal: runSignal,
        persistToDag: false,
      });
      currentIssues = [...synced.issues];
      syncWarnings = synced.warnings ? [...synced.warnings] : [];
      hydratedFromSync = true;
      fullLinearSync = synced.fullLinearSync === true;
      syncedReadyFrontIds = synced.readyFrontIds;
      commitDagSync = synced.commitDagSync;
    } else {
      const projected = projectIssuesWithDag(input.projectKey, persistedIssues ?? []);
      currentIssues = projected.issues;
      syncedReadyFrontIds = projected.readyFrontIds;
    }

    // Re-check abort/stop and re-read persisted config after async sync so stop(),
    // switching to dry_run, or unenrolling while sync was in flight cannot trigger
    // live side effects against stale config.
    if (hydratedFromSync && (stopped || runSignal.aborted)) {
      const abortError = new Error("Factory delivery loop runtime stopped while tick was in flight.");
      abortError.name = "AbortError";
      throw abortError;
    }
    const { config, linearConnected } = hydratedFromSync
      ? await resolveConfig(input.projectKey)
      : initialResolved;
    const effectiveDryRunOverride = input.dryRunOverride ?? (
      hydratedFromSync && (!config.enrolled || config.mode === "dry_run")
        ? true
        : undefined
    );

    const evaluatedAt = now();
    const rawTick = evaluateDeliveryLoopTick({
      config,
      issues: currentIssues,
      now: evaluatedAt,
      dryRunOverride: effectiveDryRunOverride,
    });
    const tick: FactoryDeliveryLoopTickResult = syncWarnings.length > 0
      ? {
        ...rawTick,
        controls: {
          ...rawTick.controls,
          ok: false,
          errors: [...rawTick.controls.errors, ...syncWarnings],
        },
      }
      : rawTick;

    // Dry run: zero side effects and zero SQLite commits.
    if (tick.dryRun) {
      lastTickByProject.set(input.projectKey, tick);
      if (hydratedFromSync) {
        lastSyncedIssuesByProject.set(input.projectKey, currentIssues);
      }
      return {
        snapshot: buildSnapshot(input.projectKey, config, linearConnected, currentIssues, tick, syncedReadyFrontIds),
        tick,
      };
    }

    // Live mode: require wired live ports and active owner lease BEFORE caching,
    // executing side effects, or persisting state.
    if (!liveExecutionAvailable) {
      throw new Error("Live delivery loop execution is not yet wired for this host; dry run is available.");
    }
    requireLease();

    // Fail closed in live mode when Linear/GitHub sync or task-status polling degraded:
    // never execute live side effects or persist mutations from stale snapshots.
    if (syncWarnings.length > 0) {
      lastTickByProject.set(input.projectKey, tick);
      return {
        snapshot: buildSnapshot(input.projectKey, config, linearConnected, currentIssues, tick, syncedReadyFrontIds),
        tick,
      };
    }

    // Commit hydrated tracker graph to the persisted DAG ONLY after post-sync
    // abort, config re-validation, active lease, and warning checks all pass.
    if (commitDagSync) {
      commitDagSync();
    }

    // Build persisted JSON diff index lazily ONLY in live mode so dry-run and degraded
    // ticks perform zero issue serialization work.
    const persistedById = new Map<string, string>();
    if (hydratedFromSync && persistedIssues) {
      for (const item of persistedIssues) {
        persistedById.set(item.id, JSON.stringify(item));
      }
    }

    const actionByIssueId = new Map<string, FactoryDeliveryLoopPlannedAction>();
    for (const action of tick.actions) {
      actionByIssueId.set(action.issueId, action);
    }

    const ports = options.ports;
    const appliedByIssueId = new Map<string, FactoryDeliveryLoopIssueInput>();
    const mutatedIssues: FactoryDeliveryLoopIssueInput[] = [];
    let firstPortError: unknown;
    let portsCompletedCleanly = false;
    try {
      for (const issue of currentIssues) {
        const planned = actionByIssueId.get(issue.id);
        if (!planned) {
          if (hydratedFromSync && persistedById.get(issue.id) !== JSON.stringify(issue)) {
            mutatedIssues.push(issue);
          }
          appliedByIssueId.set(issue.id, issue);
          continue;
        }
        let dispatchMeta: FactoryDeliveryLoopDispatchResult | undefined;
        let interruptSucceeded = false;
        let disarmSucceeded = false;
        let dispatchSucceeded = false;
        let transitionSucceeded = false;
        let issuePortError: unknown;

        if (ports) {
          try {
            // Mid-run cancellation and terminal worktree cleanup execute before
            // persisting cleared liveTask or owningThreadId.
            if (planned.cancelTask) {
              const cancelInput: FactoryDeliveryLoopCancelTaskInput = {
                projectKey: input.projectKey,
                issueId: issue.id,
                issueKey: issue.key,
                ...(issue.source ? { source: issue.source } : {}),
                taskId: planned.cancelTask.taskId,
                role: planned.cancelTask.role,
                category: planned.cancelTask.category,
                reason: planned.cancelTask.reason,
                cleanupWorktree: planned.cancelTask.cleanupWorktree,
                ...(planned.cancelTask.owningThreadId ? { owningThreadId: planned.cancelTask.owningThreadId } : {}),
                ...(issue.owningWorktreePath ? { owningWorktreePath: issue.owningWorktreePath } : {}),
              };
              if (ports.interruptTask) {
                await ports.interruptTask(cancelInput);
                interruptSucceeded = true;
                if (cancelInput.cleanupWorktree && cancelInput.owningThreadId && ports.cleanupWorktree) {
                  await ports.cleanupWorktree({
                    projectKey: input.projectKey,
                    issueId: issue.id,
                    issueKey: issue.key,
                    ...(issue.source ? { source: issue.source } : {}),
                    threadId: cancelInput.owningThreadId,
                    ...(issue.owningWorktreePath ? { worktreePath: issue.owningWorktreePath } : {}),
                    reason: cancelInput.reason,
                  });
                }
              } else if (ports.cancelTask) {
                await ports.cancelTask(cancelInput);
                interruptSucceeded = true;
              } else if (cancelInput.cleanupWorktree && cancelInput.owningThreadId && ports.cleanupWorktree) {
                await ports.cleanupWorktree({
                  projectKey: input.projectKey,
                  issueId: issue.id,
                  issueKey: issue.key,
                  ...(issue.source ? { source: issue.source } : {}),
                  threadId: cancelInput.owningThreadId,
                  ...(issue.owningWorktreePath ? { worktreePath: issue.owningWorktreePath } : {}),
                  reason: cancelInput.reason,
                });
              }
            } else if (planned.cleanupWorktreeThreadId && ports.cleanupWorktree) {
              await ports.cleanupWorktree({
                projectKey: input.projectKey,
                issueId: issue.id,
                issueKey: issue.key,
                ...(issue.source ? { source: issue.source } : {}),
                threadId: planned.cleanupWorktreeThreadId,
                ...(issue.owningWorktreePath ? { worktreePath: issue.owningWorktreePath } : {}),
                reason: planned.reason,
              });
            }

            // Exact-head safety: always disarm auto-merge BEFORE dispatching any fix
            // or persisting mutated state.
            if (planned.disarmAutoMerge && issue.pr && ports.disarmAutoMerge) {
              await ports.disarmAutoMerge({
                projectKey: input.projectKey,
                prNumber: issue.pr.number,
                headOid: issue.pr.headOid,
                reason: planned.autoMergeDisarmed?.reason ?? planned.reason,
              });
              disarmSucceeded = true;
            }

            const isDispatchAction = planned.action.startsWith("dispatch_") && !planned.deferredByTickCap;
            if (isDispatchAction && ports.dispatchTask) {
              // Dispatch BEFORE transitioning tracker state so a busy owning thread
              // or provider error never pollutes Linear state without a running turn.
              const result = await ports.dispatchTask({
                projectKey: input.projectKey,
                action: planned,
                issue,
              });
              if (result && typeof result === "object") {
                dispatchMeta = result;
              }
              dispatchSucceeded = true;
            }

            if (planned.nextState !== planned.state && ports.transitionIssueState) {
              await ports.transitionIssueState({
                projectKey: input.projectKey,
                issueId: issue.id,
                issueKey: issue.key,
                ...(issue.source ? { source: issue.source } : {}),
                ...(issue.sourceTodoId ? { sourceTodoId: issue.sourceTodoId } : {}),
                ...(config.linearTeamKey ? { teamKey: config.linearTeamKey } : {}),
                previousState: planned.state,
                nextState: planned.nextState,
                reason: planned.reason,
              });
              transitionSucceeded = true;
            }

            if (planned.action === "arm_auto_merge" && issue.pr && ports.armAutoMerge) {
              await ports.armAutoMerge({
                projectKey: input.projectKey,
                prNumber: issue.pr.number,
                headOid: issue.pr.headOid,
              });
            } else if (
              planned.action === "escalate"
              && planned.notifyEscalation !== false
              && ports.postEscalationComment
            ) {
              await ports.postEscalationComment({
                projectKey: input.projectKey,
                issueId: issue.id,
                issueKey: issue.key,
                ...(issue.source ? { source: issue.source } : {}),
                ...(issue.sourceTodoId ? { sourceTodoId: issue.sourceTodoId } : {}),
                reason: planned.reason,
              });
            }
          } catch (error) {
            issuePortError = error;
            if (firstPortError === undefined) {
              firstPortError = error;
            }
          }
        }

        if (issuePortError !== undefined) {
          // Persist crash-safe partial progress for this issue without starving
          // independent issues later in the tick:
          // 1. If dispatchTask already launched a turn before transitionIssueState failed,
          //    persist liveTask + owningThreadId so the next tick never double-dispatches.
          // 2. If interruptTask already stopped a turn before cleanupWorktree/escalation failed,
          //    persist cleared liveTask + lastClassifiedTaskId while preserving owningThreadId
          //    for cleanup retry so the next tick never charges our own interrupt as infra.
          if (dispatchSucceeded) {
            const nextDispatchSeq = !planned.deferredByTickCap && liveTaskSpecForAction(planned.action)
              ? ++dispatchRunSeq
              : 0;
            const partialPlan: FactoryDeliveryLoopPlannedAction = {
              ...planned,
              nextState: transitionSucceeded ? planned.nextState : issue.state,
              disarmAutoMerge: disarmSucceeded ? planned.disarmAutoMerge : false,
              ...(disarmSucceeded && planned.autoMergeDisarmed
                ? { autoMergeDisarmed: planned.autoMergeDisarmed }
                : { autoMergeDisarmed: undefined }),
            };
            const applied = applyPlannedActionToIssue(issue, partialPlan, evaluatedAt, dispatchMeta, nextDispatchSeq);
            if (applied !== issue) mutatedIssues.push(applied);
            appliedByIssueId.set(issue.id, applied);
          } else if (interruptSucceeded && planned.cancelTask) {
            const partialPlan: FactoryDeliveryLoopPlannedAction = {
              ...planned,
              nextState: transitionSucceeded ? planned.nextState : issue.state,
              disarmAutoMerge: disarmSucceeded ? planned.disarmAutoMerge : false,
              ...(disarmSucceeded && planned.autoMergeDisarmed
                ? { autoMergeDisarmed: planned.autoMergeDisarmed }
                : { autoMergeDisarmed: undefined }),
              cancelTask: {
                ...planned.cancelTask,
                cleanupWorktree: false,
              },
              cleanupWorktreeThreadId: undefined,
            };
            const applied = applyPlannedActionToIssue(issue, partialPlan, evaluatedAt);
            if (applied !== issue) mutatedIssues.push(applied);
            appliedByIssueId.set(issue.id, applied);
          } else {
            appliedByIssueId.set(issue.id, issue);
          }
          continue;
        }

        const nextDispatchSeq = !planned.deferredByTickCap && liveTaskSpecForAction(planned.action)
          ? ++dispatchRunSeq
          : 0;
        const applied = applyPlannedActionToIssue(issue, planned, evaluatedAt, dispatchMeta, nextDispatchSeq);
        const changed = applied !== issue
          || (hydratedFromSync && persistedById.get(applied.id) !== JSON.stringify(applied));
        if (changed) mutatedIssues.push(applied);
        appliedByIssueId.set(issue.id, applied);
      }
      portsCompletedCleanly = firstPortError === undefined;
    } finally {
      if (mutatedIssues.length > 0) {
        // Persist ONLY changed issues in 1 transaction (O(K) instead of O(N)); 0 commits when idle.
        store.saveIssuesBatch(input.projectKey, mutatedIssues);
        if (dagStore) {
          syncMutatedDeliveryLoopIssuesToDag({
            projectKey: input.projectKey,
            dagStore,
            issues: mutatedIssues,
            now: evaluatedAt,
          });
        }
      }
      if (portsCompletedCleanly && hydratedFromSync && fullLinearSync && syncWarnings.length === 0) {
        store.pruneIssuesNotIn?.(input.projectKey, currentIssues.map((item) => item.id));
      }
    }

    if (firstPortError !== undefined) {
      throw firstPortError;
    }

    const updatedIssues = currentIssues.map((issue) => appliedByIssueId.get(issue.id) ?? issue);
    lastTickByProject.set(input.projectKey, tick);
    lastSyncedIssuesByProject.delete(input.projectKey);

    return {
      snapshot: buildSnapshot(input.projectKey, config, linearConnected, updatedIssues, tick),
      tick,
    };
  }

  async function runScheduledSweep(): Promise<number> {
    if (stopped) return 0;
    let held: boolean;
    try {
      held = Boolean(options.leaseHeld());
    } catch (error) {
      options.onSchedulerError?.("*", error);
      return 0;
    }
    if (!held) return 0;
    let enrolledConfigs: FactoryDeliveryLoopConfig[];
    try {
      enrolledConfigs = store.listEnrolledConfigs?.() ?? [];
    } catch (error) {
      options.onSchedulerError?.("*", error);
      return 0;
    }
    if (enrolledConfigs.length === 0) return 0;

    let evaluatedCount = 0;
    for (const cfg of enrolledConfigs) {
      if (stopped) break;
      try {
        if (!options.leaseHeld()) break;
      } catch (error) {
        options.onSchedulerError?.(cfg.projectKey, error);
        break;
      }
      if (!cfg.enrolled) continue;
      if (inFlightByProject.has(cfg.projectKey)) continue;
      const lastRunAt = lastScheduledAtByProject.get(cfg.projectKey);
      const currentNow = now();
      if (lastRunAt !== undefined && currentNow - lastRunAt < cfg.tickIntervalMs) {
        continue;
      }

      inFlightByProject.add(cfg.projectKey);
      lastScheduledAtByProject.set(cfg.projectKey, currentNow);
      try {
        await evaluateTickInternal({ projectKey: cfg.projectKey });
        evaluatedCount += 1;
      } catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) {
          options.onSchedulerError?.(cfg.projectKey, error);
        }
      } finally {
        inFlightByProject.delete(cfg.projectKey);
      }
    }
    return evaluatedCount;
  }

  function start(): void {
    if (schedulerTimer) return;
    stopped = false;
    if (abortController.signal.aborted) {
      abortController = new AbortController();
    }
    schedulerTimer = setInterval(() => {
      void runScheduledSweep().catch((error) => {
        options.onSchedulerError?.("*", error);
      });
    }, pollIntervalMs);
    schedulerTimer.unref?.();
  }

  function stop(): void {
    stopped = true;
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = undefined;
    }
    unsubscribeDag?.();
    abortController.abort();
  }

  async function command(rawRequest: unknown): Promise<FactoryDeliveryLoopSnapshot> {
    const cmd = parseCommand(rawRequest);

    if (cmd.action === "snapshot") {
      const { config, linearConnected } = await resolveConfig(cmd.projectKey, cmd.linearTeamKey);
      const storedIssues = store.listIssues(cmd.projectKey);
      const baseIssues = config.mode === "dry_run" && lastSyncedIssuesByProject.has(cmd.projectKey)
        ? lastSyncedIssuesByProject.get(cmd.projectKey) ?? storedIssues
        : storedIssues;
      const projected = projectIssuesWithDag(cmd.projectKey, baseIssues);
      const cachedTick = lastTickByProject.get(cmd.projectKey) ?? (
        config.enrolled && projected.issues.length > 0
          ? evaluateDeliveryLoopTick({ config, issues: projected.issues, now: now(), dryRunOverride: true })
          : undefined
      );
      return buildSnapshot(
        cmd.projectKey,
        config,
        linearConnected,
        projected.issues,
        cachedTick,
        projected.readyFrontIds,
      );
    }

    if (cmd.action === "evaluate_tick") {
      if (inFlightByProject.has(cmd.projectKey)) {
        throw new Error(`A delivery loop tick is already running for project '${cmd.projectKey}'.`);
      }
      inFlightByProject.add(cmd.projectKey);
      try {
        const result = await evaluateTickInternal({
          projectKey: cmd.projectKey,
          issues: cmd.issues,
          dryRunOverride: cmd.dryRunOverride,
        });
        return result.snapshot;
      } finally {
        inFlightByProject.delete(cmd.projectKey);
      }
    }

    requireLease();
    const { config: current, linearConnected } = await resolveConfig(
      cmd.projectKey,
      cmd.action === "enroll" ? cmd.linearTeamKey : undefined,
    );
    const updatedAt = now();
    let nextConfig: FactoryDeliveryLoopConfig = current;

    switch (cmd.action) {
      case "enroll":
        nextConfig = {
          ...current,
          enrolled: true,
          // Opt-in ALWAYS enters dry run first, never straight to live.
          mode: "dry_run",
          ...(cmd.linearTeamKey ? { linearTeamKey: cmd.linearTeamKey } : {}),
          ...(cmd.linearProjectId ? { linearProjectId: cmd.linearProjectId } : {}),
          updatedAt,
        };
        break;
      case "set_enrolled":
        nextConfig = {
          ...current,
          enrolled: cmd.enrolled,
          mode: cmd.enrolled && !current.enrolled ? "dry_run" : current.mode,
          updatedAt,
        };
        break;
      case "set_mode":
        if (cmd.mode === "live" && !liveExecutionAvailable) {
          throw new Error("Live delivery loop execution is not yet wired for this host; dry run is available.");
        }
        if (!current.enrolled && cmd.mode === "live") {
          throw new Error("Enroll the project in dry run before switching to live mode.");
        }
        nextConfig = { ...current, mode: cmd.mode, updatedAt };
        break;
      case "set_preflight":
        nextConfig = { ...current, preflightEnabled: cmd.enabled, updatedAt };
        break;
      case "update_caps":
        nextConfig = {
          ...current,
          caps: {
            ...current.caps,
            ...cmd.caps,
            perTick: {
              ...current.caps.perTick,
              ...(cmd.caps.perTick ?? {}),
            },
          },
          updatedAt,
        };
        break;
      case "add_owner_login": {
        const lower = cmd.login.toLowerCase();
        const exists = current.ownerLogins.some((entry) => entry.toLowerCase() === lower);
        if (!exists) {
          nextConfig = {
            ...current,
            ownerLogins: [...current.ownerLogins, cmd.login],
            updatedAt,
          };
        }
        break;
      }
      case "remove_owner_login": {
        const lower = cmd.login.toLowerCase();
        const filtered = current.ownerLogins.filter((entry) => entry.toLowerCase() !== lower);
        if (filtered.length !== current.ownerLogins.length) {
          nextConfig = {
            ...current,
            ownerLogins: filtered,
            updatedAt,
          };
        }
        break;
      }
      case "upsert_local_item": {
        const existingList = store.listIssues(cmd.projectKey);
        const existing = existingList.find((entry) => entry.id === cmd.item.id);
        if (existing && !isLocalDeliveryLoopIssue(existing)) {
          throw new Error(
            `Factory delivery loop item '${cmd.item.id}' belongs to an external tracker (${existing.source ?? "linear"}) and cannot be mutated as a local work item.`,
          );
        }
        const defaultKey = cmd.item.key
          ?? existing?.key
          ?? `LOCAL-${shortStableHash(cmd.item.id)}`;
        const upserted: FactoryDeliveryLoopIssueInput = {
          ...(existing ?? {
            labels: [],
            blockedBy: [],
            preflightStatus: "skipped" as const,
            attempts: createEmptyDeliveryLoopAttempts(),
          }),
          id: cmd.item.id,
          key: defaultKey,
          title: cmd.item.title,
          ...(cmd.item.description !== undefined
            ? { description: cmd.item.description }
            : existing?.description !== undefined
              ? { description: existing.description }
              : {}),
          source: cmd.item.source ?? (existing?.source === "local_todo" || existing?.source === "local_brief"
            ? existing.source
            : "local_brief"),
          ...(cmd.item.sourceTodoId !== undefined
            ? { sourceTodoId: cmd.item.sourceTodoId }
            : existing?.sourceTodoId !== undefined
              ? { sourceTodoId: existing.sourceTodoId }
              : {}),
          ...(cmd.item.sourceThreadUrl !== undefined
            ? { sourceThreadUrl: cmd.item.sourceThreadUrl }
            : existing?.sourceThreadUrl !== undefined
              ? { sourceThreadUrl: existing.sourceThreadUrl }
              : {}),
          state: cmd.item.state ?? existing?.state ?? "backlog",
          labels: cmd.item.labels ?? existing?.labels ?? [],
          ...(cmd.item.branchName !== undefined
            ? { branchName: cmd.item.branchName }
            : existing?.branchName !== undefined
              ? { branchName: existing.branchName }
              : {}),
          blockedBy: cmd.item.blockedBy ?? existing?.blockedBy ?? [],
          preflightStatus: cmd.item.preflightStatus ?? existing?.preflightStatus ?? "skipped",
          updatedAt: existing?.updatedAt ?? updatedAt,
        };
        if (!existing || JSON.stringify(upserted) !== JSON.stringify(existing)) {
          const persisted = { ...upserted, updatedAt };
          store.saveIssuesBatch(cmd.projectKey, [persisted]);
          if (dagStore) {
            syncMutatedDeliveryLoopIssuesToDag({
              projectKey: cmd.projectKey,
              dagStore,
              issues: [persisted],
              now: updatedAt,
            });
          }
          lastSyncedIssuesByProject.delete(cmd.projectKey);
        }
        break;
      }
      case "transition_local_item": {
        const existingList = store.listIssues(cmd.projectKey);
        const existing = existingList.find((entry) => entry.id === cmd.issueId);
        if (!existing) {
          throw new Error(`Factory delivery loop item '${cmd.issueId}' was not found for project '${cmd.projectKey}'.`);
        }
        if (!isLocalDeliveryLoopIssue(existing)) {
          throw new Error(
            `Factory delivery loop item '${cmd.issueId}' belongs to an external tracker (${existing.source ?? "linear"}) and cannot be transitioned as a local work item.`,
          );
        }
        const updated: FactoryDeliveryLoopIssueInput = {
          ...existing,
          state: cmd.nextState,
          ...(cmd.blockedBy !== undefined ? { blockedBy: cmd.blockedBy } : {}),
          updatedAt: existing.updatedAt,
        };
        if (JSON.stringify(updated) !== JSON.stringify(existing)) {
          const persisted = { ...updated, updatedAt };
          store.saveIssuesBatch(cmd.projectKey, [persisted]);
          if (dagStore) {
            syncMutatedDeliveryLoopIssuesToDag({
              projectKey: cmd.projectKey,
              dagStore,
              issues: [persisted],
              now: updatedAt,
            });
          }
          lastSyncedIssuesByProject.delete(cmd.projectKey);
        }
        break;
      }
    }

    if (cmd.action !== "upsert_local_item" && cmd.action !== "transition_local_item") {
      store.saveConfig(nextConfig);
    }
    if (cmd.action === "enroll" || cmd.action === "set_enrolled" || cmd.action === "set_mode") {
      lastScheduledAtByProject.delete(cmd.projectKey);
      if (schedulerTimer && nextConfig.enrolled) {
        void runScheduledSweep().catch((error) => {
          options.onSchedulerError?.(cmd.projectKey, error);
        });
      }
    }
    const storedIssues = store.listIssues(cmd.projectKey);
    const baseIssues = nextConfig.mode === "dry_run" && lastSyncedIssuesByProject.has(cmd.projectKey)
      ? lastSyncedIssuesByProject.get(cmd.projectKey) ?? storedIssues
      : storedIssues;
    const projected = projectIssuesWithDag(cmd.projectKey, baseIssues);
    const tick = nextConfig.enrolled && projected.issues.length > 0
      ? evaluateDeliveryLoopTick({ config: nextConfig, issues: projected.issues, now: updatedAt, dryRunOverride: true })
      : undefined;
    if (tick) lastTickByProject.set(cmd.projectKey, tick);
    else lastTickByProject.delete(cmd.projectKey);

    return buildSnapshot(
      cmd.projectKey,
      nextConfig,
      linearConnected || nextConfig.enrolled,
      projected.issues,
      tick,
      projected.readyFrontIds,
    );
  }

  return {
    command,
    evaluateTick: evaluateTickInternal,
    start,
    stop,
    runScheduledSweep,
  };
}
