import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import type { DesktopPwrAgentProfileSummary } from "@pwragent/shared/contracts/settings";
import {
  PROFILE_MENU_RECENCY_WINDOW_MS,
  PROFILE_MENU_SHORTCUT_LIMIT,
  partitionProfilesForMenu,
  profileMenuShortcutDigits,
} from "@pwragent/shared/profile-menu";
import {
  FEDERATION_PROTOCOL_VERSION,
  type FederationCapability,
  type FederationInstanceId,
  type FederationPeerSummary,
  type FederationProtocolEnvelope,
} from "@pwragent/shared/contracts/federation";
import * as appState from "../state/app-state";
import { FederationRouter } from "../federation/federation-router";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { desktopFederationState } from "../storage/desktop-federation-storage";
import {
  buildApplicationMenuTemplate,
  type ApplicationMenuActions,
  type ApplicationMenuFederationPeer,
} from "../shell/menu";

const NOW_MS = Date.UTC(2026, 11, 15, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;

const GATEWAY_ID: FederationInstanceId = "gateway_root";
const DUAL_HUB_ID: FederationInstanceId = "dual_hub";
const DOWNSTREAM_ID: FederationInstanceId = "downstream_viewer";
const UPSTREAM_PEER_IDS: readonly FederationInstanceId[] = [
  "peer_m2",
  "peer_m4",
  "peer_win",
];
const CAPABILITIES: FederationCapability[] = [
  "gateway_relay",
  "remote_window",
  "thread_detail",
  "thread_navigation",
];

type RuntimeInternals = {
  localInstanceId?: FederationInstanceId;
  gatewayInstanceId?: FederationInstanceId;
  router?: FederationRouter;
  server?: { stop: () => Promise<void> };
  client?: { close: () => void };
  lastConnectionError?: string;
  stopping: boolean;
  configuredEndpoints: string[];
  store: () => {
    appendAudit: () => void;
    getPeer: (id: FederationInstanceId) => FederationPeerSummary | undefined;
    listPeers: (options?: { includeRevoked?: boolean }) => FederationPeerSummary[];
  };
  recordClientConnection: (params: {
    gatewayInstanceId: FederationInstanceId;
    gatewayUrl: string;
    client: {
      sessionId: string;
      capabilities: FederationCapability[];
      sendEnvelope: (envelope: FederationProtocolEnvelope) => void;
      close: () => void;
    };
    connectionMode: "enroll" | "reconnect";
    connectedAt: number;
  }) => void;
  publishPeerStatus: (
    instanceId: FederationInstanceId,
    status: "connected" | "disconnected" | "revoked",
    unavailableReason?: string,
  ) => void;
  applyPeerDirectory: (
    envelope: FederationProtocolEnvelope,
    sourcePeerId?: string,
  ) => boolean;
  disconnectAdvertisedPeers: (reason: string) => {
    published: Set<FederationInstanceId>;
    directoryChanged: boolean;
  };
  handleClientConnectionFailure: (error: unknown) => void;
  unregisterPeer: (
    peerId: FederationInstanceId,
    options?: { skipDirectoryReconcile?: boolean },
  ) => void;
  broadcastPeerDirectory: (keys?: Iterable<FederationInstanceId>) => void;
  directory: { dispose(): void };
  visiblePeers: () => FederationPeerSummary[];
  readRuntimeConfig: () => { compressionEnabled: boolean };
  receiverPermissions: () => { filePush: boolean; filePull?: boolean };
};

function directoryEnvelope(
  sourceInstanceId: FederationInstanceId,
  targetInstanceId: FederationInstanceId,
  entries: FederationPeerSummary[],
): FederationProtocolEnvelope {
  return {
    id: `peers-${randomUUID()}`,
    kind: "notification",
    method: "federation.peerDirectoryPage",
    params: { generation: randomUUID(), index: 0, total: 1, entries },
    protocolVersion: FEDERATION_PROTOCOL_VERSION,
    sourceInstanceId,
    targetInstanceId,
    createdAt: NOW_MS,
  };
}

function menuActions(): ApplicationMenuActions {
  return {
    checkForUpdates: vi.fn(),
    copyLocalDiagnosticsInfo: vi.fn(),
    focusWindow: vi.fn(),
    openAutomations: vi.fn(),
    openDocumentation: vi.fn(),
    openFederationWindow: vi.fn(),
    openIssueReporter: vi.fn(),
    openNewProfile: vi.fn(),
    openNewThread: vi.fn(),
    openProfile: vi.fn(),
    openProfilesSettings: vi.fn(),
    openSecurityReporter: vi.fn(),
    openSettings: vi.fn(),
    openSource: vi.fn(),
    openThreadMaintenance: vi.fn(),
    openMoveWork: vi.fn(),
    openThreadSearch: vi.fn(),
    openWebsite: vi.fn(),
    pasteWithoutFormatting: vi.fn(),
    quit: vi.fn(),
    replayOnboarding: vi.fn(),
    showAbout: vi.fn(),
    showChangelogWindow: vi.fn(),
    showLicenseWindow: vi.fn(),
    showLogsWindow: vi.fn(),
    showThirdPartyNoticesWindow: vi.fn(),
    showUsageActivityWindow: vi.fn(),
    showFactoryWindow: vi.fn(),
  };
}

function profilesSubmenu(
  template: MenuItemConstructorOptions[],
): MenuItemConstructorOptions[] {
  const menu = template.find((item) => item.label === "Profiles");
  return Array.isArray(menu?.submenu) ? menu.submenu : [];
}

function makeProfileSummary(
  name: string,
  options: Partial<DesktopPwrAgentProfileSummary> = {},
): DesktopPwrAgentProfileSummary {
  return {
    active: false,
    canDelete: name !== "default",
    codexProfile: {
      codexHome: `/codex/${name}`,
      displayName: name,
      exists: true,
      hasAuthFile: true,
      hasConfigFile: true,
      name: "",
      selected: false,
      source: "default",
    },
    default: false,
    name,
    profileDir: `/profiles/${name}`,
    showInMenu: true,
    ...options,
  };
}

function buildMenuRemoteLabels(
  peers: ApplicationMenuFederationPeer[],
): { inlineLabels: string[]; collapsedToSubmenu: boolean } {
  const template = buildApplicationMenuTemplate({
    appName: "PwrAgent",
    developerMode: false,
    isMac: true,
    federationPeers: peers,
    now: NOW_MS,
    profiles: [
      makeProfileSummary("default", {
        active: true,
        default: true,
        lastUsed: new Date(NOW_MS).toISOString(),
      }),
    ],
    windows: [],
    actions: menuActions(),
  });
  const items = profilesSubmenu(template);
  const headingIndex = items.findIndex((item) => item.label === "Remote Instances");
  if (headingIndex < 0) {
    return { inlineLabels: [], collapsedToSubmenu: false };
  }
  const heading = items[headingIndex]!;
  if (Array.isArray(heading.submenu)) {
    return {
      inlineLabels: heading.submenu.map((entry) => entry.label ?? ""),
      collapsedToSubmenu: true,
    };
  }
  const moveWorkIndex = items.findIndex(
    (item, idx) => idx > headingIndex && item.label === "Move Work to Another Machine…",
  );
  return {
    inlineLabels: items
      .slice(headingIndex + 1, moveWorkIndex < 0 ? items.length : moveWorkIndex)
      .map((entry) => entry.label ?? ""),
    collapsedToSubmenu: false,
  };
}

function createMenuFederationFixture(options?: { appStateInitialized?: boolean }) {
  const readSpy = vi.spyOn(desktopFederationState, "read").mockImplementation((key) =>
    key === "gatewayInstanceId" ? GATEWAY_ID : "",
  );
  const appStateSpy = options?.appStateInitialized
    ? vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(true)
    : undefined;

  const runtime = new DesktopFederationRuntime();
  const internals = runtime as unknown as RuntimeInternals;
  const storedPeers = new Map<FederationInstanceId, FederationPeerSummary>();
  let listPeersCalls = 0;

  internals.localInstanceId = DUAL_HUB_ID;
  internals.gatewayInstanceId = GATEWAY_ID;
  internals.configuredEndpoints = [];
  internals.readRuntimeConfig = () => ({ compressionEnabled: false });
  internals.receiverPermissions = () => ({ filePush: false });
  internals.store = () => ({
    appendAudit: () => undefined,
    getPeer: (id) => storedPeers.get(id),
    listPeers: () => {
      listPeersCalls += 1;
      return [...storedPeers.values()];
    },
  });

  const router = new FederationRouter({ localInstanceId: DUAL_HUB_ID });
  internals.router = router;

  // Downstream client connected to this dual hub, observing broadcast peer directories.
  const downstreamEnvelopes: FederationProtocolEnvelope[] = [];
  const registerDownstreamClient = () => {
    internals.server = { stop: async () => undefined };
    router.registerConnection({
      peerId: DOWNSTREAM_ID,
      capabilities: CAPABILITIES,
      peerDirectoryPaging: true,
      sendEnvelope: (envelope) => {
        downstreamEnvelopes.push(envelope);
      },
    });
  };

  // Mirrors shell/index.ts (`installFederationMenuRefreshHandlers`).
  let menuPeerIds: string[] = [];
  let menuRebuildCount = 0;
  const rebuildMenu = () => {
    menuRebuildCount += 1;
    menuPeerIds = runtime
      .connectedPeerTargets()
      .filter((peer) => peer.capabilities.includes("remote_window"))
      .map((peer) => peer.target.instanceId);
  };
  runtime.onPeerStatusChanged(rebuildMenu);
  runtime.onPeerLabelsChanged(rebuildMenu);

  const connectGateway = () => {
    internals.stopping = false;
    internals.router = router;
    // stopTransport clears the live gateway ID and client. Mirror
    // connectToGateway so a lost session can't look like a failed redial.
    internals.gatewayInstanceId = GATEWAY_ID;
    const client = {
      sessionId: `session-${randomUUID()}`,
      capabilities: CAPABILITIES,
      sendEnvelope: () => undefined,
      close: () => undefined,
    };
    internals.client = client;
    router.registerConnection({
      peerId: GATEWAY_ID,
      capabilities: client.capabilities,
      peerDirectoryPaging: true,
      sendEnvelope: client.sendEnvelope,
    });
    internals.recordClientConnection({
      gatewayInstanceId: GATEWAY_ID,
      gatewayUrl: "ws://127.0.0.1:47830",
      client,
      connectionMode: "reconnect",
      connectedAt: NOW_MS,
    });
    internals.lastConnectionError = undefined;
    internals.publishPeerStatus(GATEWAY_ID, "connected");
  };

  return {
    runtime,
    internals,
    router,
    storedPeers,
    downstreamEnvelopes,
    registerDownstreamClient,
    connectGateway,
    menuPeerIds: () => menuPeerIds,
    counts: () => ({ listPeersCalls, menuRebuildCount }),
    resetCounts: () => {
      listPeersCalls = 0;
      menuRebuildCount = 0;
    },
    cleanup: () => {
      internals.directory.dispose();
      appStateSpy?.mockRestore();
      readSpy.mockRestore();
    },
  };
}

// Establish what the downstream client actually saw before simulating a loss.
// A connect and disconnect in the same 100 ms window may coalesce away.
function downstreamDirectoryBatch(envelopes: FederationProtocolEnvelope[]) {
  const pages = () => envelopes.filter(
    (env) => env.kind === "notification" && env.method === "federation.peerDirectoryPage",
  );
  vi.advanceTimersByTime(99);
  expect(pages()).toHaveLength(0);
  vi.advanceTimersByTime(1);
  const batch = pages();
  expect(batch).toHaveLength(1);
  const [page] = batch;
  if (page?.kind !== "notification") throw new Error("Expected downstream directory page");
  const { entries } = page.params as { entries: FederationPeerSummary[] };
  return entries.filter(peer => peer.status === "connected" && peer.id !== DUAL_HUB_ID).map(peer => peer.id).sort();
}

describe("Profiles menu federation connectivity & scaling invariants", () => {
  // Pinned counterexample: stop() previously notified listeners BEFORE clearing
  // router/remotePeerDirectory, leaving disconnected peers stuck in the menu.
  it("clears Remote Instances from menu subscribers when DesktopFederationRuntime.stop() runs", async () => {
    const f = createMenuFederationFixture({ appStateInitialized: true });
    try {
      f.connectGateway();
      f.internals.applyPeerDirectory(
        directoryEnvelope(GATEWAY_ID, DUAL_HUB_ID, [
          { id: GATEWAY_ID, label: "Gateway", role: "gateway", status: "connected", capabilities: CAPABILITIES },
          { id: "peer_m2", label: "M2 Max", role: "client", status: "connected", capabilities: CAPABILITIES },
          { id: "peer_m4", label: "M4 Mini", role: "client", status: "connected", capabilities: CAPABILITIES },
        ]),
        GATEWAY_ID,
      );
      expect(f.menuPeerIds().sort()).toEqual(["gateway_root", "peer_m2", "peer_m4"]);

      await f.runtime.stop();

      expect(f.runtime.connectedPeerTargets()).toEqual([]);
      // Synchronous menu subscribers must observe the cleared peer list after stop().
      expect(f.menuPeerIds()).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  // Pinned counterexample: handleClientConnectionFailure published gateway
  // disconnect before updating remotePeerDirectory; when only the gateway was
  // connected, disconnectAdvertisedPeers's second publish was deduplicated.
  it("drops a gateway-only connection from menu subscribers on handleClientConnectionFailure", () => {
    const f = createMenuFederationFixture();
    try {
      f.connectGateway();
      expect(f.menuPeerIds()).toEqual(["gateway_root"]);

      f.router.unregisterConnection(GATEWAY_ID);
      f.internals.handleClientConnectionFailure(new Error("connect ECONNREFUSED"));

      expect(f.runtime.connectedPeerTargets()).toEqual([]);
      expect(f.menuPeerIds()).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  it("clears both gateway sessions after restart even when a directory arrives after the second socket failure", async () => {
    const f = createMenuFederationFixture({ appStateInitialized: true });
    try {
      await f.runtime.stop();
      for (let session = 0; session < 2; session++) {
        f.connectGateway();
        expect(f.menuPeerIds()).toEqual([GATEWAY_ID]);
        f.router.unregisterConnection(GATEWAY_ID);
        f.internals.handleClientConnectionFailure(new Error("socket error"));
        expect(f.runtime.connectedPeerTargets()).toEqual([]);
        expect(f.menuPeerIds()).toEqual([]);
      }
      f.internals.applyPeerDirectory(
        directoryEnvelope(GATEWAY_ID, DUAL_HUB_ID, [
          { id: GATEWAY_ID, label: "Gateway", role: "gateway", status: "connected", capabilities: CAPABILITIES },
          ...UPSTREAM_PEER_IDS.map(id => ({
            id, label: `Peer ${id}`, role: "client" as const, status: "connected" as const, capabilities: CAPABILITIES,
          })),
        ]),
        GATEWAY_ID,
      );
      expect(f.runtime.connectedPeerTargets()).toEqual([]);
      expect(f.menuPeerIds()).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  // Pinned counterexample: disconnectAdvertisedPeers updated remotePeerDirectory
  // one peer at a time inside the loop, exposing still-connected peers to
  // synchronous menu subscribers on intermediate iterations.
  it("updates every advertised peer before notifying listeners in disconnectAdvertisedPeers", () => {
    const f = createMenuFederationFixture();
    try {
      f.connectGateway();
      f.internals.applyPeerDirectory(
        directoryEnvelope(GATEWAY_ID, DUAL_HUB_ID, [
          { id: GATEWAY_ID, label: "Gateway", role: "gateway", status: "connected", capabilities: CAPABILITIES },
          { id: "peer_m2", label: "M2 Max", role: "client", status: "connected", capabilities: CAPABILITIES },
          { id: "peer_m4", label: "M4 Mini", role: "client", status: "connected", capabilities: CAPABILITIES },
        ]),
        GATEWAY_ID,
      );
      const observedDuringDisconnect: string[][] = [];
      f.runtime.onPeerStatusChanged(() => {
        observedDuringDisconnect.push(
          f.runtime.connectedPeerTargets().map((peer) => peer.target.instanceId),
        );
      });

      f.router.unregisterConnection(GATEWAY_ID);
      f.internals.disconnectAdvertisedPeers("gateway closed");

      expect(observedDuringDisconnect.length).toBeGreaterThan(0);
      expect(observedDuringDisconnect.every((ids) => ids.length === 0)).toBe(true);
    } finally {
      f.cleanup();
    }
  });

  // Pinned counterexample: isAuthorizedPeerDirectorySource returned true for
  // gatewayId even when the gateway had no live router connection.
  it("never resurrects disconnected peers when a stale directory page arrives from a disconnected gateway", () => {
    const f = createMenuFederationFixture();
    try {
      f.connectGateway();
      f.router.unregisterConnection(GATEWAY_ID);
      f.internals.disconnectAdvertisedPeers("gateway closed");
      expect(f.runtime.connectedPeerTargets()).toEqual([]);

      // Late in-flight directory page from the disconnected gateway must be ignored.
      f.internals.applyPeerDirectory(
        directoryEnvelope(GATEWAY_ID, DUAL_HUB_ID, [
          { id: GATEWAY_ID, label: "Gateway", role: "gateway", status: "connected", capabilities: CAPABILITIES },
          { id: "peer_m2", label: "M2 Max", role: "client", status: "connected", capabilities: CAPABILITIES },
        ]),
        GATEWAY_ID,
      );

      expect(f.runtime.connectedPeerTargets()).toEqual([]);
      expect(f.menuPeerIds()).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  // Pinned MBT counterexample [[{"kind":"stop"},{"kind":"staleDirectory"}]]:
  // after stop() cleared router, isAuthorizedPeerDirectorySource previously
  // returned true for !router, letting a late directory resurrect peers.
  it("ignores late peer directory pages arriving after DesktopFederationRuntime.stop()", async () => {
    const f = createMenuFederationFixture({ appStateInitialized: true });
    try {
      await f.runtime.stop();

      f.internals.applyPeerDirectory(
        directoryEnvelope(GATEWAY_ID, DUAL_HUB_ID, [
          { id: GATEWAY_ID, label: "Gateway", role: "gateway", status: "connected", capabilities: CAPABILITIES },
          { id: "peer_m2", label: "M2 Max", role: "client", status: "connected", capabilities: CAPABILITIES },
        ]),
        GATEWAY_ID,
      );

      expect(f.runtime.connectedPeerTargets()).toEqual([]);
      expect(f.menuPeerIds()).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  // Pinned MBT counterexample (500-run search): reconnecting the gateway
  // session without an intervening close previously left stale relayed peers
  // from the prior gateway session in remotePeerDirectoriesBySource.
  it("clears stale relayed siblings when a gateway connection is replaced before a fresh directory arrives", () => {
    const f = createMenuFederationFixture({ appStateInitialized: true });
    try {
      f.connectGateway();
      f.internals.applyPeerDirectory(
        directoryEnvelope(GATEWAY_ID, DUAL_HUB_ID, [
          { id: GATEWAY_ID, label: "Gateway", role: "gateway", status: "connected", capabilities: CAPABILITIES },
          { id: "peer_m2", label: "M2 Max", role: "client", status: "connected", capabilities: CAPABILITIES },
        ]),
        GATEWAY_ID,
      );
      expect(f.menuPeerIds().sort()).toEqual(["gateway_root", "peer_m2"]);

      // Replace the gateway connection without an intervening disconnect.
      f.connectGateway();

      expect(f.runtime.connectedPeerTargets().map((p) => p.target.instanceId)).toEqual([
        "gateway_root",
      ]);
      expect(f.menuPeerIds()).toEqual(["gateway_root"]);
    } finally {
      f.cleanup();
    }
  });

  // Pinned counterexample: dual hub upstream failure never called
  // broadcastPeerDirectory, leaving downstream clients showing stale upstream peers.
  it("notifies downstream clients of a dual hub when the upstream gateway drops", () => {
    vi.useFakeTimers();
    const f = createMenuFederationFixture({ appStateInitialized: true });
    try {
      f.registerDownstreamClient();
      f.connectGateway();
      f.internals.applyPeerDirectory(
        directoryEnvelope(GATEWAY_ID, DUAL_HUB_ID, [
          { id: GATEWAY_ID, label: "Gateway", role: "gateway", status: "connected", capabilities: CAPABILITIES },
          { id: "peer_m2", label: "M2 Max", role: "client", status: "connected", capabilities: CAPABILITIES },
        ]),
        GATEWAY_ID,
      );
      expect(downstreamDirectoryBatch(f.downstreamEnvelopes)).toEqual([GATEWAY_ID, "peer_m2"]);
      f.downstreamEnvelopes.length = 0;

      // Upstream gateway connection drops via client failure.
      f.router.unregisterConnection(GATEWAY_ID);
      f.internals.handleClientConnectionFailure(new Error("upstream lost"));

      expect(downstreamDirectoryBatch(f.downstreamEnvelopes)).toEqual([]);
    } finally {
      f.cleanup();
      vi.useRealTimers();
    }
  });

  // Pinned review regression: gateway onClose must skip unregisterPeer's
  // pre-reconcile so disconnectAdvertisedPeers transitions the gateway and
  // relayed siblings in one batch with lastConnectionError (no duplicate
  // gateway disconnect event and no loss of specific close diagnostics).
  it("preserves close diagnostics and avoids duplicate gateway disconnects on gateway onClose", () => {
    vi.useFakeTimers();
    const f = createMenuFederationFixture({ appStateInitialized: true });
    try {
      f.registerDownstreamClient();
      f.connectGateway();
      f.internals.applyPeerDirectory(
        directoryEnvelope(GATEWAY_ID, DUAL_HUB_ID, [
          { id: GATEWAY_ID, label: "Gateway", role: "gateway", status: "connected", capabilities: CAPABILITIES },
          { id: "peer_m2", label: "M2 Max", role: "client", status: "connected", capabilities: CAPABILITIES },
        ]),
        GATEWAY_ID,
      );
      expect(downstreamDirectoryBatch(f.downstreamEnvelopes)).toEqual([GATEWAY_ID, "peer_m2"]);
      f.downstreamEnvelopes.length = 0;

      const statusEvents: Array<[string, string]> = [];
      f.runtime.onPeerStatusChanged((id, status) => {
        statusEvents.push([id, status]);
      });

      const closeReason = "Another instance connected with this federation identity (4001).";
      f.internals.unregisterPeer(GATEWAY_ID, { skipDirectoryReconcile: true });
      const { published, directoryChanged } =
        f.internals.disconnectAdvertisedPeers(closeReason);
      if (!published.has(GATEWAY_ID)) {
        f.internals.publishPeerStatus(GATEWAY_ID, "disconnected", closeReason);
      }
      if (!directoryChanged) {
        f.internals.broadcastPeerDirectory();
      }

      // Gateway and relayed sibling both keep the specific close reason.
      const visible = new Map(
        f.internals.visiblePeers().map((peer) => [peer.id, peer]),
      );
      expect(visible.get(GATEWAY_ID)?.status).toBe("disconnected");
      expect(visible.get(GATEWAY_ID)?.unavailableReason).toBe(closeReason);
      expect(visible.get("peer_m2")?.status).toBe("disconnected");
      expect(visible.get("peer_m2")?.unavailableReason).toBe(closeReason);

      // Gateway receives exactly one disconnected transition, not two.
      expect(statusEvents.filter(([id]) => id === GATEWAY_ID)).toEqual([
        [GATEWAY_ID, "disconnected"],
      ]);
      // Upstream gateway and sibling are gone; the live downstream client stays.
      expect(f.menuPeerIds()).toEqual([DOWNSTREAM_ID]);

      // Downstream dual-hub client receives one broadcast with zero connected upstream peers.
      expect(downstreamDirectoryBatch(f.downstreamEnvelopes)).toEqual([]);
    } finally {
      f.cleanup();
      vi.useRealTimers();
    }
  });

  it("keeps more than five connected peers inline under Remote Instances instead of collapsing into a submenu", () => {
    const peers: ApplicationMenuFederationPeer[] = Array.from({ length: 10 }, (_, index) => ({
      instanceId: `pwr_peer_${index + 1}`,
      label: `Machine-${String(index + 1).padStart(2, "0")}`,
    }));

    const result = buildMenuRemoteLabels(peers);

    expect(result.collapsedToSubmenu).toBe(false);
    expect(result.inlineLabels).toEqual(peers.map((peer) => peer.label));
  });

  it("moves profiles not opened within 14 days out of top-level Profiles into Other Profiles without shortcuts", () => {
    const recentIso = new Date(NOW_MS - 3 * DAY_MS).toISOString();
    const staleIso = new Date(NOW_MS - 21 * DAY_MS).toISOString();

    const template = buildApplicationMenuTemplate({
      appName: "PwrAgent",
      developerMode: false,
      isMac: true,
      federationPeers: [],
      now: NOW_MS,
      profiles: [
        makeProfileSummary("default", { active: true, default: true, lastUsed: staleIso }),
        makeProfileSummary("sstk", { lastUsed: staleIso }),
        makeProfileSummary("dev", { lastUsed: recentIso }),
        makeProfileSummary("flint", { lastUsed: undefined }),
        makeProfileSummary("hidden_old", { showInMenu: false, lastUsed: staleIso }),
      ],
      windows: [],
      actions: menuActions(),
    });

    const items = profilesSubmenu(template);
    const separatorIndex = items.findIndex((item) => item.type === "separator");
    const topSection = items.slice(0, separatorIndex);

    expect(topSection.map((item) => item.label)).toEqual([
      "default",
      "dev",
      "Other Profiles",
    ]);
    expect(topSection.slice(0, 2).map((item) => item.accelerator)).toEqual([
      "CmdOrCtrl+1",
      "CmdOrCtrl+2",
    ]);
    const other = topSection.find((item) => item.label === "Other Profiles");
    expect(Array.isArray(other?.submenu)).toBe(true);
    const otherSub = Array.isArray(other?.submenu) ? other.submenu : [];
    expect(otherSub.map((item) => item.label)).toEqual(["sstk", "flint"]);
    expect(otherSub.every((item) => item.accelerator === undefined)).toBe(true);
  });

  // Scaling audit: broadcastPeerDirectory previously called visiblePeers()
  // (and therefore store().listPeers()) once per connected client: O(N) store
  // reads per broadcast instead of O(1).
  it("scales broadcastPeerDirectory with O(1) store reads regardless of connected client count", () => {
    const measureStoreReads = (clientCount: number): number => {
      vi.useFakeTimers();
      const f = createMenuFederationFixture({ appStateInitialized: true });
      try {
        f.internals.stopping = false;
        f.internals.server = { stop: async () => undefined };
        const pages: string[] = [];
        for (let i = 0; i < clientCount; i += 1) {
          const peerId = `client_${i}`;
          f.storedPeers.set(peerId, {
            id: peerId,
            label: `Client ${i}`,
            role: "client",
            status: "connected",
            capabilities: CAPABILITIES,
          });
          f.router.registerConnection({
            peerId,
            capabilities: CAPABILITIES,
            peerDirectoryPaging: true,
            sendEnvelope: envelope => {
              if (envelope.kind === "notification" && envelope.method === "federation.peerDirectoryPage") {
                pages.push(peerId);
              }
            },
          });
        }
        f.resetCounts();
        f.internals.broadcastPeerDirectory();
        vi.advanceTimersByTime(99);
        expect(f.counts().listPeersCalls).toBe(0);
        vi.advanceTimersByTime(1);
        expect(pages).toHaveLength(clientCount);
        expect(new Set(pages).size).toBe(clientCount);
        return f.counts().listPeersCalls;
      } finally {
        f.cleanup();
        vi.useRealTimers();
      }
    };

    expect(measureStoreReads(8)).toBe(1);
    expect(measureStoreReads(16)).toBe(1);
    expect(measureStoreReads(32)).toBe(1);
  });

  it("agrees between connectedPeerTargets, live routes, and menu subscribers across random federation sequences", async () => {
    type Step =
      | { kind: "connectGateway" }
      | { kind: "directory"; statuses: Array<"connected" | "disconnected"> }
      | { kind: "clientFailure" }
      | { kind: "staleDirectory" }
      | { kind: "stop" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.constant({ kind: "connectGateway" as const }),
      fc.array(fc.constantFrom("connected" as const, "disconnected" as const), {
        minLength: UPSTREAM_PEER_IDS.length,
        maxLength: UPSTREAM_PEER_IDS.length,
      }).map((statuses) => ({ kind: "directory" as const, statuses })),
      fc.constant({ kind: "clientFailure" as const }),
      fc.constant({ kind: "staleDirectory" as const }),
      fc.constant({ kind: "stop" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 1, maxLength: 14, size: "max" }),
        async (steps) => {
          const f = createMenuFederationFixture({ appStateInitialized: true });
          let gatewayConnected = false;
          let advertisedConnected = new Set<FederationInstanceId>();

          const assertOracle = () => {
            const expectedIds = gatewayConnected
              ? [GATEWAY_ID, ...advertisedConnected].sort()
              : [];
            const actualConnected = f.runtime
              .connectedPeerTargets()
              .map((peer) => peer.target.instanceId)
              .sort();
            const actualMenu = [...f.menuPeerIds()].sort();
            expect({ actualConnected, actualMenu }).toEqual({
              actualConnected: expectedIds,
              actualMenu: expectedIds,
            });
          };

          try {
            for (const step of steps) {
              if (step.kind === "connectGateway") {
                f.connectGateway();
                gatewayConnected = true;
                advertisedConnected = new Set();
              } else if (step.kind === "directory") {
                const entries: FederationPeerSummary[] = [
                  {
                    id: GATEWAY_ID,
                    label: "Gateway",
                    role: "gateway",
                    status: "connected",
                    capabilities: CAPABILITIES,
                  },
                  ...UPSTREAM_PEER_IDS.map((id, index) => ({
                    id,
                    label: `Peer ${id}`,
                    role: "client" as const,
                    status: step.statuses[index]!,
                    capabilities: CAPABILITIES,
                  })),
                ];
                f.internals.applyPeerDirectory(
                  directoryEnvelope(GATEWAY_ID, DUAL_HUB_ID, entries),
                  GATEWAY_ID,
                );
                if (gatewayConnected) {
                  advertisedConnected = new Set(
                    UPSTREAM_PEER_IDS.filter((_, index) => step.statuses[index] === "connected"),
                  );
                }
              } else if (step.kind === "clientFailure") {
                f.router.unregisterConnection(GATEWAY_ID);
                f.internals.handleClientConnectionFailure(new Error("socket error"));
                gatewayConnected = false;
                advertisedConnected = new Set();
              } else if (step.kind === "staleDirectory") {
                if (!gatewayConnected) {
                  f.internals.applyPeerDirectory(
                    directoryEnvelope(GATEWAY_ID, DUAL_HUB_ID, [
                      {
                        id: GATEWAY_ID,
                        label: "Gateway",
                        role: "gateway",
                        status: "connected",
                        capabilities: CAPABILITIES,
                      },
                      {
                        id: UPSTREAM_PEER_IDS[0]!,
                        label: "Stale Peer",
                        role: "client",
                        status: "connected",
                        capabilities: CAPABILITIES,
                      },
                    ]),
                    GATEWAY_ID,
                  );
                }
              } else if (step.kind === "stop") {
                await f.runtime.stop();
                gatewayConnected = false;
                advertisedConnected = new Set();
              }
              assertOracle();
            }
          } finally {
            f.cleanup();
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });

  it("matches partitionProfilesForMenu, profileMenuShortcutDigits, and inline Remote Instances for arbitrary profile and peer sets", () => {
    const ageDaysArb = fc.oneof(
      fc.constant(undefined),
      fc.constant(-1), // slight future clock skew
      fc.integer({ min: 0, max: 14 }),
      fc.integer({ min: 15, max: 90 }),
    );
    const profileArb = fc.record({
      active: fc.boolean(),
      default: fc.boolean(),
      running: fc.boolean(),
      showInMenu: fc.boolean(),
      ageDays: ageDaysArb,
    });
    const peerArb = fc.record({
      idNum: fc.integer({ min: 1, max: 40 }),
      label: fc.constantFrom("M2 Max", "M4 Mini", "M5 Max / dev", "Win PC", "Linux VM"),
      shortLabel: fc.option(fc.constantFrom("M2", "M4", "Win"), { nil: undefined }),
    });

    fc.assert(
      fc.property(
        fc.array(profileArb, { minLength: 0, maxLength: 14, size: "max" }),
        fc.array(peerArb, { minLength: 0, maxLength: 14, size: "max" }),
        (rawProfiles, rawPeers) => {
          const profiles = rawProfiles.map((entry, index) =>
            makeProfileSummary(`profile_${index}`, {
              active: entry.active,
              default: entry.default,
              running: entry.running,
              showInMenu: entry.showInMenu,
              lastUsed:
                entry.ageDays === undefined
                  ? undefined
                  : new Date(
                      NOW_MS - entry.ageDays * DAY_MS - (entry.ageDays > 14 ? 1 : 0),
                    ).toISOString(),
            }),
          );
          // Deduplicate peers by instanceId as connectedPeerTargets does.
          const seenPeerIds = new Set<string>();
          const peers: ApplicationMenuFederationPeer[] = [];
          for (const raw of rawPeers) {
            const instanceId = `pwr_${raw.idNum}`;
            if (seenPeerIds.has(instanceId)) continue;
            seenPeerIds.add(instanceId);
            peers.push({
              instanceId,
              label: raw.label,
              ...(raw.shortLabel ? { shortLabel: raw.shortLabel } : {}),
            });
          }

          const template = buildApplicationMenuTemplate({
            appName: "PwrAgent",
            developerMode: false,
            isMac: true,
            federationPeers: peers,
            now: NOW_MS,
            profiles,
            windows: [],
            actions: menuActions(),
          });
          const items = profilesSubmenu(template);

          const { primary, other } = partitionProfilesForMenu(profiles, {
            now: NOW_MS,
            recencyWindowMs: PROFILE_MENU_RECENCY_WINDOW_MS,
          });
          const expectedDigits = profileMenuShortcutDigits(profiles, { now: NOW_MS });

          // Top-level profile rows match primary in exact operator order + shortcuts.
          const topProfileRows = items.slice(0, primary.length);
          expect(topProfileRows.map((row) => row.label)).toEqual(
            primary.map((profile) => profile.name),
          );
          expect(topProfileRows.map((row) => row.accelerator)).toEqual(
            primary.map((profile, idx) => {
              const digit = expectedDigits.get(profile.name);
              expect(digit).toBe(idx < PROFILE_MENU_SHORTCUT_LIMIT ? idx + 1 : undefined);
              return digit === undefined ? undefined : `CmdOrCtrl+${digit}`;
            }),
          );

          // Stale profiles live only inside Other Profiles with zero shortcuts.
          const otherRow = items.find((row) => row.label === "Other Profiles");
          if (other.length === 0) {
            expect(otherRow).toBeUndefined();
          } else {
            const otherSub = Array.isArray(otherRow?.submenu) ? otherRow.submenu : [];
            expect(otherSub.map((row) => row.label)).toEqual(
              other.map((profile) => profile.name),
            );
            expect(otherSub.every((row) => row.accelerator === undefined)).toBe(true);
          }

          // Hidden profiles appear nowhere in the menu.
          const allLabels = new Set(
            items.flatMap((row) => [
              row.label,
              ...(Array.isArray(row.submenu) ? row.submenu.map((sub) => sub.label) : []),
            ]),
          );
          for (const profile of profiles) {
            if (!profile.showInMenu) {
              expect(allLabels.has(profile.name)).toBe(false);
            }
          }

          // All connected peers appear inline under Remote Instances (never a submenu).
          const remoteHeadingIndex = items.findIndex(
            (row) => row.label === "Remote Instances",
          );
          if (peers.length === 0) {
            expect(remoteHeadingIndex).toBe(-1);
          } else {
            const heading = items[remoteHeadingIndex]!;
            expect(heading.enabled).toBe(false);
            expect(heading.submenu).toBeUndefined();
            const moveWorkIndex = items.findIndex(
              (row) => row.label === "Move Work to Another Machine…",
            );
            const renderedPeerLabels = items
              .slice(remoteHeadingIndex + 1, moveWorkIndex)
              .map((row) => row.label);
            const expectedPeerLabels = [...peers]
              .sort(
                (left, right) =>
                  (left.shortLabel ?? left.label).localeCompare(
                    right.shortLabel ?? right.label,
                  )
                  || left.label.localeCompare(right.label)
                  || left.instanceId.localeCompare(right.instanceId),
              )
              .map((peer) => peer.shortLabel ?? peer.label);
            expect(renderedPeerLabels).toEqual(expectedPeerLabels);
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });
});
