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
} from "../factory/factory-federation-placement";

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
      readPeerAvailability: async () => ({ plan: defaultFactoryAvailabilityPlan(), enrolled: true }),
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
      readPeerAvailability: async () => {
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
      readPeerAvailability: async () => {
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
      readPeerAvailability: async () => await answer(),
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
