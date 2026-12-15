import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  FEDERATION_PROTOCOL_VERSION,
  PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY,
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
  gatewayInstanceId?: string;
  registerGatewayConnection(connection: {
    peerId: string;
    capabilities: string[];
    relaySupported?: boolean;
    peerDirectoryPaging?: boolean;
    navigationQueryProtocol?: 2;
    sendEnvelope: (envelope: FederationProtocolEnvelope) => void;
  }): void;
  unregisterGatewayConnection(connection: {
    peerId: string;
    capabilities: string[];
    sendEnvelope: (envelope: FederationProtocolEnvelope) => void;
  }): void;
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

function createNodeRuntime(
  localInstanceId: string,
  options?: { gatewayInstanceId?: string },
) {
  const stored = new Map<string, FederationPeerSummary>();
  const runtime = new DesktopFederationRuntime() as unknown as PropertyRuntime;
  const router = new FederationRouter({
    localInstanceId,
    peerRole: (peerId) => runtime.peerRole(peerId),
    authenticatesRelayedOrigin: (claimed, source) =>
      runtime.authenticatesRelayedOrigin(claimed, source),
    resolveRelayNextHop: (target) =>
      runtime.nextHopPeerId(target),
  });
  Object.assign(runtime, {
    localInstanceId,
    gatewayInstanceId: options?.gatewayInstanceId,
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
    publishPeerStatus: () => false,
    publishPeerLabelsChanged: () => {},
    publishHealthChanged: () => {},
    declareMemberRole: () => {},
    replayRelayedEventSubscriptions: () => {},
    syncDesiredEventSubscriptions: () => {},
    installEgressPolicy: () => {},
  });
  return { runtime, router, stored };
}

describe("Dual-hub split horizon and mixed-version self-repair", () => {
  it("never echoes upstream-learned or offline peers back to the gateway and self-repairs a poisoned v1.6.22 gateway on reconnect", () => {
    const M4_ID = "m4_root_gateway";
    const M5_ID = "m5_dual_hub";
    const OFFLINE_A = "2018_mbp";
    const OFFLINE_B = "m2_max";
    const ONLINE_SIBLING = "m5_dev_client";
    const OUTPOST_ONLINE = "linux_docker_online";
    const OUTPOST_OFFLINE = "linux_docker_offline";

    const m5 = createNodeRuntime(M5_ID, { gatewayInstanceId: M4_ID });
    m5.router.registerConnection({
      peerId: M4_ID,
      capabilities: ["gateway_relay", "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    m5.stored.set(OUTPOST_ONLINE, {
      id: OUTPOST_ONLINE,
      label: "Linux / docker",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation"],
      lastConnectedAt: 5_000,
    });
    m5.stored.set(OUTPOST_OFFLINE, {
      id: OUTPOST_OFFLINE,
      label: "Offline outpost",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation"],
      lastConnectedAt: 1_000,
    });
    m5.router.registerConnection({
      peerId: OUTPOST_ONLINE,
      capabilities: ["thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });

    // M4 sends both offline fleet peers and online siblings to M5.
    m5.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(M4_ID, M5_ID, [
        { id: M4_ID, label: "M4 Mini", role: "gateway", status: "connected", capabilities: ["gateway_relay"] },
        { id: ONLINE_SIBLING, label: "M5 Max / dev", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 4_000 },
        { id: OFFLINE_A, label: "2018 MBP", role: "client", status: "disconnected", capabilities: ["thread_navigation"], lastConnectedAt: 1_000 },
        { id: OFFLINE_B, label: "M2 Max", role: "client", status: "disconnected", capabilities: ["thread_navigation"], lastConnectedAt: 2_000 },
      ]),
      M4_ID,
    );

    const upstreamPage = m5.runtime.buildPeerDirectory(M4_ID);
    expect(upstreamPage.map((peer) => peer.id)).toEqual([M5_ID, OUTPOST_ONLINE]);
    expect(upstreamPage.every((peer) => peer.status === "connected")).toBe(true);

    // Downstream clients of M5 still receive the full view (excluding self).
    const downstreamIds = new Set(m5.runtime.buildPeerDirectory(OUTPOST_ONLINE).map((peer) => peer.id));
    expect(downstreamIds.has(M4_ID)).toBe(true);
    expect(downstreamIds.has(ONLINE_SIBLING)).toBe(true);
    expect(downstreamIds.has(OFFLINE_A)).toBe(true);

    // Simulate a poisoned v1.6.22 M4 gateway whose SQLite stores status="connected"
    // for every historical peer and whose remotePeerDirectory was previously
    // poisoned by an old M5 broadcast. Applying M5's clean replacement page
    // clears M4's remotePeerDirectory and heals every offline peer immediately.
    const v1622Stored = new Map<string, FederationPeerSummary>([
      [OFFLINE_A, { id: OFFLINE_A, label: "2018 MBP", role: "client", status: "connected", capabilities: [] }],
      [OFFLINE_B, { id: OFFLINE_B, label: "M2 Max", role: "client", status: "connected", capabilities: [] }],
      [OUTPOST_OFFLINE, { id: OUTPOST_OFFLINE, label: "Offline outpost", role: "client", status: "connected", capabilities: [] }],
      [ONLINE_SIBLING, { id: ONLINE_SIBLING, label: "M5 Max / dev", role: "client", status: "connected", capabilities: [] }],
      [M5_ID, { id: M5_ID, label: "M5 Max", role: "client", status: "connected", capabilities: [] }],
    ]);
    const v1622Direct = new Set<string>([M5_ID, ONLINE_SIBLING]);
    const v1622RemoteDir = new Map<string, FederationPeerSummary>([
      [OFFLINE_A, { id: OFFLINE_A, label: "2018 MBP", role: "client", status: "disconnected", capabilities: [] }],
      [OFFLINE_B, { id: OFFLINE_B, label: "M2 Max", role: "client", status: "disconnected", capabilities: [] }],
      [OUTPOST_OFFLINE, { id: OUTPOST_OFFLINE, label: "Offline outpost", role: "client", status: "disconnected", capabilities: [] }],
    ]);
    const v1622VisibleStatuses = () => {
      const merged = new Map<string, FederationPeerSummary>();
      for (const peer of v1622RemoteDir.values()) merged.set(peer.id, peer);
      for (const peer of v1622Stored.values()) merged.set(peer.id, peer);
      return new Map(
        [...merged.values()].map((peer) => [
          peer.id,
          v1622Direct.has(peer.id)
            ? "connected"
            : v1622RemoteDir.has(peer.id)
              ? peer.status
              : peer.status === "connected"
                ? "disconnected"
                : peer.status,
        ]),
      );
    };
    // Before M5's upgraded page arrives, v1.6.22 M4 wrongly reports all 3 offline peers as connected.
    expect(v1622VisibleStatuses().get(OFFLINE_A)).toBe("connected");
    expect(v1622VisibleStatuses().get(OFFLINE_B)).toBe("connected");
    expect(v1622VisibleStatuses().get(OUTPOST_OFFLINE)).toBe("connected");

    // v1.6.22 applyPeerDirectory clears remotePeerDirectory and installs upstreamPage.
    v1622RemoteDir.clear();
    for (const peer of upstreamPage) {
      if (peer.id !== M4_ID) v1622RemoteDir.set(peer.id, peer);
    }
    const healed = v1622VisibleStatuses();
    expect(healed.get(OFFLINE_A)).toBe("disconnected");
    expect(healed.get(OFFLINE_B)).toBe("disconnected");
    expect(healed.get(OUTPOST_OFFLINE)).toBe("disconnected");
    expect(healed.get(ONLINE_SIBLING)).toBe("connected");
    expect(healed.get(OUTPOST_ONLINE)).toBe("connected");
  });

  it("blocks echoed direct, disconnected, and stale-timestamp peers from a legacy (pre-split-horizon) dual hub without dropping its live outpost", () => {
    const M4_ID = "m4_root_gateway";
    const M5_ID = "m5_legacy_dual_hub";
    const SIBLING_ID = "m5_dev_client";
    const OFFLINE_PEER = "2018_mbp";
    const OUTPOST_ID = "linux_docker_outpost";

    const m4 = createNodeRuntime(M4_ID);
    m4.stored.set(M5_ID, {
      id: M5_ID,
      label: "M5 Max",
      role: "client",
      status: "connected",
      capabilities: ["gateway_relay", "thread_navigation"],
      lastConnectedAt: 1_000,
    });
    m4.stored.set(SIBLING_ID, {
      id: SIBLING_ID,
      label: "M5 Max / dev",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation"],
      lastConnectedAt: 1_500,
    });
    m4.stored.set(OFFLINE_PEER, {
      id: OFFLINE_PEER,
      label: "2018 MBP",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation"],
      lastConnectedAt: 500,
    });

    const m5Conn = {
      peerId: M5_ID,
      // Pre-split-horizon v1.6.22 hub: has gateway_relay, lacks peer_directory_split_horizon_v1.
      capabilities: ["gateway_relay", "thread_navigation"],
      relaySupported: true,
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2 as const,
      sendEnvelope: () => {},
    };
    const siblingConn = {
      peerId: SIBLING_ID,
      capabilities: ["thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2 as const,
      sendEnvelope: () => {},
    };
    m4.runtime.registerGatewayConnection(m5Conn);
    m4.runtime.registerGatewayConnection(siblingConn);

    // Legacy M5 echoes M4's direct SIBLING_ID (connected) and OFFLINE_PEER (both
    // poisoned connected with stale timestamp and disconnected) alongside its real Outpost.
    const legacyEchoPage: FederationPeerSummary[] = [
      { id: M5_ID, label: "M5 Max", role: "gateway", status: "connected", capabilities: ["gateway_relay"] },
      { id: OUTPOST_ID, label: "Linux / docker", role: "client", status: "connected", capabilities: ["thread_navigation"], navigationQueryProtocol: 2, lastConnectedAt: 2_000 },
      { id: SIBLING_ID, label: "M5 Max / dev", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 1_500 },
      { id: OFFLINE_PEER, label: "2018 MBP", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 500 },
    ];
    m4.runtime.applyPeerDirectory(peerDirectoryEnvelope(M5_ID, M4_ID, legacyEchoPage), M5_ID);

    expect(m4.runtime.visiblePeers().find((p) => p.id === OUTPOST_ID)?.status).toBe("connected");
    expect(m4.runtime.visiblePeers().find((p) => p.id === OFFLINE_PEER)?.status).toBe("disconnected");

    // When SIBLING_ID disconnects from M4, it must immediately become disconnected
    // rather than promoting legacy M5's echoed entry into a zombie loop.
    m4.runtime.unregisterGatewayConnection(siblingConn);
    expect(m4.runtime.visiblePeers().find((p) => p.id === SIBLING_ID)?.status).toBe("disconnected");

    // Even an in-flight legacy page arriving right after disconnect with the old
    // lastConnectedAt must be rejected.
    m4.runtime.applyPeerDirectory(peerDirectoryEnvelope(M5_ID, M4_ID, legacyEchoPage), M5_ID);
    expect(m4.runtime.visiblePeers().find((p) => p.id === SIBLING_ID)?.status).toBe("disconnected");
    expect(m4.runtime.visiblePeers().find((p) => p.id === OUTPOST_ID)?.status).toBe("connected");

    // A genuine later connection of SIBLING_ID downstream of M5 carries a strictly
    // newer lastConnectedAt and is accepted.
    m4.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(M5_ID, M4_ID, [
        ...legacyEchoPage.filter((entry) => entry.id !== SIBLING_ID),
        { id: SIBLING_ID, label: "M5 Max / dev", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 3_000 },
      ]),
      M5_ID,
    );
    expect(m4.runtime.visiblePeers().find((p) => p.id === SIBLING_ID)?.status).toBe("connected");
  });

  it("evicts an older non-gateway relay entry when that peer connects directly to the gateway", () => {
    const M4_ID = "m4_root_gateway";
    const M5_ID = "m5_dual_hub";
    const OUTPOST_ID = "moving_outpost";

    const m4 = createNodeRuntime(M4_ID);
    m4.stored.set(M5_ID, {
      id: M5_ID,
      label: "M5 Max",
      role: "client",
      status: "connected",
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY],
    });
    m4.runtime.registerGatewayConnection({
      peerId: M5_ID,
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY],
      relaySupported: true,
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    m4.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(M5_ID, M4_ID, [
        { id: OUTPOST_ID, label: "Outpost", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 2_000 },
      ]),
      M5_ID,
    );
    expect(m4.runtime.visiblePeers().find((p) => p.id === OUTPOST_ID)?.status).toBe("connected");

    // Outpost reconnects directly to M4, then disconnects directly from M4 before M5 refreshes.
    const outpostDirectConn = {
      peerId: OUTPOST_ID,
      capabilities: ["thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2 as const,
      sendEnvelope: () => {},
    };
    m4.runtime.registerGatewayConnection(outpostDirectConn);
    m4.runtime.unregisterGatewayConnection(outpostDirectConn);
    expect(m4.runtime.visiblePeers().find((p) => p.id === OUTPOST_ID)?.status).not.toBe("connected");
  });

  it("converges without ghost connected peers or upstream echoes across random coupled M4 <-> M5 topologies", () => {
    const M4_ID = "m4_root_gateway";
    const M5_ID = "m5_dual_hub";
    const PEERS = ["peer_a", "peer_b", "peer_c"] as const;

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.array(
          fc.oneof(
            fc.record({ kind: fc.constant("connect_m4" as const), peer: fc.constantFrom(...PEERS) }),
            fc.record({ kind: fc.constant("disconnect_m4" as const), peer: fc.constantFrom(...PEERS) }),
            fc.record({ kind: fc.constant("connect_m5" as const), peer: fc.constantFrom(...PEERS) }),
            fc.record({ kind: fc.constant("disconnect_m5" as const), peer: fc.constantFrom(...PEERS) }),
            fc.record({ kind: fc.constant("sync_m4_to_m5" as const) }),
            fc.record({ kind: fc.constant("sync_m5_to_m4" as const) }),
          ),
          { minLength: 4, maxLength: 20 },
        ),
        (m5IsLegacy, actions) => {
          const m4 = createNodeRuntime(M4_ID);
          const m5 = createNodeRuntime(M5_ID, { gatewayInstanceId: M4_ID });
          const m4Direct = new Map<string, { peerId: string; capabilities: string[]; sendEnvelope: () => void }>();
          const m5Direct = new Map<string, { peerId: string; capabilities: string[]; sendEnvelope: () => void }>();
          let clock = 1_000;

          // Seed historical offline rows in M4's SQLite with status="connected" (exact production behavior).
          for (const id of PEERS) {
            m4.stored.set(id, {
              id,
              label: id,
              role: "client",
              status: "connected",
              capabilities: ["thread_navigation"],
              lastConnectedAt: 500,
            });
          }
          m4.stored.set(M5_ID, {
            id: M5_ID,
            label: "M5",
            role: "client",
            status: "connected",
            capabilities: m5IsLegacy
              ? ["gateway_relay", "thread_navigation"]
              : ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
          });

          m4.runtime.registerGatewayConnection({
            peerId: M5_ID,
            capabilities: m5IsLegacy
              ? ["gateway_relay", "thread_navigation"]
              : ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
            relaySupported: true,
            peerDirectoryPaging: true,
            navigationQueryProtocol: 2,
            sendEnvelope: () => {},
          });
          m5.router.registerConnection({
            peerId: M4_ID,
            capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
            peerDirectoryPaging: true,
            navigationQueryProtocol: 2,
            sendEnvelope: () => {},
          });

          const syncM4ToM5 = () => {
            m5.runtime.applyPeerDirectory(
              peerDirectoryEnvelope(M4_ID, M5_ID, m4.runtime.buildPeerDirectory(M5_ID)),
              M4_ID,
            );
          };
          const syncM5ToM4 = () => {
            // When simulating a legacy v1.6.22 M5 hub, echo M5's entire visiblePeers()
            // without split horizon (exact v1.6.22 buildPeerDirectory behavior).
            const entries: FederationPeerSummary[] = m5IsLegacy
              ? [
                  { id: M5_ID, label: "M5", role: "gateway", status: "connected", capabilities: ["gateway_relay"] },
                  ...m5.runtime.visiblePeers().filter((peer) => peer.id !== M4_ID),
                ]
              : m5.runtime.buildPeerDirectory(M4_ID);
            if (!m5IsLegacy) {
              // Invariant: upgraded M5 never echoes M4-only or offline peers upstream.
              const upstreamIds = new Set(entries.map((peer) => peer.id));
              expect(upstreamIds.has(M5_ID)).toBe(true);
              for (const peer of entries) {
                expect(peer.status).toBe("connected");
                if (peer.id !== M5_ID) {
                  expect(m5Direct.has(peer.id)).toBe(true);
                }
              }
            }
            m4.runtime.applyPeerDirectory(
              peerDirectoryEnvelope(M5_ID, M4_ID, entries),
              M5_ID,
            );
          };

          syncM4ToM5();
          syncM5ToM4();

          for (const action of actions) {
            clock += 100;
            switch (action.kind) {
              case "connect_m4": {
                if (m5Direct.has(action.peer)) {
                  m5.runtime.unregisterGatewayConnection(m5Direct.get(action.peer)!);
                  m5Direct.delete(action.peer);
                }
                m4.stored.set(action.peer, {
                  id: action.peer,
                  label: action.peer,
                  role: "client",
                  status: "connected",
                  capabilities: ["thread_navigation"],
                  lastConnectedAt: clock,
                });
                const conn = { peerId: action.peer, capabilities: ["thread_navigation"], sendEnvelope: () => {} };
                m4Direct.set(action.peer, conn);
                m4.runtime.registerGatewayConnection(conn);
                break;
              }
              case "disconnect_m4": {
                const conn = m4Direct.get(action.peer);
                if (conn) {
                  m4Direct.delete(action.peer);
                  m4.runtime.unregisterGatewayConnection(conn);
                }
                break;
              }
              case "connect_m5": {
                if (m4Direct.has(action.peer)) {
                  m4.runtime.unregisterGatewayConnection(m4Direct.get(action.peer)!);
                  m4Direct.delete(action.peer);
                }
                m5.stored.set(action.peer, {
                  id: action.peer,
                  label: action.peer,
                  role: "client",
                  status: "connected",
                  capabilities: ["thread_navigation"],
                  lastConnectedAt: clock,
                });
                const conn = { peerId: action.peer, capabilities: ["thread_navigation"], sendEnvelope: () => {} };
                m5Direct.set(action.peer, conn);
                m5.runtime.registerGatewayConnection(conn);
                break;
              }
              case "disconnect_m5": {
                const conn = m5Direct.get(action.peer);
                if (conn) {
                  m5Direct.delete(action.peer);
                  m5.runtime.unregisterGatewayConnection(conn);
                }
                break;
              }
              case "sync_m4_to_m5":
                syncM4ToM5();
                break;
              case "sync_m5_to_m4":
                syncM5ToM4();
                break;
            }
          }

          // Final quiescence: deliver one round of directory updates in both directions.
          syncM4ToM5();
          syncM5ToM4();
          syncM4ToM5();

          // Oracle: after quiescence, M4 and M5 must agree 100% with actual live links.
          for (const id of PEERS) {
            const actuallyLive = m4Direct.has(id) || m5Direct.has(id);
            const m4Status = m4.runtime.visiblePeers().find((p) => p.id === id)?.status;
            const m5Status = m5.runtime.visiblePeers().find((p) => p.id === id)?.status;
            expect(m4Status === "connected").toBe(actuallyLive);
            expect(m5Status === "connected").toBe(actuallyLive);
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});
