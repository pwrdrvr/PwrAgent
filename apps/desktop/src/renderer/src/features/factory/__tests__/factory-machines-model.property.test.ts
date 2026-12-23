import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FACTORY_AVAILABILITY_MODES,
  FACTORY_CONDITION_POLICIES,
  parseFactoryAvailabilityPlan,
  type FactoryAvailabilityPlan,
} from "@pwragent/shared/factory-availability";
import { FACTORY_PEER_REACH_STATES } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryFleetHostView } from "@pwragent/shared/factory-fleet";
import { factorySetupGrants } from "@pwragent/shared/setup-proposal";
import {
  FACTORY_GRANT_ORDER,
  factoryAvailabilityDraft,
  factoryAvailabilityEdit,
  factoryDraftGrants,
  factoryDraftSelection,
  factoryMachineSiblings,
  factoryMachineState,
  factoryWorkflowDraft,
  parseFactoryBudget,
} from "../factory-machines-model";

const NOW = 1_790_000_000_000;
const time = fc.integer({ min: NOW + 1, max: NOW + 10 ** 10 });

const planArb: fc.Arbitrary<FactoryAvailabilityPlan> = fc.record({
  revision: fc.nat(1000),
  updatedAt: fc.nat(NOW),
  mode: fc.constantFrom(...FACTORY_AVAILABILITY_MODES),
  until: fc.option(time, { nil: undefined }),
  note: fc.option(fc.constantFrom("On a flight", "At the office"), { nil: undefined }),
  periods: fc.array(
    fc.record({
      kind: fc.constantFrom("offline" as const, "sleep" as const, "departure" as const),
      startsAt: time,
      length: fc.option(fc.integer({ min: 1, max: 10 ** 8 }), { nil: undefined }),
      label: fc.option(fc.constant("Trip"), { nil: undefined }),
    }),
    { maxLength: 4 },
  ),
  drainLeadMinutes: fc.integer({ min: 0, max: 1440 }),
  onBattery: fc.constantFrom(...FACTORY_CONDITION_POLICIES),
  onMetered: fc.constantFrom(...FACTORY_CONDITION_POLICIES),
  metered: fc.option(fc.boolean(), { nil: undefined }),
}).map(({ until, note, periods, metered, ...rest }) => ({
  ...rest,
  ...(until !== undefined && rest.mode !== "available" ? { modeUntil: until } : {}),
  ...(note ? { note } : {}),
  ...(metered === undefined ? {} : { meteredOverride: metered }),
  periods: periods.map(({ length, label, ...period }, index) => ({
    ...period,
    id: `period-${index}`,
    ...(length === undefined ? {} : { endsAt: period.startsAt + length }),
    ...(label ? { label } : {}),
  })),
}));

function host(id: string, more: Partial<FactoryFleetHostView> = {}): FactoryFleetHostView {
  return { instanceId: id, label: id, isLocal: false, isContainedOutpost: false, reach: "ready", ...more };
}

describe("machines view model", () => {
  it("saves an untouched availability form as the same plan", () => {
    fc.assert(fc.property(planArb, (generated) => {
      const plan = parseFactoryAvailabilityPlan(generated)!;
      const { revision: _revision, updatedAt: _updatedAt, ...expected } = plan;
      expect(factoryAvailabilityEdit(factoryAvailabilityDraft(plan, NOW), NOW)).toEqual({ ok: true, plan: expected });
    }));
  });

  it("saves any plan later on, without what has ended by then", () => {
    fc.assert(fc.property(planArb, time, (generated, later) => {
      const plan = parseFactoryAvailabilityPlan(generated)!;
      const { revision: _revision, updatedAt: _updatedAt, modeUntil, ...kept } = plan;
      const ended = modeUntil !== undefined && modeUntil <= later;
      expect(factoryAvailabilityEdit(factoryAvailabilityDraft(plan, later), later)).toEqual({
        ok: true,
        plan: {
          ...kept,
          ...(ended ? { mode: "available" } : modeUntil === undefined ? {} : { modeUntil }),
          periods: plan.periods.filter(({ endsAt }) => endsAt === undefined || endsAt > later),
        },
      });
    }));
  });

  it("never sends a period without a start or one that ends before it starts", () => {
    fc.assert(fc.property(
      planArb,
      fc.option(time, { nil: undefined }),
      fc.option(time, { nil: undefined }),
      (generated, startsAt, endsAt) => {
        const draft = {
          ...factoryAvailabilityDraft(generated, NOW),
          periods: JSON.stringify([{ id: "new", kind: "offline", startsAt, endsAt }]),
        };
        const valid = startsAt !== undefined && (endsAt === undefined || endsAt > startsAt);
        expect(factoryAvailabilityEdit(draft, NOW).ok).toBe(valid);
      },
    ));
  });

  it("keeps every member and grant of a workflow, also members this machine cannot see", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.constantFrom("a", "b", "c", "d")),
      fc.uniqueArray(fc.constantFrom("a", "b", "c", "d")),
      fc.subarray([...factorySetupGrants]),
      (members, visible, grants) => {
        const draft = factoryWorkflowDraft({
          repositoryKey: "github.com/pwrdrvr/pwragent", revision: 1, updatedAt: 1, updatedByInstanceId: "a",
          members, grants, dailyBudgetUsd: 20,
        }, visible.map((id) => host(id)));
        expect(factoryDraftSelection(draft, "member").sort()).toEqual([...members].sort());
        expect(factoryDraftGrants(draft).sort()).toEqual([...grants].sort());
      },
    ));
  });

  it("never reads a machine as accepting without a current answer", () => {
    fc.assert(fc.property(
      fc.constantFrom(...FACTORY_PEER_REACH_STATES),
      fc.option(planArb, { nil: undefined }),
      (reach, plan) => {
        const state = factoryMachineState(host("a", {
          reach,
          ...(plan ? {
            status: {
              instanceId: "a", instanceLabel: "a", sampledAt: NOW, projects: [],
              availability: { plan },
            },
          } : {}),
        }), NOW);
        if (reach !== "ready" || !plan) expect(state.tone).toBe("off");
      },
    ));
  });

  it("shows every grant once", () => {
    expect([...FACTORY_GRANT_ORDER].sort()).toEqual([...factorySetupGrants].sort());
  });

  it("does not read an empty or unclear budget as a number", () => {
    for (const text of ["", " ", "-1", "1e3", "ten", "10.123", "10001"]) {
      expect(parseFactoryBudget(text)).toBeUndefined();
    }
    expect(parseFactoryBudget("0")).toBe(0);
    expect(parseFactoryBudget(" 12.50 ")).toBe(12.5);
  });

  it("groups only profiles that share a known computer", () => {
    const hosts = [host("a", { machineId: "m1" }), host("b", { machineId: "m1" }), host("c"), host("d")];
    expect(factoryMachineSiblings(hosts[0]!, hosts)).toEqual(["b"]);
    expect(factoryMachineSiblings(hosts[2]!, hosts)).toEqual([]);
  });
});
