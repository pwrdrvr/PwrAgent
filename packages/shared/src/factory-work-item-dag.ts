import type {
  FactoryDeliveryLoopIssueSource,
  FactoryDeliveryLoopState,
} from "./factory-delivery-loop";

export const FACTORY_WORK_ITEM_DAG_STATUSES = [
  "backlog",
  "open",
  "in_progress",
  "done",
  "failed",
  "canceled",
  "requires_human",
] as const;

export type FactoryWorkItemDagStatus = (typeof FACTORY_WORK_ITEM_DAG_STATUSES)[number];

export const FACTORY_WORK_ITEM_DAG_TERMINAL_STATUSES: ReadonlySet<FactoryWorkItemDagStatus> = new Set([
  "done",
  "failed",
  "canceled",
]);

export const FACTORY_WORK_ITEM_DAG_FAILURE_STATUSES: ReadonlySet<FactoryWorkItemDagStatus> = new Set([
  "failed",
  "canceled",
]);

export const FACTORY_WORK_ITEM_DAG_EDGE_KINDS = [
  "blocks",
  "conditional-blocks",
  "parent-child",
  "waits-for",
  "discovered-from",
] as const;

export type FactoryWorkItemDagEdgeKind = (typeof FACTORY_WORK_ITEM_DAG_EDGE_KINDS)[number];

export const FACTORY_WORK_ITEM_DAG_BLOCKING_EDGE_KINDS: ReadonlySet<FactoryWorkItemDagEdgeKind> = new Set([
  "blocks",
  "conditional-blocks",
  "parent-child",
  "waits-for",
]);

export const FACTORY_WORK_ITEM_DAG_WAIT_GATES = [
  "all-children",
  "any-children",
] as const;

export type FactoryWorkItemDagWaitGate = (typeof FACTORY_WORK_ITEM_DAG_WAIT_GATES)[number];

export const FACTORY_WORK_ITEM_DAG_FAILURE_POLICIES = [
  "hold",
  "cascade",
] as const;

export type FactoryWorkItemDagFailurePolicy = (typeof FACTORY_WORK_ITEM_DAG_FAILURE_POLICIES)[number];

export type FactoryWorkItemDagEdgeSource = "local" | "linear" | "github" | "atlassian" | "plan";

export type FactoryWorkItemDagErrorCode =
  | "cycle_detected"
  | "unknown_key"
  | "duplicate_key"
  | "node_not_found"
  | "invalid_edge"
  | "invalid_plan"
  | "invalid_claim";

export class FactoryWorkItemDagError extends Error {
  readonly code: FactoryWorkItemDagErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: FactoryWorkItemDagErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "FactoryWorkItemDagError";
    this.code = code;
    if (details) {
      this.details = details;
    }
  }
}

export function isDagTerminalStatus(status: FactoryWorkItemDagStatus): boolean {
  return FACTORY_WORK_ITEM_DAG_TERMINAL_STATUSES.has(status);
}

export function isDagFailureStatus(status: FactoryWorkItemDagStatus): boolean {
  return FACTORY_WORK_ITEM_DAG_FAILURE_STATUSES.has(status);
}

export function isBlockingDagEdgeKind(kind: FactoryWorkItemDagEdgeKind): boolean {
  return FACTORY_WORK_ITEM_DAG_BLOCKING_EDGE_KINDS.has(kind);
}

export function mapDeliveryLoopStateToDagStatus(
  state: FactoryDeliveryLoopState,
): FactoryWorkItemDagStatus {
  switch (state) {
    case "backlog":
    case "deferred":
      return "backlog";
    case "todo":
      return "open";
    case "in_progress":
    case "pending_ci":
    case "applying_feedback":
    case "ready_for_owner_review":
    case "external_review_required":
    case "approved":
    case "waiting_on_subtasks":
      return "in_progress";
    case "done":
      return "done";
    case "canceled":
    case "duplicate":
      return "canceled";
    case "input_required":
    case "requires_human":
      return "requires_human";
  }
}

export interface FactoryWorkItemDagNode {
  projectKey: string;
  id: string;
  key: string;
  title: string;
  source: FactoryDeliveryLoopIssueSource;
  status: FactoryWorkItemDagStatus;
  /** Lower number = higher priority (0 urgent, 1 high, 2 medium, 3 low, 4 none). */
  priority: number;
  failurePolicy: FactoryWorkItemDagFailurePolicy;
  /** Persisted fixpoint blocked state; never recomputed quadratically on reads. */
  isBlocked: boolean;
  blockedReason?: string;
  blockerIds: string[];
  /**
   * Persisted external tracker cycle peer node IDs keyed by edge source
   * (`linear`, `github`, `local`). Present only when a node participates in a
   * rejected external tracker blocking cycle.
   */
  externalCycleBlockersBySource?: Record<string, string[]>;
  claimedBy?: string;
  claimedAt?: number;
  claimLeaseUntil?: number;
  externalUrl?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface FactoryWorkItemDagNodeInput {
  projectKey: string;
  id: string;
  key: string;
  title: string;
  source?: FactoryDeliveryLoopIssueSource;
  status?: FactoryWorkItemDagStatus;
  priority?: number;
  failurePolicy?: FactoryWorkItemDagFailurePolicy;
  externalUrl?: string;
  metadata?: Record<string, unknown>;
  /**
   * When true, inserts the node only if missing; never overwrites an existing
   * node's title, source, priority, externalUrl, failurePolicy, or metadata,
   * and updates status only if the existing row is itself a same-source stub.
   */
  stubOnly?: boolean;
  now?: number;
}

/**
 * Directed edge in the persisted work-item DAG.
 *
 * Direction conventions:
 * - `blocks`: `fromId` blocks `toId` (`toId` waits until `fromId` is `done`).
 * - `conditional-blocks`: `fromId` conditionally blocks `toId` (`toId` unblocks only when `fromId` reaches `failed` or `canceled`).
 * - `parent-child`: `fromId` is the parent and `toId` is the child (`toId` inherits blockage/failure policy transitively from `fromId`).
 * - `waits-for`: `fromId` is the parent/spawner whose `parent-child` children (excluding `toId`) gate `toId` via `waitGate` (`all-children` | `any-children`).
 * - `discovered-from`: non-blocking provenance (`toId` was discovered while working on `fromId`).
 */
export interface FactoryWorkItemDagEdge {
  projectKey: string;
  fromId: string;
  toId: string;
  kind: FactoryWorkItemDagEdgeKind;
  waitGate?: FactoryWorkItemDagWaitGate;
  failurePolicy?: FactoryWorkItemDagFailurePolicy;
  source: FactoryWorkItemDagEdgeSource;
  createdAt: number;
}

export interface FactoryWorkItemDagEdgeInput {
  projectKey: string;
  fromId: string;
  toId: string;
  kind: FactoryWorkItemDagEdgeKind;
  waitGate?: FactoryWorkItemDagWaitGate;
  failurePolicy?: FactoryWorkItemDagFailurePolicy;
  source?: FactoryWorkItemDagEdgeSource;
  now?: number;
}

export interface FactoryWorkItemDagPlanNodeInput {
  /** Symbolic key unique within this plan (referenced by `parentKey`, `dependsOn`, and `edges`). */
  symbolicKey: string;
  /** Optional explicit node ID; if omitted, derived deterministically or generated. */
  id?: string;
  /** Display key (defaults to `symbolicKey`). */
  key?: string;
  title: string;
  source?: FactoryDeliveryLoopIssueSource;
  status?: FactoryWorkItemDagStatus;
  priority?: number;
  failurePolicy?: FactoryWorkItemDagFailurePolicy;
  /** Symbolic key of parent within this plan. */
  parentKey?: string;
  /** Shorthand `blocks` prerequisites referencing symbolic keys within this plan. */
  dependsOn?: readonly string[];
  /** Existing persisted node IDs that block this plan node (`blocks` edge). */
  blockedByExistingIds?: readonly string[];
  externalUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface FactoryWorkItemDagPlanEdgeInput {
  /** Symbolic key in `plan.nodes`. Mutually exclusive with `fromExistingId`. */
  fromKey?: string;
  /** Existing persisted node ID in the project. Mutually exclusive with `fromKey`. */
  fromExistingId?: string;
  /** Symbolic key in `plan.nodes`. Mutually exclusive with `toExistingId`. */
  toKey?: string;
  /** Existing persisted node ID in the project. Mutually exclusive with `toKey`. */
  toExistingId?: string;
  kind: FactoryWorkItemDagEdgeKind;
  waitGate?: FactoryWorkItemDagWaitGate;
  failurePolicy?: FactoryWorkItemDagFailurePolicy;
}

export interface FactoryWorkItemDagPlanInput {
  projectKey: string;
  /** Optional existing parent node ID (e.g. from `split_into_subtasks`). */
  existingParentId?: string;
  /** Prefix used when deriving IDs for plan nodes that omit `id`. */
  idPrefix?: string;
  nodes: readonly FactoryWorkItemDagPlanNodeInput[];
  edges?: readonly FactoryWorkItemDagPlanEdgeInput[];
  now?: number;
}

export interface FactoryWorkItemDagClaimNextInput {
  projectKey: string;
  claimantId: string;
  now?: number;
  /** Optional claim lease duration in ms; expired leases are atomically reclaimable. */
  leaseMs?: number;
  /** Restrict claiming to specific work-item sources. */
  sources?: readonly FactoryDeliveryLoopIssueSource[];
  /** Restrict claiming to an allowlist of node IDs. */
  includeIds?: readonly string[];
}

export interface FactoryWorkItemDagCascadedNode {
  nodeId: string;
  key: string;
  previousStatus: FactoryWorkItemDagStatus;
  nextStatus: FactoryWorkItemDagStatus;
  reason: string;
}

export interface FactoryWorkItemDagMutationResult {
  changedCount: number;
  unblockedNodeIds: string[];
  newlyBlockedNodeIds: string[];
  cascadedNodes: FactoryWorkItemDagCascadedNode[];
}

export interface FactoryWorkItemDagPlanResult extends FactoryWorkItemDagMutationResult {
  nodes: FactoryWorkItemDagNode[];
  edges: FactoryWorkItemDagEdge[];
  idBySymbolicKey: Record<string, string>;
}

export interface FactoryWorkItemDagSyncResult extends FactoryWorkItemDagMutationResult {
  syncedNodeCount: number;
  syncedEdgeCount: number;
  removedEdgeCount: number;
  /** External tracker cycles detected and excluded from persisted DAG edges so the DAG remains acyclic. */
  externalCycleGroups: string[][];
  rejectedCyclicEdges: Array<{ fromId: string; toId: string; kind: FactoryWorkItemDagEdgeKind }>;
}

export interface FactoryWorkItemDagEvent {
  projectKey: string;
  kind: "unblocked" | "cascaded" | "blocked" | "claimed" | "plan_created" | "synced";
  at: number;
  unblockedNodeIds: string[];
  newlyBlockedNodeIds: string[];
  cascadedNodes: FactoryWorkItemDagCascadedNode[];
  claimedNodeId?: string;
}

export interface FactoryWorkItemDagSnapshot {
  projectKey: string;
  nodes: FactoryWorkItemDagNode[];
  edges: FactoryWorkItemDagEdge[];
  readyFrontIds: string[];
}
