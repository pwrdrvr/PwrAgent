import {
  agentMetadataMatchesQuery,
  parseCanonicalPrNumberQuery,
  threadPrNumbers,
  threadJumpIdentityKey,
} from "@pwragent/shared/thread-jump-match";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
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

function resultFederation(thread: NavigationThreadSummary): ThreadSearchResult["federation"] {
  const owner = thread.federation;
  return owner ? { ref: owner.ref, instanceLabel: owner.instanceLabel, peerStatus: owner.peerStatus } : undefined;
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
    identityKey: threadJumpIdentityKey(thread),
    title: thread.title,
    ...(thread.projectKey ? { projectKey: thread.projectKey } : {}),
    ...(thread.createdAt !== undefined ? { createdAt: thread.createdAt } : {}),
    ...(thread.updatedAt !== undefined ? { updatedAt: thread.updatedAt } : {}),
    linkedDirectories: thread.linkedDirectories ?? [],
    source: thread.source,
    ...(thread.gitBranch ? { gitBranch: thread.gitBranch } : {}),
    ...(thread.model ? { model: thread.model } : {}),
    federation: resultFederation(thread),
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

type AgentNavigationThread = NavigationThreadSummary & {
  agent: NonNullable<NavigationThreadSummary["agent"]>;
};

function agentMatchToSearchResult(thread: AgentNavigationThread): ThreadSearchResult {
  return {
    backend: thread.source,
    threadId: thread.id,
    identityKey: threadJumpIdentityKey(thread),
    title: thread.title,
    federation: resultFederation(thread),
    ...(thread.titleSource ? { titleSource: thread.titleSource } : {}),
    ...(thread.summary ? { summary: thread.summary } : {}),
    ...(thread.projectKey ? { projectKey: thread.projectKey } : {}),
    ...(thread.createdAt !== undefined ? { createdAt: thread.createdAt } : {}),
    ...(thread.updatedAt !== undefined ? { updatedAt: thread.updatedAt } : {}),
    linkedDirectories: thread.linkedDirectories ?? [],
    source: thread.source,
    ...(thread.gitBranch ? { gitBranch: thread.gitBranch } : {}),
    ...(thread.model ? { model: thread.model } : {}),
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

/** Compute navigation matches once, then promote them over each owner's progress page. */
export function prepareThreadMatches(
  query: string,
  threads: readonly NavigationThreadSummary[] = [],
): (response: ThreadSearchResponse) => ThreadSearchResponse {
  // Desktop search requests active threads only. Navigation can still hold
  // archived rows when an owner publishes its results.
  const active = threads.filter((thread) => thread.archivedAt === undefined);
  const prNumber = parsePrNumberQuery(query);
  const prs = prNumber === null ? [] : threadsByPrNumber(active, prNumber)
    .map((thread) => prMatchToSearchResult(thread, prNumber));
  const agents = active
    .filter((thread): thread is AgentNavigationThread =>
      Boolean(thread.agent) && agentMetadataMatchesQuery(thread, query))
    .map(agentMatchToSearchResult);
  return (response) => promoteMatches(promoteMatches(response, prs), agents);
}

function promoteMatches(response: ThreadSearchResponse, matches: ThreadSearchResult[]): ThreadSearchResponse {
  if (!matches.length) return response;
  const remaining = new Map(response.results.map((row) => [searchResultIdentityKey(row), row]));
  const promoted = matches.map((match) => {
    const existing = remaining.get(match.identityKey);
    if (!existing) return match;
    remaining.delete(match.identityKey);
    const reason = match.matchReasons[0]!;
    return {
      ...existing,
      confidence: "high" as const,
      matchReasons: [reason, ...existing.matchReasons.filter((item) => item.kind !== reason.kind)],
    };
  });
  return { ...response, results: [...promoted, ...remaining.values()] };
}
