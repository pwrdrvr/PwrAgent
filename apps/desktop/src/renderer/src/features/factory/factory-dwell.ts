import type { FederationConnectionState } from "@pwragent/shared/contracts/federation";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRunRole, FactoryRunStep } from "@pwragent/shared/factory-autopilot";
import {
  formatFactoryBackendName,
  isRawFactoryIdentifier,
  type FactoryReceiptProjection,
} from "@pwragent/shared/factory-projection";
import {
  factoryCardStatus,
  factoryKanbanColumn,
  type FactoryCardTone,
  type FactoryRow,
} from "./factory-board";
import {
  formatElapsedDuration,
  formatFactoryThreadTitle,
  resolveDrawerThreads,
  resolveFactoryDrawerContext,
} from "./factory-drawer-model";
import { formatFactoryHostLabel } from "./FactoryPrimitives";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const MAX_TRANSITIONS_PER_ROW = 64;
const MAX_CI_SAMPLES_PER_JOB = 25;
const MAX_TRACKED_CI_JOBS = 200;

export const FACTORY_TIMELINE_SPAN_HOURS = 30;
export const FACTORY_TIMELINE_ZOOMS = [24, 40, 64, 110] as const;
export const FACTORY_TIMELINE_WIDE_PPH = 64;
export const MIN_CI_ESTIMATE_RUNS = 5;

export type FactoryDwellBucket = "blocked" | "you" | "review" | "ci" | "agent";

export const FACTORY_DWELL_BUCKETS: readonly {
  readonly key: FactoryDwellBucket;
  readonly label: string;
}[] = [
  { key: "blocked", label: "Blocked" },
  { key: "you", label: "Needs you" },
  { key: "review", label: "Owner review" },
  { key: "ci", label: "CI" },
  { key: "agent", label: "Agent active" },
];

export type FactoryTimelineGroupKey =
  | "ready"
  | "checks"
  | "failing"
  | "review"
  | "agent"
  | "local"
  | "draft"
  | "shipped";

export const FACTORY_TIMELINE_GROUPS: readonly {
  readonly key: FactoryTimelineGroupKey;
  readonly label: string;
  readonly defaultCollapsed: boolean;
}[] = [
  { key: "ready", label: "Ready, not queued", defaultCollapsed: false },
  { key: "checks", label: "Checks running", defaultCollapsed: false },
  { key: "failing", label: "Failing / Conflicts", defaultCollapsed: false },
  { key: "review", label: "In review", defaultCollapsed: false },
  { key: "agent", label: "Agent working", defaultCollapsed: false },
  { key: "local", label: "Local · pre-PR", defaultCollapsed: false },
  { key: "draft", label: "Drafts", defaultCollapsed: true },
  { key: "shipped", label: "Shipped · 48h", defaultCollapsed: false },
];

export interface FactoryDwellTransition {
  atMs: number;
  bucket: FactoryDwellBucket;
  label?: string;
}

export interface FactoryDwellSegment {
  bucket: FactoryDwellBucket;
  startMs: number;
  endMs: number;
  /** Start offset in hours relative to projection anchor `now` (negative or 0). */
  startHours: number;
  /** Segment duration in hours (strictly positive). */
  durationHours: number;
  label?: string;
}

export interface FactoryDwellTotals {
  byBucketMs: Record<FactoryDwellBucket, number>;
  byBucketHours: Record<FactoryDwellBucket, number>;
  totalMs: number;
  totalHours: number;
  waitingMs: number;
  waitingPercent: number;
}

export interface FactoryCiJobEstimate {
  medianMs: number;
  etaMs: number;
  etaHours: number;
  sampleCount: number;
  label: string;
  tooltip: string;
}

export interface FactoryTimelineCiBar {
  name: string;
  state: "run" | "pass" | "fail";
  startHours: number;
  durationHours: number;
  elapsedMs: number;
  estimate?: FactoryCiJobEstimate;
}

export interface FactoryTimelineTaskMark {
  role: "impl" | "review" | "fix";
  startHours: number;
  durationHours: number;
  live: boolean;
  hostLabel: string;
  threadRef?: string;
}

export interface FactoryTimelineEventMark {
  kind: "queue" | "merge" | "deploy-run" | "deploy-ok";
  atHours: number;
  label: string;
}

export interface FactoryTimelineCallout {
  key: string;
  tone: "success" | "quiet" | "accent";
  icon: "check" | "ban" | "hourglass";
  text: string;
  rowKey?: string;
}

export interface FactoryTimelineActiveAgent {
  key: string;
  threadRef: string;
  title: string;
  role: string;
  instanceId?: string;
  instanceLabel?: string;
  peerStatus?: FederationConnectionState;
  remote: boolean;
  harnessLabel?: string;
  prNumber?: number;
  /** The PR's URL, so the strip can draw the shared PR chip. */
  prUrl?: string;
  rowKey?: string;
  elapsedLabel: string;
  startedAtMs?: number;
}

export interface FactoryTimelineRow {
  row: FactoryRow;
  group: FactoryTimelineGroupKey;
  statusLabel: string;
  statusTone: FactoryCardTone;
  ownerRole: string;
  ownerHost: {
    instanceId?: string;
    instanceLabel?: string;
    peerStatus?: FederationConnectionState;
    label: string;
  };
  ownerHarness?: string;
  issueKey?: string;
  runningChecksCount: number;
  segments: FactoryDwellSegment[];
  ciBars: FactoryTimelineCiBar[];
  tasks: FactoryTimelineTaskMark[];
  marks: FactoryTimelineEventMark[];
  tailLabel?: string;
  tailTone?: "success" | "info";
  activeEstimate?: FactoryCiJobEstimate;
}

export interface FactoryTimelineGroup {
  key: FactoryTimelineGroupKey;
  label: string;
  defaultCollapsed: boolean;
  rows: FactoryTimelineRow[];
  aside: string;
}

export interface FactoryTimelineTick {
  hourOffset: number;
  label: string;
  minor: boolean;
  day: boolean;
}

export interface FactoryTimelineProjection {
  anchorNowMs: number;
  spanHours: number;
  nowLabel: string;
  ticks: FactoryTimelineTick[];
  agents: FactoryTimelineActiveAgent[];
  peerAgentCount: number;
  totals: FactoryDwellTotals;
  callouts: FactoryTimelineCallout[];
  groups: FactoryTimelineGroup[];
  rowsByKey: ReadonlyMap<string, FactoryTimelineRow>;
  prCount: number;
  localCount: number;
}

export interface FactoryTimelineCiTracker {
  /** Running check start timestamps keyed by `<rowKey>\0<checkName>`. */
  startedAtByKey: Map<string, number>;
  /** Head commit OID observed when a running check started, keyed by `<rowKey>\0<checkName>`. */
  headOidByKey?: Map<string, string | undefined>;
  /** Completed run durations in ms keyed by check name (bounded to last 25). */
  durationsByJob: Map<string, number[]>;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function formatDwellDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0m";
  const totalMinutes = Math.round(ms / MINUTE_MS);
  if (totalMinutes < 1) return "<1m";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

export function formatDwellDurationHours(hours: number): string {
  return formatDwellDurationMs(hours * HOUR_MS);
}

export function formatClockLabel(epochMs: number): string {
  const date = new Date(epochMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Pure conversion from observed state transitions into non-overlapping,
 * window-clamped dwell segments. Every instant covered maps to exactly one
 * bucket, and adjacent segments of the same bucket are coalesced.
 */
export function buildDwellSegments(
  transitions: readonly FactoryDwellTransition[],
  options: {
    windowStartMs: number;
    windowEndMs: number;
    endMs?: number;
  },
): FactoryDwellSegment[] {
  const { windowStartMs, windowEndMs } = options;
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs) || windowEndMs <= windowStartMs) {
    return [];
  }
  const effectiveEndMs = Math.max(
    windowStartMs,
    Math.min(windowEndMs, options.endMs ?? windowEndMs),
  );
  if (effectiveEndMs <= windowStartMs) return [];

  // Keep finite transitions only, preserving input order as tie-breaker so the
  // later transition at an identical timestamp wins.
  const indexed: Array<{ t: FactoryDwellTransition; order: number }> = [];
  for (let i = 0; i < transitions.length; i += 1) {
    const entry = transitions[i]!;
    if (Number.isFinite(entry.atMs)) {
      indexed.push({ t: entry, order: i });
    }
  }
  if (indexed.length === 0) return [];

  indexed.sort((left, right) => {
    if (left.t.atMs !== right.t.atMs) return left.t.atMs - right.t.atMs;
    return left.order - right.order;
  });

  // Deduplicate identical timestamps (latest transition wins).
  const deduped: FactoryDwellTransition[] = [];
  for (const { t } of indexed) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.atMs === t.atMs) {
      deduped[deduped.length - 1] = t;
    } else {
      deduped.push(t);
    }
  }

  // Coalesce consecutive transitions that stay in the same bucket.
  const collapsed: FactoryDwellTransition[] = [];
  for (const t of deduped) {
    const prev = collapsed[collapsed.length - 1];
    if (prev && prev.bucket === t.bucket) {
      if (t.label) {
        collapsed[collapsed.length - 1] = { ...prev, label: t.label };
      }
      continue;
    }
    collapsed.push(t);
  }

  const raw: FactoryDwellSegment[] = [];
  for (let i = 0; i < collapsed.length; i += 1) {
    const current = collapsed[i]!;
    const nextAtMs = i + 1 < collapsed.length ? collapsed[i + 1]!.atMs : effectiveEndMs;
    const startMs = Math.max(windowStartMs, current.atMs);
    const endMs = Math.min(effectiveEndMs, nextAtMs);
    if (endMs <= startMs) continue;
    raw.push({
      bucket: current.bucket,
      startMs,
      endMs,
      startHours: (startMs - windowEndMs) / HOUR_MS,
      durationHours: (endMs - startMs) / HOUR_MS,
      ...(current.label ? { label: current.label } : {}),
    });
  }

  // Coalesce adjacent emitted segments that share a bucket.
  const segments: FactoryDwellSegment[] = [];
  for (const seg of raw) {
    const prev = segments[segments.length - 1];
    if (prev && prev.bucket === seg.bucket && prev.endMs === seg.startMs) {
      const mergedEndMs = seg.endMs;
      segments[segments.length - 1] = {
        bucket: prev.bucket,
        startMs: prev.startMs,
        endMs: mergedEndMs,
        startHours: (prev.startMs - windowEndMs) / HOUR_MS,
        durationHours: (mergedEndMs - prev.startMs) / HOUR_MS,
        ...(seg.label ?? prev.label ? { label: seg.label ?? prev.label } : {}),
      };
    } else {
      segments.push(seg);
    }
  }
  return segments;
}

/**
 * Pure aggregation of bucket totals across per-PR segment lists.
 * Sums exact millisecond durations to avoid floating-point drift.
 */
export function sumDwellTotals(segmentLists: readonly (readonly FactoryDwellSegment[])[]): FactoryDwellTotals {
  const byBucketMs: Record<FactoryDwellBucket, number> = {
    blocked: 0,
    you: 0,
    review: 0,
    ci: 0,
    agent: 0,
  };
  for (const list of segmentLists) {
    for (const seg of list) {
      const durationMs = Math.max(0, seg.endMs - seg.startMs);
      byBucketMs[seg.bucket] += durationMs;
    }
  }
  const totalMs =
    byBucketMs.blocked
    + byBucketMs.you
    + byBucketMs.review
    + byBucketMs.ci
    + byBucketMs.agent;
  const waitingMs = byBucketMs.blocked + byBucketMs.you + byBucketMs.review;
  const byBucketHours: Record<FactoryDwellBucket, number> = {
    blocked: byBucketMs.blocked / HOUR_MS,
    you: byBucketMs.you / HOUR_MS,
    review: byBucketMs.review / HOUR_MS,
    ci: byBucketMs.ci / HOUR_MS,
    agent: byBucketMs.agent / HOUR_MS,
  };
  return {
    byBucketMs,
    byBucketHours,
    totalMs,
    totalHours: totalMs / HOUR_MS,
    waitingMs,
    waitingPercent: totalMs > 0 ? Math.round((waitingMs / totalMs) * 100) : 0,
  };
}

interface CiMedianStats {
  medianMs: number;
  sampleCount: number;
  medianLabel: string;
}

function resolveCiMedianStats(pastDurationsMs: readonly number[] | undefined): CiMedianStats | null {
  if (!pastDurationsMs || pastDurationsMs.length < MIN_CI_ESTIMATE_RUNS) return null;
  const valid = pastDurationsMs.filter((value) => Number.isFinite(value) && value > 0);
  if (valid.length < MIN_CI_ESTIMATE_RUNS) return null;
  valid.sort((a, b) => a - b);
  const mid = Math.floor(valid.length / 2);
  const medianMs = valid.length % 2 === 1
    ? valid[mid]!
    : (valid[mid - 1]! + valid[mid]!) / 2;
  return {
    medianMs,
    sampleCount: valid.length,
    medianLabel: formatDwellDurationMs(medianMs),
  };
}

function buildCiEstimateFromStats(
  jobName: string,
  elapsedMs: number,
  stats: CiMedianStats | null,
): FactoryCiJobEstimate | undefined {
  if (!stats) return undefined;
  const safeElapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const etaMs = Math.max(0, stats.medianMs - safeElapsed);
  const etaMinutes = Math.max(1, Math.round(etaMs / MINUTE_MS));
  const label = etaMs > 0
    ? `~${etaMinutes >= 60 ? formatDwellDurationMs(etaMs) : `${etaMinutes}m`} left · est.`
    : "past median · est.";
  const tooltip = `${jobName}: median ${stats.medianLabel} of the last ${stats.sampleCount} runs (historical median estimate, not a guarantee)`;
  return {
    medianMs: stats.medianMs,
    etaMs,
    etaHours: etaMs / HOUR_MS,
    sampleCount: stats.sampleCount,
    label,
    tooltip,
  };
}

/**
 * Computes a historical-median remaining-time estimate for a running CI job.
 * Returns `undefined` when fewer than 5 past runs exist (`MIN_CI_ESTIMATE_RUNS`).
 * Every returned label is explicitly marked as an estimate (`est.`).
 */
export function computeCiJobEstimate(
  jobName: string,
  elapsedMs: number,
  pastDurationsMs: readonly number[] | undefined,
): FactoryCiJobEstimate | undefined {
  return buildCiEstimateFromStats(jobName, elapsedMs, resolveCiMedianStats(pastDurationsMs));
}

function isFailingOrConflicting(row: FactoryRow): boolean {
  const { pr, evidence, run, branch } = row;
  if (run?.blockerKind === "reverted" || Boolean(run?.postMerge?.revertCommitOid)) return true;
  if (evidence?.ci === "failed" || evidence?.ci === "conflict") return true;
  if (!evidence && pr?.activity?.checks === "failed") return true;
  if (pr?.localState?.mergeable === "conflicting") return true;
  if (pr?.localState?.mergeQueueState === "unmergeable" || pr?.localState?.mergeQueueState === "removed") return true;
  if (branch && (branch.publication === "mismatch" || branch.publication === "revision_changed")) return true;
  if (
    run?.blockerKind === "checks_failed"
    || run?.blockerKind === "verifier_failed"
    || run?.blockerKind === "head_moved"
    || run?.blockerKind === "round_cap"
    || run?.blockerKind === "spend_cap"
    || run?.blockerKind === "concurrency_cap"
    || run?.blockerKind === "enqueue_failed"
    || run?.blockerKind === "dispatch_failed"
  ) {
    return true;
  }
  return false;
}

/**
 * Deterministic assignment of a `FactoryRow` into one of the 7 Timeline groups.
 */
export function classifyTimelineGroup(row: FactoryRow): FactoryTimelineGroupKey {
  if (row.localItem) {
    return "local";
  }
  const { pr, evidence, run, branch } = row;
  if (run?.blockerKind === "reverted" || Boolean(run?.postMerge?.revertCommitOid)) {
    return "failing";
  }
  if (pr?.lifecycle === "merged" || run?.prLifecycle === "merged") {
    return "shipped";
  }
  if (pr?.draft || pr?.lifecycle === "closed" || (pr && !pr.firstParty)) {
    return "draft";
  }
  if (pr?.localState?.snoozed && !pr.localState.agentRunning && run?.status !== "active") {
    return "draft";
  }
  if (row.lane === "Intake") {
    return "draft";
  }
  if (isFailingOrConflicting(row)) {
    return "failing";
  }
  const checksPending = evidence?.ci === "pending"
    || (!evidence && pr?.activity?.checks === "pending")
    || pr?.localState?.mergeQueueState === "group_checks_running";
  if (checksPending) {
    return "checks";
  }
  if (factoryKanbanColumn(row) === "Ready to land") {
    return "ready";
  }
  const reviewWaitingOrBlocked =
    evidence?.review === "blocked"
    || evidence?.review === "conflict"
    || evidence?.review === "stale_head"
    || (!evidence && pr?.activity?.review === "changes_requested")
    || pr?.localState?.managedReview === "open_findings"
    || pr?.localState?.managedReview === "running"
    || run?.blockerKind === "review_blocked"
    || run?.blockerKind === "seats_needed"
    || run?.blockerKind === "spec_approval"
    || run?.activeRole === "Reviewer";
  if (reviewWaitingOrBlocked) {
    return "review";
  }
  if (pr?.localState?.agentRunning || run?.status === "active" || (branch && !pr)) {
    return "agent";
  }
  return "review";
}

function isRowMergeQueued(row: FactoryRow): boolean {
  return Boolean(
    row.run?.queuedInMergeQueue
    || row.pr?.localState?.mergeQueueState === "queued"
    || row.pr?.localState?.mergeQueueState === "group_checks_running"
    || row.pr?.localState?.mergeQueueState === "merging",
  );
}

/** Maps a row's current observed state to exactly one dwell bucket. */
export function currentRowDwellBucket(row: FactoryRow, group: FactoryTimelineGroupKey): FactoryDwellBucket {
  if (group === "local" || row.localItem) {
    const local = row.localItem;
    if (local?.agentRunning) return "agent";
    if (local?.disposition.lane === "needs_you") return "you";
    if (local?.disposition.nextStep?.step.kind === "review") return "review";
    return "you";
  }
  const { pr, run } = row;
  if (group === "draft") {
    return pr?.localState?.agentRunning || run?.status === "active" ? "agent" : "blocked";
  }
  if (
    pr?.localState?.snoozed
    || run?.blockerKind === "concurrency_cap"
    || run?.blockerKind === "spend_cap"
    || run?.blockerKind === "forge_paused"
    || run?.blockerKind === "merge_hold"
  ) {
    return "blocked";
  }
  if (group === "ready") {
    return isRowMergeQueued(row) ? "ci" : "you";
  }
  if (group === "checks") return "ci";
  if (group === "agent") return "agent";
  if (group === "shipped") return "ci";
  if (group === "failing") {
    if (pr?.localState?.agentRunning || run?.status === "active") return "agent";
    return "you";
  }
  // In review: active AI review or fix agent work counts as agent time, not human waiting.
  if (
    pr?.localState?.agentRunning
    || pr?.localState?.managedReview === "running"
    || run?.status === "active"
    || (run?.activeRole === "Reviewer" && run.steps.some((step) => step.status === "running"))
  ) {
    return "agent";
  }
  if (row.lane === "Needs you") return "you";
  return "review";
}

function stepToDwellBucket(step: FactoryRunStep): FactoryDwellBucket | undefined {
  if (step.status === "gate") return "you";
  switch (step.kind) {
    case "triaged":
    case "spec_skipped":
    case "spec_drafted":
    case "builder_started":
    case "builder_opened_pr":
    case "steward_push":
      return "agent";
    case "verifier_started":
    case "enqueued":
    case "client_merge_queued":
    case "post_merge":
      return "ci";
    case "verifier_passed":
    case "review_started":
    case "review_round":
    case "review_settled":
    case "seats_evaluated":
      return "review";
    case "verifier_failed":
    case "cap_hit":
    case "reverted":
    case "paused":
    case "taken_over":
    case "client_merge_cancelled":
      return "you";
    case "snoozed":
      return "blocked";
    case "merged":
    case "client_merged":
    case "closed_pr":
      return undefined;
    case "attached_pr":
    case "spec_approved":
    case "resumed":
    case "observe_would":
      if (step.stage === "verify") return "ci";
      if (step.stage === "review") return "review";
      if (step.stage === "land") return "you";
      return "agent";
  }
}

/**
 * Updates an in-memory map of observed dwell transitions per row whenever a new
 * board projection arrives. Zero SQLite writes; bounded per row; O(P) single pass.
 */
export function recordObservedDwellTransitions(
  history: Map<string, FactoryDwellTransition[]>,
  rows: readonly FactoryRow[],
  observedAtMs: number,
): void {
  if (!Number.isFinite(observedAtMs)) return;
  const activeKeys = new Set<string>();
  for (const row of rows) {
    activeKeys.add(row.key);
    const group = classifyTimelineGroup(row);
    const bucket = currentRowDwellBucket(row, group);
    const existing = history.get(row.key);
    if (!existing) {
      // Seed the initial observation from the row's earliest known state
      // timestamp (when earlier than `observedAtMs`) so a freshly mounted
      // timeline reflects observed dwell duration instead of collapsing to 0m.
      const candidateStart =
        row.localItem?.run?.running?.startedAt
        ?? row.localItem?.lastActivityAt
        ?? row.run?.steps[0]?.startedAt
        ?? row.run?.createdAt
        ?? row.pr?.activity?.updatedAt
        ?? row.branch?.authority.observedAt;
      const initialAtMs =
        candidateStart !== undefined && Number.isFinite(candidateStart) && candidateStart < observedAtMs
          ? candidateStart
          : observedAtMs;
      history.set(row.key, [{ atMs: initialAtMs, bucket }]);
      continue;
    }
    const last = existing[existing.length - 1];
    if (last && last.bucket === bucket) continue;
    existing.push({ atMs: observedAtMs, bucket });
    if (existing.length > MAX_TRANSITIONS_PER_ROW) {
      existing.splice(0, existing.length - MAX_TRANSITIONS_PER_ROW);
    }
  }
  // Evict departed rows so in-memory dwell history stays bounded by active board rows.
  for (const key of history.keys()) {
    if (!activeKeys.has(key)) {
      history.delete(key);
    }
  }
}

export function createCiDurationTracker(): FactoryTimelineCiTracker {
  return {
    startedAtByKey: new Map(),
    headOidByKey: new Map(),
    durationsByJob: new Map(),
  };
}

/**
 * Tracks observed check start/completion durations in memory across board
 * refreshes without touching SQLite. Linear in `rows + receipts`.
 */
export function recordObservedCiDurations(
  tracker: FactoryTimelineCiTracker,
  rows: readonly FactoryRow[],
  observedAtMs: number,
): void {
  if (!Number.isFinite(observedAtMs)) return;
  if (!tracker.headOidByKey) {
    tracker.headOidByKey = new Map();
  }
  const activePendingKeys = new Set<string>();
  const activeStepKeys = new Set<string>();
  for (const row of rows) {
    const receipts = row.evidence?.receipts;
    if (receipts && receipts.length > 0) {
      for (const receipt of receipts) {
        if (receipt.kind !== "test" && receipt.kind !== "integration") continue;
        const trackKey = `${row.key}\0${receipt.name}`;
        const headOid = receipt.headOid ?? row.pr?.revision?.headOid ?? row.run?.headOid;
        if (receipt.status === "pending") {
          activePendingKeys.add(trackKey);
          const prevStart = tracker.startedAtByKey.get(trackKey);
          const prevHead = tracker.headOidByKey.get(trackKey);
          const headChanged = headOid !== undefined && prevHead !== undefined && prevHead !== headOid;
          if (prevStart === undefined || headChanged) {
            const candidateStart = headChanged
              ? (row.pr?.activity?.updatedAt !== undefined && row.pr.activity.updatedAt > (prevStart ?? -Infinity)
                  ? row.pr.activity.updatedAt
                  : observedAtMs)
              : (row.run?.verification?.verifiedAt ?? row.pr?.activity?.updatedAt);
            const startedAt = candidateStart !== undefined && Number.isFinite(candidateStart) && candidateStart < observedAtMs
              ? candidateStart
              : observedAtMs;
            tracker.startedAtByKey.set(trackKey, startedAt);
            tracker.headOidByKey.set(trackKey, headOid);
          } else if (prevHead === undefined && headOid !== undefined) {
            tracker.headOidByKey.set(trackKey, headOid);
          }
        } else {
          const startedAt = tracker.startedAtByKey.get(trackKey);
          const prevHead = tracker.headOidByKey.get(trackKey);
          tracker.startedAtByKey.delete(trackKey);
          tracker.headOidByKey.delete(trackKey);
          const sameHead = headOid === undefined || prevHead === undefined || prevHead === headOid;
          if ((receipt.status === "current" || receipt.status === "failed") && startedAt !== undefined && sameHead) {
            const elapsed = observedAtMs - startedAt;
            if (elapsed > 0) {
              pushCiSample(tracker.durationsByJob, receipt.name, elapsed);
            }
          }
        }
      }
    }
    // Also harvest completed verifier step durations from attached runs (in memory).
    const steps = row.run?.steps;
    if (steps && steps.length > 0) {
      for (const step of steps) {
        if (step.kind === "verifier_started" && step.completedAt !== undefined && step.completedAt > step.startedAt) {
          const jobName = step.title || "CI verification";
          const stepKey = `step:${row.key}\0${step.id}`;
          activeStepKeys.add(stepKey);
          if (!tracker.startedAtByKey.has(stepKey)) {
            tracker.startedAtByKey.set(stepKey, step.startedAt);
            pushCiSample(tracker.durationsByJob, jobName, step.completedAt - step.startedAt);
          }
        }
      }
    }
  }
  // Drop tracked pending and completed-step keys that are no longer on the active board.
  for (const key of tracker.startedAtByKey.keys()) {
    const stillActive = key.startsWith("step:")
      ? activeStepKeys.has(key)
      : activePendingKeys.has(key);
    if (!stillActive) {
      tracker.startedAtByKey.delete(key);
      tracker.headOidByKey.delete(key);
    }
  }
}

function pushCiSample(map: Map<string, number[]>, jobName: string, durationMs: number): void {
  const existing = map.get(jobName);
  if (!existing && map.size >= MAX_TRACKED_CI_JOBS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  const list = existing ?? [];
  list.push(durationMs);
  if (list.length > MAX_CI_SAMPLES_PER_JOB) {
    list.splice(0, list.length - MAX_CI_SAMPLES_PER_JOB);
  }
  map.set(jobName, list);
}

function buildRowTransitions(
  row: FactoryRow,
  group: FactoryTimelineGroupKey,
  observedHistory: readonly FactoryDwellTransition[] | undefined,
  anchorNowMs: number,
  windowStartMs: number,
): { transitions: FactoryDwellTransition[]; endMs: number } {
  const transitions: FactoryDwellTransition[] = [];
  const run = row.run;
  const currentBucket = currentRowDwellBucket(row, group);
  const isMerged = row.pr?.lifecycle === "merged" || run?.prLifecycle === "merged";
  const mergedStep = run?.steps.find((step) => step.kind === "merged" || step.kind === "client_merged");
  const endMs = isMerged
    ? (run?.postMerge?.mergedAt ?? mergedStep?.startedAt ?? row.pr?.activity?.updatedAt ?? anchorNowMs)
    : anchorNowMs;

  if (run && run.steps.length > 0) {
    for (const step of run.steps) {
      const bucket = stepToDwellBucket(step);
      if (!bucket) continue;
      transitions.push({ atMs: step.startedAt, bucket });
    }
  }

  if (observedHistory && observedHistory.length > 0) {
    // When the run already supplies historical step transitions, only append
    // observed transitions that are strictly newer than the latest step.
    const latestStepAtMs = transitions.length > 0
      ? transitions.reduce((max, item) => Math.max(max, item.atMs), Number.NEGATIVE_INFINITY)
      : Number.NEGATIVE_INFINITY;
    for (const entry of observedHistory) {
      if (transitions.length === 0 || entry.atMs > latestStepAtMs) {
        transitions.push(entry);
      }
    }
  }

  const earliestAtMs = transitions.length > 0
    ? transitions.reduce((min, item) => Math.min(min, item.atMs), Number.POSITIVE_INFINITY)
    : Number.POSITIVE_INFINITY;

  if (transitions.length === 0 || earliestAtMs >= endMs) {
    const startCandidate =
      row.localItem?.run?.running?.startedAt
      ?? row.localItem?.lastActivityAt
      ?? run?.createdAt
      ?? row.pr?.activity?.updatedAt
      ?? row.branch?.authority.observedAt
      ?? Math.max(windowStartMs, endMs - 15 * MINUTE_MS);
    const startMs = Math.min(startCandidate, endMs - MINUTE_MS);
    transitions.push({ atMs: startMs, bucket: currentBucket });
  } else if (!isMerged) {
    // Ensure the latest live bucket is reflected from the latest known transition
    // or updatedAt without overwriting an existing same-bucket interval start.
    const latest = transitions.reduce((best, item) => (item.atMs >= best.atMs ? item : best), transitions[0]!);
    if (latest.bucket !== currentBucket) {
      const switchAt = Math.min(
        endMs - MINUTE_MS,
        Math.max(latest.atMs + 1, row.pr?.activity?.updatedAt ?? run?.updatedAt ?? anchorNowMs - MINUTE_MS),
      );
      transitions.push({ atMs: Math.max(latest.atMs, switchAt), bucket: currentBucket });
    }
  }

  return { transitions, endMs };
}

function segmentBarLabel(
  row: FactoryRow,
  group: FactoryTimelineGroupKey,
  lastSegment: FactoryDwellSegment,
): string | undefined {
  const durationMs = lastSegment.endMs - lastSegment.startMs;
  if (durationMs < 2 * HOUR_MS) return undefined;
  const dur = formatDwellDurationMs(durationMs);
  if (group === "ready" && lastSegment.bucket === "you") {
    return `Ready, not queued ${dur} so far`;
  }
  if (lastSegment.bucket === "blocked") {
    return row.reason ? `Blocked · ${dur}` : `Blocked ${dur}`;
  }
  if (group === "failing" && lastSegment.bucket === "you") {
    return `Needs you · ${dur}`;
  }
  if (group === "review" && lastSegment.bucket === "review") {
    return `Owner review ${dur}`;
  }
  return undefined;
}

function buildRowCiBars(
  row: FactoryRow,
  anchorNowMs: number,
  windowStartMs: number,
  ciDurationsByJob: ReadonlyMap<string, readonly number[]> | Readonly<Record<string, readonly number[]>> | undefined,
  ciTracker: FactoryTimelineCiTracker | undefined,
  medianCache: Map<string, CiMedianStats | null>,
): { ciBars: FactoryTimelineCiBar[]; runningCount: number; activeEstimate?: FactoryCiJobEstimate } {
  if (row.localItem) {
    return { ciBars: [], runningCount: 0 };
  }
  const lookupMedianStats = (name: string): CiMedianStats | null => {
    const cached = medianCache.get(name);
    if (cached !== undefined) return cached;
    let samples: readonly number[] | undefined;
    if (!ciDurationsByJob) {
      samples = ciTracker?.durationsByJob.get(name);
    } else if (ciDurationsByJob instanceof Map) {
      samples = ciDurationsByJob.get(name) ?? ciTracker?.durationsByJob.get(name);
    } else {
      samples = (ciDurationsByJob as Readonly<Record<string, readonly number[]>>)[name]
        ?? ciTracker?.durationsByJob.get(name);
    }
    const stats = resolveCiMedianStats(samples);
    medianCache.set(name, stats);
    return stats;
  };

  const bars: FactoryTimelineCiBar[] = [];
  let runningCount = 0;
  let activeEstimate: FactoryCiJobEstimate | undefined;

  const checkReceipts = (row.evidence?.receipts ?? []).filter(
    (receipt): receipt is FactoryReceiptProjection => receipt.kind === "test" || receipt.kind === "integration",
  );

  const fallbackStartMs = Math.max(
    windowStartMs,
    row.run?.verification?.verifiedAt
      ?? row.pr?.activity?.updatedAt
      ?? anchorNowMs - 12 * MINUTE_MS,
  );

  if (checkReceipts.length > 0) {
    for (const receipt of checkReceipts) {
      const state: "run" | "pass" | "fail" | undefined =
        receipt.status === "pending"
          ? "run"
          : receipt.status === "failed" || receipt.status === "conflict"
            ? "fail"
            : receipt.status === "current"
              ? "pass"
              : undefined;
      if (!state) continue;
      if (state === "run") runningCount += 1;
      const trackKey = `${row.key}\0${receipt.name}`;
      const startedAtMs = Math.max(
        windowStartMs,
        Math.min(anchorNowMs - MINUTE_MS, ciTracker?.startedAtByKey.get(trackKey) ?? fallbackStartMs),
      );
      const endMs = state === "run" ? anchorNowMs : Math.min(anchorNowMs, startedAtMs + 8 * MINUTE_MS);
      const elapsedMs = Math.max(MINUTE_MS, endMs - startedAtMs);
      const estimate = state === "run"
        ? buildCiEstimateFromStats(receipt.name, elapsedMs, lookupMedianStats(receipt.name))
        : undefined;
      if (estimate && (!activeEstimate || estimate.etaMs > activeEstimate.etaMs)) {
        activeEstimate = estimate;
      }
      bars.push({
        name: receipt.name,
        state,
        startHours: (startedAtMs - anchorNowMs) / HOUR_MS,
        durationHours: elapsedMs / HOUR_MS,
        elapsedMs,
        ...(estimate ? { estimate } : {}),
      });
    }
  } else {
    const ciState = row.evidence?.ci ?? row.pr?.activity?.checks;
    if (ciState === "pending" || ciState === "failed" || ciState === "conflict") {
      const state: "run" | "fail" = ciState === "pending" ? "run" : "fail";
      if (state === "run") runningCount = 1;
      const jobName = "CI checks";
      const startedAtMs = Math.max(
        windowStartMs,
        Math.min(anchorNowMs - MINUTE_MS, fallbackStartMs),
      );
      const elapsedMs = Math.max(MINUTE_MS, anchorNowMs - startedAtMs);
      const estimate = state === "run"
        ? buildCiEstimateFromStats(jobName, elapsedMs, lookupMedianStats(jobName))
        : undefined;
      if (estimate) activeEstimate = estimate;
      bars.push({
        name: jobName,
        state,
        startHours: (startedAtMs - anchorNowMs) / HOUR_MS,
        durationHours: elapsedMs / HOUR_MS,
        elapsedMs,
        ...(estimate ? { estimate } : {}),
      });
    }
  }

  return { ciBars: bars, runningCount, activeEstimate };
}

function stepToTaskRole(step: FactoryRunStep): "impl" | "review" | "fix" | undefined {
  switch (step.kind) {
    case "builder_started":
    case "builder_opened_pr":
    case "spec_drafted":
      return "impl";
    case "review_started":
    case "review_round":
    case "review_settled":
      return "review";
    case "steward_push":
    case "verifier_failed":
      return "fix";
    default:
      return undefined;
  }
}

function buildRowTasks(
  row: FactoryRow,
  anchorNowMs: number,
  windowStartMs: number,
  ownerHostLabel: string,
  threadsByRef: ReadonlyMap<string, { hostLabel: string; running: boolean }>,
): FactoryTimelineTaskMark[] {
  const tasks: FactoryTimelineTaskMark[] = [];
  if (row.localItem?.agentRunning) {
    const startMs = Math.max(
      windowStartMs,
      Math.min(anchorNowMs - MINUTE_MS, row.localItem.run?.running?.startedAt ?? row.localItem.lastActivityAt ?? anchorNowMs - 10 * MINUTE_MS),
    );
    const role: "impl" | "review" | "fix" = row.localItem.disposition.nextStep?.step.kind === "review" ? "review" : "impl";
    tasks.push({
      role,
      startHours: (startMs - anchorNowMs) / HOUR_MS,
      durationHours: Math.max(MINUTE_MS, anchorNowMs - startMs) / HOUR_MS,
      live: true,
      hostLabel: ownerHostLabel,
      threadRef: row.localItem.threadRef,
    });
    return tasks;
  }
  const run = row.run;
  if (run && run.steps.length > 0) {
    for (let i = 0; i < run.steps.length; i += 1) {
      const step = run.steps[i]!;
      const role = stepToTaskRole(step);
      if (!role) continue;
      const nextStep = run.steps[i + 1];
      const rawEnd = step.completedAt
        ?? (step.status === "running" ? anchorNowMs : nextStep?.startedAt ?? step.startedAt + 20 * MINUTE_MS);
      const startMs = Math.max(windowStartMs, step.startedAt);
      const endMs = Math.min(anchorNowMs, Math.max(startMs + MINUTE_MS, rawEnd));
      if (endMs <= windowStartMs) continue;
      const threadInfo = step.threadRef ? threadsByRef.get(step.threadRef) : undefined;
      const live = step.status === "running" || Boolean(threadInfo?.running);
      tasks.push({
        role,
        startHours: (startMs - anchorNowMs) / HOUR_MS,
        durationHours: (endMs - startMs) / HOUR_MS,
        live,
        hostLabel: threadInfo?.hostLabel ?? ownerHostLabel,
        ...(step.threadRef ? { threadRef: step.threadRef } : {}),
      });
    }
  } else if (row.pr?.localState?.agentRunning || run?.status === "active") {
    const startMs = Math.max(
      windowStartMs,
      Math.min(anchorNowMs - MINUTE_MS, row.pr?.activity?.updatedAt ?? anchorNowMs - 15 * MINUTE_MS),
    );
    const role: "impl" | "review" | "fix" =
      row.pr?.localState?.managedReview === "running" || run?.activeRole === "Reviewer"
        ? "review"
        : run?.activeRole === "Steward"
          ? "fix"
          : "impl";
    tasks.push({
      role,
      startHours: (startMs - anchorNowMs) / HOUR_MS,
      durationHours: Math.max(MINUTE_MS, anchorNowMs - startMs) / HOUR_MS,
      live: true,
      hostLabel: ownerHostLabel,
    });
  }
  return tasks;
}

function buildRowEventMarks(
  row: FactoryRow,
  anchorNowMs: number,
  windowStartMs: number,
): FactoryTimelineEventMark[] {
  const marks: FactoryTimelineEventMark[] = [];
  const pushMark = (kind: FactoryTimelineEventMark["kind"], atMs: number, label: string) => {
    if (!Number.isFinite(atMs) || atMs < windowStartMs || atMs > anchorNowMs) return;
    marks.push({
      kind,
      atHours: (atMs - anchorNowMs) / HOUR_MS,
      label,
    });
  };
  const run = row.run;
  if (run) {
    for (const step of run.steps) {
      if (step.kind === "enqueued" || step.kind === "client_merge_queued") {
        pushMark("queue", step.startedAt, `Entered merge queue ${formatClockLabel(step.startedAt)}`);
      } else if (step.kind === "merged" || step.kind === "client_merged") {
        pushMark("merge", step.startedAt, `Merged ${formatClockLabel(step.startedAt)}`);
      } else if (step.kind === "post_merge") {
        pushMark(
          step.status === "running" ? "deploy-run" : "deploy-ok",
          step.startedAt,
          step.status === "running"
            ? `Post-merge build running`
            : `Post-merge checks completed ${formatClockLabel(step.completedAt ?? step.startedAt)}`,
        );
      }
    }
    if (run.postMerge?.mergedAt && !marks.some((mark) => mark.kind === "merge")) {
      pushMark("merge", run.postMerge.mergedAt, `Merged ${formatClockLabel(run.postMerge.mergedAt)}`);
    }
    if (run.postMerge?.requesterNotifiedAt && !marks.some((mark) => mark.kind === "deploy-ok" || mark.kind === "deploy-run")) {
      pushMark("deploy-ok", run.postMerge.requesterNotifiedAt, `Deployed ${formatClockLabel(run.postMerge.requesterNotifiedAt)}`);
    }
  }
  if (
    !marks.some((mark) => mark.kind === "queue")
    && (row.pr?.localState?.mergeQueueState === "queued"
      || row.pr?.localState?.mergeQueueState === "group_checks_running"
      || row.pr?.localState?.mergeQueueState === "merging")
  ) {
    const atMs = row.pr.activity?.updatedAt ?? anchorNowMs;
    pushMark("queue", Math.min(anchorNowMs, atMs), `In merge queue`);
  }
  return marks;
}

function buildRowStatusDisplay(
  row: FactoryRow,
  group: FactoryTimelineGroupKey,
  lastSegment: FactoryDwellSegment | undefined,
  activeEstimate: FactoryCiJobEstimate | undefined,
  ciBars: readonly FactoryTimelineCiBar[],
  anchorNowMs: number,
): { label: string; tone: FactoryCardTone } {
  const durMs = lastSegment ? Math.max(0, lastSegment.endMs - lastSegment.startMs) : 0;
  const dur = formatDwellDurationMs(durMs);
  if (group === "ready") {
    return {
      label: isRowMergeQueued(row) ? "in merge queue" : `ready for ${dur}`,
      tone: "success",
    };
  }
  if (group === "checks") {
    const runningBar = ciBars.find((bar) => bar.state === "run");
    const runDur = runningBar ? formatDwellDurationMs(runningBar.elapsedMs) : dur;
    return {
      label: `running ${runDur}`,
      tone: "info",
    };
  }
  if (group === "failing") {
    const card = factoryCardStatus(row);
    return { label: card.label, tone: "danger" };
  }
  if (group === "review") {
    if (row.pr?.localState?.managedReview === "running" || row.run?.activeRole === "Reviewer") {
      const round = row.run?.review.round;
      return {
        label: round ? `agent review · round ${round}` : "agent review running",
        tone: "warning",
      };
    }
    if (row.pr?.localState?.agentRunning || row.run?.status === "active") {
      const role = row.run?.activeRole?.toLowerCase() ?? "agent";
      return {
        label: `${role} working ${dur}`,
        tone: "neutral",
      };
    }
    return {
      label: `owner review ${dur}`,
      tone: "warning",
    };
  }
  if (group === "local") {
    const local = row.localItem;
    if (!local) return { label: `local ${dur}`, tone: "neutral" };
    if (local.disposition.pillKind === "blocked") {
      return { label: local.disposition.pill, tone: "danger" };
    }
    const failure = local.plan.find(entry => entry.currentFailure);
    if (failure) return { label: failure.step.label + " failed", tone: "danger" };
    const running = local.run?.running;
    if (local.workflowId === "pr-late" && running && !running.uxHold && !running.quotaHold
      && !local.agentRunning && local.review.status !== "running"
      && Date.now() - Math.max(running.startedAt, local.lastActivityAt) >= 10 * MINUTE_MS) {
      return { label: "Check " + (local.plan.find(entry => entry.step.id === running.stepId)?.step.label ?? "step"), tone: "warning" };
    }
    if (local.agentRunning) {
      const stepLabel = local.disposition.nextStep?.step.label ?? "running";
      return { label: `${stepLabel} · running`, tone: "info" };
    }
    if (local.disposition.lane === "needs_you") {
      return { label: local.disposition.pill, tone: "warning" };
    }
    return {
      label: `${local.disposition.nextStep?.step.label ?? "local"} · ${dur}`,
      tone: "neutral",
    };
  }
  if (group === "agent") {
    return {
      label: `building ${dur}`,
      tone: "neutral",
    };
  }
  if (group === "draft") {
    return {
      label: row.pr?.localState?.snoozed ? `snoozed · ${dur}` : `draft · ${dur}`,
      tone: "neutral",
    };
  }
  const mergedAt = row.run?.postMerge?.mergedAt ?? row.pr?.activity?.updatedAt;
  const ago = mergedAt ? formatElapsedDuration(mergedAt, anchorNowMs) : dur;
  void activeEstimate;
  return {
    label: `merged ${ago} ago`,
    tone: "neutral",
  };
}

function buildGroupAside(groupKey: FactoryTimelineGroupKey, rows: readonly FactoryTimelineRow[]): string {
  if (rows.length === 0) return "";
  switch (groupKey) {
    case "ready": {
      let longestMs = 0;
      let queuedCount = 0;
      for (const item of rows) {
        if (isRowMergeQueued(item.row)) {
          queuedCount += 1;
          continue;
        }
        const last = item.segments[item.segments.length - 1];
        if (last) longestMs = Math.max(longestMs, last.endMs - last.startMs);
      }
      if (longestMs > 0) return `longest ready ${formatDwellDurationMs(longestMs)}`;
      return queuedCount > 0 ? `${queuedCount} in merge queue` : "";
    }
    case "checks": {
      let soonestMs: number | undefined;
      for (const item of rows) {
        if (item.activeEstimate && (soonestMs === undefined || item.activeEstimate.etaMs < soonestMs)) {
          soonestMs = item.activeEstimate.etaMs;
        }
      }
      if (soonestMs !== undefined) {
        const mins = Math.max(1, Math.round(soonestMs / MINUTE_MS));
        return `next done in ~${mins >= 60 ? formatDwellDurationMs(soonestMs) : `${mins}m`} (est.)`;
      }
      return `${rows.length} running`;
    }
    case "failing": {
      const budgetCount = rows.filter((item) => item.row.run?.blockerKind === "round_cap" || item.row.run?.blockerKind === "spend_cap").length;
      if (budgetCount > 0) return `${budgetCount} at budget`;
      return `${rows.length} needs attention`;
    }
    case "review": {
      let longestMs = 0;
      for (const item of rows) {
        const last = item.segments[item.segments.length - 1];
        if (last && last.bucket === "review") {
          longestMs = Math.max(longestMs, last.endMs - last.startMs);
        }
      }
      return longestMs > 0 ? `owner review ${formatDwellDurationMs(longestMs)}` : "";
    }
    case "agent":
      return `${rows.length} building`;
    case "local":
      return "no PR · no CI";
    case "draft":
      return `${rows.length} ${rows.length === 1 ? "draft" : "drafts"}`;
    case "shipped": {
      const deploying = rows.filter((item) => item.marks.some((mark) => mark.kind === "deploy-run")).length;
      return deploying > 0 ? `${rows.length} merged · ${deploying} deploying` : `${rows.length} merged`;
    }
  }
}

function resolveActiveRunThreadRef(row: FactoryRow): string | undefined {
  const run = row.run;
  if (!run) return undefined;
  const roleThreadMap: Record<string, string | undefined> = {
    Steward: run.threads.steward,
    Reviewer: run.threads.reviewer,
    Verifier: run.threads.verifier,
    Builder: run.threads.builder,
    Spec: run.threads.spec,
  };
  if (run.activeRole && roleThreadMap[run.activeRole]) {
    return roleThreadMap[run.activeRole];
  }
  const runningStepRef = run.steps.find((step) => step.status === "running" && step.threadRef)?.threadRef;
  if (runningStepRef) return runningStepRef;
  return row.linkedThread?.threadRef;
}

/**
 * Collects currently active local and Federation peer agent threads strictly
 * from the threads already present in Factory's board rows (zero new per-peer RPCs).
 */
export function collectActiveAgents(
  rows: readonly FactoryRow[],
  anchorNowMs: number,
  localMachineLabel?: string,
  precomputedThreadsByKey?: ReadonlyMap<string, ReturnType<typeof resolveDrawerThreads>["threads"]>,
): FactoryTimelineActiveAgent[] {
  const byRef = new Map<string, FactoryTimelineActiveAgent>();

  for (const row of rows) {
    if (row.localItem) {
      const local = row.localItem;
      if (!local.agentRunning) continue;
      const peerStatus = local.peer?.status as FederationConnectionState | undefined;
      if (local.peer && peerStatus && peerStatus !== "connected") continue;
      if (byRef.has(local.threadRef)) continue;
      const remote = Boolean(local.peer);
      const instanceLabel = remote ? local.peer?.instanceLabel : localMachineLabel;
      const activeStartMs = local.run?.running?.startedAt ?? local.lastActivityAt;
      const harnessLabel = local.harnessLabel ?? formatFactoryBackendName(local.backend);
      byRef.set(local.threadRef, {
        key: local.threadRef,
        threadRef: local.threadRef,
        title: local.title,
        role: local.disposition.nextStep?.step.label ?? "Local",
        ...(local.peer?.instanceId ? { instanceId: local.peer.instanceId } : {}),
        ...(instanceLabel ? { instanceLabel } : {}),
        ...(peerStatus ? { peerStatus } : {}),
        remote,
        ...(harnessLabel ? { harnessLabel } : {}),
        rowKey: row.key,
        elapsedLabel: formatElapsedDuration(activeStartMs, anchorNowMs),
        ...(activeStartMs !== undefined ? { startedAtMs: activeStartMs } : {}),
      });
      continue;
    }
    const prNumber = row.pr?.number ?? row.run?.prNumber;
    const prUrl = row.pr?.url ?? row.run?.prUrl;
    const threads = precomputedThreadsByKey?.get(row.key) ?? resolveDrawerThreads(row, anchorNowMs).threads;
    const activeStartMs = row.run?.steps.find((step) => step.status === "running")?.startedAt
      ?? row.run?.updatedAt
      ?? row.pr?.activity?.updatedAt;

    let rowContributed = false;
    for (const thread of threads) {
      if (!thread.running || thread.offline) continue;
      rowContributed = true;
      if (byRef.has(thread.threadRef)) continue;
      const remote = Boolean(thread.instanceId);
      const instanceLabel = remote
        ? thread.instanceLabel
        : (thread.instanceLabel ?? localMachineLabel);
      const role = thread.role !== "Owner" && thread.role !== "Linked"
        ? thread.role
        : (row.run?.activeRole ?? "Agent");
      byRef.set(thread.threadRef, {
        key: thread.threadRef,
        threadRef: thread.threadRef,
        title: thread.displayTitle,
        role,
        ...(thread.instanceId ? { instanceId: thread.instanceId } : {}),
        ...(instanceLabel ? { instanceLabel } : {}),
        ...(thread.peerStatus ? { peerStatus: thread.peerStatus } : {}),
        remote,
        ...(thread.harnessLabel ? { harnessLabel: thread.harnessLabel } : {}),
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(prNumber !== undefined && prUrl ? { prUrl } : {}),
        rowKey: row.key,
        elapsedLabel: formatElapsedDuration(activeStartMs, anchorNowMs),
        ...(activeStartMs !== undefined ? { startedAtMs: activeStartMs } : {}),
      });
    }

    // Include an active run with no explicit running thread summary yet (e.g. a
    // pre-flight / issue run without a PR yet), only when this row has no
    // running thread already, the run has an active role or running step, and
    // the exact matching thread is not offline.
    const hasActiveRunWork = Boolean(
      row.run?.status === "active"
      && (row.run.activeRole || row.run.steps.some((step) => step.status === "running")),
    );
    if (!rowContributed && hasActiveRunWork && row.run) {
      const ref = resolveActiveRunThreadRef(row);
      if (ref && !byRef.has(ref)) {
        const exactThread = threads.find((candidate) => candidate.threadRef === ref);
        if (exactThread?.offline) continue;
        const parsed = parseThreadUrl(ref);
        const remote = Boolean(parsed?.instanceId);
        const hostThread = exactThread
          ?? (parsed?.instanceId !== undefined
            ? threads.find((candidate) => candidate.instanceId === parsed.instanceId)
            : undefined);
        const instanceLabel = remote
          ? hostThread?.instanceLabel
          : (hostThread?.instanceLabel ?? localMachineLabel);
        const title = formatFactoryThreadTitle({
          title: row.linkedThread?.title ?? row.title ?? exactThread?.displayTitle,
          threadRef: ref,
          prNumber,
          contextLabel: row.run.referenceLabel,
        });
        const harnessLabel = exactThread?.harnessLabel ?? formatFactoryBackendName(parsed?.backend);
        byRef.set(ref, {
          key: ref,
          threadRef: ref,
          title,
          role: row.run.activeRole ?? "Agent",
          ...(parsed?.instanceId ? { instanceId: parsed.instanceId } : {}),
          ...(instanceLabel ? { instanceLabel } : {}),
          ...(hostThread?.peerStatus ? { peerStatus: hostThread.peerStatus } : {}),
          remote,
          ...(harnessLabel ? { harnessLabel } : {}),
          ...(prNumber !== undefined ? { prNumber } : {}),
          ...(prNumber !== undefined && prUrl ? { prUrl } : {}),
          rowKey: row.key,
          elapsedLabel: formatElapsedDuration(activeStartMs, anchorNowMs),
          ...(activeStartMs !== undefined ? { startedAtMs: activeStartMs } : {}),
        });
      }
    }
  }

  return [...byRef.values()];
}

/**
 * Generates whole-hour ticks across `[-spanHours, 0]` relative to `anchorNowMs`.
 */
export function buildTimelineTicks(anchorNowMs: number, spanHours: number): FactoryTimelineTick[] {
  const ticks: FactoryTimelineTick[] = [];
  const anchorDate = new Date(anchorNowMs);
  const fractionalHours =
    (anchorDate.getMinutes() * 60 + anchorDate.getSeconds() + anchorDate.getMilliseconds() / 1_000) / 3_600;
  for (let k = 0; k <= spanHours; k += 1) {
    const hourOffset = -fractionalHours - k;
    if (hourOffset < -spanHours) break;
    const tickDate = new Date(anchorNowMs + hourOffset * HOUR_MS);
    const clock = tickDate.getHours();
    const isDay = clock === 0;
    const label = isDay
      ? WEEKDAYS[tickDate.getDay()]!
      : `${String(clock).padStart(2, "0")}:00`;
    ticks.push({
      hourOffset,
      label,
      minor: clock % 3 !== 0,
      day: isDay,
    });
  }
  return ticks;
}

function buildDwellCallouts(
  groups: readonly FactoryTimelineGroup[],
  allRows: readonly FactoryTimelineRow[],
): FactoryTimelineCallout[] {
  const callouts: FactoryTimelineCallout[] = [];
  const usedKeys = new Set<string>();

  const readyGroup = groups.find((group) => group.key === "ready");
  if (readyGroup && readyGroup.rows.length > 0) {
    let bestRow: FactoryTimelineRow | undefined;
    let bestMs = 0;
    for (const item of readyGroup.rows) {
      if (isRowMergeQueued(item.row)) continue;
      const last = item.segments[item.segments.length - 1];
      const durMs = last ? last.endMs - last.startMs : 0;
      if (durMs > bestMs) {
        bestMs = durMs;
        bestRow = item;
      }
    }
    if (bestRow && bestMs > 0) {
      usedKeys.add(bestRow.row.key);
      callouts.push({
        key: `ready:${bestRow.row.key}`,
        tone: "success",
        icon: "check",
        text: `Ready, not queued · longest ready ${formatDwellDurationMs(bestMs)}`,
        rowKey: bestRow.row.key,
      });
    }
  }

  // Longest blocked non-draft PR
  let blockedRow: FactoryTimelineRow | undefined;
  let blockedMs = 0;
  for (const item of allRows) {
    if (item.group === "draft") continue;
    for (const seg of item.segments) {
      if (seg.bucket !== "blocked") continue;
      const durMs = seg.endMs - seg.startMs;
      if (durMs > blockedMs) {
        blockedMs = durMs;
        blockedRow = item;
      }
    }
  }
  if (blockedRow && blockedMs > 0) {
    const ref = blockedRow.row.pr ? `#${blockedRow.row.pr.number}` : blockedRow.row.title;
    const issueSuffix = blockedRow.issueKey ? ` (${blockedRow.issueKey})` : "";
    usedKeys.add(blockedRow.row.key);
    callouts.push({
      key: `blocked:${blockedRow.row.key}`,
      tone: "quiet",
      icon: "ban",
      text: `Blocked · ${ref}${issueSuffix} for ${formatDwellDurationMs(blockedMs)}`,
      rowKey: blockedRow.row.key,
    });
  }

  // Longest Needs you PR (preferring rows not already in Ready, not queued)
  let youRow: FactoryTimelineRow | undefined;
  let youMs = 0;
  for (const item of allRows) {
    if (item.group === "ready" || usedKeys.has(item.row.key)) continue;
    for (const seg of item.segments) {
      if (seg.bucket !== "you") continue;
      const durMs = seg.endMs - seg.startMs;
      if (durMs > youMs) {
        youMs = durMs;
        youRow = item;
      }
    }
  }
  if (youRow && youMs > 0) {
    const ref = youRow.row.pr ? `#${youRow.row.pr.number}` : youRow.row.title;
    callouts.push({
      key: `you:${youRow.row.key}`,
      tone: "accent",
      icon: "hourglass",
      text: `Needs you · ${ref} for ${formatDwellDurationMs(youMs)}`,
      rowKey: youRow.row.key,
    });
  }

  return callouts.slice(0, 3);
}

export interface ProjectFactoryTimelineInput {
  rows: readonly FactoryRow[];
  anchorNowMs: number;
  spanHours?: number;
  observedTransitionsByKey?: ReadonlyMap<string, readonly FactoryDwellTransition[]>;
  ciDurationsByJob?: ReadonlyMap<string, readonly number[]> | Readonly<Record<string, readonly number[]>>;
  ciTracker?: FactoryTimelineCiTracker;
  localMachineLabel?: string;
}

/**
 * Pure O(P) single-pass projection for the Factory Timeline view.
 * Computes active agents, per-PR dwell segments, bucket totals, CI job bars
 * with historical median ETAs (>=5 runs only), agent task marks, event markers,
 * and collapsible groups strictly in memory with zero SQLite commits.
 */
export function projectFactoryTimeline(input: ProjectFactoryTimelineInput): FactoryTimelineProjection {
  const spanHours = input.spanHours ?? FACTORY_TIMELINE_SPAN_HOURS;
  const anchorNowMs = Number.isFinite(input.anchorNowMs) ? input.anchorNowMs : Date.now();
  const windowStartMs = anchorNowMs - spanHours * HOUR_MS;

  const groupedBuckets = new Map<FactoryTimelineGroupKey, FactoryTimelineRow[]>();
  for (const group of FACTORY_TIMELINE_GROUPS) {
    groupedBuckets.set(group.key, []);
  }

  const allTimelineRows: FactoryTimelineRow[] = [];
  const rowsByKey = new Map<string, FactoryTimelineRow>();
  const allSegmentLists: FactoryDwellSegment[][] = [];
  const resolvedThreadsByKey = new Map<string, ReturnType<typeof resolveDrawerThreads>["threads"]>();
  const ciMedianCache = new Map<string, CiMedianStats | null>();

  for (const row of input.rows) {
    const group = classifyTimelineGroup(row);
    const { transitions, endMs } = buildRowTransitions(
      row,
      group,
      input.observedTransitionsByKey?.get(row.key),
      anchorNowMs,
      windowStartMs,
    );
    const segments = buildDwellSegments(transitions, {
      windowStartMs,
      windowEndMs: anchorNowMs,
      endMs,
    });
    if (segments.length > 0) {
      const lastIndex = segments.length - 1;
      const last = segments[lastIndex]!;
      const label = segmentBarLabel(row, group, last);
      if (label) {
        segments[lastIndex] = { ...last, label };
      }
    }
    allSegmentLists.push(segments);

    const { ownerThread, threads } = resolveDrawerThreads(row, anchorNowMs);
    resolvedThreadsByKey.set(row.key, threads);
    const threadsByRef = new Map<string, { hostLabel: string; running: boolean }>();
    for (const t of threads) {
      threadsByRef.set(t.threadRef, { hostLabel: t.hostLabel, running: t.running });
    }
    const ownerInstanceId = row.localItem?.peer?.instanceId ?? ownerThread?.instanceId;
    const ownerInstanceLabel = ownerInstanceId
      ? (row.localItem?.peer?.instanceLabel ?? ownerThread?.instanceLabel)
      : (ownerThread?.instanceLabel ?? input.localMachineLabel);
    const ownerHostLabel = formatFactoryHostLabel({
      instanceId: ownerInstanceId,
      instanceLabel: ownerInstanceLabel,
    });
    const ownerRole: FactoryRunRole | string =
      row.localItem
        ? (row.localItem.disposition.nextStep?.step.label ?? "Local")
        : row.run?.activeRole
          ?? (ownerThread?.role && ownerThread.role !== "Owner" && ownerThread.role !== "Linked"
            ? ownerThread.role
            : "Author");
    const rawOwnerHarness = row.localItem
      ? formatFactoryBackendName(row.localItem.backend)
      : ownerThread?.harnessLabel;
    const ownerHarness = rawOwnerHarness
      && !isRawFactoryIdentifier(rawOwnerHarness)
      ? rawOwnerHarness
      : undefined;

    const context = resolveFactoryDrawerContext(row);
    const { ciBars, runningCount, activeEstimate } = buildRowCiBars(
      row,
      anchorNowMs,
      windowStartMs,
      input.ciDurationsByJob,
      input.ciTracker,
      ciMedianCache,
    );
    const tasks = buildRowTasks(row, anchorNowMs, windowStartMs, ownerHostLabel, threadsByRef);
    const marks = buildRowEventMarks(row, anchorNowMs, windowStartMs);

    const lastSegment = segments[segments.length - 1];
    const status = buildRowStatusDisplay(row, group, lastSegment, activeEstimate, ciBars, anchorNowMs);

    let tailLabel: string | undefined;
    let tailTone: "success" | "info" | undefined;
    if (group === "ready") {
      if (!isRowMergeQueued(row)) {
        tailLabel = "Add to merge queue";
        tailTone = "success";
      }
    } else if (group === "checks") {
      if (activeEstimate) {
        const mins = Math.max(1, Math.round(activeEstimate.etaMs / MINUTE_MS));
        tailLabel = activeEstimate.etaMs > 0
          ? `done in ~${mins >= 60 ? formatDwellDurationMs(activeEstimate.etaMs) : `${mins}m`} (est.)`
          : "past median (est.)";
        tailTone = "info";
      } else if (ciBars.length > 0) {
        const runningBar = ciBars.find((bar) => bar.state === "run");
        if (runningBar) {
          tailLabel = `running ${formatDwellDurationMs(runningBar.elapsedMs)}`;
          tailTone = "info";
        }
      }
    }

    const timelineRow: FactoryTimelineRow = {
      row,
      group,
      statusLabel: status.label,
      statusTone: status.tone,
      ownerRole,
      ownerHost: {
        ...(ownerInstanceId ? { instanceId: ownerInstanceId } : {}),
        ...(ownerInstanceLabel ? { instanceLabel: ownerInstanceLabel } : {}),
        ...(ownerThread?.peerStatus ? { peerStatus: ownerThread.peerStatus } : {}),
        label: ownerHostLabel,
      },
      ...(ownerHarness ? { ownerHarness } : {}),
      ...(context.issueKey ? { issueKey: context.issueKey } : {}),
      runningChecksCount: runningCount,
      segments,
      ciBars,
      tasks,
      marks,
      ...(tailLabel ? { tailLabel, tailTone } : {}),
      ...(activeEstimate ? { activeEstimate } : {}),
    };

    groupedBuckets.get(group)!.push(timelineRow);
    allTimelineRows.push(timelineRow);
    rowsByKey.set(row.key, timelineRow);
  }

  const groups: FactoryTimelineGroup[] = [];
  for (const def of FACTORY_TIMELINE_GROUPS) {
    const groupRows = groupedBuckets.get(def.key) ?? [];
    if (groupRows.length === 0) continue;
    groups.push({
      key: def.key,
      label: def.label,
      defaultCollapsed: def.defaultCollapsed,
      rows: groupRows,
      aside: buildGroupAside(def.key, groupRows),
    });
  }

  const totals = sumDwellTotals(allSegmentLists);
  const callouts = buildDwellCallouts(groups, allTimelineRows);
  const agents = collectActiveAgents(input.rows, anchorNowMs, input.localMachineLabel, resolvedThreadsByKey);
  const peerAgentCount = agents.filter((agent) => agent.remote).length;
  const ticks = buildTimelineTicks(anchorNowMs, spanHours);

  const localCount = input.rows.filter((r) => Boolean(r.localItem)).length;
  const prCount = input.rows.length - localCount;

  return {
    anchorNowMs,
    spanHours,
    nowLabel: formatClockLabel(anchorNowMs),
    ticks,
    agents,
    peerAgentCount,
    totals,
    callouts,
    groups,
    rowsByKey,
    prCount,
    localCount,
  };
}
