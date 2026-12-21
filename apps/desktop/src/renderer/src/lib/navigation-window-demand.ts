import { NAVIGATION_QUERY_MAX_PAGE_ROWS } from "@pwragent/shared/contracts/navigation";
import { isThreadSnoozed } from "@pwragent/shared/contracts/thread-snooze";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  NavigationAttentionScope,
  NavigationDirectoryRow,
  NavigationIdentity,
  NavigationQueryRequest,
  NavigationReactionFilter,
  NavigationThreadFilter,
} from "@pwragent/shared/contracts/navigation";
import { normalizeNavigationReactionFilter } from "@pwragent/shared/navigation-reaction-filter";
import {
  normalizeNavigationThreadFilter,
  wireNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import { navigationIdentityKey } from "./navigation-query-state";
import type { NavigationPresentedThread } from "./navigation-loaded-rows";

/** Directories use scoped collection counts; other lenses use accepted owner counts. */
export function projectDisclosedNavigationParents(
  rows: ReadonlyMap<string, NavigationPresentedThread> | undefined,
  previous: readonly NavigationIdentity[],
  directoryScoped = false,
): readonly NavigationIdentity[] {
  let index = 0;
  let same = true;
  for (const thread of rows?.values() ?? []) {
    if (thread.subthreadsCollapsed || (!directoryScoped && !thread.ordinaryChildCount)) continue;
    const ref = previous[index++];
    const owner = thread.federation?.ref.target;
    if (!ref || ref.backend !== thread.source || ref.threadId !== thread.id
      || ref.ownerInstanceId !== (owner?.scope === "remote" ? owner.instanceId : undefined)) same = false;
  }
  if (same && index === previous.length) return previous;
  const refs: NavigationIdentity[] = [];
  for (const thread of rows?.values() ?? []) {
    if (thread.subthreadsCollapsed || (!directoryScoped && !thread.ordinaryChildCount)) continue;
    const owner = thread.federation?.ref.target;
    refs.push({ backend: thread.source, threadId: thread.id,
      ...(owner?.scope === "remote" ? { ownerInstanceId: owner.instanceId } : {}) });
  }
  return refs;
}

/** The Updated and Created lenses' Pinned group: its own collection beside `lens`. */
export const PINNED_GROUP_RESOURCE_ID = "lens-pins";

/** Updated and Created draw a Pinned group while `general.pinned_threads_on_top` is on. */
export function lensHasPinnedGroup(browseMode: string, pinnedThreadsOnTop: boolean): boolean {
  return pinnedThreadsOnTop && (browseMode === "inbox" || browseMode === "recents");
}

/** The lenses whose cards carry emoji chips. */
export type ReactionFilterLens = "attention" | "drafts" | "inbox" | "recents";

/**
 * The lenses an emoji selection narrows: each has an Emoji section on its
 * lens card. Directories' chips belong to its own thread filter
 * (`directoryFilter`), which keeps projects as the grouping.
 */
export function lensFiltersByReaction(browseMode: string): browseMode is ReactionFilterLens {
  return browseMode === "attention" || browseMode === "drafts" || browseMode === "inbox" || browseMode === "recents";
}

/**
 * Draft rows read off the Drafts lens, for the Drafts card's emoji counts
 * only. Their own id, so nothing that pages, reveals or discloses a lens
 * list treats them as one, and the list waits for none of them.
 */
export const DRAFT_REACTIONS_RESOURCE_PREFIX = "draft-reactions:";

/**
 * Under a Directories filter, the projects the owner says have a match, or
 * `undefined` when no listed project carries a match count: an owner that
 * predates the filter, which lists every project and leaves the viewer to
 * filter each one's rows.
 */
export function directoryFilterMatchedKeys(
  directories: readonly Pick<NavigationDirectoryRow, "key" | "threadFilterMatchCount">[],
): ReadonlySet<string> | undefined {
  if (!directories.some((directory) => directory.threadFilterMatchCount !== undefined)) return undefined;
  return new Set(directories.flatMap((directory) => (directory.threadFilterMatchCount ?? 0) > 0 ? [directory.key] : []));
}

/**
 * The Directories filter's own directory index: only the projects with a
 * match, each with its match count. A separate resource, so the shared
 * `directory-index` (every lens's counts and every app consumer of the
 * project list) never narrows.
 */
export const DIRECTORY_FILTER_INDEX_RESOURCE_ID = "directory-filter-index";

/** The Settled section starts folded: open only by an explicit choice, here or saved on the owner. */
export function directorySettledOpen(
  directory: Pick<NavigationDirectoryRow, "key" | "settledCollapsed">,
  settledExpandedByKey?: Readonly<Record<string, boolean>>,
): boolean {
  return settledExpandedByKey?.[directory.key] ?? directory.settledCollapsed === false;
}

/** The Snoozed section starts folded: open only by an explicit choice, here or saved on the viewer. */
export function directorySnoozedOpen(
  directory: Pick<NavigationDirectoryRow, "key" | "snoozedCollapsed">,
  snoozedExpandedByKey?: Readonly<Record<string, boolean>>,
): boolean {
  return snoozedExpandedByKey?.[directory.key] ?? directory.snoozedCollapsed === false;
}

/** Demand is explicit window state; a missing page never implies a missing item. */
export function buildNavigationWindowDemand(params: {
  browseMode: "attention" | "drafts" | "inbox" | "recents" | "directories";
  target?: FederationTarget;
  attentionView: NonNullable<NavigationQueryRequest["attentionView"]>;
  directories: readonly NavigationDirectoryRow[];
  /** Index membership is distinct from selected descriptors retained outside that page. */
  indexedDirectoryKeys?: ReadonlySet<string>;
  expandedByKey: Readonly<Record<string, boolean>>;
  unpinnedExpandedByKey: Readonly<Record<string, boolean>>;
  /** Window-local Settled folds; absent falls back to the owner's, then folded. */
  settledExpandedByKey?: Readonly<Record<string, boolean>>;
  /** Window-local Snoozed folds; absent falls back to the viewer's, then folded. */
  snoozedExpandedByKey?: Readonly<Record<string, boolean>>;
  selectedDirectoryKeys?: readonly string[];
  /** Confirmed owner removals remain hidden while older descriptor pages are retained. */
  removedDirectoryKeys?: readonly string[];
  selectedRef?: NavigationIdentity;
  selectedRootRef?: NavigationIdentity;
  selectedContextReady?: boolean;
  disclosedParents?: readonly NavigationIdentity[];
  /** Directory placement from collection pages, independent of a thread's global parent. */
  disclosedParentDirectoryKeys?: ReadonlyMap<string, string>;
  /** Viewer-owned draft identities only, from any owner. Bounded per read below; no draft text. */
  draftRefs?: readonly NavigationIdentity[];
  /** Finished starts may be absent from a narrowed Attention page. Read their state by identity. */
  startingAttentionRefs?: readonly NavigationIdentity[];
  /** `general.pinned_threads_on_top`; defaults on, as the setting does. */
  pinnedThreadsOnTop?: boolean;
  /** Attention narrowed to one kind of member; ignored by every other lens. */
  attentionScope?: NavigationAttentionScope;
  /**
   * The shown lens's emoji selection, from its card. Sent with Attention,
   * Updated and Created queries; Drafts reads exact rows and filters them
   * itself; Directories ignores it.
   */
  reactionFilter?: NavigationReactionFilter;
  /**
   * The Directories lens's thread filter, from its card. Sent with the
   * directory index and each project's Pinned and Unpinned pages; ignored by
   * every other lens.
   */
  directoryFilter?: NavigationThreadFilter;
  /** Whether the target owner advertises `navigation_thread_filter_v2`. Defaults to true locally. */
  supportsThreadFilterV2?: boolean;
  /** The rows of the `DIRECTORY_FILTER_INDEX_RESOURCE_ID` page for this filter, once loaded. */
  filterDirectories?: readonly NavigationDirectoryRow[];
}): Map<string, NavigationQueryRequest> {
  const demand = new Map<string, NavigationQueryRequest>();
  const request = (query: NavigationQueryRequest["query"], pageSize = 10): NavigationQueryRequest => ({
    protocol: 2, inventory: params.target?.scope === "remote" ? "owner" : "viewer",
    consumer: "main-sidebar", federationTarget: params.target,
    attentionView: params.attentionView, pageSize, query,
  });
  const reactionFilter = lensFiltersByReaction(params.browseMode)
    ? normalizeNavigationReactionFilter(params.reactionFilter) : undefined;
  const reactions = reactionFilter ? { reactions: reactionFilter } : {};
  const normalizedThreadFilter = params.browseMode === "directories"
    ? normalizeNavigationThreadFilter(params.directoryFilter)
    : undefined;
  const supportsV2 = params.supportsThreadFilterV2 ?? (params.target?.scope !== "remote");
  const wired = wireNavigationThreadFilter(normalizedThreadFilter, supportsV2);
  const threadFilter = wired.threadFilter;
  // Descriptors provide authoritative counts for collapsed directories and all lenses.
  demand.set("directory-index", request({ kind: "directory-index" }, 100));
  // A Directories filter reads its matching projects on their own.
  if (normalizedThreadFilter && threadFilter) {
    demand.set(DIRECTORY_FILTER_INDEX_RESOURCE_ID, request({ kind: "directory-index", threadFilter }, 100));
  }
  if (params.selectedRef) {
    demand.set("selected-context", { ...request({ kind: "exact", identities: [params.selectedRef], includeAncestry: true,
      ...(params.browseMode === "directories" ? { ancestryScope: "directory" as const } : {}) }, 100),
      inventory: params.selectedRef.ownerInstanceId || params.target?.scope === "remote" ? "owner" : "viewer",
      federationTarget: params.selectedRef.ownerInstanceId ? { scope: "remote", instanceId: params.selectedRef.ownerInstanceId } : params.target });
  }
  if (params.selectedRef?.ownerInstanceId && params.target?.scope !== "remote") {
    demand.set("selected-viewer-mount", request({ kind: "exact", identities: [params.selectedRef], includeAncestry: true,
      ...(params.browseMode === "directories" ? { ancestryScope: "directory" as const } : {}) }, 100));
  }
  const loadedDirectoryKeys = params.indexedDirectoryKeys ?? new Set(params.directories.map((directory) => directory.key));
  const removedKeys = new Set(params.removedDirectoryKeys);
  const selectedKeys = new Set(params.selectedDirectoryKeys);
  const missingSelectedDirectories = (params.selectedDirectoryKeys ?? []).filter((key) => !loadedDirectoryKeys.has(key) && !removedKeys.has(key));
  if (missingSelectedDirectories.length) {
    demand.set("selected-directories", request({ kind: "directory-index", keys: missingSelectedDirectories }, 100));
  }
  if (params.browseMode === "directories" && normalizedThreadFilter) {
    // A filtered project opens for the view, without its saved fold, and
    // lists its matches flat: no Settled or Snoozed section, no trays. An
    // owner that predates the filter (or v2 when v2 features are active) sends
    // no match counts, so its projects keep their folds and the viewer filters
    // their rows.
    const filterDirectories = !wired.viewerFilters ? (params.filterDirectories ?? []) : [];
    const matched = filterDirectories.length === 0 ? undefined : directoryFilterMatchedKeys(filterDirectories);
    for (const directory of matched ? filterDirectories : params.directories) {
      if (removedKeys.has(directory.key)) continue;
      const expanded = matched ? matched.has(directory.key)
        : params.expandedByKey[directory.key] ?? selectedKeys.has(directory.key);
      if (!expanded) continue;
      demand.set(`directory-pins:${directory.key}`, request({
        kind: "directory",
        directoryKey: directory.key,
        roots: "pinned",
        ...(threadFilter ? { threadFilter } : {}),
      }));
      demand.set(`directory:${directory.key}`, request({
        kind: "directory",
        directoryKey: directory.key,
        roots: "unpinned",
        ...(threadFilter ? { threadFilter } : {}),
      }));
    }
  } else if (params.browseMode === "directories") {
    // Keep the owner's order within each priority without searching the
    // selection from a sort comparator for every pair of projects.
    const selected: NavigationDirectoryRow[] = [];
    const others: NavigationDirectoryRow[] = [];
    for (const directory of params.directories) {
      if (removedKeys.has(directory.key)) continue;
      const isSelected = selectedKeys.has(directory.key);
      if (!(params.expandedByKey[directory.key] ?? isSelected)) continue;
      (isSelected ? selected : others).push(directory);
    }
    for (const directory of [...selected, ...others]) {
      const selectedDirectory = selectedKeys.has(directory.key);
      // An explicit disclosure owns its pages independently of selection.
      // Withdrawing them while the next exact selection loads loses every
      // accumulated continuation, including a multi-selection's rows.
      if (selectedDirectory && params.selectedRef && params.selectedContextReady === false
        && params.expandedByKey[directory.key] !== true) continue;
      const showUnpinned = params.unpinnedExpandedByKey[directory.key] ?? !directory.directoryThreadsCollapsed;
      // Settled and Snoozed roots page on their own. A project with none asks
      // exactly what it always has, so an owner without Settle/Snooze, or a
      // profile that never uses them, reads the same pages as before.
      const hasSettled = (directory.settledRootCount ?? 0) > 0;
      const hasSnoozed = (directory.snoozedRootCount ?? 0) > 0;
      demand.set(`directory-pins:${directory.key}`, request({
        kind: "directory",
        directoryKey: directory.key,
        roots: "pinned",
        ...(hasSnoozed ? { snoozed: "exclude" as const } : {}),
      }));
      if (showUnpinned) {
        demand.set(`directory:${directory.key}`, request({
          kind: "directory",
          directoryKey: directory.key,
          roots: "unpinned",
          ...(hasSettled ? { settled: "exclude" as const } : {}),
          ...(hasSnoozed ? { snoozed: "exclude" as const } : {}),
        }));
      }
      if (hasSnoozed && directorySnoozedOpen(directory, params.snoozedExpandedByKey)) {
        demand.set(`directory-snoozed:${directory.key}`, request({
          kind: "directory",
          directoryKey: directory.key,
          snoozed: "only",
          ...(hasSettled ? { settled: "exclude" as const } : {}),
        }));
      }
      if (hasSettled && directorySettledOpen(directory, params.settledExpandedByKey)) {
        demand.set(`directory-settled:${directory.key}`, request({ kind: "directory", directoryKey: directory.key, roots: "unpinned", settled: "only" }));
      }
    }

  }
  // One read names every instance's threads, as the other lenses do. Main
  // serves peer rows from what it already holds for each owner, including
  // an offline owner's last rows. A remote window's drafts all belong to
  // its one owner. Off the Drafts lens the same rows are read for the
  // Drafts card's emoji counts: a viewer's drafts are its own, so no owner
  // can count them.
  const draftRefs = params.draftRefs ?? [];
  const draftPrefix = params.browseMode === "drafts" ? "drafts:" : DRAFT_REACTIONS_RESOURCE_PREFIX;
  for (let offset = 0; offset < draftRefs.length; offset += 100) {
    demand.set(`${draftPrefix}${offset}`, request({ kind: "exact", identities: draftRefs.slice(offset, offset + 100), includeAncestry: true, settled: "exclude",
      ...(params.target?.scope === "remote" ? {} : { resolveFromOwners: true }) }));
  }
  if ((params.browseMode === "inbox" || params.browseMode === "recents") && params.pinnedThreadsOnTop !== false) {
    // Split like a project: the Pinned group pages on its own, so a pin never
    // waits behind ten newer threads, and the time-sorted list below it
    // keeps its ordinary first page. The group stays demanded while
    // collapsed: its header counts running and unread work inside it.
    const lens = params.browseMode;
    demand.set(PINNED_GROUP_RESOURCE_ID, request({ kind: "lens", lens, roots: "pinned", ...reactions }, NAVIGATION_QUERY_MAX_PAGE_ROWS));
    demand.set("lens", request({ kind: "lens", lens, roots: "unpinned", ...reactions }));
  } else if (params.browseMode !== "directories" && params.browseMode !== "drafts") {
    // Attention is a work queue and its tab badge counts every member, so its
    // first page asks for the whole queue up to one protocol page. At the
    // browsing lenses' 10 rows, an 11th running or review thread sat behind
    // "Load more threads" while the badge still counted it.
    demand.set("lens", request(params.browseMode === "attention" && params.attentionScope
      ? { kind: "lens", lens: "attention", attention: params.attentionScope, ...reactions }
      : { kind: "lens", lens: params.browseMode, ...reactions },
    params.browseMode === "attention" ? NAVIGATION_QUERY_MAX_PAGE_ROWS : undefined));
    if (params.browseMode === "attention") {
      const refs = params.startingAttentionRefs ?? [];
      for (let offset = 0; offset < refs.length; offset += NAVIGATION_QUERY_MAX_PAGE_ROWS) {
        demand.set(`attention-starts:${offset}`, request({ kind: "exact",
          identities: refs.slice(offset, offset + NAVIGATION_QUERY_MAX_PAGE_ROWS),
          ...(params.target?.scope === "remote" ? {} : { resolveFromOwners: true }),
        }, NAVIGATION_QUERY_MAX_PAGE_ROWS));
      }
    }
  }
  const settledDirectoryKeys = new Set(params.directories
    .filter((directory) => (directory.settledRootCount ?? 0) > 0).map((directory) => directory.key));
  const snoozedDirectoryKeys = new Set(params.directories
    .filter((directory) => (directory.snoozedRootCount ?? 0) > 0).map((directory) => directory.key));
  // A filtered Directories draws each match as its own row, with no tray.
  for (const parent of threadFilter ? [] : params.disclosedParents ?? []) {
    const directoryKey = params.browseMode === "directories"
      ? params.disclosedParentDirectoryKeys?.get(navigationIdentityKey(parent)) : undefined;
    if (directoryKey) {
      // The serving inventory owns this directory's mounted membership. A
      // parent's native owner can have different paths and other projects.
      // A tray leaves out each child settled or snoozed apart from it; a
      // project with neither asks what it always has.
      demand.set(`children:${navigationIdentityKey(parent)}`, request({ kind: "children", parent, directoryKey,
        ...(settledDirectoryKeys.has(directoryKey) ? { settled: "exclude" as const } : {}),
        ...(snoozedDirectoryKeys.has(directoryKey) ? { snoozed: "exclude" as const } : {}) }));
      continue;
    }
    // Older peer owners reject an unscoped Settled split. Their rows still
    // carry settlement for the viewer to filter, while local reads can page
    // only the eligible children.
    const localQuery: NavigationQueryRequest["query"] = { kind: "children", parent,
      ...(params.browseMode !== "directories" ? { settled: "exclude" as const } : {}) };
    const ownerQuery: NavigationQueryRequest["query"] = parent.ownerInstanceId || params.target?.scope === "remote"
      ? { kind: "children", parent } : localQuery;
    demand.set(`children:${navigationIdentityKey(parent)}`, { ...request(ownerQuery),
      inventory: parent.ownerInstanceId || params.target?.scope === "remote" ? "owner" : "viewer",
      federationTarget: parent.ownerInstanceId ? { scope: "remote", instanceId: parent.ownerInstanceId } : params.target,
    });
    if (parent.ownerInstanceId && params.target?.scope !== "remote") {
      // A child can belong to this viewer while its parent belongs to a peer.
      // Keep the two owner inventories independently paged and releasable.
      demand.set(`children:${navigationIdentityKey(parent)}:viewer`, request(localQuery));
    }
  }
  return demand;
}

/** The lens collections: Updated and Created add their Pinned group's page beside the list. */
export function isLensCollectionId(id: string): boolean {
  return id === "lens" || id === PINNED_GROUP_RESOURCE_ID;
}

/** Child pages are useful only while their disclosed parent is reachable from a visible collection. */
export function visibleDisclosedNavigationParents(params: {
  collectionIds: Iterable<string>;
  pages: ReadonlyMap<string, import("@pwragent/shared/contracts/navigation").NavigationQueryPage>;
  disclosedParents: readonly NavigationIdentity[];
  selectionAncestry?: import("@pwragent/shared/contracts/navigation").NavigationQueryPage | null;
  directoryKeysByParent?: Map<string, string>;
  now?: number;
}): NavigationIdentity[] {
  const candidates = new Map(params.disclosedParents.map((ref) => [navigationIdentityKey(ref), ref]));
  const visible = new Map<string, NavigationIdentity>();
  const pending = [...params.collectionIds].filter((id) => isLensCollectionId(id)
    || id.startsWith("directory:") || id.startsWith("directory-pins:")
    || id.startsWith("directory-snoozed:") || id.startsWith("directory-settled:") || id.startsWith("drafts:"))
    .map((id) => ({ id, directoryKey: id.startsWith("directory-pins:") ? id.slice("directory-pins:".length)
      : id.startsWith("directory-snoozed:") ? id.slice("directory-snoozed:".length)
      : id.startsWith("directory-settled:") ? id.slice("directory-settled:".length)
      : id.startsWith("directory:") ? id.slice("directory:".length) : undefined }));
  // Directory presentation admits an exact selected pin outside its page,
  // and retains an unpinned, snoozed, or settled selected root while its
  // section is closed. Those roots need child demand even though no collection
  // page contains them. An open section still owns its visible membership.
  const selected = params.selectionAncestry !== undefined ? params.selectionAncestry
    : params.pages.get("selected-viewer-mount") ?? params.pages.get("selected-context");
  const selectedRoot = selected?.entries.find((entry) => entry.placement.kind === "root");
  const now = params.now ?? Date.now();
  const selectedRootSnoozed = selectedRoot !== undefined
    && selectedRoot.row.settledAt === undefined
    && isThreadSnoozed(selectedRoot.row, now);
  if (selectedRoot && selected?.selectionDirectory
    && pending.some(({ id }) => id === `directory-pins:${selected.selectionDirectory!.key}`)
    && ((selectedRoot.row.pinnedRank !== undefined && !selectedRootSnoozed)
      || (selectedRoot.row.settledAt !== undefined
        ? !pending.some(({ id }) => id === `directory-settled:${selected.selectionDirectory!.key}`)
        : selectedRootSnoozed
          ? !pending.some(({ id }) => id === `directory-snoozed:${selected.selectionDirectory!.key}`)
          : !pending.some(({ id }) => id === `directory:${selected.selectionDirectory!.key}`)))) {
    const key = navigationIdentityKey(selectedRoot.row.ref);
    const parent = candidates.get(key);
    if (parent && selectedRoot.row.ordinaryChildCount > 0) {
      visible.set(key, parent);
      params.directoryKeysByParent?.set(key, selected.selectionDirectory.key);
      pending.push(...[`children:${key}`, `children:${key}:viewer`].map((id) => ({ id, directoryKey: selected.selectionDirectory!.key })));
    }
  }
  const visited = new Set<string>();
  while (pending.length) {
    const { id, directoryKey } = pending.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const page = params.pages.get(id);
    // A retained global child page from another lens cannot establish
    // directory placement while its scoped replacement is still loading.
    if (params.directoryKeysByParent && directoryKey && id.startsWith("children:")
      && page?.selectionDirectory?.key !== directoryKey) continue;
    for (const entry of page?.entries ?? []) {
      const key = navigationIdentityKey(entry.row.ref);
      const parent = candidates.get(key);
      // A viewer lens can mount only the remote root. Its zero count cannot
      // veto the native owner's tray; directory membership alone is scoped.
      if (!parent || (directoryKey !== undefined && !entry.row.ordinaryChildCount) || visible.has(key)) continue;
      visible.set(key, parent);
      if (directoryKey) params.directoryKeysByParent?.set(key, directoryKey);
      pending.push(...[`children:${key}`, `children:${key}:viewer`].map((childId) => ({ id: childId, directoryKey })));
    }
  }
  return [...visible.values()];
}

/** Visible viewer mounts resolve row metadata from their explicit owners through the shared query pool. */
export function addVisibleMountedOwnerDemand(params: {
  demand: Map<string, NavigationQueryRequest>;
  pages: ReadonlyMap<string, import("@pwragent/shared/contracts/navigation").NavigationQueryPage>;
  target?: FederationTarget;
  selectedRef?: NavigationIdentity;
}): void {
  if (params.target?.scope === "remote") return;
  const owners = new Map<string, Map<string, NavigationIdentity>>();
  for (const [id, request] of params.demand) {
    if (request.federationTarget?.scope === "remote"
      || !(isLensCollectionId(id) || id.startsWith("directory:") || id.startsWith("directory-pins:")
        || id.startsWith("directory-snoozed:") || id.startsWith("directory-settled:") || id.startsWith("children:"))) continue;
    for (const { row } of params.pages.get(id)?.entries ?? []) {
      const owner = row.ref.ownerInstanceId;
      // Selected context already reads this identity from its owner.
      if (!owner || (params.selectedRef && navigationIdentityKey(params.selectedRef) === navigationIdentityKey(row.ref))) continue;
      const refs = owners.get(owner) ?? new Map<string, NavigationIdentity>();
      refs.set(navigationIdentityKey(row.ref), row.ref);
      owners.set(owner, refs);
    }
  }
  for (const [owner, byKey] of owners) {
    const refs = [...byKey].sort(([left], [right]) => left.localeCompare(right)).map(([, ref]) => ref);
    for (let offset = 0; offset < refs.length; offset += 100) {
      params.demand.set(`visible-owner:${JSON.stringify(owner)}:${offset}`, {
        protocol: 2, inventory: "owner", consumer: "main-sidebar", federationTarget: { scope: "remote", instanceId: owner },
        query: { kind: "exact", identities: refs.slice(offset, offset + 100) }, pageSize: 100,
      });
    }
  }
}
