import type {
  FactoryAutopilotLane,
  FactoryAutopilotStageLabel,
  FactoryAutopilotStageState,
  FactoryAutopilotTrack,
  FactoryLinkedThreadInfo,
  FactoryRun,
  FactoryRunRole,
} from "@pwragent/shared/factory-autopilot";
import type { FactoryReviewCoverageReasonCode } from "@pwragent/shared/factory-review-coverage";
import {
  normalizeFactoryPrUrl,
  type FactoryWalkthroughCandidate,
} from "@pwragent/shared/factory-walkthrough";
import type {
  FactoryBranchProjection, FactoryEvidenceSnapshot, FactoryLocalPullRequestState, FactoryProjectProjection,
  FactoryProjectPullRequest, FactoryPullRequestActivity, FactoryReceiptProjection, FactoryReceiptStatus,
} from "@pwragent/shared/factory-projection";
import type { FactoryWorkItem } from "@pwragent/shared/factory-work-item";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";

export function trackingLabel(item: FactoryWorkItem): string {
  switch (item.provider) {
    case "linear": return "Linear issue";
    case "jira": return "Jira issue";
    case "github": return item.kind === "issue" ? "GitHub issue" : "GitHub pull request";
  }
}

export const FACTORY_LANES: readonly FactoryAutopilotLane[] = ["Needs you", "Agents working", "Waiting", "Intake"] as const;
export type FactoryLane = FactoryAutopilotLane;
export type FactoryRevision = NonNullable<FactoryEvidenceSnapshot["revision"]>;

export const FACTORY_PRIMARY_KANBAN_COLUMNS = [
  "Needs you",
  "Local · pre-PR",
  "Draft / Building",
  "Checks & Review",
  "Ready to land",
] as const;

export const FACTORY_KANBAN_COLUMNS = [
  ...FACTORY_PRIMARY_KANBAN_COLUMNS,
  "Snoozed / Intake",
] as const;

export type FactoryKanbanColumn = (typeof FACTORY_KANBAN_COLUMNS)[number];
export type FactoryCardTone = "danger" | "warning" | "accent" | "success" | "info" | "neutral";
export type FactoryCardStatus = { label: string; tone: FactoryCardTone };

type FactoryStatus = { lane: FactoryLane; reason: string; role?: FactoryRunRole };

export function revisionNotice(state: FactoryEvidenceSnapshot["revisionState"]): string {
  switch (state) {
    case "current": return "";
    case "head_changed": return "The PR head changed. Review and test evidence must be checked against the new head.";
    case "base_changed": return "The target base changed. Integration evidence is needed for the new base.";
    case "head_and_base_changed": return "The PR head and target base changed. Review and integration evidence need updating.";
    case "outside_scope": return "The PR head comes from a different repository.";
    case "absent": return "GitHub did not confirm the head and base.";
  }
}

function openFindingsReason(count?: number): string {
  if (count && count > 0) {
    return `${count} open review ${count === 1 ? "finding" : "findings"}`;
  }
  return "Open managed review findings";
}

/**
 * Review-coverage verdicts that need the operator: the head moved in a way
 * no settled review covers. Pending, agent-running, and no-review verdicts
 * wait instead; open findings have their own reason.
 */
const COVERAGE_NEEDS_YOU = new Set<FactoryReviewCoverageReasonCode>([
  "strict_head_moved",
  "diff_unavailable",
  "policy_path",
  "sensitive_change",
  "outside_reviewed_scope",
  "delta_too_large",
  "decision_model_rejected",
  "decision_model_unavailable",
]);

function coverageNeedsYou(localState?: FactoryLocalPullRequestState): FactoryStatus | undefined {
  const coverage = localState?.reviewCoverage;
  if (coverage?.verdict !== "needs_review" || !COVERAGE_NEEDS_YOU.has(coverage.reasonCode)) return undefined;
  return { lane: "Needs you", reason: coverage.reason };
}

function reviewCovered(localState?: FactoryLocalPullRequestState): boolean {
  return localState?.reviewCoverage?.verdict === "covered";
}

function isQueuedInMergeQueue(localState?: FactoryLocalPullRequestState): boolean {
  return localState?.mergeQueueState === "queued"
    || localState?.mergeQueueState === "group_checks_running"
    || localState?.mergeQueueState === "merging";
}

function isMergeQueueBlocked(localState?: FactoryLocalPullRequestState): boolean {
  return localState?.mergeQueueState === "unmergeable" || localState?.mergeQueueState === "removed";
}

function runningThreadReason(localState: FactoryLocalPullRequestState, draft: boolean): string {
  if (localState.managedReview === "running") {
    return draft ? "Managed review running on draft" : "Managed review running";
  }
  const hasLocalRunning = localState.threads.some((thread) => thread.running && !thread.instanceId);
  if (!hasLocalRunning) {
    const remoteRunning = localState.threads.find((thread) => thread.running && thread.instanceId);
    if (remoteRunning) {
      const host = remoteRunning.instanceLabel ?? remoteRunning.instanceId!;
      return draft ? `Running on ${host} (draft)` : `Running on ${host}`;
    }
  }
  return draft ? "Agent thread running on draft" : "Agent thread running";
}

export function prStatus(pr: FactoryProjectPullRequest, evidence?: FactoryEvidenceSnapshot): FactoryStatus {
  if (!pr.firstParty) return { lane: "Waiting", reason: "Head is outside the selected repository" };
  if (pr.lifecycle !== "open") return { lane: "Waiting", reason: pr.lifecycle === "merged" ? "Merged on GitHub" : "Closed on GitHub" };
  if (pr.draft) {
    if (pr.localState?.agentRunning) {
      return {
        lane: "Agents working",
        reason: runningThreadReason(pr.localState, true),
      };
    }
    return { lane: "Waiting", reason: "Draft pull request" };
  }
  if (!evidence) return activityStatus(pr.activity, pr.localState);
  if (evidence.ci === "conflict" || evidence.review === "conflict") return { lane: "Needs you", reason: "Evidence conflicts" };
  if (evidence.ci === "failed") return { lane: "Needs you", reason: "Checks failed" };
  if (evidence.review === "blocked") return { lane: "Needs you", reason: "Review reported blockers" };
  if (evidence.revisionState !== "current") return { lane: "Needs you", reason: revisionNotice(evidence.revisionState) };
  if (evidence.review === "stale_head") return { lane: "Needs you", reason: "Review refers to an earlier head" };
  if (pr.localState?.mergeable === "conflicting") return { lane: "Needs you", reason: "Merge conflicts with base branch" };
  if (isMergeQueueBlocked(pr.localState)) return { lane: "Needs you", reason: "Removed from merge queue" };
  if (pr.localState?.managedReview === "open_findings") {
    return { lane: "Needs you", reason: openFindingsReason(pr.localState.openReviewFindings) };
  }
  if (pr.localState?.agentRunning) {
    return {
      lane: "Agents working",
      reason: runningThreadReason(pr.localState, false),
    };
  }
  if (evidence.ci === "pending") return { lane: "Agents working", reason: "Checks in progress" };
  if (isQueuedInMergeQueue(pr.localState)) return { lane: "Waiting", reason: "Queued in GitHub merge queue" };
  const uncovered = coverageNeedsYou(pr.localState);
  if (uncovered) return uncovered;
  const headShort = evidence.revision?.headOid?.slice(0, 7);
  const reviewCovered = pr.localState?.reviewCoverage?.verdict === "covered"
    || pr.localState?.managedReview === "settled";
  if (evidence.ci === "passed" && reviewCovered) {
    return {
      lane: "Waiting",
      reason: headShort ? `Checks passed · Review covers ${headShort}` : "Checks passed · Managed review settled",
    };
  }
  return { lane: "Waiting", reason: "Landing evidence incomplete" };
}

/**
 * An unopened row's lane, from what GitHub reported with the list plus local
 * PwrAgent thread and cached PR status state. A failure, conflict, or change
 * request needs the operator. Nothing here is clearance, so a row never reaches
 * clearance on these signals.
 */
function activityStatus(
  activity?: FactoryPullRequestActivity,
  localState?: FactoryLocalPullRequestState,
): FactoryStatus {
  if (activity?.checks === "failed") return { lane: "Needs you", reason: "Checks failed on GitHub" };
  if (localState?.mergeable === "conflicting") return { lane: "Needs you", reason: "Merge conflicts with base branch" };
  if (isMergeQueueBlocked(localState)) return { lane: "Needs you", reason: "Removed from merge queue" };
  if (activity?.review === "changes_requested") return { lane: "Needs you", reason: "Changes requested on GitHub" };
  if (localState?.managedReview === "open_findings") {
    return { lane: "Needs you", reason: openFindingsReason(localState.openReviewFindings) };
  }
  if (localState?.agentRunning) {
    return {
      lane: "Agents working",
      reason: runningThreadReason(localState, false),
    };
  }
  if (activity?.checks === "pending") return { lane: "Agents working", reason: "Checks in progress" };
  if (isQueuedInMergeQueue(localState)) return { lane: "Waiting", reason: "Queued in GitHub merge queue" };
  if (activity?.checks === "passed") {
    const uncovered = coverageNeedsYou(localState);
    if (uncovered) return uncovered;
    if (reviewCovered(localState) && localState?.reviewCoverage?.reasonCode !== "exact_head") {
      return { lane: "Waiting", reason: `Checks passed · ${localState!.reviewCoverage!.reason}` };
    }
    if (localState?.managedReview === "settled") return { lane: "Waiting", reason: "Checks passed · Managed review settled" };
    if (activity.review === "approved") return { lane: "Waiting", reason: "Checks passed · Approved on GitHub" };
    if (localState?.mergeable === "mergeable" && activity.review === undefined) {
      return { lane: "Waiting", reason: "Checks passed · Mergeable" };
    }
    return { lane: "Waiting", reason: "Checks passed on GitHub. Open to read clearance" };
  }
  return { lane: "Waiting", reason: "Open to read evidence" };
}

function branchStatus({ branch, compared }: FactoryBranchRow): FactoryStatus {
  if (branch.publication === "mismatch") return { lane: "Needs you", reason: "This PR does not match the local branch and target" };
  if (branch.publication === "revision_changed") {
    let reason = "Publication could not be verified for the current revisions";
    if (compared && branch.headOid && branch.baseOid) {
      if (compared.headOid === branch.headOid && compared.baseOid !== branch.baseOid) {
        reason = "The local and published target bases differ";
      } else if (compared.headOid !== branch.headOid) {
        reason = compared.baseOid === branch.baseOid
          ? "The local and published heads differ"
          : "The local and published heads and target bases differ";
      }
    }
    return { lane: "Needs you", reason };
  }
  if (!branch.headOid || !branch.baseOid) return { lane: "Waiting", reason: "Local head or base could not be resolved" };
  if (branch.receipts.some((receipt) => receipt.status === "failed" || receipt.status === "conflict")) {
    return { lane: "Needs you", reason: "Local review evidence needs attention" };
  }
  const stale = branch.receipts.find((receipt) => receipt.status === "stale_head" || receipt.status === "stale_base");
  if (stale) return {
    lane: "Needs you",
    reason: stale.status === "stale_head" ? "Review refers to an earlier head" : "Review refers to an earlier base",
  };
  if (branch.stage === "parked") return { lane: "Waiting", reason: "Branch has no verified active worktree" };
  return { lane: "Waiting", reason: "Local branch and target observed" };
}

export function runStatus(run: FactoryRun): FactoryStatus {
  if (run.status === "needs_you") {
    return { lane: "Needs you", reason: run.blockerReason || "Needs operator decision" };
  }
  if (run.status === "paused") {
    return { lane: "Waiting", reason: run.activeSummary || "Paused by operator" };
  }
  if (run.status === "taken_over") {
    return { lane: "Waiting", reason: run.activeSummary || "Taken over by operator" };
  }
  if (run.status === "completed") {
    return { lane: "Waiting", reason: run.activeSummary || "Completed" };
  }
  if (run.status === "cancelled") {
    return { lane: "Waiting", reason: run.activeSummary || "Cancelled" };
  }
  if (run.status === "active") {
    return {
      lane: "Agents working",
      reason: run.activeSummary || (run.activeRole ? `${run.activeRole} working` : "Autopilot active"),
      role: run.activeRole,
    };
  }
  if (run.stage === "triage" && run.source.kind !== "manual_pr") {
    return {
      lane: "Intake",
      reason: run.activeSummary || "Waiting for triage",
      role: run.activeRole,
    };
  }
  return {
    lane: "Waiting",
    reason: run.activeSummary || (run.queuedInMergeQueue ? "Queued in GitHub merge queue" : "Waiting for next signal"),
    role: run.activeRole,
  };
}

function mergePrAndRunStatus(
  base: FactoryStatus,
  pr: FactoryProjectPullRequest,
  run: FactoryRun | undefined,
): FactoryStatus {
  if (!run) return base;
  // A merged PR that was later reverted on main must surface in Needs you.
  if (pr.lifecycle === "merged" && pr.firstParty && (run.blockerKind === "reverted" || (run.postMerge?.revertCommitOid && run.status === "needs_you"))) {
    return runStatus(run);
  }
  // Draft, fork, closed, or non-reverted merged PRs stay in Waiting.
  if (!pr.firstParty || pr.lifecycle !== "open" || pr.draft) {
    return base;
  }
  if (run.status === "paused" || run.status === "taken_over") {
    return base.lane === "Needs you"
      ? base
      : { lane: "Waiting", reason: run.activeSummary || (run.status === "paused" ? "Paused by operator" : "Taken over by operator") };
  }
  if (base.lane === "Needs you") return base;
  const fromRun = runStatus(run);
  if (fromRun.lane === "Needs you") return fromRun;
  if (fromRun.lane === "Agents working") return fromRun;
  if (base.lane === "Agents working") return { ...base, role: run.activeRole };
  return run.queuedInMergeQueue ? fromRun : base;
}

export type FactoryBranchRow = {
  key: string;
  branch: FactoryBranchProjection;
  linked?: FactoryEvidenceSnapshot;
  compared?: FactoryRevision;
};

export type FactoryRow = FactoryStatus & {
  key: string;
  branch?: FactoryBranchProjection;
  compared?: FactoryRevision;
  pr?: FactoryProjectPullRequest;
  /** Local thread (uncommitted work or unpushed commits, no open PR). */
  localItem?: FactoryLocalItem;
  /** Evidence read for this row's PR, when it was opened. */
  evidence?: FactoryEvidenceSnapshot;
  /** Attached Autopilot run, if any. */
  run?: FactoryRun;
  /** Linked local PwrAgent thread, hydrated from overlay PR attachments. */
  linkedThread?: FactoryLinkedThreadInfo;
  /** Policy or rollback hold propagated from `classifyFactoryQueueBucket` so Kanban/Timeline stay 1:1 with Queue. */
  queueHold?: { reasonKind?: "cant_undo" | "blocked" | "needs_review"; reasonLine: string };
  title: string;
  context: string;
};

export function localItemToFactoryRow(item: FactoryLocalItem): FactoryRow {
  const lane: FactoryLane = item.disposition.lane === "needs_you"
    ? "Needs you"
    : item.agentRunning
      ? "Agents working"
      : "Waiting";
  return {
    key: item.key,
    lane,
    reason: item.disposition.reasonLine,
    localItem: item,
    title: item.title,
    context: item.branch ?? "HEAD",
  };
}

export function factoryRows(
  project: FactoryProjectProjection | undefined,
  local: FactoryBranchRow | undefined,
  evidence: ReadonlyMap<number, FactoryEvidenceSnapshot>,
  runs: readonly FactoryRun[] = [],
  linkedThreadsByPrUrl: Readonly<Record<string, FactoryLinkedThreadInfo>> = {},
): FactoryRow[] {
  const resolveLinkedThread = (prUrl?: string, run?: FactoryRun): FactoryLinkedThreadInfo | undefined => {
    const key = normalizeFactoryPrUrl(prUrl ?? run?.prUrl);
    return (key ? linkedThreadsByPrUrl[key] : undefined) ?? run?.linkedThread;
  };
  const runsByPr = new Map<number, FactoryRun>();
  const attachedRunIds = new Set<string>();
  for (const run of runs) {
    if (run.prNumber !== undefined && !runsByPr.has(run.prNumber)) {
      runsByPr.set(run.prNumber, run);
    }
  }

  const terminal = new Set(project?.terminalPullRequestNumbers);
  const linked = local?.linked;
  const inventory = new Map(project?.pullRequests.map((pr) => [pr.number, pr]));
  for (const [number, detail] of evidence) {
    if (terminal.has(number) && detail.pullRequest.lifecycle === "open") continue;
    if (!inventory.has(number) || detail.pullRequest.lifecycle !== "open") inventory.set(number, detail.pullRequest);
  }
  const published = linked && (inventory.get(linked.pullRequest.number) ?? linked.pullRequest);
  const rows: FactoryRow[] = [...inventory.values()].flatMap((pr) => {
    if (pr.number === published?.number) return [];
    const observed = evidence.get(pr.number);
    const attachedRun = runsByPr.get(pr.number);
    if (attachedRun) attachedRunIds.add(attachedRun.id);
    const linkedThread = resolveLinkedThread(pr.url, attachedRun);
    const status = mergePrAndRunStatus(prStatus(pr, observed), pr, attachedRun);
    return [{
      key: `github:${project?.repository.id}:${pr.number}`,
      title: pr.title || `Pull request #${pr.number}`,
      context: `#${pr.number} · Pull request`,
      pr,
      ...(observed ? { evidence: observed } : {}),
      ...(attachedRun ? { run: attachedRun } : {}),
      ...(linkedThread ? { linkedThread } : {}),
      ...status,
    }];
  });

  const attachedLocalRun = published ? runsByPr.get(published.number) : undefined;
  if (attachedLocalRun) attachedRunIds.add(attachedLocalRun.id);

  // Surface every non-PR run (issues, red_main) PLUS any unattached PR run that
  // still needs attention, is actively working, or was reverted after merge.
  for (const run of runs) {
    if (attachedRunIds.has(run.id)) continue;
    if (run.prNumber !== undefined && terminal.has(run.prNumber)
      && !run.postMerge?.revertCommitOid && run.blockerKind !== "reverted") continue;
    const isOrphanedPrRun = run.prNumber !== undefined;
    const mustSurfaceOrphan = run.status === "needs_you"
      || run.status === "active"
      || run.clientMergeQueue?.status === "waiting"
      || Boolean(run.postMerge?.revertCommitOid);
    if (isOrphanedPrRun && !mustSurfaceOrphan) continue;
    const status = runStatus(run);
    const sourceKind = isOrphanedPrRun
      ? (run.postMerge?.revertCommitOid ? "Reverted on main" : "Pull request")
      : run.source.kind === "red_main"
        ? "Red main"
        : run.source.kind === "issue"
          ? trackingLabel(run.source.workItem)
          : "Run";
    const linkedThread = resolveLinkedThread(run.prUrl, run);
    rows.push({
      key: `run:${run.id}`,
      title: run.title,
      context: `${run.referenceLabel} · ${sourceKind}`,
      run,
      ...(linkedThread ? { linkedThread } : {}),
      ...status,
    });
  }

  if (!local) return rows;
  const localStatus = branchStatus(local);
  let status = published ? mergePrAndRunStatus(prStatus(published, linked), published, attachedLocalRun) : localStatus;
  const publishedActive = !published || (published.firstParty && published.lifecycle === "open" && !published.draft);
  if (publishedActive && localStatus.lane === "Needs you" && status.lane !== "Needs you") {
    status = localStatus;
  }
  const localLinkedThread = resolveLinkedThread(published?.url, attachedLocalRun);
  return [{
    key: local.key,
    title: published?.title || local.branch.branch,
    context: published ? `#${published.number} · ${trackingLabel(local.branch.workItem)}` : `${trackingLabel(local.branch.workItem)} · Local branch`,
    branch: local.branch,
    compared: local.compared,
    pr: published,
    ...(linked ? { evidence: linked } : {}),
    ...(attachedLocalRun ? { run: attachedLocalRun } : {}),
    ...(localLinkedThread ? { linkedThread: localLinkedThread } : {}),
    ...status,
  }, ...rows];
}

export function rowToWalkthroughCandidate(row: FactoryRow): FactoryWalkthroughCandidate & { row: FactoryRow } {
  const head = row.pr?.revision?.headOid ?? row.run?.headOid;
  const verification = head && row.run?.verification?.headOid === head ? row.run.verification : undefined;
  const checksPassed = row.pr ? prChecksPassed(row) : verification?.checksState === "passed";
  const checksPending = row.evidence?.ci === "pending" || row.pr?.activity?.checks === "pending"
    || verification?.checksState === "pending";
  const terminalRunLifecycle = row.run?.prLifecycle === "closed" || row.run?.prLifecycle === "merged"
    ? row.run.prLifecycle
    : undefined;
  return {
    row,
    key: row.key,
    lane: row.lane,
    prNumber: row.pr?.number ?? row.run?.prNumber,
    prUrl: row.pr?.url ?? row.run?.prUrl,
    prLifecycle: terminalRunLifecycle ?? row.pr?.lifecycle ?? row.run?.prLifecycle,
    prDraft: row.pr?.draft ?? row.run?.prDraft,
    checksPassed,
    checksPending,
    reviewApproved: row.run?.status !== "paused" && row.run?.status !== "taken_over"
      && row.pr?.firstParty === true && prReviewReadyToLand(row),
    mergeableState: row.run?.mergeableState,
    queuedInMergeQueue: row.run?.queuedInMergeQueue,
    clientMergeQueue: row.run?.clientMergeQueue,
    runSnoozedUntil: row.run?.snoozedUntil,
    linkedThread: row.linkedThread,
  };
}

export const RECEIPT_STATUS: Record<FactoryReceiptStatus, string> = {
  current: "Current",
  absent: "Missing",
  stale_head: "Stale head",
  stale_base: "Stale base",
  stale: "Stale",
  inconclusive: "Inconclusive",
  pending: "Pending",
  failed: "Failed",
  conflict: "Conflicting",
};

export const FACTORY_STAGES: readonly FactoryAutopilotStageLabel[] = [
  "Triage", "Spec", "Build", "Verify", "Review", "Land",
] as const;
export type FactoryStage = FactoryAutopilotStageLabel;
export type FactoryStageState = FactoryAutopilotStageState;
export type FactoryTrack = FactoryAutopilotTrack;

const STAGE_KEY_TO_LABEL: Record<FactoryRun["stage"], FactoryStage> = {
  triage: "Triage",
  spec: "Spec",
  build: "Build",
  verify: "Verify",
  review: "Review",
  land: "Land",
};

/**
 * Where a row stands on its way to main across the six Autopilot stages:
 * Triage › Spec › Build › Verify › Review › Land.
 * Each stage reflects its own observation, and a stage is blocked if and only
 * if the row's lane is "Needs you".
 */
export function factoryTrack(row: FactoryRow): FactoryTrack {
  const { pr, branch, evidence, run } = row;
  if (pr?.lifecycle === "merged" && pr.firstParty) {
    const reverted = row.lane === "Needs you" || run?.blockerKind === "reverted";
    return {
      Triage: "done",
      Spec: "done",
      Build: "done",
      Verify: "done",
      Review: "done",
      Land: reverted ? "blocked" : "done",
    };
  }

  if (!pr && !branch && run) {
    return runOnlyTrack(run, row.lane === "Needs you");
  }

  const unpublished = branch && (branch.publication === "mismatch" || branch.publication === "revision_changed");
  const localReview = !!branch?.headOid && !!branch.baseOid && branch.receipts.some(attention);

  if (!pr || pr.lifecycle !== "open" || pr.draft || !pr.firstParty) {
    const local = branch && !pr;
    return {
      Triage: "done",
      Spec: "done",
      Build: unpublished ? "blocked" : pr?.draft || (local && branch.headOid && branch.baseOid) ? "active" : "waiting",
      Verify: "waiting",
      Review: local && localReview ? "blocked" : "waiting",
      Land: "waiting",
    };
  }

  const verify: FactoryStageState = evidence
    ? evidenceChecks(evidence, rollupPassedAtHead(pr, evidence))
    : activityChecks(pr.activity);

  let review: FactoryStageState = localReview
    ? "blocked"
    : evidence
      ? evidenceReview(evidence)
      : pr.activity?.review === "changes_requested"
        ? "blocked"
        : "waiting";

  if (review === "waiting") {
    if (pr.localState?.managedReview === "open_findings") review = "blocked";
    else if (pr.localState?.managedReview === "settled") review = "done";
    else if (pr.localState?.managedReview === "running") review = "active";
    // The lane sends an uncovered moved head to the operator; the track agrees.
    else if (row.lane === "Needs you" && coverageNeedsYou(pr.localState)) review = "blocked";
  }

  let land: FactoryStageState = pr.localState?.mergeable === "conflicting" || isMergeQueueBlocked(pr.localState)
    ? "blocked"
    : isQueuedInMergeQueue(pr.localState)
      ? "active"
      : "waiting";

  if (run) {
    if (review === "waiting" && run.review.settled && run.review.lastReviewedHeadOid === pr.revision?.headOid) {
      review = "done";
    }
    if (review === "waiting" && run.status === "active" && (run.activeRole === "Reviewer" || run.activeRole === "Steward")) {
      review = "active";
    }
    if (run.queuedInMergeQueue) {
      land = "active";
    }
    if (row.lane === "Needs you" && !unpublished && verify !== "blocked" && review !== "blocked") {
      if (run.blockerKind === "round_cap" || run.blockerKind === "review_blocked") {
        review = "blocked";
      } else if (run.blockerKind === "verifier_failed" || run.blockerKind === "checks_failed" || run.blockerKind === "head_moved") {
        // Already mapped via verify or run stage
        return {
          Triage: "done",
          Spec: "done",
          Build: "done",
          Verify: "blocked",
          Review: review,
          Land: land,
        };
      } else {
        land = "blocked";
      }
    }
  }

  return {
    Triage: "done",
    Spec: "done",
    Build: unpublished ? "blocked" : "done",
    Verify: verify,
    Review: review,
    Land: land,
  };
}

function runOnlyTrack(run: FactoryRun, needsYou: boolean): FactoryTrack {
  const order: FactoryRun["stage"][] = ["triage", "spec", "build", "verify", "review", "land"];
  const currentIndex = order.indexOf(run.stage);
  const track: FactoryTrack = {
    Triage: "waiting",
    Spec: "waiting",
    Build: "waiting",
    Verify: "waiting",
    Review: "waiting",
    Land: "waiting",
  };
  for (let i = 0; i < order.length; i += 1) {
    const stageKey = order[i]!;
    const label = STAGE_KEY_TO_LABEL[stageKey];
    if (run.status === "completed") {
      track[label] = "done";
    } else if (i < currentIndex) {
      track[label] = "done";
    } else if (i === currentIndex) {
      if (needsYou) track[label] = "blocked";
      else if (run.status === "active") track[label] = "active";
      else track[label] = "waiting";
    }
  }
  return track;
}

function attention(receipt: FactoryReceiptProjection): boolean {
  return ["failed", "conflict", "stale_head", "stale_base"].includes(receipt.status);
}

function evidenceChecks(evidence: FactoryEvidenceSnapshot, rollupPassed: boolean): FactoryStageState {
  if (evidence.ci === "failed" || evidence.ci === "conflict" || evidence.revisionState !== "current") return "blocked";
  if (evidence.ci === "pending") return "active";
  return evidence.ci === "passed" || (evidence.ci === "inconclusive" && rollupPassed) ? "done" : "waiting";
}

/**
 * GitHub's check rollup passed for the very head the evidence read. With no
 * required checks selected, read evidence stays inconclusive even then, and
 * opening a green PR must not take its passing checks away.
 */
export function rollupPassedAtHead(pr: FactoryProjectPullRequest | undefined, evidence: FactoryEvidenceSnapshot): boolean {
  const head = evidence.revision?.headOid;
  return pr?.activity?.checks === "passed" && !!head && pr.revision?.headOid === head
    && !evidence.receipts.some((receipt) => receipt.required);
}

function evidenceReview(evidence: FactoryEvidenceSnapshot): FactoryStageState {
  return evidence.review === "blocked" || evidence.review === "conflict" || evidence.review === "stale_head" ? "blocked" : "waiting";
}

function activityChecks(activity?: FactoryPullRequestActivity): FactoryStageState {
  switch (activity?.checks) {
    case "passed": return "done";
    case "failed": return "blocked";
    case "pending": return "active";
    default: return "waiting";
  }
}

export const STAGE_STATE: Record<FactoryStageState, string> = {
  done: "done", active: "in progress", blocked: "needs you", waiting: "not started",
};

function prChecksPassed(row: FactoryRow): boolean {
  if (row.evidence) {
    return row.evidence.revisionState === "current"
      && (row.evidence.ci === "passed"
        || (row.evidence.ci === "inconclusive" && rollupPassedAtHead(row.pr, row.evidence)));
  }
  return row.pr?.activity?.checks === "passed";
}

function prReviewReadyToLand(row: FactoryRow): boolean {
  const { pr, run, evidence } = row;
  if (!pr) return false;
  if (run?.seats && (!run.seats.satisfied || run.seats.commitOid !== pr.revision?.headOid)) return false;
  if (run?.review.openBlockers || pr.localState?.managedReview === "running") return false;
  if (evidence && (evidence.revisionState !== "current" || evidence.review === "blocked"
    || evidence.review === "conflict" || evidence.review === "stale_head")) return false;
  if (pr.localState?.mergeable === "conflicting" || isMergeQueueBlocked(pr.localState)) return false;
  if (pr.activity?.review === "changes_requested") return false;
  if (pr.localState?.managedReview === "open_findings") return false;
  const reviewDismissedInEvidence = Boolean(
    evidence && evidence.review === "absent" && evidence.reviewCoverage === "complete",
  );
  if (!reviewDismissedInEvidence && pr.activity?.review === "approved") return true;
  if (pr.localState?.managedReview === "settled" || reviewCovered(pr.localState)) return true;
  if (run?.review.settled && !run.review.openBlockers && pr.revision?.headOid && run.review.lastReviewedHeadOid === pr.revision.headOid) {
    return true;
  }
  return false;
}

/**
 * Deterministic Kanban column assignment for every Factory row.
 * Progression left to right:
 *   Needs you -> Draft / Building -> Checks & Review -> Ready to land
 * with Snoozed / Intake tucked into a collapsible muted shelf.
 *
 * Guarantees:
 * - Every row lands in exactly one column in FACTORY_KANBAN_COLUMNS.
 * - Reverted PRs always surface in Needs you.
 * - Green ready-to-land PRs never collapse with drafts.
 * - Snoozed PRs (without an active turn or active Autopilot run) and untriaged Intake stay out of the main path.
 */
export function factoryKanbanColumn(row: FactoryRow): FactoryKanbanColumn {
  if (row.localItem) {
    if (row.localItem.snoozedUntil && row.localItem.snoozedUntil > Date.now() && !row.localItem.agentRunning) {
      return "Snoozed / Intake";
    }
    return row.localItem.disposition.lane === "needs_you" ? "Needs you" : "Local · pre-PR";
  }
  const { pr, branch, run } = row;
  if (run?.blockerKind === "reverted" || Boolean(run?.postMerge?.revertCommitOid)) {
    return "Needs you";
  }
  if (pr?.localState?.snoozed && !pr.localState.agentRunning && run?.status !== "active") {
    return "Snoozed / Intake";
  }
  if (row.lane === "Intake") {
    return "Snoozed / Intake";
  }
  if (row.lane === "Needs you" || row.queueHold?.reasonKind === "cant_undo") {
    return "Needs you";
  }
  if (pr && (!pr.firstParty || pr.lifecycle === "closed")) {
    return "Snoozed / Intake";
  }
  if (pr?.lifecycle === "merged") {
    return "Ready to land";
  }
  if (pr?.draft) {
    return "Draft / Building";
  }
  if (branch && !pr) {
    return "Draft / Building";
  }
  if (!pr && run) {
    if (run.status === "cancelled") return "Snoozed / Intake";
    if (run.stage === "spec" || run.stage === "build") return "Draft / Building";
    if (run.stage === "land" || run.status === "completed") return "Ready to land";
    return "Checks & Review";
  }
  if (run?.status === "active") {
    if (run.activeRole === "Builder" || run.activeRole === "Steward" || run.activeRole === "Spec") {
      return "Draft / Building";
    }
    if (run.activeRole === "Land" && !row.queueHold && prChecksPassed(row) && prReviewReadyToLand(row)) {
      return "Ready to land";
    }
    return "Checks & Review";
  }
  if (pr?.localState?.agentRunning) {
    return pr.localState.threads.some((thread) => thread.running)
      ? "Draft / Building"
      : "Checks & Review";
  }
  const pausedOrTakenOver = run?.status === "paused" || run?.status === "taken_over";
  if (!pausedOrTakenOver && !row.queueHold && prChecksPassed(row) && prReviewReadyToLand(row)) {
    return "Ready to land";
  }
  return "Checks & Review";
}

export function partitionKanbanRows(rows: readonly FactoryRow[]): Record<FactoryKanbanColumn, FactoryRow[]> {
  const columns: Record<FactoryKanbanColumn, FactoryRow[]> = {
    "Needs you": [],
    "Local · pre-PR": [],
    "Draft / Building": [],
    "Checks & Review": [],
    "Ready to land": [],
    "Snoozed / Intake": [],
  };
  for (const row of rows) {
    columns[factoryKanbanColumn(row)].push(row);
  }
  return columns;
}

/**
 * The columns an open detail drawer's rail can show, in switcher order:
 * the primary columns, then Snoozed / Intake while it holds rows.
 */
export function factoryKanbanRailColumns(
  columns: Readonly<Record<FactoryKanbanColumn, readonly FactoryRow[]>>,
): FactoryKanbanColumn[] {
  return columns["Snoozed / Intake"].length
    ? [...FACTORY_KANBAN_COLUMNS]
    : [...FACTORY_PRIMARY_KANBAN_COLUMNS];
}

/**
 * The one column the board shows beside an open detail drawer.
 *
 * - An operator's explicit choice holds only for the selection it was made on,
 *   and only while the switcher still offers that column.
 * - Otherwise the rail is the selected row's own column, so the selected card
 *   and its column header stay beside the drawer.
 * - A selection outside every column falls back to the first column with rows.
 */
export function factoryKanbanRailColumn(
  columns: Readonly<Record<FactoryKanbanColumn, readonly FactoryRow[]>>,
  selectedKey: string | undefined,
  choice?: { selectedKey: string | undefined; column: FactoryKanbanColumn },
): FactoryKanbanColumn {
  if (choice && choice.selectedKey === selectedKey && factoryKanbanRailColumns(columns).includes(choice.column)) {
    return choice.column;
  }
  const owner = selectedKey === undefined
    ? undefined
    : FACTORY_KANBAN_COLUMNS.find((column) => columns[column].some((row) => row.key === selectedKey));
  return owner
    ?? FACTORY_PRIMARY_KANBAN_COLUMNS.find((column) => columns[column].length > 0)
    ?? FACTORY_PRIMARY_KANBAN_COLUMNS[0];
}

/** Compact live status pill for Kanban cards. */
export function factoryCardStatus(row: FactoryRow): FactoryCardStatus {
  const { pr, evidence, run, branch } = row;
  if (run?.blockerKind === "reverted" || Boolean(run?.postMerge?.revertCommitOid)) {
    return { label: "Reverted", tone: "danger" };
  }
  if (pr?.localState?.snoozed && !pr.localState.agentRunning && run?.status !== "active") {
    return { label: "Snoozed", tone: "neutral" };
  }
  if (row.lane === "Intake") {
    return { label: "Intake", tone: "neutral" };
  }
  if (row.queueHold?.reasonKind === "cant_undo") {
    return { label: "Can't undo", tone: "danger" };
  }
  if (row.lane === "Needs you") {
    const environmentHeld = run?.blockerKind === "verifier_failed" && run.policy.verify.environmentError;
    if (
      evidence?.ci === "failed"
      || evidence?.ci === "conflict"
      || (!evidence && pr?.activity?.checks === "failed")
      || run?.blockerKind === "checks_failed"
      || (run?.blockerKind === "verifier_failed" && !environmentHeld)
    ) {
      return { label: "CI failed", tone: "danger" };
    }
    if (evidence?.review === "blocked") {
      return { label: "Changes requested", tone: "warning" };
    }
    if (pr?.localState?.mergeable === "conflicting") {
      return { label: "Conflicts", tone: "danger" };
    }
    if (isMergeQueueBlocked(pr?.localState)) {
      return { label: "Queue failed", tone: "danger" };
    }
    if (environmentHeld) return { label: "Verify held", tone: "warning" };
    if (!evidence && pr?.activity?.review === "changes_requested") {
      return { label: "Changes requested", tone: "warning" };
    }
    if (pr?.localState?.managedReview === "open_findings") {
      const count = pr.localState.openReviewFindings;
      return { label: count ? `${count} review ${count === 1 ? "finding" : "findings"}` : "Review findings", tone: "warning" };
    }
    if (run?.blockerKind === "spec_approval") return { label: "Spec approval", tone: "warning" };
    if (run?.blockerKind === "seats_needed") return { label: "Needs approval", tone: "warning" };
    if (coverageNeedsYou(pr?.localState)) return { label: "Needs re-review", tone: "warning" };
    return { label: "Needs you", tone: "warning" };
  }
  if (pr?.draft) {
    if (pr.localState?.agentRunning) return { label: "Draft · Agent running", tone: "accent" };
    return { label: "Draft", tone: "neutral" };
  }
  if (pr?.lifecycle === "merged") return { label: "Merged", tone: "success" };
  if (pr?.lifecycle === "closed") return { label: "Closed", tone: "neutral" };
  if (pr && !pr.firstParty) return { label: "External PR", tone: "neutral" };
  if (pr?.localState?.agentRunning) {
    return pr.localState.threads.some((thread) => thread.running)
      ? { label: "Agent running", tone: "accent" }
      : { label: "Review running", tone: "accent" };
  }
  if (run?.status === "active") {
    return { label: run.activeRole ? `${run.activeRole} running` : "Agent running", tone: "accent" };
  }
  if (run?.queuedInMergeQueue || isQueuedInMergeQueue(pr?.localState)) {
    return { label: "In merge queue", tone: "success" };
  }
  if (run?.status === "paused") return { label: "Paused", tone: "neutral" };
  if (run?.status === "taken_over") return { label: "Taken over", tone: "neutral" };
  if (run?.seats && !run.seats.satisfied) return { label: "Needs approval", tone: "warning" };
  if (prChecksPassed(row)) {
    if (prReviewReadyToLand(row)) {
      if (pr?.localState?.mergeable === "mergeable") return { label: "Mergeable", tone: "success" };
      if (pr?.localState?.managedReview === "settled") return { label: "Review settled", tone: "success" };
      if (pr?.activity?.review === "approved") return { label: "Approved", tone: "success" };
    }
    return { label: "Checks passed", tone: "success" };
  }
  if (evidence?.ci === "pending" || (!evidence && pr?.activity?.checks === "pending")) {
    return { label: "Checks running", tone: "info" };
  }
  if (branch && !pr) return { label: "Local branch", tone: "neutral" };
  return { label: "Awaiting checks", tone: "neutral" };
}
