import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Pwf3CoreFeature,
  Pwf3Flag,
  Pwf3FrameType,
  Pwf3Lane,
  Pwf3ProfileId,
  WireErrorCode,
  type DetCbor,
} from "@pwragent/shared/contracts/pwf3";
import {
  fields,
  Session,
  type FrameMeta,
  type FrameObserver,
} from "@pwragent/federation/pwf3-transport/session";
import {
  enableSubscriptionRouting,
  eventFrame,
  openParams,
} from "@pwragent/federation/pwf3-transport/subscriptions";
import { encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { close as closeSubSchema, getPwf3Operation } from "@pwragent/shared/contracts/pwf3-registry";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import type { FederationActivityLedger } from "../federation/federation-activity-ledger";
import type { FederationTransferLedger } from "../federation/federation-transfer-ledger";
import { resetFederationTrafficHistory } from "../federation/federation-traffic-capture";
import type { Pwf3LiveSessions } from "../federation/pwf3-live-sessions";
import type { Pwf3ObservabilityHub } from "../federation/pwf3-observability";
import { observePwf3Session, resetPwf3Telemetry } from "../federation/pwf3-telemetry";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    readObservabilityConfig: () => ({}),
    readFederationConfig: () => ({
      instanceLabel: "M5 Max",
      instanceNotes: "",
      allowRemoteShells: true,
      allowPortForwarding: false,
      allowFilePush: false,
      allowFilePull: false,
      allowFilePullOutsideThreadDirectories: false,
    }),
  }),
}));

afterEach(() => {
  resetPwf3Telemetry();
  resetFederationTrafficHistory();
});

type RuntimeInternals = {
  liveSessions: Pwf3LiveSessions;
  pwf3Observability: Pwf3ObservabilityHub;
  transferLedger: FederationTransferLedger;
  activityLedger: FederationActivityLedger;
};

function runtimeInternals(runtime: DesktopFederationRuntime): RuntimeInternals {
  return runtime as unknown as RuntimeInternals;
}

function createFakeSession(peerId: string): { session: Session; abort: () => void } {
  const controller = new AbortController();
  const session = {
    peer: peerId,
    sessionBindingId: Buffer.alloc(32, 7),
    signal: controller.signal,
    features: Pwf3CoreFeature.CORE_ZSTD | Pwf3CoreFeature.CORE_NATIVE,
    profiles: new Map([[Pwf3ProfileId.NAVIGATION, 2]]),
  } as unknown as Session;
  return { session, abort: () => controller.abort() };
}

function createEd25519Identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

async function createConnectedPwf3Pair(options?: { zstd?: boolean }) {
  const host = createEd25519Identity("pwr_m4_mini");
  const viewer = createEd25519Identity("pwr_m5_max");
  const serverReady = Promise.withResolvers<Session>();
  const clientReady = Promise.withResolvers<Session>();
  let now = 1_700_000_000_000;

  const port = (peer: () => Session) => ({
    pause() {},
    resume() {},
    close() {},
    write(bytes: Buffer, done: () => void) {
      queueMicrotask(() => {
        peer().receive(bytes);
        done();
      });
    },
  });

  const features = Pwf3CoreFeature.CORE_NATIVE
    | Pwf3CoreFeature.CORE_PEER_DIR_DELTA
    | (options?.zstd ? Pwf3CoreFeature.CORE_ZSTD : 0n);
  const profiles = new Map<number, number>([
    [Pwf3ProfileId.NAVIGATION, 1],
    [Pwf3ProfileId.THREADS_CORE, 2],
  ]);

  const server: Session = new Session(port(() => client), {
    identity: host,
    scopes: 8191n,
    features,
    profiles,
    routedNavigation: true,
    pins: () => [viewer],
    now: () => now,
    ready: (s) => serverReady.resolve(s),
    handle: async (frame: Pwf3Frame, _signal, session) => {
      if (frame.lane === Pwf3Lane.InteractiveRpc && frame.frameType === Pwf3FrameType.InteractiveRpc.RPC_REQ) {
        now += 10;
        if (frame.streamId === 1) {
          session.send({
            lane: Pwf3Lane.InteractiveRpc,
            frameType: Pwf3FrameType.InteractiveRpc.RPC_OK,
            streamId: frame.streamId,
            flags: options?.zstd ? Pwf3Flag.COMPRESSED_ZSTD : 0,
            payload: fields("a".repeat(2048)),
          });
        } else {
          session.send({
            lane: Pwf3Lane.InteractiveRpc,
            frameType: Pwf3FrameType.InteractiveRpc.RPC_ERR,
            streamId: frame.streamId,
            flags: 0,
            payload: encodeWireError({ code: WireErrorCode.ERR_OVERLOADED_BUSY, retryable: true }),
          });
        }
      }
    },
  });

  const client: Session = new Session(port(() => server), {
    identity: viewer,
    scopes: 8191n,
    features,
    profiles,
    routedNavigation: true,
    pins: () => [host],
    now: () => now,
    ready: (s) => clientReady.resolve(s),
    handle: async () => {},
  }, host);

  await Promise.all([serverReady.promise, clientReady.promise]);
  return { server, client, now: () => now };
}

const ALL_FRAME_SHAPES = [
  { lane: Pwf3Lane.Control, frameType: Pwf3FrameType.Control.PING, expected: "ignored" as const },
  { lane: Pwf3Lane.Control, frameType: Pwf3FrameType.Control.WINDOW_UPDATE, expected: "ignored" as const },
  { lane: Pwf3Lane.Control, frameType: Pwf3FrameType.Control.PEER_DIR_DELTA, expected: "notifications" as const },
  { lane: Pwf3Lane.InteractiveRpc, frameType: Pwf3FrameType.InteractiveRpc.RPC_REQ, expected: "requests" as const },
  { lane: Pwf3Lane.InteractiveRpc, frameType: Pwf3FrameType.InteractiveRpc.RPC_OK, expected: "responses" as const },
  { lane: Pwf3Lane.InteractiveRpc, frameType: Pwf3FrameType.InteractiveRpc.RPC_ERR, expected: "responses" as const },
  { lane: Pwf3Lane.InteractiveRpc, frameType: Pwf3FrameType.InteractiveRpc.RPC_CANCEL, expected: "other" as const },
  { lane: Pwf3Lane.InteractiveRpc, frameType: Pwf3FrameType.InteractiveRpc.RPC_STREAM_ITEM, expected: "other" as const },
  { lane: Pwf3Lane.EventStream, frameType: Pwf3FrameType.EventStream.EVENT_BATCH, expected: "notifications" as const },
  { lane: Pwf3Lane.EventStream, frameType: Pwf3FrameType.EventStream.SUB_OPEN, expected: "other" as const },
  { lane: Pwf3Lane.EventStream, frameType: Pwf3FrameType.EventStream.SUB_RESET, expected: "other" as const },
  { lane: Pwf3Lane.RealtimeIo, frameType: Pwf3FrameType.RealtimeIo.PTY_DATA, expected: "other" as const },
  { lane: Pwf3Lane.RealtimeIo, frameType: Pwf3FrameType.RealtimeIo.TCP_DATA, expected: "other" as const },
  { lane: Pwf3Lane.BulkBlob, frameType: Pwf3FrameType.BulkBlob.BLOB_CHUNK, expected: "other" as const },
  { lane: Pwf3Lane.BulkBlob, frameType: Pwf3FrameType.BulkBlob.BLOB_ACK, expected: "other" as const },
] as const;

describe("property: PWF3 activity ledger parity with transfer ledger and observability", () => {
  it("counts every non-control PWF3 frame in activityLedger with exact wire, data, kind, and routed parity", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            peerId: fc.constantFrom("pwr_m4_mini", "pwr_m2_max"),
            direction: fc.constantFrom("sent" as const, "received" as const),
            shape: fc.constantFrom(...ALL_FRAME_SHAPES),
            wireBytes: fc.integer({ min: 1, max: 100_000 }),
            uncompressedDelta: fc.integer({ min: 0, max: 100_000 }),
            routed: fc.boolean(),
          }),
          { minLength: 1, maxLength: 60 },
        ),
        (frames) => {
          const runtime = new DesktopFederationRuntime();
          const { liveSessions, pwf3Observability, transferLedger, activityLedger } = runtimeInternals(runtime);
          const sessions = new Map<string, { observer: FrameObserver; abort: () => void }>();

          try {
            const ensureObserver = (peerId: string): FrameObserver => {
              const existing = sessions.get(peerId);
              if (existing) return existing.observer;
              const { session, abort } = createFakeSession(peerId);
              const registration = liveSessions.open(session, "outgoing");
              const observer = pwf3Observability.observeSession(session, "outgoing", { registration });
              sessions.set(peerId, { observer, abort });
              return observer;
            };

            const expectedKind = {
              sent: { requests: 0, responses: 0, notifications: 0, other: 0 },
              received: { requests: 0, responses: 0, notifications: 0, other: 0 },
            };
            const expectedLogicalWire = new Map<string, { sent: number; received: number }>();

            for (const sample of frames) {
              const observer = ensureObserver(sample.peerId);
              const uncompressedBytes = sample.wireBytes + sample.uncompressedDelta;
              const meta = {
                uncompressedBytes,
                compressed: sample.uncompressedDelta > 0,
                ...(sample.routed ? { routed: true } : {}),
              };
              if (sample.direction === "sent") {
                observer.sent(sample.shape.lane, sample.shape.frameType, sample.wireBytes, undefined, meta);
              } else {
                observer.received(
                  sample.shape.lane,
                  sample.shape.frameType,
                  sample.wireBytes,
                  sample.shape.frameType === Pwf3FrameType.InteractiveRpc.RPC_ERR
                    ? WireErrorCode.ERR_INTERNAL
                    : undefined,
                  meta,
                );
              }

              if (sample.shape.expected !== "ignored") {
                expectedKind[sample.direction][sample.shape.expected] += 1;
                if (!sample.routed) {
                  const row = expectedLogicalWire.get(sample.peerId) ?? { sent: 0, received: 0 };
                  row[sample.direction] += sample.wireBytes;
                  expectedLogicalWire.set(sample.peerId, row);
                }
              }
            }

            const activity = activityLedger.snapshot();
            let transferSentBytes = 0;
            let transferRecvBytes = 0;
            let transferSentFrames = 0;
            let transferRecvFrames = 0;

            for (const peerId of sessions.keys()) {
              const transfer = transferLedger.snapshot(peerId);
              const compression = pwf3Observability.snapshotCompression(peerId);
              const peerSeries = activity.peers.find((entry) => entry.peerId === peerId)?.series;

              if (!transfer) {
                expect(peerSeries).toBeUndefined();
                continue;
              }

              transferSentBytes += transfer.bytesSent;
              transferRecvBytes += transfer.bytesReceived;
              transferSentFrames += transfer.envelopesSent;
              transferRecvFrames += transfer.envelopesReceived;

              expect(peerSeries).toBeDefined();
              expect(peerSeries!.lifetime.sent.wireBytes).toBe(transfer.bytesSent);
              expect(peerSeries!.lifetime.received.wireBytes).toBe(transfer.bytesReceived);
              expect(
                peerSeries!.lifetime.sent.requests
                  + peerSeries!.lifetime.sent.responses
                  + peerSeries!.lifetime.sent.notifications
                  + peerSeries!.lifetime.sent.other,
              ).toBe(transfer.envelopesSent);
              expect(
                peerSeries!.lifetime.received.requests
                  + peerSeries!.lifetime.received.responses
                  + peerSeries!.lifetime.received.notifications
                  + peerSeries!.lifetime.received.other,
              ).toBe(transfer.envelopesReceived);

              expect(compression).toBeDefined();
              expect(peerSeries!.lifetime.sent.dataBytes).toBe(compression!.uncompressedBytesSent);
              expect(peerSeries!.lifetime.received.dataBytes).toBe(compression!.uncompressedBytesReceived);
            }

            // Physical totals and 1m window (used by popover's "Traffic · last 60 seconds") must match.
            expect(activity.physical.lifetime.sent.wireBytes).toBe(transferSentBytes);
            expect(activity.physical.lifetime.received.wireBytes).toBe(transferRecvBytes);
            expect(activity.physical.windows["1m"].sent.wireBytes).toBe(transferSentBytes);
            expect(activity.physical.windows["1m"].received.wireBytes).toBe(transferRecvBytes);
            expect(
              activity.physical.lifetime.sent.requests
                + activity.physical.lifetime.sent.responses
                + activity.physical.lifetime.sent.notifications
                + activity.physical.lifetime.sent.other,
            ).toBe(transferSentFrames);
            expect(
              activity.physical.lifetime.received.requests
                + activity.physical.lifetime.received.responses
                + activity.physical.lifetime.received.notifications
                + activity.physical.lifetime.received.other,
            ).toBe(transferRecvFrames);

            // Frame-kind classification must match.
            for (const dir of ["sent", "received"] as const) {
              expect(activity.physical.lifetime[dir].requests).toBe(expectedKind[dir].requests);
              expect(activity.physical.lifetime[dir].responses).toBe(expectedKind[dir].responses);
              expect(activity.physical.lifetime[dir].notifications).toBe(expectedKind[dir].notifications);
              expect(activity.physical.lifetime[dir].other).toBe(expectedKind[dir].other);
            }

            // Direct PWF3 frames populate logical; routed frames do not falsely attribute to the hop peer.
            expect(activity.logical.length).toBe(expectedLogicalWire.size);
            for (const [peerId, expected] of expectedLogicalWire) {
              const logical = activity.logical.find((entry) => entry.peerId === peerId)?.series;
              expect(logical).toBeDefined();
              expect(logical!.lifetime.sent.wireBytes).toBe(expected.sent);
              expect(logical!.lifetime.received.wireBytes).toBe(expected.received);
            }
          } finally {
            for (const entry of sessions.values()) entry.abort();
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("records real zstd-compressed direct and routed PWF3 sessions end-to-end into activityLedger", async () => {
    const { server, client } = await createConnectedPwf3Pair({ zstd: true });
    const runtime = new DesktopFederationRuntime();
    const { liveSessions, pwf3Observability, transferLedger, activityLedger } = runtimeInternals(runtime);

    const registration = liveSessions.open(client, "outgoing");
    observePwf3Session(client, pwf3Observability.observeSession(client, "outgoing", { registration }));

    // 1. Direct RPC with compressible payload & reply.
    client.request(1, "navigation.read", 5_000, new Map([[1, "x".repeat(1024)]]), client.signal);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const afterDirect = activityLedger.snapshot();
    const directTransfer = transferLedger.snapshot("pwr_m4_mini");
    expect(directTransfer).toBeDefined();
    expect(afterDirect.physical.windows["1m"].sent.wireBytes).toBe(directTransfer!.bytesSent);
    expect(afterDirect.physical.windows["1m"].received.wireBytes).toBe(directTransfer!.bytesReceived);
    expect(afterDirect.physical.lifetime.sent.requests).toBe(1);
    expect(afterDirect.physical.lifetime.received.responses).toBe(1);
    expect(afterDirect.physical.lifetime.received.dataBytes).toBeGreaterThan(
      afterDirect.physical.lifetime.received.wireBytes,
    );
    expect(afterDirect.physical.sizes.sent.requests.count).toBe(1);
    expect(afterDirect.physical.sizes.received.responses.count).toBe(1);

    // Direct traffic appears under logical endpoint pwr_m4_mini.
    const logicalBeforeRouted = afterDirect.logical.find((entry) => entry.peerId === "pwr_m4_mini")?.series;
    expect(logicalBeforeRouted).toBeDefined();
    expect(logicalBeforeRouted!.lifetime.sent.requests).toBe(1);
    expect(logicalBeforeRouted!.lifetime.received.responses).toBe(1);

    // 2. Routed RPC over the same PWF3 session (to pwr_m2_max via pwr_m4_mini):
    // must count in physical & peers["pwr_m4_mini"], NOT in logical["pwr_m4_mini"].
    client.request(
      2,
      "thread.describe",
      5_000,
      new Map<number, DetCbor>([[1, new Map<number, DetCbor>([[1, "thread-1"], [2, "codex"]])], [2, true]]),
      client.signal,
      { destination: "pwr_m2_max", path: ["pwr_m5_max"], effectiveScopeMask: 8191n },
    );
    await new Promise((resolve) => setTimeout(resolve, 25));

    const afterRouted = activityLedger.snapshot();
    const totalTransfer = transferLedger.snapshot("pwr_m4_mini")!;
    expect(afterRouted.physical.lifetime.sent.wireBytes).toBe(totalTransfer.bytesSent);
    expect(afterRouted.physical.lifetime.received.wireBytes).toBe(totalTransfer.bytesReceived);
    expect(afterRouted.physical.lifetime.sent.requests).toBe(2);
    expect(afterRouted.physical.lifetime.received.responses).toBe(2);

    const logicalAfterRouted = afterRouted.logical.find((entry) => entry.peerId === "pwr_m4_mini")?.series;
    expect(logicalAfterRouted!.lifetime.sent.requests).toBe(1);
    expect(logicalAfterRouted!.lifetime.received.responses).toBe(1);

    // 3. Peer directory delta notification counts under notifications.
    server.sendPeerDirDelta(fields(1, 0, 1));
    await new Promise((resolve) => setTimeout(resolve, 25));

    const afterDelta = activityLedger.snapshot();
    expect(afterDelta.physical.lifetime.received.notifications).toBe(1);
    expect(afterDelta.physical.lifetime.received.wireBytes).toBe(
      transferLedger.snapshot("pwr_m4_mini")!.bytesReceived,
    );

    client.close();
    server.close();
  });

  it("distinguishes direct vs routed native BulkBlob bindings even when streamId >= 0x40000000", async () => {
    const { server, client } = await createConnectedPwf3Pair({ zstd: false });
    const runtime = new DesktopFederationRuntime();
    const { liveSessions, pwf3Observability, activityLedger } = runtimeInternals(runtime);
    const registration = liveSessions.open(client, "outgoing");
    observePwf3Session(client, pwf3Observability.observeSession(client, "outgoing", { registration }));

    // Direct native bulk binding (allocateBulkId() always returns >= 0x40000000).
    const directId = client.allocateBulkId();
    expect(directId).toBeGreaterThanOrEqual(0x40000000);
    const directClientGrant = client.bindBulk(directId, 256n, false, false);
    const directServerGrant = server.bindBulk(directId, 256n, true, false);

    client.send({
      lane: Pwf3Lane.BulkBlob,
      frameType: Pwf3FrameType.BulkBlob.BLOB_CHUNK,
      streamId: directId,
      flags: 0,
      payload: new Uint8Array(64),
    });
    server.send({
      lane: Pwf3Lane.BulkBlob,
      frameType: Pwf3FrameType.BulkBlob.BLOB_ACK,
      streamId: directId,
      flags: 0,
      payload: new Uint8Array(8),
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const afterDirect = activityLedger.snapshot();
    expect(afterDirect.physical.lifetime.sent.other).toBe(1);
    expect(afterDirect.physical.lifetime.received.other).toBe(1);
    const directLogical = afterDirect.logical.find((entry) => entry.peerId === "pwr_m4_mini")?.series;
    expect(directLogical).toBeDefined();
    expect(directLogical!.lifetime.sent.other).toBe(1);
    expect(directLogical!.lifetime.received.other).toBe(1);

    // Routed native bulk binding: counted in physical & peers, excluded from logical.
    const routedId = client.allocateBulkId();
    const routedClientGrant = client.bindBulk(routedId, 256n, false, true);
    const routedServerGrant = server.bindBulk(routedId, 256n, true, true);

    client.send({
      lane: Pwf3Lane.BulkBlob,
      frameType: Pwf3FrameType.BulkBlob.BLOB_CHUNK,
      streamId: routedId,
      flags: 0,
      payload: new Uint8Array(64),
    });
    server.send({
      lane: Pwf3Lane.BulkBlob,
      frameType: Pwf3FrameType.BulkBlob.BLOB_ACK,
      streamId: routedId,
      flags: 0,
      payload: new Uint8Array(8),
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    const afterRouted = activityLedger.snapshot();
    expect(afterRouted.physical.lifetime.sent.other).toBe(2);
    expect(afterRouted.physical.lifetime.received.other).toBe(2);
    const logicalAfterRouted = afterRouted.logical.find((entry) => entry.peerId === "pwr_m4_mini")?.series;
    expect(logicalAfterRouted!.lifetime.sent.other).toBe(1);
    expect(logicalAfterRouted!.lifetime.received.other).toBe(1);

    directClientGrant.release();
    directServerGrant.release();
    routedClientGrant.release();
    routedServerGrant.release();
    client.close();
    server.close();
  });

  it("emits latencyMs only on terminal RPC_OK/RPC_ERR frames, never on intermediate RPC_STREAM_ITEM frames", async () => {
    const host = createEd25519Identity("pwr_m4_mini");
    const viewer = createEd25519Identity("pwr_m5_max");
    const serverReady = Promise.withResolvers<Session>();
    const clientReady = Promise.withResolvers<Session>();
    let now = 1_700_000_000_000;
    const port = (peer: () => Session) => ({
      pause() {},
      resume() {},
      close() {},
      write(bytes: Buffer, done: () => void) {
        queueMicrotask(() => {
          peer().receive(bytes);
          done();
        });
      },
    });
    const features = Pwf3CoreFeature.CORE_NATIVE;
    const profiles = new Map<number, number>([[Pwf3ProfileId.NAVIGATION, 1]]);

    const server: Session = new Session(port(() => client), {
      identity: host,
      scopes: 8191n,
      features,
      profiles,
      pins: () => [viewer],
      now: () => now,
      ready: (s) => serverReady.resolve(s),
      handle: async (frame, _signal, session) => {
        if (frame.lane === Pwf3Lane.InteractiveRpc && frame.frameType === Pwf3FrameType.InteractiveRpc.RPC_REQ) {
          now += 5;
          session.send({
            lane: Pwf3Lane.InteractiveRpc,
            frameType: Pwf3FrameType.InteractiveRpc.RPC_STREAM_ITEM,
            streamId: frame.streamId,
            flags: 0,
            payload: fields(1, "chunk-1"),
          });
          now += 5;
          session.send({
            lane: Pwf3Lane.InteractiveRpc,
            frameType: Pwf3FrameType.InteractiveRpc.RPC_STREAM_ITEM,
            streamId: frame.streamId,
            flags: 0,
            payload: fields(2, "chunk-2"),
          });
          now += 15;
          session.send({
            lane: Pwf3Lane.InteractiveRpc,
            frameType: Pwf3FrameType.InteractiveRpc.RPC_OK,
            streamId: frame.streamId,
            flags: 0,
            payload: fields("done"),
          });
        }
      },
    });
    const client: Session = new Session(port(() => server), {
      identity: viewer,
      scopes: 8191n,
      features,
      profiles,
      pins: () => [host],
      now: () => now,
      ready: (s) => clientReady.resolve(s),
      handle: async () => {},
    }, host);

    await Promise.all([serverReady.promise, clientReady.promise]);

    const received: Array<{ frameType: number; meta?: FrameMeta }> = [];
    client.observeFrames({
      selected() {},
      sent() {},
      received(lane, frameType, _bytes, _error, meta) {
        if (lane === Pwf3Lane.InteractiveRpc) received.push({ frameType, meta });
      },
    });

    client.request(1, "navigation.read", 5_000, new Map([[1, "query"]]), client.signal);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const streamItems = received.filter((r) => r.frameType === Pwf3FrameType.InteractiveRpc.RPC_STREAM_ITEM);
    const terminal = received.filter((r) => r.frameType === Pwf3FrameType.InteractiveRpc.RPC_OK);
    expect(streamItems).toHaveLength(2);
    for (const item of streamItems) {
      expect(item.meta?.latencyMs).toBeUndefined();
      expect(item.meta?.method).toBe("navigation.read");
    }
    expect(terminal).toHaveLength(1);
    expect(terminal[0].meta?.latencyMs).toBeGreaterThanOrEqual(25);

    client.close();
    server.close();
  });

  it("marks routed EventStream subscriptions routed across SUB_OPEN, SUB_ACK, SUB_CLOSE, and rejected SUB_RESET", async () => {
    const { server, client } = await createConnectedPwf3Pair({ zstd: false });

    const clientSent: Array<{ frameType: number; routed?: boolean }> = [];
    const clientRecv: Array<{ frameType: number; routed?: boolean }> = [];
    const serverRecv: Array<{ frameType: number; routed?: boolean }> = [];
    const serverSent: Array<{ frameType: number; routed?: boolean }> = [];

    client.observeFrames({
      selected() {},
      sent(lane, frameType, _b, _m, meta) {
        if (lane === Pwf3Lane.EventStream) clientSent.push({ frameType, routed: meta?.routed });
      },
      received(lane, frameType, _b, _e, meta) {
        if (lane === Pwf3Lane.EventStream) clientRecv.push({ frameType, routed: meta?.routed });
      },
    });
    server.observeFrames({
      selected() {},
      sent(lane, frameType, _b, _m, meta) {
        if (lane === Pwf3Lane.EventStream) serverSent.push({ frameType, routed: meta?.routed });
      },
      received(lane, frameType, _b, _e, meta) {
        if (lane === Pwf3Lane.EventStream) serverRecv.push({ frameType, routed: meta?.routed });
      },
    });

    const ackSubSchema = getPwf3Operation("thread.subscribe", "thread")!.responseSchema;
    const threadScope = { threadId: "t1", backend: "codex" };

    // 1. Rejected routed SUB_OPEN (before enableSubscriptionRouting): immediate SUB_RESET reply must also be marked routed.
    client.send(eventFrame(Pwf3FrameType.EventStream.SUB_OPEN, openParams({
      subId: 3, topic: "thread", scope: threadScope, resume: { epoch: 1n, seq: 0n },
      route: { destination: "pwr_m2_max", path: ["pwr_m5_max"], effectiveScopeMask: 3n },
    })));
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(serverRecv.map((e) => [e.frameType, e.routed])).toEqual([
      [Pwf3FrameType.EventStream.SUB_OPEN, true],
    ]);
    expect(serverSent.map((e) => [e.frameType, e.routed])).toEqual([
      [Pwf3FrameType.EventStream.SUB_RESET, true],
    ]);
    expect(clientRecv.map((e) => [e.frameType, e.routed])).toEqual([
      [Pwf3FrameType.EventStream.SUB_RESET, true],
    ]);

    enableSubscriptionRouting(server);
    clientSent.length = 0;
    clientRecv.length = 0;
    serverRecv.length = 0;
    serverSent.length = 0;

    // 2. Direct subscription (no route): none of its frames should be marked routed.
    client.send(eventFrame(Pwf3FrameType.EventStream.SUB_OPEN, openParams({
      subId: 1, topic: "thread", scope: threadScope, resume: { epoch: 1n, seq: 0n },
    })));
    await new Promise((resolve) => setTimeout(resolve, 15));
    server.send(eventFrame(Pwf3FrameType.EventStream.SUB_ACK, encodeValue(ackSubSchema, {
      subId: 1, current: { epoch: 1n, seq: 0n },
    })));
    await new Promise((resolve) => setTimeout(resolve, 15));
    client.send(eventFrame(Pwf3FrameType.EventStream.SUB_CLOSE, encodeValue(closeSubSchema, { subId: 1 })));
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(clientSent.every((entry) => !entry.routed)).toBe(true);
    expect(serverRecv.every((entry) => !entry.routed)).toBe(true);
    expect(serverSent.every((entry) => !entry.routed)).toBe(true);
    expect(clientRecv.every((entry) => !entry.routed)).toBe(true);

    clientSent.length = 0;
    clientRecv.length = 0;
    serverRecv.length = 0;
    serverSent.length = 0;

    // 2. Routed subscription (with route in key 5): SUB_OPEN, SUB_ACK, SUB_CLOSE must all be routed.
    client.send(eventFrame(Pwf3FrameType.EventStream.SUB_OPEN, openParams({
      subId: 2, topic: "thread", scope: threadScope, resume: { epoch: 1n, seq: 0n },
      route: { destination: "pwr_m2_max", path: ["pwr_m5_max"], effectiveScopeMask: 3n },
    })));
    await new Promise((resolve) => setTimeout(resolve, 15));
    server.send(eventFrame(Pwf3FrameType.EventStream.SUB_ACK, encodeValue(ackSubSchema, {
      subId: 2, current: { epoch: 1n, seq: 0n },
    })));
    await new Promise((resolve) => setTimeout(resolve, 15));
    client.send(eventFrame(Pwf3FrameType.EventStream.SUB_CLOSE, encodeValue(closeSubSchema, { subId: 2 })));
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(clientSent.map((e) => [e.frameType, e.routed])).toEqual([
      [Pwf3FrameType.EventStream.SUB_OPEN, true],
      [Pwf3FrameType.EventStream.SUB_CLOSE, true],
    ]);
    expect(serverRecv.map((e) => [e.frameType, e.routed])).toEqual([
      [Pwf3FrameType.EventStream.SUB_OPEN, true],
      [Pwf3FrameType.EventStream.SUB_CLOSE, true],
    ]);
    expect(serverSent.map((e) => [e.frameType, e.routed])).toEqual([
      [Pwf3FrameType.EventStream.SUB_ACK, true],
    ]);
    expect(clientRecv.map((e) => [e.frameType, e.routed])).toEqual([
      [Pwf3FrameType.EventStream.SUB_ACK, true],
    ]);

    client.close();
    server.close();
  });

  it("preserves routed attribution on routed RPC_CANCEL, early pre-running RPC_ERR, and abortReply RPC_ERR", async () => {
    const host = createEd25519Identity("pwr_m4_mini");
    const viewer = createEd25519Identity("pwr_m5_max");
    const serverReady = Promise.withResolvers<Session>();
    const clientReady = Promise.withResolvers<Session>();
    const now = 1_700_000_000_000;
    const port = (peer: () => Session) => ({
      pause() {},
      resume() {},
      close() {},
      write(bytes: Buffer, done: () => void) {
        queueMicrotask(() => {
          peer().receive(bytes);
          done();
        });
      },
    });
    const features = Pwf3CoreFeature.CORE_NATIVE;
    const profiles = new Map<number, number>([
      [Pwf3ProfileId.NAVIGATION, 1],
      [Pwf3ProfileId.THREADS_CORE, 2],
    ]);
    const hold = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>();

    const server: Session = new Session(port(() => client), {
      identity: host,
      scopes: 8191n,
      features,
      profiles,
      routedNavigation: true,
      supportsNative: (method) => method !== "collection.read",
      pins: () => [viewer],
      now: () => now,
      ready: (s) => serverReady.resolve(s),
      handle: async (frame, signal) => {
        if (frame.lane === Pwf3Lane.InteractiveRpc && frame.frameType === Pwf3FrameType.InteractiveRpc.RPC_REQ) {
          const gate = Promise.withResolvers<void>();
          hold.set(frame.streamId, gate);
          signal.addEventListener("abort", () => gate.resolve(), { once: true });
          await gate.promise;
        }
      },
    });
    const client: Session = new Session(port(() => server), {
      identity: viewer,
      scopes: 8191n,
      features,
      profiles,
      routedNavigation: true,
      pins: () => [host],
      now: () => now,
      ready: (s) => clientReady.resolve(s),
      handle: async () => {},
    }, host);

    await Promise.all([serverReady.promise, clientReady.promise]);

    const clientSent: Array<{ frameType: number; routed?: boolean }> = [];
    const serverSent: Array<{ frameType: number; routed?: boolean }> = [];
    const serverRecv: Array<{ frameType: number; routed?: boolean }> = [];
    client.observeFrames({
      selected() {},
      sent(lane, frameType, _b, _m, meta) {
        if (lane === Pwf3Lane.InteractiveRpc) clientSent.push({ frameType, routed: meta?.routed });
      },
      received() {},
    });
    server.observeFrames({
      selected() {},
      sent(lane, frameType, _b, _m, meta) {
        if (lane === Pwf3Lane.InteractiveRpc) serverSent.push({ frameType, routed: meta?.routed });
      },
      received(lane, frameType, _b, _e, meta) {
        if (lane === Pwf3Lane.InteractiveRpc) serverRecv.push({ frameType, routed: meta?.routed });
      },
    });

    const route = { destination: "pwr_m2_max", path: ["pwr_m5_max"], effectiveScopeMask: 8191n };
    const describeParams = new Map<number, DetCbor>([
      [1, new Map<number, DetCbor>([[1, "thread-1"], [2, "codex"]])],
      [2, true],
    ]);

    // 1. Outgoing routed RPC_CANCEL after RPC_REQ has flushed.
    const cancelCtrl = new AbortController();
    client.request(1, "thread.describe", 5_000, describeParams, cancelCtrl.signal, route);
    await new Promise((resolve) => setTimeout(resolve, 15));
    cancelCtrl.abort();
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(clientSent).toEqual([
      { frameType: Pwf3FrameType.InteractiveRpc.RPC_REQ, routed: true },
      { frameType: Pwf3FrameType.InteractiveRpc.RPC_CANCEL, routed: true },
    ]);
    expect(serverRecv).toEqual([
      { frameType: Pwf3FrameType.InteractiveRpc.RPC_REQ, routed: true },
      { frameType: Pwf3FrameType.InteractiveRpc.RPC_CANCEL, routed: true },
    ]);

    // 2. abortReply() race on a running routed RPC.
    client.request(2, "thread.describe", 5_000, describeParams, client.signal, route);
    await new Promise((resolve) => setTimeout(resolve, 15));
    server.abortReply(2, WireErrorCode.ERR_OVERLOADED_BUSY);
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(serverSent).toEqual([
      { frameType: Pwf3FrameType.InteractiveRpc.RPC_ERR, routed: true },
    ]);

    // 3. Pre-running early rejection of an incoming routed RPC_REQ (navigation.read with route is rejected before running.set).
    serverSent.length = 0;
    client.send({
      lane: Pwf3Lane.InteractiveRpc,
      frameType: Pwf3FrameType.InteractiveRpc.RPC_REQ,
      streamId: 3,
      flags: 0,
      payload: encodeCbor(new Map<number, DetCbor>([
        [1, "navigation.read"],
        [2, 5_000],
        [3, new Map<number, DetCbor>([[1, "x"]])],
        [5, new Map<number, DetCbor>([[1, "pwr_m2_max"], [2, ["pwr_m5_max"]], [3, 1n]])],
      ])),
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect(serverSent).toEqual([
      { frameType: Pwf3FrameType.InteractiveRpc.RPC_ERR, routed: true },
    ]);

    client.close();
    server.close();
  });
});
