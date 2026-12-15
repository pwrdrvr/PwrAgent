import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import type { NavigationPresentationOrder } from "./navigation-presentation-order";
import { sameFilter, type HoverStableSidebarSnapshot } from "./hover-stable-sidebar-snapshot";

/**
 * The sidebar snapshot's structure, for `list-choreography.ts`: which rows a
 * list shows, in what order, under which projects. Row content (status,
 * chips, times, unread) is not structure and always stays live.
 */

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((key, index) => key === b[index]));
}

function sameOrder(a: NavigationPresentationOrder, b: NavigationPresentationOrder): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [id, entries] of a) {
    const other = b.get(id);
    if (!other || other.length !== entries.length) return false;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      const otherEntry = other[index]!;
      if (entry.key !== otherEntry.key || entry.placement.kind !== otherEntry.placement.kind) return false;
    }
  }
  return true;
}

type PresentedThread = HoverStableSidebarSnapshot["threads"][number];

/**
 * The thread fields that place a row: the ones hover-stable hydration freezes
 * (`hydrateHoverStableSidebarSnapshot`). A change to any of them moves, adds
 * or removes a row, so it waits like any other structural change.
 */
function samePlacement(a: PresentedThread, b: PresentedThread): boolean {
  return a === b || (
    a.createdAt === b.createdAt
    && a.parentThreadBackend === b.parentThreadBackend
    && a.parentThreadId === b.parentThreadId
    && a.parentThreadInstanceId === b.parentThreadInstanceId
    && a.pinnedRank === b.pinnedRank
    && a.codexNativeSubAgents === b.codexNativeSubAgents
    && a.subthreadsCollapsed === b.subthreadsCollapsed
    && a.ownerSiblingPosition === b.ownerSiblingPosition
    && a.subthreadOrder === b.subthreadOrder
  );
}

function sameThreadPlacements(a: readonly PresentedThread[], b: readonly PresentedThread[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const byKey = new Map(b.map((thread) => [threadSummaryIdentityKey(thread), thread]));
  for (const thread of a) {
    const other = byKey.get(threadSummaryIdentityKey(thread));
    if (!other || !samePlacement(thread, other)) return false;
  }
  return true;
}

export function sameSidebarStructure(a: HoverStableSidebarSnapshot, b: HoverStableSidebarSnapshot): boolean {
  return a === b || (
    sameKeys(a.visibleKeys, b.visibleKeys)
    && sameOrder(a.order, b.order)
    && a.directories.length === b.directories.length
    && a.directories.every((directory, index) =>
      directory.key === b.directories[index]!.key && directory.pinnedRank === b.directories[index]!.pinnedRank)
    && sameFilter(a.filter, b.filter)
    && sameThreadPlacements(a.threads, b.threads)
  );
}

/**
 * Rows the shown Directories list holds that the latest one does not. That
 * list draws every loaded thread under its projects, not the lens's visible
 * keys, so a row leaves only when its thread is gone or stops matching the
 * filter.
 */
export function sidebarDirectoriesLeavingKeys(shown: HoverStableSidebarSnapshot, latest: HoverStableSidebarSnapshot): string[] {
  const leaving = new Set<string>();
  const latestKeys = new Set(latest.threads.map(threadSummaryIdentityKey));
  for (const thread of shown.threads) {
    const key = threadSummaryIdentityKey(thread);
    if (!latestKeys.has(key)) leaving.add(key);
  }
  if (shown.filter) {
    const latestMembers = latest.filter?.membership;
    for (const key of shown.filter.membership) if (!latestMembers?.has(key)) leaving.add(key);
  }
  return [...leaving];
}

/** Rows the shown list holds that the latest list no longer does. */
export function sidebarLeavingKeys(shown: HoverStableSidebarSnapshot, latest: HoverStableSidebarSnapshot): string[] {
  const leaving = new Set<string>();
  const latestVisible = new Set(latest.visibleKeys);
  for (const key of shown.visibleKeys) if (!latestVisible.has(key)) leaving.add(key);
  if (shown.filter) {
    const latestMembers = latest.filter?.membership;
    for (const key of shown.filter.membership) if (!latestMembers?.has(key)) leaving.add(key);
  }
  return [...leaving];
}

function insertAt<T>(list: T[], index: number, item: T): void {
  list.splice(Math.min(index, list.length), 0, item);
}

/**
 * The latest snapshot with each sticky row the latest one dropped put back
 * where the shown one had it, so committing other changes never moves or
 * removes the open thread.
 */
export function withStickySidebarRows(
  shown: HoverStableSidebarSnapshot,
  latest: HoverStableSidebarSnapshot,
  stickyKeys: ReadonlySet<string>,
): HoverStableSidebarSnapshot {
  const latestVisible = new Set(latest.visibleKeys);
  const latestMembers = latest.filter?.membership;
  const kept = [...stickyKeys].filter((key) =>
    (shown.visibleKeys.includes(key) && !latestVisible.has(key))
    || (shown.filter?.membership.has(key) === true && latestMembers?.has(key) !== true));
  if (kept.length === 0) return latest;

  const visibleKeys = [...latest.visibleKeys];
  const order = new Map(latest.order);
  const threads = [...latest.threads];
  const latestThreadKeys = new Set(latest.threads.map(threadSummaryIdentityKey));
  let membership = latestMembers ? new Set(latestMembers) : undefined;
  for (const key of kept) {
    const shownIndex = shown.visibleKeys.indexOf(key);
    if (shownIndex >= 0 && !visibleKeys.includes(key)) insertAt(visibleKeys, shownIndex, key);
    for (const [id, entries] of shown.order) {
      const entryIndex = entries.findIndex((entry) => entry.key === key);
      if (entryIndex < 0) continue;
      const latestEntries = [...order.get(id) ?? []];
      if (latestEntries.some((entry) => entry.key === key)) continue;
      insertAt(latestEntries, entryIndex, entries[entryIndex]!);
      order.set(id, latestEntries);
    }
    if (!latestThreadKeys.has(key)) {
      const thread = shown.threads.find((candidate) => threadSummaryIdentityKey(candidate) === key);
      if (thread) threads.push(thread);
    }
    if (shown.filter?.membership.has(key)) {
      membership ??= new Set();
      membership.add(key);
    }
  }
  return {
    ...latest,
    visibleKeys,
    order,
    threads,
    ...(membership ? { filter: { ...latest.filter, membership } } : {}),
  };
}
