import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { resolveThreadParentKey } from "@pwragent/shared/subthreads";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import type { NavigationPresentedThread } from "../../lib/navigation-loaded-rows";

export type ArchiveGroupCounts = {
  /** Direct sub-threads that "Archive Thread Only" ungroups. */
  childCount: number;
  /** The parent plus every sub-thread "Archive + Sub-Threads" removes. */
  threadCount: number;
  /**
   * False when some sub-threads are not loaded, as under a collapsed parent.
   * Those may have sub-threads of their own, so `threadCount` is a floor.
   */
  exact: boolean;
};

/**
 * Counts a parent's archive group from what the sidebar already holds. A
 * collapsed parent's sub-threads are never loaded, so each row's
 * owner-reported `ordinaryChildCount` fills in what the list lacks. Reading
 * the complete group is a paged owner query, too heavy for opening a menu;
 * the archive itself still runs that query.
 */
export function countArchiveGroup(
  parent: NavigationPresentedThread,
  threads: readonly NavigationPresentedThread[],
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>,
): ArchiveGroupCounts {
  const loadedChildren = new Map<string, NavigationPresentedThread[]>();
  for (const thread of threads) {
    const parentKey = resolveThreadParentKey(thread, threadsByKey);
    if (parentKey === undefined) continue;
    const siblings = loadedChildren.get(parentKey);
    if (siblings) siblings.push(thread);
    else loadedChildren.set(parentKey, [thread]);
  }

  const parentKey = threadSummaryIdentityKey(parent);
  const reportedChildren = (thread: NavigationPresentedThread, loaded: number): number =>
    Math.max(thread.ordinaryChildCount ?? 0, loaded);
  const childCount = reportedChildren(
    parent,
    loadedChildren.get(parentKey)?.length ?? 0,
  );

  let threadCount = 1;
  let exact = true;
  const visited = new Set([parentKey]);
  const pending: NavigationPresentedThread[] = [parent];
  while (pending.length > 0) {
    const thread = pending.pop()!;
    const children = loadedChildren.get(threadSummaryIdentityKey(thread)) ?? [];
    const unloaded = reportedChildren(thread, children.length) - children.length;
    if (unloaded > 0) {
      threadCount += unloaded;
      exact = false;
    }
    for (const child of children) {
      const childKey = threadSummaryIdentityKey(child);
      if (visited.has(childKey)) continue;
      visited.add(childKey);
      threadCount += 1;
      pending.push(child);
    }
  }

  return { childCount, threadCount, exact };
}

function threadOwnerInstanceId(thread: NavigationThreadSummary): string | undefined {
  return thread.federation?.ref.target.scope === "remote"
    ? thread.federation.ref.target.instanceId
    : undefined;
}

/**
 * Counts the threads a Settle or Unsettle action on `parent` will change,
 * from what the sidebar already holds. Unlike Archive, Settle and Unsettle
 * operate only on same-owner descendants (remote sub-threads on other
 * machines are untouched), Settle changes unsettled descendants, and Unsettle
 * changes only settled descendants.
 */
export function countSettleGroup(
  parent: NavigationPresentedThread,
  threads: readonly NavigationPresentedThread[],
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>,
  options: { settled: boolean },
): ArchiveGroupCounts {
  const parentOwnerId = threadOwnerInstanceId(parent);
  const allLoadedChildren = new Map<string, number>();
  const sameOwnerChildren = new Map<string, NavigationPresentedThread[]>();
  for (const thread of threads) {
    const parentKey = resolveThreadParentKey(thread, threadsByKey);
    if (parentKey === undefined) continue;
    allLoadedChildren.set(parentKey, (allLoadedChildren.get(parentKey) ?? 0) + 1);
    if (threadOwnerInstanceId(thread) !== parentOwnerId) continue;
    const siblings = sameOwnerChildren.get(parentKey);
    if (siblings) siblings.push(thread);
    else sameOwnerChildren.set(parentKey, [thread]);
  }

  const parentKey = threadSummaryIdentityKey(parent);
  const unloadedFor = (thread: NavigationPresentedThread): number =>
    Math.max(0, (thread.ordinaryChildCount ?? 0) - (allLoadedChildren.get(threadSummaryIdentityKey(thread)) ?? 0));

  let childCount = 0;
  let threadCount = 1;
  let exact = true;
  const visited = new Set([parentKey]);
  const pending: NavigationPresentedThread[] = [parent];
  while (pending.length > 0) {
    const thread = pending.pop()!;
    const children = sameOwnerChildren.get(threadSummaryIdentityKey(thread)) ?? [];
    const unloaded = unloadedFor(thread);
    if (unloaded > 0) {
      exact = false;
      if (options.settled) {
        threadCount += unloaded;
        childCount += unloaded;
      }
    }
    for (const child of children) {
      const childKey = threadSummaryIdentityKey(child);
      if (visited.has(childKey)) continue;
      visited.add(childKey);
      const affected = options.settled
        ? child.settledAt === undefined
        : child.settledAt !== undefined;
      if (affected) {
        threadCount += 1;
        childCount += 1;
      }
      pending.push(child);
    }
  }

  return { childCount, threadCount, exact };
}
