import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  ThreadSearchRequest,
  ThreadSearchResponse,
  ThreadSearchResult,
} from "@pwragent/shared/contracts/thread-search";
import {
  searchFederatedContent,
  type ContentSearchPeer,
} from "../federation/federated-content-search-service";
import { dstRunCount } from "./helpers/dst-kit";

function makeGitState(patch: {
  dirtyFiles?: number;
  untrackedFiles?: number;
  unpushedCommits?: number;
}) {
  return {
    dirtyFiles: patch.dirtyFiles ?? 0,
    untrackedFiles: patch.untrackedFiles ?? 0,
    unpushedCommits: patch.unpushedCommits ?? 0,
    dirtyAdditions: 0,
    dirtyDeletions: 0,
  };
}

function makeSearchResult(
  id: string,
  score: number,
  patch: Partial<ThreadSearchResult> = {},
): ThreadSearchResult {
  return {
    identityKey: `codex:${id}`,
    backend: "codex",
    source: "codex",
    threadId: id,
    title: `Thread ${id}`,
    linkedDirectories: [],
    score,
    confidence: "high",
    updatedAt: 1000 + score,
    createdAt: 500,
    matchReasons: [],
    snippets: [],
    ...patch,
  };
}

function makeResponse(results: ThreadSearchResult[]): ThreadSearchResponse {
  return {
    backend: "all",
    fetchedAt: 1,
    query: "",
    filters: {},
    contentMode: "available",
    semanticMode: "disabled",
    results,
    searchedScopes: ["metadata"],
    unavailableScopes: [],
    truncated: false,
  };
}

describe("searchFederatedContent DST & filter audit", () => {
  it("skips excluded machines (via on:/-on: query tokens or filters.machines) with zero RPC calls", async () => {
    const called: string[] = [];

    const mkPeer = (id: string, label: string, shortLabel: string): ContentSearchPeer => ({
      instanceId: id,
      label,
      shortLabel,
      supportsThreadFilter: true,
      backend: {
        searchThreadContent: async ({ request }) => {
          called.push(`${id}:${request.query}`);
          return makeResponse([makeSearchResult(`${id}-t1`, 10)]);
        },
        cancelThreadContentSearch: async () => undefined,
      },
    });

    const response = await searchFederatedContent({
      request: {
        query: "has:unpushed on:m2-max -on:docker",
        limit: 20,
      },
      localInstance: { instanceId: "local-m5", label: "M5 Max", shortLabel: "M5 Max" },
      local: async () => {
        called.push("local");
        return makeResponse([makeSearchResult("local-t1", 10)]);
      },
      peers: [
        mkPeer("pwr_m2", "M2 Max", "M2 Max"),
        mkPeer("pwr_m4", "M4 Mini", "M4 Mini"),
        mkPeer("pwr_docker", "Linux / docker", "docker"),
      ],
    });

    // Only pwr_m2 matches `on:m2-max`! Local, m4, and docker must receive ZERO RPC calls.
    expect(called).toEqual(["pwr_m2:has:unpushed"]);
    expect(response.results.map((r) => r.threadId)).toEqual(["pwr_m2-t1"]);
    expect(response.remoteInstances?.map((i) => i.instanceId)).toEqual(["pwr_m2"]);
  });

  it("strips on:/-on: machine tokens before invoking local search when local is included", async () => {
    const localRequests: ThreadSearchRequest[] = [];
    const peerCalls: string[] = [];

    const response = await searchFederatedContent({
      request: {
        query: "has:unpushed -on:docker fix",
        limit: 20,
      },
      localInstance: { instanceId: "local-m5", label: "M5 Max", shortLabel: "M5 Max" },
      local: async (req) => {
        localRequests.push(req);
        return { ...makeResponse([makeSearchResult("local-hit", 20)]), query: req.query ?? "" };
      },
      peers: [
        {
          instanceId: "pwr_docker",
          label: "Linux / docker",
          shortLabel: "docker",
          supportsThreadFilter: true,
          backend: {
            searchThreadContent: async () => {
              peerCalls.push("docker");
              return makeResponse([]);
            },
            cancelThreadContentSearch: async () => undefined,
          },
        },
      ],
    });

    expect(peerCalls).toEqual([]);
    expect(localRequests).toHaveLength(1);
    expect(localRequests[0]!.query).toBe("fix has:unpushed");
    // The viewer still needs the full query to scope navigation matches and rerun a semantic search.
    expect(response.query).toBe("has:unpushed -on:docker fix");
    expect(response.results.map((r) => r.threadId)).toEqual(["local-hit"]);
  });

  it("older peer post-filtering strips filter tokens, drops unverifiable results under includes, passes unknown under excludes, and sets filteredLocally", async () => {
    const receivedQueries: string[] = [];
    const olderPeer: ContentSearchPeer = {
      instanceId: "pwr_old",
      label: "Old Mac",
      supportsThreadFilter: false,
      backend: {
        searchThreadContent: async ({ request }) => {
          receivedQueries.push(request.query ?? "");
          return makeResponse([
            makeSearchResult("unpushed-known", 30, {
              threadStatus: "active",
              inbox: { inInbox: false },
              gitWorkingState: makeGitState({ unpushedCommits: 2 }),
            }),
            makeSearchResult("clean-known", 25, {
              threadStatus: "idle",
              inbox: { inInbox: false },
              gitWorkingState: makeGitState({}),
            }),
            // Unverifiable (missing gitWorkingState and threadStatus/inbox)
            makeSearchResult("unknown-row", 20, {}),
          ]);
        },
        cancelThreadContentSearch: async () => undefined,
      },
    };

    // Include has:unpushed -> unknown-row and clean-known MUST be dropped!
    const includeResp = await searchFederatedContent({
      request: { query: "fix has:unpushed" },
      includeLocal: false,
      local: async () => makeResponse([]),
      peers: [olderPeer],
    });
    expect(receivedQueries[0]).toBe("fix");
    expect(includeResp.results.map((r) => r.threadId)).toEqual(["unpushed-known"]);
    expect(includeResp.remoteInstances?.[0]?.filteredLocally).toBe(true);

    // Exclude -has:unpushed -> unknown-row MUST pass (unknown passes exclude), unpushed-known dropped!
    const excludeResp = await searchFederatedContent({
      request: { query: "fix -has:unpushed" },
      includeLocal: false,
      local: async () => makeResponse([]),
      peers: [olderPeer],
    });
    expect(excludeResp.results.map((r) => r.threadId).sort()).toEqual(["clean-known", "unknown-row"]);
    expect(excludeResp.remoteInstances?.[0]?.filteredLocally).toBe(true);
  });

  it("DST property: arbitrary peer arrival order via fc.scheduler always converges to identical deterministic top-K ranking", async () => {
    const peerData = [
      { id: "p1", label: "M2 Max", v2: true, rows: [makeSearchResult("a", 50, { gitWorkingState: makeGitState({ dirtyFiles: 1 }) }), makeSearchResult("b", 20, { gitWorkingState: makeGitState({ dirtyFiles: 1 }) })] },
      { id: "p2", label: "M4 Mini", v2: false, rows: [makeSearchResult("c", 50, { gitWorkingState: makeGitState({ dirtyFiles: 2, unpushedCommits: 1 }) }), makeSearchResult("d", 40, {})] },
      { id: "p3", label: "Docker", v2: true, rows: [makeSearchResult("e", 35, { gitWorkingState: makeGitState({ dirtyFiles: 1 }) })] },
    ];

    const request: ThreadSearchRequest = {
      query: "bug has:uncommitted",
      limit: 3,
    };

    // Compute deterministic reference baseline (no interleaving)
    const baseline = await searchFederatedContent({
      request,
      includeLocal: false,
      local: async () => makeResponse([]),
      peers: peerData.map((p) => ({
        instanceId: p.id,
        label: p.label,
        supportsThreadFilter: p.v2,
        backend: {
          searchThreadContent: async () => makeResponse(
            p.v2
              ? p.rows.filter((r) => (r.gitWorkingState?.dirtyFiles ?? 0) > 0)
              : p.rows,
          ),
          cancelThreadContentSearch: async () => undefined,
        },
      })),
    });
    const expectedIds = baseline.results.map((r) => r.identityKey);
    expect(expectedIds).toHaveLength(3);

    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async (scheduler) => {
        const searchPromise = searchFederatedContent({
          request,
          includeLocal: false,
          local: async () => makeResponse([]),
          peers: peerData.map((p) => ({
            instanceId: p.id,
            label: p.label,
            supportsThreadFilter: p.v2,
            backend: {
              searchThreadContent: scheduler.scheduleFunction(async () => makeResponse(
                p.v2
                  ? p.rows.filter((r) => (r.gitWorkingState?.dirtyFiles ?? 0) > 0)
                  : p.rows,
              )),
              cancelThreadContentSearch: async () => undefined,
            },
          })),
        });

        await scheduler.waitAll();
        const result = await searchPromise;
        expect(result.results.map((r) => r.identityKey)).toEqual(expectedIds);
        // Unverifiable row `d` from v1 peer p2 must NEVER appear!
        expect(result.results.some((r) => r.threadId === "d")).toBe(false);
        expect(result.remoteInstances?.find((i) => i.instanceId === "p2")?.filteredLocally).toBe(true);
        expect(result.remoteInstances?.find((i) => i.instanceId === "p1")?.filteredLocally).toBeUndefined();
      }),
      { numRuns: dstRunCount(25) },
    );
  });
});
