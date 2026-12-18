import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindApplication } from "../federation/pwf3-application";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3CollectionId } from "@pwragent/shared/contracts/pwf3";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { fields, type FrameObserver, Session } from "@pwragent/federation/pwf3-transport/session";
import { encodeWireError, Pwf3Codec, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { WireErrorCode, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { EnvelopeLink } from "../federation/pwf3-envelope";
import {
  observePwf3Session, recordEnvelopeMethod, resetPwf3Telemetry,
  selectPwf3Method, snapshotPwf3Telemetry,
} from "../federation/pwf3-telemetry";

afterEach(resetPwf3Telemetry);

const route = { destination: "owner", path: ["viewer"], effectiveScopeMask: 1n };
const directory = tuple(Pwf3CollectionId.PEER_DIRECTORY, tuple("visible"));

const envelope = { kind: "request" as const, id: "secret-id", protocolVersion: 1, sourceInstanceId: "secret-source",
  targetInstanceId: "secret-target", createdAt: 1, method: "backend.startThread", params: { title: "secret-title" } };

it("counts dispatched RPCs and matches the codec's serialized frames without counting cancelled writes", async () => {
  const controller = new AbortController();
  const bytes: number[] = [];
  let id = 0;
  let observer: FrameObserver;
  const session = {
    peer: "secret-target", sessionBindingId: Buffer.alloc(32), signal: controller.signal,
    profiles: new Map([[1, 1], [4, 1], [10, 1], [11, 1], [12, 1]]), allocateRpcId: () => ++id,
    close: () => controller.abort(),
    observeFrames(value: FrameObserver) { observer = value; },
    request(streamId: number, method: string, budget: number, params: DetCbor, _signal: AbortSignal, via?: typeof route) {
      observer.selected(method, !!via);
      const frame = { lane: 2, streamId, frameType: 1, flags: 0, payload: fields(method, budget, params) } as const;
      const wire = Pwf3Codec.encode(frame);
      if (!wire.ok) throw new Error("Expected valid frame");
      bytes.push(wire.value.length);
      observer.sent(frame.lane, frame.frameType, wire.value.length, method);
      if (frame.streamId === 1) queueMicrotask(() => {
        void link.handle({ ...frame, frameType: 2, payload: fields(true) }, controller.signal);
      });
    },
  } as unknown as Session;
  observePwf3Session(session);
  const link = new EnvelopeLink(session, [], { onEnvelope: vi.fn() });
  link.client.sendEnvelope(envelope, { beforeWrite: () => undefined });
  await link.client.sendEnvelopeWithBackpressure!(envelope);
  await link.client.sendEnvelopeWithBackpressure!({ ...envelope, method: "backend.readThread" });
  expect(snapshotPwf3Telemetry()).toMatchObject({
    profiles: { "1/1": 1, "4/1": 1, "10/1": 1, "11/1": 1, "12/1": 1 },
    selections: { "pwf3_ws/direct/federation.envelope": 1, "pwf3_ws/direct/backend.readThread": 1 },
    innerMethods: { "sent/direct/backend.startThread": 1, "sent/direct/backend.readThread": 1 },
    emissions: { "federation.envelope": 1, "backend.readThread": 1 },
    sentBytes: { "federation.envelope": bytes[0], "backend.readThread": bytes[1] },
  });
  resetPwf3Telemetry();
  session.request(3, "collection.read", 10, directory, controller.signal, route);
  expect(snapshotPwf3Telemetry().emissions).toEqual({ "collection.read": 1 });
  expect(snapshotPwf3Telemetry().selections).toEqual({ "pwf3_ws/routed/collection.read": 1 });
  controller.abort();
});

it("bounds hostile labels and keeps user content out of snapshots", () => {
  const session = { peer: "secret-hop" } as Session;
  for (let i = 0; i < 1000; i++) {
    const method = "secret-" + i;
    recordEnvelopeMethod(session, { ...envelope, method }, "sent");
    selectPwf3Method(method, "routed", "pwf3_lite");
  }
  selectPwf3Method("lane4", "direct", "legacy", "upgrade_required");
  const snapshot = snapshotPwf3Telemetry();
  expect(snapshot.innerMethods).toEqual({ "sent/routed/other": 1000 });
  expect(snapshot.selections).toEqual({ "pwf3_lite/routed/other": 1000, "legacy/direct/lane4": 1 });
  expect(snapshot.fallbacks).toEqual({ upgrade_required: 1 });
  expect(JSON.stringify(snapshot)).not.toContain("secret");
  resetPwf3Telemetry();
  expect(snapshotPwf3Telemetry().innerMethods).toEqual({});
  expect(snapshot.innerMethods["sent/routed/other"]).toBe(1000);
});

it("counts successful Lane 4 and Lane 5 writes and excludes rejected writes", async () => {
  const { client, complete } = await pair();
  const frame = { streamId: 1, flags: 0, frameType: 1, payload: Buffer.alloc(48) };
  const first = client.sendStream({ ...frame, lane: 4 });
  complete();
  await first;
  const second = client.sendStream({ ...frame, lane: 5 });
  complete();
  await second;
  const interrupted = client.sendStream({ ...frame, lane: 4 });
  client.close();
  await expect(interrupted).rejects.toThrow("interrupted");
  expect(snapshotPwf3Telemetry().sentBytes).toEqual({ lane4: 64, lane5: 64 });
  expect(snapshotPwf3Telemetry().emissions).toEqual({ lane4: 1, lane5: 1 });
});

it("distinguishes a first-hop relay from a local delivery before the router increments hopCount", () => {
  const session = { peer: envelope.sourceInstanceId, sessionBindingId: Buffer.alloc(32),
    signal: new AbortController().signal } as Session;
  const link = new EnvelopeLink(session, [], { onEnvelope: vi.fn() }, undefined, undefined, "secret-local");
  link.client.startReceiving!();
  link.deliver(envelope, 100);
  link.deliver({ ...envelope, targetInstanceId: "secret-local" }, 100);
  link.deliver({ ...envelope, targetInstanceId: undefined }, 100);
  const snapshot = snapshotPwf3Telemetry();
  expect(snapshot.innerMethods).toEqual({
    "received/direct/backend.startThread": 2,
    "received/routed/backend.startThread": 1,
  });
  expect(JSON.stringify(snapshot)).not.toContain("secret");
});

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

async function pair() {
  const host = identity("secret-target");
  const viewer = identity("secret-source");
  const ready = Promise.withResolvers<void>();
  const writes: (() => void)[] = [];
  const delivered: Pwf3Frame[] = [];
  let now = 0;
  let blocked = false;
  const carrier = { handle: async (frame: Pwf3Frame) => { delivered.push(frame); } } as unknown as CarrierConfig;
  const originRoot = mkdtempSync(join(tmpdir(), "pwf3-telemetry-"));
  const app = bindApplication(new ProductionPolicy(), carrier, {
    originRoot, capabilities: () => [], resourceCheckoutProtocol: () => undefined, directory: () => [],
  } as unknown as Parameters<typeof bindApplication>[2]);
  function port(peer: () => Session, outgoing: boolean) {
    return { pause() {}, resume() {}, close() {}, write(bytes: Buffer, done: () => void) {
      if (outgoing && blocked) writes.push(done);
      else queueMicrotask(() => {
        peer().receive(bytes);
        done();
      });
    } };
  }
  const options = { scopes: 8191n, features: 256n, profiles: new Map([[1, 1], [4, 1], [10, 1], [11, 1], [12, 1]]), now: () => now };
  const server: Session = new Session(port(() => client, false), {
    ...options, identity: host, pins: () => [viewer], ready: () => ready.resolve(), handle: async () => {},
  });
  const client: Session = new Session(port(() => server, true), {
    ...options, identity: viewer, pins: () => [host], handle: carrier.handle,
  }, host);
  onTestFinished(() => {
    client.close();
    server.close();
    app.dispose();
    rmSync(originRoot, { recursive: true, force: true });
  });
  await ready.promise;
  carrier.adaptClient!(client, { onEnvelope: vi.fn() });
  blocked = true;
  return { client, server, delivered, advance(ms: number) { now += ms; },
    complete() { writes.shift()!(); } };
}

it("counts a segmented request only after its final write and never counts a cancelled queued request", async () => {
  const { client, complete } = await pair();
  const params = new Map([[1, Buffer.alloc(70000)]]);
  client.request(1, "navigation.read", 5000, params, client.signal);
  const cancel = new AbortController();
  client.request(2, "collection.read", 5000, directory, cancel.signal, route);
  cancel.abort();
  complete();
  expect(snapshotPwf3Telemetry().emissions).toEqual({});
  expect(snapshotPwf3Telemetry().sentBytes).toEqual({});
  complete();
  await Promise.resolve();
  const snapshot = snapshotPwf3Telemetry();
  expect(snapshot.selections).toEqual({ "pwf3_ws/direct/navigation.read": 1, "pwf3_ws/routed/collection.read": 1 });
  expect(snapshot.emissions).toEqual({ "navigation.read": 1 });
  expect(snapshot.sentBytes).toEqual({ "navigation.read": 16 + fields("navigation.read", 5000, params).length });
});

it("excludes expired writes and synthetic deadline and disconnect errors from wire counts", async () => {
  const { client, advance, complete, delivered } = await pair();
  client.request(1, "navigation.read", 5000, new Map(), new AbortController().signal);
  client.request(2, "collection.read", 1000, directory, client.signal, route);
  advance(1100);
  complete();
  await Promise.resolve();
  client.close();
  expect(delivered.map(frame => frame.streamId)).toEqual([2, 1]);
  const snapshot = snapshotPwf3Telemetry();
  expect(snapshot.receivedBytes).toEqual({});
  expect(snapshot.outcomes).toEqual({});
  expect(snapshot.emissions).toEqual({ "navigation.read": 1 });
});

it("counts a decoded peer RPC error once", async () => {
  const { client, server, delivered, complete } = await pair();
  client.request(1, "navigation.read", 5000, new Map(), new AbortController().signal);
  complete();
  const payload = encodeWireError({ code: WireErrorCode.ERR_SCOPE_DENIED, retryable: false });
  server.send({ lane: 2, frameType: 3, streamId: 1, flags: 0, payload });
  await Promise.resolve();
  expect(delivered).toHaveLength(1);
  expect(snapshotPwf3Telemetry().outcomes).toEqual({ [WireErrorCode.ERR_SCOPE_DENIED]: 1 });
  expect(snapshotPwf3Telemetry().receivedBytes).toEqual({ rpc: payload.length + 16 });
});

it("measures the final encoded budget when queue time shrinks the CBOR integer", async () => {
  const { client, advance, complete } = await pair();
  client.request(1, "navigation.read", 5000, new Map(), client.signal);
  client.request(2, "collection.read", 1000, directory, client.signal, route);
  advance(800);
  complete();
  await Promise.resolve();
  complete();
  expect(snapshotPwf3Telemetry().sentBytes["collection.read"])
    .toBe(16 + encodeCbor(tuple("collection.read", 200, directory, undefined, tuple(route.destination, route.path, 1))).length);
});

function observe() {
  let frames!: FrameObserver;
  const session = { peer: "owner", observeFrames(observer: FrameObserver) { frames = observer; } } as Session;
  observePwf3Session(session);
  return { frames, session };
}

it("accounts for bulk frames independently of embedded federation traffic", () => {
  const { frames } = observe();
  for (const [type, bytes] of [[1, 64], [2, 512], [2, 128], [4, 24]] as const) {
    frames.sent(5, type, bytes);
    frames.received(5, 3, 24);
  }
  expect(snapshotPwf3Telemetry()).toMatchObject({
    emissions: { lane5: 1 }, sentBytes: { lane5: 728 }, receivedBytes: { lane5: 96 },
  });
  const { emissions, innerMethods } = snapshotPwf3Telemetry();
  expect(emissions).toEqual({ lane5: 1 });
  expect(innerMethods).toEqual({});
});

it("counts a serialized chunk once on send, even when split across bulk frames", () => {
  const { session, frames } = observe();
  frames.sent(5, 1, 64);
  frames.sent(5, 2, 128);
  frames.sent(5, 2, 32);
  const chunk = {
    kind: "blob_chunk", id: "id", sourceInstanceId: "viewer", targetInstanceId: "owner",
    createdAt: 1, protocolVersion: 2, transferId: "transfer", chunkIndex: 0, chunkCount: 1,
    totalSize: 1, sha256: "0".repeat(64), name: "file", inputType: "localFile", data: Uint8Array.of(0),
  } as const;
  recordEnvelopeMethod(session, chunk, "sent");
  recordEnvelopeMethod(session, chunk, "received", "owner");
  expect(snapshotPwf3Telemetry().emissions).toEqual({ lane5: 1, blob_chunk: 1 });
  frames.sent(2, 1, 50, "federation.envelope");
  expect(snapshotPwf3Telemetry().emissions["federation.envelope"]).toBe(1);
});
