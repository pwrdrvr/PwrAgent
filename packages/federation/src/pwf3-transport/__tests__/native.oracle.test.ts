/// <reference types="vite/client" />
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import application from "../../../../shared/src/contracts/pwf3-golden-vectors.json?raw";
import { expect, it, vi } from "vitest";
import { Pwf3CollectionId as Id, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { PeerRole, reset } from "@pwragent/shared/contracts/pwf3-registry";
import * as crypto from "../../pwf3-crypto/index";
import { encodeCbor } from "../../pwf3/cbor";
import { decodeWireError, Pwf3Codec, type Pwf3Frame } from "../../pwf3/codec";
import { body, tuple } from "../../pwf3-navigation/wire";
import { decodeNativeRequest, decodeNativeResponse, encodeNativeRequest, encodeNativeResponse } from "../native-rpc";
import { unwrap } from "../mux";
import { fields, Session, type Options } from "../session";
import { subscriptionError } from "../subscriptions";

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
function link(extra?: Partial<Options>, caller = viewer) {
  const endpointState = endpoint(extra);
  const { session, writes } = endpointState;
  const client = crypto.initiate(caller, { ...offer, ...extra }, host);
  session.receive(crypto.encodeClientInit(client.init));
  const result = client.accept(crypto.decodeServerAccept(writes.shift()!));
  const tx = new crypto.RecordCipher(result.session.c2s, "send", () => 0);
  const rx = new crypto.RecordCipher(result.session.s2c, "receive", () => 0);
  session.receive(crypto.encodeClientFinish({ auth: result.finish }));
  function send(frame: Pwf3Frame, payload?: Buffer) {
    // Frame type 3 allows arbitrary deterministic CBOR for negative role cases.
    const raw = unwrap(Pwf3Codec.encode(frame.lane === 1 ? { ...frame, frameType: 3 } : frame));
    raw[7] = frame.frameType;
    if (payload) {
      expect(payload.length).toBe(frame.payload.length);
      raw.set(payload, raw.length - payload.length);
    }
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

const negatives: { name: string; schema?: string; hex: string; error: number }[] = JSON.parse(application).negative;
it.each(negatives.filter(item => item.schema === "SESSION_ROLE.client"))("closes SESSION_ROLE $name with the published code", item => {
  const p = link();
  const payload = Buffer.from(item.hex, "hex");
  // A canonical byte string of the same length also lets the duplicate-key case reach the receiver.
  p.send({ ...role(), payload: encodeCbor(new Uint8Array(payload.length - 1)) }, payload);
  expect(p.session.closeCode).toBe(item.error);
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

const phone = { ...viewer, id: "device-" + viewer.key.toString("base64url") };
const mismatchedPhone = { ...viewer, id: "device-" + host.key.toString("base64url") };
it.each([
  { version: 1, caller: phone, verifiedConnectIngress: true, expected: E.ERR_PROFILE_UNSUPPORTED },
  { version: 2, caller: viewer, verifiedConnectIngress: false, expected: E.ERR_SCOPE_DENIED },
  { version: 2, caller: phone, verifiedConnectIngress: false, expected: E.ERR_SCOPE_DENIED },
  { version: 2, caller: viewer, verifiedConnectIngress: true, expected: E.ERR_SCOPE_DENIED },
  { version: 2, caller: mismatchedPhone, verifiedConnectIngress: true, expected: E.ERR_SCOPE_DENIED },
  { version: 2, caller: phone, verifiedConnectIngress: true, expected: undefined },
])("gates dashboard reads and resumes for negotiated session %#", ({ version, caller, verifiedConnectIngress, expected }) => {
  const p = link({
    profiles: new Map([[1, 3], [13, version]]), routedNavigation: true,
    pins: () => [caller], verifiedConnectIngress,
  }, caller);
  try {
    p.send(role(PeerRole.client));
    const scope = tuple("gateway", "summary");
    const params = tuple(Id.THREAD_LIST, scope, undefined, 50);
    expect(p.session.profiles?.get(13)).toBe(version);
    const read = (route?: ReturnType<typeof tuple>) =>
      decodeNativeRequest(p.session, "incoming", "collection.read", params, route);
    expect(read(tuple("host", [caller.id], 3))).toMatchObject({ error: { code: E.ERR_SCOPE_DENIED } });
    const open = tuple(1, "dashboard", scope, tuple(17, 1));
    const result = read();
    expect({
      read: result.ok ? undefined : result.error.code,
      resume: subscriptionError(p.session, false, "events.subscribe", open),
    }).toEqual({ read: expected, resume: expected });
  } finally {
    p.session.close();
  }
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
    .toMatchObject({ error: { code: E.ERR_PROFILE_UNSUPPORTED } });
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

const threadKey = tuple("t", "codex");
const queueEntry = tuple(Id.THREAD_QUEUE, tuple(threadKey, "entry", "id"));
const queueSummary = tuple(Id.THREAD_QUEUE, tuple(threadKey, "summary"));
const queueProfiles = new Map([[1, 1], [2, 1]]);

it.each([
  ["missing idempotency key", PeerRole.client, undefined, undefined, E.ERR_INVALID_REQUEST],
  ["changed idempotency key", PeerRole.client, "other", undefined, E.ERR_INVALID_REQUEST],
  ["self-attested caller", PeerRole.client, "id", tuple("owner", ["viewer"], 7, "phone:device-x"), E.ERR_SCOPE_DENIED],
  ["fictitious prior hop", PeerRole.client, "id", tuple("owner", ["origin", "viewer"], 7), E.ERR_SCOPE_DENIED],
  ["wrong last hop", PeerRole.gateway, "id", tuple("owner", ["origin", "other"], 7), E.ERR_SCOPE_DENIED],
  ["gateway as origin", PeerRole.gateway, "id", tuple("owner", ["viewer"], 7), E.ERR_SCOPE_DENIED],
  ["receiver loop", PeerRole.gateway, "id", tuple("owner", ["host", "viewer"], 7), E.ERR_SCOPE_DENIED],
  ["narrowed route grant", PeerRole.gateway, "id", tuple("owner", ["origin", "viewer"], 3), E.ERR_SCOPE_DENIED],
] as const)("rejects a dispatch with %s before calling the application", (_, sender, key, route, code) => {
  const p = link({ profiles: queueProfiles, scopes: 7n });
  try {
    p.send(role(sender));
    const params = tuple("turn.queue", "owner", "id", 100, Buffer.alloc(32), threadKey, tuple("go"));
    p.send({ ...rpc, payload: encodeCbor(tuple("command.dispatch", 500, params, key, route)) });
    const reply = p.read().find(f => f.lane === 2);
    expect(unwrap(decodeWireError(reply!.payload)).code).toBe(code);
    expect(p.handle).not.toHaveBeenCalled();
  } finally {
    p.session.close();
  }
});

it("admits a queue summary with the read-only grant", () => {
  const p = link({ profiles: queueProfiles, scopes: 1n });
  try {
    p.send(role());
    p.send({ ...rpc, payload: fields("collection.read", 500, queueSummary) });
    expect(p.handle).toHaveBeenCalledOnce();
  } finally {
    p.session.close();
  }
});

it.each([
  [queueEntry, undefined, E.ERR_SCOPE_DENIED],
  [tuple(Id.THREAD_QUEUE, tuple(threadKey, "invalid")), undefined, E.ERR_INVALID_REQUEST],
  [queueSummary, tuple("owner", ["viewer"], 1), E.ERR_PROFILE_UNSUPPORTED],
] as const)("never dispatches an unauthorized, malformed or routed native collection %o", (params, route, code) => {
  const p = link({ profiles: queueProfiles, scopes: 1n });
  try {
    p.send(role());
    p.send({ ...rpc, payload: encodeCbor(tuple("collection.read", 500, params, undefined, route)) });
    const reply = p.read().find(f => f.lane === 2);
    expect(p.handle).not.toHaveBeenCalled();
    expect(unwrap(decodeWireError(reply!.payload)).code).toBe(code);
  } finally {
    p.session.close();
  }
});

it.each([
  [2, fields(true)],
  [3, fields(E.ERR_SCOPE_DENIED, true)],
  [3, fields(65535, false)],
  [3, fields(E.ERR_SCOPE_DENIED, false, 20)],
] as const)("keeps malformed native replies out of the handler (%i, %o)", (frameType, payload) => {
  const replies: Pwf3Frame[] = [];
  const p = link({ profiles: queueProfiles, handle: async frame => { replies.push(frame); } });
  try {
    p.send(role(4, 1));
    p.session.request(1, "collection.read", 500, queueSummary, p.session.signal);
    expect(p.read().some(f => f.lane === 2 && f.frameType === 1)).toBe(true);
    p.send({ ...rpc, frameType, payload });
    expect(replies).toHaveLength(1);
    expect(unwrap(decodeWireError(replies[0].payload)).code).toBe(E.ERR_INVALID_REQUEST);
    expect(p.session.closeCode).toBeUndefined();
  } finally {
    p.session.close();
  }
});

const realtime = new Map([[10, 1]]);
const terminal = { ...sub(Id.THREAD_LIST), payload: fields(9, "terminal", tuple("s", "lease"), tuple(4, 5)) };

it("reports a missing PTY profile separately from grant refusal (Vector 11)", () => {
  const p = link();
  try {
    p.send(role(4, 64));
    expect(encodeNativeRequest(p.session, "relay.pty", { linkStreamId: 0x40000002 }))
      .toMatchObject({ error: { code: E.ERR_PROFILE_UNSUPPORTED } });
  } finally {
    p.session.close();
  }
});

it("uses the registered cursor and reason when denying a native topic", () => {
  const p = link({ profiles: realtime });
  try {
    p.send(role());
    p.send(terminal);
    const reply = p.read().find(f => f.lane === 3)!;
    expect(reply.frameType).toBe(5);
    expect(decodeValue(reset, body(reply.payload))).toEqual({
      subId: 9, current: { epoch: 0n, seq: 0n }, reasonCode: E.ERR_SCOPE_DENIED,
    });
  } finally {
    p.session.close();
  }
});

it("preserves a terminal-only subscription through ACK and delivery until that direction is revoked", async () => {
  const signals: AbortSignal[] = [];
  const p = link({ profiles: realtime, handle: async (_, signal) => { signals.push(signal); } });
  try {
    p.send(role(4, 64));
    p.session.send(terminal);
    expect(p.read()).toContainEqual(terminal);
    p.send({ ...terminal, frameType: 3, payload: fields(9, tuple(4, 5)) });
    p.send({ ...terminal, frameType: 1, payload: encodeCbor(tuple(9, 5, 6, [tuple("s", "exit")], undefined, 4)) });
    await tick();
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(false);
    p.send({ ...role(), frameType: 10, payload: fields(0) });
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(p.session.closeCode).toBeUndefined();
  } finally {
    p.session.close();
  }
});

it("keeps opposite subscriptions with the same ID independent across renewal and close", async () => {
  const signals: AbortSignal[] = [];
  const ack = { ...terminal, frameType: 3, payload: fields(9, tuple(4, 5)) };
  const p = link({ profiles: realtime, scopes: 64n, handle: async (frame, signal, session) => {
    signals.push(signal);
    if (frame.frameType === 2) session.send(ack);
  } });
  try {
    p.send(role(4, 64));
    p.session.send(terminal);
    p.send(terminal);
    p.send(ack);
    await tick();
    expect(p.read()).toContainEqual(ack);
    p.send({ ...role(), frameType: 10, payload: fields(0) });
    expect(signals.map(signal => signal.aborted)).toEqual([false, true]);
    p.send({ ...terminal, frameType: 4, payload: fields(9) });
    await tick();
    expect(signals[0].aborted).toBe(true);
    expect(p.session.closeCode).toBeUndefined();
  } finally {
    p.session.close();
  }
});

it("drops queued writes only on the revoked relay leg", async () => {
  const p = link({ profiles: realtime, scopes: 64n });
  try {
    p.send(role(4, 64));
    p.block();
    p.session.send({ ...role(), frameType: 3, payload: fields(1) });
    const writes = [0x40000001, 0x40000002].map(streamId => p.session.sendStream({
      lane: 4, frameType: 1, flags: 0, streamId, payload: Buffer.of(1),
    }));
    const results = Promise.allSettled(writes);
    p.send({ ...role(), frameType: 10, payload: fields(0) });
    p.unblock();
    expect((await results).map(r => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(p.read().filter(f => f.lane === 4).map(f => f.streamId)).toEqual([0x40000001]);
    expect(p.session.closeCode).toBeUndefined();
  } finally {
    p.session.close();
  }
});

it("authorizes a reverse relay independently of forward PTY scope and retires it on renewal", () => {
  const p = link({ profiles: realtime });
  try {
    p.send(role(4, 64));
    const streamId = 0x40000002;
    const signal = p.session.streamSignal(64n, streamId);
    expect(signal.aborted).toBe(false);
    const data = { lane: 4 as const, frameType: 1, flags: 0, streamId, payload: Buffer.of(1) };
    p.send(data);
    expect(p.handle).toHaveBeenCalledWith(data, signal, p.session);
    p.send({ ...role(), frameType: 10, payload: fields(0) });
    expect(signal.aborted).toBe(true);
    expect(p.session.closeCode).toBeUndefined();
  } finally {
    p.session.close();
  }
});

async function slowWriter(streams: number, rounds: number) {
  const p = link({ profiles: realtime, scopes: 64n });
  try {
    p.send(role(4, 64));
    p.block();
    const bytes = new Map<number, number>();
    for (let round = 0; round < rounds; round++) {
      for (let i = 0; i < streams; i++) {
        const streamId = 0x40000001 + i * 2;
        const payload = Buffer.of(round);
        p.send({ lane: 4, streamId, frameType: 1, flags: 0, payload });
        bytes.set(streamId, (bytes.get(streamId) ?? 0) + payload.length + 16);
      }
      await tick();
    }
    p.unblock();
    await tick();
    expect(p.session.closeCode).toBeUndefined();
    const updates = p.read().filter(f => f.lane === 1 && f.frameType === 6);
    for (const update of updates) {
      const map = body(update.payload);
      const id = Number(map.get(2));
      bytes.set(id, bytes.get(id)! - Number(map.get(3)));
    }
    expect([...bytes.values()]).toEqual(Array(streams).fill(0));
    return updates.length;
  } finally {
    p.session.close();
  }
}

it("bounds window updates by active streams behind a blocked writer", async () => {
  // The first update can already be in flight. Each remaining stream fits in one batch.
  expect(await slowWriter(3, 8)).toBeLessThanOrEqual(4);
});

it.each(["cancel", "deadline"])("stops a queued stream item on %s without disturbing a crossed call", async reason => {
  let stopped = false;
  const p = link({ handle: async (frame, _, session) => {
    if (frame.frameType !== 1) return;
    try {
      await session.sendStream({ ...frame, frameType: 5, payload: fields(0, tuple(tuple("t", "b"), "t", "i", "hit")) });
    } finally {
      stopped = true;
    }
  } });
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    p.send(role(4, 3));
    p.block();
    p.session.send({ ...role(), frameType: 3, payload: fields(1) });
    const params = tuple(tuple("project", "p"), "a", 200);
    p.session.request(1, "search.content", 5000, params, p.session.signal);
    p.send({ ...rpc, payload: fields("search.content", 500, params) });
    if (reason === "deadline") vi.advanceTimersByTime(500);
    else p.send({ ...rpc, frameType: 4, payload: fields(E.ERR_CANCELLED) });
    await tick();
    expect(stopped).toBe(true);
    p.unblock();
    await tick();
    expect(p.session.closeCode).toBeUndefined();
    expect(p.read().filter(f => f.lane === 2).map(f => f.frameType)).toEqual([1]);
  } finally {
    p.session.close();
    vi.useRealTimers();
  }
});

it("retires only the malformed event feed and discards its late batches", async () => {
  const received: [number, number][] = [];
  const p = link({ profiles: realtime, handle: async frame => {
    received.push([Number(body(frame.payload).get(1)), frame.frameType]);
  } });
  const batch = (id: number, sessionId: string) => ({
    ...terminal, frameType: 1, payload: encodeCbor(tuple(id, 5, 6, [tuple(sessionId, "exit")], undefined, 4)),
  });
  try {
    p.send(role(4, 64));
    for (const id of [9, 10]) {
      p.session.send({ ...terminal, payload: fields(id, "terminal", tuple("s", "lease"), tuple(4, 5)) });
      p.send({ ...terminal, frameType: 3, payload: fields(id, tuple(4, 5)) });
    }
    p.send(batch(9, "wrong"));
    p.send(batch(9, "s"));
    p.send(batch(10, "s"));
    await tick();
    expect(p.session.closeCode).toBeUndefined();
    expect(received).toEqual([[9, 3], [10, 3], [9, 5], [10, 1]]);
    const close = p.read().find(f => f.lane === 3 && f.frameType === 4);
    expect(body(close!.payload).get(1)).toBe(9);
  } finally {
    p.session.close();
  }
});
