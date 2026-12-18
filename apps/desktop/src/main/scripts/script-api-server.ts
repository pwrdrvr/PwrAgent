import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { verifyToken, type ScriptObjectsPort, type StoredEndpoint } from "@pwragent/owner-core/script-services";
import type { ScriptData } from "@pwragent/shared/scripts";
import { validScriptData } from "./script-bridge";

type Invoke = (endpoint: StoredEndpoint, args: ScriptData, signal: AbortSignal) => Promise<unknown>;

/** Dedicated loopback socket. No MCP session, remote viewer, webhook or tunnel routes. */
export class ScriptApiServer {
  private server?: Server;
  private binding?: Promise<number>;

  constructor(private readonly store: ScriptObjectsPort, private readonly invoke: Invoke) {}

  start(port: number): Promise<number> {
    if (this.binding) return this.binding;
    const server = this.server = createServer({
      requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192,
    }, (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Connection", "close");
      void this.route(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(400);
        res.end();
      });
    });
    server.maxConnections = 32;
    server.maxRequestsPerSocket = 1;
    server.on("clientError", (_error, socket) => socket.destroy());
    this.binding = new Promise<number>((resolve, reject) => {
      server.once("close", () => reject(new Error("Script API listener stopped")));
      server.on("error", () => {
        if (this.server === server) this.stop();
        reject(new Error("Script API listener unavailable"));
      });
      server.listen(port, "127.0.0.1", () => {
        const bound = server.address();
        if (this.server !== server || !bound || typeof bound === "string" || bound.address !== "127.0.0.1") {
          server.close();
          reject(new Error("Script API listener unavailable"));
          return;
        }
        server.unref();
        resolve(bound.port);
      });
    });
    return this.binding;
  }

  stop() {
    const server = this.server;
    this.server = undefined;
    this.binding = undefined;
    server?.close();
    server?.closeAllConnections();
  }

  private async route(req: IncomingMessage, res: ServerResponse) {
    const { headers, socket } = req;
    const id = /^\/script-apis\/([a-f0-9-]{36})$/.exec(req.url ?? "")?.[1];
    if (!id || req.method !== "POST" || socket.remoteAddress !== "127.0.0.1"
      || headers.host !== "127.0.0.1:" + socket.localPort || headers.origin !== undefined
      || headers["content-encoding"] || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(headers["content-type"] ?? "")) {
      res.writeHead(404).end();
      return;
    }
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(headers.authorization ?? "")?.[1];
    const entry = token && req.headersDistinct.authorization?.length === 1 ? this.store.endpoint(id) : undefined;
    if (!token || !verifyToken(entry, token) || entry.port !== socket.localPort) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 32_768) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const args = JSON.parse(body);
    if (!args || typeof args !== "object" || Array.isArray(args) || !validScriptData(args)) {
      res.writeHead(400).end();
      return;
    }
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    if (res.destroyed) return;
    const value = await this.invoke(entry, args, controller.signal);
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ value }));
  }
}
