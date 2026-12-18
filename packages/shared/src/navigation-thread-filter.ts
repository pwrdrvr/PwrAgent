import {
  navigationThreadInAttentionScope,
  type NavigationAttentionScope,
  type NavigationThreadFilter,
  type NavigationThreadSummary,
} from "./contracts/navigation";
import {
  normalizeNavigationReactionFilter,
  passesNavigationReactionFilter,
} from "./navigation-reaction-filter";

/**
 * The Directories lens's thread filter: the rules the owner filters projects
 * and their threads with, the viewer re-applies to a page from an older
 * owner, and the lens card counts with. One module, so the three cannot
 * drift.
 *
 * A state kind is the Attention card's vocabulary (`NavigationAttentionScope`)
 * without its membership test: Directories lists every ordinary thread
 * outside Settled, so Held and Waiting find quiet threads too. The split of
 * "In progress" by machine is Attention's alone.
 */

/** The kinds the Directories card offers, in its order. */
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

/** The thread fields a state match reads. */
export type NavigationThreadStateFields = Parameters<typeof navigationThreadInAttentionScope>[0];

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
 * The one canonical shape: an unknown or machine-split kind dropped, the
 * emoji selection normalized, `undefined` when nothing is selected, so an
 * empty filter and no filter share one query key.
 */
export function normalizeNavigationThreadFilter(
  filter: NavigationThreadFilter | undefined,
): NavigationThreadFilter | undefined {
  if (!filter) return undefined;
  const state = isNavigationDirectoryStateKind(filter.state) ? filter.state : undefined;
  const reactions = normalizeNavigationReactionFilter(filter.reactions);
  if (!state && !reactions) return undefined;
  return { ...(state ? { state } : {}), ...(reactions ? { reactions } : {}) };
}

export function isNavigationThreadFilterActive(filter: NavigationThreadFilter | undefined): boolean {
  return normalizeNavigationThreadFilter(filter) !== undefined;
}

/** State and emoji AND together; an absent part passes. */
export function passesNavigationThreadFilter(
  thread: NavigationThreadStateFields & Pick<NavigationThreadSummary, "reactions">,
  filter: NavigationThreadFilter | undefined,
  signals?: NavigationThreadStateSignals,
): boolean {
  if (!filter) return true;
  if (filter.state && !navigationThreadMatchesState(thread, filter.state, signals)) return false;
  return passesNavigationReactionFilter(thread.reactions, filter.reactions);
}

/**
 * Counts one thread into a Directories card tally. The caller skips threads
 * in Settled and non-ordinary threads.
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
