import * as cbor from "../../pwf3/cbor";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PWF3_HEADER_BYTES, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { decodeClientInit, decodeServerAccept } from "../../pwf3-crypto/index";
import { decodeWireError, encodeWireError } from "../../pwf3/codec";
import { Mux, Credit, unwrap } from "../mux";
import { fields, Session, type Options } from "../session";
import { encodeNativeRequest } from "../native-rpc";
import { RetrySupervisor } from "../retry";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

const host = identity("host");
const viewer = identity("viewer");
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function pair(handle: Options["handle"] = async () => {}, scopes = 8191n, features = 3n,
  threadProfile = false) {
  const pin = { ...viewer, scopes, revoked: false };
  const close = vi.fn();
  const pause = vi.fn();
  const resume = vi.fn();
  let time = 0;
  let recordBytes = 0;
  const flights: Buffer[] = [];
  const queue: (() => void)[] = [];
  function port(target: () => Session) {
    return { pause, resume, close, write(bytes: Buffer, done: () => void) {
      recordBytes += bytes.length;
      if (flights.length < 2) flights.push(bytes);
      queue.push(() => target().receive(bytes));
      void Promise.resolve().then(done);
    } };
  }
  const shared = { features: features | 256n, receiveScopes: 8191n, scopes: 8191n, profiles: new Map([[1, 2], [10, 1], [11, 1]]), now: () => time, handle };
  if (threadProfile) shared.profiles.set(2, 1);
  const server: Session = new Session(port(() => client), {
    ...shared, identity: host, pins: () => [pin],
  });
  const client: Session = new Session(port(() => server), {
    ...shared, features: 261n, profiles: new Map(shared.profiles).set(1, 1), identity: viewer, pins: () => [host],
  }, host);
  async function drain() {
    for (let i = 0; i < 100; i++) {
      while (queue.length) queue.shift()!();
      await Promise.resolve();
    }
  }
  return { server, client, flights, queue, recordBytes: () => recordBytes, drain, close, pin, pause, resume, advance: (ms: number) => { time += ms; } };
}

const bulk = (streamId: number) => ({
  lane: 5 as const, frameType: 2, streamId, flags: 0, payload: Buffer.alloc(131072),
});

it("preempts saturated bulk with control, RPC and terminal traffic", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 15 }), count => {
    const mux = new Mux();
    for (let i = 1; i <= count; i++) mux.push(bulk(i), 0);
    mux.push({ lane: 4, frameType: 1, streamId: 3, flags: 0, payload: Buffer.alloc(12) }, 0);
    mux.push({ lane: 2, frameType: 4, streamId: 1, flags: 0, payload: fields(1) }, 0);
    mux.push({ lane: 1, frameType: 3, streamId: 0, flags: 0, payload: fields(1) }, 0);
    expect(Array.from({ length: 4 }, () => mux.take()?.frame.lane)).toEqual([1, 2, 4, 5]);
  }), { numRuns: 10 });
});

it("rejects over-credit and forged replenishment", () => {
  const credit = new Credit();
  credit.change(2, 1, 524288);
  expect(() => credit.change(2, 1, 1)).toThrow();
  expect(() => credit.change(2, 2, -1)).toThrow();
});

it("renews the narrowed grant first, rekeys, then wipes binding on revocation", async () => {
  const p = pair(undefined, 1n);
  await p.drain();
  expect(decodeClientInit(p.flights[0]).pq).toHaveLength(1184);
  expect(decodeServerAccept(p.flights[1]).pq).toHaveLength(1088);
  expect(p.client.scopes).toBe(1n);
  expect(p.server.features).toBe(257n);
  expect(p.server.profiles?.get(1)).toBe(1);
  expect(p.client.sessionBindingId).toEqual(p.server.sessionBindingId);
  p.advance(3600000);
  p.client.send({ lane: 1, frameType: 3, streamId: 0, flags: 0, payload: fields(1) });
  await Promise.resolve();
  expect(p.queue).toHaveLength(2);
  p.queue.shift()!();
  p.queue.shift()!();
  expect(p.close).not.toHaveBeenCalled();
  p.pin.revoked = true;
  p.server.refresh();
  expect(p.close).toHaveBeenCalledWith(E.ERR_PEER_REVOKED);
  expect(p.server.sessionBindingId).toEqual(Buffer.alloc(32));
});

it.each(["drop", "reorder"])("closes on ordered carrier fault %s", async fault => {
  // Disable ZSTD so the 128 KiB synthetic zero buffer spans multiple encrypted records.
  const p = pair(undefined, 8191n, 2n);
  await p.drain();
  p.client.send(bulk(1));
  await Promise.resolve();
  if (fault === "drop") p.queue.shift();
  else p.queue.reverse();
  await p.drain();
  expect(p.close).toHaveBeenCalledWith(E.ERR_PROTOCOL_VIOLATION);
});

it("keeps reads paused until pending frames fall below 512 KiB", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let releaseTail!: () => void;
  const tail = new Promise<void>(resolve => { releaseTail = resolve; });
  const p = pair(frame => frame.streamId <= 12 ? gate : tail);
  await p.drain();
  for (let i = 1; i <= 16; i++) p.client.send(bulk(i));
  await p.drain();
  expect(p.pause).toHaveBeenCalledOnce();
  expect(p.resume).not.toHaveBeenCalled();
  release();
  await p.drain();
  // Four 128 KiB payloads plus their frame headers still exceed the low watermark.
  expect(p.resume).not.toHaveBeenCalled();
  releaseTail();
  await p.drain();
  expect(p.resume).toHaveBeenCalledOnce();
  expect(p.close).not.toHaveBeenCalled();
});

it("propagates cancellation during handler work", async () => {
  const aborted = vi.fn();
  const p = pair(async (_, signal) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => { aborted(); resolve(); }));
  });
  await p.drain();
  const caller = new AbortController();
  p.client.request(1, "navigation.read", 1000, null, caller.signal);
  await p.drain();
  caller.abort();
  await p.drain();
  expect(aborted).toHaveBeenCalledOnce();
});

it("times out stalled heartbeats and rejects text", async () => {
  const p = pair();
  await p.drain();
  p.server.receive(Buffer.alloc(1), false);
  expect(p.close).toHaveBeenCalledWith(E.ERR_PROTOCOL_VIOLATION);
  await vi.advanceTimersByTimeAsync(40000);
  expect(p.close).toHaveBeenCalledWith(E.ERR_PEER_DISCONNECTED);
});

it("owns one exponentially delayed dial per peer until stopped", async () => {
  const retry = new RetrySupervisor(() => 0);
  const dial = vi.fn(async () => {});
  retry.start("a", dial);
  retry.start("a", dial);
  await vi.advanceTimersByTimeAsync(749);
  expect(dial).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  retry.stop("a");
  await vi.advanceTimersByTimeAsync(60000);
  expect(dial).toHaveBeenCalledTimes(3);
});

it("never dispatches an aborted request still queued behind an active writer", async () => {
  const handle = vi.fn(async () => {});
  const p = pair(handle);
  await p.drain();
  const caller = new AbortController();
  p.client.send(bulk(7));
  p.client.request(1, "navigation.read", 500, null, caller.signal);
  caller.abort();
  await p.drain();
  expect(handle).toHaveBeenCalledTimes(1);
});

it("denies unregistered methods before application dispatch", async () => {
  const handle = vi.fn(async () => {});
  const p = pair(handle);
  await p.drain();
  p.client.request(1, "unknown", 500, null, new AbortController().signal);
  await p.drain();
  expect(handle).toHaveBeenCalledWith(expect.objectContaining({ frameType: 3 }), expect.anything(), p.client);
});

it.each(["thread.readPage", "thread.reply", "thread.receipt"])("rejects removed device RPC %s even with full grants", async method => {
  const generic = vi.fn<Options["handle"]>(async () => {});
  const p = pair(generic, 8191n, 3n, true);
  await p.drain();
  for (const route of [undefined, { destination: "remote", path: ["viewer"], effectiveScopeMask: 7n }]) {
    generic.mockClear();
    p.client.request(route ? 2 : 1, method, 500, new Map(), new AbortController().signal, route);
    await p.drain();
    expect(generic).toHaveBeenCalledOnce();
    expect(generic).toHaveBeenCalledWith(expect.objectContaining({ frameType: 3 }), expect.anything(), p.client);
    expect(p.close).not.toHaveBeenCalled();
  }
  p.client.close();
  p.server.close();
});

async function renew(keep: bigint) {
  const active = new Map<number, AbortSignal>();
  const replies: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const p = pair(async (frame, signal, session) => {
    if (frame.lane === 2 && frame.frameType !== 1) {
      replies.push(frame.frameType);
      return;
    }
    active.set(frame.streamId, signal);
    await gate;
    if (frame.lane === 2 && !signal.aborted) {
      session.send({ ...frame, frameType: 2, payload: fields(true) });
    }
  });
  try {
    await p.drain();
    p.client.request(1, "navigation.read", 500, null, new AbortController().signal);
    p.client.send({ lane: 4, streamId: 3, frameType: 1, flags: 0, payload: Buffer.of(1) });
    await p.drain();
    p.pin.scopes = keep;
    p.server.refresh();
    await p.drain();
    release();
    await p.drain();
    expect({
      rpcCancelled: active.get(1)?.aborted, terminalCancelled: active.get(3)?.aborted, replies,
    }).toEqual({
      rpcCancelled: !(keep & 1n), terminalCancelled: !(keep & 64n), replies: [keep & 1n ? 2 : 3],
    });
    expect(p.close).not.toHaveBeenCalled();
  } finally {
    release();
    p.server.close();
    p.client.close();
  }
}

it("keeps authorized RPCs running when PTY access is removed", () => renew(1n));
it("keeps the PTY alive when navigation access is removed", () => renew(64n));
it("renews only the affected streams", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 8190 }), mask => renew(BigInt(mask))), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});

it("keeps queued navigation calls across renewal and drops only revoked PTY writes", async () => {
  const delivered: number[] = [];
  const p = pair(async frame => { delivered.push(frame.streamId); });
  try {
    await p.drain();
    // The first call owns the writer until its completion microtask runs.
    p.server.request(1, "navigation.read", 500, null, new AbortController().signal);
    p.server.send({ lane: 4, streamId: 3, frameType: 1, flags: 0, payload: Buffer.of(1) });
    p.server.request(5, "navigation.read", 500, null, new AbortController().signal);
    p.pin.scopes = 1n;
    p.server.refresh();
    await p.drain();
    expect(delivered).toEqual([1, 5]);
    expect(p.close).not.toHaveBeenCalled();
  } finally {
    p.server.close();
    p.client.close();
  }
});

it.each([0n, 1n])("allows compressed frames exactly when negotiated (%s)", async features => {
  const received: number[] = [];
  const p = pair(async (frame, _, session) => {
    received.push(frame.frameType);
    if (frame.lane === 2 && frame.frameType === 1) {
      session.send({ ...frame, frameType: 2, flags: 2, payload: fields(true) });
    }
  }, 8191n, features);
  await p.drain();
  p.client.send({
    lane: 2, frameType: 1, streamId: 1, flags: 2, payload: fields("navigation.read", 500, null),
  });
  await p.drain();
  if (features) {
    expect(p.close).not.toHaveBeenCalled();
    expect(received).toEqual([1]);
    p.server.send({ lane: 4, frameType: 1, streamId: 3, flags: 2, payload: Buffer.alloc(2048) });
    await p.drain();
    expect(received).toEqual([1, 1]);
    p.client.request(5, "navigation.read", 500, null, new AbortController().signal);
    await p.drain();
    expect(received).toEqual([1, 1, 1, 2]);
  } else {
    expect(p.close).toHaveBeenCalledWith(E.ERR_PROTOCOL_VIOLATION);
    expect(received).toEqual([]);
  }
  p.client.close();
  p.server.close();
});

it.each(["abort", "timeout"])("refuses stream reuse after %s with a reply in flight", async reason => {
  const replies: number[] = [];
  const p = pair(async frame => { if (frame.frameType === 2) replies.push(frame.streamId); });
  await p.drain();
  const caller = new AbortController();
  p.client.request(1, "navigation.read", 500, null, caller.signal);
  await p.drain();
  p.server.send({ lane: 2, streamId: 1, flags: 0, frameType: 2, payload: fields("late") });
  if (reason === "abort") caller.abort();
  else await vi.advanceTimersByTimeAsync(500);
  expect(() => p.client.request(1, "navigation.read", 500, null, new AbortController().signal)).toThrow();
  await p.drain();
  expect(replies).toEqual([]);
});

it("finishes each outstanding call exactly once on disconnect", async () => {
  const errors: number[][] = [];
  const p = pair(async frame => {
    if (frame.frameType === 3) errors.push([frame.streamId, unwrap(decodeWireError(frame.payload)).code]);
  });
  await p.drain();
  for (const id of [1, 3]) p.client.request(id, "navigation.read", 100, null, new AbortController().signal);
  p.client.close();
  p.client.close();
  await vi.advanceTimersByTimeAsync(200);
  expect(errors).toEqual([[1, E.ERR_PEER_DISCONNECTED], [3, E.ERR_PEER_DISCONNECTED]]);
});

it("serializes PTY handlers per stream without blocking other streams", async () => {
  const completed: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const p = pair(async frame => {
    if (frame.payload[0] === 1) await gate;
    completed.push(frame.payload[0]!);
  });
  await p.drain();
  for (const n of [1, 2, 3]) {
    p.client.send({ lane: 4, streamId: n === 3 ? 3 : 1, flags: 0, frameType: 1, payload: Buffer.of(n) });
    await p.drain();
  }
  expect(completed).toEqual([3]);
  release();
  await p.drain();
  expect(completed).toEqual([3, 1, 2]);
});

it("lets a crossed navigation reply unblock a read with the same RPC ID", async () => {
  let acknowledge!: () => void;
  const ack = new Promise<void>(resolve => { acknowledge = resolve; });
  const received: number[] = [];
  const p = pair(async ({ frameType, streamId }, _, session) => {
    if (frameType === 1) {
      if (session.peer === viewer.id) {
        // The owner's outbound envelope queue waits for its previous ACK
        // before it can stream the response to the viewer's read.
        await ack;
        await session.sendStream({ lane: 2, streamId, flags: 0, frameType: 5, payload: fields(0, Buffer.of(1)) });
      }
      session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(true) });
    } else if (session.peer === viewer.id && frameType === 2) {
      acknowledge();
    } else {
      received.push(frameType);
    }
  });
  await p.drain();
  // Each endpoint allocates its own first ID before either message arrives.
  p.server.request(1, "navigation.read", 1000, null, p.server.signal);
  p.client.request(1, "navigation.read", 1000, null, p.client.signal);
  await p.drain();
  expect(received).toEqual([5, 2]);
});

it("charges an unsent cancel to the caller until it leaves the mux", () => {
  const mux = new Mux();
  for (const bidirectional of [true, false]) {
    const pending = (bidirectional ? 2048 : 4096) - 1;
    expect(mux.canStartRpc(pending, bidirectional)).toBe(true);
    mux.push({ lane: 2, frameType: 4, streamId: 1, flags: 0, payload: fields(E.ERR_CANCELLED) }, 0);
    expect(mux.canStartRpc(pending, bidirectional)).toBe(false);
    expect(mux.take()?.frame.frameType).toBe(4);
    expect(mux.canStartRpc(pending, bidirectional)).toBe(true);
  }
});

it("reserves slots for crossed domain reads when the other direction submits 4096 requests", async () => {
  const received: number[] = [];
  const refused: number[] = [];
  const p = pair(async ({ frameType, streamId, payload }, _, session) => {
    if (frameType === 1) {
      session.send({
        lane: 2, streamId, frameType: 2, flags: 0,
        payload: session === p.server ? fields(new Map([[1, "active"]])) : fields(true),
      });
    } else if (session === p.client) {
      if (frameType === 2) received.push(streamId);
    } else if (frameType === 3) {
      refused.push(unwrap(decodeWireError(payload)).code);
    }
  }, 8191n, 3n, true);
  await p.drain();
  const port = p.server["port"];
  const write = port.write.bind(port);
  let release!: () => void;
  const stalled = vi.spyOn(port, "write").mockImplementationOnce((bytes, done) => {
    write(bytes, () => { release = done; });
  });
  try {
    const call = unwrap(encodeNativeRequest(p.client, "domain.read", {
      tag: "turn.active", selector: { backend: "codex", threadId: "t" },
    }));
    // One request is on the wire. The rest compete with replies on the same lane.
    const callers = Array.from({ length: 4096 }, () => new AbortController());
    callers.forEach((caller, i) => p.server.request(i + 1, "navigation.read", 1000, null, caller.signal));
    for (const id of [1, 2]) p.client.request(id, "domain.read", 1000, call.params, p.client.signal);
    await p.drain();
    expect(p.server.closeCode).toBeUndefined();
    expect(refused).toHaveLength(2048);
    expect(new Set(refused)).toEqual(new Set([E.ERR_OVERLOADED_BUSY]));
    // The first request has already received its response.
    expect(refused.length + p.server["pendingRpc"].size + 1).toBe(4096);
    for (const caller of callers.slice(1)) caller.abort();
    release();
    await p.drain();
    expect(received).toEqual([1, 2]);
    expect(p.server.idle && p.client.idle).toBe(true);
  } finally {
    stalled.mockRestore();
    p.client.close();
    p.server.close();
  }
});

it.each([2, 3])("replaces blocked items and terminal type %i while preserving a crossed request", async terminal => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const replies: number[] = [];
  const errors: E[] = [];
  const crossed = vi.fn();
  const interrupted = vi.fn();
  // Disable ZSTD so the synthetic zero-filled stream items deterministically fill the 512 KiB wire credit window.
  const p = pair(async ({ frameType, streamId, payload }, signal, session) => {
    if (frameType !== 1) {
      if (session.peer === viewer.id) return crossed(frameType);
      replies.push(frameType);
      if (frameType === 5) await gate;
      if (frameType === 3) errors.push(unwrap(decodeWireError(payload)).code);
      return;
    }
    const frame = { lane: 2 as const, streamId, flags: 0 };
    if (session.peer === host.id) {
      session.send({ ...frame, frameType: 2, payload: fields(true) });
      return;
    }
    // Each item fills half the window including the header and CBOR envelope.
    const data = Buffer.alloc(262144 - PWF3_HEADER_BYTES - 9);
    const item = (seq: number) => ({ ...frame, frameType: 5, payload: fields(seq, data) });
    await session.sendStream(item(0));
    await session.sendStream(item(1));
    // With no credit left, interleave a reverse call on the same ID.
    const blocked = session.sendStream(item(2));
    session.request(streamId, "navigation.read", 1000, null, session.signal);
    session.send({ ...frame, frameType: terminal, payload: terminal === 2
      ? fields(true) : encodeWireError({ code: E.ERR_INTERNAL, retryable: true }) });
    await blocked.catch(() => interrupted(signal.aborted));
  }, 8191n, 2n);
  await p.drain();
  p.client.request(1, "navigation.read", 1000, null, p.client.signal);
  await p.drain();
  expect(replies).toEqual([5]);
  expect(crossed).not.toHaveBeenCalled();
  p.server.abortReply(1, E.ERR_SCOPE_DENIED);
  p.server.abortReply(1, E.ERR_CANCELLED);
  await p.drain();
  expect(interrupted).toHaveBeenCalledWith(true);
  release();
  await p.drain();
  expect(crossed).toHaveBeenCalledWith(2);
  expect(replies).toEqual([5, 5, 3]);
  expect(errors).toEqual([E.ERR_SCOPE_DENIED]);
  expect(p.close).not.toHaveBeenCalled();
});

it("retires every reply on a shared route before flushing the first denial", async () => {
  const route = new AbortController();
  const received: [number, number][] = [];
  let start!: () => void;
  const gate = new Promise<void>(resolve => { start = resolve; });
  const p = pair(async ({ frameType, streamId }, _, session) => {
    if (frameType !== 1) {
      received.push([streamId, frameType]);
      return;
    }
    await gate;
    const frame = { lane: 2 as const, streamId, flags: 0 };
    if (streamId === 1) {
      session.send({ ...frame, frameType: 2, payload: fields(true) });
      return;
    }
    route.signal.addEventListener("abort", () => session.abortReply(streamId, E.ERR_SCOPE_DENIED));
    await session.sendStream({ ...frame, frameType: 5, payload: fields(0, true) });
  });
  await p.drain();
  for (const id of [1, 2, 3]) p.client.request(id, "navigation.read", 1000, null, p.client.signal);
  await p.drain();
  // The unrelated reply releases the writer with both route hits ready to send.
  p.server.observeFrames({
    selected() {}, received() {},
    sent(lane, type) { if (lane === 2 && type === 2) route.abort(); },
  });
  start();
  await p.drain();
  expect(received).toEqual([[1, 2], [2, 3], [3, 3]]);
  expect(p.close).not.toHaveBeenCalled();
});

it("delivers a terminal RPC reply only after earlier stream items settle", async () => {
  const completed: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const p = pair(async frame => {
    if (frame.frameType === 5) await gate;
    completed.push(frame.frameType);
  });
  await p.drain();
  p.client.request(1, "navigation.read", 500, null, new AbortController().signal);
  await p.drain();
  for (const frameType of [5, 2]) {
    p.server.send({ lane: 2, streamId: 1, flags: 0, frameType, payload: fields(true) });
    await p.drain();
  }
  expect(completed).toEqual([1]);
  release();
  await p.drain();
  expect(completed).toEqual([1, 5, 2]);
});

it("serial producers advance only on credit and stop on disconnect", async () => {
  const p = pair();
  await p.drain();
  try {
    for (let i = 0; i < 3; i++) await p.client.sendStream(bulk(1));
    const sent = vi.fn();
    const pending = p.client.sendStream(bulk(1)).then(sent);
    await Promise.resolve();
    expect(sent).not.toHaveBeenCalled();
    await p.drain();
    await pending;
    for (let i = 0; i < 3; i++) await p.client.sendStream(bulk(1));
    const blocked = p.client.sendStream(bulk(1));
    p.client.close();
    await expect(blocked).rejects.toBeDefined();
  } finally {
    p.client.close();
    p.server.close();
  }
});

it("allocates increasing RPC IDs even across explicit callers", async () => {
  const p = pair();
  await p.drain();
  try {
    expect(p.client.allocateRpcId()).toBe(1);
    p.client.request(8, "navigation.read", 1000, new Map(), new AbortController().signal);
    expect(p.client.allocateRpcId()).toBe(9);
  } finally {
    p.client.close();
    p.server.close();
  }
});

it.each(["cancellation", "renewal"])("flushes a crossed reply when %s removes a credit-blocked request", async mode => {
  const received: number[] = [];
  // Disable ZSTD so the two 262 KB zero-filled items fill the 512 KiB wire window.
  const p = pair(async ({ frameType }, _, session) => {
    if (session.peer === viewer.id) received.push(frameType);
  }, 8191n, 2n);
  await p.drain();
  p.server.request(1, "navigation.read", 1000, null, p.server.signal);
  await p.drain();
  // Hold delivery to the server. Two stream items leave room for the
  // terminal reply, but not a new request in the opposite direction.
  const frame = { lane: 2 as const, streamId: 1, flags: 0 };
  for (let i = 0; i < 2; i++) {
    await p.client.sendStream({ ...frame, frameType: 5, payload: fields(i, Buffer.alloc(262000)) });
  }
  const caller = new AbortController();
  await Promise.resolve();
  p.client.request(1, "thread.interrupt", 1000, Buffer.alloc(512), caller.signal);
  p.client.send({ ...frame, frameType: 2, payload: fields(true) });
  const before = p.queue.length;
  if (mode === "renewal") {
    p.pin.scopes = 1n;
    p.server.refresh();
    // Deliver just the reverse-direction renewal, keeping window updates on hold.
    p.queue.pop()!();
    expect(p.client.scopes).toBe(1n);
  } else {
    caller.abort();
  }
  await Promise.resolve();
  // No WINDOW_UPDATE or heartbeat should be needed to start this write.
  expect(p.queue.length).toBe(before + 1);
  await p.drain();
  expect(received).toEqual([5, 5, 2]);
});

it.each([1, 2, 4])("assembles %i full records plus a tail without recopying prefixes", async count => {
  const payload = Buffer.alloc(count * 65535, 42);
  const received: Uint8Array[] = [];
  // Disable ZSTD so the repeated-byte payload spans the intended record count on the wire.
  const p = pair(async frame => { received.push(frame.payload); }, 8191n, 2n);
  await p.drain();
  p.client.send({ ...bulk(1), payload });
  const concat = vi.spyOn(Buffer, "concat");
  try {
    await p.drain();
    const assembled = concat.mock.results.reduce((sum, result) =>
      sum + (result.value.length > 65535 ? result.value.length : 0), 0);
    expect(assembled).toBeLessThanOrEqual(payload.length + 16);
  } finally {
    concat.mockRestore();
    p.client.close();
    p.server.close();
  }
  expect(received).toHaveLength(1);
  expect(payload.equals(received[0])).toBe(true);
});

it.each(["resolve", "reject"] as const)("ignores a stopped dial settling after restart (%s)", async outcome => {
  const retry = new RetrySupervisor(() => 0);
  let settle!: () => void;
  const previous = vi.fn(() => new Promise<void>((resolve, reject) => {
    settle = outcome === "resolve" ? resolve : reject;
  }));
  const current = vi.fn(async () => {});
  retry.start("peer", previous);
  retry.stop("peer");
  retry.start("peer", current);
  settle();
  await vi.advanceTimersByTimeAsync(250);
  expect(previous).toHaveBeenCalledTimes(1);
  expect(current).toHaveBeenCalledTimes(2);
  retry.stop("peer");
  expect(vi.getTimerCount()).toBe(0);
});

async function cancelBurst(cancelled: boolean[]) {
  const received: number[] = [];
  const p = pair(async frame => {
    if (frame.lane === 2) received.push(frame.streamId);
  });
  await p.drain();
  p.client.send({ ...bulk(7), payload: Buffer.alloc(16) });
  const callers = cancelled.map((_, i) => {
    const caller = new AbortController();
    p.client.request(i + 1, "navigation.read", 500, null, caller.signal);
    return caller;
  });
  const take = vi.spyOn(Mux.prototype, "take");
  try {
    callers.forEach((caller, i) => { if (cancelled[i]) caller.abort(); });
    // Allow the writer to finish without delivering any traffic to the peer.
    await vi.advanceTimersByTimeAsync(0);
    const expected = callers.map((_, i) => i + 1).filter(id => !cancelled[id - 1]);
    expect(take.mock.calls.length).toBeLessThanOrEqual(expected.length + 1);
    await p.drain();
    expect(received).toEqual(expected);
  } finally {
    take.mockRestore();
    p.client.close();
    p.server.close();
  }
}

it.each([1, 8, 16, 32])("coalesces %i queued cancellations into one mux check", count =>
  cancelBurst(Array.from({ length: count }, () => true)));

it("drains only surviving queued requests in order", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }), cancelBurst), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});

it("observing RPC methods adds no request decodes or payloads", async () => {
  const p = pair();
  await p.drain();
  const decode = vi.spyOn(cbor, "decodeCbor");
  const received = vi.fn();
  try {
    const count = async (id: number) => {
      decode.mockClear();
      p.client.request(id, "navigation.read", 500, "private-request", p.client.signal);
      await p.drain();
      return decode.mock.calls.filter(([bytes]) => Buffer.from(bytes).includes("private-request")).length;
    };
    const without = await count(1);
    p.server.observeFrames({ selected() {}, sent() {}, received });
    const before = p.recordBytes();
    expect(await count(2)).toBe(without);
    expect(without).toBe(1);
    expect(received.mock.calls[0]?.[2]).toBeGreaterThan(PWF3_HEADER_BYTES);
    expect(received.mock.calls[0]?.[2]).toBeLessThan(p.recordBytes() - before);
    expect(received.mock.calls[0]?.[4]).toMatchObject({ method: "navigation.read" });
    expect(JSON.stringify(received.mock.calls)).not.toContain("private-request");
  } finally {
    decode.mockRestore();
    p.client.close();
    p.server.close();
  }
});

it("keeps serving requests if the optional frame observer becomes unavailable", async () => {
  const delivered: number[] = [];
  const p = pair(async frame => { delivered.push(frame.streamId); });
  await p.drain();
  const fail = vi.fn(() => { throw new Error("fixture diagnostics unavailable"); });
  p.server.observeFrames({ selected() {}, sent() {}, received: fail });
  for (const id of [1, 2]) {
    p.client.request(id, "navigation.read", 500, null, p.client.signal);
    await p.drain();
  }
  expect(delivered).toEqual([1, 2]);
  expect(fail).toHaveBeenCalledOnce();
  expect(p.close).not.toHaveBeenCalled();
  p.client.close();
  p.server.close();
});

it.each([9, 17, 33])("retains the minimum ACK credit charge when rebuilding %i ready streams", count => {
  const mux = new Mux();
  mux.credit.enableBulkWindow();
  // Leave enough for the encoded ACK, but one byte short of its credit cost.
  mux.credit.change(5, 100, mux.credit.bulkAvailable! - 4095);
  for (let streamId = 1; streamId <= count; streamId++) {
    mux.push({ lane: 5, frameType: 3, streamId, flags: 0, payload: Buffer.alloc(8) }, 0);
  }
  expect(mux.take()).toBeUndefined();
  mux.credit.change(5, 100, -1);
  expect(mux.take()?.frame.streamId).toBe(1);
});

it("keeps lanes 1–4 writable with a full negotiated Lane 5 window and a blocked bulk carrier", () => {
  const mux = new Mux();
  mux.credit.enableBulkWindow();
  for (let i = 0; i < 32; i++) mux.credit.change(5, 1, 256 * 1024);
  expect(() => mux.credit.change(5, 2, 1)).toThrow();
  expect(mux.credit.available).toBe(4 * 1024 * 1024);
  mux.push(bulk(1), 0);
  mux.push({ lane: 1, frameType: 3, streamId: 0, flags: 0, payload: fields(1) }, 0);
  mux.push({ lane: 2, frameType: 4, streamId: 1, flags: 0, payload: fields(1) }, 0);
  mux.push({ lane: 3, frameType: 1, streamId: 0, flags: 0, payload: fields(1) }, 0);
  mux.push({ lane: 4, frameType: 1, streamId: 3, flags: 0, payload: Buffer.alloc(12) }, 0);
  expect(Array.from({ length: 4 }, () => mux.take(lane => lane !== 5)?.frame.lane).sort()).toEqual([1, 2, 3, 4]);
  expect(mux.take()).toBeUndefined();
  mux.credit.change(5, 1, -262144);
  expect(mux.take()?.frame.lane).toBe(5);
});
