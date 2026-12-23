import type { FederationConnectionState, FederationPeerRole } from "./contracts/federation";
import { parseThreadUrl } from "./contracts/thread-link";
import type { ResolvedFactoryAvailability } from "./factory-availability";

export const FACTORY_EXECUTION_TARGETS = [
  "any",
  "local",
  "peer",
  "outpost_contained",
] as const;

export type FactoryExecutionTarget = (typeof FACTORY_EXECUTION_TARGETS)[number];

export function isFactoryExecutionTarget(value: unknown): value is FactoryExecutionTarget {
  return typeof value === "string"
    && (FACTORY_EXECUTION_TARGETS as readonly string[]).includes(value);
}

/**
 * Isolation strictness rank for the one-way policy ratchet.
 * Repo `.pwragent/FACTORY.md` may only tighten toward `outpost_contained`,
 * never weaken a profile-local containment requirement.
 */
export const FACTORY_EXECUTION_TARGET_ISOLATION_RANK: Record<FactoryExecutionTarget, number> = {
  any: 0,
  local: 1,
  peer: 2,
  outpost_contained: 3,
};

export const FACTORY_WIP_STAGES = [
  "implement",
  "fix",
  "review",
  "preflight",
] as const;

export type FactoryDeliveryLoopWipStage = (typeof FACTORY_WIP_STAGES)[number];

export interface FactoryDeliveryLoopStageWipCaps {
  /** Max concurrent builder (`implement`) tasks for this project. */
  implement: number;
  /** Max concurrent fixer (`ci_fix`, `review_fix`, `merge_queue_fix`) tasks for this project. */
  fix: number;
  /** Max concurrent independent reviewer (`dispatch_review`) tasks for this project. */
  review: number;
  /** Max concurrent pre-flight / triage (`dispatch_preflight`, `dispatch_triage`) tasks for this project. */
  preflight: number;
  /**
   * Reserved capacity slots guaranteed for reviewers (`review`) out of
   * `maxTotalConcurrent` so builder/fixer bursts never starve PR readiness.
   */
  reservedReviewSlots: number;
  /** Optional total concurrent active tasks ceiling across all stages. */
  maxTotalConcurrent?: number;
}

export const DEFAULT_FACTORY_STAGE_WIP_CAPS: FactoryDeliveryLoopStageWipCaps = {
  implement: 2,
  fix: 2,
  review: 2,
  preflight: 2,
  reservedReviewSlots: 1,
  maxTotalConcurrent: 4,
};

export const MAX_FACTORY_STAGE_WIP_CAP = 50;

export interface FactoryPlacementPolicy {
  /** Execution target policy for this project. Defaults to `"any"`. */
  executionTarget?: FactoryExecutionTarget;
  /** Optional pinned Federation `instanceId` when targeting a specific peer or Outpost. */
  pinnedInstanceId?: string;
  /** Human-readable label for `pinnedInstanceId` (shown even when offline). */
  pinnedHostLabel?: string;
  /**
   * When true, PRs and issues authored by untrusted 3rd-party contributors
   * MUST run exclusively on an eligible Contained Outpost
   * (`outpost.kind === "outpost"` && `effectiveRole === "contained"`).
   * Fails closed (blocks/waits) whenever no eligible Contained Outpost has capacity.
   */
  requireOutpostForExternalPrs?: boolean;
}

export interface FactoryItemPlacementOverride {
  executionTarget: FactoryExecutionTarget;
  pinnedInstanceId?: string;
  pinnedHostLabel?: string;
  /**
   * Operator decision to stop waiting for the machine that owns this item's
   * thread. It applies only while that machine is still the owner, so a later
   * owner is protected again.
   */
  takeoverFromInstanceId?: string;
  /**
   * Places work despite battery, metered-network and upcoming-departure limits.
   * It never overrides an owner's own draining or unavailable setting.
   */
  ignoreSoftAvailability?: boolean;
  updatedAt?: number;
}

export const FACTORY_PLACEMENT_BLOCK_REASONS = [
  "refinery_not_authorized",
  "refinery_handoff_reconciling",
  "no_contained_outpost_available",
  "external_pr_requires_contained_outpost",
  "pinned_host_unavailable",
  "no_eligible_host_with_capacity",
  "owning_host_unavailable",
  "dispatch_unconfirmed",
  "hosts_not_accepting_work",
] as const;

export type FactoryPlacementBlockReason = (typeof FACTORY_PLACEMENT_BLOCK_REASONS)[number];

export function isFactoryPlacementBlockReason(value: unknown): value is FactoryPlacementBlockReason {
  return typeof value === "string"
    && (FACTORY_PLACEMENT_BLOCK_REASONS as readonly string[]).includes(value);
}

/**
 * Durable expiring execution lease held by a claimed Factory work item.
 * Extended in-memory on active-turn heartbeats (zero idle SQLite timer commits)
 * and persisted only at durable lifecycle boundaries (acquire, complete, reclaim).
 */
export interface FactoryExecutionLease {
  /** Monotonically increasing CAS generation (1, 2, 3...) for fencing stale reapers/completions. */
  generation: number;
  /** Executing host Federation instanceId (local or remote peer/Outpost). */
  hostInstanceId: string;
  /** Human-readable label of the executing host. */
  hostLabel?: string;
  /** Physical machine ID for CPU-checkout deduplication. */
  machineId?: string;
  /** Owner's project key (`directory:...`) on the executing host. */
  ownerProjectKey?: string;
  /** True when the executing host is a verified Contained Outpost. */
  isContainedOutpost?: boolean;
  /** Canonical thread reference (`pwragent://thread/<id>?backend=...&instanceId=...` or local ID). */
  threadRef: string;
  /** Worktree path on the executing host, when worktree-backed. */
  worktreePath?: string;
  /** Task role holding this lease. */
  role: "builder" | "fixer" | "reviewer" | "researcher";
  /** Task category holding this lease. */
  category: "implement" | "ci_fix" | "review_fix" | "merge_queue_fix" | "no_ci" | "reviewer_boot" | "preflight";
  /** Singleton Refinery fencing epoch under which this lease was admitted. */
  refineryEpoch: number;
  /** Epoch ms when this lease was acquired. */
  acquiredAt: number;
  /** Epoch ms of latest durable heartbeat or acquisition. */
  lastHeartbeatAt: number;
  /** Epoch ms after which the lease is considered expired (before grace window). */
  leaseExpiresAt: number;
  /** Optional physical-machine CPU checkout requestId associated with this lease. */
  cpuCheckoutRequestId?: string;
}

/**
 * The machine that has a thread, or undefined for this one. A lease follows the latest step,
 * which can be a review on another machine, so it counts only when it is for the same thread.
 */
export function factoryThreadHost(
  threadRef: string,
  lease: Pick<FactoryExecutionLease, "hostInstanceId" | "threadRef"> | undefined,
): string | undefined {
  return parseThreadUrl(threadRef)?.instanceId
    ?? (lease?.threadRef === threadRef ? lease.hostInstanceId : undefined);
}

export type FactoryLeaseReclaimDisposition =
  | "reclaimed"
  | "would_reclaim"
  | "extended_active"
  | "settled_pr_opened"
  | "skipped_completed"
  | "held_uncertain"
  | "skipped_not_expired";

export interface FactoryLeaseReclaimEntry {
  issueId: string;
  issueKey: string;
  leaseGeneration: number;
  hostInstanceId: string;
  hostLabel?: string;
  threadRef: string;
  disposition: FactoryLeaseReclaimDisposition;
  reason: string;
  expiredMs: number;
}

export interface FactoryLeaseReclaimResult {
  dryRun: boolean;
  evaluatedAt: number;
  inspected: number;
  reclaimedCount: number;
  extendedCount: number;
  settledPrCount: number;
  uncertainCount: number;
  entries: FactoryLeaseReclaimEntry[];
}

/** How well the coordinator can see a machine. Never collapse these into "offline". */
export const FACTORY_PEER_REACH_STATES = [
  "ready",
  "disconnected",
  "stale",
  "denied",
  "unsupported",
  "no_checkout",
] as const;
export type FactoryPeerReachState = (typeof FACTORY_PEER_REACH_STATES)[number];

/** Measured resources of one physical machine. */
export interface FactoryHostResources {
  sampledAt: number;
  availableMemoryBytes?: number;
  totalMemoryBytes?: number;
  cpuCount?: number;
  loadAvg1m?: number;
}

/** Why one machine was or was not chosen for an item. */
export interface FactoryPlacementExplanation {
  instanceId: string;
  instanceLabel: string;
  outcome: "selected" | "eligible" | "excluded";
  detail: string;
}

/** The machine that may already have an item, so nothing else may start it. */
export interface FactoryPlacementHolder {
  instanceId: string;
  label?: string;
}

/** Candidate host snapshot surfaced for placement inspection and UI selectors. */
export interface FactoryPlacementHostSummary {
  instanceId: string;
  instanceLabel: string;
  isLocal: boolean;
  status: FederationConnectionState;
  machineId?: string;
  hasCheckout: boolean;
  canDispatchThreads: boolean;
  isOutpost: boolean;
  effectiveRole: FederationPeerRole;
  isContainedOutpost: boolean;
  isAlwaysOn: boolean;
  isInteractive?: boolean;
  cpuAvailable?: boolean;
  activeLeaseCount?: number;
  reach?: FactoryPeerReachState;
  /** Operator-facing reason when `reach` is not `ready`. */
  reachDetail?: string;
  availability?: ResolvedFactoryAvailability;
  resources?: FactoryHostResources;
}
