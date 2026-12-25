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
import { fields, Session, type FrameObserver } from "@pwragent/federation/pwf3-transport/session";
import { encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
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
});
