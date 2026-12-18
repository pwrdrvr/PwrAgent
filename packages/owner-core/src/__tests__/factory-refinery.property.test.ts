import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  FactoryRefineryAssignment,
  FactoryRefineryMode,
} from "@pwragent/shared/factory-refinery";
import {
  compareFactoryRefineryAssignments,
  compareRefineryElectionCandidates,
  evaluateFactoryRefineryAuthority,
  nextFactoryRefineryEpoch,
  planFactoryRefineryHandoffOrder,
  reconcileFactoryRefineryAssignment,
  resolveHighestFactoryRefineryAssignment,
  type FactoryRefineryPeerObservation,
} from "../factory-refinery";

const REPO_KEY = "github.com/pwrdrvr/pwragent";

const modeArb: fc.Arbitrary<FactoryRefineryMode> = fc.constantFrom("auto", "pinned", "disabled");
const hostIdArb = fc.constantFrom("host-a", "host-b", "host-c", "host-d", "outpost-z");

const assignmentArb: fc.Arbitrary<FactoryRefineryAssignment> = fc.record({
  repositoryKey: fc.constant(REPO_KEY),
  mode: modeArb,
  hostInstanceId: fc.option(hostIdArb, { nil: undefined }),
  hostLabel: fc.option(fc.constantFrom("Alpha", "Beta", "Outpost"), { nil: undefined }),
  epoch: fc.integer({ min: 0, max: 20 }),
  updatedAt: fc.integer({ min: 1_700_000_000_000, max: 1_700_000_000_050 }),
  updatedByInstanceId: fc.option(hostIdArb, { nil: undefined }),
}).map((entry) => ({
  repositoryKey: entry.repositoryKey,
  mode: entry.mode,
  ...(entry.mode === "pinned"
    ? { hostInstanceId: entry.hostInstanceId ?? "host-a", hostLabel: entry.hostLabel ?? "Alpha" }
    : {}),
  epoch: entry.epoch,
  updatedAt: entry.updatedAt,
  ...(entry.updatedByInstanceId ? { updatedByInstanceId: entry.updatedByInstanceId } : {}),
}));

describe("Singleton Refinery fencing-epoch semilattice", () => {
  it("reconcileFactoryRefineryAssignment is commutative, associative, and idempotent", () => {
    fc.assert(
      fc.property(assignmentArb, assignmentArb, assignmentArb, (a, b, c) => {
        // Idempotence
        const aa = reconcileFactoryRefineryAssignment(a, a);
        expect(aa.changed).toBe(false);
        expect(aa.assignment).toEqual(a);

        // Commutativity (equivalent winner modulo non-key cosmetic fields like hostLabel)
        const ab = reconcileFactoryRefineryAssignment(a, b).assignment;
        const ba = reconcileFactoryRefineryAssignment(b, a).assignment;
        expect(compareFactoryRefineryAssignments(ab, ba)).toBe(0);

        // Associativity
        const ab_c = reconcileFactoryRefineryAssignment(ab, c).assignment;
        const bc = reconcileFactoryRefineryAssignment(b, c).assignment;
        const a_bc = reconcileFactoryRefineryAssignment(a, bc).assignment;
        expect(compareFactoryRefineryAssignments(ab_c, a_bc)).toBe(0);

        // Dominance of strictly higher epoch
        if (a.epoch > b.epoch) {
          expect(reconcileFactoryRefineryAssignment(b, a).assignment.epoch).toBe(a.epoch);
          expect(reconcileFactoryRefineryAssignment(a, b).changed).toBe(false);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("enforces deterministic 5-level tie-breaking, reports changed accurately, and strips hostInstanceId for non-pinned modes", () => {
    const base: FactoryRefineryAssignment = {
      repositoryKey: REPO_KEY,
      mode: "auto",
      epoch: 3,
      updatedAt: 1000,
      updatedByInstanceId: "host-b",
    };

    // Level 1: epoch beats everything
    expect(compareFactoryRefineryAssignments({ ...base, epoch: 4, updatedAt: 1 }, base)).toBeGreaterThan(0);
    // Level 2: newer updatedAt wins at same epoch
    expect(compareFactoryRefineryAssignments({ ...base, updatedAt: 1001 }, base)).toBeGreaterThan(0);
    // Level 3: fail-closed mode rank (disabled > pinned > auto)
    const pinned: FactoryRefineryAssignment = { ...base, mode: "pinned", hostInstanceId: "host-b" };
    const disabled: FactoryRefineryAssignment = { ...base, mode: "disabled" };
    expect(compareFactoryRefineryAssignments(disabled, pinned)).toBeGreaterThan(0);
    expect(compareFactoryRefineryAssignments(pinned, base)).toBeGreaterThan(0);
    // Level 4: lexicographically smaller updatedByInstanceId wins
    expect(compareFactoryRefineryAssignments({ ...base, updatedByInstanceId: "host-a" }, base)).toBeGreaterThan(0);
    // Level 5: lexicographically smaller hostInstanceId wins for pinned
    expect(
      compareFactoryRefineryAssignments({ ...pinned, hostInstanceId: "host-a" }, pinned),
    ).toBeGreaterThan(0);

    // reconcileFactoryRefineryAssignment reports changed=true on initial and dominating incoming, false on stale
    const first = reconcileFactoryRefineryAssignment(undefined, {
      ...base,
      repositoryKey: "HTTPS://GitHub.com/PwrDrvr/PwrAgent.git",
      hostInstanceId: "spoofed-host",
      hostLabel: "Spoofed",
    });
    expect(first.changed).toBe(true);
    expect(first.assignment.repositoryKey).toBe(REPO_KEY);
    expect(first.assignment.hostInstanceId).toBeUndefined();
    expect(first.assignment.hostLabel).toBeUndefined();

    const upgraded = reconcileFactoryRefineryAssignment(first.assignment, disabled);
    expect(upgraded.changed).toBe(true);
    expect(upgraded.assignment.mode).toBe("disabled");

    const stale = reconcileFactoryRefineryAssignment(upgraded.assignment, base);
    expect(stale.changed).toBe(false);
    expect(stale.assignment.mode).toBe("disabled");
  });

  it("nextFactoryRefineryEpoch strictly dominates every known epoch", () => {
    fc.assert(
      fc.property(fc.array(fc.option(assignmentArb, { nil: undefined }), { maxLength: 10 }), (known) => {
        const next = nextFactoryRefineryEpoch(known);
        expect(next).toBeGreaterThanOrEqual(1);
        for (const item of known) {
          if (item) {
            expect(next).toBeGreaterThan(item.epoch);
          }
        }
      }),
      { numRuns: 80 },
    );
  });
});

describe("Singleton Refinery safety invariant (no multi-master split-brain)", () => {
  interface ClusterNode {
    instanceId: string;
    instanceLabel: string;
    isAlwaysOn: boolean;
    eligible: boolean;
    hasRepository: boolean;
  }

  const clusterArb = fc.integer({ min: 2, max: 6 }).chain((size) => {
    const ids = Array.from({ length: size }, (_, index) => `node-${index + 1}`);
    const nodesArb = fc.tuple(
      ...ids.map((instanceId, index) =>
        fc.record({
          instanceId: fc.constant(instanceId),
          instanceLabel: fc.constant(`Host ${index + 1}`),
          isAlwaysOn: fc.boolean(),
          eligible: fc.boolean(),
          hasRepository: fc.boolean(),
        }),
      ),
    );
    // Arbitrary directed visibility matrix (supports asymmetric & non-transitive partitions)
    const linksArb = fc.array(
      fc.record({
        connected: fc.boolean(),
        supportsFactoryV2: fc.boolean(),
        confirmedAbsence: fc.boolean(),
      }),
      { minLength: size * size, maxLength: size * size },
    );
    const modeChoiceArb = fc.oneof(
      fc.constant(undefined as FactoryRefineryAssignment | undefined),
      fc.record({
        repositoryKey: fc.constant(REPO_KEY),
        mode: modeArb,
        hostInstanceId: fc.constantFrom(...ids),
        epoch: fc.integer({ min: 1, max: 5 }),
        updatedAt: fc.constant(1_700_000_000_000),
      }).map((entry): FactoryRefineryAssignment => ({
        repositoryKey: entry.repositoryKey,
        mode: entry.mode,
        ...(entry.mode === "pinned" ? { hostInstanceId: entry.hostInstanceId } : {}),
        epoch: entry.epoch,
        updatedAt: entry.updatedAt,
      })),
    );
    return fc.record({
      nodes: nodesArb,
      links: linksArb,
      assignment: modeChoiceArb,
    });
  });

  it("authorizes AT MOST ONE host across arbitrary asymmetric/non-transitive partitions", () => {
    fc.assert(
      fc.property(clusterArb, ({ nodes, links, assignment }) => {
        const size = nodes.length;
        const decisions = nodes.map((node: ClusterNode, i) => {
          const peers: FactoryRefineryPeerObservation[] = [];
          for (let j = 0; j < size; j++) {
            if (i === j) continue;
            const peer = nodes[j]!;
            const link = links[i * size + j]!;
            // A node can only know `hasRepository: "no"` if the peer actually
            // doesn't host the repo AND was observed (or confirmed absent).
            // A peer that DOES host the repo is either `"yes"` or `"unknown"`.
            const hasRepository: "yes" | "no" | "unknown" = !link.connected || !link.supportsFactoryV2
              ? (!peer.hasRepository && link.confirmedAbsence ? "no" : "unknown")
              : (peer.hasRepository ? "yes" : "no");
            peers.push({
              instanceId: peer.instanceId,
              instanceLabel: peer.instanceLabel,
              status: link.connected ? "connected" : "disconnected",
              supportsFactoryV2: link.supportsFactoryV2,
              hasRepository,
              refineryEligible: peer.hasRepository && peer.eligible,
              isAlwaysOn: peer.isAlwaysOn,
              observedAssignment: link.connected ? assignment : undefined,
            });
          }
          return evaluateFactoryRefineryAuthority({
            repositoryKey: REPO_KEY,
            localInstanceId: node.instanceId,
            localInstanceLabel: node.instanceLabel,
            localEligible: node.hasRepository && node.eligible,
            localIsAlwaysOn: node.isAlwaysOn,
            localAssignment: assignment,
            peers,
          });
        });

        const authorizedNodes = decisions.filter((decision) => decision.authorized);
        // Core safety invariant: NEVER more than one Refinery host!
        expect(authorizedNodes.length).toBeLessThanOrEqual(1);

        if (assignment?.mode === "disabled") {
          expect(authorizedNodes).toHaveLength(0);
        }
        if (assignment?.mode === "pinned" && authorizedNodes.length === 1) {
          expect(authorizedNodes[0]!.activeHostInstanceId).toBe(assignment.hostInstanceId);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("elects EXACTLY ONE deterministic winner in auto mode when all repo peers are mutually connected with v2", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            isAlwaysOn: fc.boolean(),
            eligible: fc.boolean(),
            hasRepository: fc.boolean(),
          }),
          { minLength: 2, maxLength: 6 },
        ),
        (rawNodes) => {
          const nodes: ClusterNode[] = rawNodes.map((n, index) => ({
            instanceId: `node-${index + 1}`,
            instanceLabel: `Host ${index + 1}`,
            ...n,
          }));
          const eligibleCandidates = nodes
            .filter((node) => node.hasRepository && node.eligible)
            .sort(compareRefineryElectionCandidates);

          const decisions = nodes.map((node) => {
            const peers: FactoryRefineryPeerObservation[] = nodes
              .filter((other) => other.instanceId !== node.instanceId)
              .map((other) => ({
                instanceId: other.instanceId,
                instanceLabel: other.instanceLabel,
                status: "connected",
                supportsFactoryV2: true,
                hasRepository: other.hasRepository ? "yes" : "no",
                refineryEligible: other.hasRepository && other.eligible,
                isAlwaysOn: other.isAlwaysOn,
              }));
            return {
              node,
              decision: evaluateFactoryRefineryAuthority({
                repositoryKey: REPO_KEY,
                localInstanceId: node.instanceId,
                localInstanceLabel: node.instanceLabel,
                localEligible: node.hasRepository && node.eligible,
                localIsAlwaysOn: node.isAlwaysOn,
                peers,
              }),
            };
          });

          const winners = decisions.filter((entry) => entry.decision.authorized);
          if (eligibleCandidates.length === 0) {
            expect(winners).toHaveLength(0);
          } else {
            expect(winners).toHaveLength(1);
            expect(winners[0]!.node.instanceId).toBe(eligibleCandidates[0]!.instanceId);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("fails closed under a 3-node non-transitive partition (A<->B, B<->C, A-x-C)", () => {
    // Node A sees B connected and C disconnected; Node C sees B connected and A disconnected.
    const decisionA = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "a",
      localInstanceLabel: "A",
      localEligible: true,
      peers: [
        { instanceId: "b", instanceLabel: "B", status: "connected", supportsFactoryV2: true, hasRepository: "yes", refineryEligible: true },
        { instanceId: "c", instanceLabel: "C", status: "disconnected", supportsFactoryV2: true, hasRepository: "unknown", refineryEligible: false },
      ],
    });
    const decisionC = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "c",
      localInstanceLabel: "C",
      localEligible: true,
      peers: [
        { instanceId: "a", instanceLabel: "A", status: "disconnected", supportsFactoryV2: true, hasRepository: "unknown", refineryEligible: false },
        { instanceId: "b", instanceLabel: "B", status: "connected", supportsFactoryV2: true, hasRepository: "yes", refineryEligible: true },
      ],
    });
    expect(decisionA.authorized).toBe(false);
    expect(decisionA.reason).toBe("peer_offline_in_auto");
    expect(decisionC.authorized).toBe(false);
    expect(decisionC.reason).toBe("peer_offline_in_auto");
  });

  it("prefers an always-on Outpost over an interactive laptop with a lexicographically smaller ID", () => {
    const outpost = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "z-outpost",
      localInstanceLabel: "Linux Outpost",
      localEligible: true,
      localIsAlwaysOn: true,
      peers: [
        {
          instanceId: "a-laptop",
          instanceLabel: "Laptop",
          status: "connected",
          supportsFactoryV2: true,
          hasRepository: "yes",
          refineryEligible: true,
          isAlwaysOn: false,
        },
      ],
    });
    const laptop = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "a-laptop",
      localInstanceLabel: "Laptop",
      localEligible: true,
      localIsAlwaysOn: false,
      peers: [
        {
          instanceId: "z-outpost",
          instanceLabel: "Linux Outpost",
          status: "connected",
          supportsFactoryV2: true,
          hasRepository: "yes",
          refineryEligible: true,
          isAlwaysOn: true,
        },
      ],
    });
    expect(outpost.authorized).toBe(true);
    expect(outpost.reason).toBe("elected_auto");
    expect(laptop.authorized).toBe(false);
    expect(laptop.reason).toBe("elected_remote");
    expect(laptop.activeHostInstanceId).toBe("z-outpost");
  });

  it("never silently fails over when a pinned Refinery host is offline", () => {
    const pinnedToOutpost: FactoryRefineryAssignment = {
      repositoryKey: REPO_KEY,
      mode: "pinned",
      hostInstanceId: "outpost-1",
      hostLabel: "Outpost",
      epoch: 3,
      updatedAt: 1_700_000_000_000,
    };
    const standby = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "m5-max",
      localInstanceLabel: "M5 Max",
      localEligible: true,
      localAssignment: pinnedToOutpost,
      peers: [
        {
          instanceId: "outpost-1",
          instanceLabel: "Outpost",
          status: "disconnected",
          supportsFactoryV2: true,
          hasRepository: "yes",
          refineryEligible: true,
        },
      ],
    });
    expect(standby.authorized).toBe(false);
    expect(standby.role).toBe("standby");
    expect(standby.reason).toBe("pinned_remote");
    expect(standby.detail).toContain("offline");
  });

  it("ignores offline peers confirmed NOT to host the repository in auto mode", () => {
    const local = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "m2-max",
      localInstanceLabel: "M2 Max",
      localEligible: true,
      peers: [
        {
          instanceId: "unrelated-box",
          instanceLabel: "Unrelated Box",
          status: "disconnected",
          supportsFactoryV2: true,
          hasRepository: "no",
          refineryEligible: false,
        },
      ],
    });
    expect(local.authorized).toBe(true);
    expect(local.reason).toBe("standalone_local");
  });

  it("converges heterogeneous epochs on connected peers via resolveHighestFactoryRefineryAssignment", () => {
    const older: FactoryRefineryAssignment = {
      repositoryKey: REPO_KEY,
      mode: "pinned",
      hostInstanceId: "m5-max",
      epoch: 1,
      updatedAt: 1_700_000_000_000,
    };
    const newer: FactoryRefineryAssignment = {
      repositoryKey: REPO_KEY,
      mode: "pinned",
      hostInstanceId: "m2-max",
      epoch: 2,
      updatedAt: 1_700_000_000_500,
    };
    expect(resolveHighestFactoryRefineryAssignment([older, newer])).toEqual(newer);
    const staleHost = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "m5-max",
      localInstanceLabel: "M5 Max",
      localEligible: true,
      localAssignment: older,
      peers: [
        {
          instanceId: "m2-max",
          instanceLabel: "M2 Max",
          status: "connected",
          supportsFactoryV2: true,
          hasRepository: "yes",
          refineryEligible: true,
          observedAssignment: newer,
        },
      ],
    });
    expect(staleHost.authorized).toBe(false);
    expect(staleHost.epoch).toBe(2);
    expect(staleHost.activeHostInstanceId).toBe("m2-max");
  });

  it("ignores self-peer entries, enforces disabled role/reason, and fails closed on ineligible or malformed pins", () => {
    // Self-peer and empty instanceId entries must be ignored so local stays standalone_local.
    const selfFiltered = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "local-1",
      localInstanceLabel: "Local 1",
      localEligible: true,
      peers: [
        { instanceId: "local-1", instanceLabel: "Self", status: "disconnected", supportsFactoryV2: false, hasRepository: "yes", refineryEligible: true },
        { instanceId: "", instanceLabel: "Empty", status: "disconnected", supportsFactoryV2: false, hasRepository: "yes", refineryEligible: true },
      ],
    });
    expect(selfFiltered.authorized).toBe(true);
    expect(selfFiltered.reason).toBe("standalone_local");

    // Disabled assignment returns role: disabled, reason: refinery_disabled.
    const disabled = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "local-1",
      localInstanceLabel: "Local 1",
      localEligible: true,
      localAssignment: { repositoryKey: REPO_KEY, mode: "disabled", epoch: 2, updatedAt: 1000 },
      peers: [],
    });
    expect(disabled.authorized).toBe(false);
    expect(disabled.role).toBe("disabled");
    expect(disabled.reason).toBe("refinery_disabled");

    // Pinned local but ineligible fails closed with local_ineligible.
    const pinnedIneligible = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "local-1",
      localInstanceLabel: "Local 1",
      localEligible: false,
      localAssignment: { repositoryKey: REPO_KEY, mode: "pinned", hostInstanceId: "local-1", epoch: 3, updatedAt: 1000 },
      peers: [],
    });
    expect(pinnedIneligible.authorized).toBe(false);
    expect(pinnedIneligible.reason).toBe("local_ineligible");

    // Malformed pin missing hostInstanceId fails closed.
    const malformedPin = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "local-1",
      localInstanceLabel: "Local 1",
      localEligible: true,
      localAssignment: { repositoryKey: REPO_KEY, mode: "pinned", epoch: 3, updatedAt: 1000 },
      peers: [],
    });
    expect(malformedPin.authorized).toBe(false);
    expect(malformedPin.reason).toBe("pinned_remote");

    // Auto mode when local is ineligible reports elected remote peer when all peers connected.
    const remoteOnlyViewer = evaluateFactoryRefineryAuthority({
      repositoryKey: REPO_KEY,
      localInstanceId: "viewer-1",
      localInstanceLabel: "Viewer",
      localEligible: false,
      peers: [
        { instanceId: "outpost-1", instanceLabel: "Outpost", status: "connected", supportsFactoryV2: true, hasRepository: "yes", refineryEligible: true, isAlwaysOn: true },
      ],
    });
    expect(remoteOnlyViewer.authorized).toBe(false);
    expect(remoteOnlyViewer.reason).toBe("local_ineligible");
    expect(remoteOnlyViewer.activeHostInstanceId).toBe("outpost-1");
  });
});

describe("Two-phase demote-first Refinery handoff planner", () => {
  it("always demotes every non-target peer before promoting the target host", () => {
    fc.assert(
      fc.property(
        fc.option(hostIdArb, { nil: undefined }),
        fc.array(hostIdArb, { maxLength: 8 }),
        (targetHostInstanceId, connectedPeerIds) => {
          const plan = planFactoryRefineryHandoffOrder({
            targetHostInstanceId,
            connectedPeerIds,
          });
          const uniquePeers = [...new Set(connectedPeerIds)].sort();
          if (targetHostInstanceId) {
            expect(plan.demoteFirst).not.toContain(targetHostInstanceId);
            const expectedDemote = uniquePeers.filter((id) => id !== targetHostInstanceId);
            const expectedPromote = uniquePeers.includes(targetHostInstanceId) ? [targetHostInstanceId] : [];
            expect(plan.demoteFirst).toEqual(expectedDemote);
            expect(plan.promoteLast).toEqual(expectedPromote);
          } else {
            expect(plan.demoteFirst).toEqual(uniquePeers);
            expect(plan.promoteLast).toEqual([]);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
