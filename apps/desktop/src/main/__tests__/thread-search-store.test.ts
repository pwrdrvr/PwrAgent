import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { StateDb } from "../state/state-db";
import { buildThreadSearchFtsQuery } from "@pwragent/sqlite-storage/thread-search-fts-query";
import { ThreadSearchStore } from "../storage/thread-search-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

let stateDb: StateDb;
let store: ThreadSearchStore;

beforeEach(() => {
  stateDb = openInMemoryStateDb();
  store = new ThreadSearchStore(stateDb);
});

afterEach(() => {
  stateDb.close();
});

describe("ThreadSearchStore", () => {
  it("refreshes changed archived metadata even when its provider timestamp is unchanged", () => {
    const original = threadSummary({ id: "same-time", title: "Original title", updatedAt: 100 });
    store.upsertThreads([original]);
    store.upsertThreads([{ ...original, title: "Updated title", archivedAt: 200, model: "fixture-model" }]);
    expect(store.search({ query: "Original", includeArchived: true, limit: 10 })).toEqual([]);
    expect(store.search({ query: "Updated", includeArchived: true, limit: 10 })).toMatchObject([
      { threadId: "same-time", archivedAt: 200, model: "fixture-model" },
    ]);
  });

  it("keeps successive projection updates for the same thread in slice order", () => {
    const original = threadSummary({ id: "same-thread", title: "Original" });
    store.upsertThread(original);
    store.upsertThreads([{ ...original, title: "Intermediate" }, { ...original, title: "Final" }]);
    expect(store.search({ query: '"Intermediate"', limit: 10 })).toEqual([]);
    expect(store.search({ query: '"Final"', limit: 10 })).toMatchObject([{ threadId: original.id, title: "Final" }]);
  });

  it("rolls back the entire projection refresh if one changed document cannot be indexed", () => {
    const original = threadSummary({ id: "existing", title: "Original title" });
    store.upsertThread(original);
    expect(() => store.upsertThreads([
      { ...original, title: "Changed title" },
      threadSummary({ id: "invalid", title: null as never }),
    ])).toThrow();
    expect(store.search({ query: "Original", limit: 10 })).toMatchObject([{ threadId: "existing" }]);
    expect(store.search({ query: "Changed", limit: 10 })).toEqual([]);
  });

  it("creates metadata and FTS tables without transcript columns", () => {
    const tables = stateDb.raw
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE name IN ('thread_search_documents', 'thread_search_fts')
          ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((table) => table.name)).toEqual([
      "thread_search_documents",
      "thread_search_fts",
    ]);

    const columns = stateDb.raw
      .prepare("PRAGMA table_info(thread_search_documents)")
      .all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).not.toContain("transcript");
    expect(columns.map((column) => column.name)).not.toContain("messages");
  });

  it("upserts and searches compact thread projections", () => {
    store.upsertThread(threadSummary({ id: "thread-1", title: "Branch drift screenshots" }));
    store.upsertThread(
      threadSummary({
        id: "thread-2",
        title: "Release notes",
        summary: "Prepared release copy",
      }),
    );

    const results = store.search({ query: "branch drift", limit: 10 });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      backend: "codex",
      threadId: "thread-1",
      title: "Branch drift screenshots",
      projectKey: "PwrAgent",
    });
    expect(results[0]?.snippets[0]?.scope).toBe("projection");
  });

  it("searches by thread id", () => {
    store.upsertThread(
      threadSummary({
        id: "7f2f4bd1-8e7b-4d3b-92e5-0e9ef15c9c84",
        title: "Release notes",
        summary: "Prepared release copy",
      }),
    );

    expect(
      store
        .search({ query: "7f2f4bd1-8e7b-4d3b-92e5", limit: 10 })
        .map((result) => result.threadId),
    ).toEqual(["7f2f4bd1-8e7b-4d3b-92e5-0e9ef15c9c84"]);
  });

  it("refreshes changed metadata after skipping an unchanged projection", () => {
    const original = threadSummary({ id: "audit", title: "Original mail setup", model: "old-model" });
    store.upsertThread(original);
    store.upsertThread(original);
    store.upsertThread({ ...original, title: "Updated mail audit", model: "new-model", summary: "DKIM settings" });
    expect(store.search({ query: "Original", limit: 10 })).toEqual([]);
    expect(store.search({ query: "DKIM", limit: 10 })).toEqual([
      expect.objectContaining({ title: "Updated mail audit", model: "new-model", summary: "DKIM settings" }),
    ]);
  });

  it("searches by prefixed ACP thread ids and their embedded UUIDs", () => {
    store.upsertThread(
      threadSummary({
        id: "session_e31f5e66-7410-4235-aa19-3bbb63ee8c3d",
        title: "Kimi session",
      }),
    );

    expect(
      store
        .search({ query: "session_e31f5e66", limit: 10 })
        .map((result) => result.threadId),
    ).toEqual(["session_e31f5e66-7410-4235-aa19-3bbb63ee8c3d"]);
    expect(
      store
        .search({ query: "e31f5e66", limit: 10 })
        .map((result) => result.threadId),
    ).toEqual(["session_e31f5e66-7410-4235-aa19-3bbb63ee8c3d"]);
  });

  it("keeps ACP search identities raw in results and encoded in shared storage", () => {
    store.upsertThread(threadSummary({
      id: "session-1",
      source: "acp:gemini",
      title: "Gemini session",
    }));

    expect(
      store.search({ query: "Gemini", limit: 10 })[0]?.identityKey,
    ).toBe("acp:gemini:session-1");
    expect(
      stateDb.raw.prepare(
        "SELECT identity_key FROM thread_search_documents",
      ).pluck().all(),
    ).toEqual(["acp%3Agemini:session-1"]);

    store.pruneMissingThreads({
      includeArchived: false,
      retainedIdentityKeys: ["acp:gemini:session-1"],
    });
    expect(store.search({ query: "Gemini", limit: 10 })).toHaveLength(1);
  });

  it("falls back to recent projection rows for filter-only searches", () => {
    store.upsertThread(
      threadSummary({ id: "old", title: "Old", updatedAt: 1_000 }),
    );
    store.upsertThread(
      threadSummary({ id: "new", title: "New", updatedAt: 2_000 }),
    );

    expect(store.search({ limit: 10 }).map((result) => result.threadId)).toEqual([
      "new",
      "old",
    ]);
  });

  it("applies structured filters before limiting projection results", () => {
    store.upsertThread(
      threadSummary({
        id: "pwragent",
        projectKey: "PwrAgent",
        title: "Branch drift in PwrAgent",
        updatedAt: 3_000,
      }),
    );
    store.upsertThread(
      threadSummary({
        id: "docs",
        projectKey: "Docs",
        title: "Branch drift in docs",
        updatedAt: 1_000,
      }),
    );

    const results = store.search({
      filters: { projectKeys: ["Docs"] },
      limit: 1,
      query: "branch drift",
    });

    expect(results.map((result) => result.threadId)).toEqual(["docs"]);
  });

  it("excludes archived rows by default", () => {
    store.upsertThread(
      threadSummary({ id: "active", title: "Active", archivedAt: undefined }),
    );
    store.upsertThread(
      threadSummary({ id: "archived", title: "Archived", archivedAt: 2_000 }),
    );

    expect(store.search({ limit: 10 }).map((result) => result.threadId)).toEqual([
      "active",
    ]);
    expect(
      store
        .search({ includeArchived: true, limit: 10 })
        .map((result) => result.threadId),
    ).toEqual(["active", "archived"]);
  });

  it("deletes document and FTS rows together", () => {
    store.upsertThread(threadSummary({ id: "thread-1", title: "Branch drift" }));
    store.deleteThread({ backend: "codex", threadId: "thread-1" });

    expect(store.search({ query: "branch", limit: 10 })).toEqual([]);
  });

  it("prunes rows missing from a refreshed active thread list", () => {
    store.upsertThread(threadSummary({ id: "stale", title: "Stale branch drift" }));
    store.upsertThread(threadSummary({ id: "active", title: "Active branch drift" }));

    store.pruneMissingThreads({
      includeArchived: false,
      retainedIdentityKeys: ["codex:active"],
    });

    expect(
      store
        .search({ query: "branch drift", limit: 10 })
        .map((result) => result.threadId),
    ).toEqual(["active"]);
  });
});

describe("buildThreadSearchFtsQuery", () => {
  it("preserves quoted phrases and strips unsupported FTS syntax", () => {
    expect(buildThreadSearchFtsQuery('branch NEAR "drift"')).toBe(
      '"branch"* "NEAR"* "drift"',
    );
    expect(buildThreadSearchFtsQuery('branch "OR" "drift"')).toBe('"branch"* "OR" "drift"');
    expect(buildThreadSearchFtsQuery('"ad hoc" build')).toBe('"ad hoc" "build"*');
    expect(buildThreadSearchFtsQuery("!!!")).toBeNull();
  });
});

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
