import path from "node:path";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { type AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import {
  linkedDirectoryWorktreePath,
} from "./linked-directory-identity";
import {
  readNonEmptyString,
  readRecord,
} from "./backend-registry-notification-values";
import {
  type ArchiveCleanupMetadata,
  type ArchivedWorktreeRepairReport,
} from "./backend-registry-types";
import { canonicalWorktreePaths } from "./archive-worktree-references";

export class AutomaticArchiveCancelledError extends Error {}

/** A hibernation check failed again just before removal. */
export class CheckoutHibernationKeptError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** Rows per page, and pages, of admission's incremental provider read. More
 * changes than this cost about as much as one complete read, so read that. */
export const ARCHIVE_FLEET_DELTA_PAGE_SIZE = 5;
export const ARCHIVE_FLEET_DELTA_PAGES = 20;

export function archiveWorkspacePaths(thread: Pick<AppServerThreadSummary, "projectKey" | "linkedDirectories">): string[] {
  return [thread.projectKey, ...thread.linkedDirectories.flatMap((directory) => [linkedDirectoryWorktreePath(directory), directory.path])]
    .filter((value): value is string => Boolean(value));
}

export function archiveNotificationWorkspacePaths(thread: Record<string, unknown> | undefined): string[] {
  const directories = Array.isArray(thread?.linkedDirectories) ? thread.linkedDirectories : [];
  return [thread?.projectKey, thread?.cwd, ...directories.flatMap((value) => {
    const directory = readRecord(value);
    return [directory?.path, directory?.worktreePath];
  })].map(readNonEmptyString).filter((value): value is string => Boolean(value));
}

export type CanonicalArchiveOwnershipIndex = {
  /** Ancestor or exact canonical path -> active threads at or under that path. */
  readonly activeUnder: ReadonlyMap<string, ReadonlySet<AppServerThreadSummary>>;
  readonly unknown: ReadonlySet<AppServerThreadSummary>;
  readonly unknownList: readonly AppServerThreadSummary[];
  readonly external: ReadonlyMap<string, ReadonlySet<AppServerThreadSummary>>;
  readonly canonical: (value: string) => Promise<string>;
};

function canonicalAncestors(value: string): string[] {
  const ancestors: string[] = [];
  let current = value;
  for (;;) {
    ancestors.push(current);
    const parent = path.dirname(current);
    if (parent === current) return ancestors;
    current = parent;
  }
}

/**
 * Index canonical active checkout ownership once per inventory so each
 * worktree lookup is O(1) instead of scanning every active path, and reuse
 * one canonical path cache across every checkout checked against it.
 */
export async function buildCanonicalArchiveOwnershipIndex(
  params: Pick<ArchiveCleanupMetadata, "activeThreads" | "archivedThreads" | "ownershipPaths" | "unknownWorkspaceThreadKeys">,
  options: {
    finishedWorkerKeys?: ReadonlySet<string>;
    canonical?: (value: string) => Promise<string>;
  } = {},
): Promise<CanonicalArchiveOwnershipIndex> {
  const canonical = options.canonical ?? canonicalWorktreePaths();
  const finishedWorkers = options.finishedWorkerKeys;
  const activeUnder = new Map<string, Set<AppServerThreadSummary>>();
  const unknown = new Set<AppServerThreadSummary>();
  const external = new Map<string, Set<AppServerThreadSummary>>();
  for (const thread of params.activeThreads) {
    const identityKey = buildThreadIdentityKey(thread.source, thread.id);
    if (finishedWorkers?.has(identityKey)) continue;
    const paths = archiveWorkspacePaths(thread);
    if (!paths.length || params.unknownWorkspaceThreadKeys?.has(identityKey)) unknown.add(thread);
    for (const value of params.ownershipPaths?.get(thread) ?? paths) {
      try {
        const resolved = await canonical(value);
        for (const ancestor of canonicalAncestors(resolved)) {
          let owners = activeUnder.get(ancestor);
          if (!owners) activeUnder.set(ancestor, owners = new Set());
          owners.add(thread);
        }
      } catch {
        unknown.add(thread);
      }
    }
  }
  for (const thread of [...params.activeThreads, ...params.archivedThreads]) {
    for (const directory of thread.linkedDirectories) {
      if (directory.worktreeOwnership !== "external") continue;
      const value = linkedDirectoryWorktreePath(directory) ?? directory.path;
      if (params.ownershipPaths?.get(thread) && !params.ownershipPaths.get(thread)!.includes(value)) continue;
      let key: string;
      try { key = await canonical(value); } catch { key = "*"; }
      let owners = external.get(key);
      if (!owners) external.set(key, owners = new Set());
      owners.add(thread);
    }
  }
  return { activeUnder, unknown, unknownList: [...unknown], external, canonical };
}

export async function lookupCanonicalArchiveOwnership(
  index: CanonicalArchiveOwnershipIndex,
  worktreePath: string,
): Promise<{
  key: string;
  users: AppServerThreadSummary[];
  confirmedUsers: AppServerThreadSummary[];
  unknownUsers: AppServerThreadSummary[];
  hasExternal: boolean;
}> {
  const key = await index.canonical(worktreePath);
  const confirmedSet = index.activeUnder.get(key);
  const confirmedUsers = confirmedSet ? [...confirmedSet] : [];
  const unknownUsers = confirmedSet?.size
    ? index.unknownList.filter((owner) => !confirmedSet.has(owner))
    : [...index.unknownList];
  const users = confirmedUsers.length
    ? unknownUsers.length ? [...confirmedUsers, ...unknownUsers] : confirmedUsers
    : unknownUsers;
  return {
    key,
    users,
    confirmedUsers,
    unknownUsers,
    hasExternal: index.external.has(key) || index.external.has("*"),
  };
}

export function formatActiveWorktreeBlockerReason(
  confirmedThreadIds: readonly string[],
  unknownThreadIds: readonly string[],
): string {
  const confirmed = confirmedThreadIds.length === 1
    ? `Worktree is still used by another active thread: ${confirmedThreadIds[0]}`
    : confirmedThreadIds.length > 1
      ? `Worktree is still used by other active threads: ${confirmedThreadIds.join(", ")}`
      : undefined;
  if (!unknownThreadIds.length) {
    return `${confirmed ?? "Worktree is still used by another active thread"}.`;
  }
  if (!confirmed) {
    return unknownThreadIds.length === 1
      ? `Worktree kept because another active thread has an unknown workspace: ${unknownThreadIds[0]}.`
      : `Worktree kept because other active threads have unknown workspaces: ${unknownThreadIds.join(", ")}.`;
  }
  const unknown = unknownThreadIds.length === 1
    ? `another active thread has an unknown workspace: ${unknownThreadIds[0]}`
    : `other active threads have unknown workspaces: ${unknownThreadIds.join(", ")}`;
  return `${confirmed}; ${unknown}.`;
}

/** Checkouts left in place by a repair pass, counted by a short reason. A
 * checkout that was already gone is not counted: nothing was kept. */
export function archivedWorktreeKeptReasons(report: ArchivedWorktreeRepairReport): Record<string, number> {
  const kept: Record<string, number> = {};
  const add = (reason: string) => { kept[reason] = (kept[reason] ?? 0) + 1; };
  for (const detail of report.protectedWorktreeDetails) {
    add(
      detail.externallyManaged
        ? "Externally managed"
        : detail.unknownWorkspaceOnly
          ? "Active thread has unknown workspace"
          : "Used by an active thread",
    );
  }
  for (const item of report.cleanup) {
    if (item.removedWorktree || item.error || !item.skippedReason) continue;
    if (item.worktreeState === "absent" || item.skippedReason === MISSING_WORKTREE_SKIP_REASON) continue;
    if (item.skippedReason === MISSING_REPOSITORY_SKIP_REASON) add("Repository no longer exists");
    else if (item.skippedReason.includes("still used by")) add("Used by an active thread");
    else if (item.skippedReason.includes("unknown workspace")) add("Active thread has unknown workspace");
    else if (item.skippedReason.startsWith("Externally managed")) add("Externally managed");
    else add(item.skippedReason.split(":")[0]!.replace(/\.$/, ""));
  }
  return kept;
}

/** How long a reviewed approval to snapshot past the limit stays usable. */
export const REVIEWED_SNAPSHOT_LIMIT_TTL_MS = 30 * 60_000;

export const MISSING_WORKTREE_SKIP_REASON = "Worktree directory no longer exists.";
export const MISSING_REPOSITORY_SKIP_REASON = "The worktree folder still exists, but its repository is gone. The folder was kept without a snapshot.";
