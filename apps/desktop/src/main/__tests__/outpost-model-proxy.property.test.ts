import { createHash } from "node:crypto";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createActiveOutpostProxyRoute,
  matchOutpostModelProxyRoute,
  OutpostModelProxyListener,
} from "../federation/outpost-model-proxy-server";

const PLACEHOLDER = "ph_host0123456789abcdef";
const API_KEY = "real-host-key-never-exposed";
const AUTHORIZED_PEER = "4f9b407d-2bb9-4893-9b98-28b88952a3de";
const UPSTREAM_BASE = "/provider/v1";

type Seen = { url: string; authorization?: string; apiKeyHeader?: string };

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: http.Server | undefined): Promise<void> {
  return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
}

const SEGMENTS = [
  "responses", "models", "v1", "a", "", ".", "..", "%2e", "%2E%2e", ".%2e", "%2f", "%2F",
  "%5c", "%", "%zz", "x%2f..", PLACEHOLDER,
];
const TOKENS = [
  PLACEHOLDER, `${PLACEHOLDER}x`, PLACEHOLDER.slice(1), "wrong",
  "%70h_host0123456789abcdef", "%", "..",
];

function decodesTo(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

describe("host in-process OutpostModelProxyListener", () => {
  let upstream: http.Server;
  let listener: OutpostModelProxyListener;
  let proxyPort = 0;
  let peerAuthorized = true;
  const seen: Seen[] = [];
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      seen.push({
        url: req.url ?? "",
        authorization: req.headers.authorization,
        apiKeyHeader: req.headers["x-api-key"] as string | undefined,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const upstreamPort = await listen(upstream);
    const route = createActiveOutpostProxyRoute({
      id: "refuseless",
      authorizedPeerId: AUTHORIZED_PEER,
      upstreamUrl: `http://127.0.0.1:${upstreamPort}${UPSTREAM_BASE}`,
      apiKey: API_KEY,
      placeholder: PLACEHOLDER,
    });
    listener = new OutpostModelProxyListener("127.0.0.1", 0, [route], {
      authorizePeer: (peerId) =>
        peerId === AUTHORIZED_PEER && peerAuthorized
          ? { authorized: true }
          : { authorized: false, code: "peer_revoked" },
      log: (event, fields) => {
        logs.push({ event, fields });
      },
    });
    ({ boundPort: proxyPort } = await listener.start());
  });

  afterAll(async () => {
    await listener.stop();
    await close(upstream);
  });

  function send(rawPath: string, headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: proxyPort, method: "GET", path: rawPath, headers, agent: false },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  it("enforces placeholder, path confinement, peer authorization, key injection, and redacted logs", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...TOKENS),
        fc.boolean(),
        fc.array(fc.constantFrom(...SEGMENTS), { maxLength: 4 }),
        fc.constantFrom("", "?stream=true", "?a=..%2f"),
        fc.constantFrom<Record<string, string>>(
          {},
          { authorization: "Bearer client-supplied" },
          { "x-api-key": "client-supplied" },
        ),
        fc.boolean(),
        async (token, withV1, segments, query, clientHeaders, authorized) => {
          peerAuthorized = authorized;
          const rest = segments.map((segment) => `/${segment}`).join("");
          const rawPath = `/${token}${withV1 ? "/v1" : ""}${rest}${query}`;
          const before = seen.length;
          const status = await send(rawPath, clientHeaders);
          const forwarded = seen.slice(before);

          const tokenMatches = decodesTo(token) === PLACEHOLDER;
          const plainPath = segments.every((segment) => {
            const decoded = decodesTo(segment);
            return decoded !== undefined
              && decoded !== "." && decoded !== ".."
              && !decoded.includes("/") && !decoded.includes("\\");
          });

          if (!tokenMatches || !plainPath || !authorized) {
            expect(status).toBe(403);
            expect(forwarded).toEqual([]);
            return;
          }

          expect(status).toBe(200);
          expect(forwarded).toHaveLength(1);
          const [request] = forwarded;
          const resolved = new URL(request.url, "http://upstream.invalid").pathname;
          expect(resolved === UPSTREAM_BASE || resolved.startsWith(`${UPSTREAM_BASE}/`)).toBe(true);
          const afterToken = `${withV1 ? "/v1" : ""}${rest}`;
          const leadingV1 = afterToken === "/v1" || afterToken.startsWith("/v1/");
          expect(request.url).toBe(`${UPSTREAM_BASE}${leadingV1 ? afterToken.slice(3) : afterToken}${query}`);
          expect(request.authorization).toBe(`Bearer ${API_KEY}`);
          expect(request.apiKeyHeader).toBeUndefined();
        },
      ),
      { numRuns: 100 },
    );

    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(API_KEY);
    expect(serializedLogs).not.toContain(PLACEHOLDER);
  });

  it("scrubs active placeholders and API keys even when echoed in later path segments or query strings", async () => {
    peerAuthorized = true;
    const startLogCount = logs.length;
    const statusRejected = await send(`/wrong/%2e/v1/${PLACEHOLDER}?q=${encodeURIComponent(PLACEHOLDER)}`, {});
    expect(statusRejected).toBe(403);
    const statusForwarded = await send(`/${PLACEHOLDER}/v1/responses?echo=${PLACEHOLDER}`, {});
    expect(statusForwarded).toBe(200);
    const serialized = JSON.stringify(logs.slice(startLogCount));
    expect(serialized).not.toContain(PLACEHOLDER);
    expect(serialized).not.toContain(encodeURIComponent(PLACEHOLDER));
    expect(serialized).not.toContain(API_KEY);
  });

  it("normalizes empty upstream paths to '/' for root-path upstreams and rejects control characters", () => {
    const rootRoute = createActiveOutpostProxyRoute({
      id: "root-upstream",
      authorizedPeerId: AUTHORIZED_PEER,
      upstreamUrl: "https://api.example.com",
      apiKey: API_KEY,
      placeholder: PLACEHOLDER,
    });
    expect(matchOutpostModelProxyRoute(`/${PLACEHOLDER}`, [rootRoute])?.upstreamPath).toBe("/");
    expect(matchOutpostModelProxyRoute(`/${PLACEHOLDER}/v1`, [rootRoute])?.upstreamPath).toBe("/");
    expect(matchOutpostModelProxyRoute(`/${PLACEHOLDER}/v1?ping=1`, [rootRoute])?.upstreamPath).toBe("/?ping=1");
    expect(matchOutpostModelProxyRoute(`/${PLACEHOLDER}/v1/responses`, [rootRoute])?.upstreamPath).toBe("/responses");
    expect(matchOutpostModelProxyRoute(`/${PLACEHOLDER}/v1/responses\r\nX-Injected: 1`, [rootRoute])).toBeUndefined();
    expect(matchOutpostModelProxyRoute(`/${PLACEHOLDER}/v1/responses\0`, [rootRoute])).toBeUndefined();
  });

  it("strips RFC 7230 Connection-nominated hop-by-hop headers before forwarding upstream", async () => {
    peerAuthorized = true;
    const seenHeaders: http.IncomingHttpHeaders[] = [];
    const headerUpstream = http.createServer((req, res) => {
      seenHeaders.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const headerUpstreamPort = await listen(headerUpstream);
    const headerListener = new OutpostModelProxyListener(
      "127.0.0.1",
      0,
      [
        createActiveOutpostProxyRoute({
          id: "hop-test",
          authorizedPeerId: AUTHORIZED_PEER,
          upstreamUrl: `http://127.0.0.1:${headerUpstreamPort}`,
          apiKey: API_KEY,
          placeholder: PLACEHOLDER,
        }),
      ],
      {
        authorizePeer: () => ({ authorized: true }),
        log: () => {},
      },
    );
    const { boundPort } = await headerListener.start();
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: boundPort,
            method: "GET",
            path: `/${PLACEHOLDER}/v1`,
            headers: {
              connection: "keep-alive, x-secret-hop, x-other-hop",
              "x-secret-hop": "must-not-forward",
              "x-other-hop": "also-strip",
              "x-keep-me": "forwarded",
            },
            agent: false,
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(status).toBe(200);
      expect(seenHeaders).toHaveLength(1);
      expect(seenHeaders[0]!["x-secret-hop"]).toBeUndefined();
      expect(seenHeaders[0]!["x-other-hop"]).toBeUndefined();
      expect(seenHeaders[0]!["x-keep-me"]).toBe("forwarded");
      expect(seenHeaders[0]!.authorization).toBe(`Bearer ${API_KEY}`);
    } finally {
      await headerListener.stop();
      await close(headerUpstream);
    }
  });
});

describe("host OutpostModelProxyListener streaming and WebSocket teardown", () => {
  let wsUpstream: http.Server;
  let listener: OutpostModelProxyListener;
  let proxyPort = 0;
  let upstreamClosed = Promise.resolve();
  let authorized = true;

  beforeAll(async () => {
    wsUpstream = http.createServer((req, res) => {
      const params = new URL(req.url ?? "/", "http://upstream.invalid").searchParams;
      if (params.has("sse")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        res.write("data: chunk-0\n\n");
        if (params.get("finish") === "1") res.end();
        else setTimeout(() => res.socket?.destroy(), 15);
        return;
      }
      res.writeHead(426);
      res.end();
    });
    wsUpstream.on("upgrade", (req, socket) => {
      upstreamClosed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
      socket.on("error", () => {});
      socket.on("end", () => socket.end());
      const accept = createHash("sha1")
        .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n"
        + `sec-websocket-accept: ${accept}\r\n\r\n`,
      );
      socket.write("hello-ws");
    });
    const upstreamPort = await listen(wsUpstream);
    const route = createActiveOutpostProxyRoute({
      id: "refuseless",
      authorizedPeerId: AUTHORIZED_PEER,
      upstreamUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      apiKey: API_KEY,
      placeholder: PLACEHOLDER,
    });
    listener = new OutpostModelProxyListener("127.0.0.1", 0, [route], {
      authorizePeer: () => (authorized ? { authorized: true } : { authorized: false, code: "peer_revoked" }),
      log: () => {},
    });
    ({ boundPort: proxyPort } = await listener.start());
  });

  afterAll(async () => {
    await listener.stop();
    wsUpstream.closeAllConnections();
    await close(wsUpstream);
  });

  it("propagates broken SSE streams so Codex retries instead of treating truncation as complete", async () => {
    const runStream = (finish: boolean) =>
      new Promise<"end" | "broken">((resolve) => {
        http.get(
          {
            host: "127.0.0.1",
            port: proxyPort,
            path: `/${PLACEHOLDER}/v1/responses?sse=1&finish=${finish ? 1 : 0}`,
            agent: false,
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.complete ? "end" : "broken"));
            res.on("aborted", () => resolve("broken"));
            res.on("error", () => resolve("broken"));
          },
        ).on("error", () => resolve("broken"));
      });

    expect(await runStream(true)).toBe("end");
    expect(await runStream(false)).toBe("broken");
  });

  it("terminates active WebSocket connections immediately when the route is revoked or removed", async () => {
    authorized = true;
    const socket = net.connect(proxyPort, "127.0.0.1");
    let received = "";
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    const upgraded = new Promise<void>((resolve, reject) => {
      socket.on("error", reject);
      socket.on("connect", () => {
        socket.write([
          `GET /${PLACEHOLDER}/v1/responses HTTP/1.1`,
          "host: proxy.invalid",
          "upgrade: websocket",
          "connection: Upgrade",
          "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version: 13",
          "",
          "",
        ].join("\r\n"));
      });
      socket.on("data", (chunk: Buffer) => {
        received += chunk.toString("latin1");
        if (received.includes("hello-ws")) resolve();
      });
    });

    await upgraded;
    expect(received).toContain("HTTP/1.1 101");

    // Removing the route (e.g. peer revoked) immediately destroys the active WS tunnel.
    listener.updateRoutes([]);
    await Promise.all([closed, upstreamClosed]);
  });

  it("terminates active HTTP/SSE streams immediately when the route is revoked or removed", async () => {
    let upstreamResClosed!: () => void;
    const upstreamClosedPromise = new Promise<void>((resolve) => {
      upstreamResClosed = resolve;
    });
    const sseUpstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      res.write("data: first-event\n\n");
      res.on("close", () => upstreamResClosed());
    });
    const upstreamPort = await listen(sseUpstream);
    const sseRoute = createActiveOutpostProxyRoute({
      id: "sse-revoke",
      authorizedPeerId: AUTHORIZED_PEER,
      upstreamUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      apiKey: API_KEY,
      placeholder: PLACEHOLDER,
    });
    const sseListener = new OutpostModelProxyListener("127.0.0.1", 0, [sseRoute], {
      authorizePeer: () => ({ authorized: true }),
      log: () => {},
    });
    const { boundPort } = await sseListener.start();
    try {
      const outcome = await new Promise<"aborted" | "clean-end">((resolve, reject) => {
        const req = http.get(
          {
            host: "127.0.0.1",
            port: boundPort,
            path: `/${PLACEHOLDER}/v1/responses`,
            agent: false,
          },
          (res) => {
            let resolved = false;
            const done = (value: "aborted" | "clean-end") => {
              if (resolved) return;
              resolved = true;
              resolve(value);
            };
            res.once("data", () => {
              // Revoke/remove the route mid-stream; both client and upstream must abort immediately.
              sseListener.updateRoutes([]);
            });
            res.on("aborted", () => done("aborted"));
            res.on("error", () => done("aborted"));
            res.on("close", () => done(res.complete ? "clean-end" : "aborted"));
          },
        );
        req.on("error", (err) => {
          // Connection reset after headers is expected when the proxy aborts the stream.
          if ((err as NodeJS.ErrnoException).code === "ECONNRESET") {
            resolve("aborted");
            return;
          }
          reject(err);
        });
      });

      expect(outcome).toBe("aborted");
      await upstreamClosedPromise;
    } finally {
      await sseListener.stop();
      sseUpstream.closeAllConnections();
      await close(sseUpstream);
    }
  });

  it("keeps a steady-state error listener on http.Server after bind and scrubs secrets from server_error logs", async () => {
    const serverLogs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const steadyListener = new OutpostModelProxyListener(
      "127.0.0.1",
      0,
      [
        createActiveOutpostProxyRoute({
          id: "steady",
          authorizedPeerId: AUTHORIZED_PEER,
          upstreamUrl: "http://127.0.0.1:9999/v1",
          apiKey: API_KEY,
          placeholder: PLACEHOLDER,
        }),
      ],
      {
        authorizePeer: () => ({ authorized: true }),
        log: (event, fields) => serverLogs.push({ event, fields }),
      },
    );
    await steadyListener.start();
    try {
      const server = (steadyListener as unknown as { server: http.Server }).server;
      expect(server.listenerCount("error")).toBeGreaterThan(0);
      expect(() => {
        server.emit("error", Object.assign(new Error(`accept error ${API_KEY} ${PLACEHOLDER}`), { code: "EMFILE" }));
      }).not.toThrow();
      const serialized = JSON.stringify(serverLogs);
      expect(serialized).toContain("server_error");
      expect(serialized).not.toContain(API_KEY);
      expect(serialized).not.toContain(PLACEHOLDER);
    } finally {
      await steadyListener.stop();
    }
  });
});
