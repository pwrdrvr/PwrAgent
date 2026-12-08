import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  compareFactoryRefineryAssignments,
  evaluateFactoryRefineryAuthority,
  reconcileFactoryRefineryAssignment,
} from "@pwragent/owner-core/factory-refinery";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  FACTORY_FEDERATION_V2_CAPABILITY,
  type FactoryRefineryAssignment,
  type FactoryRefineryMode,
  type FactorySyncRefineryAssignmentRequest,
  type FactorySyncRefineryAssignmentResponse,
} from "@pwragent/shared/factory-refinery";
import { FACTORY_FEDERATION_CAPABILITY } from "@pwragent/shared/factory-workflow";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
} from "./helpers/dst-kit";

interface DstPeerState {
  instanceId: string;
  label: string;
  connected: boolean;
  failNextSync: boolean;
  assignment: FactoryRefineryAssignment | undefined;
  backend: {
    syncFactoryRefineryAssignment: (
      req: FactorySyncRefineryAssignmentRequest,
    ) => Promise<FactorySyncRefineryAssignmentResponse>;
  };
}

const dstState = vi.hoisted(() => ({
  localInstanceId: "local-host",
  peers: [] as DstPeerState[],
  refineryAssignments: {} as Record<string, FactoryRefineryAssignment>,
  scheduler: undefined as fc.Scheduler | undefined,
  onSyncRpc: undefined as
    | ((peerId: string, req: FactorySyncRefineryAssignmentRequest) => Promise<FactorySyncRefineryAssignmentResponse>)
    | undefined,
  onWriteConfig: undefined as ((assignment: FactoryRefineryAssignment) => Promise<void>) | undefined,
}));

vi.mock("../federation/federation-runtime", () => ({
  getExistingDesktopFederationRuntime: () => ({
    knownLocalInstanceId: () => dstState.localInstanceId,
    localFederationInstanceId: () => dstState.localInstanceId,
    connectedPeerTargets: () =>
      dstState.peers
        .filter((peer) => peer.connected)
        .map((peer) => ({
          target: { scope: "remote" as const, instanceId: peer.instanceId },
          label: peer.label,
          shortLabel: peer.label,
          capabilities: [
            "thread_navigation",
            "turn_control",
            FACTORY_FEDERATION_CAPABILITY,
            FACTORY_FEDERATION_V2_CAPABILITY,
          ],
        })),
    listVisiblePeers: () =>
      dstState.peers.map((peer) => ({
        instanceId: peer.instanceId,
        label: peer.label,
        status: peer.connected ? ("connected" as const) : ("disconnected" as const),
        capabilities: [
          "thread_navigation",
          "turn_control",
          FACTORY_FEDERATION_CAPABILITY,
          FACTORY_FEDERATION_V2_CAPABILITY,
        ],
      })),
    remoteBackend: (target: { instanceId: string }) => {
      const peer = dstState.peers.find((candidate) => candidate.instanceId === target.instanceId);
      if (!peer) throw new Error(`Unknown peer ${target.instanceId}`);
      return peer.backend;
    },
  }),
  getDesktopFederationRuntime: () => ({
    localFederationInstanceId: () => dstState.localInstanceId,
  }),
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getExistingDesktopConfigStore: () => ({
    read: (domain: string) => {
      if (domain === "factory") {
        return {
          tracking: {},
          projectPolicies: {},
          refineryAssignments: dstState.refineryAssignments,
        };
      }
      if (domain === "federation") {
        return { memberRole: "full", displayName: "Local Host", alwaysOn: false };
      }
      return {};
    },
  }),
  getDesktopConfigStore: () => ({
    read: (domain: string) => {
      if (domain === "factory") {
        return {
          tracking: {},
          projectPolicies: {},
          refineryAssignments: dstState.refineryAssignments,
        };
      }
      return {};
    },
  }),
  getDesktopSettingsService: () => ({
    isForgeEnabled: () => true,
    writeConfigPatchTargeted: async (patch: {
      factory?: { refineryAssignment?: FactoryRefineryAssignment };
    }) => {
      const assignment = patch.factory?.refineryAssignment;
      if (!assignment) return;
      if (dstState.onWriteConfig) {
        await dstState.onWriteConfig(assignment);
      }
      dstState.refineryAssignments = {
        ...dstState.refineryAssignments,
        [assignment.repositoryKey.toLowerCase()]: assignment,
      };
    },
  }),
}));

import {
  appServerService,
  resetAppServerServiceForTests,
} from "../app-server/desktop-app-server-service";

const REPO = "github.com/pwrdrvr/pwragent";
const PEER_IDS = ["peer-a", "peer-b"] as const;
const ALL_HOSTS = ["local-host", "peer-a", "peer-b"] as const;

type DstOp =
  | { kind: "setHost"; mode: FactoryRefineryMode; host: (typeof ALL_HOSTS)[number] }
  | { kind: "incomingSync"; mode: FactoryRefineryMode; host: (typeof ALL_HOSTS)[number]; epochDelta: number }
  | { kind: "togglePeer"; peerIdx: number; connected: boolean }
  | { kind: "injectSyncFail"; peerIdx: number; fail: boolean }
  | { kind: "reconnectSync"; peerIdx: number }
  | { kind: "clockJump"; deltaMs: number };

const dstOpArb: fc.Arbitrary<DstOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("setHost" as const),
      mode: fc.constantFrom<FactoryRefineryMode>("auto", "pinned", "disabled"),
      host: fc.constantFrom(...ALL_HOSTS),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("incomingSync" as const),
      mode: fc.constantFrom<FactoryRefineryMode>("auto", "pinned", "disabled"),
      host: fc.constantFrom(...ALL_HOSTS),
      epochDelta: fc.integer({ min: -1, max: 3 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("togglePeer" as const),
      peerIdx: fc.constantFrom(0, 1),
      connected: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("injectSyncFail" as const),
      peerIdx: fc.constantFrom(0, 1),
      fail: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("reconnectSync" as const),
      peerIdx: fc.constantFrom(0, 1),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("clockJump" as const),
      deltaMs: fc.integer({ min: -10_000, max: 10_000 }),
    }),
  },
);

type ServiceInternals = {
  listLocalFactoryProjects: (includePinned?: boolean) => Promise<FactoryProjectOption[]>;
};

describe("Singleton Refinery DST & scaling audit (fc.scheduler)", () => {
  beforeEach(() => {
    resetAppServerServiceForTests();
    dstState.localInstanceId = "local-host";
    dstState.peers = [];
    dstState.refineryAssignments = {};
    dstState.scheduler = undefined;
    dstState.onSyncRpc = undefined;
    dstState.onWriteConfig = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetAppServerServiceForTests();
  });

  it("preserves monotonic epochs, no-overlap handoff, and settled singleton safety across scheduled async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(dstOpArb, { minLength: 2, maxLength: 10, size: "max" }),
        async (scheduler, ops) => {
          resetAppServerServiceForTests();
          const clock = createSimulatedClock(1_790_000_000_000);
          const internals = appServerService as unknown as ServiceInternals;
          vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue([
            {
              key: "directory:/local/pwragent",
              label: "PwrAgent",
              path: "/local/pwragent",
              tracked: true,
              origin: { owner: "pwrdrvr", repository: "PwrAgent" },
              repositoryKey: REPO,
            },
          ]);

          let highestPersistedLocal: FactoryRefineryAssignment | undefined;
          dstState.refineryAssignments = {};
          dstState.scheduler = scheduler;
          dstState.onWriteConfig = async (assignment) => {
            // Schedule the async disk write seam so concurrent callers interleave!
            await scheduler.schedule(Promise.resolve(), `write:${assignment.epoch}`);
            if (highestPersistedLocal) {
              // Universal Invariant 1: config.toml MUST NEVER downgrade!
              expect(compareFactoryRefineryAssignments(assignment, highestPersistedLocal)).toBeGreaterThanOrEqual(0);
            }
            highestPersistedLocal = assignment;
          };

          const makePeerState = (instanceId: string, label: string): DstPeerState => {
            const peer: DstPeerState = {
              instanceId,
              label,
              connected: true,
              failNextSync: false,
              assignment: undefined,
              backend: {
                syncFactoryRefineryAssignment: async (req) => {
                  await scheduler.schedule(
                    Promise.resolve(),
                    `rpc:${instanceId}:e${req.assignment.epoch}`,
                  );
                  if (!peer.connected || peer.failNextSync) {
                    peer.failNextSync = false;
                    throw new Error(`Fault injected on ${peer.instanceId}`);
                  }
                  const { assignment: winner, changed } = reconcileFactoryRefineryAssignment(
                    peer.assignment,
                    req.assignment,
                  );
                  peer.assignment = winner;
                  return {
                    ok: true as const,
                    accepted: changed,
                    effectiveAssignment: winner,
                    authority: evaluateFactoryRefineryAuthority({
                      repositoryKey: REPO,
                      localInstanceId: peer.instanceId,
                      localInstanceLabel: peer.label,
                      localEligible: true,
                      localAssignment: winner,
                      peers: [],
                    }),
                  };
                },
              },
            };
            return peer;
          };

          dstState.peers = [makePeerState("peer-a", "Peer A"), makePeerState("peer-b", "Peer B")];

          const inFlight: Promise<unknown>[] = [];
          try {
            for (const op of ops) {
              if (op.kind === "setHost") {
                inFlight.push(
                  appServerService
                    .setFactoryRefineryHost({
                      repositoryKey: REPO,
                      mode: op.mode,
                      ...(op.mode === "pinned" ? { hostInstanceId: op.host } : {}),
                    })
                    .catch(() => undefined),
                );
              } else if (op.kind === "incomingSync") {
                const baseEpoch = dstState.refineryAssignments[REPO]?.epoch ?? 0;
                const epoch = Math.max(0, baseEpoch + op.epochDelta);
                inFlight.push(
                  appServerService
                    .syncFactoryRefineryAssignmentForFederation({
                      assignment: {
                        repositoryKey: REPO,
                        mode: op.mode,
                        ...(op.mode === "pinned" ? { hostInstanceId: op.host } : {}),
                        epoch,
                        updatedAt: clock.now(),
                        updatedByInstanceId: "peer-a",
                      },
                    })
                    .catch(() => undefined),
                );
              } else if (op.kind === "togglePeer") {
                dstState.peers[op.peerIdx]!.connected = op.connected;
              } else if (op.kind === "injectSyncFail") {
                dstState.peers[op.peerIdx]!.failNextSync = op.fail;
              } else if (op.kind === "reconnectSync") {
                inFlight.push(
                  appServerService
                    .syncRefineryAssignmentsToPeer(PEER_IDS[op.peerIdx]!)
                    .catch(() => undefined),
                );
              } else if (op.kind === "clockJump") {
                clock.jump(op.deltaMs);
              }
            }

            let allDone = false;
            const settled = Promise.all(inFlight).finally(() => {
              allDone = true;
            });
            await drainSchedulerUntil(scheduler, () => allDone);
            await settled;

            // Reconnect all peers and converge via reconnect sync.
            for (const peer of dstState.peers) {
              peer.connected = true;
              peer.failNextSync = false;
            }
            const syncDone = Promise.all(
              PEER_IDS.map((id) => appServerService.syncRefineryAssignmentsToPeer(id)),
            );
            let synced = false;
            void syncDone.finally(() => {
              synced = true;
            });
            await drainSchedulerUntil(scheduler, () => synced);
            await syncDone;

            // Universal Invariant 2: Settled cluster authorizes AT MOST ONE Refinery host!
            const finalLocalAssignment = dstState.refineryAssignments[REPO];
            const clusterNodes = [
              { id: "local-host", label: "Local Host", assignment: finalLocalAssignment },
              { id: "peer-a", label: "Peer A", assignment: dstState.peers[0]!.assignment },
              { id: "peer-b", label: "Peer B", assignment: dstState.peers[1]!.assignment },
            ];
            const decisions = clusterNodes.map((node) =>
              evaluateFactoryRefineryAuthority({
                repositoryKey: REPO,
                localInstanceId: node.id,
                localInstanceLabel: node.label,
                localEligible: true,
                localAssignment: node.assignment,
                peers: clusterNodes
                  .filter((other) => other.id !== node.id)
                  .map((other) => ({
                    instanceId: other.id,
                    instanceLabel: other.label,
                    status: "connected" as const,
                    supportsFactoryV2: true,
                    hasRepository: "yes" as const,
                    refineryEligible: true,
                    observedAssignment: other.assignment,
                  })),
              }),
            );
            expect(decisions.filter((decision) => decision.authorized).length).toBeLessThanOrEqual(1);
          } finally {
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(12) },
    );
  });

  it("serializes concurrent setFactoryRefineryHost calls on the same repo with strictly increasing epochs and unbroken fencing", async () => {
    const internals = appServerService as unknown as ServiceInternals;
    vi.spyOn(internals, "listLocalFactoryProjects").mockResolvedValue([
      {
        key: "directory:/local/pwragent",
        label: "PwrAgent",
        path: "/local/pwragent",
        tracked: true,
        origin: { owner: "pwrdrvr", repository: "PwrAgent" },
        repositoryKey: REPO,
      },
    ]);

    let releaseFirstDemote: (() => void) | undefined;
    let firstDemoteStartedResolve: (() => void) | undefined;
    const firstDemoteStarted = new Promise<void>((resolve) => {
      firstDemoteStartedResolve = resolve;
    });
    const observedEpochs: number[] = [];

    const makePeer = (instanceId: string, blockFirstCall: boolean): DstPeerState => {
      let calls = 0;
      const peer: DstPeerState = {
        instanceId,
        label: instanceId,
        connected: true,
        failNextSync: false,
        assignment: undefined,
        backend: {
          syncFactoryRefineryAssignment: async (req) => {
            calls += 1;
            observedEpochs.push(req.assignment.epoch);
            if (blockFirstCall && calls === 1) {
              firstDemoteStartedResolve?.();
              await new Promise<void>((resolve) => {
                releaseFirstDemote = resolve;
              });
            }
            const { assignment: winner, changed } = reconcileFactoryRefineryAssignment(
              peer.assignment,
              req.assignment,
            );
            peer.assignment = winner;
            return {
              ok: true,
              accepted: changed,
              effectiveAssignment: winner,
              authority: {
                repositoryKey: REPO,
                authorized: winner.mode === "pinned" && winner.hostInstanceId === instanceId,
                role: winner.mode === "pinned" && winner.hostInstanceId === instanceId ? "primary" : "standby",
                reason: winner.mode === "pinned" && winner.hostInstanceId === instanceId ? "pinned_local" : "pinned_remote",
                mode: winner.mode,
                epoch: winner.epoch,
                detail: "ok",
              },
            };
          },
        },
      };
      return peer;
    };

    dstState.peers = [makePeer("peer-a", false), makePeer("peer-b", true)];

    const first = appServerService.setFactoryRefineryHost({
      repositoryKey: REPO,
      mode: "pinned",
      hostInstanceId: "peer-a",
    });
    await firstDemoteStarted;

    // Launch second handoff while first is blocked in Phase 1!
    const second = appServerService.setFactoryRefineryHost({
      repositoryKey: REPO,
      mode: "pinned",
      hostInstanceId: "peer-b",
    });

    // Local MUST stay fenced while first is in flight.
    const mid = await appServerService.evaluateLocalFactoryRefineryAuthority(REPO);
    expect(mid.authorized).toBe(false);

    releaseFirstDemote?.();
    const [res1, res2] = await Promise.all([first, second]);

    // Strictly monotonic epochs across serialized concurrent handoffs (1 then 2, NEVER colliding!).
    expect(res1.assignment.epoch).toBe(1);
    expect(res1.assignment.hostInstanceId).toBe("peer-a");
    expect(res2.assignment.epoch).toBe(2);
    expect(res2.assignment.hostInstanceId).toBe("peer-b");
    expect(dstState.refineryAssignments[REPO]?.epoch).toBe(2);
    expect(dstState.refineryAssignments[REPO]?.hostInstanceId).toBe("peer-b");
    // Every epoch observed in Phase 1/2 of first (1) strictly preceded second (2).
    expect(observedEpochs).toEqual([1, 1, 2, 2]);
  });

  it("scaling audit: coalesces K concurrent incoming Refinery syncs into 1 local project scan and caps reconnect RPC concurrency", async () => {
    const internals = appServerService as unknown as ServiceInternals;
    let releaseLocalScan: (() => void) | undefined;
    const listSpy = vi.spyOn(internals, "listLocalFactoryProjects").mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseLocalScan = resolve;
      });
      return [
        {
          key: "directory:/local/repo-0",
          label: "repo-0",
          path: "/local/repo-0",
          tracked: true,
          origin: { owner: "pwrdrvr", repository: "repo-0" },
          repositoryKey: "github.com/pwrdrvr/repo-0",
        },
      ];
    });

    // 1. Fire K = 16 concurrent incoming syncFactoryRefineryAssignmentForFederation RPCs.
    const incomingPromises = Array.from({ length: 16 }, (_, idx) =>
      appServerService.syncFactoryRefineryAssignmentForFederation({
        assignment: {
          repositoryKey: `github.com/pwrdrvr/repo-${idx}`,
          mode: "disabled",
          epoch: 1,
          updatedAt: 1_790_000_000_000,
        },
      }),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseLocalScan?.();
    await Promise.all(incomingPromises);

    // O(1) coalesced local scan instead of O(K = 16) scans!
    expect(listSpy).toHaveBeenCalledTimes(1);

    // 2. Reconnect sync with 12 stored assignments bounds max in-flight RPC concurrency to <= 4.
    let activeRpcs = 0;
    let peakRpcs = 0;
    const peer: DstPeerState = {
      instanceId: "peer-a",
      label: "Peer A",
      connected: true,
      failNextSync: false,
      assignment: undefined,
      backend: {
        syncFactoryRefineryAssignment: async (req) => {
          activeRpcs += 1;
          peakRpcs = Math.max(peakRpcs, activeRpcs);
          await new Promise<void>((resolve) => setImmediate(resolve));
          activeRpcs -= 1;
          return {
            ok: true,
            accepted: true,
            effectiveAssignment: req.assignment,
            authority: {
              repositoryKey: req.assignment.repositoryKey,
              authorized: false,
              role: "disabled",
              reason: "refinery_disabled",
              mode: "disabled",
              epoch: req.assignment.epoch,
              detail: "disabled",
            },
          };
        },
      },
    };
    dstState.peers = [peer];
    dstState.refineryAssignments = Object.fromEntries(
      Array.from({ length: 12 }, (_, idx) => [
        `github.com/pwrdrvr/repo-${idx}`,
        {
          repositoryKey: `github.com/pwrdrvr/repo-${idx}`,
          mode: "disabled" as const,
          epoch: 2,
          updatedAt: 1_790_000_000_000,
        },
      ]),
    );

    await appServerService.syncRefineryAssignmentsToPeer("peer-a");
    expect(peakRpcs).toBeGreaterThan(0);
    expect(peakRpcs).toBeLessThanOrEqual(4);
  });
});
