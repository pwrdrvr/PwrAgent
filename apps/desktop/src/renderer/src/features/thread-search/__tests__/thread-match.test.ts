import { describe, expect, it } from "vitest";
import { buildFederatedThreadRef, federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadSearchResponse, ThreadSearchResult } from "@pwragent/shared/contracts/thread-search";
import {
  prepareThreadMatches,
  parsePrNumberQuery,
  prMatchToSearchResult,
  threadsByPrNumber,
} from "../thread-match";

function pr(number: number, title?: string): PrSummary {
  return {
    provider: "github.com",
    number,
    org: "pwrdrvr",
    repo: "PwrAgent",
    state: "pending",
    url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
    ...(title ? { title } : {}),
  };
}

function thread(partial: Partial<NavigationThreadSummary>): NavigationThreadSummary {
  return {
    source: "codex",
    id: "t1",
    title: "Untitled",
    linkedDirectories: [],
    ...partial,
  } as NavigationThreadSummary;
}

function response(results: ThreadSearchResult[] = []): ThreadSearchResponse {
  return {
    backend: "all",
    fetchedAt: 0,
    query: "",
    filters: {},
    contentMode: "available",
    semanticMode: "disabled",
    results,
    searchedScopes: [],
    unavailableScopes: [],
  };
}

describe("parsePrNumberQuery", () => {
  it("parses bare and #-prefixed numbers, trimming whitespace", () => {
    expect(parsePrNumberQuery("779")).toBe(779);
    expect(parsePrNumberQuery("#779")).toBe(779);
    expect(parsePrNumberQuery("  #779  ")).toBe(779);
  });

  it("rejects anything that isn't a canonical bare PR number", () => {
    expect(parsePrNumberQuery("fix 779")).toBeNull();
    expect(parsePrNumberQuery("messaging")).toBeNull();
    expect(parsePrNumberQuery("#0")).toBeNull();
    expect(parsePrNumberQuery("#042")).toBeNull();
    expect(parsePrNumberQuery("042")).toBeNull();
    expect(parsePrNumberQuery("")).toBeNull();
    expect(parsePrNumberQuery("12345678")).toBeNull();
  });
});

describe("threadsByPrNumber", () => {
  it("finds threads whose persisted PRs include the number", () => {
    const a = thread({ id: "a", prs: [pr(779)] });
    const b = thread({ id: "b", prs: [pr(12)] });
    const c = thread({ id: "c" });
    expect(threadsByPrNumber([a, b, c], 779)).toEqual([a]);
  });
});

function mergeMatches(base: ThreadSearchResponse, query: string, threads: NavigationThreadSummary[]) {
  return prepareThreadMatches(query, threads)(base);
}

describe("PR number matches", () => {
  it("prepends a PR match for a bare PR-number query", () => {
    const t = thread({ id: "a", prs: [pr(779, "Fix the thing")] });
    const merged = mergeMatches(response(), "#779", [t]);
    expect(merged.results).toHaveLength(1);
    expect(merged.results[0].threadId).toBe("a");
    expect(merged.results[0].matchReasons[0]?.kind).toBe("pr_number_match");
    expect(merged.results[0].confidence).toBe("high");
  });

  it("returns the response untouched for non-PR queries", () => {
    const t = thread({ id: "a", prs: [pr(779)] });
    const base = response();
    expect(mergeMatches(base, "hello", [t])).toBe(base);
  });

  it("deduplicates and promotes a PR-matched thread already present in backend results", () => {
    const t = thread({ id: "a", source: "codex", prs: [pr(779)] });
    const filler: ThreadSearchResult = {
      backend: "codex",
      threadId: "filler",
      identityKey: "codex:filler",
      title: "Mentions 779 in body",
      linkedDirectories: [],
      source: "codex",
      score: 10,
      confidence: "high",
      matchReasons: [{ kind: "provider_content_match" }],
      snippets: [],
    };
    const existing: ThreadSearchResult = {
      backend: "codex",
      threadId: "a",
      identityKey: "codex:a",
      title: "Already here",
      linkedDirectories: [],
      source: "codex",
      score: 0,
      confidence: "medium",
      matchReasons: [{ kind: "summary_match" }],
      snippets: [],
    };
    const merged = mergeMatches(response([filler, existing]), "779", [t]);
    expect(merged.results.map((result) => result.threadId)).toEqual(["a", "filler"]);
    expect(merged.results[0]?.confidence).toBe("high");
    expect(merged.results[0]?.matchReasons.map((reason) => reason.kind)).toEqual([
      "pr_number_match",
      "summary_match",
    ]);
  });

  it("preserves federation metadata and federated identityKey for synthesized remote PR results", () => {
    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-studio",
      threadId: "shared-id",
    });
    const local = thread({ id: "shared-id", source: "codex", title: "Local PR 779", prs: [pr(779)] });
    const remote = thread({
      id: "shared-id",
      source: "codex",
      title: "Remote PR 779",
      prs: [pr(779)],
      federation: {
        ref,
        instanceLabel: "Studio Mac",
        peerStatus: "connected",
        capabilities: [],
      },
    });
    const merged = mergeMatches(response(), "#779", [local, remote]);
    expect(merged.results).toHaveLength(2);
    expect(merged.results[0]?.identityKey).toBe("codex:shared-id");
    expect(merged.results[0]?.federation).toBeUndefined();
    expect(merged.results[1]?.identityKey).toBe(federatedThreadIdentityKey(ref));
    expect(merged.results[1]?.federation).toEqual({
      ref,
      instanceLabel: "Studio Mac",
      peerStatus: "connected",
    });
  });
});

describe("Agent matches", () => {
  const agentThread = thread({
    id: "agent-1",
    title: "You are Jeeves",
    agent: {
      name: "Jeeves",
      instructions: "Help people decide what to do next.",
      instructionLineCount: 1,
      instructionsTooLong: false,
      updatedAt: 1_000,
    },
  });

  it("prepends Agent threads when the backend search has no metadata hit", () => {
    const merged = mergeMatches(response(), "Agent", [agentThread]);

    expect(merged.results).toHaveLength(1);
    expect(merged.results[0]).toMatchObject({
      threadId: "agent-1",
      confidence: "high",
      matchReasons: [{ kind: "agent_match", value: "Jeeves" }],
    });
  });

  it("never restores archived Agent or PR matches to an active search", () => {
    const archived = thread({ ...agentThread, archivedAt: 100, prs: [pr(779)] });
    expect(mergeMatches(response(), "Jeeves", [archived]).results).toEqual([]);
    expect(mergeMatches(response(), "#779", [archived]).results).toEqual([]);
  });

  it("keeps the owner when a remote Agent and a local semantic hit share an id", () => {
    const ref = buildFederatedThreadRef({ backend: "codex", instanceId: "studio", threadId: agentThread.id });
    const remote = thread({ ...agentThread, federation: { ref, instanceLabel: "Studio", peerStatus: "connected", capabilities: [] } });
    const local = { ...prMatchToSearchResult(agentThread, 1), matchReasons: [{ kind: "semantic_match" as const }] };
    const merged = mergeMatches(response([local]), "Jeeves", [remote]);
    expect(merged.results.map((row) => row.identityKey)).toEqual([federatedThreadIdentityKey(ref), local.identityKey]);
    expect(merged.results[0]?.federation?.ref).toEqual(ref);
    expect(merged.results[1]).toEqual(local);
  });

  it("deduplicates backend hits and promotes the Agent reason", () => {
    const existing: ThreadSearchResult = {
      backend: "codex",
      threadId: "agent-1",
      identityKey: "codex:agent-1",
      title: "You are Jeeves",
      linkedDirectories: [],
      source: "codex",
      score: 0.5,
      confidence: "medium",
      matchReasons: [{ kind: "title_token_overlap" }],
      snippets: [],
    };
    const merged = mergeMatches(response([existing]), "Jeeves", [agentThread]);

    expect(merged.results).toHaveLength(1);
    expect(merged.results[0]?.confidence).toBe("high");
    expect(merged.results[0]?.matchReasons.map((reason) => reason.kind)).toEqual([
      "agent_match",
      "title_token_overlap",
    ]);
  });

  it("preserves federation identity on remote Agent threads and deduplicates against remote backend hits", () => {
    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "pwr_m2_max",
      threadId: "agent-remote",
    });
    const remoteAgent = thread({
      id: "agent-remote",
      title: "Remote Jeeves",
      agent: agentThread.agent,
      federation: { ref, instanceLabel: "M2 Max" },
    });
    const merged = mergeMatches(response(), "Jeeves", [remoteAgent]);
    expect(merged.results).toHaveLength(1);
    expect(merged.results[0]?.identityKey).toBe(federatedThreadIdentityKey(ref));
    expect(merged.results[0]?.federation?.ref).toEqual(ref);

    const existingRemote: ThreadSearchResult = {
      backend: "codex",
      threadId: "agent-remote",
      identityKey: federatedThreadIdentityKey(ref),
      title: "Remote Jeeves",
      linkedDirectories: [],
      source: "codex",
      federation: { ref, instanceLabel: "M2 Max" },
      score: 0.7,
      confidence: "medium",
      matchReasons: [{ kind: "title_token_overlap" }],
      snippets: [],
    };
    const deduped = mergeMatches(response([existingRemote]), "Jeeves", [remoteAgent]);
    expect(deduped.results).toHaveLength(1);
    expect(deduped.results[0]?.identityKey).toBe(federatedThreadIdentityKey(ref));
    expect(deduped.results[0]?.matchReasons.map((r) => r.kind)).toEqual([
      "agent_match",
      "title_token_overlap",
    ]);
  });
});
