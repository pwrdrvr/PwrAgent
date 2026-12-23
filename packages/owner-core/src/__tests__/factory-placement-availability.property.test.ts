import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  defaultFactoryAvailabilityPlan,
  resolveFactoryAvailability,
  unknownFactoryAvailability,
  type FactoryAvailabilityPlan,
  type ResolvedFactoryAvailability,
} from "@pwragent/shared/factory-availability";
import {
  comparePlacementCandidates,
  factoryTaskHeadroom,
  selectFactoryPlacementHost,
  type FactoryPlacementCandidateHost,
} from "../factory-placement";

const PROP_RUNS = Number(process.env.MBT_RUNS ?? 40);
const REPO = "github.com/pwrdrvr/pwragent";
const GIB = 1024 ** 3;
const NOW = 1_790_000_000_000;

const answer = (
  plan: Partial<FactoryAvailabilityPlan>,
  conditions?: { onBattery?: boolean; onMetered?: boolean },
): ResolvedFactoryAvailability => resolveFactoryAvailability({
  plan: { ...defaultFactoryAvailabilityPlan(), ...plan },
  ...(conditions ? { conditions: { sampledAt: NOW, ...conditions } } : {}),
}, NOW);

const ACCEPTING = answer({});
const ON_BATTERY = answer({}, { onBattery: true });
const LEAVING_SOON = answer({ periods: [{ id: "trip", kind: "departure", startsAt: NOW + 60_000 }] });
const DRAINING = answer({ mode: "draining" });
const UNAVAILABLE = answer({ mode: "unavailable" });
const UNKNOWN = unknownFactoryAvailability("Its plan could not be read.");

function host(
  instanceId: string,
  overrides: Partial<FactoryPlacementCandidateHost> & { memoryGib?: number; load?: number; cpus?: number } = {},
): FactoryPlacementCandidateHost {
  const { memoryGib, load, cpus, ...rest } = overrides;
  return {
    instanceId,
    instanceLabel: instanceId,
    isLocal: false,
    status: "connected",
    machineId: `hw-${instanceId}`,
    repositoryKey: REPO,
    ownerProjectKey: `directory:/repos/${instanceId}`,
    hasCheckout: true,
    canDispatchThreads: true,
    isOutpost: false,
    effectiveRole: "full",
    isContainedOutpost: false,
    isAlwaysOn: false,
    isInteractive: true,
    cpuCapacity: { status: "available", freeSlots: 4 },
    activeLeaseCount: 0,
    ...(memoryGib !== undefined
      ? { resources: { sampledAt: NOW, availableMemoryBytes: memoryGib * GIB, cpuCount: cpus ?? 12, loadAvg1m: load ?? 0 } }
      : {}),
    ...rest,
  };
}

const select = (
  candidates: FactoryPlacementCandidateHost[],
  extra: Partial<Parameters<typeof selectFactoryPlacementHost>[0]> = {},
) => selectFactoryPlacementHost({
  repositoryKey: REPO,
  refineryAuthorized: true,
  issue: { source: "linear" } as never,
  candidates,
  ...extra,
});

const M4 = host("m4", { isLocal: true, memoryGib: 20, cpus: 10 });
const M2 = host("m2", { memoryGib: 40 });
const M5 = host("m5", { memoryGib: 90, cpus: 16 });

const arbAvailability = fc.constantFrom(
  undefined, ACCEPTING, ON_BATTERY, LEAVING_SOON, DRAINING, UNAVAILABLE, UNKNOWN,
);
const arbHost = (instanceId: string) => fc.record({
  availability: arbAvailability,
  machineId: fc.constantFrom("hw-a", "hw-b", `hw-${instanceId}`),
  status: fc.constantFrom("connected" as const, "disconnected" as const),
  memoryGib: fc.option(fc.integer({ min: 0, max: 128 }), { nil: undefined }),
  load: fc.integer({ min: 0, max: 20 }),
  activeLeaseCount: fc.integer({ min: 0, max: 4 }),
  isAlwaysOn: fc.boolean(),
  isInteractive: fc.boolean(),
}).map(({ availability, memoryGib, ...rest }) => host(instanceId, {
  ...rest,
  ...(memoryGib !== undefined ? { memoryGib } : {}),
  ...(availability ? { availability } : {}),
}));
const arbFleet = fc.tuple(arbHost("a"), arbHost("b"), arbHost("c"), arbHost("d")).map((hosts) => [...hosts]);

describe("Factory placement by owner availability and measured resources", () => {
  it("prefers the larger machine until its load, battery or owner says otherwise", () => {
    const winner = (candidates: FactoryPlacementCandidateHost[]) => {
      const result = select(candidates);
      return result.ok ? result.host.instanceId : result.blockReason;
    };
    expect(winner([M4, M2, M5])).toBe("m5");
    expect(winner([M4, M2, host("m5", { memoryGib: 90, cpus: 16, load: 15 })])).toBe("m2");
    expect(winner([M4, M2, host("m5", { memoryGib: 6 })])).toBe("m2");
    expect(winner([M4, M2, { ...M5, availability: ON_BATTERY }])).toBe("m2");
    expect(winner([M4, M2, { ...M5, availability: DRAINING }])).toBe("m2");
    expect(winner([M4, M2, { ...M5, status: "disconnected" }])).toBe("m2");
    expect(winner([M4, { ...M2, status: "disconnected" }, { ...M5, availability: LEAVING_SOON }])).toBe("m4");
  });

  it("never gives new work to a computer any of whose profiles declines it", () => {
    fc.assert(fc.property(arbFleet, fc.boolean(), (fleet, ignoreSoftAvailability) => {
      const result = select(fleet, {
        issue: { source: "linear", placementOverride: { executionTarget: "any", ignoreSoftAvailability } } as never,
      });
      expect(result.explanations.map((entry) => entry.instanceId).sort())
        .toEqual(fleet.map((entry) => entry.instanceId).sort());
      expect(result.explanations.filter((entry) => entry.outcome === "selected"))
        .toHaveLength(result.ok ? 1 : 0);
      if (!result.ok) return;
      for (const profile of fleet.filter((entry) => entry.machineId === result.host.machineId)) {
        const { availability } = profile;
        if (!availability || availability.state === "accepting") continue;
        expect(ignoreSoftAvailability && availability.overridable).toBe(true);
      }
    }), { numRuns: PROP_RUNS });
  });

  it("lets a draining owner finish the thread it has, and holds otherwise", () => {
    const run = (owner: FactoryPlacementCandidateHost, overrides = {}) => select([M4, M2, owner], {
      existingThreadHostInstanceId: "m5",
      holdForExistingThread: true,
      ...overrides,
    });
    expect(run({ ...M5, availability: DRAINING })).toMatchObject({ ok: true, reusingExistingHost: true });
    for (const owner of [
      { ...M5, availability: UNAVAILABLE },
      { ...M5, status: "disconnected" as const },
      { ...M5, hasCheckout: false },
      { ...M5, cpuCapacity: { status: "busy" as const, freeSlots: 0 } },
    ]) {
      expect(run(owner)).toMatchObject({ ok: false, blockReason: "owning_host_unavailable" });
    }
    const takenOver = run({ ...M5 }, {
      issue: { source: "linear", placementOverride: { executionTarget: "any", takeoverFromInstanceId: "m5" } },
    });
    expect(takenOver).toMatchObject({ ok: true, reusingExistingHost: false, host: { instanceId: "m2" } });
  });

  it("sends a shared project's work only where its operator and that machine's owner agreed", () => {
    fc.assert(fc.property(
      fc.tuple(...["a", "b", "c", "d"].map((id) => fc.tuple(
        arbHost(id), fc.boolean(), fc.boolean(), fc.boolean(),
      ))),
      fc.option(fc.constantFrom("a", "b", "c", "d"), { nil: undefined }),
      fc.boolean(),
      (entries, owner, contained) => {
        const hosts = entries.map(([candidate, enrolled, , outpost]) => ({
          ...candidate, enrolled, machineId: `hw-${candidate.instanceId}`,
          ...(outpost ? { isOutpost: true, isContainedOutpost: true, effectiveRole: "contained" as const } : {}),
        }));
        const projectMembers = entries.filter(([, , member]) => member).map(([candidate]) => candidate.instanceId);
        const result = select(hosts, {
          projectMembers,
          ...(contained ? { localPolicy: { executionTarget: "outpost_contained" } as never } : {}),
          ...(owner ? { existingThreadHostInstanceId: owner, holdForExistingThread: true } : {}),
        });
        if (!result.ok) return;
        const { host: winner } = result;
        if (contained) {
          expect(winner.isContainedOutpost).toBe(true);
          return;
        }
        if (winner.instanceId === owner) return;
        expect(winner.isContainedOutpost).toBe(false);
        expect(winner.enrolled).toBe(true);
        expect(projectMembers).toContain(winner.instanceId);
      },
    ), { numRuns: PROP_RUNS });
    // Without a shared project the earlier rules stand.
    expect(select([M4]).ok).toBe(true);
    expect(select([{ ...M4, enrolled: true }], { projectMembers: ["m4"] }).ok).toBe(true);
    expect(select([{ ...M4, enrolled: true }], { projectMembers: ["m2"] })).toMatchObject({
      ok: false, blockReason: "hosts_not_accepting_work",
    });
  });

  it("orders any fleet consistently whichever way the hosts arrive", () => {
    fc.assert(fc.property(arbFleet, (fleet) => {
      for (const a of fleet) {
        for (const b of fleet) {
          expect(Math.sign(comparePlacementCandidates(a, b))).toBe(-Math.sign(comparePlacementCandidates(b, a)) + 0);
          for (const c of fleet) {
            if (comparePlacementCandidates(a, b) < 0 && comparePlacementCandidates(b, c) < 0) {
              expect(comparePlacementCandidates(a, c)).toBeLessThan(0);
            }
          }
        }
      }
      const forward = select(fleet);
      const backward = select([...fleet].reverse());
      expect(backward.ok && backward.host.instanceId).toBe(forward.ok && forward.host.instanceId);
    }), { numRuns: PROP_RUNS });
  });

  it("does not treat a missing memory reading as a large machine", () => {
    expect(factoryTaskHeadroom(host("a"))).toBeUndefined();
    const result = select([host("a", { isAlwaysOn: true, isInteractive: false }), M4]);
    expect(result).toMatchObject({ ok: true, host: { instanceId: "m4" } });
  });
});
