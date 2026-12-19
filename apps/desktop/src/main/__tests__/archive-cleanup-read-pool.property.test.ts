import { expect, it, vi } from "vitest";
import fc from "fast-check";
import { ArchiveCleanupReadPool } from "../app-server/archive-cleanup-read-pool";

const candidates = new Set(["restored", "newly-archived"]);

it("shares a stale read's replacement without publishing stale archive evidence", async () => {
  const pool = new ArchiveCleanupReadPool(100);
  const gate = Promise.withResolvers<{ threadIds: Set<string> }>();
  const load = vi.fn().mockReturnValueOnce(gate.promise)
    .mockResolvedValue({ threadIds: new Set(["newly-archived"]) });
  const first = pool.read("codex", candidates, load);
  await Promise.resolve();
  pool.invalidate("codex");
  const second = pool.read("codex", candidates, load);
  expect(load).toHaveBeenCalledTimes(1);
  gate.resolve({ threadIds: new Set(["restored"]) });
  const [a, b] = await Promise.all([first, second]);
  expect(a).toBe(b);
  expect(a.threadIds).toEqual(new Set(["newly-archived"]));
  expect(load).toHaveBeenCalledTimes(2);
});

it.each(["owner", "provider"] as const)("bounds cleanup retries while the %s keeps superseding observations", async (source) => {
  const pool = new ArchiveCleanupReadPool(100);
  const load = vi.fn(async () => {
    if (source === "provider") return undefined;
    pool.invalidate("codex");
    return { threadIds: new Set<string>() };
  });
  await expect(pool.read("codex", candidates, load)).rejects.toThrow("three cleanup reads");
  expect(load).toHaveBeenCalledTimes(3);
  load.mockResolvedValue({ threadIds: new Set(["stable"]) });
  expect((await pool.read("codex", candidates, load)).threadIds.has("stable")).toBe(true);
  expect(load).toHaveBeenCalledTimes(4);
});

it("expires evidence, isolates providers, and does not cache failures", async () => {
  let now = 0;
  const pool = new ArchiveCleanupReadPool(100, () => now);
  const load = vi.fn(async () => ({ threadIds: new Set<string>() }));
  await pool.read("codex", candidates, load);
  now = 99;
  await pool.read("codex", candidates, load);
  expect(load).toHaveBeenCalledTimes(1);
  await pool.read("acp:fixture", candidates, load);
  expect(load).toHaveBeenCalledTimes(2);
  now = 100;
  load.mockRejectedValueOnce(new Error("provider unavailable"));
  await expect(pool.read("codex", candidates, load)).rejects.toThrow("provider unavailable");
  await pool.read("codex", candidates, load);
  expect(load).toHaveBeenCalledTimes(4);
});

it("shares a scoped read only with callers covered by its candidate IDs", async () => {
  const pool = new ArchiveCleanupReadPool(100);
  const gate = Promise.withResolvers<void>();
  const load = vi.fn(async (coveredThreadIds: ReadonlySet<string>) => {
    await gate.promise;
    return { coveredThreadIds, threadIds: coveredThreadIds };
  });
  const first = pool.read("codex", new Set(["a", "b"]), load);
  const subset = pool.read("codex", new Set(["b"]), load);
  const disjoint = pool.read("codex", new Set(["c"]), load);
  gate.resolve();
  expect(await first).toBe(await subset);
  expect((await disjoint).threadIds).toEqual(new Set(["c"]));
  expect(load.mock.calls).toEqual([[new Set(["a", "b"])], [new Set(["c"])]]);
});

async function checkOverlappingReads(count: number, firstReadFails: boolean) {
  const pool = new ArchiveCleanupReadPool(100);
  const release = Promise.withResolvers<void>();
  const candidates = Array.from({ length: count }, (_, index) =>
    new Set(Array.from({ length: index + 1 }, (_, id) => String(id))),
  );
  const providerArchived = new Set([...candidates.at(-1)!].filter(id => Number(id) % 2 === 1));
  const requests: ReadonlySet<string>[] = [];
  const failure = new Error("First scope unavailable");
  const reads = candidates.map(ids => pool.read("codex", ids, async (coveredThreadIds) => {
    requests.push(coveredThreadIds);
    await release.promise;
    if (firstReadFails && coveredThreadIds === candidates[0]) throw failure;
    return {
      coveredThreadIds,
      threadIds: new Set([...coveredThreadIds].filter(id => providerArchived.has(id))),
    };
  }));
  release.resolve();
  // Every caller introduces an ID the previous read did not cover. Each
  // scope gets its own provider answer even when an earlier request fails.
  expect(await Promise.allSettled(reads.map(async read => (await read).threadIds))).toEqual(candidates.map((ids, index) =>
    firstReadFails && index === 0
      ? { status: "rejected", reason: failure }
      : { status: "fulfilled", value: new Set([...ids].filter(id => providerArchived.has(id))) },
  ));
  expect(requests).toEqual(candidates);
}

it("gives the fourth overlapping caller an observation covering its new ID", async () => {
  await checkOverlappingReads(4, false);
});

it("lets an uncovered caller recover from an unrelated scope failure", async () => {
  await checkOverlappingReads(2, true);
});

it("only shares compatible results between overlapping cleanup callers", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 12 }), fc.boolean(), checkOverlappingReads), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});
