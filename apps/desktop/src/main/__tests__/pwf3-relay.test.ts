import { expect, it, vi } from "vitest";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { type Session } from "@pwragent/federation/pwf3-transport/session";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { decodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { StreamRelay, validPath } from "../federation/pwf3-stream-relay";

it("admits exactly a simple path of at most eight links ending at the authenticated neighbor", () => {
  for (let length = 1; length <= 9; length++) {
    const path = Array.from({ length }, (_, i) => String(i));
    const from = path[length - 1];
    expect(validPath(path, "local", from, "target")).toBe(length <= 8);
    expect(validPath(path, "local", "other", "target")).toBe(false);
    for (const visited of path) {
      expect(validPath(path, visited, from, "target")).toBe(false);
      expect(validPath(path, "local", from, visited)).toBe(false);
      expect(validPath([visited, ...path], "local", from, "target")).toBe(false);
    }
  }
});

function relayCleanup() {
  return {
    discardQueuedRealtime: vi.fn<Session["discardQueuedRealtime"]>(),
    retireRelayStream: vi.fn<Session["retireRelayStream"]>(),
  };
}

function fixture(routed = true, revoked: (peer: string) => boolean = () => false) {
  const signal = new AbortController();
  const send = vi.fn<(frame: Pwf3Frame) => void>();
  const cleanup = relayCleanup();
  const session = { peer: "C", features: 384n, profiles: new Map([[10, 1], [11, 1]]), scopes: 64n, signal: signal.signal,
    streamSignal: () => signal.signal, send, ...cleanup } as unknown as Session;
  let authorized = true;
  const clear = vi.fn();
  const relay = new StreamRelay({
    routing: { local: "D", next: () => routed ? "C" : undefined, revoked,
      source: () => !routed ? undefined : authorized ? ["remote_pty"] : [] },
    direct: () => session, full: () => true, upstream: () => true, clear,
  });
  const id = 0x40000002;
  const open = (target: string, rpc = signal.signal, stream = id) => relay.handle(session, {
    lane: 2, flags: 0, streamId: 1, frameType: 1, payload: encodeCbor(tuple("relay.pty", 5000, tuple(stream), undefined, tuple(target, ["B", "A", "C"], 64))),
  }, rpc);
  const data = (frameType: number) => relay.forward(session, {
    lane: 4, flags: 0, streamId: id, frameType, payload: Buffer.alloc(0),
  });
  const refresh = () => StreamRelay.refresh(session);
  const announce = () => { routed = true; refresh(); };
  return { id, open, send, data, clear, cleanup, refresh, announce, revoke: () => { authorized = false; }, disconnect: () => signal.abort() };
}

// After A–C reconnects, B can learn of D before D learns of B. The
// original request must suffice in either order, without granting early.
it.each(["directory first", "request first"])("binds once after both sides have a route (%s)", async order => {
  const { open, send, data, announce, disconnect } = fixture(false);
  if (order === "directory first") announce();
  const pending = open("D");
  if (order === "request first") {
    expect(await data(1)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    announce();
  }
  await pending;
  expect(send.mock.calls.map(([frame]) => frame.frameType)).toEqual([2]);
  expect(await data(1)).toBe("B");
  disconnect();
});

it.each(["revoke", "disconnect", "reset", "cancel", "reset during refresh"])("does not admit a waiting PTY after %s", async reason => {
  const { open, send, data, announce, revoke, disconnect, cleanup, id } = fixture(false);
  const rpc = new AbortController();
  const pending = open("D", rpc.signal);
  if (reason === "revoke") revoke();
  if (reason === "disconnect") disconnect();
  if (reason === "reset") await data(6);
  if (reason === "cancel") rpc.abort();
  announce();
  if (reason === "reset during refresh") await data(6);
  await pending;
  expect(cleanup.retireRelayStream).toHaveBeenCalledExactlyOnceWith(id);
  expect(send.mock.calls.some(([frame]) => frame.frameType === 2)).toBe(false);
  expect(await data(1)).toBeUndefined();
  disconnect();
});

it.each(["B", "D"])("does not carry a waiting request across revocation and restoration of %s", async peer => {
  const revoked = new Set<string>();
  const { open, refresh, announce, send, data, disconnect } = fixture(false, id => revoked.has(id));
  const pending = open("D");
  revoked.add(peer);
  refresh();
  // The next directory update can run before the setup continuation.
  revoked.delete(peer);
  announce();
  await pending;
  expect(decodeWireError(send.mock.calls[0][0].payload)).toMatchObject({
    ok: true, value: { code: WireErrorCode.ERR_PEER_REVOKED },
  });
  expect(await data(1)).toBeUndefined();
  disconnect();
});

it("checks each endpoint once per refresh across waiting PTYs", async () => {
  const revoked = vi.fn((_peer: string) => false);
  const { open, refresh, disconnect, id } = fixture(false, revoked);
  const pending = Array.from({ length: 8 }, (_, i) => open("D", undefined, id + 2 * i));
  revoked.mockClear();
  refresh();
  refresh();
  disconnect();
  await Promise.all(pending);
  expect(revoked.mock.calls.map(([peer]) => peer).sort()).toEqual(["B", "B", "D", "D"]);
});

it("counts waiting PTYs against the session's relay limit and releases them on cancellation", async () => {
  const { open, send, announce, disconnect, id } = fixture(false);
  const rpc = new AbortController();
  const pending = Array.from({ length: 64 }, (_, i) => open("D", rpc.signal, id + 2 * i));
  await open("D", rpc.signal, id + 128);
  expect(send).toHaveBeenCalledTimes(1);
  expect(decodeWireError(send.mock.calls[0][0].payload)).toMatchObject({
    ok: true, value: { code: WireErrorCode.ERR_OVERLOADED_BUSY },
  });
  rpc.abort();
  await Promise.all(pending);
  announce();
  await open("D", undefined, id + 130);
  expect(send.mock.calls.at(-1)?.[0].frameType).toBe(2);
  disconnect();
});

it.each(["reset", "disconnect", "revoke"])("retires the binding once after %s and drops late bytes", async reason => {
  const fixtureState = fixture();
  await fixtureState.open("D");
  expect(await fixtureState.data(1)).toBe("B");
  if (reason === "reset") await fixtureState.data(6);
  if (reason === "disconnect") fixtureState.disconnect();
  if (reason === "revoke") fixtureState.revoke();
  expect(await fixtureState.data(1)).toBeUndefined();
  fixtureState.disconnect();
  expect(fixtureState.clear).toHaveBeenCalledTimes(1);
  expect(fixtureState.cleanup.discardQueuedRealtime).toHaveBeenCalledExactlyOnceWith(fixtureState.id);
  expect(fixtureState.cleanup.retireRelayStream).toHaveBeenCalledExactlyOnceWith(fixtureState.id);
});

it.each(["split horizon", "missing source capability"])("denies %s before stream admission", async reason => {
  const { open, revoke, send, data } = fixture();
  if (reason !== "split horizon") revoke();
  await open(reason === "split horizon" ? "E" : "D");
  expect(decodeWireError(send.mock.calls[0][0].payload)).toMatchObject({
    ok: true, value: { code: WireErrorCode.ERR_SCOPE_DENIED },
  });
  expect(await data(1)).toBeUndefined();
});

it("retires a waiting gateway reservation once when the downstream grant is gone", async () => {
  const { signal } = new AbortController();
  const incoming = relayCleanup();
  const outgoing = relayCleanup();
  const send = vi.fn<(frame: Pwf3Frame) => void>();
  const from = { peer: "A", signal, features: 384n, profiles: new Map([[10, 1]]),
    streamSignal: () => signal, send, ...incoming } as unknown as Session;
  const next = { peer: "D", signal, features: 384n, profiles: new Map([[10, 1]]),
    streamSignal: () => AbortSignal.abort(), allocateRpcId: () => 1, ...outgoing } as unknown as Session;
  const routes = new Map([["D", "D"]]);
  const relay = new StreamRelay({
    routing: { local: "C", next: peer => routes.get(peer), revoked: () => false, source: () => ["remote_pty"] },
    direct: peer => peer === "A" ? from : next, full: () => true, upstream: () => true, clear: vi.fn(),
  });
  const pending = relay.handle(from, { lane: 2, flags: 0, frameType: 1, streamId: 2,
    payload: encodeCbor(tuple("relay.pty", 5000, tuple(0x40000002), undefined, tuple("D", ["B", "A"], 64))) }, signal);
  routes.set("B", "A");
  StreamRelay.refresh(from);
  await pending;
  expect(decodeWireError(send.mock.calls[0][0].payload)).toMatchObject({
    ok: true, value: { code: WireErrorCode.ERR_SCOPE_DENIED },
  });
  expect(incoming.retireRelayStream).toHaveBeenCalledExactlyOnceWith(0x40000002);
  expect(outgoing.retireRelayStream).toHaveBeenCalledTimes(1);
});

it.each([25, 100])("charges %i ms of gateway work and settles setup on downstream loss", async elapsed => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const inbound = new AbortController();
  const downstream = new AbortController();
  const send = vi.fn<(frame: Pwf3Frame) => void>();
  const request = vi.fn();
  const leg = (peer: string, signal: AbortSignal) => ({
    peer, signal, features: 384n, profiles: new Map([[10, 1], [11, 1]]), scopes: 64n, streamSignal: () => signal,
    send, request, allocateRpcId: () => 1, ...relayCleanup(),
  }) as unknown as Session;
  const from = leg("A", inbound.signal);
  const next = leg("D", downstream.signal);
  const relay = new StreamRelay({
    routing: { local: "C", next: () => "D", revoked: () => false,
      source: () => { clock.mockReturnValue(elapsed); return ["remote_pty"]; } },
    direct: peer => peer === "A" ? from : next, full: () => true, upstream: () => true, clear: vi.fn(),
  });
  try {
    const pending = relay.handle(from, { lane: 2, flags: 0, frameType: 1, streamId: 2,
      payload: encodeCbor(tuple("relay.pty", 100, tuple(0x40000002), undefined, tuple("D", ["B", "A"], 64))) }, inbound.signal);
    downstream.abort();
    await Promise.resolve();
    const reply = send.mock.calls.find(([frame]) => frame.lane === 2)?.[0];
    expect.soft(request.mock.calls.map(args => args[2])).toEqual(elapsed === 100 ? [] : [75]);
    expect(reply && decodeWireError(reply.payload)).toMatchObject({
      ok: true, value: { code: elapsed === 100 ? WireErrorCode.ERR_DEADLINE_EXCEEDED : WireErrorCode.ERR_PEER_DISCONNECTED },
    });
    await pending;
  } finally {
    inbound.abort();
    clock.mockRestore();
  }
});
