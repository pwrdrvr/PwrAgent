import { stat } from "node:fs/promises";
import path from "node:path";
import {
  CHECKOUT_HIBERNATION_CLAUDE_MAX_IDLE_DAYS,
  type DesktopCheckoutHibernationPolicy,
} from "@pwragent/shared/checkout-hibernation-policy";
import {
  type LinkedDirectorySummary,
  type WorktreeSnapshotSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  archiveCandidateProtectionReason,
  CLAUDE_CHECKOUT_KEEP_REASON,
  type ThreadArchiveCandidate,
} from "./thread-archive-sweeper";
import { canonicalWorktreePaths } from "./archive-worktree-references";
import { type CheckoutPathOwners } from "./checkout-path-owners";
import { primaryThreadWorktree } from "./missing-thread-workspace";

const DAY_MS = 86_400_000;

/** How long a settled thread's checkout stays awake, so Undo Settle finds it. */
export const SETTLED_CHECKOUT_HIBERNATION_GRACE_MS = 10 * 60_000;

/** Settle files a thread away: its checkout skips the idle clock once the
 * grace has passed. Any turn start clears `settledAt`, so a settled thread
 * has done no work since. */
export function settledLongEnough({ overlay }: Pick<ThreadArchiveCandidate, "overlay">, now: number): boolean {
  const settledAt = overlay?.settledAt;
  return settledAt !== undefined && Number.isFinite(settledAt) && now - settledAt >= SETTLED_CHECKOUT_HIBERNATION_GRACE_MS;
}

const MAX_NATIVE_ANCESTOR_DEPTH = 32;

function isPinnedCandidate({ thread, overlay }: Pick<ThreadArchiveCandidate, "thread" | "overlay">): boolean {
  return Boolean(thread.isPinned || overlay?.pinnedRank !== undefined);
}

/**
 * Whether `candidate` is settled past Undo's grace for shared-checkout
 * co-ownership. A provider native sub-agent (`codexNativeSubAgent`) is not an
 * ordinary sub-thread, so Settle on its parent does not stamp `settledAt` on
 * it; when its owning parent is present and settled past grace, the native
 * child inherits that settled state while still keeping its own busy/status
 * protections.
 */
function coOwnerSettledLongEnough(
  candidate: ThreadArchiveCandidate,
  now: number,
  candidateByKey?: (key: string) => ThreadArchiveCandidate | undefined,
): boolean {
  if (isPinnedCandidate(candidate)) return false;
  if (settledLongEnough(candidate, now)) return true;
  if (!candidateByKey) return false;
  const seen = new Set<string>([buildThreadIdentityKey(candidate.thread.source, candidate.thread.id)]);
  let current: ThreadArchiveCandidate | undefined = candidate;
  for (let depth = 0; depth < MAX_NATIVE_ANCESTOR_DEPTH && current; depth += 1) {
    const parentId = current.thread.codexNativeSubAgent?.parentThreadId;
    if (!parentId) return false;
    const parentKey = buildThreadIdentityKey(current.thread.source, parentId);
    if (seen.has(parentKey)) return false;
    seen.add(parentKey);
    const parent = candidateByKey(parentKey);
    if (!parent || isPinnedCandidate(parent)) return false;
    if (settledLongEnough(parent, now)) return true;
    current = parent;
  }
  return false;
}

/**
 * Whether a non-archived co-owner of `worktreePath` blocks a settled owner
 * from hibernating the shared checkout. Every co-owner must itself be settled
 * past Undo's grace and clear of every hibernation protection (not busy, not
 * kept awake, not pinned, no active watches/subagents/pending work, no pending
 * archive restore snapshot, and no unregistered external-ownership veto).
 */
export function coOwnerBlocksSharedHibernation(
  coOwner: ThreadArchiveCandidate,
  worktreePath: string,
  now: number,
  busy: boolean,
  candidateByKey?: (key: string) => ThreadArchiveCandidate | undefined,
): boolean {
  if (coOwner.unreadable || coOwner.overlay?.keepCheckoutAwake || busy) return true;
  if (!coOwnerSettledLongEnough(coOwner, now, candidateByKey)) return true;
  const externalVeto = [...coOwner.thread.linkedDirectories, ...coOwner.overlay?.extraLinkedDirectories ?? []]
    .some((directory) =>
      directory.worktreeOwnership === "external"
      && samePath(directory.worktreePath ?? directory.path, worktreePath)
      && !(coOwner.managedWorktreePath && samePath(coOwner.managedWorktreePath, worktreePath)));
  if (externalVeto) return true;
  const protection = archiveCandidateProtectionReason(coOwner, {
    allowPinned: true,
    ignoreClaudeCheckoutOwnership: true,
  });
  if (protection) return true;
  if (!Number.isFinite(coOwner.thread.updatedAt) || (coOwner.thread.updatedAt ?? 0) <= 0) return true;
  if (coOwner.thread.source === "claude"
    && now - checkoutHibernationLastActivity(coOwner) > CHECKOUT_HIBERNATION_CLAUDE_MAX_IDLE_DAYS * DAY_MS) {
    return true;
  }
  const snapshot = snapshotForPath(coOwner.overlay?.worktreeSnapshots, worktreePath);
  if (snapshot?.state === "archived" && snapshot.restoredAt === undefined) return true;
  return false;
}

type SharedGroupBlockCacheEntry = {
  epoch: number;
  now: number;
  isBusy: (candidate: ThreadArchiveCandidate) => boolean;
  /** Number of non-archived owners of the path that block shared hibernation. */
  blockerCount: number;
  /** Set when `blockerCount === 1`, so only that owner could see 0 *other* blockers. */
  soleBlockerKey?: string;
};

const sharedGroupBlockCache = new WeakMap<
  CheckoutPathOwners<ThreadArchiveCandidate>,
  Map<string, SharedGroupBlockCacheEntry>
>();

function computeSharedGroupBlockers(
  owners: CheckoutPathOwners<ThreadArchiveCandidate>,
  canonicalPath: string,
  allOwners: ReadonlyMap<string, ThreadArchiveCandidate>,
  now: number,
  isBusy: (coOwner: ThreadArchiveCandidate) => boolean,
): { blockerCount: number; soleBlockerKey?: string } {
  let blockerCount = 0;
  let soleBlockerKey: string | undefined;
  const byKey = (key: string) => owners.get(key);
  for (const [ownerKey, owner] of allOwners) {
    if (coOwnerBlocksSharedHibernation(owner, canonicalPath, now, isBusy(owner), byKey)) {
      blockerCount += 1;
      if (blockerCount === 1) soleBlockerKey = ownerKey;
      else {
        soleBlockerKey = undefined;
        // Once two distinct owners block, every member of the group has at
        // least one other blocker; scanning the rest changes nothing.
        break;
      }
    }
  }
  return { blockerCount, ...(soleBlockerKey ? { soleBlockerKey } : {}) };
}

function readSharedGroupBlockers(
  owners: CheckoutPathOwners<ThreadArchiveCandidate>,
  canonicalPath: string,
  allOwners: ReadonlyMap<string, ThreadArchiveCandidate>,
  now: number,
  isBusy: (coOwner: ThreadArchiveCandidate) => boolean,
  useCache: boolean,
): { blockerCount: number; soleBlockerKey?: string } {
  if (!useCache) {
    return computeSharedGroupBlockers(owners, canonicalPath, allOwners, now, isBusy);
  }
  let byPath = sharedGroupBlockCache.get(owners);
  const cached = byPath?.get(canonicalPath);
  const epoch = owners.cacheEpoch;
  if (cached && cached.epoch === epoch && cached.now === now && cached.isBusy === isBusy) return cached;
  const computed = computeSharedGroupBlockers(owners, canonicalPath, allOwners, now, isBusy);
  const entry: SharedGroupBlockCacheEntry = { epoch, now, isBusy, ...computed };
  if (!byPath) {
    byPath = new Map();
    sharedGroupBlockCache.set(owners, byPath);
  }
  byPath.set(canonicalPath, entry);
  return entry;
}

/**
 * Decides whether `worktreePath` is blocked by sharing with another thread,
 * and returns the settled co-owners that will hibernate together with
 * `candidate` when every co-owner is settled past grace and unprotected.
 *
 * Unsettled shared checkouts always stay awake (`shared: true`), so two
 * merely idle unsettled threads never hibernate out from under each other.
 * When the whole shared group is settled (such as a parent and its
 * same-worktree sub-threads after Settle), they hibernate together and
 * record the recovery snapshot on every member.
 *
 * Memoized per `(owners, worktreePath)` when `now`, `isBusy`, and
 * `owners.cacheEpoch` match across a synchronous pass, keeping `k` co-owners
 * on one checkout `O(k)` instead of `O(k²)`. Pass `useCache: false` on
 * pre-removal rechecks so live `isBusy` state is always re-evaluated.
 */
export function resolveSharedHibernationCoOwners(
  candidate: ThreadArchiveCandidate,
  worktreePath: string,
  owners: CheckoutPathOwners<ThreadArchiveCandidate>,
  now: number,
  isBusy: (coOwner: ThreadArchiveCandidate) => boolean,
  options: { includeCoOwners?: boolean; useCache?: boolean } = {},
): { shared: boolean; coOwners: ThreadArchiveCandidate[] } {
  const canonicalPath = path.resolve(worktreePath);
  const allOwners = owners.ownersAt(canonicalPath);
  if (!allOwners || allOwners.size === 0) return { shared: false, coOwners: [] };
  const candidateKey = buildThreadIdentityKey(candidate.thread.source, candidate.thread.id);
  const hasOthers = allOwners.size > 1 || !allOwners.has(candidateKey);
  if (!hasOthers) return { shared: false, coOwners: [] };
  if (isPinnedCandidate(candidate) || !settledLongEnough(candidate, now)) {
    return { shared: true, coOwners: [] };
  }
  const summary = readSharedGroupBlockers(
    owners,
    canonicalPath,
    allOwners,
    now,
    isBusy,
    options.useCache !== false,
  );
  const blockedByOther = summary.blockerCount >= 2
    || (summary.blockerCount === 1 && summary.soleBlockerKey !== candidateKey);
  if (blockedByOther) return { shared: true, coOwners: [] };
  if (options.includeCoOwners === false) return { shared: false, coOwners: [] };
  const others: ThreadArchiveCandidate[] = [];
  for (const [ownerKey, owner] of allOwners) {
    if (ownerKey !== candidateKey) others.push(owner);
  }
  return { shared: false, coOwners: others };
}

export function isArchivedCheckoutCandidate({ thread, overlay }: Pick<ThreadArchiveCandidate, "thread" | "overlay">): boolean {
  return thread.archivedAt !== undefined || overlay?.archiveTombstonedAt !== undefined
    || overlay?.archiveRetentionStartedAt !== undefined;
}

/** A view acknowledgement is conversation activity for archiving, but does
 * not use the checkout. Inspecting a kept thread must not postpone its
 * hibernation again. Actual work and restores still restart the idle clock. */
export function checkoutHibernationLastActivity({ thread, overlay }: ThreadArchiveCandidate): number {
  return Math.max(thread.updatedAt ?? 0, overlay?.archiveRestoredAt ?? 0,
    ...(overlay?.worktreeSnapshots ?? thread.worktreeSnapshots ?? []).map((snapshot) => snapshot.restoredAt ?? 0));
}

/** Keep reasons the hibernation pass reports. Tests and the sweep summary
 * share these strings. */
export const HIBERNATION_KEEP_REASONS = {
  off: "Hibernation is off",
  keptAwake: "Kept awake",
  noWorktree: "No worktree checkout",
  borrowed: CLAUDE_CHECKOUT_KEEP_REASON,
  outsideRoot: "Checkout outside PwrAgent's and Codex's worktrees",
  alreadyHibernated: "Already hibernated",
  archiveRestorePending: "Archive restore not finished",
  activityUnknown: "Activity unknown",
  claudeSessionAge: "Claude session may have expired",
  recentlyActive: "Recently active",
  busy: "Busy",
  shared: "Shared with another thread",
} as const;

/** What the registry knows about a candidate that the thread row does not
 * say. `hibernationKeepReason` reads these last, after every rule the thread
 * row decides, so a provider may compute them on read (getters): most
 * candidates are kept before either is needed. */
export type HibernationContext = {
  /** A turn, queued message, pending request, lifecycle mutation or running
   * environment action. */
  busy: boolean;
  /** Another non-archived thread lists the same checkout. */
  sharedPath: boolean;
};

export type HibernationTarget = {
  directory: LinkedDirectorySummary & { worktreePath: string };
  worktreePath: string;
  repositoryPath: string;
};

function samePath(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right);
}

function snapshotTime(snapshot: WorktreeSnapshotSummary): number {
  return snapshot.hibernatedAt ?? snapshot.archivedAt ?? snapshot.restoredAt ?? snapshot.createdAt;
}

/** The newest snapshot record for a checkout path. Snapshot ids are per path. */
export function snapshotForPath(
  snapshots: readonly WorktreeSnapshotSummary[] | undefined,
  worktreePath: string,
): WorktreeSnapshotSummary | undefined {
  return [...snapshots ?? []]
    .filter((snapshot) => samePath(snapshot.worktreePath, worktreePath))
    .sort((left, right) => snapshotTime(right) - snapshotTime(left))[0];
}

/** Providers can report a subdirectory or an alias. After removal, only
 * surviving parents can tell us which checkout the working directory was in. */
export async function findHibernatedSnapshotForCwd(
  snapshots: readonly WorktreeSnapshotSummary[],
  cwd: string,
  hasHandoff: boolean,
  canonical = canonicalWorktreePaths(),
): Promise<WorktreeSnapshotSummary | undefined> {
  const exact = snapshotForPath(snapshots, cwd);
  if (exact) return exact.state === "hibernated" ? exact : undefined;
  if (!snapshots.some((snapshot) => snapshot.state === "hibernated")) return undefined;

  const workspacePath = await canonical(cwd).catch(() => undefined);
  if (!workspacePath) return undefined;
  const byPath = new Map<string, WorktreeSnapshotSummary>();
  for (const snapshot of snapshots) {
    const root = await canonical(snapshot.worktreePath).catch(() => undefined);
    if (!root) continue;
    const prior = byPath.get(root);
    if (!prior || snapshotTime(snapshot) > snapshotTime(prior)) byPath.set(root, snapshot);
  }
  const match = byPath.get(workspacePath);
  // A committed handoff already identifies its root, even if it is missing.
  if (match || hasHandoff) return match?.state === "hibernated" ? match : undefined;
  for (let parent = path.dirname(workspacePath); parent !== path.dirname(parent); parent = path.dirname(parent)) {
    const snapshot = byPath.get(parent);
    if (!snapshot) continue;
    if (snapshot.state !== "hibernated") return undefined;
    try {
      await stat(parent);
      return undefined;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? snapshot : undefined;
    }
  }
  return undefined;
}

/** The hibernated snapshot of the thread's working checkout, if any. */
export function hibernatedSnapshotFor(candidate: Pick<ThreadArchiveCandidate, "thread" | "overlay">): WorktreeSnapshotSummary | undefined {
  const directory = primaryThreadWorktree(candidate.thread);
  if (!directory) return undefined;
  const snapshot = snapshotForPath(candidate.overlay?.worktreeSnapshots ?? candidate.thread.worktreeSnapshots, directory.worktreePath);
  return snapshot?.state === "hibernated" ? snapshot : undefined;
}

/** The thread's working worktree. Location is not an ownership signal; the
 * subsequent Git probe must establish a linked checkout, never a primary. */
export function hibernationTarget(candidate: Pick<ThreadArchiveCandidate, "thread" | "overlay" | "managedWorktreePath">): HibernationTarget | { keep: string } {
  const directory = primaryThreadWorktree(candidate.thread);
  if (!directory) return { keep: HIBERNATION_KEEP_REASONS.noWorktree };
  if (directory.worktreeOwnership === "external"
    && (!candidate.managedWorktreePath || !samePath(directory.worktreePath, candidate.managedWorktreePath))) {
    return { keep: HIBERNATION_KEEP_REASONS.borrowed };
  }
  return { directory, worktreePath: directory.worktreePath, repositoryPath: directory.path };
}

/**
 * Why the policy keeps a candidate's checkout, or undefined when it may be
 * hibernated. This is the thread-level half; the Git probe of the checkout
 * itself (`inspectHibernationWorkspace`) runs only when this passes.
 *
 * Archive's protections apply, except that a pinned thread may hibernate:
 * it stays listed and pinned, only its checkout goes.
 */
export function hibernationKeepReason(
  candidate: ThreadArchiveCandidate,
  now: number,
  policy: DesktopCheckoutHibernationPolicy,
  context: HibernationContext,
): string | undefined {
  const { thread, overlay } = candidate;
  if (!policy.enabled) return HIBERNATION_KEEP_REASONS.off;
  const archived = isArchivedCheckoutCandidate(candidate);
  // Keep it awake: the operator's own exemption, until they turn it off.
  if (overlay?.keepCheckoutAwake) return HIBERNATION_KEEP_REASONS.keptAwake;
  const protection = archiveCandidateProtectionReason(candidate, { allowPinned: true, allowOwnedClaudeWorktree: true });
  if (protection) return protection;
  const target = hibernationTarget(candidate);
  if ("keep" in target) return target.keep;
  const snapshot = snapshotForPath(overlay?.worktreeSnapshots, target.worktreePath);
  if (snapshot?.state === "hibernated") return HIBERNATION_KEEP_REASONS.alreadyHibernated;
  // A snapshot record is per path. One an archive wrote and no restore has
  // finished is the only copy of that work; never overwrite it.
  if (snapshot?.state === "archived" && snapshot.restoredAt === undefined) return HIBERNATION_KEEP_REASONS.archiveRestorePending;
  if (!Number.isFinite(thread.updatedAt) || (thread.updatedAt ?? 0) <= 0) return HIBERNATION_KEEP_REASONS.activityUnknown;
  const idle = now - checkoutHibernationLastActivity(candidate);
  // Claude Code may have deleted an old session, and restoring its checkout
  // would not bring an active conversation back. An archived conversation
  // already has that lifecycle state; it does not require a live SDK session
  // to reclaim its idle checkout.
  if (!archived && thread.source === "claude" && idle > CHECKOUT_HIBERNATION_CLAUDE_MAX_IDLE_DAYS * DAY_MS) {
    return HIBERNATION_KEEP_REASONS.claudeSessionAge;
  }
  if (idle < policy.idleDays * DAY_MS && !settledLongEnough(candidate, now)) return HIBERNATION_KEEP_REASONS.recentlyActive;
  if (context.busy) return HIBERNATION_KEEP_REASONS.busy;
  if (context.sharedPath) return HIBERNATION_KEEP_REASONS.shared;
  return undefined;
}
