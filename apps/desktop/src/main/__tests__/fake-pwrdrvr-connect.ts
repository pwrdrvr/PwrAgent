import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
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
  /** Binary frames that this service saw. */
  frames: number;
  /** Devices whose direct-link handoff marker this service saw. */
  marked: Set<string>;
}

/** What the service refuses to carry. */
const named = (names: string[] = []) => names.length <= 16 && new Set(names).size === names.length
  && names.every(name => /^[a-z][a-z0-9._-]{0,31}$/.test(name));
const workspace = { id: "0123456789abcdef0123456789abcdef", name: "Example Robotics" };

const proofSkewMs = 120_000;

/** A loopback Connect service with one workspace. It checks proofs and tokens as the real one does. */
export async function fakePwrDrvrConnect() {
  const devices = new Map<string, Omit<Device, "self" | "online">>();
  const online = new Map<string, WebSocket>();
  const rooms = new Map<string, Room>();
  const requests: string[] = [];
  /** Errors to answer the next token requests with. */
  const refusals: string[] = [];
  /** Errors to answer other requests with, by method and path. */
  const failures = new Map<string, { status: number; error: string }[]>();
  /** Access and refresh tokens, by the device they were given to. */
  const tokens = new Map<string, string>();
  const proofs = new Set<string>();
  let clockOffsetMs = 0;
  let accessSeconds = 900;
  let keepOnline = false;
  let relayAt: string | undefined;
  let relayLagMs = 0;
  let lose: ((request: string, device: string) => boolean) | undefined;
  const web = createServer();
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  const view = (id: string, self: string): Device => ({ ...devices.get(id)!, self: id === self, online: keepOnline || online.has(id) });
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
      // Never before a frame that is still on its way.
      const last = () => {
        socket.send(JSON.stringify({ type: "ended", reason }));
        socket.close(closeCodeFor(reason));
      };
      if (relayLagMs) setTimeout(last, relayLagMs); else last();
    }
  }
  /** The device that a request's proof names. `undefined` refuses the proof. */
  function caller(request: IncomingMessage) {
    const proof = String(request.headers.dpop);
    const [header, claims, signature] = proof.split(".");
    const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString()) as Record<string, unknown>;
    const { typ, alg, jwk } = read(header) as { typ: string; alg: string; jwk: { kty: string; crv: string; x: string } };
    const { htm, htu, iat, jti, ath } = read(claims) as { htm: string; htu: string; iat: number; jti: string; ath?: string };
    const token = request.headers.authorization?.replace(/^DPoP /, "");
    const good = typ === "dpop+jwt" && alg === "EdDSA" && Object.keys(jwk).sort().join() === "crv,kty,x"
      && verify(null, Buffer.from(header + "." + claims), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(signature, "base64url"))
      && htm === request.method && htu === origin + request.url && /^[\x21-\x7e]{16,128}$/.test(jti) && !proofs.has(jti)
      && Math.abs(iat * 1000 - Date.now() - clockOffsetMs) <= proofSkewMs
      && ath === (token && createHash("sha256").update(token).digest("base64url"));
    if (!good) return undefined;
    proofs.add(jti);
    return { id: deviceId(jwk.x), publicKey: jwk.x, token };
  }

  function answer(method: string, path: string, self: { id: string; publicKey: string }, body: string): unknown {
    if (path === "/oauth/token") {
      const access = "access-" + randomBytes(8).toString("hex");
      tokens.set(access, self.id);
      return { access_token: access, token_type: "DPoP", expires_in: accessSeconds, product: "pwragent",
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
    if (path === "/v1/usage") {
      return { limits: { relayBytesPerMonth: 20_000_000_000 }, devices: devices.size, sessions: rooms.size,
        relay: { month: "2026-12", bytes: 0, reserved: 0 }, turn: { day: "2026-12-24", issued: 0, bytesMeasured: false } };
    }
    if (path === "/v1/devices") return { devices: [...devices.keys()].map(id => view(id, self.id)) };
    if (path === "/v1/sessions") {
      const { targetDeviceId, capabilities } = JSON.parse(body) as { targetDeviceId: string; capabilities: string[] };
      if (!named(capabilities)) return undefined;
      if (!view(targetDeviceId, self.id).online) return { refused: { status: 409, error: "device_offline" } };
      const room: Room = { id: randomBytes(16).toString("hex"), viewer: self.id, host: targetDeviceId, state: "pending",
        requested: capabilities, granted: [], createdAt: Date.now(), endedReason: null, sockets: new Map(), frames: 0, marked: new Set() };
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
      return { url: `${((self.id === room.viewer ? relayAt : undefined) ?? origin).replace("http", "ws")}/relay/${room.id}`, ticket: self.id, ticketExpiresAt: Date.now() + 60_000,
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
      if (url === "/oauth/revoke") {
        const id = new URLSearchParams(body).get("token")?.replace(/^refresh-/, "");
        for (const [token, device] of tokens) if (device === id) tokens.delete(token);
        for (const room of rooms.values()) if (room.viewer === id || room.host === id) end(room, "revoked");
        return reply(200, {});
      }
      const self = caller(request);
      if (!self) return reply(401, { error: "invalid_dpop_proof", serverTime: Date.now() + clockOffsetMs });
      if (url !== "/oauth/token" && tokens.get(self.token ?? "") !== self.id) return reply(401, { error: "invalid_token" });
      const failure = failures.get(`${method} ${url}`)?.shift();
      if (failure) return reply(failure.status, { error: failure.error });
      const result = answer(method, url, self, body) as { refused?: { status: number; error: string } } | undefined;
      if (result?.refused) return reply(result.refused.status, { error: result.refused.error });
      if (lose?.(`${method} ${url}`, self.id)) return void response.destroy();
      reply(result ? 200 : 404, result ?? { error: "not_found" });
    });
  });
  web.on("upgrade", (request, socket, head) => {
    const { url = "" } = request;
    // As the service does. A ticket ends with its session.
    socket.on("error", () => {});
    if (rooms.get(url.slice(7))?.state === "ended") return socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    sockets.handleUpgrade(request, socket, head, connection => {
      connection.on("error", () => {});
      if (!url.startsWith("/relay/")) {
        const { id } = caller(request)!;
        online.set(id, connection);
        connection.on("close", () => { if (online.get(id) === connection) online.delete(id); });
        connection.on("message", () => connection.send("pong"));
        return connection.send(JSON.stringify({ type: "hello", deviceId: id, contract: 1 }));
      }
      const room = rooms.get(url.slice(7))!;
      const self = request.headers["sec-websocket-protocol"]!.split("pwrconnect-ticket.")[1];
      const other = self === room.host ? room.viewer : room.host;
      const peer = () => room.sockets.get(other);
      const pass = (data: Buffer | string, binary = false) => {
        const send = () => { peer()?.send(data, { binary }); };
        if (relayLagMs) setTimeout(send, relayLagMs); else send();
      };
      room.sockets.set(self, connection);
      connection.on("message", (data, binary) => {
        if (binary) {
          const bytes = data as Buffer;
          room.frames++;
          if (bytes.length === 1 && bytes[0] === 1) room.marked.add(self);
          pass(bytes, true);
        } else connection.send("pong");
      });
      connection.on("close", () => {
        room.sockets.delete(self);
        pass(JSON.stringify({ type: "peer", present: false }));
      });
      connection.send(JSON.stringify({ type: "peer", present: peer() !== undefined }));
      peer()?.send(JSON.stringify({ type: "peer", present: true }));
    });
  });
  await new Promise<void>(resolve => web.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;

  /** Where the browser goes when the person has said yes. */
  const callback = (authorizeUrl: string) => {
    const { redirect_uri, state } = Object.fromEntries(new URL(authorizeUrl).searchParams);
    return `${redirect_uri}?${new URLSearchParams({ state, iss: origin, code: "code" })}`;
  };

  return {
    origin, requests, refusals, failures, workspace,
    /** How far this service's clock is ahead of this computer's. */
    set clockOffset(ms: number) { clockOffsetMs = ms; },
    set accessSeconds(seconds: number) { accessSeconds = seconds; },
    /** Reports every device as online, also one that just lost its connection. */
    set keepOnline(on: boolean) { keepOnline = on; },
    /** Names the asking side a relay at another address, as a service that turned bad could. */
    set relayAt(address: string | undefined) { relayAt = address; },
    /** Makes the relay slower than a direct link. */
    set relayLagMs(ms: number) { relayLagMs = ms; },
    /** Drops the connection in place of an answer to these requests, which were carried out. */
    set lose(when: ((request: string, device: string) => boolean) | undefined) { lose = when; },
    /** Forgets the access tokens of one device. */
    dropTokens: (id: string) => { for (const [token, device] of tokens) if (device === id) tokens.delete(token); },
    get online() { return online.size; },
    get rooms() { return [...rooms.values()]; },
    /** Finishes a sign-in as the operator's browser would. */
    approve: async (authorizeUrl: string) => (await fetch(callback(authorizeUrl), { redirect: "manual" })).status,
    callback,
    /** What the service does when someone removes a device or a session. */
    end: (reason: EndReason) => { for (const room of rooms.values()) end(room, reason); },
    async stop() {
      for (const socket of sockets.clients) socket.terminate();
      web.closeAllConnections();
      await new Promise(resolve => web.close(resolve));
    },
  };
}
