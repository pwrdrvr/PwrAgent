import { array, bool, enumeration as one, literal as lit, optional as opt, struct as row, text, u32, u53, union } from "./pwf3-schema";
import { nullable } from "./pwf3-checkouts";
import { backend, lock, summaryFields } from "./pwf3-navigation-fields";

const id = text(512, 1);
const path = text(4096);
const label = text(32768);
const thread = { backend, threadId: id };
const title = label;
const busy = one("running", "queued", "subthread-working");
const cleanup = array(row({
  worktreePath: opt(path), worktreeState: opt(one("present", "absent")), repositoryPath: opt(path), branch: opt(path),
  removedWorktree: bool, deletedBranch: bool, skippedReason: opt(label), error: opt(label),
  kept: opt(row({ reason: lit("worktree-locked"), worktreePath: path, lockReason: label })),
  blockingThreads: opt(array(row({ ...thread, title: opt(title) }), 1000)), unchanged: opt(bool),
}), 1000);
export const snapshot = row({
  id, ...thread, worktreePath: path, repositoryPath: path, snapshotRef: path, snapshotCommit: id, sourceBranch: opt(path),
  sourceHead: opt(id), createdAt: u53, archivedAt: opt(u53), hibernatedAt: opt(u53), changedFileCount: opt(u53),
  changedBytes: opt(u53), removedOutput: opt(array(path, 1000)), restoredAt: opt(u53),
  detachedFrom: opt(row({ branch: path, head: id, reason: one("in-use", "moved", "missing"), checkedOutAt: opt(path) })),
  restoredCheckoutIdentity: opt(row({ device: id, inode: id, birthtimeNs: id, gitDirectory: path })),
  state: one("present", "archived", "hibernated", "restored", "unavailable"), ignoredFilesExcluded: bool, unavailableReason: opt(label),
});
const key = text(4106, 1);
const directoryKey = key;
const move = union(row({ key, direction: one("up", "down") }), row({ key, anchorKey: key, placement: one("before", "after") }),
  row({ key, keepAtTop: bool }));
const undoToken = opt(id);
const seenUpdatedAt = opt(u53);
export const placement = {
  directory: row({ displayedMembershipRevision: opt(id) }),
  removed: row({ directoryKey, cleanup: opt(cleanup), registrationRetained: opt(lit(true)), skippedBusy: opt(u32) }),
  marked: row({ directoryKey, changedCount: u32 }),
  archive: row({ acceptsRefusal: opt(lit(true)), backgroundCleanup: opt(bool),
    expectedParent: opt(union(lit(false), row({ ...thread, instanceId: opt(id) }))) }),
  archived: row({ ...thread, archivedAt: u53, refusal: opt(busy), cleanup, cleanupPending: opt(bool), threadTitle: opt(title) }),
  restore: row({ expectedArchivedAt: opt(u53) }),
  restored: row({ ...thread, restoredAt: u53, worktrees: opt(array(row({
    worktreePath: path, repositoryPath: opt(path), snapshotRef: opt(path), restored: bool, snapshot: opt(snapshot),
    skippedReason: opt(label), error: opt(label),
  }), 1000)) }),
  lock: row({ note: opt(path) }),
  locked: row({ ...thread, lock: opt(lock), previousLock: opt(lock) }),
  seen: row({ ...thread, seenAt: u53, seenUpdatedAt }),
  settle: row({ seenUpdatedAt }),
  settled: row({ ...thread, settledAt: opt(u53), refusal: opt(busy), undoToken }),
  settleDirectory: row({ threads: opt(array(row({ ...thread, seenUpdatedAt }), 1000)) }),
  settledDirectory: row({ directoryKey, candidates: array(row({ ...thread, title, updatedAt: opt(u53) }), 1000),
    skippedBusy: u32, settled: opt(u32), undoToken }),
  snoozed: row({ ...thread, snoozedUntil: opt(u53), snoozedAt: opt(u53), refusal: opt(lit("in-past")), undoToken }),
  undo: row({ tokens: array(text(36, 36), 1000, 1) }),
  undone: row({ restored: array(row(thread), 1000), skipped: u32 }),
  threadOrder: union(row({ move }), row({ threadKeys: array(key, 4096) })),
  directoryOrder: row({ move: opt(move) }),
  ranks: row({ entries: array(row({ key, rank: id }), 4096) }),
  pin: row({ rank: opt(id) }),
  pinned: row({ directoryKey, pinnedRank: opt(id) }),
};

const child = row({ ...thread, target: union(row({ scope: lit("local") }), row({ scope: lit("remote"), instanceId: id })) });
const summary = row({ id, source: backend, title, ...summaryFields });
const parentRef = row({ ...thread, instanceId: opt(id) });
const remote = row({ ...thread, instanceId: id });
export const parentMutation = union(
  row({ operation: lit("set"), parentThreadId: opt(nullable(id)), parentThreadBackend: opt(nullable(backend)),
    parentThreadInstanceId: opt(nullable(id)), expectedParent: opt(nullable(parentRef)) }),
  row({ operation: lit("validate"), parentThreadId: opt(id), parentBackend: opt(backend), detachFromParent: opt(bool), dryRun: bool }),
);
export const parentReply = union(
  row({ assignment: row({ ...thread, parentThreadId: opt(id), parentThreadBackend: opt(backend), parentThreadInstanceId: opt(id) }) }),
  row({ inspection: union(
    row({ ok: lit(false), error: row({
      code: one("invalid_arguments", "not_found", "peer_unavailable", "forbidden", "unsupported_operation", "project_paused", "internal_error"),
      message: label,
    }) }),
    row({ ok: lit(true), data: row({ mutation: row({
      ...thread, instanceId: opt(id), instanceLabel: opt(label), dryRun: bool,
      changes: array(row({ field: lit("parent"), status: one("applied", "would_apply"), to: opt(nullable(row(thread))) }), 1),
      cleanupPending: opt(bool), notes: opt(array(label, 256)),
    }) }) }),
  ) }),
);
export const mount = row({ summary, instanceLabel: label });
export const childOrder = union(
  row({ threadIds: array(id, 4096) }),
  row({ insertAfter: row({ threadId: id, sourceThreadId: id }) }),
  row({ move: row({ threadId: id, anchorThreadId: id, placement: one("before", "after") }) }),
  row({ archivePromotion: row({
    archived: remote, anchor: remote, expectedParent: nullable(parentRef), expectedChildOrder: array(id, 4096),
    parent: nullable(remote), parentSummary: opt(summary), parentInstanceLabel: opt(label),
    children: array(row({ ref: child, summary, instanceLabel: label }), 4096), dryRun: opt(bool),
  }) }),
);
export const ordered = row({ backend, parentThreadId: id, threadIds: opt(array(id, 4096)) });
