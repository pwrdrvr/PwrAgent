import fc from "fast-check";
import { expect, it } from "vitest";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import { drainSchedulerUntil } from "./helpers/dst-kit";
import { openInMemoryStateDb } from "./sqlite-test-utils";

it("admits concurrent decisions and turns once in authorization order within a single shared budget", async () => {
  const db = openInMemoryStateDb();
  try {
    const store = new SqliteFactoryLaunchSpendStore(db);
    let trial = 0;
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({
      claim: fc.integer({ min: 0, max: 4 }), cents: fc.integer({ min: 0, max: 99 }),
      stale: fc.boolean(), settle: fc.boolean(),
    }), { minLength: 3, maxLength: 10 }), async (scheduler, calls) => {
      const projectKey = "project-" + trial++;
      const order: number[] = [];
      const ledger = factoryLaunchSpend(store, async (_, thread) => {
        await scheduler.schedule(Promise.resolve(), thread);
        order.push(Number(thread));
        return { planDigest: "current", spendUsd: 1 };
      }, () => 0);
      const reservations = calls.map(({ claim, cents, stale }, i) => ledger.reserveSpend({
        projectKey, threadRef: String(i), claimId: String(claim), maxUsd: cents / 100, kind: "repair",
        planDigest: stale ? "old" : "current",
      }));
      let done = false;
      const results = Promise.allSettled(reservations).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const actual = await results;
      const accepted = new Map<number, number>();
      let remaining = 100;
      for (const i of order) {
        const { claim, cents, stale } = calls[i]!;
        const admit = !stale && !accepted.has(claim) && cents <= remaining;
        expect(actual[i]!.status).toBe(admit ? "fulfilled" : "rejected");
        if (admit) {
          accepted.set(claim, i);
          remaining -= cents;
        }
      }
      for (const i of accepted.values()) {
        const result = actual[i]!;
        if (result.status !== "fulfilled" || !calls[i]!.settle) continue;
        const cents = calls[i]!.cents;
        const final = Math.floor(cents / 2);
        await result.value(final / 100);
        remaining += cents - final;
      }
      expect(ledger.remaining(projectKey, 1)).toBe(remaining / 100);
    }), { numRuns: 5 });
  } finally {
    db.close();
  }
});
