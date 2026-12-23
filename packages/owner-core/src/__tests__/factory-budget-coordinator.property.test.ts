import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { factoryFleetWorkflowKey, type FactoryBudgetShare, type FactoryFleetWorkflow } from "@pwragent/shared/factory-fleet";
import {
  createFactoryBudgetCoordinator, factoryBudgetShareApplies, retireFactoryBudgetShare, type FactoryBudgetCoordinatorPorts,
} from "../factory-budget-coordinator";
import { compareFactoryFleetWorkflows, newestFactoryFleetWorkflow, planFactoryBudgetShares } from "../factory-fleet";

const PROP_RUNS = Number(process.env.MBT_RUNS ?? 100);
const REPO = "github.com/acme/widget";
const IDS = ["m2", "m4", "m5"] as const;
type Id = (typeof IDS)[number];
type Fault = "ok" | "lose_request" | "lose_reply" | "delay";

interface Owner {
  workflow: FactoryFleetWorkflow;
  share?: FactoryBudgetShare;
  used: number;
  online: boolean;
}

interface Late {
  to: Id;
  share: FactoryBudgetShare;
  replacesSequence: number;
  workflowKey: string;
}

/** A small fleet whose network can lose a request, lose a reply, or deliver a request much later. */
function makeFleet(budget: number, members: readonly Id[] = IDS) {
  let clock = 1_000;
  let edits = 0;
  let ceiling = budget;
  let faults: Fault[] = [];
  let pauses: number[] = [];
  const late: Late[] = [];
  const makeWorkflow = (revision: number, next: readonly string[], dailyBudgetUsd: number): FactoryFleetWorkflow => ({
    repositoryKey: REPO, revision, updatedAt: ++edits, updatedByInstanceId: "m4", members: [...next], grants: [],
    dailyBudgetUsd,
  });
  const first = makeWorkflow(1, members, budget);
  const owners = Object.fromEntries(IDS.map((id) => [id, { workflow: first, used: 0, online: true }])) as Record<Id, Owner>;
  const isMember = (id: Id) => owners[id].workflow.members.includes(id);
  const total = () => IDS.reduce((sum, id) => sum + Math.max(owners[id].share?.usd ?? 0, owners[id].used), 0);
  // A lower ceiling binds at once. What was already given out can only shrink towards it.
  let allowed = budget;
  const check = () => {
    expect(Math.round(total() * 100)).toBeLessThanOrEqual(Math.round(allowed * 100));
    allowed = Math.max(ceiling, total());
  };

  /** Lets two coordinators interleave. */
  async function pause(): Promise<void> {
    for (let count = pauses.shift() ?? 0; count > 0; count -= 1) await Promise.resolve();
  }

  /** What an owner does with a workflow: keep the newer one, and give the share up on leaving. */
  function store(id: Id, workflow: FactoryFleetWorkflow): void {
    const owner = owners[id];
    if (compareFactoryFleetWorkflows(workflow, owner.workflow) > 0) owner.workflow = workflow;
    if (!isMember(id)) owner.share = retireFactoryBudgetShare(owner.share);
  }

  function deliver({ to, ...request }: Late): void {
    const owner = owners[to];
    if (factoryBudgetShareApplies(request, owner, to)) owner.share = request.share;
    check();
  }

  /** The coordinator runs on one of the machines and starts from the workflow stored there. */
  function coordinator(self: Id, epoch: number) {
    const ports: FactoryBudgetCoordinatorPorts = {
      readAuthority: async () => ({ workflow: owners[self].workflow, epoch, coordinatorId: self }),
      readHosts: async (workflow) => {
        await pause();
        const online = IDS.filter((id) => id === self || (owners[id].online && owners[self].online));
        const newest = newestFactoryFleetWorkflow(online.map((id) => owners[id].workflow))!;
        if (compareFactoryFleetWorkflows(newest, workflow) > 0) {
          store(self, newest);
          return undefined;
        }
        for (const id of online) store(id, workflow);
        return IDS.map((instanceId) => {
          const reachable = online.includes(instanceId);
          const member = workflow.members.includes(instanceId);
          const { used, share } = owners[instanceId];
          return {
            instanceId, reachable, member, eligible: reachable && member, usedUsd: reachable ? used : 0,
            ...(reachable && share ? { share } : {}),
          };
        }).filter((reading) => reading.member || !reading.reachable || reading.share);
      },
      sendShare: async (to, share, replacesSequence, workflow) => {
        const id = to as Id;
        const message = { to: id, share, replacesSequence, workflowKey: factoryFleetWorkflowKey(workflow) };
        await pause();
        const fault = faults.shift() ?? "ok";
        if (id !== self && (!owners[id].online || !owners[self].online || fault === "lose_request")) return undefined;
        if (id !== self && fault === "delay") {
          late.push(message);
          return undefined;
        }
        deliver(message);
        const { share: answer, used: usedUsd } = owners[id];
        await pause();
        return id !== self && fault === "lose_reply" ? undefined : { share: answer!, usedUsd };
      },
      now: () => clock += 7,
    };
    return createFactoryBudgetCoordinator(ports);
  }

  return {
    owners, late, store, deliver, check, coordinator,
    shares: () => IDS.map((id) => owners[id].share?.usd ?? 0),
    setFaults: (next: Fault[], waits: number[] = []) => {
      faults = [...next];
      pauses = [...waits];
    },
    tick: (ms: number) => { clock = Math.max(1, clock + ms); },
    /** Adds or removes one machine, or edits the ceiling there. The edit needs its answer. The others may miss it. */
    toggleMember(id: Id, told: readonly Id[], usd?: number) {
      if (!owners[id].online) return;
      const online = IDS.filter((entry) => owners[entry].online);
      const base = newestFactoryFleetWorkflow(online.map((entry) => owners[entry].workflow))!;
      const next = usd === undefined
        ? makeWorkflow(base.revision + 1, base.members.includes(id)
          ? base.members.filter((entry) => entry !== id) : [...base.members, id].sort(), base.dailyBudgetUsd)
        : makeWorkflow(base.revision + 1, base.members, usd);
      ceiling = Math.max(...IDS.map((entry) => owners[entry].workflow.dailyBudgetUsd), next.dailyBudgetUsd);
      allowed = Math.max(ceiling, total());
      for (const entry of online) if (entry === id || told.includes(entry)) store(entry, next);
    },
  };
}

const idArb = fc.constantFrom(...IDS);
const faultArb = fc.constantFrom<Fault>("ok", "ok", "lose_request", "lose_reply", "delay");
const stepArb = fc.oneof(
  {
    arbitrary: fc.record({ kind: fc.constant("run" as const), who: fc.nat(1), faults: fc.array(faultArb, { maxLength: 6 }) }),
    weight: 5,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("both" as const), faults: fc.array(faultArb, { maxLength: 6 }),
      waits: fc.array(fc.nat(12), { maxLength: 24 }),
    }),
    weight: 2,
  },
  { arbitrary: fc.record({ kind: fc.constant("toggle" as const), id: idArb }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant("member" as const), id: idArb, told: fc.subarray([...IDS]) }), weight: 3 },
  fc.record({
    kind: fc.constant("budget" as const), id: idArb, told: fc.subarray([...IDS]),
    usd: fc.integer({ min: 0, max: 500 }).map((value) => value / 10),
  }),
  { arbitrary: fc.record({ kind: fc.constant("late" as const), index: fc.nat(9) }), weight: 3 },
  fc.record({ kind: fc.constant("spend" as const), id: idArb, part: fc.double({ min: 0, max: 1, noNaN: true }) }),
  // The next coordinator's clock can be behind.
  fc.record({ kind: fc.constant("clock" as const), ms: fc.integer({ min: -500, max: 500 }) }),
  fc.record({ kind: fc.constant("restart" as const), who: fc.nat(1) }),
);

describe("Factory budget shares", () => {
  it("never let the machines spend more than the project's ceiling", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 500 }).map((value) => value / 10),
      fc.subarray([...IDS], { minLength: 1 }),
      fc.array(stepArb, { minLength: 8, maxLength: 30 }),
      async (budget, members, steps) => {
        const fleet = makeFleet(budget, members);
        // The first can be cut off and not know that the second replaced it.
        const make = [() => fleet.coordinator("m4", 1), () => fleet.coordinator("m2", 2)];
        const coordinators = make.map((create) => create());
        for (const step of steps) {
          if (step.kind === "run") {
            fleet.setFaults(step.faults);
            await coordinators[step.who]!.run(REPO);
          } else if (step.kind === "both") {
            fleet.setFaults(step.faults, step.waits);
            await Promise.all(coordinators.map((entry) => entry.run(REPO)));
          } else if (step.kind === "toggle") fleet.owners[step.id].online = !fleet.owners[step.id].online;
          else if (step.kind === "member") fleet.toggleMember(step.id, step.told);
          else if (step.kind === "budget") fleet.toggleMember(step.id, step.told, step.usd);
          else if (step.kind === "late") {
            const [message] = fleet.late.splice(step.index % Math.max(1, fleet.late.length), 1);
            if (message) fleet.deliver(message);
          } else if (step.kind === "spend") {
            // An owner reserves only below its own share.
            const owner = fleet.owners[step.id];
            owner.used += Math.floor(Math.max(0, (owner.share?.usd ?? 0) - owner.used) * step.part * 100) / 100;
          } else if (step.kind === "clock") fleet.tick(step.ms);
          else coordinators[step.who] = make[step.who]!();
          fleet.check();
        }
        // Once every machine answers, only money that is already gone may exceed the newest budget.
        for (const id of IDS) fleet.owners[id].online = true;
        fleet.setFaults([]);
        await coordinators[1]!.run(REPO);
        fleet.check();
        const owners = IDS.map((id) => fleet.owners[id]);
        const spent = owners.reduce((sum, owner) => sum + owner.used, 0);
        const mayStillSpend = owners.reduce((sum, owner) => sum + Math.max(0, (owner.share?.usd ?? 0) - owner.used), 0);
        const newest = newestFactoryFleetWorkflow(owners.map((owner) => owner.workflow))!.dailyBudgetUsd;
        expect(mayStillSpend).toBeLessThanOrEqual(Math.max(0, newest - spent) + 0.001);
      },
    ), { numRuns: PROP_RUNS });
  });

  it("settles on equal parts of what is left after money already spent", () => {
    const usd = (max: number) => fc.integer({ min: 0, max: max * 100 }).map((value) => value / 100);
    fc.assert(fc.property(
      usd(40),
      fc.array(fc.record({ eligible: fc.boolean(), heldUsd: usd(30), usedUsd: usd(30) }), { minLength: 1, maxLength: 5 }),
      (budget, machines) => {
        const hosts = machines.map((machine, index) => ({ ...machine, instanceId: `host-${index}`, confirmed: true }));
        let rounds = 0;
        for (let changes = planFactoryBudgetShares(budget, hosts); changes.length; changes = planFactoryBudgetShares(budget, hosts)) {
          expect(rounds += 1).toBeLessThan(10);
          for (const change of changes) hosts.find((host) => host.instanceId === change.instanceId)!.heldUsd = change.usd;
        }
        const spent = hosts.reduce((sum, host) => sum + host.usedUsd, 0);
        const left = Math.max(0, budget - spent);
        const mayStillSpend = hosts.reduce((sum, host) => sum + Math.max(0, host.heldUsd - host.usedUsd), 0);
        expect(mayStillSpend).toBeLessThanOrEqual(left + 0.001);
        const sharers = hosts.filter((host) => host.eligible);
        // Nothing stays unused, apart from the cents that do not divide.
        if (sharers.length) expect(mayStillSpend).toBeGreaterThanOrEqual(left - sharers.length / 100 - 0.001);
        // Whoever can still spend has the same share as the others who can.
        const open = sharers.filter((host) => host.heldUsd > host.usedUsd + 0.001).map((host) => host.heldUsd);
        if (open.length) expect(Math.max(...open) - Math.min(...open)).toBeLessThan(0.011);
      },
    ), { numRuns: PROP_RUNS });
  });

  it("counts what one machine spent above its part when the budget is lowered", async () => {
    const fleet = makeFleet(30);
    const coordinator = fleet.coordinator("m4", 1);
    await coordinator.run(REPO);
    fleet.owners.m2.used = 10;
    fleet.toggleMember("m4", IDS, 12);
    await coordinator.run(REPO);
    // 10 of 12 is gone, so the other two divide 2. An equal split of 12 would let them reach 18.
    expect(Object.fromEntries(IDS.map((id) => [id, fleet.owners[id].share?.usd]))).toEqual({ m4: 1, m2: 10, m5: 1 });
  });

  it("divides the ceiling once every machine confirmed", async () => {
    const fleet = makeFleet(30);
    await fleet.coordinator("m4", 1).run(REPO);
    expect(fleet.shares()).toEqual([10, 10, 10]);
  });

  it("ignores a replaced coordinator's late message even when its clock was ahead", async () => {
    const fleet = makeFleet(30, ["m5"]);
    fleet.setFaults(["ok", "delay"]);
    await fleet.coordinator("m4", 1).run(REPO);
    expect(fleet.late).toMatchObject([{ share: { usd: 30 } }]);
    fleet.toggleMember("m2", IDS);
    fleet.toggleMember("m4", IDS);
    fleet.tick(-900);
    await fleet.coordinator("m2", 2).run(REPO);
    expect(fleet.shares()).toEqual([10, 10, 10]);
    fleet.deliver(fleet.late[0]!);
    expect(fleet.shares()).toEqual([10, 10, 10]);
  });

  it("does not bring back the share of a machine that left and joined again", async () => {
    const fleet = makeFleet(30, ["m4", "m5"]);
    await fleet.coordinator("m4", 1).run(REPO);
    const old = fleet.owners.m4.share!;
    fleet.toggleMember("m4", IDS);
    await fleet.coordinator("m2", 2).run(REPO);
    expect(fleet.shares()).toEqual([0, 0, 30]);
    fleet.toggleMember("m4", IDS);
    fleet.deliver({
      to: "m4", replacesSequence: old.sequence, workflowKey: factoryFleetWorkflowKey(fleet.owners.m4.workflow),
      share: { ...old, refineryEpoch: 2, sequence: 90_000 },
    });
    expect(fleet.shares()).toEqual([0, 0, 30]);
  });

  it("gives nothing out twice when two cut-off machines each add themselves", async () => {
    const fleet = makeFleet(10, ["m5"]);
    fleet.toggleMember("m5", []);
    fleet.toggleMember("m2", []);
    fleet.owners.m2.online = false;
    fleet.toggleMember("m4", []);
    fleet.owners.m4.online = false;
    await Promise.all([fleet.coordinator("m4", 1).run(REPO), fleet.coordinator("m2", 2).run(REPO)]);
    expect(fleet.shares()).toEqual([0, 0, 0]);
  });

  it("still counts what a machine spent before it left", async () => {
    const fleet = makeFleet(20, ["m2", "m5"]);
    const coordinator = fleet.coordinator("m4", 1);
    await coordinator.run(REPO);
    fleet.owners.m2.used = 4;
    fleet.toggleMember("m2", []);
    await coordinator.run(REPO);
    expect(fleet.shares()).toEqual([0, 0, 16]);
  });

  it("gives an offline machine's part to nobody", async () => {
    const fleet = makeFleet(30);
    const coordinator = fleet.coordinator("m4", 1);
    await coordinator.run(REPO);
    fleet.owners.m5.online = false;
    await coordinator.run(REPO);
    await fleet.coordinator("m2", 2).run(REPO);
    expect(fleet.shares()).toEqual([10, 10, 10]);
  });

  it("keeps the other machines working when the coordinator itself goes offline", async () => {
    const fleet = makeFleet(30);
    await fleet.coordinator("m4", 1).run(REPO);
    fleet.owners.m4.online = false;
    const next = fleet.coordinator("m2", 2);
    await next.run(REPO);
    expect(fleet.shares()).toEqual([10, 10, 10]);
    // The M4's part is free only when it is back and gave it up.
    fleet.owners.m4.online = true;
    fleet.toggleMember("m4", IDS);
    await next.run(REPO);
    expect(fleet.shares()).toEqual([15, 0, 15]);
  });
});
