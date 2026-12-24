import type {
  NavigationDirectorySummary,
  NavigationIdentity,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { isThreadSnoozed } from "@pwragent/shared/contracts/thread-snooze";
import { isPinnedThread } from "@pwragent/shared/thread-pins";
import { navigationThreadSelectionKey } from "../../lib/navigation-query-state";
import type { NavigationPresentationEntry, NavigationPresentationOrder } from "./navigation-presentation-order";
import { isSettledThread, type DirectoryChildren } from "./paged-directory-presentation";

/** The lens list's id in the order, the same one a paged window uses. */
const LENS_ORDER_ID = "lens";
const DIRECTORY_ORDER_ID = /^directory(?:-(?:pins|snoozed|settled))?:([\s\S]*)$/;

function threadIdentity(thread: NavigationThreadSummary): NavigationIdentity {
  const target = thread.federation?.ref.target;
  return {
    backend: thread.source,
    threadId: thread.id,
    ...(target?.scope === "remote" ? { ownerInstanceId: target.instanceId } : {}),
  };
}

/**
 * The order for the All Machines window, which merges every owner's rows
 * outside one owner's `pagedNavigation` resources.
 *
 * Each owner's page places a row among that owner's threads only, so a child
 * of another machine's thread arrives as a root. Placement comes from
 * `threadParents`, the merged and loop-free parent of every loaded thread.
 * A child whose parent is not in the same list is drawn as its own row.
 */
export function buildAllMachinesPresentationOrder(params: {
  /** The merged projects; one still loading carries no rows. */
  directories: readonly (Pick<NavigationDirectorySummary, "key"> & { threadKeys?: readonly string[] })[];
  /** The lens's rows, in order, after its filters. */
  lensKeys: readonly string[];
  rowsByKey: ReadonlyMap<string, NavigationThreadSummary>;
  threadParents: ReadonlyMap<string, string>;
  /** A filtered project lists each match as its own row, with no tray. */
  flatDirectories: boolean;
  now: number;
}): NavigationPresentationOrder {
  const { rowsByKey, threadParents, now } = params;
  const entryFor = (key: string, parentKey: string | undefined): NavigationPresentationEntry => {
    const parent = parentKey === undefined ? undefined : rowsByKey.get(parentKey);
    return { key, placement: parent ? { kind: "child", parent: threadIdentity(parent) } : { kind: "root" } };
  };
  const order = new Map<string, NavigationPresentationEntry[]>();
  const lensKeys = new Set(params.lensKeys);
  order.set(LENS_ORDER_ID, [...lensKeys].map((key) => {
    const parentKey = threadParents.get(key);
    return entryFor(key, parentKey !== undefined && lensKeys.has(parentKey) ? parentKey : undefined);
  }));

  for (const directory of params.directories) {
    const members = new Set((directory.threadKeys ?? []).filter((key) => rowsByKey.has(key)));
    if (members.size === 0) continue;
    const parentOf = (key: string): string | undefined => {
      const parentKey = params.flatDirectories ? undefined : threadParents.get(key);
      return parentKey !== undefined && members.has(parentKey) ? parentKey : undefined;
    };
    const settled = (key: string) => isSettledThread(rowsByKey.get(key)!);
    // Snooze covers a thread's tray; settling is each thread's own.
    const snoozedByKey = new Map<string, boolean>();
    const inSnoozed = (key: string): boolean => {
      const walked: string[] = [];
      let snoozed = false;
      for (let cursor: string | undefined = key; cursor !== undefined && !settled(cursor); cursor = parentOf(cursor)) {
        const known = snoozedByKey.get(cursor);
        walked.push(cursor);
        snoozed = known ?? isThreadSnoozed(rowsByKey.get(cursor)!, now);
        if (snoozed || known !== undefined) break;
      }
      for (const walkedKey of walked) snoozedByKey.set(walkedKey, snoozed);
      return snoozed;
    };
    const push = (section: string, entry: NavigationPresentationEntry) => {
      const id = `${section}:${directory.key}`;
      const entries = order.get(id);
      if (entries) entries.push(entry);
      else order.set(id, [entry]);
    };
    for (const key of members) {
      const row = rowsByKey.get(key)!;
      const snoozed = !settled(key) && isThreadSnoozed(row, now);
      const parentKey = parentOf(key);
      // A thread settled or snoozed apart from its parent leaves the tray for
      // its own row in that section, as the owner's split pages place it.
      if (parentKey !== undefined && settled(key) === settled(parentKey) && !(snoozed && !inSnoozed(parentKey))) {
        push("directory", entryFor(key, parentKey));
        continue;
      }
      push(settled(key) ? "directory-settled"
        : snoozed ? "directory-snoozed"
          : isPinnedThread(row) ? "directory-pins" : "directory", entryFor(key, undefined));
    }
  }
  return order;
}

/**
 * Each project's trays, read back from the order above. Counts cover every
 * placed row, zero included: a chevron must fold rows this list draws, and an
 * owner's own count also covers children that are settled, in another project,
 * or not loaded.
 */
export function buildPresentedDirectoryChildren(
  order: NavigationPresentationOrder,
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>,
): Map<string, DirectoryChildren> {
  const directories = new Map<string, DirectoryChildren>();
  for (const [id, entries] of order) {
    const directoryKey = DIRECTORY_ORDER_ID.exec(id)?.[1];
    if (directoryKey === undefined) continue;
    let directory = directories.get(directoryKey);
    if (!directory) {
      directory = { childThreadsByParentKey: new Map(), ownerChildOrder: new Map(), ordinaryChildCounts: new Map() };
      directories.set(directoryKey, directory);
    }
    const { childThreadsByParentKey, ordinaryChildCounts } = directory;
    for (const entry of entries) {
      if (!ordinaryChildCounts.has(entry.key)) ordinaryChildCounts.set(entry.key, 0);
      if (entry.placement.kind !== "child") continue;
      const row = threadsByKey.get(entry.key);
      if (!row) continue;
      const parentKey = navigationThreadSelectionKey(entry.placement.parent);
      const children = childThreadsByParentKey.get(parentKey);
      if (children) children.push(row);
      else childThreadsByParentKey.set(parentKey, [row]);
      ordinaryChildCounts.set(parentKey, (ordinaryChildCounts.get(parentKey) ?? 0) + 1);
    }
  }
  return directories;
}
