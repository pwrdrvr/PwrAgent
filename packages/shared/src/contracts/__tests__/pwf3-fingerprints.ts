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
      // Strip only the negotiated tail for the historical comparison.
      // The unmodified descriptor is independently pinned in extensions.
      const tail = ["tcp.declareLink", "tcp.stopServer", "todo.change", "operator.respond", "research.apply", "notifications.change",
        "messaging.unbind", "setup.decide", "git.merge"];
      if (key === "events.subscribe/command" && value?.kind === "tagged" && value.name === "tag"
        && tail.every((tag, i) => value.cases.at(i - tail.length)?.[0] === tag)) {
        return { ...value, cases: value.cases.slice(0, -tail.length) };
      }
      if (key === "events.subscribe/command" && value?.kind === "union" && tail.every((tag, i) => {
        const variant = value.variants.at(i - tail.length);
        return variant?.name === "owner receipt lifecycle" && variant.type?.fields?.[10]?.type?.values?.[0] === tag;
      })) {
        return { ...value, variants: value.variants.slice(0, -tail.length) };
      }
      if (key === "resource.prepare" && value?.kind === "union" && value.variants.length === 4
        && value.variants[3].fields?.length === 3 && value.variants[3].fields[0].name === "visualizationPath"
        && value.variants[3].fields[1].key === 9 && value.variants[3].fields[2].key === 10
        && value.variants[3].fields[0].key === 8) {
        return { ...value, variants: value.variants.slice(0, -1) };
      }
      // Keep the published u32 arm of file.push receipts, including nested events.
      if ((key === "command.dispatch/file.push" || key === "command.receipt/file.push" || key === "events.subscribe/command")
        && value?.kind === "union" && value.variants.length === 2
        && value.variants[1].kind === "integer" && value.variants[1].min === 2 ** 32
        && value.variants[1].max === Number.MAX_SAFE_INTEGER) return value.variants[0];
      // Checkout v2 adds a disjoint second result for the authority's
      // queued, rejected and granted outcomes. Pin the entire original arm.
      if (value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "authorityOutcome"
        && (key.includes("/checkout.") || key === "events.subscribe/command")) return value.variants[0];
      if ((key === "domain.read/git.workingState" || key === "domain.read/git.diff" || key === "events.subscribe/git")
        && value?.kind === "union" && value.variants.length === 2) {
        const fields = value.variants[1].fields;
        if (fields?.[1]?.name === "selected" || fields?.[0]?.name === "workspace" || fields?.[0]?.name === "patch"
          || (key === "events.subscribe/git" && fields?.[2]?.name === "thread")) return value.variants[0];
      }
      if (key === "domain.read/git.preflight" && value?.kind === "union"
        && (value.variants[1]?.type?.fields?.[0]?.name === "gitThread"
          || (value.variants.length === 3 && value.variants[2]?.fields?.[1]?.name === "proposal"))) return value.variants[0];
      if ((key.includes("/git.") || key === "events.subscribe/command") && value?.kind === "union"
        && value.variants.length === 2 && ["scheduledCount", "gitThread", "gitPolicy", "gitMerge", "gitAction", "gitResult", "fingerprint", "watchCommand", "automation", "resolutions"].includes(
          value.variants[1].fields?.[0]?.name,
        )) return value.variants[0];
      if ((key.includes("/launchpad.") || key === "events.subscribe/command") && value?.kind === "union" && value.variants.length === 2
        && ["creationKey", "creationStatus", "cancelCreation"].includes(value.variants[1].fields?.[0]?.name)) return value.variants[0];
      if ((key === "command.dispatch/thread.parent" || key === "command.dispatch/thread.order")
        && value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "groupAction") return value.variants[0];
      if (key.startsWith("command.dispatch/factory.") && value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "factoryAction") return value.variants[0];
      if (key === "command.dispatch/pty.close" && value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "backgroundThread") return value.variants[0];
      if (key === "command.dispatch/model.record" && value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "recentScope") return value.variants[0];
      if (key === "command.dispatch/dependency.write" && value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "dependencyMutation") return value.variants[0];
      if (key === "command.dispatch/turn.control" && value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "operation") return value.variants[0];
      if ((key === "command.dispatch/tcp.declareLink" || key === "command.receipt/tcp.declareLink")
        && value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "refusalReason") return value.variants[0];
      if ((key === "command.dispatch/turn.start" || key === "command.receipt/turn.start" || key === "events.subscribe/command")
        && value?.kind === "union" && value.variants.length === 2
        && value.variants[1].fields?.[0]?.name === "refusalReason") return value.variants[0];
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
  ["command.dispatch/tcp.declareLink", ["refusalReason/3"]],
  ["command.receipt/tcp.declareLink", ["refusalReason/3"]],
  ["command.dispatch/file.push", []],
  ["command.receipt/file.push", []],
  ["collection.read/12", ["dependencySelection/3"]],
  ["command.dispatch/admin.peerPolicy", ["assignedRole/4", "sequence/5"]],
  ["command.dispatch/admin.membership", ["declaredRole/3", "assignedRole/2"]],
  ["command.receipt/admin.membership", ["assignedRole/2"]],
  ["command.dispatch/dependency.write", ["dependencyReply/2"]],
  ["command.receipt/dependency.write", ["dependencyReply/2"]],
  // Subscriptions embed the THREAD_LIST descriptor, but only one-shot reads can use knownRange.
  ["collection.read/1", ["projectPicker/4", "archiveLookup/4", "headCommit/19", "mergeProtectionBlocked/36", "viewerCanMergeAsAdmin/37", "knownRange/9", "scheduledReturn/69"]],
  ["events.subscribe/collection", ["projectPicker/4", "archiveLookup/4", "dependencySelection/3", "inspect/4", "inspection/10", "scheduleSelection/3", "action/6", "headCommit/19", "launch/2", "mergeProtectionBlocked/36", "viewerCanMergeAsAdmin/37", "knownRange/9", "scheduledReturn/69"]],
  ["collection.read/10", ["scheduleSelection/3", "action/6"]],
  ["command.dispatch/schedule.cancel", ["nextSteps/3"]],
  ["command.dispatch/schedule.upsert", ["scheduleWrite/5"]],
  ["collection.read/6", ["inspect/4", "inspection/10"]],
  ["collection.read/13", ["desktop/6"]],
  ["directory", ["desktop/6"]],
  ["command.dispatch/turn.start", ["durableFiles/4", "refusalReason/5", "durableFiles/22", "connectImages/23", "messagingOrigin/24", "joinRunning/25", "causalMessagingSource/4", "causalMessagingAmbiguous/5"]],
  ["command.dispatch/todo.action", ["voiceStart/5"]],
  ["command.dispatch/todo.resolve", ["reopen/3"]],
  ["command.dispatch/thread.create", ["stages/14"]],
  ["command.receipt/thread.create", ["stages/6", "stages/14"]],
  ["domain.read/queue.lookup", ["stages/14"]],
  ["command.dispatch/turn.steer", ["messagingOrigin/9", "causalMessagingSource/4", "causalMessagingAmbiguous/5"]],
  ["command.dispatch/turn.queue", ["causalMessagingSource/4", "causalMessagingAmbiguous/5"]],
  ["command.dispatch/queue.edit", ["causalMessagingSource/4", "causalMessagingAmbiguous/5"]],
  ["command.receipt/turn.start", ["durableFiles/4", "refusalReason/5"]],
  ["domain.read/git.status", ["directoryRefresh/2"]],
  ["domain.read/git.pullRequests", ["refreshIntent/4", "pullRefresh/3"]],
  ["events.subscribe/git", []],
  ["domain.read/git.workingState", ["refreshTrigger/4", "scheduled/3"]],
  ["domain.read/git.forge", ["forgeRead/4", "forgeReply/3"]],
  ["domain.read/git.commits", ["unpublished/4", "worktreeCommits/3"]],
  ["domain.read/git.diff", ["unpublished/6", "worktreeDiff/3"]],
  ["domain.read/git.heldWakes", ["detailed/4", "wakeups/3"]],
  ["command.dispatch/git.watch", ["watchResult/2"]],
  ["command.receipt/git.watch", ["watchResult/2"]],
  ["command.dispatch/git.automation", ["configured/2"]],
  ["command.receipt/git.automation", ["configured/2"]],
  ["command.dispatch/git.resolveWake", ["results/2"]],
  ["command.receipt/git.resolveWake", ["results/2"]],
  ["command.dispatch/git.detach", ["provider/3", "detached/2"]],
  ["command.receipt/git.detach", ["detached/2"]],
  ["domain.read/tcp.servers", ["shortLived/3", "shortLived/4"]],
  ["domain.read/navigation.launchpad", ["configuration/3", "configuration/7"]],
  ["domain.read/launchpad.status", ["creationStatus/2"]],
  ["command.dispatch/launchpad.ensure", ["ensure/1", "ensured/2"]],
  ["command.receipt/launchpad.ensure", ["ensured/2"]],
  ["command.dispatch/launchpad.materialize", ["fullAccess/31", "causalMessagingSource/4", "causalMessagingAmbiguous/5", "pwragentOrigin/20", "voiceStart/21"]],
  ["command.dispatch/handoff.send", ["fullAccess/8"]],
  ["command.dispatch/launchpad.manage", ["creationStatus/2"]],
  ["command.receipt/launchpad.manage", ["creationStatus/2"]],
  ["command.dispatch/directory.attach", ["attachment/2", "attachedDirectory/2"]],
  ["command.receipt/directory.attach", ["attachedDirectory/2"]],
  ["command.dispatch/directory.detach", ["detachment/2", "detachedDirectory/2"]],
  ["command.receipt/directory.detach", ["detachedDirectory/2"]],
  ["command.dispatch/thread.parent", ["parentReply/2"]],
  ["command.receipt/thread.parent", ["parentReply/2"]],
  ["command.dispatch/thread.order", ["ordered/2"]],
  ["command.receipt/thread.order", ["ordered/2"]],
  ["command.dispatch/thread.mount", ["mount/3", "mounted/2"]],
  ["command.receipt/thread.mount", ["mounted/2"]],
  ["command.dispatch/thread.collapse", ["collapseDetails/2", "collapseResult/2"]],
  ["command.receipt/thread.collapse", ["collapseResult/2"]],
  ["domain.read/pty.list", ["background/4", "inventory/3"]],
  ["command.dispatch/pty.close", ["terminated/2"]],
  ["command.receipt/pty.close", ["terminated/2"]],
  ["domain.read/git.drift", []],
  ["domain.read/git.plan", []],
  ["command.dispatch/git.expectedBranch", []],
  ["command.receipt/git.expectedBranch", []],
  ["command.dispatch/git.retainDrift", []],
  ["command.receipt/git.retainDrift", []],
  ["command.dispatch/git.switch", []],
  ["command.receipt/git.switch", []],
  ["command.dispatch/git.draft", []],
  ["command.receipt/git.draft", []],
  ["command.dispatch/git.commitPush", []],
  ["command.receipt/git.commitPush", []],
  ["domain.read/git.lock", []],
  ["command.dispatch/git.newWorktree", []],
  ["command.receipt/git.newWorktree", []],
  ["command.dispatch/git.handoff", []],
  ["command.receipt/git.handoff", []],
  ["command.dispatch/git.recreate", []],
  ["command.receipt/git.recreate", []],
  ["command.dispatch/git.moveMain", []],
  ["command.receipt/git.moveMain", []],
  ["command.dispatch/git.remove", []],
  ["command.receipt/git.remove", []],
  ["domain.read/git.preflight", []],
  ["command.dispatch/git.merge", ["voiceCard/4"]],
  ["command.dispatch/git.autoDispatch", ["autoFix/2"]],
  ["command.receipt/git.autoDispatch", ["autoFix/2"]],
  ["command.dispatch/git.cancelDispatch", ["cancellation/2"]],
  ["command.receipt/git.cancelDispatch", ["cancellation/2"]],
  ["command.dispatch/git.dispatch", ["acceptance/2"]],
  ["command.receipt/git.dispatch", ["acceptance/2"]],
  ["command.dispatch/git.squashMerge", ["rememberMethod/4", "method/5", "bypassChecks/6"]],
  ["command.receipt/git.squashMerge", []],
  ["domain.read/usage.activity", ["window/4", "report/3"]],
  ["domain.read/usage.analysis", ["options/3", "report/4"]],
  ["domain.read/output.inspect", ["source/4", "range/3"]],
  ["domain.read/usage.pricing", ["ledger/3", "lineage/4", "pricing/4", "family/5"]],
  ["domain.read/tools.history", ["detail/4", "accounting/3", "coverage/4"]],
  ["domain.read/messaging.destinations", ["lookup/3", "reply/3"]],
  ["command.dispatch/messaging.deliver", ["delivery/3", "reply/2"]],
  ["command.receipt/messaging.deliver", ["reply/2"]],
  ["command.dispatch/admin.launch", ["viewer/2", "launch/2"]],
  ["command.receipt/admin.launch", ["viewer/2"]],
  ["command.dispatch/admin.trust", ["trust/2", "trustResult/2"]],
  ["command.receipt/admin.trust", ["trustResult/2"]],
  ["command.dispatch/admin.icon", ["viewer/2", "assignment/2", "assignments/2"]],
  ["command.receipt/admin.icon", ["viewer/2", "assignments/2"]],
  ["command.dispatch/admin.name", ["viewer/2", "assignment/2", "entries/2"]],
  ["command.receipt/admin.name", ["viewer/2", "entries/2"]],
  ["command.dispatch/admin.intake", ["viewer/2", "intake/2", "resources/3", "intakeResult/2"]],
  ["command.receipt/admin.intake", ["viewer/2", "intakeResult/2"]],
  ["domain.read/admin.workspace", ["viewer/2"]],
  ["domain.read/admin.load", ["observation/1", "viewer/2", "load/3"]],
  ["domain.read/admin.capture", ["observation/1", "viewer/2", "capture/4"]],
  ["domain.read/admin.applications", ["observation/3", "viewer/4", "applications/3"]],
  ["domain.read/messaging.platforms", ["observation/3", "platforms/3"]],
  ["domain.read/admin.hostPolicy", ["facts/1", "facts/3"]],
  ["domain.read/tcp.services", ["thread/3", "declarations/4", "declarations/3"]],
  ["domain.read/thread.admission", ["ownerAdmission/3", "admissionState/4"]],
  ["domain.read/navigation.workspace", ["states/3", "git/4", "threadGitStates/16", "pageIdentity/10", "identity/11", "directoryFields/9", "backends/17", "providers/18", "headCommit/19", "mergeProtectionBlocked/36", "viewerCanMergeAsAdmin/37", "ownerPageBase/11", "ownerPagePatch/12", "scheduledReturn/69"]],
  ["domain.read/search.metadata", ["threadFilter/8", "jump/9", "rankedMetadata/10", "jumpResults/4", "matches/5", "headCommit/19", "mergeProtectionBlocked/36", "viewerCanMergeAsAdmin/37", "scheduledReturn/69"]],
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
  ["command.dispatch/environment.continue", ["environmentRequest/2", "environmentResult/2"]],
  ["command.receipt/environment.continue", ["environmentResult/2"]],
  ["command.dispatch/environment.acknowledge", ["environmentRequest/2", "environmentResult/2"]],
  ["command.receipt/environment.acknowledge", ["environmentResult/2"]],
  ["command.dispatch/environment.run", ["environmentRequest/2", "environmentResult/2"]],
  ["command.receipt/environment.run", ["environmentResult/2"]],
  ["command.dispatch/environment.stop", ["environmentRequest/2", "environmentResult/2"]],
  ["command.receipt/environment.stop", ["environmentResult/2"]],
  ["command.dispatch/environment.set", ["environmentRequest/2", "environmentResult/2"]],
  ["command.receipt/environment.set", ["environmentResult/2"]],
  ["command.dispatch/execution.set", ["modeDetails/3", "modeResult/2", "phoneSettings/4"]],
  ["command.receipt/execution.set", ["modeResult/2", "phoneSettings/6"]],
  ["command.dispatch/execution.queue", ["modeDetails/3", "queuedMode/2"]],
  ["command.receipt/execution.queue", ["queuedMode/2"]],
  ["command.dispatch/execution.cancel", ["modeDetails/2", "modeResult/2"]],
  ["command.receipt/execution.cancel", ["modeResult/2"]],
  ["command.dispatch/runtime.option", ["source/3", "runtimeResult/2"]],
  ["command.receipt/runtime.option", ["runtimeResult/2"]],
  ["command.dispatch/thread.model", ["modelOptions/4", "modelResult/2", "phoneSettings/5"]],
  ["command.receipt/thread.model", ["modelResult/2", "phoneSettings/6"]],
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
  ["command.dispatch/model.record", []],
  ["domain.read/model.recents", ["recentScope/3", "settings/3"]],
  ["domain.read/thread.skills", ["skillRequest/4", "skillListing/3"]],
  ["domain.read/files.recent", ["references/4", "recentFiles/3"]],
  ["domain.read/mcp.connections", ["mcpDetails/3", "connectionPage/3"]],
  ["domain.read/mcp.threadConnections", ["mcpDetails/4", "mcpSelection/3"]],
  ["domain.read/mcp.describe", ["mcpDetails/4", "mcpAuthorizationFailures/5", "mcpEventDiscovery/6", "mcpReport/3"]],
  ["domain.read/mcp.servers", ["mcpDetails/4", "mcpInventory/3"]],
  ["domain.read/mcp.app", ["invocation/2", "mcpDocument/3"]],
  ["command.dispatch/mcp.configure", ["mcpOptions/2", "mcpSelection/2"]],
  ["command.receipt/mcp.configure", ["mcpSelection/2"]],
  ["command.dispatch/mcp.call", ["toolCall/5", "toolReply/2"]],
  ["command.receipt/mcp.call", ["toolReply/2"]],
  ["domain.read/agent.memory", ["memoryRead/3", "memoryResult/3"]],
  ["command.dispatch/agent.writeMemory", ["memoryEdit/3", "memoryVersion/2"]],
  ["command.receipt/agent.writeMemory", ["memoryVersion/2"]],
  ["domain.read/rewind.preview", ["promptTarget/3", "rewindPreview/3"]],
  ["command.dispatch/thread.rewind", ["rewindRequest/3", "rewindResult/2"]],
  ["command.receipt/thread.rewind", ["rewindResult/2"]],
  ["command.dispatch/thread.undoRewind", ["undoDetails/2", "undoneAt/2"]],
  ["command.receipt/thread.undoRewind", ["undoneAt/2"]],
  ["command.dispatch/thread.agent", ["agentEdit/2", "designationResult/2"]],
  ["command.receipt/thread.agent", ["designationResult/2"]],
  ["command.dispatch/admin.reloadMcp", ["viewer/2", "reloadThread/1"]],
  ["command.receipt/admin.reloadMcp", ["viewer/2"]],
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
  ["domain.read/factory.projects", ["projectSelection/3", "catalog/3"]],
  ["domain.read/thread.backends", ["providerQuery/3", "providers/3"]],
  ["domain.read/factory.items", ["peerQuery/4", "peerResult/3"]],
  ["domain.read/factory.prStates", ["peerQuery/4", "peerResult/3"]],
  ["domain.read/factory.policies", ["fleet/4", "fleetStatus/3", "repositories/5", "peerPolicies/4"]],
  ["command.dispatch/factory.step", ["dispatch/5", "dispatched/2", "factoryReply/3"]],
  ["command.receipt/factory.step", ["dispatched/2", "factoryReply/3"]],
  ["command.dispatch/factory.autopilot", ["configure/3", "configured/2", "factoryReply/3"]],
  ["command.receipt/factory.autopilot", ["configured/2", "factoryReply/3"]],
  ["command.dispatch/factory.pr", ["factoryReply/2"]],
  ["command.receipt/factory.pr", ["factoryReply/2"]],
  ["command.dispatch/factory.continuation", ["factoryReply/2"]],
  ["command.receipt/factory.continuation", ["factoryReply/2"]],
  ["command.dispatch/factory.refinery", ["factoryReply/2"]],
  ["command.receipt/factory.refinery", ["factoryReply/2"]],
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
  ["events.subscribe/command", ["stages/6", "stages/14", "viewer/2", "assignedRole/2", "dependencyReply/2", "durableFiles/4", "refusalReason/5", "reply/2", "sync/2", "installation/2", "placementResult/2",
    "reviewResult/2", "recoveryResult/2", "compactResult/2", "rewindResult/2", "undoneAt/2", "designationResult/2", "memoryVersion/2", "mcpSelection/2", "toolReply/2", "queueResult/2", "dispatched/2", "configured/2",
    "trustResult/2", "assignments/2", "entries/2", "intakeResult/2",
    "controlResult/2", "stoppedAt/2", "dismissedCount/2", "modeResult/2", "queuedMode/2",
    "factoryReply/2", "factoryReply/3", "parentReply/2", "mounted/2", "ordered/2", "collapseResult/2",
    "ensured/2", "creationStatus/2", "attachedDirectory/2", "detachedDirectory/2",
    "terminated/2", "watchResult/2", "configured/2", "results/2", "detached/2",
    "autoFix/2", "cancellation/2", "acceptance/2", "environmentResult/2", "runtimeResult/2", "modelResult/2", "answered/2", "approved/2"]],
  ["events.subscribe/dashboard", ["access/3", "name/4", "version/5", "inbox/6"]],
  ["thread.subscribe/thread", ["status/4"]],
  ["thread.describe", ["inspection/6", "inspection/10", "headCommit/19", "mergeProtectionBlocked/36", "viewerCanMergeAsAdmin/37", "scheduledReturn/56", "scheduledReturn/86"]],
  ["search.threads", ["headCommit/19", "mergeProtectionBlocked/36", "viewerCanMergeAsAdmin/37"]],
  ["resource.prepare", ["preview/5", "offset/6", "maxBytes/7", "media/3"]],
  ["thread.history", ["desktop/5", "images/6", "working/7", "earlierRevision/8", "pictures/9", "activity/10", "steps/11"]],
  ["collection.read/2", ["launch/2"]],
]);
