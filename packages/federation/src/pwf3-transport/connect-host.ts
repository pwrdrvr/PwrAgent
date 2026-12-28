import { PWF3_CONNECT_NAVIGATION_VERSION, PWF3_CONNECT_PHONE_VERSION, PWF3_GIT_WORKSPACE_VERSION, Pwf3CoreFeature, Pwf3PeerRole, Pwf3ProfileId as Profile } from "@pwragent/shared/contracts/pwf3";
import { createServer, type IncomingMessage } from "node:http";
import { isResourceMethod } from "@pwragent/shared/contracts/pwf3-registry";
import { phoneExtras } from "@pwragent/shared/contracts/pwf3-phone";
import type { Duplex } from "node:stream";
import { Socket } from "node:net";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { accountId, connectKey, hostId, hostProof, type ConnectLink, type HostAction } from "../connect";
import type { Identity, Pin } from "../pwf3-crypto/index";
import { bindSocket, subprotocol } from "./ws-carrier";
import { enableSubscriptionRouting } from "./subscriptions";
import type { Options, Session } from "./session";

export interface ConnectDevice {
  key: string;
  until: number;
}

export class ComputerRemoved extends Error {}

export class ConnectService {
  constructor(readonly origin: string, readonly link: ConnectLink, readonly identity: Identity,
    private readonly request: typeof fetch = fetch) {
    if (!accountId.test(link.account) || !hostId.test(link.host) || new URL(origin).origin !== origin
      || !origin.startsWith("https://")) throw new Error("Invalid Connect registration");
  }

  private last = 0;

  async call(action: HostAction, signal: AbortSignal, port?: number) {
    const at = this.last = Math.max(Date.now(), this.last + 1);
    const signature = Buffer.from(this.identity.sign(hostProof(this.link, action, at, port))).toString("base64url");
    const response = await this.request(this.origin + "/host/" + action, {
      method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(action === "grants" ? 5000 : 30000)]),
      body: JSON.stringify({ account: this.link.account, host: this.link.host, at, port, signature }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 410) {
        if (action === "unlink") return {};
        throw new ComputerRemoved();
      }
      throw new Error("Connect service unavailable.");
    }
    return await response.json() as { devices?: ConnectDevice[]; hostname?: string; token?: string };
  }
}

export function allowedPins(devices: ConnectDevice[], now: number): Pin[] {
  if (!Array.isArray(devices) || devices.length > 64) throw new Error("Invalid device list");
  return devices.filter(device => connectKey.test(device.key) && Number.isSafeInteger(device.until)
    && device.until > now && device.until <= now + 180000).map(device => ({
    id: "device-" + device.key, key: Buffer.from(device.key, "base64url"), scopes: 3n,
  }));
}

export const federationSocketPath = "/v3/fed/ws";

export type ConnectHostOptions = {
  origin: string;
  identity: Identity;
  grants?: (signal: AbortSignal) => Promise<ConnectDevice[]>;
  local?: {
    pins: Options["pins"];
    pairing: () => boolean;
    observe: NonNullable<Options["observePairing"]>;
    subscribe: (refresh: () => void) => () => void;
  };
  handle: Options["handle"];
  dashboard?: boolean;
  historyWindow?: boolean;
  services?: boolean;
  connected?: (session: Session) => void;
  closed?: (session: Session) => void;
  signal: AbortSignal;
  refreshMs?: number;
};

/** `verified`: this carrier passed the Access check, or the PwrDrvr Connect check in `phone-relay.ts`. */
export function phoneOptions(options: ConnectHostOptions, pins: Options["pins"], verified = false): Options {
  const profiles = new Map<number, number>([
    [Profile.NAVIGATION, options.local ? PWF3_CONNECT_NAVIGATION_VERSION : 3], [Profile.THREADS_CORE, 1],
  ]);
  if (options.local) profiles.set(Profile.THREAD_TODOS, 1);
  const verifiedConnectIngress = verified && !!options.local;
  const dashboard = verifiedConnectIngress && !!options.dashboard;
  if (dashboard) profiles.set(Profile.CONNECT, PWF3_CONNECT_PHONE_VERSION);
  const window = dashboard && options.historyWindow;
  const services = dashboard && options.services;
  if (services) {
    profiles.set(Profile.THREADS_CORE, 2);
    profiles.set(Profile.WORKSPACE_GIT, PWF3_GIT_WORKSPACE_VERSION);
    profiles.set(Profile.REALTIME_PTY, 1);
  }
  return {
    // Only the verified dashboard ingress can name another owner.
    identity: options.identity, role: dashboard ? Pwf3PeerRole.dual : Pwf3PeerRole.owner, profiles, scopes: services ? 15n | phoneExtras : options.local ? 15n : 3n,
    features: Pwf3CoreFeature.CORE_NATIVE | Pwf3CoreFeature.CORE_RPC_CANCEL | (window ? Pwf3CoreFeature.CORE_HISTORY_WINDOW : 0n)
      | (services ? Pwf3CoreFeature.CORE_PHONE_OPERATIONS | Pwf3CoreFeature.CORE_STREAM_RELAY : 0n),
    supportsNative: method => method === "collection.read" || method === "thread.history" || (!!window && method === "thread.window")
      || method === "events.subscribe" || method === "thread.subscribe"
      || (!!options.local && (method === "command.dispatch" || method === "command.receipt"))
      || (!!services && (isResourceMethod(method) || method === "domain.read" || method === "relay.pty"))
      || (dashboard && (method === "connect.link" || method === "connect.image" || method === "connect.inbox" || method === "connect.voice")),
    pins, verifiedConnectIngress, directionalStreams: !!services,
    ready: !dashboard ? options.connected : session => {
      enableSubscriptionRouting(session);
      options.connected?.(session);
    },
    observePairing: options.local?.observe,
    now: () => performance.now(),
    async handle(frame, abort, active) {
      active.refresh();
      abort.throwIfAborted();
      const bulk = services && frame.lane === 5 && frame.frameType !== 1 && frame.streamId >= 0x40000000
        && !!(active.features & Pwf3CoreFeature.CORE_PHONE_OPERATIONS);
      const terminal = services && frame.lane === 4 && frame.streamId >= 0x40000000
        && (frame.frameType === 1 || frame.frameType === 2 || frame.frameType === 6)
        && !!(active.features & Pwf3CoreFeature.CORE_PHONE_OPERATIONS) && !!(active.features & Pwf3CoreFeature.CORE_STREAM_RELAY);
      if (frame.route || !(bulk || terminal || frame.lane === 3 || (frame.lane === 2 && frame.frameType === 1))) return active.close();
      await options.handle(frame, abort, active);
    },
  };
}

type Access = {
  hostname: string;
  verify: (request: IncomingMessage, token: string) => Promise<boolean>;
};

// Only the isolated workerd fixture uses the dedicated loopback server.
// The installed phone shares the gateway path with a separate Access-protected host.
export function createConnectRoute(options: ConnectHostOptions, access?: Access) {
  const { signal, origin } = options;
  signal.throwIfAborted();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65559, perMessageDeflate: false });
  const sessions = new Set<Session>();
  const upgrading = new Set<Socket>();
  let devices: ConnectDevice[] = [];
  let refresh: Promise<void> | undefined;
  let lastAttempt = -Infinity;
  const pins = options.local?.pins ?? (() => allowedPins(devices, Date.now()));
  const unsubscribe = options.local?.subscribe(() => {
    for (const session of sessions) session.refresh();
  });
  function update() {
    const grants = options.grants;
    if (options.local || !grants) return Promise.resolve();
    if (refresh) return refresh;
    if (performance.now() - lastAttempt < Math.min(options.refreshMs ?? 1000, 1000)) return Promise.resolve();
    lastAttempt = performance.now();
    refresh = Promise.resolve().then(() => grants(signal)).then(rows => {
      signal.throwIfAborted();
      allowedPins(rows, Date.now());
      devices = rows;
    }).catch(() => { devices = []; }).finally(() => {
      refresh = undefined;
      for (const session of sessions) session.refresh();
    });
    return refresh;
  }
  const timer = setInterval(() => {
    if (sessions.size) void update();
  }, options.refreshMs ?? 30000);
  let stopped = false;
  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    if (!(socket instanceof Socket) || stopped || signal.aborted || upgrading.size >= 32) return socket.destroy();
    upgrading.add(socket);
    socket.setTimeout(7000, () => socket.destroy());
    socket.once("close", () => upgrading.delete(socket));
    socket.on("error", () => socket.destroy());
    if (request.method !== "GET" || request.url !== federationSocketPath || request.headers["sec-websocket-protocol"] !== subprotocol
      || (request.headers.origin !== undefined && request.headers.origin !== origin
        && !(options.local && request.headers.origin === "file://")) || sessions.size >= 16) {
      socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
      return;
    }
    // An upgrade that arrives to pair may not outlast that pairing.
    const pairing = !!options.local?.pairing();
    const authorize = async () => {
      if (access) {
        const jwt = request.headers["cf-access-jwt-assertion"];
        if (request.headers.host !== access.hostname || typeof jwt !== "string" || !jwt
          || !await access.verify(request, jwt)) {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", () => socket.destroy());
          return;
        }
      }
      await update();
      // Behind Access, the last iPhone to be removed still learns that it was.
      const expected = pins().length || options.local?.pairing() || options.local && access && !pairing;
      if (stopped || signal.aborted || !expected || sessions.size >= 16 || socket.destroyed) return socket.destroy();
      socket.setTimeout(0);
      sockets.handleUpgrade(request, socket, head, ws => {
        // Set this only after Access verification.
        const session = bindSocket(ws, phoneOptions(options, pins, !!access));
        sessions.add(session);
        ws.once("close", () => {
          sessions.delete(session);
          options.closed?.(session);
        });
      });
    };
    void authorize().catch(() => socket.destroy());
  }
  const close = () => {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", close);
    unsubscribe?.();
    clearInterval(timer);
    for (const socket of upgrading) socket.destroy();
    for (const session of sessions) session.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
  };
  signal.addEventListener("abort", close, { once: true });
  return { upgrade, close };
}

export async function startConnectHost(options: ConnectHostOptions) {
  const { signal } = options;
  const route = createConnectRoute(options);
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5000, headersTimeout: 5000 },
    (_request, response) => response.writeHead(404).end());
  server.maxConnections = 32;
  server.on("upgrade", route.upgrade);
  const close = () => {
    route.close();
    server.close();
    server.closeAllConnections();
  };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    signal.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Connect listener unavailable");
    signal.addEventListener("abort", close, { once: true });
    return address.port;
  } catch (error) {
    close();
    throw error;
  }
}
