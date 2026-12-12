import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import tls from "node:tls";
import { redactOutpostModelProxyPath } from "@pwragent/shared/outpost-model-proxy";

const HTTP_HOP_HEADERS = new Set([
  "host",
  "authorization",
  "x-api-key",
  "connection",
  "proxy-authorization",
  "proxy-connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
]);

const WS_HOP_HEADERS = new Set([
  "host",
  "authorization",
  "x-api-key",
  "connection",
  "proxy-authorization",
  "proxy-connection",
  "keep-alive",
  "te",
  "trailer",
]);

export type ActiveOutpostProxyRoute = {
  id: string;
  authorizedPeerId: string;
  upstreamUrl: string;
  target: URL;
  connectHost: string;
  upstreamBase: string;
  secure: boolean;
  upstreamPort: number;
  apiKey: string;
  placeholder: string;
  placeholderEncoded: string;
  placeholderBuffer: Buffer;
};

export type OutpostProxyPeerAuthorization = {
  authorized: boolean;
  code?: "peer_not_enrolled" | "peer_revoked";
};

export type OutpostProxyLogFn = (
  event: string,
  fields: Record<string, string | number | boolean | undefined>,
) => void;

export type OutpostProxyActivityHooks = {
  onRequestForwarded?: (proxyId: string, statusCode: number) => void;
  onRequestRejected?: (proxyId: string | undefined, reason: string) => void;
};

export function createActiveOutpostProxyRoute(input: {
  id: string;
  authorizedPeerId: string;
  upstreamUrl: string;
  apiKey: string;
  placeholder: string;
}): ActiveOutpostProxyRoute {
  const target = new URL(input.upstreamUrl);
  const secure = target.protocol === "https:";
  return {
    id: input.id,
    authorizedPeerId: input.authorizedPeerId,
    upstreamUrl: input.upstreamUrl,
    target,
    connectHost: target.hostname.replace(/^\[|\]$/gu, ""),
    upstreamBase: target.pathname.replace(/\/+$/u, ""),
    secure,
    upstreamPort: Number(target.port || (secure ? 443 : 80)),
    apiKey: input.apiKey,
    placeholder: input.placeholder,
    placeholderEncoded: encodeURIComponent(input.placeholder),
    placeholderBuffer: Buffer.from(input.placeholder, "utf8"),
  };
}

/**
 * Match an incoming proxy path against active routes using constant-time
 * placeholder comparison and strict path-traversal rejection.
 *
 * `/<placeholder>/v1/responses?x=1` maps to `<upstreamBase>/responses?x=1`.
 * Returns `undefined` when no route matches or any path segment could escape
 * the configured upstream base.
 */
export function matchOutpostModelProxyRoute(
  rawUrl: string | undefined,
  routes: readonly ActiveOutpostProxyRoute[],
): { route: ActiveOutpostProxyRoute; upstreamPath: string } | undefined {
  if (!rawUrl || /[\r\n\0]/u.test(rawUrl)) return undefined;
  const match = /^\/([^/?#]+)(\/v1)?(\/[^?#]*)?(\?.*)?$/u.exec(rawUrl);
  if (!match) return undefined;
  let token: string;
  try {
    token = decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
  const tokenBuffer = Buffer.from(token, "utf8");
  // Constant-time scan over every route without early exit.
  let matchedRoute: ActiveOutpostProxyRoute | undefined;
  for (const route of routes) {
    if (
      tokenBuffer.length === route.placeholderBuffer.length
      && timingSafeEqual(tokenBuffer, route.placeholderBuffer)
    ) {
      matchedRoute = route;
    }
  }
  if (!matchedRoute) return undefined;

  const rest = match[3] || "";
  const segments = rest.split("/");
  if (segments.some((segment) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    return (
      decoded === ".."
      || decoded === "."
      || decoded.includes("/")
      || decoded.includes("\\")
    );
  })) {
    return undefined;
  }
  const basePath = `${matchedRoute.upstreamBase}${rest}` || "/";
  return {
    route: matchedRoute,
    upstreamPath: `${basePath}${match[4] || ""}`,
  };
}

function collectConnectionHopHeaders(
  connectionHeader: string | string[] | undefined,
): Set<string> {
  const nominated = new Set<string>();
  if (!connectionHeader) return nominated;
  const rawValues = Array.isArray(connectionHeader) ? connectionHeader : [connectionHeader];
  for (const raw of rawValues) {
    for (const token of raw.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized) nominated.add(normalized);
    }
  }
  return nominated;
}

function buildForwardHeaders(
  incoming: http.IncomingHttpHeaders,
  route: ActiveOutpostProxyRoute,
  forUpgrade: boolean,
): Record<string, string | string[]> {
  const blocked = forUpgrade ? WS_HOP_HEADERS : HTTP_HOP_HEADERS;
  const nominated = collectConnectionHopHeaders(incoming.connection);
  if (forUpgrade) {
    // Preserve `Upgrade` for WebSocket handshakes even though clients send
    // `Connection: Upgrade`.
    nominated.delete("upgrade");
  }
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (!blocked.has(lower) && !nominated.has(lower)) {
      out[name] = value;
    }
  }
  out.host = route.target.host;
  out.authorization = `Bearer ${route.apiKey}`;
  if (forUpgrade) {
    out.connection = "Upgrade";
  }
  return out;
}

export class OutpostModelProxyListener {
  private readonly server: http.Server;
  private routes: readonly ActiveOutpostProxyRoute[];
  private readonly activeSocketsByProxy = new Map<string, Set<net.Socket>>();
  private readonly activeHttpTeardownsByProxy = new Map<string, Set<() => void>>();
  private boundPortValue: number | undefined;
  private closed = false;
  private readonly handleServerError = (error: NodeJS.ErrnoException) => {
    this.emitLog("server_error", {
      listenHost: this.listenHost,
      listenPort: this.boundPortValue ?? this.listenPort,
      error: error.code || error.message,
    });
  };

  constructor(
    private readonly listenHost: string,
    private readonly listenPort: number,
    initialRoutes: readonly ActiveOutpostProxyRoute[],
    private readonly options: {
      authorizePeer: (peerId: string) => OutpostProxyPeerAuthorization;
      log: OutpostProxyLogFn;
      activity?: OutpostProxyActivityHooks;
    },
  ) {
    this.routes = initialRoutes;
    this.server = http.createServer((req, res) => this.handleHttpRequest(req, res));
    this.server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket as net.Socket, head);
    });
  }

  get boundPort(): number | undefined {
    return this.boundPortValue;
  }

  start(): Promise<{ boundPort: number }> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off("error", onError);
        this.server.on("error", this.handleServerError);
        const address = this.server.address() as AddressInfo | null;
        this.boundPortValue = address?.port ?? this.listenPort;
        this.emitLog("listening", {
          listenHost: this.listenHost,
          listenPort: this.boundPortValue,
          routeCount: this.routes.length,
        });
        resolve({ boundPort: this.boundPortValue });
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.listenPort, this.listenHost);
    });
  }

  retainRoutes(allowed: (route: ActiveOutpostProxyRoute) => boolean): void {
    const retained = this.routes.filter(allowed);
    if (retained.length !== this.routes.length) this.updateRoutes(retained);
  }

  updateRoutes(nextRoutes: readonly ActiveOutpostProxyRoute[]): void {
    const previousById = new Map(this.routes.map((route) => [route.id, route]));
    const nextById = new Map(nextRoutes.map((route) => [route.id, route]));
    this.routes = nextRoutes;

    // Tear down active upgraded sockets for removed routes or routes whose
    // identity/authorization/credentials changed.
    for (const [id, previous] of previousById) {
      const next = nextById.get(id);
      const changed =
        !next
        || next.authorizedPeerId !== previous.authorizedPeerId
        || next.upstreamUrl !== previous.upstreamUrl
        || next.apiKey !== previous.apiKey
        || next.placeholderBuffer.length !== previous.placeholderBuffer.length
        || !timingSafeEqual(next.placeholderBuffer, previous.placeholderBuffer);
      if (changed) {
        this.destroyProxySockets(id);
      }
    }
  }

  destroyProxySockets(proxyId: string): void {
    const sockets = this.activeSocketsByProxy.get(proxyId);
    if (sockets) {
      for (const socket of [...sockets]) {
        socket.destroy();
      }
      sockets.clear();
      this.activeSocketsByProxy.delete(proxyId);
    }
    const teardowns = this.activeHttpTeardownsByProxy.get(proxyId);
    if (teardowns) {
      for (const teardown of [...teardowns]) {
        teardown();
      }
      teardowns.clear();
      this.activeHttpTeardownsByProxy.delete(proxyId);
    }
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const activeProxyIds = new Set<string>([
      ...this.activeSocketsByProxy.keys(),
      ...this.activeHttpTeardownsByProxy.keys(),
    ]);
    for (const proxyId of activeProxyIds) {
      this.destroyProxySockets(proxyId);
    }
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    this.server.off("error", this.handleServerError);
    this.boundPortValue = undefined;
  }

  private trackSocket(proxyId: string, socket: net.Socket): () => void {
    let set = this.activeSocketsByProxy.get(proxyId);
    if (!set) {
      set = new Set();
      this.activeSocketsByProxy.set(proxyId, set);
    }
    set.add(socket);
    return () => {
      const existing = this.activeSocketsByProxy.get(proxyId);
      if (!existing) return;
      existing.delete(socket);
      if (existing.size === 0) this.activeSocketsByProxy.delete(proxyId);
    };
  }

  private trackHttpTeardown(proxyId: string, teardown: () => void): () => void {
    let set = this.activeHttpTeardownsByProxy.get(proxyId);
    if (!set) {
      set = new Set();
      this.activeHttpTeardownsByProxy.set(proxyId, set);
    }
    set.add(teardown);
    return () => {
      const existing = this.activeHttpTeardownsByProxy.get(proxyId);
      if (!existing) return;
      existing.delete(teardown);
      if (existing.size === 0) this.activeHttpTeardownsByProxy.delete(proxyId);
    };
  }

  private redactLogValue(value: string): string {
    let scrubbed = value;
    for (const route of this.routes) {
      if (route.apiKey && scrubbed.includes(route.apiKey)) {
        scrubbed = scrubbed.split(route.apiKey).join("<redacted-key>");
      }
      if (route.placeholder && scrubbed.includes(route.placeholder)) {
        scrubbed = scrubbed.split(route.placeholder).join("<token>");
      }
      if (route.placeholderEncoded && scrubbed.includes(route.placeholderEncoded)) {
        scrubbed = scrubbed.split(route.placeholderEncoded).join("<token>");
      }
    }
    return scrubbed;
  }

  private emitLog(
    event: string,
    fields: Record<string, string | number | boolean | undefined>,
  ): void {
    const sanitized: Record<string, string | number | boolean | undefined> = {};
    for (const [key, value] of Object.entries(fields)) {
      sanitized[key] = typeof value === "string" ? this.redactLogValue(value) : value;
    }
    this.options.log(event, sanitized);
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const matched = matchOutpostModelProxyRoute(req.url, this.routes);
    if (!matched) {
      this.options.activity?.onRequestRejected?.(undefined, "bad_placeholder_or_path");
      this.emitLog("rejected", {
        reason: "bad_placeholder_or_path",
        method: req.method,
        path: redactOutpostModelProxyPath(req.url),
        from: req.socket.remoteAddress,
      });
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Rejected by the model key proxy." } }));
      return;
    }

    const { route, upstreamPath } = matched;
    const auth = this.options.authorizePeer(route.authorizedPeerId);
    if (!auth.authorized) {
      const reason = auth.code ?? "peer_not_authorized";
      this.options.activity?.onRequestRejected?.(route.id, reason);
      this.emitLog("rejected", {
        proxyId: route.id,
        reason,
        method: req.method,
        path: redactOutpostModelProxyPath(req.url),
        from: req.socket.remoteAddress,
      });
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Rejected by the model key proxy." } }));
      return;
    }

    const started = Date.now();
    let bytesIn = 0;
    let bytesOut = 0;
    let tornDown = false;
    let activeUpstreamRes: http.IncomingMessage | undefined;
    const outgoing = (route.secure ? https : http).request(
      {
        host: route.connectHost,
        port: route.upstreamPort,
        method: req.method,
        path: upstreamPath,
        headers: buildForwardHeaders(req.headers, route, false),
      },
      (upstreamRes) => {
        if (tornDown) {
          upstreamRes.destroy();
          return;
        }
        activeUpstreamRes = upstreamRes;
        const statusCode = upstreamRes.statusCode || 502;
        res.writeHead(statusCode, upstreamRes.headers);
        upstreamRes.on("data", (chunk: Buffer) => {
          bytesOut += chunk.length;
        });
        // A stream the upstream broke must reach the client broken so Codex
        // retries instead of hanging or treating a truncated stream as complete.
        upstreamRes.on("close", () => {
          untrackHttp();
          if (tornDown || upstreamRes.complete) return;
          this.emitLog("upstream_error", {
            proxyId: route.id,
            path: upstreamPath,
            error: "response incomplete",
          });
          res.destroy();
        });
        upstreamRes.pipe(res);
        upstreamRes.on("end", () => {
          untrackHttp();
          if (tornDown) return;
          this.options.activity?.onRequestForwarded?.(route.id, statusCode);
          this.emitLog("request", {
            proxyId: route.id,
            method: req.method,
            path: upstreamPath,
            status: statusCode,
            bytesIn,
            bytesOut,
            ms: Date.now() - started,
          });
        });
      },
    );

    const untrackHttp = this.trackHttpTeardown(route.id, () => {
      if (tornDown) return;
      tornDown = true;
      untrackHttp();
      activeUpstreamRes?.destroy();
      outgoing.destroy();
      if (!res.destroyed) res.destroy();
    });

    outgoing.on("error", (error: NodeJS.ErrnoException) => {
      untrackHttp();
      if (tornDown) return;
      this.emitLog("upstream_error", {
        proxyId: route.id,
        path: upstreamPath,
        error: error.code || error.message,
      });
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Upstream unreachable." } }));
    });

    req.on("data", (chunk: Buffer) => {
      bytesIn += chunk.length;
    });
    req.on("error", () => {
      untrackHttp();
      outgoing.destroy();
    });
    req.pipe(outgoing);
    res.on("finish", () => {
      untrackHttp();
    });
    res.on("close", () => {
      untrackHttp();
      if (!res.writableEnded) {
        outgoing.destroy();
      }
    });
  }

  private handleUpgrade(
    req: http.IncomingMessage,
    socket: net.Socket,
    head: Buffer,
  ): void {
    const rejectUpgrade = (proxyId: string | undefined, reason: string) => {
      this.options.activity?.onRequestRejected?.(proxyId, reason);
      this.emitLog("rejected", {
        ...(proxyId ? { proxyId } : {}),
        reason,
        method: "UPGRADE",
        path: redactOutpostModelProxyPath(req.url),
        from: req.socket.remoteAddress,
      });
      // Drain buffered client bytes so its FIN arrives and the socket closes
      // promptly instead of leaking descriptors on rejected upgrades.
      socket.on("error", () => socket.destroy());
      socket.setTimeout(10_000, () => socket.destroy());
      socket.resume();
      socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
    };

    const matched = matchOutpostModelProxyRoute(req.url, this.routes);
    if (!matched) {
      rejectUpgrade(undefined, "bad_placeholder_or_path");
      return;
    }

    const { route, upstreamPath } = matched;
    const auth = this.options.authorizePeer(route.authorizedPeerId);
    if (!auth.authorized) {
      rejectUpgrade(route.id, auth.code ?? "peer_not_authorized");
      return;
    }

    const headers = buildForwardHeaders(req.headers, route, true);
    const lines = [
      `${req.method} ${upstreamPath} HTTP/1.1`,
      ...Object.entries(headers).flatMap(([name, value]) =>
        (Array.isArray(value) ? value : [value]).map((item) => `${name}: ${item}`),
      ),
      "",
      "",
    ];
    const conn: net.Socket = route.secure
      ? tls.connect({
          host: route.connectHost,
          port: route.upstreamPort,
          servername: route.connectHost,
        })
      : net.connect({
          host: route.connectHost,
          port: route.upstreamPort,
        });

    const untrackClient = this.trackSocket(route.id, socket);
    const untrackUpstream = this.trackSocket(route.id, conn);
    let tornDown = false;
    const closeBoth = () => {
      if (tornDown) return;
      tornDown = true;
      untrackClient();
      untrackUpstream();
      conn.destroy();
      socket.destroy();
    };

    conn.once(route.secure ? "secureConnect" : "connect", () => {
      if (tornDown) return;
      conn.write(lines.join("\r\n"));
      if (head?.length) conn.write(head);
      conn.pipe(socket);
      socket.pipe(conn);
      this.options.activity?.onRequestForwarded?.(route.id, 101);
      this.emitLog("websocket_open", {
        proxyId: route.id,
        path: upstreamPath,
      });
    });

    conn.on("error", (error: NodeJS.ErrnoException) => {
      this.emitLog("upstream_error", {
        proxyId: route.id,
        path: upstreamPath,
        error: error.code || error.message,
      });
      closeBoth();
    });
    socket.on("error", closeBoth);
    conn.on("close", closeBoth);
    socket.on("close", closeBoth);
  }
}
