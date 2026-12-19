import {
  buildFactoryBatchMergePlan,
  classifyFactoryQueueBucket,
  compareFactoryNeedsPriority,
  factoryMergeability,
  hasRecentFactoryCompletion,
  factoryAgentRunActivity,
  factoryRunHasThread,
  factoryRunFilesAtHead,
  factoryUpdateOverlapInput,
  findFactoryBotUpdatesWaitingOnHumanPrs,
  isFactoryBotAuthor,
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
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { formatFactoryHostLabel } from "./FactoryPrimitives";
import {
  rollupPassedAtHead,
  type FactoryRow,
} from "./factory-board";

export type FactoryQueueSection = "ready" | "needs_you" | "pre_pr" | "background";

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

export const QUIET_ROW_THRESHOLD_MS = 10 * 24 * 60 * 60 * 1000;

export interface FactoryRollbackRiskAssessment {
  tone: "ok" | "warn" | "bad";
  word: "Low" | "Careful" | "High";
  value: string;
  sub: string;
  reasons: string[];
  isDevOnlyDep: boolean;
}

export interface FactoryQueueItem {
  /** Stable fleet-unique identifier (`${projectKey}::${row.key}`). */
  id: string;
  projectKey: string;
  projectLabel: string;
  repositorySlug?: string;
  row: FactoryRow;
  /** Present when this queue item represents a local pre-PR thread rather than a PR. */
  localItem?: FactoryLocalItem;
  evidence?: FactoryEvidenceSnapshot;
  change?: FactoryChangeSummary;
  headOid?: string;
  baseRef: string;
  hasOwningThread: boolean;
  isBot: boolean;
  author?: string;
  decision: FactoryQueueDecision;
  section: FactoryQueueSection;
  reasonKind?: FactoryQueueReasonKind;
  reasonLine: string;
  rollback: FactoryRollback;
  rollbackRisk: FactoryRollbackRiskAssessment;
  blast: FactoryBlastRadius;
  summary: string;
  /** True when `summary` came from an actual PR description body rather than echoing the PR title. */
  hasCustomSummary: boolean;
  fileGroups: Record<FactoryChangedFileGroupName, FactoryGroupedFile[]>;
  /** Files the operator must explicitly acknowledge before merging a `cant_undo` PR. */
  ackFiles: string[];
  /** True when the item is open and its rollback or policy gates require the merge acknowledgement checkbox. */
  requiresAck: boolean;
  /** Open human PR this bot dependency update waits on (see `factoryRowsWaitingOnHumanPrs`). */
  waitingOnPr?: number;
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
  /** Local threads still in pre-PR workflow steps (not waiting on operator attention). */
  prePr: FactoryQueueItem[];
  background: FactoryQueueItem[];
  /** Background draft PRs not surfaced in Needs you, sorted freshest activity first. */
  draftItems: FactoryQueueItem[];
  /** Flat ordered list of rail items: `ready` followed by `needs`, then `prePr`. */
  railOrder: FactoryQueueItem[];
  /** Count of background PR items actively building / running checks (excludes drafts and local pre-PR). */
  activeBackgroundCount: number;
  /** Count of background draft PRs not already surfaced in Queue (mutually exclusive with waitingCount and activeBackgroundCount). */
  draftCount: number;
  /** Exact batch merge plan derived from `buildFactoryBatchMergePlan`. */
  batchPlan: FactoryBatchMergePlan;
}

export function isTombstonePhase(phase: FactoryQueueRuntimeEntry["phase"] | undefined): phase is FactoryQueueTombstonePhase {
  return phase === "merged" || phase === "queued" || phase === "sent" || phase === "snoozed" || phase === "marked_ready" || phase === "approved";
}

/**
 * Canonical fleet-unique Queue row identifier shared by Queue partitioning,
 * Board navigation, Fleet health subjects, and ActionReceipt target links.
 */
export function factoryQueueItemId(projectKey: string, rowKey: string): string {
  return `${projectKey}::${rowKey}`;
}

/** Canonical Queue row identifier for a local pre-PR item (`localItemToFactoryRow`). */
export function factoryLocalQueueItemId(
  localItem: Pick<FactoryLocalItem, "projectKey" | "key">,
): string {
  return factoryQueueItemId(localItem.projectKey, localItem.key);
}

/** Canonical Queue row identifier for an inventory GitHub pull request (`factoryRows`). */
export function factoryPrQueueItemId(params: {
  projectKey: string;
  repositoryId: string | undefined;
  prNumber: number;
}): string {
  return factoryQueueItemId(params.projectKey, `github:${params.repositoryId}:${params.prNumber}`);
}

export interface FactoryReceiptTargetSpec {
  projectKey?: string;
  /** Canonical queue item ID (from `factoryQueueItemId` / `factoryLocalQueueItemId` / `factoryPrQueueItemId`). */
  itemId?: string;
  /** For Open PR actions: match by PR number within `projectKey`. */
  prNumber?: number;
  /** For Open PR actions: match by normalized PR URL within `projectKey`. */
  prUrl?: string;
  /** The owner accepted this approval but has not returned a PR number yet. */
  publication?: { threadRef: string; headOid: string };
  /** For local pre-PR / continuation actions: match by owning threadRef within `projectKey`. */
  localThreadRef?: string;
  /** When true (`start_next_chunk`), match only once the local row reflects the refreshed run. */
  requireRefreshedContinuation?: boolean;
}

function normalizeReceiptPrUrl(url: string | undefined): string | undefined {
  const trimmed = url?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/\/+$/, "").toLowerCase();
}

/**
 * Resolves an ActionReceipt target strictly against materialized Queue/Board items.
 * Returns `undefined` when no matching row exists yet — callers must keep the receipt
 * pending and NEVER fall back to an unrelated Ready-to-land PR at rail[0].
 */
export function resolveFactoryReceiptTargetItem<
  T extends Pick<FactoryQueueItem, "id" | "projectKey" | "section" | "row" | "localItem">,
>(
  target: FactoryReceiptTargetSpec,
  items: readonly T[],
): T | undefined {
  const matchesProject = (item: T) => !target.projectKey || item.projectKey === target.projectKey;
  const matchesContinuation = (item: T) => (
    !target.requireRefreshedContinuation
    || !item.localItem?.continuation
    || Boolean(item.localItem?.agentRunning)
  );

  const isPrQueueItem = (item: T) => !item.localItem && Boolean(item.row.pr || item.row.run?.prNumber);

  const publication = target.publication;
  if (publication) {
    return items.find((item) => {
      if (!matchesProject(item) || !isPrQueueItem(item)) return false;
      const gate = item.row.run?.conditionalMergeGate;
      return gate?.publication && gate.threadRef === publication.threadRef && gate.initialHeadOid === publication.headOid
        || item.row.linkedThread?.threadRef === publication.threadRef && item.row.pr?.revision?.headOid === publication.headOid;
    });
  }

  // Open PR receipts target a PR row (never a stale pre-PR local row or unrelated PR).
  if (target.prNumber !== undefined || target.prUrl) {
    const normalizedUrl = normalizeReceiptPrUrl(target.prUrl);
    const prMatch = items.find((item) => {
      if (!matchesProject(item) || !isPrQueueItem(item)) return false;
      if (
        target.prNumber !== undefined
        && (item.row.pr?.number === target.prNumber || item.row.run?.prNumber === target.prNumber)
      ) {
        return true;
      }
      if (normalizedUrl) {
        const itemPrUrl = normalizeReceiptPrUrl(item.row.pr?.url ?? item.row.run?.prUrl);
        if (itemPrUrl === normalizedUrl) return true;
      }
      return false;
    });
    if (prMatch) return prMatch;
    if (target.itemId) {
      return items.find((item) => matchesProject(item) && isPrQueueItem(item) && item.id === target.itemId);
    }
    return undefined;
  }

  if (target.itemId) {
    const exact = items.find((item) => matchesProject(item) && item.id === target.itemId && matchesContinuation(item));
    if (exact) return exact;
  }

  if (target.localThreadRef) {
    return items.find((item) => (
      matchesProject(item)
      && item.localItem?.threadRef === target.localThreadRef
      && matchesContinuation(item)
    ));
  }

  return undefined;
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

function isDevOnlyDepUpdate(title: string): boolean {
  return /\b(?:deps-dev|dev-?dependenc(?:y|ies)|dev-?deps?)\b/i.test(title);
}

function isMajorVersionBump(title: string): boolean {
  const match = title.match(/\bfrom\s+v?(\d+)\.\d+(?:\.\d+)?\s+to\s+v?(\d+)\.\d+(?:\.\d+)?/i);
  if (!match) return false;
  return Number(match[1]) !== Number(match[2]);
}

/**
 * Bare Enter runs the drawer's primary action unless that action is a merge: a Ready
 * item, or a sign-off item that can be merged directly once acknowledged.
 */
export function enterRunsFactoryPrimary(item: Pick<FactoryQueueItem, "section" | "canDirectMerge">): boolean {
  return item.section !== "ready" && !item.canDirectMerge;
}

/** Bot dependency updates in one project that wait on an open human PR, keyed by PR number. */
export function factoryRowsWaitingOnHumanPrs(rows: readonly FactoryRow[]): Map<number, number> {
  return findFactoryBotUpdatesWaitingOnHumanPrs(rows.flatMap((row) => row.pr && !row.localItem
    ? [factoryUpdateOverlapInput(row.pr, row.run, Boolean(row.linkedThread))]
    : []));
}

export function assessFactoryRollbackRisk(params: {
  title: string;
  hasPr: boolean;
  rollback: FactoryRollback;
  blast: FactoryBlastRadius;
  fileGroups: Record<FactoryChangedFileGroupName, FactoryGroupedFile[]>;
  checks: FactoryQueueInput["checks"];
  firstFailingCheck?: string;
  changedFiles: readonly string[];
}): FactoryRollbackRiskAssessment {
  const { title, hasPr, rollback, blast, fileGroups, checks, firstFailingCheck, changedFiles } = params;
  const devOnlyDep = rollback.kind === "careful_deps" && isDevOnlyDepUpdate(title) && !isMajorVersionBump(title);
  const majorBump = rollback.kind === "careful_deps" && isMajorVersionBump(title);

  if (!hasPr) {
    return {
      tone: "ok",
      word: "Low",
      value: "Design decision",
      sub: "Approving starts implementation",
      reasons: ["Specification or local branch; nothing has landed yet."],
      isDevOnlyDep: false,
    };
  }

  let tone: "ok" | "warn" | "bad";
  let word: "Low" | "Careful" | "High";
  let value: string;
  let sub: string;

  if (rollback.kind === "irreversible_ops") {
    tone = "bad";
    word = "High";
    value = "Can't undo";
    sub = rollback.reason;
  } else if (rollback.kind === "careful_migration") {
    tone = "bad";
    word = "High";
    value = "Careful · Migration";
    sub = rollback.reason;
  } else if (blast.alwaysHumanMatches.length > 0 || blast.sensitiveFlags.includes("secrets")) {
    tone = "bad";
    word = "High";
    value = blast.alwaysHumanMatches.length > 0 ? "Careful · Policy" : "Careful · Secrets";
    sub = blast.alwaysHumanMatches.length > 0
      ? `Touches ${blast.alwaysHumanMatches[0]}`
      : "Touches secret or credential paths";
  } else if (rollback.kind === "careful_deps") {
    if (devOnlyDep) {
      tone = "ok";
      word = "Low";
      value = "Low · Deps";
      sub = "Dev-only; lockfile revert";
    } else {
      tone = "warn";
      word = "Careful";
      value = "Careful · Deps";
      sub = majorBump ? "Major bump; revert restores the lockfile" : "Revert restores the lockfile";
    }
  } else {
    const docsOnly = blast.docFiles > 0 && blast.logicFiles === 0 && blast.testFiles === 0 && (blast.depsConfigFiles ?? 0) === 0;
    tone = "ok";
    word = "Low";
    value = "Clean revert";
    sub = docsOnly ? "No runtime effect" : "No migrations or deps";
  }

  const reasons: string[] = [];
  if (rollback.kind === "irreversible_ops") {
    reasons.push(rollback.reason);
  } else if (rollback.kind === "careful_migration") {
    const migFile = changedFiles.find((f) => /migration|schema|\.sql$|prisma|drizzle/i.test(f));
    reasons.push(migFile ? `Schema migration in ${migFile}` : rollback.reason);
  } else if (rollback.kind === "careful_deps") {
    if (majorBump) {
      reasons.push(`Major version bump of a runtime dependency (${title.replace(/^chore\([^)]*\):\s*/i, "")})`);
    } else if (devOnlyDep) {
      reasons.push("Dev-only dependency update");
    } else {
      reasons.push("Updates dependency manifests or lockfiles");
    }
    const lockfile = fileGroups.deps_config.find((f) => /lock/i.test(f.path));
    if (lockfile && lockfile.additions + lockfile.deletions > 0) {
      reasons.push(`Lockfile rewrites ${lockfile.additions + lockfile.deletions} lines`);
    }
  }
  if (blast.alwaysHumanMatches.length > 0) {
    reasons.push(`Touches protected path ${blast.alwaysHumanMatches[0]}`);
  }
  if (checks === "failed") {
    reasons.push(firstFailingCheck ? `${firstFailingCheck} fails at this head` : "CI checks fail at this head");
  }
  if (reasons.length < 4 && blast.totalFiles > 0) {
    if (blast.docFiles === blast.totalFiles) {
      reasons.push(`Only documentation files change (${blast.docFiles} ${blast.docFiles === 1 ? "file" : "files"})`);
    } else if (blast.testFiles === blast.totalFiles) {
      reasons.push(`Only test files change (${blast.testFiles} ${blast.testFiles === 1 ? "file" : "files"})`);
    } else if (blast.docFiles + blast.testFiles === blast.totalFiles) {
      reasons.push(`Only docs and tests change (${blast.totalFiles} files)`);
    } else if (blast.logicFiles > 0 && blast.areas.length > 0) {
      reasons.push(`Scoped to ${blast.areas.join(", ")} (${blast.totalFiles} ${blast.totalFiles === 1 ? "file" : "files"})`);
    }
  }
  if (reasons.length < 4 && checks === "passed") {
    reasons.push("All reported checks passed at this head");
  }
  if (reasons.length === 0) {
    reasons.push("Reasons appear once evidence for this head is collected.");
  }

  return {
    tone,
    word,
    value,
    sub,
    reasons: reasons.slice(0, 4),
    isDevOnlyDep: devOnlyDep,
  };
}

export function isQuietNeedsItem(
  item: Pick<FactoryQueueItem, "isBot" | "sortTimestamp">,
  referenceNow: number,
): boolean {
  if (item.isBot) return false;
  if (!item.sortTimestamp || item.sortTimestamp <= 0) return false;
  return referenceNow - item.sortTimestamp >= QUIET_ROW_THRESHOLD_MS;
}

function buildReasonLine(params: {
  row: FactoryRow;
  evidence?: FactoryEvidenceSnapshot;
  decision: FactoryQueueDecision;
  headOid?: string;
  blast: FactoryBlastRadius;
  rollback: FactoryRollback;
  riskRouting?: FactoryQueueInput["riskRouting"];
  waitingOnPr?: number;
}): string {
  const { row, evidence, decision, headOid, blast, rollback, riskRouting, waitingOnPr } = params;
  const short = formatShortOid(headOid);
  if (decision.bucket === "ready_to_land") {
    if (decision.readyReason === "github_approved") return "CI green · GitHub approved";
    if (decision.readyReason === "low_risk") {
      if (blast.docFiles > 0 && blast.logicFiles === 0 && blast.testFiles === 0) {
        return `CI green · docs only, ${blast.docFiles} ${blast.docFiles === 1 ? "file" : "files"}`;
      }
      if (blast.testFiles > 0 && blast.logicFiles === 0 && blast.docFiles === 0) {
        return `CI green · tests only, ${blast.testFiles} ${blast.testFiles === 1 ? "file" : "files"}`;
      }
      if (blast.logicFiles === 0 && blast.docFiles + blast.testFiles > 0) {
        return `CI green · docs & tests, ${blast.totalFiles} files`;
      }
      return "CI green · low-risk diff";
    }
    const coverage = row.pr?.localState?.reviewCoverage;
    if (coverage?.reason && coverage.reasonCode !== "exact_head") {
      return `CI green · ${coverage.reason}`;
    }
    return "CI green · managed review, 0 open findings";
  }
  if (decision.reasonKind === "cant_undo") {
    if (row.run?.spec.required && !row.run.spec.approved) {
      return "Spec approval · agent waiting";
    }
    if (row.run?.seats && !row.run.seats.satisfied) {
      return "Commit approval required";
    }
    if (rollback.kind === "irreversible_ops" || rollback.kind === "careful_migration") {
      return blast.alwaysHumanMatches.length > 0 ? `${rollback.label} · always-human path` : rollback.label;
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
    if (decision.reasonLabel === "touches policy") {
      return blast.alwaysHumanMatches[0] ? `CI green · protected path ${blast.alwaysHumanMatches[0]}` : "CI green · protected path";
    }
    if (decision.reasonLabel === "dependency change") {
      return isDevOnlyDepUpdate(row.title) ? "CI green · dev dependency" : "CI green · dependency update";
    }
    if (decision.reasonLabel === "files not inspected") return "Inspect changed files before landing";
    if (riskRouting?.allowLowRiskFastPath === false && blast.logicFiles === 0 && (blast.depsConfigFiles ?? 0) === 0 && (blast.docFiles > 0 || blast.testFiles > 0)) {
      return "CI green · fast path off";
    }
    const coverageReason = row.pr?.localState?.reviewCoverage?.reason;
    if (coverageReason) return coverageReason;
    return short ? `CI green · no review on ${short}` : "CI green · needs review";
  }
  if (waitingOnPr !== undefined && decision.reasonLabel === `waiting on #${waitingOnPr}`) {
    return `Waiting on #${waitingOnPr} · same dependency files`;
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
  /** From `factoryRowsWaitingOnHumanPrs` over the item's project rows. */
  waitingOnPr?: number;
}): FactoryQueueItem {
  const { projectKey, projectLabel, repositorySlug, row } = params;
  if (row.localItem) {
    return buildFactoryLocalQueueItem({
      projectKey,
      projectLabel,
      repositorySlug,
      row,
      localItem: row.localItem,
    });
  }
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
  const activityFileStats = pr?.activity?.files;
  const activityAdditions = pr?.activity?.size?.additions
    ?? (activityFileStats?.length ? activityFileStats.reduce((sum, file) => sum + (file.additions ?? 0), 0) : undefined);
  const activityDeletions = pr?.activity?.size?.deletions
    ?? (activityFileStats?.length ? activityFileStats.reduce((sum, file) => sum + (file.deletions ?? 0), 0) : undefined);
  const blast = summarizeFactoryBlastRadius({
    changedFiles,
    additions: change?.additions ?? activityAdditions,
    deletions: change?.deletions ?? activityDeletions,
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
    changedLines: change
      ? change.additions + change.deletions
      : (activityAdditions !== undefined && activityDeletions !== undefined ? activityAdditions + activityDeletions : undefined),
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
    waitingOnPr: params.waitingOnPr,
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
  // The merge sign-off follows the rollback and policy gates themselves, not the queue tier:
  // a dependency or protected-path PR ranks as a review but still needs it.
  const requiresAck = Boolean(
    pr && pr.lifecycle === "open" && !pr.draft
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
          waitingOnPr: undefined,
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

  const firstFailingCheck = evidence?.revisionState === "current"
    ? evidence.receipts.find((r) => (r.kind === "test" || r.kind === "integration") && (r.status === "failed" || r.status === "conflict"))?.name
    : undefined;
  const rollbackRisk = assessFactoryRollbackRisk({
    title: row.title,
    hasPr: Boolean(pr),
    rollback,
    blast,
    fileGroups,
    checks,
    firstFailingCheck,
    changedFiles,
  });

  return {
    isBot: isFactoryBotAuthor(pr?.activity?.author, pr?.activity?.isBot),
    author: pr?.activity?.author,
    hasOwningThread: Boolean(pr?.localState?.threads.length || row.linkedThread || factoryRunHasThread(run)),
    id: factoryQueueItemId(projectKey, row.key),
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
    reasonLine: buildReasonLine({
      row, evidence, decision, headOid, blast, rollback, riskRouting: params.riskRouting, waitingOnPr: params.waitingOnPr,
    }),
    rollback,
    rollbackRisk,
    blast,
    summary,
    hasCustomSummary,
    fileGroups,
    ackFiles,
    requiresAck,
    canDirectMerge,
    live,
    hostLabel: resolveHostLabel(row),
    waitingOnPr: params.waitingOnPr,
    sortTimestamp,
    batchItem,
  };
}

function buildFactoryLocalQueueItem(params: {
  projectKey: string;
  projectLabel: string;
  repositorySlug?: string;
  row: FactoryRow;
  localItem: FactoryLocalItem;
}): FactoryQueueItem {
  const { projectKey, projectLabel, repositorySlug, row, localItem } = params;
  const disposition = localItem.disposition;
  const isNeedsYou = disposition.lane === "needs_you";
  const section: FactoryQueueSection = isNeedsYou ? "needs_you" : "pre_pr";
  const reasonKind: FactoryQueueReasonKind = disposition.pillKind === "blocked" ? "blocked" : "needs_review";
  const decision: FactoryQueueDecision = isNeedsYou
    ? {
      bucket: "needs_you",
      priority: disposition.reasonRank,
      reasonKind,
      reasonLabel: disposition.pill,
    }
    : {
      bucket: "background",
      priority: 4,
      reasonLabel: disposition.pill,
    };

  const blast = summarizeFactoryBlastRadius({
    changedFiles: localItem.git.changedFiles ?? [],
    additions: localItem.git.dirtyAdditions,
    deletions: localItem.git.dirtyDeletions,
  });
  const rollback: FactoryRollback = { kind: "clean_revert", label: "Local branch", reason: "No pull request opened yet" };
  const fileGroups = groupFactoryChangedFiles([]);
  const rollbackRisk = assessFactoryRollbackRisk({
    title: row.title,
    hasPr: false,
    rollback,
    blast,
    fileGroups,
    checks: "absent",
    changedFiles: [],
  });
  const hostLabel = localItem.peer
    ? formatFactoryHostLabel({
      instanceId: localItem.peer.instanceId,
      instanceLabel: localItem.peer.instanceLabel,
    })
    : undefined;

  return {
    id: factoryQueueItemId(projectKey, row.key),
    projectKey,
    projectLabel,
    repositorySlug,
    row,
    localItem,
    headOid: localItem.headOid,
    baseRef: localItem.baseBranch || "main",
    hasOwningThread: true,
    isBot: false,
    decision,
    section,
    reasonKind: isNeedsYou ? reasonKind : undefined,
    reasonLine: disposition.reasonLine,
    rollback,
    rollbackRisk,
    blast,
    summary: disposition.reasonLine,
    hasCustomSummary: false,
    fileGroups,
    ackFiles: [],
    requiresAck: false,
    // Local pre-PR threads must NEVER appear in Ready to land or Merge all ready.
    canDirectMerge: false,
    live: localItem.agentRunning,
    hostLabel,
    sortTimestamp: localItem.lastActivityAt,
    batchItem: undefined,
  };
}

/** Sections of Needs you in display order, including the collapsed quiet group. */
export function groupFactoryRailNeeds(
  needs: readonly FactoryQueueItem[],
  runtime: Readonly<Record<string, FactoryQueueRuntimeEntry | undefined>>,
  hideBots: boolean,
  referenceNow: number,
  now: number,
) {
  const visibleNeeds: FactoryQueueItem[] = [];
  const quietNeeds: FactoryQueueItem[] = [];
  let botNeedsCount = 0;
  for (const item of needs) {
    const phase = effectiveQueueRuntimeEntry(item, runtime[item.id], now)?.phase;
    if (!isTombstonePhase(phase) && isQuietNeedsItem(item, referenceNow)) {
      quietNeeds.push(item);
    } else {
      if (item.isBot) botNeedsCount++;
      if (!hideBots || !item.isBot) visibleNeeds.push(item);
    }
  }
  return { visibleNeeds, quietNeeds, botNeedsCount };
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

function comparePrePr(a: FactoryQueueItem, b: FactoryQueueItem): number {
  const aPlan = a.localItem?.plan ?? [];
  const bPlan = b.localItem?.plan ?? [];
  const aDone = aPlan.filter((entry) => entry.status === "done" || entry.status === "skipped").length;
  const bDone = bPlan.filter((entry) => entry.status === "done" || entry.status === "skipped").length;
  const aProgress = aPlan.length > 0 ? aDone / aPlan.length : 0;
  const bProgress = bPlan.length > 0 ? bDone / bPlan.length : 0;
  if (aProgress !== bProgress) return bProgress - aProgress;
  if (a.sortTimestamp !== b.sortTimestamp) return b.sortTimestamp - a.sortTimestamp;
  return a.id.localeCompare(b.id);
}

/**
 * Partitions queue items into Ready to land, Needs you, Pre-PR · local, and Background,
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
  const prePr: FactoryQueueItem[] = [];
  const background: FactoryQueueItem[] = [];
  const batchInputs: FactoryBatchItem[] = [];

  for (const item of items) {
    const rt = effectiveQueueRuntimeEntry(item, runtime[item.id], now);
    const isTomb = isTombstonePhase(rt?.phase);
    // Keep tombstones in their section so rows never collapse under the pointer.
    if (item.section === "ready" && !item.localItem) {
      ready.push(item);
      if (item.batchItem && !isTomb) batchInputs.push(item.batchItem);
    } else if (item.section === "needs_you") {
      needs.push(item);
      if (item.batchItem && !isTomb) batchInputs.push(item.batchItem);
    } else if (item.section === "pre_pr") {
      prePr.push(item);
    } else {
      background.push(item);
      if (item.batchItem && !isTomb) batchInputs.push(item.batchItem);
    }
  }

  ready.sort(compareReady);
  needs.sort(compareNeeds);
  prePr.sort(comparePrePr);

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
          const bot = Number(a.isBot && !a.hasOwningThread) - Number(b.isBot && !b.hasOwningThread);
          const tier = a.decision.priority - b.decision.priority;
          if (bot || tier) return bot || tier;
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
    stabilize(prePr, comparePrePr);
  }

  const railOrder = [...ready, ...needs, ...prePr];
  const draftItems = background
    .filter((item) => Boolean(item.row.pr?.draft))
    .sort((a, b) => b.sortTimestamp - a.sortTimestamp || compareReady(a, b));
  const draftCount = draftItems.length;
  const activeBackgroundCount = background.length - draftCount;
  const batchPlan = buildFactoryBatchMergePlan(batchInputs);

  return {
    ready,
    needs,
    prePr,
    background,
    draftItems,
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
  // A dependency or protected-path PR, or a bot update waiting on a human PR, is held from
  // Ready to land in the Queue, so the Board must not offer it as ready either.
  if (item.requiresAck && (item.section === "needs_you" || item.waitingOnPr !== undefined)) {
    return {
      ...item.row,
      ...(item.section === "needs_you" ? { lane: "Needs you" as const, reason: item.reasonLine } : {}),
      queueHold: { reasonKind: item.reasonKind, reasonLine: item.reasonLine },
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
