import { expect, it, vi } from "vitest";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const projectKey = "directory:/workspace/orchard";
const call = { projectKey, threadRef: "t1", planDigest: "provider-a", claimId: "review", maxUsd: 0.7 };

it("shares a single launch budget across workers, restarts and duplicate deliveries", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("launch-cost-");
  let now = Date.UTC(2026, 11, 18, 23, 59);
  let authority = { spendUsd: 1, planDigest: call.planDigest };
  const open = () => {
    const db = StateDb.open(dbPath);
    const store = new SqliteFactoryLaunchSpendStore(db);
    return { db, store, ...factoryLaunchSpend(store, async () => authority, () => now) };
  };
  let first = open();
  const other = open();
  try {
    const concurrent = await Promise.allSettled([
      first.reserveSpend(call), other.reserveSpend({ ...call, threadRef: "t2", claimId: "repair" }),
    ]);
    expect(concurrent.map(r => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(other.remaining(projectKey, 1)).toBe(0.3);
    first.db.close();
    first = open();
    await expect(first.reserveSpend(call)).rejects.toThrow(/claimed/);
    const result = await measureSqliteWrites(async () => {
      const settle = await first.reserveSpend({ ...call, claimId: "risk", maxUsd: 0.3 });
      await settle(0.08);
      await settle(0.08);
      await expect(settle(0)).rejects.toThrow(/Conflicting/);
    });
    expectSqliteWriteBudget({ scenario: "factory-launch-spend", note: "Reserve and settle a decision once across duplicate callbacks", writes: result.writes });
    expect(first.remaining(projectKey, 1)).toBe(0.22);
    expect(first.remaining("/elsewhere", 1)).toBe(1);
    const ignored = await measureSqliteWrites(async () => {
      await expect(first.reserveSpend({ ...call, claimId: "over" })).rejects.toThrow(/budget/);
      await expect(first.reserveSpend({ ...call, maxUsd: NaN })).rejects.toThrow(/bound/);
      authority = { ...authority, planDigest: "provider-b" };
      await expect(other.reserveSpend({ ...call, claimId: "stale", maxUsd: 0 })).rejects.toThrow(/changed/);
      authority = { ...authority, planDigest: call.planDigest, spendUsd: 0 };
      await expect(first.reserveSpend({ ...call, claimId: "no", maxUsd: 0 })).rejects.toThrow(/paused/);
    });
    expectSqliteWriteBudget({ scenario: "factory-launch-denied", note: "Read, paused, stale plan and exhausted launch budget", writes: ignored.writes });
    authority.spendUsd = 1;
    await first.reserveSpend({ ...call, claimId: "attested-zero", maxUsd: 0 });
    const late = await other.reserveSpend({ ...call, claimId: "late", maxUsd: 0.22 });
    now += 60_000;
    await expect(first.reserveSpend(call)).rejects.toThrow(/claimed/);
    await late(0.01);
    expect(first.remaining(projectKey, 1)).toBe(1);
    const excess = await first.reserveSpend({ ...call, claimId: "mispriced", maxUsd: 0.1 });
    await expect(excess(0.2)).rejects.toThrow(/maximum/);
    expect(first.remaining(projectKey, 1)).toBe(0.8);
    // The plan's guarantee no longer holds, even across a restart or day change.
    now += 86_400_000;
    await expect(other.reserveSpend({ ...call, claimId: "unsafe" })).rejects.toThrow(/exceeded/);
    authority.planDigest = "provider-b";
    await other.reserveSpend({ ...call, claimId: "replacement", planDigest: authority.planDigest });
  } finally {
    first.db.close();
    other.db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});
