import {
  NAVIGATION_GIT_FILTER_KINDS,
  navigationThreadInAttentionScope,
  type NavigationAttentionScope,
  type NavigationGitFilterKind,
  type NavigationGitStateCounts,
  type NavigationThreadFilter,
  type NavigationThreadSummary,
  type NavigationTriList,
  type PrSummary,
} from "./contracts/navigation";
import type { ThreadGitWorkingState } from "./contracts/normalized-app-server";
import { effectiveUnpushedCommitCount } from "./landed-pull-request";
import {
  normalizeNavigationReactionFilter,
  passesNavigationReactionFilter,
} from "./navigation-reaction-filter";
import {
  cycleTri,
  isTriActive,
  normalizeTri,
  passesFacet,
  removeTri,
  triState,
  type NavigationTriState,
} from "./navigation-tri-filter";

/**
 * The Directories lens's thread filter (v2): the rules the owner filters
 * projects and their threads with, the viewer re-applies to a page from an
 * older owner, and the lens card counts with. One module, so the three cannot
 * drift.
 *
 * Facets: `states`, `git` (working tree), and `reactions` (emoji).
 * - Within a facet: includes OR; any matching exclude vetoes.
 * - Across facets: facets AND together.
 * - An empty facet passes everything.
 * - Unknown Git status (`gitWorkingState == null`): fails any `git.include`
 *   and passes any `git.exclude`.
 *
 * Legacy v1 `state` folds into `states.include` on normalization and is only
 * emitted on the wire when targeting a v1 owner with a single state include.
 */

/** The state kinds the Directories card offers, in its order. */
export const NAVIGATION_DIRECTORY_STATE_KINDS = [
  "active",
  "review",
  "approval",
  "input",
  "held",
  "delivery",
  "blocked",
  "question",
  "failed",
  "waiting",
] as const satisfies readonly NavigationAttentionScope[];

export type NavigationDirectoryStateKind = (typeof NAVIGATION_DIRECTORY_STATE_KINDS)[number];

export function isNavigationDirectoryStateKind(value: unknown): value is NavigationDirectoryStateKind {
  return typeof value === "string" && (NAVIGATION_DIRECTORY_STATE_KINDS as readonly string[]).includes(value);
}

export function isNavigationGitFilterKind(value: unknown): value is NavigationGitFilterKind {
  return typeof value === "string" && (NAVIGATION_GIT_FILTER_KINDS as readonly string[]).includes(value);
}

/** The thread fields a state/git match reads. */
export type NavigationThreadStateFields = Parameters<typeof navigationThreadInAttentionScope>[0] & {
  gitWorkingState?: ThreadGitWorkingState;
  prs?: readonly PrSummary[];
  gitBranch?: string;
  observedGitBranch?: string;
  primaryGitRepository?: string;
};

/** The owner-side signals a row may not carry itself (pending server requests). */
export type NavigationThreadStateSignals = {
  now?: number;
  needsInput?: boolean;
  hasApproval?: boolean;
  hasInputRequest?: boolean;
  hasOpenQuestion?: boolean;
};

/**
 * Whether a thread outside Settled is of `kind`'s state. An actively snoozed
 * thread matches only through an Attention breakthrough (approval, question,
 * held message, or failed turn), as it would on Attention.
 */
export function navigationThreadMatchesState(
  thread: NavigationThreadStateFields,
  kind: NavigationAttentionScope,
  signals?: NavigationThreadStateSignals,
): boolean {
  return navigationThreadInAttentionScope(thread, kind, signals);
}

/**
 * The working-tree kinds a thread carries, or `undefined` when its working
 * state is unknown (no checkout, never probed, or omitted by a peer).
 * `dirtyFiles` already counts untracked files on current owners, and the OR
 * preserves correctness if that invariant ever changes.
 */
export type NavigationThreadGitContext = {
  prs?: readonly PrSummary[] | null;
  branch?: string | null;
  repositoryKey?: string | null;
};

export function navigationThreadGitKinds(
  gitWorkingState: ThreadGitWorkingState | null | undefined,
  context?: NavigationThreadGitContext,
): NavigationGitFilterKind[] | undefined {
  if (!gitWorkingState) return undefined;
  const kinds: NavigationGitFilterKind[] = [];
  if ((gitWorkingState.dirtyFiles ?? 0) > 0 || (gitWorkingState.untrackedFiles ?? 0) > 0) {
    kinds.push("uncommitted");
  }
  if (
    (gitWorkingState.unpushedCommits ?? 0) > 0
    && effectiveUnpushedCommitCount({
      gitWorkingState,
      prs: context?.prs,
      branch: context?.branch,
      repositoryKey: context?.repositoryKey,
    }) > 0
  ) {
    kinds.push("unpushed");
  }
  return kinds;
}

/**
 * The one canonical v2 shape: legacy v1 `state` folded into `states.include`,
 * unknown/machine-split kinds dropped, exclude winning over include per key,
 * canonical card order, `undefined` when nothing is selected so an empty
 * filter and no filter share one query key.
 */
export function normalizeNavigationThreadFilter(
  filter: NavigationThreadFilter | undefined,
): NavigationThreadFilter | undefined {
  if (!filter) return undefined;
  const legacyInclude: NavigationDirectoryStateKind[] = isNavigationDirectoryStateKind(filter.state)
    ? [filter.state]
    : [];
  const rawStatesInclude = Array.isArray(filter.states?.include)
    ? filter.states.include.filter(isNavigationDirectoryStateKind)
    : [];
  const rawStatesExclude = Array.isArray(filter.states?.exclude)
    ? filter.states.exclude.filter(isNavigationDirectoryStateKind)
    : [];
  const states = normalizeTri<NavigationDirectoryStateKind>(
    {
      include: [...legacyInclude, ...rawStatesInclude],
      exclude: rawStatesExclude,
    },
    NAVIGATION_DIRECTORY_STATE_KINDS,
  );
  const git = normalizeTri<NavigationGitFilterKind>(
    filter.git
      ? {
        include: Array.isArray(filter.git.include) ? filter.git.include.filter(isNavigationGitFilterKind) : [],
        exclude: Array.isArray(filter.git.exclude) ? filter.git.exclude.filter(isNavigationGitFilterKind) : [],
      }
      : undefined,
    NAVIGATION_GIT_FILTER_KINDS,
  );
  const reactions = normalizeNavigationReactionFilter(filter.reactions);
  if (!states && !git && !reactions) return undefined;
  return {
    ...(states ? { states } : {}),
    ...(git ? { git } : {}),
    ...(reactions ? { reactions } : {}),
  };
}

export function isNavigationThreadFilterActive(filter: NavigationThreadFilter | undefined): boolean {
  return normalizeNavigationThreadFilter(filter) !== undefined;
}

export function navigationThreadFilterStateMode(
  filter: NavigationThreadFilter | undefined,
  kind: NavigationDirectoryStateKind,
): NavigationTriState {
  const normalized = normalizeNavigationThreadFilter(filter);
  return triState(normalized?.states as NavigationTriList<NavigationDirectoryStateKind> | undefined, kind);
}

export function navigationThreadFilterGitMode(
  filter: NavigationThreadFilter | undefined,
  kind: NavigationGitFilterKind,
): NavigationTriState {
  const normalized = normalizeNavigationThreadFilter(filter);
  return triState(normalized?.git, kind);
}

export function cycleNavigationThreadFilterState(
  filter: NavigationThreadFilter | undefined,
  kind: NavigationDirectoryStateKind,
): NavigationThreadFilter | undefined {
  const normalized = normalizeNavigationThreadFilter(filter);
  const nextStates = cycleTri(
    normalized?.states as NavigationTriList<NavigationDirectoryStateKind> | undefined,
    kind,
    NAVIGATION_DIRECTORY_STATE_KINDS,
  );
  return normalizeNavigationThreadFilter({
    ...(normalized ?? {}),
    state: undefined,
    states: nextStates,
  });
}

export function cycleNavigationThreadFilterGit(
  filter: NavigationThreadFilter | undefined,
  kind: NavigationGitFilterKind,
): NavigationThreadFilter | undefined {
  const normalized = normalizeNavigationThreadFilter(filter);
  const nextGit = cycleTri(normalized?.git, kind, NAVIGATION_GIT_FILTER_KINDS);
  return normalizeNavigationThreadFilter({
    ...(normalized ?? {}),
    state: undefined,
    git: nextGit,
  });
}

export function removeNavigationThreadFilterState(
  filter: NavigationThreadFilter | undefined,
  kind: NavigationDirectoryStateKind,
): NavigationThreadFilter | undefined {
  const normalized = normalizeNavigationThreadFilter(filter);
  if (!normalized?.states) return normalized;
  return normalizeNavigationThreadFilter({
    ...normalized,
    states: removeTri(
      normalized.states as NavigationTriList<NavigationDirectoryStateKind>,
      kind,
      NAVIGATION_DIRECTORY_STATE_KINDS,
    ),
  });
}

export function removeNavigationThreadFilterGit(
  filter: NavigationThreadFilter | undefined,
  kind: NavigationGitFilterKind,
): NavigationThreadFilter | undefined {
  const normalized = normalizeNavigationThreadFilter(filter);
  if (!normalized?.git) return normalized;
  return normalizeNavigationThreadFilter({
    ...normalized,
    git: removeTri(normalized.git, kind, NAVIGATION_GIT_FILTER_KINDS),
  });
}

export function clearNavigationThreadFilterFacet(
  filter: NavigationThreadFilter | undefined,
  facet: "states" | "git" | "reactions",
): NavigationThreadFilter | undefined {
  const normalized = normalizeNavigationThreadFilter(filter);
  if (!normalized) return undefined;
  const next: NavigationThreadFilter = { ...normalized };
  delete next[facet];
  return normalizeNavigationThreadFilter(next);
}

/**
 * Collect the state kinds `thread` currently satisfies, for `passesFacet`.
 */
export function navigationThreadMatchedStates(
  thread: NavigationThreadStateFields,
  signals?: NavigationThreadStateSignals,
): NavigationDirectoryStateKind[] {
  const matched: NavigationDirectoryStateKind[] = [];
  for (const kind of NAVIGATION_DIRECTORY_STATE_KINDS) {
    if (navigationThreadMatchesState(thread, kind, signals)) matched.push(kind);
  }
  return matched;
}

/**
 * State, working-tree, and emoji facets AND together; within each facet
 * includes OR and excludes veto. An absent facet passes.
 */
export function passesNavigationThreadFilter(
  thread: NavigationThreadStateFields & Pick<NavigationThreadSummary, "reactions">,
  filter: NavigationThreadFilter | undefined,
  signals?: NavigationThreadStateSignals,
): boolean {
  const normalized = normalizeNavigationThreadFilter(filter);
  if (!normalized) return true;
  if (isTriActive(normalized.states)) {
    const states = normalized.states as NavigationTriList<NavigationDirectoryStateKind>;
    const exclude = states.exclude ?? [];
    for (const kind of exclude) {
      if (navigationThreadMatchesState(thread, kind, signals)) return false;
    }
    const include = states.include ?? [];
    if (include.length > 0 && !include.some((kind) => navigationThreadMatchesState(thread, kind, signals))) {
      return false;
    }
  }
  if (isTriActive(normalized.git)) {
    const kinds = navigationThreadGitKinds(thread.gitWorkingState, {
      prs: thread.prs,
      branch: thread.observedGitBranch ?? thread.gitBranch,
      repositoryKey: thread.primaryGitRepository,
    });
    if (!passesFacet(kinds, normalized.git)) return false;
  }
  return passesNavigationReactionFilter(thread.reactions, normalized.reactions);
}

/**
 * Counts one thread into a Directories card state tally. The caller skips
 * threads in Settled and non-ordinary threads.
 */
export function addNavigationThreadStateCounts(
  counts: Partial<Record<NavigationAttentionScope, number>>,
  thread: NavigationThreadStateFields,
  signals?: NavigationThreadStateSignals,
): void {
  for (const kind of NAVIGATION_DIRECTORY_STATE_KINDS) {
    if (navigationThreadMatchesState(thread, kind, signals)) counts[kind] = (counts[kind] ?? 0) + 1;
  }
}

/**
 * Counts one thread into a Directories card working-tree tally. The caller
 * skips threads in Settled and non-ordinary threads.
 */
export function addNavigationThreadGitCounts(
  counts: NavigationGitStateCounts,
  gitWorkingState: ThreadGitWorkingState | null | undefined,
  context?: NavigationThreadGitContext,
): void {
  const kinds = navigationThreadGitKinds(gitWorkingState, context);
  if (kinds === undefined) {
    counts.unknown += 1;
    return;
  }
  for (const kind of kinds) {
    counts[kind] += 1;
  }
}

/**
 * Decide what `threadFilter` to send over the wire to an owner, and whether
 * the viewer must re-filter the returned rows locally.
 *
 * - A v2 owner (`supportsV2 === true`) receives the normalized v2 filter and
 *   filters authoritatively before paging.
 * - A v1 owner understands only single `state` + `reactions`. It gets `state`
 *   only when the filter has exactly one state include, zero state excludes,
 *   and no `git` facet; otherwise `state` is omitted and `viewerFilters` is
 *   `true` so the viewer applies the full v2 rule over the returned page.
 */
export function wireNavigationThreadFilter(
  filter: NavigationThreadFilter | undefined,
  supportsV2: boolean,
): { threadFilter: NavigationThreadFilter | undefined; viewerFilters: boolean } {
  const normalized = normalizeNavigationThreadFilter(filter);
  if (!normalized) return { threadFilter: undefined, viewerFilters: false };
  if (supportsV2) return { threadFilter: normalized, viewerFilters: false };
  const singleStateInclude =
    Boolean(normalized.states?.include?.length === 1)
    && !normalized.states?.exclude?.length
    && !isTriActive(normalized.git);
  const v1: NavigationThreadFilter = {
    ...(singleStateInclude ? { state: normalized.states!.include![0] } : {}),
    ...(normalized.reactions ? { reactions: normalized.reactions } : {}),
  };
  const exact = singleStateInclude || (!isTriActive(normalized.states) && !isTriActive(normalized.git));
  const hasWire = Boolean(v1.state || v1.reactions);
  return {
    threadFilter: hasWire ? v1 : undefined,
    viewerFilters: !exact,
  };
}
