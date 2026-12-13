import { useMemo, useRef, useState, type ComponentProps } from "react";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { resolveThreadParentKey } from "@pwragent/shared/subthreads";
import {
  type NavigationDirectorySummary,
  type NavigationQueryRequest,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { isNavigationThreadInAttention, isThreadSnoozed } from "@pwragent/shared/contracts/thread-snooze";
import { normalizeNavigationThreadFilter } from "@pwragent/shared/navigation-thread-filter";
import { Sidebar } from "../features/navigation/Sidebar";
import { DirectoriesList } from "../features/navigation/DirectoriesList";
import { createAttentionOrderState, reconcileAttentionOrder } from "../features/navigation/attention-order";
import { createNavigationPageState, navigationIdentityKey } from "../lib/navigation-query-state";
import { threadSummaryIdentityKey } from "../lib/federated-thread-events";
import type { NavigationWindowResource } from "../lib/navigation-window-queries";
import { navigationQueryFixture } from "./navigation-query-fixture";

type FixtureProps = {
  browseMode?: "attention" | "drafts" | "inbox" | "recents" | "directories";
  directories: ComponentProps<typeof Sidebar>["directories"];
  threads: NavigationThreadSummary[];
  recentThreads?: NavigationThreadSummary[];
  selectedItemKey?: string;
  thinkingThreadKeys?: Record<string, boolean>;
  attentionPromoteOnTurnEnd?: boolean;
  attentionScope?: ComponentProps<typeof Sidebar>["attentionScope"];
  directoryFilter?: ComponentProps<typeof Sidebar>["directoryFilter"];
  pinnedThreadsOnTop?: boolean;
  draftThreadKeys?: Record<string, boolean>;
  /**
   * The owner's threads as of its last pages, when they lag the live rows in
   * `threads`: an action has changed a row and the next read is still due.
   */
  ownerThreads?: NavigationThreadSummary[];
  snoozeClockNow?: number;
};

/** Whole test populations play the owner; the components receive distinct pages and descriptors. */
function usePresentationOwner(props: FixtureProps) {
  const [limits, setLimits] = useState<Record<string, number>>({});
  const order = useRef(createAttentionOrderState());
  const now = props.snoozeClockNow ?? Date.now();
  const ownerThreads = (props.ownerThreads ?? props.threads).map((thread) => props.thinkingThreadKeys?.[threadSummaryIdentityKey(thread)]
    ? { ...thread, threadStatus: "active" as const } : thread);
  const attention = reconcileAttentionOrder({ previous: order.current,
    threads: ownerThreads.filter((thread) => isNavigationThreadInAttention(thread, { now })),
    promoteOnTurnEnd: props.attentionPromoteOnTurnEnd ?? true });
  order.current = attention.state;
  const selectedThreadDirectoryKeys = props.directories.filter((directory) => {
    const membership = (directory as NavigationDirectorySummary).threadKeys;
    return membership ? membership.includes(props.selectedItemKey ?? "")
      : ownerThreads.find((thread) => threadSummaryIdentityKey(thread) === props.selectedItemKey)?.linkedDirectories.some((linked) => classifyDirectory(linked).key === directory.key);
  }).map((directory) => directory.key);
  const selectedThread = ownerThreads.find((thread) => threadSummaryIdentityKey(thread) === props.selectedItemKey);
  const resources = new Map<string, NavigationWindowResource>();
  const add = (id: string, query: NavigationQueryRequest["query"], threads = ownerThreads) => {
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query,
      pageSize: limits[id] ?? (query.kind === "directory-index" || id === "lens-pins" ? 100 : 10) };
    let page = navigationQueryFixture(request, { directories: props.directories, threads }, { ownerLensOrder: true, now });
    if (query.kind === "directory" && selectedThread && !selectedThread.parentThreadId
      && selectedThreadDirectoryKeys.includes(query.directoryKey)
      && (query.roots === "pinned" ? Boolean(selectedThread.pinnedRank) : query.roots === "unpinned" ? !selectedThread.pinnedRank : true)
      // Settled/Snoozed page only their own roots, and active sections leave them out.
      && (query.settled === undefined || (query.settled === "only") === (selectedThread.settledAt !== undefined))
      && (query.snoozed === undefined || (query.snoozed === "only") === isThreadSnoozed(selectedThread, now))
      && !page.entries.some((entry) => entry.row.id === selectedThread.id && entry.row.source === selectedThread.source
        && entry.row.ref.ownerInstanceId === (selectedThread.federation?.ref.target.scope === "remote" ? selectedThread.federation.ref.target.instanceId : undefined))) {
      request.anchor = { kind: "thread", ref: { backend: selectedThread.source, threadId: selectedThread.id,
        ownerInstanceId: selectedThread.federation?.ref.target.scope === "remote" ? selectedThread.federation.ref.target.instanceId : undefined } };
      page = navigationQueryFixture(request, { directories: props.directories, threads }, { now });
    }
    if (id === "selected-context") {
      page.selectionDirectory = (index.directories ?? []).find((directory) => selectedThreadDirectoryKeys.includes(directory.key));
    }
    resources.set(id, { id, loading: false, state: { ...createNavigationPageState(request), page, stale: false } });
    return page;
  };
  const mode = props.browseMode ?? "directories";
  // As the real demand: a Directories filter reads its own directory index
  // beside the shared one, then each matching project's Pinned and Unpinned pages.
  const threadFilter = mode === "directories" ? normalizeNavigationThreadFilter(props.directoryFilter) : undefined;
  const index = add("directory-index", { kind: "directory-index" });
  const filterIndex = threadFilter ? add("directory-filter-index", { kind: "directory-index", threadFilter }) : undefined;
  if (selectedThread) add("selected-context", { kind: "exact", includeAncestry: true,
    ...((props.browseMode ?? "directories") === "directories" ? { ancestryScope: "directory" as const } : {}), identities: [{
    backend: selectedThread.source, threadId: selectedThread.id,
    ownerInstanceId: selectedThread.federation?.ref.target.scope === "remote" ? selectedThread.federation.ref.target.instanceId : undefined,
  }] });
  if (mode === "drafts") add("drafts:0", { kind: "exact", identities: ownerThreads
    .filter((thread) => props.draftThreadKeys?.[threadSummaryIdentityKey(thread)])
    .map((thread) => ({ backend: thread.source, threadId: thread.id })), includeAncestry: true });
  else if ((mode === "inbox" || mode === "recents") && props.pinnedThreadsOnTop !== false) {
    // Split like the real demand: the Pinned group's page beside the list.
    const lensThreads = mode === "recents" ? props.recentThreads ?? ownerThreads : ownerThreads;
    add("lens-pins", { kind: "lens", lens: mode, roots: "pinned" }, lensThreads);
    add("lens", { kind: "lens", lens: mode, roots: "unpinned" }, lensThreads);
  } else if (mode === "attention") {
    add("lens", { kind: "lens", lens: mode, ...(props.attentionScope ? { attention: props.attentionScope } : {}) }, attention.threads);
  } else if (mode !== "directories") add("lens", { kind: "lens", lens: mode }, ownerThreads);
  for (const directory of threadFilter ? [] : props.directories) {
    // As the real demand: Snoozed and Settled page on their own while open;
    // Pinned and Unpinned exclude snoozed/settled roots.
    const descriptor = index.directories?.find((row) => row.key === directory.key);
    const hasSettled = (descriptor?.settledRootCount ?? 0) > 0;
    const hasSnoozed = (descriptor?.snoozedRootCount ?? 0) > 0;
    add(`directory-pins:${directory.key}`, {
      kind: "directory",
      directoryKey: directory.key,
      roots: "pinned",
      ...(hasSnoozed ? { snoozed: "exclude" as const } : {}),
    });
    if (!directory.directoryThreadsCollapsed) {
      add(`directory:${directory.key}`, {
        kind: "directory",
        directoryKey: directory.key,
        roots: "unpinned",
        ...(hasSettled ? { settled: "exclude" as const } : {}),
        ...(hasSnoozed ? { snoozed: "exclude" as const } : {}),
      });
    }
    if (hasSnoozed && descriptor?.snoozedCollapsed === false) {
      add(`directory-snoozed:${directory.key}`, {
        kind: "directory",
        directoryKey: directory.key,
        snoozed: "only",
      });
    }
    if (hasSettled && descriptor?.settledCollapsed === false) {
      add(`directory-settled:${directory.key}`, { kind: "directory", directoryKey: directory.key, roots: "unpinned", settled: "only" });
    }
  }
  for (const directory of filterIndex?.directories ?? []) {
    add(`directory-pins:${directory.key}`, { kind: "directory", directoryKey: directory.key, roots: "pinned", threadFilter });
    add(`directory:${directory.key}`, { kind: "directory", directoryKey: directory.key, roots: "unpinned", threadFilter });
  }
  const byKey = new Map(ownerThreads.map((thread) => [threadSummaryIdentityKey(thread), thread]));
  const parents = new Set(ownerThreads.map((thread) => resolveThreadParentKey(thread, byKey)).filter(Boolean));
  for (const thread of threadFilter ? [] : ownerThreads) {
    if (thread.subthreadsCollapsed || !parents.has(threadSummaryIdentityKey(thread))) continue;
    const parent = { backend: thread.source, threadId: thread.id,
      ownerInstanceId: thread.federation?.ref.target.scope === "remote" ? thread.federation.ref.target.instanceId : undefined };
    const directory = mode === "directories" ? props.directories.find((directory) => {
      const membership = (directory as NavigationDirectorySummary).threadKeys;
      return membership ? membership.includes(threadSummaryIdentityKey(thread))
        : thread.linkedDirectories.some((linked) => classifyDirectory(linked).key === directory.key);
    }) : undefined;
    const descriptor = directory ? index.directories?.find((row) => row.key === directory.key) : undefined;
    // As the real demand: a tray in a project with settled or snoozed threads leaves out those detached apart from it.
    const settled = (descriptor?.settledRootCount ?? 0) > 0;
    const snoozed = (descriptor?.snoozedRootCount ?? 0) > 0;
    add(`children:${navigationIdentityKey(parent)}`, { kind: "children", parent,
      ...(directory ? { directoryKey: directory.key } : {}),
      ...(settled ? { settled: "exclude" as const } : {}),
      ...(snoozed ? { snoozed: "exclude" as const } : {}) });
  }
  const directories = (index.directories ?? []).map((descriptor) => ({ ...descriptor,
    launchpad: props.directories.find((directory) => directory.key === descriptor.key)?.launchpad }));
  const loadMore = async (id: string) => setLimits((current) => ({ ...current, [id]: (current[id] ?? 10) + 10 }));
  const navigation = { resources, presentationReady: true, directories: index.directories ?? [], selectedDirectoryKeys: undefined, connected: true,
    invalidate: () => undefined, refresh: async () => undefined, loadMore,
    rebaseline: async () => undefined, restart: async () => undefined, setVisibleAnchor: () => undefined };
  return { directories, navigation, selectedThreadDirectoryKeys };
}

export function FixtureSidebar(props: ComponentProps<typeof Sidebar>) {
  const owner = usePresentationOwner(props);
  const markDirectoriesSeen = useMemo(() => props.onMarkDirectoriesSeen ?? (props.onMarkThreadsSeen ? async (keys: string[]) => {
    const membership = new Set(props.directories.filter((directory) => keys.includes(directory.key))
      .flatMap((directory) => (directory as NavigationDirectorySummary).threadKeys ?? []));
    await props.onMarkThreadsSeen!(props.threads.filter((thread) => membership.has(threadSummaryIdentityKey(thread)) && thread.inbox.inInbox));
  } : undefined), [props.onMarkDirectoriesSeen, props.onMarkThreadsSeen, props.directories, props.threads]);
  return <Sidebar {...props} directories={owner.directories} pagedNavigation={props.pagedNavigation ?? owner.navigation}
    selectedThreadDirectoryKeys={owner.selectedThreadDirectoryKeys} onMarkDirectoriesSeen={markDirectoriesSeen} />;
}
export function FixtureDirectoriesList({ ownerThreads, ...props }: ComponentProps<typeof DirectoriesList>
  & Pick<FixtureProps, "ownerThreads">) {
  const owner = usePresentationOwner({ ...props, ownerThreads });
  return <DirectoriesList {...props} directories={owner.directories} pagedNavigation={props.pagedNavigation ?? owner.navigation}
    selectedThreadDirectoryKeys={owner.selectedThreadDirectoryKeys} />;
}
