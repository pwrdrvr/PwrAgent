import { createHash } from "node:crypto";
import type { Operation } from "../pwf3-registry";

// Explicitly include method AND variant (todo.review exists in both families).
// Hash tagged descriptors, including names, key numbers, bounds and optionality.
// Resolution callbacks are behavioral and require separate input/output cases.
export function fingerprints(operations: readonly Operation[], portable = false) {
  const entries = operations.map(op => {
    const { method, variant, requestSchema, responseSchema, streamItemSchema,
      lane, streaming, profileId, profileVersion, additionalProfiles, requiredGrantScopes,
      coreFeatureBits, allowedCallerRoles, allowedResponderRoles, errorCodes } = op;
    const key = variant === undefined ? method : method + "/" + variant;
    const suffixes = portable ? optionalSuffixes.get(key) : undefined;
    const signature = JSON.stringify([
      method, variant, lane, streaming, profileId, profileVersion, additionalProfiles,
      String(requiredGrantScopes), String(coreFeatureBits), allowedCallerRoles, allowedResponderRoles,
      errorCodes, requestSchema.describe(), responseSchema.describe(), streamItemSchema?.describe(),
    ], suffixes && ((name, value) => {
      // Checkout v2 adds a disjoint second result for the authority's
      // queued, rejected and granted outcomes. Pin the entire original arm.
      if (value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "authorityOutcome"
        && (key.includes("/checkout.") || key === "events.subscribe/command")) return value.variants[0];
      if (key === "command.dispatch/turn.control" && value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "operation") return value.variants[0];
      if (name !== "fields") return value;
      return value.filter((field: { name: string; key: number; optional: boolean }) =>
        !field.optional || !suffixes.includes(field.name + "/" + field.key));
    }));
    return [key, createHash("sha256").update(signature).digest("base64")] as const;
  });
  return Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

// Filtering fields, never renumbering them, also catches insertions that
// displaced existing keys. The unfiltered signature pins each new type.
const optionalSuffixes = new Map([
  ["events.subscribe/collection", ["inspect/4", "inspection/10", "scheduleSelection/3", "action/6"]],
  ["collection.read/10", ["scheduleSelection/3", "action/6"]],
  ["command.dispatch/schedule.upsert", ["scheduleWrite/5"]],
  ["collection.read/6", ["inspect/4", "inspection/10"]],
  ["collection.read/13", ["desktop/6"]],
  ["directory", ["desktop/6"]],
  ["command.dispatch/turn.start", ["durableFiles/4", "durableFiles/22"]],
  ["command.receipt/turn.start", ["durableFiles/4"]],
  ["domain.read/usage.activity", ["window/4", "report/3"]],
  ["domain.read/usage.analysis", ["options/3", "report/4"]],
  ["domain.read/output.inspect", ["source/4", "range/3"]],
  ["domain.read/usage.pricing", ["ledger/3", "lineage/4", "pricing/4", "family/5"]],
  ["domain.read/tools.history", ["detail/4", "accounting/3", "coverage/4"]],
  ["domain.read/messaging.destinations", ["lookup/3", "reply/3"]],
  ["command.dispatch/messaging.deliver", ["delivery/3", "reply/2"]],
  ["command.receipt/messaging.deliver", ["reply/2"]],
  ["command.dispatch/admin.launch", ["launch/2"]],
  ["command.dispatch/admin.trust", ["trust/2", "trustResult/2"]],
  ["command.receipt/admin.trust", ["trustResult/2"]],
  ["command.dispatch/admin.icon", ["assignment/2", "assignments/2"]],
  ["command.receipt/admin.icon", ["assignments/2"]],
  ["command.dispatch/admin.name", ["assignment/2", "entries/2"]],
  ["command.receipt/admin.name", ["entries/2"]],
  ["command.dispatch/admin.intake", ["intake/2", "resources/3", "intakeResult/2"]],
  ["command.receipt/admin.intake", ["intakeResult/2"]],
  ["domain.read/admin.hostPolicy", ["facts/1", "facts/3"]],
  ["domain.read/tcp.services", ["thread/3"]],
  ["domain.read/navigation.workspace", ["states/3", "git/4", "threadGitStates/16"]],
  ["domain.read/search.metadata", ["threadFilter/8"]],
  ["command.dispatch/directory.remove", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/directory.remove", ["placementResult/2"]],
  ["command.dispatch/directory.archive", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/directory.archive", ["placementResult/2"]],
  ["command.dispatch/directory.seen", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/directory.seen", ["placementResult/2"]],
  ["command.dispatch/thread.archive", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/thread.archive", ["placementResult/2"]],
  ["command.dispatch/thread.restore", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/thread.restore", ["placementResult/2"]],
  ["command.dispatch/thread.undoArchive", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/thread.undoArchive", ["placementResult/2"]],
  ["command.dispatch/thread.seen", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/thread.seen", ["placementResult/2"]],
  ["command.dispatch/thread.lock", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/thread.lock", ["placementResult/2"]],
  ["command.dispatch/thread.settle", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/thread.settle", ["placementResult/2"]],
  ["command.dispatch/directory.settle", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/directory.settle", ["placementResult/2"]],
  ["command.dispatch/thread.snooze", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/thread.snooze", ["placementResult/2"]],
  ["command.dispatch/thread.undoPlacement", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/thread.undoPlacement", ["placementResult/2"]],
  ["command.dispatch/thread.reorderPins", ["placementInput/3", "placementResult/2"]],
  ["command.receipt/thread.reorderPins", ["placementResult/2"]],
  ["command.dispatch/directory.pin", ["placementInput/2", "placementResult/2"]],
  ["command.receipt/directory.pin", ["placementResult/2"]],
  ["command.dispatch/directory.reorderPins", ["placementInput/3", "placementResult/2"]],
  ["command.receipt/directory.reorderPins", ["placementResult/2"]],
  ["command.dispatch/turn.restart", ["recoverNow/2", "recoveryResult/2"]],
  ["command.receipt/turn.restart", ["recoveryResult/2"]],
  ["command.dispatch/turn.recover", ["recoveryAction/3", "recoveryResult/2"]],
  ["command.receipt/turn.recover", ["recoveryResult/2"]],
  ["command.dispatch/turn.control", ["controlResult/2"]],
  ["command.receipt/turn.control", ["controlResult/2"]],
  ["command.dispatch/agent.stop", ["stopDetails/3", "stoppedAt/2"]],
  ["command.receipt/agent.stop", ["stoppedAt/2"]],
  ["command.dispatch/agent.dismissFailed", ["attempts/2", "dismissedCount/2"]],
  ["command.receipt/agent.dismissFailed", ["dismissedCount/2"]],
  ["command.dispatch/execution.set", ["modeDetails/3", "modeResult/2"]],
  ["command.receipt/execution.set", ["modeResult/2"]],
  ["command.dispatch/execution.queue", ["modeDetails/3", "queuedMode/2"]],
  ["command.receipt/execution.queue", ["queuedMode/2"]],
  ["command.dispatch/execution.cancel", ["modeDetails/2", "modeResult/2"]],
  ["command.receipt/execution.cancel", ["modeResult/2"]],
  ["command.dispatch/runtime.option", ["source/3", "runtimeResult/2"]],
  ["command.receipt/runtime.option", ["runtimeResult/2"]],
  ["command.dispatch/thread.model", ["modelOptions/4", "modelResult/2"]],
  ["command.receipt/thread.model", ["modelResult/2"]],
  ["command.dispatch/approval.decide", ["answer/4", "screenshots/5", "answered/2"]],
  ["command.receipt/approval.decide", ["answered/2"]],
  ["command.dispatch/approval.guardian", ["event/4", "approved/2"]],
  ["command.receipt/approval.guardian", ["approved/2"]],
  ["command.dispatch/queue.cancel", ["queueOptions/3", "queueResult/2"]],
  ["command.receipt/queue.cancel", ["queueResult/2"]],
  ["command.dispatch/queue.release", ["queueOptions/3", "queueResult/2"]],
  ["command.receipt/queue.release", ["queueResult/2"]],
  ["command.dispatch/queue.reorder", ["queueOptions/4", "queueResult/2"]],
  ["command.receipt/queue.reorder", ["queueResult/2"]],
  ["command.dispatch/queue.pause", ["queueOptions/4", "queueResult/2"]],
  ["command.receipt/queue.pause", ["queueResult/2"]],
  ["command.dispatch/thread.compact", ["compactDetails/2", "compactResult/2"]],
  ["command.receipt/thread.compact", ["compactResult/2"]],
  ["command.dispatch/review.pr", ["reviewOptions/3", "reviewResult/2"]],
  ["command.receipt/review.pr", ["reviewResult/2"]],
  ["command.dispatch/review.start", ["reviewOptions/3", "reviewResult/2"]],
  ["command.receipt/review.start", ["reviewResult/2"]],
  ["command.dispatch/review.extended", ["reviewOptions/4", "reviewResult/2"]],
  ["command.receipt/review.extended", ["reviewResult/2"]],
  ["command.dispatch/review.messaging", ["reviewOptions/3", "reviewSource/4", "reviewResult/2"]],
  ["command.receipt/review.messaging", ["reviewResult/2"]],
  ["domain.read/factory.policies", ["fleet/4", "fleetStatus/3"]],
  ["command.dispatch/factory.step", ["dispatch/5", "dispatched/2"]],
  ["command.receipt/factory.step", ["dispatched/2"]],
  ["command.dispatch/factory.autopilot", ["configure/3", "configured/2"]],
  ["command.receipt/factory.autopilot", ["configured/2"]],
  ["domain.read/checkout.discovery", ["authorityQuery/3", "authorityReply/3"]],
  ["command.dispatch/checkout.request", ["authorityAction/5"]],
  ["command.receipt/checkout.request", []],
  ["command.dispatch/checkout.extend", ["authorityAction/2"]],
  ["command.receipt/checkout.extend", []],
  ["command.dispatch/checkout.release", ["authorityAction/1"]],
  ["command.receipt/checkout.release", []],
  ["command.dispatch/checkout.cancel", ["authorityAction/2"]],
  ["command.receipt/checkout.cancel", []],
  ["command.dispatch/checkout.delegate", ["authorityAction/2"]],
  ["command.receipt/checkout.delegate", []],
  ["command.dispatch/outpost.modelSync", ["providers/4", "sync/2"]],
  ["command.receipt/outpost.modelSync", ["sync/2"]],
  ["command.dispatch/outpost.update", ["details/2", "installation/2"]],
  ["command.receipt/outpost.update", ["installation/2"]],
  ["events.subscribe/command", ["durableFiles/4", "reply/2", "sync/2", "installation/2", "placementResult/2",
    "reviewResult/2", "recoveryResult/2", "compactResult/2", "queueResult/2", "dispatched/2", "configured/2",
    "trustResult/2", "assignments/2", "entries/2", "intakeResult/2",
    "controlResult/2", "stoppedAt/2", "dismissedCount/2", "modeResult/2", "queuedMode/2",
    "runtimeResult/2", "modelResult/2", "answered/2", "approved/2"]],
  ["events.subscribe/dashboard", ["access/3", "name/4", "version/5"]],
  ["thread.subscribe/thread", ["status/4"]],
  ["resource.prepare", ["preview/5", "offset/6", "maxBytes/7", "media/3"]],
  ["thread.history", ["desktop/5"]],
]);
