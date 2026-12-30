import type { OwnerThreadIdentity } from "./thread-storage.js";

export const AGENT_REVIEW_LIMIT = 3;

export type OperatorReviewInput = { turnId: string; observedAt?: number };
type ReviewAttempt = {
  turnId: string;
  diff?: string;
  /** Canonical destination PRs. A new head changes the diff, never the identity. */
  pullRequestKeys?: readonly string[];
};

export type AgentReviewAdmission = OwnerThreadIdentity & ReviewAttempt & {
  /** True when the claiming turn itself is a genuine non-review-fix operator turn. */
  isOperatorTurn?: boolean;
  /** Owner-verified repairs that merged before this new PR opened. Never persisted as authority. */
  mergedRepairKeys?: readonly string[];
  /** Resolve historical keys at claim time, including renames learned during the forge read. */
  canonicalizePrKey?: (key: string) => string;
};
type ReviewClaim = Omit<AgentReviewAdmission, keyof OwnerThreadIdentity>;
type AgentReviewBudgetWindow = {
  /** Last genuine operator turn that cleared or anchored this window. */
  operatorTurnId?: string;
  attempts: ReviewAttempt[];
  /**
   * True once a review-fix or merge-conflict repair turn runs (or any turn
   * addresses a review finding). Only a genuine non-review-fix operator
   * turn clears this lock and rearms the budget.
   */
  lockedAfterRepair?: true;
  /** Absent on legacy locks and repairs without reliable PR provenance. Those lock the whole thread. */
  repairedPullRequestKeys?: readonly string[];
};
export type AgentReviewBudget = AgentReviewBudgetWindow & {
  /** Legacy field written by older builds; read as fallback for `operatorTurnId`. */
  operatorInput?: { turnId: string; observedAt: number };
  /** One previous window in case the new operator turn fixes a finding. */
  beforeOperatorTurn?: AgentReviewBudgetWindow;
};
export type AgentReviewRefusal =
  | "duplicate_turn"
  | "duplicate_diff"
  | "limit"
  | "review_fix_turn"
  | "after_repair"
  | "already_reviewed";

export interface AgentReviewAdmissionStore {
  readAgentReviewBudget(thread: OwnerThreadIdentity): AgentReviewBudget | undefined;
  claimAgentReview(request: AgentReviewAdmission): AgentReviewRefusal | undefined;
  rearmAgentReviews(thread: OwnerThreadIdentity, operatorInput: OperatorReviewInput): void;
  recordAgentReviewRepair(
    thread: OwnerThreadIdentity,
    turnId?: string,
    pullRequestKeys?: readonly string[],
    canonicalizePrKey?: (key: string) => string,
  ): void;
}

/** The budget and the status cache can have observed different repository names. */
export function reviewRepairStatusKeys(keys: readonly string[], canonicalizePrKey?: (key: string) => string): readonly string[] {
  return canonicalizePrKey ? [...new Set([...keys, ...keys.map(canonicalizePrKey)])] : keys;
}

function budgetOperatorTurnId(current: AgentReviewBudget | undefined): string | undefined {
  return current?.operatorTurnId ?? current?.operatorInput?.turnId;
}

function budgetWindow(current: AgentReviewBudget | undefined): AgentReviewBudgetWindow {
  const operatorTurnId = budgetOperatorTurnId(current);
  return {
    ...(operatorTurnId ? { operatorTurnId } : {}),
    attempts: current?.attempts ?? [],
    ...(current?.lockedAfterRepair ? { lockedAfterRepair: true as const } : {}),
    ...(current?.repairedPullRequestKeys ? { repairedPullRequestKeys: current.repairedPullRequestKeys } : {}),
  };
}

/**
 * Persist a new boundary only when it clears attempts or a repair lock that
 * could survive a restart. Rearming keys off the distinct operator turn ID
 * rather than wall clock timestamps, so same-millisecond turns and backward
 * NTP steps still rearm, and re-observing the same operator turn never clears
 * its own attempt.
 */
export function rearmAgentReviewBudget(
  current: AgentReviewBudget | undefined,
  operatorInput: OperatorReviewInput,
): AgentReviewBudget | undefined {
  if (!current?.attempts.length && !current?.lockedAfterRepair) return undefined;
  if (budgetOperatorTurnId(current) === operatorInput.turnId) return undefined;
  return { operatorTurnId: operatorInput.turnId, attempts: [], beforeOperatorTurn: budgetWindow(current) };
}

/**
 * Record a review-fix or merge-conflict repair turn on the thread. If the turn
 * had just rearmed the budget as an operator turn, restore the earlier window
 * first (undoing any review it queued before addressing a finding). Repairs
 * accumulate. An unattributed repair can widen a scoped lock, never narrow it.
 */
export function recordAgentReviewRepair(
  current: AgentReviewBudget | undefined,
  turnId?: string,
  pullRequestKeys?: readonly string[],
): AgentReviewBudget | undefined {
  const restore = turnId && current?.operatorTurnId === turnId ? current.beforeOperatorTurn : undefined;
  const previous = restore ?? budgetWindow(current);
  const { repairedPullRequestKeys: existing, ...window } = previous;
  const scoped = pullRequestKeys?.length && (!previous.lockedAfterRepair || existing?.length);
  const keys = scoped ? [...new Set([...(existing ?? []), ...pullRequestKeys])] : undefined;
  if (!restore && previous.lockedAfterRepair && keys?.length === existing?.length) return undefined;
  return { ...window, lockedAfterRepair: true, ...(keys ? { repairedPullRequestKeys: keys } : {}) };
}

/** The set the owner must prove merged before admitting a first review of a new PR. */
export function requiredReviewMerges(
  window: AgentReviewBudgetWindow,
  pullRequestKeys: readonly string[] | undefined,
  canonicalizePrKey: (key: string) => string = (key) => key,
): readonly string[] | undefined {
  const repaired = window.repairedPullRequestKeys;
  if (!window.lockedAfterRepair || !repaired?.length || pullRequestKeys?.length !== 1) return undefined;
  const key = pullRequestKeys[0] && canonicalizePrKey(pullRequestKeys[0]);
  const samePr = (previous: string) => canonicalizePrKey(previous) === key;
  if (!key || repaired.some(samePr) || window.attempts.some((attempt) => attempt.pullRequestKeys?.some(samePr))) return undefined;
  return repaired;
}

function effectiveWindow(
  current: AgentReviewBudget | undefined,
  request: Pick<AgentReviewAdmission, "turnId" | "isOperatorTurn">,
): AgentReviewBudgetWindow {
  if (!current) return { attempts: [] };
  if (request.isOperatorTurn && (current.attempts.length > 0 || current.lockedAfterRepair)
    && budgetOperatorTurnId(current) !== request.turnId) {
    return { attempts: [] };
  }
  return budgetWindow(current);
}

export function canClaimAgentReview(
  current: AgentReviewBudget | undefined,
  request: ReviewClaim,
): AgentReviewRefusal | undefined {
  return reviewRefusal(effectiveWindow(current, request), request);
}

function reviewRefusal(
  window: AgentReviewBudgetWindow,
  request: ReviewClaim,
): AgentReviewRefusal | undefined {
  if (window.attempts.some(({ turnId }) => turnId === request.turnId)) return "duplicate_turn";
  if (window.attempts.length >= AGENT_REVIEW_LIMIT) return "limit";
  if (window.lockedAfterRepair) {
    const { canonicalizePrKey } = request;
    const required = requiredReviewMerges(window, request.pullRequestKeys, canonicalizePrKey);
    if (!required || !request.mergedRepairKeys) return "after_repair";
    const merged = new Set(canonicalizePrKey ? request.mergedRepairKeys.map(canonicalizePrKey) : request.mergedRepairKeys);
    if (!required.every((key) => merged.has(canonicalizePrKey?.(key) ?? key))) return "after_repair";
  }
  if (request.diff && window.attempts.some(({ diff }) => diff === request.diff)) return "duplicate_diff";
  return undefined;
}

export function claimAgentReviewBudget(
  current: AgentReviewBudget | undefined,
  request: AgentReviewAdmission,
): AgentReviewBudget | AgentReviewRefusal {
  const window = effectiveWindow(current, request);
  const refusal = reviewRefusal(window, request);
  if (refusal) return refusal;
  const operatorTurnId = request.isOperatorTurn
    ? request.turnId
    : budgetOperatorTurnId(current);
  const beforeOperatorTurn = request.isOperatorTurn && (
    request.turnId === budgetOperatorTurnId(current) ? current?.beforeOperatorTurn : budgetWindow(current)
  );
  return {
    ...window,
    ...(operatorTurnId ? { operatorTurnId } : {}),
    attempts: [...window.attempts, {
      turnId: request.turnId,
      ...(request.diff ? { diff: request.diff } : {}),
      ...(request.pullRequestKeys ? { pullRequestKeys: request.pullRequestKeys } : {}),
    }],
    ...(beforeOperatorTurn ? { beforeOperatorTurn } : {}),
  };
}
