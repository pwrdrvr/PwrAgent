import fc from "fast-check";
import { expect, it } from "vitest";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";

/** What the ledger is asked to count for one call at its maximum under a daily limit. */
async function counted(dailyUsd: number, maxUsd: number) {
  const asked: { reserved: number; limit: number }[] = [];
  const settled: number[] = [];
  const ledger = factoryLaunchSpend({
    used: () => 0,
    reserve: ({ reserved, limit }: { reserved: number; limit: number }) => { asked.push({ reserved, limit }); },
    settle: (_project: string, _claim: string, actual: number) => { settled.push(actual); return true; },
  } as never, async () => ({ planDigest: "p", spendUsd: dailyUsd }));
  const settle = await ledger.reserveSpend({
    projectKey: "project", threadRef: "t", claimId: "c", planDigest: "p", kind: "decision", maxUsd,
  });
  await settle(maxUsd);
  return { ...asked[0]!, settled: settled[0], remaining: ledger.remaining("project", dailyUsd) };
}

// In binary, 2.01 * 1e6 is just under 2010000 and 4.03 * 1e6 is just over 4030000. Rounding the limit down and the
// charge up held every call whose maximum equals the daily limit.
it.each([2.01, 4.03, 0.29, 8.2])("fits a $%s call in a limit of the same amount", async (usd) => {
  const micros = Math.round(usd * 1e6);
  expect(await counted(usd, usd)).toEqual({ reserved: micros, limit: micros, settled: micros, remaining: usd });
});

it("counts each decimal amount as exactly its millionths of a dollar", async () => {
  const micros = fc.oneof(fc.integer({ min: 1, max: 1_000_000_000 }), fc.integer({ min: 1, max: 100_000 }).map((cents) => cents * 10_000));
  await fc.assert(fc.asyncProperty(micros, micros, async (daily, max) => {
    expect(await counted(daily / 1e6, max / 1e6))
      .toEqual({ reserved: max, limit: daily, settled: max, remaining: daily / 1e6 });
  }));
});

it("rounds a finer amount against the caller", async () => {
  expect(await counted(1.0000005, 0.0000001)).toEqual({ reserved: 1, limit: 1_000_000, settled: 1, remaining: 1 });
});
