import { randomUUID } from "node:crypto";
import { buildFederatedThreadRef, federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadFilter } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import {
  normalizeThreadSearchLimit,
  type ThreadSearchRequest,
  type ThreadSearchResponse,
  type ThreadSearchRemoteInstance,
  type ThreadSearchResult,
} from "@pwragent/shared/contracts/thread-search";
import {
  normalizeNavigationThreadFilter,
  passesNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import {
  matchesThreadSearchMachineFilter,
  parseThreadSearchFilterQuery,
  serializeThreadSearchFilterQuery,
} from "@pwragent/shared/thread-search-query";
import type { FederationBackendOperations } from "./federation-backend-bridge";
import { hasFederationErrorCode } from "./federation-rpc";

export type ContentSearchPeer = {
  instanceId: string;
  label: string;
  shortLabel?: string;
  supportsThreadFilter?: boolean;
  backend: Pick<Required<FederationBackendOperations>, "searchThreadContent" | "cancelThreadContentSearch">;
};

function mergeThreadFilters(
  a: NavigationThreadFilter | undefined,
  b: NavigationThreadFilter | undefined,
): NavigationThreadFilter | undefined {
  const normA = normalizeNavigationThreadFilter(a);
  const normB = normalizeNavigationThreadFilter(b);
  if (!normA) return normB;
  if (!normB) return normA;
  return normalizeNavigationThreadFilter({
    states: {
      include: [...(normA.states?.include ?? []), ...(normB.states?.include ?? [])],
      exclude: [...(normA.states?.exclude ?? []), ...(normB.states?.exclude ?? [])],
    },
    git: {
      include: [...(normA.git?.include ?? []), ...(normB.git?.include ?? [])],
      exclude: [...(normA.git?.exclude ?? []), ...(normB.git?.exclude ?? [])],
    },
    reactions: {
      include: [...(normA.reactions?.include ?? []), ...(normB.reactions?.include ?? [])],
      exclude: [...(normA.reactions?.exclude ?? []), ...(normB.reactions?.exclude ?? [])],
    },
  });
}

function resultMatchesThreadFilter(
  result: ThreadSearchResult,
  filter: NavigationThreadFilter,
): boolean {
  // Under an include on states or git, an older peer's result that lacks the
  // required fields cannot be verified and must be dropped.
  const hasStateInclude = Boolean(filter.states?.include?.length);
  if (hasStateInclude && result.threadStatus === undefined && result.inbox === undefined) {
    return false;
  }
  return passesNavigationThreadFilter(
    {
      threadStatus: result.threadStatus,
      inbox: result.inbox ?? { inInbox: false },
      gitWorkingState: result.gitWorkingState,
      reactions: result.reactions,
    },
    filter,
  );
}

// Owners before v1.6.38 cannot negotiate search.threads. The refusal can
// also come from an older gateway on the route. Neither may fall back to the
// per-thread walk, which finds a different set of threads.
function peerFailureMessage(error: unknown): string {
  if (hasFederationErrorCode(error, "method_not_found")) return "Update PwrAgent on this instance to search message content.";
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  switch (code) {
    case WireErrorCode.ERR_PROFILE_UNSUPPORTED:
    case WireErrorCode.ERR_UNSUPPORTED_VERSION:
      return "Update PwrAgent on this instance, and on any gateway used to reach it, to search message content.";
    // The viewer's own cancel never gets here, so a cancelled call ran out of time.
    case WireErrorCode.ERR_DEADLINE_EXCEEDED:
    case WireErrorCode.ERR_CANCELLED:
      return "The search did not finish in time.";
    case WireErrorCode.ERR_SCOPE_DENIED:
      return "This instance does not allow searching its message content.";
    case WireErrorCode.ERR_PEER_OFFLINE:
    case WireErrorCode.ERR_PEER_DISCONNECTED:
      return "This instance disconnected during the search.";
    default:
      return error instanceof Error ? error.message : String(error);
  }
}

/** Run the same search on each owner, publishing each answer independently. */
export async function searchFederatedContent(options: {
  request: ThreadSearchRequest;
  local: (request: ThreadSearchRequest, signal?: AbortSignal) => Promise<ThreadSearchResponse>;
  includeLocal?: boolean;
  localInstance?: { instanceId: string; label?: string; shortLabel?: string };
  peers: ContentSearchPeer[];
  signal?: AbortSignal;
  onProgress?: (response: ThreadSearchResponse) => void;
}): Promise<ThreadSearchResponse> {
  const { request, signal } = options;
  const searchId = randomUUID();
  const limit = normalizeThreadSearchLimit(request.limit);
  const machineOptions = [
    ...(options.localInstance
      ? [{
          instanceId: options.localInstance.instanceId,
          label: options.localInstance.label ?? options.localInstance.instanceId,
          shortLabel: options.localInstance.shortLabel,
          isLocal: true,
        }]
      : []),
    ...options.peers.map((peer) => ({
      instanceId: peer.instanceId,
      label: peer.label,
      shortLabel: peer.shortLabel,
    })),
  ];
  const parsedQuery = parseThreadSearchFilterQuery(request.query ?? "", machineOptions);
  const effectiveThreadFilter = mergeThreadFilters(request.filters?.threadFilter, parsedQuery.threadFilter);
  const strippedQuery = serializeThreadSearchFilterQuery({
    query: parsedQuery.query,
    projects: parsedQuery.projects,
  });
  const peerFilterQuery = serializeThreadSearchFilterQuery({
    query: parsedQuery.query,
    projects: parsedQuery.projects,
    threadFilter: effectiveThreadFilter,
  });
  const machineFilterSpec = {
    allowedInstanceIds: request.filters?.machines,
    queryMachines: parsedQuery.machines,
  };
  const includeLocal = options.includeLocal !== false
    && (!options.localInstance
      ? (!parsedQuery.machines?.include?.length && !parsedQuery.machines?.exclude?.includes("local"))
      : matchesThreadSearchMachineFilter(
          { ...options.localInstance, isLocal: true },
          machineFilterSpec,
        ));
  const selectedPeers = options.peers.filter((peer) =>
    matchesThreadSearchMachineFilter(
      { instanceId: peer.instanceId, label: peer.label, shortLabel: peer.shortLabel },
      machineFilterSpec,
    ),
  );
  let localResponse: ThreadSearchResponse | undefined;
  let rankedResults: ThreadSearchResponse["results"] = [];
  let resultCount = 0;
  let truncated = false;
  const searchedScopes = new Set<ThreadSearchResponse["searchedScopes"][number]>();
  // One slot per owner, local first, so notices keep one order however owners finish.
  const reportedUnavailableScopes: Array<ThreadSearchResponse["unavailableScopes"]> = [];
  const instances = new Map<string, ThreadSearchRemoteInstance>(selectedPeers.map((peer) => [peer.instanceId, {
    instanceId: peer.instanceId, instanceLabel: peer.label, resultCount: 0, searching: true,
  }]));
  const failures: Array<ThreadSearchResponse["unavailableScopes"]> = [];
  const resultTimestamp = (result: ThreadSearchResponse["results"][number]): number =>
    result.updatedAt ?? result.createdAt ?? 0;
  const addResponse = (response: ThreadSearchResponse, slot: number): void => {
    resultCount += response.results.length;
    truncated ||= response.truncated === true;
    if (response.results.length) {
      // Results only arrive once per owner. A strict total order guarantees
      // the final top-limit page is independent of peer arrival order while
      // keeping discarded rows evicted immediately.
      rankedResults = [...rankedResults, ...response.results].sort((left, right) =>
        right.score - left.score
        || resultTimestamp(right) - resultTimestamp(left)
        || left.identityKey.localeCompare(right.identityKey),
      ).slice(0, limit);
    }
    for (const scope of response.searchedScopes) searchedScopes.add(scope);
    reportedUnavailableScopes[slot] = response.unavailableScopes;
  };
  const snapshot = (): ThreadSearchResponse => {
    return {
      backend: request.filters?.backend ?? "all", fetchedAt: Date.now(), query: request.query?.trim() ?? "",
      filters: request.filters ?? {}, contentMode: request.contentMode ?? "available",
      semanticMode: request.semanticMode ?? "disabled", ...localResponse,
      results: [...rankedResults],
      searchedScopes: [...searchedScopes],
      unavailableScopes: [...failures.flat(), ...reportedUnavailableScopes.flat()],
      remoteInstances: [...instances.values()],
      truncated: resultCount > limit || truncated,
    };
  };
  const publish = (): void => {
    if (!signal?.aborted) options.onProgress?.(snapshot());
  };
  signal?.throwIfAborted();
  const tasks: Array<Promise<void>> = [];
  if (includeLocal) {
    tasks.push((async () => {
      try {
        const localRequest: ThreadSearchRequest = parsedQuery.machines || request.filters?.machines
          ? {
              ...request,
              query: parsedQuery.machines ? peerFilterQuery : request.query,
              filters: request.filters
                ? { ...request.filters, machines: undefined }
                : undefined,
            }
          : request;
        localResponse = await options.local(localRequest, signal);
        addResponse(localResponse, 0);
      } catch (error) {
        if (!signal?.aborted) failures[0] = [{ scope: "provider_content", reason: "error",
          message: `This instance: ${error instanceof Error ? error.message : String(error)}` }];
      }
      publish();
    })());
  }
  for (const [index, peer] of selectedPeers.entries()) {
    tasks.push((async () => {
      const cancel = (): void => {
        void peer.backend.cancelThreadContentSearch({ searchId }).catch(() => undefined);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      const needsLocalFilter = Boolean(effectiveThreadFilter) && peer.supportsThreadFilter !== true;
      const peerRequest: ThreadSearchRequest = needsLocalFilter
        ? {
            ...request,
            query: strippedQuery,
            filters: request.filters
              ? { ...request.filters, threadFilter: undefined, machines: undefined }
              : undefined,
          }
        : {
            ...request,
            query: parsedQuery.machines ? peerFilterQuery : request.query,
            filters: request.filters
              ? { ...request.filters, machines: undefined }
              : undefined,
          };
      try {
        signal?.throwIfAborted();
        const response = await peer.backend.searchThreadContent({ searchId, request: peerRequest }, {
          signal, deadlineAt: Date.now() + 120_000,
        });
        signal?.throwIfAborted();
        const filteredResults = needsLocalFilter && effectiveThreadFilter
          ? response.results.filter((result) => resultMatchesThreadFilter(result, effectiveThreadFilter))
          : response.results;
        addResponse({
          ...response,
          unavailableScopes: response.unavailableScopes.map((scope) => ({ ...scope, message: `${peer.label}: ${scope.message}` })),
          results: filteredResults.map((result) => {
            const ref = buildFederatedThreadRef({ backend: result.backend, threadId: result.threadId, instanceId: peer.instanceId });
            return { ...result, identityKey: federatedThreadIdentityKey(ref),
              federation: { ref, instanceLabel: peer.label } };
          }),
        }, index + 1);
        instances.set(peer.instanceId, {
          instanceId: peer.instanceId,
          instanceLabel: peer.label,
          resultCount: filteredResults.length,
          ...(needsLocalFilter ? { filteredLocally: true } : {}),
        });
      } catch (error) {
        if (signal?.aborted) return;
        const message = peerFailureMessage(error);
        instances.set(peer.instanceId, { instanceId: peer.instanceId, instanceLabel: peer.label,
          resultCount: 0, failed: true, error: message });
        failures[index + 1] = [{ scope: "provider_content", reason: "error", message: `${peer.label}: ${message}` }];
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
      publish();
    })());
  }
  await Promise.all(tasks);
  signal?.throwIfAborted();
  return snapshot();
}
