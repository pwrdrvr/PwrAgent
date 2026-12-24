import { backend } from "./pwf3-navigation-fields";
import { array, bool, enumeration as one, integer, literal as lit, optional as opt, refine, struct as row,
  text, u32, u53, union, type Schema } from "./pwf3-schema";
import type { ManageThreadDependenciesResponse, ThreadDependency } from "./thread-dependencies";

const id = text(1024, 1);
const label = text(4096);
const body = text(32768);
const remote = row({ scope: lit("remote"), instanceId: id });
const thread = { backend, threadId: id };
const source = row({ ownerId: id, requestId: id, connectionId: opt(id), surfaceSelector: opt(label), instanceId: opt(id) });
const provenance = { causalMessagingSource: opt(source), causalMessagingAmbiguous: opt(bool) };
const failure = row({
  turnId: id, message: body, category: one("refusal", "error"), occurredAt: opt(u53),
  errorCode: opt(union(label, integer(-2147483648, 2147483647))), codexErrorInfo: opt(body), httpStatusCode: opt(u32),
});
// External waits use the empty thread ID. A registration itself and a
// condition on another thread must still identify a real thread.
const condition = refine(row({
  backend, threadId: text(1024), when: one("turn_completed", "pr_attached", "ci_passed", "pr_merged", "pr_terminal", "marked_done",
    "compaction_completed", "ci_run", "local_file", "resource_checkout", "merge_build"),
  turnId: opt(id), prUrl: opt(label), headSha: opt(id), title: opt(label), subject: opt(label), target: opt(remote),
  ciRun: opt(row({ url: label, on: opt(array(one("approval_gate", "job_failed", "finished"), 3)),
    environments: opt(array(label, 8)) })),
  localFile: opt(row({ path: label, since: u53, exitPath: opt(label) })),
  resourceCheckout: opt(row({ resourceId: id, requestKey: id })),
}), "dependency subject", value => !!value.threadId || (value.when === "marked_done" && !!value.subject)
  || (value.when === "ci_run" && !!value.ciRun) || (value.when === "local_file" && !!value.localFile)
  || (value.when === "resource_checkout" && !!value.resourceCheckout));
const observation = {
  error: opt(body), errorCode: opt(id), errorChecks: opt(u32), failingSince: opt(u53), checkedAt: u53,
};
const counts = { total: u32, passed: u32, failed: u32, running: u32, queued: u32, skipped: u32 };
const evidence = row({
  turnError: opt(failure), condition, state: one("waiting", "satisfied", "failed"), reason: body, prUrl: opt(label),
  headSha: opt(id), observedAt: u53, markedDoneBy: opt(id), notifiedAt: opt(u53),
  hold: opt(row({ note: label, blockedOn: opt(lit("operator")), heldBy: id, heldAt: u53 })),
  prerequisiteActivity: opt(row({ working: bool, lastTurnEndedAt: opt(u53) })),
  ciRun: opt(row({
    runId: u53, name: opt(label), status: id, conclusion: opt(id), attempt: opt(u32), headSha: opt(id), branch: opt(label),
    gates: opt(array(row({ environment: label, environmentId: opt(u53), reviewers: array(label, 128),
      waitTimerMinutes: opt(u32) }), 128)),
    jobs: opt(row({ ...counts, waiting: u32 })),
    failedJobs: opt(array(row({ name: label, url: label, failedStep: opt(label) }), 128)), ...observation,
  })),
  mergeBuild: opt(row({
    mergeCommitSha: opt(id), baseBranch: opt(label), mergedAt: opt(u53), status: one("unknown", "no_checks", "running", "completed"),
    conclusion: opt(one("success", "failure", "cancelled")), checks: opt(row({ ...counts, cancelled: u32 })),
    failedChecks: opt(array(row({ name: label, url: label, githubCheckSuiteId: opt(u53),
      workflowRun: opt(row({ url: label, name: opt(label), event: opt(id) })) }), 128)),
    followedSha: opt(id), followedAt: opt(u53), follows: opt(u32), ...observation,
  })),
});
const options = {
  continuation: opt(body), repeat: opt(bool), deliver: opt(one("agent", "operator")), handoff: opt(bool),
  steps: opt(array(label, 12)), holdMerge: opt(bool), wakeOn: opt(lit("failure")), coalesceWindowMs: opt(integer(0, 300000)),
};
const mode = one("all", "any");
const onFailure = one("notify", "wait");
export const dependency: Schema<ThreadDependency> = row({
  id, ...thread, conditions: array(condition, 256), mode, onFailure, ...options, ...provenance,
  compaction: opt(row({ itemId: id, turnId: id, completedItemIds: array(id, 512) })), automatic: opt(bool),
  status: one("waiting", "ready", "dispatching", "delivered", "cancelled", "dismissed"), outcome: opt(one("success", "failure")),
  evidence: array(evidence, 256), createdAt: u53, updatedAt: u53, turnId: opt(id), todoId: opt(id),
  error: opt(body), admission: opt(body), dispatchOwnerPid: opt(u32), supersededBy: opt(id),
});
const peer = row({ dependency, owner: union(remote, row({ scope: lit("local") })) });
const metadata = {
  turnSnapshot: opt(row({
    activeTurnId: opt(id), turns: array(row({ id, status: opt(one("in_progress", "completed", "failed", "cancelled", "interrupted")),
      error: opt(failure) }), 4096), ended: opt(one("settled", "archived")), ancestors: opt(array(row(thread), 256)),
  })),
  recoveryProtection: opt(row({ attemptsInWindow: u32, attemptsInTurn: opt(u32), cooldownUntil: opt(u53), suspendedAt: opt(u53) })),
  dependents: opt(array(dependency, 1024)), peerDependents: opt(array(peer, 1024)), peerActive: opt(array(peer, 1024)),
  mergeHolds: opt(array(dependency, 1024)),
};
export const dependencyMetadata = row(metadata);
export const dependencyReply: Schema<ManageThreadDependenciesResponse> = row({ dependencies: array(dependency, 1024), ...metadata });
export const dependencySelection = row({
  action: one("list", "active", "read_turn"), backend: opt(backend), threadId: opt(id), turnId: opt(id),
  compareTurnIds: opt(array(id, 1024)), pullRequest: opt(label), includeActivity: opt(bool), includeHistory: opt(bool),
  limit: opt(integer(1, 100)), brief: opt(bool),
});
export const dependencyMutation = row({
  action: one("create", "cancel", "dismiss", "mark_done", "hold", "record_notice", "check_notices"),
  conditions: opt(array(condition, 256)), mode: opt(mode), onFailure: opt(onFailure), ...options,
  dependencyId: opt(id), dependencyIds: opt(array(id, 256)), conditionIndex: opt(u32), note: opt(label),
  blockedOn: opt(lit("operator")), brief: opt(bool), provenance: opt(row(provenance)),
});
