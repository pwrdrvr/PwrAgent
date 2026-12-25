import { expect, it, onTestFinished, vi } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { NavigationThreadSummary, ThreadInboxState } from "@pwragent/shared/contracts/navigation";
import type { LinkedDirectorySummary, ThreadGitWorkingState } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadSearchRequest, ThreadSearchResponse } from "@pwragent/shared/contracts/thread-search";
import * as navigation from "../app-server/navigation-query-source";
import { searchFederatedContent } from "../federation/federated-content-search-service";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { ThreadSearchStore } from "../storage/thread-search-store";
import { OwnerContentSearch } from "../thread-search/owner-content-search";
import { ProviderTranscriptThreadSearchAdapter } from "../thread-search/thread-search-provider-adapters";
import { ThreadSearchService } from "../thread-search/thread-search-service";
import { legacyClient, network } from "./helpers/pwf3-desktop-network";
import { openInMemoryStateDb } from "./sqlite-test-utils";

type OwnedThread = {
  id: string; hits: number; title?: string; projectKey?: string; reactions?: string[]; archived?: boolean;
  row?: Partial<NavigationThreadSummary>;
};

// One owner answers both protocols from the same inventory and transcripts.
// Its full search is the oracle for every request a native viewer sends.
async function owner(routed: boolean, threads: readonly OwnedThread[], onRead?: (reads: number) => void, threadsVersion?: number) {
  // Lane 2 stream items, by the node that received them.
  const items: string[] = [];
  const graph = await network(routed, false, undefined, (receiver, _sender, frame) => {
    if (frame.lane === 2 && frame.frameType === 5) items.push(receiver);
  }, threadsVersion);
  const summaries = threads.map((thread, index) => ({
    id: thread.id, source: "codex" as const, title: thread.title ?? `Thread ${index}`, titleSource: "explicit" as const,
    updatedAt: 1_000 - index, createdAt: 1, linkedDirectories: [], inbox: { inInbox: false },
    ...(thread.projectKey && { projectKey: thread.projectKey }),
    ...(thread.reactions && { reactions: thread.reactions }),
    ...(thread.archived && { archivedAt: 2 }),
    ...thread.row,
  }));
  const index = vi.spyOn(navigation, "loadLocalNavigationQueryIndex").mockResolvedValue({
    threads: summaries.filter(summary => !summary.archivedAt), directories: [],
  } as never);
  onTestFinished(() => index.mockRestore());
  const reads = vi.spyOn(graph.owner.desktop.registry, "readThread").mockImplementation((async ({ threadId }: { threadId: string }) => {
    onRead?.(reads.mock.calls.length);
    const count = threads.find(thread => thread.id === threadId)?.hits ?? 0;
    const entries = Array.from({ length: Math.max(1, count) }, (_, n) => ({
      id: `${threadId}-${n}`, type: "message" as const, role: "assistant" as const,
      text: count ? `found the needle ${n}` : "nothing here", turn: { id: `${threadId}-turn-${n}` },
    }));
    return { backend: "codex", threadId, fetchedAt: 1, replay: {
      entries, messages: entries.map(({ id, role, text }) => ({ id, role, text })),
      pagination: { supportsPagination: false, hasPreviousPage: false },
    } };
  }) as never);
  const db = openInMemoryStateDb();
  onTestFinished(() => db.close());
  const lists = vi.fn();
  const service = new ThreadSearchService(new ThreadSearchStore(db),
    async ({ archived }) => {
      lists();
      return summaries.filter(summary => !!summary.archivedAt === !!archived);
    },
    new ProviderTranscriptThreadSearchAdapter(async request =>
      await graph.owner.desktop.registry.readThread(request as never) as never));
  const search = new OwnerContentSearch(async (request, signal) => await service.search(request, signal));
  const runs: Array<Promise<ThreadSearchResponse>> = [];
  Object.assign(graph.owner.desktop.backend, {
    searchThreadContent: (request: never, options: never) => {
      const run = search.run(request, options);
      runs.push(run);
      return run;
    },
    cancelThreadContentSearch: async ({ searchId }: { searchId: string }, options: never) => search.cancel(searchId, options),
  });
  const standalone = legacyClient(graph);
  standalone.capabilities.push("thread_detail");
  const native = new DesktopRemoteBackend(() => graph.viewer.engine.client("owner"), () => [], standalone.rpc);
  return { native, legacy: standalone.engine, service, reads, lists, runs, items, graph };
}

// Required<> makes a new optional field a type error here, until the fixture
// carries it and the parity cases can see a hop drop it.
const directory: Required<LinkedDirectorySummary> = {
  id: "dir", kind: "worktree", label: "alpha", path: "/work/alpha", worktreePath: "/work/trees/alpha", worktreeOwnership: "external",
  scratchWorkspaceRoot: "/work/scratch", gitBranch: "feat/needle", repositoryKey: "example.com/acme/alpha",
  repositoryKeys: ["example.com/acme/alpha", "example.com/fork/alpha"],
};
const gitWorkingState: Required<ThreadGitWorkingState> = {
  dirtyFiles: 2, dirtyAdditions: 8, dirtyDeletions: 4, untrackedFiles: 1, unpushedCommits: 3, baseBranch: "origin/main",
  baseRepository: "example.com/acme/alpha", baseCommit: "a1", baseTipCommit: "b2", baseBehindCommitCount: 5, baseAheadCommitCount: 6,
  baseDiffFiles: 7, baseDiffAdditions: 9, baseDiffDeletions: 10, isBehindBase: true, upstreamBranch: "upstream/main",
  upstreamBehindCommitCount: 11, prBaseDrifts: [{ baseSha: "a1", headSha: "c3", behind: 1, ahead: 2 }], headCommit: "c3",
};
const inbox: Required<ThreadInboxState> = { inInbox: true, reason: "updated-since-seen", lastSeenAt: 3, lastSeenUpdatedAt: 4 };

const threads: OwnedThread[] = [
  { id: "dense", hits: 6, projectKey: "alpha", reactions: ["👍"], row: {
    summary: "Look for the needle", model: "gpt-test", gitBranch: "feat/needle", threadStatus: "idle",
    inbox, gitWorkingState, linkedDirectories: [directory],
  } },
  { id: "quiet", hits: 0, projectKey: "alpha" },
  { id: "beta", hits: 1, projectKey: "beta" },
  { id: "liked", hits: 2, projectKey: "beta", reactions: ["👍"] },
  { id: "old", hits: 3, projectKey: "alpha", archived: true },
  { id: "titled", hits: 0, title: "Find the needle" },
];

// The whole answer in rank order. Only the clock can differ between two runs.
function outcome({ fetchedAt: _fetchedAt, ...response }: ThreadSearchResponse) {
  return response;
}

const requests: Array<[string, ThreadSearchRequest]> = [
  ["a complete owner-wide search", { query: "needle", limit: 5 }],
  ["a limit below the matches", { query: "needle", limit: 2 }],
  // Model-hunt counterexample: only a title matches, and no transcript does.
  ["a title-only match", { query: "Find" }],
  ["a project filter", { query: "needle", limit: 4, filters: { projectKeys: ["alpha"] } }],
  ["an explicit thread filter", { query: "needle", filters: { threadFilter: { reactions: { include: ["👍"] } } } }],
  ["an inline project mention", { query: "@beta needle" }],
  ["an inline state filter", { query: "needle -is:running" }],
  ["archived threads", { query: "needle", filters: { includeArchived: true } }],
  ["two terms out of order", { query: "needle found" }],
  ["a quoted phrase", { query: "\"the needle\"" }],
  ["alternatives", { query: "haystack OR needle" }],
  ["a filter without text", { query: "-is:running" }],
];

it.each([false, true].flatMap(routed => requests.map(([name, request]) => [name, routed, request] as const)))(
  "matches the owner's full search for %s (gateway %s)", async (_name, routed, request) => {
    const { native, legacy, service } = await owner(routed, threads);
    const expected = outcome(await service.search(request));
    expect(expected.results).not.toEqual([]);
    expect(outcome(await legacy.searchThreadContent({ searchId: "legacy", request }))).toEqual(expected);
    expect(outcome(await native.searchThreadContent({ searchId: "native", request }))).toEqual(expected);
  });

it.each([false, true])("searches a whole owner with one owner request (gateway %s)", async routed => {
  // A per-thread walk sent 1 + min(n, 200) requests per hop and read every listed transcript.
  const quiet = Array.from({ length: 200 }, (_, index) => ({ id: `t${index}`, hits: 0 }));
  const { native, reads, graph } = await owner(routed, quiet);
  graph.methods.length = 0;
  await native.searchThreadContent({ searchId: "quiet", request: { query: "needle" } });
  expect(graph.methods.filter(method => method === "search.content" || method === "collection.read")).toEqual([]);
  expect(graph.methods.filter(method => method === "federation.envelope")).toHaveLength(0);
  expect(graph.methods.filter(method => method === "search.threads")).toHaveLength(routed ? 2 : 1);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(50);
});

it.each([false, true])("carries the owner's partial transcript coverage to every viewer (gateway %s)", async routed => {
  const many = Array.from({ length: 200 }, (_, index) => ({ id: `t${index}`, hits: index % 25 ? 0 : 1 }));
  const { native, legacy, service } = await owner(routed, many);
  const request = { query: "needle" };
  const expected = await service.search(request);
  expect(expected.unavailableScopes).toMatchObject([{ scope: "provider_content", reason: "not_indexed" }]);
  for (const viewer of [legacy, native]) {
    const response = await viewer.searchThreadContent({ searchId: "partial", request });
    expect(outcome(response)).toEqual(outcome(expected));
    expect(response.unavailableScopes).toEqual(expected.unavailableScopes);
  }
});

it.each([false, true])("streams at most the requested results on each hop (gateway %s)", async routed => {
  const dense = Array.from({ length: 60 }, (_, index) => ({ id: `t${index}`, hits: 40 }));
  const { native, items } = await owner(routed, dense);
  const { results, truncated } = await native.searchThreadContent({ searchId: "dense", request: { query: "needle", limit: 5 } });
  expect(results).toHaveLength(5);
  expect(truncated).toBe(true);
  expect(items.filter(receiver => receiver === "viewer")).toHaveLength(5);
  expect(items).toHaveLength(routed ? 10 : 5);
});

// Releases before v1.6.38 negotiate THREADS_CORE v4 or lower and have no owner-wide search.
it.each([
  ["owner", false],
  ["owner behind a current gateway", true],
  ["gateway in front of a current owner", true],
] as const)("asks for an update when an older %s cannot negotiate owner-wide search", async (older, routed) => {
  const oldGateway = older.startsWith("gateway");
  const { native, reads, lists, graph } = await owner(routed, threads, undefined, oldGateway ? undefined : 4);
  if (oldGateway) {
    for (const session of [graph.first.client, graph.first.server]) {
      vi.spyOn(session, "profiles", "get").mockReturnValue(new Map([[1, 2], [2, 4]]));
    }
  }
  const response = await searchFederatedContent({
    request: { query: "needle" }, includeLocal: false, local: async () => { throw new Error("Unexpected local search"); },
    peers: [{ instanceId: "owner", label: "Owner", backend: native }],
  });
  expect(response.results).toEqual([]);
  expect(response.remoteInstances).toEqual([
    expect.objectContaining({ instanceId: "owner", failed: true, error: expect.stringContaining("Update PwrAgent") }),
  ]);
  // It never falls back to the per-thread walk, which finds different threads.
  expect(graph.methods.filter(method => method === "search.content" || method === "collection.read")).toEqual([]);
  expect(lists).not.toHaveBeenCalled();
  expect(reads).not.toHaveBeenCalled();
});

it("refuses an unnegotiated search at the owner without listing its threads", async () => {
  const { native, reads, lists, runs, graph } = await owner(false, threads, undefined, 4);
  // A viewer that ignores the negotiated versions still puts the request on the wire.
  vi.spyOn(graph.last.client, "profiles", "get").mockReturnValue(new Map([[1, 5], [2, 5]]));
  const sent = vi.spyOn(graph.last.server, "send");
  await expect(native.searchThreadContent({ searchId: "raw", request: { query: "needle" } }))
    .rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  expect(sent.mock.calls.filter(([frame]) => frame.lane === 2).map(([frame]) => frame.frameType)).toEqual([3]);
  expect(runs).toEqual([]);
  expect(lists).not.toHaveBeenCalled();
  expect(reads).not.toHaveBeenCalled();
});

it.each([false, true])("rechecks detail access before each result (gateway %s)", async routed => {
  const { native, items, graph } = await owner(routed, threads);
  const { server } = graph.last;
  const sendStream = server.sendStream.bind(server);
  const sent = vi.spyOn(server, "sendStream").mockImplementation(async (...args) => {
    await sendStream(...args);
    if (routed) graph.owner.sourceCapabilities.set("viewer", ["thread_navigation"]);
    else graph.owner.caps.splice(graph.owner.caps.indexOf("thread_detail"), 1);
  });
  await expect(native.searchThreadContent({ searchId: "narrowed", request: { query: "needle" } }))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(sent).toHaveBeenCalledOnce();
  expect(items).toHaveLength(routed ? 2 : 1);
});

it.each([false, true])("withholds results when the viewer loses detail access during a search (gateway %s)", async routed => {
  let revoke = () => {};
  const { native, graph } = await owner(routed, threads, read => { if (read === 2) revoke(); });
  revoke = routed
    ? () => graph.owner.sourceCapabilities.set("viewer", ["thread_navigation"])
    : () => {
      const index = graph.owner.caps.indexOf("thread_detail");
      expect(index).toBeGreaterThanOrEqual(0);
      graph.owner.caps.splice(index, 1);
    };
  await expect(native.searchThreadContent({ searchId: "revoked", request: { query: "needle found" } }))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it.each([false, true])("stops owner reads when the viewer's session closes during a search (gateway %s)", async routed => {
  let close = () => {};
  const quiet = Array.from({ length: 60 }, (_, index) => ({ id: `t${index}`, hits: 0 }));
  const { native, reads, runs, graph } = await owner(routed, quiet, read => { if (read === 3) close(); });
  close = () => graph.last.disconnect();
  const viewer = new AbortController();
  const pending = native.searchThreadContent({ searchId: "closed", request: { query: "needle" } },
    { signal: viewer.signal, deadlineAt: Date.now() + 30_000 }).catch(() => undefined);
  await vi.waitFor(() => expect(runs).toHaveLength(1));
  await expect(runs[0]).rejects.toThrow("Content search cancelled");
  expect(reads.mock.calls.length).toBeLessThan(quiet.length);
  viewer.abort();
  await pending;
});
