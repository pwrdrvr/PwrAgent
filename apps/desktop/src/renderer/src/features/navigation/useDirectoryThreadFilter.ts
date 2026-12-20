import { useMemo } from "react";
import type {
  NavigationDirectoryRow,
  NavigationDirectorySummary,
  NavigationThreadFilter,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  normalizeNavigationThreadFilter,
  passesNavigationThreadFilter,
  wireNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { DIRECTORY_FILTER_INDEX_RESOURCE_ID, directoryFilterMatchedKeys } from "../../lib/navigation-window-demand";
import type { NavigationWindowQueriesState } from "../../lib/navigation-window-queries";

export type DirectoryThreadFilterView<Directory> = {
  /** The normalized v2 filter, while Directories shows one. */
  filter?: NavigationThreadFilter;
  /** The owner's matching projects, per-project counts, and total, once its filtered index lands. */
  matches?: { keys: ReadonlySet<string>; total: number; countByKey: ReadonlyMap<string, number> };
  /** `DirectoriesList`'s `threadFilter`. */
  matcher?: {
    openKeys?: ReadonlySet<string>;
    matches: (thread: NavigationThreadSummary) => boolean;
  };
  /** The projects to draw: the owner's matches, or every project before they land. */
  directories: Directory[];
};

/**
 * The Directories lens's thread filter (v2), read off the window's pages. The
 * filter's own directory index (`DIRECTORY_FILTER_INDEX_RESOURCE_ID`) lists
 * only projects with a match once it lands; the shared directory index, and
 * with it every app consumer of the project list, never narrows. An owner
 * that predates v2 (or the filter altogether) returns no match counts for
 * multi-state / exclude / git filters: then each project keeps its fold and
 * the viewer filters each project's rows with the shared v2 rule. Approval
 * and input come only from the owner's own pending requests, so when those
 * are sole single-state includes on a v1/v2 owner, the owner's answer stands.
 */
export function useDirectoryThreadFilter<Directory extends Pick<NavigationDirectorySummary, "key">>(params: {
  active: boolean;
  filter?: NavigationThreadFilter;
  supportsThreadFilterV2?: boolean;
  resources?: NavigationWindowQueriesState["resources"];
  directories: Directory[];
  /** A matching project the window's own list does not hold yet, as the list draws it. */
  fromRow: (row: NavigationDirectoryRow) => Directory;
  now?: number;
  approvalRequestThreadKeys?: Record<string, boolean>;
  inputRequestThreadKeys?: Record<string, boolean>;
}): DirectoryThreadFilterView<Directory> {
  const {
    active,
    resources,
    directories,
    fromRow,
    now,
    approvalRequestThreadKeys,
    inputRequestThreadKeys,
    supportsThreadFilterV2 = true,
  } = params;
  const filterKey = active ? JSON.stringify(normalizeNavigationThreadFilter(params.filter) ?? null) : "null";
  // Keyed on its content, so a caller's fresh but equal object reuses every memo below.
  const filter = useMemo(() => (JSON.parse(filterKey) as NavigationThreadFilter | null) ?? undefined, [filterKey]);
  const wired = useMemo(() => wireNavigationThreadFilter(filter, supportsThreadFilterV2), [filter, supportsThreadFilterV2]);
  const wireFilterKey = useMemo(() => JSON.stringify(normalizeNavigationThreadFilter(wired.threadFilter) ?? null), [wired.threadFilter]);

  const matches = useMemo(() => {
    if (!filter || wired.viewerFilters) return undefined;
    const index = resources?.get(DIRECTORY_FILTER_INDEX_RESOURCE_ID);
    const query = index?.state.request.query;
    const page = index?.state.page;
    if (!page || query?.kind !== "directory-index"
      || JSON.stringify(normalizeNavigationThreadFilter(query.threadFilter) ?? null) !== wireFilterKey) {
      return undefined;
    }
    const indexed = page.directories ?? [];
    const keys = indexed.length === 0 ? new Set<string>() : directoryFilterMatchedKeys(indexed);
    if (!keys) return undefined;
    const countByKey = new Map<string, number>();
    let total = 0;
    for (const directory of indexed) {
      const count = directory.threadFilterMatchCount ?? 0;
      if (keys.has(directory.key)) countByKey.set(directory.key, count);
      total += count;
    }
    return {
      keys,
      rows: indexed.filter((directory) => keys.has(directory.key)),
      total,
      countByKey,
    };
  }, [filter, wireFilterKey, wired.viewerFilters, resources]);

  const openKeys = matches?.keys;
  const matcher = useMemo(() => filter ? {
    openKeys,
    matches: (thread: NavigationThreadSummary) => {
      // If the owner authoritatively filtered a single approval/input include
      // (without excludes or other states), keep its rows since only the owner
      // knows its pending server requests; still apply git + reactions locally.
      const onlyOwnerPendingState =
        !wired.viewerFilters
        && !filter.states?.exclude?.length
        && filter.states?.include?.length === 1
        && (filter.states.include[0] === "approval" || filter.states.include[0] === "input");
      if (onlyOwnerPendingState) {
        return passesNavigationThreadFilter(thread, {
          ...(filter.git ? { git: filter.git } : {}),
          ...(filter.reactions ? { reactions: filter.reactions } : {}),
        });
      }
      const key = threadSummaryIdentityKey(thread);
      const rowNeedsInput = (thread as { needsInput?: boolean }).needsInput === true;
      const hasApproval = approvalRequestThreadKeys?.[key] === true;
      const hasInputRequest = inputRequestThreadKeys?.[key] === true;
      return passesNavigationThreadFilter(thread, filter, {
        ...(now !== undefined ? { now } : {}),
        needsInput: rowNeedsInput || hasApproval || hasInputRequest,
        hasApproval,
        hasInputRequest,
      });
    },
  } : undefined, [filter, openKeys, wired.viewerFilters, approvalRequestThreadKeys, inputRequestThreadKeys, now]);

  // The filter index's own rows, in its order: a matching project can lie past
  // the shared index's first page. The window's row wins where it has one.
  const shown = useMemo(() => {
    if (!matches) return directories;
    const known = new Map(directories.map((directory) => [directory.key, directory]));
    return matches.rows.map((row) => known.get(row.key) ?? fromRow(row));
  }, [matches, directories, fromRow]);

  const counted = useMemo(
    () => matches && { keys: matches.keys, total: matches.total, countByKey: matches.countByKey },
    [matches],
  );
  return { filter, matches: counted, matcher, directories: shown };
}
