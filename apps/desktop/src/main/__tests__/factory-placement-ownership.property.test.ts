import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopPlannedAction,
} from "@pwragent/shared/factory-delivery-loop";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  defaultFactoryAvailabilityPlan,
  type FactoryAvailabilitySnapshot,
} from "@pwragent/shared/factory-availability";
import {
  createFactoryFederationPlacementService,
  FactoryPeerUnsupportedError,
  type FactoryFederationPlacementDeps,
  type FactoryPlacementPeerInfo,
} from "../factory/factory-federation-placement";
import { createDesktopFactoryFleet, placementAvailability, type DesktopFactoryFleetDeps } from "../factory/factory-fleet-wiring";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const PROP_RUNS = Number(process.env.MBT_RUNS ?? 40);
const REPO = "github.com/pwrdrvr/pwragent";
const PROJECT = "directory:/repos/coordinator";
const COORDINATOR = "pwr_00000000-0000-4000-8000-000000000004";
const M2 = "pwr_00000000-0000-4000-8000-000000000002";
const M5 = "pwr_00000000-0000-4000-8000-000000000005";
const FORGOTTEN = "pwr_00000000-0000-4000-8000-00000000000f";

/** An unrecognised instance id is dropped from the link, which would silently make the thread local. */
function ownedThread(instanceId: string): string {
  const url = buildThreadUrl({ backend: "codex", threadId: "owned", instanceId });
  expect(parseThreadUrl(url)?.instanceId).toBe(instanceId);
  return url;
}

type PeerState = {
  instanceId: string;
  status: "connected" | "disconnected";
  hasCheckout: boolean;
};

function makeIssue(overrides: Partial<FactoryDeliveryLoopIssueInput> = {}): FactoryDeliveryLoopIssueInput {
  return {
    id: "item-1",
    key: "PWR-1",
    title: "Work PWR-1",
    state: "todo",
    labels: [],
    updatedAt: 1_790_000_000_000,
    blockedBy: [],
    preflightStatus: "posted",
    attempts: createEmptyDeliveryLoopAttempts(),
    ...overrides,
  };
}

const action = { kind: "dispatch_builder", issueId: "item-1", issueKey: "PWR-1" } as unknown as FactoryDeliveryLoopPlannedAction;

/** A fleet that records every new thread, wherever it starts. */
function makeFleet(peers: PeerState[], overrides: Partial<FactoryFederationPlacementDeps> = {}) {
  const starts: string[] = [];
  const reuses: string[] = [];
  const deps: FactoryFederationPlacementDeps = {
    localIdentity: () => ({
      instanceId: COORDINATOR,
      instanceLabel: "Coordinator",
      machineId: "hw-coordinator",
      isOutpost: false,
      effectiveRole: "full",
      isContainedOutpost: false,
      isAlwaysOn: false,
      isInteractive: true,
    }),
    resolveRepositoryKey: async () => REPO,
    evaluateRefineryAuthority: async () => ({ authorized: true, epoch: 1 }) as never,
    readDeliveryLoopConfig: () => undefined,
    listPersistedIssues: () => [],
    listPlacementPeers: () => peers.map((peer) => ({
      instanceId: peer.instanceId,
      label: peer.instanceId,
      status: peer.status,
      machineId: `hw-${peer.instanceId}`,
      capabilities: ["turn_control", "thread_navigation"],
      isOutpost: false,
      effectiveRole: "full",
      isContainedOutpost: false,
      isAlwaysOn: false,
      isInteractive: true,
    })) as never,
    discoverPeerProject: async (instanceId) => (
      peers.find((peer) => peer.instanceId === instanceId)?.hasCheckout
        ? { ownerProjectKey: `directory:/repos/${instanceId}` }
        : undefined
    ),
    dispatchLocal: async (request) => {
      (request.existingThreadId ? reuses : starts).push(COORDINATOR);
      return { threadId: request.existingThreadId ?? "local-thread" };
    },
    dispatchRemote: async (request) => {
      (request.existingThreadId ? reuses : starts).push(request.instanceId);
      return {
        threadId: request.existingThreadId
          ?? buildThreadUrl({ backend: "codex", threadId: "remote-thread", instanceId: request.instanceId }),
      };
    },
    readLocalTaskStatus: async () => undefined,
    readRemoteTaskStatus: async () => undefined,
    interruptLocalThread: async () => undefined,
    interruptRemoteThread: async () => undefined,
    cleanupLocalWorktree: async () => undefined,
    cleanupRemoteWorktree: async () => undefined,
    ...overrides,
  };
  return { service: createFactoryFederationPlacementService(deps), starts, reuses };
}

const dispatchInput = (issue: FactoryDeliveryLoopIssueInput, existingThreadId?: string) => ({
  projectKey: PROJECT,
  projectDir: "/repos/coordinator",
  workMode: "worktree" as const,
  prompt: "Do the work.",
  issue,
  action,
  ...(existingThreadId ? { existingThreadId } : {}),
});

const arbPeer = (instanceId: string): fc.Arbitrary<PeerState> => fc.record({
  instanceId: fc.constant(instanceId),
  status: fc.constantFrom<PeerState["status"]>("connected", "disconnected"),
  hasCheckout: fc.boolean(),
});

describe("Factory placement ownership", () => {
  it("never starts a second thread while an unreachable machine may still own the item", async () => {
    await fc.assert(fc.asyncProperty(
      fc.tuple(arbPeer(M2), arbPeer(M5)),
      fc.constantFrom(M2, M5, FORGOTTEN),
      async (peers, owner) => {
        const fleet = makeFleet([...peers]);
        const threadRef = ownedThread(owner);
        const result = await fleet.service.dispatchThread(
          dispatchInput(makeIssue({ owningThreadId: threadRef }), threadRef),
        );
        const ownerState = peers.find((peer) => peer.instanceId === owner);
        if (ownerState?.status === "connected") return;
        expect(fleet.starts).toEqual([]);
        expect(result).toMatchObject({
          placed: false,
          blockReason: "owning_host_unavailable",
          // The operator can only take the item over from the machine named here.
          heldBy: { instanceId: owner },
        });
      },
    ), {
      numRuns: PROP_RUNS,
      examples: [[
        [
          { instanceId: M2, status: "connected", hasCheckout: true },
          { instanceId: M5, status: "disconnected", hasCheckout: true },
        ],
        M5,
      ]],
    });
  });

  it("moves the item only when the operator names the machine being taken over", async () => {
    const peers: PeerState[] = [
      { instanceId: M2, status: "connected", hasCheckout: true },
      { instanceId: M5, status: "disconnected", hasCheckout: true },
    ];
    const threadRef = ownedThread(M5);
    for (const [takeoverFromInstanceId, moved] of [[M5, true], [M2, false]] as const) {
      const fleet = makeFleet(peers);
      const result = await fleet.service.dispatchThread(dispatchInput(makeIssue({
        owningThreadId: threadRef,
        placementOverride: { executionTarget: "any", takeoverFromInstanceId },
      }), threadRef));
      expect(result.placed).toBe(moved);
      expect(fleet.starts).toHaveLength(moved ? 1 : 0);
    }
  });
});

const federationError = (code: string): Error => Object.assign(new Error(code), { code });
const GiB = 1024 ** 3;

describe("Factory placement machine states", () => {
  const connected: PeerState = { instanceId: M2, status: "connected", hasCheckout: true };

  it("never treats cached enrollment as permission for legacy dispatch after a directory loss", async () => {
    const fleet = makeFleet([connected], {
      projectMembers: () => [M2],
      peerAvailabilityFor: () => async () => ({ plan: defaultFactoryAvailabilityPlan(), enrolled: true }),
      settleRemoteDispatch: async () => { throw new Error("No outstanding dispatch"); },
    });
    await fleet.service.listPlacementHosts(PROJECT);
    const result = await fleet.service.dispatchThread(dispatchInput(makeIssue({
      placementOverride: { executionTarget: "peer", pinnedInstanceId: M2 },
    })));
    expect(result.placed).toBe(false);
    expect(fleet.starts).toEqual([]);
  });

  it.each([
    ["disconnected", { ...connected, status: "disconnected" as const }, undefined],
    ["unsupported", connected, new FactoryPeerUnsupportedError()],
    ["unsupported", connected, federationError("method_not_found")],
    ["denied", connected, federationError("capability_denied")],
    ["denied", connected, federationError("forbidden")],
    ["stale", connected, federationError("timeout")],
    ["no_checkout", { ...connected, hasCheckout: false }, undefined],
    ["ready", connected, undefined],
  ] as const)("reports %s and dispatches only when ready", async (reach, peer, failure) => {
    const fleet = makeFleet([peer], failure
      ? { discoverPeerProject: async () => { throw failure; } }
      : {});
    const host = (await fleet.service.listPlacementHosts(PROJECT)).find((entry) => entry.instanceId === M2);
    expect(host?.reach).toBe(reach);
    expect(Boolean(host?.reachDetail)).toBe(reach !== "ready");

    const result = await fleet.service.dispatchThread(dispatchInput(makeIssue({
      placementOverride: { executionTarget: "peer", pinnedInstanceId: M2 },
    })));
    expect(result.placed).toBe(reach === "ready");
    expect(fleet.starts).toEqual(reach === "ready" ? [M2] : []);
    expect(result.explanations?.find((entry) => entry.instanceId === M2)?.outcome)
      .toBe(reach === "ready" ? "selected" : "excluded");
  });

  it("asks a failing machine once for a burst of items", async () => {
    let asked = 0;
    const fleet = makeFleet([connected], {
      discoverPeerProject: async () => {
        asked += 1;
        throw federationError("timeout");
      },
    });
    for (let index = 0; index < 5; index += 1) await fleet.service.listPlacementHosts(PROJECT);
    expect(asked).toBe(1);
  });

  it("asks a machine that does not report its availability once for a burst of items", async () => {
    let asked = 0;
    const fleet = makeFleet([connected], {
      peerAvailabilityFor: () => async () => {
        asked += 1;
        throw federationError("timeout");
      },
    });
    for (let index = 0; index < 5; index += 1) {
      const host = (await fleet.service.listPlacementHosts(PROJECT)).find((entry) => entry.instanceId === M2);
      expect(host?.availability?.state).toBe("draining");
    }
    expect(asked).toBe(1);
  });

  it("asks a machine that does not confirm dispatches once for a burst of items", async () => {
    let asked = 0;
    const fleet = makeFleet([connected], {
      dispatchIntents: {
        read: (projectKey, issueId) => ({
          projectKey, issueId, dispatchKey: `key-${issueId}`, hostInstanceId: M2, action: "dispatch_implement",
          workMode: "worktree", settleable: true,
        }) as never,
        save: () => undefined,
        clear: () => undefined,
      },
      settleRemoteDispatch: async () => {
        asked += 1;
        throw federationError("timeout");
      },
    });
    for (let index = 0; index < 5; index += 1) {
      expect(await fleet.service.dispatchThread(dispatchInput(makeIssue({ id: `item-${index}` }))))
        .toMatchObject({ placed: false, blockReason: "dispatch_unconfirmed" });
    }
    expect(asked).toBe(1);
  });

  it("asks again after the clock was set back", async () => {
    let at = 1_790_000_000_000;
    const asked = { project: 0, load: 0, availability: 0 };
    const fleet = makeFleet([connected], {
      now: () => at,
      discoverPeerProject: async () => {
        asked.project += 1;
        return { ownerProjectKey: "directory:/repos/m2" };
      },
      probePeerLoadStatus: async () => {
        asked.load += 1;
        return undefined;
      },
      peerAvailabilityFor: () => async () => {
        asked.availability += 1;
        return undefined;
      },
    });
    await fleet.service.listPlacementHosts(PROJECT);
    at -= 6 * 60 * 60_000;
    await fleet.service.listPlacementHosts(PROJECT);
    expect(asked).toEqual({ project: 2, load: 2, availability: 2 });
  });

  it("prefers the machine with more measured memory", async () => {
    const memory: Record<string, number> = { [M2]: 40, [M5]: 90 };
    const fleet = makeFleet([
      connected,
      { instanceId: M5, status: "connected", hasCheckout: true },
    ], {
      probeLocalLoadStatus: async () => ({ cpuCount: 10, availableMemoryBytes: 9 * GiB, totalMemoryBytes: 32 * GiB }),
      probePeerLoadStatus: async (instanceId) => ({
        cpuCount: 12,
        availableMemoryBytes: memory[instanceId]! * GiB,
        totalMemoryBytes: 128 * GiB,
      }),
    });
    await fleet.service.dispatchThread(dispatchInput(makeIssue()));
    expect(fleet.starts).toEqual([M5]);
  });

  it("keeps a machine's last plan through silence and disconnection, and never assumes it is willing", async () => {
    let at = 1_790_000_000_000;
    let peerStatus: PeerState["status"] = "connected";
    let answer: () => Promise<FactoryAvailabilitySnapshot | undefined> = async () => {
      throw federationError("timeout");
    };
    const peer: PeerState = { ...connected };
    const fleet = makeFleet([peer], {
      now: () => at,
      peerAvailabilityFor: () => async () => await answer(),
    });
    const read = async () => {
      at += 60_000;
      peer.status = peerStatus;
      return (await fleet.service.listPlacementHosts(PROJECT))
        .find((entry) => entry.instanceId === M2)?.availability;
    };
    expect((await read())?.state).toBe("draining");
    answer = async () => ({ plan: { ...defaultFactoryAvailabilityPlan(), mode: "unavailable" } });
    expect((await read())?.state).toBe("unavailable");
    answer = async () => { throw federationError("timeout"); };
    expect((await read())?.state).toBe("unavailable");
    peerStatus = "disconnected";
    expect((await read())?.state).toBe("unavailable");
    peerStatus = "connected";
    answer = async () => undefined;
    expect(await read()).toBeUndefined();
  });
});

function placementDirectory(ids: string[], scheduler?: fc.Scheduler) {
  const disconnected = new Set<string>();
  const unavailable = new Set<string>();
  const legacy = new Set<string>();
  const silent = new Set<string>();
  const enrolled = new Set<string>();
  const machines = new Map<string, string>();
  const work = { listings: 0, visits: 0, requests: 0 };
  function listPlacementPeers(): FactoryPlacementPeerInfo[] {
    work.listings++;
    return ids.map((instanceId) => {
      work.visits++;
      return {
        instanceId, label: instanceId, machineId: machines.get(instanceId) ?? `hw-${instanceId}`,
        status: disconnected.has(instanceId) ? "disconnected" : "connected",
        // A migrated peer keeps its saved v2 permissions when its v3 self row disappears.
        capabilities: ["turn_control", "thread_navigation", "factory_federation_v2",
          ...(legacy.has(instanceId) ? [] : ["factory_federation_v3"])],
        effectiveRole: "full", isContainedOutpost: false, isOutpost: false, isAlwaysOn: false, isInteractive: true,
      };
    });
  }
  const fleet = createDesktopFactoryFleet({
    config: { read: () => ({}) },
    service: {},
    federation: {
      listFactoryPlacementPeers: listPlacementPeers,
      remoteBackend({ instanceId }: { instanceId: string }) {
        return {
          async readFactoryPeerStatus() {
            work.requests++;
            if (silent.has(instanceId)) throw federationError("timeout");
            const mode = unavailable.has(instanceId) ? "unavailable" : "available";
            await scheduler?.schedule(Promise.resolve(), instanceId);
            return {
              instanceId, instanceLabel: instanceId, sampledAt: Date.now(), projects: [],
              availability: { plan: { ...defaultFactoryAvailabilityPlan(), mode } },
              ...(enrolled.has(instanceId) ? { enrollment: { grants: [], dailySpendUsd: 0 } } : {}),
            };
          },
        };
      },
    },
    now: Date.now,
  } as unknown as DesktopFactoryFleetDeps);
  const { service, starts, reuses } = makeFleet([], {
    listPlacementPeers,
    discoverPeerProject: async () => ({ ownerProjectKey: PROJECT }),
    peerAvailabilityFor: placementAvailability(fleet),
    settleRemoteDispatch: async () => { throw new Error("No outstanding dispatch"); },
    probePeerLoadStatus: async (id) => ({
      cpuCount: 12, availableMemoryBytes: (id === M5 ? 90 : 40) * GiB, totalMemoryBytes: 128 * GiB,
    }),
  });
  return {
    work, disconnected, unavailable, legacy, silent, enrolled, machines, starts, reuses,
    resume: (id: string) => {
      const thread = ownedThread(id);
      return service.dispatchThread(dispatchInput(makeIssue({ owningThreadId: thread }), thread));
    },
    discover: () => service.discoverCandidates({ projectKey: PROJECT, repositoryKey: REPO }),
    dispatch: () => service.dispatchThread(dispatchInput(makeIssue({ placementOverride: { executionTarget: "peer" } }))),
  };
}

it.each([8, 16, 32])("visits %i directory rows once in cold placement discovery", async count => {
  const ids = Array.from({ length: count }, (_, i) => `peer-${i}`);
  const { discover, work } = placementDirectory(ids);
  const candidates = await discover();
  expect(candidates.slice(1).map(peer => peer.availability?.state)).toEqual(ids.map(() => "accepting"));
  expect(work).toEqual({ listings: 1, visits: count, requests: count });
});

it("skips an unavailable M5 between two reachable peers and rechecks the chosen peer before dispatch", async () => {
  const fleet = placementDirectory([M2, M5, FORGOTTEN]);
  fleet.unavailable.add(M5);
  expect((await fleet.dispatch()).placed).toBe(true);
  expect(fleet.starts).toHaveLength(1);
  expect([M2, FORGOTTEN]).toContain(fleet.starts[0]);
  expect(fleet.work.listings).toBe(2);
});

it("refreshes only the reconnected peer's plan inside the availability TTL", async () => {
  const fleet = placementDirectory([M2, M5]);
  await fleet.discover();
  fleet.disconnected.add(M5);
  await fleet.discover();
  fleet.unavailable.add(M5);
  fleet.disconnected.clear();
  expect((await fleet.discover()).at(-1)?.availability?.state).toBe("unavailable");
  expect(fleet.work.requests).toBe(3);
});

it("does not reuse a legacy peer's missing plan once it can report availability", async () => {
  const fleet = placementDirectory([M5]);
  fleet.legacy.add(M5);
  expect((await fleet.discover()).at(-1)?.availability).toBeUndefined();
  expect(fleet.work.requests).toBe(0);
  fleet.legacy.clear();
  fleet.unavailable.add(M5);
  expect((await fleet.discover()).at(-1)?.availability?.state).toBe("unavailable");
});

it("continues to support a peer that has only advertised legacy dispatch", async () => {
  const fleet = placementDirectory([M2]);
  fleet.legacy.add(M2);
  expect((await fleet.dispatch()).placed).toBe(true);
  expect(fleet.starts).toEqual([M2]);
});

it.each(["available", "unavailable"])("never starts legacy work after an %s v3 owner loses support", async mode => {
  const fleet = placementDirectory([M5]);
  if (mode === "unavailable") fleet.unavailable.add(M5);
  await fleet.discover();
  fleet.legacy.add(M5);
  expect((await fleet.dispatch()).placed).toBe(false);
  expect(fleet.starts).toEqual([]);
  const downgraded = (await fleet.discover()).at(-1);
  expect(downgraded?.requiresKeyedDispatch).toBe(true);
  if (mode === "unavailable") expect(downgraded?.availability?.state).toBe("unavailable");
  fleet.legacy.clear();
  fleet.unavailable.clear();
  expect((await fleet.dispatch()).placed).toBe(true);
  expect(fleet.work.requests).toBe(2);
});

it.each([M5, M2])("keeps an unavailable machine closed to existing work on %s after a silent reconnect", async owner => {
  const fleet = placementDirectory([M2, M5]);
  fleet.machines.set(M2, "shared");
  fleet.machines.set(M5, "shared");
  fleet.enrolled.add(M5);
  fleet.unavailable.add(M5);
  expect((await fleet.discover()).at(-1)?.enrolled).toBe(true);
  fleet.disconnected.add(M5);
  await fleet.discover();
  fleet.disconnected.clear();
  fleet.silent.add(M5);
  expect((await fleet.resume(owner)).placed).toBe(false);
  expect(fleet.reuses).toEqual([]);
  expect((await fleet.discover()).at(-1)).toMatchObject({ enrolled: false, availability: { state: "unavailable" } });
  expect(fleet.work.requests).toBe(3);
});

it("does not carry willingness or enrollment through a silent reconnect", async () => {
  const fleet = placementDirectory([M5]);
  fleet.enrolled.add(M5);
  await fleet.discover();
  fleet.disconnected.add(M5);
  await fleet.discover();
  fleet.disconnected.clear();
  fleet.silent.add(M5);
  expect((await fleet.discover()).at(-1)).toMatchObject({ enrolled: false, availability: { state: "draining" } });
  expect((await fleet.dispatch()).placed).toBe(false);
});

it("refuses to dispatch when the selected peer disconnects during discovery", async () => {
  const scheduler = fc.schedulerFor([1]);
  const fleet = placementDirectory([M2], scheduler);
  const dispatch = fleet.dispatch();
  await drainSchedulerUntil(scheduler, () => fleet.work.requests === 1);
  fleet.disconnected.add(M2);
  await scheduler.waitOne();
  expect(await dispatch).toMatchObject({ placed: false, blockReason: "hosts_not_accepting_work" });
  expect(fleet.starts).toEqual([]);
});

async function replayReconnect(scheduler: fc.Scheduler, removed: boolean) {
  const clock = createSimulatedClock();
  try {
    const ids = [M5];
    const fleet = placementDirectory(ids, scheduler);
    const old = fleet.discover();
    await drainSchedulerUntil(scheduler, () => fleet.work.requests === 1);
    if (removed) ids.pop();
    else fleet.disconnected.add(M5);
    await fleet.discover();
    if (removed) ids.push(M5);
    fleet.disconnected.clear();
    fleet.unavailable.add(M5);
    let done = false;
    const reads = Promise.all([old, fleet.discover()]).finally(() => { done = true; });
    // Let both requests reach the transport before choosing a delivery order.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(scheduler.count()).toBe(2);
    await drainSchedulerUntil(scheduler, () => done);
    const [, fresh] = await reads;
    expect(fresh.at(-1)?.availability?.state).toBe("unavailable");
    expect((await fleet.discover()).at(-1)?.availability?.state).toBe("unavailable");
    expect(fleet.work.requests).toBe(2);
  } finally {
    clock.restore();
  }
}

it("cannot join a retired availability request after a disconnect", () =>
  replayReconnect(fc.schedulerFor([1, 2]), false));

it("cannot publish a late availability answer across a reconnect", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), replayReconnect), { numRuns: dstRunCount(5) });
});
