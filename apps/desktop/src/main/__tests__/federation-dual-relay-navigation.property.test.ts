import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  FEDERATION_PROTOCOL_VERSION,
  type FederationPeerRole,
  type FederationPeerSummary,
  type FederationProtocolEnvelope,
} from "@pwragent/shared/contracts/federation";
import { FederationPeerUnavailableError } from "../federation/federation-peer-unavailable-error";
import { replacementPages } from "../federation/federation-replacement-pages";
import { FederationRouter } from "../federation/federation-router";
import {
  DesktopFederationRuntime,
  FederationNavigationUpgradeRequiredError,
} from "../federation/federation-runtime";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    readFederationConfig: () => ({
      mode: "gateway",
      compressionEnabled: false,
      allowPortForwarding: false,
      allowFilePush: false,
    }),
    resolveOutpostModelProxies: () => [],
  }),
}));

type PropertyRuntime = {
  router?: FederationRouter;
  localInstanceId?: string;
  unregisterPeer(peerId: string): void;
  buildPeerDirectory(recipientPeerId: string): FederationPeerSummary[];
  applyPeerDirectory(envelope: FederationProtocolEnvelope, sourcePeerId?: string): boolean;
  visiblePeers(): FederationPeerSummary[];
  peerRole(peerId: string): FederationPeerRole;
  authenticatesRelayedOrigin(claimed: string, source: string): boolean;
  nextHopPeerId(target: string): string | undefined;
  assertRemoteNavigationQueryProtocol: DesktopFederationRuntime["assertRemoteNavigationQueryProtocol"];
};

function peerDirectoryEnvelope(
  sourceInstanceId: string,
  targetInstanceId: string,
  peers: FederationPeerSummary[],
): FederationProtocolEnvelope {
  const pages = replacementPages(peers);
  expect(pages).toHaveLength(1);
  return {
    id: `dir-${sourceInstanceId}-${targetInstanceId}`,
    kind: "notification",
    method: "federation.peerDirectoryPage",
    params: pages[0],
    protocolVersion: FEDERATION_PROTOCOL_VERSION,
    sourceInstanceId,
    targetInstanceId,
    createdAt: 1,
  };
}

describe("Dual-mode cascading relay state-machine properties", () => {
  it("matches the routing, protocol, revocation, containment, and origin-auth oracle across arbitrary dual-hub state transitions", () => {
    const HUB_A = "hub_a";
    const HUB_B = "hub_b";
    const TARGET = "target_outpost";
    const LOCAL = "root_gateway";

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            storedState: fc.constantFrom("none" as const, "full" as const, "contained" as const, "revoked" as const),
            directState: fc.constantFrom("none" as const, "v2" as const, "legacy" as const),
            hubAConnected: fc.boolean(),
            hubARelay: fc.boolean(),
            hubAContained: fc.boolean(),
            hubAAdvertises: fc.constantFrom("none" as const, "v2_full" as const, "v2_contained" as const, "legacy_full" as const, "disconnected" as const),
            hubASendsLateFrameWhenOffline: fc.boolean(),
            hubBConnected: fc.boolean(),
            hubBAdvertises: fc.constantFrom("none" as const, "v2_full" as const, "disconnected" as const),
          }),
          { minLength: 2, maxLength: 10 },
        ),
        (steps) => {
          const stored = new Map<string, FederationPeerSummary>();
          const publishedStatuses: Array<{ instanceId: string; status: string }> = [];
          const runtime = new DesktopFederationRuntime() as unknown as PropertyRuntime;
          const router = new FederationRouter({
            localInstanceId: LOCAL,
            peerRole: (peerId) => runtime.peerRole(peerId),
            authenticatesRelayedOrigin: (claimed, source) =>
              runtime.authenticatesRelayedOrigin(claimed, source),
            resolveRelayNextHop: (target) =>
              runtime.nextHopPeerId(target),
          });
          Object.assign(runtime, {
            localInstanceId: LOCAL,
            router,
            store: () => ({
              getPeer: (id: string) => stored.get(id),
              listPeers: () => [...stored.values()],
            }),
            defaultPeerLabel: (id: string) => id,
            defaultPeerRole: () => "client",
            celestialAssignments: new Map(),
            shortNames: {
              reconcile: () => {},
              announce: () => {},
              shortLabelFor: () => undefined,
            },
            scheduleOutpostModelProxyReconcileIfConfigured: () => {},
            publishPeerStatus: (instanceId: string, status: string) => {
              publishedStatuses.push({ instanceId, status });
              return false;
            },
            publishPeerLabelsChanged: () => {},
            publishHealthChanged: () => {},
          });

          const registerHub = (hubId: string, connected: boolean, relay: boolean, contained: boolean) => {
            stored.set(hubId, {
              id: hubId,
              label: hubId,
              role: "dual",
              status: "connected",
              permissionRole: contained ? "contained" : "full",
              capabilities: !contained && relay ? ["gateway_relay", "thread_navigation"] : ["thread_navigation"],
            });
            if (connected) {
              router.registerConnection({
                peerId: hubId,
                capabilities: !contained && relay ? ["gateway_relay", "thread_navigation"] : ["thread_navigation"],
                peerDirectoryPaging: true,
                navigationQueryProtocol: 2,
                sendEnvelope: () => {},
              });
            } else {
              runtime.unregisterPeer(hubId);
            }
          };

          const advertisedSummary = (
            mode: "none" | "v2_full" | "v2_contained" | "legacy_full" | "disconnected",
            label: string,
          ): FederationPeerSummary | undefined => {
            if (mode === "none") return undefined;
            if (mode === "disconnected") {
              return { id: TARGET, label, role: "client", status: "disconnected", capabilities: ["thread_navigation"] };
            }
            return {
              id: TARGET,
              label,
              role: "client",
              status: "connected",
              permissionRole: mode === "v2_contained" ? "contained" : "full",
              capabilities: ["thread_navigation"],
              ...(mode === "legacy_full" ? {} : { navigationQueryProtocol: 2 as const }),
            };
          };

          for (const step of steps) {
            publishedStatuses.length = 0;
            if (step.storedState === "none") {
              stored.delete(TARGET);
            } else {
              stored.set(TARGET, {
                id: TARGET,
                label: "Stale Direct Label",
                role: "client",
                status: step.storedState === "revoked" ? "revoked" : "connected",
                revokedAt: step.storedState === "revoked" ? 500 : undefined,
                permissionRole: step.storedState === "contained" ? "contained" : "full",
                capabilities: ["thread_navigation"],
              });
            }

            if (step.directState === "none") {
              router.unregisterConnection(TARGET);
            } else {
              router.registerConnection({
                peerId: TARGET,
                capabilities: ["thread_navigation"],
                navigationQueryProtocol: step.directState === "v2" ? 2 : undefined,
                sendEnvelope: () => {},
              });
            }

            registerHub(HUB_A, step.hubAConnected, step.hubARelay, step.hubAContained);
            registerHub(HUB_B, step.hubBConnected, true, false);

            if (step.hubAConnected || step.hubASendsLateFrameWhenOffline) {
              const entry = advertisedSummary(step.hubAAdvertises, "Via Hub A");
              runtime.applyPeerDirectory(
                peerDirectoryEnvelope(HUB_A, LOCAL, entry ? [entry] : []),
                HUB_A,
              );
            }
            if (step.hubBConnected) {
              const entry = advertisedSummary(step.hubBAdvertises, "Via Hub B");
              runtime.applyPeerDirectory(
                peerDirectoryEnvelope(HUB_B, LOCAL, entry ? [entry] : []),
                HUB_B,
              );
            }

            const locallyRevoked = step.storedState === "revoked";
            const hubACanAdvertise = step.hubAConnected && step.hubARelay && !step.hubAContained;
            const hubALive =
              hubACanAdvertise
              && (
                step.hubAAdvertises === "v2_full"
                || step.hubAAdvertises === "v2_contained"
                || step.hubAAdvertises === "legacy_full"
              );
            const hubBLive = step.hubBConnected && step.hubBAdvertises === "v2_full";

            const visible = runtime.visiblePeers().find((peer) => peer.id === TARGET);
            const targetPublished = publishedStatuses.filter((entry) => entry.instanceId === TARGET);

            if (step.directState !== "none") {
              expect(visible?.status).toBe("connected");
              expect(targetPublished.every((entry) => entry.status === "connected")).toBe(true);
              expect(runtime.buildPeerDirectory(HUB_A).some((peer) => peer.id === TARGET)).toBe(true);
              expect(runtime.buildPeerDirectory(HUB_B).some((peer) => peer.id === TARGET)).toBe(true);
              if (step.directState === "v2") {
                expect(visible?.navigationQueryProtocol).toBe(2);
                expect(() => runtime.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: TARGET })).not.toThrow();
              } else {
                expect(visible?.navigationQueryProtocol).toBeUndefined();
                expect(() => runtime.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: TARGET }))
                  .toThrow(FederationNavigationUpgradeRequiredError);
              }
              expect(router.authenticatesOrigin({
                id: "spoof-direct", kind: "response", requestId: "r", result: {},
                protocolVersion: 1, sourceInstanceId: TARGET, targetInstanceId: LOCAL, hopCount: 1, createdAt: 1,
              }, HUB_A)).toBe(false);
            } else if (locallyRevoked) {
              expect(visible?.status).toBe("revoked");
              expect(targetPublished.some((entry) => entry.status === "connected")).toBe(false);
              expect(() => runtime.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: TARGET }))
                .toThrow(FederationPeerUnavailableError);
              expect(router.authenticatesOrigin({
                id: "spoof-revoked", kind: "response", requestId: "r", result: {},
                protocolVersion: 1, sourceInstanceId: TARGET, targetInstanceId: LOCAL, hopCount: 1, createdAt: 1,
              }, HUB_A)).toBe(false);
              expect(router.authenticatesOrigin({
                id: "spoof-revoked-b", kind: "response", requestId: "r", result: {},
                protocolVersion: 1, sourceInstanceId: TARGET, targetInstanceId: LOCAL, hopCount: 1, createdAt: 1,
              }, HUB_B)).toBe(false);
            } else if (hubALive || hubBLive) {
              expect(visible?.status).toBe("connected");
              const authA = router.authenticatesOrigin({
                id: "resp-a", kind: "response", requestId: "r", result: {},
                protocolVersion: 1, sourceInstanceId: TARGET, targetInstanceId: LOCAL, hopCount: 1, createdAt: 1,
              }, HUB_A);
              const authB = router.authenticatesOrigin({
                id: "resp-b", kind: "response", requestId: "r", result: {},
                protocolVersion: 1, sourceInstanceId: TARGET, targetInstanceId: LOCAL, hopCount: 1, createdAt: 1,
              }, HUB_B);
              expect(Number(authA) + Number(authB)).toBe(1);
              if (authA) {
                expect(hubALive).toBe(true);
                expect(runtime.buildPeerDirectory(HUB_A).some((peer) => peer.id === TARGET)).toBe(false);
              }
              if (authB) {
                expect(hubBLive).toBe(true);
                expect(runtime.buildPeerDirectory(HUB_B).some((peer) => peer.id === TARGET)).toBe(false);
              }
              const expectedProtocol =
                authA && step.hubAAdvertises === "legacy_full" ? undefined : 2;
              const expectedContained =
                step.storedState === "contained"
                || (authA && step.hubAAdvertises === "v2_contained");
              expect(visible?.navigationQueryProtocol).toBe(expectedProtocol);
              if (expectedContained) {
                expect(visible?.permissionRole).toBe("contained");
              } else {
                expect(visible?.permissionRole).not.toBe("contained");
              }
              if (expectedProtocol === 2) {
                expect(() => runtime.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: TARGET })).not.toThrow();
              } else {
                expect(() => runtime.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: TARGET }))
                  .toThrow(FederationNavigationUpgradeRequiredError);
              }
              expect(router.authenticatesOrigin({
                id: "no-hop", kind: "response", requestId: "r", result: {},
                protocolVersion: 1, sourceInstanceId: TARGET, targetInstanceId: LOCAL, createdAt: 1,
              }, authA ? HUB_A : HUB_B)).toBe(false);
            } else {
              expect(visible?.status).not.toBe("connected");
              expect(() => runtime.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: TARGET }))
                .toThrow(FederationPeerUnavailableError);
            }
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});
