import { useLayoutEffect, useMemo, useRef } from "react";
import { isNavigationThreadRunning, isSubthreadLaunchpadKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import {
  createHoverStableSidebarHydrator,
  type HoverStableSidebarFilter,
  type HoverStableSidebarSnapshot,
} from "./hover-stable-sidebar-snapshot";
import { listChoreographyTiming } from "./list-choreography";
import { ListLeavingStore } from "./list-leaving-context";
import { isSettledThread } from "./paged-directory-presentation";
import {
  departListRows,
  listMotion,
  measureListRows,
  settleListDepartures,
  slideListRows,
  type ListDepartureReason,
} from "./list-departure-motion";
import {
  sameSidebarStructure,
  sidebarDirectoriesLeavingKeys,
  sidebarLeavingKeys,
  withStickySidebarRows,
} from "./sidebar-list-choreography";
import type { HoverStableChoreography } from "./useHoverStableSnapshot";

type DirectoryThreadMatcher = {
  openKeys?: ReadonlySet<string>;
  matches: (thread: NavigationThreadSummary) => boolean;
};

const NO_LEAVING_REASONS: ReadonlyMap<string, ListDepartureReason> = new Map();

function showsProjects(snapshot: HoverStableSidebarSnapshot, directoriesLens: boolean): boolean {
  // Directories draws a lone selection descriptor. The separate project
  // index appears with two projects. Inline composers count toward neither.
  let needed = directoriesLens ? 1 : 2;
  for (const directory of snapshot.directories) {
    if (!isSubthreadLaunchpadKey(directory.key) && --needed === 0) return true;
  }
  return false;
}

function sameReasons(a: ReadonlyMap<string, ListDepartureReason>, b: ReadonlyMap<string, ListDepartureReason>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, reason] of a) if (b.get(key) !== reason) return false;
  return true;
}

/**
 * The sidebar's list choreography (`list-choreography.ts`): which rows are
 * sticky, how a commit is measured and slid, and how a departure starts.
 * Element getters, not elements: the scroll region mounts after this runs.
 */
export function useSidebarListChoreography(params: {
  /** Directories draws every loaded thread; the other lenses draw their visible keys. */
  directoriesLens: boolean;
  selectedItemKey?: string;
  /** The latest rows by key: the open thread is sticky only while it is listed and not settled. */
  rowsByKey: ReadonlyMap<string, NavigationThreadSummary>;
  /** Whether a held row may take a new pin rank (its lens does not order by pins). */
  refreshThreadPinRanks: boolean;
  scrollRegion: () => HTMLElement | null;
  sidebar: () => HTMLElement | null;
}): {
  choreography: HoverStableChoreography<HoverStableSidebarSnapshot>;
  hydrateFrozenValue: (frozen: HoverStableSidebarSnapshot, latest: HoverStableSidebarSnapshot) => HoverStableSidebarSnapshot;
  leavingReasonsRef: { current: ReadonlyMap<string, ListDepartureReason> };
} {
  const leavingReasonsRef = useRef<ReadonlyMap<string, ListDepartureReason>>(NO_LEAVING_REASONS);
  // One hydrator per Sidebar instance: it holds the previous hydrated result
  // so a render that changes nothing hands the rows back their existing
  // object identities, which is what lets the memoized rows bail out while
  // the list is held. Built lazily: `useRef(createHoverStableSidebarHydrator())`
  // would still evaluate the factory on every render.
  const hydratorRef = useRef<ReturnType<typeof createHoverStableSidebarHydrator>>(undefined);
  hydratorRef.current ??= createHoverStableSidebarHydrator();
  const hydrate = hydratorRef.current;
  const { refreshThreadPinRanks } = params;
  const hydrateFrozenValue = (frozen: HoverStableSidebarSnapshot, latest: HoverStableSidebarSnapshot) =>
    // A thread that left the list stays, marked, until it departs.
    hydrate(frozen, latest, { refreshThreadPinRanks, removeMissingThreads: false });
  // Read each render: Reduce Motion and Calm motion can change while mounted,
  // and the departure motion reads them live.
  const timing = listChoreographyTiming(listMotion());
  const { directoriesLens, selectedItemKey, rowsByKey, scrollRegion, sidebar } = params;
  // The open thread stays in a list it no longer matches. A thread that was
  // archived or settled leaves even while open, as it always has.
  const selectedRow = selectedItemKey ? rowsByKey.get(selectedItemKey) : undefined;
  const stickyKey = selectedRow && !isSettledThread(selectedRow) ? selectedItemKey : undefined;
  const stickyKeys = useMemo(
    () => new Set(stickyKey ? [stickyKey] : []),
    [stickyKey],
  );
  const scrollRegionRef = useRef(scrollRegion);
  scrollRegionRef.current = scrollRegion;
  const sidebarRef = useRef(sidebar);
  sidebarRef.current = sidebar;
  const choreography = useMemo((): HoverStableChoreography<HoverStableSidebarSnapshot> => ({
    // The lens can land before the project index. Give the first visible
    // projects their owner ranks and freeze those ranks for later updates.
    admitArrivals: (shown, latest, held) => {
      // A selection can supply several descriptors before the first index.
      // Replace that provisional order only when no visible rows are held.
      const firstIndex = !shown.directoryIndexReady && latest.directoryIndexReady && !latest.filter;
      const firstVisible = shown.directories !== latest.directories
        && !showsProjects(shown, directoriesLens) && showsProjects(latest, directoriesLens);
      return firstVisible || (firstIndex && !held)
        ? { ...shown, directories: latest.directories, directoryIndexReady: latest.directoryIndexReady }
        : shown;
    },
    sameStructure: sameSidebarStructure,
    leavingKeys: directoriesLens ? sidebarDirectoriesLeavingKeys : sidebarLeavingKeys,
    withSticky: withStickySidebarRows,
    stickyKeys,
    timing,
    measure: () => measureListRows(scrollRegionRef.current()),
    animateCommit: (before) => slideListRows(scrollRegionRef.current(), before),
    depart: (keys) => departListRows(scrollRegionRef.current(), keys, {
      timing,
      reasons: leavingReasonsRef.current,
      progressTarget: sidebarRef.current()?.querySelector(".lens-switch__button--attention .signal-count-group") ?? null,
    }),
    settle: () => settleListDepartures(scrollRegionRef.current()),
  }), [directoriesLens, timing, stickyKeys]);
  return { choreography, hydrateFrozenValue, leavingReasonsRef };
}

/**
 * The latest sidebar snapshot the hover freeze holds. The Directories
 * filter's members are structure too: a row that stops matching is held (and
 * marked) with the rest of the list.
 */
export function useSidebarSnapshot(params: {
  directories: HoverStableSidebarSnapshot["directories"];
  directoryIndexReady: boolean;
  threads: HoverStableSidebarSnapshot["threads"];
  pageState: Pick<HoverStableSidebarSnapshot, "visibleKeys" | "order">;
  matcher: DirectoryThreadMatcher | undefined;
}): HoverStableSidebarSnapshot {
  const { directories, directoryIndexReady, threads, pageState, matcher } = params;
  const filter = useMemo((): HoverStableSidebarFilter | undefined => matcher ? {
    membership: new Set(threads.filter(matcher.matches).map(threadSummaryIdentityKey)),
    ...(matcher.openKeys ? { openKeys: matcher.openKeys } : {}),
  } : undefined, [matcher, threads]);
  const { visibleKeys, order } = pageState;
  return useMemo(() => ({
    directories,
    directoryIndexReady,
    threads,
    visibleKeys,
    order,
    ...(filter ? { filter } : {}),
  }), [directories, directoryIndexReady, threads, visibleKeys, order, filter]);
}

/**
 * Why each leaving row left, read off its latest state, and the Directories
 * matcher over the held membership: a row that stopped matching stays until
 * it departs.
 */
export function useSidebarLeavingState(params: {
  leavingKeys: readonly string[];
  latestThreads: readonly NavigationThreadSummary[];
  matcher: DirectoryThreadMatcher | undefined;
  heldFilter: HoverStableSidebarFilter | undefined;
  leavingReasonsRef: { current: ReadonlyMap<string, ListDepartureReason> };
}): {
  leavingStore: ListLeavingStore;
  heldMatcher: DirectoryThreadMatcher | undefined;
} {
  const { leavingKeys, latestThreads, matcher, heldFilter } = params;
  const previousReasonsRef = useRef(NO_LEAVING_REASONS);
  const leavingReasons = useMemo(() => {
    if (leavingKeys.length === 0) return NO_LEAVING_REASONS;
    const leaving = new Set(leavingKeys);
    const reasons = new Map<string, ListDepartureReason>(leavingKeys.map((key) => [key, "moved"]));
    for (const thread of latestThreads) {
      const key = threadSummaryIdentityKey(thread);
      if (!leaving.has(key)) continue;
      if (isNavigationThreadRunning(thread)) reasons.set(key, "progress");
      else if (!thread.inbox.inInbox) reasons.set(key, "read");
    }
    // Every streamed update brings new threads; the same reasons keep the
    // same map, so the store does not wake every row for nothing.
    const previous = previousReasonsRef.current;
    return sameReasons(previous, reasons) ? previous : reasons;
  }, [leavingKeys, latestThreads]);
  previousReasonsRef.current = leavingReasons;
  params.leavingReasonsRef.current = leavingReasons;
  const storeRef = useRef<ListLeavingStore>(undefined);
  storeRef.current ??= new ListLeavingStore();
  const leavingStore = storeRef.current;
  // Rows read their own key from the store; publish before paint.
  useLayoutEffect(() => {
    leavingStore.set(leavingReasons);
  }, [leavingStore, leavingReasons]);
  const heldMatcher = useMemo(() => matcher && heldFilter ? {
    ...(heldFilter.openKeys ? { openKeys: heldFilter.openKeys } : {}),
    matches: (thread: NavigationThreadSummary) => heldFilter.membership.has(threadSummaryIdentityKey(thread)),
  } : matcher, [matcher, heldFilter]);
  return { leavingStore, heldMatcher };
}
