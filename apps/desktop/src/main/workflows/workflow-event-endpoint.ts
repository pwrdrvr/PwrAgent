import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { WorkflowActor } from "@pwragent/owner-core/workflow-graph-engine";
import type { WorkflowEventDelivery, WorkflowEventEndpoint } from "@pwragent/shared/workflow-event-catalog";
import { workflowCheck } from "@pwragent/shared/workflow-graph";
import { deliveries } from "./workflow-event-adapters";

const limit = 65536;
type Receive = (actor: WorkflowActor, event: WorkflowEventDelivery, current: () => boolean) => Promise<void>;
type Route = { path: string; key: Buffer; actor: WorkflowActor };

export function verifiedEvents(key: Buffer, headers: IncomingMessage["headers"], body: Buffer, now: number) {
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signature = headers["webhook-signature"];
  if (body.length > limit || typeof id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)
    || typeof timestamp !== "string" || !/^\d{10}$/.test(timestamp) || Math.abs(Math.floor(now / 1000) - Number(timestamp)) > 300
    || typeof signature !== "string" || !/^v1,[a-zA-Z0-9+/]{43}=$/.test(signature)) return;
  const expected = createHmac("sha256", key).update(id + "." + timestamp + ".").update(body).digest("base64");
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature.slice(3)))) return;
  return deliveries(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)), id);
}

// No persisted keys, discovery, remote binding or automatic listener on
// restart. Multiple Agents share a socket but never a route or signing key.
export class WorkflowEventEndpoints {
  private server?: Server;
  private opening?: Promise<void>;
  private origin?: string;
  private readonly routes = new Map<string, Route>();
  private readonly owners = new Map<string, Route>();
  private readonly pairing = new Map<string, symbol>();
  private pending = 0;

  constructor(private readonly enabled: () => boolean, private readonly receive: Receive) {}

  stop() {
    this.pairing.clear();
    this.owners.clear();
    this.routes.clear();
    this.origin = undefined;
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
  }

  private async listen() {
    if (this.opening) return this.opening;
    if (this.server) return;
    const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
      res.setHeader("Connection", "close");
      res.setHeader("Cache-Control", "no-store");
      void this.handle(req, res).catch(() => { res.writeHead(400).end(); });
    });
    server.maxConnections = 16;
    server.maxRequestsPerSocket = 1;
    server.setTimeout(10000);
    this.server = server;
    this.opening = new Promise<void>((resolve, reject) => {
      server.once("close", () => reject(new Error("Local event endpoint stopped")));
      server.on("error", () => {
        if (this.server === server) this.stop();
        reject(new Error("Could not start local event endpoint"));
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (this.server !== server || !address || typeof address === "string") {
          server.close();
          reject(new Error("Local event endpoint stopped"));
          return;
        }
        this.origin = "http://127.0.0.1:" + address.port;
        resolve();
      });
    }).finally(() => { this.opening = undefined; });
    return this.opening;
  }

  async configure(actor: WorkflowActor, action: unknown, authorize: () => Promise<void>): Promise<WorkflowEventEndpoint> {
    const scope = JSON.stringify([actor.backend, actor.threadId]);
    if (action === "read") {
      await authorize();
      const route = this.owners.get(scope);
      return route ? { enabled: true, url: this.origin + route.path } : { enabled: false };
    }
    if (action === "disable") {
      // Revocation must still work after an Agent loses access. Fence even a
      // first pairing that has not completed its permission check or bind.
      this.pairing.delete(scope);
      const route = this.owners.get(scope);
      if (route) this.routes.delete(route.path);
      this.owners.delete(scope);
      if (!this.routes.size && !this.pairing.size) this.stop();
      return { enabled: false };
    }
    workflowCheck(action === "rotate" && this.enabled(), "event endpoint unavailable");
    workflowCheck(this.pairing.size < 64, "event pairing limit");
    const token = Symbol();
    this.pairing.set(scope, token);
    try {
      await authorize();
      workflowCheck(this.pairing.get(scope) === token && this.enabled(), "event pairing cancelled");
      await this.listen();
      workflowCheck(this.pairing.get(scope) === token && this.enabled() && this.origin, "event pairing cancelled");
      workflowCheck(this.owners.has(scope) || this.routes.size < 64, "event endpoint limit");
      const old = this.owners.get(scope);
      if (old) this.routes.delete(old.path);
      const route = { path: "/events/" + randomBytes(16).toString("hex"), key: randomBytes(32), actor };
      this.owners.set(scope, route);
      this.routes.set(route.path, route);
      return { enabled: true, url: this.origin + route.path, signingKey: "whsec_" + route.key.toString("base64") };
    } finally {
      if (this.pairing.get(scope) === token) this.pairing.delete(scope);
      if (!this.routes.size && !this.pairing.size) this.stop();
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const route = this.routes.get(req.url ?? "");
    if (!route || req.method !== "POST") return res.writeHead(404).end();
    const current = () => this.enabled() && this.routes.get(route.path) === route;
    if (!current() || this.pending >= 8) return res.writeHead(503).end();
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")
      || req.headers["content-encoding"]) return res.writeHead(415).end();
    if (Number(req.headers["content-length"]) > limit) return res.writeHead(413).end();
    this.pending++;
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const part of req) {
        length += part.length;
        if (length > limit) return res.writeHead(413).end();
        chunks.push(part);
      }
      const events = verifiedEvents(route.key, req.headers, Buffer.concat(chunks), Date.now());
      if (!events) return res.writeHead(401).end();
      for (const event of events) {
        if (!current()) return res.writeHead(403).end();
        try {
          await this.receive(route.actor, event, current);
        } catch {
          return res.writeHead(current() ? 503 : 403).end();
        }
      }
      // The last authorization, wait or admission can span a rotation.
      return res.writeHead(current() ? 202 : 403).end();
    } finally {
      this.pending--;
    }
  }
}
