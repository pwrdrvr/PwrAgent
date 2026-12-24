import { setImmediate } from "node:timers/promises";
import type {
  AppServerBackendKind,
  AppServerBackendScope,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ThreadSearchFilters,
  ThreadSearchRequest,
  ThreadSearchResponse,
  ThreadSearchResult,
  ThreadSearchUnavailableScope,
} from "@pwragent/shared/contracts/thread-search";
import type {
  NavigationThreadFilter,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  normalizeNavigationThreadFilter,
  passesNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import {
  parseThreadSearchFilterQuery,
  matchesThreadSearchProjects,
} from "@pwragent/shared/thread-search-query";
import {
  normalizeThreadSearchContentMode,
  normalizeThreadSearchLimit,
  normalizeThreadSearchSemanticMode,
} from "@pwragent/shared/contracts/thread-search";
import type { EmbeddingService } from "@pwragent/owner-core/embeddings";
import type { ThreadSearchStorage } from "@pwragent/owner-core/thread-search-storage";
import type { RegistryThreadSearchOrigin } from "../app-server/registry-host-ports";
import { getMainLogger } from "../log";
import { prepareSemanticSearch, semanticFailure } from "./semantic-thread-search";
import { awaitThreadSearchRead } from "./thread-search-cancellation";
import type {
  ThreadContentSearchResponse,
  ProviderTranscriptThreadSearchAdapter,
} from "./thread-search-provider-adapters";

const CONTENT_SEARCH_CANDIDATE_LIMIT = 50;
const threadSearchLog = getMainLogger("pwragent:thread-search");

/** Available inventory, possibly partial; omissions never authorize durable deletion. */
export type ThreadSearchThreadLister = (request: {
  backend?: AppServerBackendKind;
  archived?: boolean;
}) => Promise<AppServerThreadSummary[]>;

export class ThreadSearchService {
  constructor(
    private readonly store: ThreadSearchStorage,
    private readonly listThreads: ThreadSearchThreadLister,
    private readonly contentAdapter?: ProviderTranscriptThreadSearchAdapter,
    private readonly readEmbeddings?: () => EmbeddingService | undefined,
    private readonly isVisibleOnOwner?: (backend: AppServerBackendKind, threadId: string, includeArchived: boolean) => boolean,
  ) {}

  async search(
    request: ThreadSearchRequest = {},
    signal?: AbortSignal,
    searchOrigin?: RegistryThreadSearchOrigin,
    filterInventory?: (inventory: AppServerThreadSummary[]) => Promise<AppServerThreadSummary[]>,
  ): Promise<ThreadSearchResponse> {
    signal?.throwIfAborted();
    const startedAt = performance.now();
    const filters = normalizeFilters(request.filters);
    const backend = filters.backend ?? "all";
    const contentMode = normalizeThreadSearchContentMode(request.contentMode);
    const semanticMode = normalizeThreadSearchSemanticMode(request.semanticMode);
    const limit = normalizeThreadSearchLimit(request.limit);
    const rawQuery = request.query?.trim() ?? "";
    const parsed = parseThreadSearchFilterQuery(rawQuery);
    const { query, projects } = parsed;
    const mergedThreadFilter = mergeSearchThreadFilters(filters.threadFilter, parsed.threadFilter);

    const listBackend = backend === "all" ? undefined : backend;
    const activeThreads = await awaitThreadSearchRead(() => this.listThreads({
      backend: listBackend,
      archived: false,
    }), signal);
    const inventory = filters.includeArchived
      ? dedupeThreads([
          ...activeThreads,
          ...(await awaitThreadSearchRead(() => this.listThreads({
            backend: listBackend,
            archived: true,
          }), signal)),
        ])
      : activeThreads;
    // Apply caller-specific eligibility before either ranked window is capped.
    const threads = filterInventory
      ? await awaitThreadSearchRead(() => filterInventory(inventory), signal)
      : inventory;
    signal?.throwIfAborted();
    // Listings can omit failed, unavailable or paged providers. They are a
    // visibility oracle for this request, never evidence of durable deletion.
    // Bound synchronous indexing work and let cancellation run between slices.
    for (let offset = 0; offset < threads.length; offset += 64) {
      if (offset > 0) await setImmediate();
      signal?.throwIfAborted();
      this.store.upsertThreads(threads.slice(offset, offset + 64));
    }
    const threadsByIdentity = new Map<string, AppServerThreadSummary>();
    for (const thread of threads) {
      threadsByIdentity.set(buildThreadIdentityKey(thread.source, thread.id), thread);
    }
    const identityKeys = threads
      .filter((thread) =>
        (!projects.length || matchesThreadSearchProjects(thread, projects))
        && (!mergedThreadFilter || threadMatchesSearchFilter(thread, mergedThreadFilter)),
      )
      .map((thread) => buildThreadIdentityKey(thread.source, thread.id));
    const metadataResults = this.store
      .search({
        backend: backend === "all" ? undefined : backend,
        filters,
        identityKeys,
        includeArchived: filters.includeArchived,
        limit,
        query,
      })
      .filter((result) => matchesFilters(result, filters))
      .map((result) => attachThreadSummaryFields(result, threadsByIdentity.get(result.identityKey)));
    const contentStartedAt = performance.now();
    const { session, unavailable } = semanticMode !== "disabled" && query
      ? prepareSemanticSearch(this.readEmbeddings)
      : {};
    let candidates: ThreadSearchResult[] | undefined;
    const getCandidates = () => candidates ??= buildContentCandidates({
      backend, filters, identityKeys, metadataResults, store: this.store,
    });
    if (session) {
      for (const candidate of getCandidates()) {
        session.add(candidate, "metadata", [candidate.title, candidate.summary].filter(Boolean).join("\n"));
      }
    }
    const contentResults =
      contentMode === "metadata" || !this.contentAdapter
        ? emptyContentSearchResponse()
        : await this.contentAdapter.searchContent({
            candidates: getCandidates,
            collectMessage: session ? (...args) => session.add(...args) : undefined,
            limit,
            query,
            signal,
            searchOrigin,
          });
    // A scope change can land during any model call. Recheck just the keys
    // about to leave the owner for inference or return to the viewer.
    const visibleKeys = (keys: string[]): Set<string> => {
      const current = this.store.search({
        backend: listBackend, filters, includeArchived: filters.includeArchived,
        identityKeys: keys, limit: keys.length,
      });
      return new Set(current
        // Lifecycle events reach the owner before its search projection catches up.
        .filter((result) => this.isVisibleOnOwner?.(result.backend, result.threadId, filters.includeArchived === true) ?? true)
        .filter((result) => matchesFilters(result, filters) && matchesThreadSearchProjects(result, projects))
        .map((result) => result.identityKey));
    };
    let semanticUnavailable = unavailable;
    let related: ThreadSearchResult[] = [];
    if (session) {
      try {
        related = await session.rank(query, visibleKeys, signal);
      } catch {
        signal?.throwIfAborted();
        semanticUnavailable = semanticFailure();
      }
    }
    signal?.throwIfAborted();
    let ranked = mergeSearchResults(
      metadataResults,
      [...contentResults.results, ...related].map((result) =>
        attachThreadSummaryFields(result, threadsByIdentity.get(result.identityKey)),
      ),
    );
    if (session && ranked.length) {
      const visible = visibleKeys(ranked.map((result) => result.identityKey));
      ranked = ranked.filter((result) => visible.has(result.identityKey));
    }
    const results = ranked.slice(0, limit);
    if (searchOrigin) {
      threadSearchLog.info("local thread search completed", {
        callerReason: searchOrigin.caller,
        callId: searchOrigin.callId,
        backend,
        contentMode,
        durationMs: Math.round(performance.now() - startedAt),
        contentMs: Math.round(performance.now() - contentStartedAt),
        candidates: contentResults.candidateCount,
        transcriptReads: Object.values(contentResults.readsByBackend).reduce<number>((sum, count) => sum + (count ?? 0), 0),
        readsByBackend: contentResults.readsByBackend,
        providerErrors: contentResults.unavailableScopes.length,
        results: results.length,
      });
    }

    return {
      backend,
      fetchedAt: Date.now(),
      query: rawQuery,
      filters,
      contentMode,
      semanticMode,
      results,
      searchedScopes: [
        "metadata", "projection",
        ...(session && !semanticUnavailable ? ["semantic" as const] : []),
        ...(contentMode !== "metadata" && this.contentAdapter ? ["provider_content" as const] : []),
      ],
      unavailableScopes: [
        ...buildUnavailableScopes({
          backend,
          contentMode,
          contentSearchAttempted: Boolean(this.contentAdapter),
        }),
        ...(semanticUnavailable ? [semanticUnavailable] : []),
        ...contentResults.unavailableScopes,
      ],
      truncated: results.length >= limit,
    };
  }
}

function mergeSearchThreadFilters(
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

function threadMatchesSearchFilter(
  thread: AppServerThreadSummary,
  filter: NavigationThreadFilter,
): boolean {
  const summary = thread as Partial<NavigationThreadSummary> & AppServerThreadSummary;
  const candidate = {
    ...summary,
    inbox: summary.inbox ?? { inInbox: false },
  };
  return passesNavigationThreadFilter(candidate, filter);
}

function attachThreadSummaryFields(
  result: ThreadSearchResult,
  thread: AppServerThreadSummary | undefined,
): ThreadSearchResult {
  if (!thread) return result;
  const summary = thread as Partial<NavigationThreadSummary> & AppServerThreadSummary;
  return {
    ...result,
    ...(summary.gitWorkingState ? { gitWorkingState: summary.gitWorkingState } : {}),
    ...(summary.threadStatus ? { threadStatus: summary.threadStatus } : {}),
    ...(summary.inbox ? { inbox: summary.inbox } : {}),
    ...(summary.reactions?.length ? { reactions: summary.reactions } : {}),
  };
}

function dedupeThreads(threads: AppServerThreadSummary[]): AppServerThreadSummary[] {
  const seen = new Set<string>();
  const deduped: AppServerThreadSummary[] = [];
  for (const thread of threads) {
    const key = buildThreadIdentityKey(thread.source, thread.id);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(thread);
  }
  return deduped;
}

function normalizeFilters(filters: ThreadSearchFilters | undefined): ThreadSearchFilters {
  return {
    ...filters,
    backend: filters?.backend ?? "all",
    includeArchived: filters?.includeArchived === true,
  };
}

function buildUnavailableScopes(params: {
  backend: AppServerBackendScope;
  contentSearchAttempted: boolean;
  contentMode: ThreadSearchResponse["contentMode"];
}): ThreadSearchUnavailableScope[] {
  return [
    ...(params.contentMode === "metadata" || params.contentSearchAttempted
      ? []
      : [
          {
            scope: "provider_content" as const,
            backend: params.backend === "all" ? undefined : params.backend,
            reason: "unsupported" as const,
            message:
              "Provider content search is not wired yet; searched metadata projections only.",
          },
        ]),
  ];
}

function buildContentCandidates(params: {
  backend: AppServerBackendScope;
  filters: ThreadSearchFilters;
  identityKeys?: string[];
  metadataResults: ThreadSearchResponse["results"];
  store: ThreadSearchStorage;
}): ThreadSearchResponse["results"] {
  const recentResults = params.store
    .search({
      backend: params.backend === "all" ? undefined : params.backend,
      filters: params.filters,
      identityKeys: params.identityKeys,
      includeArchived: params.filters.includeArchived,
      limit: CONTENT_SEARCH_CANDIDATE_LIMIT,
    })
    .filter((result) => matchesFilters(result, params.filters));
  // Preserve the original exact-then-recent window. Relaxed projections can
  // use spare slots, but cannot displace a transcript-only candidate.
  const exact = params.metadataResults.filter((result) => result.score >= 0);
  const relaxed = params.metadataResults.filter((result) => result.score < 0);
  const candidates = new Map<string, ThreadSearchResult>();
  for (const result of [...exact, ...recentResults, ...relaxed]) {
    if (!candidates.has(result.identityKey)) candidates.set(result.identityKey, result);
    if (candidates.size === CONTENT_SEARCH_CANDIDATE_LIMIT) break;
  }
  return [...candidates.values()];
}

function mergeSearchResults(
  primary: ThreadSearchResponse["results"],
  secondary: ThreadSearchResponse["results"],
): ThreadSearchResponse["results"] {
  const byKey = new Map<string, ThreadSearchResponse["results"][number]>();
  for (const result of [...primary, ...secondary]) {
    const existing = byKey.get(result.identityKey);
    if (!existing) {
      byKey.set(result.identityKey, result);
      continue;
    }
    const secondaryLeads = result.score > existing.score && existing.score <= 0;
    const mergedReasons = secondaryLeads
      ? [...result.matchReasons, ...existing.matchReasons]
      : [...existing.matchReasons, ...result.matchReasons];
    const mergedSnippets = secondaryLeads
      ? [...result.snippets, ...existing.snippets]
      : [...existing.snippets, ...result.snippets];
    byKey.set(result.identityKey, {
      ...existing,
      score: Math.max(existing.score, result.score),
      confidence:
        existing.confidence === "high" || result.confidence === "high"
          ? "high"
          : existing.confidence === "medium" || result.confidence === "medium"
            ? "medium"
            : "low",
      matchReasons: dedupeMatchReasons(mergedReasons),
      snippets: dedupeSnippets(mergedSnippets),
    });
  }
  return [...byKey.values()].sort((left, right) =>
    right.score - left.score
    || (right.updatedAt ?? right.createdAt ?? 0) - (left.updatedAt ?? left.createdAt ?? 0)
    || left.identityKey.localeCompare(right.identityKey),
  );
}

function dedupeMatchReasons(
  reasons: ThreadSearchResult["matchReasons"],
): ThreadSearchResult["matchReasons"] {
  const seen = new Set<string>();
  const deduped: ThreadSearchResult["matchReasons"] = [];
  for (const reason of reasons) {
    const key = `${reason.kind}:${reason.field ?? ""}:${reason.value ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(reason);
  }
  return deduped;
}

function dedupeSnippets(
  snippets: ThreadSearchResult["snippets"],
): ThreadSearchResult["snippets"] {
  const seen = new Set<string>();
  const deduped: ThreadSearchResult["snippets"] = [];
  for (const snippet of snippets) {
    const key = `${snippet.scope}:${snippet.field ?? ""}:${snippet.turnId ?? ""}:${snippet.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(snippet);
  }
  return deduped;
}

function emptyContentSearchResponse(): ThreadContentSearchResponse {
  return { results: [], unavailableScopes: [], candidateCount: 0, readsByBackend: {} };
}

function matchesFilters(
  result: ThreadSearchResponse["results"][number],
  filters: ThreadSearchFilters,
): boolean {
  if (
    filters.projectKeys?.length &&
    (!result.projectKey || !filters.projectKeys.includes(result.projectKey))
  ) {
    return false;
  }
  if (filters.directoryIds?.length) {
    const ids = new Set(result.linkedDirectories.map((directory) => directory.id));
    if (!filters.directoryIds.some((id) => ids.has(id))) {
      return false;
    }
  }
  if (filters.directoryPaths?.length) {
    const paths = new Set(
      result.linkedDirectories.flatMap((directory) =>
        [directory.path, directory.worktreePath].filter(Boolean),
      ),
    );
    if (!filters.directoryPaths.some((directoryPath) => paths.has(directoryPath))) {
      return false;
    }
  }
  if (filters.models?.length && (!result.model || !filters.models.includes(result.model))) {
    return false;
  }
  if (filters.dateRange?.from && (result.updatedAt ?? result.createdAt ?? 0) < filters.dateRange.from) {
    return false;
  }
  if (filters.dateRange?.to && (result.updatedAt ?? result.createdAt ?? 0) > filters.dateRange.to) {
    return false;
  }
  return true;
}
