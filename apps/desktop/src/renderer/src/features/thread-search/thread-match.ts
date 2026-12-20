import {
  agentMetadataMatchesQuery,
  parseCanonicalPrNumberQuery,
  threadPrNumbers,
} from "@pwragent/shared/thread-jump-match";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import { buildThreadIdentityKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { type ThreadSearchResponse, type ThreadSearchResult } from "@pwragent/shared/contracts/thread-search";

// The quick-jump matcher (`threadMatchesQuery` and friends) lives in
// @pwragent/shared so the main process can run the identical matching over
// remote navigation summaries. Re-exported here for existing renderer imports.
export { agentMetadataMatchesQuery, threadMatchesQuery } from "@pwragent/shared/thread-jump-match";

function searchResultIdentityKey(
  result: Pick<ThreadSearchResult, "federation" | "identityKey">,
): string {
  return result.federation?.ref
    ? federatedThreadIdentityKey(result.federation.ref)
    : result.identityKey;
}

function navigationThreadIdentityKey(thread: NavigationThreadSummary): string {
  return thread.federation?.ref
    ? federatedThreadIdentityKey(thread.federation.ref)
    : buildThreadIdentityKey(thread.source, thread.id);
}

/**
 * Parse a "bare PR number" query — "779" or "#779" — into its canonical
 * positive integer, or `null` for `#0`, leading zeros, or anything else.
 */
export function parsePrNumberQuery(query: string): number | null {
  return parseCanonicalPrNumberQuery(query);
}

/** Threads linked to the given PR number (via persisted overlay PRs). */
export function threadsByPrNumber(
  threads: readonly NavigationThreadSummary[],
  prNumber: number,
): NavigationThreadSummary[] {
  return threads.filter((thread) => threadPrNumbers(thread).includes(prNumber));
}

/** Synthesize a search result for a PR-number hit on a navigation thread. */
export function prMatchToSearchResult(
  thread: NavigationThreadSummary,
  prNumber: number,
): ThreadSearchResult {
  const pr = (thread.prs ?? []).find((entry) => entry.number === prNumber);
  return {
    backend: thread.source,
    threadId: thread.id,
    identityKey: navigationThreadIdentityKey(thread),
    title: thread.title,
    ...(thread.projectKey ? { projectKey: thread.projectKey } : {}),
    ...(thread.createdAt !== undefined ? { createdAt: thread.createdAt } : {}),
    ...(thread.updatedAt !== undefined ? { updatedAt: thread.updatedAt } : {}),
    linkedDirectories: thread.linkedDirectories ?? [],
    source: thread.source,
    ...(thread.gitBranch ? { gitBranch: thread.gitBranch } : {}),
    ...(thread.model ? { model: thread.model } : {}),
    ...(thread.federation
      ? {
          federation: {
            ref: thread.federation.ref,
            instanceLabel: thread.federation.instanceLabel,
            ...(thread.federation.peerStatus ? { peerStatus: thread.federation.peerStatus } : {}),
          },
        }
      : {}),
    score: 1,
    confidence: "high",
    matchReasons: [{ kind: "pr_number_match", value: `#${prNumber}` }],
    snippets: pr?.title
      ? [
          {
            scope: "metadata",
            field: "pr",
            text: `${pr.org}/${pr.repo} #${pr.number} — ${pr.title}`,
          },
        ]
      : [],
  };
}

/**
 * When `query` is a bare PR number, promote its linked threads (deduped
 * against the backend hits) to the front of a search response — so "#779" /
 * "779" finds and ranks the right thread consistently whether or not it also
 * matched FTS.
 */
export function mergePrNumberMatches(
  response: ThreadSearchResponse,
  query: string,
  threads: readonly NavigationThreadSummary[] | undefined,
): ThreadSearchResponse {
  const prNumber = parsePrNumberQuery(query);
  if (prNumber === null || !threads) {
    return response;
  }
  const matchingThreads = threadsByPrNumber(threads, prNumber);
  if (matchingThreads.length === 0) {
    return response;
  }
  const existingByKey = new Map(
    response.results.map((result) => [searchResultIdentityKey(result), result]),
  );
  const matchedKeys = new Set<string>();
  const prResults = matchingThreads.map((thread) => {
    const key = navigationThreadIdentityKey(thread);
    matchedKeys.add(key);
    const existing = existingByKey.get(key);
    if (!existing) {
      return prMatchToSearchResult(thread, prNumber);
    }
    return {
      ...existing,
      confidence: "high" as const,
      matchReasons: [
        { kind: "pr_number_match" as const, value: `#${prNumber}` },
        ...existing.matchReasons.filter((reason) => reason.kind !== "pr_number_match"),
      ],
    };
  });
  return {
    ...response,
    results: [
      ...prResults,
      ...response.results.filter(
        (result) => !matchedKeys.has(searchResultIdentityKey(result)),
      ),
    ],
  };
}

type AgentNavigationThread = NavigationThreadSummary & {
  agent: NonNullable<NavigationThreadSummary["agent"]>;
};

function agentMatchToSearchResult(thread: AgentNavigationThread): ThreadSearchResult {
  return {
    backend: thread.source,
    threadId: thread.id,
    identityKey: navigationThreadIdentityKey(thread),
    title: thread.title,
    ...(thread.titleSource ? { titleSource: thread.titleSource } : {}),
    ...(thread.summary ? { summary: thread.summary } : {}),
    ...(thread.projectKey ? { projectKey: thread.projectKey } : {}),
    ...(thread.createdAt !== undefined ? { createdAt: thread.createdAt } : {}),
    ...(thread.updatedAt !== undefined ? { updatedAt: thread.updatedAt } : {}),
    linkedDirectories: thread.linkedDirectories ?? [],
    source: thread.source,
    ...(thread.gitBranch ? { gitBranch: thread.gitBranch } : {}),
    ...(thread.model ? { model: thread.model } : {}),
    ...(thread.federation
      ? {
          federation: {
            ref: thread.federation.ref,
            instanceLabel: thread.federation.instanceLabel,
            ...(thread.federation.peerStatus ? { peerStatus: thread.federation.peerStatus } : {}),
          },
        }
      : {}),
    score: 1,
    confidence: "high",
    matchReasons: [
      { kind: "agent_match", field: "agent", value: thread.agent.name },
    ],
    snippets: [
      {
        scope: "metadata",
        field: "agent",
        text: `Agent: ${thread.agent.name}`,
      },
    ],
  };
}

export function mergeAgentMatches(
  response: ThreadSearchResponse,
  query: string,
  threads: readonly NavigationThreadSummary[] | undefined,
): ThreadSearchResponse {
  const matchingThreads = (threads ?? []).filter(
    (thread): thread is AgentNavigationThread =>
      Boolean(thread.agent) && agentMetadataMatchesQuery(thread, query),
  );
  if (matchingThreads.length === 0) {
    return response;
  }
  const existingByKey = new Map(
    response.results.map((result) => [searchResultIdentityKey(result), result]),
  );
  const matchedKeys = new Set<string>();
  const agentResults = matchingThreads.map((thread) => {
    const identityKey = navigationThreadIdentityKey(thread);
    matchedKeys.add(identityKey);
    const existing = existingByKey.get(identityKey);
    if (!existing) {
      return agentMatchToSearchResult(thread);
    }
    return {
      ...existing,
      confidence: "high" as const,
      matchReasons: [
        {
          kind: "agent_match" as const,
          field: "agent",
          value: thread.agent.name,
        },
        ...existing.matchReasons.filter((reason) => reason.kind !== "agent_match"),
      ],
    };
  });
  return {
    ...response,
    results: [
      ...agentResults,
      ...response.results.filter(
        (result) => !matchedKeys.has(searchResultIdentityKey(result)),
      ),
    ],
  };
}
