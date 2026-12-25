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
  const signalsByKey = new Map<string, NavigationThreadStateSignals>();
  // Archived threads can outnumber the navigation inventory, so each slice
  // gets its own metadata budget and the main process can run between them.
  // A slice must not await: a turn or request that lands between two reads of
  // one thread would give it a state it never had.
  for (let offset = 0; offset < threads.length; offset += FACTS_SLICE_ROWS) {
    if (offset > 0) await setImmediate();
    signal?.throwIfAborted();
    const { threads: joined } = overlayStore.readNavigationQueryThreads({
      backend: "all",
      threads: threads.slice(offset, offset + FACTS_SLICE_ROWS)
        .map((thread) => ({ ...thread, threadStatus: registry.navigationThreadStatus(thread) })),
    });
    const slice = registry.withNavigationSubAgentActivity(
      registry.withNavigationPrimaryGitRepositories(markHeldAndWaitingRows(joined, registry)),
    );
    const requests = {
      evaluatedAt: Date.now(),
      inputRequestThreadKeys: registry.getNavigationInputRequestThreadKeys(),
      ...registry.getNavigationPendingRequestThreadKeysByKind(),
      openQuestionThreadKeys: getLocalOpenQuestionThreadKeys(),
    };
    for (const row of slice) {
      rows.push(row);
      signalsByKey.set(buildThreadIdentityKey(row.source, row.id), navigationThreadFilterSignals(row, requests));
    }
  }
  // Adds only the cached working tree, which no other field depends on.
  const hydrated = await registry.hydrateThreadGitWorkingStates(rows, { probeMissing: false });
  signal?.throwIfAborted();
  for (const row of hydrated) {
    const key = buildThreadIdentityKey(row.source, row.id);
    facts.set(key, { row, signals: signalsByKey.get(key)! });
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
