import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { Mux, Credit } from "../mux";
import { fields, Session, type Options } from "../session";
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

function pair(handle: Options["handle"] = async () => {}, scopes = 8191n) {
  const pin = { ...viewer, scopes, revoked: false };
  const close = vi.fn();
  const pause = vi.fn();
  const resume = vi.fn();
  let time = 0;
  const queue: (() => void)[] = [];
  function port(target: () => Session) {
    return { pause, resume, close, write(bytes: Buffer, done: () => void) {
      queue.push(() => target().receive(bytes));
      void Promise.resolve().then(done);
    } };
  }
  const shared = { features: 3n, scopes: 8191n, profiles: new Map([[1, 2]]), now: () => time, handle };
  const server: Session = new Session(port(() => client), { ...shared, identity: host, pins: () => [pin] });
  const client: Session = new Session(port(() => server), {
    ...shared, features: 5n, profiles: new Map([[1, 1]]), identity: viewer, pins: () => [host],
  }, host);
  async function drain() {
    for (let i = 0; i < 100; i++) {
      while (queue.length) queue.shift()!();
      await Promise.resolve();
    }
  }
  return { server, client, queue, drain, close, pin, pause, resume, advance: (ms: number) => { time += ms; } };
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
  expect(p.client.scopes).toBe(1n);
  expect(p.server.features).toBe(1n);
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
  const p = pair();
  await p.drain();
  p.client.send(bulk(1));
  await Promise.resolve();
  if (fault === "drop") p.queue.shift();
  else p.queue.reverse();
  await p.drain();
  expect(p.close).toHaveBeenCalledWith(E.ERR_PROTOCOL_VIOLATION);
});

it("suspends reads under stalled handlers and resumes after release", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const p = pair(() => gate);
  await p.drain();
  for (let i = 1; i <= 16; i++) p.client.send(bulk(i));
  await p.drain();
  expect(p.pause).toHaveBeenCalledOnce();
  expect(p.resume).not.toHaveBeenCalled();
  release();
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
  p.client.request(1, "collection.read", 1000, null, caller.signal);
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
  p.client.request(1, "collection.read", 500, null, caller.signal);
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
