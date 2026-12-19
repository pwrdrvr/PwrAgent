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
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const load = vi.fn(async (coveredThreadIds: ReadonlySet<string>) => {
    started.resolve();
    await gate.promise;
    return { coveredThreadIds, threadIds: coveredThreadIds };
  });
  const first = pool.read("codex", new Set(["a", "b"]), load);
  await started.promise;
  const subset = pool.read("codex", new Set(["b"]), load);
  const disjoint = pool.read("codex", new Set(["c"]), load);
  gate.resolve();
  expect(await first).toBe(await subset);
  expect((await disjoint).threadIds).toEqual(new Set(["c"]));
  expect(load.mock.calls).toEqual([[new Set(["a", "b"])], [new Set(["c"])]]);
});

async function checkOverlappingReads(count: number, firstReadFails: boolean) {
  const pool = new ArchiveCleanupReadPool(100);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const candidates = Array.from({ length: count }, (_, index) =>
    new Set(Array.from({ length: index + 1 }, (_, id) => String(id))),
  );
  const providerArchived = new Set([...candidates.at(-1)!].filter(id => Number(id) % 2 === 1));
  const requests: ReadonlySet<string>[] = [];
  const failure = new Error("First scope unavailable");
  const read = (ids: ReadonlySet<string>) => pool.read("codex", ids, async (coveredThreadIds) => {
    requests.push(coveredThreadIds);
    started.resolve();
    await release.promise;
    if (firstReadFails && coveredThreadIds.size === 1) throw failure;
    return {
      coveredThreadIds,
      threadIds: new Set([...coveredThreadIds].filter(id => providerArchived.has(id))),
    };
  }).then(evidence => new Set([...ids].filter(id => evidence.threadIds.has(id))));
  const first = read(candidates[0]!);
  await started.promise;
  const result = Promise.allSettled([first, ...candidates.slice(1).map(read)]);
  release.resolve();
  // Every caller introduces an ID the running read did not cover. A follow-up
  // can serve all of them while the first scope keeps its own outcome.
  expect(await result).toEqual(candidates.map((ids, index) =>
    firstReadFails && index === 0
      ? { status: "rejected", reason: failure }
      : { status: "fulfilled", value: new Set([...ids].filter(id => providerArchived.has(id))) },
  ));
  expect(requests).toEqual([candidates[0], candidates.at(-1)]);
}

it("gives the fourth overlapping caller an observation covering its new ID", async () => {
  await checkOverlappingReads(4, false);
});

it("lets an uncovered caller recover from an unrelated scope failure", async () => {
  await checkOverlappingReads(2, true);
});

it("only shares compatible results between overlapping cleanup callers", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 50 }), fc.boolean(), checkOverlappingReads), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});

async function overlappingBurst(count: number, invalidated: boolean) {
  const pool = new ArchiveCleanupReadPool(100);
  const firstStarted = Promise.withResolvers<void>();
  const firstReply = Promise.withResolvers<void>();
  const requests: number[] = [];
  let epoch = 0;
  const load = async (coveredThreadIds: ReadonlySet<string>) => {
    const startedAt = epoch;
    const threadIds = new Set([...coveredThreadIds].filter(id => startedAt === 0 || id !== "0"));
    requests.push(coveredThreadIds.size);
    if (requests.length === 1) {
      firstStarted.resolve();
      await firstReply.promise;
    }
    return { coveredThreadIds, threadIds, isCurrent: () => startedAt === epoch };
  };
  const scopes = Array.from({ length: count }, (_, index) =>
    new Set(Array.from({ length: index + 1 }, (_, id) => String(id))),
  );
  const first = pool.read("codex", scopes[0]!, load);
  await firstStarted.promise;
  const remaining = scopes.slice(1).map(ids => pool.read("codex", ids, load));
  if (invalidated) {
    epoch += 1;
    pool.invalidate("codex");
  }
  firstReply.resolve();

  const results = await Promise.all([first, ...remaining]);
  for (const [index, scope] of scopes.entries()) {
    const evidence = results[index]!;
    expect(pool.isCurrent("codex", evidence)).toBe(true);
    expect([...scope].filter(id => evidence.threadIds.has(id))).toEqual([...scope].filter(id => !invalidated || id !== "0"));
  }
  const warm = await pool.read("codex", scopes.at(-1)!, load);
  expect(warm).toBe(results.at(-1));
  expect({ requests: requests.length, rows: requests.reduce((total, rows) => total + rows, 0) })
    .toEqual({ requests: 2, rows: count + 1 });
}

it.each([8, 16, 32])("bounds provider work for a burst of %i overlapping scopes", async (count) => {
  await overlappingBurst(count, false);
});

it("batches the follow-up without exposing evidence overtaken by restore", async () => {
  await overlappingBurst(8, true);
});

it("leaves a candidate queued once the next scoped page is full", async () => {
  const pool = new ArchiveCleanupReadPool(100);
  const scopes = Array.from({ length: 51 }, (_, index) => new Set([String(index)]));
  const load = vi.fn(async (coveredThreadIds: ReadonlySet<string>) => ({ coveredThreadIds, threadIds: coveredThreadIds }));
  const evidence = await Promise.all(scopes.map(scope => pool.read("codex", scope, load)));
  expect(evidence.every((reply, index) => reply.threadIds.has(String(index)))).toBe(true);
  expect(load.mock.calls.map(([ids]) => ids.size)).toEqual([50, 1]);
});

it.each([8, 16, 32, 51])("charges a failed physical batch once for %i overlapping scopes", async (count) => {
  const pool = new ArchiveCleanupReadPool(100);
  const failure = new Error("Provider unavailable");
  const load = vi.fn<(ids: ReadonlySet<string>) => Promise<never>>().mockRejectedValue(failure);
  const scopes = Array.from({ length: count }, (_, index) => new Set([String(index)]));
  const results = await Promise.allSettled(scopes.map(ids => pool.read("codex", ids, load)));

  expect(results).toEqual(scopes.map(() => ({ status: "rejected", reason: failure })));
  expect(load.mock.calls.map(([ids]) => ids.size)).toEqual(count <= 50 ? [count] : [50, count - 50]);
  const attempted = new Set(load.mock.calls.flatMap(([ids]) => [...ids]));
  expect(attempted).toEqual(new Set(scopes.flatMap(ids => [...ids])));
});
