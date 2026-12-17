import { afterEach, expect, it, vi } from "vitest";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { encodeWireError, Pwf3Codec, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { WireErrorCode, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { EnvelopeLink } from "../federation/pwf3-envelope";
import {
  observePwf3Session, recordEnvelopeMethod, recordPwf3Frame, resetPwf3Telemetry,
  selectPwf3Method, snapshotPwf3Telemetry,
} from "../federation/pwf3-telemetry";

afterEach(resetPwf3Telemetry);

const envelope = { kind: "request" as const, id: "secret-id", protocolVersion: 1, sourceInstanceId: "secret-source",
  targetInstanceId: "secret-target", createdAt: 1, method: "backend.startThread", params: { title: "secret-title" } };

it("counts dispatched RPCs and matches the codec's serialized frames without counting cancelled writes", async () => {
  const controller = new AbortController();
  const bytes: number[] = [];
  let id = 0;
  const session = {
    peer: "secret-target", sessionBindingId: Buffer.alloc(32), signal: controller.signal,
    profiles: new Map([[1, 1], [4, 1]]), allocateRpcId: () => ++id,
    close: () => controller.abort(),
    request(streamId: number, method: string, budget: number, params: DetCbor) {
      session.send({ lane: 2, streamId, frameType: 1, flags: 0, payload: fields(method, budget, params) });
    },
    send(frame: Pwf3Frame) {
      const wire = Pwf3Codec.encode(frame);
      if (!wire.ok) throw new Error("Expected valid frame");
      bytes.push(wire.value.length);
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
    profiles: { "1/1": 1, "4/1": 1 },
    selections: { "pwf3_ws/direct/federation.envelope": 1, "pwf3_ws/direct/backend.readThread": 1 },
    innerMethods: { "sent/direct/backend.startThread": 1, "sent/direct/backend.readThread": 1 },
    emissions: { "federation.envelope": 1, "backend.readThread": 1 },
    sentBytes: { "federation.envelope": bytes[0], "backend.readThread": bytes[1] },
  });
  resetPwf3Telemetry();
  session.request(3, "relay.collection.read", 10, new Map(), controller.signal);
  expect(snapshotPwf3Telemetry().emissions).toEqual({ "relay.collection.read": 1 });
  expect(snapshotPwf3Telemetry().selections).toEqual({ "pwf3_ws/routed/relay.collection.read": 1 });
  controller.abort();
});

it("bounds hostile labels and keeps error messages and user content out of snapshots", () => {
  const session = { peer: "secret-hop" } as Session;
  for (let i = 0; i < 1000; i++) {
    const method = "secret-" + i;
    recordEnvelopeMethod(session, { ...envelope, method }, "sent");
    selectPwf3Method(method, "routed", "pwf3_lite");
  }
  selectPwf3Method("lane4", "direct", "legacy", "upgrade_required");
  const payload = encodeWireError({ code: WireErrorCode.ERR_SCOPE_DENIED, retryable: false });
  recordPwf3Frame({ lane: 2, frameType: 3, streamId: 1, flags: 0, payload }, "received");
  const snapshot = snapshotPwf3Telemetry();
  expect(snapshot.innerMethods).toEqual({ "sent/routed/other": 1000 });
  expect(snapshot.selections).toEqual({ "pwf3_lite/routed/other": 1000, "legacy/direct/lane4": 1 });
  expect(snapshot.fallbacks).toEqual({ upgrade_required: 1 });
  expect(snapshot.outcomes).toEqual({ [WireErrorCode.ERR_SCOPE_DENIED]: 1 });
  expect(snapshot.receivedBytes.rpc).toBe(payload.length + 16);
  expect(JSON.stringify(snapshot)).not.toContain("secret");
  resetPwf3Telemetry();
  expect(snapshotPwf3Telemetry().innerMethods).toEqual({});
  expect(snapshot.innerMethods["sent/routed/other"]).toBe(1000);
});

it("counts successful Lane 4 and Lane 5 writes and excludes rejected writes", async () => {
  const controller = new AbortController();
  const session = {
    signal: controller.signal,
    sendStream: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("interrupted")),
  } as unknown as Session;
  observePwf3Session(session);
  const frame = { streamId: 1, flags: 0, frameType: 1, payload: Buffer.alloc(48) };
  await session.sendStream({ ...frame, lane: 4 });
  await session.sendStream({ ...frame, lane: 5 });
  await expect(session.sendStream({ ...frame, lane: 4 })).rejects.toThrow("interrupted");
  expect(snapshotPwf3Telemetry().sentBytes).toEqual({ lane4: 64, blob_chunk: 64 });
  expect(snapshotPwf3Telemetry().emissions).toEqual({ lane4: 1, blob_chunk: 1 });
  controller.abort();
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
