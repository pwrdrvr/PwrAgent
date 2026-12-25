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
import type { ThreadSearchStorage } from "@pwragent/owner-core/thread-search-storage";
import {
  threadPassesNavigationFilter,
  type NavigationFilterFactsByKey,
} from "../app-server/navigation-filter-facts";
import type { RegistryThreadSearchOrigin } from "../app-server/registry-host-ports";
import { getMainLogger } from "../log";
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

/**
 * Joins what the navigation filter reads onto the listed threads. Every
 * production service needs one: a listing carries none of those fields.
 */
export type ThreadSearchFilterFactsReader = (
  threads: readonly AppServerThreadSummary[],
  signal?: AbortSignal,
) => Promise<NavigationFilterFactsByKey>;

export class ThreadSearchService {
  constructor(
    private readonly store: ThreadSearchStorage,
    private readonly listThreads: ThreadSearchThreadLister,
    private readonly contentAdapter?: ProviderTranscriptThreadSearchAdapter,
    private readonly readFilterFacts?: ThreadSearchFilterFactsReader,
  ) {}

  async search(
    request: ThreadSearchRequest = {},
    signal?: AbortSignal,
    searchOrigin?: RegistryThreadSearchOrigin,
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
    const threads = filters.includeArchived
      ? dedupeThreads([
          ...activeThreads,
          ...(await awaitThreadSearchRead(() => this.listThreads({
            backend: listBackend,
            archived: true,
          }), signal)),
        ])
      : activeThreads;
    signal?.throwIfAborted();
    // Listings can omit failed, unavailable or paged providers. They are a
    // visibility oracle for this request, never evidence of durable deletion.
    // Bound synchronous indexing work and let cancellation run between slices.
    for (let offset = 0; offset < threads.length; offset += 64) {
      if (offset > 0) await setImmediate();
      signal?.throwIfAborted();
      this.store.upsertThreads(threads.slice(offset, offset + 64));
    }
    const filterFacts = mergedThreadFilter && this.readFilterFacts
      ? await awaitThreadSearchRead(() => this.readFilterFacts!(threads, signal), signal)
      : undefined;
    const threadsByIdentity = new Map<string, AppServerThreadSummary>();
    for (const thread of threads) {
      const key = buildThreadIdentityKey(thread.source, thread.id);
      threadsByIdentity.set(key, filterFacts?.get(key)?.row ?? thread);
    }
    const identityKeys = threads
      .filter((thread) =>
        (!projects.length || matchesThreadSearchProjects(thread, projects))
        && (!mergedThreadFilter || threadPassesNavigationFilter(
          thread, mergedThreadFilter, filterFacts?.get(buildThreadIdentityKey(thread.source, thread.id)),
        )),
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
    let candidatesOmitted = false;
    const contentResults =
      contentMode === "metadata" || !this.contentAdapter
        ? emptyContentSearchResponse()
        : await this.contentAdapter.searchContent({
            candidates: () => {
              const window = buildContentCandidates({
                backend,
                filters,
                identityKeys,
                metadataResults,
                store: this.store,
              });
              candidatesOmitted = window.omitted;
              return window.candidates;
            },
            limit,
            query,
            signal,
            searchOrigin,
          });
    const matches = mergeSearchResults(
      metadataResults,
      contentResults.results.map((result) =>
        attachThreadSummaryFields(result, threadsByIdentity.get(result.identityKey)),
      ),
    );
    const results = matches.slice(0, limit);
    // Unread history hides nothing when another field already matched the thread.
    const matchedKeys = new Set(matches.map((result) => result.identityKey));
    const historyUnread = contentResults.unreadHistoryKeys.some((key) => !matchedKeys.has(key));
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
        ...(contentMode !== "metadata" && this.contentAdapter ? ["provider_content" as const] : []),
      ],
      unavailableScopes: [
        ...buildUnavailableScopes({
          backend,
          contentMode,
          contentSearchAttempted: Boolean(this.contentAdapter),
          semanticMode,
        }),
        ...buildPartialContentScopes({ backend, candidatesOmitted, historyUnread }),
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
  semanticMode: ThreadSearchResponse["semanticMode"];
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
    ...(params.semanticMode === "disabled"
      ? []
      : [
          {
            scope: "semantic" as const,
            backend: params.backend === "all" ? undefined : params.backend,
            reason: "disabled" as const,
            message:
              "Semantic thread search is disabled by default and has no configured local index.",
          },
        ]),
  ];
}

/**
 * `truncated` means the limit cut the results, so a larger limit helps. This
 * means a matching message may never have been read, which a larger limit
 * cannot fix. One entry covers both causes, so a search shows one notice per
 * owner. The reason must stay one that shipped viewers can decode: PWF3
 * rejects an unknown reason, and every viewer shows the message as written.
 */
function buildPartialContentScopes(params: {
  backend: AppServerBackendScope;
  candidatesOmitted: boolean;
  historyUnread: boolean;
}): ThreadSearchUnavailableScope[] {
  if (!params.candidatesOmitted && !params.historyUnread) return [];
  const window = `Checked messages in at most ${CONTENT_SEARCH_CANDIDATE_LIMIT} threads`;
  const message = !params.candidatesOmitted
    ? "Checked only recent messages in long threads, so older matches may be missing."
    : params.historyUnread
      ? `${window}, and only recent messages in long threads, so older matches may be missing. Narrow by project or filter to reach more threads.`
      : `${window}, so older matches may be missing. Narrow by project or filter to reach them.`;
  return [{
    scope: "provider_content",
    backend: params.backend === "all" ? undefined : params.backend,
    reason: "not_indexed",
    message,
  }];
}

function buildContentCandidates(params: {
  backend: AppServerBackendScope;
  filters: ThreadSearchFilters;
  identityKeys?: string[];
  metadataResults: ThreadSearchResponse["results"];
  store: ThreadSearchStorage;
}): { candidates: ThreadSearchResponse["results"]; omitted: boolean } {
  // Reach past the window and every listed thread, so any eligible thread that
  // is neither searched nor listed shows up in these rows.
  const recentWindow = params.store
    .search({
      backend: params.backend === "all" ? undefined : params.backend,
      filters: params.filters,
      identityKeys: params.identityKeys,
      includeArchived: params.filters.includeArchived,
      limit: CONTENT_SEARCH_CANDIDATE_LIMIT + params.metadataResults.length + 1,
    })
    .filter((result) => matchesFilters(result, params.filters));
  const recentResults = recentWindow.slice(0, CONTENT_SEARCH_CANDIDATE_LIMIT);
  // Preserve the original exact-then-recent window. Relaxed projections can
  // use spare slots, but cannot displace a transcript-only candidate.
  const exact = params.metadataResults.filter((result) => result.score >= 0);
  const relaxed = params.metadataResults.filter((result) => result.score < 0);
  const candidates = new Map<string, ThreadSearchResult>();
  for (const result of [...exact, ...recentResults, ...relaxed]) {
    if (!candidates.has(result.identityKey)) candidates.set(result.identityKey, result);
    if (candidates.size === CONTENT_SEARCH_CANDIDATE_LIMIT) break;
  }
  const listedKeys = new Set(params.metadataResults.map((result) => result.identityKey));
  return {
    candidates: [...candidates.values()],
    omitted: recentWindow.some(({ identityKey }) => !candidates.has(identityKey) && !listedKeys.has(identityKey)),
  };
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
  return { results: [], unavailableScopes: [], candidateCount: 0, readsByBackend: {}, unreadHistoryKeys: [] };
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
