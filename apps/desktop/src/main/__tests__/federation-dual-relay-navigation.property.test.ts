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
  disconnectAdvertisedPeers(reason: string): {
    published: Set<string>;
    directoryChanged: boolean;
  };
  broadcastPeerDirectory(excludePeerId?: string): void;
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
  options?: { gatewayInstanceId?: string; trackCounters?: boolean },
) {
  const stored = new Map<string, FederationPeerSummary>();
  const counters = {
    getPeer: 0,
    listPeers: 0,
    readRuntimeConfig: 0,
    receiverPermissions: 0,
    celestialIconFor: 0,
  };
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
      getPeer: (id: string) => {
        counters.getPeer += 1;
        return stored.get(id);
      },
      listPeers: () => {
        counters.listPeers += 1;
        return [...stored.values()];
      },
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
  if (options?.trackCounters) {
    const rawRuntime = runtime as unknown as {
      readRuntimeConfig: () => unknown;
      receiverPermissions: () => unknown;
      celestialIconFor: (peerId: string) => unknown;
    };
    const origReadConfig = rawRuntime.readRuntimeConfig.bind(runtime);
    const origReceiverPerms = rawRuntime.receiverPermissions.bind(runtime);
    const origCelestialIcon = rawRuntime.celestialIconFor.bind(runtime);
    Object.assign(runtime, {
      readRuntimeConfig: () => {
        counters.readRuntimeConfig += 1;
        return origReadConfig();
      },
      receiverPermissions: () => {
        counters.receiverPermissions += 1;
        return origReceiverPerms();
      },
      celestialIconFor: (peerId: string) => {
        counters.celestialIconFor += 1;
        return origCelestialIcon(peerId);
      },
    });
  }
  return { runtime, router, stored, counters };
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

  it("evicts an older legacy non-gateway relay entry when that peer connects directly to the gateway", () => {
    const M4_ID = "m4_root_gateway";
    const M5_ID = "m5_dual_hub";
    const OUTPOST_ID = "moving_outpost";

    const m4 = createNodeRuntime(M4_ID);
    m4.stored.set(M5_ID, {
      id: M5_ID,
      label: "M5 Max",
      role: "client",
      status: "connected",
      capabilities: ["gateway_relay"],
    });
    m4.runtime.registerGatewayConnection({
      peerId: M5_ID,
      capabilities: ["gateway_relay"],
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
      { numRuns: Number(process.env.MBT_RUNS ?? 20) },
    );
  });

  it("blocks two-hub legacy ping-pong echoes when a sibling hub's non-stored outpost disconnects", () => {
    const M4_ID = "m4_root_gateway";
    const HUB_A_LEGACY = "hub_a_legacy_v1622";
    const HUB_B_UPGRADED = "hub_b_upgraded";
    const OUTPOST_B = "outpost_only_on_hub_b";

    const m4 = createNodeRuntime(M4_ID);
    m4.stored.set(HUB_A_LEGACY, {
      id: HUB_A_LEGACY,
      label: "Hub A (v1.6.22)",
      role: "dual",
      status: "connected",
      capabilities: ["gateway_relay", "thread_navigation"],
      lastConnectedAt: 1_000,
    });
    m4.stored.set(HUB_B_UPGRADED, {
      id: HUB_B_UPGRADED,
      label: "Hub B (upgraded)",
      role: "dual",
      status: "connected",
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      lastConnectedAt: 1_000,
    });
    // OUTPOST_B is deliberately NOT in m4.stored (only enrolled on Hub B).
    m4.runtime.registerGatewayConnection({
      peerId: HUB_A_LEGACY,
      capabilities: ["gateway_relay", "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    m4.runtime.registerGatewayConnection({
      peerId: HUB_B_UPGRADED,
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });

    // 1. Hub B advertises its live Outpost B to M4.
    m4.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(HUB_B_UPGRADED, M4_ID, [
        { id: HUB_B_UPGRADED, label: "Hub B", role: "gateway", status: "connected", capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY] },
        { id: OUTPOST_B, label: "Outpost B", role: "client", status: "connected", capabilities: ["thread_navigation"], navigationQueryProtocol: 2, lastConnectedAt: 5_000 },
      ]),
      HUB_B_UPGRADED,
    );
    expect(m4.runtime.nextHopPeerId(OUTPOST_B)).toBe(HUB_B_UPGRADED);

    // 2. Legacy Hub A echoes Outpost B (learned from M4) back to M4 with the same lastConnectedAt.
    const legacyEcho: FederationPeerSummary[] = [
      { id: HUB_A_LEGACY, label: "Hub A", role: "gateway", status: "connected", capabilities: ["gateway_relay"] },
      { id: OUTPOST_B, label: "Outpost B", role: "client", status: "connected", capabilities: ["thread_navigation"], navigationQueryProtocol: 2, lastConnectedAt: 5_000 },
    ];
    m4.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(HUB_A_LEGACY, M4_ID, legacyEcho),
      HUB_A_LEGACY,
    );

    // 3. Outpost B disconnects from Hub B. M4 must NOT fail over into a zombie loop via legacy Hub A.
    m4.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(HUB_B_UPGRADED, M4_ID, [
        { id: HUB_B_UPGRADED, label: "Hub B", role: "gateway", status: "connected", capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY] },
      ]),
      HUB_B_UPGRADED,
    );
    expect(m4.runtime.visiblePeers().find((p) => p.id === OUTPOST_B)?.status).not.toBe("connected");
    expect(m4.runtime.nextHopPeerId(OUTPOST_B)).toBeUndefined();

    // 4. An in-flight echo from legacy Hub A arriving immediately after Hub B's drop must also be rejected.
    m4.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(HUB_A_LEGACY, M4_ID, legacyEcho),
      HUB_A_LEGACY,
    );
    expect(m4.runtime.visiblePeers().find((p) => p.id === OUTPOST_B)?.status).not.toBe("connected");
    expect(m4.runtime.nextHopPeerId(OUTPOST_B)).toBeUndefined();
  });

  it("fails over to a live downstream dual hub when disconnectAdvertisedPeers drops the upstream gateway", () => {
    const M4_ID = "m4_root_gateway";
    const M5_ID = "m5_dual_hub";
    const HUB2_ID = "hub2_downstream_dual";
    const SHARED_OUTPOST = "outpost_shared";
    const M4_ONLY_PEER = "m4_only_peer";

    const m5 = createNodeRuntime(M5_ID, { gatewayInstanceId: M4_ID });
    m5.stored.set(HUB2_ID, {
      id: HUB2_ID,
      label: "Hub 2",
      role: "dual",
      status: "connected",
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      lastConnectedAt: 1_000,
    });
    m5.router.registerConnection({
      peerId: M4_ID,
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    m5.runtime.registerGatewayConnection({
      peerId: HUB2_ID,
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });

    // Upstream M4 advertises both SHARED_OUTPOST and M4_ONLY_PEER (gateway wins route first).
    m5.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(M4_ID, M5_ID, [
        { id: M4_ID, label: "M4", role: "gateway", status: "connected", capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY] },
        { id: SHARED_OUTPOST, label: "Shared Outpost", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 2_000 },
        { id: M4_ONLY_PEER, label: "M4 Only", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 2_000 },
      ]),
      M4_ID,
    );
    // Downstream Hub2 also has a live connection to SHARED_OUTPOST.
    m5.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(HUB2_ID, M5_ID, [
        { id: HUB2_ID, label: "Hub 2", role: "gateway", status: "connected", capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY] },
        { id: SHARED_OUTPOST, label: "Shared Outpost", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 2_500 },
      ]),
      HUB2_ID,
    );
    expect(m5.runtime.nextHopPeerId(SHARED_OUTPOST)).toBe(M4_ID);

    // Upstream M4 link drops.
    m5.router.unregisterConnection(M4_ID);
    m5.runtime.disconnectAdvertisedPeers("Gateway connection closed.");

    expect(m5.runtime.visiblePeers().find((p) => p.id === SHARED_OUTPOST)?.status).toBe("connected");
    expect(m5.runtime.nextHopPeerId(SHARED_OUTPOST)).toBe(HUB2_ID);
    expect(m5.runtime.visiblePeers().find((p) => p.id === M4_ONLY_PEER)?.status).toBe("disconnected");
  });

  it("clears a stale gateway-sourced directory entry on a directly connected peer when upstream drops so later direct disconnect does not resurrect it", () => {
    // Pinned shrunk counterexample from 2000-seed 3-node MBT (seed 167888746):
    // p3 connects to M4 -> M4 syncs to Hub B -> p3 moves to Hub B -> Hub B drops
    // upstream M4 -> p3 disconnects from Hub B.
    const M4_ID = "m4_root_gateway";
    const HUB_B_ID = "hub_b_dual";
    const P3_ID = "p3_mobile_peer";

    const hubB = createNodeRuntime(HUB_B_ID, { gatewayInstanceId: M4_ID });
    hubB.router.registerConnection({
      peerId: M4_ID,
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });

    // 1. M4 advertises P3 as connected to Hub B.
    hubB.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(M4_ID, HUB_B_ID, [
        { id: M4_ID, label: "M4", role: "gateway", status: "connected", capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY] },
        { id: P3_ID, label: "p3", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 1_100 },
      ]),
      M4_ID,
    );

    // 2. P3 connects directly to Hub B.
    hubB.stored.set(P3_ID, {
      id: P3_ID,
      label: "p3",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation"],
      lastConnectedAt: 1_200,
    });
    const p3Conn = { peerId: P3_ID, capabilities: ["thread_navigation"], sendEnvelope: () => {} };
    hubB.runtime.registerGatewayConnection(p3Conn);

    // 3. Hub B drops its upstream link to M4 while P3 is directly connected.
    hubB.router.unregisterConnection(M4_ID);
    hubB.runtime.disconnectAdvertisedPeers("Gateway connection closed.");
    expect(hubB.runtime.visiblePeers().find((p) => p.id === P3_ID)?.status).toBe("connected");

    // 4. P3 disconnects from Hub B. Hub B must report P3 disconnected, not
    // resurrect the stale M4-sourced connected entry.
    hubB.runtime.unregisterGatewayConnection(p3Conn);
    expect(hubB.runtime.visiblePeers().find((p) => p.id === P3_ID)?.status).toBe("disconnected");
  });

  it("advertises a directly connected peer upstream even when upstream previously owned its remotePeerRoutes entry", () => {
    const M4_ID = "m4_root_gateway";
    const M5_ID = "m5_dual_hub";
    const OUTPOST_ID = "outpost_moving_to_m5";

    const m5 = createNodeRuntime(M5_ID, { gatewayInstanceId: M4_ID });
    m5.router.registerConnection({
      peerId: M4_ID,
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });

    // M4 initially advertises OUTPOST_ID to M5, setting M5.remotePeerRoutes.get(OUTPOST_ID) = M4_ID.
    m5.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(M4_ID, M5_ID, [
        { id: M4_ID, label: "M4", role: "gateway", status: "connected", capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY] },
        { id: OUTPOST_ID, label: "Outpost", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 1_000 },
      ]),
      M4_ID,
    );
    expect(m5.runtime.nextHopPeerId(OUTPOST_ID)).toBe(M4_ID);

    // Now OUTPOST_ID connects directly to M5 before M4 withdraws its entry.
    m5.stored.set(OUTPOST_ID, {
      id: OUTPOST_ID,
      label: "Outpost",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation"],
      lastConnectedAt: 2_000,
    });
    m5.runtime.registerGatewayConnection({
      peerId: OUTPOST_ID,
      capabilities: ["thread_navigation"],
      sendEnvelope: () => {},
    });

    // M5 must advertise its own directly connected Outpost upstream to M4.
    const upstreamIds = m5.runtime.buildPeerDirectory(M4_ID).map((peer) => peer.id);
    expect(upstreamIds).toContain(OUTPOST_ID);
  });

  it("preserves reachability during an overlapping M4 -> upgraded M5 direct handoff", () => {
    const M4_ID = "m4_root_gateway";
    const M5_ID = "m5_upgraded_dual_hub";
    const OUTPOST_ID = "outpost_handoff";

    const m4 = createNodeRuntime(M4_ID);
    m4.stored.set(M5_ID, {
      id: M5_ID,
      label: "M5",
      role: "dual",
      status: "connected",
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      lastConnectedAt: 1_000,
    });
    m4.stored.set(OUTPOST_ID, {
      id: OUTPOST_ID,
      label: "Outpost",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation"],
      lastConnectedAt: 1_500,
    });
    m4.runtime.registerGatewayConnection({
      peerId: M5_ID,
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    const m4OutpostConn = { peerId: OUTPOST_ID, capabilities: ["thread_navigation"], sendEnvelope: () => {} };
    m4.runtime.registerGatewayConnection(m4OutpostConn);

    // Outpost connects to upgraded M5 while M4's half-open socket is still registered.
    m4.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(M5_ID, M4_ID, [
        { id: M5_ID, label: "M5", role: "gateway", status: "connected", capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY] },
        { id: OUTPOST_ID, label: "Outpost", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 2_500 },
      ]),
      M5_ID,
    );

    // M4's old direct socket closes; M4 must seamlessly fail over to upgraded M5.
    m4.runtime.unregisterGatewayConnection(m4OutpostConn);
    expect(m4.runtime.visiblePeers().find((p) => p.id === OUTPOST_ID)?.status).toBe("connected");
    expect(m4.runtime.nextHopPeerId(OUTPOST_ID)).toBe(M5_ID);
  });

  it("preserves failover to an upgraded split-horizon hub when an overlapping direct socket on M4 closes", () => {
    // Pinned counterexample from 3-node MBT (seed -2136908542):
    // p2 connects to upgraded Hub A -> sync a_to_m4 -> p2 also connects directly
    // to M4 (overlap) -> p2 disconnects from M4 while still connected to Hub A.
    const M4_ID = "m4_root_gateway";
    const HUB_A = "hub_a_upgraded";
    const PEER_ID = "p2_dual_homed";

    const m4 = createNodeRuntime(M4_ID);
    m4.stored.set(HUB_A, {
      id: HUB_A,
      label: "Hub A",
      role: "dual",
      status: "connected",
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      lastConnectedAt: 1_000,
    });
    m4.runtime.registerGatewayConnection({
      peerId: HUB_A,
      capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    m4.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(HUB_A, M4_ID, [
        { id: HUB_A, label: "Hub A", role: "gateway", status: "connected", capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY] },
        { id: PEER_ID, label: "P2", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 2_000 },
      ]),
      HUB_A,
    );

    // P2 opens an overlapping direct socket to M4, then closes it while staying on Hub A.
    const directConn = { peerId: PEER_ID, capabilities: ["thread_navigation"], sendEnvelope: () => {} };
    m4.runtime.registerGatewayConnection(directConn);
    m4.runtime.unregisterGatewayConnection(directConn);
    expect(m4.runtime.visiblePeers().find((p) => p.id === PEER_ID)?.status).toBe("connected");
    expect(m4.runtime.nextHopPeerId(PEER_ID)).toBe(HUB_A);

    // Once Hub A later reports P2 disconnected, M4 converges cleanly to disconnected.
    m4.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(HUB_A, M4_ID, [
        { id: HUB_A, label: "Hub A", role: "gateway", status: "connected", capabilities: ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY] },
      ]),
      HUB_A,
    );
    expect(m4.runtime.visiblePeers().find((p) => p.id === PEER_ID)?.status).not.toBe("connected");
  });

  it("blocks a legacy hub echoing a stored offline peer when lastConnectedAt is omitted", () => {
    const M4_ID = "m4_root_gateway";
    const M5_LEGACY = "m5_legacy_dual_hub";
    const OFFLINE_PEER = "offline_peer_with_stored_ts";

    const m4 = createNodeRuntime(M4_ID);
    m4.stored.set(M5_LEGACY, {
      id: M5_LEGACY,
      label: "M5 Legacy",
      role: "dual",
      status: "connected",
      capabilities: ["gateway_relay", "thread_navigation"],
      lastConnectedAt: 1_000,
    });
    m4.stored.set(OFFLINE_PEER, {
      id: OFFLINE_PEER,
      label: "Offline Peer",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation"],
      lastConnectedAt: 500,
    });
    m4.runtime.registerGatewayConnection({
      peerId: M5_LEGACY,
      capabilities: ["gateway_relay", "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });

    m4.runtime.applyPeerDirectory(
      peerDirectoryEnvelope(M5_LEGACY, M4_ID, [
        { id: M5_LEGACY, label: "M5 Legacy", role: "gateway", status: "connected", capabilities: ["gateway_relay"] },
        { id: OFFLINE_PEER, label: "Offline Peer", role: "client", status: "connected", capabilities: ["thread_navigation"] },
      ]),
      M5_LEGACY,
    );
    expect(m4.runtime.visiblePeers().find((p) => p.id === OFFLINE_PEER)?.status).toBe("disconnected");
  });

  it("converges across a 3-node multi-hub topology with overlapping handoffs, legacy echoes, and upstream drops", () => {
    const M4_ID = "m4_root";
    const HUB_A_ID = "hub_a";
    const HUB_B_ID = "hub_b";
    const PEERS = ["p1", "p2", "p3"] as const;

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("connect" as const),
              host: fc.constantFrom("m4" as const, "hubA" as const, "hubB" as const),
              peer: fc.constantFrom(...PEERS),
              overlap: fc.boolean(),
            }),
            fc.record({
              kind: fc.constant("disconnect" as const),
              host: fc.constantFrom("m4" as const, "hubA" as const, "hubB" as const),
              peer: fc.constantFrom(...PEERS),
            }),
            fc.record({
              kind: fc.constant("sync" as const),
              dir: fc.constantFrom("m4_to_a" as const, "a_to_m4" as const, "m4_to_b" as const, "b_to_m4" as const),
            }),
            fc.constant({ kind: "drop_b_upstream" as const }),
            fc.constant({ kind: "reconnect_b_upstream" as const }),
          ),
          { minLength: 1, maxLength: 35, size: "max" },
        ),
        (hubAIsLegacy, actions) => {
          let clock = 1_000;
          const m4 = createNodeRuntime(M4_ID);
          const hubA = createNodeRuntime(HUB_A_ID, { gatewayInstanceId: M4_ID });
          const hubB = createNodeRuntime(HUB_B_ID, { gatewayInstanceId: M4_ID });

          const hubACaps: FederationPeerSummary["capabilities"] = hubAIsLegacy
            ? ["gateway_relay", "thread_navigation"]
            : ["gateway_relay", PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY, "thread_navigation"];
          const hubBCaps: FederationPeerSummary["capabilities"] = [
            "gateway_relay",
            PEER_DIRECTORY_SPLIT_HORIZON_CAPABILITY,
            "thread_navigation",
          ];

          m4.stored.set(HUB_A_ID, { id: HUB_A_ID, label: "Hub A", role: "dual", status: "connected", capabilities: hubACaps, lastConnectedAt: clock });
          m4.stored.set(HUB_B_ID, { id: HUB_B_ID, label: "Hub B", role: "dual", status: "connected", capabilities: hubBCaps, lastConnectedAt: clock });
          // Pre-seed p1 in M4's store only; p2 and p3 are NOT stored on M4 (testing non-stored sibling outposts).
          m4.stored.set("p1", { id: "p1", label: "p1", role: "client", status: "connected", capabilities: ["thread_navigation"], lastConnectedAt: 500 });

          const hubAConnOnM4 = { peerId: HUB_A_ID, capabilities: hubACaps, peerDirectoryPaging: true, navigationQueryProtocol: 2 as const, sendEnvelope: () => {} };
          const hubBConnOnM4 = { peerId: HUB_B_ID, capabilities: hubBCaps, peerDirectoryPaging: true, navigationQueryProtocol: 2 as const, sendEnvelope: () => {} };
          m4.runtime.registerGatewayConnection(hubAConnOnM4);
          m4.runtime.registerGatewayConnection(hubBConnOnM4);

          hubA.router.registerConnection({ peerId: M4_ID, capabilities: hubBCaps, peerDirectoryPaging: true, navigationQueryProtocol: 2, sendEnvelope: () => {} });
          hubB.router.registerConnection({ peerId: M4_ID, capabilities: hubBCaps, peerDirectoryPaging: true, navigationQueryProtocol: 2, sendEnvelope: () => {} });

          let bConnectedToM4 = true;
          let hubADirty = false;
          let hubBDirty = false;
          const direct = {
            m4: new Map<string, { peerId: string; capabilities: string[]; sendEnvelope: () => void }>(),
            hubA: new Map<string, { peerId: string; capabilities: string[]; sendEnvelope: () => void }>(),
            hubB: new Map<string, { peerId: string; capabilities: string[]; sendEnvelope: () => void }>(),
          };
          const nodes = { m4, hubA, hubB };

          const sync = (dir: "m4_to_a" | "a_to_m4" | "m4_to_b" | "b_to_m4") => {
            if (dir === "m4_to_a") {
              hubA.runtime.applyPeerDirectory(peerDirectoryEnvelope(M4_ID, HUB_A_ID, m4.runtime.buildPeerDirectory(HUB_A_ID)), M4_ID);
            } else if (dir === "a_to_m4") {
              hubADirty = false;
              const entries: FederationPeerSummary[] = hubAIsLegacy
                ? [
                    { id: HUB_A_ID, label: "Hub A", role: "gateway", status: "connected", capabilities: ["gateway_relay"] },
                    ...hubA.runtime.visiblePeers().filter((p) => p.id !== M4_ID),
                  ]
                : hubA.runtime.buildPeerDirectory(M4_ID);
              m4.runtime.applyPeerDirectory(peerDirectoryEnvelope(HUB_A_ID, M4_ID, entries), HUB_A_ID);
            } else if (dir === "m4_to_b" && bConnectedToM4) {
              hubB.runtime.applyPeerDirectory(peerDirectoryEnvelope(M4_ID, HUB_B_ID, m4.runtime.buildPeerDirectory(HUB_B_ID)), M4_ID);
            } else if (dir === "b_to_m4" && bConnectedToM4) {
              hubBDirty = false;
              const entries = hubB.runtime.buildPeerDirectory(M4_ID);
              for (const peer of entries) {
                expect(peer.status).toBe("connected");
                if (peer.id !== HUB_B_ID) expect(direct.hubB.has(peer.id)).toBe(true);
              }
              m4.runtime.applyPeerDirectory(peerDirectoryEnvelope(HUB_B_ID, M4_ID, entries), HUB_B_ID);
            }
          };

          for (const action of actions) {
            clock += 100;
            if (action.kind === "connect") {
              if (!action.overlap) {
                for (const host of ["m4", "hubA", "hubB"] as const) {
                  if (host === action.host) continue;
                  const oldConn = direct[host].get(action.peer);
                  if (oldConn) {
                    direct[host].delete(action.peer);
                    nodes[host].runtime.unregisterGatewayConnection(oldConn);
                    if (host === "hubA") hubADirty = true;
                    if (host === "hubB") hubBDirty = true;
                  }
                }
              }
              if (direct[action.host].has(action.peer)) continue;
              // Skip simultaneous direct connect on legacy Hub A + another host:
              // a single peer identity only runs on one machine at a time, and an
              // overlapping handoff is only meaningful when moving between hosts.
              if (hubAIsLegacy && action.overlap && (action.host === "hubA" || direct.hubA.has(action.peer))) {
                continue;
              }
              nodes[action.host].stored.set(action.peer, {
                id: action.peer,
                label: action.peer,
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation"],
                lastConnectedAt: clock,
              });
              const conn = { peerId: action.peer, capabilities: ["thread_navigation"], sendEnvelope: () => {} };
              direct[action.host].set(action.peer, conn);
              nodes[action.host].runtime.registerGatewayConnection(conn);
              if (action.host === "hubA") hubADirty = true;
              if (action.host === "hubB") hubBDirty = true;
            } else if (action.kind === "disconnect") {
              const conn = direct[action.host].get(action.peer);
              if (conn) {
                direct[action.host].delete(action.peer);
                nodes[action.host].runtime.unregisterGatewayConnection(conn);
                if (action.host === "hubA") hubADirty = true;
                if (action.host === "hubB") hubBDirty = true;
              }
            } else if (action.kind === "sync") {
              sync(action.dir);
            } else if (action.kind === "drop_b_upstream" && bConnectedToM4) {
              bConnectedToM4 = false;
              m4.runtime.unregisterGatewayConnection(hubBConnOnM4);
              hubB.router.unregisterConnection(M4_ID);
              hubB.runtime.disconnectAdvertisedPeers("Gateway connection closed.");
            } else if (action.kind === "reconnect_b_upstream" && !bConnectedToM4) {
              bConnectedToM4 = true;
              hubBDirty = true;
              m4.runtime.registerGatewayConnection(hubBConnOnM4);
              hubB.router.registerConnection({ peerId: M4_ID, capabilities: hubBCaps, peerDirectoryPaging: true, navigationQueryProtocol: 2, sendEnvelope: () => {} });
            }
          }

          // Realistic quiescence: hubs only push upstream when their own
          // downstream peers changed (never in response to receiving M4's page).
          if (hubADirty) sync("a_to_m4");
          if (hubBDirty) sync("b_to_m4");
          sync("m4_to_a");
          sync("m4_to_b");

          for (const id of PEERS) {
            const reachableFromM4 =
              direct.m4.has(id)
              || direct.hubA.has(id)
              || (bConnectedToM4 && direct.hubB.has(id));
            const reachableFromHubB =
              direct.hubB.has(id) || (bConnectedToM4 && reachableFromM4);
            expect(m4.runtime.visiblePeers().find((p) => p.id === id)?.status === "connected").toBe(reachableFromM4);
            expect(hubB.runtime.visiblePeers().find((p) => p.id === id)?.status === "connected").toBe(reachableFromHubB);
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 20) },
    );
  });

  it("keeps store and config work O(1) per applyPeerDirectory and broadcastPeerDirectory as hubs, peers, and recipients scale", () => {
    const measureApplyStoreReads = (hubCount: number, peersPerHub: number) => {
      const M4_ID = "m4_scale";
      const m4 = createNodeRuntime(M4_ID, { trackCounters: true });
      const hubIds: string[] = [];
      for (let h = 0; h < hubCount; h++) {
        const hubId = `hub_${h}`;
        hubIds.push(hubId);
        m4.stored.set(hubId, {
          id: hubId,
          label: hubId,
          role: "dual",
          status: "connected",
          capabilities: ["gateway_relay", "thread_navigation"],
          lastConnectedAt: 1_000,
        });
        m4.runtime.registerGatewayConnection({
          peerId: hubId,
          capabilities: ["gateway_relay", "thread_navigation"],
          peerDirectoryPaging: true,
          navigationQueryProtocol: 2,
          sendEnvelope: () => {},
        });
        const entries: FederationPeerSummary[] = [
          { id: hubId, label: hubId, role: "gateway", status: "connected", capabilities: ["gateway_relay"] },
        ];
        for (let p = 0; p < peersPerHub; p++) {
          entries.push({
            id: `peer_${h}_${p}`,
            label: `Peer ${h}-${p}`,
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation"],
            lastConnectedAt: 2_000,
          });
        }
        m4.runtime.applyPeerDirectory(peerDirectoryEnvelope(hubId, M4_ID, entries), hubId);
      }

      // Measure a single steady-state applyPeerDirectory from a legacy hub when
      // all S hubs × P peers are active.
      m4.counters.getPeer = 0;
      m4.counters.listPeers = 0;
      const targetHub = hubIds[0]!;
      const updateEntries: FederationPeerSummary[] = [
        { id: targetHub, label: targetHub, role: "gateway", status: "connected", capabilities: ["gateway_relay"] },
      ];
      for (let p = 0; p < peersPerHub; p++) {
        updateEntries.push({
          id: `peer_0_${p}`,
          label: `Peer 0-${p}`,
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
          lastConnectedAt: 2_000,
        });
      }
      m4.runtime.applyPeerDirectory(peerDirectoryEnvelope(targetHub, M4_ID, updateEntries), targetHub);
      return m4.counters.getPeer + m4.counters.listPeers;
    };

    const smallApplyReads = measureApplyStoreReads(2, 20);
    const mediumApplyReads = measureApplyStoreReads(4, 40);
    const largeApplyReads = measureApplyStoreReads(8, 80);
    // Must stay O(1) store reads per applyPeerDirectory regardless of S × P.
    expect({ smallApplyReads, mediumApplyReads, largeApplyReads }).toEqual({
      smallApplyReads: expect.any(Number),
      mediumApplyReads: expect.any(Number),
      largeApplyReads: expect.any(Number),
    });
    expect(smallApplyReads).toBeLessThanOrEqual(2);
    expect(mediumApplyReads).toBeLessThanOrEqual(2);
    expect(largeApplyReads).toBeLessThanOrEqual(2);

    const measureBroadcastWork = (recipientCount: number, peerCount: number) => {
      const M4_ID = "m4_bcast";
      const m4 = createNodeRuntime(M4_ID, { trackCounters: true });
      for (let p = 0; p < peerCount; p++) {
        m4.stored.set(`stored_${p}`, {
          id: `stored_${p}`,
          label: `Stored ${p}`,
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
          lastConnectedAt: 1_000,
        });
      }
      for (let c = 0; c < recipientCount; c++) {
        m4.router.registerConnection({
          peerId: `client_${c}`,
          capabilities: ["thread_navigation"],
          peerDirectoryPaging: true,
          navigationQueryProtocol: 2,
          sendEnvelope: () => {},
        });
      }
      m4.counters.getPeer = 0;
      m4.counters.listPeers = 0;
      m4.counters.readRuntimeConfig = 0;
      m4.counters.receiverPermissions = 0;
      m4.counters.celestialIconFor = 0;
      // Call broadcastPeerDirectory through buildPeerDirectory cache path
      // (isAppStateInitialized() is false in unit harness, so invoke buildPeerDirectory
      // with a shared broadcast cache across all recipients just like broadcastPeerDirectory does).
      const cache: Record<string, unknown> = {};
      const buildWithCache = m4.runtime as unknown as {
        buildPeerDirectory(recipientPeerId: string, broadcastCache?: Record<string, unknown>): FederationPeerSummary[];
      };
      for (let c = 0; c < recipientCount; c++) {
        buildWithCache.buildPeerDirectory(`client_${c}`, cache);
      }
      return {
        listPeers: m4.counters.listPeers,
        readRuntimeConfig: m4.counters.readRuntimeConfig,
        receiverPermissions: m4.counters.receiverPermissions,
      };
    };

    const bcast10 = measureBroadcastWork(10, 40);
    const bcast40 = measureBroadcastWork(40, 40);
    expect(bcast10).toEqual({ listPeers: 1, readRuntimeConfig: 1, receiverPermissions: 1 });
    expect(bcast40).toEqual({ listPeers: 1, readRuntimeConfig: 1, receiverPermissions: 1 });
  });
});
