import { setImmediate } from "node:timers/promises";
import { navigationThreadFilterSignals } from "@pwragent/owner-core/navigation-query-projection";
import { buildThreadIdentityKey, type NavigationThreadFilter, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { passesNavigationThreadFilter, type NavigationThreadStateSignals } from "@pwragent/shared/navigation-thread-filter";
import { getLocalOpenQuestionThreadKeys } from "../operator-requests/open-question-thread-keys";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import type { DesktopBackendRegistry } from "./backend-registry";
import { markHeldAndWaitingRows } from "./navigation-row-marks";

/** Everything the Directories thread filter reads about one thread. */
export type NavigationFilterFacts = {
  row: NavigationThreadSummary;
  signals: NavigationThreadStateSignals;
};

/** By thread identity key. */
export type NavigationFilterFactsByKey = ReadonlyMap<string, NavigationFilterFacts>;

type NavigationFilterRegistry = Pick<
  DesktopBackendRegistry,
  | "getHeldQueuedTurnThreadKeys"
  | "getNavigationInputRequestThreadKeys"
  | "getNavigationPendingRequestThreadKeysByKind"
  | "hydrateThreadGitWorkingStates"
  | "navigationThreadStatus"
  | "withNavigationPrimaryGitRepositories"
  | "withNavigationSubAgentActivity"
>;

const FACTS_SLICE_ROWS = 500;

/**
 * A provider listing carries no unread state, reactions, working tree, held
 * messages or pending requests, so a search joins them here before it filters.
 * It reads the same overlay projection and registry state as the Directories
 * lens. It probes no Git checkout, writes nothing, and reconciles nothing.
 * Managed sub-agents have no navigation row, so they get no entry.
 */
export async function readNavigationFilterFacts(
  registry: NavigationFilterRegistry,
  threads: readonly AppServerThreadSummary[],
  signal?: AbortSignal,
): Promise<NavigationFilterFactsByKey> {
  const facts = new Map<string, NavigationFilterFacts>();
  if (threads.length === 0) return facts;
  const overlayStore = getDesktopOverlayStore();
  const rows: NavigationThreadSummary[] = [];
  // Archived threads can outnumber the navigation inventory, so each slice
  // gets its own metadata budget and the main process can run between them.
  for (let offset = 0; offset < threads.length; offset += FACTS_SLICE_ROWS) {
    if (offset > 0) await setImmediate();
    signal?.throwIfAborted();
    rows.push(...overlayStore.readNavigationQueryThreads({
      backend: "all",
      threads: threads.slice(offset, offset + FACTS_SLICE_ROWS)
        .map((thread) => ({ ...thread, threadStatus: registry.navigationThreadStatus(thread) })),
    }).threads);
  }
  const hydrated = await registry.hydrateThreadGitWorkingStates(
    registry.withNavigationPrimaryGitRepositories(markHeldAndWaitingRows(rows, registry)),
    { probeMissing: false },
  );
  signal?.throwIfAborted();
  const requests = {
    evaluatedAt: Date.now(),
    inputRequestThreadKeys: registry.getNavigationInputRequestThreadKeys(),
    ...registry.getNavigationPendingRequestThreadKeysByKind(),
    openQuestionThreadKeys: getLocalOpenQuestionThreadKeys(),
  };
  for (const row of registry.withNavigationSubAgentActivity(hydrated)) {
    facts.set(buildThreadIdentityKey(row.source, row.id), { row, signals: navigationThreadFilterSignals(row, requests) });
  }
  return facts;
}

/**
 * Joins what the navigation filter reads onto listed threads. Every
 * production search needs one: a listing carries none of those fields.
 */
export type NavigationFilterFactsReader = (
  threads: readonly AppServerThreadSummary[],
  signal?: AbortSignal,
) => Promise<NavigationFilterFactsByKey>;

/** The filter's fields that a search result carries to its viewer. */
export function navigationFilterResultFields(
  row: Partial<Pick<NavigationThreadSummary, "gitWorkingState" | "threadStatus" | "inbox" | "reactions">>,
) {
  return {
    ...(row.gitWorkingState ? { gitWorkingState: row.gitWorkingState } : {}),
    ...(row.threadStatus ? { threadStatus: row.threadStatus } : {}),
    ...(row.inbox ? { inbox: row.inbox } : {}),
    ...(row.reactions?.length ? { reactions: row.reactions } : {}),
  };
}

/** Without facts, a listed thread is judged by whatever fields it carries. */
export function threadPassesNavigationFilter(
  thread: AppServerThreadSummary,
  filter: NavigationThreadFilter,
  facts: NavigationFilterFacts | undefined,
): boolean {
  if (facts) return passesNavigationThreadFilter(facts.row, filter, facts.signals);
  const summary = thread as Partial<NavigationThreadSummary> & AppServerThreadSummary;
  return passesNavigationThreadFilter({ ...summary, inbox: summary.inbox ?? { inInbox: false } }, filter);
}
