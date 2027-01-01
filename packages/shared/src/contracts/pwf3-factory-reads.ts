import type { FactoryPeerPrStatesResponse } from "../factory-projection";
import type { FactoryPeerLocalItemsResponse } from "../factory-workflow";
import { decimal, nil } from "./pwf3-history-entry";
import { array, bool, enumeration as one, integer, literal as lit, optional as opt, refine, struct as row, text, u53, union, type Schema } from "./pwf3-schema";
import { backend } from "./pwf3-navigation-fields";
import { keyed } from "./pwf3-selected-detail";

// Fixed, append-only field numbers. No implicit expansion when a desktop type grows.
const label = text(32768);

export const factoryPeerLocalItemsRequest = row({
  repositoryKeys: array(label, 1024),
  deliveryOwnership: opt(lit(true)),
  recovery: opt(lit(true)),
  verifyThread: opt(row({ backend, threadId: label })),
});

const peerFields = row({
  instanceId: label,
  instanceLabel: label,
  status: opt(label),
});

const factoryLocalGitSummary = row({
  dirtyFiles: u53,
  localDeliveryBranchReady: opt(bool),
  dirtyAdditions: u53,
  dirtyDeletions: u53,
  untrackedFiles: u53,
  unpushedCommits: u53,
  baseAheadCommitCount: opt(u53),
  baseBehindCommitCount: opt(u53),
  isBehindBase: opt(bool),
  rebaseInProgress: opt(bool),
  conflictedFiles: opt(array(label, 1024)),
  changedFiles: opt(array(label, 1024)),
  baseTipCommit: opt(label),
  branchAdditions: opt(u53),
  branchDeletions: opt(u53),
});

const findingsEntryFields = row({
  id: label,
  title: label,
  priority: opt(integer(-2147483648, 2147483647)),
});

const factoryLocalReviewState = row({
  status: one("none", "running", "open", "clean"),
  baseOid: opt(label),
  reviewedHeadOid: opt(label),
  open: u53,
  rounds: u53,
  headOid: opt(label),
  reviewId: opt(label),
  findings: opt(array(findingsEntryFields, 1024)),
});

const pauseScopeFields = row({
  baseOid: label,
  policyKey: label,
});

const factoryWorkflowStep = row({
  id: label,
  kind: one("commit", "review", "prompt", "rebase", "open_pr", "verify", "land_local"),
  label,
  badge: opt(label),
  gate: one("auto", "pause", "ask", "auto_draft", "auto_ready"),
  enabled: opt(bool),
  when: opt(one("always", "logic")),
  text: opt(label),
  snippetId: opt(label),
  autoCommitIdleMin: opt(union(nil, u53)),
  resolveFindings: opt(bool),
  fixRounds: opt(u53),
  draft: opt(bool),
});

const badgeAppliedFields = row({
  label,
  stale: bool,
  headOid: label,
});

const factoryPlannedStep = (recovery: boolean) => row({
  pauseScope: opt(pauseScopeFields),
  step: factoryWorkflowStep,
  phase: one("pre_pr", "post_pr"),
  status: one("running", "done", "current", "blocked", "skipped", "pending"),
  subLabel: opt(label),
  blockedReason: opt(label),
  stale: opt(bool),
  badgeApplied: opt(badgeAppliedFields),
  ...(recovery && { currentFailure: opt(label) }),
});

const factoryLocalDisposition = (recovery: boolean) => row({
  lane: one("pre_pr", "needs_you"),
  reasonRank: union(lit(1), lit(2)),
  pill: label,
  pillKind: one("running", "blocked", "decision", "paused"),
  reasonLine: label,
  auto: bool,
  nextStep: opt(factoryPlannedStep(recovery)),
  pausedAfter: opt(factoryPlannedStep(recovery)),
});

const factoryLocalBadge = row({
  stepId: label,
  stepLabel: label,
  label,
  stale: bool,
  headOid: label,
});

const commandsEntryFields = row({
  command: label,
  exitCode: integer(-2147483648, 4294967295),
  outputDigest: label,
});

const factoryVerificationEvidence = row({
  claimId: label,
  commands: array(commandsEntryFields, 1024),
  signature: label,
});

const factoryWorkflowCompletedStep = row({
  stepId: label,
  headOid: label,
  baseOid: opt(label),
  patchIds: opt(array(label, 1024)),
  policyKey: opt(label),
  reviewedHeadOid: opt(label),
  verification: opt(factoryVerificationEvidence),
  badge: opt(label),
  at: u53,
  turnId: opt(label),
  reviewId: opt(label),
  model: opt(label),
  fallback: opt(label),
  spendUsd: opt(decimal),
  detail: opt(label),
  prNumber: opt(u53),
  prUrl: opt(label),
});

const claimFields = row({
  claimId: label,
  planDigest: label,
  projectKey: label,
  worktreePath: label,
  branch: label,
  baseBranch: label,
  headOid: label,
  baseOid: label,
  policyKey: label,
  approved: opt(bool),
});

const factoryWorkflowRunningStep = (recovery: boolean) => row({
  stepId: label,
  startedAt: u53,
  turnId: opt(label),
  manualActionId: opt(label),
  claim: opt(claimFields),
  ...(recovery && { uxHold: opt(label), quotaHold: opt(label) }),
});

const failedFields = row({
  stepId: label,
  headOid: opt(label),
  baseOid: opt(label),
  policyKey: opt(label),
  reason: label,
  at: u53,
});

const factoryWorkflowResumedGate = (recovery: boolean) => row({
  baseOid: opt(label),
  policyKey: opt(label),
  stepId: label,
  headOid: label,
  at: u53,
  ...(recovery && { skipped: opt(bool) }),
});

const attemptFields = (recovery: boolean) => row({
  role: one("review", "investigation", "repair"),
  turnId: label,
  model: label,
  reasoningEffort: opt(label),
  reservedUsd: decimal,
  ...(recovery && { provider: opt(label) }),
  ...(recovery && { unlimitedCoding: opt(bool) }),
});

const factoryWorkflowLogEntry = (recovery: boolean) => row({
  attempt: opt(attemptFields(recovery)),
  at: u53,
  stepId: label,
  stepLabel: label,
  event: one("skipped", "started", "passed", "failed", "gate_resumed", "note"),
  headOid: opt(label),
  badge: opt(label),
  detail: opt(label),
});

const factoryWorkflowRun = (recovery: boolean) => row({
  threadId: label,
  backend,
  workflowId: label,
  done: array(factoryWorkflowCompletedStep, 1024),
  running: opt(factoryWorkflowRunningStep(recovery)),
  failed: opt(failedFields),
  resumedGates: array(factoryWorkflowResumedGate(recovery), 1024),
  heldUntil: opt(u53),
  log: opt(array(factoryWorkflowLogEntry(recovery), 1024)),
  updatedAt: u53,
});

const factoryContinuationMergedPrSummary = row({
  prKey: label,
  prNumber: u53,
  prUrl: opt(label),
  title: opt(label),
  headSha: opt(label),
  baseBranch: opt(label),
  mergedAt: opt(u53),
});

const factoryContinuationPlanSummary = row({
  cardId: label,
  cardTitle: label,
  cardKey: opt(label),
  totalSteps: u53,
  completedSteps: u53,
  remainingSteps: u53,
  nextSteps: array(label, 1024),
});

const factoryPostMergeContinuationProjection = row({
  status: one("paused", "failed", "ready"),
  trigger: one("plan_steps", "opted_in_loop"),
  mergedPr: factoryContinuationMergedPrSummary,
  plan: opt(factoryContinuationPlanSummary),
  loopEnabled: bool,
  pausedUntil: opt(u53),
  waveCount: u53,
  stranded: opt(bool),
  autoEligible: bool,
  lastError: opt(label),
});

const itemKey = refine(label, "local thread", v => v.startsWith("thread:")) as Schema<`thread:${string}`>;
const factoryLocalItem = (recovery: boolean) => row({
  key: itemKey,
  projectKey: label,
  projectLabel: label,
  repositoryKey: opt(label),
  ownerProjectKey: opt(label),
  backend,
  threadId: label,
  threadRef: label,
  title: label,
  model: opt(label),
  harnessLabel: opt(label),
  peer: opt(peerFields),
  worktreePath: opt(label),
  branch: opt(label),
  detached: bool,
  baseBranch: label,
  headOid: opt(label),
  agentRunning: bool,
  lastTurnSummary: opt(label),
  lastActivityAt: u53,
  idleSinceAt: opt(u53),
  snoozedUntil: opt(u53),
  git: factoryLocalGitSummary,
  review: factoryLocalReviewState,
  workflowId: label,
  workflowName: label,
  policyKey: opt(label),
  prMode: one("early", "late", "local"),
  localLandingWarning: opt(label),
  plan: array(factoryPlannedStep(recovery), 1024),
  disposition: factoryLocalDisposition(recovery),
  badges: array(factoryLocalBadge, 1024),
  run: opt(factoryWorkflowRun(recovery)),
  continuation: opt(factoryPostMergeContinuationProjection),
  continuationLoopEnabled: opt(bool),
  ...(recovery && { canSkipPrompt: opt(bool) }),
});

const factoryRepoPullRequest = row({
  number: u53,
  repositoryKey: opt(label),
  url: opt(label),
  title: opt(label),
  headBranch: opt(label),
  issueReferences: opt(array(label, 1024)),
});

const factoryRepoThread = row({
  threadRef: label,
  title: label,
  hostLabel: label,
  status: one("active", "idle", "offline"),
  worktreePath: opt(label),
  adoptionAllowed: opt(bool),
  branches: array(label, 1024),
  issueReferences: array(label, 1024),
  pullRequests: array(factoryRepoPullRequest, 1024),
});

export const factoryPeerLocalItemsResponse = (recovery: boolean): Schema<FactoryPeerLocalItemsResponse> => row({
  items: array(factoryLocalItem(recovery), 4096),
  truncated: opt(bool),
  deliveryOwnership: opt(keyed(array(factoryRepoThread, 1024))),
});

const repositoryFields = row({
  host: lit("github.com"),
  owner: label,
  name: label,
});

const factoryPeerPrSubject = row({
  number: u53,
  headOid: opt(label),
  baseOid: opt(label),
});

export const factoryPeerPrStatesRequest = row({
  repository: repositoryFields,
  pullRequests: array(factoryPeerPrSubject, 1024),
});

const factoryLinkedThreadSummary = row({
  threadRef: label,
  updatedAt: opt(u53),
  running: bool,
  snoozed: bool,
  snoozedUntil: opt(u53),
  settled: bool,
  instanceId: opt(label),
  instanceLabel: opt(label),
  peerStatus: opt(one("disabled", "listening", "connecting", "handshaking", "connected", "degraded", "rejected", "revoked", "disconnected")),
  title: opt(label),
  harnessLabel: opt(label),
});

const factoryReviewCoverageSummary = row({
  mode: one("substantial", "exact_head"),
  verdict: one("covered", "needs_review"),
  reasonCode: one("open_findings", "exact_head", "rebase_only", "docs_only", "tests_only", "docs_and_tests_only", "decision_model_covered", "no_review", "strict_head_moved", "diff_unavailable", "policy_path", "sensitive_change", "outside_reviewed_scope", "delta_too_large", "agent_running", "decision_model_pending", "decision_model_rejected", "decision_model_unavailable"),
  reason: label,
  reviewedHead: opt(label),
  currentHead: opt(label),
  judgedBy: one("pending", "exact", "deterministic", "decision_model"),
});

const prMergeQueueStatus = row({
  kind: one("merge_queue", "merge_train"),
  state: one("queued", "group_checks_running", "merging", "unmergeable", "removed", "not_queued", "merged_by_queue"),
  position: opt(u53),
  enqueuedAt: opt(u53),
  removedAt: opt(u53),
  removedReason: opt(one("checks_failed", "checks_timed_out", "merge_conflict", "other")),
  removedReasonText: opt(label),
});

const factoryLocalPullRequestState = row({
  threads: array(factoryLinkedThreadSummary, 1024),
  agentRunning: bool,
  snoozed: bool,
  snoozedUntil: opt(u53),
  settled: bool,
  managedReview: opt(one("running", "settled", "open_findings")),
  openReviewFindings: opt(u53),
  reviewCoverage: opt(factoryReviewCoverageSummary),
  mergeable: opt(one("mergeable", "conflicting", "unknown")),
  mergeQueueState: opt(one("queued", "group_checks_running", "merging", "unmergeable", "removed")),
  mergeQueue: opt(prMergeQueueStatus),
  checksStillRunning: opt(bool),
  labels: opt(array(label, 1024)),
});

export const factoryPeerPrStatesResponse: Schema<FactoryPeerPrStatesResponse> = row({
  states: keyed(factoryLocalPullRequestState),
});
