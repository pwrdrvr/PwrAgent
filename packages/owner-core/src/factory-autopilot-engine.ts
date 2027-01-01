import { randomUUID } from "node:crypto";
import {
  factoryRunMatchesRepository,
  type FactoryApprovalRecord,
  type FactoryAutopilotProjectSnapshot,
  type FactoryConditionalMergeGate,
  type FactoryObserveEntry,
  type FactoryObserveStepKind,
  type FactoryObserveSummary,
  type FactoryObserveSummaryRow,
  type FactoryPolicy,
  type FactoryPrMergeableState,
  type FactoryReviewComment,
  type FactoryRiskBand,
  type FactoryRun,
  type FactoryRunSource,
  type FactoryRunStep,
  type FactoryTriageResult,
  type FactoryVerificationEvidence,
} from "@pwragent/shared/factory-autopilot";
import type { FactoryDayCost } from "@pwragent/shared/factory-budget";
import { sensitiveKind } from "@pwragent/shared/factory-landing-risk";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import type { FactoryReviewTriageSnapshot } from "@pwragent/shared/factory-review-triage";
import {
  buildStewardUndoNote,
  deduplicateReviewFindings,
  type FactoryReviewFindingInput,
} from "./factory-autopilot-review";
import { readFactoryCost } from "./factory-day-cost";
import { evaluateSeats, matchAlwaysHumanPaths } from "./factory-policy";
import { invalidateReviewTriageOnHeadAdvance } from "./factory-review-triage";

export type FactoryAutopilotSideEffect =
  | { kind: "start_spec"; runId: string }
  | { kind: "start_builder"; runId: string }
  | { kind: "start_verifier"; runId: string; headOid: string; commands: string[]; uiPaths: string[] }
  | {
    kind: "start_review";
    runId: string;
    headOid: string;
    previousHeadOid?: string;
    round: number;
    diffScope: "full_diff" | "new_diff";
    postedFindingKeys: string[];
  }
  | {
    kind: "start_auto_fix";
    runId: string;
    headOid: string;
    round: number;
    findingKeys: string[];
    findings: Array<{ key: string; path?: string; line?: number; severity: "blocker" | "important" | "nit"; summary: string }>;
    comments: FactoryReviewComment[];
  }
  | { kind: "enqueue"; runId: string; prNumber: number; headOid: string; baseOid?: string }
  | { kind: "run_post_merge"; runId: string; prNumber: number; mergeCommitOid?: string }
  | { kind: "record_revert_eval"; runId: string; revertCommitOid: string; revertSubject: string; revertBody?: string };

export interface FactoryAutopilotStore {
  readRun(projectKey: string, runId: string): FactoryRun | undefined;
  readRunBySource(projectKey: string, sourceKey: string): FactoryRun | undefined;
  listRuns(projectKey: string, limit?: number): FactoryRun[];
  listRunsByPrNumber?(prNumber: number, limit?: number, repository?: string): FactoryRun[];
  listRunsUpdatedSince?(projectKey: string, sinceMs: number): FactoryRun[];
  listActiveConditionalMergeRuns?(limit?: number): FactoryRun[];
  iterateActiveConditionalMergeRuns?(): Iterable<FactoryRun>;
  saveRunAndObserveEntries(
    previousRevision: number | undefined,
    nextRun: FactoryRun,
    newObserveEntries: readonly FactoryObserveEntry[],
  ): void;
  deleteRuns?(projectKey: string, runIds: readonly string[]): number;
  listObserveEntries(projectKey: string, sinceMs: number, limit?: number): FactoryObserveEntry[];
  resolveObserveEntry(
    projectKey: string,
    entryId: string,
    outcome: { personAction: string; agreed: boolean; reverted?: boolean; resolvedAt: number },
  ): FactoryObserveEntry | undefined;
}

export interface FactoryAutopilotGuardState {
  /** Factory's cost for the project today, held launch reservations included. */
  todaySpendUsd: number;
  /** The daily limit in force now. Without it, the limit saved when the run started applies. */
  dailySpendCapUsd?: number;
  activeRunCount: number;
  handsOff?: boolean;
  mergeHeld?: boolean;
  forgeAutomationPaused?: boolean;
  operatorLandingOnly?: boolean;
}

export interface FactoryAutopilotTransitionResult {
  run: FactoryRun;
  changed: boolean;
  effects: FactoryAutopilotSideEffect[];
  observeEntries: FactoryObserveEntry[];
}

export type FactoryRunEvent =
  | {
    kind: "agent_claimed_done";
    stage: FactoryRun["stage"];
    message?: string;
  }
  | {
    kind: "triage_completed";
    result: FactoryTriageResult;
    at: number;
  }
  | {
    kind: "spec_drafted";
    specPrUrl?: string;
    openQuestions?: number;
    threadRef?: string;
    at: number;
  }
  | {
    kind: "spec_approved";
    actor: string;
    actorKind: "human" | "agent";
    at: number;
  }
  | {
    kind: "pr_observed";
    repository?: string;
    prNumber: number;
    prUrl: string;
    title?: string;
    headOid?: string;
    baseOid?: string;
    effectiveMode?: FactoryPolicy["autopilot"]["mode"];
    filesIncomplete?: boolean;
    mergeCommitOid?: string;
    draft?: boolean;
    firstParty?: boolean;
    lifecycle?: "open" | "closed" | "merged";
    mergeableState?: FactoryPrMergeableState;
    changedFiles?: string[];
    checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
    reviewDecision?: "approved" | "changes_requested" | "review_required";
    queuedInMergeQueue?: boolean;
    at: number;
  }
  | {
    kind: "verifier_completed";
    headOid: string;
    passed: boolean;
    artifacts: FactoryVerificationEvidence["artifacts"];
    detail: string;
    threadRef?: string;
    spendUsd?: number;
    at: number;
  }
  | {
    kind: "review_completed";
    headOid: string;
    reviewId: string;
    findings: FactoryReviewFindingInput[];
    threadRef?: string;
    spendUsd?: number;
    at: number;
  }
  | {
    kind: "review_triage_completed";
    headOid: string;
    triage: FactoryReviewTriageSnapshot;
    at: number;
  }
  | {
    kind: "review_comments_observed";
    headOid: string;
    comments: FactoryReviewComment[];
    at: number;
  }
  | {
    kind: "steward_pushed";
    previousHeadOid?: string;
    headOid: string;
    summary: string;
    undoNote?: string;
    threadRef?: string;
    spendUsd?: number;
    at: number;
  }
  | {
    kind: "risk_assessed";
    commitOid: string;
    /** Owner assessments bind both commits. Legacy manual observations can be head-only. */
    baseOid?: string;
    filesIncomplete?: boolean;
    changedFiles?: string[];
    band?: FactoryRiskBand;
    score?: number;
    jevMissing?: boolean;
    sensitiveMatches?: Array<{ path: string; kind: string }>;
    at: number;
  }
  | {
    kind: "approval_recorded";
    approval: FactoryApprovalRecord;
    at: number;
  }
  | {
    kind: "pause";
    reason?: string;
    at: number;
  }
  | {
    kind: "resume";
    at: number;
  }
  | {
    kind: "take_over";
    actor?: string;
    at: number;
  }
  | {
    kind: "thread_bound";
    role: "spec" | "builder" | "verifier" | "reviewer" | "steward";
    threadRef: string;
    at: number;
  }
  | {
    kind: "enqueue_failed";
    headOid: string;
    reason: string;
    at: number;
  }
  | {
    kind: "dispatch_failed";
    role: "Spec" | "Builder" | "Verifier" | "Reviewer" | "Steward";
    reason: string;
    at: number;
  }
  | {
    kind: "post_merge_completed";
    mergeCommitOid?: string;
    requesterNotified?: boolean;
    requesterNotice?: string;
    changelogAppended?: boolean;
    changelogEntry?: string;
    at: number;
  }
  | {
    kind: "main_revert_detected";
    effectiveMode?: FactoryPolicy["autopilot"]["mode"];
    revertCommitOid: string;
    revertSubject: string;
    revertBody?: string;
    evalCaseId?: string;
    evalCohortPath?: string;
    at: number;
  }
  | {
    kind: "snooze_updated";
    snoozedUntil: number | null;
    reason?: string;
    at: number;
  }
  | {
    kind: "client_merge_queued";
    prNumber: number;
    prUrl: string;
    headOid: string;
    armedBy: string;
    at: number;
  }
  | {
    kind: "client_merge_cancelled";
    reason?: string;
    at: number;
  }
  | {
    kind: "client_merge_status_updated";
    status: "waiting" | "merging" | "merged" | "cancelled" | "blocked";
    reason?: string;
    at: number;
  }
  | {
    kind: "conditional_merge_updated";
    expectedGate?: Pick<FactoryConditionalMergeGate, "id" | "status" | "updatedAt" | "turnId"> | null;
    gate: FactoryConditionalMergeGate;
    at: number;
  };

const MAX_TIMELINE_STEPS = 64;
/** Far more role threads than one run starts in a day. */
const MAX_REPLACED_THREADS = 256;
const MAX_EARLIER_COSTS = 256;

export function factoryRunSourceKey(source: FactoryRunSource): string {
  switch (source.kind) {
    case "manual_pr":
      return `pr:${source.repositoryId}:${source.prNumber}`;
    case "issue":
      return `issue:${source.workItem.provider}:${source.referenceLabel}`;
    case "red_main":
      return `red_main:${source.repository}:${source.workflowName}:${source.runId ?? "latest"}`;
  }
}

function clonePolicyForRun(policy: FactoryPolicy): FactoryPolicy {
  const cloned = structuredClone(policy);
  delete cloned.source.rawMarkdown;
  delete cloned.repoWorkflows;
  return cloned;
}

export function createManualPrRun(input: {
  id?: string;
  projectKey: string;
  repository: string;
  repositoryId: string;
  prNumber: number;
  title: string;
  url: string;
  policy: FactoryPolicy;
  headOid?: string;
  baseOid?: string;
  draft?: boolean;
  firstParty?: boolean;
  lifecycle?: "open" | "closed" | "merged";
  mergeableState?: FactoryPrMergeableState;
  changedFiles?: string[];
  checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
  reviewDecision?: "approved" | "changes_requested" | "review_required";
  importedAt?: number;
  now: number;
}): FactoryRun {
  const source: FactoryRunSource = {
    kind: "manual_pr",
    repository: input.repository,
    repositoryId: input.repositoryId,
    prNumber: input.prNumber,
    url: input.url,
    ...(input.importedAt !== undefined ? { importedAt: input.importedAt } : {}),
  };
  const run: FactoryRun = {
    id: input.id ?? randomUUID(),
    projectKey: input.projectKey,
    repository: input.repository,
    sourceKey: factoryRunSourceKey(source),
    source,
    title: input.title || `Pull request #${input.prNumber}`,
    referenceLabel: `#${input.prNumber}`,
    policy: clonePolicyForRun(input.policy),
    stage: input.headOid && !input.draft ? "verify" : "build",
    status: "waiting",
    prNumber: input.prNumber,
    prUrl: input.url,
    prDraft: input.draft ?? false,
    prFirstParty: input.firstParty ?? true,
    prLifecycle: input.lifecycle ?? "open",
    ...(input.mergeableState !== undefined ? { mergeableState: input.mergeableState } : {}),
    headOid: input.headOid,
    baseOid: input.baseOid,
    changedFiles: [...(input.changedFiles ?? [])],
    ...(input.headOid && input.changedFiles !== undefined ? { prFilesHeadOid: input.headOid } : { prFilesIncomplete: true }),
    spec: { required: false, approved: true },
    verification: input.headOid && input.checksState
      ? {
          headOid: input.headOid,
          checksState: input.checksState,
          artifacts: [],
          verifiedAt: input.now,
        }
      : undefined,
    review: {
      round: 0,
      maxRounds: input.policy.review.maxRounds,
      postedFindingKeys: [],
      settled: false,
      openBlockers: 0,
      roundCapHit: false,
      stewardPushes: 0,
    },
    threads: {},
    steps: [{
      id: `attached:${input.prNumber}`,
      stage: "build",
      kind: "attached_pr",
      status: "done",
      title: `Attached PR #${input.prNumber}`,
      detail: input.headOid
        ? `Opened by hand · head ${input.headOid.slice(0, 7)}`
        : "Opened by hand",
      startedAt: input.now,
      completedAt: input.now,
      evidenceRef: input.headOid,
    }],
    spendUsd: 0,
    revision: 1,
    createdAt: input.now,
    updatedAt: input.now,
  };
  return run;
}

export function createIssueRun(input: {
  id?: string;
  projectKey: string;
  repository: string;
  source: Extract<FactoryRunSource, { kind: "issue" | "red_main" }>;
  title: string;
  policy: FactoryPolicy;
  now: number;
}): FactoryRun {
  const referenceLabel = input.source.kind === "issue"
    ? input.source.referenceLabel
    : `main · ${input.source.workflowName}`;
  return {
    id: input.id ?? randomUUID(),
    projectKey: input.projectKey,
    repository: input.repository,
    sourceKey: factoryRunSourceKey(input.source),
    source: input.source,
    title: input.title,
    referenceLabel,
    policy: clonePolicyForRun(input.policy),
    stage: "triage",
    status: "waiting",
    changedFiles: [],
    spec: { required: false, approved: false },
    review: {
      round: 0,
      maxRounds: input.policy.review.maxRounds,
      postedFindingKeys: [],
      settled: false,
      openBlockers: 0,
      roundCapHit: false,
      stewardPushes: 0,
    },
    threads: {},
    steps: [],
    spendUsd: 0,
    revision: 1,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/**
 * Pure, deterministic state transition for a Factory Autopilot run.
 *
 * Enforces every structural invariant:
 * - A step never advances without its evidence (`agent_claimed_done` is a no-op).
 * - Observe mode and Off mode NEVER emit side-effect actions.
 * - Seats are NEVER filled by an agent approval.
 * - An approval NEVER outlives its commit.
 * - Review rounds NEVER exceed `policy.review.maxRounds` (max 3), and findings
 *   already posted are NEVER posted a second time.
 * - Spend and concurrency caps pause the run in `Needs you`.
 */
function sumCommitLedgerUsd(entries: readonly { tier1Usd: number; tier2Usd: number }[] | undefined): number {
  if (!entries || entries.length === 0) return 0;
  return roundUsd(
    entries.reduce((sum, entry) => sum + Math.max(0, entry.tier1Usd) + Math.max(0, entry.tier2Usd), 0),
  );
}

function applyReviewTriageCompleted(input: {
  current: FactoryRun;
  next: FactoryRun;
  event: Extract<FactoryRunEvent, { kind: "review_triage_completed" }>;
  isStopped: boolean;
  effects: FactoryAutopilotSideEffect[];
  checkCapsBeforeAction: (at: number) => boolean;
  recordObserve: (
    step: FactoryObserveStepKind,
    dedupKey: string,
    wouldHaveAction: string,
    wouldHaveDetail: string,
    at: number,
  ) => void;
  pushStep: (step: FactoryRunStep) => void;
  onReviewSettled: () => void;
}): boolean {
  const {
    current,
    next,
    event,
    isStopped,
    effects,
    checkCapsBeforeAction,
    recordObserve,
    pushStep,
    onReviewSettled,
  } = input;
  if (isStopped || next.prLifecycle !== "open" || !next.headOid) {
    return false;
  }
  const normalizedHead = next.headOid.toLowerCase();
  if (
    event.headOid.toLowerCase() !== normalizedHead
    || event.triage.headOid.toLowerCase() !== normalizedHead
  ) {
    return false;
  }

  const policyProtected = matchAlwaysHumanPaths(next.changedFiles, next.policy);
  const hasProtected =
    policyProtected.length > 0
    || event.triage.protectedPaths.length > 0
    || event.triage.batches.some((batch) => batch.route === "human" || batch.alwaysHumanMatches.length > 0);
  const hasScoredEvidence =
    event.triage.totalUnits > 0
    && event.triage.batches.some((batch) => batch.score !== null && batch.hunks > 0);
  const cleanTier1Skip =
    !hasProtected
    && hasScoredEvidence
    && event.triage.tier2SkippedClean
    && event.triage.verdict === "clean"
    && event.triage.findings.length === 0
    && !event.triage.batches.some((batch) => batch.route === "agent");

  const sanitizedVerdict =
    (hasProtected || !hasScoredEvidence) && event.triage.verdict === "clean"
      ? "human_required"
      : event.triage.verdict;

  const sanitizedTriage: FactoryReviewTriageSnapshot = {
    ...structuredClone(event.triage),
    headOid: normalizedHead,
    protectedPaths: [...new Set([...event.triage.protectedPaths, ...policyProtected])],
    tier2SkippedClean: cleanTier1Skip,
    verdict: sanitizedVerdict,
  };

  if (JSON.stringify(next.review.triage) === JSON.stringify(sanitizedTriage)) {
    return false;
  }

  // Accumulate only the incremental spend delta over the prior triage ledger so
  // earlier Builder/Verifier spend in `next.spendUsd` is never lost or double-counted.
  const previousTriageUsd = sumCommitLedgerUsd(current.review.triage?.commitsTable);
  const nextTriageUsd = sumCommitLedgerUsd(sanitizedTriage.commitsTable);
  const spendDelta = roundUsd(Math.max(0, nextTriageUsd - previousTriageUsd));
  if (spendDelta > 0) {
    next.spendUsd = roundUsd(next.spendUsd + spendDelta);
  }

  const mode = next.policy.autopilot.mode;
  const diffScope: "full_diff" | "new_diff" = sanitizedTriage.scope === "delta" ? "new_diff" : "full_diff";
  const pendingComments = next.review.pendingComments ?? [];
  const blockerFindings = sanitizedTriage.findings.filter((finding) => finding.severity === "block");
  const blockerFindingsCount = blockerFindings.length;
  const completedTier2Clean =
    !hasProtected
    && hasScoredEvidence
    && blockerFindingsCount === 0
    && (sanitizedVerdict === "flags_cleared_by_agent"
      || (sanitizedVerdict === "comment" && sanitizedTriage.findings.every((finding) => finding.status === "final")));
  const completedTier2Blocked =
    sanitizedVerdict === "request_changes"
    && blockerFindingsCount > 0
    && blockerFindings.every((finding) => finding.status === "final");
  const isCleanCleared = cleanTier1Skip || completedTier2Clean;
  const requiresReviewHold = hasProtected || blockerFindingsCount > 0 || !hasScoredEvidence;

  const nextRound = Math.min(next.review.maxRounds, Math.max(1, next.review.round + 1));

  if (isCleanCleared) {
    next.review = {
      ...next.review,
      triage: sanitizedTriage,
      round: nextRound,
      lastReviewedHeadOid: normalizedHead,
      lastReviewDiffScope: diffScope,
      openBlockers: 0,
      settled: pendingComments.length === 0,
    };
  } else if (completedTier2Blocked) {
    next.review = {
      ...next.review,
      triage: sanitizedTriage,
      round: nextRound,
      lastReviewedHeadOid: normalizedHead,
      lastReviewDiffScope: diffScope,
      openBlockers: blockerFindingsCount,
      settled: false,
      roundCapHit: nextRound >= next.review.maxRounds,
    };
  } else {
    next.review = {
      ...next.review,
      triage: sanitizedTriage,
      ...(requiresReviewHold
        ? {
          openBlockers: Math.max(next.review.openBlockers, blockerFindingsCount),
          settled: false,
        }
        : {}),
    };
  }

  const flaggedCount = sanitizedTriage.batches.filter((batch) => batch.route === "agent").length;
  pushStep({
    id: `review-triage:${normalizedHead}`,
    stage: "review",
    kind: isCleanCleared && pendingComments.length === 0 ? "review_settled" : "review_round",
    status: isCleanCleared && pendingComments.length === 0
      ? "done"
      : sanitizedTriage.verdict === "running"
        ? "running"
        : next.review.roundCapHit
          ? "gate"
          : "done",
    title: cleanTier1Skip
      ? "Review triage cleared at Tier 1"
      : completedTier2Clean
        ? "Review triage cleared after Tier-2 agent review"
        : hasProtected
          ? "Review triage: protected path requires full review"
          : !hasScoredEvidence
            ? "Review triage: diff unavailable, full review required"
            : `Review triage flagged ${flaggedCount} of ${sanitizedTriage.batches.length} ${sanitizedTriage.batches.length === 1 ? "batch" : "batches"}`,
    detail: `${sanitizedTriage.tier1.modelLabel} · ${sanitizedTriage.scope === "delta" ? "delta" : "full diff"} at ${normalizedHead.slice(0, 7)}`,
    evidenceRef: normalizedHead,
    startedAt: event.at,
    completedAt: sanitizedTriage.verdict === "running" ? undefined : event.at,
  });

  if (isCleanCleared) {
    if (pendingComments.length === 0) {
      next.stage = "land";
      next.blockerKind = undefined;
      next.blockerReason = undefined;
      onReviewSettled();
    } else {
      next.stage = "review";
      next.queuedInMergeQueue = false;
      if (next.review.round >= next.review.maxRounds) {
        next.review.roundCapHit = true;
        next.status = "needs_you";
        next.activeRole = undefined;
        next.blockerKind = "round_cap";
        next.blockerReason = `Round cap: ${next.review.maxRounds} rounds, ${pendingComments.length} pending review comment${pendingComments.length === 1 ? "" : "s"}`;
        recordObserve(
          "stop_round_cap",
          `round_cap:${normalizedHead}:${next.review.round}:comments`,
          `Stop at round ${next.review.maxRounds}`,
          next.blockerReason,
          event.at,
        );
      } else if (mode === "enforce") {
        if (checkCapsBeforeAction(event.at)) {
          next.status = "active";
          next.activeRole = "Steward";
          next.blockerKind = undefined;
          next.blockerReason = undefined;
          next.activeSummary = `Addressing ${pendingComments.length} review comment${pendingComments.length === 1 ? "" : "s"}`;
          effects.push({
            kind: "start_auto_fix",
            runId: next.id,
            headOid: normalizedHead,
            round: next.review.round,
            findingKeys: [],
            findings: [],
            comments: pendingComments,
          });
        }
      } else {
        next.status = "needs_you";
        next.activeRole = undefined;
        next.blockerKind = "review_blocked";
        next.blockerReason = `${pendingComments.length} pending review comment${pendingComments.length === 1 ? "" : "s"}`;
      }
    }
  } else if (completedTier2Blocked) {
    next.stage = "review";
    next.queuedInMergeQueue = false;
    if (next.review.roundCapHit) {
      next.status = "needs_you";
      next.activeRole = undefined;
      next.blockerKind = "round_cap";
      next.blockerReason = `Round cap: ${next.review.maxRounds} rounds, ${blockerFindingsCount} finding${blockerFindingsCount === 1 ? "" : "s"} still open`;
      recordObserve(
        "stop_round_cap",
        `round_cap:${normalizedHead}:${next.review.round}`,
        `Stop at round ${next.review.maxRounds}`,
        next.blockerReason,
        event.at,
      );
    } else if (mode === "enforce") {
      if (checkCapsBeforeAction(event.at)) {
        next.status = "active";
        next.activeRole = "Steward";
        next.blockerKind = undefined;
        next.blockerReason = undefined;
        next.activeSummary = `Auto-fixing Tier-2 findings (round ${next.review.round} of ${next.review.maxRounds})`;
        const autoFixFindings = blockerFindings.map((finding) => {
          const [locPath, locLine] = finding.location.split(":");
          const parsedLine = locLine ? Number.parseInt(locLine, 10) : undefined;
          return {
            key: finding.id,
            path: locPath || finding.batchCategory,
            ...(Number.isFinite(parsedLine) ? { line: parsedLine } : {}),
            severity: "blocker" as const,
            summary: `${finding.title}: ${finding.body}`,
          };
        });
        effects.push({
          kind: "start_auto_fix",
          runId: next.id,
          headOid: normalizedHead,
          round: next.review.round,
          findingKeys: blockerFindings.map((finding) => finding.id),
          findings: autoFixFindings,
          comments: pendingComments,
        });
      }
    } else {
      next.status = "needs_you";
      next.activeRole = undefined;
      next.blockerKind = "review_blocked";
      next.blockerReason = `${blockerFindingsCount} review finding${blockerFindingsCount === 1 ? "" : "s"}`;
    }
  } else if (requiresReviewHold && next.stage === "land") {
    // Hard invariant: protected paths, unscored diffs, or blocking findings can never remain settled in Land.
    next.stage = "review";
    next.queuedInMergeQueue = false;
  }
  return true;
}

function invalidateConditionalAssessment(run: FactoryRun, headOid?: string, baseOid?: string): void {
  const gate = run.conditionalMergeGate;
  if (!gate?.assessment || (gate.status !== "waiting_review_and_ci" && gate.status !== "merging")) return;
  if ((!headOid || gate.assessment.headOid === headOid) && (!baseOid || gate.assessment.baseOid === baseOid)) return;
  delete gate.assessment;
  delete gate.riskBand;
  delete gate.requiredHumanSeats;
  delete gate.filledHumanSeats;
  gate.recommendation = "hold";
  gate.reason = "The PR head or base changed. Waiting for a current assessment.";
}

function invalidateBaseEvidence(run: FactoryRun, baseOid: string): void {
  run.baseOid = baseOid;
  delete run.prFilesHeadOid;
  run.prFilesIncomplete = true;
  // A base change invalidates success. Only a rerun or a different head can clear a failure.
  const verification = run.verification;
  run.verification = verification?.headOid === run.headOid && verification?.verifierPassed === false
    ? { ...verification, checksState: "absent", artifacts: [] }
    : undefined;
}

function invalidateSeatRisk(run: FactoryRun, changedFiles = run.changedFiles): void {
  if (!run.seats) return;
  // Keep classified paths until reassessment. The inventory includes both names of a rename.
  const matches = new Map(run.seats.sensitiveMatches.map(match => [match.path, match]));
  for (const path of changedFiles) {
    const kind = sensitiveKind(path);
    if (kind) matches.set(path, { path, kind });
  }
  run.seats = evaluateSeats({
    policy: run.policy, commitOid: run.seats.commitOid, changedFiles, jevMissing: true,
    approvals: run.seats.approvals, sensitiveMatches: [...matches.values()],
  });
}

function observePrFiles(run: FactoryRun, event: Extract<FactoryRunEvent, { kind: "pr_observed" }>, headChanged: boolean): void {
  const { changedFiles, headOid } = event;
  if (event.filesIncomplete || (headOid && headOid !== run.prFilesHeadOid && changedFiles === undefined)) {
    run.prFilesIncomplete = true;
    delete run.prFilesHeadOid;
  } else if (headOid && changedFiles !== undefined) {
    if (run.seats?.commitOid === headOid) {
      const previousPaths = new Set(run.changedFiles);
      const samePaths = previousPaths.size === new Set(changedFiles).size && changedFiles.every((path) => previousPaths.has(path));
      if (run.prFilesHeadOid !== headOid || !samePaths) {
        // The old risk band was assessed against different files. Retain approvals for
        // this commit and use strict seats until the complete diff is assessed.
        invalidateSeatRisk(run, changedFiles);
      }
    }
    run.prFilesHeadOid = headOid;
    delete run.prFilesIncomplete;
  }
  if (headOid && changedFiles !== undefined) run.changedFiles = [...changedFiles];
  else if (headChanged) run.changedFiles = [];
}

export function reduceFactoryRun(
  current: FactoryRun,
  event: FactoryRunEvent,
  guards: FactoryAutopilotGuardState,
): FactoryAutopilotTransitionResult {
  // Rule 1: An agent claiming "done" NEVER advances a stage or mutates state.
  if (event.kind === "agent_claimed_done") {
    return { run: current, changed: false, effects: [], observeEntries: [] };
  }

  const next: FactoryRun = structuredClone(current);
  const effects: FactoryAutopilotSideEffect[] = [];
  const observeEntries: FactoryObserveEntry[] = [];
  if ((event.kind === "pr_observed" || event.kind === "main_revert_detected") && event.effectiveMode !== undefined) {
    next.policy.autopilot.mode = event.effectiveMode;
  }
  const mode = next.policy.autopilot.mode;

  const isStopped = () => next.status === "paused" || next.status === "taken_over"
    || next.status === "completed" || next.status === "cancelled";

  const keepCosts = (steps: readonly FactoryRunStep[]) => {
    const costs = steps.flatMap(({ spendUsd, completedAt, startedAt, threadRef }) => spendUsd && spendUsd > 0
      ? [{ at: completedAt ?? startedAt, usd: spendUsd, ...(threadRef ? { threadRef } : {}) }] : []);
    if (costs.length) next.earlierCosts = [...next.earlierCosts ?? [], ...costs].slice(-MAX_EARLIER_COSTS);
  };

  const pushStep = (step: FactoryRunStep) => {
    const existingIndex = next.steps.findIndex((entry) => entry.id === step.id);
    if (existingIndex >= 0) {
      const prev = next.steps[existingIndex]!;
      if (
        prev.stage === step.stage
        && prev.kind === step.kind
        && prev.status === step.status
        && prev.title === step.title
        && prev.detail === step.detail
        && prev.undoNote === step.undoNote
        && prev.wouldHave === step.wouldHave
        && prev.evidenceRef === step.evidenceRef
        && prev.threadRef === step.threadRef
        && (step.spendUsd ?? 0) === (prev.spendUsd ?? 0)
      ) {
        return;
      }
      keepCosts([prev]);
      next.steps[existingIndex] = step;
    } else {
      next.steps.push(step);
      if (next.steps.length > MAX_TIMELINE_STEPS) {
        keepCosts(next.steps.splice(0, next.steps.length - MAX_TIMELINE_STEPS));
      }
    }
  };

  const recordObserve = (
    step: FactoryObserveStepKind,
    dedupKey: string,
    wouldHaveAction: string,
    wouldHaveDetail: string,
    at: number,
  ) => {
    if (mode !== "observe") return;
    const seen = next.recordedObserveKeys ?? [];
    if (seen.includes(dedupKey)) return;
    next.recordedObserveKeys = [...seen, dedupKey].slice(-MAX_TIMELINE_STEPS);
    observeEntries.push({
      id: `${next.id}:${dedupKey}`,
      projectKey: next.projectKey,
      runId: next.id,
      step,
      dedupKey,
      commitOid: next.headOid,
      prNumber: next.prNumber,
      wouldHaveAction,
      wouldHaveDetail,
      createdAt: at,
    });
  };

  const checkCapsBeforeAction = (at: number): boolean => {
    const dailyCapUsd = guards.dailySpendCapUsd ?? next.policy.autopilot.dailySpendUsd;
    if (guards.todaySpendUsd >= dailyCapUsd) {
      next.status = "needs_you";
      next.activeRole = undefined;
      next.blockerKind = "spend_cap";
      next.blockerReason = `Daily spend cap reached ($${guards.todaySpendUsd.toFixed(2)} of $${dailyCapUsd.toFixed(2)})`;
      pushStep({
        id: `cap:spend:${next.headOid ?? next.stage}`,
        stage: next.stage,
        kind: "cap_hit",
        status: "gate",
        title: "Paused at daily spend cap",
        detail: next.blockerReason,
        startedAt: at,
        completedAt: at,
      });
      return false;
    }
    const alreadyActive = current.status === "active";
    if (!alreadyActive && guards.activeRunCount >= next.policy.autopilot.maxConcurrentRuns) {
      next.status = "needs_you";
      next.activeRole = undefined;
      next.blockerKind = "concurrency_cap";
      next.blockerReason = `Concurrency cap reached (${guards.activeRunCount} of ${next.policy.autopilot.maxConcurrentRuns} active runs)`;
      pushStep({
        id: `cap:concurrency:${next.headOid ?? next.stage}`,
        stage: next.stage,
        kind: "cap_hit",
        status: "gate",
        title: "Paused at concurrency cap",
        detail: next.blockerReason,
        startedAt: at,
        completedAt: at,
      });
      return false;
    }
    return true;
  };

  switch (event.kind) {
    case "pause": {
      if (next.status === "completed" || next.status === "cancelled" || next.status === "paused") {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.status = "paused";
      next.activeRole = undefined;
      next.blockerKind = undefined;
      next.blockerReason = undefined;
      next.activeSummary = event.reason ?? "Paused by operator";
      pushStep({
        id: `paused:${event.at}`,
        stage: next.stage,
        kind: "paused",
        status: "waiting",
        title: "Run paused",
        detail: event.reason ?? "Operator paused autopilot for this run",
        startedAt: event.at,
        completedAt: event.at,
      });
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "resume": {
      if (next.status !== "paused") {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.status = "waiting";
      next.blockerKind = undefined;
      next.blockerReason = undefined;
      next.activeSummary = "Resumed by operator";
      pushStep({
        id: `resumed:${event.at}`,
        stage: next.stage,
        kind: "resumed",
        status: "done",
        title: "Run resumed",
        detail: "Autopilot resumed observing evidence",
        startedAt: event.at,
        completedAt: event.at,
      });
      // Re-evaluate unresolved gates across ALL stages (including post-merge revert, triage, spec, build).
      if (next.postMerge?.revertCommitOid) {
        next.stage = "land";
        next.status = "needs_you";
        next.activeRole = undefined;
        next.blockerKind = "reverted";
        next.blockerReason = `Reverted on main (${next.postMerge.revertCommitOid.slice(0, 7)}): ${next.postMerge.revertSubject ?? "Revert detected"}`;
      } else if (next.stage === "triage" && next.triage?.route === "needs-human") {
        next.status = "needs_you";
        next.activeRole = undefined;
        next.blockerKind = "triage_human";
        next.blockerReason = next.triage.overriddenBySensitive
          ? `Sensitive area: ${next.triage.sensitive}`
          : "Triage route: needs-human";
      } else if (next.stage === "spec" && next.spec.required && !next.spec.approved) {
        const hasDraft = Boolean(
          next.spec.specPrUrl
          || next.spec.threadRef
          || next.steps.some((step) => step.kind === "spec_drafted"),
        );
        if (hasDraft) {
          next.status = "needs_you";
          next.activeRole = undefined;
          next.blockerKind = "spec_approval";
          next.blockerReason = next.spec.openQuestions
            ? `Approve the spec, ${next.spec.openQuestions} open ${next.spec.openQuestions === 1 ? "question" : "questions"}`
            : "Approve the spec";
        } else if (mode === "enforce" && checkCapsBeforeAction(event.at)) {
          next.status = "active";
          next.activeRole = "Spec";
          next.activeSummary = "Drafting specification";
          effects.push({ kind: "start_spec", runId: next.id });
        }
      } else if (next.stage === "build" && !next.prNumber) {
        if (mode === "enforce" && checkCapsBeforeAction(event.at)) {
          next.status = "active";
          next.activeRole = "Builder";
          next.activeSummary = "Starting worktree builder";
          effects.push({ kind: "start_builder", runId: next.id });
        }
      } else if (next.prLifecycle === "open" && !next.prDraft && next.prFirstParty !== false) {
        if (next.verification?.headOid === next.headOid && (next.verification?.checksState === "failed" || next.verification?.checksState === "conflict")) {
          next.status = "needs_you";
          next.activeRole = undefined;
          next.blockerKind = "checks_failed";
          next.blockerReason = next.verification.checksState === "conflict" ? "Checks conflict" : "Checks failed";
        } else if (next.verification?.headOid === next.headOid && next.verification?.verifierPassed === false) {
          if (next.stage === "land" && !next.queuedInMergeQueue) next.stage = "verify";
          next.status = "needs_you";
          next.activeRole = undefined;
          next.blockerKind = "verifier_failed";
          next.blockerReason = "Verification failed at current head";
          next.activeSummary = "Verification failed";
        } else if (!next.queuedInMergeQueue || next.stage === "land") {
          evaluateReadyTransitions(next, guards, effects, recordObserve, checkCapsBeforeAction, pushStep, event.at);
        }
      }
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "take_over": {
      if (next.status === "taken_over" || next.status === "completed" || next.status === "cancelled") {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.status = "taken_over";
      next.activeRole = undefined;
      next.blockerKind = undefined;
      next.blockerReason = undefined;
      next.activeSummary = event.actor ? `Taken over by ${event.actor}` : "Taken over by operator";
      pushStep({
        id: `takeover:${event.at}`,
        stage: next.stage,
        kind: "taken_over",
        status: "done",
        title: "Taken over by operator",
        detail: "Autopilot stopped acting on this run; threads remain open for manual steering",
        startedAt: event.at,
        completedAt: event.at,
      });
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "thread_bound": {
      if (!event.threadRef.trim() || next.threads[event.role] === event.threadRef) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.threads = { ...next.threads, [event.role]: event.threadRef };
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "enqueue_failed": {
      if (!next.headOid || event.headOid !== next.headOid) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.queuedInMergeQueue = false;
      next.stage = "land";
      next.status = "needs_you";
      next.activeRole = undefined;
      next.blockerKind = "enqueue_failed";
      next.blockerReason = event.reason;
      next.activeSummary = undefined;
      pushStep({
        id: `enqueue_failed:${event.headOid}`,
        stage: "land",
        kind: "enqueued",
        status: "gate",
        title: `Could not enqueue #${next.prNumber ?? next.referenceLabel}`,
        detail: event.reason,
        evidenceRef: event.headOid,
        startedAt: event.at,
        completedAt: event.at,
      });
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "dispatch_failed": {
      if (next.status === "completed" || next.status === "cancelled" || next.status === "taken_over" || next.status === "paused") {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.status = "needs_you";
      next.activeRole = undefined;
      next.activeSummary = undefined;
      next.blockerKind = event.role === "Verifier"
        ? "verifier_failed"
        : event.role === "Reviewer" || event.role === "Steward"
          ? "review_blocked"
          : "dispatch_failed";
      next.blockerReason = `${event.role} could not start: ${event.reason}`;
      pushStep({
        id: `dispatch_failed:${event.role.toLowerCase()}:${event.at}`,
        stage: next.stage,
        kind: event.role === "Verifier" ? "verifier_failed" : "cap_hit",
        status: "gate",
        title: `${event.role} dispatch failed`,
        detail: event.reason,
        evidenceRef: next.headOid,
        startedAt: event.at,
        completedAt: event.at,
      });
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "triage_completed": {
      if (isStopped() || next.stage !== "triage") return { run: current, changed: false, effects: [], observeEntries: [] };
      const triage = event.result;
      next.triage = triage;
      const sensitiveForced = next.policy.triage.sensitiveForcesHuman && triage.sensitive !== "none";
      const effectiveRoute = sensitiveForced ? "needs-human" : triage.route;
      next.triage = { ...triage, route: effectiveRoute, overriddenBySensitive: sensitiveForced };
      const detail = `${triage.kind} · ${triage.sensitive === "none" ? "no sensitive area" : `sensitive: ${triage.sensitive}`} · spec_needed ${triage.specNeeded.toFixed(2)}`;
      recordObserve("triage_route", `triage:${effectiveRoute}`, `Route as ${effectiveRoute}`, detail, event.at);
      pushStep({
        id: "triage",
        stage: "triage",
        kind: "triaged",
        status: effectiveRoute === "agent-ready" ? "done" : "gate",
        title: `Triaged: ${effectiveRoute}`,
        detail,
        wouldHave: mode === "observe" ? `Would apply label ${effectiveRoute}` : undefined,
        startedAt: event.at,
        completedAt: event.at,
      });
      if (effectiveRoute !== "agent-ready" || triage.kind === "question") {
        next.stage = "triage";
        next.status = effectiveRoute === "needs-human" ? "needs_you" : "waiting";
        next.activeRole = undefined;
        next.blockerKind = effectiveRoute === "needs-human" ? "triage_human" : undefined;
        next.blockerReason = sensitiveForced
          ? `Sensitive area: ${triage.sensitive}`
          : effectiveRoute === "duplicate"
            ? `Duplicate of ${triage.duplicateOf}`
            : `Triage route: ${effectiveRoute}`;
        return finalize(current, next, effects, observeEntries, event.at);
      }
      const needsSpec = triage.specNeeded >= next.policy.triage.specNeededThreshold;
      next.blockerKind = undefined;
      next.blockerReason = undefined;
      next.spec = { required: needsSpec, approved: !needsSpec };
      if (needsSpec) {
        next.stage = "spec";
        if (mode === "enforce" && checkCapsBeforeAction(event.at)) {
          next.status = "active";
          next.activeRole = "Spec";
          next.activeSummary = "Drafting specification";
          effects.push({ kind: "start_spec", runId: next.id });
        } else if (mode === "observe") {
          next.status = "waiting";
          recordObserve("start_builder", "spec:start", "Start spec thread", `spec_needed ${triage.specNeeded.toFixed(2)} >= ${next.policy.triage.specNeededThreshold.toFixed(2)}`, event.at);
        }
      } else {
        pushStep({
          id: "spec:skipped",
          stage: "spec",
          kind: "spec_skipped",
          status: "done",
          title: "Spec skipped",
          detail: `Below the ${next.policy.triage.specNeededThreshold.toFixed(2)} threshold`,
          startedAt: event.at,
          completedAt: event.at,
        });
        next.stage = "build";
        if (mode === "enforce" && checkCapsBeforeAction(event.at)) {
          next.status = "active";
          next.activeRole = "Builder";
          next.activeSummary = "Starting worktree builder";
          effects.push({ kind: "start_builder", runId: next.id });
        } else if (mode === "observe") {
          next.status = "waiting";
          recordObserve("start_builder", "builder:start", "Start builder thread", "Issue triaged agent-ready", event.at);
        }
      }
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "spec_drafted": {
      if (isStopped() || next.stage !== "spec") return { run: current, changed: false, effects: [], observeEntries: [] };
      next.spec = {
        ...next.spec,
        required: true,
        approved: false,
        specPrUrl: event.specPrUrl,
        openQuestions: event.openQuestions,
        threadRef: event.threadRef,
      };
      if (event.threadRef) next.threads.spec = event.threadRef;
      next.status = "needs_you";
      next.activeRole = undefined;
      next.blockerKind = "spec_approval";
      next.blockerReason = event.openQuestions
        ? `Approve the spec, ${event.openQuestions} open ${event.openQuestions === 1 ? "question" : "questions"}`
        : "Approve the spec";
      pushStep({
        id: "spec:drafted",
        stage: "spec",
        kind: "spec_drafted",
        status: "gate",
        title: "Spec ready for approval",
        detail: next.blockerReason,
        threadRef: event.threadRef,
        startedAt: event.at,
        completedAt: event.at,
      });
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "spec_approved": {
      // Only a human can approve a spec gate.
      if (isStopped() || next.stage !== "spec" || event.actorKind !== "human") {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.spec = { ...next.spec, approved: true, approvedBy: event.actor, approvedAt: event.at };
      next.blockerKind = undefined;
      next.blockerReason = undefined;
      pushStep({
        id: "spec:approved",
        stage: "spec",
        kind: "spec_approved",
        status: "done",
        title: `Spec approved by ${event.actor}`,
        detail: "Moving to Build",
        startedAt: event.at,
        completedAt: event.at,
      });
      next.stage = "build";
      if (mode === "enforce") {
        if (checkCapsBeforeAction(event.at)) {
          next.status = "active";
          next.activeRole = "Builder";
          next.activeSummary = "Starting worktree builder";
          effects.push({ kind: "start_builder", runId: next.id });
        }
      } else {
        next.status = "waiting";
        recordObserve("start_builder", "builder:after_spec", "Start builder thread", "Spec approved by operator", event.at);
      }
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "pr_observed": {
      // A merged PR cannot un-merge: ignore stale open/closed polls that arrive after merge.
      if (next.prLifecycle === "merged" && event.lifecycle && event.lifecycle !== "merged") {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      const headChanged = Boolean(event.headOid && next.headOid && event.headOid !== next.headOid);
      next.prNumber = event.prNumber;
      next.prUrl = event.prUrl;
      if (event.repository && next.source.kind === "manual_pr" && next.repository !== event.repository) {
        next.repository = event.repository;
        next.source = { ...next.source, repository: event.repository, url: event.prUrl };
        if (next.clientMergeQueue?.status === "waiting" || next.clientMergeQueue?.status === "blocked") {
          next.clientMergeQueue = { ...next.clientMergeQueue, status: "cancelled", updatedAt: event.at,
            lastReason: "Repository changed. Re-arm client auto-merge at the new PR URL." };
        }
      }
      if (event.title) next.title = event.title;
      next.referenceLabel = `#${event.prNumber}`;
      if (event.draft !== undefined) next.prDraft = event.draft;
      else if (next.prDraft === undefined) next.prDraft = false;
      if (event.firstParty !== undefined) next.prFirstParty = event.firstParty;
      else if (next.prFirstParty === undefined) next.prFirstParty = true;
      if (event.lifecycle !== undefined) next.prLifecycle = event.lifecycle;
      else if (next.prLifecycle === undefined) next.prLifecycle = "open";
      if (event.mergeableState !== undefined) next.mergeableState = event.mergeableState;
      if (event.baseOid !== undefined && event.baseOid !== next.baseOid) {
        invalidateBaseEvidence(next, event.baseOid);
      }
      invalidateConditionalAssessment(next, event.headOid, event.baseOid);
      observePrFiles(next, event, headChanged);
      if (!headChanged && next.seats && next.prFilesIncomplete && !next.seats.jevMissing) {
        invalidateSeatRisk(next);
      }
      if (event.queuedInMergeQueue !== undefined) next.queuedInMergeQueue = event.queuedInMergeQueue;

      if (event.headOid) {
        next.headOid = event.headOid;
      }

      if (headChanged && event.headOid) {
        // An approval never outlives its commit, and prior head risk assessment, checks, review,
        // and merge-queue state no longer apply: force strict unassessed seat policy until re-assessed.
        next.queuedInMergeQueue = event.queuedInMergeQueue === true;
        if (
          event.lifecycle !== "merged"
          && next.clientMergeQueue
          && (next.clientMergeQueue.status === "waiting" || next.clientMergeQueue.status === "blocked")
        ) {
          next.clientMergeQueue = {
            ...next.clientMergeQueue,
            status: "cancelled",
            lastReason: `PR head moved to ${event.headOid.slice(0, 7)}; re-arm client auto-merge after reviewing new commits.`,
            updatedAt: event.at,
          };
          pushStep({
            id: `client-merge-cancelled:${event.headOid}`,
            stage: "land",
            kind: "client_merge_cancelled",
            status: "gate",
            title: "Client auto-merge cancelled (head moved)",
            detail: next.clientMergeQueue.lastReason ?? "PR head changed.",
            evidenceRef: event.headOid,
            startedAt: event.at,
            completedAt: event.at,
          });
        }
        if (next.seats) {
          next.seats = evaluateSeats({
            policy: next.policy,
            commitOid: event.headOid,
            changedFiles: next.changedFiles,
            band: undefined,
            score: undefined,
            jevMissing: true,
            sensitiveMatches: undefined,
            approvals: [],
          });
        }
        next.verification = undefined;
        next.review = {
          ...next.review,
          settled: false,
          openBlockers: 0,
          ...(next.review.triage
            ? { triage: invalidateReviewTriageOnHeadAdvance(next.review.triage, event.headOid) }
            : {}),
        };
        if (next.stage === "land" || next.stage === "review") {
          next.stage = "verify";
        }
        if (!isStopped()) {
          next.blockerKind = undefined;
          next.blockerReason = undefined;
        }
      }

      if (event.lifecycle === "merged") {
        const alreadyReverted = Boolean(next.postMerge?.revertCommitOid);
        const operatorStopped = next.status === "paused" || next.status === "taken_over";
        next.stage = "land";
        if (next.clientMergeQueue && (next.clientMergeQueue.status === "waiting" || next.clientMergeQueue.status === "merging")) {
          next.clientMergeQueue = {
            ...next.clientMergeQueue,
            status: "merged",
            lastReason: "Merged on GitHub",
            updatedAt: event.at,
          };
        }
        if (!alreadyReverted) {
          next.status = "completed";
          next.activeRole = undefined;
          next.blockerKind = undefined;
          next.blockerReason = undefined;
        }
        next.postMerge = {
          ...next.postMerge,
          mergedAt: next.postMerge?.mergedAt ?? event.at,
          mergeCommitOid: event.mergeCommitOid ?? next.postMerge?.mergeCommitOid,
        };
        pushStep({
          id: `merged:${event.prNumber}`,
          stage: "land",
          kind: "merged",
          status: "done",
          title: `Merged #${event.prNumber}`,
          detail: next.postMerge.mergeCommitOid
            ? `Pull request merged into target branch (${next.postMerge.mergeCommitOid.slice(0, 7)})`
            : "Pull request merged into target branch",
          startedAt: event.at,
          completedAt: event.at,
          evidenceRef: next.postMerge.mergeCommitOid ?? next.headOid,
        });
        const postMergeDone = Boolean(next.postMerge.requesterNotifiedAt || next.postMerge.changelogAppendedAt);
        if (!postMergeDone && !alreadyReverted && !operatorStopped) {
          if (mode === "enforce" || mode === "semi_auto") {
            effects.push({
              kind: "run_post_merge",
              runId: next.id,
              prNumber: event.prNumber,
              mergeCommitOid: next.postMerge.mergeCommitOid,
            });
          } else if (mode === "observe") {
            recordObserve(
              "post_merge",
              `post_merge:${event.prNumber}`,
              `Notify requester & append changelog for #${event.prNumber}`,
              `Merged ${next.referenceLabel}`,
              event.at,
            );
          }
        }
        return finalize(current, next, effects, observeEntries, event.at);
      }

      if (event.lifecycle === "closed") {
        next.status = "cancelled";
        next.queuedInMergeQueue = false;
        if (next.clientMergeQueue && next.clientMergeQueue.status === "waiting") {
          next.clientMergeQueue = {
            ...next.clientMergeQueue,
            status: "cancelled",
            lastReason: "PR closed",
            updatedAt: event.at,
          };
        }
        next.activeRole = undefined;
        next.blockerKind = undefined;
        next.blockerReason = undefined;
        return finalize(current, next, effects, observeEntries, event.at);
      }

      if (isStopped()) {
        return finalize(current, next, effects, observeEntries, event.at);
      }

      if (next.prFirstParty === false || next.prDraft) {
        if (next.prDraft) next.stage = "build";
        else if (next.stage === "land") next.stage = "verify";
        next.status = "waiting";
        next.queuedInMergeQueue = false;
        next.activeRole = undefined;
        next.blockerKind = undefined;
        next.blockerReason = undefined;
        next.activeSummary = next.prFirstParty === false
          ? "Head is outside the selected repository"
          : "Draft pull request";
        return finalize(current, next, effects, observeEntries, event.at);
      }

      // Advance Build -> Verify only with a concrete PR head commit OID.
      if (next.stage === "build" && next.headOid) {
        next.stage = "verify";
      }

      if (next.headOid && event.checksState) {
        const sameHead = next.verification?.headOid === next.headOid;
        const previousArtifacts = sameHead ? next.verification!.artifacts : [];
        const previousVerifierPassed = sameHead ? next.verification!.verifierPassed : undefined;
        const verifiedAt = sameHead && next.verification!.checksState === event.checksState
          ? next.verification!.verifiedAt
          : event.at;
        next.verification = {
          headOid: next.headOid,
          checksState: event.checksState,
          verifierPassed: previousVerifierPassed,
          artifacts: previousArtifacts,
          verifiedAt,
        };
      }

      if (event.checksState === "failed" || event.checksState === "conflict") {
        next.stage = "verify";
        next.queuedInMergeQueue = false;
        next.status = "needs_you";
        next.activeRole = undefined;
        next.blockerKind = "checks_failed";
        next.blockerReason = event.checksState === "conflict" ? "Checks conflict" : "Checks failed";
        return finalize(current, next, effects, observeEntries, event.at);
      }

      if (event.reviewDecision === "changes_requested") {
        next.stage = "review";
        next.queuedInMergeQueue = false;
        next.status = "needs_you";
        next.activeRole = undefined;
        next.blockerKind = "review_blocked";
        next.blockerReason = "Changes requested on GitHub";
        return finalize(current, next, effects, observeEntries, event.at);
      }

      if (next.queuedInMergeQueue) {
        next.stage = "land";
        next.status = "waiting";
        next.activeRole = undefined;
        next.blockerKind = undefined;
        next.blockerReason = undefined;
        next.activeSummary = "In the merge queue";
      }

      evaluateReadyTransitions(next, guards, effects, recordObserve, checkCapsBeforeAction, pushStep, event.at);
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "verifier_completed": {
      if (isStopped() || next.prLifecycle !== "open" || !next.headOid || event.headOid !== next.headOid) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      if (event.threadRef) next.threads.verifier = event.threadRef;
      if (event.spendUsd) next.spendUsd = roundUsd(next.spendUsd + event.spendUsd);
      const checksState = next.verification?.headOid === event.headOid
        ? next.verification.checksState
        : "absent";
      next.verification = {
        headOid: event.headOid,
        checksState,
        verifierPassed: event.passed,
        artifacts: event.artifacts,
        verifiedAt: event.at,
      };
      pushStep({
        id: `verify:${event.headOid}`,
        stage: "verify",
        kind: event.passed ? "verifier_passed" : "verifier_failed",
        status: event.passed ? "done" : "gate",
        title: event.passed ? "Verification passed" : "Verification failed",
        detail: event.detail,
        threadRef: event.threadRef,
        evidenceRef: event.headOid,
        spendUsd: event.spendUsd,
        startedAt: event.at,
        completedAt: event.at,
      });
      if (!event.passed) {
        next.status = "needs_you";
        next.activeRole = undefined;
        next.blockerKind = "verifier_failed";
        next.blockerReason = event.detail;
        return finalize(current, next, effects, observeEntries, event.at);
      }
      evaluateReadyTransitions(next, guards, effects, recordObserve, checkCapsBeforeAction, pushStep, event.at);
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "review_completed": {
      if (isStopped() || next.prLifecycle !== "open" || !next.headOid || event.headOid !== next.headOid) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      if (event.threadRef) next.threads.reviewer = event.threadRef;
      if (event.spendUsd) next.spendUsd = roundUsd(next.spendUsd + event.spendUsd);
      if (next.review.lastReviewId === event.reviewId) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }

      const nextRound = Math.min(next.review.maxRounds, next.review.round + 1);
      const { fresh: newFindings, allPostedKeys } = deduplicateReviewFindings(
        event.findings,
        next.review.postedFindingKeys,
      );
      const openBlockers = newFindings.filter((f) => f.severity === "blocker" || f.severity === "important").length;
      const diffScope: "full_diff" | "new_diff" = nextRound > 1
        && next.policy.review.laterRounds === "new_diff"
        && Boolean(next.review.lastReviewedHeadOid)
        && next.review.lastReviewedHeadOid !== event.headOid
        ? "new_diff"
        : "full_diff";

      next.review = {
        ...next.review,
        round: nextRound,
        lastReviewedHeadOid: event.headOid,
        lastReviewId: event.reviewId,
        lastReviewDiffScope: diffScope,
        postedFindingKeys: allPostedKeys,
        openBlockers,
        settled: openBlockers === 0 && (next.review.pendingComments?.length ?? 0) === 0,
        roundCapHit: openBlockers > 0 && nextRound >= next.review.maxRounds,
      };

      pushStep({
        id: `review:${event.reviewId}`,
        stage: "review",
        kind: openBlockers === 0 ? "review_settled" : "review_round",
        status: openBlockers === 0 ? "done" : next.review.roundCapHit ? "gate" : "done",
        title: openBlockers === 0
          ? `Review round ${nextRound} settled`
          : `Review round ${nextRound} of ${next.review.maxRounds}: ${openBlockers} finding${openBlockers === 1 ? "" : "s"}`,
        detail: openBlockers === 0
          ? diffScope === "new_diff" ? "No open blockers on new diff" : "No open blockers at current head"
          : newFindings.map((f) => f.summary).slice(0, 3).join(" · "),
        threadRef: event.threadRef,
        evidenceRef: event.headOid,
        spendUsd: event.spendUsd,
        startedAt: event.at,
        completedAt: event.at,
      });

      if (openBlockers > 0) {
        if (next.review.roundCapHit) {
          next.stage = "review";
          next.status = "needs_you";
          next.activeRole = undefined;
          next.blockerKind = "round_cap";
          next.blockerReason = `Round cap: ${next.review.maxRounds} rounds, ${openBlockers} finding${openBlockers === 1 ? "" : "s"} still open`;
          recordObserve(
            "stop_round_cap",
            `round_cap:${event.headOid}:${nextRound}`,
            `Stop at round ${next.review.maxRounds}`,
            next.blockerReason,
            event.at,
          );
          return finalize(current, next, effects, observeEntries, event.at);
        }
        const pendingComments = next.review.pendingComments ?? [];
        if (mode === "enforce") {
          next.stage = "review";
          if (checkCapsBeforeAction(event.at)) {
            next.status = "active";
            next.activeRole = "Steward";
            next.blockerKind = undefined;
            next.blockerReason = undefined;
            next.activeSummary = `Auto-fixing round ${nextRound} of ${next.review.maxRounds}`;
            effects.push({
              kind: "start_auto_fix",
              runId: next.id,
              headOid: event.headOid,
              round: nextRound,
              findingKeys: newFindings.map((f) => f.key),
              findings: newFindings,
              comments: pendingComments,
            });
          }
        } else {
          next.stage = "review";
          next.status = "needs_you";
          next.activeRole = undefined;
          next.blockerKind = "review_blocked";
          next.blockerReason = `${openBlockers} review finding${openBlockers === 1 ? "" : "s"}`;
        }
        return finalize(current, next, effects, observeEntries, event.at);
      }

      // Review cannot advance to Land while review comments are still pending.
      const remainingComments = next.review.pendingComments ?? [];
      if (remainingComments.length > 0) {
        next.stage = "review";
        if (next.review.round >= next.review.maxRounds) {
          next.review.roundCapHit = true;
          next.status = "needs_you";
          next.activeRole = undefined;
          next.blockerKind = "round_cap";
          next.blockerReason = `Round cap: ${next.review.maxRounds} rounds reached with ${remainingComments.length} pending comment${remainingComments.length === 1 ? "" : "s"}`;
        } else if (mode === "enforce") {
          if (checkCapsBeforeAction(event.at)) {
            next.status = "active";
            next.activeRole = "Steward";
            next.blockerKind = undefined;
            next.blockerReason = undefined;
            next.activeSummary = `Answering ${remainingComments.length} pending comment${remainingComments.length === 1 ? "" : "s"}`;
            effects.push({
              kind: "start_auto_fix",
              runId: next.id,
              headOid: event.headOid,
              round: Math.max(1, next.review.round),
              findingKeys: [],
              findings: [],
              comments: remainingComments,
            });
          }
        } else if (mode === "observe") {
          next.status = "waiting";
          next.activeRole = undefined;
          next.blockerKind = undefined;
          next.blockerReason = undefined;
          next.activeSummary = `Would answer ${remainingComments.length} pending comment${remainingComments.length === 1 ? "" : "s"}`;
        } else {
          next.status = "needs_you";
          next.activeRole = undefined;
          next.blockerKind = "review_blocked";
          next.blockerReason = `${remainingComments.length} pending review comment${remainingComments.length === 1 ? "" : "s"}`;
        }
        return finalize(current, next, effects, observeEntries, event.at);
      }

      // Review settled with zero open blockers and zero pending comments -> advance to Land!
      next.stage = "land";
      next.blockerKind = undefined;
      next.blockerReason = undefined;
      evaluateReadyTransitions(next, guards, effects, recordObserve, checkCapsBeforeAction, pushStep, event.at);
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "review_triage_completed": {
      const updated = applyReviewTriageCompleted({
        current,
        next,
        event,
        isStopped: isStopped(),
        effects,
        checkCapsBeforeAction,
        recordObserve,
        pushStep,
        onReviewSettled: () =>
          evaluateReadyTransitions(next, guards, effects, recordObserve, checkCapsBeforeAction, pushStep, event.at),
      });
      return updated
        ? finalize(current, next, effects, observeEntries, event.at)
        : { run: current, changed: false, effects: [], observeEntries: [] };
    }

    case "review_comments_observed": {
      if (isStopped() || next.prLifecycle !== "open" || !next.headOid || event.headOid !== next.headOid) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      const addressed = new Set(next.review.addressedCommentIds ?? []);
      const existingPending = new Set((next.review.pendingComments ?? []).map((comment) => comment.id));
      const freshComments = event.comments.filter((comment) =>
        comment.id.trim().length > 0 && !addressed.has(comment.id) && !existingPending.has(comment.id));
      if (freshComments.length === 0) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      const humanCount = freshComments.filter((comment) => comment.authorKind === "human").length;
      const botCount = freshComments.length - humanCount;
      const allPending = [...(next.review.pendingComments ?? []), ...freshComments];
      next.review = {
        ...next.review,
        pendingComments: allPending,
        settled: false,
      };
      const summaryParts: string[] = [];
      if (humanCount > 0) summaryParts.push(`${humanCount} human`);
      if (botCount > 0) summaryParts.push(`${botCount} bot`);
      const commentSummary = `${freshComments.length} review comment${freshComments.length === 1 ? "" : "s"} (${summaryParts.join(", ")})`;

      if (next.review.round >= next.review.maxRounds) {
        next.stage = "review";
        next.status = "needs_you";
        next.activeRole = undefined;
        next.blockerKind = "round_cap";
        next.blockerReason = `Round cap: ${next.review.maxRounds} rounds reached with ${commentSummary}`;
        next.review.roundCapHit = true;
        recordObserve(
          "stop_round_cap",
          `round_cap:comments:${event.headOid}`,
          `Stop at round ${next.review.maxRounds}`,
          next.blockerReason,
          event.at,
        );
        return finalize(current, next, effects, observeEntries, event.at);
      }

      if (mode === "enforce") {
        next.stage = "review";
        if (checkCapsBeforeAction(event.at)) {
          const nextRound = Math.max(1, next.review.round);
          next.status = "active";
          next.activeRole = "Steward";
          next.blockerKind = undefined;
          next.blockerReason = undefined;
          next.activeSummary = `Answering ${commentSummary}`;
          effects.push({
            kind: "start_auto_fix",
            runId: next.id,
            headOid: event.headOid,
            round: nextRound,
            findingKeys: [],
            findings: [],
            comments: allPending,
          });
        }
      } else if (mode === "observe") {
        recordObserve(
          "start_review",
          `comments:${event.headOid}:${freshComments.map((c) => c.id).sort().join(",")}`,
          `Steward answer ${commentSummary}`,
          freshComments.map((comment) => `${comment.author}: ${comment.body.slice(0, 60)}`).join(" · "),
          event.at,
        );
        next.stage = "review";
        next.status = "waiting";
        next.activeRole = undefined;
        next.blockerKind = undefined;
        next.blockerReason = undefined;
        next.activeSummary = `Would answer ${commentSummary}`;
      } else {
        next.stage = "review";
        next.status = "needs_you";
        next.activeRole = undefined;
        next.blockerKind = "review_blocked";
        next.blockerReason = commentSummary;
      }
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "steward_pushed": {
      if (isStopped() || next.prLifecycle !== "open") return { run: current, changed: false, effects: [], observeEntries: [] };
      if (event.threadRef) next.threads.steward = event.threadRef;
      if (event.spendUsd) next.spendUsd = roundUsd(next.spendUsd + event.spendUsd);
      invalidateConditionalAssessment(next, event.headOid);
      const undoNote = event.undoNote?.trim() || buildStewardUndoNote(event.headOid, next.prNumber);
      const addressed = new Set(next.review.addressedCommentIds ?? []);
      for (const comment of next.review.pendingComments ?? []) {
        addressed.add(comment.id);
      }
      if (next.headOid !== event.headOid) {
        next.changedFiles = [];
        delete next.prFilesHeadOid;
        next.prFilesIncomplete = true;
      }
      next.headOid = event.headOid;
      next.queuedInMergeQueue = false;
      if (next.clientMergeQueue && (next.clientMergeQueue.status === "waiting" || next.clientMergeQueue.status === "blocked")) {
        next.clientMergeQueue = {
          ...next.clientMergeQueue,
          status: "cancelled",
          lastReason: `Steward pushed ${event.headOid.slice(0, 7)}; re-arm client auto-merge after review.`,
          updatedAt: event.at,
        };
      }
      next.blockerKind = undefined;
      next.blockerReason = undefined;
      next.review = {
        ...next.review,
        settled: false,
        openBlockers: 0,
        pendingComments: [],
        addressedCommentIds: [...addressed],
        stewardPushes: next.review.stewardPushes + 1,
        ...(next.review.triage
          ? { triage: invalidateReviewTriageOnHeadAdvance(next.review.triage, event.headOid) }
          : {}),
      };
      next.verification = undefined;
      // An agent push invalidates prior risk assessment and clears earlier commit approvals.
      if (next.seats) {
        next.seats = evaluateSeats({
          policy: next.policy,
          commitOid: event.headOid,
          changedFiles: next.changedFiles,
          band: undefined,
          score: undefined,
          jevMissing: true,
          sensitiveMatches: undefined,
          approvals: [],
        });
      }
      next.stage = "verify";
      next.status = "waiting";
      next.activeRole = undefined;
      next.activeSummary = "Waiting for checks on steward push";
      next.blockerKind = undefined;
      next.blockerReason = undefined;
      pushStep({
        id: `steward:${event.headOid}`,
        stage: "review",
        kind: "steward_push",
        status: "done",
        title: `Steward pushed ${event.headOid.slice(0, 7)}`,
        detail: event.summary,
        undoNote,
        threadRef: event.threadRef,
        evidenceRef: event.headOid,
        spendUsd: event.spendUsd,
        startedAt: event.at,
        completedAt: event.at,
      });
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "risk_assessed": {
      if (next.prLifecycle !== "open" || !next.headOid || event.commitOid !== next.headOid
        || (event.baseOid !== undefined && event.baseOid !== next.baseOid)) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      if (event.filesIncomplete) {
        next.prFilesIncomplete = true;
        delete next.prFilesHeadOid;
      }
      if (event.changedFiles !== undefined) {
        if (!event.filesIncomplete) {
          next.prFilesHeadOid = event.commitOid;
          delete next.prFilesIncomplete;
        }
        next.changedFiles = [...event.changedFiles];
      }
      const existingApprovals = next.seats?.approvals ?? [];
      next.seats = evaluateSeats({
        policy: next.policy,
        commitOid: event.commitOid,
        changedFiles: next.changedFiles,
        band: event.band,
        score: event.score,
        jevMissing: event.jevMissing,
        sensitiveMatches: event.sensitiveMatches,
        approvals: existingApprovals,
      });
      recordObserve(
        "seats",
        `seats:${event.commitOid}:${next.seats.requiredSeats}`,
        `${next.seats.requiredSeats} ${next.seats.requiredSeats === 1 ? "seat" : "seats"} (${next.seats.band ?? "strict"})`,
        next.seats.reasons.join(" "),
        event.at,
      );
      pushStep({
        id: `seats:${event.commitOid}`,
        stage: "land",
        kind: "seats_evaluated",
        status: next.seats.satisfied ? "done" : "gate",
        title: `Seats: ${next.seats.filledSeats} of ${next.seats.requiredSeats} required`,
        detail: next.seats.reasons.join(" "),
        wouldHave: mode === "observe" ? `Policy requires ${next.seats.requiredSeats} human seat${next.seats.requiredSeats === 1 ? "" : "s"}` : undefined,
        evidenceRef: event.commitOid,
        startedAt: event.at,
        completedAt: event.at,
      });
      if (!isStopped()) {
        evaluateReadyTransitions(next, guards, effects, recordObserve, checkCapsBeforeAction, pushStep, event.at);
      }
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "approval_recorded": {
      if (next.prLifecycle !== "open" || !next.headOid || event.approval.commitOid !== next.headOid) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      const existing = next.seats?.approvals ?? [];
      const duplicate = existing.some((a) =>
        a.actor.toLowerCase() === event.approval.actor.toLowerCase()
        && a.actorKind === event.approval.actorKind
        && a.commitOid === event.approval.commitOid);
      if (duplicate) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.seats = evaluateSeats({
        policy: next.policy,
        commitOid: next.headOid,
        changedFiles: next.changedFiles,
        band: next.seats?.band,
        score: next.seats?.score,
        jevMissing: next.seats?.jevMissing ?? (next.seats?.band === undefined),
        sensitiveMatches: next.seats?.sensitiveMatches,
        approvals: [...existing, event.approval],
      });
      if (!isStopped()) {
        evaluateReadyTransitions(next, guards, effects, recordObserve, checkCapsBeforeAction, pushStep, event.at);
      }
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "post_merge_completed": {
      if (next.prLifecycle !== "merged" && !next.postMerge) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      const existingPost = next.postMerge ?? { mergedAt: event.at };
      next.postMerge = {
        ...existingPost,
        mergeCommitOid: event.mergeCommitOid ?? existingPost.mergeCommitOid,
        requesterNotifiedAt: event.requesterNotified
          ? (existingPost.requesterNotifiedAt ?? event.at)
          : existingPost.requesterNotifiedAt,
        requesterNotice: event.requesterNotice ?? existingPost.requesterNotice,
        changelogAppendedAt: event.changelogAppended
          ? (existingPost.changelogAppendedAt ?? event.at)
          : existingPost.changelogAppendedAt,
        changelogEntry: event.changelogEntry ?? existingPost.changelogEntry,
      };
      const parts: string[] = [];
      if (next.postMerge.requesterNotifiedAt) parts.push("Requester notified");
      if (next.postMerge.changelogAppendedAt) parts.push("Changelog updated");
      pushStep({
        id: `post_merge:${next.prNumber ?? next.id}`,
        stage: "land",
        kind: "post_merge",
        status: "done",
        title: "Post-merge follow-up complete",
        detail: parts.length > 0 ? parts.join(" · ") : "Post-merge follow-up recorded",
        undoNote: next.postMerge.changelogAppendedAt
          ? "Undo: remove the appended line from CHANGELOG.md"
          : undefined,
        evidenceRef: next.postMerge.mergeCommitOid ?? next.headOid,
        startedAt: event.at,
        completedAt: event.at,
      });
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "main_revert_detected": {
      if (next.prLifecycle !== "merged" && !next.postMerge) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      const existingPost = next.postMerge ?? { mergedAt: event.at };
      const sameRevert = existingPost.revertCommitOid === event.revertCommitOid;
      const evalUpdated = (event.evalCaseId && event.evalCaseId !== existingPost.evalCaseId)
        || (event.evalCohortPath && event.evalCohortPath !== existingPost.evalCohortPath);
      if (sameRevert && !evalUpdated) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.postMerge = {
        ...existingPost,
        revertDetectedAt: existingPost.revertDetectedAt ?? event.at,
        revertCommitOid: event.revertCommitOid,
        revertSubject: event.revertSubject,
        evalCaseId: event.evalCaseId ?? existingPost.evalCaseId,
        evalCohortPath: event.evalCohortPath ?? existingPost.evalCohortPath,
      };
      next.stage = "land";
      next.status = "needs_you";
      next.activeRole = undefined;
      next.blockerKind = "reverted";
      next.blockerReason = `Reverted on main (${event.revertCommitOid.slice(0, 7)}): ${event.revertSubject}`;
      pushStep({
        id: `reverted:${event.revertCommitOid}`,
        stage: "land",
        kind: "reverted",
        status: "gate",
        title: `Reverted on main (${event.revertCommitOid.slice(0, 7)})`,
        detail: next.postMerge.evalCaseId
          ? `${event.revertSubject} · Captured review eval case ${next.postMerge.evalCaseId}`
          : event.revertSubject,
        evidenceRef: event.revertCommitOid,
        startedAt: event.at,
        completedAt: event.at,
      });
      if (!sameRevert) {
        if (mode === "enforce" || mode === "semi_auto") {
          effects.push({
            kind: "record_revert_eval",
            runId: next.id,
            revertCommitOid: event.revertCommitOid,
            revertSubject: event.revertSubject,
            revertBody: event.revertBody,
          });
        } else if (mode === "observe") {
          recordObserve(
            "post_merge",
            `revert_eval:${event.revertCommitOid}`,
            `Capture revert eval case for #${next.prNumber ?? next.referenceLabel}`,
            event.revertSubject,
            event.at,
          );
        }
      }
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "snooze_updated": {
      const nextUntil = event.snoozedUntil === null ? undefined : event.snoozedUntil;
      if (next.snoozedUntil === nextUntil) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.snoozedUntil = nextUntil;
      pushStep({
        id: `snooze:${nextUntil ?? "clear"}:${event.at}`,
        stage: next.stage,
        kind: "snoozed",
        status: "done",
        title: nextUntil ? "Snoozed by operator" : "Unsnoozed by operator",
        detail: event.reason ?? (nextUntil ? `Hidden from walkthrough until ${new Date(nextUntil).toISOString()}` : "Returned to active walkthrough"),
        startedAt: event.at,
        completedAt: event.at,
      });
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "client_merge_queued": {
      if (next.prLifecycle === "merged" || next.prLifecycle === "closed") {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      if (
        next.clientMergeQueue?.status === "waiting"
        && next.clientMergeQueue.headOid === event.headOid
        && next.clientMergeQueue.prNumber === event.prNumber
      ) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.clientMergeQueue = {
        prNumber: event.prNumber,
        prUrl: event.prUrl,
        headOid: event.headOid,
        method: "squash",
        armedAt: event.at,
        armedBy: event.armedBy,
        status: "waiting",
        lastReason: `Waiting for green checks and clean merge state on ${event.headOid.slice(0, 7)}`,
        updatedAt: event.at,
      };
      pushStep({
        id: `client-merge-queued:${event.headOid}:${event.at}`,
        stage: "land",
        kind: "client_merge_queued",
        status: "waiting",
        title: `Queued client auto-merge for #${event.prNumber}`,
        detail: `Armed squash merge on commit ${event.headOid.slice(0, 7)} once checks pass with no merge conflicts.`,
        undoNote: "Cancel client auto-merge anytime from the Factory card before checks turn green.",
        evidenceRef: event.headOid,
        startedAt: event.at,
      });
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "client_merge_cancelled": {
      if (!next.clientMergeQueue || next.clientMergeQueue.status === "cancelled" || next.clientMergeQueue.status === "merged") {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.clientMergeQueue = {
        ...next.clientMergeQueue,
        status: "cancelled",
        lastReason: event.reason ?? "Cancelled by operator",
        updatedAt: event.at,
      };
      pushStep({
        id: `client-merge-cancelled:${event.at}`,
        stage: "land",
        kind: "client_merge_cancelled",
        status: "done",
        title: "Cancelled client auto-merge",
        detail: next.clientMergeQueue.lastReason ?? "Cancelled by operator",
        startedAt: event.at,
        completedAt: event.at,
      });
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "client_merge_status_updated": {
      if (!next.clientMergeQueue) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      if (
        next.clientMergeQueue.status === event.status
        && next.clientMergeQueue.lastReason === event.reason
      ) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.clientMergeQueue = {
        ...next.clientMergeQueue,
        status: event.status,
        ...(event.reason !== undefined ? { lastReason: event.reason } : {}),
        updatedAt: event.at,
      };
      if (event.status === "merged") {
        next.prLifecycle = "merged";
        next.stage = "land";
        next.status = "completed";
        next.activeRole = undefined;
        next.blockerKind = undefined;
        next.blockerReason = undefined;
        pushStep({
          id: `client-merged:${next.clientMergeQueue.headOid}`,
          stage: "land",
          kind: "client_merged",
          status: "done",
          title: `Squash-merged #${next.clientMergeQueue.prNumber}`,
          detail: event.reason ?? `Merged commit ${next.clientMergeQueue.headOid.slice(0, 7)} via client auto-merge queue.`,
          evidenceRef: next.clientMergeQueue.headOid,
          startedAt: event.at,
          completedAt: event.at,
        });
      } else if (event.status === "blocked") {
        next.status = "needs_you";
        next.blockerKind = "enqueue_failed";
        next.blockerReason = event.reason ?? "Client auto-merge was blocked";
      }
      return finalize(current, next, effects, observeEntries, event.at);
    }

    case "conditional_merge_updated": {
      if (event.expectedGate !== undefined && (event.expectedGate?.id !== current.conditionalMergeGate?.id
        || event.expectedGate?.status !== current.conditionalMergeGate?.status
        || event.expectedGate?.turnId !== current.conditionalMergeGate?.turnId
        || event.expectedGate?.updatedAt !== current.conditionalMergeGate?.updatedAt)) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      if (event.gate.status === "merging" && (isStopped() || next.review.pendingComments?.length || next.review.openBlockers)) {
        return { run: current, changed: false, effects: [], observeEntries: [] };
      }
      next.conditionalMergeGate = structuredClone(event.gate);
      if (isStopped() && event.gate.status === "aborted") return finalize(current, next, effects, observeEntries, event.at);
      recordConditionalMergeOutcome(next, event, pushStep);
      return finalize(current, next, effects, observeEntries, event.at);
    }
  }
}

function recordConditionalMergeOutcome(
  next: FactoryRun,
  event: Extract<FactoryRunEvent, { kind: "conditional_merge_updated" }>,
  pushStep: (step: FactoryRunStep) => void,
): void {
  if (event.gate.status === "merged") {
    next.prLifecycle = "merged";
    next.stage = "land";
    next.status = "completed";
    next.activeRole = undefined;
    next.blockerKind = undefined;
    next.blockerReason = undefined;
    pushStep({
      id: `conditional-merged:${event.gate.id}`,
      stage: "land",
      kind: "client_merged",
      status: "done",
      title: `Merged #${event.gate.prNumber} after conditional gate`,
      detail: event.gate.reason ?? `Merged commit ${(event.gate.targetHeadOid ?? event.gate.initialHeadOid ?? "").slice(0, 7)} after follow-up, review, and CI passed.`,
      evidenceRef: event.gate.targetHeadOid ?? event.gate.initialHeadOid,
      startedAt: event.at,
      completedAt: event.at,
    });
  } else if (event.gate.status === "queued") {
    next.stage = "land";
    next.status = "active";
    next.blockerKind = undefined;
    next.blockerReason = undefined;
    pushStep({
      id: `conditional-queued:${event.gate.id}`,
      stage: "land",
      kind: "client_merge_queued",
      status: "done",
      title: `Admitted #${event.gate.prNumber} to merge queue`,
      detail: event.gate.reason ?? `Admitted commit ${(event.gate.targetHeadOid ?? event.gate.initialHeadOid ?? "").slice(0, 7)} to GitHub merge queue.`,
      evidenceRef: event.gate.targetHeadOid ?? event.gate.initialHeadOid,
      startedAt: event.at,
      completedAt: event.at,
    });
  } else if (event.gate.status === "aborted") {
    next.status = "needs_you";
    next.blockerKind = "enqueue_failed";
    next.blockerReason = event.gate.reason ?? "Conditional auto-merge aborted";
    pushStep({
      id: `conditional-aborted:${event.gate.id}`,
      stage: "land",
      kind: "client_merge_cancelled",
      status: "gate",
      title: `Parked conditional merge for #${event.gate.prNumber}`,
      detail: event.gate.reason ?? "Conditional auto-merge aborted and raised a Project to-do decision card.",
      evidenceRef: event.gate.targetHeadOid ?? event.gate.initialHeadOid,
      startedAt: event.at,
      completedAt: event.at,
    });
  }
}

export type ClientAutoMergeReadinessResult =
  | { ready: true; headOid: string; prNumber: number; prUrl: string }
  | { ready: false; cancel: boolean; reason: string };

/**
 * Pure safety gate for the operator-armed client-side squash auto-merge queue.
 * Enforces exact head commit pinning (any new commit cancels auto-merge),
 * passing checks, clean mergeability, non-draft open status, and project guards.
 */
export function evaluateClientAutoMergeReadiness(
  run: FactoryRun,
  prState: {
    lifecycle?: "open" | "closed" | "merged";
    draft?: boolean;
    headOid?: string;
    checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
    mergeableState?: FactoryPrMergeableState;
  },
  guards: Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">,
): ClientAutoMergeReadinessResult {
  const entry = run.clientMergeQueue;
  if (!entry || entry.status !== "waiting") {
    return { ready: false, cancel: false, reason: "Client auto-merge is not armed." };
  }
  if (entry.prNumber !== run.prNumber || normalizeFactoryPrUrl(entry.prUrl) !== normalizeFactoryPrUrl(run.prUrl)) {
    return { ready: false, cancel: true, reason: "PR target changed. Re-arm client auto-merge for the current repository." };
  }
  if (run.status === "paused" || run.status === "taken_over") {
    return { ready: false, cancel: false, reason: `Run is ${run.status}.` };
  }
  if (prState.lifecycle === "merged" || prState.lifecycle === "closed") {
    return { ready: false, cancel: true, reason: `PR is already ${prState.lifecycle}.` };
  }
  if (prState.draft) {
    return { ready: false, cancel: false, reason: "PR is still a draft." };
  }
  if (!prState.headOid) {
    return { ready: false, cancel: false, reason: "PR head commit has not been observed yet." };
  }
  if (prState.headOid.toLowerCase() !== entry.headOid.toLowerCase()) {
    return {
      ready: false,
      cancel: true,
      reason: `PR head moved from ${entry.headOid.slice(0, 7)} to ${prState.headOid.slice(0, 7)}; re-arm after reviewing new commits.`,
    };
  }
  if (guards.handsOff) {
    return { ready: false, cancel: false, reason: "Blocked by repository hands-off rule." };
  }
  if (guards.mergeHeld) {
    return { ready: false, cancel: false, reason: "Blocked by active Continue After merge hold." };
  }
  if (guards.forgeAutomationPaused) {
    return { ready: false, cancel: false, reason: "Forge Automation is paused for this project." };
  }
  if (run.prFilesIncomplete || run.prFilesHeadOid !== entry.headOid) {
    return { ready: false, cancel: false, reason: "Waiting for the complete changed-file list." };
  }
  if (prState.checksState !== "passed") {
    return {
      ready: false,
      cancel: false,
      reason: prState.checksState === "failed"
        ? "Checks are failing."
        : "Waiting for checks to pass.",
    };
  }
  if (prState.mergeableState === "conflicting" || prState.mergeableState === "dirty") {
    return { ready: false, cancel: false, reason: "PR has a merge conflict." };
  }
  if (prState.mergeableState !== "clean" && prState.mergeableState !== "mergeable") {
    return { ready: false, cancel: false, reason: "Waiting for GitHub to confirm mergeability with no conflicts." };
  }
  return {
    ready: true,
    headOid: entry.headOid,
    prNumber: entry.prNumber,
    prUrl: entry.prUrl,
  };
}

function evaluateReadyTransitions(
  run: FactoryRun,
  guards: FactoryAutopilotGuardState,
  effects: FactoryAutopilotSideEffect[],
  recordObserve: (
    step: FactoryObserveStepKind,
    dedupKey: string,
    wouldHaveAction: string,
    wouldHaveDetail: string,
    at: number,
  ) => void,
  checkCapsBeforeAction: (at: number) => boolean,
  pushStep: (step: FactoryRunStep) => void,
  at: number,
): void {
  const mode = run.policy.autopilot.mode;
  const head = run.headOid;
  if (!head || !run.prNumber || run.prDraft || run.prFirstParty === false || run.prLifecycle !== "open") {
    return;
  }

  const checksPassed = run.verification?.headOid === head && run.verification.checksState === "passed";
  const checksPending = run.verification?.headOid === head && run.verification.checksState === "pending";
  const verifierRequired = run.policy.verify.commands.length > 0;
  const verifierDone = !verifierRequired || (run.verification?.headOid === head && run.verification.verifierPassed === true);
  const verifierFailed = verifierRequired && run.verification?.headOid === head && run.verification.verifierPassed === false;

  const invalidEnvironment = run.policy.verify.environmentError;
  if ((verifierFailed || invalidEnvironment) && (run.stage === "verify" || (run.stage === "land" && !run.queuedInMergeQueue)
    || (invalidEnvironment && run.stage === "review"))) {
    run.stage = "verify";
    run.status = "needs_you";
    run.activeRole = undefined;
    run.blockerReason = invalidEnvironment
      ? "Fix verify.environment on the default branch, then start a new run with the corrected policy."
      : (run.blockerKind === "verifier_failed" && run.blockerReason) || "Verification failed at current head";
    run.blockerKind = "verifier_failed";
    run.activeSummary = invalidEnvironment ? "Verification held" : "Verification failed";
    return;
  }

  if (run.stage === "verify") {
    if (verifierRequired && run.verification?.verifierPassed !== true) {
      if (mode === "enforce") {
        if (checkCapsBeforeAction(at)) {
          run.status = "active";
          run.activeRole = "Verifier";
          run.blockerKind = undefined;
          run.blockerReason = undefined;
          run.activeSummary = `Running ${run.policy.verify.commands.join(", ")}`;
          effects.push({
            kind: "start_verifier",
            runId: run.id,
            headOid: head,
            commands: [...run.policy.verify.commands],
            uiPaths: [...run.policy.verify.uiPaths],
          });
        }
      } else {
        run.status = "waiting";
        run.activeRole = undefined;
        run.blockerKind = undefined;
        run.blockerReason = undefined;
        run.activeSummary = checksPending ? "Checks in progress" : "Waiting for verification";
      }
      return;
    }

    if (!checksPassed) {
      run.status = "waiting";
      run.activeRole = undefined;
      run.blockerKind = undefined;
      run.blockerReason = undefined;
      run.activeSummary = checksPending ? "Checks in progress" : "Waiting for checks at current head";
      return;
    }

    // Checks passed + verifier passed -> move to Review!
    run.stage = "review";
  }

  if (run.stage === "review") {
    if (!checksPassed || !verifierDone) {
      run.stage = "verify";
      run.status = "waiting";
      run.activeRole = undefined;
      run.blockerKind = undefined;
      run.blockerReason = undefined;
      return;
    }
    if (run.review.roundCapHit) {
      run.status = "needs_you";
      run.activeRole = undefined;
      run.blockerKind = "round_cap";
      run.blockerReason = run.blockerReason || `Round cap: ${run.review.maxRounds} rounds reached`;
      return;
    }
    const pendingCommentCount = run.review.pendingComments?.length ?? 0;
    if (
      run.review.maxRounds === 0
      || (run.review.settled && run.review.lastReviewedHeadOid === head && run.review.openBlockers === 0 && pendingCommentCount === 0)
    ) {
      run.stage = "land";
    } else if (
      run.review.lastReviewedHeadOid === head
      || (run.status === "active" && run.activeRole === "Steward")
      || run.review.openBlockers > 0
      || pendingCommentCount > 0
    ) {
      // Do not clobber an active Steward or start a duplicate review on the same unfixed head.
      return;
    } else if (run.review.round < run.review.maxRounds) {
      const nextRound = run.review.round + 1;
      const diffScope = nextRound === 1 ? "full_diff" : run.policy.review.laterRounds;
      if (mode === "enforce") {
        if (checkCapsBeforeAction(at)) {
          run.status = "active";
          run.activeRole = "Reviewer";
          run.blockerKind = undefined;
          run.blockerReason = undefined;
          run.activeSummary = `Round ${nextRound} of ${run.review.maxRounds}${diffScope === "new_diff" ? ", new diff only" : ""}`;
          effects.push({
            kind: "start_review",
            runId: run.id,
            headOid: head,
            previousHeadOid: run.review.lastReviewedHeadOid,
            round: nextRound,
            diffScope,
            postedFindingKeys: [...run.review.postedFindingKeys],
          });
        }
      } else if (mode === "observe") {
        run.status = "waiting";
        run.activeRole = undefined;
        run.blockerKind = undefined;
        run.blockerReason = undefined;
        run.activeSummary = `Would start review round ${nextRound} of ${run.review.maxRounds}`;
        recordObserve(
          "start_review",
          `review:${head}:r${nextRound}`,
          `Start review round ${nextRound}`,
          `Checks passed at ${head.slice(0, 7)}`,
          at,
        );
      } else {
        run.status = "waiting";
        run.activeRole = undefined;
        run.blockerKind = undefined;
        run.blockerReason = undefined;
        run.activeSummary = "Waiting for review";
      }
      return;
    } else {
      // All review rounds were already spent on earlier heads; escalate to Needs you instead of stalling.
      run.review.roundCapHit = true;
      run.status = "needs_you";
      run.activeRole = undefined;
      run.blockerKind = "round_cap";
      run.blockerReason = `Round cap: ${run.review.maxRounds} rounds already used; review commit ${head.slice(0, 7)} manually`;
      recordObserve(
        "stop_round_cap",
        `round_cap:${head}:exhausted`,
        `Stop at round ${run.review.maxRounds}`,
        run.blockerReason,
        at,
      );
      return;
    }
  }

  if (run.stage === "land") {
    if (!checksPassed || !verifierDone) {
      if (run.queuedInMergeQueue) return;
      run.stage = "verify";
      run.status = "waiting";
      run.activeRole = undefined;
      run.blockerKind = undefined;
      run.blockerReason = undefined;
      run.activeSummary = checksPending
        ? "Checks in progress"
        : verifierDone ? "Waiting for checks at current head" : "Waiting for verification";
      return;
    }
    const pendingCommentCount = run.review.pendingComments?.length ?? 0;
    const reviewSatisfied = (run.review.maxRounds === 0 || (run.review.settled && run.review.lastReviewedHeadOid === head))
      && run.review.openBlockers === 0
      && pendingCommentCount === 0;
    if (!reviewSatisfied) {
      if (run.queuedInMergeQueue) return;
      run.stage = "review";
      run.status = "waiting";
      run.activeRole = undefined;
      run.blockerKind = undefined;
      run.blockerReason = undefined;
      run.activeSummary = "Waiting for review";
      return;
    }
    // File evidence gates seat evaluation and enqueue, even after verification and review pass.
    if (run.prFilesIncomplete || run.prFilesHeadOid !== head) return;
    const seats = run.seats?.commitOid === head
      ? run.seats
      : evaluateSeats({
        policy: run.policy,
        commitOid: head,
        changedFiles: run.changedFiles,
        jevMissing: true,
        approvals: [],
      });
    run.seats = seats;

    if (!seats.satisfied) {
      run.status = "needs_you";
      run.activeRole = undefined;
      run.blockerKind = "seats_needed";
      const remaining = seats.requiredSeats - seats.filledSeats;
      run.blockerReason = `Approve: ${remaining} more ${remaining === 1 ? "person" : "people"} required (${seats.filledSeats}/${seats.requiredSeats})`;
      return;
    }

    // GitHub already owns the queue entry. Keep approval warnings current without enqueueing again.
    if (run.queuedInMergeQueue) {
      if (run.blockerKind === "seats_needed") {
        run.status = "waiting";
        run.blockerKind = undefined;
        run.blockerReason = undefined;
        run.activeSummary = "In the merge queue";
      }
      return;
    }

    if (guards.operatorLandingOnly) {
      run.status = "needs_you";
      run.activeRole = undefined;
      run.blockerKind = undefined;
      run.blockerReason = undefined;
      run.activeSummary = "Ready for you to land";
      return;
    }

    if (guards.forgeAutomationPaused) {
      run.status = "needs_you";
      run.activeRole = undefined;
      run.blockerKind = "forge_paused";
      run.blockerReason = "Forge Automation is paused for this project";
      return;
    }
    if (guards.handsOff) {
      run.status = "needs_you";
      run.activeRole = undefined;
      run.blockerKind = "hands_off";
      run.blockerReason = "Hands-off rule prevents automatic enqueue";
      return;
    }
    if (guards.mergeHeld) {
      run.status = "needs_you";
      run.activeRole = undefined;
      run.blockerKind = "merge_hold";
      run.blockerReason = "Active merge hold prevents enqueue";
      return;
    }

    if (mode === "enforce") {
      if (checkCapsBeforeAction(at)) {
        run.status = "waiting";
        run.activeRole = undefined;
        run.blockerKind = undefined;
        run.blockerReason = undefined;
        run.queuedInMergeQueue = true;
        run.activeSummary = `Enqueued into merge queue (${seats.requiredSeats} ${seats.requiredSeats === 1 ? "person" : "people"} required)`;
        pushStep({
          id: `enqueue:${head}`,
          stage: "land",
          kind: "enqueued",
          status: "done",
          title: `Enqueued #${run.prNumber} into merge queue`,
          detail: `Head ${head.slice(0, 7)} · ${seats.filledSeats}/${seats.requiredSeats} human seats satisfied`,
          undoNote: `Undo: dequeue #${run.prNumber} from GitHub merge queue`,
          evidenceRef: head,
          startedAt: at,
          completedAt: at,
        });
        effects.push({
          kind: "enqueue",
          runId: run.id,
          prNumber: run.prNumber,
          headOid: head,
          baseOid: run.baseOid,
        });
      }
    } else if (mode === "observe") {
      run.status = "waiting";
      run.activeRole = undefined;
      run.blockerKind = undefined;
      run.blockerReason = undefined;
      run.activeSummary = `Would enqueue (${seats.band ?? "strict"} · ${seats.requiredSeats} seats)`;
      recordObserve(
        "enqueue",
        `enqueue:${head}`,
        `Enqueue #${run.prNumber}`,
        `Head ${head.slice(0, 7)} · ${seats.requiredSeats} human seats satisfied`,
        at,
      );
      pushStep({
        id: `observe:enqueue:${head}`,
        stage: "land",
        kind: "observe_would",
        status: "waiting",
        title: `Observe: would enqueue #${run.prNumber}`,
        detail: `Head ${head.slice(0, 7)} · ${seats.requiredSeats} human seats satisfied`,
        wouldHave: "Enqueue into GitHub merge queue",
        evidenceRef: head,
        startedAt: at,
      });
    } else {
      run.status = "waiting";
      run.activeRole = undefined;
      run.activeSummary = "Ready to enqueue";
    }
  }
}

function finalize(
  before: FactoryRun,
  after: FactoryRun,
  effects: FactoryAutopilotSideEffect[],
  observeEntries: FactoryObserveEntry[],
  at: number,
): FactoryAutopilotTransitionResult {
  const replaced = Object.entries(before.threads)
    .flatMap(([role, ref]) => ref && after.threads[role as keyof FactoryRun["threads"]] !== ref ? [ref] : []);
  if (replaced.length) {
    after.replacedThreadRefs = [...new Set([...after.replacedThreadRefs ?? [], ...replaced])].slice(-MAX_REPLACED_THREADS);
  }
  const beforeComparable = { ...before, revision: 0, updatedAt: 0 };
  const afterComparable = { ...after, revision: 0, updatedAt: 0 };
  const changed = JSON.stringify(beforeComparable) !== JSON.stringify(afterComparable)
    || observeEntries.length > 0;
  if (!changed) {
    return { run: before, changed: false, effects: [], observeEntries: [] };
  }
  after.revision = before.revision + 1;
  after.updatedAt = at;
  return { run: after, changed: true, effects, observeEntries };
}

function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

const OBSERVE_STEP_LABELS: ReadonlyArray<{ step: FactoryObserveStepKind; label: string }> = [
  { step: "triage_route", label: "Triage route" },
  { step: "start_builder", label: "Start builder" },
  { step: "start_review", label: "Start review" },
  { step: "stop_round_cap", label: "Stop at round 3" },
  { step: "seats", label: "Seats" },
  { step: "enqueue", label: "Enqueue" },
  { step: "post_merge", label: "After merge" },
];

export function summarizeObserveLedger(
  entries: readonly FactoryObserveEntry[],
  options: { windowDays: number; spendUsd: number; dailyCapUsd: number },
): FactoryObserveSummary {
  const byStep = new Map<FactoryObserveStepKind, FactoryObserveEntry[]>();
  for (const entry of entries) {
    const list = byStep.get(entry.step) ?? [];
    list.push(entry);
    byStep.set(entry.step, list);
  }
  const rows: FactoryObserveSummaryRow[] = OBSERVE_STEP_LABELS.map(({ step, label }) => {
    const group = byStep.get(step) ?? [];
    const resolved = group.filter((entry) => entry.agreed !== undefined);
    const agreed = resolved.filter((entry) => entry.agreed === true);
    const disagreed = resolved.length - agreed.length;
    return {
      step,
      label,
      wouldHaveCount: group.length,
      wouldHaveSummary: group.length === 0 ? "0" : `${group.length}`,
      personDidSummary: resolved.length === 0
        ? (group.length === 0 ? "—" : "Awaiting comparison")
        : disagreed === 0
          ? `Agreed on ${agreed.length}`
          : `Kept ${agreed.length}, changed ${disagreed}`,
      agreedPercent: resolved.length === 0 ? null : Math.round((agreed.length / resolved.length) * 100),
      resolvedCount: resolved.length,
    };
  });
  const enqueueEntries = byStep.get("enqueue") ?? [];
  const mergedCount = enqueueEntries.filter((e) => e.resolvedAt !== undefined).length;
  const revertedCount = entries.filter((e) => e.reverted === true).length;
  return {
    windowDays: options.windowDays,
    rows,
    mergedCount,
    revertedCount,
    spendUsd: roundUsd(options.spendUsd),
    capUsd: roundUsd(options.dailyCapUsd * options.windowDays),
  };
}

/**
 * Stateful durable coordinator over `FactoryAutopilotStore` and `reduceFactoryRun`.
 * Runs identically in Desktop main and Headless Outpost.
 */
export class FactoryAutopilotEngine {
  private readonly now: () => number;
  private readonly operatorLandingOnly: boolean;
  private readonly readCost: (projectKey: string, now: number, days?: number) => FactoryDayCost;
  private readonly dailySpendCapUsd: (projectKey: string, savedUsd: number) => number;

  constructor(
    private readonly store: FactoryAutopilotStore,
    options?: {
      now?: () => number;
      operatorLandingOnly?: boolean;
      /** The owner's one cost reading. Without it, only costs that runs report are counted. */
      readCost?: (projectKey: string, now: number, days?: number) => FactoryDayCost;
      /** The limit in force now. `savedUsd` is the one saved with the run or read with its policy. */
      dailySpendCapUsd?: (projectKey: string, savedUsd: number) => number;
    },
  ) {
    this.now = options?.now ?? Date.now;
    this.operatorLandingOnly = options?.operatorLandingOnly ?? false;
    this.dailySpendCapUsd = options?.dailySpendCapUsd ?? ((_projectKey, savedUsd) => savedUsd);
    this.readCost = options?.readCost ?? ((projectKey, now, days) => readFactoryCost({
      listRunsUpdatedSince: (key, sinceMs) => store.listRunsUpdatedSince?.(key, sinceMs)
        ?? store.listRuns(key, Number.MAX_SAFE_INTEGER).filter((run) => run.updatedAt >= sinceMs),
    }, projectKey, now, days));
  }

  readRun(projectKey: string, runId: string): FactoryRun | undefined {
    return this.store.readRun(projectKey, runId);
  }

  /** Today's Factory cost for a project, from the reading every cap compares. */
  readDayCost(projectKey: string): FactoryDayCost {
    return this.readCost(projectKey, this.now());
  }

  listRuns(projectKey: string, limit?: number): FactoryRun[] {
    return this.store.listRuns(projectKey, limit);
  }

  listRunsByPrNumber(prNumber: number, limit?: number, repository?: string): FactoryRun[] {
    return this.store.listRunsByPrNumber?.(prNumber, limit, repository) ?? [];
  }

  iterateActiveConditionalMergeRuns(): Iterable<FactoryRun> {
    return this.store.iterateActiveConditionalMergeRuns?.()
      ?? this.store.listActiveConditionalMergeRuns?.(Number.MAX_SAFE_INTEGER) ?? [];
  }

  readProjectSnapshot(input: {
    projectKey: string;
    repository?: string;
    policy: FactoryPolicy;
    policyWarnings: string[];
    windowDays?: number;
  }): FactoryAutopilotProjectSnapshot & { cost: FactoryDayCost } {
    const now = this.now();
    const windowDays = input.windowDays ?? 9;
    const runs = this.store.listRuns(input.projectKey, 100);
    const cost = this.readCost(input.projectKey, now);
    const activeRunCount = runs.filter((run) => run.status === "active").length;
    const sinceMs = now - windowDays * 24 * 60 * 60 * 1000;
    const observeEntries = this.store.listObserveEntries(input.projectKey, sinceMs, 200);
    const dailySpendCapUsd = this.dailySpendCapUsd(input.projectKey, input.policy.autopilot.dailySpendUsd);
    const observeSummary = summarizeObserveLedger(observeEntries, {
      windowDays,
      spendUsd: this.readCost(input.projectKey, now, windowDays).usedUsd,
      dailyCapUsd: dailySpendCapUsd,
    });
    return {
      projectKey: input.projectKey,
      repository: input.repository,
      policy: input.policy,
      policyWarnings: input.policyWarnings,
      policySource: input.policy.policySource ?? (input.policy.source.found ? "repo" : "default"),
      repoPolicyFound: input.policy.source.found,
      todaySpendUsd: cost.usedUsd,
      dailySpendCapUsd,
      cost,
      activeRunCount,
      maxConcurrentRuns: input.policy.autopilot.maxConcurrentRuns,
      runs,
      observeSummary,
      observeEntries: observeEntries.slice(0, 50),
      observedAt: now,
    };
  }

  attachOrUpdateManualPr(input: {
    projectKey: string;
    repository: string;
    repositoryId: string;
    prNumber: number;
    title: string;
    url: string;
    policy: FactoryPolicy;
    headOid?: string;
    baseOid?: string;
    mergeCommitOid?: string;
    draft?: boolean;
    firstParty?: boolean;
    lifecycle?: "open" | "closed" | "merged";
    mergeableState?: FactoryPrMergeableState;
    changedFiles?: string[];
    filesIncomplete?: boolean;
    checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
    reviewDecision?: "approved" | "changes_requested" | "review_required";
    queuedInMergeQueue?: boolean;
    /** The operator imported this PR explicitly; mark the run so scope pruning keeps it. */
    imported?: boolean;
    guards?: Partial<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>;
  }): FactoryAutopilotTransitionResult {
    const now = this.now();
    const sourceKey = `pr:${input.repositoryId}:${input.prNumber}`;
    let existing = this.store.readRunBySource(input.projectKey, sourceKey)
      ?? this.store.listRuns(input.projectKey, 200).find((run) => run.prNumber === input.prNumber
        && factoryRunMatchesRepository(run, input.repository, input.repositoryId));
    const guards = this.computeGuards(input.projectKey, input.policy, input.guards);
    if (!existing) {
      const created = createManualPrRun({
        projectKey: input.projectKey,
        repository: input.repository,
        repositoryId: input.repositoryId,
        prNumber: input.prNumber,
        title: input.title,
        url: input.url,
        policy: input.policy,
        headOid: input.headOid,
        baseOid: input.baseOid,
        draft: input.draft,
        firstParty: input.firstParty,
        lifecycle: input.lifecycle,
        mergeableState: input.mergeableState,
        changedFiles: input.changedFiles,
        checksState: input.checksState,
        reviewDecision: input.reviewDecision,
        ...(input.imported ? { importedAt: now } : {}),
        now,
      });
      const reduced = reduceFactoryRun(created, {
        kind: "pr_observed",
        filesIncomplete: input.filesIncomplete,
        prNumber: input.prNumber,
        prUrl: input.url,
        title: input.title,
        headOid: input.headOid,
        baseOid: input.baseOid,
        mergeCommitOid: input.mergeCommitOid,
        draft: input.draft,
        firstParty: input.firstParty,
        lifecycle: input.lifecycle,
        mergeableState: input.mergeableState,
        changedFiles: input.changedFiles,
        checksState: input.checksState,
        reviewDecision: input.reviewDecision,
        queuedInMergeQueue: input.queuedInMergeQueue,
        at: now,
      }, guards);
      const toPersist = { ...reduced.run, revision: 1 };
      this.store.saveRunAndObserveEntries(undefined, toPersist, reduced.observeEntries);
      return { run: toPersist, changed: true, effects: reduced.effects, observeEntries: reduced.observeEntries };
    }

    let candidate = existing;
    let preChanged = false;
    if (input.imported && existing.source.kind === "manual_pr") {
      const needsImportStamp = existing.source.importedAt === undefined;
      const needsReactivate = existing.status === "cancelled"
        && (input.lifecycle === undefined || input.lifecycle === "open");
      if (needsImportStamp || needsReactivate) {
        preChanged = true;
        candidate = {
          ...existing,
          source: { ...existing.source, importedAt: existing.source.importedAt ?? now },
          ...(needsReactivate
            ? {
              status: "active" as const,
              activeSummary: undefined,
              blockerKind: undefined,
              blockerReason: undefined,
              completedAt: undefined,
            }
            : {}),
        };
      }
    }

    const event: FactoryRunEvent = {
      kind: "pr_observed",
      repository: input.repository,
      effectiveMode: input.policy.autopilot.mode,
      filesIncomplete: input.filesIncomplete,
      prNumber: input.prNumber,
      prUrl: input.url,
      title: input.title,
      headOid: input.headOid,
      baseOid: input.baseOid,
      mergeCommitOid: input.mergeCommitOid,
      draft: input.draft,
      firstParty: input.firstParty,
      lifecycle: input.lifecycle,
      mergeableState: input.mergeableState,
      changedFiles: input.changedFiles,
      checksState: input.checksState,
      reviewDecision: input.reviewDecision,
      queuedInMergeQueue: input.queuedInMergeQueue,
      at: now,
    };
    const reduced = reduceFactoryRun(candidate, event, guards);
    if (!preChanged && !reduced.changed && reduced.observeEntries.length === 0) {
      return { run: existing, changed: false, effects: [], observeEntries: [] };
    }
    const nextRun: FactoryRun = reduced.changed
      ? reduced.run
      : { ...candidate, updatedAt: now, revision: existing.revision + 1 };
    this.store.saveRunAndObserveEntries(existing.revision, nextRun, reduced.observeEntries);
    return {
      run: nextRun,
      changed: true,
      effects: reduced.effects,
      observeEntries: reduced.observeEntries,
    };
  }

  /**
   * Batch-syncs a list of manual PRs in O(1) `listRuns` SQLite reads instead of
   * scanning all runs per PR. Keeps the active-run count updated as runs
   * transition inside the batch. Observing a PR costs nothing, so one cost
   * reading covers the batch.
   */
  syncManualPrBatch(input: {
    projectKey: string;
    repository: string;
    repositoryId: string;
    policy: FactoryPolicy;
    items: ReadonlyArray<{
      prNumber: number;
      title: string;
      url: string;
      headOid?: string;
      baseOid?: string;
      mergeCommitOid?: string;
      draft?: boolean;
      firstParty?: boolean;
      lifecycle?: "open" | "closed" | "merged";
      mergeableState?: FactoryPrMergeableState;
      changedFiles?: string[];
      filesIncomplete?: boolean;
      checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
      reviewDecision?: "approved" | "changes_requested" | "review_required";
      queuedInMergeQueue?: boolean;
      guards?: Partial<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>;
    }>;
  }): FactoryAutopilotTransitionResult[] {
    if (input.items.length === 0) return [];
    const existingRuns = this.store.listRuns(input.projectKey, 200);
    const bySourceKey = new Map<string, FactoryRun>();
    const byPrNumber = new Map<number, FactoryRun>();
    for (const run of existingRuns) {
      if (!factoryRunMatchesRepository(run, input.repository, input.repositoryId)) continue;
      bySourceKey.set(run.sourceKey, run);
      if (run.prNumber !== undefined && !byPrNumber.has(run.prNumber)) {
        byPrNumber.set(run.prNumber, run);
      }
    }
    const { usedUsd: todaySpendUsd } = this.readCost(input.projectKey, this.now());
    const dailySpendCapUsd = this.dailySpendCapUsd(input.projectKey, input.policy.autopilot.dailySpendUsd);
    let activeRunCount = existingRuns.filter((run) => run.status === "active").length;

    const results: FactoryAutopilotTransitionResult[] = [];
    for (const pr of input.items) {
      const now = this.now();
      const sourceKey = `pr:${input.repositoryId}:${pr.prNumber}`;
      const existing = bySourceKey.get(sourceKey) ?? byPrNumber.get(pr.prNumber);
      const guards: FactoryAutopilotGuardState = {
        todaySpendUsd,
        dailySpendCapUsd,
        activeRunCount,
        handsOff: pr.guards?.handsOff,
        mergeHeld: pr.guards?.mergeHeld,
        forgeAutomationPaused: pr.guards?.forgeAutomationPaused,
        operatorLandingOnly: this.operatorLandingOnly,
      };
      if (!existing) {
        const created = createManualPrRun({
          projectKey: input.projectKey,
          repository: input.repository,
          repositoryId: input.repositoryId,
          prNumber: pr.prNumber,
          title: pr.title,
          url: pr.url,
          policy: input.policy,
          headOid: pr.headOid,
          baseOid: pr.baseOid,
          draft: pr.draft,
          firstParty: pr.firstParty,
          lifecycle: pr.lifecycle,
          mergeableState: pr.mergeableState,
          changedFiles: pr.changedFiles,
          checksState: pr.checksState,
          reviewDecision: pr.reviewDecision,
          now,
        });
        const reduced = reduceFactoryRun(created, {
          kind: "pr_observed",
          filesIncomplete: pr.filesIncomplete,
          prNumber: pr.prNumber,
          prUrl: pr.url,
          title: pr.title,
          headOid: pr.headOid,
          baseOid: pr.baseOid,
          mergeCommitOid: pr.mergeCommitOid,
          draft: pr.draft,
          firstParty: pr.firstParty,
          lifecycle: pr.lifecycle,
          mergeableState: pr.mergeableState,
          changedFiles: pr.changedFiles,
          checksState: pr.checksState,
          reviewDecision: pr.reviewDecision,
          queuedInMergeQueue: pr.queuedInMergeQueue,
          at: now,
        }, guards);
        const toPersist = { ...reduced.run, revision: 1 };
        this.store.saveRunAndObserveEntries(undefined, toPersist, reduced.observeEntries);
        bySourceKey.set(toPersist.sourceKey, toPersist);
        byPrNumber.set(pr.prNumber, toPersist);
        if (toPersist.status === "active") activeRunCount += 1;
        results.push({ run: toPersist, changed: true, effects: reduced.effects, observeEntries: reduced.observeEntries });
        continue;
      }

      const wasActive = existing.status === "active";
      const reduced = this.applyEventWithGuards(existing, {
        kind: "pr_observed",
        repository: input.repository,
        filesIncomplete: pr.filesIncomplete,
        effectiveMode: input.policy.autopilot.mode,
        prNumber: pr.prNumber,
        prUrl: pr.url,
        title: pr.title,
        headOid: pr.headOid,
        baseOid: pr.baseOid,
        mergeCommitOid: pr.mergeCommitOid,
        draft: pr.draft,
        firstParty: pr.firstParty,
        lifecycle: pr.lifecycle,
        mergeableState: pr.mergeableState,
        changedFiles: pr.changedFiles,
        checksState: pr.checksState,
        reviewDecision: pr.reviewDecision,
        queuedInMergeQueue: pr.queuedInMergeQueue,
        at: now,
      }, guards);
      if (reduced.changed) {
        bySourceKey.set(reduced.run.sourceKey, reduced.run);
        byPrNumber.set(pr.prNumber, reduced.run);
        if (wasActive !== (reduced.run.status === "active")) {
          activeRunCount += reduced.run.status === "active" ? 1 : -1;
        }
      }
      results.push(reduced);
    }
    return results;
  }

  private applyEventWithGuards(
    existing: FactoryRun,
    event: FactoryRunEvent,
    guards: FactoryAutopilotGuardState,
  ): FactoryAutopilotTransitionResult {
    const result = reduceFactoryRun(existing, event, guards);
    if (result.changed) {
      this.store.saveRunAndObserveEntries(existing.revision, result.run, result.observeEntries);
    }
    return result;
  }

  startIssueRun(input: {
    projectKey: string;
    repository: string;
    source: Extract<FactoryRunSource, { kind: "issue" | "red_main" }>;
    title: string;
    policy: FactoryPolicy;
  }): { run: FactoryRun; created: boolean } {
    const sourceKey = factoryRunSourceKey(input.source);
    const existing = this.store.readRunBySource(input.projectKey, sourceKey);
    if (existing) return { run: existing, created: false };
    const created = createIssueRun({ ...input, now: this.now() });
    this.store.saveRunAndObserveEntries(undefined, created, []);
    return { run: created, created: true };
  }

  /** Revoke authority before a newer observation can supersede this snapshot.
   * No policy lookup, dispatch or automatic re-arming belongs on this path. */
  revokePrAuthority(run: FactoryRun, observation: {
    headOid?: string;
    baseOid?: string;
    lifecycle: "open" | "closed" | "merged";
  }): void {
    if (run.prLifecycle === "merged") return;
    const { headOid, baseOid, lifecycle } = observation;
    const queue = run.clientMergeQueue;
    const cancel = lifecycle !== "merged" && (queue?.status === "waiting" || queue?.status === "blocked")
      && (lifecycle === "closed" || (headOid && queue.headOid !== headOid));
    const gate = run.conditionalMergeGate;
    const assessment = gate?.assessment;
    const stale = assessment && (gate.status === "waiting_review_and_ci" || gate.status === "merging")
      && ((headOid && assessment.headOid !== headOid) || (baseOid && assessment.baseOid !== baseOid));
    const advance = lifecycle === "open" && baseOid && baseOid !== run.baseOid;
    if (!cancel && !stale && !advance) return;

    const next = structuredClone(run);
    if (advance && baseOid) {
      invalidateBaseEvidence(next, baseOid);
      invalidateSeatRisk(next);
    }
    invalidateConditionalAssessment(next, headOid, baseOid);
    const at = this.now();
    const result = cancel
      ? reduceFactoryRun(next, {
        kind: "client_merge_cancelled", at,
        reason: lifecycle === "closed" ? "PR closed" : "PR head moved. Re-arm client auto-merge after reviewing new commits.",
      }, this.computeGuards(run.projectKey, run.policy))
      : finalize(run, next, [], [], at);
    if (result.changed) this.store.saveRunAndObserveEntries(run.revision, result.run, []);
  }

  applyEvent(
    projectKey: string,
    runId: string,
    event: FactoryRunEvent,
    extraGuards?: Partial<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>,
  ): FactoryAutopilotTransitionResult {
    const existing = this.store.readRun(projectKey, runId);
    if (!existing) throw new Error(`Factory run ${runId} was not found.`);
    const guards = this.computeGuards(projectKey, existing.policy, extraGuards);
    const result = reduceFactoryRun(existing, event, guards);
    if (result.changed) {
      this.store.saveRunAndObserveEntries(existing.revision, result.run, result.observeEntries);
    }
    return result;
  }

  resolveObserveOutcome(
    projectKey: string,
    entryId: string,
    outcome: { personAction: string; agreed: boolean; reverted?: boolean },
  ): FactoryObserveEntry | undefined {
    return this.store.resolveObserveEntry(projectKey, entryId, {
      ...outcome,
      resolvedAt: this.now(),
    });
  }

  /**
   * Safely prunes unowned, zero-spend, passive `manual_pr` runs that have no
   * bound PwrAgent threads and no active operator intent (pause/takeover/merge
   * queue/conditional merge gate). Performs zero writes when nothing matches.
   */
  pruneUnownedManualPrRuns(input: {
    projectKey: string;
    repository?: string;
    repositoryId?: string;
    prNumbers?: ReadonlySet<number>;
  }): FactoryRun[] {
    if (input.prNumbers && input.prNumbers.size === 0) return [];
    const existingRuns = this.store.listRuns(input.projectKey, 200);
    const matching = existingRuns.filter((run) => {
      if (!isPrunableOverbroadFactoryRun(run)) return false;
      if (input.repository) {
        const matchesRepo = input.repositoryId
          ? factoryRunMatchesRepository(run, input.repository, input.repositoryId)
          : run.repository.toLowerCase() === input.repository.toLowerCase();
        if (!matchesRepo) return false;
      }
      if (input.prNumbers && (run.prNumber === undefined || !input.prNumbers.has(run.prNumber))) {
        return false;
      }
      return true;
    });
    if (matching.length === 0) return [];
    if (this.store.deleteRuns) {
      this.store.deleteRuns(input.projectKey, matching.map((run) => run.id));
      return matching;
    }
    const now = this.now();
    for (const run of matching) {
      if (run.status === "cancelled") continue;
      this.store.saveRunAndObserveEntries(
        run.revision,
        {
          ...run,
          status: "cancelled",
          blockerKind: undefined,
          blockerReason: undefined,
          activeSummary: "Withdrawn: outside Factory scope",
          updatedAt: now,
          revision: run.revision + 1,
        },
        [],
      );
    }
    return matching;
  }

  private computeGuards(
    projectKey: string,
    policy: FactoryPolicy,
    extra?: Partial<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>,
  ): FactoryAutopilotGuardState {
    const runs = this.store.listRuns(projectKey, 100);
    const activeRunCount = runs.filter((run) => run.status === "active").length;
    return {
      todaySpendUsd: this.readCost(projectKey, this.now()).usedUsd,
      dailySpendCapUsd: this.dailySpendCapUsd(projectKey, policy.autopilot.dailySpendUsd),
      activeRunCount,
      handsOff: extra?.handsOff,
      mergeHeld: extra?.mergeHeld,
      forgeAutomationPaused: extra?.forgeAutomationPaused,
      operatorLandingOnly: this.operatorLandingOnly,
    };
  }
}

/**
 * True only when a persisted run is a passive `manual_pr` row with zero
 * PwrAgent thread ownership, zero recorded spend, and no active operator action.
 * Never returns true for issue/red-main runs, explicitly imported PRs, thread-linked
 * runs, paused/taken-over runs, or runs armed in a merge queue / conditional merge gate.
 */
export function isPrunableOverbroadFactoryRun(run: FactoryRun): boolean {
  if (run.source.kind !== "manual_pr") return false;
  if (run.source.importedAt !== undefined) return false;
  if (
    run.threads?.spec
    || run.threads?.builder
    || run.threads?.verifier
    || run.threads?.reviewer
    || run.threads?.steward
    || run.linkedThread
  ) {
    return false;
  }
  if (run.spendUsd > 0) return false;
  if (run.status === "paused" || run.status === "taken_over") return false;
  if (
    run.clientMergeQueue?.status === "waiting"
    || run.clientMergeQueue?.status === "merging"
    || run.conditionalMergeGate?.status === "waiting_turn"
    || run.conditionalMergeGate?.status === "waiting_review_and_ci"
  ) {
    return false;
  }
  return true;
}
