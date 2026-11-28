import { readNavigationPresentationOrder, readOwnerChildOrder, type NavigationPresentationOrder } from "./navigation-presentation-order";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import type { NavigationQueryPage, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { comparePinnedThreads, isPinnedThread } from "@pwragent/shared/thread-pins";
import { resolveThreadParentKey } from "@pwragent/shared/subthreads";
import type { NavigationDirectoryView } from "../../lib/navigation-loaded-rows";
import type { NavigationWindowQueriesState } from "../../lib/navigation-window-queries";
import { navigationThreadSelectionKey } from "../../lib/navigation-query-state";

/** A thread with its own settle; a pin wins if both are ever stored. */
export function isSettledThread(thread: Pick<NavigationThreadSummary, "pinnedRank" | "settledAt">): boolean {
  return thread.settledAt !== undefined && !thread.pinnedRank;
}

/**
 * Whether live summaries file a thread in Settled: its own settle, or a
 * loaded ancestor's. Pages can lag a Settle or Unsettle; this does not.
 */
function inSettledLive(thread: NavigationThreadSummary, threadsByKey: ReadonlyMap<string, NavigationThreadSummary>): boolean {
  const seen = new Set<NavigationThreadSummary>();
  for (let current: NavigationThreadSummary | undefined = thread; current && seen.size < 32 && !seen.has(current);) {
    if (isSettledThread(current)) return true;
    seen.add(current);
    const parentKey: string | undefined = resolveThreadParentKey(current, threadsByKey);
    current = parentKey ? threadsByKey.get(parentKey) : undefined;
  }
  return false;
}

/** A row's children still in its tray: the owner counts those settled apart from it separately. */
function trayChildCount(row: Pick<NavigationQueryPage["entries"][number]["row"], "ordinaryChildCount" | "settledChildCount">): number {
  return row.ordinaryChildCount - (row.settledChildCount ?? 0);
}
export type PagedDirectoryPresentation = {
  directoryPinnedThreads: NavigationThreadSummary[];
  unpinnedThreads: NavigationThreadSummary[];
  selectedUnpinnedThreads: NavigationThreadSummary[];
  childThreadsByParentKey: Map<string, NavigationThreadSummary[]>;
  /** Each parent's child keys in its owner's saved order. */
  ownerChildOrder: Map<string, string[]>;
  /** Directory-scoped counts remain separate from globally refreshed row metadata. */
  ordinaryChildCounts: Map<string, number>;
  directoryThreadsCollapsed: boolean;
  directoryUnpinnedThreadCount: number;
  /** Settled roots, below Unpinned. Empty while the section is folded. */
  settledThreads: NavigationThreadSummary[];
  /** The open thread when it is settled and its section is folded, drawn above that section's header. */
  selectedSettledThreads: NavigationThreadSummary[];
  settledCollapsed: boolean;
  /** Owner count of the Settled section; zero draws no section. */
  directorySettledThreadCount: number;
};

export type DirectoryChildren<Row = NavigationThreadSummary> = {
  childThreadsByParentKey: Map<string, Row[]>;
  ownerChildOrder: Map<string, string[]>;
  ordinaryChildCounts: Map<string, number>;
};
export type PagedDirectoryChildren = Map<string, DirectoryChildren>;

export type PagedDirectoryChildInputs = {
  presentationOrder?: NavigationPresentationOrder;
  resources: NavigationWindowQueriesState["resources"];
};

/** Child pages belong to the window, not to each expanded directory. */
function projectPagedDirectoryChildren<Row>(
  params: PagedDirectoryChildInputs,
  resolve: (key: string) => Row | undefined,
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>,
): Map<string, DirectoryChildren<Row>> {
  const presentation = params.presentationOrder ?? readNavigationPresentationOrder(params.resources);
  const directories = new Map<string, DirectoryChildren<Row>>();
  const seenByScopeAndParent = new Map<string, Set<string>>();
  const ownerChildOrder = readOwnerChildOrder(params.resources, presentation, threadsByKey);
  for (const resource of params.resources.values()) {
    const query = resource.state.request.query;
    if (query.kind !== "children" || query.directoryKey === undefined) continue;
    let directory = directories.get(query.directoryKey);
    if (!directory) {
      directory = { childThreadsByParentKey: new Map(), ownerChildOrder, ordinaryChildCounts: new Map() };
      directories.set(query.directoryKey, directory);
    }
    for (const { row } of resource.state.page?.entries ?? []) {
      directory.ordinaryChildCounts.set(navigationThreadSelectionKey(row.ref), trayChildCount(row));
    }
    for (const entry of presentation.get(resource.id) ?? []) {
      if (entry.placement.kind !== "child") continue;
      const parentKey = navigationThreadSelectionKey(entry.placement.parent);
      const bucketKey = JSON.stringify([query.directoryKey, parentKey]);
      const seen = seenByScopeAndParent.get(bucketKey) ?? new Set<string>();
      const row = resolve(entry.key);
      const children = directory.childThreadsByParentKey.get(parentKey) ?? [];
      if (!row || seen.has(entry.key)) continue;
      seen.add(entry.key);
      seenByScopeAndParent.set(bucketKey, seen);
      children.push(row);
      directory.childThreadsByParentKey.set(parentKey, children);
    }
  }
  return directories;
}

export function buildPagedDirectoryChildren(params: PagedDirectoryChildInputs & {
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>;
}): PagedDirectoryChildren {
  return projectPagedDirectoryChildren(params, (key) => params.threadsByKey.get(key), params.threadsByKey);
}

/** Membership and order use placements and accepted owner positions, independent of live row content. */
export function buildPagedDirectoryChildKeys(params: PagedDirectoryChildInputs & {
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>;
}): { directories: Map<string, DirectoryChildren<string>>; admissionKeys: string[] } {
  const admissionKeys: string[] = [];
  const directories = projectPagedDirectoryChildren(params, (key) => {
    admissionKeys.push(key);
    return params.threadsByKey.has(key) ? key : undefined;
  }, params.threadsByKey);
  return { directories, admissionKeys };
}

/** Presentation of admitted entries only. Placement and counts remain owner authority. */
export function buildPagedDirectoryPresentation(params: {
  directory: NavigationDirectoryView;
  selectionAncestry?: NavigationQueryPage | null;
  presentationOrder?: NavigationPresentationOrder;
  resources: NavigationWindowQueriesState["resources"];
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>;
  children?: PagedDirectoryChildren;
}): PagedDirectoryPresentation {
  const presentation = params.presentationOrder ?? readNavigationPresentationOrder(params.resources);
  const rootEntries = [...(presentation.get(`directory-pins:${params.directory.key}`) ?? []),
    ...(presentation.get(`directory:${params.directory.key}`) ?? [])];
  const seen = new Set<string>();
  const rootsOf = (entries: readonly (typeof rootEntries)[number][]) => entries.filter((entry) => {
    if (entry.placement.kind !== "root" || seen.has(entry.key)) return false;
    seen.add(entry.key);
    return true;
  })
    .map((entry) => params.threadsByKey.get(entry.key)).filter((thread): thread is NavigationThreadSummary => Boolean(thread));
  const roots = rootsOf(rootEntries);
  // Settled roots page on their own. Each row's live summary decides its
  // section, so a settle or unsettle moves the row before the next read.
  const settledRoots = rootsOf(presentation.get(`directory-settled:${params.directory.key}`) ?? []);
  const directorySettledRootCount = params.directory.settledRootCount ?? 0;
  const directorySettledThreadCount = directorySettledRootCount > 0
    ? params.directory.settledThreadCount ?? directorySettledRootCount : 0;
  const children: DirectoryChildren = (params.children ?? buildPagedDirectoryChildren({ ...params, presentationOrder: presentation })).get(params.directory.key)
    ?? { childThreadsByParentKey: new Map(), ownerChildOrder: new Map(), ordinaryChildCounts: new Map() };
  let childThreadsByParentKey = children.childThreadsByParentKey;
  const ordinaryChildCounts = new Map(children.ordinaryChildCounts);
  for (const id of [`directory-pins:${params.directory.key}`, `directory:${params.directory.key}`, `directory-settled:${params.directory.key}`]) {
    for (const { row } of params.resources.get(id)?.state.page?.entries ?? []) {
      ordinaryChildCounts.set(navigationThreadSelectionKey(row.ref), trayChildCount(row));
    }
  }
  const directoryPinnedThreads = roots.filter(isPinnedThread);
  // Selection is an independent exact read, not a replacement pin range.
  // Admit only its root in this directory; keep page membership and cursors
  // untouched so revealing a newly appended pin cannot discard earlier pins.
  const selected = params.selectionAncestry !== undefined ? params.selectionAncestry
    : params.resources.get("selected-viewer-mount")?.state.page ?? params.resources.get("selected-context")?.state.page;
  const selectedEntry = selected?.entries.find((entry) => entry.placement.kind === "root");
  const selectedThread = selectedEntry && params.threadsByKey.get(navigationThreadSelectionKey(selectedEntry.row.ref));
  const pinResource = params.resources.get(`directory-pins:${params.directory.key}`);
  if (pinResource && selectedThread && isPinnedThread(selectedThread)
    && selected?.selectionDirectory?.key === params.directory.key
    && !directoryPinnedThreads.some((thread) => threadSummaryIdentityKey(thread) === threadSummaryIdentityKey(selectedThread))) {
    const before = directoryPinnedThreads.findIndex((thread) => comparePinnedThreads(selectedThread, thread) < 0);
    directoryPinnedThreads.splice(before < 0 ? directoryPinnedThreads.length : before, 0, selectedThread);
  }
  // An all-pinned project has no Unpinned disclosure. Keep a new
  // starting row with the pins, matching the owner's automatic pin decision.
  const directoryThreadsCollapsed = params.directory.directoryThreadsCollapsed === true
    || ((params.directory.pinnedRootCount ?? 0) > 0
      && params.directory.unpinnedRootCount !== undefined
      && params.directory.unpinnedRootCount
        - (params.directory.settledUnpinnedRootCount ?? directorySettledRootCount) === 0);
  const unpinnedThreads = directoryThreadsCollapsed ? [] : roots.filter((thread) => !isPinnedThread(thread) && !isSettledThread(thread));
  const settledCollapsed = directorySettledRootCount === 0 || params.directory.settledCollapsed !== false;
  const settledThreads = settledCollapsed ? [] : settledRoots.filter(isSettledThread);
  const selectedHere = selected?.selectionDirectory?.key === params.directory.key
    && selectedThread && !isPinnedThread(selectedThread) ? selectedThread : undefined;
  // Keep the open transcript (or its root ancestor) above the collapsed
  // disclosure without claiming that it has a saved pin. Its section follows
  // live summaries: the selection's read can predate a Settle or Unsettle of
  // the thread or a thread above it.
  const selectedInSettled = selectedHere !== undefined && inSettledLive(selectedHere, params.threadsByKey);
  const selectedUnpinnedThreads = directoryThreadsCollapsed && selectedHere && !selectedInSettled
    ? [selectedHere] : [];
  const selectedSettledThreads = settledCollapsed && selectedHere && selectedInSettled
    ? [selectedHere] : [];
  // Exact ancestry also admits the selected child while its independently
  // paged siblings are loading (or the child lies beyond their loaded range).
  // Do not change that range's membership or continuation cursor.
  if (selected?.selectionDirectory?.key === params.directory.key) {
    // An off-page selection augments this directory only. Do not mutate the
    // window's shared membership projection or another directory's view.
    childThreadsByParentKey = new Map(childThreadsByParentKey);
    const visibleParents = new Set([...directoryPinnedThreads, ...selectedUnpinnedThreads, ...unpinnedThreads,
      ...selectedSettledThreads, ...settledThreads].map(threadSummaryIdentityKey));
    for (const entry of selected.entries) {
      const key = navigationThreadSelectionKey(entry.row.ref);
      if (!ordinaryChildCounts.has(key)) ordinaryChildCounts.set(key, trayChildCount(entry.row));
      if (entry.placement.kind !== "child") continue;
      const parentKey = navigationThreadSelectionKey(entry.placement.parent);
      if (!visibleParents.has(parentKey)) continue;
      const child = params.threadsByKey.get(key);
      const children = childThreadsByParentKey.get(parentKey) ?? [];
      if (child && !children.some((row) => threadSummaryIdentityKey(row) === key)) {
        childThreadsByParentKey.set(parentKey, [...children, child]);
      }
    }
  }
  // Each row's live summary decides whether a child left its tray for
  // Settled, so settling or unsettling a sub-thread moves it before the next
  // read. A settled thread's tray keeps its settled children.
  const inSettled = new Set<string>();
  const pendingSettled = [...selectedSettledThreads, ...settledThreads].map(threadSummaryIdentityKey);
  while (pendingSettled.length) {
    const key = pendingSettled.pop()!;
    if (inSettled.has(key)) continue;
    inSettled.add(key);
    for (const child of childThreadsByParentKey.get(key) ?? []) pendingSettled.push(threadSummaryIdentityKey(child));
  }
  if ([...childThreadsByParentKey].some(([parentKey, rows]) => !inSettled.has(parentKey) && rows.some(isSettledThread))) {
    childThreadsByParentKey = new Map([...childThreadsByParentKey].map(([parentKey, rows]) =>
      [parentKey, inSettled.has(parentKey) ? rows : rows.filter((row) => !isSettledThread(row))]));
  }
  return {
    directoryPinnedThreads, unpinnedThreads, selectedUnpinnedThreads, childThreadsByParentKey,
    ownerChildOrder: children.ownerChildOrder, ordinaryChildCounts, directoryThreadsCollapsed,
    directoryUnpinnedThreadCount: (params.directory.unpinnedThreadCount ?? params.directory.unpinnedRootCount ?? 0)
      - (directorySettledRootCount > 0 ? params.directory.settledUnpinnedThreadCount ?? directorySettledThreadCount : 0),
    settledThreads, selectedSettledThreads, settledCollapsed, directorySettledThreadCount,
  };
}
