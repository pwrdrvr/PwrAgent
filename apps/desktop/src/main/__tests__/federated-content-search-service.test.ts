import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type { ThreadSearchRequest, ThreadSearchResponse } from "@pwragent/shared/contracts/thread-search";
import { searchFederatedContent, type ContentSearchPeer } from "../federation/federated-content-search-service";
import { OwnerContentSearch } from "../thread-search/owner-content-search";
import { ProviderTranscriptThreadSearchAdapter } from "../thread-search/thread-search-provider-adapters";
import { ThreadSearchService } from "../thread-search/thread-search-service";
import { ThreadSearchStore } from "../storage/thread-search-store";
import { StateDb } from "../state/state-db";
import { openInMemoryStateDb, createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const databases: StateDb[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); vi.unstubAllEnvs(); });

function response(results: ThreadSearchResponse["results"] = []): ThreadSearchResponse {
  return { backend: "all", fetchedAt: 1, query: "DKIM", filters: {}, contentMode: "available",
    semanticMode: "disabled", results, searchedScopes: ["metadata", "provider_content"], unavailableScopes: [] };
}

function peer(instanceId: string, search = vi.fn(async () => response())): ContentSearchPeer {
  return { instanceId, label: instanceId, backend: { searchThreadContent: search,
    cancelThreadContentSearch: vi.fn(async () => {}) } };
}

describe("federated content search", () => {
  it.each<AppServerBackendKind>(["codex", "claude", "acp:grok", "acp:gemini"])(
    "finds a remote %s transcript match with unrelated metadata", async (backend) => {
      const db = openInMemoryStateDb();
      databases.push(db);
      const read = vi.fn(async () => ({ backend, threadId: "audit", fetchedAt: 1,
        replay: { messages: [{ id: "message", role: "user" as const, text: "Check DKIM and DMARC" }],
          entries: [{ type: "message" as const, id: "message", role: "user" as const,
            text: "Check DKIM and DMARC", turn: { id: "turn-audit" } }],
          pagination: { supportsPagination: false, hasPreviousPage: false } } }));
      const service = new ThreadSearchService(new ThreadSearchStore(db), async () => [{
        id: "audit", source: backend, title: "Audit example.com against a tweet", titleSource: "explicit", linkedDirectories: [],
      }], new ProviderTranscriptThreadSearchAdapter(read));
      const owner = new OwnerContentSearch(async (request, signal) => await service.search(request, signal));
      const remote = peer("owner");
      remote.backend.searchThreadContent = async (request, options) => await owner.run(request,
        { ...options, requesterInstanceId: "viewer" });
      const result = await searchFederatedContent({ request: { query: "DKIM" },
        local: async () => response(), peers: [remote] });
      expect(result.results).toHaveLength(1);
      expect(result.results[0]).toMatchObject({ backend, threadId: "audit",
        matchReasons: [expect.objectContaining({ kind: "provider_content_match" })],
        snippets: [expect.objectContaining({ text: "Check DKIM and DMARC", turnId: "turn-audit" })],
        federation: { ref: { target: { scope: "remote", instanceId: "owner" } } } });
      expect(read).toHaveBeenCalledWith({ backend, threadId: "audit", limit: 80 });
    },
  );

  it("publishes a fast owner's results before a slow local search or another peer finishes", async () => {
    const local = Promise.withResolvers<ThreadSearchResponse>();
    const slow = Promise.withResolvers<ThreadSearchResponse>();
    const onProgress = vi.fn();
    const fast = response([{ backend: "acp:grok", source: "acp:grok", threadId: "audit", identityKey: "audit",
      title: "Audit example.com", linkedDirectories: [], score: 25, confidence: "medium",
      matchReasons: [{ kind: "provider_content_match" }], snippets: [{ scope: "provider_content", text: "DKIM" }] }]);
    const search = searchFederatedContent({ request: { query: "DKIM" }, local: async () => await local.promise,
      peers: [peer("fast", vi.fn(async () => fast)), peer("slow", vi.fn(async () => await slow.promise))], onProgress });
    await vi.waitFor(() => expect(onProgress).toHaveBeenCalled());
    expect(onProgress.mock.calls[0][0].results).toEqual([
      expect.objectContaining({ threadId: "audit", federation: expect.objectContaining({ instanceLabel: "fast" }) }),
    ]);
    expect(onProgress.mock.calls[0][0].remoteInstances).toEqual([
      { instanceId: "fast", instanceLabel: "fast", resultCount: 1 },
      { instanceId: "slow", instanceLabel: "slow", resultCount: 0, searching: true },
    ]);
    local.resolve(response());
    slow.resolve(response());
    expect((await search).remoteInstances?.every((instance) => !instance.searching)).toBe(true);
  });

  // Found by a scheduler sweep: notices were listed in arrival order.
  it.each([["local", "a", "b", "down"], ["down", "b", "a", "local"]])(
    "lists owner notices in one order when owners finish as %s, %s, %s, %s", async (...order) => {
      const gates = new Map(order.map((id) => [id, Promise.withResolvers<void>()]));
      const partial = async (id: string): Promise<ThreadSearchResponse> => {
        await gates.get(id)!.promise;
        if (id === "down") throw new Error("offline");
        return { ...response(), unavailableScopes: [{ scope: "provider_content", reason: "not_indexed", message: "partial" }] };
      };
      const onProgress = vi.fn();
      const search = searchFederatedContent({ request: { query: "DKIM" }, onProgress, local: async () => await partial("local"),
        peers: ["a", "b", "down"].map((id) => peer(id, vi.fn(async () => await partial(id)))) });
      for (const [index, id] of order.entries()) {
        gates.get(id)!.resolve();
        await vi.waitFor(() => expect(onProgress).toHaveBeenCalledTimes(index + 1));
      }
      expect((await search).unavailableScopes.map(({ message }) => message))
        .toEqual(["down: offline", "partial", "a: partial", "b: partial"]);
    });

  it("does not rescore a discarded result when another owner finishes", async () => {
    const pending = Promise.withResolvers<ThreadSearchResponse>();
    const publishedLocal = Promise.withResolvers<void>();
    const readDiscardedScore = vi.fn(() => 1);
    const row: ThreadSearchResponse["results"][number] = {
      backend: "codex", source: "codex", threadId: "best", identityKey: "best", title: "Best",
      linkedDirectories: [], score: 10, confidence: "high", matchReasons: [], snippets: [],
    };
    const discarded = {
      ...row, threadId: "discarded", identityKey: "discarded",
      get score() { return readDiscardedScore(); },
    };
    const search = searchFederatedContent({
      request: { query: "thread", limit: 1 },
      local: async () => response([row, discarded]),
      peers: [peer("slow", vi.fn(() => pending.promise))],
      onProgress: () => publishedLocal.resolve(),
    });
    await publishedLocal.promise;
    readDiscardedScore.mockClear();
    pending.resolve(response([{ ...row, threadId: "remote", score: 20 }]));

    expect((await search).results.map(({ threadId }) => threadId)).toEqual(["remote"]);
    expect(readDiscardedScore).not.toHaveBeenCalled();
  });

  it("forwards the complete search request and preserves remote truncation and content errors", async () => {
    const request: ThreadSearchRequest = { query: "DKIM @example", contentMode: "required", limit: 1,
      filters: { backend: "acp:grok", includeArchived: true, models: ["grok"], projectKeys: ["example"],
        directoryPaths: ["/example"], dateRange: { from: 1, to: 100 } } };
    const search = vi.fn(async () => ({ ...response(), truncated: true,
      unavailableScopes: [{ scope: "provider_content" as const, reason: "error" as const, message: "Missing replay" }] }));
    const result = await searchFederatedContent({ request, local: async () => response(), peers: [peer("remote", search)] });
    expect(search).toHaveBeenCalledWith({ searchId: expect.any(String), request },
      expect.objectContaining({ deadlineAt: expect.any(Number) }));
    expect(result.truncated).toBe(true);
    expect(result.unavailableScopes).toContainEqual(expect.objectContaining({ message: "remote: Missing replay" }));
  });

  it.each(["method_not_found", WireErrorCode.ERR_PROFILE_UNSUPPORTED, WireErrorCode.ERR_UNSUPPORTED_VERSION])(
    "reports an old peer (%s) and a local failure while retaining healthy peer results", async code => {
      const old = peer("old", vi.fn(async () => { throw Object.assign(new Error("Unknown method"), { code }); }));
      const result = await searchFederatedContent({ request: { query: "DKIM" },
        local: async () => { throw new Error("Local unavailable"); }, peers: [old, peer("healthy")] });
      expect(result.remoteInstances).toEqual([
        expect.objectContaining({ instanceId: "old", failed: true, error: expect.stringContaining("Update PwrAgent") }),
        expect.objectContaining({ instanceId: "healthy", resultCount: 0 }),
      ]);
      expect(result.unavailableScopes).toHaveLength(2);
    });

  it.each([
    [WireErrorCode.ERR_DEADLINE_EXCEEDED, "did not finish in time"],
    [WireErrorCode.ERR_CANCELLED, "did not finish in time"],
    [WireErrorCode.ERR_SCOPE_DENIED, "does not allow searching"],
    [WireErrorCode.ERR_PEER_OFFLINE, "disconnected"],
    [WireErrorCode.ERR_PEER_DISCONNECTED, "disconnected"],
  ])("explains wire error %s without its number", async (code, text) => {
    const failing = peer("remote", vi.fn(async () => { throw Object.assign(new Error(`PWF3 request failed (${code})`), { code }); }));
    const result = await searchFederatedContent({ request: { query: "DKIM" }, local: async () => response(), peers: [failing] });
    expect(result.remoteInstances).toEqual([expect.objectContaining({ failed: true, error: expect.stringContaining(text) })]);
  });

  it("cancels owner work and stops publishing when the viewer cancels", async () => {
    const controller = new AbortController();
    const remote = peer("remote");
    remote.backend.searchThreadContent = async (_request, options) => await new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
    });
    const onProgress = vi.fn();
    const search = searchFederatedContent({ request: { query: "DKIM" }, signal: controller.signal,
      local: async () => response(), peers: [remote], onProgress });
    controller.abort(new Error("Stopped"));
    await expect(search).rejects.toThrow("Stopped");
    expect(remote.backend.cancelThreadContentSearch).toHaveBeenCalledWith({ searchId: expect.any(String) });
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("records the existing metadata projection write cost of an owner search", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb("owner-content-search-");
    const db = StateDb.open(dbPath);
    try {
      const service = new ThreadSearchService(new ThreadSearchStore(db), async () => [
        { id: "audit", source: "acp:grok", title: "Audit example.com", titleSource: "explicit", linkedDirectories: [] },
      ], new ProviderTranscriptThreadSearchAdapter(async () => ({ backend: "acp:grok", threadId: "audit", fetchedAt: 1,
        replay: { messages: [], entries: [], pagination: { supportsPagination: false, hasPreviousPage: false } } })));
      const owner = new OwnerContentSearch(async (request, signal) => await service.search(request, signal));
      const { writes } = await measureSqliteWrites(async () => await owner.run(
        { searchId: "budget", request: { query: "DKIM" } }, { requesterInstanceId: "viewer" }));
      expect(writes.commits).toBeGreaterThan(0);
      expect(writes.walBytes).toBeGreaterThan(0);
      expectSqliteWriteBudget({ scenario: "owner-content-search", writes,
        note: "First owner query with one known thread: one batched metadata commit including the FTS rowid key (~45 KB); 20 equivalent cold batches/day project ~0.907 MB/day per owner, unchanged repeats and idle add 0 MB/day. No transcript index." });
      const repeated = await measureSqliteWrites(async () => {
        for (let index = 0; index < 20; index += 1) {
          await owner.run({ searchId: `repeat-${index}`, request: { query: "DKIM" } }, { requesterInstanceId: "viewer" });
        }
      });
      expectSqliteWriteBudget({ scenario: "owner-content-search-unchanged", writes: repeated.writes,
        note: "20 repeated owner searches with unchanged metadata: zero commits and 0 MB/day at 20 searches/day; transcript reads add no search persistence." });
    } finally {
      db.close();
      removeTempStateDbDir(tempDir);
    }
  });
});
