import { randomUUID } from "node:crypto";
import { buildFederatedThreadRef, federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import {
  normalizeThreadSearchLimit,
  type ThreadSearchRequest,
  type ThreadSearchResponse,
  type ThreadSearchRemoteInstance,
} from "@pwragent/shared/contracts/thread-search";
import type { FederationBackendOperations } from "./federation-backend-bridge";
import { hasFederationErrorCode } from "./federation-rpc";

export type ContentSearchPeer = {
  instanceId: string;
  label: string;
  backend: Pick<Required<FederationBackendOperations>, "searchThreadContent" | "cancelThreadContentSearch">;
};

/** Run the same search on each owner, publishing each answer independently. */
export async function searchFederatedContent(options: {
  request: ThreadSearchRequest;
  local: (request: ThreadSearchRequest, signal?: AbortSignal) => Promise<ThreadSearchResponse>;
  peers: ContentSearchPeer[];
  signal?: AbortSignal;
  onProgress?: (response: ThreadSearchResponse) => void;
}): Promise<ThreadSearchResponse> {
  const { request, signal } = options;
  const searchId = randomUUID();
  const limit = normalizeThreadSearchLimit(request.limit);
  let localResponse: ThreadSearchResponse | undefined;
  let rankedResults: ThreadSearchResponse["results"] = [];
  let resultCount = 0;
  let truncated = false;
  const searchedScopes = new Set<ThreadSearchResponse["searchedScopes"][number]>();
  const reportedUnavailableScopes: ThreadSearchResponse["unavailableScopes"] = [];
  const instances = new Map<string, ThreadSearchRemoteInstance>(options.peers.map((peer) => [peer.instanceId, {
    instanceId: peer.instanceId, instanceLabel: peer.label, resultCount: 0, searching: true,
  }]));
  const failures: ThreadSearchResponse["unavailableScopes"] = [];
  const resultTimestamp = (result: ThreadSearchResponse["results"][number]): number =>
    result.updatedAt ?? result.createdAt ?? 0;
  const addResponse = (response: ThreadSearchResponse): void => {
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
    reportedUnavailableScopes.push(...response.unavailableScopes);
  };
  const snapshot = (): ThreadSearchResponse => {
    return {
      backend: request.filters?.backend ?? "all", fetchedAt: Date.now(), query: request.query?.trim() ?? "",
      filters: request.filters ?? {}, contentMode: request.contentMode ?? "available",
      semanticMode: request.semanticMode ?? "disabled", ...localResponse,
      results: [...rankedResults],
      searchedScopes: [...searchedScopes],
      unavailableScopes: [...failures, ...reportedUnavailableScopes],
      remoteInstances: [...instances.values()],
      truncated: resultCount > limit || truncated,
    };
  };
  const publish = (): void => {
    if (!signal?.aborted) options.onProgress?.(snapshot());
  };
  signal?.throwIfAborted();
  await Promise.all([
    (async () => {
      try {
        localResponse = await options.local(request, signal);
        addResponse(localResponse);
      } catch (error) {
        if (!signal?.aborted) failures.push({ scope: "provider_content", reason: "error",
          message: `This instance: ${error instanceof Error ? error.message : String(error)}` });
      }
      publish();
    })(),
    ...options.peers.map(async (peer) => {
      const cancel = (): void => {
        void peer.backend.cancelThreadContentSearch({ searchId }).catch(() => undefined);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        signal?.throwIfAborted();
        const response = await peer.backend.searchThreadContent({ searchId, request }, {
          signal, deadlineAt: Date.now() + 120_000,
        });
        signal?.throwIfAborted();
        addResponse({
          ...response,
          unavailableScopes: response.unavailableScopes.map((scope) => ({
            ...scope, instanceLabel: peer.label, message: `${peer.label}: ${scope.message}`,
          })),
          results: response.results.map((result) => {
            const ref = buildFederatedThreadRef({ backend: result.backend, threadId: result.threadId, instanceId: peer.instanceId });
            return { ...result, identityKey: federatedThreadIdentityKey(ref),
              federation: { ref, instanceLabel: peer.label } };
          }),
        });
        instances.set(peer.instanceId, { instanceId: peer.instanceId, instanceLabel: peer.label,
          resultCount: response.results.length });
      } catch (error) {
        if (signal?.aborted) return;
        const message = hasFederationErrorCode(error, "method_not_found")
          ? "Update PwrAgent on this instance to search message content."
          : error instanceof Error ? error.message : String(error);
        instances.set(peer.instanceId, { instanceId: peer.instanceId, instanceLabel: peer.label,
          resultCount: 0, failed: true, error: message });
        failures.push({ scope: "provider_content", reason: "error", instanceLabel: peer.label,
          message: `${peer.label}: ${message}` });
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
      publish();
    }),
  ]);
  signal?.throwIfAborted();
  return snapshot();
}
