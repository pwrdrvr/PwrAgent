import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadSearchUnavailableScope } from "@pwragent/shared/contracts/thread-search";

/** Thread reads that failed for one reason on one provider. */
export type ThreadReadFailure = {
  backend: AppServerBackendKind;
  message: string;
  count: number;
};

/** What a search could not check, grouped for the screen to say once each. */
export type ThreadSearchCoverage = {
  /** One message per machine that could not be searched. It names the machine. */
  machineFailures: string[];
  /** Grouped by provider and reason, the largest group first. */
  threadReadFailures: ThreadReadFailure[];
  threadReadFailureCount: number;
  /** At least one machine searched titles and details but no messages. */
  messageSearchMissing: boolean;
  /** At least one machine left older messages or threads unread. */
  olderMessagesUnread: boolean;
};

/**
 * Sorts a response's `unavailableScopes` by their fields. Messages are for
 * display only: an owner on another version can word them differently.
 *
 * `backend` tells the two kinds of error apart. A machine that could not be
 * searched has none (`federated-content-search-service.ts`). A transcript
 * that could not be read carries its thread's provider, with one entry per
 * thread (`thread-search-provider-adapters.ts`), so a broken provider sends
 * as many entries as it has candidates.
 */
export function summarizeThreadSearchCoverage(
  scopes: readonly ThreadSearchUnavailableScope[],
): ThreadSearchCoverage {
  const machineFailures: string[] = [];
  const readFailures = new Map<string, ThreadReadFailure>();
  let threadReadFailureCount = 0;
  let messageSearchMissing = false;
  let olderMessagesUnread = false;
  for (const scope of scopes) {
    if (scope.reason === "error") {
      if (scope.backend === undefined) {
        machineFailures.push(scope.message);
        continue;
      }
      threadReadFailureCount += 1;
      const key = JSON.stringify([scope.backend, scope.message]);
      const failure = readFailures.get(key);
      if (failure) failure.count += 1;
      else readFailures.set(key, { backend: scope.backend, message: scope.message, count: 1 });
    } else if (scope.reason === "not_indexed") {
      olderMessagesUnread = true;
    } else if (scope.scope === "provider_content") {
      messageSearchMissing = true;
    }
    // The rest say that semantic search is off. This screen never asks for it.
  }
  return {
    machineFailures,
    threadReadFailures: [...readFailures.values()].sort((left, right) => right.count - left.count),
    threadReadFailureCount,
    messageSearchMissing,
    olderMessagesUnread,
  };
}

export function hasSearchFailures(coverage: ThreadSearchCoverage): boolean {
  return coverage.machineFailures.length > 0 || coverage.threadReadFailureCount > 0;
}

/** Whether the search read everything, so an empty result means no match. */
export function isCoverageComplete(coverage: ThreadSearchCoverage): boolean {
  return !hasSearchFailures(coverage)
    && !coverage.messageSearchMissing
    && !coverage.olderMessagesUnread;
}
