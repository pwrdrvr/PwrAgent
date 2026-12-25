import { expect, it, vi } from "vitest";
import { authorizePwf3Operation, PeerRole, validatePwf3Response } from "@pwragent/shared/contracts/pwf3-registry";
import { Pwf3CollectionId, Pwf3CoreFeature, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { decodeWireError, type Pwf3Frame } from "../../pwf3/codec";
import { fields, type Session } from "../../pwf3-transport/session";
import { EventStream } from "../events";
import { CollectionRpc } from "../rpc";
import { requestMap, responseMap, tuple } from "../wire";

const lens = { collection_id: Pwf3CollectionId.THREAD_LIST, scope_params: tuple("lens", "full", tuple("inbox")) };
const proof = { baseline_token: Buffer.alloc(16), range_rev: Buffer.alloc(32) };
const retained = { ...lens, known_baseline: proof, known_range: [{ page_limit: 50, ...proof }] };
const features = Pwf3CoreFeature.CORE_NATIVE | Pwf3CoreFeature.CORE_COLLECTION_DELTA;

it("admits only negotiated bounded lens heads with no continuation positions", () => {
  const authorize = (params: ReturnType<typeof requestMap>, version = 12, bits = features, grants = 1n) =>
    authorizePwf3Operation(PeerRole.client, { profiles: new Map([[1, 2], [2, version]]), coreFeatureBits: bits },
      grants, "collection.read", params);
  const params = requestMap(retained);
  expect(authorize(params)).toBeUndefined();
  expect(authorize(params, 11)).toBe(WireErrorCode.ERR_PROFILE_UNSUPPORTED);
  expect(authorize(params, 12, Pwf3CoreFeature.CORE_NATIVE)).toBe(WireErrorCode.ERR_PROFILE_UNSUPPORTED);
  expect(authorize(params, 12, features, 0n)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
  for (const invalid of [
    requestMap({ ...retained, cursor: Buffer.alloc(32) }),
    requestMap({ ...retained, known_rev: Buffer.alloc(32) }),
    requestMap({ ...retained, known_baseline: undefined }),
    requestMap({ ...retained, scope_params: tuple("lens", "full", tuple("inventory")) }),
    requestMap({ ...retained, known_range: Array(17).fill(retained.known_range[0]) }),
    requestMap(retained).set(9, [tuple(50, proof.baseline_token, proof.range_rev, Buffer.alloc(32))]),
  ]) expect(authorize(invalid)).toBe(WireErrorCode.ERR_INVALID_REQUEST);
});

it("rejects range proofs on subscriptions even when the peer negotiated lens ranges", () => {
  const support = { profiles: new Map([[1, 2], [2, 12]]), coreFeatureBits: features };
  const subscribe = (scope: ReturnType<typeof requestMap>) => authorizePwf3Operation(
    PeerRole.client, support, 1n, "events.subscribe", tuple(1, "collection", scope, tuple(1, 1)),
  );
  expect(subscribe(requestMap({ ...lens, known_baseline: proof }))).toBeUndefined();
  expect(subscribe(requestMap(retained))).toBe(WireErrorCode.ERR_INVALID_REQUEST);
});

it("rejects unsolicited, nested and mismatched lens continuations", () => {
  const head = responseMap({ kind: "RangeUnchanged", collection_rev: Buffer.alloc(32), resume_epoch: 1n, resume_seq: 1n,
    range_rev: proof.range_rev, next_cursor: Buffer.alloc(32),
    metadata: tuple(tuple(2, 0, undefined, undefined, 0, 0), tuple("complete"), 2) });
  const tail = new Map(head);
  tail.delete(7);
  tail.delete(10);
  head.set(11, [tail]);
  const validate = () => validatePwf3Response("collection.read", requestMap(retained), head, features);
  expect(validate).not.toThrow();
  expect(() => validatePwf3Response("collection.read", requestMap(lens), head, features)).toThrow();
  for (const key of [2, 3, 4, 11]) {
    head.set(11, [new Map(tail).set(key, key === 11 ? [tail] : key === 3 ? tuple(2, 3) : Buffer.alloc(32, 1))]);
    expect(validate).toThrow();
  }
});

it.each([[12, features, true, true], [11, features, true, false], [12, Pwf3CoreFeature.CORE_NATIVE, false, false]] as const)(
  "offers only proofs negotiated on this hop (v%s, bits %s)", async (version, bits, page, range) => {
    const rpc = new CollectionRpc(() => 1);
    const request = vi.fn();
    const session = { request, features: bits, profiles: new Map([[2, version]]) } as unknown as Session;
    const controller = new AbortController();
    const pending = rpc.read(session, retained, 500, controller.signal);
    controller.abort();
    await pending;
    const params = request.mock.calls[0][3];
    expect(params.has(7)).toBe(page);
    expect(params.has(9)).toBe(range);
  });

const gateway = {
  collection_id: Pwf3CollectionId.THREAD_LIST,
  scope_params: tuple("gateway", "summary"),
} as const;

it("rejects dashboard scopes before legacy navigation can invoke its reader", async () => {
  const rpc = new CollectionRpc(() => 1);
  const send = vi.fn();
  const session = { receiveScopes: 1n, profiles: new Map([[1, 1]]), send } as unknown as Session;
  const read = vi.fn(() => { throw new Error("Unexpected legacy read"); });
  const payload = fields("navigation.read", 500, requestMap(gateway));
  await rpc.handle(session, { lane: 2, frameType: 1, streamId: 1, flags: 0, payload },
    new AbortController().signal, read);
  expect(read).not.toHaveBeenCalled();
  expect(decodeWireError(send.mock.calls[0][0].payload)).toMatchObject({ value: { code: WireErrorCode.ERR_INVALID_REQUEST } });
});

it("selects only collection.read for outgoing dashboard scopes", async () => {
  const rpc = new CollectionRpc(() => 1);
  const request = vi.fn();
  const controller = new AbortController();
  const pending = rpc.read({ request } as unknown as Session, gateway, 500, controller.signal);
  controller.abort();
  await pending;
  expect(request.mock.calls[0][1]).toBe("collection.read");
});

it.each([-1, 1.5, 0x100000000])("blocks invalid owner Delta total %s before RPC serialization", async total_hint => {
  const rpc = new CollectionRpc(() => 1);
  const frames: Pwf3Frame[] = [];
  const session = {
    scopes: 1n, profiles: new Map([[1, 1]]), features: Pwf3CoreFeature.CORE_COLLECTION_DELTA,
    send: (frame: Pwf3Frame) => frames.push(frame),
  } as unknown as Session;
  const params = requestMap({ collection_id: Pwf3CollectionId.THREAD_LIST, scope_params: null });
  const payload = fields("navigation.read", 500, params);
  await rpc.handle(session, { lane: 2, frameType: 1, streamId: 1, flags: 0, payload },
    new AbortController().signal, () => ({ ok: true, value: {
      kind: "Delta", collection_rev: Buffer.alloc(32), range_rev: Buffer.alloc(32), resume_seq: 1n,
      baseline_token: Buffer.alloc(16), ops: [], total_hint,
    } }));
  expect(frames[0].frameType).toBe(3);
  expect(decodeWireError(frames[0].payload)).toMatchObject({ value: { code: WireErrorCode.ERR_INTERNAL } });
});

it.each([-1, 0x100000000])("rejects invalid inbound Delta total %s", async total_hint => {
  const rpc = new CollectionRpc(() => 1);
  const session = { features: Pwf3CoreFeature.CORE_COLLECTION_DELTA, request() {} } as unknown as Session;
  const signal = new AbortController().signal;
  const result = rpc.read(session, { collection_id: Pwf3CollectionId.THREAD_LIST, scope_params: null }, 500, signal);
  const payload = fields(responseMap({ kind: "Delta", collection_rev: Buffer.alloc(32), range_rev: Buffer.alloc(32),
    resume_seq: 1n, baseline_token: Buffer.alloc(16), ops: [], total_hint }));
  await rpc.handle(session, { lane: 2, frameType: 2, streamId: 1, flags: 0, payload }, signal,
    () => { throw new Error("Unexpected read"); });
  expect(await result).toMatchObject({ ok: false });
});

it.each(["gateway", "connect-owner"])("rejects %s at the legacy event boundary before observing a sequence", async kind => {
  const send = vi.fn();
  const latest = vi.fn(async () => 7n);
  const session = { receiveScopes: 1n, profiles: new Map([[1, 1]]), send } as unknown as Session;
  const stream = new EventStream(session, latest);
  const payload = fields(1, 1, kind === "gateway" ? gateway.scope_params : tuple(kind, "summary", "owner", Buffer.alloc(32)));
  await stream.handle({ lane: 3, frameType: 2, streamId: 0, flags: 0, payload }, new AbortController().signal);
  expect(latest).not.toHaveBeenCalled();
  expect(send.mock.calls[0][0].frameType).toBe(5);
});
