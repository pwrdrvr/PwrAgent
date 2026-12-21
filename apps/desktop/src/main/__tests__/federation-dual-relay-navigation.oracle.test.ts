import { describe, expect, it, onTestFinished, vi } from "vitest";
import { FEDERATION_BACKEND_METHODS } from "@pwragent/federation/federation-backend-methods";
import { appendFederationRefusalAudit } from "@pwragent/federation/federation-refusal-audit";
import {
  FEDERATION_CAPABILITIES,
  FEDERATION_PROTOCOL_VERSION,
  type FederationPeerRole,
  type FederationPeerSummary,
  type FederationProtocolEnvelope,
} from "@pwragent/shared/contracts/federation";
import type { NavigationQueryPage } from "@pwragent/shared/contracts/navigation";
import { createFederationEnrollmentInvite } from "../federation/federation-enrollment";
import { generateFederationIdentityKeyPair } from "../federation/federation-identity";
import { FederationPeerUnavailableError } from "../federation/federation-peer-unavailable-error";
import { replacementPages } from "../federation/federation-replacement-pages";
import type { FederationRouter } from "../federation/federation-router";
import {
  DesktopFederationRuntime,
  FederationNavigationUpgradeRequiredError,
} from "../federation/federation-runtime";
import {
  connectFederationClient,
  FederationGatewayWebSocketServer,
  type FederationGatewayConnection,
} from "../federation/federation-transport";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { disposeAppState, initializeAppState } from "../state/app-state";
import { FederationStore } from "../storage/federation-store";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: vi.fn(),
}));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({
    publishLocalEvent: async () => undefined,
    pauseGoalsAfterTurnControlRevocation: async () => undefined,
  }),
}));
vi.mock("@pwragent/federation/federation-refusal-audit", () => ({
  appendFederationRefusalAudit: vi.fn(),
}));

const M4_ID = "pwr_3d822fab-1b7c-4f8e-9d5a-c765d818ad97";
const M5_ID = "pwr_c9a3be06-b652-48df-9ea0-0a165344f86b";
const OUTPOST_ID = "4f9b407d-2bb9-4893-9b98-28b88952a3de";
const SIBLING_ID = "pwr_11111111-2222-4333-8444-555555555555";
const LEGACY_ID = "pwr_66666666-7777-4888-8999-aaaaaaaaaaaa";

const ORACLE_PAGE: NavigationQueryPage = {
  protocol: 2,
  queryKey: "inbox",
  generation: "outpost-gen-1",
  ownerEpoch: "outpost-epoch-1",
  countsRevision: "rev-1",
  coverage: { state: "complete" },
  counts: { total: 1, unread: 1, active: 0, review: 0 },
  entries: [],
  complete: true,
};

type RuntimeInternals = {
  directory: { dispose(): void };
  router?: FederationRouter;
  localInstanceId?: string;
  gatewayInstanceId?: string;
  server?: FederationGatewayWebSocketServer;
  filePushReceiver?: { dispose(): Promise<void> };
  remotePeerDirectory: Map<string, FederationPeerSummary>;
  startAfterLeaseAcquired(mode: string, config: object): Promise<void>;
  receiveEnvelope(envelope: FederationProtocolEnvelope, sourcePeerId: string): Promise<void>;
  registerGatewayConnection(connection: FederationGatewayConnection): void;
  unregisterGatewayConnection(connection: FederationGatewayConnection): void;
  buildPeerDirectory(recipientPeerId: string): FederationPeerSummary[];
  applyPeerDirectory(envelope: FederationProtocolEnvelope, sourcePeerId?: string): boolean;
  unregisterPeer(peerId: string): void;
  visiblePeers(): FederationPeerSummary[];
  peerRole(peerId: string): FederationPeerRole;
  onPeerStatusChanged: DesktopFederationRuntime["onPeerStatusChanged"];
  assertRemoteNavigationQueryProtocol: DesktopFederationRuntime["assertRemoteNavigationQueryProtocol"];
  remoteNavigationQueryPage: DesktopFederationRuntime["remoteNavigationQueryPage"];
  revokePeer: DesktopFederationRuntime["revokePeer"];
  setPeerRole: DesktopFederationRuntime["setPeerRole"];
  setAgentEventPublisher: DesktopFederationRuntime["setAgentEventPublisher"];
  forwardLocalBackendEvent(event: {
    backend: "codex" | "claude";
    notification: { method: string; params: Record<string, unknown> };
  }): void;
  setEventSubscriptions(
    consumerId: string,
    subscriptions: Array<{
      sourceInstanceId: string;
      eventClasses: Array<"navigation" | "directory_set" | "transcript">;
      threadSelection?: { kind: "all" } | { kind: "threads"; threads: Array<{ backend: "codex"; threadId: string }> };
    }>,
  ): void;
};

async function createConfiguredRuntime(
  localInstanceId: string,
  store: FederationStore,
  options?: { gatewayInstanceId?: string; mode?: "gateway" | "dual" | "client" },
): Promise<RuntimeInternals> {
  const stop = new Error("Router constructed; test owns the WebSocket transport");
  vi.mocked(getDesktopSettingsService).mockReturnValue({
    readFederationConfig: () => ({
      mode: options?.mode ?? "gateway",
      compressionEnabled: false,
      allowPortForwarding: false,
      allowFilePush: false,
    }),
    getOrCreateFederationNoiseStaticKeyPair: async () => {
      throw stop;
    },
    resolveOutpostModelProxies: () => [],
  } as unknown as ReturnType<typeof getDesktopSettingsService>);

  const runtime = Object.assign(new DesktopFederationRuntime(), {
    stopping: false,
    localInstanceId,
    gatewayInstanceId: options?.gatewayInstanceId,
    store: () => store,
    durableTurnRequestService: () => ({}),
    subscribeLocalBackendEvents: () => {},
    defaultPeerLabel: (id: string) => id,
    defaultPeerRole: () => "client",
    celestialAssignments: new Map(),
    shortNames: {
      reconcile: () => {},
      announce: () => {},
      remove: () => {},
      shortLabelFor: () => undefined,
      shortNameFor: () => undefined,
    },
    restoreRemoteThreadPins: async () => {},
    cleanupRemoteThreadPins: async () => {},
    reconcileCelestialAssignments: () => {},
    removeCelestialAssignment: () => {},
    scheduleOutpostModelProxyReconcileIfConfigured: () => {},
    canProvisionOutpost: () => false,
    declareMemberRole: () => {},
  }) as unknown as RuntimeInternals;

  await expect(runtime.startAfterLeaseAcquired("disabled", {})).rejects.toBe(stop);
  onTestFinished(async () => {
    runtime.directory.dispose();
    await runtime.filePushReceiver?.dispose();
  });
  return runtime;
}

async function waitForCondition(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function peerDirectoryEnvelope(
  sourceInstanceId: string,
  targetInstanceId: string,
  peers: FederationPeerSummary[],
): FederationProtocolEnvelope {
  const pages = replacementPages(peers);
  expect(pages).toHaveLength(1);
  return {
    id: `dir-${sourceInstanceId}-${targetInstanceId}-${Date.now()}`,
    kind: "notification",
    method: "federation.peerDirectoryPage",
    params: pages[0],
    protocolVersion: FEDERATION_PROTOCOL_VERSION,
    sourceInstanceId,
    targetInstanceId,
    createdAt: Date.now(),
  };
}

describe("Dual-mode cascading relay oracle", () => {
  it("routes authenticated bounded navigation M4 -> M5 (Dual) -> Contained Outpost despite a stale direct M4 enrollment, while preserving containment, revocation, legacy checks, and sibling relay", async () => {
    const appFixture = createTempStateDb("dual-relay-nav-");
    vi.stubEnv("PWRAGENT_HOME", appFixture.tempDir);
    initializeAppState("bootstrap");
    onTestFinished(() => {
      disposeAppState();
      removeTempStateDbDir(appFixture.tempDir);
      vi.unstubAllEnvs();
    });

    const m4Db = openInMemoryStateDb();
    const m5Db = openInMemoryStateDb();
    const outpostDb = openInMemoryStateDb();
    const siblingDb = openInMemoryStateDb();
    onTestFinished(() => {
      m4Db.close();
      m5Db.close();
      outpostDb.close();
      siblingDb.close();
    });

    const m4Store = new FederationStore(m4Db);
    const m5Store = new FederationStore(m5Db);
    const outpostStore = new FederationStore(outpostDb);
    const siblingStore = new FederationStore(siblingDb);

    const m4Keys = generateFederationIdentityKeyPair();
    const m5Keys = generateFederationIdentityKeyPair();
    const outpostKeys = generateFederationIdentityKeyPair();
    const siblingKeys = generateFederationIdentityKeyPair();

    // Seed the stale former direct enrollment of Outpost on M4 (no
    // navigationQueryProtocol persisted in SQLite, stale label "Linux",
    // stale status "connected" from before Outpost moved to M5).
    m4Store.upsertPeer({
      peer: {
        id: OUTPOST_ID,
        label: "Linux",
        profileName: "docker",
        role: "client",
        status: "connected",
        capabilities: ["thread_navigation", "thread_detail"],
        pinnedPublicKeyPem: outpostKeys.publicKeyPem,
      },
      assignedRole: "full",
      updatedAt: 100,
    });

    const m4 = await createConfiguredRuntime(M4_ID, m4Store, { mode: "gateway" });
    const m5 = await createConfiguredRuntime(M5_ID, m5Store, {
      mode: "dual",
      gatewayInstanceId: M4_ID,
    });
    const outpost = await createConfiguredRuntime(OUTPOST_ID, outpostStore, {
      mode: "client",
      gatewayInstanceId: M5_ID,
    });
    const sibling = await createConfiguredRuntime(SIBLING_ID, siblingStore, {
      mode: "client",
      gatewayInstanceId: M4_ID,
    });

    const outpostReadSources: Array<{
      claimedSource: string;
      transportPeer: string | undefined;
      hopCount: number | undefined;
    }> = [];
    outpost.router!.registerHandler(
      FEDERATION_BACKEND_METHODS.getNavigationQueryPage,
      (envelope, sourcePeerId) => {
        outpostReadSources.push({
          claimedSource: envelope.sourceInstanceId,
          transportPeer: sourcePeerId,
          hopCount: envelope.hopCount,
        });
        return ORACLE_PAGE;
      },
    );

    const m4Server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: M4_ID,
      gatewayPrivateKeyPem: m4Keys.privateKeyPem,
      gatewayPublicKeyPem: m4Keys.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store: m4Store,
      supportedCapabilities: [...FEDERATION_CAPABILITIES],
      onConnection: (connection) => m4.registerGatewayConnection(connection),
      onDisconnect: (connection) => m4.unregisterGatewayConnection(connection),
      onEnvelope: (envelope, connection) => {
        void m4.receiveEnvelope(envelope, connection.peerId);
      },
    });
    const m4Endpoint = await m4Server.start();
    m4.server = m4Server;
    onTestFinished(() => m4Server.stop());

    const m5Server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: M5_ID,
      gatewayPrivateKeyPem: m5Keys.privateKeyPem,
      gatewayPublicKeyPem: m5Keys.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store: m5Store,
      supportedCapabilities: [...FEDERATION_CAPABILITIES],
      onConnection: (connection) => m5.registerGatewayConnection(connection),
      onDisconnect: (connection) => m5.unregisterGatewayConnection(connection),
      onEnvelope: (envelope, connection) => {
        void m5.receiveEnvelope(envelope, connection.peerId);
      },
    });
    const m5Endpoint = await m5Server.start();
    m5.server = m5Server;
    onTestFinished(() => m5Server.stop());

    // 1. Enroll and connect M5 (Dual) upstream to M4.
    const m5Invite = "invite-m5-to-m4";
    createFederationEnrollmentInvite({
      store: m4Store,
      token: m5Invite,
      gatewayInstanceId: M4_ID,
      generatedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      permissionRole: "full",
      label: "M5 MacBook",
    });
    const m5UpstreamClient = await connectFederationClient({
      url: m4Endpoint.url,
      mode: "enroll",
      inviteToken: m5Invite,
      gatewayInstanceId: M4_ID,
      gatewayPublicKeyPem: m4Keys.publicKeyPem,
      peerInstanceId: M5_ID,
      publicKeyPem: m5Keys.publicKeyPem,
      privateKeyPem: m5Keys.privateKeyPem,
      capabilities: [...FEDERATION_CAPABILITIES],
      role: "dual",
      label: "M5 MacBook",
      onEnvelope: (envelope) => {
        void m5.receiveEnvelope(envelope, M4_ID);
      },
    });
    onTestFinished(() => m5UpstreamClient.close());
    m5.router!.registerConnection({
      peerId: M4_ID,
      capabilities: m5UpstreamClient.capabilities,
      peerDirectoryPaging: m5UpstreamClient.peerDirectoryPaging,
      peerDirectoryDelta: m5UpstreamClient.peerDirectoryDelta,
      navigationQueryProtocol: m5UpstreamClient.navigationQueryProtocol,
      resourceCheckoutProtocol: m5UpstreamClient.resourceCheckoutProtocol,
      sendEnvelope: (envelope, callbacks) =>
        callbacks ? m5UpstreamClient.sendEnvelope(envelope, callbacks) : m5UpstreamClient.sendEnvelope(envelope),
    });

    // 2. Enroll and connect Sibling client to M4.
    const siblingInvite = "invite-sibling-to-m4";
    createFederationEnrollmentInvite({
      store: m4Store,
      token: siblingInvite,
      gatewayInstanceId: M4_ID,
      generatedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      permissionRole: "full",
      label: "Sibling Client",
    });
    const siblingClient = await connectFederationClient({
      url: m4Endpoint.url,
      mode: "enroll",
      inviteToken: siblingInvite,
      gatewayInstanceId: M4_ID,
      gatewayPublicKeyPem: m4Keys.publicKeyPem,
      peerInstanceId: SIBLING_ID,
      publicKeyPem: siblingKeys.publicKeyPem,
      privateKeyPem: siblingKeys.privateKeyPem,
      capabilities: [...FEDERATION_CAPABILITIES],
      role: "client",
      label: "Sibling Client",
      onEnvelope: (envelope) => {
        void sibling.receiveEnvelope(envelope, M4_ID);
      },
    });
    onTestFinished(() => siblingClient.close());
    sibling.router!.registerConnection({
      peerId: M4_ID,
      capabilities: siblingClient.capabilities,
      peerDirectoryPaging: siblingClient.peerDirectoryPaging,
      peerDirectoryDelta: siblingClient.peerDirectoryDelta,
      navigationQueryProtocol: siblingClient.navigationQueryProtocol,
      resourceCheckoutProtocol: siblingClient.resourceCheckoutProtocol,
      sendEnvelope: (envelope, callbacks) =>
        callbacks ? siblingClient.sendEnvelope(envelope, callbacks) : siblingClient.sendEnvelope(envelope),
    });

    // 3. Enroll and connect Docker Outpost directly to M5 as Contained.
    const outpostInvite = "invite-outpost-to-m5";
    createFederationEnrollmentInvite({
      store: m5Store,
      token: outpostInvite,
      gatewayInstanceId: M5_ID,
      generatedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      permissionRole: "contained",
      label: "Docker smoke outpost",
    });
    const outpostClient = await connectFederationClient({
      url: m5Endpoint.url,
      mode: "enroll",
      inviteToken: outpostInvite,
      gatewayInstanceId: M5_ID,
      gatewayPublicKeyPem: m5Keys.publicKeyPem,
      peerInstanceId: OUTPOST_ID,
      publicKeyPem: outpostKeys.publicKeyPem,
      privateKeyPem: outpostKeys.privateKeyPem,
      capabilities: [...FEDERATION_CAPABILITIES],
      role: "client",
      label: "Docker smoke outpost",
      profileName: "docker",
      onEnvelope: (envelope) => {
        void outpost.receiveEnvelope(envelope, M5_ID);
      },
    });
    onTestFinished(() => outpostClient.close());
    outpost.router!.registerConnection({
      peerId: M5_ID,
      capabilities: outpostClient.capabilities,
      peerDirectoryPaging: outpostClient.peerDirectoryPaging,
      peerDirectoryDelta: outpostClient.peerDirectoryDelta,
      navigationQueryProtocol: outpostClient.navigationQueryProtocol,
      resourceCheckoutProtocol: outpostClient.resourceCheckoutProtocol,
      sendEnvelope: (envelope, callbacks) =>
        callbacks ? outpostClient.sendEnvelope(envelope, callbacks) : outpostClient.sendEnvelope(envelope),
    });

    // Wait for M5's authenticated peer directory to propagate to M4 and Sibling.
    await waitForCondition(
      () => m4.visiblePeers().some((peer) => peer.id === OUTPOST_ID && peer.navigationQueryProtocol === 2),
      "M4 to learn Outpost navigationQueryProtocol=2 via M5",
    );
    await waitForCondition(
      () => sibling.visiblePeers().some((peer) => peer.id === OUTPOST_ID && peer.navigationQueryProtocol === 2),
      "Sibling to learn Outpost navigationQueryProtocol=2 via M4 -> M5",
    );

    const outpostOnM4 = m4.visiblePeers().find((peer) => peer.id === OUTPOST_ID);
    expect(outpostOnM4).toMatchObject({
      id: OUTPOST_ID,
      label: "Docker smoke outpost",
      profileName: "docker",
      status: "connected",
      permissionRole: "contained",
      navigationQueryProtocol: 2,
      canRevoke: true,
    });

    // Split horizon: M4 must NOT advertise Outpost back to M5, but DOES to Sibling.
    expect(m4.buildPeerDirectory(M5_ID).some((peer) => peer.id === OUTPOST_ID)).toBe(false);
    expect(m4.buildPeerDirectory(SIBLING_ID).some((peer) => peer.id === OUTPOST_ID)).toBe(true);

    // 4. Desktop-initiated bounded navigation read: M4 -> M5 (Dual) -> Outpost.
    const m4Page = await m4.remoteNavigationQueryPage(
      { scope: "remote", instanceId: OUTPOST_ID },
      { protocol: 2, consumer: "main-sidebar", pageSize: 20, query: { kind: "lens", lens: "inbox" } },
    );
    expect(m4Page).toMatchObject({
      protocol: 2,
      generation: ORACLE_PAGE.generation,
      counts: ORACLE_PAGE.counts,
      remoteOwner: {
        instanceId: OUTPOST_ID,
        peerStatus: "connected",
      },
    });
    expect(outpostReadSources).toEqual([
      { claimedSource: M4_ID, transportPeer: M5_ID, hopCount: 1 },
    ]);

    // 5. Multi-hop sibling bounded navigation read: Sibling -> M4 -> M5 (Dual) -> Outpost.
    const siblingPage = await sibling.remoteNavigationQueryPage(
      { scope: "remote", instanceId: OUTPOST_ID },
      { protocol: 2, consumer: "main-sidebar", pageSize: 20, query: { kind: "lens", lens: "inbox" } },
    );
    expect(siblingPage).toMatchObject({
      protocol: 2,
      generation: ORACLE_PAGE.generation,
      remoteOwner: { instanceId: OUTPOST_ID, peerStatus: "connected" },
    });
    expect(outpostReadSources[1]).toEqual({
      claimedSource: SIBLING_ID,
      transportPeer: M5_ID,
      hopCount: 2,
    });

    // 6. Live event subscription & backend event streaming: M4 <-> M5 <-> Outpost.
    const m4ReceivedEvents: Array<{ method: string; instanceId?: string }> = [];
    m4.setAgentEventPublisher((event) => {
      m4ReceivedEvents.push({
        method: event.notification.method,
        instanceId: event.federationTarget?.scope === "remote" ? event.federationTarget.instanceId : undefined,
      });
    });
    m4.setEventSubscriptions("remote-window", [{
      sourceInstanceId: OUTPOST_ID,
      eventClasses: ["navigation"],
      threadSelection: { kind: "all" },
    }]);
    await waitForCondition(
      () => (outpost as unknown as { incomingEventSubscriptions: Map<string, unknown> }).incomingEventSubscriptions.has(M4_ID),
      "Outpost to record M4 event subscription via M5",
    );
    outpost.forwardLocalBackendEvent({
      backend: "codex",
      notification: { method: "navigation/invalidated", params: { threadId: "t-1", reason: "updated" } },
    });
    await waitForCondition(
      () => m4ReceivedEvents.some((e) => e.method === "navigation/invalidated" && e.instanceId === OUTPOST_ID),
      "M4 to receive relayed Outpost navigation event via M5",
    );

    // 7. Contained restrictions remain enforced at M5 AND defense-in-depth at M4.
    const containedAttemptAtM5 = await m5.router!.routeEnvelope({
      sourcePeerId: OUTPOST_ID,
      envelope: {
        id: "contained-req-1",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.startThread,
        params: {},
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: OUTPOST_ID,
        targetInstanceId: M4_ID,
        createdAt: Date.now(),
      },
    });
    expect(containedAttemptAtM5).toMatchObject({ status: "rejected", code: "capability_denied" });

    const containedAttemptAtM4 = await m4.router!.routeEnvelope({
      sourcePeerId: M5_ID,
      envelope: {
        id: "contained-req-2",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.startThread,
        params: {},
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: OUTPOST_ID,
        targetInstanceId: M4_ID,
        hopCount: 1,
        createdAt: Date.now(),
      },
    });
    expect(containedAttemptAtM4).toMatchObject({ status: "rejected", code: "capability_denied" });

    // 8. Bounded negotiation still rejects a connected legacy peer without navigationQueryProtocol=2.
    m4.applyPeerDirectory(
      peerDirectoryEnvelope(M5_ID, M4_ID, [
        ...m5.buildPeerDirectory(M4_ID),
        {
          id: LEGACY_ID,
          label: "Legacy Outpost",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
        },
      ]),
      M5_ID,
    );
    expect(() =>
      m4.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: LEGACY_ID }),
    ).toThrow(FederationNavigationUpgradeRequiredError);

    // 9. Local revocation on M4 immediately blocks the peer even when M5 keeps advertising it.
    await m4.revokePeer(OUTPOST_ID);
    m4.applyPeerDirectory(peerDirectoryEnvelope(M5_ID, M4_ID, m5.buildPeerDirectory(M4_ID)), M5_ID);
    expect(m4.visiblePeers().find((peer) => peer.id === OUTPOST_ID)?.status).toBe("revoked");
    expect(() =>
      m4.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: OUTPOST_ID }),
    ).toThrow(FederationPeerUnavailableError);
    expect(
      m4.router!.authenticatesOrigin(
        {
          id: "revoked-resp",
          kind: "response",
          requestId: "r",
          result: {},
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          sourceInstanceId: OUTPOST_ID,
          targetInstanceId: M4_ID,
          hopCount: 1,
          createdAt: Date.now(),
        },
        M5_ID,
      ),
    ).toBe(false);

    // 10. Closing M5's upstream link clears M5's advertised peers from M4.
    m5UpstreamClient.close();
    await waitForCondition(
      () => !m4.visiblePeers().some((peer) => peer.id === LEGACY_ID && peer.status === "connected"),
      "M4 to drop peers advertised only by M5 when M5 disconnects",
    );
    expect(() =>
      m4.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: LEGACY_ID }),
    ).toThrow(FederationPeerUnavailableError);
  });

  it("evicts previously advertised peers immediately when a dual hub is demoted to contained", async () => {
    const db = openInMemoryStateDb();
    onTestFinished(() => db.close());
    const store = new FederationStore(db);
    const hubKeys = generateFederationIdentityKeyPair();
    store.upsertPeer({
      peer: {
        id: M5_ID,
        label: "M5 Dual Hub",
        role: "dual",
        status: "connected",
        capabilities: ["gateway_relay", "thread_navigation"],
        pinnedPublicKeyPem: hubKeys.publicKeyPem,
      },
      assignedRole: "full",
      updatedAt: 1,
    });
    const m4 = await createConfiguredRuntime(M4_ID, store, { mode: "gateway" });
    m4.router!.registerConnection({
      peerId: M5_ID,
      capabilities: ["gateway_relay", "thread_navigation"],
      relaySupported: true,
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    m4.applyPeerDirectory(
      peerDirectoryEnvelope(M5_ID, M4_ID, [{
        id: OUTPOST_ID,
        label: "Docker smoke outpost",
        role: "client",
        status: "connected",
        permissionRole: "contained",
        capabilities: ["thread_navigation"],
        navigationQueryProtocol: 2,
      }]),
      M5_ID,
    );
    expect(() =>
      m4.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: OUTPOST_ID }),
    ).not.toThrow();

    await m4.setPeerRole(M5_ID, "contained");
    expect(m4.visiblePeers().find((peer) => peer.id === OUTPOST_ID)?.status).not.toBe("connected");
    expect(() =>
      m4.assertRemoteNavigationQueryProtocol({ scope: "remote", instanceId: OUTPOST_ID }),
    ).toThrow(FederationPeerUnavailableError);
    expect(
      m4.router!.authenticatesOrigin(
        {
          id: "post-demote-resp",
          kind: "response",
          requestId: "r",
          result: {},
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          sourceInstanceId: OUTPOST_ID,
          targetInstanceId: M4_ID,
          hopCount: 1,
          createdAt: Date.now(),
        },
        M5_ID,
      ),
    ).toBe(false);
  });

  it("does not tear down a live direct peer when upstream broadcasts a stale disconnected entry, and does not resurrect revoked peers", async () => {
    const db = openInMemoryStateDb();
    onTestFinished(() => db.close());
    const store = new FederationStore(db);
    const outpostKeys = generateFederationIdentityKeyPair();
    store.upsertPeer({
      peer: {
        id: OUTPOST_ID,
        label: "Docker smoke outpost",
        role: "client",
        status: "connected",
        capabilities: ["thread_navigation"],
        pinnedPublicKeyPem: outpostKeys.publicKeyPem,
      },
      assignedRole: "contained",
      updatedAt: 1,
    });
    const m5 = await createConfiguredRuntime(M5_ID, store, { mode: "dual", gatewayInstanceId: M4_ID });
    m5.router!.registerConnection({
      peerId: M4_ID,
      capabilities: ["gateway_relay", "thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    m5.router!.registerConnection({
      peerId: OUTPOST_ID,
      capabilities: ["thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });

    const statuses: Array<{ instanceId: string; status: string }> = [];
    const unsubscribe = m5.onPeerStatusChanged((instanceId, status) => {
      statuses.push({ instanceId, status });
    });
    onTestFinished(unsubscribe);

    // M4 still has a stale offline enrollment for Outpost and advertises it as disconnected.
    m5.applyPeerDirectory(
      peerDirectoryEnvelope(M4_ID, M5_ID, [
        {
          id: M4_ID,
          label: "M4 Mini",
          role: "gateway",
          status: "connected",
          capabilities: ["gateway_relay", "thread_navigation"],
          navigationQueryProtocol: 2,
        },
        {
          id: OUTPOST_ID,
          label: "Linux / docker",
          role: "client",
          status: "disconnected",
          capabilities: ["thread_navigation"],
        },
      ]),
      M4_ID,
    );

    expect(statuses.filter((entry) => entry.instanceId === OUTPOST_ID)).toEqual([]);
    expect(m5.visiblePeers().find((peer) => peer.id === OUTPOST_ID)?.status).toBe("connected");
    expect(m5.buildPeerDirectory(M4_ID).some((peer) => peer.id === OUTPOST_ID && peer.status === "connected")).toBe(true);

    // Locally revoking Outpost prevents a hub advertisement from publishing it as connected.
    await m5.revokePeer(OUTPOST_ID);
    statuses.length = 0;
    m5.applyPeerDirectory(
      peerDirectoryEnvelope(M4_ID, M5_ID, [
        {
          id: OUTPOST_ID,
          label: "Docker smoke outpost",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
          navigationQueryProtocol: 2,
        },
      ]),
      M4_ID,
    );
    expect(statuses.filter((entry) => entry.instanceId === OUTPOST_ID && entry.status === "connected")).toEqual([]);
    expect(m5.visiblePeers().find((peer) => peer.id === OUTPOST_ID)?.status).toBe("revoked");
  });

  it("authenticates relayed origin before contained enforcement and attributes refusal audits accurately", async () => {
    const db = openInMemoryStateDb();
    onTestFinished(() => db.close());
    const store = new FederationStore(db);
    const hubKeys = generateFederationIdentityKeyPair();
    const siblingKeys = generateFederationIdentityKeyPair();
    store.upsertPeer({
      peer: {
        id: M5_ID,
        label: "M5 Dual Hub",
        role: "dual",
        status: "connected",
        capabilities: ["gateway_relay", "thread_navigation"],
        pinnedPublicKeyPem: hubKeys.publicKeyPem,
      },
      assignedRole: "full",
      updatedAt: 1,
    });
    store.upsertPeer({
      peer: {
        id: SIBLING_ID,
        label: "Sibling Client",
        role: "client",
        status: "connected",
        capabilities: ["thread_navigation"],
        pinnedPublicKeyPem: siblingKeys.publicKeyPem,
      },
      assignedRole: "full",
      updatedAt: 1,
    });

    const m4 = await createConfiguredRuntime(M4_ID, store, { mode: "gateway" });
    const siblingReplies: FederationProtocolEnvelope[] = [];
    const hubReplies: FederationProtocolEnvelope[] = [];
    m4.router!.registerConnection({
      peerId: M5_ID,
      capabilities: ["gateway_relay", "thread_navigation"],
      relaySupported: true,
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: (envelope) => hubReplies.push(envelope),
    });
    m4.router!.registerConnection({
      peerId: SIBLING_ID,
      capabilities: ["thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: (envelope) => siblingReplies.push(envelope),
    });
    m4.applyPeerDirectory(
      peerDirectoryEnvelope(M5_ID, M4_ID, [{
        id: OUTPOST_ID,
        label: "Docker smoke outpost",
        role: "client",
        status: "connected",
        permissionRole: "contained",
        capabilities: ["thread_navigation"],
        navigationQueryProtocol: 2,
      }]),
      M5_ID,
    );

    const auditMock = vi.mocked(appendFederationRefusalAudit);
    auditMock.mockClear();

    // Unauthenticated spoof from full peer SIBLING claiming contained OUTPOST origin must fail
    // with relay_origin_mismatch (not capability_denied) and audit SIBLING (role: full).
    const spoofed = await m4.router!.routeEnvelope({
      envelope: {
        id: "spoof-req-1",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.getNavigationQueryPage,
        params: { queryKey: "inbox" },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: OUTPOST_ID,
        targetInstanceId: M4_ID,
        hopCount: 0,
        createdAt: Date.now(),
      },
      sourcePeerId: SIBLING_ID,
    });
    expect(spoofed.status).toBe("rejected");
    if (spoofed.status === "rejected") {
      expect(spoofed.code).toBe("relay_origin_mismatch");
    }
    expect(auditMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ peerId: SIBLING_ID, role: "full" }),
    );

    // Authenticated relayed disallowed notification from contained OUTPOST via full M5 must be
    // refused and attributed to OUTPOST (role: contained), never M5.
    auditMock.mockClear();
    await m4.receiveEnvelope(
      {
        id: "relayed-bad-notif-1",
        kind: "notification",
        method: "federation.starMapArrangement",
        params: {},
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: OUTPOST_ID,
        targetInstanceId: M4_ID,
        hopCount: 1,
        createdAt: Date.now(),
      },
      M5_ID,
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        peerId: OUTPOST_ID,
        method: "federation.starMapArrangement",
        role: "contained",
      }),
    );
  });

  it("replays relayed event subscriptions onto the new next hop when a peer moves between dual hubs", async () => {
    const HUB_B_ID = "pwr_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const db = openInMemoryStateDb();
    onTestFinished(() => db.close());
    const store = new FederationStore(db);
    const hubAKeys = generateFederationIdentityKeyPair();
    const hubBKeys = generateFederationIdentityKeyPair();
    const siblingKeys = generateFederationIdentityKeyPair();
    for (const [id, label, role, pub] of [
      [M5_ID, "Hub A", "dual", hubAKeys.publicKeyPem],
      [HUB_B_ID, "Hub B", "dual", hubBKeys.publicKeyPem],
      [SIBLING_ID, "Sibling", "client", siblingKeys.publicKeyPem],
    ] as const) {
      store.upsertPeer({
        peer: {
          id,
          label,
          role,
          status: "connected",
          capabilities: role === "dual" ? ["gateway_relay", "thread_navigation"] : ["thread_navigation"],
          pinnedPublicKeyPem: pub,
        },
        assignedRole: "full",
        updatedAt: 1,
      });
    }

    const m4 = await createConfiguredRuntime(M4_ID, store, { mode: "gateway" });
    const hubASent: FederationProtocolEnvelope[] = [];
    const hubBSent: FederationProtocolEnvelope[] = [];
    m4.router!.registerConnection({
      peerId: M5_ID,
      capabilities: ["gateway_relay", "thread_navigation"],
      relaySupported: true,
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: (envelope) => hubASent.push(envelope),
    });
    m4.router!.registerConnection({
      peerId: HUB_B_ID,
      capabilities: ["gateway_relay", "thread_navigation"],
      relaySupported: true,
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: (envelope) => hubBSent.push(envelope),
    });
    m4.router!.registerConnection({
      peerId: SIBLING_ID,
      capabilities: ["thread_navigation", "event_subscriptions"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });

    const outpostEntry: FederationPeerSummary = {
      id: OUTPOST_ID,
      label: "Docker smoke outpost",
      role: "client",
      status: "connected",
      permissionRole: "contained",
      capabilities: ["thread_navigation"],
      navigationQueryProtocol: 2,
    };
    m4.applyPeerDirectory(peerDirectoryEnvelope(M5_ID, M4_ID, [outpostEntry]), M5_ID);

    // Sibling subscribes to OUTPOST events via M4 while OUTPOST is behind Hub A.
    await m4.receiveEnvelope(
      {
        id: "sub-1",
        kind: "notification",
        method: "federation.eventSubscription",
        params: { eventClasses: ["navigation"], threadSelection: { kind: "all" } },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: SIBLING_ID,
        targetInstanceId: OUTPOST_ID,
        createdAt: Date.now(),
      },
      SIBLING_ID,
    );
    expect(hubASent.some((env) => env.kind === "notification" && env.method === "federation.eventSubscription" && env.targetInstanceId === OUTPOST_ID)).toBe(true);
    expect(hubBSent.some((env) => env.kind === "notification" && env.method === "federation.eventSubscription" && env.targetInstanceId === OUTPOST_ID)).toBe(false);

    // OUTPOST moves from Hub A to Hub B while staying connected.
    m4.applyPeerDirectory(peerDirectoryEnvelope(HUB_B_ID, M4_ID, [outpostEntry]), HUB_B_ID);
    m4.applyPeerDirectory(peerDirectoryEnvelope(M5_ID, M4_ID, []), M5_ID);

    expect(
      hubBSent.some(
        (env) =>
          env.kind === "notification"
          && env.method === "federation.eventSubscription"
          && env.sourceInstanceId === SIBLING_ID
          && env.targetInstanceId === OUTPOST_ID,
      ),
    ).toBe(true);
  });

  it("rejects late peerDirectoryPage frames from disconnected or revoked non-gateway hubs and broadcasts unauthorized evictions", async () => {
    const db = openInMemoryStateDb();
    onTestFinished(() => db.close());
    const store = new FederationStore(db);
    const hubKeys = generateFederationIdentityKeyPair();
    const siblingKeys = generateFederationIdentityKeyPair();
    store.upsertPeer({
      peer: {
        id: M5_ID,
        label: "M5 Dual Hub",
        role: "dual",
        status: "connected",
        capabilities: ["gateway_relay", "thread_navigation"],
        pinnedPublicKeyPem: hubKeys.publicKeyPem,
      },
      assignedRole: "full",
      updatedAt: 1,
    });
    store.upsertPeer({
      peer: {
        id: SIBLING_ID,
        label: "Sibling Client",
        role: "client",
        status: "connected",
        capabilities: ["thread_navigation"],
        pinnedPublicKeyPem: siblingKeys.publicKeyPem,
      },
      assignedRole: "full",
      updatedAt: 1,
    });

    const m4 = await createConfiguredRuntime(M4_ID, store, { mode: "gateway" });
    const siblingSent: FederationProtocolEnvelope[] = [];
    m4.router!.registerConnection({
      peerId: M5_ID,
      capabilities: ["gateway_relay", "thread_navigation"],
      relaySupported: true,
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    m4.router!.registerConnection({
      peerId: SIBLING_ID,
      capabilities: ["thread_navigation"],
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: (envelope) => siblingSent.push(envelope),
    });

    const outpostPage = peerDirectoryEnvelope(M5_ID, M4_ID, [{
      id: OUTPOST_ID,
      label: "Docker smoke outpost",
      role: "client",
      status: "connected",
      permissionRole: "contained",
      capabilities: ["thread_navigation"],
      navigationQueryProtocol: 2,
    }]);

    // Disconnect M5 first; a late buffered peerDirectoryPage must NOT resurrect OUTPOST.
    m4.unregisterPeer(M5_ID);
    m4.applyPeerDirectory(outpostPage, M5_ID);
    expect(m4.visiblePeers().some((peer) => peer.id === OUTPOST_ID && peer.status === "connected")).toBe(false);

    // Reconnect M5, advertise OUTPOST, then revoke M5; late frame must also be rejected.
    m4.router!.registerConnection({
      peerId: M5_ID,
      capabilities: ["gateway_relay", "thread_navigation"],
      relaySupported: true,
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    m4.applyPeerDirectory(outpostPage, M5_ID);
    expect(m4.visiblePeers().some((peer) => peer.id === OUTPOST_ID && peer.status === "connected")).toBe(true);
    await m4.revokePeer(M5_ID);
    m4.applyPeerDirectory(outpostPage, M5_ID);
    expect(m4.visiblePeers().some((peer) => peer.id === OUTPOST_ID && peer.status === "connected")).toBe(false);

    // Also verify unauthorized source eviction broadcasts updated directory to remaining siblings.
    const HUB_C_ID = "pwr_cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const hubCKeys = generateFederationIdentityKeyPair();
    store.upsertPeer({
      peer: {
        id: HUB_C_ID,
        label: "Hub C",
        role: "dual",
        status: "connected",
        capabilities: ["gateway_relay", "thread_navigation"],
        pinnedPublicKeyPem: hubCKeys.publicKeyPem,
      },
      assignedRole: "full",
      updatedAt: 1,
    });
    m4.router!.registerConnection({
      peerId: HUB_C_ID,
      capabilities: ["gateway_relay", "thread_navigation"],
      relaySupported: true,
      peerDirectoryPaging: true,
      navigationQueryProtocol: 2,
      sendEnvelope: () => {},
    });
    m4.server = {} as FederationGatewayWebSocketServer;
    initializeAppState("bootstrap");
    onTestFinished(() => disposeAppState());
    m4.applyPeerDirectory(
      peerDirectoryEnvelope(HUB_C_ID, M4_ID, [{
        id: OUTPOST_ID,
        label: "Docker smoke outpost",
        role: "client",
        status: "connected",
        capabilities: ["thread_navigation"],
        navigationQueryProtocol: 2,
      }]),
      HUB_C_ID,
    );
    await vi.waitFor(() => expect(siblingSent.some(env => env.kind === "notification" && env.method === "federation.peerDirectoryPage")).toBe(true));
    siblingSent.length = 0;
    // Strip gateway_relay from Hub C and deliver another frame; eviction must broadcast to SIBLING.
    m4.router!.getConnection(HUB_C_ID)!.capabilities = ["thread_navigation"];
    m4.applyPeerDirectory(
      peerDirectoryEnvelope(HUB_C_ID, M4_ID, [{
        id: OUTPOST_ID,
        label: "Docker smoke outpost",
        role: "client",
        status: "connected",
        capabilities: ["thread_navigation"],
        navigationQueryProtocol: 2,
      }]),
      HUB_C_ID,
    );
    expect(m4.visiblePeers().some((peer) => peer.id === OUTPOST_ID && peer.status === "connected")).toBe(false);
    await vi.waitFor(() => expect(
      siblingSent.some(
        (env) => env.kind === "notification" && env.method === "federation.peerDirectoryPage",
      ),
    ).toBe(true));
  });
});
