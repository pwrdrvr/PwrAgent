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
} from "@pwragent/shared/navigation-thread-filter";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { DIRECTORY_FILTER_INDEX_RESOURCE_ID, directoryFilterMatchedKeys } from "../../lib/navigation-window-demand";
import type { NavigationWindowQueriesState } from "../../lib/navigation-window-queries";

export type DirectoryThreadFilterView<Directory> = {
  /** The normalized filter, while Directories shows one. */
  filter?: NavigationThreadFilter;
  /** The owner's matching projects and their match total, once its filtered index lands. */
  matches?: { keys: ReadonlySet<string>; total: number };
  /** `DirectoriesList`'s `threadFilter`. */
  matcher?: {
    openKeys?: ReadonlySet<string>;
    matches: (thread: NavigationThreadSummary) => boolean;
  };
  /** The projects to draw: the owner's matches, or every project before they land. */
  directories: Directory[];
};

/**
 * The Directories lens's thread filter, read off the window's pages. The
 * filter's own directory index (`DIRECTORY_FILTER_INDEX_RESOURCE_ID`) lists
 * only projects with a match once it lands; the shared directory index, and
 * with it every app consumer of the project list, never narrows. An owner
 * that predates the filter lists every project with no match count: then each
 * keeps its fold and its rows are filtered here, with the same rule. Approval
 * and input come only from the owner's own pending requests, so its answer
 * stands for those.
 */
export function useDirectoryThreadFilter<Directory extends Pick<NavigationDirectorySummary, "key">>(params: {
  active: boolean;
  filter?: NavigationThreadFilter;
  resources?: NavigationWindowQueriesState["resources"];
  directories: Directory[];
  /** A matching project the window's own list does not hold yet, as the list draws it. */
  fromRow: (row: NavigationDirectoryRow) => Directory;
  now?: number;
  approvalRequestThreadKeys?: Record<string, boolean>;
  inputRequestThreadKeys?: Record<string, boolean>;
}): DirectoryThreadFilterView<Directory> {
  const { active, resources, directories, fromRow, now, approvalRequestThreadKeys, inputRequestThreadKeys } = params;
  const filterKey = active ? JSON.stringify(normalizeNavigationThreadFilter(params.filter) ?? null) : "null";
  // Keyed on its content, so a caller's fresh but equal object reuses every memo below.
  const filter = useMemo(() => (JSON.parse(filterKey) as NavigationThreadFilter | null) ?? undefined, [filterKey]);
  const matches = useMemo(() => {
    if (!filter) return undefined;
    const index = resources?.get(DIRECTORY_FILTER_INDEX_RESOURCE_ID);
    const query = index?.state.request.query;
    const page = index?.state.page;
    if (!page || query?.kind !== "directory-index"
      || JSON.stringify(normalizeNavigationThreadFilter(query.threadFilter)) !== filterKey) return undefined;
    const indexed = page.directories ?? [];
    const keys = indexed.length === 0 ? new Set<string>() : directoryFilterMatchedKeys(indexed);
    return keys && {
      keys,
      rows: indexed.filter((directory) => keys.has(directory.key)),
      total: indexed.reduce((total, directory) => total + (directory.threadFilterMatchCount ?? 0), 0),
    };
  }, [filter, filterKey, resources]);
  const openKeys = matches?.keys;
  const matcher = useMemo(() => filter ? {
    openKeys,
    matches: (thread: NavigationThreadSummary) => {
      if (filter.state === "approval" || filter.state === "input") {
        return passesNavigationThreadFilter(thread, { reactions: filter.reactions });
      }
      const key = threadSummaryIdentityKey(thread);
      // The owner's row carries its own pending-request signal, which this
      // window's key maps lack for a peer's thread or in a remote window.
      const rowNeedsInput = (thread as { needsInput?: boolean }).needsInput === true;
      return passesNavigationThreadFilter(thread, filter, {
        ...(now !== undefined ? { now } : {}),
        needsInput: rowNeedsInput || approvalRequestThreadKeys?.[key] === true || inputRequestThreadKeys?.[key] === true,
      });
    },
  } : undefined, [filter, openKeys, approvalRequestThreadKeys, inputRequestThreadKeys, now]);
  // The filter index's own rows, in its order: a matching project can lie past
  // the shared index's first page. The window's row wins where it has one.
  const shown = useMemo(() => {
    if (!matches) return directories;
    const known = new Map(directories.map((directory) => [directory.key, directory]));
    return matches.rows.map((row) => known.get(row.key) ?? fromRow(row));
  }, [matches, directories, fromRow]);
  const counted = useMemo(() => matches && { keys: matches.keys, total: matches.total }, [matches]);
  return { filter, matches: counted, matcher, directories: shown };
}
