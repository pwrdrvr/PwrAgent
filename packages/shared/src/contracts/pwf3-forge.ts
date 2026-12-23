import { snapshot } from "./pwf3-placement";
import { backend, directory } from "./pwf3-navigation-fields";
import { array, bool, enumeration as one, integer, literal as lit, optional as opt, struct as row, tagged, text, u32, u53, union } from "./pwf3-schema";

const id = text(1024, 1);
const label = text(4096);
const body = text(64 * 1024);
const thread = { backend, threadId: id };
const rule = { repository: id, label: opt(label) };
export const automationSettings = row({
  paused: bool, pausedAt: opt(u53), autoFixMergeConflicts: bool, autoFixCiFailures: bool, prWatches: bool,
  mergeBuildWatches: opt(one("default", "on", "off")), prOffers: bool, neverMerge: opt(lit(true)),
  mergeBranches: opt(array(label, 256)), handsOff: opt(array(row(rule), 512)), refuseThreadMessages: bool,
  wakeupPolicy: one("hold", "discard"),
});
export const heldWake = row({
  entryId: id, ...thread, threadTitle: opt(label), source: one("monitor", "dependency", "other"), summary: body, createdAt: u53,
});
export const resolveWake = row({ entryId: id, ...thread, action: one("send", "discard") });

export const watchCommand = tagged("action", 1, [
  ["history", row({ action: lit("history"), limit: opt(integer(1, 20)) })],
  ["cancel", row({ action: lit("cancel"), watchId: id })],
  ["watch", row({ action: lit("watch"), prUrl: label })],
]);
const event = one("success", "failure", "merged", "closed");
const ref = { prKey: id, prUrl: label, prNumber: u32 };
const pull = { ...ref, prTitle: opt(label) };
const summary = {
  watchId: id, ...thread, ...pull, headSha: id, notifyOn: array(event, 4), createdAt: u53, failureHandledByAutoFix: bool,
  kind: opt(one("checks", "terminal")), baseline: opt(row({
    outcome: one("success", "failure"), observedAt: u53, failedCheckUrl: opt(label), rerunRequestedAt: opt(u53), runAttempt: opt(u53),
  })),
  runAttempt: opt(u53), runId: opt(u53), createdBy: opt(one("agent", "operator")), followedFrom: opt(id),
  causalMessagingSource: opt(row({ ownerId: id, requestId: id, connectionId: opt(id), surfaceSelector: opt(label), instanceId: opt(id) })),
  causalMessagingAmbiguous: opt(bool),
};
const watch = row(summary);
const automationStatus = row({
  backgroundPollingEnabled: bool, autoFixAllowed: bool, autoFixEnabled: bool, autoFixActive: bool,
  autoFixPending: opt(row({
    fingerprint: id, ...pull, failedCheckUrl: opt(label), headSha: id, eventKinds: array(one("ci-failure", "merge-conflict"), 2),
    createdAt: u53, scheduledAt: u53,
  })),
  watches: opt(array(watch, 256)), reviewReadiness: opt(array(row({
    prUrl: label, prNumber: u32, readiness: label, headSha: opt(id), reviewed: bool, reviewId: opt(id), openFindings: opt(u32),
  }), 256)),
  forgeAutomation: opt(row({
    project: label, handsOff: array(row(rule), 512), pullRequests: array(row({
      url: label, labels: opt(array(label, 256)), handsOff: opt(row({ ...rule, matchedLabel: opt(label) })), autoFixOff: opt(lit(true)),
    }), 256),
  })),
  guidance: body,
});
const terminal = row({
  outcome: one("merged", "closed"), ...pull, baseBranch: opt(label), headSha: opt(id),
  mergeMethod: opt(one("merge", "squash", "rebase", "unknown")), mergeMethodEvidence: opt(body),
  mergeCommitSha: opt(id), mergedBy: opt(label), mergedAt: opt(label), closedBy: opt(label), closedAt: opt(label),
  detailsUnavailableReason: opt(body),
});
export const watchResult = union(
  row({ ok: lit(false), error: row({
    code: one("not_found", "federation_unsupported", "invalid_arguments", "forbidden", "project_paused"), message: body,
  }) }),
  row({
    ok: lit(true), active: opt(array(watch, 256)), cancelled: opt(bool),
    autoFix: opt(array(row({
      ...thread, prKey: id, state: one("active", "paused", "handled_by_other_thread"),
      handledBy: opt(row({ ...thread, title: opt(label) })), prEnded: opt(one("merged", "closed")),
    }), 256)),
    history: opt(array(row({
      ...summary, status: one("dispatched", "superseded", "cancelled", "failed"), updatedAt: u53,
      endedReason: opt(one("woke", "another_thread_woke", "moved", "head_changed", "cancelled_by_operator", "cancelled_by_agent",
        "detached", "archived", "covered_by_auto_fix", "pr_merged", "pr_closed", "pr_dequeued", "failed")),
      wokeOn: opt(event), movedTo: opt(id),
    }), 20)),
    watch: opt(row({
      watch: opt(watch), terminalWatch: opt(watch), autoAttached: opt(row({ ...ref, provider: id, org: id, repo: id })),
      currentOutcome: opt(event), terminal: opt(terminal), coveredByAutoFix: array(event, 4), prAutomation: automationStatus,
      armed: bool, reason: one("armed", "already_armed", "outcome_already_final", "pr_terminal"), message: body,
    })),
  }),
);

const refusal = {
  ok: lit(false), message: body, reason: one("busy", "locked", "no_checkout", "dirty", "unknown_branch", "branch_in_use",
    "detached", "no_remote", "unknown_remote", "conflicted", "message_required", "nothing_to_push", "invalid", "failed",
    "unsupported", "forbidden"),
};
export const branchDrift = row({ ...thread, expectedBranch: opt(id), observedBranch: opt(id), drifted: bool, checkedAt: u53 });
export const updatedBranch = row({ ...thread, branch: id, updatedAt: u53 });
export const retainedBranch = row({ ...thread, expectedBranch: id, observedBranch: id, retainedAt: u53 });
export const switchedBranch = union(row(refusal), row({ ok: lit(true), branch: id, switched: bool }));
export const commitPlan = union(row(refusal), row({
  ok: lit(true), branch: opt(id), defaultBranch: opt(id), upstream: opt(row({ remote: id, branch: id })),
  remotes: array(row({ name: id, url: opt(label), unpushedCommits: u32 }), 256), defaultRemote: opt(id),
  changedFiles: u32, conflictedFiles: u32,
}));
export const draftedMessage = union(row(refusal), row({ ok: lit(true), message: body }));
export const pushResult = union(row({ ...refusal, commit: opt(id) }),
  row({ ok: lit(true), branch: id, remote: id, commit: opt(id) }));

const path = text(4096, 1);
const lock = row({ reason: lit("worktree-locked"), worktreePath: path, lockReason: body });
export const lockState = row({ worktreePath: path, lock: opt(lock), recentBranches: opt(array(id, 256)) });
export const removal = row({ ...thread, worktreePath: path, approvedLockReason: body });
export const removed = union(
  row({ status: lit("removed"), worktreePath: path }),
  row({ status: lit("kept"), worktreePath: path, reason: body, kept: opt(lock) }),
  row({ status: lit("failed"), worktreePath: path, message: body }),
);
const direction = one("local-to-worktree", "worktree-to-local", "worktree-to-worktree", "to-project");
const strategy = opt(one("move-branch", "detached-changes", "new-branch"));
export const handoff = row({
  direction, strategy, targetPath: opt(path), repositoryPath: opt(path), sourcePath: opt(path),
  sourceBranch: opt(id), leaveLocalBranch: opt(id), leaveSourceBranch: opt(id), newBranchName: opt(id),
  baseRef: opt(id), approvedLockReason: opt(body),
});
const stash = row({ ref: opt(label), message: body, path, applied: bool, dropped: bool });
const completion = { branch: opt(id), warnings: array(body, 256), completedAt: u53 };
const checkout = { ...thread, ...completion, linkedDirectory: directory, repositoryPath: path };
export const handedOff = row({
  ...checkout, direction, strategy, workMode: one("local", "worktree"), baseSha: opt(id), targetPath: path,
  archivedSourceWorktree: opt(snapshot), keptSourceWorktree: opt(lock), sourceStash: opt(stash), destinationStash: opt(stash),
});
export const moved = row({ ...checkout, archivedWorktree: opt(snapshot), keptWorktree: opt(lock) });
const steps = array(row({
  id: one("check-path", "clear-record", "find-checkpoint", "add-worktree", "apply-checkpoint"),
  status: one("done", "skipped", "failed"), detail: opt(body),
}), 64);
export const recreated = union(
  row({ status: lit("recreated"), ...thread, worktreePath: path, steps, ...completion, checkpoint: opt(row({
    snapshotCommit: id, restored: bool, changedFileCount: opt(u53),
  })) }),
  row({ status: lit("failed"), ...thread, worktreePath: path, steps, branch: opt(id), branchCheckedOutAt: opt(path),
    reason: one("repository-missing", "branch-moved", "path-occupied", "record-locked", "checkpoint-missing",
      "branch-missing", "branch-checked-out"), message: body }),
);
