import { DurableObject } from "cloudflare:workers";
import { accountId, connectKey, hostId, hostProof, type HostAction } from "../src/connect";
import { accountFor, Cloudflare, decode, type Machine, type Platform } from "./cloudflare";

interface Env extends Platform {
  ACCOUNTS: DurableObjectNamespace<ConnectAccount>;
  ASSETS: Fetcher;
}

interface Device {
  key: string;
  label: string;
  until: number;
  revoked?: boolean;
}

interface Account {
  hosts: Machine[];
  devices: Device[];
}

function reply(data: object, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

function denied(status = 403) {
  return reply({ error: "Connect request refused" }, status);
}

function validKey(key: unknown): key is string {
  return typeof key === "string" && connectKey.test(key) && /[AEIMQUYcgkosw048]$/.test(key);
}

function label(value: unknown): value is string {
  return typeof value === "string" && value.length <= 80 && !!value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);
}

const hostActions = ["start", "grants", "unlink"] as const;
const browserActions = ["list", "link", "activate", "revoke", "remove", "release"] as const;
type Action = HostAction | typeof browserActions[number];
interface Command {
  action: Action;
  account: string;
  body: Record<string, unknown>;
  expires?: number;
}

async function input(request: Request) {
  if (request.headers.get("Content-Type") !== "application/json" || !request.body) return;
  const reader = request.body.getReader();
  let size = 0;
  const bytes = new Uint8Array(4096);
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    if (part.value.length > bytes.length - size) {
      await reader.cancel();
      return;
    }
    bytes.set(part.value, size);
    size += part.value.length;
  }
  const data = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
  if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
}

export async function serve(request: Request, env: Env, fetcher: typeof fetch = fetch) {
  const url = new URL(request.url);
  if (url.origin !== env.CONSOLE_ORIGIN || url.search) return denied(404);
  const hostAction = hostActions.find(name => url.pathname === "/host/" + name);
  let user;
  if (!hostAction) {
    try { user = await accountFor(request, env, fetcher); } catch { return denied(401); }
    if (!user) return denied(401);
    if (request.method === "GET") {
      if (url.pathname === "/api/me") return reply({ account: user.account, email: user.email });
      if (!["/", "/app.js", "/style.css"].includes(url.pathname)) return denied(404);
      const asset = new URL(url.pathname, url.origin);
      const response = await env.ASSETS.fetch(asset);
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; "
        + "connect-src 'self' wss://*." + env.TUNNEL_DOMAIN + "; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
      return new Response(response.body, { status: response.status, headers });
    }
    if (request.headers.get("Origin") !== url.origin) return denied();
  }
  const action = hostAction ?? browserActions.find(name => url.pathname === "/api/" + name);
  if (!action || request.method !== "POST") return denied(404);
  const body = await input(request).catch(() => undefined);
  if (!body) return denied(400);
  const account = user?.account ?? body.account;
  if (typeof account !== "string" || !accountId.test(account)) return denied();
  if (user && action !== "link" && body.account !== user.account) return denied();
  const stub = env.ACCOUNTS.get(env.ACCOUNTS.idFromName(account));
  return stub.fetch("https://account.internal/", {
    method: "POST", body: JSON.stringify({ account, action, body, expires: user?.expires }),
  });
}

export default { fetch: (request: Request, env: Env) => serve(request, env) };

export class ConnectAccount extends DurableObject<Env> {
  private tail = Promise.resolve();

  // Serialize account mutations across external API awaits, including cleanup
  // alarms. Persist each allocation before advancing to the next resource.
  private run<T>(task: () => Promise<T>) {
    const result = this.tail.then(task);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private async read() {
    return await this.ctx.storage.get<Account>("account") ?? { hosts: [], devices: [] };
  }

  protected platform() {
    return new Cloudflare(this.env);
  }

  async alarm() {
    await this.run(async () => {
      const state = await this.read();
      await this.cleanup(state);
    });
  }

  private async cleanup(state: Account) {
    const save = () => this.ctx.storage.put("account", state);
    let next = Infinity;
    for (const host of [...state.hosts]) {
      if (!host.deleting && !host.dns) {
        const expiry = host.linkedAt + 600000;
        if (expiry <= Date.now()) {
          if (!host.lastChange && !host.tunnel) {
            state.hosts.splice(state.hosts.indexOf(host), 1);
            await save();
            continue;
          }
          host.deleting = true;
          await save();
        } else next = Math.min(next, expiry);
      }
      if (host.deleting) {
        await this.ctx.storage.setAlarm(Date.now() + 60000);
        await this.platform().reconcile(host, save);
        state.hosts.splice(state.hosts.indexOf(host), 1);
        await save();
      }
    }
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
    else await this.ctx.storage.deleteAlarm();
  }

  async fetch(request: Request) {
    const command = await request.json<Command>();
    return this.run(() => this.dispatch(command)).catch(() => reply({ error: "Connect service unavailable" }, 503));
  }

  private async dispatch({ action, account, body, expires }: Command) {
    const state = await this.read();
    const save = () => this.ctx.storage.put("account", state);
    const host = state.hosts.find(row => row.id === body.host);
    const now = Date.now();
    if (expires !== undefined) {
      if (expires <= now) return denied();
      switch (action) {
        case "link": {
          if (!validKey(body.key) || !label(body.label)) return denied(400);
          const prior = state.hosts.find(row => row.key === body.key);
          if (prior) return prior.deleting ? denied(409) : reply({ account, host: prior.id });
          if (state.hosts.length >= 10) return denied(409);
          const id = crypto.randomUUID();
          const hostname = "pwa-" + id + "." + this.env.TUNNEL_DOMAIN;
          state.hosts.push({ id, key: body.key, label: body.label, hostname, linkedAt: now, lastChange: 0 });
          if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(now + 600000);
          await save();
          return reply({ account, host: id });
        }
        case "activate": {
          if (!validKey(body.key) || !label(body.label)) return denied(400);
          const device = state.devices.find(row => row.key === body.key);
          if (device?.revoked) return denied();
          const until = Math.min(expires, now + 120000);
          if (device) device.until = until;
          else {
            if (state.devices.length >= 64) return denied(409);
            state.devices.push({ key: body.key, label: body.label, until });
          }
          await save();
          return reply({ until });
        }
        case "release":
        case "revoke": {
          const device = state.devices.find(row => row.key === body.key);
          if (!device) return denied(404);
          if (action === "revoke") device.revoked = true;
          device.until = 0;
          await save();
          return reply({ revoked: !!device.revoked });
        }
        case "list":
          return reply({
            hosts: state.hosts.filter(row => !row.deleting).map(({ id, label, key, hostname, dns }) =>
              ({ id, label, key, hostname, protocol: 3, provisioned: !!dns })),
            devices: state.devices.filter(row => !row.revoked).map(({ label, key }) => ({ label, key })),
          });
        case "remove":
          if (!host) return denied(404);
          break;
        default: return denied();
      }
    } else {
      if (!host || host.deleting) return denied(410);
      if (!hostId.test(host.id) || !hostActions.some(name => name === action)) return denied();
      const { at, signature, port } = body;
      if (typeof at !== "number" || !Number.isSafeInteger(at) || Math.abs(at - now) > 60000
        || typeof signature !== "string" || !/^[\w-]{86}$/.test(signature)) return denied();
      if (action === "start" && (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535)) return denied();
      const key = await crypto.subtle.importKey("raw", decode(host.key), "Ed25519", false, ["verify"]);
      const proof = hostProof({ account, host: host.id }, action as HostAction, at, action === "start" ? Number(port) : undefined);
      if (!await crypto.subtle.verify("Ed25519", key, decode(signature), proof)) return denied();
      if (action === "grants") {
        if (!host.dns) return denied();
        return reply({ devices: state.devices.filter(row => row.until > now && !row.revoked).map(({ key, until }) => ({ key, until })) });
      }
      if (at <= host.lastChange) return denied(409);
      host.lastChange = at;
      if (action === "start") {
        await save();
        const token = await this.platform().reconcile(host, save, Number(port));
        return reply({ token, hostname: host.hostname });
      }
      if (action !== "unlink") return denied();
    }
    if (!host) return denied(404);
    host.deleting = true;
    await this.ctx.storage.setAlarm(now + 60000);
    await save();
    await this.cleanup(state);
    return reply({ removed: true });
  }
}
