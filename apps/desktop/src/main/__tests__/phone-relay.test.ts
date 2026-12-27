import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import WebSocket, { WebSocketServer } from "ws";
import { openViewer } from "../../../../../packages/federation/relay/viewer";
import type { Pin } from "@pwragent/federation/pwf3-crypto/index";
import { openLink, type Link, type SignalChannel } from "@pwragent/federation/pwf3-quic/link-process";
import { RecordPipe, type PipeOutcome } from "@pwragent/federation/pwf3-quic/record-pipe";
import { connectSessionShowsMismatch } from "../federation/connect-service";
import { phoneOptions, type ConnectHostOptions } from "@pwragent/federation/pwf3-transport/connect-host";
import { PhoneRelay } from "@pwragent/federation/pwf3-transport/phone-relay";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import type { RelayJoin } from "@pwragent/federation/pwf3-transport/shared-relay";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const stop of cleanup.splice(0).reverse()) stop(); });

function identity(id?: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const name = key.toString("base64url");
  return { id: id ?? "device-" + name, name, key, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}
type Identity = ReturnType<typeof identity>;
const computerId = "00000000-0000-4000-8000-000000000001";

/** One session room of the Connect service. */
async function room() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: () => "pwrconnect.session.v1" });
  await new Promise(resolve => { server.once("listening", resolve); });
  const sides = new Map<string, WebSocket>();
  const tell = (socket: WebSocket | undefined, message: object) => socket?.send(JSON.stringify(message));
  server.on("connection", (socket, request) => {
    const side = /pwrconnect-ticket\.(viewer|host)/.exec(request.headers["sec-websocket-protocol"]!)![1]!;
    const other = () => sides.get(side === "viewer" ? "host" : "viewer");
    sides.set(side, socket);
    tell(socket, { type: "peer", present: !!other() });
    tell(other(), { type: "peer", present: true });
    socket.on("message", (data: Buffer, binary) => { if (binary) other()?.send(data); });
    socket.on("close", () => { sides.delete(side); tell(other(), { type: "peer", present: false }); });
  });
  cleanup.push(() => { for (const socket of server.clients) socket.terminate(); server.close(); });
  const url = "ws://127.0.0.1:" + (server.address() as AddressInfo).port;
  const join: RelayJoin = { url, ticket: "host", iceServers: [], relay: { maxFrameBytes: 131072, bytesPerSecond: 4_000_000 } };
  return { join, sides, dial: () => new WebSocket(url, ["pwrconnect.session.v1", "pwrconnect-ticket.viewer"]),
    end(reason: string, code: number) { for (const socket of sides.values()) { tell(socket, { type: "ended", reason }); socket.close(code); } } };
}

function gateway(phones: Identity[], scopes = 15n) {
  const computer = identity(computerId);
  const stopping = new AbortController();
  cleanup.push(() => stopping.abort());
  let pins: Pin[] = phones.map(({ id, key }) => ({ id, key, scopes }));
  const refreshers = new Set<() => void>();
  const connected: Session[] = [];
  const closed: Session[] = [];
  const observed: string[] = [];
  const pipes: PipeOutcome[] = [];
  const options: ConnectHostOptions & { local: NonNullable<ConnectHostOptions["local"]> } = {
    identity: computer, origin: "null", dashboard: true, signal: stopping.signal, async handle() {},
    connected: session => { connected.push(session); }, closed: session => { closed.push(session); },
    local: {
      pins: () => pins, pairing: () => true, observe: peer => { observed.push(peer.id); },
      subscribe(refresh) { refreshers.add(refresh); return () => { refreshers.delete(refresh); }; },
    },
  };
  return { computer, options, relay: new PhoneRelay({ ...options, observePipe: outcome => { pipes.push(outcome); } }), pipes, connected, closed, observed, refreshers, stop: () => stopping.abort(),
    setPins(next: Pin[]) { pins = next; for (const refresh of [...refreshers]) refresh(); } };
}

const viewerOf = (computer: Identity, phone: Identity, socket: EventTarget & { protocol: string; bufferedAmount: number; close(): void;
  send(data: Uint8Array): void }, pairingNonce?: string) => openViewer({
  id: computerId, label: "Studio", key: computer.name, hostname: "gateway.example.com", protocol: 3, provisioned: true,
}, { socket, key: phone.key, sign: async data => phone.sign(data), pairingNonce }, new AbortController().signal, () => {}, () => {});

/** The shipped phone client in that room, as an iPhone carries it. */
async function phoneIn(service: Awaited<ReturnType<typeof room>>, computer: Identity, phone: Identity, pairingNonce?: string) {
  const socket = service.dial();
  socket.on("error", () => {});
  const notices: number[] = [];
  const present = new Promise<void>(resolve => {
    socket.on("message", (data: Buffer, binary) => {
      if (binary) {
        if (data.length === 2) { notices.push(data.readUInt16BE()); carrier.dispatchEvent(new Event("close")); }
        else carrier.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(data).buffer }));
      } else if ((JSON.parse(data.toString()) as { present?: boolean }).present) resolve();
    });
  });
  socket.on("close", () => carrier.dispatchEvent(new Event("close")));
  const carrier = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3", bufferedAmount: 0, close: () => socket.close(), send: (bytes: Uint8Array) => socket.send(bytes),
  });
  await present;
  return { viewer: await viewerOf(computer, phone, carrier, pairingNonce), notices };
}

/** The same client on the Access route's own session options, without a network. */
async function phoneBehindAccess(host: ReturnType<typeof gateway>, phone: Identity) {
  const socket = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3", bufferedAmount: 0, close() { session.close(); },
    send(bytes: Uint8Array) { queueMicrotask(() => session.receive(Buffer.from(bytes))); },
  });
  const session: Session = new Session({
    pause() {}, resume() {}, close() {},
    write(bytes, done) {
      queueMicrotask(() => { socket.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(bytes).buffer })); done(); });
    },
  }, phoneOptions(host.options, host.options.local.pins, true));
  const viewer = await viewerOf(host.computer, phone, socket);
  await vi.waitFor(() => expect(host.connected).toContain(session));
  return { viewer, session };
}

const { signal } = new AbortController();

it.each([15n, 3n])("grants over the relay exactly what the Access route grants (scopes %s)", async scopes => {
  const phone = identity();
  const host = gateway([phone], scopes);
  const service = await room();
  const answering = host.relay.answer(phone.name, service.join, signal);
  const relayed = await phoneIn(service, host.computer, phone);
  const { session } = await answering;
  const access = await phoneBehindAccess(host, phone);
  const facts = ({ viewer, session: at }: { viewer: typeof relayed.viewer; session: Session }) => ({
    ends: [viewer.scopes, viewer.navigation, viewer.todos, viewer.connect, viewer.dashboard],
    peer: at.peer, role: at.role, profiles: at.profiles, features: at.features, receive: at.receiveScopes, back: at.peerReceiveScopes,
    ingress: at.authenticatedConnectIngress,
  });
  expect(facts({ viewer: relayed.viewer, session })).toEqual(facts(access));
  expect(session.receiveScopes).toBe(scopes);
  expect(session.authenticatedConnectIngress).toBe(true);
  expect(host.connected).toEqual([session, access.session]);
});

it("lets in only the phone that vouched, and never pairs one", async () => {
  const [phone, other, stranger] = [identity(), identity(), identity()];
  const host = gateway([phone, other]);
  for (const [who, nonce] of [[other], [stranger], [phone, "a".repeat(22)]] as [Identity, string?][]) {
    const service = await room();
    const answering = host.relay.answer(phone.name, service.join, signal);
    answering.catch(() => {});
    await expect(phoneIn(service, host.computer, who, nonce)).rejects.toThrow();
    await expect(answering).rejects.toThrow();
  }
  expect(host.connected).toEqual([]);
  expect(host.observed).toEqual([]);
  // A failed attempt keeps nothing.
  expect(host.relay.size).toBe(0);
  expect(host.refreshers.size).toBe(0);
  await expect(host.relay.answer(stranger.name, (await room()).join, signal)).rejects.toThrow("Unknown phone");
});

it.each(["removed", "revoked", "stopped", "narrowed"] as const)("applies a phone %s at once", async how => {
  const [phone, other] = [identity(), identity()];
  const host = gateway([phone, other]);
  const service = await room();
  const answering = host.relay.answer(phone.name, service.join, signal);
  const { viewer, notices } = await phoneIn(service, host.computer, phone);
  const { session, ended } = await answering;
  const pin = (who: Identity, scopes = 15n) => ({ id: who.id, key: who.key, scopes });
  if (how === "narrowed") {
    host.setPins([pin(phone, 3n), pin(other)]);
    expect(session.receiveScopes).toBe(3n);
    await vi.waitFor(() => expect(viewer.scopes).toBe(3));
    return;
  }
  if (how === "removed") host.setPins([pin(other)]);
  else if (how === "stopped") host.stop();
  else service.end("revoked", 4401);
  if (how !== "revoked") expect(session.signal.aborted).toBe(true);
  await vi.waitFor(() => expect(session.signal.aborted).toBe(true));
  expect(session.authenticatedConnectIngress).toBe(false);
  await ended;
  // Only a removal here is told as one. The phone keeps its pairing in every other case.
  if (how === "removed") await vi.waitFor(() => expect(notices).toEqual([WireErrorCode.ERR_PEER_REVOKED]));
  else expect(notices).not.toContain(WireErrorCode.ERR_PEER_REVOKED);
  expect(host.closed).toEqual([session]);
  await vi.waitFor(() => expect(host.relay.size).toBe(0));
  expect(host.refreshers.size).toBe(0);
});

const stand = fileURLToPath(new URL("../../../../../packages/federation/src/pwf3-quic/__tests__/fixture-link.mjs", import.meta.url));
const realLink = process.env.PWR_LINK_BIN;
const linkOf = (fault?: string) => ({
  command: (realLink && !fault ? [realLink] : [process.execPath, stand, ...(fault ? [fault] : [])]) as [string, ...string[]], loopback: true,
});

/** The phone client with a direct link of its own, as the app has it below the page. */
async function directPhone(host: ReturnType<typeof gateway>, phone: Identity, faults: { gateway?: string; phone?: string } = {}) {
  const service = await room();
  const answering = host.relay.answer(phone.name, service.join, signal, linkOf(faults.gateway));
  const socket = service.dial();
  socket.on("error", () => {});
  const stopping = new AbortController();
  cleanup.push(() => stopping.abort());
  const over = { relay: 0, notices: [] as number[] };
  const pipe = new RecordPipe({
    first: false,
    relay: (frame, done) => socket.send(frame, { binary: true }, error => { if (!error) done(); }),
    receive: record => carrier.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(record).buffer })),
    broken: () => carrier.close(),
  });
  let sending = Promise.resolve();
  let tell!: (attempt: number, payload: Uint8Array) => void;
  const allowed = new Promise<void>(resolve => {
    carrierDirect.ready = send => { tell = send; resolve(); };
  });
  const receivers = new Map<number, (payload: Uint8Array) => void>();
  const carrier = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3", bufferedAmount: 0, direct: carrierDirect,
    close() { stopping.abort(); pipe.close(); socket.close(); carrier.dispatchEvent(new Event("close")); },
    send(bytes: Uint8Array) { sending = sending.then(() => new Promise(done => { pipe.write(bytes, done); })); },
  });
  carrierDirect.receive = (attempt, payload) => receivers.get(attempt)?.(payload);
  const present = new Promise<void>(resolve => {
    socket.on("message", (data: Buffer, binary) => {
      if (!binary) { if ((JSON.parse(data.toString()) as { present?: boolean }).present) resolve(); return; }
      if (data.length === 2) { over.notices.push(data.readUInt16BE()); return carrier.close(); }
      over.relay++;
      pipe.frame(data);
    });
  });
  socket.on("close", () => carrier.close());
  await present;
  const viewer = await viewerOf(host.computer, phone, carrier);
  const { session } = await answering;
  const move = async (attempt: number, fault = faults.phone): Promise<Link> => {
    await allowed;
    pipe.open();
    const early: Uint8Array[] = [];
    let listener: ((payload: Uint8Array) => void) | undefined;
    const gone = new AbortController();
    receivers.set(attempt, payload => {
      if (!payload.length) gone.abort();
      else if (listener) listener(payload);
      else early.push(payload);
    });
    const channel: SignalChannel = {
      signal: gone.signal, send: payload => tell(attempt, payload),
      listen(receive) { listener = receive; for (const payload of early.splice(0)) receive(payload); },
    };
    try {
      const link = await openLink({ ...linkOf(fault), role: "dial", channel, streams: 1, pathPolicy: "direct" }, stopping.signal);
      void link.closed.then(() => pipe.lost());
      pipe.attach(link.streams[0]!);
      return link;
    } catch (error) {
      pipe.lost();
      tell(attempt, new Uint8Array());
      throw error;
    }
  };
  return { viewer, session, pipe, move, over, service, allowed };
}
const carrierDirect = {
  ready: (_send: (attempt: number, payload: Uint8Array) => void) => {},
  receive: (_attempt: number, _payload: Uint8Array) => {},
};
const readable = async (viewer: Awaited<ReturnType<typeof openViewer>>) => {
  // The stand-in gateway answers nothing. A refused read still makes the round trip.
  viewer.checkLiveness();
  await new Promise(resolve => { setTimeout(resolve, 60); });
};

it("moves a phone's session to a direct link, and keeps it the same session", async () => {
  const folder = mkdtempSync(join(tmpdir(), "phone-link-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const started = join(folder, "start.json");
  const phone = identity();
  const host = gateway([phone]);
  const { viewer, session, pipe, move, over } = await directPhone(host, phone, realLink ? {} : { gateway: "--record-start=" + started });
  const before = { scopes: viewer.scopes, ingress: session.authenticatedConnectIngress, peer: session.peer };
  await move(1);
  await vi.waitFor(async () => { await readable(viewer); expect(pipe.arrived).toBe(true); });
  const relayed = over.relay;
  for (let count = 0; count < 3; count++) await readable(viewer);
  // Nothing but the marker went over the relay since, and the marker was counted before.
  expect(over.relay).toBe(relayed);
  expect(host.connected).toEqual([session]);
  expect(session.signal.aborted).toBe(false);
  expect({ scopes: viewer.scopes, ingress: session.authenticatedConnectIngress, peer: session.peer }).toEqual(before);
  // Never through a server that forwards UDP: the relay is there for that.
  if (!realLink) expect(JSON.parse(readFileSync(started, "utf8"))).toMatchObject({ role: "listen", streams: 1, pathPolicy: "direct" });
  expect(host.pipes).toEqual([{ path: expect.objectContaining({ kind: "direct-lan" }) }]);
});

it.each(["removed", "revoked", "narrowed", "stopped"] as const)("applies a phone %s at once on a direct link", async how => {
  const phone = identity();
  const host = gateway([phone]);
  const { viewer, session, pipe, move, over, service } = await directPhone(host, phone);
  const link = await move(1);
  await vi.waitFor(async () => { await readable(viewer); expect(pipe.arrived).toBe(true); });
  if (how === "narrowed") {
    host.setPins([{ id: phone.id, key: phone.key, scopes: 3n }]);
    await vi.waitFor(() => expect(viewer.scopes).toBe(3));
    return;
  }
  if (how === "removed") host.setPins([]);
  else if (how === "stopped") host.stop();
  else service.end("revoked", 4401);
  await vi.waitFor(() => expect(session.signal.aborted).toBe(true));
  await link.closed;
  if (how === "removed") await vi.waitFor(() => expect(over.notices).toEqual([WireErrorCode.ERR_PEER_REVOKED]));
  await vi.waitFor(() => expect(host.relay.size).toBe(0));
});

it.each([["gateway", "no-path"], ["phone", "no-path"], ["gateway", "crash"], ["phone", "crash"]] as const)(
  "stays on the relay when the %s's link fails with %s, and can try again", async (where, fault) => {
    const phone = identity();
    const host = gateway([phone]);
    const { viewer, session, pipe, move } = await directPhone(host, phone, { [where]: fault });
    await expect(move(1)).rejects.toThrow();
    await readable(viewer);
    expect(session.signal.aborted).toBe(false);
    expect(pipe.arrived).toBe(false);
    if (where === "gateway") return;
    await vi.waitFor(async () => {
      await move(2 + host.pipes.length, "").catch(() => { throw new Error("busy"); });
    });
    await vi.waitFor(async () => { await readable(viewer); expect(pipe.arrived).toBe(true); });
  });

it("offers no direct link to a phone when the computer has none", async () => {
  const phone = identity();
  const host = gateway([phone]);
  const service = await room();
  const answering = host.relay.answer(phone.name, service.join, signal);
  let ready = 0;
  carrierDirect.ready = () => { ready++; };
  const socket = service.dial();
  const carrier = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3", bufferedAmount: 0, direct: carrierDirect, close: () => socket.close(), send: (bytes: Uint8Array) => socket.send(bytes),
  });
  await new Promise<void>(resolve => {
    socket.on("message", (data: Buffer, binary) => {
      if (binary) carrier.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(data).buffer }));
      else resolve();
    });
  });
  const viewer = await viewerOf(host.computer, phone, carrier);
  await answering;
  await readable(viewer);
  expect(ready).toBe(0);
  expect(viewer.scopes).toBe(15);
});

it("tells a phone that was removed while it was away, and gives it nothing", async () => {
  const phone = identity(), other = identity();
  const host = gateway([other]);
  const service = await room();
  await expect(host.relay.answer(phone.name, service.join, signal)).rejects.toThrow("Unknown phone");
  const answering = new PhoneRelay({ ...host.options, local: { ...host.options.local, removed: key => key === phone.name } })
    .answer(phone.name, service.join, signal);
  const refused = expect(answering).rejects.toThrow();
  const notices: number[] = [], socket = service.dial();
  const carrier = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3", bufferedAmount: 0, close: () => socket.close(), send: (bytes: Uint8Array) => socket.send(bytes),
  });
  await new Promise<void>(resolve => {
    socket.on("message", (data: Buffer, binary) => {
      if (!binary) { if ((JSON.parse(data.toString()) as { present?: boolean }).present) resolve(); }
      else if (data.length === 2) { notices.push(data.readUInt16BE()); carrier.dispatchEvent(new Event("close")); }
      else carrier.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(data).buffer }));
    });
  });
  // The computer proved its key first, so the phone can believe it.
  await expect(viewerOf(host.computer, phone, carrier)).rejects.toThrow();
  await refused;
  expect(notices).toEqual([WireErrorCode.ERR_PEER_REVOKED]);
  expect(host.connected).toEqual([]);
});

it("reports a phone of another build that breaks the role exchange", async () => {
  const phone = identity(), host = gateway([phone]), service = await room();
  host.relay.answer(phone.name, service.join, signal).catch(() => {});
  const socket = service.dial();
  await new Promise<void>(resolve => {
    socket.on("message", (data: Buffer, binary) => { if (!binary && (JSON.parse(data.toString()) as { present?: boolean }).present) resolve(); });
  });
  let writes = 0;
  const pin = { id: computerId, key: host.computer.key, scopes: 15n };
  const client = new Session({ pause() {}, resume() {}, close() {}, write(bytes, done) {
    socket.send(++writes < 3 ? bytes : Buffer.alloc(60, 7));
    done();
  } }, { identity: phone, role: 1, features: 0x120n, scopes: 15n, profiles: new Map([[1, 5], [2, 1], [3, 1], [13, 16]]), pins: () => [pin],
    now: () => performance.now(), async handle() {} }, pin);
  cleanup.push(() => client.close());
  socket.on("message", (data: Buffer, binary) => { if (binary && data.length > 2) client.receive(data); });
  await vi.waitFor(() => expect(host.closed.map(connectSessionShowsMismatch)).toEqual([true]));
});

// Links that a lost network left behind take up to 40 seconds to be noticed.
it("lets one phone's dead links take no other phone's place", async () => {
  const flapping = identity(), other = identity(), host = gateway([flapping, other]);
  const tries = [];
  for (let n = 0; n < 40; n++) tries.push(host.relay.answer(flapping.name, (await room()).join, signal).catch(() => "ended"));
  expect(host.relay.size).toBe(6);
  const service = await room(), answering = host.relay.answer(other.name, service.join, signal);
  const { viewer } = await phoneIn(service, host.computer, other);
  expect(viewer.scopes).toBe(15);
  const { session } = await answering;
  expect(session.signal.aborted).toBe(false);
  // The newest of the first phone are the ones that stayed.
  const settled = await Promise.race([Promise.all(tries.slice(0, 34)), new Promise(resolve => setTimeout(resolve, 2000, "late"))]);
  expect(settled).toEqual(Array(34).fill("ended"));
  host.stop();
  await Promise.all(tries);
});
