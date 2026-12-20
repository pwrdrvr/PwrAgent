import { rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb } from "./sqlite-test-utils";
import { approve, caller, fixture, project } from "./helpers/setup-proposal-fixture";

it("persists across reopen, excludes racing duplicates and budgets one approved bootstrap", async () => {
  const { dbPath, tempDir } = createTempStateDb("setup-receipt-");
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  let db = StateDb.open(dbPath);
  try {
    const store = new SetupProposalStore(db);
    const f = fixture(store);
    const { writes, result } = await measureSqliteWrites(async () => {
      const p = await f.requester.request(caller, project);
      return f.operator.decide(approve(p));
    });
    expect(result.outcome?.readback[0].value).toBe("effective");
    db.close();
    db = StateDb.open(dbPath);
    const reopened = new SetupProposalStore(db);
    const again = fixture(reopened);
    expect(await again.operator.decide(approve(result))).toEqual(result);
    expect(again.effects.applied).toEqual([]);
    const p = await again.requester.request({ ...caller, turnId: "next" }, project);
    const { writes: refused } = await measureSqliteWrites(async () => {
      for (const threadId of ["another", caller.threadId, caller.threadId]) {
        again.requester.recordRefusal?.({ ...caller, threadId, turnId: "next" }, p.id);
      }
    });
    expect(reopened.get(p.id)?.proposal).toEqual({ ...p, selfApprovalRefused: true });
    expectSqliteWriteBudget({ scenario: "setup-refusal", note: "One refusal notice per version, including repeated attempts.", writes: refused });
    const row = reopened.get(p.id)!;
    expect(reopened.write({ ...row, proposal: { ...p, id: "race" } })).toBe(false);
    again.plan.head = "different";
    expect((await again.operator.decide(approve(p))).status).toBe("stale");
    const { writes: dismissed } = await measureSqliteWrites(async () => {
      const deny = { id: p.id, version: p.version, action: "deny" } as const;
      expect((await again.operator.decide(deny)).status).toBe("denied");
      expect((await again.operator.decide(deny)).status).toBe("denied");
      expect((await again.operator.decide(approve(p))).status).toBe("denied");
    });
    expect(again.effects.wakes).toHaveLength(1);
    expect(again.effects.applied).toEqual([]);
    expectSqliteWriteBudget({ scenario: "setup-stale-dismiss", note: "Dismiss stale setup once without another wake.", writes: dismissed });
    expectSqliteWriteBudget({ scenario: "setup-proposal", note: "One request, operator claim, worker binding and effective outcome.", writes });
  } finally {
    db.close();
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
