import { array, bool, enumeration as one, literal as lit, optional as opt, struct as row, text, u32, u53, union } from "./pwf3-schema";
import { backend, lock } from "./pwf3-navigation-fields";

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
