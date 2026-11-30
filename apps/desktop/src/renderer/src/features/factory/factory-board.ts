import type {
  FactoryAutopilotLane,
  FactoryAutopilotStageLabel,
  FactoryAutopilotStageState,
  FactoryAutopilotTrack,
  FactoryLinkedThreadInfo,
  FactoryRun,
  FactoryRunRole,
} from "@pwragent/shared/factory-autopilot";
import {
  normalizeFactoryPrUrl,
  type FactoryWalkthroughCandidate,
} from "@pwragent/shared/factory-walkthrough";
import type {
  FactoryBranchProjection, FactoryEvidenceSnapshot, FactoryProjectProjection,
  FactoryProjectPullRequest, FactoryPullRequestActivity, FactoryReceiptProjection, FactoryReceiptStatus,
} from "@pwragent/shared/factory-projection";
import type { FactoryWorkItem } from "@pwragent/shared/factory-work-item";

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

export function prStatus(pr: FactoryProjectPullRequest, evidence?: FactoryEvidenceSnapshot): FactoryStatus {
  if (!pr.firstParty) return { lane: "Waiting", reason: "Head is outside the selected repository" };
  if (pr.lifecycle !== "open") return { lane: "Waiting", reason: pr.lifecycle === "merged" ? "Merged on GitHub" : "Closed on GitHub" };
  if (pr.draft) return { lane: "Waiting", reason: "Draft pull request" };
  if (!evidence) return activityStatus(pr.activity);
  if (evidence.ci === "conflict" || evidence.review === "conflict") return { lane: "Needs you", reason: "Evidence conflicts" };
  if (evidence.ci === "failed") return { lane: "Needs you", reason: "Checks failed" };
  if (evidence.review === "blocked") return { lane: "Needs you", reason: "Review reported blockers" };
  if (evidence.revisionState !== "current") return { lane: "Needs you", reason: revisionNotice(evidence.revisionState) };
  if (evidence.review === "stale_head") return { lane: "Needs you", reason: "Review refers to an earlier head" };
  if (evidence.ci === "pending") return { lane: "Agents working", reason: "Checks in progress" };
  return { lane: "Waiting", reason: "Landing evidence incomplete" };
}

/**
 * An unopened row's lane, from what GitHub reported with the list. A failure
 * or a change request needs the operator. Nothing here is clearance, so a row
 * never reaches clearance on these signals.
 */
function activityStatus(activity?: FactoryPullRequestActivity): FactoryStatus {
  if (activity?.checks === "failed") return { lane: "Needs you", reason: "Checks failed on GitHub" };
  if (activity?.review === "changes_requested") return { lane: "Needs you", reason: "Changes requested on GitHub" };
  if (activity?.checks === "pending") return { lane: "Agents working", reason: "Checks in progress" };
  if (activity?.checks === "passed") return { lane: "Waiting", reason: "Checks passed on GitHub. Open to read clearance" };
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
  /** Evidence read for this row's PR, when it was opened. */
  evidence?: FactoryEvidenceSnapshot;
  /** Attached Autopilot run, if any. */
  run?: FactoryRun;
  /** Linked local PwrAgent thread, hydrated from overlay PR attachments. */
  linkedThread?: FactoryLinkedThreadInfo;
  title: string;
  context: string;
};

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

  const linked = local?.linked;
  const inventory = new Map(project?.pullRequests.map((pr) => [pr.number, pr]));
  for (const [number, detail] of evidence) {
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
  const checksPassed = row.evidence?.ci === "passed"
    || row.pr?.activity?.checks === "passed"
    || (row.run?.verification?.headOid !== undefined
      && row.run.verification.headOid === row.run.headOid
      && row.run.verification.checksState === "passed");
  const checksPending = row.evidence?.ci === "pending"
    || row.pr?.activity?.checks === "pending"
    || (row.run?.verification?.headOid !== undefined
      && row.run.verification.headOid === row.run.headOid
      && row.run.verification.checksState === "pending");
  const reviewApproved = row.pr?.activity?.review === "approved"
    || (row.run?.review.settled === true && row.run.review.openBlockers === 0)
    || Boolean(row.run?.seats?.satisfied);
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
    reviewApproved,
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

  let land: FactoryStageState = "waiting";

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
