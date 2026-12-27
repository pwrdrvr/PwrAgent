import type {
  AppServerListThreadsResponse,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  FederatedSearchRequest,
  FederatedSearchResponse,
  FederationInstanceId,
  FederationPeerSummary,
  FederationThreadSearchRequest,
  FederationThreadSearchResponse,
} from "@pwragent/shared/contracts/federation";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadFilter, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  normalizeNavigationThreadFilter,
  passesNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import {
  parseThreadSearchFilterQuery,
  serializeThreadSearchFilterQuery,
  threadSearchAlternatives,
  threadSearchTextTerms,
  matchesThreadSearchProjects,
} from "@pwragent/shared/thread-search-query";
import {
  navigationFilterResultFields,
  threadPassesNavigationFilter,
  type NavigationFilterFactsReader,
} from "../app-server/navigation-filter-facts";
import type { FederationBackendOperations } from "./federation-backend-bridge";
import {
  hasFederationErrorCode,
  type FederationRpcRequestOptions,
} from "./federation-rpc";

export type FederatedSearchPeer = {
  instanceId: FederationInstanceId;
  label: string;
  status?: FederationPeerSummary["status"];
  supportsThreadFilter?: boolean;
  backend: Pick<
    Required<FederationBackendOperations>,
    "listThreads" | "searchFederatedThreads"
  >
    & Partial<Pick<FederationBackendOperations, "resolveThread">>;
};

export type FederatedSearchLocalBackend = Pick<
  FederationBackendOperations,
  "listThreads"
> & Partial<Pick<
  FederationBackendOperations,
  "resolveThread" | "searchFederatedThreads"
>>;

type FederatedSearchResultPage = {
  results: FederatedSearchResponse["results"];
  totalCount: number;
  truncated: boolean;
  filteredLocally?: boolean;
};

/**
 * Per-peer deadline for a search fan-out. Much tighter than the 30s RPC
 * default: one hung peer must not stall the whole global-search surface,
 * and a peer that cannot answer a metadata filter in this window is not
 * going to produce useful interactive results anyway.
 */
const FEDERATED_SEARCH_PEER_TIMEOUT_MS = 10_000;

export class FederatedSearchService {
  constructor(
    private readonly options: {
      local: FederatedSearchLocalBackend;
      peers: () => readonly FederatedSearchPeer[];
      includeLocal?: boolean;
      now?: () => number;
      peerTimeoutMs?: number;
    },
  ) {}

  async search(request: FederatedSearchRequest): Promise<FederatedSearchResponse> {
    const query = request.query.trim();
    const limit = searchLimit(request.limit);
    const searchedAt = this.options.now?.() ?? Date.now();
    const failures: FederatedSearchResponse["failures"] = [];
    let localSearch: FederatedSearchResponse["localSearch"];
    const searchedInstances: NonNullable<
      FederatedSearchResponse["searchedInstances"]
    > = [];
    const peerTimeoutMs =
      this.options.peerTimeoutMs ?? FEDERATED_SEARCH_PEER_TIMEOUT_MS;
    const resultGroups = await Promise.all([
      ...(this.options.includeLocal === false
        ? []
        : [(async () => {
            try {
              const page = await withTimeout(
                this.searchLocal(query, request, {
                  deadlineAt: Date.now() + peerTimeoutMs,
                }),
                peerTimeoutMs,
                "Local federated search timed out.",
              );
              localSearch = {
                totalCount: page.totalCount,
                truncated: page.truncated,
              };
              return page;
            } catch (error) {
              localSearch = {
                totalCount: 0,
                truncated: false,
                error: error instanceof Error ? error.message : String(error),
              };
              return { results: [], totalCount: 0, truncated: false };
            }
          })()]),
      ...this.options.peers().map(async (peer) => {
        const rpcOptions = { deadlineAt: Date.now() + peerTimeoutMs };
        try {
          const peerResults = await withTimeout(
            this.searchPeer(peer, query, request, rpcOptions),
            peerTimeoutMs,
            `Federated search timed out after ${Math.round(peerTimeoutMs / 1000)}s.`,
          );
          searchedInstances.push({
            instanceId: peer.instanceId,
            instanceLabel: peer.label,
            resultCount: peerResults.totalCount,
            ...(peerResults.truncated ? { truncated: true } : {}),
            ...(peerResults.filteredLocally ? { filteredLocally: true } : {}),
          });
          return peerResults;
        } catch (error) {
          failures.push({
            instanceId: peer.instanceId,
            instanceLabel: peer.label,
            error: error instanceof Error ? error.message : String(error),
          });
          return {
            results: [],
            totalCount: 0,
            truncated: false,
          };
        }
      }),
    ]);
    const matches = resultGroups
      .flatMap((group) => group.results)
      .sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        return (
          (right.thread.updatedAt ?? right.thread.createdAt ?? 0)
          - (left.thread.updatedAt ?? left.thread.createdAt ?? 0)
        );
      });
    const results = matches.slice(0, limit);
    const totalCount = resultGroups.reduce(
      (count, group) => count + group.totalCount,
      0,
    );

    return {
      query,
      searchedAt,
      results,
      totalCount,
      truncated:
        totalCount > limit
        || resultGroups.some((group) => group.truncated),
      failures,
      ...(localSearch ? { localSearch } : {}),
      searchedInstances,
    };
  }

  private async searchLocal(
    query: string,
    request: FederatedSearchRequest,
    rpcOptions: FederationRpcRequestOptions,
  ): Promise<FederatedSearchResultPage> {
    const ownerResponse = this.options.local.searchFederatedThreads
      ? await this.options.local.searchFederatedThreads(
          buildOwnerSearchRequest(query, request),
          rpcOptions,
        )
      : await searchFederatedThreadsOnOwner(
          this.options.local,
          buildOwnerSearchRequest(query, request),
          rpcOptions,
        );
    // The owner search above already applied the thread filter to live state,
    // which these rows do not fully carry.
    const parsed = parseThreadSearchFilterQuery(query);
    const phrases = searchPhrases(parsed.query);
    const scopedThreads = ownerResponse.threads.filter((thread) =>
      matchesThreadSearchProjects(thread, parsed.projects),
    );
    return {
      results: scopedThreads.map((thread) => ({
        ref: buildFederatedThreadRef({
          backend: thread.source,
          threadId: thread.id,
        }),
        thread,
        instanceLabel: "This Mac",
        score: scoreThread(thread, phrases),
      })),
      totalCount: scopedThreads.length === ownerResponse.threads.length
        ? ownerResponse.totalCount
        : scopedThreads.length,
      truncated: ownerResponse.truncated,
    };
  }

  private async searchPeer(
    peer: FederatedSearchPeer,
    query: string,
    request: FederatedSearchRequest,
    rpcOptions: FederationRpcRequestOptions,
  ): Promise<FederatedSearchResultPage> {
    const parsed = parseThreadSearchFilterQuery(query);
    const effectiveFilter = mergeFederatedThreadFilters(request.threadFilter, parsed.threadFilter);
    const needsLocalFilter = Boolean(effectiveFilter) && peer.supportsThreadFilter !== true;
    const wireQuery = needsLocalFilter
      ? serializeThreadSearchFilterQuery({ query: parsed.query, projects: parsed.projects })
      : query;
    const ownerRequest = buildOwnerSearchRequest(wireQuery, {
      ...request,
      threadFilter: needsLocalFilter ? undefined : effectiveFilter,
    });
    let ownerResponse: FederationThreadSearchResponse;
    try {
      ownerResponse = await peer.backend.searchFederatedThreads(
        ownerRequest,
        rpcOptions,
      );
    } catch (error) {
      if (!hasFederationErrorCode(error, "method_not_found")) {
        throw error;
      }
      throw new Error("Upgrade this PwrAgent peer and its gateways: bounded federated search is required.");
    }
    // Older peers may treat mentions or filter tokens as text. Never admit an out-of-scope hit.
    // A capable owner already filtered on live state, such as pending requests,
    // that its rows do not carry. Judging those rows again would drop true matches.
    const phrases = searchPhrases(parsed.query);
    const scopedThreads = ownerResponse.threads.filter((thread) =>
      matchesThreadSearchProjects(thread, parsed.projects)
      && (!needsLocalFilter || summaryMatchesThreadFilter(thread, effectiveFilter!)),
    );
    return {
      results: scopedThreads.map((thread) => ({
        ref: buildFederatedThreadRef({
          backend: thread.source,
          instanceId: peer.instanceId,
          threadId: thread.id,
        }),
        thread,
        instanceLabel: peer.label,
        peerStatus: peer.status,
        score: scoreThread(thread, phrases),
      })),
      totalCount: scopedThreads.length === ownerResponse.threads.length
        ? ownerResponse.totalCount
        : scopedThreads.length,
      truncated: ownerResponse.truncated,
      ...(needsLocalFilter ? { filteredLocally: true } : {}),
    };
  }
}

function searchLimit(limit: number | undefined): number {
  return Number.isFinite(limit)
    ? Math.max(1, Math.min(Math.floor(limit!), 200))
    : 50;
}

function buildOwnerSearchRequest(
  query: string,
  request: FederatedSearchRequest,
): FederationThreadSearchRequest {
  return {
    query,
    limit: searchLimit(request.limit),
    ...(request.backend !== undefined ? { backend: request.backend } : {}),
    ...(request.includeArchived !== undefined
      ? { includeArchived: request.includeArchived }
      : {}),
    ...(request.projectKeys !== undefined
      ? { projectKeys: request.projectKeys }
      : {}),
    ...(request.updatedAfter !== undefined
      ? { updatedAfter: request.updatedAfter }
      : {}),
    ...(request.updatedBefore !== undefined
      ? { updatedBefore: request.updatedBefore }
      : {}),
    ...(request.threadFilter !== undefined
      ? { threadFilter: request.threadFilter }
      : {}),
  };
}

function mergeFederatedThreadFilters(
  explicit: NavigationThreadFilter | undefined,
  fromQuery: NavigationThreadFilter | undefined,
): NavigationThreadFilter | undefined {
  const a = normalizeNavigationThreadFilter(explicit);
  const b = normalizeNavigationThreadFilter(fromQuery);
  if (!a) return b;
  if (!b) return a;
  return normalizeNavigationThreadFilter({
    states: {
      include: [...(a.states?.include ?? []), ...(b.states?.include ?? [])],
      exclude: [...(a.states?.exclude ?? []), ...(b.states?.exclude ?? [])],
    },
    git: {
      include: [...(a.git?.include ?? []), ...(b.git?.include ?? [])],
      exclude: [...(a.git?.exclude ?? []), ...(b.git?.exclude ?? [])],
    },
    reactions: {
      include: [...(a.reactions?.include ?? []), ...(b.reactions?.include ?? [])],
      exclude: [...(a.reactions?.exclude ?? []), ...(b.reactions?.exclude ?? [])],
    },
  });
}

function summaryMatchesThreadFilter(
  thread: AppServerThreadSummary,
  filter: NavigationThreadFilter,
): boolean {
  const summary = thread as Partial<NavigationThreadSummary> & AppServerThreadSummary;
  const hasStateInclude = Boolean(filter.states?.include?.length);
  if (hasStateInclude && summary.threadStatus === undefined && summary.inbox === undefined) {
    return false;
  }
  return passesNavigationThreadFilter(
    {
      ...summary,
      inbox: summary.inbox ?? { inInbox: false },
    },
    filter,
  );
}

export async function searchFederatedThreadsOnOwner(
  backendOperations: Pick<FederationBackendOperations, "listThreads">,
  request: FederationThreadSearchRequest,
  rpcOptions?: FederationRpcRequestOptions,
  readFilterFacts?: NavigationFilterFactsReader,
): Promise<FederationThreadSearchResponse> {
  const limit = searchLimit(request.limit);
  const parsed = parseThreadSearchFilterQuery(request.query);
  const { query, projects } = parsed;
  const effectiveFilter = mergeFederatedThreadFilters(request.threadFilter, parsed.threadFilter);
  const threads = await listFederatedSearchThreads(
    backendOperations,
    request,
    rpcOptions,
  );
  const phrases = searchPhrases(query);
  const exact = phrases.length === 1 && looksLikeExactThreadId(phrases[0]!);
  const textMatches: Array<{ thread: AppServerThreadSummary; score: number }> = [];
  for (const thread of threads) {
    if (!matchesThreadSearchProjects(thread, projects)) continue;
    if (exact && thread.id.toLowerCase() !== phrases[0]) continue;
    const score = scoreThread(thread, phrases);
    if (exact || !phrases.length || score > 0 || phrases.some((phrase) => thread.id.toLowerCase().includes(phrase))) {
      textMatches.push({ thread, score });
    }
  }
  let matches = textMatches;
  if (effectiveFilter) {
    const facts = await readFilterFacts?.(textMatches.map(({ thread }) => thread), rpcOptions?.signal);
    matches = textMatches.flatMap(({ thread, score }) => {
      const known = facts?.get(buildThreadIdentityKey(thread.source, thread.id));
      if (!threadPassesNavigationFilter(thread, effectiveFilter, known)) return [];
      // v1.6.34 to v1.6.40 viewers judge each returned row again by these fields.
      return [{ thread: known ? { ...thread, ...navigationFilterResultFields(known.row) } : thread, score }];
    });
  }
  matches.sort((left, right) =>
    right.score - left.score
    || (right.thread.updatedAt ?? right.thread.createdAt ?? 0)
      - (left.thread.updatedAt ?? left.thread.createdAt ?? 0));
  checkSearchDeadline(rpcOptions);
  return {
    threads: matches.slice(0, limit).map(({ thread }) => thread),
    totalCount: matches.length,
    truncated: matches.length > limit,
  };
}

async function listFederatedSearchThreads(
  backendOperations: Pick<FederationBackendOperations, "listThreads">,
  request: FederatedSearchRequest,
  rpcOptions?: FederationRpcRequestOptions,
): Promise<AppServerThreadSummary[]> {
  const list = async (archived: boolean) => {
    checkSearchDeadline(rpcOptions);
    const listRequest = {
      backend: request.backend === "all" ? undefined : request.backend,
      archived,
    };
    return rpcOptions
      ? await backendOperations.listThreads(listRequest, rpcOptions)
      : await backendOperations.listThreads(listRequest);
  };
  const responses: AppServerListThreadsResponse[] = [await list(false)];
  if (request.includeArchived) {
    responses.push(await list(true));
  }
  const byIdentity = new Map<string, AppServerThreadSummary>();
  // Active membership wins if an old provider reports the same row in both lists.
  for (const thread of responses.slice().reverse().flatMap((response) => response.threads)) {
    byIdentity.set(buildThreadIdentityKey(thread.source, thread.id), thread);
  }
  return [...byIdentity.values()].filter((thread) => matchesFederatedSearchFilters(thread, request));
}

function checkSearchDeadline(options?: FederationRpcRequestOptions): void {
  if (options?.deadlineAt !== undefined && Date.now() >= options.deadlineAt) {
    throw new Error("Federated search deadline expired.");
  }
}

function matchesFederatedSearchFilters(
  thread: AppServerThreadSummary,
  request: FederatedSearchRequest,
): boolean {
  if (
    request.backend
    && request.backend !== "all"
    && thread.source !== request.backend
  ) {
    return false;
  }
  if (
    request.projectKeys?.length
    && (!thread.projectKey || !request.projectKeys.includes(thread.projectKey))
  ) {
    return false;
  }
  const updatedAt = thread.updatedAt ?? thread.createdAt ?? 0;
  if (request.updatedAfter !== undefined && updatedAt < request.updatedAfter) {
    return false;
  }
  if (request.updatedBefore !== undefined && updatedAt > request.updatedBefore) {
    return false;
  }
  return true;
}

function looksLikeExactThreadId(query: string): boolean {
  return (
    /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(query)
    || /^session_[0-9a-z_-]{10,}$/i.test(query)
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    if (timer.unref) timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function searchPhrases(query: string): string[] {
  return threadSearchAlternatives(query).map((alternative) =>
    threadSearchTextTerms(alternative).map((term) => term.text).join(" ").toLowerCase(),
  ).filter(Boolean);
}

function scoreThread(thread: AppServerThreadSummary, phrases: string[]): number {
  if (!phrases.length) return 0;
  const title = thread.title.toLowerCase();
  const summary = thread.summary?.toLowerCase() ?? "";
  const directories = thread.linkedDirectories
    .map((directory) => `${directory.label} ${directory.path} ${directory.worktreePath ?? ""}`)
    .join(" ")
    .toLowerCase();
  const projectKey = thread.projectKey?.toLowerCase();
  let best = 0;
  for (const phrase of phrases) {
    let score = 0;
    if (title === phrase) score += 1_000;
    if (title.startsWith(phrase)) score += 500;
    if (title.includes(phrase)) score += 250;
    if (summary.includes(phrase)) score += 100;
    if (directories.includes(phrase)) score += 50;
    if (projectKey?.includes(phrase)) score += 50;
    best = Math.max(best, score);
  }
  return best;
}
