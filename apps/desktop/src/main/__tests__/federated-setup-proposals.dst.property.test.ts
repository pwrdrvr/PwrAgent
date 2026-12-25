import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type {
  SetupProposal,
  SetupProposalDecideResponse,
  SetupProposalDecision,
  SetupProposalListResponse,
} from "@pwragent/shared/setup-proposal";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FederatedSetupProposals,
  type FederatedSetupPeer,
} from "../factory/federated-setup-proposals";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
  SimulatedEnvelopeQueue,
} from "./helpers/dst-kit";

type FakeOwnerState = {
  id: string;
  label: string;
  connected: boolean;
  canDecide: boolean;
  clockOffsetMs: number;
  proposals: SetupProposal[];
  failNextList: boolean;
};

function makeProposal(input: {
  id: string;
  ownerId: string;
  ownerLabel: string;
  version: number;
  status: SetupProposal["status"];
  createdAt: number;
  expiresAt: number;
  originTitle?: string;
  approvedGrants?: SetupProposal["approvedGrants"];
  readbackAt?: number;
  closedAt?: number;
}): SetupProposal {
  return {
    id: input.id,
    version: input.version,
    origin: { backend: "codex", threadId: `thread-${input.ownerId}-${input.id}` },
    originTitle: input.originTitle ?? `Setup ${input.id}`,
    agent: null,
    plan: {
      instanceId: input.ownerId,
      instanceLabel: input.ownerLabel,
      projectKey: `directory:/tmp/${input.ownerId}/repo`,
      revision: "rev-1",
      head: "head-1",
      changes: [{ grant: "pr_late", setting: "factory.pr.late", before: false, after: true }],
      requiredGrants: ["pr_late"],
      prerequisites: [],
    },
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
    authority: "one-shot",
    status: input.status,
    approvedGrants: input.approvedGrants ?? [],
    ...(input.readbackAt !== undefined
      ? {
          readbackAt: input.readbackAt,
          outcome: {
            status: "applied",
            readback: [{ setting: "factory.pr.late", value: true }],
            remaining: [],
          },
        }
      : {}),
    ...(input.closedAt !== undefined ? { closedAt: input.closedAt } : {}),
  };
}

type DstOp =
  | { kind: "connect"; peerIdx: number; canDecide: boolean; labelSuffix: number }
  | { kind: "disconnect"; peerIdx: number }
  | { kind: "statusBlip"; peerIdx: number }
  | { kind: "ownerMutate"; peerIdx: number; change: "title" | "refresh" | "approve" }
  | { kind: "deliverEvent"; pick: number; duplicate: boolean }
  | { kind: "dropEvent"; pick: number }
  | { kind: "viewerDecide"; peerIdx: number; action: "approve" | "deny" | "refresh"; staleVersion: boolean }
  | { kind: "viewerList"; scope: "all" | "peer"; peerIdx: number }
  | { kind: "clockJump"; deltaMs: number }
  | { kind: "failNextList"; peerIdx: number };

const PEER_IDS = ["m4-mini", "m2-air"] as const;

const dstOpArb: fc.Arbitrary<DstOp> = fc.oneof(
  fc.record({
    kind: fc.constant("connect" as const),
    peerIdx: fc.constantFrom(0, 1),
    canDecide: fc.boolean(),
    labelSuffix: fc.constantFrom(1, 2),
  }),
  fc.record({ kind: fc.constant("disconnect" as const), peerIdx: fc.constantFrom(0, 1) }),
  fc.record({ kind: fc.constant("statusBlip" as const), peerIdx: fc.constantFrom(0, 1) }),
  fc.record({
    kind: fc.constant("ownerMutate" as const),
    peerIdx: fc.constantFrom(0, 1),
    change: fc.constantFrom("title" as const, "refresh" as const, "approve" as const),
  }),
  fc.record({
    kind: fc.constant("deliverEvent" as const),
    pick: fc.nat(8),
    duplicate: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("dropEvent" as const), pick: fc.nat(8) }),
  fc.record({
    kind: fc.constant("viewerDecide" as const),
    peerIdx: fc.constantFrom(0, 1),
    action: fc.constantFrom("approve" as const, "deny" as const, "refresh" as const),
    staleVersion: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("viewerList" as const),
    scope: fc.constantFrom("all" as const, "peer" as const),
    peerIdx: fc.constantFrom(0, 1),
  }),
  fc.record({
    kind: fc.constant("clockJump" as const),
    deltaMs: fc.constantFrom(-5_000, -1_500, 500, 60_000),
  }),
  fc.record({ kind: fc.constant("failNextList" as const), peerIdx: fc.constantFrom(0, 1) }),
);

async function runDstScenario(ops: readonly DstOp[], scheduler: fc.Scheduler) {
  const baseTime = Date.UTC(2026, 11, 22, 21, 24, 40);
  const viewerClock = createSimulatedClock(baseTime);
  let ownerClockMs = baseTime;
  const eventQueue = new SimulatedEnvelopeQueue<{ peerId: string; method: "setupProposals/updated" | "federation/eventStream/changed" }>();
  const owners: FakeOwnerState[] = PEER_IDS.map((id, idx) => ({
    id,
    label: idx === 0 ? "M4 Mini" : "M2 Air",
    connected: true,
    canDecide: true,
    clockOffsetMs: idx === 0 ? 500 : -400,
    proposals: [
      makeProposal({
        id: `p-${id}`,
        ownerId: id,
        ownerLabel: idx === 0 ? "M4 Mini" : "M2 Air",
        version: 1,
        status: "pending",
        createdAt: baseTime + (idx === 0 ? 500 : -400),
        expiresAt: baseTime + (idx === 0 ? 500 : -400) + 15 * 60_000,
      }),
    ],
    failNextList: false,
  }));

  const watchCalls: string[][] = [];
  const changedEvents: Array<string | undefined> = [];
  let pendingPromises = 0;

  const track = <T>(promise: Promise<T>): Promise<T> => {
    pendingPromises += 1;
    return promise.finally(() => {
      pendingPromises -= 1;
    });
  };

  const scheduled = <T>(label: string, fn: () => T): Promise<T> =>
    scheduler.schedule(Promise.resolve(), label).then(fn);

  const coordinator = new FederatedSetupProposals({
    now: () => viewerClock.now(),
    localList: async () => ({ proposals: [], ownerNow: viewerClock.now() }),
    localDecide: async () => {
      throw new Error("no local proposal");
    },
    remoteList: (target: FederationRemoteTarget): Promise<SetupProposalListResponse> =>
      scheduled(`remoteList:${target.instanceId}`, () => {
        const owner = owners.find((entry) => entry.id === target.instanceId);
        if (!owner || !owner.connected) throw new Error("Peer disconnected.");
        if (owner.failNextList) {
          owner.failNextList = false;
          throw new Error("Transient remote list error.");
        }
        return {
          proposals: structuredClone(owner.proposals),
          ownerNow: ownerClockMs + owner.clockOffsetMs,
        };
      }),
    remoteDecide: (
      target: FederationRemoteTarget,
      decision: SetupProposalDecision,
    ): Promise<SetupProposalDecideResponse> =>
      scheduled(`remoteDecide:${target.instanceId}:${decision.action}`, () => {
        const owner = owners.find((entry) => entry.id === target.instanceId);
        if (!owner || !owner.connected) throw new Error("Peer disconnected.");
        if (!owner.canDecide) throw new Error("Peer denied decide.");
        const current = owner.proposals.find((item) => item.id === decision.id);
        if (!current) throw new Error("Unknown proposal.");
        if (current.version !== decision.version) throw new Error("Proposal version changed.");
        const ownerNow = ownerClockMs + owner.clockOffsetMs;
        let updated: SetupProposal = current;
        if (decision.action === "approve" && current.status === "pending") {
          updated = {
            ...current,
            status: "applied",
            approvedGrants: decision.grants,
            readbackAt: ownerNow,
            outcome: {
              status: "applied",
              readback: [{ setting: "factory.pr.late", value: true }],
              remaining: [],
            },
          };
        } else if (decision.action === "deny" && current.status === "pending") {
          updated = { ...current, status: "denied", closedAt: ownerNow };
        } else if (decision.action === "refresh") {
          updated = {
            ...current,
            version: current.version + 1,
            status: "pending",
            createdAt: ownerNow,
            expiresAt: ownerNow + 15 * 60_000,
          };
        } else {
          throw new Error(`Invalid action ${decision.action} for ${current.status}`);
        }
        owner.proposals = owner.proposals.map((item) => item.id === updated.id ? updated : item);
        eventQueue.enqueue({ peerId: owner.id, method: "setupProposals/updated" });
        return { proposal: structuredClone(updated), ownerNow };
      }),
    peers: (): FederatedSetupPeer[] =>
      owners
        .filter((owner) => owner.connected)
        .map((owner) => ({
          target: { scope: "remote", instanceId: owner.id },
          label: owner.label,
          canDecide: owner.canDecide,
        })),
    watch: (instanceIds) => {
      watchCalls.push([...instanceIds].sort());
    },
    changed: (ownerInstanceId?: string) => {
      changedEvents.push(ownerInstanceId);
    },
  });

  try {
    coordinator.syncPeers();
    await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);

    for (const op of ops) {
      switch (op.kind) {
        case "connect": {
          const owner = owners[op.peerIdx]!;
          owner.connected = true;
          owner.canDecide = op.canDecide;
          owner.label = `${owner.id}-${op.labelSuffix}`;
          coordinator.syncPeers();
          break;
        }
        case "disconnect": {
          owners[op.peerIdx]!.connected = false;
          coordinator.syncPeers();
          break;
        }
        case "statusBlip": {
          // Peer list unchanged: watch() must not be called redundantly.
          const before = watchCalls.length;
          coordinator.syncPeers();
          expect(watchCalls.length).toBe(before);
          break;
        }
        case "ownerMutate": {
          const owner = owners[op.peerIdx]!;
          const p = owner.proposals[0]!;
          ownerClockMs += 100;
          const ownerNow = ownerClockMs + owner.clockOffsetMs;
          if (op.change === "title") {
            owner.proposals[0] = { ...p, originTitle: `${p.originTitle}*` };
          } else if (op.change === "refresh") {
            owner.proposals[0] = {
              ...p,
              version: p.version + 1,
              status: "pending",
              createdAt: ownerNow,
              expiresAt: ownerNow + 15 * 60_000,
            };
          } else if (p.status === "pending") {
            owner.proposals[0] = {
              ...p,
              status: "applied",
              approvedGrants: ["pr_late"],
              readbackAt: ownerNow,
              outcome: {
                status: "applied",
                readback: [{ setting: "factory.pr.late", value: true }],
                remaining: [],
              },
            };
          }
          eventQueue.enqueue({ peerId: owner.id, method: "setupProposals/updated" });
          break;
        }
        case "deliverEvent": {
          const evt = op.duplicate ? eventQueue.peek(op.pick) : eventQueue.take(op.pick);
          if (evt) {
            coordinator.onRemoteEvent({
              backend: "codex",
              federationTarget: { scope: "remote", instanceId: evt.peerId },
              notification: evt.method === "setupProposals/updated"
                ? { method: "setupProposals/updated", params: {} }
                : { method: "federation/eventStream/changed", params: { instanceId: evt.peerId, epoch: "epoch-1" } },
            });
          }
          break;
        }
        case "dropEvent": {
          eventQueue.drop(op.pick);
          break;
        }
        case "viewerDecide": {
          const owner = owners[op.peerIdx]!;
          const target: FederationRemoteTarget = { scope: "remote", instanceId: owner.id };
          const current = owner.proposals[0]!;
          const version = op.staleVersion ? Math.max(1, current.version - 1) : current.version;
          const input: SetupProposalDecision & { federationTarget: FederationRemoteTarget } =
            op.action === "approve"
              ? { id: current.id, version, action: "approve", grants: ["pr_late"], federationTarget: target }
              : { id: current.id, version, action: op.action, federationTarget: target };
          void track(coordinator.decide(input, target).catch(() => undefined));
          break;
        }
        case "viewerList": {
          const target: FederationRemoteTarget | undefined =
            op.scope === "peer" ? { scope: "remote", instanceId: owners[op.peerIdx]!.id } : undefined;
          void track(coordinator.list(target).catch(() => []));
          break;
        }
        case "clockJump": {
          viewerClock.jump(op.deltaMs);
          if (op.deltaMs > 0) ownerClockMs += Math.min(op.deltaMs, 10_000);
          break;
        }
        case "failNextList": {
          owners[op.peerIdx]!.failNextList = true;
          break;
        }
      }
      if (scheduler.count() > 0) {
        await scheduler.waitOne();
      }
    }

    // Deliver all remaining events, clear transient failures, and drain to quiescence.
    for (const owner of owners) owner.failNextList = false;
    while (eventQueue.size > 0) {
      const evt = eventQueue.take(0)!;
      coordinator.onRemoteEvent({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: evt.peerId },
        notification: { method: "setupProposals/updated", params: {} },
      });
    }
    // Trigger an all-machines read to ensure any peer whose initial read failed recovers.
    void track(coordinator.list(undefined));
    await drainSchedulerUntil(scheduler, () => scheduler.count() === 0 && pendingPromises === 0);

    // Also refresh every connected peer after dropped events so settled state converges to truth.
    for (const owner of owners) {
      if (owner.connected) void track(coordinator.refresh(owner.id));
    }
    await drainSchedulerUntil(scheduler, () => scheduler.count() === 0 && pendingPromises === 0);

    // Universal invariants at quiescence (use track + drainSchedulerUntil so scheduled reads run):
    let allVisible: SetupProposal[] = [];
    void track(coordinator.list(undefined).then((items) => {
      allVisible = items;
    }));
    await drainSchedulerUntil(scheduler, () => scheduler.count() === 0 && pendingPromises === 0);

    for (const owner of owners) {
      let peerVisible: SetupProposal[] = [];
      void track(coordinator.list({ scope: "remote", instanceId: owner.id }).then((items) => {
        peerVisible = items;
      }));
      await drainSchedulerUntil(scheduler, () => scheduler.count() === 0 && pendingPromises === 0);
      if (!owner.connected) {
        expect(peerVisible).toEqual([]);
        expect(allVisible.filter((item) => item.federationTarget?.instanceId === owner.id)).toEqual([]);
        continue;
      }
      const truth = owner.proposals[0]!;
      expect(peerVisible).toHaveLength(1);
      expect(peerVisible[0]!.id).toBe(truth.id);
      expect(peerVisible[0]!.version).toBe(truth.version);
      expect(peerVisible[0]!.status).toBe(truth.status);
      expect(peerVisible[0]!.originTitle).toBe(truth.originTitle);
      expect(peerVisible[0]!.ownerLabel).toBe(owner.label);
      expect(peerVisible[0]!.federationTarget?.instanceId).toBe(owner.id);
      // Backward viewer clock jump must never project ownerNow behind the last read's ownerNow.
      expect(peerVisible[0]!.ownerNow).toBeGreaterThanOrEqual(truth.createdAt);
    }
  } finally {
    viewerClock.restore();
  }
}

describe("FederatedSetupProposals DST & scaling invariants", () => {
  it("pinned: notifies change when originTitle mutates without changing status or version", async () => {
    const baseTime = Date.UTC(2026, 11, 22, 21, 24, 40);
    const clock = createSimulatedClock(baseTime);
    const changed: Array<string | undefined> = [];
    let title = "Initial Thread Title";
    const coordinator = new FederatedSetupProposals({
      now: () => clock.now(),
      localList: async () => ({ proposals: [], ownerNow: clock.now() }),
      localDecide: async () => {
        throw new Error("unused");
      },
      remoteList: async () => ({
        proposals: [makeProposal({
          id: "p-title",
          ownerId: "m4-mini",
          ownerLabel: "M4 Mini",
          version: 1,
          status: "pending",
          createdAt: baseTime,
          expiresAt: baseTime + 15 * 60_000,
          originTitle: title,
        })],
        ownerNow: clock.now(),
      }),
      remoteDecide: async () => {
        throw new Error("unused");
      },
      peers: () => [{ target: { scope: "remote", instanceId: "m4-mini" }, label: "M4 Mini", canDecide: true }],
      watch: () => undefined,
      changed: (ownerInstanceId?: string) => changed.push(ownerInstanceId),
    });

    try {
      coordinator.syncPeers();
      await coordinator.refresh("m4-mini");
      expect(changed).toEqual(["m4-mini"]);

      title = "Renamed Thread Title";
      await coordinator.refresh("m4-mini");
      expect(changed).toEqual(["m4-mini", "m4-mini"]);
    } finally {
      clock.restore();
    }
  });

  it("pinned: refreshes stale cache after rejected stale-version remoteDecide even if event was dropped", async () => {
    const baseTime = Date.UTC(2026, 11, 22, 21, 24, 40);
    const clock = createSimulatedClock(baseTime);
    let version = 1;
    const coordinator = new FederatedSetupProposals({
      now: () => clock.now(),
      localList: async () => ({ proposals: [], ownerNow: clock.now() }),
      localDecide: async () => {
        throw new Error("unused");
      },
      remoteList: async () => ({
        proposals: [makeProposal({
          id: "p-stale",
          ownerId: "m4-mini",
          ownerLabel: "M4 Mini",
          version,
          status: "pending",
          createdAt: baseTime,
          expiresAt: baseTime + 15 * 60_000,
        })],
        ownerNow: clock.now(),
      }),
      remoteDecide: async (_target, decision) => {
        if (decision.version !== version) throw new Error("Proposal version changed.");
        throw new Error("unexpected");
      },
      peers: () => [{ target: { scope: "remote", instanceId: "m4-mini" }, label: "M4 Mini", canDecide: true }],
      watch: () => undefined,
      changed: () => undefined,
    });

    try {
      coordinator.syncPeers();
      await coordinator.refresh("m4-mini");
      expect((await coordinator.list({ scope: "remote", instanceId: "m4-mini" }))[0]?.version).toBe(1);

      // Owner moves to v2 while the notification event is lost.
      version = 2;
      await expect(coordinator.decide(
        { id: "p-stale", version: 1, action: "approve", grants: ["pr_late"], federationTarget: { scope: "remote", instanceId: "m4-mini" } },
        { scope: "remote", instanceId: "m4-mini" },
      )).rejects.toThrow("Proposal version changed.");

      // Immediate list must reflect v2 rather than staying stuck on cached v1.
      expect((await coordinator.list({ scope: "remote", instanceId: "m4-mini" }))[0]?.version).toBe(2);
    } finally {
      clock.restore();
    }
  });

  it("pinned: returns reconnected peer data when peer disconnects and reconnects during initial list(windowTarget)", async () => {
    const baseTime = Date.UTC(2026, 11, 22, 21, 24, 40);
    const clock = createSimulatedClock(baseTime);
    let connected = true;
    let call = 0;
    let releaseFirstRead!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let finishFirstRead!: (reply: SetupProposalListResponse) => void;
    const firstReadPromise = new Promise<SetupProposalListResponse>((resolve) => {
      finishFirstRead = resolve;
    });
    let releaseSecondRead!: () => void;
    const secondReadStarted = new Promise<void>((resolve) => {
      releaseSecondRead = resolve;
    });
    let finishSecondRead!: (reply: SetupProposalListResponse) => void;
    const secondReadPromise = new Promise<SetupProposalListResponse>((resolve) => {
      finishSecondRead = resolve;
    });

    const coordinator = new FederatedSetupProposals({
      now: () => clock.now(),
      localList: async () => ({ proposals: [], ownerNow: clock.now() }),
      localDecide: async () => {
        throw new Error("unused");
      },
      remoteList: async () => {
        call += 1;
        if (call === 1) {
          releaseFirstRead();
          return await firstReadPromise;
        }
        releaseSecondRead();
        return await secondReadPromise;
      },
      remoteDecide: async () => {
        throw new Error("unused");
      },
      peers: () => connected
        ? [{ target: { scope: "remote", instanceId: "m4-mini" }, label: "M4 Mini", canDecide: true }]
        : [],
      watch: () => undefined,
      changed: () => undefined,
    });

    try {
      coordinator.syncPeers();
      await firstReadStarted;
      const pendingList = coordinator.list({ scope: "remote", instanceId: "m4-mini" });
      // Disconnect then reconnect while the initial read is still in flight.
      connected = false;
      coordinator.syncPeers();
      connected = true;
      coordinator.syncPeers();
      await secondReadStarted;
      // Settle the old connection's read BEFORE the reconnected read completes.
      finishFirstRead({ proposals: [], ownerNow: clock.now() });
      await Promise.resolve();
      finishSecondRead({
        proposals: [makeProposal({
          id: "p-reconnected",
          ownerId: "m4-mini",
          ownerLabel: "M4 Mini",
          version: 2,
          status: "pending",
          createdAt: baseTime,
          expiresAt: baseTime + 15 * 60_000,
        })],
        ownerNow: clock.now(),
      });
      const items = await pendingList;
      expect(items.map((item) => item.id)).toEqual(["p-reconnected"]);
    } finally {
      clock.restore();
    }
  });

  it("pinned: ignores in-flight remoteList started before decide finishes so stale pre-decide state never overwrites applied", async () => {
    const baseTime = Date.UTC(2026, 11, 22, 21, 24, 40);
    const clock = createSimulatedClock(baseTime);
    const pendingProposal = makeProposal({
      id: "p-inflight-read",
      ownerId: "m4-mini",
      ownerLabel: "M4 Mini",
      version: 1,
      status: "pending",
      createdAt: baseTime,
      expiresAt: baseTime + 15 * 60_000,
    });
    const appliedProposal: SetupProposal = {
      ...pendingProposal,
      status: "applied",
      approvedGrants: ["pr_late"],
      readbackAt: baseTime + 1_000,
      outcome: {
        status: "applied",
        readback: [{ setting: "factory.pr.late", value: true }],
        remaining: [],
      },
    };
    let listCall = 0;
    let releaseStaleRead!: () => void;
    const staleReadStarted = new Promise<void>((resolve) => {
      releaseStaleRead = resolve;
    });
    let finishStaleRead!: (reply: SetupProposalListResponse) => void;
    const staleReadPromise = new Promise<SetupProposalListResponse>((resolve) => {
      finishStaleRead = resolve;
    });
    let finishDecide!: (reply: SetupProposalDecideResponse) => void;
    const decidePromise = new Promise<SetupProposalDecideResponse>((resolve) => {
      finishDecide = resolve;
    });

    const coordinator = new FederatedSetupProposals({
      now: () => clock.now(),
      localList: async () => ({ proposals: [], ownerNow: clock.now() }),
      localDecide: async () => {
        throw new Error("unused");
      },
      remoteList: async () => {
        listCall += 1;
        if (listCall === 1) return { proposals: [pendingProposal], ownerNow: baseTime };
        if (listCall === 2) {
          releaseStaleRead();
          return await staleReadPromise;
        }
        throw new Error("transient failure on trailing refresh");
      },
      remoteDecide: async () => await decidePromise,
      peers: () => [{ target: { scope: "remote", instanceId: "m4-mini" }, label: "M4 Mini", canDecide: true }],
      watch: () => undefined,
      changed: () => undefined,
    });

    try {
      coordinator.syncPeers();
      await coordinator.list({ scope: "remote", instanceId: "m4-mini" });
      expect(listCall).toBe(1);

      const deciding = coordinator.decide(
        { id: "p-inflight-read", version: 1, action: "approve", grants: ["pr_late"], federationTarget: { scope: "remote", instanceId: "m4-mini" } },
        { scope: "remote", instanceId: "m4-mini" },
      );
      // A refresh starts while decide is in flight (higher viewer seq than decide's start seq).
      const staleRefresh = coordinator.refresh("m4-mini");
      await staleReadStarted;
      // Decide finishes FIRST with applied state.
      finishDecide({ proposal: appliedProposal, ownerNow: baseTime + 1_000 });
      await deciding;
      // Now the pre-decide remoteList finishes with stale pending state.
      finishStaleRead({ proposals: [pendingProposal], ownerNow: baseTime + 200 });
      await staleRefresh;

      const visible = await coordinator.list({ scope: "remote", instanceId: "m4-mini" });
      expect(visible[0]?.status).toBe("applied");
    } finally {
      clock.restore();
    }
  });

  it("pinned: preserves fresher decide result when a concurrent list started later but returned older owner state", async () => {
    const baseTime = Date.UTC(2026, 11, 22, 21, 24, 40);
    const clock = createSimulatedClock(baseTime);
    let resolveDecide!: (res: SetupProposalDecideResponse) => void;
    const decideDeferred = new Promise<SetupProposalDecideResponse>((resolve) => {
      resolveDecide = resolve;
    });
    let listCount = 0;
    const pendingProposal = makeProposal({
      id: "p-race",
      ownerId: "m4-mini",
      ownerLabel: "M4 Mini",
      version: 1,
      status: "pending",
      createdAt: baseTime,
      expiresAt: baseTime + 15 * 60_000,
    });
    const appliedProposal: SetupProposal = {
      ...pendingProposal,
      status: "applied",
      approvedGrants: ["pr_late"],
      readbackAt: baseTime + 1_000,
      outcome: {
        status: "applied",
        readback: [{ setting: "factory.pr.late", value: true }],
        remaining: [],
      },
    };

    const coordinator = new FederatedSetupProposals({
      now: () => clock.now(),
      localList: async () => ({ proposals: [], ownerNow: clock.now() }),
      localDecide: async () => {
        throw new Error("unused");
      },
      remoteList: async () => {
        listCount += 1;
        // Read #1 (connect) and Read #2 (mid-decide stale read) return pending; Read #3 (post-decide) fails transiently.
        if (listCount <= 2) return { proposals: [pendingProposal], ownerNow: baseTime + 500 };
        throw new Error("transient network blip after decide");
      },
      remoteDecide: async () => await decideDeferred,
      peers: () => [{ target: { scope: "remote", instanceId: "m4-mini" }, label: "M4 Mini", canDecide: true }],
      watch: () => undefined,
      changed: () => undefined,
    });

    try {
      coordinator.syncPeers();
      await coordinator.list({ scope: "remote", instanceId: "m4-mini" });
      expect(listCount).toBe(1);

      const deciding = coordinator.decide(
        { id: "p-race", version: 1, action: "approve", grants: ["pr_late"], federationTarget: { scope: "remote", instanceId: "m4-mini" } },
        { scope: "remote", instanceId: "m4-mini" },
      );
      // Concurrent list gets a higher viewer seq while decide is in flight, but observes pre-apply pending state.
      await coordinator.refresh("m4-mini");
      expect(listCount).toBe(2);
      // Decide now finishes with the fresher applied state; trailing refresh (#3) fails transiently.
      resolveDecide({ proposal: appliedProposal, ownerNow: baseTime + 1_000 });
      await deciding;
      await Promise.resolve();

      const visible = await coordinator.list({ scope: "remote", instanceId: "m4-mini" });
      expect(visible[0]?.status).toBe("applied");
    } finally {
      clock.restore();
    }
  });

  it("pinned: recovers a peer whose initial connect read failed transiently when an All-Machines window lists", async () => {
    const baseTime = Date.UTC(2026, 11, 22, 21, 24, 40);
    const clock = createSimulatedClock(baseTime);
    let attempts = 0;
    const coordinator = new FederatedSetupProposals({
      now: () => clock.now(),
      localList: async () => ({ proposals: [], ownerNow: clock.now() }),
      localDecide: async () => {
        throw new Error("unused");
      },
      remoteList: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("handshake not ready");
        return {
          proposals: [makeProposal({
            id: "p-recover",
            ownerId: "m4-mini",
            ownerLabel: "M4 Mini",
            version: 1,
            status: "pending",
            createdAt: baseTime,
            expiresAt: baseTime + 15 * 60_000,
          })],
          ownerNow: clock.now(),
        };
      },
      remoteDecide: async () => {
        throw new Error("unused");
      },
      peers: () => [{ target: { scope: "remote", instanceId: "m4-mini" }, label: "M4 Mini", canDecide: true }],
      watch: () => undefined,
      changed: () => undefined,
    });

    try {
      coordinator.syncPeers();
      await Promise.resolve();
      await Promise.resolve();
      expect(attempts).toBe(1);

      // All-Machines list triggers recovery for the unloaded peer.
      await coordinator.list(undefined);
      await Promise.resolve();
      await Promise.resolve();
      expect(attempts).toBe(2);
      const after = await coordinator.list(undefined);
      expect(after.map((item) => item.id)).toEqual(["p-recover"]);
    } finally {
      clock.restore();
    }
  });

  it("scaling: O(1) watch calls across repeated peer status blips and O(1) targeted invalidations per peer event", async () => {
    const baseTime = Date.UTC(2026, 11, 22, 21, 24, 40);
    const clock = createSimulatedClock(baseTime);

    async function measure(peerCount: number, statusBlips: number) {
      let watchCalls = 0;
      const changedOwners: Array<string | undefined> = [];
      let version = 1;
      const peers: FederatedSetupPeer[] = Array.from({ length: peerCount }, (_, i) => ({
        target: { scope: "remote", instanceId: `peer-${i}` },
        label: `Peer ${i}`,
        canDecide: true,
      }));
      const coordinator = new FederatedSetupProposals({
        now: () => clock.now(),
        localList: async () => ({ proposals: [], ownerNow: clock.now() }),
        localDecide: async () => {
          throw new Error("unused");
        },
        remoteList: async (target) => ({
          proposals: [makeProposal({
            id: `p-${target.instanceId}`,
            ownerId: target.instanceId,
            ownerLabel: target.instanceId,
            version: target.instanceId === "peer-0" ? version : 1,
            status: "pending",
            createdAt: baseTime,
            expiresAt: baseTime + 15 * 60_000,
          })],
          ownerNow: clock.now(),
        }),
        remoteDecide: async () => {
          throw new Error("unused");
        },
        peers: () => peers,
        watch: () => {
          watchCalls += 1;
        },
        changed: (ownerInstanceId?: string) => {
          changedOwners.push(ownerInstanceId);
        },
      });
      coordinator.syncPeers();
      await Promise.all(peers.map((peer) => coordinator.refresh(peer.target.instanceId)));
      changedOwners.length = 0;

      // Repeated status blips without topology changes must trigger zero watch() calls.
      const watchAfterInit = watchCalls;
      for (let i = 0; i < statusBlips; i += 1) {
        coordinator.syncPeers();
      }
      // Single peer update must emit exactly one owner-scoped changed("peer-0"), never touching peer-1..peer-N.
      version = 2;
      coordinator.onRemoteEvent({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "peer-0" },
        notification: { method: "setupProposals/updated", params: {} },
      });
      await coordinator.refresh("peer-0");
      return {
        watchAfterInit,
        watchDeltaOnBlips: watchCalls - watchAfterInit,
        changedOwners,
      };
    }

    try {
      const small = await measure(4, 20);
      const large = await measure(16, 80);
      expect(small.watchAfterInit).toBe(1);
      expect(large.watchAfterInit).toBe(1);
      expect(small.watchDeltaOnBlips).toBe(0);
      expect(large.watchDeltaOnBlips).toBe(0);
      expect(small.changedOwners).toEqual(["peer-0"]);
      expect(large.changedOwners).toEqual(["peer-0"]);
    } finally {
      clock.restore();
    }
  });

  it("DST: converges to owner truth under arbitrary reordering, duplication, drops, disconnects and clock jumps", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(dstOpArb, { minLength: 4, maxLength: 18, size: "max" }),
        fc.scheduler(),
        async (ops, scheduler) => {
          await runDstScenario(ops, scheduler);
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });
});
