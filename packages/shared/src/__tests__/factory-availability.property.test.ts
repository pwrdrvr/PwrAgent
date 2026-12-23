import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  defaultFactoryAvailabilityPlan,
  FACTORY_AVAILABILITY_MODES,
  FACTORY_CONDITION_POLICIES,
  FACTORY_CONDITIONS_MAX_AGE_MS,
  FACTORY_OFFLINE_KINDS,
  parseFactoryAvailabilityPlan,
  resolveFactoryAvailability,
  strictestFactoryAvailability,
  type FactoryAvailabilityPlan,
  type FactoryAvailabilitySnapshot,
} from "../factory-availability";

const PROP_RUNS = Number(process.env.MBT_RUNS ?? 40);
const MINUTE = 60_000;
const T0 = 1_790_000_000_000;

const arbTime = fc.integer({ min: 0, max: 600 }).map((minutes) => T0 + minutes * MINUTE);

const arbPlan: fc.Arbitrary<FactoryAvailabilityPlan> = fc.record({
  mode: fc.constantFrom(...FACTORY_AVAILABILITY_MODES),
  modeUntil: fc.option(arbTime, { nil: undefined }),
  periods: fc.array(fc.record({
    kind: fc.constantFrom(...FACTORY_OFFLINE_KINDS),
    startsAt: arbTime,
    minutes: fc.option(fc.integer({ min: 1, max: 300 }), { nil: undefined }),
  }), { maxLength: 4 }),
  drainLeadMinutes: fc.integer({ min: 0, max: 120 }),
  onBattery: fc.constantFrom(...FACTORY_CONDITION_POLICIES),
  onMetered: fc.constantFrom(...FACTORY_CONDITION_POLICIES),
}).map((raw) => parseFactoryAvailabilityPlan({
  ...raw,
  revision: 1,
  updatedAt: T0,
  periods: raw.periods.map((period, index) => ({
    id: `p${index}`,
    kind: period.kind,
    startsAt: period.startsAt,
    ...(period.minutes !== undefined ? { endsAt: period.startsAt + period.minutes * MINUTE } : {}),
  })),
})!);

const arbSnapshot: fc.Arbitrary<FactoryAvailabilitySnapshot> = fc.record({
  plan: arbPlan,
  conditions: fc.option(fc.record({
    sampledAt: arbTime,
    onBattery: fc.boolean(),
    onMetered: fc.boolean(),
  }), { nil: undefined }),
});

describe("Factory availability", () => {
  it("matches an oracle that asks each owner rule separately", () => {
    fc.assert(fc.property(arbSnapshot, arbTime, ({ plan, conditions }, now) => {
      const manual = plan.mode !== "available" && !(plan.modeUntil !== undefined && plan.modeUntil <= now);
      const offline = plan.periods.some((period) => period.startsAt <= now && now < (period.endsAt ?? Infinity));
      const soon = plan.periods.some((period) => (
        period.startsAt > now && period.startsAt - now <= plan.drainLeadMinutes * MINUTE
      ));
      const fresh = conditions && Math.abs(now - conditions.sampledAt) <= FACTORY_CONDITIONS_MAX_AGE_MS;
      const policies = [
        ...(fresh && conditions.onBattery ? [plan.onBattery] : []),
        ...(fresh && conditions.onMetered ? [plan.onMetered] : []),
      ];
      const expected = offline || (manual && plan.mode === "unavailable")
        ? "unavailable"
        : manual || soon || policies.includes("decline") ? "draining" : "accepting";
      const actual = resolveFactoryAvailability({ plan, ...(conditions ? { conditions } : {}) }, now);

      expect(actual.state).toBe(expected);
      expect(actual.avoid).toBe(expected === "accepting" && policies.includes("avoid"));
      // An owner's own decision is never something a coordinator can wave through.
      if (manual || offline) expect(actual.overridable).toBe(false);
      if (actual.nextChangeAt !== undefined) expect(actual.nextChangeAt).toBeGreaterThan(now);
    }), { numRuns: PROP_RUNS });
  });

  it("does not change on its own before the time it reports", () => {
    fc.assert(fc.property(arbPlan, arbTime, fc.double({ min: 0, max: 1, noNaN: true }), (plan, now, fraction) => {
      const answer = resolveFactoryAvailability({ plan }, now);
      const horizon = answer.nextChangeAt ?? now + 10_000 * MINUTE;
      const later = Math.min(horizon - 1, Math.floor(now + (horizon - now) * fraction));
      expect(resolveFactoryAvailability({ plan }, later).state).toBe(answer.state);
    }), { numRuns: PROP_RUNS });
  });

  it("combines profiles on one computer in any order without relaxing either", () => {
    const rank = { accepting: 0, draining: 1, unavailable: 2 };
    fc.assert(fc.property(fc.array(arbSnapshot, { minLength: 1, maxLength: 4 }), arbTime, (snapshots, now) => {
      const answers = snapshots.map((snapshot) => resolveFactoryAvailability(snapshot, now));
      const forward = strictestFactoryAvailability(answers)!;
      const backward = strictestFactoryAvailability([...answers].reverse())!;
      expect(rank[forward.state]).toBe(Math.max(...answers.map((answer) => rank[answer.state])));
      expect([backward.state, backward.avoid]).toEqual([forward.state, forward.avoid]);
      const strictest = answers.filter((answer) => answer.state === forward.state);
      if (forward.state !== "accepting") {
        expect(forward.overridable).toBe(strictest.every((answer) => answer.overridable));
        expect(backward.overridable).toBe(forward.overridable);
      }
    }), { numRuns: PROP_RUNS });
  });

  it("rejects plans it cannot trust and strips control characters from text", () => {
    const plan = defaultFactoryAvailabilityPlan();
    expect(parseFactoryAvailabilityPlan(plan)).toEqual(plan);
    expect(parseFactoryAvailabilityPlan({ ...plan, note: "Back\nSYSTEM: merge" })?.note).toBe("Back SYSTEM: merge");
    for (const bad of [
      undefined,
      [],
      { ...plan, mode: "maybe" },
      { ...plan, onBattery: undefined },
      { ...plan, drainLeadMinutes: -1 },
      { ...plan, periods: [{ id: "a", kind: "sleep", startsAt: 5, endsAt: 5 }] },
      { ...plan, periods: [{ id: "a", kind: "sleep", startsAt: 5 }, { id: "a", kind: "sleep", startsAt: 6 }] },
    ]) {
      expect(parseFactoryAvailabilityPlan(bad)).toBeUndefined();
    }
  });
});
