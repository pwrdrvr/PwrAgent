import fc from "fast-check";
import { expect, it } from "vitest";
import {
  codingTurnCoverage, factorySetupGrants, formatSpendUsd, isSpendAmount, setupSpendingError, setupSpendingIssues,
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

// The grouped request. Every choice is on, so only an amount can be wrong.
const everyChoice: FactorySetupGrant[] = ["semi_auto", "model_plan", "route_jev", "daily_spend", "decision_calls", "coding_turns"];
function grouped(limits: { source: "machine" | "repository"; usd: number }[]): FactorySetupPlan {
  const [base] = fc.sample(plan, { numRuns: 1, seed: 1 });
  return {
    ...base!, requiredGrants: ["semi_auto", "model_plan", "route_jev"], codingPlan: { digest: "d", requiresConfirmation: true },
    optIns: [
      { grant: "daily_spend", setting: "dailySpendUsd", before: 0, after: 5 },
      { grant: "decision_calls", setting: "decisionCallsApproved", before: false, after: true },
      { grant: "coding_turns", setting: "turnMaxUsd", before: null, after: null },
    ],
    spending: {
      ...base!.spending!, limits,
      decision: { provider: "jev", model: "m", account: "a", bound: "operator", enabled: false, requiresRoute: true },
    },
  };
}

it("names every wrong amount, and states the entered amount against the limit that applies", () => {
  const limit = fc.record({ source: fc.constantFrom("machine" as const, "repository" as const), usd: fc.constantFrom(0.5, 3, 60) });
  const sent = fc.record({
    dailyUsd: entered, decisionMaxUsd: entered,
    turnMaxUsd: fc.option(fc.constantFrom(0, 0.35, 4, 35, -1, Number.NaN, 1e-7), { nil: undefined }),
  });
  fc.assert(fc.property(fc.array(limit, { maxLength: 2 }), sent, (limits, amounts) => {
    const { dailyUsd, decisionMaxUsd, turnMaxUsd } = amounts;
    // Worked out from the promise on the card, not from the rule's own steps.
    const cap = micros(dailyUsd) ? Math.min(dailyUsd!, ...limits.map(({ usd }) => usd)) : undefined;
    const wrong = new Map<string, number | undefined>();
    if (cap === undefined) wrong.set("daily_spend", undefined);
    if (!micros(decisionMaxUsd)) wrong.set("decision_calls", undefined);
    else if (cap !== undefined && decisionMaxUsd! > cap) wrong.set("decision_calls", decisionMaxUsd);
    if (turnMaxUsd !== 0 && !micros(turnMaxUsd)) wrong.set("coding_turns", undefined);
    else if (cap !== undefined && turnMaxUsd! > cap) wrong.set("coding_turns", turnMaxUsd);
    const issues = setupSpendingIssues(grouped(limits), everyChoice, amounts);
    expect(issues.map(({ grant }) => grant).sort()).toEqual([...wrong.keys()].sort());
    for (const { grant, message } of issues) {
      const over = wrong.get(grant!);
      if (over !== undefined) expect(message).toContain(formatSpendUsd(over) + " per ");
      if (over !== undefined) expect(message).toContain("exceeds " + formatSpendUsd(cap!) + " per day");
    }
    expect(setupSpendingError(grouped(limits), everyChoice, amounts)).toBe(issues[0]?.message);
  }), {
    examples: [
      [[], { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 35 }],
      [[{ source: "machine", usd: 3 }], { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 4 }],
    ],
  });
});

it("counts the turns a day really covers, and suggests only an amount that finishes a branch", () => {
  const cents = (max: number) => fc.integer({ min: 1, max }).map((value) => value / 100);
  // Decision calls and coding turns share one ledger. It admits a charge while the day's held maximums fit the limit.
  const admitted = (limit: number, call: number, turn: number) => {
    const micros = (value: number) => Math.round(value * 1e6);
    let turns = 0;
    for (let held = micros(call) + micros(turn); held <= micros(limit) && turns < 5000; held += micros(turn)) turns++;
    return turns;
  };
  fc.assert(fc.property(cents(2000), cents(300), cents(2000), (dailyUsd, decisionMaxUsd, turnMaxUsd) => {
    const amounts = { dailyUsd, decisionMaxUsd, turnMaxUsd };
    const coverage = codingTurnCoverage(grouped([]), everyChoice, amounts);
    if (setupSpendingError(grouped([]), everyChoice, amounts)) {
      expect(coverage).toBeUndefined();
      return;
    }
    const turns = admitted(dailyUsd, decisionMaxUsd, turnMaxUsd);
    expect(coverage!.turns).toBe(turns);
    expect(coverage!.short === undefined).toBe(turns >= 4);
    const entry = coverage!.short?.match(/Enter \$([\d.]+) or less/)?.[1];
    if (entry) expect(admitted(dailyUsd, decisionMaxUsd, Number(entry))).toBeGreaterThanOrEqual(4);
  }), { examples: [[5, 0.03, 5], [5, 0.03, 1.25], [5, 0.03, 1.24]] });
});

it("accepts subscription unlimited coding only when eligible, with no turnMaxUsd and a valid metered daily budget", () => {
  fc.assert(fc.property(
    fc.boolean(),
    fc.constantFrom(undefined, 0, 5, 35),
    fc.constantFrom(0.03, 2, 10),
    fc.constantFrom(undefined, 0.5, 35),
    (unlimitedEligible, dailyUsd, decisionMaxUsd, turnMaxUsd) => {
      const base = grouped([]);
      const p: FactorySetupPlan = {
        ...base,
        spending: {
          ...base.spending!,
          codingTurns: {
            confirmed: false,
            unlimitedEligible,
            ...unlimitedEligible ? { subscriptionPlans: ["Codex (pro)"] } : { unlimitedHoldReason: "API-key account is metered." },
          },
        },
      };
      const sent: FactorySpendingApproval = {
        dailyUsd, decisionMaxUsd, turnMaxUsd, codingBudgetMode: "unlimited",
      };
      const issues = setupSpendingIssues(p, everyChoice, sent);
      const codingIssue = issues.find((issue) => issue.grant === "coding_turns");
      if (turnMaxUsd !== undefined) {
        expect(codingIssue?.message).toContain("does not use a per-turn dollar maximum");
      } else if (!unlimitedEligible) {
        expect(codingIssue?.message).toBe("API-key account is metered.");
      } else {
        expect(codingIssue).toBeUndefined();
      }
      if (issues.length === 0) {
        expect(unlimitedEligible).toBe(true);
        expect(turnMaxUsd).toBeUndefined();
        expect(dailyUsd).toBeGreaterThan(0);
        expect(decisionMaxUsd).toBeLessThanOrEqual(dailyUsd!);
        expect(codingTurnCoverage(p, everyChoice, sent)).toBeUndefined();
      }
    },
  ));
  // Unlimited mode cannot be submitted without the coding_turns grant.
  const eligible = grouped([]);
  eligible.spending!.codingTurns = { confirmed: false, unlimitedEligible: true, subscriptionPlans: ["Codex (pro)"] };
  expect(setupSpendingIssues(eligible, ["daily_spend", "decision_calls"], {
    dailyUsd: 5, decisionMaxUsd: 0.03, codingBudgetMode: "unlimited",
  })).toEqual([expect.objectContaining({ message: expect.stringContaining("Review the coding cost approval again.") })]);

  // coding_turns cannot pass validation when the plan has no codingPlan at all.
  const withoutCodingPlan: FactorySetupPlan = { ...eligible, codingPlan: undefined };
  expect(setupSpendingIssues(withoutCodingPlan, ["coding_turns"], {
    codingBudgetMode: "unlimited",
  })).toEqual([expect.objectContaining({ message: "Coding turns are unavailable." })]);

  // Untrusted/unknown codingBudgetMode strings must fail closed.
  expect(setupSpendingIssues(eligible, ["daily_spend", "decision_calls", "coding_turns"], {
    dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 1, codingBudgetMode: "free" as never,
  })).toEqual([expect.objectContaining({ grant: "coding_turns" })]);
});
