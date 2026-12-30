import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
import { defaultFactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { createDesktopFactoryFleet, type DesktopFactoryFleetDeps } from "../factory/factory-fleet-wiring";
import { factoryFleetAgentView } from "../factory/factory-fleet-agent-view";
import { describeFactoryPeerInventoryError } from "../factory/factory-setup-inventory";
import { classifyFactoryPeerFailure } from "../factory/factory-federation-placement";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const repository = "github.com/a/b";
type Reach = "ready" | "denied" | "disconnected" | "unsupported" | "stale";

// The directory owns connectivity and version support. Only the current
// request's authenticated reply can confirm access, never a cached plan.
function fixture(clock: ReturnType<typeof createSimulatedClock>, scheduler?: fc.Scheduler) {
  let state: Reach[] = [];
  let listings = 0;
  let visits = 0;
  let calls = 0;
  const fleet = createDesktopFactoryFleet({
    config: { read: () => ({}) },
    service: { evaluateLocalFactoryRefineryAuthority: async () => undefined },
    leaseHeld: () => false,
    federation: {
      knownLocalInstanceId: () => undefined,
      listFactoryPlacementPeers() {
        listings++;
        return state.map((reach, i) => {
          visits++;
          return { instanceId: String(i), label: String(i), effectiveRole: "full",
            status: reach === "disconnected" ? reach : "connected",
            capabilities: [reach === "unsupported" ? "factory_federation_v2" : "factory_federation_v3"] };
        });
      },
      remoteBackend({ instanceId }: { instanceId: string }) {
        return {
          async readFactoryPeerStatus() {
            calls++;
            const answer = state[Number(instanceId)];
            await scheduler?.schedule(Promise.resolve(), instanceId);
            if (answer === "denied") throw Object.assign(new Error(), { code: WireErrorCode.ERR_SCOPE_DENIED });
            return { instanceId: answer === "stale" ? "wrong" : instanceId, instanceLabel: instanceId,
              sampledAt: clock.now(), availability: { plan: defaultFactoryAvailabilityPlan() }, projects: [] };
          },
        };
      },
    },
    now: clock.now,
  } as unknown as DesktopFactoryFleetDeps);

  return {
    fleet,
    work: () => ({ calls, listings, visits }),
    setPeers(peers: Reach[]) {
      state = peers;
      listings = visits = calls = 0;
    },
  };
}

async function replay(rounds: Reach[][], scheduler?: fc.Scheduler) {
  const clock = createSimulatedClock();
  try {
    const { fleet, setPeers, work } = fixture(clock, scheduler);
    for (const state of rounds) {
      setPeers(state);
      let done = false;
      const read = fleet.snapshot([repository]).finally(() => { done = true; });
      if (scheduler) await drainSchedulerUntil(scheduler, () => done);
      const view = factoryFleetAgentView(await read, repository, clock.now());
      expect(view.machines.map(machine => machine.reach)).toEqual(state);
      const { listings, visits, calls } = work();
      expect(calls).toBe(state.filter(reach => reach !== "disconnected" && reach !== "unsupported").length);
      expect({ listings, visits }).toEqual({ listings: 1, visits: state.length });
      clock.advance(100);
    }
  } finally {
    clock.restore();
  }
}

it("reads one directory per refresh and isolates denial, disconnect and reconnect", async () => {
  const clock = createSimulatedClock();
  try {
    const { fleet, setPeers, work } = fixture(clock);
    const rounds: Reach[][] = [["ready", "denied"], ["disconnected", "ready"], ["ready", "unsupported"]];
    const key = "directory:/example/b";
    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [{ key, path: "/example/b", label: "B", repositoryKey: repository }],
      readProject: vi.fn(),
      readLocalItems: vi.fn().mockResolvedValue([{
        projectKey: key, key: "thread:codex:local", title: "Local work", threadRef: "pwragent://thread/codex/local",
        disposition: { lane: "needs_you", reasonRank: 2, pillKind: "blocked", reasonLine: "Commit changes" },
      }]),
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: "1".repeat(40), found: true }),
      readFleet: async repo => await fleet.snapshot([repo]),
      readFocus: () => undefined, sendUiCommand: vi.fn(), readGuards: vi.fn(), resolveDecisionAuthority: vi.fn(),
      invokeFactoryAssessment: vi.fn(), dispatchFollowUp: vi.fn(), mergePullRequest: vi.fn(),
    });
    for (const state of rounds) {
      setPeers(state);
      const response = await handler({
        operation: "read_factory_state", args: { projectKey: key, includeFleet: true }, context: { now: clock.now() },
      });
      expect(response).toMatchObject({ ok: true, data: {
        queue: { needsYou: [{ title: "Local work", tag: "blocked" }] },
        fleet: { machines: state.map((reach, i) => ({ instanceId: String(i), reach })) },
      } });
      expect(work().listings).toBe(1);
    }
  } finally {
    clock.restore();
  }
});

it("does not join a retired request after disconnect and reconnect", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), async scheduler => {
    const clock = createSimulatedClock();
    try {
      const { fleet, setPeers, work } = fixture(clock, scheduler);
      const rounds: Reach[][] = [["denied"], ["disconnected"], ["ready"], ["ready"]];
      // The old request is still pending when the directory observes a
      // disconnect. No refreshed view can join that retired request.
      const attempts: number[] = [];
      const reads = rounds.map(round => {
        setPeers(round);
        const read = fleet.snapshot([repository]);
        attempts.push(work().calls);
        return read;
      });
      let done = false;
      const all = Promise.all(reads).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const results = await all;
      expect(results.slice(1).map(result => result.hosts.map(host => host.reach))).toEqual(rounds.slice(1));
      expect(attempts).toEqual([1, 0, 1, 0]);
    } finally {
      clock.restore();
    }
  }), { numRuns: dstRunCount(4) });
});

it("keeps each machine's reach independent of peer delivery order", async () => {
  const reach = fc.constantFrom<Reach>("ready", "denied", "disconnected", "unsupported", "stale");
  await fc.assert(fc.asyncProperty(fc.array(fc.array(reach, { minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 5 }),
    fc.scheduler(), (rounds, scheduler) => replay(rounds, scheduler)), { numRuns: dstRunCount(5) });
});

it.each([8, 16, 32])("bounds directory work for %i connected machines", async count => {
  await replay([Array<Reach>(count).fill("ready")]);
});

it.each([
  ["ERR_SCOPE_DENIED", "Peer access"],
  ["ERR_AUTH_FAILED", "pairing"],
  ["ERR_PEER_REVOKED", "revoked"],
  ["ERR_LINK_ORIGIN_FENCED", "route"],
] as const)("explains %s without presuming a missing Factory enrollment", (name, reason) => {
  const { reach, detail } = classifyFactoryPeerFailure({ code: WireErrorCode[name] });
  expect(reach).toBe("denied");
  expect(detail).toContain(name);
  expect(detail).toContain(reason);
  const inventory = describeFactoryPeerInventoryError("M2", { code: WireErrorCode[name] });
  expect(inventory).toContain(name);
  expect(inventory).toContain(reason);
});
