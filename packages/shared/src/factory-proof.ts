import type { FactoryPrMergeableState } from "./factory-autopilot";
import type { FactoryProjectProjection, FactoryProjectPullRequest } from "./factory-projection";
import type { FactoryReviewCoverageSummary } from "./factory-review-coverage";

export interface FactoryRollbackInput {
  changedFiles: readonly string[];
  body?: string;
}

export interface FactoryBlastRadiusInput {
  changedFiles: readonly string[];
  additions?: number;
  deletions?: number;
  alwaysHumanMatches?: readonly string[];
}

export interface FactoryUserSummaryInput {
  title: string;
  body?: string;
  areas?: readonly string[];
}

export interface FactoryRollback {
  kind: "clean_revert" | "careful_migration" | "irreversible_ops";
  label: string;
  reason: string;
}

export interface FactoryBlastRadius {
  totalFiles: number;
  additions: number;
  deletions: number;
  logicFiles: number;
  testFiles: number;
  docFiles: number;
  areas: string[];
  sensitiveFlags: string[];
  alwaysHumanMatches: string[];
}

export interface FactoryQueueInput {
  lifecycle: FactoryProjectPullRequest["lifecycle"];
  draft: boolean;
  headOid?: string;
  checks: "passed" | "pending" | "failed" | "absent";
  checksHeadOid?: string;
  reviewCoverage?: FactoryReviewCoverageSummary;
  mergeableState: FactoryPrMergeableState;
  openFindings: number;
  runningTurn: boolean;
  managedReviewRunning?: boolean;
  alwaysHumanMatches: readonly string[];
  rollbackKind: FactoryRollback["kind"];
  awaitingApproval?: boolean;
  postMergeFailure?: boolean;
  queueEvicted?: boolean;
  ownerOffline?: boolean;
}

export interface FactoryQueueDecision {
  bucket: "ready_to_land" | "needs_you" | "background";
  reasonKind?: "cant_undo" | "blocked" | "needs_review";
  reasonLabel: string;
  priority: number;
}

export interface FactoryPullRequestAction {
  projectKey: string;
  prNumber: number;
  prUrl: string;
  expectedHeadOid: string;
}

export interface FactoryMergeRequest extends FactoryPullRequestAction {
  method?: "squash" | "merge" | "rebase";
}

export type BatchMergeCandidate = FactoryPullRequestAction;
export interface BatchMergeHeldItem {
  projectKey: string;
  prNumber: number;
  reason: string;
}
export type FactoryBatchItem = FactoryQueueInput & Omit<BatchMergeCandidate, "expectedHeadOid">;
export interface FactoryBatchMergePlan {
  eligible: BatchMergeCandidate[];
  held: BatchMergeHeldItem[];
  summaryLine: string;
}

export type FactoryActionFailure = {
  ok: false;
  code: "invalid_request" | "unavailable" | "draft" | "closed" | "conflicts"
    | "queued" | "not_draft" | "merge_unconfirmed";
  message: string;
} | {
  ok: false;
  code: "head_changed";
  currentHeadOid: string;
  message: string;
};
export type FactoryReadyResult = FactoryActionFailure | { ok: true; prNumber: number; headOid: string };
export type FactoryMergeResult = FactoryActionFailure | { ok: true; prNumber: number; headOid: string; mergeCommitSha: string };

export interface FactoryProjectsBatchRequest {
  projects: Array<{ projectKey: string; repository?: string }>;
  waitForReviewCoverage?: boolean;
}

export type FactoryProjectsBatchResult = Array<
  { projectKey: string; ok: true; projection: FactoryProjectProjection }
  | { projectKey: string; ok: false; message: string }
>;
