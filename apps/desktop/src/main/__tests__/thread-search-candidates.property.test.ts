import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadSearchRequest, ThreadSearchResponse } from "@pwragent/shared/contracts/thread-search";
import { searchFederatedContent } from "../federation/federated-content-search-service";
import { ThreadSearchStore } from "../storage/thread-search-store";
import { ProviderTranscriptThreadSearchAdapter } from "../thread-search/thread-search-provider-adapters";
import { ThreadSearchService } from "../thread-search/thread-search-service";
import { openInMemoryStateDb } from "./sqlite-test-utils";

function thread(id: string, title: string, updatedAt: number): AppServerThreadSummary {
  return { id, title, updatedAt, source: "codex", titleSource: "explicit", linkedDirectories: [] };
}

it.each([0, 2])("keeps the recent transcript candidates after %i exact projection matches", async (exactCount) => {
  const db = openInMemoryStateDb();
  try {
    const exact = Array.from({ length: exactCount }, (_, index) => thread(`exact-${index}`, "Orchard willow", 30 - index));
    const weak = Array.from({ length: 25 }, (_, index) => thread(`weak-${index}`, "Orchard", 70 - index));
    const recent = Array.from({ length: 50 }, (_, index) => thread(`recent-${index}`, "Project notes", 150 - index));
    const expectedReads = [...exact, ...recent].slice(0, 50).map(({ id }) => id);
    const target = expectedReads.at(-1);
    const read = vi.fn(async ({ threadId }: { threadId: string }) => ({
      backend: "codex" as const, threadId, fetchedAt: 1,
      replay: {
        entries: [],
        messages: [{ id: "message", role: "user" as const, text: threadId === target ? "Orchard willow" : "Different subject" }],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }));
    const service = new ThreadSearchService(new ThreadSearchStore(db),
      async () => [...weak, ...exact, ...recent], new ProviderTranscriptThreadSearchAdapter(read));
    const result = await service.search({ query: "orchard willow", limit: 25 });
    expect(read.mock.calls.map(([{ threadId }]) => threadId)).toEqual(expectedReads);
    // Exact title matches rank ahead of transcript-only hits, and the transcript hit
    // still lands immediately after them (ahead of every weak partial projection).
    expect(result.results[exactCount]?.threadId).toBe(target);
    expect(result.results[exactCount]?.matchReasons).toContainEqual(
      expect.objectContaining({ kind: "provider_content_match" }),
    );
  } finally {
    db.close();
  }
});

it("keeps legacy exact hits ahead of relaxed hits in every mixed-owner page", async () => {
  const db = openInMemoryStateDb();
  try {
    const threads = [
      thread("partial", "Orchard", 90),
      ...Array.from({ length: 8 }, (_, index) => thread(`other-${index}`, "Project notes", index)),
    ];
    const service = new ThreadSearchService(new ThreadSearchStore(db), async () => threads);
    const legacyResult: ThreadSearchResponse["results"][number] = {
      backend: "codex", source: "codex", threadId: "legacy-exact", identityKey: "codex:legacy-exact",
      title: "Orchard willow", updatedAt: 1, linkedDirectories: [], score: 0.000002,
      confidence: "medium", matchReasons: [{ kind: "summary_match" }], snippets: [],
    };
    for (const limit of [1, 2]) {
      const request = { query: "orchard willow", limit, contentMode: "metadata" as const };
      const local = await service.search(request);
      expect(local.results.map(({ threadId }) => threadId)).toEqual(["partial"]);
      const legacy = { ...local, results: [legacyResult] };
      const onProgress = vi.fn<(response: ThreadSearchResponse) => void>();
      const result = await searchFederatedContent({
        request, local: async () => local, onProgress,
        peers: [{
          instanceId: "old", label: "Old owner",
          backend: { searchThreadContent: async () => legacy, cancelThreadContentSearch: async () => {} },
        }],
      });
      const expected = ["legacy-exact", "partial"].slice(0, limit);
      expect(result.results.map(({ threadId }) => threadId)).toEqual(expected);
      expect(onProgress.mock.lastCall?.[0].results.map(({ threadId }) => threadId)).toEqual(expected);
    }
  } finally {
    db.close();
  }
});

const CANDIDATE_WINDOW = 50;
const partialCoverage = expect.objectContaining({ scope: "provider_content", reason: "not_indexed" });

type InventoryThread = {
  hit: boolean; titled: boolean; alpha: boolean; archived: boolean;
  /** An older page the search does not read, with or without the needle on it. */
  olderPage?: "match" | "miss";
};

/** Newest first. Only `hit` threads hold the needle on the page a search reads. */
async function searchInventory(inventory: readonly InventoryThread[], request: ThreadSearchRequest) {
  const db = openInMemoryStateDb();
  try {
    const threads = inventory.map((entry, index): AppServerThreadSummary => ({
      ...thread(`t${index}`, entry.titled ? "Needle notes" : "Project notes", 10_000 - index),
      projectKey: entry.alpha ? "alpha" : "beta",
      ...(entry.archived ? { archivedAt: 1 } : {}),
    }));
    const read = vi.fn(async ({ threadId }: { threadId: string }) => ({
      backend: "codex" as const, threadId, fetchedAt: 1,
      replay: {
        entries: [],
        messages: [{ id: "message", role: "user" as const, text: inventory[Number(threadId.slice(1))]?.hit ? "found the needle" : "nothing here" }],
        pagination: inventory[Number(threadId.slice(1))]?.olderPage
          ? { supportsPagination: true, hasPreviousPage: true, previousCursor: "older" }
          : { supportsPagination: false, hasPreviousPage: false },
      },
    }));
    const service = new ThreadSearchService(new ThreadSearchStore(db),
      async ({ archived }) => threads.filter((summary) => Boolean(summary.archivedAt) === Boolean(archived)),
      new ProviderTranscriptThreadSearchAdapter(read));
    const response = await service.search(request);
    return { response, reads: read.mock.calls.length, readIds: read.mock.calls.map(([{ threadId }]) => threadId) };
  } finally {
    db.close();
  }
}

it.each([
  // PWR-922 measurements: both answered `truncated: false` and disclosed nothing.
  { name: "400 threads without a match", count: 400, every: 0, results: 0 },
  { name: "200 threads with a match in 1 of 25", count: 200, every: 25, results: 2 },
])("discloses the transcripts it did not search in $name", async ({ count, every, results }) => {
  const inventory = Array.from({ length: count }, (_, index) => ({
    hit: every > 0 && index % every === 0, titled: false, alpha: true, archived: false,
  }));
  const { response, reads } = await searchInventory(inventory, { query: "needle" });
  expect(response.results).toHaveLength(results);
  expect(reads).toBe(CANDIDATE_WINDOW);
  expect(response.unavailableScopes).toEqual([partialCoverage]);
  // The limit cut nothing, so a larger limit cannot reach the missing threads.
  expect(response.truncated).toBe(false);
});

it.each([
  { count: CANDIDATE_WINDOW, scopes: [] },
  { count: CANDIDATE_WINDOW + 1, scopes: [partialCoverage] },
])("reports $count eligible threads as fully covered only up to the window", async ({ count, scopes }) => {
  // Only the oldest thread matches: the window reaches it at 50 and misses it at 51.
  const inventory = Array.from({ length: count }, (_, index) => ({
    hit: index === count - 1, titled: false, alpha: true, archived: false,
  }));
  const { response } = await searchInventory(inventory, { query: "needle" });
  expect(response.results).toHaveLength(scopes.length ? 0 : 1);
  expect(response.unavailableScopes).toEqual(scopes);
});

const quietThread: InventoryThread = { hit: false, titled: false, alpha: true, archived: false };

it.each([
  { name: "a match only on the older page", long: { olderPage: "match" }, results: 0, disclosed: true },
  { name: "no match on either page", long: { olderPage: "miss" }, results: 0, disclosed: true },
  // The thread is already listed, so its unread history hides nothing.
  { name: "a match on the newest page", long: { olderPage: "miss", hit: true }, results: 1, disclosed: false },
  { name: "a title match", long: { olderPage: "miss", titled: true }, results: 1, disclosed: false },
] as const)("reports unread history of a long thread with $name", async ({ long, results, disclosed }) => {
  const { response, reads } = await searchInventory([quietThread, { ...quietThread, ...long }], { query: "needle" });
  expect(reads).toBe(2);
  expect(response.results).toHaveLength(results);
  expect(response.unavailableScopes).toEqual(disclosed
    ? [expect.objectContaining({
        scope: "provider_content", reason: "not_indexed", message: expect.stringMatching(/recent messages in long threads/),
      })]
    : []);
});

// Found by a model hunt: a skipped thread that its title already lists hides nothing.
it.each([
  { name: "every skipped thread is listed by title", untitled: 0, scopes: [] },
  { name: "one skipped thread is unlisted", untitled: 1, scopes: [partialCoverage] },
])("checks skipped threads against the results when $name", async ({ untitled, scopes }) => {
  const inventory = Array.from({ length: 80 }, (_, index) => ({ ...quietThread, titled: index < 80 - untitled }));
  const { response, reads } = await searchInventory(inventory, { query: "needle", limit: 100 });
  expect(reads).toBe(CANDIDATE_WINDOW);
  expect(response.results).toHaveLength(80 - untitled);
  expect(response.unavailableScopes).toEqual(scopes);
});

it("combines omitted threads and unread history into one entry", async () => {
  const inventory = Array.from({ length: 60 }, (_, index): InventoryThread =>
    index % 10 ? quietThread : { ...quietThread, olderPage: "match" });
  const { response, reads } = await searchInventory(inventory, { query: "needle" });
  expect(reads).toBe(CANDIDATE_WINDOW);
  expect(response.unavailableScopes).toEqual([expect.objectContaining({
    scope: "provider_content", reason: "not_indexed", message: expect.stringMatching(/50 threads.*long threads/),
  })]);
});

it("discloses partial transcript coverage exactly when a match could have gone unread", async () => {
  await fc.assert(fc.asyncProperty(
    fc.record({
      longThreads: fc.boolean(),
      threads: fc.array(fc.record({
        hit: fc.boolean(), titled: fc.boolean(), alpha: fc.boolean(), archived: fc.boolean(),
        olderPage: fc.oneof(
          { weight: 10, arbitrary: fc.constant(undefined) },
          { weight: 1, arbitrary: fc.constantFrom("match" as const, "miss" as const) },
        ),
      }), { minLength: 20, maxLength: 130, size: "max" }),
    }).map(({ longThreads, threads }) =>
      threads.map((entry) => longThreads ? entry : { ...entry, olderPage: undefined })),
    fc.constantFrom("none", "projectKeys", "mention", "dateRange"),
    fc.boolean(),
    fc.constantFrom(5, 20, 100),
    async (inventory, filter, includeArchived, limit) => {
      const from = 10_000 - 55;
      const eligible = inventory.filter((entry, index) =>
        (includeArchived || !entry.archived)
        && (filter === "none" || (filter === "dateRange" ? 10_000 - index >= from : entry.alpha)));
      const { response, reads, readIds } = await searchInventory(inventory, {
        query: filter === "mention" ? "@alpha needle" : "needle",
        limit,
        filters: {
          includeArchived,
          ...(filter === "projectKeys" ? { projectKeys: ["alpha"] } : {}),
          ...(filter === "dateRange" ? { dateRange: { from } } : {}),
        },
      });
      expect(reads).toBeLessThanOrEqual(CANDIDATE_WINDOW);
      // A truncated search may stop reading early, so its unread threads vary.
      if (response.truncated) return;
      const listed = new Set(response.results.map(({ threadId }) => threadId));
      const unread = eligible.some((entry) => {
        const id = `t${inventory.indexOf(entry)}`;
        return !listed.has(id) && (!readIds.includes(id) || entry.olderPage);
      });
      expect(response.unavailableScopes).toEqual(unread ? [partialCoverage] : []);
      // The rule an operator relies on: an undisclosed answer is complete.
      if (!unread) {
        expect(response.results).toHaveLength(
          eligible.filter((entry) => entry.hit || entry.titled || entry.olderPage === "match").length);
      }
    },
  ), { numRuns: 5 });
});

it.each([
  ["metadata mode", { query: "needle", contentMode: "metadata" }],
  ["a query without text", { query: "@alpha" }],
] as const)("reports no partial transcript coverage for %s, which reads none", async (_name, request) => {
  const inventory = Array.from({ length: 60 }, () => ({ hit: true, titled: false, alpha: true, archived: false }));
  const { response, reads } = await searchInventory(inventory, request);
  expect(reads).toBe(0);
  expect(response.unavailableScopes).toEqual([]);
});
