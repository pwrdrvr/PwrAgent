import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { Pin } from "../../pwf3-crypto/index";
import type { Pwf3Frame } from "../../pwf3/codec";
import type { QuicOptions } from "../../pwf3-quic/upgrade";
import { fields, type Session } from "../session";
import { openRelay, type RelayError, type RelayJoin } from "../shared-relay";

const fixture = fileURLToPath(new URL("../../pwf3-quic/__tests__/fixture-link.mjs", import.meta.url));
const real = process.env.PWR_LINK_BIN;
const quic: QuicOptions = real ? { command: [real], loopback: true, idleMs: 3000 }
  : { command: [process.execPath, fixture], idleMs: 3000 };

const cleanup: (() => void)[] = [];
afterEach(() => { for (const stop of cleanup.splice(0).reverse()) stop(); });

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

/** The Connect session room: contract version 1, one session, no accounts. */
async function service(rate = 4_000_000) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0,
    handleProtocols: offered => offered.has("pwrconnect.session.v1") ? "pwrconnect.session.v1" : false });
  await new Promise(resolve => { server.once("listening", resolve); });
  const sides = new Map<string, WebSocket>();
  const seen: Buffer[] = [];
  const dropped: Buffer[] = [];
  let ended: string | undefined;
  let silent = false;
  const capacity = Math.max(rate * 2, 2 * 131072);
  let bucket = { tokens: capacity, at: performance.now() };
  const tell = (socket: WebSocket | undefined, message: object) => socket?.send(JSON.stringify(message));
  function end(reason: string) {
    ended = reason;
    for (const socket of sides.values()) {
      tell(socket, { type: "ended", reason });
      socket.close(reason === "revoked" ? 4401 : reason === "limit" ? 4429 : 1000);
    }
  }
  server.on("connection", (socket, request) => {
    const side = /pwrconnect-ticket\.(viewer|host)/.exec(request.headers["sec-websocket-protocol"]!)![1]!;
    const other = () => sides.get(side === "viewer" ? "host" : "viewer");
    sides.set(side, socket);
    tell(socket, { type: "peer", present: !!other() });
    tell(other(), { type: "peer", present: true });
    socket.on("message", (data: Buffer, binary) => {
      if (ended || silent) return;
      if (!binary) return void (data.toString() === "ping" && socket.send("pong"));
      const now = performance.now();
      const tokens = Math.min(capacity, bucket.tokens + (now - bucket.at) / 1000 * rate);
      if (!data.length || data.length > 131072) return socket.close(4400);
      if (tokens < data.length) return end("limit");
      bucket = { tokens: tokens - data.length, at: now };
      (other() ? seen : dropped).push(data);
      other()?.send(data);
    });
    socket.on("close", () => {
      if (sides.get(side) !== socket) return;
      sides.delete(side);
      if (!ended) tell(other(), { type: "peer", present: false });
    });
  });
  cleanup.push(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  const join = (side: string): RelayJoin => ({
    url: "ws://127.0.0.1:" + (server.address() as AddressInfo).port, ticket: side, iceServers: [],
    relay: { maxFrameBytes: 131072, bytesPerSecond: rate },
  });
  return { join, end, seen, dropped, sides, get ended() { return ended; },
    /** Keep TCP open but stop answering, as when the network is gone. */
    vanish() { silent = true; } };
}

async function pair(room: Awaited<ReturnType<typeof service>>, native?: QuicOptions, trusted?: Pin,
  viewerReady?: (session: Session) => void,
  hosted: { work?: Promise<void>; keepFirst?: () => void; ready?: (session: Session) => void; heard?: (frame: Pwf3Frame) => void } = {}) {
  const host = identity("host");
  const viewer = identity("viewer");
  let pins: Pin[] = [trusted ?? viewer];
  const refreshers = new Set<() => void>();
  const active: Session[] = [];
  const calls: number[] = [];
  const replies: number[] = [];
  const base = {
    features: 256n, scopes: 8191n, receiveScopes: 8191n, now: () => performance.now(), quic: native,
    profiles: new Map([[1, 2], [2, 1], [10, 1], [11, 1]]),
  };
  const stop = new AbortController();
  cleanup.push(() => stop.abort());
  const hosting = openRelay(room.join("host"), {
    ...base, identity: host, pins: () => pins,
    subscribePins(refresh) { refreshers.add(refresh); return () => refreshers.delete(refresh); },
    ready(session) {
      const old = active.at(-1);
      active.push(session);
      if (!hosted.keepFirst) old?.close();
      else if (old) hosted.keepFirst();
      hosted.ready?.(session);
    },
    handle: async (frame, _signal, session) => {
      if (frame.lane !== 2 || frame.frameType !== 1) return;
      calls.push(frame.streamId);
      await hosted.work;
      session.send({ lane: 2, frameType: 2, streamId: frame.streamId, flags: 0, payload: fields(1) });
    },
  }, stop.signal);
  hosting.catch(() => {});
  const opening = () => openRelay(room.join("viewer"), {
    ...base, identity: viewer, pins: () => [host], pin: host, subscribePins: () => () => {}, ready: viewerReady,
    handle: async frame => {
      hosted.heard?.(frame);
      if (frame.lane === 2) replies.push(frame.streamId);
    },
  }, stop.signal);
  const dialing = async () => {
    const link = await opening();
    link.release();
    return link;
  };
  const call = (session: Session, bytes = Buffer.alloc(1)) => {
    const id = session.allocateRpcId();
    session.request(id, "navigation.read", 60000, bytes, session.signal);
    return id;
  };
  return { hosting, opening, dialing, call, active, calls, replies,
    setPins(next: Pin[]) { pins = next; for (const refresh of refreshers) refresh(); } };
}

it("waits for the peer, then runs an encrypted session the service cannot read", async () => {
  const room = await service();
  const test = await pair(room);
  await vi.waitFor(() => expect(room.sides.size).toBe(1));
  const { session, close, ended } = await test.dialing();
  const secret = Buffer.from("not for the service");
  const id = test.call(session, secret);
  await vi.waitFor(() => expect(test.replies).toEqual([id]));
  expect(test.calls).toEqual([id]);
  expect(room.dropped).toEqual([]);
  expect(Buffer.concat(room.seen).includes(secret)).toBe(false);
  close();
  await expect(ended).resolves.toBe("closed");
  await vi.waitFor(() => expect(test.active[0]!.signal.aborted).toBe(true));
});

it("delivers nothing before the calling side has installed its handlers, and loses nothing", async () => {
  const room = await service();
  const heard: Pwf3Frame[] = [];
  // The peer calls at once, so its request comes together with the handshake.
  const test: Awaited<ReturnType<typeof pair>> = await pair(room, undefined, undefined, undefined, {
    ready: session => { test.call(session); }, heard: frame => { heard.push(frame); },
  });
  const link = await test.opening();
  await new Promise(resolve => { setTimeout(resolve, 100); });
  expect(heard).toEqual([]);
  expect(link.session.signal.aborted).toBe(false);
  link.release();
  await vi.waitFor(() => expect(heard).toEqual([expect.objectContaining({ lane: 2, frameType: 1 })]));
});

it("refuses a device that the service admitted but this machine does not trust", async () => {
  const room = await service();
  const test = await pair(room, undefined, identity("viewer"));
  await expect(test.dialing()).rejects.toThrow();
  expect(test.active).toEqual([]);
});

it("moves to QUIC, stops using the relay, and still ends when the service revokes a device", async () => {
  const room = await service();
  const test = await pair(room, quic);
  const { session: first, upgrade, ended } = await test.dialing();
  const { session, release, link } = await upgrade(new AbortController().signal);
  release();
  await vi.waitFor(() => expect(first.signal.aborted).toBe(true));
  await new Promise(resolve => { setTimeout(resolve, 100); });
  const relayed = room.seen.length;
  const id = test.call(session);
  await vi.waitFor(() => expect(test.replies).toEqual([id]));
  expect(room.seen.length).toBe(relayed);
  expect(test.active[1]!.signal.aborted).toBe(false);
  room.end("revoked");
  await expect(ended).resolves.toBe("revoked");
  expect(session.signal.aborted).toBe(true);
  await vi.waitFor(() => expect(test.active[1]!.signal.aborted).toBe(true));
  await link.closed;
});

/** Lets a test run each relay's own check by hand. Every other timer stays real. */
function relayChecks() {
  const checks: (() => void)[] = [];
  const real = globalThis.setInterval;
  const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms: number) => {
    if (ms === 30000) checks.push(run);
    return real(run, ms);
  }) as typeof setInterval);
  cleanup.push(() => spy.mockRestore());
  return checks;
}

it("ends a QUIC session at the second check after the service goes silent, and not before", async () => {
  const checks = relayChecks();
  const emitted = vi.spyOn(WebSocket.prototype, "emit");
  cleanup.push(() => emitted.mockRestore());
  const answers = () => emitted.mock.calls.flatMap(([event, data], index) =>
    event === "message" && String(data) === "pong" ? [emitted.mock.contexts[index] as WebSocket] : []);
  const check = () => { for (const run of checks) run(); };
  const answered = async (count: number) => vi.waitFor(() => expect(answers()).toHaveLength(count), 4000);

  const room = await service();
  const test = await pair(room, quic);
  const link = await test.dialing();
  const host = await test.hosting;
  const { session, release } = await link.upgrade(new AbortController().signal);
  release();
  const alive = () => [session, test.active[1]!].map(({ signal }) => !signal.aborted);
  expect(checks).toHaveLength(2);
  for (let round = 1; round <= 3; round++) {
    check();
    await answered(round * 2);
  }
  // A socket that is held back cannot read the answer. That is not silence.
  const sockets = new Set(answers());
  check();
  for (const socket of sockets) socket.pause();
  check();
  expect(alive()).toEqual([true, true]);
  for (const socket of sockets) socket.resume();
  await answered(10);
  // From here a revocation could not reach either device.
  room.vanish();
  check();
  expect(alive()).toEqual([true, true]);
  check();
  expect(alive()).toEqual([false, false]);
  await expect(Promise.all([link.ended, host.ended])).resolves.toEqual(["lost", "lost"]);
});

it("does not take a pause that ends just before a check for silence", async () => {
  const checks = relayChecks();
  let finishWork!: () => void;
  const work = new Promise<void>(resolve => { finishWork = resolve; });
  const { pause, resume } = WebSocket.prototype;
  const steps: string[] = [];
  // The ping goes out just before the pause, so its answer stays unread. The
  // next check runs after the pause, but before the socket is read again.
  const held = vi.spyOn(WebSocket.prototype, "pause").mockImplementation(function (this: WebSocket) {
    if (!steps.length) checks[0]!();
    steps.push("pause");
    pause.call(this);
  });
  const read = vi.spyOn(WebSocket.prototype, "resume").mockImplementation(function (this: WebSocket) {
    resume.call(this);
    if (steps.at(-1) === "pause") checks[0]!();
    steps.push("resume");
  });
  cleanup.push(() => { held.mockRestore(); read.mockRestore(); finishWork(); });
  const test = await pair(await service(40_000_000), undefined, undefined, undefined, { work });
  const { session } = await test.dialing();
  const host = await test.hosting;
  const sent = Array.from({ length: 24 }, () => test.call(session, Buffer.alloc(120000)));
  await vi.waitFor(() => expect(steps).toEqual(["pause"]), 4000);
  finishWork();
  await Promise.race([
    vi.waitFor(() => expect(test.replies).toHaveLength(sent.length), 4000),
    host.ended.then(reason => { throw new Error("The host ended: " + reason); }),
  ]);
  expect(steps.slice(0, 2)).toEqual(["pause", "resume"]);
  expect(host.session.signal.aborted).toBe(false);
});

it("still hears a revocation when the first session closed while it was not reading", async () => {
  const signal = () => {
    let fire!: () => void;
    const fired = new Promise<void>(resolve => { fire = resolve; });
    return { fire, fired };
  };
  const [work, paused, moved] = [signal(), signal(), signal()];
  const { pause } = WebSocket.prototype;
  const spy = vi.spyOn(WebSocket.prototype, "pause").mockImplementation(function (this: WebSocket) {
    pause.call(this);
    paused.fire();
  });
  cleanup.push(() => { spy.mockRestore(); work.fire(); });
  const room = await service(40_000_000);
  const test = await pair(room, quic, undefined, session => {
    if (session.carrier !== "quic") return;
    for (let sent = 0; sent < 24; sent++) test.call(first, Buffer.alloc(120000));
  }, { work: work.fired, keepFirst: moved.fire });
  const { session: first, upgrade } = await test.dialing();
  const host = await test.hosting;
  // Settles only after the host closes the first session.
  upgrade(new AbortController().signal).then(({ release }) => release(), () => {});
  await Promise.all([paused.fired, moved.fired]);
  test.active[0]!.close();
  // Tell only the host. A revoked peer need not hang up by itself.
  room.sides.get("host")!.close(4401);
  await expect(host.ended).resolves.toBe("revoked");
  expect(test.active[1]!.signal.aborted).toBe(true);
});

it("applies a pin change that arrives before the host has registered the QUIC session", async () => {
  const seen: Session[] = [];
  const test = await pair(await service(), quic, undefined, session => {
    seen.push(session);
    if (session.carrier === "quic") test.setPins([]);
  });
  const { upgrade, ended } = await test.dialing();
  await upgrade(new AbortController().signal).catch(() => {});
  await vi.waitFor(() => expect(seen.map(session => session.signal.aborted)).toEqual([true, true]));
  expect(test.active.every(active => active.signal.aborted)).toBe(true);
  // Nothing is left on either side, so the socket goes too.
  await expect(ended).resolves.toMatch(/closed|lost/);
});

it("stays on the relay when QUIC is not available", async () => {
  const test = await pair(await service(), { ...quic, command: [process.execPath, fixture, "no-path"] });
  const { session, upgrade } = await test.dialing();
  await expect(upgrade(new AbortController().signal)).rejects.toThrow();
  const id = test.call(session);
  await vi.waitFor(() => expect(test.replies).toEqual([id]));
});

// The service is not trusted. An error thrown in the socket's listener would
// end the whole process.
it.each([
  ["null", "lost"], ["not json", "lost"], ["1", "lost"], ['"ended"', "lost"], ["[]", undefined],
  ['{"type":null}', undefined], ['{"type":"peer"}', undefined], ['{"type":"ended","reason":{}}', "closed"],
])("survives the service sending %s", async (text, reason) => {
  const room = await service();
  const test = await pair(room);
  const { session, ended } = await test.dialing();
  room.sides.get("viewer")!.send(text);
  if (reason) return expect(await ended).toBe(reason);
  const id = test.call(session);
  await vi.waitFor(() => expect(test.replies).toEqual([id]));
});

it("ends both sides at once when a session closes and no switch is under way", async () => {
  const test = await pair(await service(), { ...quic, command: [process.execPath, fixture, "no-path"] });
  const { session, upgrade, ended } = await test.dialing();
  await expect(upgrade(new AbortController().signal)).rejects.toThrow();
  session.close();
  await expect(ended).resolves.toBe("closed");
  await expect((await test.hosting).ended).resolves.toBe("closed");
}, 4000);

it("sends more than the burst without reaching the service's limit", async () => {
  const room = await service(400_000);
  const test = await pair(room);
  const { session } = await test.dialing();
  const sent: number[] = [];
  for (let i = 0; i < 11; i++) sent.push(test.call(session, Buffer.alloc(120_000, i)));
  await vi.waitFor(() => expect(test.replies).toEqual(sent), { timeout: 15000 });
  expect(room.ended).toBeUndefined();
}, 20000);

it.each([
  ["an unencrypted remote address", { url: "ws://connect.example.com/socket" }],
  ["no relay allowance", { relay: null }],
  ["a relay rate of zero", { relay: { maxFrameBytes: 131072, bytesPerSecond: 0 } }],
])("refuses %s before connecting", async (_, change) => {
  const room = await service();
  await expect(openRelay({ ...room.join("viewer"), ...change }, {} as never, new AbortController().signal))
    .rejects.toMatchObject({ reason: "unavailable" } satisfies Partial<RelayError>);
  expect(room.sides.size).toBe(0);
});
