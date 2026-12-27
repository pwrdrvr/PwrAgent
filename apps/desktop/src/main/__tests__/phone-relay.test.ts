import { generateKeyPairSync, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import WebSocket, { WebSocketServer } from "ws";
import { openViewer } from "../../../../../packages/federation/relay/viewer";
import type { Pin } from "@pwragent/federation/pwf3-crypto/index";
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
  const options: ConnectHostOptions & { local: NonNullable<ConnectHostOptions["local"]> } = {
    identity: computer, origin: "null", dashboard: true, signal: stopping.signal, async handle() {},
    connected: session => { connected.push(session); }, closed: session => { closed.push(session); },
    local: {
      pins: () => pins, pairing: () => true, observe: peer => { observed.push(peer.id); },
      subscribe(refresh) { refreshers.add(refresh); return () => { refreshers.delete(refresh); }; },
    },
  };
  return { computer, options, relay: new PhoneRelay(options), connected, closed, observed, refreshers, stop: () => stopping.abort(),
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
