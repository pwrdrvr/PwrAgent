import type { AgentEvent } from "@pwragent/shared/contracts/agent";

export interface FactoryKnownThreadIds {
  prThreadIds: ReadonlySet<string>;
  localThreadIds: ReadonlySet<string>;
}

export interface FactoryAgentEventRefreshDecision {
  refreshPrProjection: boolean;
  refreshLocalItems: boolean;
  /** True when the event was handled as a peer connectivity transition and needs no local-only post-processing. */
  stopAfterRefresh?: boolean;
}

function extractEventThreadIds(params: {
  threadId?: unknown;
  threadIds?: unknown;
} | undefined): string[] {
  const ids: string[] = [];
  if (typeof params?.threadId === "string" && params.threadId.length > 0) {
    ids.push(params.threadId);
  }
  if (Array.isArray(params?.threadIds)) {
    for (const candidate of params.threadIds) {
      if (typeof candidate === "string" && candidate.length > 0 && !ids.includes(candidate)) {
        ids.push(candidate);
      }
    }
  }
  return ids;
}

/**
 * Classifies an incoming local or federated `AgentEvent` for Factory refreshes.
 * Unwraps `navigation/invalidated` envelopes to `params.sourceMethod` so remote
 * navigation-subscribed peers (whose transcripts are not open in this window)
 * trigger live pre-PR and PR-projection refreshes.
 */
export function classifyFactoryAgentEventRefresh(
  event: Pick<AgentEvent, "notification" | "federationTarget">,
  known: FactoryKnownThreadIds,
): FactoryAgentEventRefreshDecision {
  const rawMethod = event.notification.method;
  const isRemote = event.federationTarget?.scope === "remote";
  const params = event.notification.params as {
    sourceMethod?: unknown;
    threadId?: unknown;
    threadIds?: unknown;
    navigationChanged?: boolean;
  } | undefined;
  const method = rawMethod === "navigation/invalidated" && typeof params?.sourceMethod === "string"
    ? params.sourceMethod
    : rawMethod;
  const threadIds = extractEventThreadIds(params);
  const matchesPr = threadIds.some((id) => known.prThreadIds.has(id));
  const matchesLocal = threadIds.some((id) => known.localThreadIds.has(id));
  const hasSpecificThread = threadIds.length > 0;

  if (method === "federation/peerStatus/changed") {
    return { refreshPrProjection: true, refreshLocalItems: true, stopAfterRefresh: true };
  }
  if (method === "thread/pullRequests/updated") {
    return { refreshPrProjection: true, refreshLocalItems: true };
  }
  if (method === "thread/todos/changed") {
    // Managed review creations/settlements and post-merge continuation updates emit
    // thread/todos/changed locally and across peers. Newly merged threads transition
    // from `prThreadIds` into local continuation items, so matching either set refreshes local items.
    return {
      refreshPrProjection: !hasSpecificThread || matchesPr || isRemote,
      refreshLocalItems: !hasSpecificThread || matchesLocal || matchesPr || isRemote,
    };
  }
  if (
    method === "thread/lock/updated"
    || method === "thread/settled/updated"
    || method === "thread/snooze/updated"
    || method === "thread/archived"
    || method === "thread/unarchived"
    || method === "thread/closed"
  ) {
    return {
      refreshPrProjection: !hasSpecificThread || matchesPr,
      refreshLocalItems: !hasSpecificThread || matchesLocal || isRemote,
    };
  }
  if (
    method === "turn/started"
    || method === "turn/completed"
    || method === "thread/name/updated"
  ) {
    // Only refresh Factory projections for threads already shown in Factory (or remote
    // turns that may make a peer thread newly eligible in Pre-PR).
    return {
      refreshPrProjection: matchesPr,
      refreshLocalItems: matchesLocal || (isRemote && (hasSpecificThread || rawMethod === "navigation/invalidated")),
    };
  }
  if (
    (method === "thread/started" && params?.navigationChanged !== false)
    || method === "thread/gitWorkingState/updated"
    || method === "navigation/threadGitWorkingState/updated"
    || (!isRemote && method === "factory/reviewCoverage/updated")
  ) {
    return { refreshPrProjection: false, refreshLocalItems: true };
  }
  return { refreshPrProjection: false, refreshLocalItems: false };
}
