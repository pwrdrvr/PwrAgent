import { expect, it, vi } from "vitest";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const projectKey = "directory:/workspace/orchard";
const call = { projectKey, threadRef: "t1", planDigest: "provider-a", claimId: "review", maxUsd: 0.7, kind: "review" as const };

it("checks a broken guarantee without scanning the project's historical charges", async () => {
  const db = openInMemoryStateDb();
  const prepare = db.raw.prepare.bind(db.raw);
  const plans: string[] = [];
  const spy = vi.spyOn(db.raw, "prepare").mockImplementation(sql => {
    if (sql.startsWith("SELECT") && sql.includes("actual > reserved")) {
      const rows = prepare("EXPLAIN QUERY PLAN " + sql).all(projectKey, call.planDigest) as { detail: string }[];
      plans.push(...rows.map(row => row.detail));
    }
    return prepare(sql);
  });
  try {
    const ledger = factoryLaunchSpend(new SqliteFactoryLaunchSpendStore(db),
      async () => ({ spendUsd: 1, planDigest: call.planDigest }));
    await ledger.reserveSpend(call);
    expect(plans).toEqual([expect.stringMatching(/SEARCH .*factory_launch_overrun.*project=.*plan=/)]);
  } finally {
    spy.mockRestore();
    db.close();
  }
});

it("counts even zero marginal cost turns, fallbacks and decisions across reopen", async () => {
  const { dbPath, tempDir } = createTempStateDb("launch-allowance-");
  let db = StateDb.open(dbPath);
  const connect = () => factoryLaunchSpend(new SqliteFactoryLaunchSpendStore(db),
    async () => ({ spendUsd: 2, planDigest: call.planDigest }), () => 0);
  let ledger = connect();
  const request = (n: number, kind: "investigation" | "review" | "repair" | "fallback" | "decision", worker = 0) =>
    ledger.reserveSpend({ ...call, kind, threadRef: "t" + worker, claimId: [kind, worker, n].join("-"), maxUsd: 0 });
  try {
    for (let i = 0; i < 8; i++) {
      const kind = (["investigation", "review", "repair", "fallback"] as const)[i % 4]!;
      await request(i, kind);
      await (await request(i, "decision"))(0);
    }
    for (let i = 1; i < 24; i++) await request(0, "review", i);
    db.close();
    db = StateDb.open(dbPath);
    ledger = connect();
    await expect(request(8, "fallback")).rejects.toThrow(/turn limit/);
    await expect(request(8, "decision")).rejects.toThrow(/decision limit/);
    await expect(request(0, "review", 24)).rejects.toThrow(/thread limit/);
    await request(1, "review", 23);
    expect(ledger.remaining(projectKey, 2)).toBe(2);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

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
      const settle = await first.reserveSpend({ ...call, claimId: "risk", maxUsd: 0.3, kind: "decision" });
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

it("refuses a charge when the fleet share drops while the setup is being read", async () => {
  const db = openInMemoryStateDb();
  let shareUsd = 1;
  const ledger = factoryLaunchSpend(
    new SqliteFactoryLaunchSpendStore(db),
    async () => {
      // The coordinator takes most of the share back during this read.
      const before = { spendUsd: shareUsd, planDigest: call.planDigest };
      shareUsd = 0.2;
      return before;
    },
    undefined,
    () => shareUsd,
  );
  try {
    await expect(ledger.reserveSpend(call)).rejects.toThrow(/more than the daily limit/);
    await ledger.reserveSpend({ ...call, maxUsd: 0.2 });
  } finally {
    db.close();
  }
});

it("returns only the unsent subscription slot and never reopens its claim or raises the turn ceiling", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new SqliteFactoryLaunchSpendStore(db);
    const ledger = factoryLaunchSpend(store, async () => ({
      spendUsd: 1, planDigest: call.planDigest, unlimitedCoding: true,
    }), () => 0);
    const reserve = (claimId: string) => ledger.reserveSpend({ ...call, unlimitedCoding: true, claimId });
    const { returnUnsentSlot } = await reserve("unsent");
    if (!returnUnsentSlot) throw new Error("Missing reservation");
    returnUnsentSlot();
    expect(returnUnsentSlot).toThrow(/changed/);
    await expect(reserve("unsent")).rejects.toThrow(/already claimed/);
    for (let i = 0; i < 8; i++) await reserve("sent-" + i);
    await expect(reserve("excess")).rejects.toThrow(/turn limit/);
    expect(store.charges(projectKey, 0, 0).turns).toHaveLength(8);
  } finally {
    db.close();
  }
});
