import { expect, it, vi } from "vitest";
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

it("bounds non-cancellable cleanup reads during sustained archive mutations", async () => {
  const pool = new ArchiveCleanupReadPool(100);
  const load = vi.fn(async () => {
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
