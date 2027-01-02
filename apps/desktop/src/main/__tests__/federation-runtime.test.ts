import { markPlanSteps } from "@pwragent/shared/plan-step-stream";
import type { AppServerThreadPlanStep } from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import fc from "fast-check";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, CodexEnvironmentSetupProgressEvent } from "@pwragent/shared/contracts/agent";
import type { CelestialIconAssignment, SetCelestialIconResponse } from "@pwragent/shared/contracts/celestial";
import type {
  FederationCapability,
  FederationEventClass,
  FederationEventSubscription,
  FederationInstanceId,
  FederationPeerSummary,
  FederationProtocolEnvelope,
  FederationThreadSelection,
} from "@pwragent/shared/contracts/federation";
import type {
  GetNavigationSnapshotTransportRequest,
  NavigationSnapshot,
  NavigationSnapshotTransportResponse,
} from "@pwragent/shared/contracts/navigation";
import type { StarMapArrangementEntry } from "@pwragent/shared/contracts/star-map";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadPricingSummary } from "@pwragent/shared/token-usage-pricing";
import { FEDERATION_PROTOCOL_VERSION, buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { changesOperatorQueueMounts } from "../operator-requests/operator-request-mount-change";
import { MAX_CELESTIAL_ASSIGNMENTS } from "@pwragent/shared/contracts/celestial";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  FEDERATION_BACKEND_METHODS,
  FEDERATION_BACKEND_EVENT_METHOD,
  FEDERATION_ENVIRONMENT_SETUP_PROGRESS_METHOD,
} from "../federation/federation-backend-bridge";
import {
  DEFAULT_CAPABILITIES,
  DesktopFederationRuntime,
  disposeDesktopFederationRuntime,
  initializeDesktopFederationRuntime,
  navigationWireResponseThreadCount,
} from "../federation/federation-runtime";
import { initializeDesktopBackendRegistry } from "../app-server/backend-registry";
import { DesktopMessagingBackendBridge } from "../messaging/desktop-backend-bridge";
import * as desktopSettingsSingleton from "../settings/desktop-settings-singleton";
import {
  resetDesktopOverlayStoreForTests,
  setDesktopOverlayStoreForTests,
} from "../storage/desktop-overlay-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { FederationStore } from "../storage/federation-store";
import {
  measureSqliteWrites,
  resetSqliteWriteMetrics,
  SQLITE_WRITE_METRICS_ENV,
} from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { deliverRendererAgentEvent, forgetRendererAgentEvents } from "../shell/renderer-agent-event-delivery";
import {
  FEDERATION_PEER_UNAVAILABLE_ERROR_CODE,
  FederationPeerUnavailableError,
} from "../federation/federation-peer-unavailable-error";
import { FederationRouter } from "../federation/federation-router";
import { Pwf3OtlpExporter } from "../federation/pwf3-otlp-exporter";
import { Pwf3ObservabilityHub } from "../federation/pwf3-observability";
import type { FederationGatewayConnection } from "../federation/federation-transport";
import { replacementPages } from "../federation/federation-replacement-pages";
import { FEDERATION_EVENT_STREAM_METHOD } from "../federation/federation-event-stream";
import { RemoteTurnWatches, remoteTurnHint } from "../app-server/thread-dependency-remote-turns";
import { appendPeerDependents, collectPeerActiveDependencies } from "../app-server/thread-dependencies-federation";
import * as containment from "../member-containment";
import * as appState from "../state/app-state";
import * as navigationQuerySource from "../app-server/navigation-query-source";
import * as directoryRegistration from "../app-server/directory-registration-service";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";

// The owner root is the one construction that opts into real
// machine ACP discovery, so a test that reaches the singleton inherits it — the
// config read, the GitHub release fetch, the managed-Grok install under the
// PwrAgent root, and the 5-16s probe. Nothing here needs an installed agent, so
// keep that one call inert and leave the rest of the module real.
vi.mock("../acp/acp-instance-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/acp-instance-discovery")>()),
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));

type RuntimeHarness = {
  localEventStream: { flush: () => void; push(event: AgentEvent): void };
  removeEventSubscriptionsForPeer: (peerId: string) => void;
  router?: FederationRouter;
  receiveEnvelope: (
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ) => Promise<void>;
  applyPeerDirectory: (envelope: FederationProtocolEnvelope, sourcePeerId?: string) => boolean;
  applyEventSubscription: (
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ) => boolean;
  forwardLocalBackendEvent: (event: AgentEvent) => void;
  relaySubscribedBackendEvent: (envelope: FederationProtocolEnvelope, sourcePeerId: string, eventClass: FederationEventClass) => boolean;
  hydrateLiveThreadMessageOrigin: (event: AgentEvent) => AgentEvent;
  broadcastStarMapArrangement: (
    entries: StarMapArrangementEntry[],
  ) => void;
  gatewayInstanceId?: FederationInstanceId;
  localInstanceId?: FederationInstanceId;
  publishRemoteBackendEvent: (
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ) => boolean;
  publishPeerStatus: (
    instanceId: FederationInstanceId,
    status: "connected" | "disconnected",
    unavailableReason?: string,
  ) => void;
  hasNavigationSubscription: (instanceId: FederationInstanceId) => boolean;
  onRemoteBackendEvent: (listener: (event: AgentEvent) => void) => () => void;
  remoteThreadSummaryCache?: {
    reconcileMountedSubscriptions?: () => boolean;
    invalidate: (instanceId?: string) => void;
  };
  publishRemoteEnvironmentSetupProgress: (
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ) => boolean;
  rpcByPeer: Map<FederationInstanceId, FederationRpcEndpoint>;
  publishRemotePtyStreamEvent: (
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ) => boolean;
  sendPtyNotification: (
    peerId: FederationInstanceId,
    method: string,
    params: unknown,
  ) => boolean;
  onRemotePtyEvent: (
    listener: (event: {
      kind: string;
      peerId: FederationInstanceId;
      params: unknown;
    }) => void,
  ) => () => void;
  remotePeerDirectory: Map<FederationInstanceId, unknown>;
  ptyService?: {
    notifyPeerConnected: (peerId: FederationInstanceId) => void;
    notifyPeerDisconnected: (peerId: FederationInstanceId) => void;
  };
  onPeerStatusChanged: DesktopFederationRuntime["onPeerStatusChanged"];
  onPeerLabelsChanged: DesktopFederationRuntime["onPeerLabelsChanged"];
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
  disconnectAdvertisedPeers: (reason: string) => void;
  registerGatewayConnection: (connection: FederationGatewayConnection) => void;
  unregisterPeer: (peerId: FederationInstanceId) => void;
  replayRelayedEventSubscriptions: (
    sourceInstanceId?: FederationInstanceId,
  ) => void;
  remoteBackend: (target?: {
    scope: "remote";
    instanceId: FederationInstanceId;
  }) => {
    getNavigationSnapshot: () => Promise<NavigationSnapshot>;
    getNavigationSnapshotTransport?: (
      request: GetNavigationSnapshotTransportRequest,
    ) => Promise<NavigationSnapshot | NavigationSnapshotTransportResponse>;
    resolveThread: (request: { backend: "codex"; threadId: string }) => Promise<{
      thread?: { source: "codex"; id: string; linkedDirectories: [] };
    }>;
  };
  remoteNavigationSnapshot: (
    target: { scope: "remote"; instanceId: FederationInstanceId },
    request: { backend?: "all" | "codex"; filter?: string },
    selectionOverride?: FederationThreadSelection,
  ) => Promise<NavigationSnapshot>;
  remoteThreadSummaries: () => {
    searchForJump: (request: { query: string }) => Promise<{ results: unknown[] }>;
    dispose: () => void;
  };
  sendEnvelopeToTarget: (
    targetInstanceId: FederationInstanceId,
    envelope: FederationProtocolEnvelope,
  ) => void;
  setAgentEventPublisher: (publisher: (event: AgentEvent) => void) => void;
  setEventSubscriptions: (
    consumerId: string,
    subscriptions: readonly FederationEventSubscription[],
  ) => FederationEventSubscription[];
  setRendererEventSubscriptions: (
    webContentsId: number,
    consumerId: "remote-window" | "star-map" | "thread-view" | "action-inbox",
    subscriptions: readonly FederationEventSubscription[],
  ) => FederationEventSubscription[];
  setRemoteWindowEventSubscription: (
    webContentsId: number,
    sourceInstanceId: FederationInstanceId,
    capabilities: readonly FederationCapability[],
  ) => FederationEventSubscription[];
  clearRendererEventSubscriptions: (
    webContentsId: number,
    consumerId?: "remote-window" | "star-map" | "thread-view" | "action-inbox",
  ) => void;
  rendererWantsRemoteEvent: (
    webContentsId: number,
    sourceInstanceId: FederationInstanceId,
    eventClass: FederationEventClass,
    event?: AgentEvent,
  ) => boolean;
  setEnvironmentSetupProgressPublisher: (
    publisher: (event: CodexEnvironmentSetupProgressEvent) => void,
  ) => void;
  store: () => {
    appendAudit?: (entry: {
      peerId?: FederationInstanceId;
      sessionId?: string;
      kind: string;
      createdAt: number;
      detail?: string;
    }) => void;
    getPeer: (peerId: FederationInstanceId) => {
      id?: FederationInstanceId;
      label: string;
      role?: "client";
      status: "connected";
      capabilities?: FederationCapability[];
      canRevoke?: boolean;
    } | undefined;
    listPeers: (options?: { includeRevoked?: boolean }) => Array<{
      id: FederationInstanceId;
      status?: string;
    }>;
    revokePeer?: (peerId: FederationInstanceId, revokedAt: number) => void;
  };
  unregisterGatewayConnection: (connection: FederationGatewayConnection) => void;
  celestialAssignments?: Map<FederationInstanceId, CelestialIconAssignment>;
  celestialIconAssignments: () => CelestialIconAssignment[];
  celestialIconFor: (
    instanceId: FederationInstanceId,
  ) => CelestialIconAssignment["icon"] | undefined;
  reconcileCelestialAssignments: () => void;
  applyCelestialIcons: (
    envelope: FederationProtocolEnvelope,
    sourcePeerId: FederationInstanceId,
  ) => boolean;
  setCelestialIcon: (request: {
    instanceId: string;
    icon: string | null;
  }) => Promise<SetCelestialIconResponse>;
  revokePeer: (peerId: FederationInstanceId) => Promise<unknown>;
  visiblePeers: () => Array<{
    id: FederationInstanceId;
    label?: string;
    role?: "gateway" | "client" | "dual";
    permissionRole?: FederationPeerSummary["permissionRole"];
    status: string;
    capabilities?: FederationCapability[];
  }>;
  connectedPeerTargets: () => Array<{
    target: { scope: "remote"; instanceId: FederationInstanceId };
    label: string;
    capabilities: FederationCapability[];
  }>;
};

function createConnection(params: {
  peerId: FederationInstanceId;
  capabilities?: FederationCapability[];
  sendEnvelope?: (envelope: FederationProtocolEnvelope) => void;
}): FederationGatewayConnection {
  return {
    peerId: params.peerId,
    sessionId: `session:${params.peerId}`,
    capabilities: params.capabilities ?? ["gateway_relay"],
    sendEnvelope: params.sendEnvelope ?? (() => undefined),
    close: () => undefined,
  };
}

function applyEventSubscription(params: {
  runtime: RuntimeHarness;
  sourceInstanceId: FederationInstanceId;
  subscriberInstanceId: FederationInstanceId;
  sourcePeerId?: FederationInstanceId;
  eventClasses: FederationEventClass[];
  threadSelection?: FederationEventSubscription["threadSelection"];
  eventClassSelections?: FederationEventSubscription["eventClassSelections"];
  hopCount?: number;
}): void {
  expect(params.runtime.applyEventSubscription({
    id: `subscription:${params.subscriberInstanceId}`,
    kind: "notification",
    method: "federation.eventSubscription",
    params: {
      eventClasses: params.eventClasses,
      ...(params.threadSelection
        ? { threadSelection: params.threadSelection }
        : {}),
      ...(params.eventClassSelections ? { eventClassSelections: params.eventClassSelections } : {}),
    },
    protocolVersion: FEDERATION_PROTOCOL_VERSION,
    sourceInstanceId: params.subscriberInstanceId,
    targetInstanceId: params.sourceInstanceId,
    ...(params.hopCount === undefined ? {} : { hopCount: params.hopCount }),
    createdAt: 1_000,
  }, params.sourcePeerId ?? params.subscriberInstanceId)).toBe(true);
}

describe("DesktopFederationRuntime", () => {
  it("separates the inbound link, authenticated viewer and destination on request metrics and sampled traces", async () => {
    const payloads: string[] = [];
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      fetchImpl: async (_, init) => {
        payloads.push(init?.body ?? "");
        return { ok: true, status: 200 };
      },
    });
    const hub = new Pwf3ObservabilityHub({ otlpExporter: exporter });
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    Object.assign(runtime, { pwf3Observability: hub });
    const router = runtime.router = new FederationRouter({ localInstanceId: "local", trustedRelayPeerId: "private-hop" });
    for (const peerId of ["private-hop", "private-owner"]) router.registerConnection(createConnection({ peerId }));
    router.registerHandler("operatorRequests.list", () => {
      exporter.recordOperation("owner.navigation", 1, "ok");
      return { batch: "split" };
    });
    router.registerHandler("backend.getNavigationQueryPage", () => ({
      ownerPagePatch: { token: "private-token", base: "private-base", metadataUnchanged: true },
    }));
    const request = { kind: "request", protocolVersion: 1, id: "private-id", createdAt: Date.now(),
      method: "operatorRequests.list", sourceInstanceId: "private-origin", hopCount: 1,
      params: { batchThreads: [{ threadId: "private-thread" }] } } as const;
    const sample = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      await runtime.receiveEnvelope(request, "private-hop");
      await runtime.receiveEnvelope({ ...request, targetInstanceId: "private-owner" }, "private-hop");
      await runtime.receiveEnvelope({ ...request, method: "private-method" }, "private-hop");
      // An unauthenticated claimed origin is dropped before reaching the router.
      await runtime.receiveEnvelope({ ...request, hopCount: 0 }, "private-hop");
      for (const [kind, trigger] of [["directory", "thread/name/updated"], ["private-kind", "private-trigger"]]) {
        await runtime.receiveEnvelope({ ...request, method: "backend.getNavigationQueryPage",
          params: { query: { kind, directoryKey: "private-directory" }, diagnostic: { trigger } } }, "private-hop");
      }
      expect(await exporter.flush()).toBe(true);
    } finally {
      sample.mockRestore();
    }
    expect(payloads.join("")).not.toContain("private-");
    const [metrics, traces] = payloads.map(body => JSON.parse(body));
    const points = metrics.resourceMetrics[0].scopeMetrics[0].metrics
      .find((metric: { name: string }) => metric.name === "pwragent.federation.requests")?.sum.dataPoints;
    const fields = (item: { attributes: { key: string; value: { stringValue: string } }[] }) =>
      Object.fromEntries(item.attributes.map(({ key, value }) => [key, value.stringValue]));
    expect(points).toHaveLength(4);
    expect(points.map((point: { asInt: number }) => point.asInt)).toEqual([1, 1, 1, 2]);
    expect(JSON.stringify(metrics)).not.toMatch(/navigation\.(query|trigger|reply|metadata)/);
    const [local, relay, rejected] = points.map(fields);
    expect(local).toMatchObject({ peer: expect.stringMatching(/^peer-/), origin: expect.stringMatching(/^peer-/),
      owner: "local", method: "operatorRequests.list", route: "handled", mode: "split" });
    expect(relay).toMatchObject({ peer: local.peer, origin: local.origin, route: "relayed", mode: "batch" });
    expect(new Set([relay.peer, relay.origin, relay.owner]).size).toBe(3);
    expect(rejected).toMatchObject({ origin: "unknown", owner: "unknown", route: "rejected", method: "other" });
    const spans = traces.resourceSpans[0].scopeSpans[0].spans;
    expect(fields(spans[0])).toMatchObject(local);
    expect(spans[1]).toMatchObject({ name: "owner.navigation", parentSpanId: spans[0].spanId });
    expect(fields(spans.at(-2))).toMatchObject({ "navigation.query": "directory", "navigation.trigger": "thread/name/updated",
      "navigation.reply": "delta", "navigation.metadata": "reused", "navigation.range": "0" });
    expect(fields(spans.at(-1))).toMatchObject({ "navigation.query": "other", "navigation.trigger": "other" });
  });

  it("admits streaming work only while a subscriber selects the emitting thread", () => {
    const owner = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    owner.localInstanceId = "owner";
    owner.router = new FederationRouter({ localInstanceId: "owner" });
    const subscribe = (peer: string, classes: FederationEventClass[], id?: string) => {
      owner.router!.registerConnection(createConnection({ peerId: peer,
        capabilities: ["event_subscriptions", "thread_navigation", "thread_detail"] }));
      applyEventSubscription({ runtime: owner, sourceInstanceId: "owner", subscriberInstanceId: peer, eventClasses: classes,
        threadSelection: id ? { kind: "threads", threads: [{ backend: "codex", threadId: id }] } : { kind: "all" } });
    };
    const emit = (id: string) => owner.forwardLocalBackendEvent({ backend: "codex", notification: {
      method: "item/agentMessage/delta", params: { threadId: id, itemId: "item", delta: "x" },
    } });
    subscribe("nav", ["navigation"]);
    const push = vi.spyOn(owner.localEventStream, "push");
    try {
      for (let n = 0; n < 1024; n++) emit("quiet");
      expect(push).not.toHaveBeenCalled();
      subscribe("detail", ["transcript"], "A");
      subscribe("second", ["transcript"], "B");
      emit("A"); emit("B"); emit("quiet");
      expect(push).toHaveBeenCalledTimes(2);
      subscribe("detail", ["navigation"]);
      owner.removeEventSubscriptionsForPeer("second");
      emit("A"); emit("B");
      expect(push).toHaveBeenCalledTimes(2);
      subscribe("all", ["transcript"]);
      emit("quiet");
      expect(push).toHaveBeenCalledTimes(3);
    } finally {
      owner.localEventStream.flush();
    }
  });

  it("batches IPC and Federation output without SQLite writes and drains the old subscription before its replacement", async () => {
    const owner = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    owner.localInstanceId = "owner";
    owner.router = new FederationRouter({ localInstanceId: "owner" });
    const frames: FederationProtocolEnvelope[] = [];
    owner.router.registerConnection(createConnection({ peerId: "viewer", capabilities: ["event_subscriptions", "thread_detail"],
      sendEnvelope: (frame) => frames.push(frame) }));
    function subscribe(fileChangeDeltaParts?: true) {
      owner.applyEventSubscription({ id: "subscribe", kind: "notification", method: "federation.eventSubscription",
        sourceInstanceId: "viewer", targetInstanceId: "owner", protocolVersion: 1, createdAt: 1,
        params: { eventClasses: ["transcript"], eventStream: { protocol: 1, subscriptionId: "s", fileChangeDeltaParts } },
      }, "viewer");
    }
    const send = vi.fn();
    const contents = { send, isDestroyed: () => false } as unknown as Electron.WebContents;
    const base = { threadId: "thread", turnId: "turn", itemId: "item" };
    const file = (delta: string): AgentEvent => ({ backend: "codex",
      notification: { method: "item/fileChange/outputDelta", params: { ...base, delta } } });
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { dbPath, tempDir } = createTempStateDb("streaming-delta-");
    const db = StateDb.open(dbPath);
    const dbPort = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
    try {
      subscribe();
      frames.length = 0;
      const { writes } = await measureSqliteWrites(() => {
        for (let i = 0; i < 1024; i++) {
          const event: AgentEvent = { backend: "codex",
            notification: { method: "item/commandExecution/outputDelta", params: { ...base, delta: "x" } } };
          owner.forwardLocalBackendEvent(event);
          deliverRendererAgentEvent(contents, event, true);
        }
        const barrier: AgentEvent = { backend: "codex", notification: { method: "item/completed", params: {
          threadId: base.threadId, turnId: base.turnId, item: { id: base.itemId, type: "commandExecution" },
        } } };
        owner.forwardLocalBackendEvent(barrier);
        deliverRendererAgentEvent(contents, barrier, true);
      });
      expectSqliteWriteBudget({ scenario: "host-streaming-delta-burst", note: "1024 command chunks and completion across IPC and Federation", writes });
      expect(writes).toMatchObject({ commits: 0, walCommits: 0, walBytes: 0, walSampleErrors: 0 });
      expect(send).toHaveBeenCalledTimes(2);
      expect(frames).toHaveLength(2);
      expect(frames[0]).toMatchObject({ params: { stream: { sequence: 1 }, notification: { params: { delta: "x".repeat(1024) } } } });
      frames.length = 0;

      // The old viewer parses files per notification, even without newlines.
      owner.forwardLocalBackendEvent(file("A one"));
      owner.forwardLocalBackendEvent(file("D two"));
      subscribe(true);
      expect(frames.map((frame) => frame.kind === "notification" && frame.method)).toEqual([FEDERATION_BACKEND_EVENT_METHOD, FEDERATION_BACKEND_EVENT_METHOD, FEDERATION_EVENT_STREAM_METHOD]);
      expect(frames[0]).toMatchObject({ params: { notification: file("A one").notification, stream: { sequence: 3 } } });
      expect(frames[1]).toMatchObject({ params: { notification: file("D two").notification, stream: { sequence: 4 } } });
      frames.length = 0;
      owner.forwardLocalBackendEvent(file("A one"));
      owner.forwardLocalBackendEvent(file("D two"));
      // Removing a peer drains its last frame before its route is retired.
      owner.removeEventSubscriptionsForPeer("viewer");
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({ params: { stream: { sequence: 1 },
        notification: { params: { delta: "A oneD two", deltaLengths: [5, 5] } } } });
      owner.forwardLocalBackendEvent(file("after disconnect"));
      owner.localEventStream.flush();
      expect(frames).toHaveLength(1);
    } finally {
      forgetRendererAgentEvents(contents);
      dbPort.mockRestore();
      db.close();
      removeTempStateDbDir(tempDir);
      vi.unstubAllEnvs();
    }
  });

  it.each(["base", "v1.5.2"])("delivers the quota refresh and the next transcript delta through a %s gateway on one stream", (version) => {
    const runtime = (id: string) => {
      const instance = new DesktopFederationRuntime() as unknown as RuntimeHarness;
      instance.localInstanceId = id;
      instance.router = new FederationRouter({ localInstanceId: id });
      return instance;
    };
    const viewer = runtime("viewer_one");
    const gateway = runtime("gateway_one");
    const owner = runtime("owner_one");
    viewer.gatewayInstanceId = "gateway_one";
    owner.gatewayInstanceId = "gateway_one";
    const capabilities: FederationCapability[] = ["gateway_relay", "event_subscriptions", "thread_navigation", "thread_detail"];
    viewer.router!.registerConnection(createConnection({ peerId: "gateway_one", capabilities,
      sendEnvelope: envelope => gateway.applyEventSubscription(envelope, "viewer_one") }));
    gateway.router!.registerConnection(createConnection({ peerId: "owner_one", capabilities,
      sendEnvelope: envelope => owner.applyEventSubscription(envelope, "gateway_one") }));
    owner.router!.registerConnection(createConnection({ peerId: "gateway_one", capabilities, sendEnvelope: envelope => {
      if (envelope.kind === "notification" && envelope.method === FEDERATION_BACKEND_EVENT_METHOD) {
        // Freeze the old gateways' classification for this trace. Both treated provider status
        // as transcript. Only the base gateway knew the ACP capability notification.
        const method = (envelope.params as AgentEvent).notification.method;
        const navigation = method === "navigation/invalidated"
          || (version === "base" && method === "backend/acpRuntimeCapabilities/updated");
        gateway.relaySubscribedBackendEvent(envelope, "owner_one", navigation ? "navigation" : "transcript");
      } else {
        gateway.publishRemoteBackendEvent(envelope, "owner_one");
      }
    } }));
    gateway.router!.registerConnection(createConnection({ peerId: "viewer_one", capabilities,
      sendEnvelope: envelope => viewer.publishRemoteBackendEvent(envelope, "gateway_one") }));

    const backend = "acp:antigravity";
    const threadId = "selected";
    const received: AgentEvent[] = [];
    viewer.setAgentEventPublisher(event => received.push(event));
    viewer.setRendererEventSubscriptions(7, "thread-view", [{ sourceInstanceId: "owner_one",
      eventClasses: ["navigation", "transcript"], threadSelection: { kind: "threads", threads: [{ backend, threadId }] } }]);
    const invalidate = vi.fn();
    viewer.remoteThreadSummaryCache = { invalidate };
    owner.forwardLocalBackendEvent({ backend, notification: { method: "backend/providerStatus/updated", params: { backend } } });
    // Other providers retain their original classification and consume no sequence on this subscription.
    owner.forwardLocalBackendEvent({ backend: "codex", notification: { method: "backend/providerStatus/updated", params: { backend: "codex" } } });
    const delta: AgentEvent = { backend, notification: { method: "item/agentMessage/delta",
      params: { threadId, turnId: "turn", itemId: "item", delta: "next" } } };
    owner.forwardLocalBackendEvent(delta);
    owner.localEventStream.flush();
    expect(received.at(-1)?.notification).toEqual(delta.notification);
    expect(invalidate).not.toHaveBeenCalled();
    expect(received.map(event => event.notification.method)).toEqual([
      "federation/eventStream/changed", "backend/acpRuntimeCapabilities/updated", "item/agentMessage/delta",
    ]);
  });

  it.each([true, false])("delivers owner identity and review correlation to the viewer (sequenced=%s)", (sequenced) => {
    const viewer = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const owner = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    viewer.localInstanceId = "viewer_one";
    owner.localInstanceId = "owner_one";
    viewer.router = new FederationRouter({ localInstanceId: "viewer_one" });
    owner.router = new FederationRouter({ localInstanceId: "owner_one" });
    const capabilities: FederationCapability[] = ["event_subscriptions", "thread_navigation", "thread_detail"];
    const published = vi.fn();
    const invalidated = vi.fn();
    viewer.setAgentEventPublisher(published);
    viewer.remoteThreadSummaryCache = { invalidate: invalidated };
    viewer.router.registerConnection(createConnection({ peerId: "owner_one", capabilities,
      sendEnvelope: (envelope) => {
        owner.applyEventSubscription(!sequenced && envelope.kind === "notification" ? {
          ...envelope, params: { ...(envelope.params as FederationEventSubscription), eventStream: undefined },
        } : envelope, "viewer_one");
      } }));
    const forwarded = vi.fn((envelope: FederationProtocolEnvelope) => {
      viewer.publishRemoteBackendEvent(envelope, "owner_one");
    });
    owner.router.registerConnection(createConnection({ peerId: "viewer_one", capabilities,
      sendEnvelope: forwarded }));
    viewer.setRendererEventSubscriptions(7, "thread-view", [{ sourceInstanceId: "owner_one",
      eventClasses: ["navigation", "transcript"], threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "same" }] } }]);
    published.mockClear(); invalidated.mockClear();
    owner.forwardLocalBackendEvent({ backend: "codex", notification: { method: "thread/status/changed",
      params: { threadId: "same", status: { type: "active" } } } });
    expect(published.mock.calls.map(([event]) => event.notification)).toEqual([
      { method: "navigation/invalidated", params: { sourceMethod: "thread/status/changed", threadId: "same" } },
      { method: "thread/status/changed", params: { threadId: "same", status: { type: "active" } } },
    ]);
    expect(published.mock.calls.every(([event]) => event.backend === "codex"
      && event.federationTarget?.instanceId === "owner_one")).toBe(true);
    expect(invalidated).toHaveBeenCalledTimes(2);

    fc.assert(fc.property(fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 2 }), ([reviewId, interruptId]) => {
      const terminal: AgentEvent = {
        backend: "codex",
        relatedReviewTurnId: interruptId,
        notification: { method: "turn/completed", params: {
          threadId: "same", turnId: reviewId, turn: { id: reviewId, status: "completed", output: [] },
        } },
      };
      published.mockClear();
      forwarded.mockClear();
      owner.forwardLocalBackendEvent(terminal);
      const envelope = forwarded.mock.lastCall?.[0];
      const wireEvent = envelope?.kind === "notification" ? envelope.params as { stream?: unknown } : undefined;
      expect(Boolean(wireEvent?.stream)).toBe(sequenced);
      const received = published.mock.calls.map(([event]) => event)
        .find((event) => event.notification.method === "turn/completed");
      expect(received).toEqual({ ...terminal, federationTarget: { scope: "remote", instanceId: "owner_one" } });
    }));
  });

  it("names local, disconnected and unknown navigation owners without exposing IDs", () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness;
    harness.localInstanceId = "pwr_local";
    const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(false);
    harness.remotePeerDirectory.set("pwr_remote", { id: "pwr_remote", label: "Fixture Laptop", status: "disconnected" });
    try {
      expect(runtime.navigationActionOwnerLabel()).toBe("this machine");
      expect(runtime.navigationActionOwnerLabel({ scope: "remote", instanceId: "pwr_remote" }))
        .toBe("Fixture Laptop");
      expect(runtime.navigationActionOwnerLabel({ scope: "remote", instanceId: "pwr_missing" })).toBe("Unknown peer");
    } finally {
      initialized.mockRestore();
    }
  });

  it("advertises owner permission separately from support and enforces the disabled default", async () => {
    const config: { allowPortForwarding?: boolean } = {};
    const settings = vi.spyOn(desktopSettingsSingleton, "getDesktopSettingsService").mockReturnValue({
      readFederationConfig: () => config,
    } as unknown as ReturnType<typeof desktopSettingsSingleton.getDesktopSettingsService>);
    const runtime = new DesktopFederationRuntime();
    (runtime as unknown as RuntimeHarness).localInstanceId = "service-owner";
    try {
      expect(DEFAULT_CAPABILITIES).toContain("service_forward_v1");
      expect(DEFAULT_CAPABILITIES).toContain("service_forward_v2");
      expect(runtime.receiverPermissions().portForwarding).toBe(false);
      const services = runtime.threadServices();
      const thread = { backend: "codex" as const, threadId: "service-thread" };
      await expect(services.lease("viewer", thread, "service")).rejects.toThrow("Allow port forwarding");
      config.allowPortForwarding = true;
      expect(runtime.receiverPermissions().portForwarding).toBe(true);
      await expect(services.lease("viewer", thread, "service")).rejects.toThrow("no longer advertised");
      config.allowPortForwarding = false;
      await expect(services.lease("viewer", thread, "service")).rejects.toThrow("Allow port forwarding");
    } finally {
      await runtime.stop();
      settings.mockRestore();
    }
  });

  it("tells the owner whether forwarding is allowed and which peers are forwarding each port", async () => {
    const runtime = new DesktopFederationRuntime();
    (runtime as unknown as RuntimeHarness).localInstanceId = "service-owner";
    const advertised = {
      backend: "codex" as const, threadId: "service-thread", serviceId: "service", ownerInstanceId: "service-owner",
      ownerSessionId: "session", address: "127.0.0.1" as const, port: 3000, name: "Preview", description: "",
      protocol: "http" as const, createdAt: 1, expiresAt: 2,
    };
    vi.spyOn(runtime, "threadServices").mockReturnValue({
      list: async () => [advertised],
      leaseHolders: () => ["peer-laptop", "peer-unlisted"],
    } as never);
    vi.spyOn(runtime as unknown as { visiblePeers: () => unknown[] }, "visiblePeers")
      .mockReturnValue([{ id: "peer-laptop", label: "Fixture Laptop", shortLabel: "Laptop" }]);
    vi.spyOn(runtime, "receiverPermissions").mockReturnValue({
      remoteShells: false, portForwarding: true, filePush: false, filePull: false, filePullOutsideThreadDirectories: false,
    });
    const watch = { action: "watch" as const, viewId: "owner-view", backend: "codex" as const, threadId: "service-thread" };
    try {
      await expect(runtime.threadServiceAction(1, watch)).resolves.toEqual({
        services: [advertised],
        forwards: [],
        forwarding: "allowed",
        inbound: [{ serviceId: "service", peerLabels: ["Laptop", "Federation peer"] }],
      });
    } finally { await runtime.stop(); }
  });

  it("keeps repeated service watches intact and registers them again after stop", async () => {
    const runtime = new DesktopFederationRuntime();
    (runtime as unknown as RuntimeHarness).localInstanceId = "service-owner";
    vi.spyOn(runtime, "threadServices").mockReturnValue({ list: async () => [] } as never);
    const leave = vi.spyOn(runtime as unknown as { leaveServiceView: (windowId: number) => void }, "leaveServiceView");
    const watch = { action: "watch" as const, viewId: "mounted-view", backend: "codex" as const, threadId: "service-thread" };
    try {
      await runtime.threadServiceAction(1, watch);
      await runtime.threadServiceAction(1, watch);
      // Re-registering the same viewer must not tear down its active forwards.
      expect(leave).toHaveBeenCalledTimes(1);
      await runtime.stop();
      await expect(runtime.threadServiceAction(1, { ...watch, action: "list" })).rejects.toThrow("Service viewer closed");
      await expect(runtime.threadServiceAction(1, watch)).resolves.toEqual({ services: [], forwards: [] });
      expect(leave).toHaveBeenCalledTimes(2);
      await runtime.threadServiceAction(1, { ...watch, threadId: "different-thread" });
      expect(leave).toHaveBeenCalledTimes(3);
    } finally { await runtime.stop(); }
  });

  it("cancels an in-flight watch superseded by a newer view without disturbing the newer view", async () => {
    const runtime = new DesktopFederationRuntime();
    (runtime as unknown as RuntimeHarness).localInstanceId = "service-owner";
    const firstList = Promise.withResolvers<never[]>();
    const secondService = {
      backend: "codex" as const, threadId: "thread-2", serviceId: "svc-2", ownerInstanceId: "service-owner",
      ownerSessionId: "session", address: "127.0.0.1" as const, port: 3001, name: "Second", description: "",
      protocol: "http" as const, createdAt: 1, expiresAt: 2,
    };
    vi.spyOn(runtime, "threadServices").mockReturnValue({
      list: async (thread: { threadId: string }) => thread.threadId === "thread-1" ? await firstList.promise : [secondService],
      leaseHolders: () => [],
    } as never);
    vi.spyOn(runtime as unknown as { visiblePeers: () => unknown[] }, "visiblePeers").mockReturnValue([]);
    vi.spyOn(runtime, "receiverPermissions").mockReturnValue({
      remoteShells: false, portForwarding: true, filePush: false, filePull: false, filePullOutsideThreadDirectories: false,
    });
    const leave = vi.spyOn(runtime as unknown as { leaveServiceView: (windowId: number) => void }, "leaveServiceView");
    try {
      const watch1 = runtime.threadServiceAction(1, { action: "watch", viewId: "view-1", backend: "codex", threadId: "thread-1" });
      await runtime.threadServiceAction(1, { action: "leave", viewId: "view-1", backend: "codex", threadId: "thread-1" });
      const watch2 = await runtime.threadServiceAction(1, { action: "watch", viewId: "view-2", backend: "codex", threadId: "thread-2" });
      expect(watch2.services).toEqual([secondService]);
      const leaveCallsBeforeStale = leave.mock.calls.length;

      firstList.resolve([]);
      await expect(watch1).resolves.toEqual({ services: [], forwards: [], cancelled: true });
      expect(leave.mock.calls.length).toBe(leaveCallsBeforeStale);
      await expect(runtime.threadServiceAction(1, { action: "list", viewId: "view-2", backend: "codex", threadId: "thread-2" }))
        .resolves.toMatchObject({ services: [secondService] });
      await expect(runtime.threadServiceAction(1, { action: "list", viewId: "view-1", backend: "codex", threadId: "thread-1" }))
        .rejects.toThrow("Service viewer closed or changed thread.");
    } finally { await runtime.stop(); }
  });

  it("collates family pricing on the owner from its recursive membership and stored summaries", async () => {
    const threads = [
      { id: "parent", title: "Parent" },
      { id: "child", title: "Child", parentThreadId: "parent", threadStatus: "active" as const },
      { id: "grandchild", title: "Grandchild", parentThreadId: "child" },
      { id: "native", title: "Native worker", parentThreadId: "parent", codexNativeSubAgent: { parentThreadId: "parent" } },
      { id: "unrelated", title: "Unrelated" },
    ].map((thread) => ({ ...thread, source: "codex" as const, titleSource: "derived" as const,
      createdAt: 1, updatedAt: 1, linkedDirectories: [], inbox: { inInbox: false } }));
    const source = vi.spyOn(navigationQuerySource, "loadLocalNavigationQueryIndex")
      .mockResolvedValue({ directories: [], threads });
    const summaries: ThreadPricingSummary[] = ["parent", "child", "grandchild"].map((threadId, index) => ({
      backend: "codex", threadId, provider: "openai", currency: "USD", totalCostMicros: (index + 1) * 1_000_000,
      usageLineCount: 1, pricedUsageLineCount: 1, unpricedUsageLineCount: 0, updatedAt: 1,
      inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0,
    }));
    const readSummaries = vi.fn(async (_threads: Array<{ backend: string; threadId: string }>) => summaries);
    const repairTokenMiserFamilyCharges = vi.fn(async () => undefined);
    const registry = vi.spyOn(await import("../app-server/backend-registry"), "getDesktopBackendRegistry")
      .mockReturnValue({ repairTokenMiserFamilyCharges } as never);
    setDesktopOverlayStoreForTests({ readThreadPricingSummaries: readSummaries } as never);
    try {
      // An inbound routing field must not turn an owner read into another peer read.
      const family = await new DesktopFederationRuntime().localBackend().readThreadFamilyPricing({
        backend: "codex", threadId: "parent", federationTarget: { scope: "remote", instanceId: "another-peer" },
      });
      expect(source).toHaveBeenCalledExactlyOnceWith({ callerReason: "thread-family-pricing" });
      expect(readSummaries).toHaveBeenCalledOnce();
      expect(readSummaries.mock.calls[0]![0].map(({ backend, threadId }) => `${backend}:${threadId}`).sort())
        .toEqual(["codex:child", "codex:grandchild", "codex:parent"]);
      expect(repairTokenMiserFamilyCharges).toHaveBeenCalledExactlyOnceWith(readSummaries.mock.calls[0]![0]);
      expect(repairTokenMiserFamilyCharges).toHaveBeenCalledBefore(readSummaries);
      expect(family.members.map(({ threadId, self, active, totalCostMicros }) => ({ threadId, self, active, totalCostMicros })))
        .toEqual([
          { threadId: "parent", self: true, active: false, totalCostMicros: 1_000_000 },
          { threadId: "grandchild", self: false, active: false, totalCostMicros: 3_000_000 },
          { threadId: "child", self: false, active: true, totalCostMicros: 2_000_000 },
        ]);
      expect(family.readAt).toEqual(expect.any(Number));
    } finally {
      source.mockRestore();
      registry.mockRestore();
      resetDesktopOverlayStoreForTests();
    }
  });

  it("archives directory members through archiveThread when removing a directory over federation", async () => {
    const stateDb = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(stateDb);
    setDesktopOverlayStoreForTests(overlayStore);
    const directoryKey = "directory:/eval/remote-project";
    await overlayStore.upsertDirectoryLaunchpad({
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "remote-project",
      directoryPath: "/eval/remote-project",
      backend: "codex",
      workMode: "local",
      executionMode: "default",
      prompt: "",
      createdAt: 1,
      updatedAt: 1,
      registeredAt: 1,
    });
    const archivedMembers = new Set<string>();
    const archiveThread = vi.fn(async (request: { backend?: string; threadId: string }) => {
      archivedMembers.add(`${request.backend ?? "codex"}:${request.threadId}`);
      return { backend: (request.backend ?? "codex") as "codex", threadId: request.threadId, archivedAt: 2, cleanup: [] };
    });
    const publishLocalEvent = vi.fn(async () => undefined);
    const registry = vi.spyOn(await import("../app-server/backend-registry"), "getDesktopBackendRegistry")
      .mockReturnValue({
        archiveThread,
        threadArchiveBusy: () => undefined,
        publishLocalEvent,
        onEvent: () => () => undefined,
      } as never);
    const source = vi.spyOn(await import("../app-server/navigation-query-source"), "loadLocalNavigationQueryIndex")
      .mockImplementation(async () => {
        const remaining = archivedMembers.has("codex:remote-thread") ? [] : ["codex:remote-thread"];
        return {
          threads: remaining.length
            ? [{ id: "remote-thread", source: "codex", title: "Remote", titleSource: "derived", linkedDirectories: [], inbox: { inInbox: false }, updatedAt: 1 }]
            : [],
          directories: [{ key: directoryKey, kind: "directory", label: "remote-project", path: "/eval/remote-project", threadKeys: remaining, needsAttentionCount: 0 }],
          coverage: { state: "complete" },
        } as never;
      });
    const federationRuntimeModule = await import("../federation/federation-runtime");
    federationRuntimeModule.initializeDesktopFederationRuntime();
    const ungroup = vi.spyOn(
      federationRuntimeModule.getDesktopFederationRuntime(),
      "ungroupRemoteChildrenOfArchivedThread",
    ).mockResolvedValue(undefined);
    const { navigationDirectoryMembershipRevision } = await import("@pwragent/owner-core/navigation-query-projection");
    const displayedMembershipRevision = navigationDirectoryMembershipRevision(directoryKey, new Set(["codex:remote-thread"]));
    try {
      const response = await new DesktopFederationRuntime().localBackend().removeNavigationDirectory!({
        directoryKey,
        archiveThreads: true,
        displayedMembershipRevision,
      });
      expect(response).toEqual({ directoryKey, cleanup: [] });
      expect(ungroup).toHaveBeenCalledExactlyOnceWith({
        backend: "codex",
        parentThreadId: "remote-thread",
        expectedParent: undefined,
      });
      expect(archiveThread).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "remote-thread", refuseBusy: true });
      expect(await overlayStore.getDirectoryLaunchpad({ directoryKey })).toBeUndefined();
    } finally {
      ungroup.mockRestore();
      await federationRuntimeModule.disposeDesktopFederationRuntime();
      source.mockRestore();
      registry.mockRestore();
      resetDesktopOverlayStoreForTests();
      stateDb.close();
    }
  });

  it("runs versioned parent mutations through the owner's guarded mutation path", async () => {
    const response = { ok: false as const, error: { code: "not_found" as const, message: "Parent was not found." } };
    const mutateThreadParentV1 = vi.fn(async () => response);
    const registry = vi.spyOn(await import("../app-server/backend-registry"), "getDesktopBackendRegistry")
      .mockReturnValue({ mutateThreadParentV1 } as never);
    try {
      const request = { backend: "codex" as const, threadId: "child", parentThreadId: "parent", dryRun: true };
      expect(await new DesktopFederationRuntime().localBackend().mutateThreadParentV1(request)).toEqual(response);
      expect(mutateThreadParentV1).toHaveBeenCalledExactlyOnceWith(request);
      expect(DEFAULT_CAPABILITIES).toContain("thread_parent_mutation_v1");
    } finally {
      registry.mockRestore();
    }
  });

  it("fences owner directory attachment before registration or overlay I/O", async () => {
    const stateDb = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(stateDb);
    setDesktopOverlayStoreForTests(overlayStore);
    let fenced = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const withThreadWorkspaceMutation = vi.fn(async (_identity: unknown, work: () => Promise<unknown>) => {
      fenced = true;
      try { return await work(); } finally { fenced = false; }
    });
    let fencedAtRegistration = false;
    const registration = vi.spyOn(directoryRegistration, "registerDirectoryFromDisk").mockImplementation(async () => {
      fencedAtRegistration = fenced;
      await held;
      return { ok: true, directoryKey: "directory:/owner/extra", directoryLabel: "extra", directoryPath: "/owner/extra", checkoutPath: "/owner/topic",
        launchpad: { directoryKey: "directory:/owner/extra", directoryKind: "directory", directoryLabel: "extra", directoryPath: "/owner/extra",
          backend: "codex", executionMode: "default", prompt: "", workMode: "local", createdAt: 1, updatedAt: 1 },
        defaults: { backend: "codex", executionMode: "default" } };
    });
    const publishLocalEvent = vi.fn(async () => undefined);
    const registry = vi.spyOn(await import("../app-server/backend-registry"), "getDesktopBackendRegistry")
      .mockReturnValue({ withThreadWorkspaceMutation, publishLocalEvent, withArchiveWorkspaceWrite: async (_paths: string[], work: () => Promise<unknown>) => await work() } as never);
    try {
      const attaching = new DesktopFederationRuntime().localBackend().attachDirectoryToThread({ threadId: "owner", path: "/owner/topic" });
      expect(fencedAtRegistration).toBe(true);
      release();
      const attached = await attaching;
      expect(attached).toMatchObject({ ok: true, directory: { kind: "worktree", path: expect.stringMatching(/\/owner\/extra$/),
        id: expect.stringMatching(/\/owner\/topic$/), worktreePath: expect.stringMatching(/\/owner\/topic$/) } });
      expect(await overlayStore.getThreadOverlayState({ backend: "codex", threadId: "owner" }))
        .toMatchObject({ extraLinkedDirectories: [attached.ok ? attached.directory : null] });
      expect(withThreadWorkspaceMutation).toHaveBeenCalledWith({ backend: "codex", threadId: "owner" }, expect.any(Function), ["/owner/topic"]);
      expect(fenced).toBe(false);
    } finally {
      release();
      registry.mockRestore();
      registration.mockRestore();
      resetDesktopOverlayStoreForTests();
      stateDb.close();
    }
  });

  it("detaches owner secondary repositories while preserving primary and last-directory guards", async () => {
    const stateDb = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(stateDb);
    setDesktopOverlayStoreForTests(overlayStore);
    const primary = { id: "/owner/PwrSnap", kind: "local" as const, label: "PwrSnap", path: "/owner/PwrSnap" };
    const extra = { id: "/owner/PwrGit", kind: "local" as const, label: "PwrGit", path: "/owner/PwrGit" };
    const remaining = { id: "/owner/PwrAgnt", kind: "local" as const, label: "PwrAgnt", path: "/owner/PwrAgnt" };
    const listThreads = vi.fn(async ({ archived }: { archived?: boolean }) => archived
      ? [{ id: "snap", source: "codex", projectKey: primary.path, linkedDirectories: [primary, extra, remaining] }]
      : [{ id: "only", source: "codex", linkedDirectories: [extra] }]);
    const publishLocalEvent = vi.fn(async () => undefined);
    const registry = vi.spyOn(await import("../app-server/backend-registry"), "getDesktopBackendRegistry")
      .mockReturnValue({ listThreads, publishLocalEvent } as never);
    try {
      await overlayStore.addLinkedDirectory({ backend: "codex", threadId: "snap", directory: extra });
      await overlayStore.addLinkedDirectory({ backend: "codex", threadId: "snap", directory: remaining });
      const backend = new DesktopFederationRuntime().localBackend();
      await expect(backend.detachDirectoryFromThread({ threadId: "snap", directory: primary }))
        .resolves.toMatchObject({ ok: false, reason: "primary-directory" });
      expect(publishLocalEvent).not.toHaveBeenCalled();
      await expect(backend.detachDirectoryFromThread({ threadId: "snap", directory: extra }))
        .resolves.toEqual({ ok: true, backend: "codex", threadId: "snap", directories: [remaining] });
      expect(listThreads).toHaveBeenCalledWith(expect.objectContaining({ backend: "codex", archived: true }));
      expect(publishLocalEvent).toHaveBeenCalledExactlyOnceWith({ backend: "codex", notification: {
        method: "navigation/threadDirectories/updated", params: { reason: "selected-thread", threadIds: ["snap"] },
      } });
      expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId: "snap" }))?.extraLinkedDirectories)
        .toEqual([remaining]);

      await overlayStore.addLinkedDirectory({ backend: "codex", threadId: "only", directory: extra });
      await expect(backend.detachDirectoryFromThread({ threadId: "only", directory: extra }))
        .resolves.toMatchObject({ ok: false, reason: "last-directory" });
      expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId: "only" }))?.extraLinkedDirectories)
        .toEqual([extra]);
      expect(publishLocalEvent).toHaveBeenCalledOnce();
    } finally {
      registry.mockRestore();
      resetDesktopOverlayStoreForTests();
      stateDb.close();
    }
  });

  it("runs incoming Agent and Token Miser changes through the owning registry", async () => {
    const agent = { name: "Manager", instructionLineCount: 0, instructionsTooLong: false, updatedAt: 1 };
    const setThreadAgent = vi.fn(async () => ({ agent }));
    const setThreadTokenMiser = vi.fn(async () => ({ backend: "codex", threadId: "collision", tokenMiserEnabled: false }));
    const registry = vi.spyOn(await import("../app-server/backend-registry"), "getDesktopBackendRegistry")
      .mockReturnValue({
        setThreadAgent, setThreadTokenMiser,
        listBackends: async () => ({ fetchedAt: 1, backends: [{ kind: "codex" }, { kind: "acp:fixture" }] }),
        readBackendComposerSettings: (kind: string) => kind === "codex" ? { tokenMiser: { enabled: true, defaultEnabled: false }, codexFastAllowed: false } : { modelDefaults: { model: "owner-model", reasoningEffortsByModel: {} } },
      } as never);
    try {
      const backend = new DesktopFederationRuntime().localBackend();
      expect(await backend.listBackends()).toEqual({ fetchedAt: 1, backends: [
        { kind: "codex", tokenMiser: { enabled: true, defaultEnabled: false }, codexFastAllowed: false },
        { kind: "acp:fixture", modelDefaults: { model: "owner-model", reasoningEffortsByModel: {} } },
      ] });
      await expect(backend.setThreadAgent({ threadId: "collision", agent: { name: "Manager" } })).resolves.toEqual({ backend: "codex", threadId: "collision", agent });
      expect(setThreadAgent).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "collision", agent: { name: "Manager" } });
      await expect(backend.setThreadTokenMiser({ threadId: "collision", enabled: false })).resolves.toMatchObject({ tokenMiserEnabled: false });
      expect(setThreadTokenMiser).toHaveBeenCalledExactlyOnceWith({ threadId: "collision", enabled: false });
      setThreadAgent.mockRejectedValueOnce(new Error("Unsupported Codex runtime"));
      await expect(backend.setThreadAgent({ threadId: "collision", agent: null })).rejects.toThrow("Unsupported Codex runtime");
    } finally {
      registry.mockRestore();
    }
  });

  it("publishes shutdown control notices without event subscriptions and prevents new remote requests", async () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness & {
      receiveEnvelope: (envelope: FederationProtocolEnvelope, source: string) => Promise<void>;
      sendEnvelopeToTarget: (target: string, envelope: FederationProtocolEnvelope) => void;
    };
    harness.localInstanceId = "viewer_one";
    harness.router = new FederationRouter({ localInstanceId: "viewer_one" });
    harness.visiblePeers = () => [{ id: "gateway_one", label: "Test gateway", status: "connected" }];
    const sent = vi.fn();
    harness.router.registerConnection(createConnection({ peerId: "gateway_one", capabilities: ["shutdown_notice"], sendEnvelope: sent }));
    const published = vi.fn();
    runtime.setAgentEventPublisher(published);
    const announcement: FederationProtocolEnvelope = {
      id: "shutdown", kind: "notification", method: "federation/shutdown",
      protocolVersion: 1, sourceInstanceId: "gateway_one", targetInstanceId: "viewer_one", createdAt: Date.now(),
      params: { shutdownId: "one", revision: 1, state: "scheduled", reason: "quit", deadlineAt: Date.now() + 10_000 },
    };
    await harness.receiveEnvelope(announcement, "gateway_one");
    expect(published).toHaveBeenCalledWith(expect.objectContaining({ notification: {
      method: "federation/shutdown/changed", params: { notices: [expect.objectContaining({ label: "Test gateway" })] },
    } }));
    // Scheduled shutdown is a temporary route loss for remote reads. Use
    // the same classification whether the viewer or its peer is quitting.
    const backend = runtime.remoteBackend({ scope: "remote", instanceId: "gateway_one" });
    for (const side of ["peer", "viewer"]) {
      if (side === "viewer") {
        runtime.shutdown.disconnected("gateway_one");
        runtime.shutdown.begin(Date.now() + 10_000);
        sent.mockClear();
      }
      await expect(backend.listBackends()).rejects.toMatchObject({
        code: "FEDERATION_PEER_UNAVAILABLE", instanceId: "gateway_one",
      });
      expect(sent).not.toHaveBeenCalled();
    }
    runtime.shutdown.cancel();
    const request: FederationProtocolEnvelope = { id: "request", kind: "request", method: "work", params: {}, protocolVersion: 1, sourceInstanceId: "viewer_one", createdAt: Date.now() };
    expect(() => harness.sendEnvelopeToTarget("gateway_one", request)).not.toThrow();
    expect(sent).toHaveBeenCalledWith(request);
  });

  it.each([false, true])("acknowledges and sequences live updates, recovering gaps through the same route (gateway=%s)", (viaGateway) => {
    const capabilities: FederationCapability[] = ["gateway_relay", "thread_navigation", "navigation_snapshot_deltas", "thread_detail", "pending_request_control", "event_subscriptions"];
    const viewer = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const owner = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const gateway = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    for (const [runtime, id] of [[viewer, "viewer_one"], [owner, "owner_one"], [gateway, "gateway_one"]] as const) {
      runtime.localInstanceId = id;
      runtime.router = new FederationRouter({ localInstanceId: id });
    }
    const invalidate = vi.fn();
    viewer.remoteThreadSummaryCache = { invalidate, reconcileMountedSubscriptions: () => false };
    const navigationListener = vi.fn();
    viewer.onRemoteBackendEvent(navigationListener);
    viewer.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    owner.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    const published: AgentEvent[] = [];
    const frames: FederationProtocolEnvelope[] = [];
    let dropNext = false;
    viewer.setAgentEventPublisher((event) => published.push(event));
    const viewerConnection = createConnection({
      peerId: viaGateway ? "gateway_one" : "owner_one", capabilities,
      sendEnvelope: (envelope) => viaGateway
        ? gateway.applyEventSubscription(envelope, "viewer_one") : owner.applyEventSubscription(envelope, "viewer_one"),
    });
    viewer.router!.registerConnection(viewerConnection);
    owner.router!.registerConnection(createConnection({
      peerId: viaGateway ? "gateway_one" : "viewer_one", capabilities,
      sendEnvelope: (envelope) => {
        frames.push(envelope);
        if (dropNext) { dropNext = false; return; }
        const wire = structuredClone(envelope);
        if (viaGateway) gateway.publishRemoteBackendEvent(wire, "owner_one");
        else viewer.publishRemoteBackendEvent(wire, "owner_one");
      },
    }));
    gateway.router!.registerConnection(createConnection({
      peerId: "owner_one", capabilities,
      sendEnvelope: (envelope) => owner.applyEventSubscription(envelope, "gateway_one"),
    }));
    gateway.router!.registerConnection(createConnection({
      peerId: "viewer_one", capabilities,
      sendEnvelope: (envelope) => viewer.publishRemoteBackendEvent(envelope, "gateway_one"),
    }));
    viewer.setRendererEventSubscriptions(7, "thread-view", [{
      sourceInstanceId: "owner_one", eventClasses: ["transcript", "pending_requests"],
      threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "thread-1" }] },
    }]);
    const resets = () => published.filter((event) => event.notification.method === "federation/eventStream/changed");
    expect(resets()).toHaveLength(1);
    expect(invalidate.mock.calls).toEqual([["owner_one"]]);
    expect(navigationListener).toHaveBeenLastCalledWith(resets()[0]);
    invalidate.mockClear();
    expect(viewer.rendererWantsRemoteEvent(7, "owner_one", "transcript", resets()[0])).toBe(true);
    expect(viewer.rendererWantsRemoteEvent(8, "owner_one", "transcript", resets()[0])).toBe(false);
    viewer.setRendererEventSubscriptions(9, "remote-window", [{
      sourceInstanceId: "owner_one", eventClasses: ["navigation"], threadSelection: { kind: "all" },
    }]);
    // The sidebar may subscribe to navigation while another window owns the
    // transcript stream. Both must receive its recovery acknowledgement.
    expect(viewer.rendererWantsRemoteEvent(9, "owner_one", "transcript", resets()[0])).toBe(true);
    expect(frames[0]).toMatchObject({ method: FEDERATION_EVENT_STREAM_METHOD });
    const delta = (text: string): AgentEvent => ({
      backend: "codex", notification: {
        method: "item/agentMessage/delta", params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", delta: text },
      },
    });
    expect(viewer.rendererWantsRemoteEvent(9, "owner_one", "transcript", delta("one"))).toBe(false);
    owner.forwardLocalBackendEvent(delta("one"));
    owner.forwardLocalBackendEvent(delta("two"));
    owner.localEventStream.flush();
    expect(resets()).toHaveLength(1);
    expect(published.at(-1)?.notification).toEqual(delta("onetwo").notification);
    const detailSelection = { kind: "threads" as const, threads: [{ backend: "codex" as const, threadId: "thread-1" }] };
    // Selecting a different sidebar target keeps the transcript interests and
    // sequence intact, through direct and relayed connections alike.
    for (const threadId of ["thread-2", "thread-3"]) {
      viewer.setRendererEventSubscriptions(7, "thread-view", [{
        sourceInstanceId: "owner_one", eventClasses: ["transcript", "pending_requests", "navigation"],
        threadSelection: { kind: "all" },
        eventClassSelections: {
          transcript: detailSelection, pending_requests: detailSelection,
          navigation: { kind: "threads", threads: [{ backend: "codex", threadId }] },
        },
      }]);
      expect(resets()).toHaveLength(1);
    }
    owner.forwardLocalBackendEvent(delta("still-continuous"));
    owner.localEventStream.flush();
    expect(published.at(-1)?.notification).toEqual(delta("still-continuous").notification);
    expect(frames.at(-1)).toMatchObject({ params: { stream: { sequence: 2 } } });
    const duplicate = frames.at(-1)!;
    const beforeDuplicate = published.length;
    viewer.publishRemoteBackendEvent(duplicate, viaGateway ? "gateway_one" : "owner_one");
    expect(published).toHaveLength(beforeDuplicate);
    dropNext = true;
    owner.forwardLocalBackendEvent({ backend: "codex", notification: {
      method: "navigation/invalidated", params: { sourceMethod: "thread/started" },
    } });
    owner.forwardLocalBackendEvent(delta("after-gap"));
    owner.localEventStream.flush();
    expect(resets()).toHaveLength(2);
    expect(invalidate.mock.calls).toEqual([["owner_one"]]);
    expect(navigationListener).toHaveBeenLastCalledWith(resets()[1]);
    // Replaying an acknowledged epoch must not create another refresh.
    viewer.publishRemoteBackendEvent(frames.at(-1)!, viaGateway ? "gateway_one" : "owner_one");
    expect(invalidate.mock.calls).toEqual([["owner_one"]]);
    expect(published.some((event) => "delta" in event.notification.params && event.notification.params.delta === "after-gap")).toBe(false);
    owner.forwardLocalBackendEvent(delta("recovered"));
    owner.localEventStream.flush();
    expect(published.at(-1)?.notification).toEqual(delta("recovered").notification);
    expect(frames.at(-1)).toMatchObject({ params: { stream: { sequence: 1 } } });
    const pricing: AgentEvent = {
      backend: "codex", notification: {
        method: "thread/pricing/updated", params: {
          threadId: "thread-1", pricing: {
            lines: [], summaries: [], compactions: Array.from({ length: 100 }, (_, index) => ({
              backend: "codex", threadId: "thread-1", compactionId: `compaction-${index}`, observedAt: index, updatedAt: index,
            })),
          },
        },
      },
    };
    owner.forwardLocalBackendEvent(pricing);
    owner.forwardLocalBackendEvent(pricing);
    expect(frames.at(-1)).toMatchObject({ params: { accountingPatch: { changes: [] } } });
    expect(published.at(-1)?.notification).toMatchObject({ method: "thread/pricing/updated", params: {
      threadId: "thread-1", displayInvalidated: true, pricing: { lines: [], summaries: [] },
    } });
    expect(JSON.stringify(frames.at(-1))).not.toContain("compaction-99");
    const subAgents: AgentEvent = { backend: "codex", notification: { method: "thread/subAgents/updated", params: {
      threadId: "thread-1", subAgents: [{ monitorId: "monitor", task: "History ".repeat(1000), status: "success", createdAt: 1, updatedAt: 1 }],
    } } };
    owner.forwardLocalBackendEvent(subAgents);
    owner.forwardLocalBackendEvent(subAgents);
    expect(published.at(-1)?.notification).toEqual({ method: "thread/subAgents/updated", params: { threadId: "thread-1" } });
    expect(Buffer.byteLength(JSON.stringify(frames.at(-1)))).toBeLessThan(1000);
    expect(JSON.stringify(frames.at(-1))).not.toContain("History");
    let steps: AppServerThreadPlanStep[] = [];
    const sendTask = (step: string) => {
      const previous = steps;
      steps = [...previous, { step, status: "pending" }];
      markPlanSteps(steps, previous, { index: previous.length, remove: 0 });
      owner.forwardLocalBackendEvent({ backend: "codex", notification: { method: "turn/plan/updated",
        params: { threadId: "thread-1", turnId: "turn-1", plan: { steps } } } });
      expect(published.at(-1)?.notification.params).toMatchObject({ plan: { steps } });
    };
    sendTask("first");
    sendTask("second");
    expect(frames.at(-1)).toMatchObject({ params: { planSplice: { index: 1 }, notification: {
      params: { plan: { steps: [{ step: "second", status: "pending" }] } },
    } } });
    // A reconnect needs catch-up even when no later event arrives to reveal
    // a missed request-user-input. Replaying the subscription supplies it.
    if (viaGateway) gateway.replayRelayedEventSubscriptions("owner_one");
    else viewer.registerGatewayConnection(viewerConnection);
    expect(resets()).toHaveLength(3);
    sendTask("third");
    expect(frames.at(-1)).toMatchObject({ params: { notification: { params: { plan: { steps } } } } });
    const pending: AgentEvent = {
      backend: "codex", notification: {
        method: "item/tool/requestUserInput", params: { threadId: "thread-1", requestId: "prompt-1", questions: [] },
      },
    };
    owner.forwardLocalBackendEvent(pending);
    expect(published.at(-1)?.notification).toEqual(pending.notification);
    // An acknowledgement from an older subscription must not reset a newer
    // baseline or trigger another expensive read.
    viewer.publishRemoteBackendEvent(frames[0]!, viaGateway ? "gateway_one" : "owner_one");
    expect(resets()).toHaveLength(3);
  });

  it("rejects the retired snapshot path without contacting a peer", async () => {
    const runtime = new DesktopFederationRuntime();
    const backend = vi.spyOn(runtime, "remoteBackend");
    await expect(runtime.remoteNavigationSnapshot({ scope: "remote", instanceId: "old-owner" }, {}))
      .rejects.toThrow("Upgrade");
    expect(backend).not.toHaveBeenCalled();
  });

  it("counts every upsert in batched navigation changes for diagnostics", () => {
    const change = (
      baseRevision: string,
      revision: string,
      count: number,
    ) => ({
      kind: "delta" as const,
      baseRevision,
      revision,
      fetchedAt: 1_000,
      removedThreadKeys: [],
      upsertedThreads: Array.from(
        { length: count },
        () => ({} as NavigationSnapshot["threads"][number]),
      ),
      removedDirectoryKeys: [],
      upsertedDirectories: [],
    });

    expect(navigationWireResponseThreadCount({
      kind: "changes",
      baseRevision: "revision-1",
      revision: "revision-3",
      changes: [
        change("revision-1", "revision-2", 300),
        change("revision-2", "revision-3", 300),
      ],
    })).toBe(600);
  });

  it("releases an incoming owner read only after its final authenticated consumer cancels", async () => {
    const registry = vi.spyOn(await import("../app-server/backend-registry"), "getDesktopBackendRegistry")
      .mockReturnValue({} as never);
    const signals: AbortSignal[] = [];
    const source = vi.spyOn(navigationQuerySource, "loadSidebarNavigationQueryIndex").mockImplementation(({ signal }) => {
      signals.push(signal!);
      return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
    });
    const first = new AbortController();
    const second = new AbortController();
    const pool = getDesktopNavigationQueryPool();
    const initial = pool.getBudgetUsage().activeReads;
    try {
      const backend = new DesktopFederationRuntime().localBackend();
      const query = { protocol: 2 as const, consumer: "main-sidebar" as const,
        query: { kind: "search" as const, text: "incoming-cancellation" } };
      const a = backend.getNavigationQueryPage!(query, { requesterInstanceId: "cancel-peer", signal: first.signal });
      const b = backend.getNavigationQueryPage!(query, { requesterInstanceId: "cancel-peer", signal: second.signal });
      const completed = Promise.allSettled([a, b]);
      await vi.waitFor(() => expect(source).toHaveBeenCalledTimes(1));
      first.abort();
      expect(signals[0]?.aborted).toBe(false);
      second.abort();
      expect(signals[0]?.aborted).toBe(true);
      expect((await completed).every((result) => result.status === "rejected")).toBe(true);
      await vi.waitFor(() => expect(pool.getBudgetUsage().activeReads).toBe(initial));
    } finally { first.abort(); second.abort(); source.mockRestore(); registry.mockRestore(); }
  });

  it("holds a peer's group-members read until this owner's startup provider check ends", async () => {
    // A peer planning an archive accepts only complete coverage; during the
    // check every index reports `checking`.
    let state = "checking";
    const listeners: Array<() => void> = [];
    const registry = vi.spyOn(await import("../app-server/backend-registry"), "getDesktopBackendRegistry")
      .mockReturnValue({
        getStartupProviderRefreshStatus: () => ({ state }),
        onEvent: (listener: () => void) => {
          listeners.push(listener);
          return () => { listeners.splice(listeners.indexOf(listener), 1); };
        },
      } as never);
    const statesAtLoad: string[] = [];
    const source = vi.spyOn(navigationQuerySource, "loadLocalNavigationQueryIndex").mockImplementation(async () => {
      statesAtLoad.push(state);
      return { threads: [], directories: [], coverage: { state: state === "checking" ? "checking" : "complete" } } as never;
    });
    try {
      const backend = new DesktopFederationRuntime().localBackend();
      const read = backend.getNavigationQueryPage!({ protocol: 2, consumer: "main-sidebar", inventory: "owner",
        query: { kind: "group-members", roots: [{ backend: "codex", threadId: "startup-root" }] } },
      { requesterInstanceId: "archive-peer", deadlineAt: Date.now() + 5_000 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(statesAtLoad).toEqual([]);
      state = "ready";
      for (const listener of [...listeners]) listener();
      const page = await read;
      expect(statesAtLoad).toEqual(["ready"]);
      expect(page.coverage.state).toBe("complete");
    } finally { source.mockRestore(); registry.mockRestore(); }
  });

  it("serves owner project pages without full navigation reconciliation or SQLite writes", async () => {
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    // A write budget records WAL growth, which only a real file has.
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-federation-budget-"));
    const stateDb = StateDb.open(path.join(tempDir, "state.db"));
    const overlayStore = new SqliteOverlayStore(stateDb);
    setDesktopOverlayStoreForTests(overlayStore);
    const settings = vi.spyOn(desktopSettingsSingleton, "getDesktopSettingsService")
      .mockReturnValue(new Proxy({}, {
        get: () => () => undefined,
      }) as never);
    const configStore = vi.spyOn(desktopSettingsSingleton, "getDesktopConfigStore")
      .mockReturnValue({
        read: () => ({ settings: {} }), subscribe: () => () => undefined,
      } as never);
    const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry());
    const candidates = vi.spyOn(registry, "listThreadSearchCandidates").mockResolvedValue([{
      id: "project-thread", source: "codex", title: "Project thread",
      titleSource: "explicit",
      linkedDirectories: [{
        id: "fixture-project", label: "Project", path: "/fixture/project", kind: "local",
      }],
    }]);
    const navigation = vi.spyOn(DesktopMessagingBackendBridge.prototype, "getNavigationSnapshot")
      .mockRejectedValue(new Error("Project pages must not read full navigation."));
    try {
      const backend = new DesktopFederationRuntime().localBackend();
      const deadlineAt = Date.now() + 5000;
      const { writes } = await measureSqliteWrites(async () => {
        const first = await backend.getProjectPage!({}, { deadlineAt });
        expect(first.directories.some((directory) => directory.path === "/fixture/project")).toBe(true);
        expect(first.directories.every((directory) => directory.threadKeys.length === 0)).toBe(true);
        await backend.getProjectPage!({ projectKey: first.directories[0]!.key }, { deadlineAt });
      });
      expect(candidates).toHaveBeenCalledWith({ deadlineAt });
      expect(navigation).not.toHaveBeenCalled();
      expectSqliteWriteBudget({
        scenario: "federation-owner-project-pages",
        note: "cold and warm project-only reads from read-only provider inventory; no navigation maintenance",
        writes,
      });
    } finally {
      candidates.mockRestore();
      navigation.mockRestore();
      settings.mockRestore();
      configStore.mockRestore();
      resetDesktopOverlayStoreForTests();
      stateDb.close();
      rmSync(tempDir, { recursive: true, force: true });
      delete process.env[SQLITE_WRITE_METRICS_ENV];
    }
  });

  it("ungroups pinned remote children through a versioned owner boundary", async () => {
    const stateDb = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(stateDb);
    setDesktopOverlayStoreForTests(overlayStore);
    try {
      const ref = buildFederatedThreadRef({
        backend: "codex",
        instanceId: "child-peer",
        threadId: "child",
      });
      await overlayStore.addRemoteThreadPin({
        ref,
        instanceLabel: "Child Mac",
        pinnedVia: "child",
        summary: {
          source: "codex",
          id: "child",
          title: "Remote child",
          titleSource: "derived",
          linkedDirectories: [],
          inbox: { inInbox: false },
          parentThreadId: "parent",
          parentThreadBackend: "codex",
          parentThreadInstanceId: "parent-peer",
        },
      });
      const updateSubthreadOrder = vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "child",
      }));
      const runtime = new DesktopFederationRuntime();
      vi.spyOn(runtime, "health").mockResolvedValue({
        instanceId: "parent-peer",
      } as never);
      vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([]);
      vi.spyOn(runtime, "remoteBackend").mockReturnValue({
        updateSubthreadOrder,
      } as never);
      vi.spyOn(runtime, "assertRemoteNavigationQueryProtocol").mockImplementation(() => {});
      vi.spyOn(runtime, "remoteTargetSupportsCapability").mockReturnValue(true);

      await runtime.ungroupRemoteChildrenOfArchivedThread({
        backend: "codex",
        parentThreadId: "parent",
      });

      expect(updateSubthreadOrder).toHaveBeenCalledWith({
        backend: "codex",
        parentThreadId: "parent",
        archivePromotion: expect.objectContaining({
          archived: { backend: "codex", threadId: "parent", instanceId: "parent-peer" },
          parent: null, dryRun: false,
        }),
      });
      const [pin] = await overlayStore.listRemoteThreadPins();
      expect(pin?.summary?.parentThreadId).toBeUndefined();
      expect(pin?.summary?.parentThreadBackend).toBeUndefined();
      expect(pin?.summary?.parentThreadInstanceId).toBeUndefined();
    } finally {
      resetDesktopOverlayStoreForTests();
      stateDb.close();
    }
  });

  it.each([false, true])("publishes queue membership when moving a thread under a remote parent (already mounted: %s)", async (alreadyMounted) => {
    await disposeDesktopFederationRuntime();
    const stateDb = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(stateDb);
    setDesktopOverlayStoreForTests(overlayStore);
    const runtime = initializeDesktopFederationRuntime();
    const parentRow = {
      ref: { backend: "codex" as const, threadId: "root", ownerInstanceId: "viewer" },
      rowRevision: "root-revision",
      ordinaryChildCount: 1,
      nativeSubAgentGroupPresent: false,
      queueCount: 0,
      queueState: "ready" as const,
      source: "codex" as const,
      id: "root",
      title: "Viewer parent",
      titleSource: "explicit" as const,
      linkedDirectories: [],
      inbox: { inInbox: false },
    };
    vi.spyOn(runtime, "health").mockResolvedValue({ instanceId: "windows-peer" } as never);
    const parentQuery = vi.spyOn(runtime, "remoteNavigationQueryPage").mockResolvedValue({
      protocol: 2, queryKey: "parent-exact", generation: "g", ownerEpoch: "owner", countsRevision: "r",
      counts: { total: 1, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: true,
      entries: [{ row: parentRow, orderKey: "0", placement: { kind: "root" } }],
    });
    const publish = vi.spyOn(initializeDesktopBackendRegistry(() => createDesktopBackendRegistry()), "publishLocalEvent").mockResolvedValue(undefined);
    try {
      const ref = buildFederatedThreadRef({ backend: "codex", threadId: "root", instanceId: "viewer" });
      if (alreadyMounted) await overlayStore.addRemoteThreadPin({ ref, instanceLabel: "Viewer", pinnedVia: "companion" });
      const mountsBefore = (await overlayStore.listRemoteThreadPins()).length;
      const response = await runtime.localBackend().setThreadParent({
        backend: "codex",
        threadId: "windows-e2e",
        parentThreadId: "root",
        parentThreadBackend: "codex",
        parentThreadInstanceId: "viewer",
      });

      expect(response).toMatchObject({ parentThreadId: "root", parentThreadInstanceId: "viewer" });
      expect(parentQuery).toHaveBeenCalledWith({ scope: "remote", instanceId: "viewer" }, expect.objectContaining({
        query: { kind: "exact", identities: [{ backend: "codex", threadId: "root", ownerInstanceId: "viewer" }],
          includeAncestry: false },
      }), expect.anything());
      const mounts = await overlayStore.listRemoteThreadPins();
      expect(mounts).toEqual([expect.objectContaining({
        ref: { backend: "codex", target: { scope: "remote", instanceId: "viewer" }, threadId: "root" },
        pinnedVia: "companion",
      })]);
      expect(publish).toHaveBeenCalledWith(expect.objectContaining({
        notification: expect.objectContaining({ method: "thread/parent/set" }),
      }));
      expect(publish.mock.calls.filter(([event]) => changesOperatorQueueMounts(event)))
        .toHaveLength(mounts.length - mountsBefore);
    } finally {
      parentQuery.mockRestore();
      publish.mockRestore();
      resetDesktopOverlayStoreForTests();
      stateDb.close();
      await disposeDesktopFederationRuntime();
    }
  });

  it.each(["complete", "checking"] as const)("mounts a remote parent when accepting a cross-instance child with %s coverage", async (coverageState) => {
    await disposeDesktopFederationRuntime();
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    // A write budget records WAL growth, which only a real file has.
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-federation-budget-"));
    const stateDb = StateDb.open(path.join(tempDir, "state.db"));
    const overlayStore = new SqliteOverlayStore(stateDb);
    setDesktopOverlayStoreForTests(overlayStore);
    const runtime = initializeDesktopFederationRuntime();
    const settings = vi.spyOn(
      desktopSettingsSingleton,
      "getDesktopSettingsService",
    ).mockReturnValue(new Proxy({}, {
      get: (_target, property) =>
        property === "resolveCodexCommandPreference"
        || property === "resolveCodexSpawnEnv"
          ? () => undefined
          : () => false,
    }) as never);
    const configStore = vi.spyOn(
      desktopSettingsSingleton,
      "getDesktopConfigStore",
    ).mockReturnValue({
      read: () => ({ settings: {} }),
      subscribe: () => () => undefined,
    } as never);
    const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry());
    const parentSummary = {
      ref: { backend: "codex" as const, threadId: "parent", ownerInstanceId: "parent-peer" },
      rowRevision: "parent-revision",
      ordinaryChildCount: 0,
      nativeSubAgentGroupPresent: false,
      queueCount: 0,
      queueState: "ready" as const,
      source: "codex" as const,
      id: "parent",
      title: "Remote parent",
      titleSource: "explicit" as const,
      linkedDirectories: [],
      inbox: { inInbox: true },
      pinnedRank: "1024",
    };
    const materializeResponse = {
      backend: "codex" as const,
      threadId: "child",
      executionMode: "default" as const,
      workMode: "local" as const,
    };
    const materialize = vi.spyOn(registry, "materializeDirectoryLaunchpad")
      .mockResolvedValue(materializeResponse as never);
    const publish = vi.spyOn(registry, "publishLocalEvent")
      .mockResolvedValue(undefined);
    const navigationIndex = vi.spyOn(
      navigationQuerySource,
      "loadLocalNavigationQueryIndex",
    ).mockResolvedValue({
      directories: [
        {
          key: "directory:/other",
          kind: "directory",
          label: "Other",
          path: "/other",
          threadKeys: [buildThreadIdentityKey("codex", "child")],
          directoryThreadsCollapsed: false,
          needsAttentionCount: 0,
        },
        {
          key: "directory:/repo",
          kind: "directory",
          label: "Repo",
          path: "/repo",
          threadKeys: [buildThreadIdentityKey("codex", "child")],
          directoryThreadsCollapsed: true,
          needsAttentionCount: 0,
        },
      ],
      threads: [],
      coverage: { state: coverageState },
    });
    vi.spyOn(runtime, "health").mockResolvedValue({
      instanceId: "child-peer",
    } as never);
    const parentQuery = vi.spyOn(runtime, "remoteNavigationQueryPage").mockResolvedValue({
      protocol: 2, queryKey: "parent-exact", generation: "g", ownerEpoch: "owner", countsRevision: "r",
      counts: { total: 1, active: 0, unread: 1, review: 0 }, coverage: { state: coverageState }, complete: true,
      entries: [{ row: parentSummary, orderKey: "0", placement: { kind: "root" } }],
    });
    const threadFromPeer = vi.spyOn(runtime.remoteThreadSummaries(), "threadFromPeer");
    const navigationSnapshot = vi.spyOn(DesktopMessagingBackendBridge.prototype, "getNavigationSnapshot");

    try {
      const existingRemoteRef = buildFederatedThreadRef({
        backend: "codex",
        instanceId: "other-peer",
        threadId: "existing-pin",
      });
      await overlayStore.addRemoteThreadPin({
        ref: existingRemoteRef,
        instanceLabel: "Other Mac",
        pinnedVia: "explicit",
        summary: {
          source: "codex",
          id: "existing-pin",
          title: "Existing remote pin",
          titleSource: "explicit",
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      });
      await overlayStore.setRemoteThreadLocalPin({
        ref: existingRemoteRef,
        pinnedRank: "1024",
      });
      resetSqliteWriteMetrics();
      const { writes } = await measureSqliteWrites(async () => {
        await runtime.localBackend().materializeDirectoryLaunchpad({
          // Inline subthread composers use a synthetic launchpad key rather
          // than the materialized directory summary key. The launchpad path is
          // the authoritative bridge back to the directory whose collapsed
          // state determines whether the companion parent must be pinned.
          directoryKey: "subthread:codex:parent:same-worktree",
          parentThreadId: "parent",
          parentThreadBackend: "codex",
          parentThreadInstanceId: "parent-peer",
          launchpad: {
            directoryKey: "subthread:codex:parent:same-worktree",
            directoryKind: "directory",
            directoryLabel: "Repo",
            directoryPath: "/repo",
          },
        } as never, {
          sourceInstanceId: "parent-peer",
        });
      });
      expectSqliteWriteBudget({
        note:
          "materialize one cross-instance child, mount its companion parent, "
          + "persist the route, and add a viewer rank because Directory "
          + "Threads is collapsed while Pins is active",
        scenario: "federated-child-materialization-with-parent-mount",
        writes,
      });

      expect(materialize).toHaveBeenCalledTimes(1);
      expect(parentQuery).toHaveBeenCalledWith({ scope: "remote", instanceId: "parent-peer" }, expect.objectContaining({
        protocol: 2, consumer: "remote-window", inventory: "owner", pageSize: 1,
        query: { kind: "exact", identities: [{ backend: "codex", threadId: "parent", ownerInstanceId: "parent-peer" }], includeAncestry: false },
      }), expect.objectContaining({ signal: expect.any(AbortSignal), deadlineAt: expect.any(Number) }));
      expect(threadFromPeer).not.toHaveBeenCalled();
      expect(navigationSnapshot).not.toHaveBeenCalled();
      const pin = (await overlayStore.listRemoteThreadPins()).find(
        (candidate) => candidate.ref.threadId === "parent",
      );
      expect(pin).toMatchObject({
        ref: {
          backend: "codex",
          target: { scope: "remote", instanceId: "parent-peer" },
          threadId: "parent",
        },
        pinnedVia: "companion",
        summary: parentSummary,
      });
      // The raw backend snapshot contains no viewer-owned remote pins. The
      // visibility calculation still sees that Pins is active and prepends
      // before its existing rank without colliding.
      expect(pin?.localPinnedRank).toBe("0");

      await overlayStore.addRemoteThreadPin({
        ref: pin!.ref,
        instanceLabel: "Parent Mac",
        pinnedVia: "explicit",
        summary: { ...parentSummary, title: "Older cached parent" },
      });
      await overlayStore.setRemoteThreadLocalPin({
        ref: pin!.ref,
        pinnedRank: "4096",
      });
      await runtime.localBackend().materializeDirectoryLaunchpad({
        directoryKey: "directory:/repo",
        parentThreadId: "parent",
        parentThreadBackend: "codex",
        parentThreadInstanceId: "parent-peer",
        launchpad: {
          directoryKey: "directory:/repo",
          directoryKind: "directory",
          directoryLabel: "Repo",
          directoryPath: "/repo",
        },
      } as never, {
        sourceInstanceId: "parent-peer",
      });
      const preserved = (await overlayStore.listRemoteThreadPins()).find(
        (candidate) => candidate.ref.threadId === "parent",
      );
      expect(preserved).toMatchObject({
        pinnedVia: "explicit",
        localPinnedRank: "4096",
        summary: parentSummary,
      });
      parentQuery.mockResolvedValueOnce({ protocol: 2, queryKey: "parent-exact", generation: "g2", ownerEpoch: "owner",
        countsRevision: "r2", counts: { total: 0, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" },
        complete: true, entries: [] });
      navigationIndex.mockClear();
      await expect(runtime.localBackend().materializeDirectoryLaunchpad({
        directoryKey: "directory:/repo", parentThreadId: "parent", parentThreadBackend: "codex",
        parentThreadInstanceId: "parent-peer",
      } as never, { sourceInstanceId: "parent-peer" })).resolves.toEqual(materializeResponse);
      expect(navigationIndex).not.toHaveBeenCalled();
      expect((await overlayStore.listRemoteThreadPins()).find((candidate) => candidate.ref.threadId === "parent"))
        .toEqual(preserved);
      expect(threadFromPeer).not.toHaveBeenCalled();
      expect(navigationSnapshot).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalledWith({
        backend: "codex",
        notification: {
          method: "navigation/remoteThreadPins/changed",
          params: {
            instanceId: "parent-peer",
            threadId: "parent",
            pinned: true,
            membershipChanged: true,
          },
        },
      });
      expect(publish.mock.calls.filter(([event]) => changesOperatorQueueMounts(event))).toHaveLength(1);
    } finally {
      materialize.mockRestore();
      publish.mockRestore();
      navigationSnapshot.mockRestore();
      navigationIndex.mockRestore();
      parentQuery.mockRestore();
      threadFromPeer.mockRestore();
      settings.mockRestore();
      configStore.mockRestore();
      resetDesktopOverlayStoreForTests();
      stateDb.close();
      rmSync(tempDir, { recursive: true, force: true });
      delete process.env[SQLITE_WRITE_METRICS_ENV];
      await disposeDesktopFederationRuntime();
    }
  });

  it("requires the current gateway's membership and negotiated checkout version for a relayed owner", () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness;
    harness.localInstanceId = "viewer";
    harness.gatewayInstanceId = "gateway";
    harness.store = () => ({ getPeer: () => undefined, listPeers: () => [] });
    harness.router = new FederationRouter({ localInstanceId: "viewer" });
    harness.router.registerConnection({ ...createConnection({ peerId: "gateway" }), resourceCheckoutProtocol: 2 });
    const role = vi.spyOn(containment, "localMemberRole").mockReturnValue("full");
    const announce = (source: string, peer: Partial<FederationPeerSummary>) => {
      harness.applyPeerDirectory({ id: "directory", kind: "notification", method: "federation.peerDirectoryPage",
        sourceInstanceId: source, targetInstanceId: "viewer", createdAt: 1, protocolVersion: 1,
        params: replacementPages([{ id: "owner", role: "client", status: "connected", capabilities: [], ...peer }])[0],
      }, source);
    };
    try {
      announce("downstream", { resourceCheckoutProtocol: 2 });
      expect(runtime.resourceCheckoutPeerConnected("owner")).toBe(false);
      announce("gateway", {});
      expect(runtime.resourceCheckoutPeerConnected("owner")).toBe(false);
      announce("gateway", { status: "disconnected" });
      expect(runtime.resourceCheckoutPeers(["owner"]).has("owner")).toBe(false);
      announce("gateway", { resourceCheckoutProtocol: 2, permissionRole: "full" });
      expect(runtime.resourceCheckoutPeerConnected("owner")).toBe(true);
      expect(runtime.resourceCheckoutPeers().get("owner")).toBe("connected");
      harness.router.registerConnection({ ...createConnection({ peerId: "gateway" }), resourceCheckoutProtocol: 2 });
      expect(runtime.resourceCheckoutPeerConnected("owner")).toBe(false);
      expect(runtime.resourceCheckoutPeers().get("owner")).toBe("disconnected");
      announce("gateway", { resourceCheckoutProtocol: 2, permissionRole: "full" });
      expect(runtime.resourceCheckoutPeerConnected("owner")).toBe(true);
      announce("gateway", { status: "disconnected", permissionRole: "full" });
      expect(runtime.resourceCheckoutPeers(["owner"]).get("owner")).toBe("disconnected");
      expect(runtime.resourceCheckoutPeerConnected("owner")).toBe(false);
      announce("gateway", { resourceCheckoutProtocol: 2, permissionRole: "full" });
      role.mockReturnValue("contained");
      expect(runtime.resourceCheckoutPeers().size).toBe(0);
      expect(runtime.resourceCheckoutPeerConnected("owner")).toBe(false);
      role.mockReturnValue("full");
      announce("gateway", { resourceCheckoutProtocol: 2, permissionRole: "contained" });
      expect(runtime.resourceCheckoutPeerConnected("owner")).toBe(false);
      announce("gateway", { resourceCheckoutProtocol: 2, status: "revoked" });
      expect(runtime.resourceCheckoutPeers().has("owner")).toBe(false);
    } finally { role.mockRestore(); }
  });

  it.each([8, 16, 32])("reuses the checkout enrollment snapshot across idle polls with %i peers", (size) => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness;
    harness.localInstanceId = "viewer";
    harness.router = new FederationRouter({ localInstanceId: "viewer" });
    const getPeer = vi.fn(() => undefined);
    const listPeers = vi.fn(() => []);
    harness.store = () => ({ getPeer, listPeers });
    const role = vi.spyOn(containment, "localMemberRole").mockReturnValue("full");
    try {
      for (let i = 0; i < size; i++) {
        harness.router.registerConnection({ ...createConnection({ peerId: `peer-${i}` }), resourceCheckoutProtocol: 2 });
      }
      for (let i = 0; i < 4; i++) expect(runtime.resourceCheckoutPeers().size).toBe(size);
      expect(getPeer.mock.calls.length + listPeers.mock.calls.length).toBeLessThanOrEqual(1);
      expect(runtime.resourceCheckoutPeerConnected("peer-0")).toBe(true);
      expect(getPeer).toHaveBeenCalledWith("peer-0");
    } finally { role.mockRestore(); }
  });

  it("drops cached checkout membership when a second connection to the profile revokes a peer", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "checkout-roster-"));
    const file = path.join(dir, "state.db");
    const reader = StateDb.open(file);
    const writer = StateDb.open(file);
    const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(true);
    const db = vi.spyOn(appState, "getAppStateDb").mockReturnValue(reader);
    const role = vi.spyOn(containment, "localMemberRole").mockReturnValue("full");
    try {
      const runtime = new DesktopFederationRuntime();
      const harness = runtime as unknown as RuntimeHarness;
      harness.router = new FederationRouter({ localInstanceId: "viewer" });
      harness.router.registerConnection({ ...createConnection({ peerId: "owner" }), resourceCheckoutProtocol: 2 });
      const store = new FederationStore(writer);
      store.upsertPeer({ peer: { id: "owner", label: "Fixture", role: "client", status: "connected", capabilities: [] }, updatedAt: 1 });
      expect(runtime.resourceCheckoutPeers().get("owner")).toBe("connected");
      store.revokePeer("owner", 2);
      expect(runtime.resourceCheckoutPeers().has("owner")).toBe(false);
      expect(runtime.resourceCheckoutPeerConnected("owner")).toBe(false);
    } finally {
      role.mockRestore();
      db.mockRestore();
      initialized.mockRestore();
      writer.close();
      reader.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records gateway-advertised peers for client instance health and opening", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "client_one";
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });

    const handled = runtime.applyPeerDirectory({
      id: "peers-1",
      kind: "notification",
      method: "federation.peerDirectoryPage",
      params: {
        generation: randomUUID(), index: 0, total: 1,
        entries: [
          {
            id: "gateway_one",
            label: "Studio",
            role: "gateway",
            status: "connected",
            capabilities: ["remote_window", "gateway_relay"],
          },
          {
            id: "client_two",
            label: "Laptop",
            role: "client",
            status: "connected",
            capabilities: ["remote_window", "thread_detail"],
          },
          {
            id: "client_one",
            label: "Self",
            role: "client",
            status: "connected",
            capabilities: ["remote_window"],
          },
        ],
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "gateway_one",
      targetInstanceId: "client_one",
      createdAt: 2_000,
    });

    expect(handled).toBe(true);
    expect([...runtime.remotePeerDirectory.values()]).toMatchObject([
      {
        id: "gateway_one",
        label: "Studio",
        role: "gateway",
        status: "connected",
        canRevoke: false,
      },
      {
        id: "client_two",
        label: "Laptop",
        role: "client",
        status: "connected",
        canRevoke: false,
      },
    ]);
    expect(runtime.visiblePeers()).toMatchObject([
      { id: "gateway_one", status: "connected" },
      { id: "client_two", status: "connected" },
    ]);
  });

  it.each([8, 16, 32])("checks sidebar delta grants for %i owners without enumerating peers", count => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness;
    const router = new FederationRouter({ localInstanceId: "viewer" });
    harness.router = router;
    const capability = "navigation_page_deltas_v1";
    const getPeer = vi.fn((id: string) => id.endsWith("-enrolled")
      ? { label: id, status: "connected" as const, capabilities: [] } : undefined);
    const visible = vi.spyOn(harness, "visiblePeers").mockReturnValue([]);
    const listPeers = vi.fn(() => []);
    const listConnections = vi.spyOn(router, "listConnections");
    harness.store = () => ({ getPeer, listPeers });
    for (let i = 0; i < count; i++) {
      const id = `owner-${i}`;
      router.registerConnection({ peerId: id, capabilities: [capability], sendEnvelope() {} });
      for (const suffix of ["-relayed", "-enrolled"]) {
        harness.remotePeerDirectory.set(id + suffix, { id: id + suffix,
          status: suffix === "-relayed" ? "connected" : "disconnected", capabilities: [capability] });
      }
    }
    const supports = (instanceId: string) => runtime.remoteTargetSupportsCapability({ scope: "remote", instanceId }, capability);
    for (let i = 0; i < count; i++) expect(supports(`owner-${i}`)).toBe(true);
    expect(visible).not.toHaveBeenCalled();
    expect(supports("")).toBe(false);
    expect(getPeer).not.toHaveBeenCalled();
    for (let i = 0; i < count; i++) {
      expect(supports(`owner-${i}-relayed`)).toBe(true);
      expect(supports(`owner-${i}-enrolled`)).toBe(false);
    }
    expect(visible).not.toHaveBeenCalled();
    expect(getPeer).toHaveBeenCalledTimes(count * 2);
    expect(listPeers).not.toHaveBeenCalled();
    expect(listConnections).not.toHaveBeenCalled();
  });

  it("retires active grants while retaining an offline enrollment", () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness;
    harness.router = new FederationRouter({ localInstanceId: "viewer" });
    // The stored status predates transport loss.
    harness.store = () => ({
      getPeer: () => ({ label: "offline", status: "connected", capabilities: ["thread_navigation"] }),
      listPeers: () => [],
    });
    expect(runtime.remoteTargetSupportsCapability({ scope: "remote", instanceId: "offline" }, "thread_navigation")).toBe(false);
  });

  it("names the peer in offline and upgrade errors while retaining its routing identity", () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness & { shortNames: { shortLabelFor: () => string | undefined } };
    harness.store = () => ({ getPeer: () => undefined, listPeers: () => [] });
    vi.spyOn(harness.shortNames, "shortLabelFor").mockReturnValue("Mini");
    const target = { scope: "remote" as const, instanceId: "pwr_00000000-0000-4000-8000-000000000001" };
    for (const status of ["disconnected", "connected"]) {
      harness.remotePeerDirectory.set(target.instanceId, { id: target.instanceId, status, label: "Studio Computer", capabilities: [] });
      const read = () => runtime.assertRemoteNavigationQueryProtocol(target);
      expect(read).toThrow(/Mini/);
      expect(read).not.toThrow(target.instanceId);
      if (status === "disconnected") expect(read).toThrow(expect.objectContaining({
        instanceId: target.instanceId, code: "FEDERATION_PEER_UNAVAILABLE",
      }));
    }
  });

  it("distinguishes unavailable peers from a connected peer's negotiated navigation protocol", () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness;
    const target = { scope: "remote" as const, instanceId: "owner" };
    harness.store = () => ({ getPeer: () => undefined, listPeers: () => [] });
    expect(() => runtime.assertRemoteNavigationQueryProtocol(target)).toThrow(FederationPeerUnavailableError);
    harness.remotePeerDirectory.set("owner", { status: "disconnected", label: "Owner", capabilities: [] });
    expect(() => runtime.assertRemoteNavigationQueryProtocol(target)).toThrow(FederationPeerUnavailableError);
    harness.remotePeerDirectory.set("owner", { status: "connected", label: "Owner", capabilities: [], navigationQueryProtocol: 2 });
    expect(() => runtime.assertRemoteNavigationQueryProtocol(target)).not.toThrow();
    harness.router = new FederationRouter({ localInstanceId: "viewer" });
    harness.router.registerConnection({ peerId: "owner", capabilities: [], sendEnvelope() {} });
    expect(() => runtime.assertRemoteNavigationQueryProtocol(target)).toThrow(/Upgrade/);
  });

  it("never sends a viewer's owner-resolved read to a connected owner", async () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness;
    const target = { scope: "remote" as const, instanceId: "owner" };
    harness.router = new FederationRouter({ localInstanceId: "viewer" });
    harness.router.registerConnection({ peerId: "owner", capabilities: [], navigationQueryProtocol: 2, sendEnvelope() {} });
    const remoteBackend = vi.spyOn(runtime, "remoteBackend");
    await expect(runtime.remoteNavigationQueryPage(target, { protocol: 2, consumer: "main-sidebar", inventory: "owner",
      query: { kind: "exact", identities: [{ backend: "codex", threadId: "t", ownerInstanceId: "owner" }], resolveFromOwners: true },
    })).rejects.toThrow("only to this machine's viewer inventory");
    expect(remoteBackend).not.toHaveBeenCalled();
  });

  it("requires negotiated peer-directory pages and sends an upgrade error instead of a legacy snapshot", () => {
    vi.useFakeTimers();
    const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(true);
    try {
      const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness & {
        broadcastPeerDirectory(): void;
        buildPeerDirectory(): FederationPeerSummary[];
      };
      runtime.localInstanceId = "gateway_one";
      const peers: FederationPeerSummary[] = Array.from({ length: 201 }, (_, index) => ({
        id: `peer-${index}`, label: `Peer ${index}`, role: "client", status: "connected", capabilities: [],
      }));
      Object.assign(runtime, { stopping: false, visiblePeers: () => peers.slice(1), configuredGatewayInstanceId: () => undefined });
      vi.spyOn(runtime, "buildPeerDirectory").mockReturnValue([peers[0]]);
      const paged: FederationProtocolEnvelope[] = [];
      const legacy: FederationProtocolEnvelope[] = [];
      const router = new FederationRouter({ localInstanceId: "gateway_one" });
      router.registerConnection({ peerId: "new", capabilities: [], peerDirectoryPaging: true,
        sendEnvelope: (envelope) => { paged.push(envelope); } });
      router.registerConnection({ peerId: "old", capabilities: [],
        sendEnvelope: (envelope) => { legacy.push(envelope); } });
      runtime.router = router;
      runtime.broadcastPeerDirectory();
      vi.advanceTimersByTime(100);
      expect(paged).toHaveLength(3);
      expect(paged[0]).toMatchObject({ method: "federation.peerDirectoryPage", params: { index: 0, total: 3 } });
      expect(paged.every((envelope) => Buffer.byteLength(JSON.stringify(envelope)) <= 256 * 1024)).toBe(true);
      expect(legacy).toHaveLength(1);
      expect(legacy[0]).toMatchObject({ kind: "error", error: { code: "navigation_upgrade_required", message: expect.stringContaining("Upgrade") } });
      expect(JSON.stringify(legacy[0])).not.toContain("peer-200");
    } finally {
      initialized.mockRestore();
      vi.useRealTimers();
    }
  });

  it("retains complete routes until the last peer-directory page arrives", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "client_one";
    runtime.store = () => ({ getPeer: () => undefined, listPeers: () => [] });
    const envelope = (method: string, params: unknown): FederationProtocolEnvelope => ({
      id: "directory", kind: "notification", method, params,
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "gateway_one", targetInstanceId: "client_one", createdAt: 1000,
    });
    const old = { id: "old", label: "Old", role: "client" as const,
      status: "connected" as const, capabilities: ["thread_navigation" as const] };
    runtime.applyPeerDirectory(envelope("federation.peerDirectoryPage", replacementPages([old])[0]));
    const peers = Array.from({ length: 101 }, (_, index) => ({ ...old, id: `new-${index}` }));
    const pages = replacementPages(peers);
    runtime.applyPeerDirectory(envelope("federation.peerDirectoryPage", pages[0]));
    expect(runtime.visiblePeers().map((peer) => peer.id)).toEqual(["old"]);
    const observed: string[][] = [];
    runtime.onPeerStatusChanged(() => observed.push(runtime.visiblePeers().map((peer) => peer.id)));
    runtime.applyPeerDirectory(envelope("federation.peerDirectoryPage", pages[1]));
    expect(runtime.visiblePeers().map((peer) => peer.id)).toEqual(peers.map((peer) => peer.id));
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((ids) => ids.length === 101 && !ids.includes("old"))).toBe(true);
    // A stale alpha frame cannot replace a newer complete route generation.
    expect(() => runtime.applyPeerDirectory(envelope("federation.peerDirectory", { peers: [old] })))
      .toThrow("Upgrade the PwrAgent gateway");
    expect(runtime.visiblePeers().map((peer) => peer.id)).toEqual(peers.map((peer) => peer.id));
  });

  it("publishes one complete health refresh when connected Outpost sessions or roles change in a gateway directory", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "client_one";
    runtime.store = () => ({ getPeer: () => undefined, listPeers: () => [] });
    const snapshots: Array<Array<FederationPeerSummary["permissionRole"]>> = [];
    runtime.setAgentEventPublisher(event => {
      if (event.notification.method === "federation/health/changed") {
        snapshots.push(runtime.visiblePeers().map(peer => peer.permissionRole));
      }
    });
    const directory = (lastConnectedAt: number, permissionRole: "full" | "contained"): FederationProtocolEnvelope => ({
      id: `directory-${lastConnectedAt}`, kind: "notification", method: "federation.peerDirectoryPage",
      protocolVersion: FEDERATION_PROTOCOL_VERSION, sourceInstanceId: "gateway_one", targetInstanceId: "client_one", createdAt: lastConnectedAt,
      params: replacementPages(["outpost-one", "outpost-two"].map(id => ({ id, label: id, role: "client", status: "connected",
        capabilities: ["outpost_host_policy_v1"], lastConnectedAt, permissionRole } satisfies FederationPeerSummary)))[0],
    });
    runtime.applyPeerDirectory(directory(100, "full"));
    expect(snapshots).toEqual([]);
    for (const [connectedAt, role] of [[200, "full"], [200, "contained"], [200, "full"]] as const) {
      const count = snapshots.length;
      runtime.applyPeerDirectory(directory(connectedAt, role));
      runtime.applyPeerDirectory(directory(connectedAt, role));
      expect(snapshots.slice(count)).toEqual([[role, role]]);
    }
  });

  it("publishes peer status changes after installing the full directory", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "client_one";
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    const peerDirectory = (
      id: string,
      peers: Array<{
        id: FederationInstanceId;
        label: string;
      }>,
    ): FederationProtocolEnvelope => ({
      id,
      kind: "notification",
      method: "federation.peerDirectoryPage",
      params: {
        generation: randomUUID(), index: 0, total: 1,
        entries: peers.map((peer) => ({
          ...peer,
          role: peer.id === "gateway_one" ? "gateway" : "client",
          status: "connected",
          capabilities: ["remote_window"],
        })),
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "gateway_one",
      targetInstanceId: "client_one",
      createdAt: 2_000,
    });

    runtime.applyPeerDirectory(peerDirectory("peers-1", [
      { id: "gateway_one", label: "Gateway" },
      { id: "client_m5", label: "M5" },
    ]));

    const visibleSnapshots: FederationInstanceId[][] = [];
    runtime.onPeerStatusChanged(() => {
      visibleSnapshots.push(
        runtime.connectedPeerTargets().map((peer) => peer.target.instanceId),
      );
    });

    runtime.applyPeerDirectory(peerDirectory("peers-2", [
      { id: "gateway_one", label: "Gateway" },
      { id: "client_2018", label: "2018" },
      { id: "client_m5", label: "M5" },
    ]));

    expect(visibleSnapshots).toEqual([
      ["gateway_one", "client_2018", "client_m5"],
    ]);
  });

  it("invalidates remote summaries on peer status transitions", () => {
    const invalidated: Array<string | undefined> = [];
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.remoteThreadSummaryCache = {
      invalidate: (instanceId) => invalidated.push(instanceId),
    };

    const listener = vi.fn();
    runtime.onPeerStatusChanged(listener);

    runtime.publishPeerStatus(
      "owner_one",
      "disconnected",
      "Federation peer connection closed.",
    );
    runtime.publishPeerStatus("owner_one", "connected");
    runtime.publishPeerStatus("owner_one", "connected");

    expect(invalidated).toEqual(["owner_one", "owner_one"]);
    expect(listener.mock.calls).toEqual([["owner_one", "disconnected"], ["owner_one", "connected"]]);
  });

  it.each(["thread/dependencies/updated", "federation/eventStream/changed"] as const)(
    "invalidates a peer's Continue After snapshot before publishing %s to windows",
    async (method) => {
      const runtime = new DesktopFederationRuntime();
      const target = { scope: "remote", instanceId: "owner_one" } as const;
      vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([
        { target, label: "Owner", capabilities: ["thread_dependencies_v1", "turn_control"] },
      ]);
      vi.spyOn(runtime, "remoteTargetSupportsCapability").mockReturnValue(true);
      const manage = vi.fn(async () => ({ dependencies: [] }));
      vi.spyOn(runtime, "remoteBackend").mockReturnValue({ manageThreadDependencies: manage } as never);
      await collectPeerActiveDependencies(runtime);
      expect(manage).toHaveBeenCalledOnce();
      let refreshed: ReturnType<typeof collectPeerActiveDependencies> | undefined;
      runtime.setAgentEventPublisher(() => { refreshed = collectPeerActiveDependencies(runtime); });
      const harness = runtime as unknown as { publishReceivedBackendEvent: (event: AgentEvent) => void };
      harness.publishReceivedBackendEvent({
        backend: "codex", federationTarget: target,
        notification: method === "thread/dependencies/updated"
          ? { method, params: { threadId: "prereq", dependencyId: "wait" } }
          : { method, params: { instanceId: target.instanceId, epoch: "reconnected" } },
      });
      await refreshed;
      expect(manage).toHaveBeenCalledTimes(2);
    },
  );

  it("watches PWFv3 thread_dependencies for remote navigation windows and delivers invalidations", async () => {
    const runtime = new DesktopFederationRuntime();
    const target = { scope: "remote", instanceId: "owner_one" } as const;
    const caps = new Set([
      "event_subscriptions", "thread_navigation", "thread_detail", "thread_dependencies_v1", "turn_control",
    ]);
    vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([
      { target, label: "Owner", capabilities: [...caps] as never },
    ]);
    vi.spyOn(runtime, "remoteTargetSupportsCapability").mockImplementation(
      (_target, cap) => caps.has(cap),
    );
    const manage = vi.fn(async () => ({ dependencies: [] }));
    vi.spyOn(runtime, "remoteBackend").mockReturnValue({ manageThreadDependencies: manage } as never);
    const invalidateCache = vi.fn();
    Object.assign(runtime, { remoteThreadSummaryCache: { invalidate: invalidateCache } });

    const watches = new Map<string, {
      receive: (event: { interest: string }) => void;
      suspend: ReturnType<typeof vi.fn>;
    }>();
    const sessionSignal = new AbortController().signal;
    const client = {
      threadsVersion: 9,
      sessionSignal,
      watchOwner: vi.fn((interest: string, receive: (event: { interest: string }) => void) => {
        const suspend = vi.fn();
        watches.set(interest, { receive, suspend });
        return { suspend, resume: vi.fn(async () => {}) };
      }),
    };
    const published: AgentEvent[] = [];
    runtime.setAgentEventPublisher((event) => published.push(event));
    Object.assign(runtime, {
      application: { client: (peer: string) => (peer === "owner_one" ? client : undefined) },
      ensureLocalInstanceId: () => "viewer_local",
    });

    // Missing thread_dependencies_v1 must not open the watch.
    caps.delete("thread_dependencies_v1");
    runtime.setRemoteWindowEventSubscription(42, "owner_one", [
      "event_subscriptions", "thread_navigation", "thread_detail", "turn_control",
    ]);
    expect(watches.has("thread_dependencies")).toBe(false);

    // Granting thread_dependencies_v1 opens the watch when navigation is subscribed.
    caps.add("thread_dependencies_v1");
    runtime.clearRendererEventSubscriptions(42, "remote-window");
    runtime.setRemoteWindowEventSubscription(42, "owner_one", [
      "event_subscriptions", "thread_navigation", "thread_detail", "thread_dependencies_v1", "turn_control",
    ]);
    const depWatch = watches.get("thread_dependencies");
    expect(depWatch).toBeDefined();

    await collectPeerActiveDependencies(runtime);
    expect(manage).toHaveBeenCalledTimes(1);

    depWatch!.receive({ interest: "thread_dependencies" });
    expect(published).toHaveLength(1);
    const event = published[0]!;
    expect(event).toEqual({
      backend: "codex",
      federationTarget: target,
      notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/dependencies/updated" } },
    });
    expect(invalidateCache).toHaveBeenCalledWith("owner_one", event);
    expect(runtime.rendererWantsRemoteEvent(42, "owner_one", "navigation", event)).toBe(true);
    expect(runtime.rendererWantsRemoteEvent(99, "owner_one", "navigation", event)).toBe(false);
    await collectPeerActiveDependencies(runtime);
    expect(manage).toHaveBeenCalledTimes(2);

    // Closing the remote window suspends the watch.
    runtime.clearRendererEventSubscriptions(42, "remote-window");
    expect(depWatch!.suspend).toHaveBeenCalledOnce();
  });

  it("reports why each connected computer is missing from a paired phone", () => {
    const runtime = new DesktopFederationRuntime();
    const reasons = [
      ["open", 3, undefined], ["list", 3, "read-only"], ["access", 3, "access"], ["update", 3, "update"],
      ["none", 3, "update"], ["none", 1, "protocol"], ["none", undefined, "relayed"],
    ] as const;
    vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue(reasons.map((_, i) => (
      { target: { scope: "remote", instanceId: String(i) }, label: "Computer " + i, capabilities: [] })));
    vi.spyOn(runtime.connectBridge, "contribution").mockImplementation(id => reasons[Number(id)]![0]);
    Object.assign(runtime, { router: { getConnection: (id: string) => {
      const wireVersion = reasons[Number(id)]![1];
      return wireVersion && { wireVersion };
    } } });
    expect(runtime.phoneOmissions()).toEqual(reasons.flatMap(([, , reason], i) => (
      reason ? [{ label: "Computer " + i, reason }] : [])));
  });

  it("invalidates Continue After snapshots on peer status transitions", async () => {
    const runtime = new DesktopFederationRuntime();
    const target = { scope: "remote", instanceId: "owner_one" } as const;
    vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([
      { target, label: "Owner", capabilities: ["thread_dependencies_v1", "turn_control"] },
    ]);
    vi.spyOn(runtime, "remoteTargetSupportsCapability").mockReturnValue(true);
    const manage = vi.fn(async () => ({ dependencies: [] }));
    vi.spyOn(runtime, "remoteBackend").mockReturnValue({ manageThreadDependencies: manage } as never);
    await collectPeerActiveDependencies(runtime);
    (runtime as unknown as RuntimeHarness).publishPeerStatus("owner_one", "disconnected");
    await collectPeerActiveDependencies(runtime);
    expect(manage).toHaveBeenCalledTimes(2);
  });

  function dependencyPeers(viaGateway: boolean) {
    const capabilities: FederationCapability[] = [
      "gateway_relay", "thread_navigation", "navigation_snapshot_deltas", "event_subscriptions",
      "thread_dependencies_v1", "turn_control", "thread_detail",
    ];
    const viewer = new DesktopFederationRuntime();
    const owner = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const gateway = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const harness = viewer as unknown as RuntimeHarness;
    for (const [runtime, id] of [[harness, "viewer_one"], [owner, "owner_one"], [gateway, "gateway_one"]] as const) {
      runtime.localInstanceId = id;
      runtime.router = new FederationRouter({ localInstanceId: id });
    }
    const viewerPeer = viaGateway ? "gateway_one" : "owner_one";
    harness.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    owner.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    harness.router!.registerConnection(createConnection({
      peerId: viewerPeer, capabilities,
      sendEnvelope: (envelope) => viaGateway
        ? gateway.applyEventSubscription(envelope, "viewer_one") : owner.applyEventSubscription(envelope, "viewer_one"),
    }));
    owner.router!.registerConnection(createConnection({
      peerId: viaGateway ? "gateway_one" : "viewer_one", capabilities,
      sendEnvelope: (envelope) => viaGateway
        ? gateway.publishRemoteBackendEvent(envelope, "owner_one") : harness.publishRemoteBackendEvent(envelope, "owner_one"),
    }));
    gateway.router!.registerConnection(createConnection({
      peerId: "owner_one", capabilities,
      sendEnvelope: (envelope) => owner.applyEventSubscription(envelope, "gateway_one"),
    }));
    gateway.router!.registerConnection(createConnection({
      peerId: "viewer_one", capabilities,
      sendEnvelope: (envelope) => harness.publishRemoteBackendEvent(envelope, "gateway_one"),
    }));
    return { viewer, owner, harness, capabilities };
  }

  it.each(["direct-unsequenced", "direct-sequenced", "gateway-sequenced"])(
    "routes only peer turn hints for Continue After over %s", (route) => {
      const { viewer, owner } = dependencyPeers(route === "gateway-sequenced");
      const target = { scope: "remote" as const, instanceId: "owner_one" };
      const thread = { backend: "codex" as const, threadId: "worker" };
      const watches = new RemoteTurnWatches((subscriptions) => viewer.setEventSubscriptions("continue-after-turns", subscriptions));
      if (route !== "direct-unsequenced") {
        viewer.setEventSubscriptions("other-window", [{ sourceInstanceId: target.instanceId,
          eventClasses: ["transcript"], threadSelection: { kind: "threads", threads: [{ ...thread, threadId: "another" }] } }]);
      }
      const wait: ThreadDependency = {
        id: "wait", backend: "codex", threadId: "consumer", status: "waiting", mode: "all", onFailure: "notify",
        createdAt: 1, updatedAt: 1, evidence: [],
        conditions: [{ ...thread, when: "turn_completed", target, turnId: "pinned" }],
      };
      watches.restore([wait]);
      const hints: unknown[] = [];
      viewer.onRemoteBackendEvent((event) => {
        const hint = remoteTurnHint(event);
        if (hint && watches.collect(hint.instanceId, hint.selection)) hints.push(hint);
      });
      for (const method of ["turn/completed", "turn/failed", "turn/cancelled"] as const) {
        for (const threadId of ["another", thread.threadId]) {
          const common = { threadId, turnId: "pinned" };
          const notification: AgentEvent["notification"] = method === "turn/completed"
            ? { method, params: { ...common, turn: { id: "pinned", status: "completed", output: [] } } }
            : method === "turn/failed"
              ? { method, params: { ...common, turn: { id: "pinned", status: "failed", error: { message: "Stopped" } } } }
              : { method, params: { ...common, turn: { id: "pinned", status: "cancelled" } } };
          owner.forwardLocalBackendEvent({ backend: thread.backend, notification });
        }
      }
      expect(hints).toEqual(Array(3).fill({ instanceId: target.instanceId, selection: thread }));
      const parent = { ...thread, threadId: "tray" };
      watches.setAncestors(wait.conditions[0]!, [parent]);
      watches.flush();
      hints.length = 0;
      for (const threadId of ["unrelated", parent.threadId]) {
        owner.forwardLocalBackendEvent({ backend: parent.backend, notification: {
          method: "thread/settled/updated", params: { threadId, settledAt: 42 },
        } });
      }
      expect(hints).toEqual([{ instanceId: target.instanceId, selection: { roots: [parent] } }]);
    },
  );

  it.each([false, true])("keeps peer waits equal to their owner after navigation-only dependency events (gateway=%s)", async (viaGateway) => {
    const { viewer, owner, harness, capabilities } = dependencyPeers(viaGateway);
    harness.setEventSubscriptions("sidebar", [{
      sourceInstanceId: "owner_one", eventClasses: ["navigation"], threadSelection: { kind: "all" },
    }]);
    const target = { scope: "remote", instanceId: "owner_one" } as const;
    let ownerWaits: ThreadDependency[] = [];
    const manage = vi.fn(async () => ({ dependencies: ownerWaits }));
    vi.spyOn(viewer, "connectedPeerTargets").mockReturnValue([{ target, label: "Owner", capabilities }]);
    vi.spyOn(viewer, "remoteTargetSupportsCapability").mockReturnValue(true);
    vi.spyOn(viewer, "remoteBackend").mockReturnValue({ manageThreadDependencies: manage } as never);
    expect(await collectPeerActiveDependencies(viewer)).toEqual([]);
    const published: AgentEvent[] = [];
    viewer.setAgentEventPublisher((event) => published.push(event));
    const wait: ThreadDependency = {
      id: "wait", backend: "codex", threadId: "consumer", status: "waiting", mode: "all", onFailure: "wait",
      createdAt: 1, updatedAt: 1, evidence: [],
      conditions: [{ backend: "codex", threadId: "prereq", when: "marked_done", target: { scope: "remote", instanceId: "viewer_one" } }],
    };
    // The owner is the oracle: creation appears immediately, cancellation
    // disappears immediately, even though no transcript event is delivered.
    for (const current of [[wait], []]) {
      ownerWaits = current;
      owner.forwardLocalBackendEvent({ backend: "codex", notification: {
        method: "thread/dependencies/updated", params: { threadId: "consumer", dependencyId: wait.id },
      } });
      expect(published.at(-1)?.notification).toMatchObject({
        method: "navigation/invalidated", params: { sourceMethod: "thread/dependencies/updated" },
      });
      const expected = ownerWaits.map((dependency) => ({ dependency, owner: target }));
      expect(await collectPeerActiveDependencies(viewer)).toEqual(expected);
      expect((await appendPeerDependents({ dependencies: [] }, { backend: "codex", threadId: "prereq" }, "viewer_one", viewer)).peerDependents ?? []).toEqual(expected);
    }
    expect(published.map((event) => event.notification.method)).toEqual(["navigation/invalidated", "navigation/invalidated"]);
    expect(manage).toHaveBeenCalledTimes(3);
  });

  it("propagates advertised viewer disconnects and reconnects to remote PTY sessions", () => {
    const connected: FederationInstanceId[] = [];
    const disconnected: FederationInstanceId[] = [];
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "owner_one";
    runtime.ptyService = {
      notifyPeerConnected: (peerId) => connected.push(peerId),
      notifyPeerDisconnected: (peerId) => disconnected.push(peerId),
    };
    const directory = (
      id: string,
      status?: "connected" | "disconnected",
    ): FederationProtocolEnvelope => ({
      id,
      kind: "notification",
      method: "federation.peerDirectoryPage",
      params: {
        generation: randomUUID(), index: 0, total: 1,
        entries: status
          ? [{
              id: "viewer_one",
              label: "Viewer",
              role: "client",
              status,
              capabilities: ["remote_pty"],
            }]
          : [],
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "gateway_one",
      targetInstanceId: "owner_one",
      createdAt: 2_000,
    });

    runtime.applyPeerDirectory(directory("peers-1", "connected"));
    expect(connected).toEqual(["viewer_one"]);
    runtime.applyPeerDirectory(directory("peers-2", "disconnected"));
    expect(disconnected).toEqual(["viewer_one"]);
    runtime.applyPeerDirectory(directory("peers-3", "connected"));
    expect(connected).toEqual(["viewer_one", "viewer_one"]);
    runtime.applyPeerDirectory(directory("peers-4"));
    expect(disconnected).toEqual(["viewer_one", "viewer_one"]);
  });

  it("disconnects every relayed PTY viewer when the upstream gateway closes", () => {
    const disconnected: FederationInstanceId[] = [];
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "owner_one";
    runtime.ptyService = {
      notifyPeerConnected: () => undefined,
      notifyPeerDisconnected: (peerId) => disconnected.push(peerId),
    };
    runtime.remotePeerDirectory.set("viewer_one", {
      id: "viewer_one",
      label: "Viewer",
      role: "client",
      status: "connected",
      capabilities: ["remote_pty"],
    });

    runtime.disconnectAdvertisedPeers("Gateway disconnected.");

    expect(disconnected).toEqual(["viewer_one"]);
  });

  it("records a successful client session and preserves its timing", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const audits: Array<{
      peerId?: FederationInstanceId;
      sessionId?: string;
      kind: string;
      createdAt: number;
      detail?: string;
    }> = [];
    runtime.localInstanceId = "client_one";
    runtime.remotePeerDirectory.set("gateway_one", {
      id: "gateway_one",
      label: "Mac Mini",
      role: "gateway",
      status: "connected",
      capabilities: ["remote_window"],
    });
    runtime.store = () => ({
      appendAudit: (entry) => audits.push(entry),
      getPeer: () => undefined,
      listPeers: () => [],
    });

    runtime.recordClientConnection({
      gatewayInstanceId: "gateway_one",
      gatewayUrl: "ws://192.168.6.163:47830",
      client: {
        sessionId: "session:gateway_one",
        capabilities: ["remote_window", "thread_navigation"],
        sendEnvelope: () => undefined,
        close: () => undefined,
      },
      connectionMode: "reconnect",
      connectedAt: 5_000,
    });

    expect([...runtime.remotePeerDirectory.values()]).toMatchObject([
      {
        id: "gateway_one",
        label: "Mac Mini",
        status: "connected",
        endpoint: "ws://192.168.6.163:47830",
        lastConnectedAt: 5_000,
        lastActivityAt: 5_000,
      },
    ]);
    expect(audits).toEqual([
      {
        peerId: "gateway_one",
        sessionId: "session:gateway_one",
        kind: "connected",
        createdAt: 5_000,
        detail: "reconnect",
      },
    ]);

    runtime.applyPeerDirectory({
      id: "peers-1",
      kind: "notification",
      method: "federation.peerDirectoryPage",
      params: {
        generation: randomUUID(), index: 0, total: 1,
        entries: [
          {
            id: "gateway_one",
            label: "Mac Mini",
            role: "gateway",
            status: "connected",
            capabilities: ["remote_window", "thread_navigation"],
          },
        ],
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "gateway_one",
      targetInstanceId: "client_one",
      createdAt: 5_001,
    });

    expect([...runtime.remotePeerDirectory.values()]).toMatchObject([
      {
        id: "gateway_one",
        lastConnectedAt: 5_000,
        lastActivityAt: 5_000,
      },
    ]);
  });

  it("marks gateway-advertised routes disconnected when the gateway closes", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const publishedEvents: AgentEvent[] = [];
    runtime.localInstanceId = "client_one";
    runtime.setAgentEventPublisher((event) => publishedEvents.push(event));
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    runtime.applyPeerDirectory({
      id: "peers-1",
      kind: "notification",
      method: "federation.peerDirectoryPage",
      params: {
        generation: randomUUID(), index: 0, total: 1,
        entries: [
          {
            id: "gateway_one",
            label: "Studio",
            role: "gateway",
            status: "connected",
            capabilities: ["gateway_relay"],
          },
          {
            id: "client_two",
            label: "Laptop",
            role: "client",
            status: "connected",
            capabilities: ["thread_detail"],
          },
        ],
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "gateway_one",
      targetInstanceId: "client_one",
      createdAt: 2_000,
    });

    runtime.disconnectAdvertisedPeers("Gateway transport closed.");

    expect(runtime.visiblePeers()).toMatchObject([
      {
        id: "gateway_one",
        status: "disconnected",
        unavailableReason: "Gateway transport closed.",
      },
      {
        id: "client_two",
        status: "disconnected",
        unavailableReason: "Gateway transport closed.",
      },
    ]);
    expect(runtime.connectedPeerTargets()).toEqual([]);
    expect(
      publishedEvents.map((event) => ({
        target: event.federationTarget,
        notification: event.notification,
      })),
    ).toMatchObject([
      {
        target: { scope: "remote", instanceId: "gateway_one" },
        notification: {
          method: "federation/peerStatus/changed",
          params: { instanceId: "gateway_one", status: "connected" },
        },
      },
      {
        target: { scope: "remote", instanceId: "client_two" },
        notification: {
          method: "federation/peerStatus/changed",
          params: { instanceId: "client_two", status: "connected" },
        },
      },
      {
        target: { scope: "remote", instanceId: "gateway_one" },
        notification: {
          method: "federation/peerStatus/changed",
          params: {
            instanceId: "gateway_one",
            status: "disconnected",
            unavailableReason: "Gateway transport closed.",
          },
        },
      },
      {
        target: { scope: "remote", instanceId: "client_two" },
        notification: {
          method: "federation/peerStatus/changed",
          params: {
            instanceId: "client_two",
            status: "disconnected",
            unavailableReason: "Gateway transport closed.",
          },
        },
      },
    ]);
  });

  it("falls back to the gateway when a client targets a sibling peer", () => {
    const sentToGateway: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "client_one" });
    router.registerConnection(
      createConnection({
        peerId: "gateway_one",
        capabilities: ["gateway_relay"],
        sendEnvelope: (envelope) => sentToGateway.push(envelope),
      }),
    );
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.gatewayInstanceId = "gateway_one";
    runtime.localInstanceId = "client_one";
    runtime.router = router;

    const request: FederationProtocolEnvelope = {
      id: "request-1",
      kind: "request",
      method: "backend.listThreads",
      params: {},
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "client_one",
      targetInstanceId: "client_two",
      createdAt: 2_000,
    };

    runtime.sendEnvelopeToTarget("client_two", request);

    expect(sentToGateway).toEqual([request]);
  });

  it("classifies a missing route as expected peer unavailability", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.gatewayInstanceId = "gateway_one";
    runtime.localInstanceId = "client_one";
    runtime.router = new FederationRouter({ localInstanceId: "client_one" });
    const request: FederationProtocolEnvelope = {
      id: "request-unavailable",
      kind: "request",
      method: "backend.listThreads",
      params: {},
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "client_one",
      targetInstanceId: "client_two",
      createdAt: 2_000,
    };

    expect(() => runtime.sendEnvelopeToTarget("client_two", request)).toThrow(
      FederationPeerUnavailableError,
    );
    try {
      runtime.sendEnvelopeToTarget("client_two", request);
    } catch (error) {
      expect(error).toMatchObject({
        code: FEDERATION_PEER_UNAVAILABLE_ERROR_CODE,
        instanceId: "client_two",
      });
    }
  });

  it("resolves sibling RPC responses received from the gateway transport", async () => {
    const sentToGateway: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "client_one",
      trustedRelayPeerId: "gateway_one",
    });
    router.registerConnection(
      createConnection({
        peerId: "gateway_one",
        capabilities: ["gateway_relay"],
        sendEnvelope: (envelope) => sentToGateway.push(envelope),
      }),
    );
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.gatewayInstanceId = "gateway_one";
    runtime.localInstanceId = "client_one";
    runtime.router = router;

    const pending = runtime.remoteBackend({
      scope: "remote",
      instanceId: "client_two",
    }).resolveThread({ backend: "codex", threadId: "thread-1" });
    const request = sentToGateway[0]!;

    await runtime.receiveEnvelope(
      {
        id: "response-1",
        kind: "response",
        requestId: request.id,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "client_two",
        targetInstanceId: "client_one",
        createdAt: 2_000,
        hopCount: 1,
        result: { thread: { source: "codex", id: "thread-1", linkedDirectories: [] } },
      },
      "gateway_one",
    );

    await expect(pending).resolves.toEqual({
      thread: { source: "codex", id: "thread-1", linkedDirectories: [] },
    });
  });

  it("keeps connected peers idle until they subscribe to backend events", () => {
    const forwarded: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(
      createConnection({
        peerId: "client_one",
        capabilities: [
          "remote_window",
          "thread_navigation",
          "event_subscriptions",
        ],
        sendEnvelope: (envelope) => forwarded.push(envelope),
      }),
    );
    router.registerConnection(
      createConnection({
        peerId: "limited_peer",
        capabilities: ["messaging_route"],
        sendEnvelope: (envelope) => forwarded.push(envelope),
      }),
    );
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;

    runtime.forwardLocalBackendEvent({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "in_progress" },
          turnId: "turn-1",
        },
      },
    } as AgentEvent);

    expect(forwarded).toEqual([]);
  });

  it.each([false, true])("forwards only events matching a sparse thread subscription (transcript=%s)", (includeTranscript) => {
    const forwarded: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "owner_one" });
    router.registerConnection(createConnection({
      peerId: "viewer_one",
      capabilities: [
        "thread_navigation",
        "navigation_snapshot_deltas",
        "event_subscriptions",
        ...(includeTranscript ? ["thread_detail" as const] : []),
      ],
      sendEnvelope: (envelope) => forwarded.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "owner_one";
    runtime.router = router;
    applyEventSubscription({
      runtime,
      sourceInstanceId: "owner_one",
      subscriberInstanceId: "viewer_one",
      eventClasses: includeTranscript ? ["navigation", "transcript"] : ["navigation"],
      threadSelection: {
        kind: "threads",
        threads: [{ backend: "codex", threadId: "thread-1" }],
      },
    });

    for (const threadId of ["thread-2", "thread-1"]) {
      runtime.forwardLocalBackendEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId,
            turn: { id: `turn:${threadId}`, status: "in_progress" },
            turnId: `turn:${threadId}`,
          },
        },
      } as AgentEvent);
    }
    const incomingWork = {
      recipientTitle: "Recipient", omittedMessageCount: 0,
      messages: [{ origin: { kind: "agent" as const, sourceThread: { backend: "codex" as const, threadId: "sender", title: "Sender", instanceId: "owner_one" } }, preview: "Check the evidence." }],
    };
    for (const threadId of ["thread-2", "thread-1"]) runtime.forwardLocalBackendEvent({
      backend: "codex", notification: { method: "thread/incomingWork", params: {
        threadId, turnId: "turn-1", deliveryId: "handoff-1", incomingWork,
      } },
    });
    runtime.forwardLocalBackendEvent({
      backend: "codex",
      notification: {
        method: "pullRequest/status/updated",
        params: { prKey: "github.com/pwrdrvr/pwragent#1515" },
      },
    } as AgentEvent);

    expect(forwarded).toHaveLength(includeTranscript ? 4 : 2);
    expect(forwarded[0]).toMatchObject({
      params: {
        notification: { params: { threadId: "thread-1" } },
      },
    });
    const workEvents = forwarded.filter((envelope) =>
      "params" in envelope && (envelope.params as { notification?: { method?: string } }).notification?.method === "thread/incomingWork");
    if (includeTranscript) expect(workEvents).toMatchObject([{ params: { notification: {
      method: "thread/incomingWork", params: { threadId: "thread-1", turnId: "turn-1", deliveryId: "handoff-1", incomingWork },
    } } }]);
    else expect(workEvents).toEqual([]);
    expect(forwarded.at(-1)).toMatchObject({
      params: { notification: { method: "navigation/invalidated", params: { sourceMethod: "pullRequest/status/updated" } } },
    });
  });

  it("keeps pending starts local even with an all-threads transcript subscription", () => {
    const forwarded: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "owner_one" });
    router.registerConnection(createConnection({
      peerId: "viewer_one", capabilities: ["thread_navigation", "thread_detail", "event_subscriptions"],
      sendEnvelope: (envelope) => forwarded.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "owner_one";
    runtime.router = router;
    applyEventSubscription({ runtime, sourceInstanceId: "owner_one", subscriberInstanceId: "viewer_one",
      eventClasses: ["navigation", "transcript"], threadSelection: { kind: "all" } });

    runtime.forwardLocalBackendEvent({ backend: "codex", notification: { method: "thread/start/pending", params: {
      phase: "starting", start: { startId: "local-start", backend: "codex", title: "Local start", submittedAt: 1000 },
    } } });
    runtime.forwardLocalBackendEvent({ backend: "codex", notification: { method: "factory/reviewCoverage/updated", params: {
      projectKey: "directory:/example/aster", prKey: "github.com/northwind-labs/aster#10", prNumber: 10,
    } } });
    runtime.forwardLocalBackendEvent({ backend: "codex", notification: { method: "thread/started", params: {
      threadId: "created-thread",
    } } });
    expect(forwarded.length).toBeGreaterThan(0);
    expect(forwarded).not.toContainEqual(expect.objectContaining({
      params: expect.objectContaining({ notification: expect.objectContaining({ method: "thread/start/pending" }) }),
    }));
    expect(forwarded).not.toContainEqual(expect.objectContaining({
      params: expect.objectContaining({ notification: expect.objectContaining({ method: "factory/reviewCoverage/updated" }) }),
    }));
  });

  it("tells a navigation viewer to re-read a project when its Forge Automation changes", () => {
    const forwarded: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "owner_one" });
    router.registerConnection(createConnection({
      peerId: "viewer_one",
      capabilities: ["thread_navigation", "event_subscriptions"],
      sendEnvelope: (envelope) => forwarded.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "owner_one";
    runtime.router = router;
    applyEventSubscription({
      runtime,
      sourceInstanceId: "owner_one",
      subscriberInstanceId: "viewer_one",
      eventClasses: ["navigation"],
      threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "thread-1" }] },
    });

    runtime.forwardLocalBackendEvent({
      backend: "codex",
      notification: {
        method: "directory/forgeAutomation/updated",
        params: { directoryKey: "directory:/repo", automation: null },
      },
    } as AgentEvent);

    // The viewer re-reads the owner's rows, which carry the stored settings.
    // The project's key lets it skip the read when no held row is in it.
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toMatchObject({
      params: { notification: {
        method: "navigation/invalidated",
        params: { sourceMethod: "directory/forgeAutomation/updated", directoryKey: "directory:/repo" },
      } },
    });
  });

  it("replaces viewer subscriptions when retargeted and unsubscribes on close", () => {
    const sentToOne: FederationProtocolEnvelope[] = [];
    const sentToTwo: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "viewer_one" });
    router.registerConnection(createConnection({
      peerId: "owner_one",
      capabilities: [
        "thread_navigation",
        "event_subscriptions",
      ],
      sendEnvelope: (envelope) => sentToOne.push(envelope),
    }));
    router.registerConnection(createConnection({
      peerId: "owner_two",
      capabilities: ["thread_detail", "event_subscriptions"],
      sendEnvelope: (envelope) => sentToTwo.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.router = router;

    runtime.setEventSubscriptions("renderer:7", [{
      sourceInstanceId: "owner_one",
      eventClasses: ["navigation"],
    }]);
    runtime.setEventSubscriptions("renderer:7", [{
      sourceInstanceId: "owner_two",
      eventClasses: ["transcript"],
    }]);
    runtime.setEventSubscriptions("renderer:7", []);

    expect(sentToOne.map((envelope) =>
      envelope.kind === "notification" ? envelope.params : undefined
    )).toEqual([
      { eventClasses: ["navigation"] },
      { eventClasses: [] },
    ]);
    expect(sentToTwo.map((envelope) =>
      envelope.kind === "notification" ? envelope.params : undefined
    )).toEqual([
      { eventClasses: ["transcript"], eventStream: { protocol: 1, subscriptionId: expect.any(String), fileChangeDeltaParts: true, planStepChanges: true } },
      { eventClasses: [] },
    ]);
  });

  it.each([false, true])("unions sparse subscriptions independently of snapshot transport (V2=%s)", (modern) => {
    const sent: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "viewer_one" });
    router.registerConnection(createConnection({
      peerId: "owner_one",
      capabilities: [
        "thread_navigation",
        ...(modern ? [] : ["navigation_snapshot_deltas" as const]),
        "event_subscriptions",
      ],
      sendEnvelope: (envelope) => sent.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.router = router;
    if (modern) router.getConnection("owner_one")!.navigationQueryProtocol = 2;

    runtime.setEventSubscriptions("messaging", [{
      sourceInstanceId: "owner_one",
      eventClasses: ["navigation"],
      threadSelection: {
        kind: "threads",
        threads: [{ backend: "codex", threadId: "thread-2" }],
      },
    }]);
    runtime.setEventSubscriptions("pins", [{
      sourceInstanceId: "owner_one",
      eventClasses: ["navigation"],
      threadSelection: {
        kind: "threads",
        threads: [{ backend: "codex", threadId: "thread-1" }],
      },
    }]);
    runtime.setRendererEventSubscriptions(7, "remote-window", [{
      sourceInstanceId: "owner_one",
      eventClasses: ["navigation"],
      threadSelection: { kind: "all" },
    }]);
    runtime.clearRendererEventSubscriptions(7, "remote-window");

    const params = sent.map((envelope) =>
      envelope.kind === "notification" ? envelope.params : undefined
    );
    expect(params.at(1)).toEqual({
      eventClasses: ["navigation"],
      threadSelection: {
        kind: "threads",
        threads: [
          { backend: "codex", threadId: "thread-1" },
          { backend: "codex", threadId: "thread-2" },
        ],
      },
    });
    expect(params.at(2)).toEqual({
      eventClasses: ["navigation"],
      threadSelection: { kind: "all" },
    });
    expect(params.at(3)).toEqual(params.at(1));
  });

  it.each([false, true])("delivers To-do invalidations to mounted and remote viewers through the owner route (gateway=%s)", (viaGateway) => {
    const capabilities: FederationCapability[] = ["gateway_relay", "thread_navigation", "thread_detail", "event_subscriptions", "thread_todos"];
    const ownerRuntime = new DesktopFederationRuntime();
    const owner = ownerRuntime as unknown as RuntimeHarness;
    const viewer = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const gateway = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    for (const [runtime, id] of [[viewer, "viewer_one"], [owner, "owner_one"], [gateway, "gateway_one"]] as const) {
      runtime.localInstanceId = id;
      runtime.router = new FederationRouter({ localInstanceId: id });
    }
    viewer.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    owner.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    const received = vi.fn();
    viewer.onRemoteBackendEvent(received);
    viewer.router!.registerConnection(createConnection({
      peerId: viaGateway ? "gateway_one" : "owner_one", capabilities,
      sendEnvelope: (envelope) => {
        if (viaGateway) gateway.applyEventSubscription(envelope, "viewer_one");
        else owner.applyEventSubscription(envelope, "viewer_one");
      },
    }));
    owner.router!.registerConnection(createConnection({
      peerId: viaGateway ? "gateway_one" : "viewer_one", capabilities,
      sendEnvelope: (envelope) => {
        if (viaGateway) gateway.publishRemoteBackendEvent(envelope, "owner_one");
        else viewer.publishRemoteBackendEvent(envelope, "owner_one");
      },
    }));
    gateway.router!.registerConnection(createConnection({ peerId: "owner_one", capabilities,
      sendEnvelope: (envelope) => owner.applyEventSubscription(envelope, "gateway_one") }));
    gateway.router!.registerConnection(createConnection({ peerId: "viewer_one", capabilities,
      sendEnvelope: (envelope) => viewer.publishRemoteBackendEvent(envelope, "gateway_one") }));
    viewer.setEventSubscriptions("mounted", [{ sourceInstanceId: "owner_one", eventClasses: ["navigation"],
      threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "mounted" }] } }]);
    ownerRuntime.publishThreadTodosChanged({ backend: "codex", threadId: "unmounted", at: 1 });
    expect(received).not.toHaveBeenCalled();
    ownerRuntime.publishThreadTodosChanged({ backend: "codex", threadId: "mounted", at: 2 });
    expect(received).toHaveBeenLastCalledWith(expect.objectContaining({
      federationTarget: { scope: "remote", instanceId: "owner_one" },
      notification: { method: "thread/todos/changed", params: { backend: "codex", threadId: "mounted", at: 2 } },
    }));
    viewer.setEventSubscriptions("remote-window", [{ sourceInstanceId: "owner_one", eventClasses: ["navigation"], threadSelection: { kind: "all" } }]);
    ownerRuntime.publishThreadTodosChanged({ backend: "codex", threadId: "unmounted", at: 3 });
    expect(received).toHaveBeenCalledTimes(2);
    ownerRuntime.publishThreadTodosChanged({ at: 4 });
    expect(received).toHaveBeenCalledTimes(3);
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])("delivers question dismissals to thread-detail viewers (gateway=%s, pending-request control=%s)", (viaGateway, pendingRequestControl) => {
    const capabilities: FederationCapability[] = ["gateway_relay", "thread_detail", "event_subscriptions", "operator_questions",
      ...(pendingRequestControl ? ["pending_request_control" as const] : []),
    ];
    const ownerRuntime = new DesktopFederationRuntime();
    const owner = ownerRuntime as unknown as RuntimeHarness;
    const viewer = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const gateway = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    for (const [runtime, id] of [[viewer, "viewer_one"], [owner, "owner_one"], [gateway, "gateway_one"]] as const) {
      runtime.localInstanceId = id;
      runtime.router = new FederationRouter({ localInstanceId: id });
    }
    viewer.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    owner.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    const received = vi.fn();
    viewer.onRemoteBackendEvent(received);
    viewer.router!.registerConnection(createConnection({ peerId: viaGateway ? "gateway_one" : "owner_one", capabilities,
      sendEnvelope: (envelope) => {
        if (viaGateway) gateway.applyEventSubscription(envelope, "viewer_one");
        else owner.applyEventSubscription(envelope, "viewer_one");
      },
    }));
    owner.router!.registerConnection(createConnection({ peerId: viaGateway ? "gateway_one" : "viewer_one", capabilities,
      sendEnvelope: (envelope) => {
        if (viaGateway) gateway.publishRemoteBackendEvent(envelope, "owner_one");
        else viewer.publishRemoteBackendEvent(envelope, "owner_one");
      },
    }));
    gateway.router!.registerConnection(createConnection({ peerId: "owner_one", capabilities,
      sendEnvelope: (envelope) => owner.applyEventSubscription(envelope, "gateway_one") }));
    gateway.router!.registerConnection(createConnection({ peerId: "viewer_one", capabilities,
      sendEnvelope: (envelope) => viewer.publishRemoteBackendEvent(envelope, "gateway_one") }));
    viewer.setEventSubscriptions("question", [{ sourceInstanceId: "owner_one", eventClasses: ["transcript"],
      threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "mounted" }] } }]);
    // Transcript subscription setup announces its initial stream baseline.
    received.mockClear();
    ownerRuntime.publishOperatorQuestionsChanged({ backend: "codex", threadId: "unmounted" });
    expect(received).not.toHaveBeenCalled();
    ownerRuntime.publishOperatorQuestionsChanged({ backend: "codex", threadId: "mounted" });
    expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      federationTarget: { scope: "remote", instanceId: "owner_one" },
      notification: { method: "thread/operatorQuestions/changed", params: { backend: "codex", threadId: "mounted" } },
    }));
    owner.forwardLocalBackendEvent({ backend: "codex", notification: {
      method: "item/tool/requestUserInput", params: { threadId: "mounted", requestId: "prompt-1", questions: [] },
    } });
    expect(received).toHaveBeenCalledTimes(1);
    received.mockClear();
    ownerRuntime.publishThreadTodosChanged({ backend: "codex", threadId: "unmounted", at: 1 });
    ownerRuntime.publishOperatorRequestsChanged({ reason: "questions", backend: "codex", threadId: "unmounted" });
    expect(received).not.toHaveBeenCalled();
    ownerRuntime.publishThreadTodosChanged({ backend: "codex", threadId: "mounted", at: 2 });
    ownerRuntime.publishOperatorRequestsChanged({ reason: "questions", backend: "codex", threadId: "mounted" });
    ownerRuntime.publishThreadTodosChanged({ at: 3 });
    ownerRuntime.publishOperatorRequestsChanged({ reason: "seen" });
    expect(received.mock.calls.map(([event]) => event.notification.method)).toEqual([
      "thread/todoDetails/changed", "thread/operatorRequestDetails/changed", "thread/todoDetails/changed", "thread/operatorRequestDetails/changed",
    ]);
  });

  it("does not read pending approvals without pending-request control and requires the queue feature", async () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness;
    harness.localInstanceId = "viewer";
    harness.router = new FederationRouter({ localInstanceId: "viewer" });
    const send = vi.fn();
    const target = { scope: "remote" as const, instanceId: "owner" };
    const listPeers = vi.fn(() => []);
    harness.store = () => ({ listPeers, getPeer: () => undefined });
    harness.router.registerConnection(createConnection({ peerId: "owner", capabilities: ["thread_detail", "operator_requests"], sendEnvelope: send }));
    await expect(runtime.requestOperatorQuestionOperation(target, "listPending", {})).resolves.toEqual([]);
    await expect(runtime.requestOperatorQuestionOperation(target, "listPending", {
      backend: "codex", threadId: "first", batchThreads: [{ backend: "codex", threadId: "second" }],
    })).resolves.toEqual({ batch: "complete", value: [] });
    expect(listPeers).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    harness.router.registerConnection(createConnection({ peerId: "owner", capabilities: ["thread_detail", "turn_control", "operator_questions"], sendEnvelope: send }));
    await expect(runtime.requestOperatorQuestionOperation(target, "list", {})).resolves.toMatchObject({
      questions: [], serverRequests: [], seenKeys: [],
      unavailableInstances: [{ instanceId: "owner", reason: "unsupported" }],
    });
    await expect(runtime.requestOperatorQuestionOperation(target, "reply", { backend: "codex", threadId: "thread", input: [] }))
      .rejects.toThrow("Update that PwrAgent instance.");
    expect(send).not.toHaveBeenCalled();
  });

  it("distinguishes disconnected To-do owners from connected owners without queue support", async () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness;
    harness.localInstanceId = "viewer";
    harness.router = new FederationRouter({ localInstanceId: "viewer" });
    harness.store = () => ({ listPeers: () => [], getPeer: () => undefined });
    const target = { scope: "remote" as const, instanceId: "owner" };
    const send = vi.fn();
    // Remembered capabilities are not evidence of a live connection.
    harness.remotePeerDirectory.set("owner", {
      id: "owner", label: "Studio Mac", status: "disconnected", capabilities: ["thread_todos", "operator_requests"],
    });
    for (const response of [await runtime.requestThreadTodoOperation(target, "listTodos", {}),
      await runtime.requestOperatorQuestionOperation(target, "list", {})]) {
      if ("batch" in response) throw new Error("Ordinary queue reads must preserve the original response shape");
      expect(response.unavailableInstances).toMatchObject([{ instanceId: "owner", label: expect.stringContaining("Studio Mac"), reason: "disconnected" }]);
      expect(response.errors).toBeUndefined();
    }
    harness.router.registerConnection(createConnection({ peerId: "owner", capabilities: ["thread_detail"], sendEnvelope: send }));
    expect((await runtime.requestThreadTodoOperation(target, "listTodos", {})).unavailableInstances)
      .toMatchObject([{ instanceId: "owner", reason: "unsupported" }]);
    await expect(runtime.requestOperatorQuestionOperation(target, "list", {})).resolves.toMatchObject({
      unavailableInstances: [{ instanceId: "owner", reason: "unsupported" }],
    });
    await expect(runtime.requestThreadTodoOperation(target, "resolveTodo", { id: "card", status: "done" }))
      .rejects.toThrow("does not support To-dos");
    expect(send).not.toHaveBeenCalled();
  });

  describe("plan cards for a thread started on a peer", () => {
    const target = { scope: "remote" as const, instanceId: "owner" };
    const plan = { backend: "codex" as const, threadId: "child", title: "Smoke test", items: ["Run lint"] };

    // direct: a live connection to the owner. relayed: a connected peer
    // summary, as a gateway reports one. remembered: a disconnected summary.
    function viewerOf(capabilities: FederationCapability[], route: "direct" | "relayed" | "remembered" = "direct") {
      const runtime = new DesktopFederationRuntime();
      const harness = runtime as unknown as RuntimeHarness;
      harness.localInstanceId = "viewer";
      harness.router = new FederationRouter({ localInstanceId: "viewer" });
      harness.store = () => ({ listPeers: () => [], getPeer: () => undefined });
      const sent: FederationProtocolEnvelope[] = [];
      if (route === "direct") {
        harness.router.registerConnection(createConnection({
          peerId: "owner", capabilities, sendEnvelope: (envelope) => sent.push(envelope),
        }));
      } else {
        harness.remotePeerDirectory.set("owner", {
          id: "owner", label: "win-lab", status: route === "relayed" ? "connected" : "disconnected", capabilities,
        });
      }
      return { runtime, harness, sent };
    }

    it("sends raisePlan to an owner that advertises To-dos and plan cards", async () => {
      const { runtime, harness, sent } = viewerOf(["thread_detail", "turn_control", "thread_todos", "thread_todo_plan"]);
      expect(runtime.remotePeerSupportsTodoPlan(target)).toBe(true);
      const pending = runtime.requestThreadTodoOperation(target, "raisePlan", plan);
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toMatchObject({ method: "threadTodos.raisePlan", params: plan, targetInstanceId: "owner" });
      const todo = { id: "plan-card", key: "plan" };
      await harness.receiveEnvelope({
        id: "response-plan", kind: "response", requestId: sent[0]!.id,
        protocolVersion: FEDERATION_PROTOCOL_VERSION, sourceInstanceId: "owner", targetInstanceId: "viewer",
        createdAt: 2_000, hopCount: 0, result: { todo },
      }, "owner");
      await expect(pending).resolves.toEqual({ todo });
    });

    it("sends an owner without plan cards nothing, and names the missing capability", async () => {
      const { runtime, sent } = viewerOf(["thread_detail", "turn_control", "thread_todos"]);
      expect(runtime.remotePeerSupportsTodoPlan(target)).toBe(false);
      await expect(runtime.requestThreadTodoOperation(target, "raisePlan", plan))
        .rejects.toThrow("does not support plan cards");
      expect(sent).toEqual([]);
    });

    it("never sends a message override to an older owner that would start a thread instead", async () => {
      const { runtime, sent } = viewerOf(["thread_detail", "turn_control", "thread_todos", "thread_todo_dispatch_target"]);
      await expect(runtime.requestThreadTodoOperation(target, "runAction", {
        id: "card", messageTarget: { backend: "codex", threadId: "existing-owner" },
      })).rejects.toThrow("Update the card's PwrAgent owner");
      expect(sent).toEqual([]);
    });

    it("never sends a placement pick to an older owner that would nest the thread anyway", async () => {
      const older = viewerOf(["thread_detail", "turn_control", "thread_todos", "thread_todo_dispatch_target"]);
      await expect(older.runtime.requestThreadTodoOperation(target, "runAction", { id: "card", placement: "top_level" }))
        .rejects.toThrow("choose where the new thread is filed");
      expect(older.sent).toEqual([]);
      // The same owner still starts a card that carries no pick.
      void older.runtime.requestThreadTodoOperation(target, "runAction", { id: "card" }).catch(() => undefined);
      await vi.waitFor(() => expect(older.sent).toHaveLength(1));

      const current = viewerOf(["thread_detail", "turn_control", "thread_todos", "thread_todo_placement"]);
      void current.runtime.requestThreadTodoOperation(target, "runAction", { id: "card", placement: "top_level" }).catch(() => undefined);
      await vi.waitFor(() => expect(current.sent).toHaveLength(1));
      expect(current.sent[0]).toMatchObject({ method: "threadTodos.runAction", params: { id: "card", placement: "top_level" } });

      // An owner without siblings would drop a sibling pick and nest the thread.
      await expect(current.runtime.requestThreadTodoOperation(target, "runAction", { id: "card", placement: "sibling" }))
        .rejects.toThrow("start a sibling thread");
      expect(current.sent).toHaveLength(1);
      const siblings = viewerOf(["thread_detail", "turn_control", "thread_todos", "thread_todo_placement", "thread_todo_placement_sibling"]);
      void siblings.runtime.requestThreadTodoOperation(target, "runAction", { id: "card", placement: "sibling" }).catch(() => undefined);
      await vi.waitFor(() => expect(siblings.sent).toHaveLength(1));
      expect(siblings.sent[0]).toMatchObject({ params: { id: "card", placement: "sibling" } });

      // A disconnected owner is reported as disconnected, not as outdated.
      const offline = viewerOf(["thread_detail", "turn_control", "thread_todos", "thread_todo_placement"], "remembered");
      await expect(offline.runtime.requestThreadTodoOperation(target, "runAction", { id: "card", placement: "top_level" }))
        .rejects.toThrow("is disconnected");
      await expect(offline.runtime.requestThreadTodoOperation(target, "runAction", {
        id: "card", messageTarget: { backend: "codex", threadId: "existing-owner" },
      })).rejects.toThrow("is disconnected");
      expect(offline.sent).toEqual([]);
    });

    it("names To-dos when the owner lacks thread_todos", async () => {
      const { runtime, sent } = viewerOf(["thread_detail", "turn_control", "thread_todo_plan"]);
      expect(runtime.remotePeerSupportsTodoPlan(target)).toBe(false);
      await expect(runtime.requestThreadTodoOperation(target, "raisePlan", plan))
        .rejects.toThrow("does not support To-dos");
      expect(sent).toEqual([]);
    });

    it("reads a relayed owner's plan support from its peer summary", () => {
      expect(viewerOf(["thread_todos", "thread_todo_plan"], "relayed").runtime.remotePeerSupportsTodoPlan(target)).toBe(true);
      expect(viewerOf(["thread_todos"], "relayed").runtime.remotePeerSupportsTodoPlan(target)).toBe(false);
    });

    it("reports a disconnected owner as unsupported for plans and refuses the request", async () => {
      // Remembered capabilities are not evidence of a live connection.
      const { runtime } = viewerOf(["thread_todos", "thread_todo_plan"], "remembered");
      expect(runtime.remotePeerSupportsTodoPlan(target)).toBe(false);
      await expect(runtime.requestThreadTodoOperation(target, "raisePlan", plan))
        .rejects.toThrow("is disconnected.");
    });
  });

  it("rejects question dismissals for an older owner before sending an RPC", async () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as RuntimeHarness;
    harness.localInstanceId = "viewer";
    harness.router = new FederationRouter({ localInstanceId: "viewer" });
    const send = vi.fn();
    harness.router.registerConnection(createConnection({ peerId: "owner", capabilities: ["thread_detail", "turn_control"], sendEnvelope: send }));
    await expect(runtime.requestOperatorQuestionOperation({ scope: "remote", instanceId: "owner" }, "dismiss", {
      backend: "codex", threadId: "thread", messageId: "question",
    })).rejects.toThrow("Update that PwrAgent instance.");
    expect(send).not.toHaveBeenCalled();
  });

  it.each([false, true])("broad navigation does not widen transcript selection (gateway=%s)", (viaGateway) => {
    const capabilities: FederationCapability[] = [
      "gateway_relay", "thread_navigation", "navigation_snapshot_deltas",
      "thread_detail", "event_subscriptions",
    ];
    const viewer = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const owner = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    const gateway = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    for (const [runtime, id] of [[viewer, "viewer_one"], [owner, "owner_one"], [gateway, "gateway_one"]] as const) {
      runtime.localInstanceId = id;
      runtime.router = new FederationRouter({ localInstanceId: id });
    }
    const published: AgentEvent[] = [];
    const ownerFrames: FederationProtocolEnvelope[] = [];
    const subscriptions: FederationProtocolEnvelope[] = [];
    viewer.setAgentEventPublisher((event) => {
      if (event.notification.method !== "federation/eventStream/changed") published.push(event);
    });
    const viewerPeer = viaGateway ? "gateway_one" : "owner_one";
    viewer.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    owner.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    const viewerConnection = createConnection({
      peerId: viewerPeer, capabilities,
      sendEnvelope: (envelope) => {
        subscriptions.push(envelope);
        if (viaGateway) gateway.applyEventSubscription(envelope, "viewer_one");
        else owner.applyEventSubscription(envelope, "viewer_one");
      },
    });
    viewer.router!.registerConnection(viewerConnection);
    owner.router!.registerConnection(createConnection({
      peerId: viaGateway ? "gateway_one" : "viewer_one", capabilities,
      sendEnvelope: (envelope) => {
        if (envelope.kind === "notification" && envelope.method === FEDERATION_BACKEND_EVENT_METHOD) ownerFrames.push(envelope);
        if (viaGateway) gateway.publishRemoteBackendEvent(envelope, "owner_one");
        else viewer.publishRemoteBackendEvent(envelope, "owner_one");
      },
    }));
    gateway.router!.registerConnection(createConnection({
      peerId: "owner_one", capabilities,
      sendEnvelope: (envelope) => owner.applyEventSubscription(envelope, "gateway_one"),
    }));
    gateway.router!.registerConnection(createConnection({
      peerId: "viewer_one", capabilities,
      sendEnvelope: (envelope) => viewer.publishRemoteBackendEvent(envelope, "gateway_one"),
    }));
    const chat = (threadId: string): FederationEventSubscription => ({
      sourceInstanceId: "owner_one", eventClasses: ["transcript"],
      threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId }] },
    });
    viewer.setEventSubscriptions("map", [{
      sourceInstanceId: "owner_one", eventClasses: ["navigation"], threadSelection: { kind: "all" },
    }]);
    viewer.setEventSubscriptions("chat", [chat("A")]);
    expect(subscriptions.at(-1)).toMatchObject({ params: { eventClassSelections: {
      navigation: { kind: "all" },
      transcript: { kind: "threads", threads: [{ backend: "codex", threadId: "A" }] },
    } } });
    // An older owner can over-send. A modern gateway and final viewer must
    // still enforce their own retained matrix before delivering the event.
    const unwanted: FederationProtocolEnvelope = {
      id: "legacy-over-send", kind: "notification", method: FEDERATION_BACKEND_EVENT_METHOD,
      protocolVersion: FEDERATION_PROTOCOL_VERSION, createdAt: 1_000,
      sourceInstanceId: "owner_one", targetInstanceId: "viewer_one",
      params: { backend: "codex", notification: {
        method: "item/agentMessage/delta", params: { threadId: "B" },
      } },
    };
    if (viaGateway) gateway.publishRemoteBackendEvent(unwanted, "owner_one");
    viewer.publishRemoteBackendEvent(unwanted, viewerPeer);
    expect(published).toEqual([]);
    const emit = (method: string, threadId: string) => owner.forwardLocalBackendEvent({
      backend: "codex", notification: { method, params: { threadId } },
    } as AgentEvent);
    emit("item/agentMessage/delta", "B");
    emit("item/agentMessage/delta", "A");
    emit("thread/status/changed", "B");
    expect(ownerFrames).toHaveLength(2);
    expect(published.map((event) => event.notification.method)).toEqual([
      "item/agentMessage/delta", "navigation/invalidated",
    ]);
    // Same union of IDs/classes, different matrix: the changed selector must publish.
    viewer.setEventSubscriptions("chat", [chat("B")]);
    emit("item/agentMessage/delta", "A");
    emit("item/agentMessage/delta", "B");
    expect(ownerFrames).toHaveLength(3);
    // Replay after a reconnect retains the changed matrix, including through
    // a gateway that has not received the owner's delta-capability metadata.
    viewer.setEventSubscriptions("chat", [chat("B"), chat("B")]);
    const beforeReplay = subscriptions.length;
    viewer.unregisterGatewayConnection(viewerConnection);
    viewer.registerGatewayConnection(viewerConnection);
    expect(subscriptions).toHaveLength(beforeReplay + 1);
    emit("item/agentMessage/delta", "A");
    expect(ownerFrames).toHaveLength(3);
    viewer.setEventSubscriptions("map", []);
    emit("thread/status/changed", "B");
    emit("item/agentMessage/delta", "A");
    emit("item/agentMessage/delta", "B");
    expect(ownerFrames).toHaveLength(5);
    viewer.setEventSubscriptions("map", [{
      sourceInstanceId: "owner_one", eventClasses: ["navigation"], threadSelection: { kind: "all" },
    }]);
    const hugeOutput = "private turn output".repeat(100_000);
    const beforeLarge = ownerFrames.length;
    owner.forwardLocalBackendEvent({ backend: "codex", notification: {
      method: "turn/completed", params: { threadId: "A", turnId: "completed-turn", turn: { id: "completed-turn", status: "completed", output: [{ type: "text", text: hugeOutput }] } },
    } } as AgentEvent);
    expect(ownerFrames).toHaveLength(beforeLarge + 1);
    expect(JSON.stringify(ownerFrames.at(-1))).not.toContain("private turn output");
    expect(Buffer.byteLength(JSON.stringify(ownerFrames.at(-1)))).toBeLessThan(1_024);
    expect(published.at(-1)?.notification).toEqual({
      method: "navigation/invalidated", params: {
        sourceMethod: "turn/completed", threadId: "A", automationId: undefined, runId: undefined,
      },
    });
    // A reorder tells viewers to re-read the queue; the order itself stays
    // with the owner's queue projection.
    owner.forwardLocalBackendEvent({ backend: "codex", notification: {
      method: "thread/turnQueue/reordered", params: { threadId: "A", queueEntryIds: ["private-entry-c", "private-entry-a"] },
    } } as AgentEvent);
    expect(ownerFrames).toHaveLength(beforeLarge + 2);
    expect(published.at(-1)?.notification).toEqual({
      method: "navigation/invalidated", params: {
        sourceMethod: "thread/turnQueue/reordered", threadId: "A", automationId: undefined, runId: undefined,
      },
    });
    expect(JSON.stringify(ownerFrames.at(-1))).not.toContain("private-entry");
    // A watch change tells viewers to re-read that row's CI watch marks.
    owner.forwardLocalBackendEvent({ backend: "codex", notification: {
      method: "thread/prWatches/updated", params: { backend: "codex", threadId: "A", prKey: "github.com/a/b#1" },
    } } as AgentEvent);
    expect(ownerFrames).toHaveLength(beforeLarge + 3);
    expect(published.at(-1)?.notification).toEqual({
      method: "navigation/invalidated", params: {
        sourceMethod: "thread/prWatches/updated", threadId: "A", automationId: undefined, runId: undefined,
      },
    });
    // An Auto-fix-only publication still reaches sparse viewers, including
    // old viewers that use the existing method to refresh selected detail.
    owner.forwardLocalBackendEvent({ backend: "codex", notification: {
      method: "thread/prWatches/updated", params: { backend: "codex", threadId: "A", ciWatchMarksChanged: false },
    } } as AgentEvent);
    expect(ownerFrames).toHaveLength(beforeLarge + 4);
    expect(published.at(-1)?.notification).toMatchObject({
      method: "navigation/invalidated", params: {
        sourceMethod: "thread/prWatches/updated", threadId: "A", ciWatchMarksChanged: false,
      },
    });
    owner.forwardLocalBackendEvent({ backend: "codex", notification: {
      method: "turn/completed", params: { threadId: "B", turnId: "completed-turn", turn: { id: "completed-turn", status: "completed", output: [{ type: "text", text: hugeOutput }] } },
    } } as AgentEvent);
    expect(ownerFrames).toHaveLength(beforeLarge + 6);
    expect(published.at(-1)?.notification).toMatchObject({
      method: "turn/completed", params: { threadId: "B", turnId: "completed-turn", turn: { id: "completed-turn", status: "completed", output: [{ type: "text", text: hugeOutput }] } },
    });
    viewer.setEventSubscriptions("chat", []);
    emit("item/agentMessage/delta", "B");
    expect(ownerFrames).toHaveLength(beforeLarge + 6);
  });

  it("fails closed for missing or malformed per-class selectors", () => {
    const forwarded: FederationProtocolEnvelope[] = [];
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "owner_one";
    runtime.router = new FederationRouter({ localInstanceId: "owner_one" });
    runtime.router.registerConnection(createConnection({
      peerId: "viewer_one", capabilities: ["thread_detail", "thread_navigation", "event_subscriptions"],
      sendEnvelope: (envelope) => forwarded.push(envelope),
    }));
    applyEventSubscription({
      runtime, sourceInstanceId: "owner_one", subscriberInstanceId: "viewer_one",
      eventClasses: ["navigation", "transcript"], threadSelection: { kind: "all" },
      eventClassSelections: { navigation: { kind: "threads" } } as FederationEventSubscription["eventClassSelections"],
    });
    for (const method of ["thread/status/changed", "item/agentMessage/delta"]) {
      runtime.forwardLocalBackendEvent({ backend: "codex", notification: {
        method, params: { threadId: "B" },
      } } as AgentEvent);
    }
    expect(forwarded).toEqual([]);
  });

  it("filters each renderer against its own class selectors, not another window's demand", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.setRendererEventSubscriptions(7, "star-map", [{
      sourceInstanceId: "owner_one", eventClasses: ["navigation"], threadSelection: { kind: "all" },
    }]);
    for (const [windowId, threadId] of [[7, "A"], [8, "B"]] as const) {
      runtime.setRendererEventSubscriptions(windowId, "thread-view", [{
        sourceInstanceId: "owner_one", eventClasses: ["transcript"],
        threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId }] },
      }]);
    }
    const event = { backend: "codex", notification: {
      method: "item/agentMessage/delta", params: { threadId: "B" },
    } } as AgentEvent;
    expect(runtime.rendererWantsRemoteEvent(7, "owner_one", "transcript", event)).toBe(false);
    expect(runtime.rendererWantsRemoteEvent(8, "owner_one", "transcript", event)).toBe(true);
    runtime.clearRendererEventSubscriptions(8);
    expect(runtime.rendererWantsRemoteEvent(8, "owner_one", "transcript", event)).toBe(false);
    expect(runtime.rendererWantsRemoteEvent(7, "owner_one", "navigation", event)).toBe(true);
  });

  it("keeps viewer and thread subscriptions while Star Map opens and closes", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.router = new FederationRouter({ localInstanceId: "viewer_one" });
    runtime.router.registerConnection(createConnection({
      peerId: "owner_one",
      capabilities: [
        "thread_navigation",
        "thread_detail",
        "pending_request_control",
        "scheduled_actions",
        "event_subscriptions",
      ],
    }));
    runtime.router.registerConnection(createConnection({
      peerId: "owner_two",
      capabilities: ["thread_navigation", "event_subscriptions"],
    }));

    runtime.setRemoteWindowEventSubscription(7, "owner_one", [
      "thread_navigation",
      "thread_detail",
      "pending_request_control",
      "scheduled_actions",
      "event_subscriptions",
    ]);
    runtime.setRendererEventSubscriptions(7, "star-map", [{
      sourceInstanceId: "owner_one",
      eventClasses: ["navigation", "star_map"],
    }, {
      sourceInstanceId: "owner_two",
      eventClasses: ["navigation", "star_map"],
    }]);
    runtime.setRendererEventSubscriptions(7, "thread-view", [{
      sourceInstanceId: "owner_two",
      eventClasses: ["navigation"],
    }]);
    runtime.clearRendererEventSubscriptions(7, "star-map");

    expect(runtime.rendererWantsRemoteEvent(7, "owner_one", "navigation"))
      .toBe(true);
    expect(runtime.rendererWantsRemoteEvent(7, "owner_one", "transcript"))
      .toBe(false);
    expect(runtime.rendererWantsRemoteEvent(7, "owner_one", "star_map"))
      .toBe(false);
    expect(runtime.rendererWantsRemoteEvent(7, "owner_one", "pending_requests"))
      .toBe(false);
    expect(runtime.rendererWantsRemoteEvent(7, "owner_one", "scheduled_actions"))
      .toBe(false);
    expect(runtime.rendererWantsRemoteEvent(7, "owner_two", "navigation"))
      .toBe(true);
    runtime.clearRendererEventSubscriptions(7, "thread-view");
    expect(runtime.rendererWantsRemoteEvent(7, "owner_two", "navigation"))
      .toBe(false);
  });

  it("reads other owners' queue markers for the inbox without sending the window their thread events", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.router = new FederationRouter({ localInstanceId: "viewer_one" });
    const sent: FederationProtocolEnvelope[] = [];
    runtime.router.registerConnection(createConnection({
      peerId: "owner_one",
      capabilities: ["thread_navigation", "event_subscriptions"],
      sendEnvelope: (envelope) => { sent.push(envelope); },
    }));
    const inbox = [{
      sourceInstanceId: "owner_one", eventClasses: ["navigation"], threadSelection: { kind: "all" },
    }] satisfies FederationEventSubscription[];
    runtime.setRendererEventSubscriptions(7, "action-inbox", inbox);
    expect(sent.some((envelope) => JSON.stringify(envelope).includes('"navigation"'))).toBe(true);
    expect(runtime.rendererWantsRemoteEvent(7, "owner_one", "navigation")).toBe(false);
    // A thread this window does show keeps its own demand beside the inbox.
    runtime.setRendererEventSubscriptions(7, "thread-view", inbox);
    expect(runtime.rendererWantsRemoteEvent(7, "owner_one", "navigation")).toBe(true);
    runtime.clearRendererEventSubscriptions(7, "action-inbox");
    expect(runtime.rendererWantsRemoteEvent(7, "owner_one", "navigation")).toBe(true);
  });

  it("publishes only the event classes and source instances Star Map requests", () => {
    const published: AgentEvent[] = [];
    const router = new FederationRouter({ localInstanceId: "viewer_one" });
    for (const peerId of ["owner_one", "owner_two"] as const) {
      router.registerConnection(createConnection({
        peerId,
        capabilities: [
          "gateway_relay",
          "thread_navigation",
          "scheduled_actions",
          "event_subscriptions",
        ],
      }));
    }
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.router = router;
    runtime.setAgentEventPublisher((event) => published.push(event));
    runtime.setEventSubscriptions("renderer:star-map", [{
      sourceInstanceId: "owner_one",
      eventClasses: ["navigation", "scheduled_actions", "star_map"],
    }]);

    const publish = (
      sourceInstanceId: FederationInstanceId,
      method: string,
    ) => runtime.publishRemoteBackendEvent({
      id: `event:${sourceInstanceId}:${method}`,
      kind: "notification",
      method: FEDERATION_BACKEND_EVENT_METHOD,
      params: {
        backend: "codex",
        notification: {
          method,
          params: { threadId: "thread-1" },
        },
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId,
      targetInstanceId: "viewer_one",
      createdAt: 2_000,
    }, sourceInstanceId);

    publish("owner_one", "navigation/invalidated");
    publish("owner_one", "item/agentMessage/delta");
    publish("owner_one", "thread/scheduledAction/updated");
    publish("owner_one", "starMap/intake/status");
    publish("owner_two", "navigation/invalidated");

    expect(published.map((event) => ({
      instanceId: event.federationTarget?.scope === "remote"
        ? event.federationTarget.instanceId
        : undefined,
      method: event.notification.method,
    }))).toEqual([
      { instanceId: "owner_one", method: "navigation/invalidated" },
      {
        instanceId: "owner_one",
        method: "thread/scheduledAction/updated",
      },
      { instanceId: "owner_one", method: "starMap/intake/status" },
    ]);
  });

  it("resumes Star Map subscription bootstrap without rereading or resending completed pages", async () => {
    const db = openInMemoryStateDb();
    const overlay = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(overlay);
    const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(true);
    try {
      await overlay.mergeStarMapArrangement(Array.from({ length: 201 }, (_, index) => ({
        instanceId: "owner_one", threadKey: `codex:t-${index}`,
        dx: index % 2 ? null : index, dy: index % 2 ? null : index,
        updatedAt: 1, by: "owner_one",
      })));
      const reads = vi.spyOn(overlay, "readStarMapArrangementPage");
      const sent: FederationProtocolEnvelope[] = [];
      const router = new FederationRouter({ localInstanceId: "owner_one" });
      router.registerConnection({
        peerId: "viewer_one", capabilities: ["event_subscriptions", "thread_navigation"],
        sendEnvelope: (envelope) => { sent.push(envelope); },
      });
      const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
      runtime.localInstanceId = "owner_one";
      runtime.router = router;
      const subscribe = (params: unknown) => runtime.applyEventSubscription({
        id: "subscribe", kind: "notification", method: "federation.eventSubscription", params,
        protocolVersion: 1, sourceInstanceId: "viewer_one", targetInstanceId: "owner_one", createdAt: 1,
      }, "viewer_one");
      subscribe({ eventClasses: ["star_map"], starMapBootstrap: { protocol: 1 } });
      await vi.waitFor(() => expect(sent).toHaveLength(3));
      const generation = (sent[0] as { params: { bootstrap: { generation: string } } }).params.bootstrap.generation;
      expect(reads).toHaveBeenCalledTimes(3);
      subscribe({ eventClasses: [] });
      sent.length = 0;
      subscribe({ eventClasses: ["star_map"], starMapBootstrap: { protocol: 1, generation, nextPage: 1 } });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[0]).toMatchObject({ params: { bootstrap: { generation, index: 1 } } });
      expect(reads).toHaveBeenCalledTimes(3);
      subscribe({ eventClasses: [] });
      sent.length = 0;
      subscribe({ eventClasses: ["star_map"], starMapBootstrap: { protocol: 1, generation, nextPage: 3 } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sent).toEqual([]);
      expect(reads).toHaveBeenCalledTimes(3);
    } finally {
      initialized.mockRestore();
      resetDesktopOverlayStoreForTests();
      db.close();
    }
  });

  it.each([false, true])("maintains bootstrap ownership during loading (unrelated update: %s)", async (unrelatedUpdate) => {
    const db = openInMemoryStateDb();
    const overlay = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(overlay);
    const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(true);
    try {
      let finish!: (value: { entries: StarMapArrangementEntry[] }) => void;
      vi.spyOn(overlay, "readStarMapArrangementPage").mockImplementationOnce(() =>
        new Promise((resolve) => { finish = resolve; }),
      );
      const sent: FederationProtocolEnvelope[] = [];
      const router = new FederationRouter({ localInstanceId: "owner_one" });
      router.registerConnection({
        peerId: "viewer_one", capabilities: ["event_subscriptions", "thread_navigation"],
        sendEnvelope: (envelope) => { sent.push(envelope); },
      });
      const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
      runtime.localInstanceId = "owner_one";
      runtime.router = router;
      const subscribe = (eventClasses: string[]) => runtime.applyEventSubscription({
        id: "subscribe", kind: "notification", method: "federation.eventSubscription",
        params: { eventClasses, starMapBootstrap: { protocol: 1 } },
        protocolVersion: 1, sourceInstanceId: "viewer_one", targetInstanceId: "owner_one", createdAt: 1,
      }, "viewer_one");
      subscribe(["star_map"]);
      if (unrelatedUpdate) {
        subscribe(["star_map", "navigation"]);
      } else {
        subscribe([]);
        subscribe(["star_map"]);
      }
      finish({ entries: [] });
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Only the replacement subscription sends, even though both reads
      // shared the same pending baseline.
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ params: { entries: [], bootstrap: { index: 0, total: 1 } } });
    } finally {
      initialized.mockRestore();
      resetDesktopOverlayStoreForTests();
      db.close();
    }
  });

  it.each([false, true])("keeps sending a backpressured bootstrap only while Star Map remains subscribed (removed: %s)", async (removed) => {
    const db = openInMemoryStateDb();
    const overlay = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(overlay);
    const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(true);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    try {
      await overlay.mergeStarMapArrangement(Array.from({ length: 101 }, (_, index) => ({
        instanceId: "owner_one", threadKey: `codex:t-${index}`,
        dx: index, dy: index, updatedAt: 1, by: "owner_one",
      })));
      const sent: FederationProtocolEnvelope[] = [];
      const router = new FederationRouter({ localInstanceId: "owner_one" });
      router.registerConnection({
        peerId: "viewer_one", capabilities: ["event_subscriptions", "thread_navigation"],
        sendEnvelope: () => { throw new Error("Bootstrap must honor backpressure."); },
        sendEnvelopeWithBackpressure: async (envelope) => {
          sent.push(envelope);
          if (sent.length === 1) await blocked;
        },
      });
      const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
      runtime.localInstanceId = "owner_one";
      runtime.router = router;
      const subscribe = (eventClasses: string[]) => runtime.applyEventSubscription({
        id: "subscribe", kind: "notification", method: "federation.eventSubscription",
        params: { eventClasses, starMapBootstrap: { protocol: 1 } },
        protocolVersion: 1, sourceInstanceId: "viewer_one", targetInstanceId: "owner_one", createdAt: 1,
      }, "viewer_one");
      subscribe(["star_map"]);
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      subscribe(removed ? ["navigation"] : ["star_map", "navigation"]);
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sent).toHaveLength(removed ? 1 : 2);
    } finally {
      release();
      initialized.mockRestore();
      resetDesktopOverlayStoreForTests();
      db.close();
    }
  });

  it("sends Star Map arrangement deltas only to star-map subscribers", () => {
    const subscribed: FederationProtocolEnvelope[] = [];
    const unrelated: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "owner_one" });
    router.registerConnection(createConnection({
      peerId: "viewer_one",
      capabilities: ["thread_navigation", "event_subscriptions"],
      sendEnvelope: (envelope) => subscribed.push(envelope),
    }));
    router.registerConnection(createConnection({
      peerId: "viewer_two",
      capabilities: ["thread_navigation", "event_subscriptions"],
      sendEnvelope: (envelope) => unrelated.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "owner_one";
    runtime.router = router;
    applyEventSubscription({
      runtime,
      sourceInstanceId: "owner_one",
      subscriberInstanceId: "viewer_one",
      eventClasses: ["star_map"],
    });

    runtime.broadcastStarMapArrangement([{
      instanceId: "owner_one",
      threadKey: "acp:grok:thread-1",
      dx: 10,
      dy: 20,
      updatedAt: 1_000,
      by: "owner_one",
    }]);

    expect(subscribed).toMatchObject([{
      method: "federation.starMapArrangement",
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      params: {
        entries: [{ threadKey: "acp%3Agrok:thread-1" }],
      },
    }]);
    expect(unrelated).toEqual([]);

    subscribed.length = 0;
    const entries = Array.from({ length: 1001 }, (_, index) => ({
      instanceId: "owner_one", threadKey: `codex:thread-${index}`,
      dx: index % 2 ? null : index, dy: index % 2 ? null : index,
      updatedAt: 1000, by: "owner_one",
    }));
    runtime.broadcastStarMapArrangement(entries);
    expect(subscribed).toHaveLength(11);
    expect(subscribed.flatMap((envelope) =>
      (envelope as { params: { entries: unknown[] } }).params.entries,
    )).toEqual(entries);
    expect(subscribed.every((envelope) => Buffer.byteLength(JSON.stringify(envelope)) < 256 * 1024)).toBe(true);
    expect(unrelated).toEqual([]);
  });

  it("rejects a direct peer spoofing a subscribed source instance", () => {
    const published: AgentEvent[] = [];
    const router = new FederationRouter({ localInstanceId: "viewer_one" });
    router.registerConnection(createConnection({
      peerId: "owner_one",
      capabilities: ["thread_detail", "event_subscriptions"],
    }));
    router.registerConnection(createConnection({
      peerId: "owner_two",
      capabilities: [
        "gateway_relay",
        "thread_detail",
        "event_subscriptions",
      ],
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.router = router;
    runtime.setAgentEventPublisher((event) => published.push(event));
    runtime.setEventSubscriptions("viewer", [{
      sourceInstanceId: "owner_one",
      eventClasses: ["transcript"],
    }]);

    runtime.publishRemoteBackendEvent({
      id: "spoofed-event",
      kind: "notification",
      method: FEDERATION_BACKEND_EVENT_METHOD,
      params: {
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: { threadId: "thread-1" },
        },
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 2_000,
    }, "owner_two");

    expect(published).toEqual([]);
  });

  it("replays desired subscriptions once per reconnect without duplicates", () => {
    const sent: FederationProtocolEnvelope[] = [];
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.router = new FederationRouter({ localInstanceId: "viewer_one" });
    runtime.setEventSubscriptions("renderer:7", [{
      sourceInstanceId: "owner_one",
      eventClasses: ["navigation"],
    }]);
    const connection = createConnection({
      peerId: "owner_one",
      capabilities: [
        "thread_navigation",
        "event_subscriptions",
      ],
      sendEnvelope: (envelope) => sent.push(envelope),
    });

    runtime.registerGatewayConnection(connection);
    runtime.unregisterGatewayConnection(connection);
    runtime.registerGatewayConnection(connection);

    expect(
      sent.filter(
        (envelope) =>
          envelope.kind === "notification"
          && envelope.method === "federation.eventSubscription",
      ).map((envelope) =>
        envelope.kind === "notification" ? envelope.params : undefined
      ),
    ).toEqual([
      { eventClasses: ["navigation"] },
      { eventClasses: ["navigation"] },
    ]);
  });

  it("replays only unchanged subscriptions when a replacement connection requires broader discovery", () => {
    const sent: FederationProtocolEnvelope[] = [];
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.router = new FederationRouter({ localInstanceId: "viewer_one" });
    const connection = () => createConnection({
      peerId: "owner_one",
      capabilities: ["thread_navigation", "event_subscriptions", "navigation_snapshot_deltas"],
      sendEnvelope: envelope => sent.push(envelope),
    });
    runtime.registerGatewayConnection(connection());
    const subscribe = (threadSelection: FederationThreadSelection) => runtime.setEventSubscriptions("remote-thread-summary-cache", [{
      sourceInstanceId: "owner_one", eventClasses: ["navigation"], threadSelection,
    }]);
    subscribe({ kind: "threads", threads: [{ backend: "codex", threadId: "root" }] });
    runtime.remoteThreadSummaryCache = {
      invalidate: vi.fn(),
      reconcileMountedSubscriptions: () => {
        subscribe({ kind: "all" });
        return true;
      },
    };
    sent.length = 0;
    runtime.registerGatewayConnection(connection());
    const subscriptions = sent.filter(frame => frame.kind === "notification" && frame.method === "federation.eventSubscription");
    expect(subscriptions).toMatchObject([{ params: { threadSelection: { kind: "all" } } }]);
  });

  it("subscribes once when the gateway socket opens before the routed owner is advertised", () => {
    const sent: FederationProtocolEnvelope[] = [];
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.gatewayInstanceId = "gateway_one";
    runtime.router = new FederationRouter({ localInstanceId: "viewer_one" });
    runtime.router.registerConnection({
      peerId: "gateway_one", peerDirectoryPaging: true, peerDirectoryDelta: true,
      capabilities: ["gateway_relay", "event_subscriptions"], sendEnvelope: envelope => sent.push(envelope),
    });
    runtime.setEventSubscriptions("renderer:7", [{ sourceInstanceId: "owner_one", eventClasses: ["navigation"] }]);
    const subscriptions = () => sent.filter(frame => frame.kind === "notification" && frame.method === "federation.eventSubscription");
    expect(subscriptions()).toEqual([]);
    for (const generation of ["first", "duplicate"]) {
      runtime.applyPeerDirectory({
        id: generation, kind: "notification", method: "federation.peerDirectoryPage",
        params: { generation, index: 0, total: 1, entries: [{
          id: "owner_one", label: "Owner", status: "connected", role: "client", capabilities: ["event_subscriptions"],
        }] },
        protocolVersion: FEDERATION_PROTOCOL_VERSION, sourceInstanceId: "gateway_one", targetInstanceId: "viewer_one", createdAt: 1,
      }, "gateway_one");
      expect(subscriptions()).toMatchObject([{
        targetInstanceId: "owner_one", params: { eventClasses: ["navigation"] },
      }]);
    }
  });

  it("replays retained downstream subscriptions after its upstream reconnects", () => {
    const sentUpstream: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "dual_one" });
    router.registerConnection(createConnection({
      peerId: "viewer_one",
      capabilities: [
        "gateway_relay",
        "thread_detail",
        "event_subscriptions",
      ],
    }));
    const upstreamConnection = createConnection({
      peerId: "gateway_one",
      capabilities: ["gateway_relay", "event_subscriptions"],
      sendEnvelope: (envelope) => sentUpstream.push(envelope),
    });
    router.registerConnection(upstreamConnection);
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.gatewayInstanceId = "gateway_one";
    runtime.localInstanceId = "dual_one";
    runtime.router = router;
    applyEventSubscription({
      runtime,
      sourceInstanceId: "owner_one",
      subscriberInstanceId: "viewer_one",
      eventClasses: ["transcript"],
    });
    expect(sentUpstream).toHaveLength(1);

    sentUpstream.length = 0;
    runtime.unregisterPeer("gateway_one");
    router.registerConnection(upstreamConnection);
    runtime.replayRelayedEventSubscriptions();

    expect(sentUpstream).toMatchObject([{
      kind: "notification",
      method: "federation.eventSubscription",
      params: { eventClasses: ["transcript"] },
      sourceInstanceId: "viewer_one",
      targetInstanceId: "owner_one",
      hopCount: 1,
    }]);
  });

  it("routes live transcript images back through their owning instance", () => {
    const forwarded: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(
      createConnection({
        peerId: "client_one",
        capabilities: ["thread_detail", "event_subscriptions"],
        sendEnvelope: (envelope) => forwarded.push(envelope),
      }),
    );
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    applyEventSubscription({
      runtime,
      sourceInstanceId: "gateway_one",
      subscriberInstanceId: "client_one",
      eventClasses: ["transcript"],
    });
    const ownerUrl =
      `pwragent-image://file/${encodeURIComponent("file:///Users/owner/.pwragent/profiles/default/state/image-inputs/image.png")}`;

    for (const backend of ["codex", "claude"] as const) {
      runtime.forwardLocalBackendEvent({
        backend,
        rendererImageParts: [{ type: "image", url: ownerUrl }],
        notification: { method: "item/completed", params: {
          threadId: "thread-1", item: { id: "reply", type: "agentMessage", text: "Preview" },
        } },
      });
    }
    expect(forwarded).toMatchObject(["codex", "claude"].map((backend) => ({
      params: { backend, rendererImageParts: [{
        type: "image", url: `pwragent-image://federation/gateway_one/${encodeURIComponent(ownerUrl)}`,
      }] },
    })));
    forwarded.length = 0;

    runtime.forwardLocalBackendEvent({
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "user-message-1",
            type: "userMessage",
            content: [
              { type: "text", text: "Describe it" },
              { type: "image", url: ownerUrl },
            ],
          },
        },
      },
    } as AgentEvent);

    expect(forwarded).toMatchObject([{
      params: {
        notification: {
          method: "item/completed",
          params: {
            item: {
              content: [
                { type: "text", text: "Describe it" },
                {
                  type: "image",
                  url:
                    `pwragent-image://federation/gateway_one/${encodeURIComponent(ownerUrl)}`,
                },
              ],
            },
          },
        },
      },
      sourceInstanceId: "gateway_one",
      targetInstanceId: "client_one",
    }]);
  });

  it("hydrates trusted instance metadata on live transcript origins", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "owner_one";
    runtime.visiblePeers = () => [{
      id: "source_one",
      label: "Source Mac",
      status: "connected",
    }];
    runtime.celestialIconFor = () => "moon";

    const hydrated = runtime.hydrateLiveThreadMessageOrigin({
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "user-message-1",
            type: "userMessage",
            origin: {
              kind: "agent",
              sourceThread: {
                backend: "codex",
                instanceId: "source_one",
                instanceLabel: "Spoofed Mac",
                celestialIcon: "black-hole",
                threadId: "source-thread",
                title: "Source thread",
              },
            },
            content: [{ type: "text", text: "Remote result" }],
          },
        },
      },
    } as AgentEvent);

    expect(hydrated).toMatchObject({
      notification: {
        method: "item/completed",
        params: {
          item: {
            origin: {
              sourceThread: {
                instanceId: "source_one",
                instanceLabel: "Source Mac",
                celestialIcon: "moon",
                threadId: "source-thread",
              },
            },
          },
        },
      },
    });
  });

  it("forwards scheduler lifecycle events to scheduler-capable peers", () => {
    const forwarded: FederationProtocolEnvelope[] = [];
    const unauthorized: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(
      createConnection({
        peerId: "client_one",
        capabilities: [
          "scheduled_actions",
          "event_subscriptions",
          "navigation_snapshot_deltas",
        ],
        sendEnvelope: (envelope) => forwarded.push(envelope),
      }),
    );
    router.registerConnection(
      createConnection({
        peerId: "client_two",
        capabilities: ["remote_window", "thread_detail"],
        sendEnvelope: (envelope) => unauthorized.push(envelope),
      }),
    );
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    applyEventSubscription({
      runtime,
      sourceInstanceId: "gateway_one",
      subscriberInstanceId: "client_one",
      eventClasses: ["scheduled_actions"],
      threadSelection: {
        kind: "threads",
        threads: [{ backend: "codex", threadId: "thread-1" }],
      },
    });

    for (const threadId of ["thread-2", "thread-1"]) {
      runtime.forwardLocalBackendEvent({
        backend: "codex",
        notification: {
          method: "thread/scheduledAction/updated",
          params: {
            action: {
              id: `scheduled:${threadId}`,
              backend: "codex",
              threadId,
              kind: "turn",
              origin: "desktop",
              status: "scheduled",
              scheduledFor: 3_000,
              displayText: "Follow up",
              turn: { input: [{ type: "text", text: "Follow up" }] },
              createdAt: 1_000,
              updatedAt: 1_000,
            },
          },
        },
      } as AgentEvent);
    }

    expect(forwarded).toHaveLength(1);
    expect(forwarded).toMatchObject([
      {
        kind: "notification",
        method: FEDERATION_BACKEND_EVENT_METHOD,
        params: {
          notification: {
            method: "thread/scheduledAction/updated",
          },
        },
        targetInstanceId: "client_one",
      },
    ]);
    expect(unauthorized).toEqual([]);
  });

  it("publishes remote backend events with the source peer as federation target", () => {
    const published: AgentEvent[] = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(createConnection({
      peerId: "client_one",
      capabilities: ["thread_detail", "event_subscriptions"],
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    runtime.setEventSubscriptions("viewer", [{
      sourceInstanceId: "client_one",
      eventClasses: ["transcript"],
    }]);
    runtime.setAgentEventPublisher((event) => {
      published.push(event);
    });

    const handled = runtime.publishRemoteBackendEvent(
      {
        id: "event-1",
        kind: "notification",
        method: FEDERATION_BACKEND_EVENT_METHOD,
        params: {
          backend: "codex",
          notification: {
            method: "item/agentMessage/delta",
            params: {
              delta: "hello",
              itemId: "item-1",
              threadId: "thread-1",
              turnId: "turn-1",
            },
          },
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 2_000,
      },
      "client_one",
    );

    expect(handled).toBe(true);
    expect(published).toEqual([
      {
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "client_one" },
        notification: {
          method: "item/agentMessage/delta",
          params: {
            delta: "hello",
            itemId: "item-1",
            threadId: "thread-1",
            turnId: "turn-1",
          },
        },
      },
    ]);
  });

  it("invalidates cached remote summaries when a peer updates attached PRs", () => {
    const invalidated: Array<string | undefined> = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(createConnection({
      peerId: "client_one",
      capabilities: ["thread_detail", "event_subscriptions"],
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    runtime.setEventSubscriptions("viewer", [{
      sourceInstanceId: "client_one",
      eventClasses: ["navigation"],
    }]);
    runtime.remoteThreadSummaryCache = {
      invalidate: (instanceId) => invalidated.push(instanceId),
    };

    runtime.publishRemoteBackendEvent(
      {
        id: "event-prs",
        kind: "notification",
        method: FEDERATION_BACKEND_EVENT_METHOD,
        params: {
          backend: "codex",
          notification: {
            method: "navigation/invalidated",
            params: {
              sourceMethod: "thread/pullRequests/updated",
              threadId: "thread-1",
              prs: [],
            },
          },
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 2_000,
      },
      "client_one",
    );

    expect(invalidated).toEqual(["client_one"]);
  });

  it("invalidates cached remote summaries when a peer updates reactions", () => {
    const invalidated: Array<string | undefined> = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(createConnection({
      peerId: "client_one",
      capabilities: ["thread_navigation", "event_subscriptions"],
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    runtime.setEventSubscriptions("viewer", [{
      sourceInstanceId: "client_one",
      eventClasses: ["navigation"],
    }]);
    runtime.remoteThreadSummaryCache = {
      invalidate: (instanceId) => invalidated.push(instanceId),
    };

    runtime.publishRemoteBackendEvent(
      {
        id: "event-reactions",
        kind: "notification",
        method: FEDERATION_BACKEND_EVENT_METHOD,
        params: {
          backend: "codex",
          notification: {
            method: "navigation/invalidated",
            params: {
              sourceMethod: "thread/reactions/updated",
              threadId: "thread-1",
              reactions: ["✋", "👀"],
            },
          },
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 2_000,
      },
      "client_one",
    );

    expect(invalidated).toEqual(["client_one"]);
  });

  it("invalidates Cmd+K summaries when a peer names a thread", () => {
    const invalidated: Array<string | undefined> = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(createConnection({
      peerId: "client_one",
      capabilities: ["thread_navigation", "event_subscriptions"],
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    runtime.setEventSubscriptions("viewer", [{
      sourceInstanceId: "client_one",
      eventClasses: ["navigation"],
    }]);
    runtime.remoteThreadSummaryCache = {
      invalidate: (instanceId) => invalidated.push(instanceId),
    };

    runtime.publishRemoteBackendEvent(
      {
        id: "event-name",
        kind: "notification",
        method: FEDERATION_BACKEND_EVENT_METHOD,
        params: {
          backend: "codex",
          notification: {
            method: "navigation/invalidated",
            params: {
              sourceMethod: "thread/name/updated",
              threadId: "thread-1",
              threadName: "Sync generated names over federation",
            },
          },
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 2_000,
      },
      "client_one",
    );

    expect(invalidated).toEqual(["client_one"]);
  });

  it.each([
    "thread/archived",
    "thread/unarchived",
    "thread/started",
    "navigation/thread/seen",
    "navigation/directory/seen",
    "navigation/threadDirectories/updated",
    "navigation/providerThreads/refreshed",
    "pullRequest/status/updated",
    "thread/pin/added",
    "thread/status/changed",
    "thread/parent/cleared",
    "thread/parent/set",
    "thread/subthreadOrder/updated",
    "thread/subthreadsCollapsed/updated",
    "turn/cancelled",
    "turn/completed",
    "turn/failed",
    "turn/started",
  ])("invalidates cached remote summaries on %s", (method) => {
    const invalidated: Array<string | undefined> = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(createConnection({
      peerId: "client_one",
      capabilities: ["thread_navigation", "event_subscriptions"],
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    runtime.setEventSubscriptions("viewer", [{
      sourceInstanceId: "client_one",
      eventClasses: ["navigation"],
    }]);
    runtime.remoteThreadSummaryCache = {
      invalidate: (instanceId) => invalidated.push(instanceId),
    };

    runtime.publishRemoteBackendEvent(
      {
        id: `event-${method}`,
        kind: "notification",
        method: FEDERATION_BACKEND_EVENT_METHOD,
        params: {
          backend: "codex",
          notification: {
            method: "navigation/invalidated",
            params: {
              sourceMethod: method,
              threadId: "thread-1",
              turnId: "turn-1",
            },
          },
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 2_000,
      },
      "client_one",
    );

    expect(invalidated).toEqual(["client_one"]);
  });

  it("does not invalidate cached remote summaries for streamed transcript items", () => {
    const invalidated: Array<string | undefined> = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(createConnection({
      peerId: "client_one",
      capabilities: ["thread_detail", "event_subscriptions"],
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    runtime.setEventSubscriptions("viewer", [{
      sourceInstanceId: "client_one",
      eventClasses: ["transcript"],
    }]);
    runtime.remoteThreadSummaryCache = {
      invalidate: (instanceId) => invalidated.push(instanceId),
    };

    runtime.publishRemoteBackendEvent(
      {
        id: "event-agent-message-delta",
        kind: "notification",
        method: FEDERATION_BACKEND_EVENT_METHOD,
        params: {
          backend: "codex",
          notification: {
            method: "item/agentMessage/delta",
            params: {
              delta: "hello",
              itemId: "item-1",
              threadId: "thread-1",
              turnId: "turn-1",
            },
          },
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 2_000,
      },
      "client_one",
    );

    expect(invalidated).toEqual([]);
  });
  it.each([
    { supportsEvents: false, sendFails: false, subscribed: false },
    { supportsEvents: true, sendFails: true, subscribed: false },
    { supportsEvents: true, sendFails: false, subscribed: true },
  ])("requires a connected capable owner and sent navigation demand before disabling TTL: %j", ({ supportsEvents, sendFails, subscribed }) => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    let connected = true;
    runtime.connectedPeerTargets = () => connected ? [{
      target: { scope: "remote", instanceId: "owner_one" }, label: "Owner",
      capabilities: supportsEvents ? ["thread_navigation", "event_subscriptions"] : ["thread_navigation"],
    }] : [];
    runtime.sendEnvelopeToTarget = () => { if (sendFails) throw new Error("disconnected"); };
    expect(runtime.hasNavigationSubscription("owner_one")).toBe(false);
    runtime.setEventSubscriptions("remote-thread-summary-cache", [{
      sourceInstanceId: "owner_one", eventClasses: ["navigation"], threadSelection: { kind: "all" },
    }]);
    expect(runtime.hasNavigationSubscription("owner_one")).toBe(subscribed);
    connected = false;
    expect(runtime.hasNavigationSubscription("owner_one")).toBe(false);
    connected = true;
    runtime.setEventSubscriptions("remote-thread-summary-cache", []);
    expect(runtime.hasNavigationSubscription("owner_one")).toBe(false);
  });

  it("does not retain navigation subscriptions for bounded Cmd+K searches", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "viewer_one" });
    router.registerConnection(createConnection({
      peerId: "owner_one",
      capabilities: ["thread_navigation", "event_subscriptions"],
      sendEnvelope: (envelope) => sent.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.router = router;
    runtime.connectedPeerTargets = () => [{
      target: { scope: "remote", instanceId: "owner_one" },
      label: "Owner",
      capabilities: ["thread_navigation", "event_subscriptions"],
    }];

    const cache = runtime.remoteThreadSummaries();
    try {
      const pending = cache.searchForJump({ query: "49" });
      const request = sent.find(
        (envelope) =>
          envelope.kind === "request"
          && envelope.method
            === FEDERATION_BACKEND_METHODS.searchNavigationThreads,
      );
      if (!request || request.kind !== "request") {
        throw new Error("Expected a bounded navigation search request.");
      }
      await runtime.receiveEnvelope(
        {
          id: "jump-response",
          kind: "response",
          requestId: request.id,
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          sourceInstanceId: "owner_one",
          targetInstanceId: "viewer_one",
          createdAt: 1_100,
          result: { results: [] },
        },
        "owner_one",
      );
      await pending;

      expect(sent.filter(
        (envelope) =>
          envelope.kind === "notification"
          && envelope.method === "federation.eventSubscription",
      )).toEqual([]);
    } finally {
      cache.dispose();
    }
  });

  it("subscribes legacy Cmd+K snapshot peers to navigation updates for the cache TTL", async () => {
    vi.useFakeTimers();
    const sent: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "viewer_one" });
    router.registerConnection(createConnection({
      peerId: "owner_one",
      capabilities: ["thread_navigation", "event_subscriptions"],
      sendEnvelope: (envelope) => sent.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.router = router;
    runtime.connectedPeerTargets = () => [{
      target: { scope: "remote", instanceId: "owner_one" },
      label: "Owner",
      capabilities: ["thread_navigation", "event_subscriptions"],
    }];
    runtime.remoteNavigationSnapshot = async () => ({
      backend: "all",
      fetchedAt: 1_000,
      unchanged: false,
      threads: [],
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    });

    const cache = runtime.remoteThreadSummaries();
    try {
      const pending = cache.searchForJump({ query: "49" });
      const request = sent.find(
        (envelope) =>
          envelope.kind === "request"
          && envelope.method
            === FEDERATION_BACKEND_METHODS.searchNavigationThreads,
      );
      if (!request || request.kind !== "request") {
        throw new Error("Expected a bounded navigation search request.");
      }
      await runtime.receiveEnvelope(
        {
          id: "jump-method-missing",
          kind: "error",
          requestId: request.id,
          protocolVersion: FEDERATION_PROTOCOL_VERSION,
          sourceInstanceId: "owner_one",
          targetInstanceId: "viewer_one",
          createdAt: 1_100,
          error: {
            code: "method_not_found",
            message: "Older peer",
          },
        },
        "owner_one",
      );
      await pending;
      const subscriptions = sent.filter(
        (envelope) =>
          envelope.kind === "notification"
          && envelope.method === "federation.eventSubscription",
      );
      expect(subscriptions).toMatchObject([{
        kind: "notification",
        method: "federation.eventSubscription",
        params: { eventClasses: ["navigation"] },
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
      }]);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(sent.at(-1)).toMatchObject({
        kind: "notification",
        method: "federation.eventSubscription",
        params: { eventClasses: [] },
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
      });
    } finally {
      cache.dispose();
      vi.useRealTimers();
    }
  });

  it("publishes remote environment setup progress with its source target", () => {
    const published: CodexEnvironmentSetupProgressEvent[] = [];
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({ localInstanceId: "gateway_one", remoteInstanceId: "client_one",
      sendEnvelope: (envelope) => sent.push(envelope) });
    runtime.rpcByPeer.set("client_one", rpc);
    const pending = rpc.request({ method: FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
      params: { directoryKey: "directory:/repo/app", operationId: "operation-1" }, timeoutMs: null });
    runtime.setEnvironmentSetupProgressPublisher((event) => {
      published.push(event);
    });

    const handled = runtime.publishRemoteEnvironmentSetupProgress(
      {
        id: "setup-1",
        kind: "notification",
        method: FEDERATION_ENVIRONMENT_SETUP_PROGRESS_METHOD,
        params: {
          directoryKey: "directory:/repo/app",
          operationId: "operation-1",
          environmentId: "node",
          environmentName: "Node",
          command: "pnpm install",
          phase: "stdout",
          chunk: "Installing",
          at: 2_000,
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 2_000,
      },
      "client_one",
    );

    expect(handled).toBe(true);
    expect(published).toEqual([
      {
        directoryKey: "directory:/repo/app",
        operationId: "operation-1",
        federationTarget: { scope: "remote", instanceId: "client_one" },
        environmentId: "node",
        environmentName: "Node",
        command: "pnpm install",
        phase: "stdout",
        chunk: "Installing",
        at: 2_000,
      },
    ]);
    rpc.receiveEnvelope({ id: "response", kind: "response", requestId: sent[0]!.id, result: {},
      protocolVersion: FEDERATION_PROTOCOL_VERSION, sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one", createdAt: 2_001 });
    void pending;
  });

  it.each([
    [FEDERATION_BACKEND_METHODS.forkThread,
      { backend: "codex", sourceThreadId: "parent", codexEnvironmentSetupProgressKey: "fork:codex:parent:new-worktree" },
      "fork:codex:parent:new-worktree", undefined],
    [FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment,
      { backend: "codex", threadId: "existing" }, "thread:codex:existing", undefined],
    [FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
      { directoryKey: "directory:/repo/app", operationId: "operation-1" }, "directory:/repo/app", "operation-1"],
    [FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
      { directoryKey: "directory:/repo/app", codexEnvironmentSetupProgressKey: "launchpad:operation-2",
        operationId: "operation-2" }, "launchpad:operation-2", "operation-2"],
  ] as const)("accepts only in-flight setup progress for %s", (method, request, directoryKey, operationId) => {
    const published: CodexEnvironmentSetupProgressEvent[] = [];
    const sent: FederationProtocolEnvelope[] = [];
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "viewer_one";
    runtime.setEnvironmentSetupProgressPublisher((event) => published.push(event));
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer_one", remoteInstanceId: "outpost",
      sendEnvelope: (envelope) => sent.push(envelope) });
    runtime.rpcByPeer.set("outpost", rpc);
    const progress: CodexEnvironmentSetupProgressEvent = {
      directoryKey, ...(operationId ? { operationId } : {}), environmentId: "node",
      environmentName: "Node", command: "pnpm install", phase: "stdout", at: 2_000,
    };
    const notification = (event: CodexEnvironmentSetupProgressEvent, targetInstanceId?: string): Extract<FederationProtocolEnvelope, { kind: "notification" }> => ({
      id: "setup", kind: "notification", method: FEDERATION_ENVIRONMENT_SETUP_PROGRESS_METHOD,
      params: event, protocolVersion: FEDERATION_PROTOCOL_VERSION, sourceInstanceId: "outpost",
      ...(targetInstanceId ? { targetInstanceId } : {}), createdAt: 2_000,
    });
    runtime.publishRemoteEnvironmentSetupProgress(notification(progress, "viewer_one"), "outpost");
    runtime.publishRemoteEnvironmentSetupProgress(notification({ ...progress, directoryKey: "other" }, "viewer_one"), "outpost");
    expect(published).toEqual([]);

    const pending = rpc.request({ method, params: request, timeoutMs: null });
    runtime.publishRemoteEnvironmentSetupProgress(notification(progress), "outpost");
    runtime.publishRemoteEnvironmentSetupProgress(notification({ ...progress, directoryKey: "other" }, "viewer_one"), "outpost");
    runtime.publishRemoteEnvironmentSetupProgress(notification({ ...progress, operationId: "other" }, "viewer_one"), "outpost");
    runtime.publishRemoteEnvironmentSetupProgress({ ...notification(progress, "viewer_one"),
      params: { ...progress, command: { text: "invalid renderer child" } } }, "outpost");
    expect(published).toEqual([]);
    runtime.publishRemoteEnvironmentSetupProgress(notification(progress, "viewer_one"), "outpost");
    expect(published).toEqual([{ ...progress, federationTarget: { scope: "remote", instanceId: "outpost" } }]);

    rpc.receiveEnvelope({ id: "response", kind: "response", requestId: sent[0]!.id, result: {},
      protocolVersion: FEDERATION_PROTOCOL_VERSION, sourceInstanceId: "outpost",
      targetInstanceId: "viewer_one", createdAt: 2_001 });
    void pending;
    runtime.publishRemoteEnvironmentSetupProgress(notification(progress, "viewer_one"), "outpost");
    expect(published).toHaveLength(1);
  });

  it("relays environment setup progress to the requesting sibling", () => {
    const published: CodexEnvironmentSetupProgressEvent[] = [];
    const relayed: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(
      createConnection({
        peerId: "client_one",
        capabilities: ["environment_actions", "gateway_relay"],
      }),
    );
    router.registerConnection(
      createConnection({
        peerId: "client_two",
        capabilities: ["environment_actions", "gateway_relay"],
        sendEnvelope: (envelope) => relayed.push(envelope),
      }),
    );
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    runtime.setEnvironmentSetupProgressPublisher((event) => {
      published.push(event);
    });
    const notification: FederationProtocolEnvelope = {
      id: "setup-relay-1",
      kind: "notification",
      method: FEDERATION_ENVIRONMENT_SETUP_PROGRESS_METHOD,
      params: {
        directoryKey: "directory:/repo/app",
        environmentId: "node",
        environmentName: "Node",
        command: "pnpm install",
        phase: "stdout",
        chunk: "Installing",
        at: 2_000,
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "client_one",
      targetInstanceId: "client_two",
      createdAt: 2_000,
    };

    const handled = runtime.publishRemoteEnvironmentSetupProgress(
      notification,
      "client_one",
    );

    expect(handled).toBe(true);
    expect(published).toEqual([]);
    expect(relayed).toEqual([
      {
        ...notification,
        hopCount: 1,
      },
    ]);
  });

  it("relays client backend events only toward a subscribed sibling", () => {
    const relayedToSibling: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(
      createConnection({
        peerId: "client_one",
        capabilities: ["gateway_relay", "event_subscriptions"],
      }),
    );
    router.registerConnection(
      createConnection({
        peerId: "client_two",
        capabilities: [
          "gateway_relay",
          "thread_detail",
          "event_subscriptions",
        ],
        sendEnvelope: (envelope) => relayedToSibling.push(envelope),
      }),
    );
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    const event: FederationProtocolEnvelope = {
      id: "event-1",
      kind: "notification",
      method: FEDERATION_BACKEND_EVENT_METHOD,
      params: {
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            delta: "hello",
            itemId: "item-1",
            threadId: "thread-1",
            turnId: "turn-1",
          },
        },
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "client_one",
      targetInstanceId: "client_two",
      createdAt: 2_000,
    };

    runtime.publishRemoteBackendEvent(event, "client_one");
    expect(relayedToSibling).toEqual([]);

    applyEventSubscription({
      runtime,
      sourceInstanceId: "client_one",
      subscriberInstanceId: "client_two",
      eventClasses: ["transcript"],
    });

    runtime.publishRemoteBackendEvent(event, "client_one");

    expect(relayedToSibling).toMatchObject([
      {
        id: "event-1",
        kind: "notification",
        method: FEDERATION_BACKEND_EVENT_METHOD,
        sourceInstanceId: "client_one",
        targetInstanceId: "client_two",
        hopCount: 1,
      },
    ]);
  });

  it("routes a delegated subscription and event through a dual instance", () => {
    const sentToOwner: FederationProtocolEnvelope[] = [];
    const sentToDual: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(createConnection({
      peerId: "dual_one",
      capabilities: [
        "gateway_relay",
        "thread_detail",
        "event_subscriptions",
      ],
      sendEnvelope: (envelope) => sentToDual.push(envelope),
    }));
    router.registerConnection(createConnection({
      peerId: "owner_one",
      capabilities: ["gateway_relay", "event_subscriptions"],
      sendEnvelope: (envelope) => sentToOwner.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    applyEventSubscription({
      runtime,
      sourceInstanceId: "owner_one",
      subscriberInstanceId: "viewer_one",
      sourcePeerId: "dual_one",
      eventClasses: ["transcript"],
      hopCount: 1,
    });

    expect(sentToOwner).toMatchObject([{
      method: "federation.eventSubscription",
      sourceInstanceId: "viewer_one",
      targetInstanceId: "owner_one",
      hopCount: 1,
    }]);

    runtime.publishRemoteBackendEvent({
      id: "event-via-dual",
      kind: "notification",
      method: FEDERATION_BACKEND_EVENT_METHOD,
      params: {
        backend: "codex",
        notification: {
          method: "item/agentMessage/delta",
          params: {
            delta: "hello",
            itemId: "item-1",
            threadId: "thread-1",
            turnId: "turn-1",
          },
        },
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 2_000,
    }, "owner_one");

    expect(sentToDual).toMatchObject([{
      id: "event-via-dual",
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      hopCount: 1,
    }]);
  });

  it("relays scheduler lifecycle events only to an explicitly subscribed sibling", () => {
    const authorized: FederationProtocolEnvelope[] = [];
    const unauthorized: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(createConnection({
      peerId: "client_one",
      capabilities: ["gateway_relay", "event_subscriptions"],
    }));
    router.registerConnection(createConnection({
      peerId: "client_two",
      capabilities: ["gateway_relay", "thread_detail", "event_subscriptions"],
      sendEnvelope: (envelope) => unauthorized.push(envelope),
    }));
    router.registerConnection(createConnection({
      peerId: "client_three",
      capabilities: [
        "gateway_relay",
        "scheduled_actions",
        "event_subscriptions",
      ],
      sendEnvelope: (envelope) => authorized.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "gateway_one";
    runtime.router = router;
    applyEventSubscription({
      runtime,
      sourceInstanceId: "client_one",
      subscriberInstanceId: "client_three",
      eventClasses: ["scheduled_actions"],
    });

    runtime.publishRemoteBackendEvent({
      id: "scheduled-event-1",
      kind: "notification",
      method: FEDERATION_BACKEND_EVENT_METHOD,
      params: {
        backend: "codex",
        notification: {
          method: "thread/scheduledAction/updated",
          params: {
            action: {
              id: "scheduled-1",
              backend: "codex",
              threadId: "thread-1",
              kind: "turn",
              origin: "desktop",
              status: "scheduled",
              scheduledFor: 3_000,
              displayText: "private prompt",
              createdAt: 1_000,
              updatedAt: 1_000,
            },
          },
        },
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "client_one",
      targetInstanceId: "client_three",
      createdAt: 2_000,
    }, "client_one");

    expect(authorized).toHaveLength(1);
    expect(unauthorized).toEqual([]);
  });

  it("routes unmatched relayed responses back to the target peer", async () => {
    const relayed: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerConnection(
      createConnection({
        peerId: "client_one",
        sendEnvelope: (envelope) => relayed.push(envelope),
      }),
    );
    router.registerConnection(
      createConnection({
        peerId: "client_two",
        capabilities: ["gateway_relay"],
      }),
    );
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = router;

    await runtime.receiveEnvelope(
      {
        id: "response-1",
        kind: "response",
        requestId: "request-1",
        protocolVersion: 1,
        sourceInstanceId: "client_two",
        targetInstanceId: "client_one",
        createdAt: 2_000,
        result: { ok: true },
      },
      "client_two",
    );

    expect(relayed).toMatchObject([
      {
        kind: "response",
        requestId: "request-1",
        sourceInstanceId: "client_two",
        targetInstanceId: "client_one",
        hopCount: 1,
      },
    ]);
  });

  it("routes PTY stream notifications through a gateway and preserves the owner identity", () => {
    const relayed: FederationProtocolEnvelope[] = [];
    const gatewayRouter = new FederationRouter({ localInstanceId: "gateway_one" });
    gatewayRouter.registerConnection(createConnection({
      peerId: "owner_one",
      capabilities: ["gateway_relay", "remote_pty"],
    }));
    gatewayRouter.registerConnection(createConnection({
      peerId: "viewer_one",
      capabilities: ["gateway_relay", "remote_pty"],
      sendEnvelope: (envelope) => relayed.push(envelope),
    }));
    const gateway = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    gateway.localInstanceId = "gateway_one";
    gateway.router = gatewayRouter;

    expect(gateway.publishRemotePtyStreamEvent({
      id: "pty-output-1",
      kind: "notification",
      method: "pty.output",
      params: {
        sessionId: "session-1",
        seq: 1,
        dataBase64: "b2s=",
      },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 2_000,
    }, "owner_one")).toBe(true);
    expect(relayed).toMatchObject([
      {
        method: "pty.output",
        sourceInstanceId: "owner_one",
        targetInstanceId: "viewer_one",
        hopCount: 1,
      },
    ]);

    const viewerRouter = new FederationRouter({
      localInstanceId: "viewer_one",
      trustedRelayPeerId: "gateway_one",
    });
    viewerRouter.registerConnection(createConnection({
      peerId: "gateway_one",
      capabilities: ["gateway_relay", "remote_pty"],
    }));
    const viewer = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    viewer.localInstanceId = "viewer_one";
    viewer.router = viewerRouter;
    const events: Array<{
      kind: string;
      peerId: FederationInstanceId;
      params: unknown;
    }> = [];
    viewer.onRemotePtyEvent((event) => events.push(event));
    expect(viewer.publishRemotePtyStreamEvent(relayed[0]!, "gateway_one")).toBe(true);
    expect(events).toMatchObject([
      {
        kind: "output",
        peerId: "owner_one",
        params: { sessionId: "session-1", seq: 1 },
      },
    ]);

    expect(viewer.publishRemotePtyStreamEvent(
      relayed[0]!,
      "other_peer",
    )).toBe(true);
    expect(events).toHaveLength(1);
  });

  it("sends owner PTY notifications through the enrolled gateway fallback", () => {
    const sentToGateway: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "owner_one" });
    router.registerConnection(createConnection({
      peerId: "gateway_one",
      capabilities: ["gateway_relay", "remote_pty"],
      sendEnvelope: (envelope) => sentToGateway.push(envelope),
    }));
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.localInstanceId = "owner_one";
    runtime.gatewayInstanceId = "gateway_one";
    runtime.router = router;

    expect(runtime.sendPtyNotification(
      "viewer_one",
      "pty.output",
      { sessionId: "session-1", seq: 1, dataBase64: "b2s=" },
    )).toBe(true);
    expect(sentToGateway).toMatchObject([
      {
        kind: "notification",
        method: "pty.output",
        sourceInstanceId: "owner_one",
        targetInstanceId: "viewer_one",
      },
    ]);
  });

  it("ignores stale disconnects after the peer has reconnected", () => {
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = router;
    const oldConnection = createConnection({
      peerId: "client_one",
      sendEnvelope: () => undefined,
    });
    const newSendEnvelope = () => undefined;
    const newConnection = createConnection({
      peerId: "client_one",
      sendEnvelope: newSendEnvelope,
    });

    runtime.registerGatewayConnection(oldConnection);
    runtime.registerGatewayConnection(newConnection);
    runtime.unregisterGatewayConnection(oldConnection);

    // The egress guard wraps each connection's send; the router keeps the
    // new connection's, never the old one's.
    expect(router.getConnection("client_one")?.sendEnvelope).toBe(newConnection.sendEnvelope);
    expect(newConnection.sendEnvelope).not.toBe(oldConnection.sendEnvelope);

    runtime.unregisterGatewayConnection(newConnection);

    expect(router.getConnection("client_one")).toBeUndefined();
  });

  it("assigns unique celestial icons on peer connect and broadcasts the map", () => {
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = router;
    runtime.localInstanceId = "gateway_one";
    runtime.celestialAssignments = new Map();
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    const sent: FederationProtocolEnvelope[] = [];
    runtime.visiblePeers = () => [
      { id: "client_one", status: "connected" },
      { id: "client_two", status: "connected" },
    ];
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => sent.push(envelope),
    });
    router.registerConnection({
      peerId: "client_two",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => sent.push(envelope),
    });
    runtime.reconcileCelestialAssignments();

    const assignments = runtime.celestialIconAssignments();
    const byInstance = new Map(
      assignments.map((entry) => [entry.instanceId, entry.icon]),
    );
    expect(byInstance.get("gateway_one")).toBe("sun");
    expect(new Set(byInstance.values()).size).toBe(3);

    const celestialBroadcasts = sent.filter(
      (envelope) =>
        envelope.kind === "notification"
        && envelope.method === "federation.celestialIcons",
    );
    expect(celestialBroadcasts.length).toBeGreaterThan(0);
    const lastBroadcast = celestialBroadcasts[
      celestialBroadcasts.length - 1
    ] as FederationProtocolEnvelope & {
      params: { assignments: CelestialIconAssignment[] };
    };
    expect(lastBroadcast.params.assignments).toHaveLength(3);
  });

  it("merges incoming celestial snapshots last-writer-wins and republishes on change only", () => {
    const router = new FederationRouter({ localInstanceId: "client_one" });
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = router;
    runtime.localInstanceId = "client_one";
    runtime.celestialAssignments = new Map([
      [
        "client_one",
        {
          instanceId: "client_one",
          icon: "moon" as const,
          source: "auto" as const,
          updatedAt: 1_000,
        },
      ],
    ]);
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    const published: AgentEvent[] = [];
    runtime.setAgentEventPublisher((event) => published.push(event));

    const snapshot = (
      id: string,
      assignments: CelestialIconAssignment[],
    ): FederationProtocolEnvelope => ({
      id,
      kind: "notification",
      method: "federation.celestialIcons",
      params: { assignments },
      protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: "gateway_one",
      targetInstanceId: "client_one",
      createdAt: 2_000,
    });

    const gatewaySnapshot: CelestialIconAssignment[] = [
      {
        instanceId: "gateway_one",
        icon: "sun",
        source: "auto",
        updatedAt: 2_000,
      },
      {
        instanceId: "client_one",
        icon: "black-hole",
        source: "override",
        updatedAt: 3_000,
      },
    ];

    expect(
      runtime.applyCelestialIcons(snapshot("celestial-1", gatewaySnapshot), "gateway_one"),
    ).toBe(true);
    const merged = new Map(
      runtime
        .celestialIconAssignments()
        .map((entry) => [entry.instanceId, entry]),
    );
    expect(merged.get("client_one")?.icon).toBe("black-hole");
    expect(merged.get("gateway_one")?.icon).toBe("sun");
    expect(
      published.filter(
        (event) =>
          event.notification.method === "federation/celestialIcons/changed",
      ),
    ).toHaveLength(1);

    // Replaying the same snapshot is a no-op: no extra publish.
    runtime.applyCelestialIcons(snapshot("celestial-2", gatewaySnapshot), "gateway_one");
    expect(
      published.filter(
        (event) =>
          event.notification.method === "federation/celestialIcons/changed",
      ),
    ).toHaveLength(1);

    // An older entry for the same instance loses the merge.
    runtime.applyCelestialIcons(
      snapshot("celestial-3", [
        {
          instanceId: "client_one",
          icon: "moon",
          source: "auto",
          updatedAt: 500,
        },
      ]),
      "gateway_one",
    );
    expect(
      new Map(
        runtime
          .celestialIconAssignments()
          .map((entry) => [entry.instanceId, entry]),
      ).get("client_one")?.icon,
    ).toBe("black-hole");
  });

  it("applies coordinator overrides locally and broadcasts them", async () => {
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = router;
    runtime.localInstanceId = "gateway_one";
    runtime.celestialAssignments = new Map();
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    const sent: FederationProtocolEnvelope[] = [];
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => sent.push(envelope),
    });

    const response = await runtime.setCelestialIcon({
      instanceId: "client_one",
      icon: "black-hole",
    });
    const override = response.assignments.find(
      (entry) => entry.instanceId === "client_one",
    );
    expect(override?.icon).toBe("black-hole");
    expect(override?.source).toBe("override");
    expect(
      sent.some(
        (envelope) =>
          envelope.kind === "notification"
          && envelope.method === "federation.celestialIcons",
      ),
    ).toBe(true);

    await expect(
      runtime.setCelestialIcon({ instanceId: "client_one", icon: "comet" }),
    ).rejects.toThrow(/invalid celestial icon/i);
  });

  it("resolves icon collisions: override keeps, oldest keeps, losers reassign", () => {
    const assignment = (
      instanceId: FederationInstanceId,
      icon: CelestialIconAssignment["icon"],
      updatedAt: number,
      source: "auto" | "override" = "auto",
    ): [FederationInstanceId, CelestialIconAssignment] => [
      instanceId,
      { instanceId, icon, source, updatedAt },
    ];
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = new FederationRouter({ localInstanceId: "gateway_one" });
    runtime.localInstanceId = "gateway_one";
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    runtime.visiblePeers = () => [
      { id: "client_a", status: "connected" },
      { id: "client_b", status: "connected" },
      { id: "client_c", status: "connected" },
    ];
    // Three instances collided on the moon while apart: the override entry
    // must keep it, the auto entries must both move to distinct free icons.
    runtime.celestialAssignments = new Map([
      assignment("gateway_one", "sun", 1_000),
      assignment("client_a", "moon", 5_000, "override"),
      assignment("client_b", "moon", 2_000),
      assignment("client_c", "moon", 3_000),
    ]);
    runtime.reconcileCelestialAssignments();

    const byInstance = new Map(
      runtime.celestialIconAssignments().map((entry) => [entry.instanceId, entry]),
    );
    expect(byInstance.get("client_a")).toMatchObject({
      icon: "moon",
      source: "override",
      updatedAt: 5_000,
    });
    expect(byInstance.get("client_b")?.icon).not.toBe("moon");
    expect(byInstance.get("client_c")?.icon).not.toBe("moon");
    expect(byInstance.get("client_b")?.icon).not.toBe(
      byInstance.get("client_c")?.icon,
    );
    const icons = [...byInstance.values()].map((entry) => entry.icon);
    expect(new Set(icons).size).toBe(icons.length);
  });

  it("keeps the oldest auto entry in a collision when no override is involved", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = new FederationRouter({ localInstanceId: "gateway_one" });
    runtime.localInstanceId = "gateway_one";
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    runtime.visiblePeers = () => [
      { id: "client_b", status: "connected" },
      { id: "client_c", status: "connected" },
    ];
    runtime.celestialAssignments = new Map([
      [
        "client_b",
        {
          instanceId: "client_b",
          icon: "moon" as const,
          source: "auto" as const,
          updatedAt: 2_000,
        },
      ],
      [
        "client_c",
        {
          instanceId: "client_c",
          icon: "moon" as const,
          source: "auto" as const,
          updatedAt: 3_000,
        },
      ],
    ]);
    runtime.reconcileCelestialAssignments();

    const byInstance = new Map(
      runtime.celestialIconAssignments().map((entry) => [entry.instanceId, entry]),
    );
    expect(byInstance.get("client_b")).toMatchObject({
      icon: "moon",
      updatedAt: 2_000,
    });
    expect(byInstance.get("client_c")?.icon).not.toBe("moon");
  });

  it("tombstones a revoked peer's icon and frees it for reuse", async () => {
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = router;
    runtime.localInstanceId = "gateway_one";
    runtime.store = () => ({
      getPeer: () => ({
        id: "client_one",
        label: "Studio Mac",
        role: "client",
        status: "connected",
        capabilities: [],
        canRevoke: true,
      }),
      listPeers: () => [],
      revokePeer: () => undefined,
    });
    runtime.celestialAssignments = new Map([
      [
        "client_one",
        {
          instanceId: "client_one",
          icon: "moon" as const,
          source: "auto" as const,
          updatedAt: 1_000,
        },
      ],
    ]);
    const sent: FederationProtocolEnvelope[] = [];
    router.registerConnection({
      peerId: "client_two",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => sent.push(envelope),
    });

    await runtime.revokePeer("client_one");

    expect(runtime.celestialIconFor("client_one")).toBeUndefined();
    const tombstone = runtime
      .celestialIconAssignments()
      .find((entry) => entry.instanceId === "client_one");
    expect(tombstone?.removed).toBe(true);
    const broadcast = sent.findLast(
      (envelope) =>
        envelope.kind === "notification"
        && envelope.method === "federation.celestialIcons",
    ) as (FederationProtocolEnvelope & {
      params: { assignments: CelestialIconAssignment[] };
    }) | undefined;
    expect(
      broadcast?.params.assignments.find(
        (entry) => entry.instanceId === "client_one",
      )?.removed,
    ).toBe(true);

    // The freed icon is reusable: a new peer picks the moon again.
    runtime.visiblePeers = () => [{ id: "client_three", status: "connected" }];
    runtime.reconcileCelestialAssignments();
    expect(runtime.celestialIconFor("client_three")).toBe("moon");
  });

  it("keeps a revoked peer tombstoned across reconcile (real visiblePeers)", async () => {
    // Deliberately does NOT stub visiblePeers: it retains revoked peers via
    // listPeers({ includeRevoked: true }) to feed the Settings list, and a
    // celestial pass that reads it directly both spares the revoked peer
    // from pruning and re-assigns it a live icon, undoing the tombstone.
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = router;
    runtime.localInstanceId = "gateway_one";
    let revoked = false;
    runtime.store = () => ({
      getPeer: () => ({
        id: "client_one",
        label: "Studio Mac",
        role: "client",
        status: "connected",
        capabilities: [],
        canRevoke: true,
      }),
      listPeers: (options?: { includeRevoked?: boolean }) =>
        revoked && !options?.includeRevoked
          ? []
          : [
              {
                id: "client_one",
                label: "Studio Mac",
                role: "client" as const,
                status: revoked ? ("revoked" as const) : ("connected" as const),
                capabilities: [],
              },
            ],
      revokePeer: () => {
        revoked = true;
      },
    });
    runtime.celestialAssignments = new Map([
      [
        "client_one",
        {
          instanceId: "client_one",
          icon: "moon" as const,
          source: "auto" as const,
          updatedAt: 1_000,
        },
      ],
    ]);

    await runtime.revokePeer("client_one");
    expect(runtime.celestialIconFor("client_one")).toBeUndefined();

    // Any later peer connect reconciles; the tombstone must survive it.
    runtime.reconcileCelestialAssignments();
    expect(runtime.celestialIconFor("client_one")).toBeUndefined();
    expect(
      runtime
        .celestialIconAssignments()
        .find((entry) => entry.instanceId === "client_one")?.removed,
    ).toBe(true);
  });

  it("tombstones a revoked peer even without an explicit revoke call", () => {
    // The prune pass is the safety net: a peer revoked by an earlier build
    // (or in a session whose removeCelestialAssignment never ran) still
    // loses its icon on the next reconcile.
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = new FederationRouter({ localInstanceId: "gateway_one" });
    runtime.localInstanceId = "gateway_one";
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: (options?: { includeRevoked?: boolean }) =>
        options?.includeRevoked
          ? [
              {
                id: "client_one",
                label: "Studio Mac",
                role: "client" as const,
                status: "revoked" as const,
                capabilities: [],
              },
            ]
          : [],
    });
    runtime.celestialAssignments = new Map([
      [
        "client_one",
        {
          instanceId: "client_one",
          icon: "moon" as const,
          source: "auto" as const,
          updatedAt: 1_000,
        },
      ],
    ]);

    runtime.reconcileCelestialAssignments();

    expect(runtime.celestialIconFor("client_one")).toBeUndefined();
  });

  it("prunes entries unknown to the directory and store, sparing enrolled peers", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = new FederationRouter({ localInstanceId: "gateway_one" });
    runtime.localInstanceId = "gateway_one";
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [{ id: "enrolled_offline" }],
    });
    runtime.visiblePeers = () => [];
    runtime.celestialAssignments = new Map([
      [
        "enrolled_offline",
        {
          instanceId: "enrolled_offline",
          icon: "moon" as const,
          source: "auto" as const,
          updatedAt: 1_000,
        },
      ],
      [
        "long_gone",
        {
          instanceId: "long_gone",
          icon: "ringed-planet" as const,
          source: "auto" as const,
          updatedAt: 1_000,
        },
      ],
    ]);
    runtime.reconcileCelestialAssignments();

    expect(runtime.celestialIconFor("enrolled_offline")).toBe("moon");
    expect(runtime.celestialIconFor("long_gone")).toBeUndefined();
    const tombstone = runtime
      .celestialIconAssignments()
      .find((entry) => entry.instanceId === "long_gone");
    expect(tombstone?.removed).toBe(true);
  });

  it("rejects malformed instance ids and bounds snapshot growth", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = new FederationRouter({ localInstanceId: "client_one" });
    runtime.localInstanceId = "client_one";
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    runtime.celestialAssignments = new Map();
    const assignments: CelestialIconAssignment[] = [
      {
        instanceId: "not a valid id!",
        icon: "moon",
        source: "auto",
        updatedAt: 2_000,
      },
    ];
    for (let index = 0; index < 100; index += 1) {
      assignments.push({
        instanceId: `flood_${index}`,
        icon: "black-hole",
        source: "auto",
        updatedAt: 2_000,
      });
    }
    runtime.applyCelestialIcons(
      {
        id: "celestial-flood",
        kind: "notification",
        method: "federation.celestialIcons",
        params: { assignments },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 2_000,
      },
      "gateway_one",
    );

    const merged = runtime.celestialIconAssignments();
    expect(merged.length).toBeLessThanOrEqual(MAX_CELESTIAL_ASSIGNMENTS);
    expect(
      merged.some((entry) => entry.instanceId === "not a valid id!"),
    ).toBe(false);
    // Entries for already-known instances still merge at the cap.
    const knownUpdate = runtime.applyCelestialIcons(
      {
        id: "celestial-known",
        kind: "notification",
        method: "federation.celestialIcons",
        params: {
          assignments: [
            {
              instanceId: "flood_0",
              icon: "moon",
              source: "auto",
              updatedAt: 3_000,
            },
          ],
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 3_000,
      },
      "gateway_one",
    );
    expect(knownUpdate).toBe(true);
    expect(runtime.celestialIconFor("flood_0")).toBe("moon");
  });

  it("expires stale tombstones on the client receive path and keeps them off the cap", () => {
    // A pure client never reconciles, so applyCelestialIcons owns expiry
    // there; and tombstones must not consume the entry budget or a churning
    // federation would starve out real peers.
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = new FederationRouter({ localInstanceId: "client_one" });
    runtime.localInstanceId = "client_one";
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    const stale = Date.now() - 8 * 24 * 60 * 60_000;
    const assignments = new Map<FederationInstanceId, CelestialIconAssignment>([
      [
        "long_gone",
        {
          instanceId: "long_gone",
          icon: "moon",
          source: "auto",
          updatedAt: stale,
          removed: true,
        },
      ],
    ]);
    // Fill the rest of the budget with fresh tombstones: they should not
    // block the one live entry arriving below.
    for (let index = 0; index < MAX_CELESTIAL_ASSIGNMENTS; index += 1) {
      assignments.set(`dead_${index}`, {
        instanceId: `dead_${index}`,
        icon: "black-hole",
        source: "auto",
        updatedAt: 1_000,
        removed: true,
      });
    }
    runtime.celestialAssignments = assignments;

    runtime.applyCelestialIcons(
      {
        id: "celestial-live",
        kind: "notification",
        method: "federation.celestialIcons",
        params: {
          assignments: [
            {
              instanceId: "gateway_one",
              icon: "sun",
              source: "auto",
              updatedAt: 2_000,
            },
          ],
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 2_000,
      },
      "gateway_one",
    );

    // The stale tombstone is gone; fresh ones remain but did not crowd out
    // the newly advertised live gateway.
    expect(
      runtime
        .celestialIconAssignments()
        .some((entry) => entry.instanceId === "long_gone"),
    ).toBe(false);
    expect(runtime.celestialIconFor("gateway_one")).toBe("sun");
  });

  it("clears an operator override back to auto and broadcasts the reset", async () => {
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = router;
    runtime.localInstanceId = "gateway_one";
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    runtime.celestialAssignments = new Map([
      [
        "gateway_one",
        {
          instanceId: "gateway_one",
          icon: "sun" as const,
          source: "auto" as const,
          updatedAt: 1_000,
        },
      ],
      [
        "client_one",
        {
          instanceId: "client_one",
          icon: "black-hole" as const,
          source: "override" as const,
          updatedAt: 2_000,
        },
      ],
    ]);
    const sent: FederationProtocolEnvelope[] = [];
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => sent.push(envelope),
    });

    const response = await runtime.setCelestialIcon({
      instanceId: "client_one",
      icon: null,
    });
    const cleared = response.assignments.find(
      (entry) => entry.instanceId === "client_one",
    );
    expect(cleared?.source).toBe("auto");
    expect(cleared?.icon).toBe("moon");
    expect(cleared?.updatedAt).toBeGreaterThan(2_000);
    expect(
      sent.some(
        (envelope) =>
          envelope.kind === "notification"
          && envelope.method === "federation.celestialIcons",
      ),
    ).toBe(true);

    await expect(
      runtime.setCelestialIcon({ instanceId: "not a valid id!", icon: null }),
    ).rejects.toThrow(/invalid celestial icon/i);
  });

  it("applies an incoming tombstone and stops reporting the icon", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness;
    runtime.router = new FederationRouter({ localInstanceId: "client_one" });
    runtime.localInstanceId = "client_one";
    runtime.store = () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    });
    runtime.celestialAssignments = new Map([
      [
        "client_two",
        {
          instanceId: "client_two",
          icon: "moon" as const,
          source: "auto" as const,
          updatedAt: 1_000,
        },
      ],
    ]);

    runtime.applyCelestialIcons(
      {
        id: "celestial-tombstone",
        kind: "notification",
        method: "federation.celestialIcons",
        params: {
          assignments: [
            {
              instanceId: "client_two",
              icon: "moon",
              source: "auto",
              updatedAt: 2_000,
              removed: true,
            },
          ],
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 2_000,
      },
      "gateway_one",
    );

    expect(runtime.celestialIconFor("client_two")).toBeUndefined();
    expect(
      runtime
        .celestialIconAssignments()
        .find((entry) => entry.instanceId === "client_two")?.removed,
    ).toBe(true);
  });
});


describe("advertised capabilities", () => {
  it("advertises owner-side thread MCP access to remote viewers", () => {
    expect(DEFAULT_CAPABILITIES).toContain("thread_mcp_connections");
    expect(DEFAULT_CAPABILITIES).toContain("thread_todos");
  });

  it("advertises queue reordering, which viewers need before they offer a drag", () => {
    expect(DEFAULT_CAPABILITIES).toContain("turn_queue_reorder");
    expect(DEFAULT_CAPABILITIES).toContain("turn_control");
  });

  it("advertises queue pausing, which viewers need before they offer a pause", () => {
    expect(DEFAULT_CAPABILITIES).toContain("turn_queue_pause");
  });

  it("advertises bulk display reads, which viewers need before they refresh in one read", () => {
    expect(DEFAULT_CAPABILITIES).toContain("thread_display_bulk_reads");
  });

  it("advertises turn reply reads, which messaging gateways need before they skip the page", () => {
    expect(DEFAULT_CAPABILITIES).toContain("turn_assistant_reply");
  });

  it("advertises PR watch control, which viewers need before they offer Stop or Watch CI", () => {
    expect(DEFAULT_CAPABILITIES).toContain("thread_pr_watch_control_v1");
  });

  it("advertises project Forge Automation, which viewers need before they offer its menu", () => {
    expect(DEFAULT_CAPABILITIES).toContain("project_forge_automation");
  });
});

describe("Cloudflare listener reachability", () => {
  it.each(["127.0.0.1", "0.0.0.0"])("accepts the loopback origin through %s", (host) => {
    const securityProbes = {};
    const runtime = Object.assign(Object.create(DesktopFederationRuntime.prototype), {
      server: { securityProbes }, listenUrl: `ws://${host}:47830`, stopping: false,
    }) as DesktopFederationRuntime;
    expect(runtime.loopbackListenPort()).toBe(47830);
    expect(runtime.cloudflareSecurityProbes(47830)).toBe(securityProbes);
    expect(() => runtime.cloudflareSecurityProbes(47831)).toThrow();
  });

  it("does not claim a LAN-only or stopped listener is reachable on loopback", () => {
    const runtime = Object.assign(Object.create(DesktopFederationRuntime.prototype), {
      server: {}, listenUrl: "ws://192.168.1.2:47830", stopping: false,
    }) as DesktopFederationRuntime;
    expect(runtime.loopbackListenPort()).toBeUndefined();
    expect(() => runtime.cloudflareSecurityProbes(47830))
      .toThrow("The gateway listens on 192.168.1.2:47830, which the Cloudflare tunnel cannot reach.");
    Object.assign(runtime, { listenUrl: "ws://0.0.0.0:47830", stopping: true });
    expect(runtime.loopbackListenPort()).toBeUndefined();
  });

  it.each([
    ["::1", "::1"],
    ["[::1]", "[::1]"],
    ["::", "::"],
    ["[::]", "[::]"],
    ["fd7a:115c:a1e0::1", "fd7a:115c:a1e0::1"],
    ["127.0.0.1", "127.0.0.1"],
    ["0.0.0.0", "0.0.0.0"],
  ])("extracts live bound host %s from listenUrl in directListenerInfo instead of falling back to saved config", (boundHost, expectedHost) => {
    const settings = vi.spyOn(desktopSettingsSingleton, "getDesktopSettingsService").mockReturnValue({
      readFederationConfig: () => ({ mode: "gateway", listenHost: "0.0.0.0", listenPort: 47830 }),
    } as unknown as ReturnType<typeof desktopSettingsSingleton.getDesktopSettingsService>);
    try {
      const runtime = Object.assign(Object.create(DesktopFederationRuntime.prototype), {
        server: {}, listenUrl: `ws://${boundHost}:47830`, stopping: false,
      }) as DesktopFederationRuntime;
      const info = runtime.directListenerInfo();
      expect(info.listenHost).toBe(expectedHost);
      expect(info.listenPort).toBe(47830);
      expect(info.listenerRunning).toBe(true);
    } finally {
      settings.mockRestore();
    }
  });
});

describe("federation short names", () => {
  it("keeps the default target bare beside a same-label peer with an unknown profile", () => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness & {
      shortNames: { shortLabelFor: () => string | undefined };
    };
    const base = { label: "Host", status: "connected", capabilities: ["remote_window" as const] };
    const peers = [{ ...base, id: "pwr_default", profileName: "default" }, { ...base, id: "pwr_legacy" }];
    vi.spyOn(runtime, "visiblePeers").mockReturnValue(peers);
    vi.spyOn(runtime.shortNames, "shortLabelFor").mockReturnValue("Mini");

    expect(runtime.connectedPeerTargets()).toMatchObject([
      { target: { instanceId: "pwr_default" }, label: "Host", shortLabel: "Mini" },
      { target: { instanceId: "pwr_legacy" }, label: "Host (profile unknown)", shortLabel: "Mini (profile unknown)" },
    ]);
  });

  it("merges the gateway's short-name map, re-sends it onward only, and tells renderers", async () => {
    const meta = new Map<string, string>([["federation_gateway_instance_id", "gateway_one"]]);
    const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(true);
    const db = vi.spyOn(appState, "getAppStateDb").mockReturnValue({
      getMeta: (key: string) => meta.get(key),
      setMeta: (key: string, value: string) => {
        meta.set(key, value);
      },
    } as unknown as ReturnType<typeof appState.getAppStateDb>);
    try {
      const router = new FederationRouter({ localInstanceId: "hub_one" });
      const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness & {
        shortNames: { shortLabelFor: (id: string, label: string) => string | undefined };
      };
      runtime.router = router;
      runtime.localInstanceId = "hub_one";
      const toGateway: FederationProtocolEnvelope[] = [];
      const toClient: FederationProtocolEnvelope[] = [];
      router.registerConnection({
        peerId: "gateway_one",
        capabilities: ["thread_navigation"],
        sendEnvelope: (envelope) => toGateway.push(envelope),
      });
      router.registerConnection({
        peerId: "client_one",
        capabilities: ["thread_navigation"],
        sendEnvelope: (envelope) => toClient.push(envelope),
      });
      const published: AgentEvent[] = [];
      let labelChanges = 0;
      runtime.setAgentEventPublisher((event) => published.push(event));
      runtime.onPeerLabelsChanged(() => { labelChanges += 1; });
      const snapshot: FederationProtocolEnvelope = {
        id: "short-names-1",
        kind: "notification",
        method: "federation.instanceShortNames",
        params: {
          entries: [{
            instanceId: "client_two",
            shortLabel: "M5 Max",
            basis: "Studio-MBP-M5-Max",
            source: "auto",
            updatedAt: 2_000,
          }],
        },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "hub_one",
        createdAt: 2_000,
      };

      await runtime.receiveEnvelope(snapshot, "gateway_one");
      await runtime.receiveEnvelope({ ...snapshot, id: "short-names-2" }, "gateway_one");

      expect(runtime.shortNames.shortLabelFor("client_two", "Studio-MBP-M5-Max")).toBe("M5 Max");
      expect(JSON.parse(meta.get("federation_instance_short_names")!)).toHaveLength(1);
      // The replay changed nothing: one onward send, none back to the source.
      expect(toGateway).toHaveLength(0);
      expect(toClient.filter((envelope) =>
        envelope.kind === "notification" && envelope.method === "federation.instanceShortNames"))
        .toHaveLength(1);
      expect(published.filter((event) => event.notification.method === "federation/shortNames/changed"))
        .toHaveLength(1);
      expect(labelChanges).toBe(1);
    } finally {
      db.mockRestore();
      initialized.mockRestore();
    }
  });

  it("is safe to send to a peer that predates it: an unknown notification routes as handled, with no reply", async () => {
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "old_peer" });
    router.registerConnection({
      peerId: "gateway_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    const result = await router.routeEnvelope({
      envelope: {
        id: "short-names-1",
        kind: "notification",
        method: "federation.instanceShortNames",
        params: { entries: [] },
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "old_peer",
        createdAt: 1,
      },
      sourcePeerId: "gateway_one",
    });
    expect(result).toEqual({ status: "handled" });
    expect(replies).toEqual([]);
  });
});

// The authenticated peer-directory event owns route liveness, including a
// sibling disappearing while our connection to its gateway remains healthy.
it("rejects no-deadline requests when their relayed owner disconnects", async () => {
  await fc.assert(fc.asyncProperty(fc.uuid(), async (peerId) => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness & {
      rpcByPeer: Map<string, FederationRpcEndpoint>;
    };
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: peerId, sendEnvelope: () => undefined });
    runtime.rpcByPeer.set(peerId, rpc);
    let rejected = false;
    const pending = rpc.request({ method: "file.push.checkpoint", params: {}, timeoutMs: null })
      .catch(() => { rejected = true; });
    try {
      runtime.publishPeerStatus(peerId, "disconnected");
      await Promise.resolve();
      await Promise.resolve();
      expect(rejected).toBe(true);
      expect(runtime.rpcByPeer.has(peerId)).toBe(false);
    } finally {
      rpc.rejectAll(new Error("fixture cleanup"));
      await pending;
    }
  }), { numRuns: 10 });
});

it("an upstream disconnect preserves requests on an independent live direct connection", async () => {
  await fc.assert(fc.asyncProperty(fc.uuid(), async (peerId) => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness & {
      rpcByPeer: Map<string, FederationRpcEndpoint>;
      disconnectAdvertisedPeers: (reason: string) => void;
    };
    runtime.router = new FederationRouter({ localInstanceId: "viewer" });
    runtime.router.registerConnection({ peerId, capabilities: [], sendEnvelope: () => undefined });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: peerId, sendEnvelope: () => undefined });
    runtime.rpcByPeer.set(peerId, rpc);
    let rejected = false;
    const pending = rpc.request({ method: "file.push.checkpoint", params: {}, timeoutMs: null })
      .catch(() => { rejected = true; });
    try {
      runtime.disconnectAdvertisedPeers("The upstream gateway dropped.");
      await Promise.resolve();
      await Promise.resolve();
      expect(rejected).toBe(false);
      expect(runtime.rpcByPeer.get(peerId)).toBe(rpc);
    } finally {
      rpc.rejectAll(new Error("fixture cleanup"));
      await pending;
    }
  }), { numRuns: 10 });
});

it("Retry Now wakes a target's upstream route without waking an unrelated link", () => {
  fc.assert(fc.property(fc.boolean(), (usesUpstream) => {
    const runtime = new DesktopFederationRuntime() as unknown as RuntimeHarness & {
      stopping: boolean;
      reconnectTimer?: ReturnType<typeof setTimeout>;
      remotePeerDirectory: Map<string, unknown>;
      connectToGateway: () => Promise<void>;
      retryHandoffNow: (targetInstanceId: string) => void;
    };
    runtime.stopping = false;
    runtime.gatewayInstanceId = "upstream-gateway";
    runtime.remotePeerDirectory.set("upstream-owner", { id: "upstream-owner" });
    const connect = vi.fn(async () => undefined);
    runtime.connectToGateway = connect;
    const timer = setTimeout(() => undefined, 0);
    runtime.reconnectTimer = timer;
    try {
      runtime.retryHandoffNow(usesUpstream ? "upstream-owner" : "independent-peer");
      expect(connect).toHaveBeenCalledTimes(usesUpstream ? 1 : 0);
    } finally {
      clearTimeout(timer);
    }
  }));
});
