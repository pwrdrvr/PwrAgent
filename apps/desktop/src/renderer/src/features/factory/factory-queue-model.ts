import {
  buildFactoryBatchMergePlan,
  classifyFactoryQueueBucket,
  compareFactoryNeedsPriority,
  factoryMergeability,
  hasRecentFactoryCompletion,
  factoryAgentRunActivity,
  factoryRunHasThread,
  factoryRunFilesAtHead,
  classifyFactoryRollback,
  extractFactoryUserSummary,
  groupFactoryChangedFiles,
  summarizeFactoryBlastRadius,
  type FactoryBatchItem,
  type FactoryBatchMergePlan,
  type FactoryBlastRadius,
  type FactoryChangedFileGroupName,
  type FactoryGroupedFile,
  type FactoryQueueDecision,
  type FactoryQueueInput,
  type FactoryRollback,
} from "@pwragent/shared/factory-proof";
import type {
  FactoryChangeSummary,
  FactoryEvidenceSnapshot,
} from "@pwragent/shared/factory-projection";
import { formatFactoryHostLabel } from "./FactoryPrimitives";
import {
  rollupPassedAtHead,
  type FactoryRow,
} from "./factory-board";

export type FactoryQueueSection = "ready" | "needs_you" | "background";

export type FactoryQueueReasonKind = "cant_undo" | "blocked" | "needs_review";

export type FactoryQueueTombstonePhase = "merged" | "queued" | "sent" | "snoozed" | "marked_ready" | "approved";

export interface FactoryQueueRuntimeEntry {
  phase: "idle" | "armed" | "merging" | "merged" | "queued" | "failed" | "sent" | "snoozed" | "marked_ready" | "approved" | "taken" | "paused";
  tombLabel?: string;
  liveLabel?: string;
  mergeCommitSha?: string;
  error?: string;
  currentHeadOid?: string;
  ack?: boolean;
  method?: "squash" | "merge" | "rebase";
  snoozedHeadOid?: string;
  snoozedUntil?: number;
  /** Thread link created when the operator launched a Revert PR from a merged tombstone. */
  revertThreadRef?: string;
}

export interface FactoryQueueItem {
  /** Stable fleet-unique identifier (`${projectKey}::${row.key}`). */
  id: string;
  projectKey: string;
  projectLabel: string;
  repositorySlug?: string;
  row: FactoryRow;
  evidence?: FactoryEvidenceSnapshot;
  change?: FactoryChangeSummary;
  headOid?: string;
  baseRef: string;
  hasOwningThread: boolean;
  isBot: boolean;
  decision: FactoryQueueDecision;
  section: FactoryQueueSection;
  reasonKind?: FactoryQueueReasonKind;
  reasonLine: string;
  rollback: FactoryRollback;
  blast: FactoryBlastRadius;
  summary: string;
  /** True when `summary` came from an actual PR description body rather than echoing the PR title. */
  hasCustomSummary: boolean;
  fileGroups: Record<FactoryChangedFileGroupName, FactoryGroupedFile[]>;
  /** Files the operator must explicitly acknowledge before merging a `cant_undo` PR. */
  ackFiles: string[];
  /** True when the item is open and requires the `Can't undo` acknowledgement checkbox. */
  requiresAck: boolean;
  /** True when every non-Can't-undo landing gate (CI at head, covered review, confirmed mergeability, zero open findings) passes so single-PR merge can be offered. */
  canDirectMerge: boolean;
  /** True when an agent turn or managed review is actively running. */
  live: boolean;
  /** Host label when remote or live. */
  hostLabel?: string;
  /** Oldest relevant timestamp for stable wait-time ordering. */
  sortTimestamp: number;
  /** Input passed to `buildFactoryBatchMergePlan` so batch eligibility matches the rail 1:1. */
  batchItem?: FactoryBatchItem;
}

export interface FactoryQueuePartition {
  ready: FactoryQueueItem[];
  needs: FactoryQueueItem[];
  background: FactoryQueueItem[];
  /** Flat ordered list of rail items: `ready` followed by `needs`. */
  railOrder: FactoryQueueItem[];
  /** Count of background items actively building / running checks (excludes drafts). */
  activeBackgroundCount: number;
  /** Count of background draft PRs not already surfaced in Queue (mutually exclusive with waitingCount and activeBackgroundCount). */
  draftCount: number;
  /** Exact batch merge plan derived from `buildFactoryBatchMergePlan`. */
  batchPlan: FactoryBatchMergePlan;
}

export function isTombstonePhase(phase: FactoryQueueRuntimeEntry["phase"] | undefined): phase is FactoryQueueTombstonePhase {
  return phase === "merged" || phase === "queued" || phase === "sent" || phase === "snoozed" || phase === "marked_ready" || phase === "approved";
}

function resolveChecksState(row: FactoryRow, evidence?: FactoryEvidenceSnapshot): FactoryQueueInput["checks"] {
  if (evidence && evidence.revisionState === "current") {
    if (evidence.ci === "failed" || evidence.ci === "conflict") return "failed";
    if (evidence.receipts.some((r) => (r.kind === "test" || r.kind === "integration") && (r.status === "failed" || r.status === "conflict"))) {
      return "failed";
    }
    if (evidence.ci === "passed" || rollupPassedAtHead(row.pr, evidence)) return "passed";
    if (evidence.ci === "pending") return "pending";
    return "absent";
  }
  switch (row.pr?.activity?.checks) {
    case "passed": return "passed";
    case "failed": return "failed";
    case "pending": return "pending";
    case "absent": return "absent";
    default: return "absent";
  }
}

function resolveHostLabel(row: FactoryRow): string | undefined {
  const threads = row.pr?.localState?.threads ?? [];
  const running = threads.find((t) => t.running && (t.instanceId || t.instanceLabel));
  if (running) {
    return running.instanceId
      ? formatFactoryHostLabel({ instanceId: running.instanceId, instanceLabel: running.instanceLabel })
      : running.instanceLabel;
  }
  const remote = threads.find((t) => t.instanceId);
  if (remote) {
    return formatFactoryHostLabel({ instanceId: remote.instanceId, instanceLabel: remote.instanceLabel });
  }
  return undefined;
}

function isOwnerOffline(row: FactoryRow): boolean {
  const threads = row.pr?.localState?.threads ?? [];
  if (threads.length === 0) return false;
  return threads.every((t) => t.instanceId && t.peerStatus && t.peerStatus !== "connected");
}

function formatShortOid(oid: string | undefined): string | undefined {
  return oid ? oid.slice(0, 7) : undefined;
}

function buildReasonLine(params: {
  row: FactoryRow;
  evidence?: FactoryEvidenceSnapshot;
  decision: FactoryQueueDecision;
  headOid?: string;
  blast: FactoryBlastRadius;
  rollback: FactoryRollback;
}): string {
  const { row, evidence, decision, headOid, blast, rollback } = params;
  const short = formatShortOid(headOid);
  if (decision.bucket === "ready_to_land") {
    if (decision.readyReason === "github_approved") return "CI passed · GitHub approved";
    if (decision.readyReason === "low_risk") return "CI passed · low-risk diff";
    const coverage = row.pr?.localState?.reviewCoverage;
    if (coverage?.reason && coverage.reasonCode !== "exact_head") {
      return `CI passed · ${coverage.reason}`;
    }
    return short ? `CI passed · review covers ${short}` : "CI passed · review covered";
  }
  if (decision.reasonKind === "cant_undo") {
    if (row.run?.spec.required && !row.run.spec.approved) {
      return "Spec approval · agent waiting";
    }
    if (row.run?.seats && !row.run.seats.satisfied) {
      return "Commit approval required";
    }
    if (rollback.kind !== "clean_revert" && blast.alwaysHumanMatches.length > 0) {
      return `${rollback.label} · always-human path`;
    }
    if (rollback.kind !== "clean_revert") {
      return rollback.label;
    }
    if (blast.alwaysHumanMatches.length > 0) {
      return `Always-human · ${blast.alwaysHumanMatches[0]}`;
    }
    return decision.reasonLabel;
  }
  if (decision.reasonKind === "blocked") {
    if (decision.reasonLabel === "CI failed") {
      const firstFail = evidence?.revisionState === "current"
        ? evidence.receipts.find((r) => (r.kind === "test" || r.kind === "integration") && (r.status === "failed" || r.status === "conflict"))?.name
        : undefined;
      return firstFail ? `CI failed · ${firstFail}` : "CI failed";
    }
    if (decision.reasonLabel === "open findings") {
      const count = row.pr?.localState?.openReviewFindings ?? row.run?.review.openBlockers ?? 1;
      return `${count} open review ${count === 1 ? "finding" : "findings"}`;
    }
    if (decision.reasonLabel === "conflicts") {
      return "Conflicts with base branch";
    }
    if (decision.reasonLabel === "owner offline") {
      const host = resolveHostLabel(row);
      return host ? `${host} offline` : "Owning host offline";
    }
    return decision.reasonLabel;
  }
  if (decision.reasonKind === "needs_review") {
    if (row.pr?.draft) return "CI green · agent finished";
    if (decision.reasonLabel === "files not inspected") return "Inspect changed files before landing";
    const coverageReason = row.pr?.localState?.reviewCoverage?.reason;
    if (coverageReason) return coverageReason;
    return short ? `CI green · no review on ${short}` : "CI green · needs review";
  }
  return row.reason || decision.reasonLabel;
}

export function buildFactoryQueueItem(params: {
  projectKey: string;
  projectLabel: string;
  repositorySlug?: string;
  row: FactoryRow;
  evidence?: FactoryEvidenceSnapshot;
  change?: FactoryChangeSummary;
  body?: string;
  policyAlwaysHumanMatches?: readonly string[];
  alwaysHumanPatterns?: readonly string[];
  riskRouting?: FactoryQueueInput["riskRouting"];
  policyPending?: boolean;
  requireExactHeadReview?: boolean;
  sentForHead?: boolean;
}): FactoryQueueItem {
  const { projectKey, projectLabel, repositorySlug, row } = params;
  const pr = row.pr;
  const selectedEvidence = params.evidence ?? row.evidence;
  const staleSelection = Boolean(pr?.revision?.headOid && selectedEvidence?.revision?.headOid
    && pr.revision.headOid !== selectedEvidence.revision.headOid);
  const evidence = staleSelection ? undefined : selectedEvidence;
  const change = staleSelection ? undefined : params.change;
  const body = staleSelection ? undefined : params.body;
  const run = row.run;
  const headOid = evidence?.revision?.headOid ?? pr?.revision?.headOid ?? run?.headOid;
  const baseRef = row.branch?.baseRef ?? "main";
  const observedFiles = change
    ? change.files.map((file) => file.path)
    : (pr?.activity?.changedFiles ?? factoryRunFilesAtHead(run, pr?.revision?.headOid));
  const filesTruncated = Boolean(change ? change.truncated : pr?.activity?.changedFilesTruncated);
  const filesObserved = observedFiles !== undefined && !filesTruncated;
  const changedFiles = observedFiles ?? [];
  const fileGroups = groupFactoryChangedFiles(change?.files ?? pr?.activity?.files ?? []);
  const effectiveBody = body ?? change?.body;
  const blast = summarizeFactoryBlastRadius({
    changedFiles,
    additions: change?.additions ?? pr?.activity?.size?.additions,
    deletions: change?.deletions ?? pr?.activity?.size?.deletions,
    alwaysHumanMatches: params.policyAlwaysHumanMatches,
    alwaysHumanPatterns: params.alwaysHumanPatterns,
  });
  const rollback = classifyFactoryRollback({ changedFiles, body: effectiveBody, inventoryKind: pr?.activity?.rollbackKind });
  const summary = extractFactoryUserSummary({
    title: row.title,
    body: effectiveBody,
    areas: blast.areas,
  });
  const hasCustomSummary = Boolean(effectiveBody?.trim()) && !summary.startsWith(row.title.trim());

  const checks = resolveChecksState(row, evidence);
  const runningTurn = Boolean(
    pr?.localState?.threads.some((t) => t.running)
    || (pr?.localState?.agentRunning && pr.localState.managedReview !== "running")
    || row.linkedThread?.running || run?.linkedThread?.running || run?.status === "active",
  );
  const managedReviewRunning = pr?.localState?.managedReview === "running";
  const openFindings = Math.max(
      pr?.localState?.managedReview === "open_findings" ? 1 : 0,
      pr?.localState?.openReviewFindings ?? 0, run?.review.openBlockers ?? 0,
    );

  const awaitingSpec = Boolean(run?.spec.required && !run.spec.approved && run.stage === "spec");
  const awaitingCommit = Boolean(run?.seats && !run.seats.satisfied && run.headOid === run.seats.commitOid);
  const awaitingApproval = awaitingSpec || awaitingCommit;
  const queueEvicted = pr?.localState?.mergeQueueState === "unmergeable" || pr?.localState?.mergeQueueState === "removed";
  const inMergeQueue = pr?.localState?.mergeQueueState === "queued"
    || pr?.localState?.mergeQueueState === "group_checks_running"
    || pr?.localState?.mergeQueueState === "merging"
    || Boolean(run?.queuedInMergeQueue);
  const postMergeFailure = Boolean(run?.postMerge?.revertCommitOid);
  const ownerOffline = isOwnerOffline(row);

  const queueInput: FactoryQueueInput = {
    lifecycle: pr?.lifecycle ?? (awaitingApproval ? "open" : "closed"),
    draft: Boolean(pr?.draft),
    headOid,
    checks,
    checksHeadOid: headOid && checks !== "absent" ? headOid : undefined,
    reviewCoverage: pr?.localState?.reviewCoverage,
    mergeableState: factoryMergeability(pr),
    openFindings,
    runningTurn: runningTurn || Boolean(params.sentForHead),
    managedReviewRunning,
    alwaysHumanMatches: blast.alwaysHumanMatches,
    rollbackKind: rollback.kind,
    filesObserved,
    changedFiles,
    changedLines: change ? change.additions + change.deletions : pr?.activity?.size && pr.activity.size.additions + pr.activity.size.deletions,
    riskRouting: params.riskRouting,
    policyPending: params.policyPending,
    requireExactHeadReview: params.requireExactHeadReview,
    reviewDecision: pr?.activity?.review,
    hasRecentAgentCompletion: hasRecentFactoryCompletion(pr?.localState?.threads, factoryAgentRunActivity(run))
      || hasRecentFactoryCompletion(undefined, row.linkedThread?.updatedAt),
    awaitingApproval,
    postMergeFailure,
    queueEvicted,
    ownerOffline,
  };

  let decision: FactoryQueueDecision;
  if (inMergeQueue) {
    decision = { bucket: "background", priority: 4, reasonLabel: "in merge queue" };
  } else if (pr && !pr.firstParty) {
    decision = { bucket: "background", priority: 4, reasonLabel: "external PR" };
  } else if (!pr && awaitingApproval) {
    decision = { bucket: "needs_you", priority: 0, reasonKind: "cant_undo", reasonLabel: awaitingSpec ? "spec approval" : "approval needed" };
  } else if (!pr) {
    decision = { bucket: "background", priority: 4, reasonLabel: row.reason || "local branch" };
  } else {
    decision = classifyFactoryQueueBucket(queueInput);
    if (filesTruncated && decision.bucket === "needs_you" && decision.reasonLabel === "files not inspected") {
      decision = { bucket: "needs_you", priority: 0, reasonKind: "cant_undo", reasonLabel: "large diff (>100 files)" };
    }
  }

  const section: FactoryQueueSection = decision.bucket === "ready_to_land"
    ? "ready"
    : decision.bucket === "needs_you"
      ? "needs_you"
      : "background";

  const ackFiles = [...new Set([
    ...blast.alwaysHumanMatches,
    ...(rollback.kind !== "clean_revert"
      ? changedFiles.filter((file) => /migration|schema|\.sql$|release|publish|deploy|purge|destroy|wipe|truncate|drop/i.test(file))
      : []),
    ...(filesTruncated ? ["the full diff (>100 files)"] : []),
  ])];
  const requiresAck = Boolean(
    pr && pr.lifecycle === "open" && !pr.draft
    && decision.reasonKind === "cant_undo"
    && (blast.alwaysHumanMatches.length > 0 || rollback.kind !== "clean_revert" || filesTruncated),
  );
  const canDirectMerge = Boolean(
    pr && pr.lifecycle === "open" && !pr.draft && headOid && !inMergeQueue && pr.firstParty
    && (decision.bucket === "ready_to_land"
      || (requiresAck
        && observedFiles !== undefined
        && classifyFactoryQueueBucket({
          ...queueInput,
          alwaysHumanMatches: [],
          rollbackKind: "clean_revert",
          riskRouting: { ...queueInput.riskRouting, allowLowRiskFastPath: false },
          filesObserved: true,
        }).bucket === "ready_to_land")),
  );

  const live = runningTurn || managedReviewRunning;
  const sortTimestamp = Math.max(pr?.activity?.updatedAt ?? 0, factoryAgentRunActivity(run) ?? 0,
    row.linkedThread?.updatedAt ?? 0, ...(pr?.localState?.threads ?? []).map((thread) => thread.updatedAt ?? 0));

  const batchItem: FactoryBatchItem | undefined = pr && pr.firstParty && !inMergeQueue
    ? {
      ...queueInput,
      projectKey,
      prNumber: pr.number,
      prUrl: pr.url,
    }
    : undefined;

  return {
    isBot: pr?.activity?.isBot === true,
    hasOwningThread: Boolean(pr?.localState?.threads.length || row.linkedThread || factoryRunHasThread(run)),
    id: `${projectKey}::${row.key}`,
    projectKey,
    projectLabel,
    repositorySlug,
    row,
    evidence,
    change,
    headOid,
    baseRef,
    decision,
    section,
    reasonKind: decision.reasonKind,
    reasonLine: buildReasonLine({ row, evidence, decision, headOid, blast, rollback }),
    rollback,
    blast,
    summary,
    hasCustomSummary,
    fileGroups,
    ackFiles,
    requiresAck,
    canDirectMerge,
    live,
    hostLabel: resolveHostLabel(row),
    sortTimestamp,
    batchItem,
  };
}

function compareReady(a: FactoryQueueItem, b: FactoryQueueItem): number {
  if (a.sortTimestamp !== b.sortTimestamp) return a.sortTimestamp - b.sortTimestamp;
  const aNum = a.row.pr?.number ?? Number.MAX_SAFE_INTEGER;
  const bNum = b.row.pr?.number ?? Number.MAX_SAFE_INTEGER;
  return aNum - bNum || a.id.localeCompare(b.id);
}

function compareNeeds(a: FactoryQueueItem, b: FactoryQueueItem): number {
  return compareFactoryNeedsPriority(
    { isBot: a.isBot, hasOwningThread: a.hasOwningThread, priority: a.decision.priority, updatedAt: a.sortTimestamp },
    { isBot: b.isBot, hasOwningThread: b.hasOwningThread, priority: b.decision.priority, updatedAt: b.sortTimestamp },
  ) || compareReady(a, b);
}

export function effectiveQueueRuntimeEntry(
  item: Pick<FactoryQueueItem, "headOid">,
  rt: FactoryQueueRuntimeEntry | undefined,
  now: number = Date.now(),
): FactoryQueueRuntimeEntry | undefined {
  if (!rt) return undefined;
  if (rt.phase === "snoozed") {
    if (rt.snoozedUntil !== undefined && now >= rt.snoozedUntil) {
      return undefined;
    }
    if (
      rt.snoozedHeadOid
      && item.headOid
      && rt.snoozedHeadOid.toLowerCase() !== item.headOid.toLowerCase()
    ) {
      return undefined;
    }
  }
  return rt;
}

/**
 * Partitions queue items into Ready to land, Needs you, and Background,
 * preserving tombstones in place so rows never jump under the operator's pointer.
 */
export function partitionFactoryQueue(
  items: readonly FactoryQueueItem[],
  runtime: Readonly<Record<string, FactoryQueueRuntimeEntry | undefined>>,
  pinnedOrder?: readonly string[],
  now: number = Date.now(),
): FactoryQueuePartition {
  const ready: FactoryQueueItem[] = [];
  const needs: FactoryQueueItem[] = [];
  const background: FactoryQueueItem[] = [];
  const batchInputs: FactoryBatchItem[] = [];

  for (const item of items) {
    const rt = effectiveQueueRuntimeEntry(item, runtime[item.id], now);
    const isTomb = isTombstonePhase(rt?.phase);
    // Keep tombstones in their section so rows never collapse under the pointer.
    if (item.section === "ready") {
      ready.push(item);
      if (item.batchItem && !isTomb) batchInputs.push(item.batchItem);
    } else if (item.section === "needs_you") {
      needs.push(item);
      if (item.batchItem && !isTomb) batchInputs.push(item.batchItem);
    } else {
      background.push(item);
      if (item.batchItem && !isTomb) batchInputs.push(item.batchItem);
    }
  }

  ready.sort(compareReady);
  needs.sort(compareNeeds);

  // Stabilize relative ordering across background refreshes when `pinnedOrder` is provided
  // so rows above the selected item never jump around mid-triage.
  if (pinnedOrder && pinnedOrder.length > 0) {
    const indexById = new Map<string, number>();
    for (let i = 0; i < pinnedOrder.length; i++) {
      indexById.set(pinnedOrder[i]!, i);
    }
    const stabilize = (list: FactoryQueueItem[], fallback: (a: FactoryQueueItem, b: FactoryQueueItem) => number) => {
      list.sort((a, b) => {
        if (list === needs) {
          const tier = a.decision.priority - b.decision.priority;
          const bot = Number(a.isBot && !a.hasOwningThread) - Number(b.isBot && !b.hasOwningThread);
          if (tier || bot) return tier || bot;
        }
        const ai = indexById.get(a.id);
        const bi = indexById.get(b.id);
        if (ai !== undefined && bi !== undefined) return ai - bi;
        if (ai !== undefined) return -1;
        if (bi !== undefined) return 1;
        return fallback(a, b);
      });
    };
    stabilize(ready, compareReady);
    stabilize(needs, compareNeeds);
  }

  const railOrder = [...ready, ...needs];
  const draftCount = background.filter((item) => Boolean(item.row.pr?.draft)).length;
  const activeBackgroundCount = background.length - draftCount;
  const batchPlan = buildFactoryBatchMergePlan(batchInputs);

  return {
    ready,
    needs,
    background,
    railOrder,
    activeBackgroundCount,
    draftCount,
    batchPlan,
  };
}

/**
 * Projects a classified queue item back onto a `FactoryRow` so Board (Kanban & Timeline)
 * stays 1:1 with Queue and Batch Merge on `Can't undo` holds and ready-to-land status text.
 */
export function projectQueueItemToBoardRow(item: FactoryQueueItem): FactoryRow {
  if (item.section === "needs_you" && item.reasonKind === "cant_undo") {
    return {
      ...item.row,
      lane: "Needs you",
      reason: `Can't undo · ${item.reasonLine}`,
      queueHold: { reasonKind: "cant_undo", reasonLine: item.reasonLine },
    };
  }
  if (item.section === "ready" && item.row.reason === "Landing evidence incomplete") {
    return {
      ...item.row,
      reason: item.reasonLine,
    };
  }
  return item.row;
}

/** Picks the next open (non-tombstone) item after `fromId`, wrapping around the rail. */
export function nextOpenQueueItemId(
  railOrder: readonly FactoryQueueItem[],
  runtime: Readonly<Record<string, FactoryQueueRuntimeEntry | undefined>>,
  fromId: string,
  now: number = Date.now(),
): string | undefined {
  if (railOrder.length === 0) return undefined;
  const idx = railOrder.findIndex((item) => item.id === fromId);
  const start = idx === -1 ? 0 : idx + 1;
  for (let offset = 0; offset < railOrder.length; offset++) {
    const candidate = railOrder[(start + offset) % railOrder.length]!;
    if (candidate.id === fromId) continue;
    if (!isTombstonePhase(effectiveQueueRuntimeEntry(candidate, runtime[candidate.id], now)?.phase)) {
      return candidate.id;
    }
  }
  return undefined;
}
