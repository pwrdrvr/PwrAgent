import { expect, it, vi } from "vitest";
import { Pwf3CollectionId, Pwf3CoreFeature, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { decodeWireError, type Pwf3Frame } from "../../pwf3/codec";
import { fields, type Session } from "../../pwf3-transport/session";
import { EventStream } from "../events";
import { CollectionRpc } from "../rpc";
import { requestMap, responseMap, tuple } from "../wire";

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
