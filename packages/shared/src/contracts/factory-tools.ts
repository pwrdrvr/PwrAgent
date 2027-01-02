import type { FactoryPortfolioRead, FactoryPortfolioWrite } from "../factory-portfolio";
import type { FactoryExecutionTarget } from "../factory-placement";
import type { FactoryWorkflowStep } from "../factory-workflow";
import type {
  AppServerBackendKind,
  ThreadIdentifier,
} from "./normalized-app-server";
import type {
  OperatorFocusFactory,
  OperatorFocusFactoryMode,
  OperatorFocusSnapshot,
} from "./star-map-tools";
import { OPERATOR_FOCUS_FACTORY_MODES } from "./star-map-tools";

export const PWRAGENT_FACTORY_OPERATION_NAMES = [
  "read_factory_portfolio",
  "manage_factory_portfolio",
  "read_factory_project_setup",
  "configure_factory_project_workflow",
  "read_factory_state",
  "read_factory_pr_evidence",
  "focus_factory_item",
  "assess_factory_pr",
  "prepare_factory_pr",
  "merge_factory_pr",
  "schedule_factory_merge_after_ready",
  "review_factory_pr",
] as const;

export type PwrAgentFactoryOperationName =
  (typeof PWRAGENT_FACTORY_OPERATION_NAMES)[number];

export const PWRAGENT_FACTORY_ERROR_CODES = [
  "invalid_arguments",
  "factory_not_open",
  "focus_required",
  "focus_mismatch",
  "stale_head",
  "ci_not_green",
  "review_required",
  "policy_blocked",
  "provider_unavailable",
  "not_found",
  "ui_not_available",
  "navigation_timeout",
  "forbidden",
  "internal_error",
] as const;

export type PwrAgentFactoryErrorCode =
  (typeof PWRAGENT_FACTORY_ERROR_CODES)[number];

export const FACTORY_MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type FactoryMergeMethod = (typeof FACTORY_MERGE_METHODS)[number];

export const FACTORY_ADVANCE_DIRECTIONS = ["next", "previous"] as const;
export type FactoryAdvanceDirection = (typeof FACTORY_ADVANCE_DIRECTIONS)[number];

export type ReadFactoryStateToolArgs = {
  projectKey?: string;
  repository?: string;
  includeTodos?: boolean;
  includeBacklog?: boolean;
  includeFleet?: boolean;
  refresh?: boolean;
  limit?: number;
};

export type ReadFactoryPrEvidenceToolArgs = {
  projectKey?: string;
  repository?: string;
  prNumber?: number;
  refresh?: boolean;
};

export const FACTORY_TODO_FOCUS_UNAVAILABLE =
  "Factory Backlog has no individual card selection. Open Backlog with mode=backlog or read cards with read_factory_state.";

export type FocusFactoryItemToolArgs = {
  projectKey?: string;
  repository?: string;
  mode?: OperatorFocusFactoryMode;
  prNumber?: number;
  todoId?: string;
  advance?: FactoryAdvanceDirection;
};

export type AssessFactoryPrToolArgs = {
  projectKey?: string;
  repository?: string;
  prNumber?: number;
  outcome?: string;
  refresh?: boolean;
};

export type PrepareFactoryPrToolArgs = {
  projectKey?: string;
  repository?: string;
  prNumber?: number;
  instructions: string;
  skills?: string[];
  createIsolatedWorktree?: boolean;
};

export type MergeFactoryPrToolArgs = {
  repository: string;
  prNumber: number;
  expectedHeadSha: string;
  method?: FactoryMergeMethod;
  confirmedPrNumber?: number;
  confirmedTitle?: string;
};

export type ScheduleFactoryMergeAfterReadyToolArgs = {
  /** Pin a verified low-risk decision through dispatch. This can only narrow admission. */
  lowRiskOnly?: true;
  projectKey?: string;
  repository?: string;
  prNumber?: number;
  expectedHeadSha?: string;
  instructions: string;
  skills?: string[];
  method?: FactoryMergeMethod;
  createIsolatedWorktree?: boolean;
};

/**
 * Start a managed independent review of a Factory PR in the thread that owns
 * it, locally or on a connected peer, or an operator-requested private
 * review-only run for an ownerless contributor PR. Never starts an
 * implementation thread, enables repairs, posts, approves, schedules, or merges.
 */
export type ReviewFactoryPrToolArgs = {
  projectKey?: string;
  repository?: string;
  prNumber?: number;
  expectedHeadSha?: string;
  /**
   * Explicitly request a private, review-only managed review in isolation for
   * a pull request with no owning PwrAgent thread.
   */
  privateReviewOnly?: boolean;
  /**
   * Operator-acknowledged uncertain private review attempt ID to abandon before
   * starting a fresh private review. Never cancels a live running attempt.
   */
  recoverUncertainAttemptId?: string;
};

export type ConfigureFactoryProjectWorkflowArgs =
  | ({ projectKey: string; action: "set_models"; expectedRevision: string; preview?: boolean; expectedPlanDigest?: string }
    & import("../factory-workflow").FactoryModelSelection)
  | { projectKey: string; action: "assign_workflow"; workflowId: string; steps?: FactoryWorkflowStep[];
      openPrAuthority?: import("../factory-workflow").FactoryOpenPrAuthority;
      expectedRevision?: string; preview?: boolean; automation?: Omit<import("../factory-workflow").FactoryProjectAutomation, "jevMaxUsd" | "turnMaxUsd" | "codingBudgetMode"> }
  | { projectKey: string; action: "enroll_dry_run"; linearTeamKey?: string; linearProjectId?: string }
  | { projectKey: string; action: "set_linear_scope"; linearTeamKey?: string | null; linearProjectId?: string | null }
  | {
    projectKey: string;
    action: "set_atlassian_scope";
    atlassianSite?: string | null;
    atlassianProjectKey?: string | null;
    atlassianJql?: string | null;
  }
  | { projectKey: string; action: "adopt_current_thread"; issueKeys: string[] }
  | { projectKey: string; action: "set_worktree_pool_size"; worktreePoolSize: number }
  | { projectKey: string; action: "purge_worktree_pool" }
  | {
    projectKey: string;
    action: "set_item_placement";
    issueId: string;
    executionTarget: FactoryExecutionTarget | null;
    pinnedInstanceId?: string;
    pinnedHostLabel?: string;
    /** Moves the item off this unreachable machine, accepting that its work may still exist there. */
    takeoverFromInstanceId?: string;
    /** Uses a machine despite battery, metered network, or an upcoming departure. */
    ignoreSoftAvailability?: boolean;
  };

export type PwrAgentFactoryToolArgsByOperation = {
  read_factory_portfolio: FactoryPortfolioRead;
  manage_factory_portfolio: FactoryPortfolioWrite;
  read_factory_project_setup: { projectKey: string };
  configure_factory_project_workflow: ConfigureFactoryProjectWorkflowArgs;
  read_factory_state: ReadFactoryStateToolArgs;
  read_factory_pr_evidence: ReadFactoryPrEvidenceToolArgs;
  focus_factory_item: FocusFactoryItemToolArgs;
  assess_factory_pr: AssessFactoryPrToolArgs;
  prepare_factory_pr: PrepareFactoryPrToolArgs;
  merge_factory_pr: MergeFactoryPrToolArgs;
  schedule_factory_merge_after_ready: ScheduleFactoryMergeAfterReadyToolArgs;
  review_factory_pr: ReviewFactoryPrToolArgs;
};

export type PwrAgentFactoryToolArgs<
  TOperation extends PwrAgentFactoryOperationName = PwrAgentFactoryOperationName,
> = PwrAgentFactoryToolArgsByOperation[TOperation];

export type FocusFactoryItemToolData = {
  focus: OperatorFocusSnapshot;
  actionSummary: string;
};

export type PwrAgentFactoryContext = {
  now?: number;
  caller?: {
    backend: AppServerBackendKind;
    threadId: ThreadIdentifier;
    /** Trusted dispatch metadata, never supplied in tool arguments. */
    turnId?: string;
  };
};

export type PwrAgentFactoryRequest<
  TOperation extends PwrAgentFactoryOperationName = PwrAgentFactoryOperationName,
> = {
  [TOperationKey in TOperation]: {
    operation: TOperationKey;
    context: PwrAgentFactoryContext;
    args: PwrAgentFactoryToolArgs<TOperationKey>;
  };
}[TOperation];

export type PwrAgentFactoryResponse<TData = Record<string, unknown>> =
  | {
      ok: true;
      data: TData;
    }
  | {
      ok: false;
      error: {
        code: PwrAgentFactoryErrorCode;
        message: string;
      };
    };

/**
 * Main -> FactoryWindow: an Agent (typically Director Voice) asked Factory
 * to switch project or view, focus PR #N in the Decision Drawer, or
 * advance to the next item in the queue. FactoryWindow publishes
 * the updated OperatorFocusSnapshot before answering exactly once.
 */
export type FactoryUiCommand = {
  requestId: string;
  kind: "focus_item";
  args: FocusFactoryItemToolArgs;
};

export type FactoryUiCommandInput = Omit<FactoryUiCommand, "requestId">;

export type FactoryUiCommandResult = {
  requestId: string;
  kind: "focus_item";
  response: PwrAgentFactoryResponse<FocusFactoryItemToolData>;
};

const MAX_FACTORY_TEXT = 500;
export const MAX_FACTORY_QUEUE_PRS = 200;

function isBoundedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_FACTORY_TEXT;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isOperatorFocusFactory(value: unknown): value is OperatorFocusFactory {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (!OPERATOR_FOCUS_FACTORY_MODES.includes(candidate.mode as OperatorFocusFactoryMode)) return false;
  if (candidate.projectKey !== undefined && !isBoundedString(candidate.projectKey)) return false;
  if (candidate.repository !== undefined && !isBoundedString(candidate.repository)) return false;
  if (candidate.focusedTodoId !== undefined && !isBoundedString(candidate.focusedTodoId)) return false;
  if (candidate.queuePrNumbers !== undefined) {
    if (
      !Array.isArray(candidate.queuePrNumbers)
      || candidate.queuePrNumbers.length > MAX_FACTORY_QUEUE_PRS
      || !candidate.queuePrNumbers.every((num) => isPositiveSafeInt(num))
    ) {
      return false;
    }
  }
  if (candidate.queueSummary !== undefined) {
    if (!candidate.queueSummary || typeof candidate.queueSummary !== "object" || Array.isArray(candidate.queueSummary)) {
      return false;
    }
    const qs = candidate.queueSummary as Record<string, unknown>;
    if (
      !isNonNegativeSafeInt(qs.readyCount)
      || !isNonNegativeSafeInt(qs.cantUndoCount)
      || !isNonNegativeSafeInt(qs.blockedCount)
      || !isNonNegativeSafeInt(qs.needsReviewCount)
      || !isNonNegativeSafeInt(qs.backgroundCount)
    ) {
      return false;
    }
    if (
      qs.readyPrNumbers !== undefined
      && (!Array.isArray(qs.readyPrNumbers) || qs.readyPrNumbers.length > MAX_FACTORY_QUEUE_PRS || !qs.readyPrNumbers.every((num) => isPositiveSafeInt(num)))
    ) {
      return false;
    }
    if (
      qs.needsYouPrNumbers !== undefined
      && (!Array.isArray(qs.needsYouPrNumbers) || qs.needsYouPrNumbers.length > MAX_FACTORY_QUEUE_PRS || !qs.needsYouPrNumbers.every((num) => isPositiveSafeInt(num)))
    ) {
      return false;
    }
  }
  if (candidate.focusedPr !== undefined) {
    if (!candidate.focusedPr || typeof candidate.focusedPr !== "object" || Array.isArray(candidate.focusedPr)) {
      return false;
    }
    const pr = candidate.focusedPr as Record<string, unknown>;
    if (!isPositiveSafeInt(pr.number)) return false;
    if (pr.url !== undefined && !isBoundedString(pr.url)) return false;
    if (pr.headSha !== undefined && !isBoundedString(pr.headSha)) return false;
    if (pr.baseSha !== undefined && !isBoundedString(pr.baseSha)) return false;
    if (pr.title !== undefined && (typeof pr.title !== "string" || pr.title.length > MAX_FACTORY_TEXT)) return false;
  }
  return true;
}

export function isFactoryUiCommandResult(value: unknown): value is FactoryUiCommandResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<FactoryUiCommandResult>;
  if (typeof candidate.requestId !== "string" || !candidate.requestId || candidate.kind !== "focus_item") {
    return false;
  }
  const response = candidate.response;
  if (!response || typeof response !== "object") return false;
  if (response.ok === true) {
    const data = response.data as Partial<FocusFactoryItemToolData> | undefined;
    if (!data || typeof data !== "object") return false;
    if (typeof data.actionSummary !== "string" || data.actionSummary.length > MAX_FACTORY_TEXT) return false;
    const focus = data.focus as Partial<OperatorFocusSnapshot> | undefined;
    return Boolean(focus && focus.view === "factory" && isOperatorFocusFactory(focus.factory));
  }
  if (response.ok === false) {
    const error = response.error;
    return Boolean(
      error
      && typeof error === "object"
      && PWRAGENT_FACTORY_ERROR_CODES.includes(error.code as PwrAgentFactoryErrorCode)
      && typeof error.message === "string"
      && error.message.length <= 2000,
    );
  }
  return false;
}
