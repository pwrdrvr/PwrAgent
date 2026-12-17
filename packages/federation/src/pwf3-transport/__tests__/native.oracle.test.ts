import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { Pwf3CollectionId as Id, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { PeerRole } from "@pwragent/shared/contracts/pwf3-registry";
import * as crypto from "../../pwf3-crypto/index";
import { decodeWireError, Pwf3Codec, type Pwf3Frame } from "../../pwf3/codec";
import { body, tuple } from "../../pwf3-navigation/wire";
import { decodeNativeRequest, decodeNativeResponse, encodeNativeRequest, encodeNativeResponse } from "../native-rpc";
import { unwrap } from "../mux";
import { fields, Session, type Options } from "../session";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}
const host = identity("host");
const viewer = identity("viewer");
const offer = { features: 0x1a8n, profiles: new Map([[1, 1]]), scopes: 3n };
const options = { ...offer, identity: host, pins: () => [viewer], now: () => 0 };
const role = (value = 4, mask = 0) => ({
  lane: 1 as const, streamId: 0, flags: 0, frameType: 11, payload: fields(value, mask),
});
const rpc = { lane: 2 as const, streamId: 1, frameType: 1, flags: 0, payload: fields("navigation.read", 500, null) };
const sub = (collection: Id) => ({
  lane: 3 as const, streamId: 0, frameType: 2, flags: 0, payload: fields(9, collection, new Map()),
});

function endpoint(extra: Partial<Options> = {}, client = false) {
  const writes: Buffer[] = [];
  const completions: (() => void)[] = [];
  let blocked = false;
  const handle = vi.fn(async () => {});
  const ready = vi.fn();
  const session = new Session({
    write(bytes, done) {
      writes.push(bytes);
      if (blocked) completions.push(done);
      else done();
    },
    pause() {}, resume() {}, close() {},
  }, { ...options, ready, handle, ...extra }, client ? viewer : undefined);
  return {
    session, writes, handle, ready,
    block() { blocked = true; },
    unblock() { blocked = false; completions.shift()?.(); },
  };
}

it.each(["offer", "selection"])("rejects a pre-freeze %s with unsupported version", side => {
  const { session, writes } = endpoint({}, side === "selection");
  const header = { version: 3 as const, ephemeral: Buffer.alloc(32, 1), nonce: Buffer.alloc(32), features: 0xa8n };
  session.receive(side === "offer" ? crypto.encodeClientInit({ ...offer, ...header })
    : crypto.encodeServerAccept({ ...header, auth: Buffer.alloc(64) }));
  expect(session.closeCode).toBe(E.ERR_UNSUPPORTED_VERSION);
  expect(writes.length).toBe(side === "offer" ? 0 : 1);
});

// Act as the other endpoint below the Session layer so illegal orderings
// reach the real encrypted receiver even when the sender enforces the rule.
function link(extra?: Partial<Options>) {
  const endpointState = endpoint(extra);
  const { session, writes } = endpointState;
  const client = crypto.initiate(viewer, offer, host);
  session.receive(crypto.encodeClientInit(client.init));
  const result = client.accept(crypto.decodeServerAccept(writes.shift()!));
  const tx = new crypto.RecordCipher(result.session.c2s, "send", () => 0);
  const rx = new crypto.RecordCipher(result.session.s2c, "receive", () => 0);
  session.receive(crypto.encodeClientFinish({ auth: result.finish }));
  function send(frame: Pwf3Frame) {
    // Frame type 3 allows arbitrary deterministic CBOR for negative role cases.
    const raw = unwrap(Pwf3Codec.encode(frame.lane === 1 ? { ...frame, frameType: 3 } : frame));
    raw[7] = frame.frameType;
    session.receive(tx.send(raw, Buffer.alloc(0))[0]);
  }
  const read = () => writes.splice(0).map(bytes => unwrap(Pwf3Codec.decode(rx.receive(bytes))));
  return { ...endpointState, send, read };
}

it.each([
  ["early request", [rpc]], ["client grant", [role(1, 1)]],
  ["unknown role", [role(5)]], ["duplicate", [role(), role()]],
] as const)("rejects %s before dispatch", (_, frames) => {
  const p = link();
  for (const frame of frames) p.send(frame);
  expect(p.session.closeCode).toBe(E.ERR_PROTOCOL_VIOLATION);
  expect(p.handle).not.toHaveBeenCalled();
});

it("waits for the peer declaration before readiness", () => {
  const p = link();
  expect(p.ready).not.toHaveBeenCalled();
  expect(p.read()).toEqual([role(4, 3)]);
  p.send(role(1));
  expect(p.ready).toHaveBeenCalledOnce();
  p.session.close();
});

it.each([
  [PeerRole.client, rpc, E.ERR_SCOPE_DENIED],
  [PeerRole.client, sub(Id.THREAD_LIST), E.ERR_SCOPE_DENIED],
  [PeerRole.dual, sub(Id.PEER_DIRECTORY), E.ERR_INVALID_REQUEST],
] as const)("role %i rejects disallowed traffic %o", async (localRole, frame, code) => {
  const p = link({ role: localRole });
  p.send(role());
  p.send(frame);
  await Promise.resolve();
  const response = p.read().find(f => f.lane === frame.lane)!;
  expect(response?.frameType).toBe(frame.lane === 2 ? 3 : 5);
  expect(frame.lane === 2 ? unwrap(decodeWireError(response.payload)).code : body(response.payload).get(3)).toBe(code);
  expect(p.handle).not.toHaveBeenCalled();
  expect(p.session.closeCode).toBeUndefined();
  p.session.close();
});

it("coalesces consumed events behind a blocked writer without starving credit", async () => {
  const p = link();
  p.read();
  p.send(role(4, 1));
  p.block();
  const event = { ...sub(Id.THREAD_LIST), frameType: 1, payload: fields(1, 0, 1, []) };
  const count = 64;
  for (let i = 0; i < count; i++) p.send(event);
  await new Promise(resolve => setImmediate(resolve));
  p.unblock();
  await new Promise(resolve => setImmediate(resolve));
  expect(p.session.closeCode).toBeUndefined();
  const updates = p.read().filter(frame => frame.frameType === 6);
  const total = count * (16 + event.payload.length);
  expect(updates.reduce((sum, f) => sum + Number(body(f.payload).get(3)), 0)).toBe(total);
  expect(updates.length).toBeLessThanOrEqual(2 + Math.ceil(total / 32768));
  p.session.close();
});

it("validates native request, result and stream item independently of handler code", () => {
  const p = link();
  p.send(role(4, 3));
  const params = { scope: { kind: "project", projectKey: "p" }, query: "needle", limit: 200 };
  const call = unwrap(encodeNativeRequest(p.session, "search.content", params));
  expect(unwrap(decodeNativeRequest(p.session, "incoming", call.method, call.params)).request).toEqual(params);
  const result = unwrap(encodeNativeResponse(call, { count: 12 }));
  expect(unwrap(decodeNativeResponse(call, result))).toEqual({ count: 12 });
  for (const invalid of [
    encodeNativeRequest(p.session, call.method, { ...params, limit: 201 }),
    decodeNativeRequest(p.session, "incoming", call.method, null),
    encodeNativeResponse(call, { count: -1 }),
    decodeNativeResponse(call, result, true),
  ]) expect(invalid).toMatchObject({ error: { code: E.ERR_INVALID_REQUEST } });
  const thread = { threadId: "t", backend: "b" };
  expect(encodeNativeRequest(p.session, "thread.history", { thread, limit: 1 }))
    .toMatchObject({ error: { code: E.ERR_SCOPE_DENIED } });
  p.send({ ...rpc, payload: fields("search.content", 50, null) });
  const error = p.read().find(f => f.lane === 2)!;
  expect(unwrap(decodeWireError(error.payload)).code).toBe(E.ERR_INVALID_REQUEST);
  expect(p.handle).not.toHaveBeenCalled();
  p.session.close();
});

it("narrows only the advertised direction and never restores a cleared bit", () => {
  const p = link();
  p.send(role(4, 1));
  p.send({ ...role(), frameType: 10, payload: fields(0) });
  expect([p.session.receiveScopes, p.session.peerReceiveScopes]).toEqual([3n, 0n]);
  p.send(rpc);
  expect(p.handle).toHaveBeenCalledOnce();
  p.send({ ...role(), frameType: 10, payload: fields(1) });
  expect(p.session.closeCode).toBe(E.ERR_PROTOCOL_VIOLATION);
});

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

it.each(["finish", "cancel"])("balances Vector 15 headers and payloads on %s", async mode => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const caller = new AbortController();
  const hit = tuple(tuple("thread", "backend"), "turn", "item", "a".repeat(3072));
  let written = 0;
  let charged = 0;
  let consumed = 0;
  let finished = false;
  const port = (target: () => Session) => ({
    pause() {}, resume() {}, close() {},
    write(bytes: Buffer, done: () => void) {
      queueMicrotask(() => { target().receive(bytes); done(); });
    },
  });
  const server: Session = new Session(port(() => client), {
    ...options,
    async handle(frame, signal, session) {
      for (let i = 0; i < 200 && !signal.aborted; i++) {
        const payload = fields(i, hit);
        await session.sendStream({ ...frame, frameType: 5, payload });
        charged += payload.length + 16;
        written++;
      }
      if (signal.aborted) return;
      const payload = fields(tuple(written));
      session.send({ ...frame, frameType: 2, flags: 1, payload });
      charged += payload.length + 16;
    },
  });
  const client: Session = new Session(port(() => server), {
    ...options, identity: viewer, role: PeerRole.client, pins: () => [host],
    async handle(frame) {
      if (frame.frameType === 2) finished = true;
      if (frame.frameType !== 5) return;
      await gate;
      consumed++;
      if (mode === "cancel" && consumed === 3) caller.abort();
    },
  }, host);
  const updates = vi.spyOn(client, "send");
  const returned = () => updates.mock.calls.reduce((sum, [f]) =>
    sum + (f.lane === 1 && f.frameType === 6 ? Number(body(f.payload).get(3)) : 0), 0);
  try {
    await tick();
    client.request(1, "search.content", 5000, tuple(tuple("project", "p"), "a", 200), caller.signal);
    await tick();
    expect(written).toBe(167);
    expect(charged).toBeLessThanOrEqual(524288);
    expect(returned()).toBe(0);
    release();
    await tick();
    expect([consumed, finished]).toEqual(mode === "finish" ? [200, true] : [3, false]);
    expect(returned()).toBe(charged);
    expect([client.closeCode, server.closeCode]).toEqual([undefined, undefined]);
  } finally {
    release();
    client.close();
    server.close();
  }
});
