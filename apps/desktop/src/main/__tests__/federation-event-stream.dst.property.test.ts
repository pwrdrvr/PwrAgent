import fc from "fast-check";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  FederationCapability,
  FederationEventClass,
  FederationInstanceId,
  FederationProtocolEnvelope,
  FederationThreadSelection,
} from "@pwragent/shared/contracts/federation";
import {
  DesktopFederationRuntime,
} from "../federation/federation-runtime";
import { FEDERATION_BACKEND_EVENT_METHOD } from "../federation/federation-backend-bridge";
import { FEDERATION_EVENT_STREAM_METHOD } from "../federation/federation-event-stream";
import { FederationRouter } from "../federation/federation-router";
import type { FederationGatewayConnection } from "../federation/federation-transport";
import {
  createSimulatedClock,
  dstRunCount,
  SimulatedEnvelopeQueue,
  type SimulatedClock,
} from "./helpers/dst-kit";

vi.mock("../acp/acp-instance-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/acp-instance-discovery")>()),
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));

type SelectionKind = "none" | "t1" | "t2" | "all";

interface TraceSubMsg {
  subId: number;
  hasTranscript: boolean;
  hasNav: boolean;
  transcriptSel: SelectionKind;
  navSel: SelectionKind;
  viaGateway: boolean;
}

interface TraceStreamAck {
  subId: number;
  epoch: number;
  hasPrevCursor: boolean;
  prevEpoch: number;
  prevSeq: number;
}

interface TraceEventFrame {
  epoch: number;
  seq: number;
  isNav: boolean;
  navGen: number;
  threadSel: SelectionKind;
}

interface TraceStep {
  stepIndex: number;
  action: string;
  args: Record<string, unknown>;
  expectedState: {
    viewerHasStream: boolean;
    viewerEpoch: number;
    viewerSeq: number;
    ownerHasSub: boolean;
    ownerHasStream: boolean;
    ownerEpoch: number;
    ownerSeq: number;
    hasNavigationSubscription: boolean;
    deliveredCount: number;
  };
}

interface RuntimeInternal {
  localInstanceId?: FederationInstanceId;
  gatewayInstanceId?: FederationInstanceId;
  router?: FederationRouter;
  localEventStream: { flush: () => void; push: (event: AgentEvent) => void };
  remoteThreadSummaryCache?: { invalidate: (instanceId: FederationInstanceId, event?: AgentEvent) => void };
  receivedEventStreams: Map<FederationInstanceId, { epoch: string; sequence: number }>;
  connectedPeerTargets: () => Array<{
    target: { scope: "remote"; instanceId: FederationInstanceId };
    label: string;
    capabilities: FederationCapability[];
  }>;
  incomingEventSubscriptions: Map<FederationInstanceId, {
    stream?: { epoch: string; sequence: number };
    eventClasses: Set<FederationEventClass>;
  }>;
  setAgentEventPublisher: (publisher: (event: AgentEvent) => void) => void;
  setEventSubscriptions: (
    consumerId: string,
    subscriptions: Array<{
      sourceInstanceId: FederationInstanceId;
      eventClasses: FederationEventClass[];
      threadSelection: FederationThreadSelection;
      eventClassSelections?: Partial<Record<FederationEventClass, FederationThreadSelection>>;
    }>,
  ) => void;
  applyEventSubscription: (envelope: FederationProtocolEnvelope, sourcePeerId: FederationInstanceId) => boolean;
  publishRemoteBackendEvent: (envelope: FederationProtocolEnvelope, sourcePeerId: FederationInstanceId) => boolean;
  forwardLocalBackendEvent: (event: AgentEvent) => void;
  removeEventSubscriptionsForPeer: (peerId: FederationInstanceId) => void;
  replayRelayedEventSubscriptions: (sourceInstanceId?: FederationInstanceId) => void;
  hasNavigationSubscription: (instanceId: FederationInstanceId) => boolean;
}

const CAPABILITIES: FederationCapability[] = [
  "gateway_relay",
  "thread_navigation",
  "navigation_snapshot_deltas",
  "thread_detail",
  "pending_request_control",
  "event_subscriptions",
];

function toThreadSelection(sel: SelectionKind): FederationThreadSelection {
  if (sel === "all") return { kind: "all" };
  if (sel === "none") return { kind: "threads", threads: [] };
  const threadId = sel === "t1" ? "thread-1" : "thread-2";
  return { kind: "threads", threads: [{ backend: "codex", threadId }] };
}

function fromThreadSelection(sel?: FederationThreadSelection): SelectionKind {
  if (!sel) return "none";
  if (sel.kind === "all") return "all";
  if (sel.threads.length === 0) return "none";
  return sel.threads[0]!.threadId === "thread-1" ? "t1" : "t2";
}

function makeConnection(
  peerId: FederationInstanceId,
  sendEnvelope: (envelope: FederationProtocolEnvelope) => void,
): FederationGatewayConnection {
  return {
    peerId,
    sessionId: `dst-session:${peerId}`,
    capabilities: CAPABILITIES,
    sendEnvelope,
    close: () => undefined,
  };
}

interface QueuedSubEnvelope {
  envelope: FederationProtocolEnvelope;
  traceMsg: TraceSubMsg;
}

interface QueuedAckEnvelope {
  envelope: FederationProtocolEnvelope;
  traceAck: TraceStreamAck;
}

interface QueuedFrameEnvelope {
  envelope: FederationProtocolEnvelope;
  traceFrame: TraceEventFrame;
}

/**
 * Single-process Deterministic Simulation harness for three real
 * DesktopFederationRuntime instances (viewer <-> gateway <-> owner) with:
 *   - seeded virtual clock
 *   - explicit in-flight queues supporting reorder, drop, duplicate, and
 *     gateway <-> owner disconnect/reconnect fault injection
 *   - optional fc.scheduler integration for async interleaved delivery
 *   - abstract trace export for Quint trace validation
 */
class FederationEventStreamDstHarness {
  readonly viewer: RuntimeInternal;
  readonly gateway: RuntimeInternal;
  readonly owner: RuntimeInternal;

  readonly subToGateway = new SimulatedEnvelopeQueue<QueuedSubEnvelope>();
  readonly subToOwner = new SimulatedEnvelopeQueue<QueuedSubEnvelope>();
  readonly acksToViewer = new SimulatedEnvelopeQueue<QueuedAckEnvelope>();
  readonly framesToViewer = new SimulatedEnvelopeQueue<QueuedFrameEnvelope>();

  readonly delivered: Array<{ epoch: number; seq: number; isNav: boolean; navGen: number }> = [];
  readonly acceptedStreamSeqs: Array<{ epoch: number; prevSeq: number; nextSeq: number }> = [];
  readonly traceSteps: TraceStep[] = [];
  readonly clock: SimulatedClock;

  gwOwnerConnected = true;
  ownerNavGen = 0;
  viewerLastSeenNavGen = 0;
  viewerLastInvalidatedNavGen = 0;
  invalidations = 0;

  private readonly subIdMap = new Map<string, number>();
  private readonly epochMap = new Map<string, number>();
  private nextSubNumericId = 1;
  private nextEpochNumericId = 1;
  private readonly frameNavGen = new Map<string, { isNav: boolean; navGen: number; threadSel: SelectionKind }>();

  constructor(private readonly viaGateway = true) {
    this.clock = createSimulatedClock();
    this.viewer = new DesktopFederationRuntime() as unknown as RuntimeInternal;
    this.gateway = new DesktopFederationRuntime() as unknown as RuntimeInternal;
    this.owner = new DesktopFederationRuntime() as unknown as RuntimeInternal;

    for (const [runtime, id] of [
      [this.viewer, "viewer_one"],
      [this.gateway, "gateway_one"],
      [this.owner, "owner_one"],
    ] as const) {
      runtime.localInstanceId = id;
      runtime.router = new FederationRouter({ localInstanceId: id });
    }

    this.viewer.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    this.owner.gatewayInstanceId = viaGateway ? "gateway_one" : undefined;
    this.viewer.connectedPeerTargets = () => this.gwOwnerConnected
      ? [{ target: { scope: "remote", instanceId: "owner_one" }, label: "Owner One", capabilities: CAPABILITIES }]
      : [];
    this.viewer.remoteThreadSummaryCache = {
      invalidate: () => {
        this.invalidations += 1;
        this.viewerLastInvalidatedNavGen = Math.max(this.viewerLastInvalidatedNavGen, this.ownerNavGen);
      },
    };

    this.viewer.setAgentEventPublisher((event) => {
      if (event.notification.method === "federation/eventStream/changed") {
        return;
      }
      const stream = this.viewer.receivedEventStreams.get("owner_one");
      if (!stream) return;
      const epochNum = this.mapEpoch(stream.epoch);
      const isNav = event.notification.method === "navigation/invalidated";
      const navGen = isNav
        ? Number((event.notification.params as { sourceMethod?: string })?.sourceMethod?.replace("nav-", "") ?? 0)
        : this.ownerNavGen;
      if (isNav && navGen > this.viewerLastSeenNavGen) {
        this.viewerLastSeenNavGen = navGen;
      }
      this.delivered.push({ epoch: epochNum, seq: stream.sequence, isNav, navGen });
    });

    this.wireConnections();
  }

  private mapSubId(uuid: string | undefined): number {
    if (!uuid) return 0;
    const existing = this.subIdMap.get(uuid);
    if (existing !== undefined) return existing;
    const assigned = this.nextSubNumericId++;
    this.subIdMap.set(uuid, assigned);
    return assigned;
  }

  private mapEpoch(uuid: string | undefined): number {
    if (!uuid) return 0;
    const existing = this.epochMap.get(uuid);
    if (existing !== undefined) return existing;
    const assigned = this.nextEpochNumericId++;
    this.epochMap.set(uuid, assigned);
    return assigned;
  }

  private parseSubEnvelope(envelope: FederationProtocolEnvelope): TraceSubMsg {
    const params = (envelope.kind === "notification" ? envelope.params ?? {} : {}) as {
      eventClasses?: FederationEventClass[];
      eventStream?: { subscriptionId?: string };
      threadSelection?: FederationThreadSelection;
      eventClassSelections?: Partial<Record<FederationEventClass, FederationThreadSelection>>;
    };
    const classes = new Set(params.eventClasses ?? []);
    const hasTranscript = classes.has("transcript");
    const hasNav = classes.has("navigation");
    const tSel = hasTranscript
      ? fromThreadSelection(params.eventClassSelections?.transcript ?? params.threadSelection)
      : "none";
    const nSel = hasNav
      ? fromThreadSelection(params.eventClassSelections?.navigation ?? params.threadSelection)
      : "none";
    return {
      subId: hasTranscript ? this.mapSubId(params.eventStream?.subscriptionId) : 0,
      hasTranscript,
      hasNav,
      transcriptSel: tSel,
      navSel: nSel,
      viaGateway: this.viaGateway,
    };
  }

  private wireConnections(): void {
    this.viewer.router!.registerConnection(
      makeConnection(this.viaGateway ? "gateway_one" : "owner_one", (envelope) => {
        const wire = structuredClone(envelope);
        const traceMsg = this.parseSubEnvelope(wire);
        if (this.viaGateway) {
          this.subToGateway.enqueue({ envelope: wire, traceMsg });
        } else {
          this.subToOwner.enqueue({ envelope: wire, traceMsg });
        }
      }),
    );

    this.gateway.router!.registerConnection(
      makeConnection("owner_one", (envelope) => {
        if (!this.gwOwnerConnected) return;
        const wire = structuredClone(envelope);
        this.subToOwner.enqueue({ envelope: wire, traceMsg: this.parseSubEnvelope(wire) });
      }),
    );

    this.gateway.router!.registerConnection(
      makeConnection("viewer_one", (envelope) => {
        this.enqueueToViewer(structuredClone(envelope));
      }),
    );

    this.owner.router!.registerConnection(
      makeConnection(this.viaGateway ? "gateway_one" : "viewer_one", (envelope) => {
        if (this.viaGateway && !this.gwOwnerConnected) return;
        const wire = structuredClone(envelope);
        if (this.viaGateway) {
          this.gateway.publishRemoteBackendEvent(wire, "owner_one");
        } else {
          this.enqueueToViewer(wire);
        }
      }),
    );
  }

  private enqueueToViewer(envelope: FederationProtocolEnvelope): void {
    if (envelope.kind !== "notification") return;
    if (envelope.method === FEDERATION_EVENT_STREAM_METHOD) {
      const params = envelope.params as {
        subscriptionId?: string;
        epoch?: string;
        previousNavigationCursor?: { epoch: string; sequence: number };
      };
      const traceAck: TraceStreamAck = {
        subId: this.mapSubId(params.subscriptionId),
        epoch: this.mapEpoch(params.epoch),
        hasPrevCursor: Boolean(params.previousNavigationCursor),
        prevEpoch: params.previousNavigationCursor ? this.mapEpoch(params.previousNavigationCursor.epoch) : 0,
        prevSeq: params.previousNavigationCursor?.sequence ?? 0,
      };
      this.acksToViewer.enqueue({ envelope, traceAck });
      return;
    }
    if (envelope.method === FEDERATION_BACKEND_EVENT_METHOD) {
      const params = envelope.params as {
        stream?: { epoch: string; sequence: number };
        notification?: { method?: string; params?: { threadId?: string; sourceMethod?: string } };
      };
      if (!params.stream) return;
      const isNav = params.notification?.method === "navigation/invalidated";
      const meta = this.frameNavGen.get(`${params.stream.epoch}:${params.stream.sequence}`);
      const traceFrame: TraceEventFrame = {
        epoch: this.mapEpoch(params.stream.epoch),
        seq: params.stream.sequence,
        isNav: meta?.isNav ?? isNav,
        navGen: meta?.navGen ?? this.ownerNavGen,
        threadSel: meta?.threadSel ?? (params.notification?.params?.threadId === "thread-2" ? "t2" : "t1"),
      };
      this.framesToViewer.enqueue({ envelope, traceFrame });
    }
  }

  snapshotState(): TraceStep["expectedState"] {
    const viewerStream = this.viewer.receivedEventStreams.get("owner_one");
    const ownerSub = this.owner.incomingEventSubscriptions.get("viewer_one");
    return {
      viewerHasStream: Boolean(viewerStream),
      viewerEpoch: viewerStream ? this.mapEpoch(viewerStream.epoch) : 0,
      viewerSeq: viewerStream?.sequence ?? 0,
      ownerHasSub: Boolean(ownerSub),
      ownerHasStream: Boolean(ownerSub?.stream),
      ownerEpoch: ownerSub?.stream ? this.mapEpoch(ownerSub.stream.epoch) : 0,
      ownerSeq: ownerSub?.stream?.sequence ?? 0,
      hasNavigationSubscription: this.viewer.hasNavigationSubscription("owner_one"),
      deliveredCount: this.delivered.length,
    };
  }

  private recordStep(action: string, args: Record<string, unknown>): void {
    this.traceSteps.push({
      stepIndex: this.traceSteps.length,
      action,
      args,
      expectedState: this.snapshotState(),
    });
  }

  viewerSubscribe(wantTranscript: boolean, wantNav: boolean, tSel: SelectionKind, nSel: SelectionKind): void {
    this.clock.advance(10);
    const classes: FederationEventClass[] = [];
    if (wantTranscript) classes.push("transcript");
    if (wantNav) classes.push("navigation");

    if (classes.length === 0) {
      this.viewer.setEventSubscriptions("remote-thread-summary-cache", []);
    } else {
      const eventClassSelections: Partial<Record<FederationEventClass, FederationThreadSelection>> = {};
      if (wantTranscript) eventClassSelections.transcript = toThreadSelection(tSel);
      if (wantNav) eventClassSelections.navigation = toThreadSelection(nSel);
      this.viewer.setEventSubscriptions("remote-thread-summary-cache", [{
        sourceInstanceId: "owner_one",
        eventClasses: classes,
        threadSelection: { kind: "all" },
        eventClassSelections,
      }]);
    }
    this.recordStep("viewerSubscribe", { wantTranscript, wantNav, tSel, nSel });
  }

  gatewayForwardSub(index: number): boolean {
    const item = this.subToGateway.take(index);
    if (!item) return false;
    this.clock.advance(5);
    this.gateway.applyEventSubscription(item.envelope, "viewer_one");
    this.recordStep("gatewayForwardSub", { msg: item.traceMsg });
    return true;
  }

  ownerApplySub(index: number): boolean {
    const item = this.subToOwner.take(index);
    if (!item) return false;
    this.clock.advance(5);
    this.owner.applyEventSubscription(item.envelope, this.viaGateway ? "gateway_one" : "viewer_one");
    this.recordStep("ownerApplySub", { msg: item.traceMsg });
    return true;
  }

  ownerEmitEvent(isNav: boolean, threadSel: "t1" | "t2"): boolean {
    const ownerSub = this.owner.incomingEventSubscriptions.get("viewer_one");
    if (!ownerSub?.stream) return false;
    const wantedClass: FederationEventClass = isNav ? "navigation" : "transcript";
    if (!ownerSub.eventClasses.has(wantedClass)) return false;

    const beforeSeq = ownerSub.stream.sequence;
    const epochUuid = ownerSub.stream.epoch;
    this.clock.advance(15);
    const threadId = threadSel === "t1" ? "thread-1" : "thread-2";

    const nextNavGen = isNav ? this.ownerNavGen + 1 : this.ownerNavGen;
    const event: AgentEvent = isNav
      ? {
          backend: "codex",
          notification: {
            method: "navigation/invalidated",
            params: { sourceMethod: `nav-${nextNavGen}` },
          },
        }
      : {
          backend: "codex",
          notification: {
            method: "item/agentMessage/delta",
            params: { threadId, turnId: "turn-1", itemId: "item-1", delta: `d-${beforeSeq + 1}` },
          },
        };

    const nextSeqExpected = beforeSeq + 1;
    this.frameNavGen.set(`${epochUuid}:${nextSeqExpected}`, {
      isNav,
      navGen: nextNavGen,
      threadSel,
    });

    this.owner.forwardLocalBackendEvent(event);
    this.owner.localEventStream.flush();

    if (ownerSub.stream.sequence === beforeSeq) {
      // Event filtered out by owner threadSelection — no wire frame emitted.
      this.frameNavGen.delete(`${epochUuid}:${nextSeqExpected}`);
      return false;
    }

    if (isNav) {
      this.ownerNavGen = nextNavGen;
    }
    this.recordStep("ownerEmitEvent", { isNav, threadSel });
    return true;
  }

  viewerReceiveAck(index: number, duplicate = false): boolean {
    const item = duplicate ? this.acksToViewer.peek(index) : this.acksToViewer.take(index);
    if (!item) return false;
    this.clock.advance(5);
    this.viewer.publishRemoteBackendEvent(
      structuredClone(item.envelope),
      this.viaGateway ? "gateway_one" : "owner_one",
    );
    if (!duplicate) {
      this.recordStep("viewerReceiveAck", { ack: item.traceAck });
    }
    return true;
  }

  viewerReceiveFrame(index: number, duplicate = false): boolean {
    const item = duplicate ? this.framesToViewer.peek(index) : this.framesToViewer.take(index);
    if (!item) return false;
    this.clock.advance(5);
    const beforeStream = this.viewer.receivedEventStreams.get("owner_one");
    const beforeEpoch = beforeStream ? this.mapEpoch(beforeStream.epoch) : 0;
    const beforeSeq = beforeStream?.sequence ?? 0;
    this.viewer.publishRemoteBackendEvent(
      structuredClone(item.envelope),
      this.viaGateway ? "gateway_one" : "owner_one",
    );
    const afterStream = this.viewer.receivedEventStreams.get("owner_one");
    if (afterStream) {
      const afterEpoch = this.mapEpoch(afterStream.epoch);
      if (afterEpoch === beforeEpoch && afterStream.sequence !== beforeSeq) {
        this.acceptedStreamSeqs.push({
          epoch: afterEpoch,
          prevSeq: beforeSeq,
          nextSeq: afterStream.sequence,
        });
      }
    }
    if (!duplicate) {
      this.recordStep("viewerReceiveFrame", { frame: item.traceFrame });
    }
    return true;
  }

  networkDropFrame(index: number): boolean {
    const item = this.framesToViewer.drop(index);
    if (!item) return false;
    this.recordStep("networkDropFrame", { frame: item.traceFrame });
    return true;
  }

  ownerGatewayDisconnect(): boolean {
    if (!this.viaGateway || !this.gwOwnerConnected) return false;
    this.gwOwnerConnected = false;
    this.clock.advance(20);
    this.owner.removeEventSubscriptionsForPeer("gateway_one");
    this.viewer.remoteThreadSummaryCache?.invalidate("owner_one");
    this.recordStep("ownerGatewayDisconnect", {});
    return true;
  }

  ownerGatewayReconnect(): boolean {
    if (!this.viaGateway || this.gwOwnerConnected) return false;
    this.gwOwnerConnected = true;
    this.clock.advance(20);
    this.gateway.replayRelayedEventSubscriptions("owner_one");
    this.recordStep("ownerGatewayReconnect", {});
    return true;
  }

  restore(): void {
    this.clock.restore();
  }

  assertInvariants(): void {
    // I1a: Stream-level sequence acceptance is strictly consecutive (+1 per epoch, no gaps or duplicates).
    for (const transition of this.acceptedStreamSeqs) {
      expect(transition.nextSeq).toBe(transition.prevSeq + 1);
    }

    // I1b: Post-filter publisher deliveries are strictly increasing per epoch
    // (a frame whose thread was unsubscribed between emit and receive advances
    // stream.sequence before wantsRemoteEvent filters it out).
    const maxDeliveredSeqByEpoch = new Map<number, number>();
    for (const ev of this.delivered) {
      const prev = maxDeliveredSeqByEpoch.get(ev.epoch) ?? 0;
      expect(ev.seq).toBeGreaterThan(prev);
      maxDeliveredSeqByEpoch.set(ev.epoch, ev.seq);
    }

    // I2: Viewer sequence never exceeds owner sequence on the same active epoch
    const snap = this.snapshotState();
    if (snap.viewerHasStream && snap.ownerHasStream && snap.viewerEpoch === snap.ownerEpoch) {
      expect(snap.viewerSeq).toBeLessThanOrEqual(snap.ownerSeq);
    }

    // I3: No silent stale navigation cache when caught up on matching active epoch
    if (
      snap.viewerHasStream
      && snap.ownerHasStream
      && snap.viewerEpoch === snap.ownerEpoch
      && snap.viewerSeq === snap.ownerSeq
      && this.viewer.hasNavigationSubscription("owner_one")
    ) {
      const fresh =
        this.viewerLastSeenNavGen >= this.ownerNavGen
        || this.viewerLastInvalidatedNavGen >= this.ownerNavGen;
      expect(fresh).toBe(true);
    }
  }
}

type DstOp =
  | { kind: "subscribe"; wantTranscript: boolean; wantNav: boolean; tSel: SelectionKind; nSel: SelectionKind }
  | { kind: "gwForward"; pick: number }
  | { kind: "ownerApply"; pick: number }
  | { kind: "emit"; isNav: boolean; threadSel: "t1" | "t2" }
  | { kind: "recvAck"; pick: number; duplicate: boolean }
  | { kind: "recvFrame"; pick: number; duplicate: boolean }
  | { kind: "dropFrame"; pick: number }
  | { kind: "disconnect" }
  | { kind: "reconnect" };

const dstOpArbitrary: fc.Arbitrary<DstOp> = fc.oneof(
  fc.record({
    kind: fc.constant("subscribe" as const),
    wantTranscript: fc.boolean(),
    wantNav: fc.boolean(),
    tSel: fc.constantFrom<SelectionKind>("t1", "t2", "all"),
    nSel: fc.constantFrom<SelectionKind>("t1", "t2", "all"),
  }),
  fc.record({ kind: fc.constant("gwForward" as const), pick: fc.nat({ max: 16 }) }),
  fc.record({ kind: fc.constant("ownerApply" as const), pick: fc.nat({ max: 16 }) }),
  fc.record({
    kind: fc.constant("emit" as const),
    isNav: fc.boolean(),
    threadSel: fc.constantFrom<"t1" | "t2">("t1", "t2"),
  }),
  fc.record({ kind: fc.constant("recvAck" as const), pick: fc.nat({ max: 16 }), duplicate: fc.boolean() }),
  fc.record({ kind: fc.constant("recvFrame" as const), pick: fc.nat({ max: 16 }), duplicate: fc.boolean() }),
  fc.record({ kind: fc.constant("dropFrame" as const), pick: fc.nat({ max: 16 }) }),
  fc.constant({ kind: "disconnect" as const }),
  fc.constant({ kind: "reconnect" as const }),
);

describe("Federation event-stream DST & Quint trace validation evaluation", () => {
  it("preserves epoch/sequence/navigation-cache invariants across fault-injected schedules with fc.scheduler", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(dstOpArbitrary, { minLength: 12, maxLength: 30 }),
        async (scheduler, ops) => {
          const harness = new FederationEventStreamDstHarness(true);
          try {
            // Seed an initial transcript + navigation subscription so runs immediately
            // explore interesting multi-epoch / gap / disconnect interactions.
            harness.viewerSubscribe(true, true, "t1", "all");
            harness.gatewayForwardSub(0);
            harness.ownerApplySub(0);
            harness.viewerReceiveAck(0);
            harness.assertInvariants();

            let firstError: unknown;
            const tasks = ops.map((op, index) =>
              scheduler.schedule(Promise.resolve(), `${index}:${op.kind}`).then(() => {
                if (firstError !== undefined) return;
                try {
                  switch (op.kind) {
                    case "subscribe":
                      harness.viewerSubscribe(op.wantTranscript, op.wantNav, op.tSel, op.nSel);
                      break;
                    case "gwForward":
                      harness.gatewayForwardSub(op.pick);
                      break;
                    case "ownerApply":
                      harness.ownerApplySub(op.pick);
                      break;
                    case "emit":
                      harness.ownerEmitEvent(op.isNav, op.threadSel);
                      break;
                    case "recvAck":
                      harness.viewerReceiveAck(op.pick, op.duplicate);
                      break;
                    case "recvFrame":
                      harness.viewerReceiveFrame(op.pick, op.duplicate);
                      break;
                    case "dropFrame":
                      harness.networkDropFrame(op.pick);
                      break;
                    case "disconnect":
                      harness.ownerGatewayDisconnect();
                      break;
                    case "reconnect":
                      harness.ownerGatewayReconnect();
                      break;
                  }
                  harness.assertInvariants();
                } catch (error) {
                  firstError = error;
                  throw error;
                }
              }),
            );
            const allTasks = Promise.all(tasks);
            // Prevent unhandled-rejection noise while waitAll drains remaining tasks.
            void allTasks.catch(() => undefined);

            await scheduler.waitAll();
            await allTasks;
            harness.assertInvariants();
          } finally {
            harness.restore();
          }
        },
      ),
      { numRuns: dstRunCount(35) },
    );
  });

  it("handles in-flight threadSelection filtering without false consecutive-delivery failures", () => {
    const harness = new FederationEventStreamDstHarness(true);
    try {
      harness.viewerSubscribe(true, true, "t1", "all");
      harness.gatewayForwardSub(0);
      harness.ownerApplySub(0);
      harness.viewerReceiveAck(0);

      // Owner emits seq 1 (transcript t1) and seq 2 (navigation) while both are in flight.
      expect(harness.ownerEmitEvent(false, "t1")).toBe(true);
      expect(harness.ownerEmitEvent(true, "t1")).toBe(true);

      // Viewer narrows transcript selection to t2 before epoch 1 frames land.
      harness.viewerSubscribe(true, true, "t2", "all");

      // Seq 1 advances stream.sequence to 1 then is filtered out by wantsRemoteEvent;
      // seq 2 advances stream.sequence to 2 and is delivered to the publisher.
      harness.viewerReceiveFrame(0);
      harness.viewerReceiveFrame(0);
      harness.assertInvariants();
      expect(harness.acceptedStreamSeqs).toEqual([
        { epoch: 1, prevSeq: 0, nextSeq: 1 },
        { epoch: 1, prevSeq: 1, nextSeq: 2 },
      ]);
      expect(harness.delivered.map((ev) => ev.seq)).toEqual([2]);
    } finally {
      harness.restore();
    }
  });

  it("exports a real DesktopFederationRuntime multi-epoch gap & reconnect execution trace for Quint trace validation", () => {
    const harness = new FederationEventStreamDstHarness(true);
    try {
      // 1. Establish initial transcript(t1) + navigation(all) stream through gateway
      harness.viewerSubscribe(true, true, "t1", "all");
      harness.gatewayForwardSub(0);
      harness.ownerApplySub(0);
      harness.viewerReceiveAck(0);
      harness.assertInvariants();

      // 2. Deliver sequenced transcript & navigation events in epoch 1
      expect(harness.ownerEmitEvent(false, "t1")).toBe(true);
      expect(harness.ownerEmitEvent(true, "t1")).toBe(true);
      harness.viewerReceiveFrame(0);
      harness.viewerReceiveFrame(0);
      harness.assertInvariants();

      // 3. Switch transcript thread (t1 -> t2) while keeping navigation continuous (all -> all)
      harness.viewerSubscribe(true, true, "t2", "all");
      harness.gatewayForwardSub(0);
      harness.ownerApplySub(0);
      const invalidationsBeforeContinuousAck = harness.invalidations;
      harness.viewerReceiveAck(0);
      // Proven continuous navigation cursor must NOT invalidate summary cache!
      expect(harness.invalidations).toBe(invalidationsBeforeContinuousAck);
      harness.assertInvariants();

      // 4. Inject packet drop on epoch 2 seq 1 -> seq 2 arrives -> triggers gap recovery!
      expect(harness.ownerEmitEvent(true, "t2")).toBe(true);
      expect(harness.ownerEmitEvent(false, "t2")).toBe(true);
      harness.networkDropFrame(0);
      harness.viewerReceiveFrame(0); // seq 2 hits gap -> clears stream & re-subscribes!
      expect(harness.snapshotState().viewerHasStream).toBe(false);
      harness.gatewayForwardSub(0);
      harness.ownerApplySub(0);
      const invalidationsBeforeGapAck = harness.invalidations;
      harness.viewerReceiveAck(0);
      // Gap recovery had unproven continuity -> MUST invalidate summary cache!
      expect(harness.invalidations).toBe(invalidationsBeforeGapAck + 1);
      expect(harness.snapshotState().viewerHasStream).toBe(true);
      harness.assertInvariants();

      // 5. Deliver recovered frame in epoch 3
      expect(harness.ownerEmitEvent(false, "t2")).toBe(true);
      harness.viewerReceiveFrame(0);
      harness.assertInvariants();

      // 6. Gateway <-> Owner disconnect & reconnect with relayed subscription replay
      expect(harness.ownerGatewayDisconnect()).toBe(true);
      expect(harness.ownerGatewayReconnect()).toBe(true);
      harness.ownerApplySub(0);
      harness.viewerReceiveAck(0);
      expect(harness.ownerEmitEvent(false, "t2")).toBe(true);
      harness.viewerReceiveFrame(0);
      harness.assertInvariants();

      if (process.env.EXPORT_QUINT_TRACE === "1") {
        const outDir = path.resolve(process.cwd(), ".local/quint-eval");
        mkdirSync(outDir, { recursive: true });
        writeFileSync(
          path.join(outDir, "federation-trace.json"),
          JSON.stringify(
            {
              spec: "federation_event_stream",
              source: "apps/desktop/src/main/__tests__/federation-event-stream.dst.property.test.ts",
              steps: harness.traceSteps,
            },
            null,
            2,
          ),
          "utf8",
        );
      }
    } finally {
      harness.restore();
    }
  });
});
