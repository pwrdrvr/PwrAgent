import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { navigationThreadSelectionKey } from "../../lib/navigation-query-state";
import type { NavigationPresentationEntry, NavigationPresentationOrder } from "./navigation-presentation-order";
import { sameFilter, type HoverStableSidebarSnapshot } from "./hover-stable-sidebar-snapshot";

/**
 * The sidebar snapshot's structure, for `list-choreography.ts`: which rows a
 * list shows, in what order, under which projects. Row content (status,
 * chips, times, unread) is not structure and always stays live.
 */

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((key, index) => key === b[index]));
}

/** All Machines keeps every tray's rows in one list, so a move between parents shows only here. */
function sameEntryPlacement(a: NavigationPresentationEntry["placement"], b: NavigationPresentationEntry["placement"]): boolean {
  if (a.kind !== "child" || b.kind !== "child") return a.kind === b.kind;
  return navigationThreadSelectionKey(a.parent) === navigationThreadSelectionKey(b.parent);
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
      if (entry.key !== otherEntry.key || !sameEntryPlacement(entry.placement, otherEntry.placement)) return false;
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
  // Rows usually keep their order between snapshots: compare in place, and
  // index the other side only when they do not.
  let index = 0;
  for (; index < a.length; index += 1) {
    const thread = a[index]!;
    const other = b[index]!;
    if (thread === other) continue;
    if (threadSummaryIdentityKey(thread) !== threadSummaryIdentityKey(other)) break;
    if (!samePlacement(thread, other)) return false;
  }
  if (index === a.length) return true;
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

type ShownInsert<T> = { index: number; item: T };

/**
 * `latest` with each item put back at its shown index, in one pass: the same
 * result as inserting them one by one in shown order, without a splice (and
 * a search) per kept row when a bulk change keeps many.
 */
function mergeAtShownIndexes<T>(latest: readonly T[], inserts: ShownInsert<T>[]): T[] {
  inserts.sort((a, b) => a.index - b.index);
  const merged: T[] = [];
  let next = 0;
  for (const { index, item } of inserts) {
    while (merged.length < index && next < latest.length) merged.push(latest[next++]!);
    merged.push(item);
  }
  while (next < latest.length) merged.push(latest[next++]!);
  return merged;
}

/**
 * The latest snapshot with each kept row the latest one dropped put back
 * where the shown one had it, so committing other changes never moves or
 * removes the open thread, or a row still waiting for its own departure.
 * Linear in the rows shown, however many are kept.
 */
export function withStickySidebarRows(
  shown: HoverStableSidebarSnapshot,
  latest: HoverStableSidebarSnapshot,
  stickyKeys: ReadonlySet<string>,
): HoverStableSidebarSnapshot {
  const latestVisible = new Set(latest.visibleKeys);
  const latestMembers = latest.filter?.membership;
  const shownVisibleIndex = new Map(shown.visibleKeys.map((key, index) => [key, index]));
  const kept = new Set([...stickyKeys].filter((key) =>
    (shownVisibleIndex.has(key) && !latestVisible.has(key))
    || (shown.filter?.membership.has(key) === true && latestMembers?.has(key) !== true)));
  if (kept.size === 0) return latest;

  const visibleInserts: ShownInsert<string>[] = [];
  for (const key of kept) {
    const index = shownVisibleIndex.get(key);
    if (index !== undefined && !latestVisible.has(key)) visibleInserts.push({ index, item: key });
  }
  const visibleKeys = mergeAtShownIndexes(latest.visibleKeys, visibleInserts);

  const order = new Map(latest.order);
  for (const [id, entries] of shown.order) {
    let inserts: ShownInsert<(typeof entries)[number]>[] | undefined;
    entries.forEach((entry, index) => {
      if (kept.has(entry.key)) (inserts ??= []).push({ index, item: entry });
    });
    if (!inserts) continue;
    const latestEntries = order.get(id) ?? [];
    const latestEntryKeys = new Set(latestEntries.map((entry) => entry.key));
    const missing = inserts.filter((insert) => !latestEntryKeys.has(insert.item.key));
    if (missing.length > 0) order.set(id, mergeAtShownIndexes(latestEntries, missing));
  }

  const latestThreadKeys = new Set(latest.threads.map(threadSummaryIdentityKey));
  const threads = [...latest.threads];
  for (const thread of shown.threads) {
    const key = threadSummaryIdentityKey(thread);
    if (kept.has(key) && !latestThreadKeys.has(key)) threads.push(thread);
  }

  let membership = latestMembers ? new Set(latestMembers) : undefined;
  for (const key of kept) {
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
