import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import {
  FEDERATION_HEALTH_CHANGED_METHOD,
  FEDERATION_PROTOCOL_VERSION,
  type FederationCapability,
  type FederationInstanceId,
  type FederationPeerSummary,
  type FederationProtocolEnvelope,
  type FederationRemoteTarget,
} from "@pwragent/shared/contracts/federation";
import type {
  AgentNotificationItem,
  AgentNotificationsSnapshot,
  ManageAgentNotificationsRequest,
  ManageAgentNotificationsResponse,
} from "@pwragent/shared/contracts/scheduled-thread-actions";
import { FederationRouter } from "../federation/federation-router";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { desktopFederationState } from "../storage/desktop-federation-storage";
import { FederatedAgentNotifications } from "../scheduled-actions/federated-agent-notifications";

const GATEWAY_ID: FederationInstanceId = "gateway_owner";
const VIEWER_ID: FederationInstanceId = "client_viewer";
const RELAYED_PEER_IDS: readonly FederationInstanceId[] = [GATEWAY_ID, "peer_alpha", "peer_beta"];
const DIRECT_CLIENT_ID: FederationInstanceId = "direct_client";
const ALL_PEER_IDS: readonly FederationInstanceId[] = [...RELAYED_PEER_IDS, DIRECT_CLIENT_ID];
const CAPABILITIES: FederationCapability[] = ["agent_notifications", "remote_window", "thread_detail", "turn_control"];

type RuntimeInternals = {
  localInstanceId?: FederationInstanceId;
  gatewayInstanceId?: FederationInstanceId;
  router?: FederationRouter;
  store: () => {
    appendAudit: () => void;
    getPeer: (id: FederationInstanceId) => FederationPeerSummary | undefined;
    listPeers: () => FederationPeerSummary[];
  };
  remoteThreadSummaryCache?: { invalidate: (instanceId?: string) => void; reconcileMountedSubscriptions: () => void };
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
  applyPeerDirectory: (envelope: FederationProtocolEnvelope, sourcePeerId?: string) => boolean;
  disconnectAdvertisedPeers: (reason: string) => void;
};

function directoryEnvelope(entries: FederationPeerSummary[]): FederationProtocolEnvelope {
  return {
    id: `peers-${randomUUID()}`,
    kind: "notification",
    method: "federation.peerDirectoryPage",
    params: { generation: randomUUID(), index: 0, total: 1, entries },
    protocolVersion: FEDERATION_PROTOCOL_VERSION,
    sourceInstanceId: GATEWAY_ID,
    targetInstanceId: VIEWER_ID,
    createdAt: 1_000,
  };
}

function noticeItem(id: string, threadTitle: string): AgentNotificationItem {
  return {
    id,
    backend: "codex",
    threadId: `thread-${id}`,
    threadTitle,
    title: `Title ${id}`,
    body: `Body ${id}`,
    urgency: "normal",
    status: "started",
    scheduledFor: 1_000,
    deliveredAt: 2_000,
  };
}

function createHarness() {
  const runtime = new DesktopFederationRuntime();
  const internals = runtime as unknown as RuntimeInternals;
  const storedPeers = new Map<FederationInstanceId, FederationPeerSummary>();
  const ownerNotices = new Map<string, AgentNotificationItem[]>();
  const invalidated: Array<string | undefined> = [];
  const publishedEvents: AgentEvent[] = [];
  let statusCallbacks = 0;
  let labelCallbacks = 0;
  let noticeChanges = 0;

  internals.localInstanceId = VIEWER_ID;
  internals.gatewayInstanceId = GATEWAY_ID;
  internals.store = () => ({
    appendAudit: () => undefined,
    getPeer: (id) => storedPeers.get(id),
    listPeers: () => [...storedPeers.values()],
  });
  internals.remoteThreadSummaryCache = {
    invalidate: (instanceId) => invalidated.push(instanceId),
    reconcileMountedSubscriptions: () => undefined,
  };
  runtime.setAgentEventPublisher((event) => publishedEvents.push(event));

  const router = new FederationRouter({ localInstanceId: VIEWER_ID });
  internals.router = router;

  const readPeers = () => runtime.connectedPeerTargets()
    .filter((peer) => peer.capabilities.includes("agent_notifications"))
    .map((peer) => ({ target: peer.target, label: peer.shortLabel ?? peer.label }));

  // Mirrors shell/index.ts (`refreshPeerLabels`) caching connected peer labels.
  let cachedPeerLabels = new Map<string, string>();
  const refreshPeerLabels = () => {
    cachedPeerLabels = new Map(
      runtime.connectedPeerTargets().map((peer) => [peer.target.instanceId, peer.shortLabel ?? peer.label]),
    );
  };

  // Mirrors agent-notifications-ipc.ts wiring of FederatedAgentNotifications.
  const notices = new FederatedAgentNotifications({
    local: async () => ({ ok: true, snapshot: { unread: [], scheduled: [], earlier: [] } }),
    remote: async (target: FederationRemoteTarget, _request: ManageAgentNotificationsRequest): Promise<ManageAgentNotificationsResponse> => {
      const unread = [...(ownerNotices.get(target.instanceId) ?? [])];
      const snapshot: AgentNotificationsSnapshot = { unread, scheduled: [], earlier: [] };
      return { ok: true, snapshot };
    },
    peers: readPeers,
    watch: () => undefined,
    nativeNotificationsEnabled: () => false,
    notifyNative: () => undefined,
    clearNative: () => undefined,
    showThread: () => undefined,
    changed: () => { noticeChanges += 1; },
  });

  runtime.onPeerStatusChanged(() => {
    statusCallbacks += 1;
    refreshPeerLabels();
    notices.syncPeers();
  });
  runtime.onPeerLabelsChanged(() => {
    labelCallbacks += 1;
    refreshPeerLabels();
    notices.syncPeers();
  });

  return {
    runtime,
    internals,
    router,
    storedPeers,
    ownerNotices,
    notices,
    invalidated,
    publishedEvents,
    cachedPeerLabels: () => cachedPeerLabels,
    counts: () => ({ statusCallbacks, labelCallbacks, noticeChanges }),
    connectGateway: () => {
      router.registerConnection({
        peerId: GATEWAY_ID,
        capabilities: CAPABILITIES,
        sendEnvelope: () => undefined,
      });
      internals.recordClientConnection({
        gatewayInstanceId: GATEWAY_ID,
        gatewayUrl: "ws://127.0.0.1:47830",
        client: {
          sessionId: `session-${randomUUID()}`,
          capabilities: CAPABILITIES,
          sendEnvelope: () => undefined,
          close: () => undefined,
        },
        connectionMode: "enroll",
        connectedAt: 1_000,
      });
      internals.publishPeerStatus(GATEWAY_ID, "connected");
    },
  };
}

describe("Federation peer label synchronization", () => {
  it("relabels gateway notices and peer-label consumers when the first peer directory replaces the Gateway fallback", async () => {
    const readSpy = vi.spyOn(desktopFederationState, "read").mockImplementation((key) =>
      key === "gatewayInstanceId" ? GATEWAY_ID : "");
    try {
      const h = createHarness();
      h.connectGateway();
      // Initial connection falls back to "Gateway" before peerDirectory arrives.
      expect(h.cachedPeerLabels().get(GATEWAY_ID)).toBe("Gateway");

      // A notice arrives before the directory update, then the real gateway label arrives.
      h.ownerNotices.set(GATEWAY_ID, [noticeItem("n1", "Release notes draft")]);
      await h.notices.refresh(GATEWAY_ID);
      const before = await h.notices.snapshot(undefined);
      expect(before.ok && before.snapshot.unread[0]?.ownerLabel).toBe("Gateway");

      const statusBefore = h.counts().statusCallbacks;
      const invalidatedBefore = h.invalidated.length;
      const changesBefore = h.counts().noticeChanges;

      h.internals.applyPeerDirectory(directoryEnvelope([{
        id: GATEWAY_ID,
        label: "Fixture notice owner",
        role: "gateway",
        status: "connected",
        capabilities: CAPABILITIES,
        profileName: "default",
      }]), GATEWAY_ID);

      // Pure rename must update labels and retag notices without firing a status transition.
      expect(h.cachedPeerLabels().get(GATEWAY_ID)).toBe("Fixture notice owner");
      expect(h.counts().statusCallbacks).toBe(statusBefore);
      expect(h.invalidated.length).toBe(invalidatedBefore);
      expect(h.counts().noticeChanges).toBeGreaterThan(changesBefore);
      expect(h.publishedEvents.some((event) => event.notification.method === FEDERATION_HEALTH_CHANGED_METHOD)).toBe(true);

      const after = await h.notices.snapshot(undefined);
      expect(after.ok && after.snapshot.unread[0]?.ownerLabel).toBe("Fixture notice owner");

      // Future notices also carry the real label, not the fallback.
      h.ownerNotices.set(GATEWAY_ID, [
        noticeItem("n1", "Release notes draft"),
        noticeItem("n2", "Follow-up"),
      ]);
      await h.notices.refresh(GATEWAY_ID);
      const next = await h.notices.snapshot(undefined);
      expect(next.ok && next.snapshot.unread.map((item) => item.ownerLabel)).toEqual([
        "Fixture notice owner",
        "Fixture notice owner",
      ]);

      // Renaming multiple connected peers in one directory replacement notifies once.
      h.internals.applyPeerDirectory(directoryEnvelope([
        { id: GATEWAY_ID, label: "Fixture notice owner", role: "gateway", status: "connected", capabilities: CAPABILITIES, profileName: "default" },
        { id: "peer_alpha", label: "Alpha Old", role: "client", status: "connected", capabilities: CAPABILITIES, profileName: "default" },
        { id: "peer_beta", label: "Beta Old", role: "client", status: "connected", capabilities: CAPABILITIES, profileName: "default" },
      ]), GATEWAY_ID);
      const labelCallsBeforeBatch = h.counts().labelCallbacks;
      const healthBeforeBatch = h.publishedEvents.filter((event) => event.notification.method === FEDERATION_HEALTH_CHANGED_METHOD).length;
      h.internals.applyPeerDirectory(directoryEnvelope([
        { id: GATEWAY_ID, label: "Fixture notice owner", role: "gateway", status: "connected", capabilities: CAPABILITIES, profileName: "default" },
        { id: "peer_alpha", label: "Alpha New", role: "client", status: "connected", capabilities: CAPABILITIES, profileName: "default" },
        { id: "peer_beta", label: "Beta New", role: "client", status: "connected", capabilities: CAPABILITIES, profileName: "default" },
      ]), GATEWAY_ID);
      expect(h.counts().labelCallbacks).toBe(labelCallsBeforeBatch + 1);
      expect(h.publishedEvents.filter((event) => event.notification.method === FEDERATION_HEALTH_CHANGED_METHOD).length)
        .toBe(healthBeforeBatch + 1);
      expect(h.cachedPeerLabels().get("peer_alpha")).toBe("Alpha New");
      expect(h.cachedPeerLabels().get("peer_beta")).toBe("Beta New");
    } finally {
      readSpy.mockRestore();
    }
  });

  it("keeps subscribed peer labels and notice ownerLabels equal to connectedPeerTargets across arbitrary directory and reconnect sequences", async () => {
    const readSpy = vi.spyOn(desktopFederationState, "read").mockImplementation((key) =>
      key === "gatewayInstanceId" ? GATEWAY_ID : "");
    const labelArb = fc.constantFrom("Gateway", "Fixture notice owner", "Studio Mac", "Linux Box");
    const profileArb = fc.constantFrom(undefined, "default", "work");
    const peerEntryArb = (id: FederationInstanceId) => fc.record({
      id: fc.constant(id),
      label: labelArb,
      profileName: profileArb,
      status: id === GATEWAY_ID
        ? fc.constant("connected" as const)
        : fc.constantFrom("connected" as const, "disconnected" as const),
    });

    type Step =
      | { kind: "directory"; entries: Array<{ id: FederationInstanceId; label: string; profileName?: string; status: "connected" | "disconnected" }> }
      | { kind: "replay" }
      | { kind: "gatewayReconnect"; peerId: FederationInstanceId; label: string; profileName?: string }
      | { kind: "notice"; peerId: FederationInstanceId };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.tuple(
        peerEntryArb(RELAYED_PEER_IDS[0]!),
        fc.option(peerEntryArb(RELAYED_PEER_IDS[1]!), { nil: undefined }),
        fc.option(peerEntryArb(RELAYED_PEER_IDS[2]!), { nil: undefined }),
      )
        .map(([gw, a, b]) => ({
          kind: "directory" as const,
          entries: [gw, ...(a ? [a] : []), ...(b ? [b] : [])],
        })),
      fc.constant({ kind: "replay" as const }),
      fc.record({
        kind: fc.constant("gatewayReconnect" as const),
        peerId: fc.constant(DIRECT_CLIENT_ID),
        label: labelArb,
        profileName: profileArb,
      }),
      fc.record({
        kind: fc.constant("notice" as const),
        peerId: fc.constantFrom(...ALL_PEER_IDS),
      }),
    );

    try {
      await fc.assert(
        fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 12 }), async (steps) => {
          const h = createHarness();
          h.connectGateway();
          let lastDirectory: FederationPeerSummary[] | undefined;
          let canReplayUnchanged = false;
          let noticeSeq = 0;

          const assertOracle = async () => {
            const expected = new Map(
              h.runtime.connectedPeerTargets().map((peer) => [peer.target.instanceId, peer.shortLabel ?? peer.label]),
            );
            expect(h.cachedPeerLabels()).toEqual(expected);
            const snap = await h.notices.snapshot(undefined);
            expect(snap.ok).toBe(true);
            if (snap.ok) {
              for (const item of snap.snapshot.unread) {
                if (item.federationTarget) {
                  expect(item.ownerLabel).toBe(expected.get(item.federationTarget.instanceId));
                }
              }
            }
          };

          await assertOracle();

          for (const step of steps) {
            if (step.kind === "directory") {
              lastDirectory = step.entries.map((entry) => ({
                id: entry.id,
                label: entry.label,
                role: entry.id === GATEWAY_ID ? "gateway" : "client",
                status: entry.status,
                capabilities: CAPABILITIES,
                ...(entry.profileName ? { profileName: entry.profileName } : {}),
              }));
              h.internals.applyPeerDirectory(directoryEnvelope(lastDirectory), GATEWAY_ID);
              canReplayUnchanged = true;
            } else if (step.kind === "replay" && lastDirectory && canReplayUnchanged) {
              const beforeCounts = h.counts();
              const eventsBefore = h.publishedEvents.length;
              h.internals.applyPeerDirectory(directoryEnvelope(lastDirectory), GATEWAY_ID);
              // Replaying an identical directory must not fire status, label, or health notifications.
              expect(h.counts().statusCallbacks).toBe(beforeCounts.statusCallbacks);
              expect(h.counts().labelCallbacks).toBe(beforeCounts.labelCallbacks);
              expect(h.publishedEvents.length).toBe(eventsBefore);
            } else if (step.kind === "gatewayReconnect") {
              canReplayUnchanged = false;
              const prior = h.storedPeers.get(step.peerId);
              const wasConnected = h.router.getConnection(step.peerId) !== undefined;
              const updated: FederationPeerSummary = {
                id: step.peerId,
                label: step.label,
                role: "client",
                status: "connected",
                capabilities: CAPABILITIES,
                ...(step.profileName ? { profileName: step.profileName } : {}),
              };
              h.storedPeers.set(step.peerId, updated);
              h.router.registerConnection({
                peerId: step.peerId,
                capabilities: CAPABILITIES,
                sendEnvelope: () => undefined,
              });
              const statusBefore = h.counts().statusCallbacks;
              const invalidatedBefore = h.invalidated.length;
              h.internals.publishPeerStatus(step.peerId, "connected");
              if (wasConnected && prior) {
                expect(h.counts().statusCallbacks).toBe(statusBefore);
                expect(h.invalidated.length).toBe(invalidatedBefore);
              }
            } else if (step.kind === "notice") {
              const list = h.ownerNotices.get(step.peerId) ?? [];
              list.push(noticeItem(`n-${++noticeSeq}`, `Thread ${noticeSeq}`));
              h.ownerNotices.set(step.peerId, list);
              await h.notices.refresh(step.peerId);
            }
            await assertOracle();
          }
        }),
        { numRuns: 50 },
      );
    } finally {
      readSpy.mockRestore();
    }
  });
});
