import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { closeCodeFor, type Device, type DeviceEvent, type DeviceInput, type EndReason, type Session } from "@pwragent/federation/pwr-connect/contract";
import { deviceId } from "@pwragent/federation/pwr-connect/key";
import { WebSocketServer, type WebSocket } from "ws";

interface Room {
  id: string;
  viewer: string;
  host: string;
  state: Session["state"];
  requested: string[];
  granted: string[];
  createdAt: number;
  endedReason: EndReason | null;
  sockets: Map<string, WebSocket>;
}

/** What the service refuses to carry. */
const named = (names: string[] = []) => names.length <= 16 && new Set(names).size === names.length
  && names.every(name => /^[a-z][a-z0-9._-]{0,31}$/.test(name));
const workspace = { id: "0123456789abcdef0123456789abcdef", name: "Home" };

/** A loopback Connect service with one workspace. It does not check proofs. */
export async function fakePwrDrvrConnect() {
  const devices = new Map<string, Omit<Device, "self" | "online">>();
  const online = new Map<string, WebSocket>();
  const rooms = new Map<string, Room>();
  const requests: string[] = [];
  /** Errors to answer the next token requests with. */
  const refusals: string[] = [];
  const web = createServer();
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  const view = (id: string, self: string): Device => ({ ...devices.get(id)!, self: id === self, online: online.has(id) });
  const session = (room: Room, self: string): Session => ({
    id: room.id, product: "pwragent", role: self === room.host ? "host" : "viewer", state: room.state,
    requested: room.requested, granted: room.granted, peer: view(self === room.host ? room.viewer : room.host, self),
    createdAt: room.createdAt, expiresAt: room.createdAt + 3_600_000, endedReason: room.endedReason,
  });
  const tell = (id: string, event: DeviceEvent) => online.get(id)?.send(JSON.stringify(event));
  function end(room: Room, reason: EndReason) {
    if (room.state === "ended") return;
    room.state = "ended";
    room.endedReason = reason;
    for (const id of [room.viewer, room.host]) {
      tell(id, reason === "declined" ? { type: "declined", sessionId: room.id } : { type: "ended", sessionId: room.id, reason });
    }
    for (const socket of room.sockets.values()) {
      socket.send(JSON.stringify({ type: "ended", reason }));
      socket.close(closeCodeFor(reason));
    }
  }
  /** The device that a request's proof names. */
  function caller(request: IncomingMessage) {
    const [header] = String(request.headers.dpop).split(".");
    const { jwk } = JSON.parse(Buffer.from(header, "base64url").toString()) as { jwk: { x: string } };
    return { id: deviceId(jwk.x), publicKey: jwk.x };
  }

  function answer(method: string, path: string, self: { id: string; publicKey: string }, body: string): unknown {
    if (path === "/oauth/token") {
      return { access_token: "access-" + randomBytes(8).toString("hex"), token_type: "DPoP", expires_in: 900, product: "pwragent",
        refresh_token: "refresh-" + self.id, workspace, principal: "principal" };
    }
    if (path === "/v1/device") {
      const input = JSON.parse(body) as DeviceInput;
      const { visibility = "private", capabilities = [], identity = null } = input;
      if (!named(capabilities)) return undefined;
      devices.set(self.id, { ...input, visibility, capabilities, identity, deviceId: self.id, publicKey: self.publicKey,
        product: "pwragent", mine: true, lastSeenAt: Date.now() });
      return view(self.id, self.id);
    }
    if (path === "/v1/devices") return { devices: [...devices.keys()].map(id => view(id, self.id)) };
    if (path === "/v1/sessions") {
      const { targetDeviceId, capabilities } = JSON.parse(body) as { targetDeviceId: string; capabilities: string[] };
      if (!named(capabilities)) return undefined;
      const room: Room = { id: randomBytes(16).toString("hex"), viewer: self.id, host: targetDeviceId, state: "pending",
        requested: capabilities, granted: [], createdAt: Date.now(), endedReason: null, sockets: new Map() };
      rooms.set(room.id, room);
      tell(room.host, { type: "offer", session: session(room, room.host) });
      return session(room, self.id);
    }
    const [, id, action] = /^\/v1\/sessions\/([^/]+)\/?(\w*)$/.exec(path) ?? [];
    const room = rooms.get(id);
    if (!room || (self.id !== room.host && self.id !== room.viewer)) return undefined;
    if (method === "DELETE") end(room, "closed");
    else if (action === "decline") end(room, "declined");
    else if (action === "accept") {
      room.state = "accepted";
      room.granted = (JSON.parse(body) as { capabilities: string[] }).capabilities;
      tell(room.viewer, { type: "accepted", session: session(room, room.viewer) });
    } else if (action === "join") {
      return { url: `${origin.replace("http", "ws")}/relay/${room.id}`, ticket: self.id, ticketExpiresAt: Date.now() + 60_000,
        expiresAt: room.createdAt + 3_600_000, iceServers: [], iceExpiresAt: null,
        relay: { maxFrameBytes: 131_072, bytesPerSecond: 4_000_000 } };
    }
    return session(room, self.id);
  }

  web.on("request", (request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    request.on("end", () => {
      const { method = "", url = "" } = request;
      requests.push(`${method} ${url}`);
      const reply = (status: number, value: unknown) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (url === "/.well-known/pwrdrvr-connect") {
        return reply(200, { service: "pwrdrvr-connect", contract: 1, origin, products: ["pwragent"] });
      }
      const refusal = url === "/oauth/token" ? refusals.shift() : undefined;
      if (refusal) return reply(400, { error: refusal });
      if (url === "/oauth/revoke") return reply(200, {});
      const result = answer(method, url, caller(request), body);
      reply(result ? 200 : 404, result ?? { error: "not_found" });
    });
  });
  web.on("upgrade", (request, socket, head) => {
    const { url = "" } = request;
    sockets.handleUpgrade(request, socket, head, connection => {
      connection.on("error", () => {});
      if (!url.startsWith("/relay/")) {
        const { id } = caller(request);
        online.set(id, connection);
        connection.on("close", () => { if (online.get(id) === connection) online.delete(id); });
        connection.on("message", () => connection.send("pong"));
        return connection.send(JSON.stringify({ type: "hello", deviceId: id, contract: 1 }));
      }
      const room = rooms.get(url.slice(7))!;
      const self = request.headers["sec-websocket-protocol"]!.split("pwrconnect-ticket.")[1];
      const other = self === room.host ? room.viewer : room.host;
      const peer = () => room.sockets.get(other);
      room.sockets.set(self, connection);
      connection.on("message", (data, binary) => {
        if (binary) peer()?.send(data, { binary: true });
        else connection.send("pong");
      });
      connection.on("close", () => {
        room.sockets.delete(self);
        peer()?.send(JSON.stringify({ type: "peer", present: false }));
      });
      connection.send(JSON.stringify({ type: "peer", present: peer() !== undefined }));
      peer()?.send(JSON.stringify({ type: "peer", present: true }));
    });
  });
  await new Promise<void>(resolve => web.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;

  return {
    origin, requests, refusals, workspace,
    get online() { return online.size; },
    get rooms() { return [...rooms.values()]; },
    /** Finishes a sign-in as the operator's browser would. */
    approve: async (authorizeUrl: string) => {
      const { redirect_uri, state } = Object.fromEntries(new URL(authorizeUrl).searchParams);
      const page = await fetch(`${redirect_uri}?${new URLSearchParams({ state, iss: origin, code: "code" })}`, { redirect: "manual" });
      return page.status;
    },
    /** What the service does when someone removes a device or a session. */
    end: (reason: EndReason) => { for (const room of rooms.values()) end(room, reason); },
    async stop() {
      for (const socket of sockets.clients) socket.terminate();
      web.closeAllConnections();
      await new Promise(resolve => web.close(resolve));
    },
  };
}
