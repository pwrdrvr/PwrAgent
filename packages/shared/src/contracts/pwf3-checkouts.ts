import type { ResourceAuthority, ResourceCheckoutActionResult, ResourceDomain } from "./resource-checkouts";
import { backend } from "./pwf3-navigation-fields";
import { array, bool, enumeration as one, literal as lit, optional as opt, struct as row,
  tagged, text, u32, u53, union, type Schema } from "./pwf3-schema";
import { quantity } from "./pwf3-pricing";

const id = text(1024, 1);
const label = text(4096);
const detail = text(32768);
const ids = array(id, 512);
const thread = { backend, threadId: id };
const subject = opt(row(thread));
const version = { resourceId: id, epoch: u53 };
const token = { allocationId: id, generation: u53 };
const scope = one("instance", "machine", "federation");
const allocationState = one("granted", "preparing", "active", "draining", "recovery_required");
const authority: Schema<ResourceAuthority> = row({
  authorityId: id, kind: one("machine_broker", "federation_coordinator", "cloud_coordinator"),
  label, endpointLabel: label, epoch: u53, status: one("reachable", "unreachable", "unresolved"),
  lastSnapshotAt: opt(u53), lastSnapshotRevision: opt(u53),
});
const threadRef = row({ ...thread, title: label, instanceId: opt(id), instanceLabel: opt(label) });
const holder = union(row({ kind: lit("thread"), thread: threadRef }), row({ kind: one("operator", "automation"), label }));
const reasons = ["not_authorized", "authority_unreachable", "ownership_unresolved", "pending_registration",
  "renewal_limit", "fencing_required", "policy", "not_applicable"] as const;
const gate = opt(union(row({ allowed: lit(true) }), row({ allowed: lit(false), reason: one(...reasons), detail })));
const recoveryGates = { fence: gate, verify_cleanup: gate, administrative_release: gate };
const recovery = row({
  ...token, reason: detail, since: u53, fencing: one("verified", "unverified", "unknown"), evidence: array(detail, 128),
  actions: opt(row(recoveryGates)),
});

// Required nullable values use an explicit false sentinel, distinct from an absent field.
export function nullable<T>(schema: Schema<T>): Schema<T | null> {
  const wire = union(lit(false), schema);
  return {
    describe: wire.describe,
    parse(input, mode, path) {
      const result = wire.parse(mode === "encode" && input === null ? false : input, mode, path);
      return { value: result.value === false ? null : result.value, wire: result.wire };
    },
  };
}

const resource: Schema<ResourceDomain> = row({
  resourceId: id, canonicalKey: id, displayName: label, kindLabel: label, aliases: ids, conflictDomainIds: ids,
  relatedResourceIds: ids, placement: one("machine", "external"), visibility: scope, allocationScope: scope,
  authorityId: nullable(id), condition: one("available", "busy", "draining", "waiting_interactive", "unreachable",
    "ownership_unresolved", "recovery_required", "pending_registration"), conditionDetail: opt(detail),
  sharing: union(row({ mode: lit("exclusive") }), row({ mode: lit("counted"), capacity: u53, inUse: u53, unitLabel: label })),
  enforcement: row({ coverage: one("enforced", "mixed", "advisory", "none"), summary: detail, gaps: array(detail, 128) }),
  allocations: array(row({ ...token, state: allocationState, holder, taskLabel: label, executorLabel: label,
    delegatedExecutor: opt(threadRef), grantedAt: u53, deadlineAt: u53, renewalsUsed: u32, renewalsAllowed: u32,
    authorityEpoch: u53, units: opt(u32), lastKnown: bool, viewerOwns: bool }), 512),
  queue: array(row({ queueEntryId: id, position: u32, requester: holder, purpose: label, requestedAt: u53,
    expectedDurationMs: opt(u53), units: opt(u32), eligibility: union(row({ eligible: lit(true) }),
      row({ eligible: lit(false), reason: detail })), viewerOwns: bool }), 512),
  admission: opt(row({ state: one("open", "paused"), detail })),
  readiness: array(row({ checkId: id, label, state: one("ok", "warning", "failing", "needs_operator", "unknown"),
    detail, observedAt: opt(u53), advisory: bool }), 512),
  advertisements: array(row({ instanceId: id, instanceLabel: label, profile: label, isViewer: bool, onViewerMachine: bool,
    observedAt: u53, freshness: one("fresh", "stale", "expired"), note: opt(detail) }), 512),
  routes: array(row({ routeId: id, kind: one("local_process", "ssh", "provider_adapter", "thread_handoff"), label,
    status: one("available", "unconfigured", "unreachable", "withheld"), enforcement: one("enforced", "advisory"), detail: opt(detail) }), 512),
  instructions: nullable(row({ revision: u53, title: label, source: one("pwragent", "skill", "mcp_resource"),
    sourceLabel: label, excerpt: detail, updatedAt: u53 })),
  policy: row({ useScope: label, manageScope: label, maxHoldMs: opt(u53), renewalRule: label,
    queueOrder: opt(one("fifo", "backfill")), costCeilingLabel: opt(label), finalEffect: detail }),
  cleanup: row({ state: one("verified", "in_progress", "failed", "unknown", "not_applicable"), detail, verifiedAt: opt(u53) }),
  recovery: nullable(recovery), recoveries: opt(array(recovery, 512)),
  ownershipConflict: nullable(row({ reason: detail, remedy: detail, resolution: opt(row({
    kind: one("adopt_store", "accept_definition"), label, consequence: detail,
  })) })),
  definition: row({ revision: u53, publication: one("published", "pending_registration", "quarantined"), updatedAt: u53 }),
  actions: row({ request: gate, cancel_request: gate, release: gate, extend: gate, ...recoveryGates, resolve_ownership: gate }),
  usage: opt(row({ observedSince: u53, unobservedSince: opt(u53),
    points: array(row({ at: u53, held: u53, waiting: u53 }), 4096), busy: opt(array(row({ startAt: u53, busyCpus: quantity }), 128)) })),
});

const view = row({ authority, resource });
const receipt: Schema<ResourceCheckoutActionResult> = union(
  row({ outcome: lit("accepted"), revision: opt(u53), message: opt(detail) }),
  row({ outcome: lit("queued"), queueEntryId: id, position: u32, revision: opt(u53) }),
  row({ outcome: lit("granted"), ...token, revision: opt(u53) }),
  row({ outcome: lit("rejected"), reason: one(...reasons, "stale_generation", "conflict"), message: detail }),
  row({ outcome: lit("unknown"), message: detail }),
);
export const checkoutQuery = tagged("operation", 1, [
  ["catalog", row({ operation: lit("catalog"), subject, offset: u32, publicationKey: opt(id), claimOnly: opt(bool), ifRevision: opt(label) })],
  ["read", row({ operation: lit("read"), subject, ...version })],
  ["status", row({ operation: lit("status"), subject, ...version, key: id })],
] as const);
export const checkoutReply = tagged("operation", 1, [
  ["catalog", row({ operation: lit("catalog"), page: row({ version: lit(1), generation: id, more: bool,
    revision: opt(id), unchanged: opt(lit(true)), views: opt(array(view, 4)) }) })],
  ["read", row({ operation: lit("read"), view })],
  ["status", row({ operation: lit("status"), status: nullable(union(
    row({ receipt }), row({ receipt, state: lit("queued"), position: u32, durationMs: u53 }),
    row({ receipt, state: lit("ended") }), row({ receipt, state: allocationState, ...token, authorityEpoch: u53,
      deadlineAt: u53, durationMs: u53 }),
  )) })],
] as const);

const common = { idempotencyKey: id, resourceId: id };
export const checkoutAction = union(
  row({ operation: lit("perform"), ...version, subject, action: union(
    row({ kind: lit("request"), ...common, purpose: label, expectedDurationMs: u53, units: opt(u32) }),
    row({ kind: lit("cancel_request"), ...common, queueEntryId: id }),
    row({ kind: one("extend", "release"), ...common, ...token }),
    row({ kind: lit("delegate_execution"), ...common, ...token, authorityEpoch: u53,
      executor: row({ instanceId: id, ...thread }) }),
  ) }),
  row({ operation: lit("lab_execution"), ...version, subject, token: row({ ...version, ...token }), cost: union(u53, lit("recover")) }),
);
export const checkoutOutcome = row({ authorityOutcome: union(receipt, one("rejected", "released", "recovery_required"),
  row({ outcome: one("started", "recovering"), jobId: id })) });
