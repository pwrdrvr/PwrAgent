import { expect, it, onTestFinished, vi } from "vitest";
import type { ThreadSearchRequest, ThreadSearchResponse } from "@pwragent/shared/contracts/thread-search";
import * as navigation from "../app-server/navigation-query-source";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { ThreadSearchStore } from "../storage/thread-search-store";
import { OwnerContentSearch } from "../thread-search/owner-content-search";
import { ProviderTranscriptThreadSearchAdapter } from "../thread-search/thread-search-provider-adapters";
import { ThreadSearchService } from "../thread-search/thread-search-service";
import { legacyClient, network } from "./helpers/pwf3-desktop-network";
import { openInMemoryStateDb } from "./sqlite-test-utils";

type OwnedThread = {
  id: string; hits: number; title?: string; projectKey?: string; reactions?: string[]; archived?: boolean;
};

// One owner answers both protocols from the same inventory and transcripts.
// Its full search is the oracle for every request a native viewer sends.
async function owner(routed: boolean, threads: readonly OwnedThread[], onRead?: (reads: number) => void) {
  const graph = await network(routed);
  const summaries = threads.map((thread, index) => ({
    id: thread.id, source: "codex" as const, title: thread.title ?? `Thread ${index}`, titleSource: "explicit" as const,
    updatedAt: 1_000 - index, createdAt: 1, linkedDirectories: [], inbox: { inInbox: false },
    ...(thread.projectKey && { projectKey: thread.projectKey }),
    ...(thread.reactions && { reactions: thread.reactions }),
    ...(thread.archived && { archivedAt: 2 }),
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
  const service = new ThreadSearchService(new ThreadSearchStore(db),
    async ({ archived }) => summaries.filter(summary => !!summary.archivedAt === !!archived),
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
  return { native, legacy: standalone.engine, service, reads, runs, graph };
}

const threads: OwnedThread[] = [
  { id: "dense", hits: 6, projectKey: "alpha", reactions: ["👍"] },
  { id: "quiet", hits: 0, projectKey: "alpha" },
  { id: "beta", hits: 1, projectKey: "beta" },
  { id: "liked", hits: 2, projectKey: "beta", reactions: ["👍"] },
  { id: "old", hits: 3, projectKey: "alpha", archived: true },
  { id: "titled", hits: 0, title: "Find the needle" },
];

function outcome(response: ThreadSearchResponse) {
  return { threads: response.results.map(result => result.threadId).sort(), truncated: response.truncated === true };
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
    expect(expected.threads).not.toEqual([]);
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
    .rejects.toMatchObject({ code: 0x0202 });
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
