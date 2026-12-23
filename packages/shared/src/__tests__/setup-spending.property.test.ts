import fc from "fast-check";
import { expect, it } from "vitest";
import {
  factorySetupGrants, isSpendAmount, setupSpendingError,
  type FactorySetupGrant, type FactorySetupPlan, type FactorySpendingApproval,
} from "../setup-proposal";

const usd = fc.constantFrom(0, 0.000001, 0.08, 1, 2, 5, 1000);
const entered = fc.option(fc.oneof(usd, fc.constantFrom(-1, Number.NaN, Infinity, 1e-7)), { nil: undefined });
const plan = fc.record({
  daily: fc.boolean(), calls: fc.boolean(), current: usd, limits: fc.array(usd, { maxLength: 2 }),
  bound: fc.constantFrom("operator" as const, "computed" as const), requiresRoute: fc.boolean(), untracked: fc.boolean(),
}).map(({ daily, calls, current, limits, bound, requiresRoute, untracked }): FactorySetupPlan => ({
  projectKey: "directory:/fixture", instanceId: "local", revision: "r", head: "h", changes: [], prerequisites: [],
  requiredGrants: untracked ? ["track_project"] : [],
  optIns: [
    ...daily ? [{ grant: "daily_spend" as const, setting: "dailySpendUsd", before: current, after: 5 }] : [],
    ...calls ? [{ grant: "decision_calls" as const, setting: "decisionCallsApproved", before: false, after: true }] : [],
  ],
  spending: {
    period: "utc_day", scope: "project", currentDailyUsd: current, offeredDailyUsd: 5, holds: [],
    limits: limits.map((limit) => ({ source: "machine", usd: limit })),
    decision: { provider: bound === "computed" ? "openai" : "jev", model: "m", account: "a", bound, enabled: false, requiresRoute,
      ...bound === "computed" ? { maxUsd: 0.08 } : {} },
    codingTurns: { confirmed: false }, requestCeilings: { threadsPerProjectDay: 24, turnsPerThreadDay: 8, decisionsPerThreadDay: 8 },
  },
}));
const amounts = fc.record({ dailyUsd: entered, decisionMaxUsd: entered });
const micros = (value: unknown) => typeof value === "number" && value >= 0.000001 && value < Infinity;

it("accepts spending only when it was offered, stated above zero and fits every limit", () => {
  fc.assert(fc.property(plan, fc.subarray([...factorySetupGrants]), amounts, (p, grants, sent) => {
    if (setupSpendingError(p, grants, sent) !== undefined) return;
    const has = (grant: FactorySetupGrant) => grants.includes(grant);
    // An amount and its grant always arrive together.
    if (has("daily_spend")) expect(micros(sent.dailyUsd) && p.optIns!.some((item) => item.grant === "daily_spend")).toBe(true);
    else expect(sent.dailyUsd).toBeUndefined();
    if (!has("decision_calls")) { expect(sent.decisionMaxUsd).toBeUndefined(); return; }
    const { decision, limits, currentDailyUsd } = p.spending!;
    expect(p.optIns!.some((item) => item.grant === "decision_calls")).toBe(true);
    const max = decision!.bound === "computed" ? 0.08 : sent.decisionMaxUsd;
    expect(micros(max)).toBe(true);
    for (const cap of [sent.dailyUsd ?? currentDailyUsd, ...limits.map((limit) => limit.usd)]) expect(max).toBeLessThanOrEqual(cap);
    // Neither the model route nor tracking is approved by implication.
    if (decision!.requiresRoute) expect(has("route_jev")).toBe(true);
    if (p.requiredGrants.length) expect(has("track_project")).toBe(true);
  }));
});

it("accepts every complete, in-range approval", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 5_000_000 }), fc.integer({ min: 1, max: 5_000_000 }), (a, b) => {
    const [max, daily] = [Math.min(a, b) / 1e6, Math.max(a, b) / 1e6];
    const [p] = fc.sample(plan.filter((item) => item.optIns!.length === 2 && item.spending!.decision!.bound === "operator"), 1);
    p!.spending!.limits = [];
    const sent: FactorySpendingApproval = { dailyUsd: daily, decisionMaxUsd: max };
    expect(setupSpendingError(p!, ["track_project", "route_jev", "daily_spend", "decision_calls"], sent)).toBeUndefined();
  }), { numRuns: 50 });
});

it("accepts an amount only when it is a whole number of millionths", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 1_000_000_000 }), (micros) => {
    expect(isSpendAmount(micros / 1e6)).toBe(true);
  }));
  // The ledger would count this at $2.010001 against a $2.01 limit, so the approved call could never run.
  for (const usd of [2.0100000001, 0.0000005, 1e-7]) expect(isSpendAmount(usd)).toBe(false);
});
