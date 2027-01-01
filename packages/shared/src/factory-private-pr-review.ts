import type {
  AppServerBackendKind,
  AppServerReviewFinding,
} from "./contracts/normalized-app-server";

export type FactoryPrivatePrReviewVerdict = "clear" | "findings" | "inconclusive";

export type FactoryPrivatePrReviewResult =
  | FactoryPrivatePrReviewVerdict
  | "failed"
  | "cancelled"
  | "refused";

export type FactoryPrivatePrReviewStatus =
  | "started"
  | "already_running"
  | "already_reviewed"
  | "stale_head"
  | "held"
  | "uncertain"
  | FactoryPrivatePrReviewResult;

export type FactoryReviewEvidenceKind =
  | "managed_review"
  | "ad_hoc_opinion"
  | "partial_or_invalid";

export type FactoryPrivatePrReviewSelectionSource =
  | "project_review_rule"
  | "project_review_default"
  | "project_review_fallback"
  | "held";

export type FactoryPrivatePrReviewSkippedRoute = {
  source: "rule" | "review" | "fallback";
  ruleId?: string;
  index?: number;
  backend?: AppServerBackendKind;
  model?: string;
  effort?: string;
  reason: string;
};

/**
 * Explicit structured review intent and requested-vs-actual model/effort
 * provenance recorded with every private contributor PR review attempt.
 */
export type FactoryPrivatePrReviewModelEvidence = {
  /** Structured role intent — always "review" (never a generic follow-up). */
  role: "review";
  /** Authorized project model slot used ("review" or "fallback"). */
  slot?: "review" | "fallback";
  selectionSource: FactoryPrivatePrReviewSelectionSource;
  selectionReason: string;
  ruleId?: string;
  chosenIndex?: number;
  /** Opaque verified account/plan digest checked at selection and dispatch. */
  accountRef?: string;
  /** Verified project setup model-plan digest checked at selection and dispatch. */
  planDigest?: string;
  requestedBackend?: AppServerBackendKind;
  requestedModel?: string;
  requestedEffort?: string;
  actualBackend?: AppServerBackendKind;
  actualModel?: string;
  actualEffort?: string;
  skipped?: FactoryPrivatePrReviewSkippedRoute[];
};

export type FactoryPrivatePrReviewFinding = {
  title: string;
  body?: string;
  priority?: number;
  category?: AppServerReviewFinding["category"];
  codeLocation?: AppServerReviewFinding["code_location"];
};

/**
 * Durable owner-local record of an operator-requested private review-only
 * managed review for a pull request with no owning PwrAgent thread.
 *
 * Only `result === "clear"` is valid settled evidence covering the exact
 * `headOid`. `result === "findings"` is valid managed review evidence with
 * open findings (not settled). All other outcomes never satisfy coverage.
 */
export type FactoryPrivatePrReviewRecord = {
  id: string;
  projectKey: string;
  /** Canonical `owner/repo` slug on github.com. */
  repository: string;
  prNumber: number;
  prUrl: string;
  /** Exact reviewed head commit SHA (lowercase). */
  headOid: string;
  /** Exact base tip commit SHA (lowercase). */
  baseOid: string;
  /** Verified unique merge-base commit SHA (lowercase). */
  mergeBaseOid: string;
  /** True when GitHub reported a cross-repository fork PR. */
  isFork: boolean;
  runtimeId: string;
  reviewerThreadId?: string;
  turnId?: string;
  result?: FactoryPrivatePrReviewResult;
  /** Validated summary excerpt (present only for valid `clear` or `findings`). */
  summary?: string;
  /** Validated findings (present only for valid `findings`). */
  findings?: FactoryPrivatePrReviewFinding[];
  /** Structured review role intent, selection reason, and requested vs actual model/effort. */
  modelEvidence?: FactoryPrivatePrReviewModelEvidence;
  createdAt: number;
  updatedAt: number;
};

export function isValidSettledPrivatePrReview(
  record: Pick<FactoryPrivatePrReviewRecord, "result" | "findings"> | undefined,
): boolean {
  return record?.result === "clear" && (!record.findings || record.findings.length === 0);
}

export function isValidManagedPrivatePrReview(
  record: Pick<FactoryPrivatePrReviewRecord, "result" | "findings"> | undefined,
): boolean {
  if (!record) return false;
  if (record.result === "clear") return !record.findings || record.findings.length === 0;
  return record.result === "findings" && Array.isArray(record.findings) && record.findings.length > 0;
}
