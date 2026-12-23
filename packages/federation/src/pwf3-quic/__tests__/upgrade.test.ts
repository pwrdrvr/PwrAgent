import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Pwf3CoreFeature, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { afterEach, expect, it, vi } from "vitest";
import type { Pin } from "../../pwf3-crypto/index";
import type { Pwf3Frame } from "../../pwf3/codec";
import { dial } from "../../pwf3-transport/client-dialer";
import { createRoutes, type GatewayOptions } from "../../pwf3-transport/gateway";
import { fields, type Session } from "../../pwf3-transport/session";
import { dialUpgrade, supportsUpgrade, type QuicOptions } from "../upgrade";

const fixture = fileURLToPath(new URL("fixture-link.mjs", import.meta.url));
const real = process.env.PWR_LINK_BIN;
const link = (fault?: string): QuicOptions => real && !fault ? { command: [real], loopback: true, idleMs: 3000 }
  : { command: [process.execPath, fixture, ...(fault ? [fault] : [])], idleMs: 3000 };

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

const cleanup: (() => void)[] = [];
afterEach(() => { for (const stop of cleanup.splice(0)) stop(); });
const requestBody = new Map<number, DetCbor>([[1, 0], [2, new Uint8Array(1)], [3, true]]);

/** A gateway application: one session per peer, and a count of each call it ran. */
async function pair(gatewayQuic: QuicOptions | undefined, viewerQuic: QuicOptions | undefined, change: Partial<GatewayOptions> = {}) {
  const host = identity("host");
  const viewer = identity("viewer");
  let pins: Pin[] = [viewer];
  const refreshers = new Set<() => void>();
  const calls: { session: Session; id: number; reply: () => void }[] = [];
  const replies: number[] = [];
  const active: Session[] = [];
  const outcomes: (Session | Error)[] = [];
  let hold = false;
  const base = {
    features: 256n, scopes: 8191n, receiveScopes: 8191n, now: () => performance.now(),
    profiles: new Map([[1, 2], [2, 1], [10, 1], [11, 1]]),
  };
  const routes = createRoutes({
    ...base, identity: host, pins: () => pins, quic: gatewayQuic,
    observeQuic: outcome => outcomes.push(outcome),
    subscribePins(refresh) {
      refreshers.add(refresh);
      return () => refreshers.delete(refresh);
    },
    pairing: undefined as never,
    ready(session) {
      const old = active.at(-1);
      active.push(session);
      old?.close();
    },
    handle: async (frame, _signal, session) => {
      if (frame.lane !== 2 || frame.frameType !== 1) return;
      const reply = () => session.send({ lane: 2, frameType: 2, streamId: frame.streamId, flags: 0, payload: fields(1) });
      const wait = new Promise<void>(resolve => {
        calls.push({ session, id: frame.streamId, reply: () => { reply(); resolve(); } });
      });
      if (!hold) calls.at(-1)!.reply();
      await wait;
    },
    ...change,
  });
  const server: Server = createServer();
  server.on("upgrade", (request, socket, head) => routes.upgrade(request, socket, head));
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  const stop = new AbortController();
  cleanup.push(() => { stop.abort(); routes.stop(); server.close(); });
  const options = {
    ...base, identity: viewer, pins: () => [host], quic: viewerQuic,
    handle: async (frame: Pwf3Frame) => { if (frame.lane === 2) replies.push(frame.streamId); },
  };
  const first = (await dial({ ...options, pin: host, securePairing: false, subscribePins: () => () => {},
    endpoint: "ws://127.0.0.1:" + (server.address() as AddressInfo).port }, stop.signal))!;
  cleanup.push(() => first.session.close());
  const call = (session: Session) => {
    const id = session.allocateRpcId();
    session.request(id, "navigation.read", 60000, requestBody, session.signal);
    return id;
  };
  return {
    first: first.session, calls, replies, active, outcomes, call, routes,
    setPins(next: Pin[]) { pins = next; for (const refresh of refreshers) refresh(); },
    holdReplies(value: boolean) { hold = value; },
    upgrade: (quic = viewerQuic!, ready?: (session: Session) => void) =>
      dialUpgrade(first.session, host, { ...options, ready }, quic, stop.signal),
  };
}

it("moves an authenticated session to QUIC and replaces the first one", async () => {
  const test = await pair(link(), link());
  const { session, release, link: path } = await test.upgrade();
  release();
  await vi.waitFor(() => expect(test.first.closeCode).toBeDefined());
  expect(test.active).toHaveLength(2);
  expect(session.peer).toBe("host");
  const id = test.call(session);
  await vi.waitFor(() => expect(test.replies).toEqual([id]));
  expect(test.calls.map(({ session: owner }) => owner)).toEqual([test.active[1]]);
  // A revocation reaches the new carrier through the gateway's own pins.
  test.setPins([]);
  await vi.waitFor(() => expect(session.closeCode).toBeDefined());
  await path.closed;
});

it("honors a revocation between the gateway's answer and its first use of the session", async () => {
  const test = await pair(link(), link());
  // The dialer is ready here. The gateway still waits for the dialer's role.
  let next: Session | undefined;
  await test.upgrade(link(), session => {
    next = session;
    test.setPins([]);
  }).catch(() => {});
  await vi.waitFor(() => expect([test.first.signal.aborted, next!.signal.aborted]).toEqual([true, true]));
  expect(test.active.every(active => active.signal.aborted)).toBe(true);
});

it("never moves a post-quantum session to a link with a classical key exchange", () => {
  const upgradable = Pwf3CoreFeature.CORE_NATIVE | Pwf3CoreFeature.CORE_CARRIER_UPGRADE;
  expect(supportsUpgrade({ features: upgradable })).toBe(true);
  expect(supportsUpgrade({ features: upgradable | Pwf3CoreFeature.CORE_PQ_MLKEM768 })).toBe(false);
});

it("waits for a call in flight, then switches without sending it again", async () => {
  const test = await pair(link(), link());
  test.holdReplies(true);
  const id = test.call(test.first);
  await vi.waitFor(() => expect(test.calls).toHaveLength(1));
  let switched = false;
  const upgrade = test.upgrade().then(result => { switched = true; return result; });
  await new Promise(resolve => { setTimeout(resolve, 600); });
  expect(switched).toBe(false);
  expect(test.active).toHaveLength(1);
  test.calls[0]!.reply();
  const { session, release } = await upgrade;
  release();
  expect(test.replies).toEqual([id]);
  expect(test.calls).toHaveLength(1);
  session.close();
});

it("keeps the first session when it never becomes idle", async () => {
  const test = await pair({ ...link(), idleMs: 300 }, { ...link(), idleMs: 300 });
  test.holdReplies(true);
  test.call(test.first);
  await expect(test.upgrade()).rejects.toThrow("stayed busy");
  expect(test.first.closeCode).toBeUndefined();
  test.calls[0]!.reply();
  await vi.waitFor(() => expect(test.replies).toHaveLength(1));
  expect(test.active).toHaveLength(1);
});

it.each([["no-path"], ["crash"], ["garbage"]])("keeps the first session when the link fails with %s, and can try again", async fault => {
  const test = await pair(link(), link());
  await expect(test.upgrade(link(fault))).rejects.toThrow();
  const id = test.call(test.first);
  await vi.waitFor(() => expect(test.replies).toEqual([id]));
  // A process that never started has nothing for the gateway to free.
  if (fault === "no-path") await vi.waitFor(() => expect(test.outcomes).toHaveLength(1));
  await vi.waitFor(async () => {
    const { session, release } = await test.upgrade();
    release();
    session.close();
  }, { timeout: 4000, interval: 100 });
});

it.each([
  ["the gateway", undefined, link()], ["the viewer", link(), undefined],
])("does not select the feature when %s has not opted in", async (_, gateway, viewer) => {
  const test = await pair(gateway, viewer);
  expect(test.first.features & Pwf3CoreFeature.CORE_CARRIER_UPGRADE).toBe(0n);
  await expect(test.upgrade(link())).rejects.toThrow("does not support");
  const id = test.call(test.first);
  await vi.waitFor(() => expect(test.replies).toEqual([id]));
});

it("stops an attempt and its processes when the gateway stops", async () => {
  const test = await pair(link(), link());
  test.holdReplies(true);
  test.call(test.first);
  const attempt = test.upgrade();
  void attempt.catch(() => {});
  await new Promise(resolve => { setTimeout(resolve, 200); });
  test.routes.stop();
  await expect(attempt).rejects.toThrow();
  await vi.waitFor(() => expect(test.first.closeCode).toBeDefined());
}, 10000);
