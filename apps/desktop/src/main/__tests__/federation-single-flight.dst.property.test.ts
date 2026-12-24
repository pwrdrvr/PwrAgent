import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FederationCapability,
  FederationInstanceId,
  FederationProtocolEnvelope,
  FederationRequestEnvelope,
} from "@pwragent/shared/contracts/federation";
import type { ServiceThread, ThreadService } from "@pwragent/shared/contracts/federation-services";
import {
  FEDERATION_SERVICE_CAPABILITY,
  FEDERATION_SERVICE_METHODS,
  FEDERATION_SERVICE_V2_CAPABILITY,
} from "@pwragent/shared/contracts/federation-services";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import {
  FEDERATION_BACKEND_METHODS,
  FederationRemoteBackendClient,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { FederationOutboundQueue } from "../federation/federation-transport";
import { dstRunCount } from "./helpers/dst-kit";

const VIEWER_ID: FederationInstanceId = "viewer_m5";
const OWNER_ID: FederationInstanceId = "owner_m4";
const SERVICE_CAPABILITIES: FederationCapability[] = [
  FEDERATION_SERVICE_CAPABILITY,
  FEDERATION_SERVICE_V2_CAPABILITY,
];

type SendCallbacks = {
  onQueued?: () => void;
  beforeWrite?: (envelope: FederationProtocolEnvelope) => FederationProtocolEnvelope | undefined;
  onDispatched?: () => void;
  onSendError?: (error: Error) => void;
};

type QueuedOutbound = {
  envelope: FederationProtocolEnvelope;
  callbacks?: SendCallbacks;
};

type QueuedReply = {
  envelope: FederationProtocolEnvelope;
};

function makeService(threadId: string, serviceId = `svc-${threadId}`): ThreadService {
  return {
    backend: "codex",
    threadId,
    serviceId,
    ownerInstanceId: OWNER_ID,
    ownerSessionId: "session-1",
    address: "127.0.0.1",
    port: 3000,
    protocol: "http",
    name: `Preview ${threadId}`,
    description: "",
    createdAt: 1,
    expiresAt: 10_000_000,
  };
}

function requestKey(envelope: FederationProtocolEnvelope): string | undefined {
  if (envelope.kind !== "request") return undefined;
  if (envelope.method === FEDERATION_SERVICE_METHODS.list) {
    const thread = envelope.params as ServiceThread;
    return `${envelope.method}:${thread.backend}:${thread.threadId}`;
  }
  return `${envelope.method}:${JSON.stringify(envelope.params)}`;
}

/**
 * Fake transport with a slow, backed-up outbound send queue and delayed reply
 * delivery. Models a saturated Wi-Fi link where large frames delay outbound
 * writes and replies arrive well past a naive 5-second wall-clock timeout.
 */
class SlowBackedUpTransport {
  readonly outboundQueue: QueuedOutbound[] = [];
  readonly inFlightOnWire = new Map<string, FederationRequestEnvelope>();
  readonly replyQueue: QueuedReply[] = [];
  readonly wireDispatched: FederationProtocolEnvelope[] = [];
  readonly cancelledBeforeWire: string[] = [];
  readonly routerErrors: Array<{ requestId?: string; code: string }> = [];
  droppedResponses = 0;

  private connected = true;

  constructor(
    private readonly ownerRouter: FederationRouter,
    private readonly deliverToViewer: (envelope: FederationProtocolEnvelope) => boolean,
  ) {
    this.ownerRouter.registerConnection({
      peerId: VIEWER_ID,
      capabilities: SERVICE_CAPABILITIES,
      sendEnvelope: (envelope) => {
        if (!this.connected) return;
        this.replyQueue.push({ envelope });
      },
    });
  }

  get isConnected(): boolean {
    return this.connected;
  }

  sendEnvelope = (
    envelope: FederationProtocolEnvelope,
    callbacks?: SendCallbacks,
  ): void => {
    if (!this.connected) {
      throw new Error(`Federation peer ${OWNER_ID} is not connected.`);
    }
    this.outboundQueue.push({ envelope, callbacks });
    callbacks?.onQueued?.();
  };

  cancelEnvelope = (envelopeId: string): boolean => {
    const index = this.outboundQueue.findIndex((entry) => entry.envelope.id === envelopeId);
    if (index === -1) return false;
    this.outboundQueue.splice(index, 1);
    this.cancelledBeforeWire.push(envelopeId);
    return true;
  };

  /** Count envelopes for `key` that are either queued unsent or on the wire awaiting reply. */
  activeCountForKey(key: string): number {
    let count = 0;
    for (const entry of this.outboundQueue) {
      if (requestKey(entry.envelope) === key) count += 1;
    }
    for (const envelope of this.inFlightOnWire.values()) {
      if (requestKey(envelope) === key) count += 1;
    }
    return count;
  }

  maxActiveCountAcrossKeys(): { key?: string; count: number } {
    const counts = new Map<string, number>();
    for (const entry of this.outboundQueue) {
      const key = requestKey(entry.envelope);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const envelope of this.inFlightOnWire.values()) {
      const key = requestKey(envelope);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let maxKey: string | undefined;
    let maxCount = 0;
    for (const [key, count] of counts) {
      if (count > maxCount) {
        maxCount = count;
        maxKey = key;
      }
    }
    return { key: maxKey, count: maxCount };
  }

  /** Flush the oldest queued envelope onto the wire and route it to the owner. */
  async flushOneOutbound(): Promise<boolean> {
    if (!this.connected) return false;
    const entry = this.outboundQueue.shift();
    if (!entry) return false;
    const finalized = entry.callbacks?.beforeWrite
      ? entry.callbacks.beforeWrite(entry.envelope)
      : entry.envelope;
    if (!finalized) {
      this.cancelledBeforeWire.push(entry.envelope.id);
      return true;
    }
    this.wireDispatched.push(finalized);
    if (finalized.kind === "request") {
      this.inFlightOnWire.set(finalized.id, finalized);
    }
    entry.callbacks?.onDispatched?.();
    await this.ownerRouter.routeEnvelope({
      envelope: finalized,
      sourcePeerId: VIEWER_ID,
    });
    return true;
  }

  /** Deliver the oldest owner reply back to the viewer. */
  deliverOneReply(): boolean {
    if (!this.connected) return false;
    const reply = this.replyQueue.shift();
    if (!reply) return false;
    const envelope = reply.envelope;
    if (envelope.kind === "response") {
      this.inFlightOnWire.delete(envelope.requestId);
    } else if (envelope.kind === "error") {
      if (envelope.requestId) this.inFlightOnWire.delete(envelope.requestId);
      this.routerErrors.push({ requestId: envelope.requestId, code: envelope.error.code });
    }
    const accepted = this.deliverToViewer(envelope);
    if (!accepted && (envelope.kind === "response" || envelope.kind === "error")) {
      this.droppedResponses += 1;
    }
    return true;
  }

  disconnect(): void {
    this.connected = false;
    this.outboundQueue.length = 0;
    this.inFlightOnWire.clear();
    this.replyQueue.length = 0;
  }

  reconnect(): void {
    this.connected = true;
  }
}

type RuntimeInternals = {
  localInstanceId: FederationInstanceId;
  router?: FederationRouter;
  rpcByPeer: Map<FederationInstanceId, FederationRpcEndpoint>;
  visiblePeers: () => unknown[];
  viewerCapabilitiesFor: () => FederationCapability[];
  unregisterPeer: (peerId: FederationInstanceId) => void;
};

function createRuntimeHarness() {
  const viewer = new DesktopFederationRuntime();
  const internals = viewer as unknown as RuntimeInternals;
  internals.localInstanceId = VIEWER_ID;
  internals.router = new FederationRouter({ localInstanceId: VIEWER_ID });

  const ownerRouter = new FederationRouter({ localInstanceId: OWNER_ID });
  ownerRouter.registerHandler(FEDERATION_SERVICE_METHODS.list, (envelope) => {
    const thread = envelope.params as ServiceThread;
    return [makeService(thread.threadId)];
  });
  ownerRouter.registerHandler(FEDERATION_SERVICE_METHODS.remove, () => ({ ok: true }));

  const transport = new SlowBackedUpTransport(ownerRouter, (envelope) => {
    const rpc = internals.rpcByPeer.get(OWNER_ID);
    return rpc ? rpc.receiveEnvelope(envelope) : false;
  });

  const registerConnection = () => {
    internals.router!.registerConnection({
      peerId: OWNER_ID,
      capabilities: SERVICE_CAPABILITIES,
      sendEnvelope: transport.sendEnvelope,
      cancelEnvelope: transport.cancelEnvelope,
    });
  };
  registerConnection();

  vi.spyOn(internals, "visiblePeers").mockImplementation(() => [{
    id: OWNER_ID,
    label: "Owner M4",
    shortLabel: "M4",
    status: transport.isConnected ? "connected" : "disconnected",
    capabilities: SERVICE_CAPABILITIES,
    receiverPermissions: { portForwarding: true },
  }]);
  vi.spyOn(internals, "viewerCapabilitiesFor").mockReturnValue(SERVICE_CAPABILITIES);

  return {
    viewer,
    internals,
    ownerRouter,
    transport,
    disconnectPeer: () => {
      transport.disconnect();
      internals.unregisterPeer(OWNER_ID);
    },
    reconnectPeer: () => {
      transport.reconnect();
      registerConnection();
    },
    close: async () => {
      await viewer.stop();
    },
  };
}

type DstAction =
  | { kind: "watch"; windowId: 1 | 2 | 3; threadId: "t1" | "t2" }
  | { kind: "leave"; windowId: 1 | 2 | 3 }
  | { kind: "advance"; ms: number }
  | { kind: "flushOutbound" }
  | { kind: "deliverReply" }
  | { kind: "disconnect" }
  | { kind: "reconnect" };

const dstActionArb: fc.Arbitrary<DstAction> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("watch" as const), windowId: fc.constantFrom(1 as const, 2 as const, 3 as const), threadId: fc.constantFrom("t1" as const, "t2" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("leave" as const), windowId: fc.constantFrom(1 as const, 2 as const, 3 as const) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("advance" as const), ms: fc.constantFrom(1_000, 3_000, 6_000, 12_000) }) },
  { weight: 3, arbitrary: fc.constant({ kind: "flushOutbound" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "deliverReply" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "disconnect" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "reconnect" as const }) },
);

// Let the full promise chain settle without advancing the simulated clock
// or dispatching a frame the schedule has not selected.
const drainContinuations = () => new Promise<void>(resolve => setImmediate(resolve));

async function replaySingleFlightScenario(actions: readonly DstAction[]): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(100_000);
  const harness = createRuntimeHarness();
  const activeWatches = new Map<number, {
    viewId: string;
    threadId: "t1" | "t2";
    epoch: number;
    settled: boolean;
    error?: Error;
    services?: ThreadService[];
    cancelled?: boolean;
  }>();
  let viewSeq = 0;
  let connectionEpoch = 1;

  try {
    for (const action of actions) {
      if (action.kind === "watch") {
        const existing = activeWatches.get(action.windowId);
        // Simulate a single-flight viewer watch loop: if this window already has an
        // unsettled watch on the same thread, don't start a second loop unless it
        // has settled. If switching threads, start a new viewId.
        const viewId = existing && existing.threadId === action.threadId
          ? existing.viewId
          : `view-${++viewSeq}`;
        const state: {
          viewId: string;
          threadId: "t1" | "t2";
          epoch: number;
          settled: boolean;
          error?: Error;
          services?: ThreadService[];
          cancelled?: boolean;
        } = { viewId, threadId: action.threadId, epoch: connectionEpoch, settled: false };
        activeWatches.set(action.windowId, state);
        void harness.viewer.threadServiceAction(action.windowId, {
          action: "watch",
          viewId,
          backend: "codex",
          threadId: action.threadId,
          instanceId: OWNER_ID,
        }).then((response) => {
          state.settled = true;
          state.services = response.services;
          state.cancelled = response.cancelled;
        }, (error: unknown) => {
          state.settled = true;
          state.error = error instanceof Error ? error : new Error(String(error));
        });
        await drainContinuations();
      } else if (action.kind === "leave") {
        const existing = activeWatches.get(action.windowId);
        if (existing) {
          activeWatches.delete(action.windowId);
          await harness.viewer.threadServiceAction(action.windowId, {
            action: "leave",
            viewId: existing.viewId,
            backend: "codex",
            threadId: existing.threadId,
            instanceId: OWNER_ID,
          });
        }
      } else if (action.kind === "advance") {
        await vi.advanceTimersByTimeAsync(action.ms);
      } else if (action.kind === "flushOutbound") {
        await harness.transport.flushOneOutbound();
      } else if (action.kind === "deliverReply") {
        harness.transport.deliverOneReply();
        await drainContinuations();
      } else if (action.kind === "disconnect") {
        if (harness.transport.isConnected) {
          connectionEpoch += 1;
          harness.disconnectPeer();
          await drainContinuations();
        }
      } else if (action.kind === "reconnect") {
        if (!harness.transport.isConnected) {
          connectionEpoch += 1;
          harness.reconnectPeer();
        }
      }

      // Invariant I1: At most one request per key is ever queued or awaiting a response.
      const peak = harness.transport.maxActiveCountAcrossKeys();
      expect(peak.count).toBeLessThanOrEqual(1);

      // Invariant I3: While connected, no active watch may ever fail with a timeout.
      if (harness.transport.isConnected) {
        for (const watch of activeWatches.values()) {
          if (watch.error) {
            expect(watch.error.message).not.toMatch(/timed out/i);
          }
        }
      }

      // Invariant I5: No queued request may be rejected by the owner with deadline_expired.
      expect(harness.transport.routerErrors.filter((entry) => entry.code === "deadline_expired")).toEqual([]);
    }

    // Drain remaining queued frames and replies while connected: every remaining
    // active watch from the current connection epoch must receive its late response.
    if (harness.transport.isConnected) {
      let guard = 0;
      while ((harness.transport.outboundQueue.length > 0 || harness.transport.replyQueue.length > 0) && guard < 100) {
        guard += 1;
        await harness.transport.flushOneOutbound();
        harness.transport.deliverOneReply();
        await drainContinuations();
      }
      for (const watch of activeWatches.values()) {
        if (!watch.cancelled && watch.epoch === connectionEpoch) {
          expect(watch.error).toBeUndefined();
          expect(watch.settled).toBe(true);
          expect(watch.services).toEqual([makeService(watch.threadId)]);
        }
      }
    }
  } finally {
    await harness.close();
    vi.useRealTimers();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Federation single-flight & slow-transport DST", () => {
  it("shares one in-flight services.v1.list across two views on a slow backed-up queue and delivers the late response to both", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(100_000);
    const harness = createRuntimeHarness();
    try {
      const watch1 = harness.viewer.threadServiceAction(1, {
        action: "watch", viewId: "v1", backend: "codex", threadId: "t1", instanceId: OWNER_ID,
      });
      const watch2 = harness.viewer.threadServiceAction(2, {
        action: "watch", viewId: "v2", backend: "codex", threadId: "t1", instanceId: OWNER_ID,
      });

      // Single-flight across windows: only one envelope queued for (owner, codex, t1).
      expect(harness.transport.activeCountForKey(`${FEDERATION_SERVICE_METHODS.list}:codex:t1`)).toBe(1);

      // Slow link: 8 seconds pass while the envelope sits behind a large frame.
      await vi.advanceTimersByTimeAsync(8_000);
      expect(harness.transport.activeCountForKey(`${FEDERATION_SERVICE_METHODS.list}:codex:t1`)).toBe(1);

      // The queue finally drains onto the wire, and 4 seconds later the owner replies.
      await harness.transport.flushOneOutbound();
      await vi.advanceTimersByTimeAsync(4_000);
      harness.transport.deliverOneReply();

      const [res1, res2] = await Promise.all([watch1, watch2]);
      expect(res1.services).toEqual([makeService("t1")]);
      expect(res2.services).toEqual([makeService("t1")]);
      expect(harness.transport.wireDispatched).toHaveLength(1);
      expect(harness.transport.droppedResponses).toBe(0);
      expect(harness.transport.routerErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it("starts relative RPC timeouts only once dispatched onto the wire and refreshes wire deadlineAt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(10_000);
    const ownerRouter = new FederationRouter({ localInstanceId: OWNER_ID });
    ownerRouter.registerHandler("test.slow", () => ({ ok: true }));
    let endpoint!: FederationRpcEndpoint;
    const transport = new SlowBackedUpTransport(ownerRouter, (envelope) => endpoint.receiveEnvelope(envelope));
    endpoint = new FederationRpcEndpoint({
      localInstanceId: VIEWER_ID,
      remoteInstanceId: OWNER_ID,
      sendEnvelope: transport.sendEnvelope,
      cancelEnvelope: transport.cancelEnvelope,
    });

    const pending = endpoint.request<{ ok: boolean }>({
      method: "test.slow",
      params: { key: "a" },
      timeoutMs: 5_000,
    });

    // Wait 7 seconds while the request is still in the local send queue.
    await vi.advanceTimersByTimeAsync(7_000);
    expect(transport.outboundQueue).toHaveLength(1);

    // Flush onto the wire at t = 17_000: deadlineAt must be refreshed to 22_000 so
    // FederationRouter.checkDeadline accepts it, and the 5s wire timer starts now.
    await transport.flushOneOutbound();
    expect(transport.wireDispatched[0]).toMatchObject({ deadlineAt: 22_000 });
    expect(transport.routerErrors).toEqual([]);

    // Reply arrives 3 seconds after wire dispatch (t = 20_000, 10s after request creation).
    await vi.advanceTimersByTimeAsync(3_000);
    transport.deliverOneReply();

    await expect(pending).resolves.toEqual({ ok: true });
    expect(transport.droppedResponses).toBe(0);
  });

  it("drops an unsent envelope from the send queue when its last caller leaves or aborts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(100_000);
    const harness = createRuntimeHarness();
    try {
      const watch1 = harness.viewer.threadServiceAction(1, {
        action: "watch", viewId: "v1", backend: "codex", threadId: "t1", instanceId: OWNER_ID,
      });
      expect(harness.transport.outboundQueue).toHaveLength(1);

      // Viewer leaves before the send queue drains.
      await harness.viewer.threadServiceAction(1, {
        action: "leave", viewId: "v1", backend: "codex", threadId: "t1", instanceId: OWNER_ID,
      });
      await expect(watch1).resolves.toEqual({ services: [], forwards: [], cancelled: true });

      // Flushing the transport must NOT send the abandoned envelope over the slow link.
      await harness.transport.flushOneOutbound();
      expect(harness.transport.wireDispatched).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("rejects pending requests on peer disconnect and recovers after reconnect", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(100_000);
    const harness = createRuntimeHarness();
    try {
      const watch1 = harness.viewer.threadServiceAction(1, {
        action: "watch", viewId: "v1", backend: "codex", threadId: "t1", instanceId: OWNER_ID,
      });
      await vi.advanceTimersByTimeAsync(6_000);
      harness.disconnectPeer();
      await expect(watch1).rejects.toThrow(/not connected|unavailable|disconnected/i);

      harness.reconnectPeer();
      const watch2 = harness.viewer.threadServiceAction(1, {
        action: "watch", viewId: "v1", backend: "codex", threadId: "t1", instanceId: OWNER_ID,
      });
      await harness.transport.flushOneOutbound();
      harness.transport.deliverOneReply();
      await expect(watch2).resolves.toMatchObject({ services: [makeService("t1")] });
    } finally {
      await harness.close();
    }
  });

  it("settles a watch during drain after an early delivery finds no reply", async () => {
    await replaySingleFlightScenario([
      { kind: "watch", windowId: 1, threadId: "t1" },
      { kind: "deliverReply" },
    ]);
  });

  it("reuses an already-dispatched wire request when another window asks for the same thread after the first viewer left (DST counterexample)", async () => {
    await replaySingleFlightScenario([
      { kind: "watch", windowId: 2, threadId: "t1" },
      { kind: "flushOutbound" },
      { kind: "watch", windowId: 2, threadId: "t2" },
      { kind: "watch", windowId: 1, threadId: "t1" },
      { kind: "advance", ms: 1_000 },
    ]);
  });

  it("buffers frames behind a backed-up socket in FederationOutboundQueue and drops cancelled unsent envelopes before wire write", async () => {
    const socket = { readyState: 1, bufferedAmount: 65_536 };
    const written: FederationProtocolEnvelope[] = [];
    const dispatched: string[] = [];
    let releaseDrain: (() => void) | undefined;
    const queue = new FederationOutboundQueue(
      socket,
      (envelope) => { written.push(envelope); },
      () => new Promise<void>((resolve) => { releaseDrain = resolve; }),
    );
    const makeReq = (id: string): FederationRequestEnvelope => ({
      id,
      kind: "request",
      method: "test.method",
      params: {},
      protocolVersion: 1,
      sourceInstanceId: VIEWER_ID,
      targetInstanceId: OWNER_ID,
      createdAt: 1_000,
    });

    expect(queue.send(makeReq("req-1"), {
      beforeWrite: (env) => ({ ...env, deadlineAt: 9_999 }),
      onDispatched: () => dispatched.push("req-1"),
    })).toBe("queued");
    expect(queue.send(makeReq("req-2"), {
      onDispatched: () => dispatched.push("req-2"),
    })).toBe("queued");
    expect(queue.size).toBe(2);
    expect(written).toHaveLength(0);

    // Cancel req-1 while it is still waiting in the outbound queue.
    expect(queue.cancel("req-1")).toBe(true);
    expect(queue.cancel("req-1")).toBe(false);
    expect(queue.size).toBe(1);

    // Drain socket: only req-2 is written; req-1 never hits the wire.
    socket.bufferedAmount = 0;
    releaseDrain?.();
    for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();

    expect(written.map((env) => env.id)).toEqual(["req-2"]);
    expect(dispatched).toEqual(["req-2"]);
    expect(queue.size).toBe(0);
  });

  it("coalesces concurrent remote navigation and periodic backend reads onto one in-flight RPC per key", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(50_000);
    const ownerRouter = new FederationRouter({ localInstanceId: OWNER_ID });
    const pageResult = {
      protocol: 2 as const,
      queryKey: "inbox",
      generation: "g1",
      ownerEpoch: "e1",
      countsRevision: "r1",
      coverage: { state: "complete" as const },
      counts: { total: 0, active: 0, unread: 0, review: 0 },
      entries: [],
      complete: true,
    };
    const detailResult = {
      protocol: 2 as const,
      ref: { backend: "codex" as const, threadId: "t1" },
      readiness: "ready" as const,
      identity: "present" as const,
      revision: "rev-1",
    };
    const backendsResult = { backends: [], fetchedAt: 50_000 };
    ownerRouter.registerHandler(FEDERATION_BACKEND_METHODS.getNavigationQueryPage, () => pageResult);
    ownerRouter.registerHandler(FEDERATION_BACKEND_METHODS.getNavigationSelectedDetail, () => detailResult);
    ownerRouter.registerHandler(FEDERATION_BACKEND_METHODS.listBackends, () => backendsResult);

    let endpoint!: FederationRpcEndpoint;
    const transport = new SlowBackedUpTransport(ownerRouter, (envelope) => endpoint.receiveEnvelope(envelope));
    endpoint = new FederationRpcEndpoint({
      localInstanceId: VIEWER_ID,
      remoteInstanceId: OWNER_ID,
      sendEnvelope: transport.sendEnvelope,
      cancelEnvelope: transport.cancelEnvelope,
    });
    const client = new FederationRemoteBackendClient(endpoint);

    const navReq = { protocol: 2 as const, consumer: "main-sidebar" as const, query: { kind: "lens" as const, lens: "inbox" as const } };
    const p1 = client.getNavigationQueryPage(navReq);
    const p2 = client.getNavigationQueryPage(navReq);
    const d1 = client.getNavigationSelectedDetail({ protocol: 2, ref: { backend: "codex", threadId: "t1" } });
    const d2 = client.getNavigationSelectedDetail({ protocol: 2, ref: { backend: "codex", threadId: "t1" } });
    const b1 = client.listBackends({ includeUnavailable: true, refreshRateLimits: true });
    const b2 = client.listBackends({ includeUnavailable: true, refreshRateLimits: true });

    // Exactly 1 envelope per distinct logical read key (3 total, not 6).
    expect(transport.outboundQueue).toHaveLength(3);
    expect(transport.maxActiveCountAcrossKeys().count).toBe(1);

    // Flush and deliver all 3 after 8 seconds of slow queue wait.
    await vi.advanceTimersByTimeAsync(8_000);
    while (transport.outboundQueue.length > 0) await transport.flushOneOutbound();
    while (transport.replyQueue.length > 0) transport.deliverOneReply();

    await expect(Promise.all([p1, p2])).resolves.toEqual([pageResult, pageResult]);
    await expect(Promise.all([d1, d2])).resolves.toEqual([detailResult, detailResult]);
    await expect(Promise.all([b1, b2])).resolves.toEqual([backendsResult, backendsResult]);
    expect(transport.wireDispatched).toHaveLength(3);
    expect(transport.droppedResponses).toBe(0);
    expect(transport.routerErrors).toEqual([]);
  });

  it("tracks per-waiter deadlines independently on single-flight joins and updates the wire deadline before write", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(10_000);
    const ownerRouter = new FederationRouter({ localInstanceId: OWNER_ID });
    ownerRouter.registerHandler("test.join", () => ({ value: 42 }));
    let endpoint!: FederationRpcEndpoint;
    const transport = new SlowBackedUpTransport(ownerRouter, (envelope) => endpoint.receiveEnvelope(envelope));
    endpoint = new FederationRpcEndpoint({
      localInstanceId: VIEWER_ID,
      remoteInstanceId: OWNER_ID,
      sendEnvelope: transport.sendEnvelope,
      cancelEnvelope: transport.cancelEnvelope,
    });

    // Caller 1 starts with deadlineAt = 12_000; caller 2 joins with later deadlineAt = 20_000.
    const first = endpoint.request<{ value: number }>({
      method: "test.join",
      params: { k: 1 },
      deadlineAt: 12_000,
      singleFlightKey: "join:deadline",
    });
    const second = endpoint.request<{ value: number }>({
      method: "test.join",
      params: { k: 1 },
      deadlineAt: 20_000,
      singleFlightKey: "join:deadline",
    });
    const firstResult = first.then(
      () => "resolved",
      (error: Error) => error.message,
    );

    // Caller 1's deadline expires while queued, but caller 2 keeps the queued request alive.
    await vi.advanceTimersByTimeAsync(2_500);
    await expect(firstResult).resolves.toMatch(/timed out/i);
    expect(transport.outboundQueue).toHaveLength(1);

    // Queue drains at t = 12_500: wire deadlineAt is updated to caller 2's 20_000 (not caller 1's expired 12_000).
    await transport.flushOneOutbound();
    expect(transport.wireDispatched[0]).toMatchObject({ deadlineAt: 20_000 });
    expect(transport.routerErrors).toEqual([]);
    transport.deliverOneReply();
    await expect(second).resolves.toEqual({ value: 42 });

    // Joining an unbounded single-flight request with a relative timeoutMs enforces the joiner's
    // relative timeout after dispatch (and rejects non-positive timeoutMs) without killing the unbounded caller.
    const unbounded = endpoint.request<{ value: number }>({
      method: "test.join",
      params: { k: 2 },
      timeoutMs: null,
      singleFlightKey: "join:relative",
    });
    await expect(endpoint.request({
      method: "test.join",
      params: { k: 2 },
      timeoutMs: 0,
      singleFlightKey: "join:relative",
    })).rejects.toThrow(/timed out/i);
    const boundedJoiner = endpoint.request<{ value: number }>({
      method: "test.join",
      params: { k: 2 },
      timeoutMs: 3_000,
      singleFlightKey: "join:relative",
    });
    const joinerResult = boundedJoiner.then(
      () => "resolved",
      (error: Error) => error.message,
    );

    // 5 seconds in the send queue does not expire the relative joiner.
    await vi.advanceTimersByTimeAsync(5_000);
    await transport.flushOneOutbound();
    // Wire envelope has no deadlineAt because an unbounded waiter is still attached.
    expect(transport.wireDispatched[1]?.deadlineAt).toBeUndefined();

    // 3.5 seconds after dispatch expires only the bounded joiner; the unbounded caller still gets the reply.
    await vi.advanceTimersByTimeAsync(3_500);
    await expect(joinerResult).resolves.toMatch(/timed out/i);
    transport.deliverOneReply();
    await expect(unbounded).resolves.toEqual({ value: 42 });
  });

  it("fails RPC immediately instead of marking dispatched when FederationOutboundQueue sends on a closing or closed socket", async () => {
    const socket = { readyState: 2 /* CLOSING */, bufferedAmount: 0 };
    const written: FederationProtocolEnvelope[] = [];
    const sendResults: string[] = [];
    const queue = new FederationOutboundQueue(
      socket,
      (envelope) => { written.push(envelope); },
      async () => undefined,
    );
    const endpoint = new FederationRpcEndpoint({
      localInstanceId: VIEWER_ID,
      remoteInstanceId: OWNER_ID,
      sendEnvelope: (envelope, callbacks) => {
        sendResults.push(queue.send(envelope, callbacks));
      },
      cancelEnvelope: (id) => queue.cancel(id),
    });

    await expect(endpoint.request({
      method: FEDERATION_SERVICE_METHODS.list,
      params: { backend: "codex", threadId: "t1" },
      timeoutMs: null,
      singleFlightKey: "services.v1.list:codex:t1",
    })).rejects.toThrow(/closed while sending/i);
    expect(sendResults).toEqual(["dropped"]);
    expect(written).toHaveLength(0);

    // Socket reopens: no dead entry was left behind in singleFlight.
    socket.readyState = 1;
    const retry = endpoint.request<{ ok: boolean }>({
      method: FEDERATION_SERVICE_METHODS.list,
      params: { backend: "codex", threadId: "t1" },
      timeoutMs: null,
      singleFlightKey: "services.v1.list:codex:t1",
    });
    expect(sendResults).toEqual(["dropped", "dispatched"]);
    expect(written).toHaveLength(1);
    endpoint.receiveEnvelope({
      id: "resp-1",
      kind: "response",
      requestId: written[0]!.id,
      protocolVersion: 1,
      sourceInstanceId: OWNER_ID,
      targetInstanceId: VIEWER_ID,
      createdAt: Date.now(),
      result: { ok: true },
    });
    await expect(retry).resolves.toEqual({ ok: true });
  });

  it("keeps pre-remove remote service list waiters tracked for leave cancellation and drops unsent queued frames", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(100_000);
    const harness = createRuntimeHarness();
    try {
      // Window 1 starts watching t1; its services.v1.list envelope sits in the slow outbound queue.
      const watch1 = harness.viewer.threadServiceAction(1, {
        action: "watch", viewId: "v1", backend: "codex", threadId: "t1", instanceId: OWNER_ID,
      });
      // Window 2 joins the same watch, then triggers remove (which sends services.v1.remove first).
      const watch2 = harness.viewer.threadServiceAction(2, {
        action: "watch", viewId: "v2", backend: "codex", threadId: "t1", instanceId: OWNER_ID,
      });
      expect(harness.transport.outboundQueue).toHaveLength(1);

      const removePromise = harness.viewer.threadServiceAction(2, {
        action: "remove", viewId: "v2", backend: "codex", threadId: "t1", instanceId: OWNER_ID, serviceId: "svc-t1",
      });
      // Simulate services.v1.remove completing while the pre-remove services.v1.list
      // is still queued on the slow link.
      expect(harness.transport.outboundQueue).toHaveLength(2);
      const removeQueued = harness.transport.outboundQueue.splice(1, 1)[0]!;
      harness.transport.outboundQueue.unshift(removeQueued);
      await harness.transport.flushOneOutbound();
      harness.transport.deliverOneReply();
      for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();

      // Now remove invalidated pendingServiceLists and queued a fresh post-remove services.v1.list.
      // Window 1 and Window 2 both leave: the replaced pre-remove list MUST still be cancelled and
      // dropped from the outbound queue (never orphaned).
      await harness.viewer.threadServiceAction(1, {
        action: "leave", viewId: "v1", backend: "codex", threadId: "t1", instanceId: OWNER_ID,
      });
      await harness.viewer.threadServiceAction(2, {
        action: "leave", viewId: "v2", backend: "codex", threadId: "t1", instanceId: OWNER_ID,
      });
      await expect(watch1).resolves.toEqual({ services: [], forwards: [], cancelled: true });
      await expect(watch2).resolves.toEqual({ services: [], forwards: [], cancelled: true });
      await expect(removePromise).rejects.toThrow(/closed or changed thread/i);

      // Both the replaced pre-remove list and the post-remove list were unsent and must be dropped.
      expect(harness.transport.outboundQueue).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  it("preserves single-flight and late-response delivery across arbitrary slow-link interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(dstActionArb, { minLength: 1, maxLength: 32, size: "max" }),
        replaySingleFlightScenario,
      ),
      { numRuns: dstRunCount(25) },
    );
  });
});

it("drains a backed-up Federation FIFO without restarting the set iterator per entry", async () => {
  const socket = { readyState: 1, bufferedAmount: 1 };
  const drain = Promise.withResolvers<void>();
  const sent: string[] = [];
  const queue = new FederationOutboundQueue(socket, frame => { sent.push(frame.id); }, () => drain.promise);
  const request = (id: string): FederationRequestEnvelope => ({
    id, kind: "request", method: "test.method", params: {}, protocolVersion: 1,
    sourceInstanceId: VIEWER_ID, targetInstanceId: OWNER_ID, createdAt: 1_000,
  });
  queue.send(request("a"), { onDispatched: () => {
    queue.cancel("c");
    queue.send(request("d"));
  } });
  queue.send(request("b"));
  queue.send(request("c"));
  const iterations = vi.spyOn(Set.prototype, "values");
  try {
    socket.bufferedAmount = 0;
    drain.resolve();
    await drain.promise;
    expect(iterations.mock.calls.length).toBeLessThanOrEqual(1);
    expect(sent).toEqual(["a", "b", "d"]);
  } finally {
    iterations.mockRestore();
  }
});
