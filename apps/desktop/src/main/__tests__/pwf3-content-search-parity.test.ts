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

type OwnedThread = { id: string; hits: number; projectKey?: string; reactions?: string[]; archived?: boolean };

// One owner answers both protocols from the same inventory and transcripts.
// Its full search is the oracle for every request the native walk accepts.
async function owner(routed: boolean, threads: readonly OwnedThread[]) {
  let hits = 0;
  const graph = await network(routed, false, undefined, (receiver, _sender, frame) => {
    if (receiver === "viewer" && frame.lane === 2 && frame.frameType === 5) hits++;
  });
  const summaries = threads.map((thread, index) => ({
    id: thread.id, source: "codex" as const, title: `Thread ${index}`, titleSource: "explicit" as const,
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
  Object.assign(graph.owner.desktop.backend, {
    searchThreadContent: (request: never, options: never) => search.run(request, options),
    cancelThreadContentSearch: async ({ searchId }: { searchId: string }, options: never) => search.cancel(searchId, options),
  });
  const embedded = legacyClient(graph, true);
  embedded.capabilities.push("thread_detail");
  const native = new DesktopRemoteBackend(() => graph.viewer.engine.client("owner"), () => [], embedded.rpc);
  return { native, legacy: embedded.engine, reads, graph, hits: () => hits };
}

const threads: OwnedThread[] = [
  { id: "dense", hits: 6, projectKey: "alpha", reactions: ["👍"] },
  { id: "quiet", hits: 0, projectKey: "alpha" },
  { id: "beta", hits: 1, projectKey: "beta" },
  { id: "liked", hits: 2, projectKey: "beta", reactions: ["👍"] },
  { id: "old", hits: 3, projectKey: "alpha", archived: true },
];

function outcome(response: ThreadSearchResponse) {
  return { threads: response.results.map(result => result.threadId).sort(), truncated: response.truncated === true };
}

const requests: Array<[string, ThreadSearchRequest]> = [
  ["a complete owner-wide walk", { query: "needle", limit: 4 }],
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
    const { native, legacy } = await owner(routed, threads);
    const expected = outcome(await legacy.searchThreadContent({ searchId: "legacy", request }));
    expect(outcome(await native.searchThreadContent({ searchId: "native", request }))).toEqual(expected);
  });

it.each([false, true])("streams one hit per matching thread in an owner-wide walk (gateway %s)", async routed => {
  // Six dense threads and a limit of four: the walk keeps one hit per thread.
  const dense = Array.from({ length: 6 }, (_, index) => ({ id: `t${index}`, hits: 5 }));
  const { native, reads, hits } = await owner(routed, dense);
  const result = await native.searchThreadContent({ searchId: "dense", request: { query: "needle", limit: 4 } });
  expect(result.results.map(row => row.threadId)).toEqual(["t0", "t1", "t2", "t3"]);
  expect(result.truncated).toBe(true);
  expect({ hits: hits(), reads: reads.mock.calls.length }).toEqual({ hits: 4, reads: 4 });
});
