import { useMemo } from "react";
import type {
  NavigationDirectorySummary,
  NavigationThreadFilter,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  normalizeNavigationThreadFilter,
  passesNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { directoryFilterMatchedKeys } from "../../lib/navigation-window-demand";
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
 * owner lists only projects with a match once the index read for this filter
 * lands. An owner that predates the filter lists every project with no match
 * count: then each keeps its fold and its rows are filtered here, with the
 * same rule. Approval and input come only from the owner's own pending
 * requests, so its answer stands for those.
 */
export function useDirectoryThreadFilter<Directory extends Pick<NavigationDirectorySummary, "key">>(params: {
  active: boolean;
  filter?: NavigationThreadFilter;
  resources?: NavigationWindowQueriesState["resources"];
  directories: Directory[];
  now?: number;
  approvalRequestThreadKeys?: Record<string, boolean>;
  inputRequestThreadKeys?: Record<string, boolean>;
}): DirectoryThreadFilterView<Directory> {
  const { active, resources, directories, now, approvalRequestThreadKeys, inputRequestThreadKeys } = params;
  const filterKey = active ? JSON.stringify(normalizeNavigationThreadFilter(params.filter) ?? null) : "null";
  // Keyed on its content, so a caller's fresh but equal object reuses every memo below.
  const filter = useMemo(() => (JSON.parse(filterKey) as NavigationThreadFilter | null) ?? undefined, [filterKey]);
  const matches = useMemo(() => {
    if (!filter) return undefined;
    const index = resources?.get("directory-index");
    const query = index?.state.request.query;
    const page = index?.state.page;
    if (!page || query?.kind !== "directory-index"
      || JSON.stringify(normalizeNavigationThreadFilter(query.threadFilter)) !== filterKey) return undefined;
    const indexed = page.directories ?? [];
    const keys = indexed.length === 0 ? new Set<string>() : directoryFilterMatchedKeys(indexed);
    return keys && {
      keys,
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
      return passesNavigationThreadFilter(thread, filter, {
        ...(now !== undefined ? { now } : {}),
        needsInput: approvalRequestThreadKeys?.[key] === true || inputRequestThreadKeys?.[key] === true,
      });
    },
  } : undefined, [filter, openKeys, approvalRequestThreadKeys, inputRequestThreadKeys, now]);
  const shown = useMemo(
    () => openKeys ? directories.filter((directory) => openKeys.has(directory.key)) : directories,
    [openKeys, directories],
  );
  return { filter, matches, matcher, directories: shown };
}
