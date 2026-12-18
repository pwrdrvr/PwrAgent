import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerReadThreadResponse,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import { StateDb } from "../state/state-db";
import { ProviderTranscriptThreadSearchAdapter } from "../thread-search/thread-search-provider-adapters";
import { ThreadSearchService } from "../thread-search/thread-search-service";
import { ThreadSearchStore } from "../storage/thread-search-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const { searchLogInfo } = vi.hoisted(() => ({ searchLogInfo: vi.fn() }));
vi.mock("../log", async (importOriginal) => {
  const log = await importOriginal<typeof import("../log")>();
  return {
    ...log,
    getMainLogger: (scope: string) => scope === "pwragent:thread-search"
      ? { ...log.getMainLogger(scope), info: searchLogInfo }
      : log.getMainLogger(scope),
  };
});

let stateDb: StateDb;

beforeEach(() => {
  stateDb = openInMemoryStateDb();
});

afterEach(() => {
  stateDb.close();
});

describe("ThreadSearchService", () => {
  it("keeps each quoted alternative intact in metadata and transcripts", async () => {
    const service = buildService([
      threadSummary({ id: "title", title: "ad hoc" }),
      threadSummary({ id: "transcript", title: "Other topic" }),
    ], "white oak");
    const query = '"ad hoc" OR "white oak"';
    expect((await service.search({ query, contentMode: "metadata" })).results.map(({ threadId }) => threadId))
      .toEqual(["title"]);
    const content = await service.search({ query, contentMode: "available" });
    expect(content.results.map(({ threadId }) => threadId).sort()).toEqual(["title", "transcript"]);
    expect(content.results.find(({ threadId }) => threadId === "transcript")?.snippets)
      .toContainEqual(expect.objectContaining({ scope: "provider_content", text: "white oak" }));
  });

  it("selects no transcript candidates for a project-only query", async () => {
    const store = new ThreadSearchStore(stateDb);
    const lookup = vi.spyOn(store, "search");
    const read = vi.fn(async () => readThreadResponse("No search terms"));
    const service = new ThreadSearchService(store, async () => [
      threadSummary({ projectKey: "/workspace/Orchard" }),
    ], new ProviderTranscriptThreadSearchAdapter(read));
    const result = await service.search({ query: "@orchard", contentMode: "available" });
    expect(result.results.map(({ threadId }) => threadId)).toEqual(["thread"]);
    expect(read).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("can find a prerequisite by its single-digit PR number without matching a longer number", async () => {
    const service = new ThreadSearchService(new ThreadSearchStore(stateDb), async () => [
      threadSummary({ id: "other", title: "More recent work", updatedAt: 2000 }),
      threadSummary({ id: "owner", title: "Prerequisite work", updatedAt: 1000 }),
    ], new ProviderTranscriptThreadSearchAdapter(async ({ threadId }) =>
      readThreadResponse(threadId === "owner" ? "Follow up on PR #9." : "Follow up on PR #90.")));
    const request = { query: "#9", limit: 1 } as const;
    expect((await service.search({ ...request, contentMode: "metadata" })).results).toEqual([]);
    const fallback = await service.search({ ...request, contentMode: "available" });
    expect(fallback.results.map(({ threadId }) => threadId)).toEqual(["owner"]);
  });

  it("keeps quoted phrases together in metadata search", async () => {
    const service = buildService([
      threadSummary({ id: "phrase", title: "An ad hoc task" }),
      threadSummary({ id: "quoted", title: 'An "ad hoc" task' }),
      threadSummary({ id: "separate", title: "An ad with hoc later" }),
    ]);
    const result = await service.search({ query: '"ad hoc"', contentMode: "metadata" });
    expect(result.results.map((thread) => thread.threadId).sort()).toEqual(["phrase", "quoted"]);
  });

  it("keeps quoted phrases together in transcript search", async () => {
    for (const text of ["An Ad Hoc task", 'An "ad hoc" task', "An ad with hoc later"]) {
      const service = buildService([threadSummary({ id: "phrase" })], text);
      const result = await service.search({ query: '"ad hoc"' });
      expect(result.results.map((thread) => thread.threadId))
        .toEqual(text.includes("with") ? [] : ["phrase"]);
    }
  });

  it("scopes project prefixes before limiting metadata and supports project-only queries", async () => {
    const service = buildService([
      threadSummary({ id: "other", projectKey: "/repos/Other", updatedAt: 3000 }),
      threadSummary({ id: "disk", projectKey: "/repos/DiskHound", updatedAt: 1000 }),
      threadSummary({ id: "snap", projectKey: "C:\\repos\\PwrSnap", updatedAt: 2000 }),
    ]);
    for (const query of ["branch @disk", "branch in:@disk", "@disk"]) {
      const response = await service.search({ query, limit: 1 });
      expect(response.results.map((result) => result.threadId)).toEqual(["disk"]);
      expect(response.query).toBe(query);
    }
    expect((await service.search({ query: "@missing" })).results).toEqual([]);
    expect((await service.search({ query: "@disk @pwrsnap" })).results.map((result) => result.threadId))
      .toEqual(["snap", "disk"]);
  });

  it("restricts transcript candidates before their cap and removes mentions from content text", async () => {
    const service = buildService([
      ...Array.from({ length: 55 }, (_, index) => threadSummary({
        id: `other-${index}`, projectKey: "/repos/Other", updatedAt: 5000 + index,
      })),
      threadSummary({ id: "disk", projectKey: "/repos/DiskHound", updatedAt: 1000 }),
    ], "vector models");
    const response = await service.search({ query: "vector models @disk", limit: 1 });
    expect(response.results.map((result) => result.threadId)).toEqual(["disk"]);
    expect(response.results[0].matchReasons).toContainEqual(
      expect.objectContaining({ kind: "provider_content_match" }),
    );
  });

  it("hydrates projections from thread summaries and searches them", async () => {
    const service = buildService([
      threadSummary({ id: "thread-1", title: "Branch drift dialog" }),
      threadSummary({
        id: "thread-2",
        title: "Release notes",
        summary: "Prepared beta release notes",
      }),
    ]);

    const response = await service.search({ query: "branch drift" });

    expect(response.results.map((result) => result.threadId)).toEqual(["thread-1"]);
    expect(response.searchedScopes).toEqual(["metadata", "projection"]);
    expect(response.unavailableScopes).toEqual([
      expect.objectContaining({ scope: "provider_content", reason: "unsupported" }),
    ]);
  });

  it("applies project filters after projection search", async () => {
    const service = buildService([
      threadSummary({ id: "pwragent", projectKey: "PwrAgent" }),
      threadSummary({ id: "docs", projectKey: "Docs" }),
    ]);

    const response = await service.search({
      filters: { projectKeys: ["Docs"] },
      query: "branch",
    });

    expect(response.results.map((result) => result.threadId)).toEqual(["docs"]);
  });

  it("does not drop filtered matches behind unfiltered limit results", async () => {
    const service = buildService([
      threadSummary({
        id: "pwragent",
        projectKey: "PwrAgent",
        title: "Branch drift in PwrAgent",
        updatedAt: 3_000,
      }),
      threadSummary({
        id: "docs",
        projectKey: "Docs",
        title: "Branch drift in docs",
        updatedAt: 1_000,
      }),
    ]);

    const response = await service.search({
      filters: { projectKeys: ["Docs"] },
      limit: 1,
      query: "branch drift",
    });

    expect(response.results.map((result) => result.threadId)).toEqual(["docs"]);
  });

  it("hides omitted projections without deleting a partial inventory", async () => {
    const store = new ThreadSearchStore(stateDb);
    store.upsertThread(threadSummary({ id: "stale", title: "Stale branch drift" }));
    const service = new ThreadSearchService(
      store,
      async () => [threadSummary({ id: "active", title: "Active branch drift" })],
    );

    const response = await service.search({ query: "branch drift" });

    expect(response.results.map((result) => result.threadId)).toEqual(["active"]);
    expect(
      store
        .search({ query: "branch drift", limit: 10 })
        .map((result) => result.threadId),
    ).toEqual(["stale", "active"]);
  });

  it("hydrates active and archived threads when archived results are included", async () => {
    const listThreads = vi.fn(
      async (request: { archived?: boolean }): Promise<AppServerThreadSummary[]> =>
        request.archived
          ? [
              threadSummary({
                id: "archived",
                archivedAt: 2_000,
                title: "Archived branch drift notes",
                updatedAt: 2_000,
              }),
            ]
          : [
              threadSummary({
                id: "active",
                title: "Active branch drift notes",
                updatedAt: 3_000,
              }),
            ],
    );
    const service = new ThreadSearchService(new ThreadSearchStore(stateDb), listThreads);

    const response = await service.search({
      filters: { includeArchived: true },
      query: "branch drift",
    });

    expect(response.results.map((result) => result.threadId)).toEqual([
      "active",
      "archived",
    ]);
    expect(listThreads).toHaveBeenCalledWith({
      archived: false,
      backend: undefined,
    });
    expect(listThreads).toHaveBeenCalledWith({
      archived: true,
      backend: undefined,
    });
  });

  it("reports semantic search as disabled when requested", async () => {
    const service = buildService([threadSummary({ id: "thread-1" })]);

    const response = await service.search({ semanticMode: "required" });

    expect(response.unavailableScopes).toContainEqual(
      expect.objectContaining({ scope: "semantic", reason: "disabled" }),
    );
  });

  it("uses provider transcripts for bounded recent candidates", async () => {
    const service = buildService(
      [
        threadSummary({
          id: "thread-1",
          title: "Release notes",
          summary: "Prepared beta release notes",
        }),
      ],
      "We talked about local vector models for thread search.",
    );

    const response = await service.search({ query: "vector models" });

    expect(response.results.map((result) => result.threadId)).toEqual(["thread-1"]);
    expect(response.results[0]?.matchReasons).toContainEqual(
      expect.objectContaining({ kind: "provider_content_match" }),
    );
    expect(response.unavailableScopes).not.toContainEqual(
      expect.objectContaining({ scope: "provider_content", reason: "unsupported" }),
    );
  });

  it("finds a title without reading transcripts and keeps transcript-only matches opt-in for metadata callers", async () => {
    const threads = [
      threadSummary({ id: "title", title: "Orchard willow", updatedAt: 1000 }),
      threadSummary({ id: "transcript", title: "Project notes", updatedAt: 2000 }),
    ];
    const read = vi.fn(async ({ threadId }: { threadId: string }) =>
      readThreadResponse(threadId === "transcript" ? "Orchard willow" : "Different topic"));
    const service = new ThreadSearchService(new ThreadSearchStore(stateDb), async () => threads,
      new ProviderTranscriptThreadSearchAdapter(read));

    const metadata = await service.search({ query: "orchard willow", contentMode: "metadata" },
      undefined, { caller: "search_threads", callId: "title-lookup" });
    expect(metadata.results.map(({ threadId }) => threadId)).toEqual(["title"]);
    expect(metadata.searchedScopes).toEqual(["metadata", "projection"]);
    expect(read).not.toHaveBeenCalled();
    expect(searchLogInfo).toHaveBeenLastCalledWith("local thread search completed", {
      callerReason: "search_threads", callId: "title-lookup", backend: "all", contentMode: "metadata",
      durationMs: expect.any(Number), contentMs: expect.any(Number),
      candidates: 0, transcriptReads: 0, readsByBackend: {}, providerErrors: 0, results: 1,
    });

    for (const contentMode of ["available", "required"] as const) {
      read.mockClear();
      const result = await service.search({ query: "orchard willow", contentMode },
        undefined, { caller: "search_threads", callId: "content-lookup" });
      // An exact title match ranks ahead of a transcript-only match on an unrelated title.
      expect(result.results.map(({ threadId }) => threadId)).toEqual(["title", "transcript"]);
      expect(read.mock.calls.map(([{ threadId }]) => threadId)).toEqual(["title", "transcript"]);
      expect(searchLogInfo).toHaveBeenLastCalledWith("local thread search completed", {
        callerReason: "search_threads", callId: "content-lookup", backend: "all", contentMode,
        durationMs: expect.any(Number), contentMs: expect.any(Number),
        candidates: 2, transcriptReads: 2, readsByBackend: { codex: 2 }, providerErrors: 0, results: 2,
      });
    }
  });
});

function buildService(
  threads: AppServerThreadSummary[],
  transcriptText?: string,
): ThreadSearchService {
  return new ThreadSearchService(
    new ThreadSearchStore(stateDb),
    async () => threads,
    transcriptText
      ? new ProviderTranscriptThreadSearchAdapter(async () =>
          readThreadResponse(transcriptText),
        )
      : undefined,
  );
}

function threadSummary(
  overrides: Partial<AppServerThreadSummary>,
): AppServerThreadSummary {
  return {
    id: "thread",
    title: "Thread",
    titleSource: "derived",
    summary: "Asked about branch drift dialog screenshots",
    projectKey: "PwrAgent",
    createdAt: 1_000,
    updatedAt: 1_000,
    linkedDirectories: [
      {
        id: "dir-1",
        label: "PwrAgent",
        path: "/repo/PwrAgent",
        kind: "local",
      },
    ],
    source: "codex",
    gitBranch: "feat/branch-drift",
    model: "gpt-5.5",
    ...overrides,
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
