import type { FederationInstanceId } from "./federation";
import type { AppServerBackendKind } from "./normalized-app-server";

/**
 * Resource checkouts: the operator's view of scarce capacity that agents
 * check out, wait for, and release, on this machine and across the
 * Federation.
 *
 * This file is the boundary between the desktop renderer and whatever
 * serves checkout state (a machine broker, a Federation coordinator, or a
 * Cloud coordinator behind the main process). The renderer only reads
 * snapshots and sends typed action requests; it never decides a grant.
 *
 * Shape rules:
 *
 * - One `ResourceDomain` per canonical capacity domain. Aliases,
 *   advertisements and execution routes hang off it; they never become rows
 *   of their own.
 * - The server derives `condition` and the per-action gates. The renderer
 *   may only make them *more* conservative (see the renderer's
 *   `resource-view-model.ts`), never less.
 * - Times are epoch milliseconds. Durations are milliseconds.
 * - Snapshots carry a monotonic `revision` for the viewing window. A
 *   renderer drops any snapshot older than the one it shows.
 */

export const RESOURCE_CHECKOUTS_CONTRACT_VERSION = 1;

/** Shown as the format hint wherever an operator types a canonical key. */
export const CANONICAL_RESOURCE_KEY_EXAMPLE = "device:bench-scope/usb-3";

const CANONICAL_RESOURCE_KEY = /^[a-z0-9][a-z0-9._-]*:[A-Za-z0-9._/:-]+$/;

/**
 * Why `key` can't name a capacity domain, or `undefined` when it can. One
 * rule for the Register dialog, operator drafts and the authorities file: a
 * lowercase scheme, a colon, and a stable identifier. The key only has to be
 * the same everywhere the resource is shared; hostnames and paths are fine.
 * `machine:` is reserved for the built-in machine pool.
 */
export function canonicalResourceKeyProblem(key: string): string | undefined {
  if (key.length === 0 || key.length > 160) return "Use 1 to 160 characters.";
  if (!CANONICAL_RESOURCE_KEY.test(key)) {
    return `Use a lowercase scheme, a colon and an identifier, such as ${CANONICAL_RESOURCE_KEY_EXAMPLE}.`;
  }
  if (key.startsWith("machine:")) return "machine: keys are reserved for this machine's capacity.";
  return undefined;
}

/** One complete, revisioned view of every resource this instance can see. */
export type ResourceCheckoutsSnapshot = {
  contractVersion: typeof RESOURCE_CHECKOUTS_CONTRACT_VERSION;
  /** Monotonic for this viewer. Older snapshots are discarded. */
  revision: number;
  /** When the serving process assembled the snapshot. */
  observedAt: number;
  viewer: ResourceViewer;
  authorities: ResourceAuthority[];
  resources: ResourceDomain[];
  /** Gate for the Register resource affordance. */
  registerGate: ResourceActionGate;
  /**
   * Whether this profile's agents get the checkout tools (Settings →
   * Experimental → Federation resources). While `disabled`, no agent on this
   * profile can discover or reserve a resource; the operator still can.
   */
  agentTools: "enabled" | "disabled";
};

export type ResourceViewer = {
  instanceId: FederationInstanceId;
  instanceLabel: string;
  profile: string;
  /** The shared `<PwrAgent root>/machine-id`, when resolved. */
  machineId?: string;
};

export type ResourceAuthorityKind =
  | "machine_broker"
  | "federation_coordinator"
  | "cloud_coordinator";

/**
 * `unreachable`: the authority exists but no current snapshot arrived; the
 * cached state it last sent can be shown but never authorizes work.
 * `unresolved`: no single authority could be established (missing or
 * conflicting identity). Nothing it covers can be granted.
 */
export type ResourceAuthorityStatus = "reachable" | "unreachable" | "unresolved";

export type ResourceAuthority = {
  authorityId: string;
  kind: ResourceAuthorityKind;
  label: string;
  /** Where the authority is served from, for display only. */
  endpointLabel: string;
  epoch: number;
  status: ResourceAuthorityStatus;
  /** Last authoritative snapshot from this authority. */
  lastSnapshotAt?: number;
  lastSnapshotRevision?: number;
};

export type ResourcePlacement = "machine" | "external";

/** Used for both visibility and allocation scope. */
export type ResourceScope = "instance" | "machine" | "federation";

export type ResourceSharing =
  | { mode: "exclusive" }
  | {
    mode: "counted";
    capacity: number;
    inUse: number;
    /** Operator-facing unit, e.g. "heavy-job slots". */
    unitLabel: string;
  };

/**
 * How much of the resource's use PwrAgent can actually enforce. `advisory`
 * routes (an arbitrary SSH shell, an independently held credential) are
 * coordination only, and the UI says so.
 */
export type ResourceEnforcement = {
  coverage: "enforced" | "mixed" | "advisory" | "none";
  summary: string;
  /** Known paths that bypass enforcement, in operator language. */
  gaps: string[];
};

/**
 * The single state a resource row reports. Ordered roughly by how much the
 * operator needs to do.
 *
 * - `available`: a current authority snapshot shows free capacity.
 * - `busy`: held by managed work; new requests queue (FIFO).
 * - `draining`: a holder released or expired; owned work is stopping and
 *   cleanup is being verified. Still consumes capacity.
 * - `waiting_interactive`: granted, but a prerequisite only a person can
 *   satisfy is missing (for example a signed-in desktop session).
 * - `unreachable`: the authority can't be reached. Cached state only.
 * - `ownership_unresolved`: identity or authority conflict. Nothing is
 *   granted until it's resolved, either by the operator's
 *   `resolve_ownership` action when the conflict offers one, or by the
 *   remedy outside the app that the conflict describes.
 * - `recovery_required`: a lease ended with the workload or cleanup
 *   unverified. Capacity stays reserved.
 * - `pending_registration`: a local definition the registry has not
 *   confirmed. Not visible to other instances; not requestable.
 */
export type ResourceCondition =
  | "available"
  | "busy"
  | "draining"
  | "waiting_interactive"
  | "unreachable"
  | "ownership_unresolved"
  | "recovery_required"
  | "pending_registration";

export type ResourceDomain = {
  resourceId: string;
  /** Canonical identity key, e.g. `machine:<machine-id>:cpu`. Display only. */
  canonicalKey: string;
  displayName: string;
  /** Operator-facing kind, e.g. "Machine compute", "Retained Windows VM". */
  kindLabel: string;
  aliases: string[];
  conflictDomainIds: string[];
  /** Other resources sharing a conflict domain with this one. */
  relatedResourceIds: string[];
  placement: ResourcePlacement;
  visibility: ResourceScope;
  allocationScope: ResourceScope;
  /** `null` only while ownership is unresolved. */
  authorityId: string | null;
  condition: ResourceCondition;
  /** Server-written sentence explaining `condition`, when not `available`. */
  conditionDetail?: string;
  sharing: ResourceSharing;
  enforcement: ResourceEnforcement;
  /** Live allocations: granted, preparing, active, draining or in recovery. */
  allocations: ResourceAllocation[];
  /** FIFO order; `position` is 1-based. */
  queue: ResourceQueueEntry[];
  /** Admission control for conflicting managed work (exclusive windows). */
  admission?: { state: "open" | "paused"; detail: string };
  readiness: ResourceReadinessCheck[];
  advertisements: ResourceAdvertisement[];
  routes: ResourceExecutionRoute[];
  instructions: ResourceInstructionsRef | null;
  policy: ResourcePolicySummary;
  cleanup: ResourceCleanupStatus;
  /** First failed allocation, retained for clients that display one recovery. */
  recovery: ResourceRecoveryStatus | null;
  recoveries?: ResourceRecoveryStatus[];
  ownershipConflict: ResourceOwnershipConflict | null;
  definition: ResourceDefinitionStatus;
  /** Per-action gates from the authority for this viewer. */
  actions: ResourceActionGates;
  /**
   * What this viewer observed of the resource recently. The serving process
   * keeps it in memory only, so it starts empty after a restart; peers never
   * send it.
   */
  usage?: ResourceUsageHistory;
};

/** How long the serving process keeps observed usage. */
export const RESOURCE_USAGE_WINDOW_MS = 30 * 60_000;

/** The usage chart's bar width; busy-CPU buckets start at multiples of it. */
export const RESOURCE_USAGE_BUCKET_MS = 30_000;

/**
 * Held and waiting units as a step function: each point holds until the
 * next one, and the last holds until `unobservedSince` or the snapshot's
 * `observedAt`. Points are
 * oldest first. The first point may predate the window; it is the value in
 * force when the window began.
 */
export type ResourceUsageHistory = {
  /** When this process first observed the resource; nothing is known before. */
  observedSince: number;
  /**
   * When reads stopped being answered (an unreachable or unresolved
   * authority, or a last-known snapshot); nothing is known from then on.
   * Absent while the latest read was answered.
   */
  unobservedSince?: number;
  points: ResourceUsagePoint[];
  /**
   * The whole machine's busy CPUs, averaged over each bucket of
   * `RESOURCE_USAGE_BUCKET_MS` in the window that has samples, oldest
   * first. Only this machine's CPU pool has it: it shows how much of what
   * is held is in use.
   */
  busy?: ResourceBusyBucket[];
};

export type ResourceBusyBucket = {
  /** A multiple of `RESOURCE_USAGE_BUCKET_MS`. */
  startAt: number;
  busyCpus: number;
};

export type ResourceUsagePoint = {
  at: number;
  /** Units held by granted allocations; one per allocation when exclusive. */
  held: number;
  /** Units requested by queue entries; one per entry when exclusive. */
  waiting: number;
};

export type ResourceThreadRef = {
  backend: AppServerBackendKind;
  threadId: string;
  title: string;
  /** Owning instance when the thread is not local to the viewer. */
  instanceId?: FederationInstanceId;
  instanceLabel?: string;
};

export type ResourceHolder =
  | { kind: "thread"; thread: ResourceThreadRef }
  /** A manual hold the operator took from this UI. */
  | { kind: "operator"; label: string }
  | { kind: "automation"; label: string };

export type ResourceAllocationState =
  | "granted"
  | "preparing"
  | "active"
  | "draining"
  | "recovery_required";

export type ResourceAllocation = {
  allocationId: string;
  state: ResourceAllocationState;
  holder: ResourceHolder;
  /** The bound task or job, e.g. "vitest shard 3/4". */
  taskLabel: string;
  /** Where the work actually runs, e.g. "studio-m4 · dev". */
  executorLabel: string;
  delegatedExecutor?: Extract<ResourceHolder, { kind: "thread" }>["thread"];
  grantedAt: number;
  deadlineAt: number;
  renewalsUsed: number;
  renewalsAllowed: number;
  generation: number;
  authorityEpoch: number;
  /** Counted capacity only. */
  units?: number;
  /** Served from an unreachable authority's last snapshot. */
  lastKnown: boolean;
  /** The viewer (this operator) owns this allocation. */
  viewerOwns: boolean;
};

export type ResourceQueueEntry = {
  queueEntryId: string;
  position: number;
  requester: ResourceHolder;
  purpose: string;
  requestedAt: number;
  expectedDurationMs?: number;
  units?: number;
  eligibility: { eligible: true } | { eligible: false; reason: string };
  viewerOwns: boolean;
};

export type ResourceReadinessState =
  | "ok"
  | "warning"
  | "failing"
  | "needs_operator"
  | "unknown";

export type ResourceReadinessCheck = {
  checkId: string;
  label: string;
  state: ResourceReadinessState;
  detail: string;
  observedAt?: number;
  /** Informational only (host load): never blocks a grant by itself. */
  advisory: boolean;
};

export type ResourceAdvertisement = {
  instanceId: FederationInstanceId;
  instanceLabel: string;
  profile: string;
  /** Advertised by the viewing instance and profile. */
  isViewer: boolean;
  /**
   * Advertised by any profile whose `<PwrAgent root>/machine-id` matches the
   * viewer's. False while the viewer's machine-id is unresolved: the producer
   * must not guess that a broker is local.
   */
  onViewerMachine: boolean;
  observedAt: number;
  freshness: "fresh" | "stale" | "expired";
  note?: string;
};

export type ResourceRouteKind =
  | "local_process"
  | "ssh"
  | "provider_adapter"
  | "thread_handoff";

export type ResourceExecutionRoute = {
  routeId: string;
  kind: ResourceRouteKind;
  label: string;
  status: "available" | "unconfigured" | "unreachable" | "withheld";
  enforcement: "enforced" | "advisory";
  detail?: string;
};

/**
 * Operating instructions are untrusted shared content. They are shown and
 * linked, never interpreted as permissions.
 */
export type ResourceInstructionsRef = {
  revision: number;
  title: string;
  source: "pwragent" | "skill" | "mcp_resource";
  sourceLabel: string;
  /** Bounded plain-text excerpt (the server truncates). */
  excerpt: string;
  updatedAt: number;
};

/**
 * How a resource starts queued requests.
 *
 * - `fifo`: head of line. Only the first request can start, once it fits.
 * - `backfill`: the first request starts once it fits, as with `fifo`. A
 *   later request that fits now starts early if, counting every hold back
 *   at its deadline, it delays the first by no more than the wait the first
 *   would have left without any backfill: it spends at least half its hold
 *   beside the holders the first waits for. Backfilled grants share that
 *   allowance, so a series of requests can't each push the first further.
 *   They may never push the first past the time it has waited as long as
 *   its own hold; past that, only a request that cannot delay the first
 *   starts early. Deadlines are enforced and grants aren't renewed
 *   while anyone waits, and a backfilled grant can't take a managed job, so
 *   it always ends at its deadline.
 *
 * A definition without a queue order backfills when it is counted, as every
 * counted resource has since backfilling was added, and is `fifo` when it
 * is exclusive, where nothing can start beside the holder.
 */
export type ResourceQueueOrder = "fifo" | "backfill";

export const RESOURCE_QUEUE_ORDERS: readonly ResourceQueueOrder[] = ["fifo", "backfill"];

export function isResourceQueueOrder(value: unknown): value is ResourceQueueOrder {
  return value === "fifo" || value === "backfill";
}

/** The order a resource's queue runs in, filling in the default. */
export function effectiveQueueOrder(resource: { queueOrder?: ResourceQueueOrder; counted: boolean }): ResourceQueueOrder {
  return resource.queueOrder ?? (resource.counted ? "backfill" : "fifo");
}

export type ResourcePolicySummary = {
  useScope: string;
  manageScope: string;
  maxHoldMs?: number;
  renewalRule: string;
  /**
   * Absent from older owners. Read it with `effectiveQueueOrder`: their
   * counted resources backfill and exclusive ones are `fifo`.
   */
  queueOrder?: ResourceQueueOrder;
  costCeilingLabel?: string;
  /** Required final state, e.g. "Stop compute, keep disks". */
  finalEffect: string;
};

export type ResourceCleanupStatus = {
  state: "verified" | "in_progress" | "failed" | "unknown" | "not_applicable";
  detail: string;
  verifiedAt?: number;
};

export type ResourceRecoveryStatus = {
  allocationId: string;
  generation: number;
  reason: string;
  since: number;
  /** Whether an old grant has been proven unable to act. */
  fencing: "verified" | "unverified" | "unknown";
  evidence: string[];
  /** Gates scoped to this exact allocation. Absent on older snapshots. */
  actions?: ResourceRecoveryActionGates;
};

/** The in-app fixes for an unresolved authority. */
export type ResourceOwnershipResolution =
  /** Take over a checkout store copied from another machine. */
  | "adopt_store"
  /** Replace the saved definition with the configured one. */
  | "accept_definition";

/**
 * Why the authority cannot be bound, and what the operator does about it.
 * Checkouts are cooperative reservations, so a wrong call costs overlapping
 * work until leases end, not a safety failure.
 */
export type ResourceOwnershipConflict = {
  reason: string;
  /** The operator's next step, as plain text. */
  remedy: string;
  /** Present when `resolve_ownership` can fix it from the app. */
  resolution?: {
    kind: ResourceOwnershipResolution;
    /** The button and dialog action, e.g. "Adopt for this machine". */
    label: string;
    /** What changes when it's applied, as plain text. */
    consequence: string;
  };
};

export type ResourceDefinitionStatus = {
  revision: number;
  publication: "published" | "pending_registration" | "quarantined";
  updatedAt: number;
};

export type ResourceActionKind =
  | "request"
  | "cancel_request"
  | "release"
  | "extend"
  | "fence"
  | "verify_cleanup"
  | "administrative_release"
  | "resolve_ownership";

export type ResourceActionBlockReason =
  | "not_authorized"
  | "authority_unreachable"
  | "ownership_unresolved"
  | "pending_registration"
  | "renewal_limit"
  | "fencing_required"
  | "policy"
  | "not_applicable";

export type ResourceActionGate =
  | { allowed: true }
  | { allowed: false; reason: ResourceActionBlockReason; detail: string };

export type ResourceRecoveryActionGates = Partial<Record<"fence" | "verify_cleanup" | "administrative_release", ResourceActionGate>>;

/** Absent means the action is not offered for this resource at all. */
export type ResourceActionGates = Partial<Record<ResourceActionKind, ResourceActionGate>>;

export type ResourceDefinitionDraft = {
  displayName: string;
  canonicalKey: string;
  kindLabel: string;
  allocationScope: ResourceScope;
  sharing: ResourceSharing;
  instructionsSource?: string;
};

/**
 * Every request carries an idempotency key the renderer generates once per
 * operator intent, so a retried send after an unknown outcome cannot
 * create a second grant or release a newer one. Grant-scoped actions carry
 * the generation the operator saw; the authority rejects a stale one.
 */
export type ResourceCheckoutActionRequest =
  | {
    kind: "request";
    idempotencyKey: string;
    resourceId: string;
    purpose: string;
    expectedDurationMs: number;
    units?: number;
  }
  | {
    kind: "cancel_request";
    idempotencyKey: string;
    resourceId: string;
    queueEntryId: string;
  }
  | {
    kind: "release" | "extend" | "fence" | "verify_cleanup";
    idempotencyKey: string;
    resourceId: string;
    allocationId: string;
    generation: number;
  }
  | {
    kind: "delegate_execution";
    idempotencyKey: string;
    resourceId: string;
    allocationId: string;
    generation: number;
    authorityEpoch: number;
    executor: { instanceId: string; backend: AppServerBackendKind; threadId: string };
  }
  | {
    kind: "administrative_release";
    idempotencyKey: string;
    resourceId: string;
    allocationId: string;
    generation: number;
    auditNote: string;
  }
  | {
    kind: "resolve_ownership";
    idempotencyKey: string;
    resourceId: string;
    resolution: ResourceOwnershipResolution;
  }
  | {
    kind: "register_definition";
    idempotencyKey: string;
    draft: ResourceDefinitionDraft;
  };

/**
 * `accepted`, `queued` and `granted` report what the authority recorded.
 * The renderer still waits for a snapshot at or after `revision` before it
 * shows the change; it never applies a result optimistically.
 *
 * `unknown`: the request may or may not have applied (timeout, dropped
 * connection). The renderer re-reads the snapshot and may resend with the
 * same idempotency key.
 */
export type ResourceCheckoutActionResult =
  | { outcome: "accepted"; revision?: number; message?: string }
  | { outcome: "queued"; queueEntryId: string; position: number; revision?: number }
  | { outcome: "granted"; allocationId: string; generation: number; revision?: number }
  | {
    outcome: "rejected";
    reason: ResourceActionBlockReason | "stale_generation" | "conflict";
    message: string;
  }
  | { outcome: "unknown"; message: string };

/** Marker event; listeners re-read the snapshot. */
export type ResourceCheckoutsChangedEvent = {
  revision: number;
};

/**
 * Which resource the Resources window selects when it opens or comes
 * forward, e.g. from a thread waiting on that resource's queue.
 */
export type ResourceCheckoutsWindowFocus = {
  resourceId: string;
};

/** Bounds a focus request crossing IPC; resource ids are short opaque keys. */
export const RESOURCE_CHECKOUTS_FOCUS_ID_MAX_LENGTH = 512;

/** A well-formed focus request, or `undefined` for anything else. */
export function readResourceCheckoutsWindowFocus(value: unknown): ResourceCheckoutsWindowFocus | undefined {
  if (!value || typeof value !== "object") return undefined;
  const resourceId = (value as { resourceId?: unknown }).resourceId;
  if (typeof resourceId !== "string") return undefined;
  const trimmed = resourceId.trim();
  return trimmed && trimmed.length <= RESOURCE_CHECKOUTS_FOCUS_ID_MAX_LENGTH ? { resourceId: trimmed } : undefined;
}
