import type { OwnerThreadIdentity } from "./thread-storage.js";

export const AGENT_REVIEW_LIMIT = 3;

export type OperatorReviewInput = { turnId: string; observedAt?: number };
type ReviewAttempt = { turnId: string; diff?: string };

export type AgentReviewAdmission = OwnerThreadIdentity & ReviewAttempt & {
  /** True when the claiming turn itself is a genuine non-review-fix operator turn. */
  isOperatorTurn?: boolean;
};
type AgentReviewBudgetWindow = {
  /** Last genuine operator turn that cleared or anchored this window. */
  operatorTurnId?: string;
  attempts: ReviewAttempt[];
  /**
   * True once a review-fix or merge-conflict repair turn runs (or any turn
   * addresses a review finding). Blocks non-operator `start_review` calls
   * until a genuine non-review-fix operator turn rearms the budget.
   */
  lockedAfterRepair?: true;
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
  recordAgentReviewRepair(thread: OwnerThreadIdentity, turnId?: string): void;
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
 * first (undoing any review it queued before addressing a finding), then lock
 * non-operator `start_review` calls until the next genuine operator turn.
 */
export function recordAgentReviewRepair(
  current: AgentReviewBudget | undefined,
  turnId?: string,
): AgentReviewBudget | undefined {
  if (turnId && current?.operatorTurnId === turnId && current.beforeOperatorTurn) {
    return { ...current.beforeOperatorTurn, lockedAfterRepair: true };
  }
  if (current?.lockedAfterRepair) return undefined;
  return { ...budgetWindow(current), lockedAfterRepair: true };
}

function effectiveWindow(
  current: AgentReviewBudget | undefined,
  request: Pick<AgentReviewAdmission, "turnId" | "isOperatorTurn">,
): { attempts: ReviewAttempt[]; lockedAfterRepair: boolean } {
  if (!current) return { attempts: [], lockedAfterRepair: false };
  if (request.isOperatorTurn && (current.attempts.length > 0 || current.lockedAfterRepair)
    && budgetOperatorTurnId(current) !== request.turnId) {
    return { attempts: [], lockedAfterRepair: false };
  }
  return { attempts: current.attempts, lockedAfterRepair: Boolean(current.lockedAfterRepair) };
}

export function canClaimAgentReview(
  current: AgentReviewBudget | undefined,
  request: Pick<AgentReviewAdmission, "turnId" | "diff" | "isOperatorTurn">,
): AgentReviewRefusal | undefined {
  return reviewRefusal(effectiveWindow(current, request), request);
}

function reviewRefusal(
  window: { attempts: ReviewAttempt[]; lockedAfterRepair: boolean },
  request: ReviewAttempt,
): AgentReviewRefusal | undefined {
  if (window.attempts.some(({ turnId }) => turnId === request.turnId)) return "duplicate_turn";
  if (window.attempts.length >= AGENT_REVIEW_LIMIT) return "limit";
  if (window.lockedAfterRepair) return "after_repair";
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
    ...(operatorTurnId ? { operatorTurnId } : {}),
    attempts: [...window.attempts, { turnId: request.turnId, ...(request.diff ? { diff: request.diff } : {}) }],
    ...(beforeOperatorTurn ? { beforeOperatorTurn } : {}),
  };
}
