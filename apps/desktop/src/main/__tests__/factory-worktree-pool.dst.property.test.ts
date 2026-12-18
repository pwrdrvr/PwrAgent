import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { SqliteFactoryWorktreePoolStore } from "@pwragent/sqlite-storage/factory-worktree-pool-store";
import { StateDb } from "../state/state-db";
import { drainSchedulerUntil } from "./helpers/dst-kit";

it("admits at most the capacity in concurrent Factory dispatches through independent SQLite connections", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-pool-dst-"));
  const database = path.join(dir, "state.db");
  const first = StateDb.open(database);
  const second = StateDb.open(database);
  try {
    const stores = [new SqliteFactoryWorktreePoolStore(first), new SqliteFactoryWorktreePoolStore(second)];
    let scenario = 0;
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 4 }), async (scheduler, capacity) => {
      const projectKey = `directory:/factory-${++scenario}`;
      const pending = Promise.all(Array.from({ length: capacity + 2 }, async (_, index) => {
        await scheduler.schedule(Promise.resolve(), `dispatch ${index}`);
        return stores[index % stores.length]!.claim({
          projectKey, capacity, path: `/managed/${projectKey}/${index}`, issueId: String(index), branch: `factory/i-${index}`,
        });
      }));
      let done = false;
      void pending.then(() => { done = true; }, () => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const claims = (await pending).filter((claim) => claim !== undefined);
      expect(claims).toHaveLength(capacity);
      expect(new Set(claims.map((claim) => claim.path)).size).toBe(capacity);
      expect(stores[1]!.list(projectKey)).toHaveLength(capacity);
    }), { numRuns: 5 });
  } finally {
    second.close();
    first.close();
    await rm(dir, { recursive: true, force: true });
  }
});
