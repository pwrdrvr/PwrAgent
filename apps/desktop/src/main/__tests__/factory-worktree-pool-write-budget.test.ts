import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { SqliteFactoryWorktreePoolStore } from "@pwragent/sqlite-storage/factory-worktree-pool-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

it("fences claims across database connections and spends no commits reading the pool", async () => {
  const previous = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-factory-pool-"));
  const database = path.join(dir, "state.db");
  const db = StateDb.open(database);
  const otherDb = StateDb.open(database);
  try {
    const store = new SqliteFactoryWorktreePoolStore(db);
    const other = new SqliteFactoryWorktreePoolStore(otherDb);
    const request = {
      projectKey: "directory:/factory",
      issueId: "one",
      branch: "factory/one",
      path: "/managed/slot",
      capacity: 1,
    };
    const { writes } = await measureSqliteWrites(() => {
      const claim = store.claim(request);
      expect(claim?.state).toBe("leased");
      expect(other.claim({ ...request, issueId: "two", path: "/managed/another" })).toBeUndefined();
      const registered = store.change(claim!, { state: "leased", checkoutIdentity: "registered" });
      const owned = store.change(registered!, { state: "leased", checkoutIdentity: "registered", threadId: "builder" });
      expect(other.readLeaseForThread("builder")).toEqual(owned);
      const resetting = store.change(owned!, { state: "resetting" });
      expect(other.change(claim!, { state: "dirty_quarantined" })).toBeUndefined();
      expect(other.change(resetting!, { state: "idle" })?.state).toBe("idle");
      expect(store.claim({ ...request, issueId: "two", branch: "factory/two", path: "/managed/another" })?.path)
        .toBe(request.path);
    });
    expectSqliteWriteBudget({ scenario: "factory-pool-claim-recycle", note: "Reserve, register, bind, reset, release and claim a warm slot.", writes });
    const { writes: idleWrites } = await measureSqliteWrites(() => {
      for (let index = 0; index < 10; index += 1) {
        expect(other.list(request.projectKey)).toHaveLength(1);
        expect(store.read(request.path)?.state).toBe("leased");
      }
    });
    expect(idleWrites.commits).toBe(0);
    expectSqliteWriteBudget({ scenario: "factory-pool-read-idle", note: "Ten indexed pool inspections and slot reads.", writes: idleWrites });
  } finally {
    otherDb.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
  }
});
