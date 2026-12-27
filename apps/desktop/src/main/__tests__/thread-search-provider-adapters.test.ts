import { describe, expect, it, vi } from "vitest";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadSearchResult } from "@pwragent/shared/contracts/thread-search";
import { ProviderTranscriptThreadSearchAdapter, registryTranscriptReader } from "../thread-search/thread-search-provider-adapters";

describe("ProviderTranscriptThreadSearchAdapter", () => {
  it("searches transcript messages through the injected provider reader", async () => {
    const adapter = new ProviderTranscriptThreadSearchAdapter(async () =>
      readThreadResponse("We discussed branch drift screenshots in this thread."),
    );

    const response = await adapter.searchContent({
      candidates: [candidate("thread-1")],
      limit: 5,
      query: "branch drift",
    });

    expect(response.results).toHaveLength(1);
    expect(response.results[0]).toMatchObject({
      threadId: "thread-1",
      matchReasons: [expect.objectContaining({ kind: "provider_content_match" })],
      snippets: [expect.objectContaining({ scope: "provider_content" })],
    });
  });

  // Found by a model hunt: these left no token, so no transcript was read.
  it.each(["C++", "c#", "猫", "x x"])("searches messages for %s as typed", async (query) => {
    const read = vi.fn(async ({ threadId }: { threadId: string }) =>
      readThreadResponse(threadId === "match" ? `Notes about ${query} today` : "Different subject"));
    const response = await new ProviderTranscriptThreadSearchAdapter(read).searchContent({
      candidates: [candidate("other"), candidate("match")], limit: 5, query,
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(response.results.map(({ threadId }) => threadId)).toEqual(["match"]);
  });

  it("captures the matched message's turn id for deep-linking", async () => {
    const adapter = new ProviderTranscriptThreadSearchAdapter(async () => {
      const response = readThreadResponse(
        "We discussed branch drift screenshots in this thread.",
      );
      // Plain messages carry no turn; the matching entry does, and the adapter
      // recovers it so the desktop can scroll to the turn's `data-turn-id`.
      response.replay.entries = [
        {
          type: "message",
          id: "message-1",
          role: "user",
          text: "We discussed branch drift screenshots in this thread.",
          turn: { id: "turn-7" },
        },
      ];
      return response;
    });

    const response = await adapter.searchContent({
      candidates: [candidate("thread-1")],
      limit: 5,
      query: "branch drift",
    });

    expect(response.results[0]?.snippets).toEqual([
      expect.objectContaining({ scope: "provider_content", turnId: "turn-7" }),
    ]);
  });

  // Thread reads carry the other thread's transcript as their result, so a
  // phrase from one thread would also match every thread that read it.
  it("does not match a read_thread result, only the call that made it", async () => {
    const adapter = new ProviderTranscriptThreadSearchAdapter(async () => {
      const response = readThreadResponse("Checking on the sample thread.");
      response.replay.entries = [{
        type: "activity",
        id: "activity-read",
        summary: "Used 1 tool",
        turn: { id: "turn-2" },
        details: [{
          id: "read",
          kind: "command",
          label: "read_thread",
          command: {
            displayCommand: "pwragent/read_thread\n{\n  \"threadId\": \"sample-thread\"\n}",
            rawCommand: "pwragent/read_thread",
            source: "tool",
            output: "{\"read\":{\"messages\":[{\"text\":\"We discussed branch drift screenshots.\"}]}}",
          },
        }],
      }];
      return response;
    });

    expect((await adapter.searchContent({ candidates: [candidate("thread-1")], limit: 5, query: "branch drift" })).results).toEqual([]);
    expect((await adapter.searchContent({ candidates: [candidate("thread-1")], limit: 5, query: "sample-thread" })).results)
      .toEqual([expect.objectContaining({ snippets: [expect.objectContaining({ turnId: "turn-2" })] })]);
  });

  it("reports provider read failures as unavailable scopes", async () => {
    const adapter = new ProviderTranscriptThreadSearchAdapter(async () => {
      throw new Error("provider offline");
    });

    const response = await adapter.searchContent({
      candidates: [candidate("thread-1")],
      limit: 5,
      query: "branch drift",
    });

    expect(response.results).toEqual([]);
    expect(response.readsByBackend).toEqual({ codex: 1 });
    expect(response.unavailableScopes).toEqual([
      expect.objectContaining({
        backend: "codex",
        reason: "error",
        scope: "provider_content",
      }),
    ]);
  });

  it("attributes only the reads started before reaching the match limit", async () => {
    const read = vi.fn(async () => readThreadResponse("branch drift"));
    const adapter = new ProviderTranscriptThreadSearchAdapter(registryTranscriptReader(read));
    const searchOrigin = { caller: "search_threads", callId: "fixture-call" } as const;

    const response = await adapter.searchContent({
      candidates: [candidate("first"), candidate("second")],
      limit: 1,
      query: "branch drift",
      searchOrigin,
    });

    expect(response.candidateCount).toBe(2);
    expect(response.readsByBackend).toEqual({ codex: 1 });
    expect(response.results.map(({ threadId }) => threadId)).toEqual(["first"]);
    expect(read).toHaveBeenCalledExactlyOnceWith({
      backend: "codex", threadId: "first", limit: 80, allowProviderWake: false, preserveAutomaticArchive: true, searchOrigin,
    });
  });

  it("cancels an in-flight search read without starting the next candidate", async () => {
    const controller = new AbortController();
    const { promise: started, resolve: start } = Promise.withResolvers<void>();
    const { promise: replay, resolve: finish } = Promise.withResolvers<AppServerReadThreadResponse>();
    const read = vi.fn(() => {
      start();
      return replay;
    });
    const adapter = new ProviderTranscriptThreadSearchAdapter(read);
    const search = adapter.searchContent({
      candidates: [candidate("first"), candidate("second")],
      limit: 2,
      query: "branch drift",
      signal: controller.signal,
    });
    await started;
    controller.abort();
    await expect(search).rejects.toMatchObject({ name: "AbortError" });
    finish(readThreadResponse("branch drift"));
    expect(read).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "first", limit: 80 });
  });
});

function candidate(threadId: string): ThreadSearchResult {
  return {
    backend: "codex",
    threadId,
    identityKey: `codex:${threadId}`,
    title: "Thread",
    linkedDirectories: [],
    source: "codex",
    score: 0,
    confidence: "low",
    matchReasons: [],
    snippets: [],
  };
}

function readThreadResponse(text: string): AppServerReadThreadResponse {
  return {
    backend: "codex",
    fetchedAt: 1_000,
    threadId: "thread-1",
    replay: {
      entries: [],
      messages: [
        {
          id: "message-1",
          role: "user",
          text,
        },
      ],
      pagination: {
        hasPreviousPage: false,
        supportsPagination: false,
      },
    },
  };
}
