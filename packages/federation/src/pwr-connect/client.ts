import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import {
  CONTRACT, SERVICE, type Device, type DeviceInput, type Join, type Session, type Usage,
} from "./contract";
import { ConnectError } from "./errors";
import { deviceName, identityOf, type DeviceKey } from "./key";
import { readUsage, servicePage } from "./usage";

const clientId = "pwragent-desktop";
const timeoutMs = 15_000;
const bodyLimit = 1 << 20;
const messageLimit = 256 << 10;
// Refresh this long before an access token lapses.
const earlyMs = 60_000;
// The service names a wait with 429. Without one, wait this long.
const quietMs = 60_000;
// Nobody subscribes within seconds, and every unpaid device asks this often.
const unpaidMs = 300_000;
// Longer than the longest wait between two tries of the same request.
const refusedMs = 900_000;

/** What a signed-in install keeps, beside its device key. */
export interface ConnectLogin {
  origin: string;
  deviceId: string;
  workspace: { id: string; name: string };
  refreshToken: string;
}

/** What the account's plan or limits refused. It says nothing about the login. */
export interface PlanRefusal {
  code: "subscription_required" | "limit_reached";
  upgradeUrl?: string;
}

export interface ClientOptions {
  origin: string;
  key: DeviceKey;
  /** From an earlier run. One made for another service or key is ignored. */
  login?: ConnectLogin;
  /** Called after every change, before the change takes effect elsewhere. */
  changed?: (login: ConnectLogin | undefined) => void;
  fetch?: typeof fetch;
  now?: () => number;
  /** Milliseconds that no clock change moves. */
  elapsed?: () => number;
}

/** `https://host[:port]`, or `http` on this computer for development. */
export function connectOrigin(text: string) {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    throw new ConnectError("invalid_origin");
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost";
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:"))
    || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new ConnectError("invalid_origin");
  }
  return url.origin;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** IDs come from the service and go into a path. */
function segment(id: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new ConnectError("protocol");
  return id;
}

/** One kind of request, whichever session it is about. */
const operation = (method: string, path: string) =>
  method + " " + path.replace(/^(\/v1\/sessions\/)[^/]+/, "$1*");

export function planRefusal(error: unknown): PlanRefusal | undefined {
  if (!(error instanceof ConnectError)) return undefined;
  const { status, upgradeUrl } = error.detail;
  if (status === 402) return { code: "subscription_required", ...(upgradeUrl ? { upgradeUrl } : {}) };
  return status === 429 && error.code === "limit_reached" ? { code: "limit_reached" } : undefined;
}

function refusal(origin: string, status: number, retryAfter: string | null | undefined, body: string) {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    // An intermediary answered. The status still says whether to retry.
  }
  const fields = isObject(answer) ? answer : {};
  // Codes are shown and logged, so only the expected shape passes.
  const code = isText(fields.error) && /^[a-z_]{1,64}$/.test(fields.error) ? fields.error : "http_error";
  const seconds = Number(retryAfter || NaN);
  const wait = status === 402 ? unpaidMs : status === 429 ? quietMs : undefined;
  return new ConnectError(code, {
    status,
    retryAfterMs: Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : wait,
    serverTime: typeof fields.serverTime === "number" ? fields.serverTime : undefined,
    upgradeUrl: status === 402 ? servicePage(origin, fields.upgradeUrl) : undefined,
  });
}

async function readText(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > bodyLimit) throw new ConnectError("protocol");
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks).toString();
}

function checkedSession(value: unknown): Session {
  if (!isObject(value) || !isText(value.id) || !isObject(value.peer) || typeof value.expiresAt !== "number") {
    throw new ConnectError("protocol");
  }
  return value as unknown as Session;
}

/** One device's account at one Connect service. */
export class ConnectClient {
  readonly origin: string;
  readonly key: DeviceKey;
  private current?: ConnectLogin;
  private access?: { token: string; until: number };
  private refreshing?: { login: ConnectLogin; token: Promise<string> };
  /** Server time minus local time. */
  private offset = 0;
  /** In `elapsed` time: a corrected clock must not turn one minute into an hour. */
  private quietUntil = -Infinity;
  /** By operation, oldest first. An operation that works again removes its own. */
  private readonly refusals = new Map<string, { refusal: PlanRefusal; until: number }>();
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly elapsed: () => number;

  constructor(private readonly options: ClientOptions) {
    this.origin = connectOrigin(options.origin);
    this.key = options.key;
    this.fetcher = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.elapsed = options.elapsed ?? (() => performance.now());
    const { login } = options;
    // Its token must never leave for another service or be used with another key.
    if (login && login.origin === this.origin && login.deviceId === this.key.id) this.current = login;
  }

  get login() {
    return this.current;
  }

  /** The newest refusal by the plan that still stands. */
  get refusal() {
    const now = this.elapsed();
    return [...this.refusals.values()].filter(({ until }) => now < until).at(-1)?.refusal;
  }

  /** A service timestamp on this computer's clock. */
  localTime(serverMs: number) {
    return serverMs - this.offset;
  }

  identityOf(device: Device) {
    return this.current && identityOf(device, { origin: this.origin, workspace: this.current.workspace.id });
  }

  /** Checks that the address is a service this client understands. */
  async discover() {
    const found = await this.send("GET", "/.well-known/pwrdrvr-connect", {});
    if (!isObject(found) || found.service !== SERVICE || found.contract !== CONTRACT || found.origin !== this.origin
      || !Array.isArray(found.products) || !found.products.includes("pwragent")) throw new ConnectError("protocol");
  }

  /** Exchanges what a finished sign-in produced. Replaces any earlier login. */
  async signIn(fields: Record<string, string>, signal?: AbortSignal) {
    const answer = await this.form("/oauth/token", fields);
    const { login, access } = this.parseTokens(answer);
    if (signal?.aborted) {
      // Cancelled while the exchange was under way. Do not leave a login behind.
      await this.form("/oauth/revoke", { token: login.refreshToken }).catch(() => undefined);
      throw new ConnectError("cancelled");
    }
    this.refusals.clear();
    this.keep(login);
    this.access = access;
    return login;
  }

  /** A current access token. Callers share one refresh. */
  async token(): Promise<string> {
    const login = this.current;
    if (!login) throw new ConnectError("signed_out");
    if (this.access && this.now() + earlyMs < this.access.until) return this.access.token;
    if (this.refreshing?.login !== login) {
      const refresh = { login, token: this.refresh(login) };
      this.refreshing = refresh;
      const done = () => {
        if (this.refreshing === refresh) this.refreshing = undefined;
      };
      refresh.token.then(done, done);
    }
    return this.refreshing.token;
  }

  private async refresh(login: ConnectLogin) {
    let answer: unknown;
    try {
      answer = await this.form("/oauth/token", { grant_type: "refresh_token", refresh_token: login.refreshToken });
    } catch (error) {
      // Only this answer says the login is gone. Outages do not.
      if (!(error instanceof ConnectError) || error.code !== "invalid_grant") throw error;
      if (this.current === login) this.keep(undefined);
      throw new ConnectError("signed_out");
    }
    const { login: next, access } = this.parseTokens(answer, login);
    // Someone signed out, or in again, while the answer was on its way.
    if (this.current !== login) throw new ConnectError("signed_out");
    if (next.workspace.id !== login.workspace.id) throw new ConnectError("protocol");
    this.access = access;
    if (next.refreshToken !== login.refreshToken || next.workspace.name !== login.workspace.name) this.keep(next, access);
    return access.token;
  }

  private parseTokens(value: unknown, previous?: ConnectLogin) {
    const refreshToken = isObject(value) && isText(value.refresh_token) ? value.refresh_token : previous?.refreshToken;
    if (!isObject(value) || !isObject(value.workspace) || value.product !== "pwragent" || !refreshToken
      || !isText(value.access_token) || typeof value.expires_in !== "number" || !isText(value.workspace.name)
      // The ID becomes part of signed bytes that are split by lines.
      || !isText(value.workspace.id) || !/^[0-9a-f]{32}$/.test(value.workspace.id)) throw new ConnectError("protocol");
    return {
      login: {
        origin: this.origin, deviceId: this.key.id, refreshToken,
        workspace: { id: value.workspace.id, name: value.workspace.name },
      } satisfies ConnectLogin,
      access: { token: value.access_token, until: this.now() + Math.min(value.expires_in, 86_400) * 1000 },
    };
  }

  private keep(login: ConnectLogin | undefined, access?: { token: string; until: number }) {
    if (!login) this.refusals.clear();
    this.options.changed?.(login);
    this.current = login;
    this.access = access;
  }

  /** Signs out here first, then tells the service, which ends this device's sessions. */
  async signOut() {
    const login = this.current;
    if (!login) return;
    this.keep(undefined);
    await this.form("/oauth/revoke", { token: login.refreshToken });
  }

  async enroll(device: DeviceInput): Promise<Device> {
    return await this.call("PUT", "/v1/device", { ...device, name: deviceName(device.name) }) as Device;
  }

  async devices(): Promise<Device[]> {
    const answer = await this.call("GET", "/v1/devices");
    if (!isObject(answer) || !Array.isArray(answer.devices)) throw new ConnectError("protocol");
    return answer.devices.filter((device): device is Device => isObject(device) && isText(device.deviceId)
      && isText(device.publicKey) && isText(device.name) && Array.isArray(device.roles));
  }

  async usage(): Promise<Usage> {
    return readUsage(await this.call("GET", "/v1/usage"), this.origin);
  }

  async offer(targetDeviceId: string, capabilities: string[]) {
    const session = checkedSession(await this.call("POST", "/v1/sessions", { targetDeviceId, capabilities }));
    if (session.peer.deviceId !== targetDeviceId || session.role !== "viewer") throw new ConnectError("identity");
    return session;
  }

  async session(id: string) {
    return checkedSession(await this.call("GET", `/v1/sessions/${segment(id)}`));
  }

  async accept(id: string, capabilities: string[]) {
    return checkedSession(await this.call("POST", `/v1/sessions/${segment(id)}/accept`, { capabilities }));
  }

  async decline(id: string) {
    await this.call("POST", `/v1/sessions/${segment(id)}/decline`);
  }

  async end(id: string) {
    await this.call("DELETE", `/v1/sessions/${segment(id)}`);
  }

  async join(id: string): Promise<Join> {
    const answer = await this.call("POST", `/v1/sessions/${segment(id)}/join`);
    if (!isObject(answer) || !isText(answer.url) || !isText(answer.ticket) || typeof answer.expiresAt !== "number"
      || !Array.isArray(answer.iceServers)) throw new ConnectError("protocol");
    return answer as unknown as Join;
  }

  /** Opens an authenticated socket, paused. The caller listens, then resumes it. */
  openSocket(path: string, protocol: string, signal: AbortSignal) {
    return this.authorized(token => new Promise<WebSocket>((resolve, reject) => {
      signal.throwIfAborted();
      const url = this.origin.replace("http", "ws") + path;
      const socket = new WebSocket(url, protocol, {
        headers: this.headers("GET", path, token), perMessageDeflate: false, maxPayload: messageLimit,
        followRedirects: false, handshakeTimeout: timeoutMs, closeTimeout: 2000,
      } as WebSocket.ClientOptions);
      const stop = () => {
        socket.terminate();
        reject(new ConnectError("closed", { closeCode: 1000 }));
      };
      const settle = (run: () => void) => {
        signal.removeEventListener("abort", stop);
        run();
      };
      signal.addEventListener("abort", stop, { once: true });
      socket.once("open", () => settle(() => {
        // The first message can come with the upgrade, before anyone listens.
        socket.pause();
        this.refusals.delete(operation("GET", path));
        resolve(socket);
      }));
      // Stays: an error without a listener would end the process.
      socket.on("error", () => settle(() => reject(new ConnectError("network"))));
      socket.once("unexpected-response", (_request, response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          if (body.length < 4096) body += chunk;
        });
        const done = () => settle(() => {
          const retryAfter = response.headers["retry-after"];
          reject(this.noted(refusal(this.origin, response.statusCode ?? 0, retryAfter, body), operation("GET", path)));
          socket.terminate();
        });
        response.once("end", done);
        response.once("error", done);
        response.once("close", done);
      });
    }));
  }

  private headers(method: string, path: string, token?: string): Record<string, string> {
    const proof = this.key.proof({
      htm: method, htu: this.origin + path, iat: Math.floor((this.now() + this.offset) / 1000),
      jti: randomBytes(24).toString("base64url"), token,
    });
    return { DPoP: proof, ...(token === undefined ? {} : { Authorization: "DPoP " + token }) };
  }

  private call(method: string, path: string, body?: unknown) {
    return this.authorized(token => this.send(method, path, {
      ...this.headers(method, path, token), ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    }, body === undefined ? undefined : JSON.stringify(body)));
  }

  private async authorized<T>(run: (token: string) => Promise<T>): Promise<T> {
    let corrected = false;
    let renewed = false;
    for (;;) {
      const token = await this.token();
      try {
        return await run(token);
      } catch (error) {
        if (!corrected && this.correctClock(error)) corrected = true;
        else if (!renewed && error instanceof ConnectError && error.code === "invalid_token") {
          renewed = true;
          if (this.access?.token === token) this.access = undefined;
        } else throw error;
      }
    }
  }

  private async form(path: string, fields: Record<string, string>) {
    const body = new URLSearchParams({ ...fields, client_id: clientId }).toString();
    const post = () => this.send("POST", path, {
      ...this.headers("POST", path), "Content-Type": "application/x-www-form-urlencoded",
    }, body);
    try {
      return await post();
    } catch (error) {
      if (!this.correctClock(error)) throw error;
      return await post();
    }
  }

  /** Learns the clock difference from a refused proof. True means try once more. */
  private correctClock(error: unknown) {
    if (!(error instanceof ConnectError) || error.code !== "invalid_dpop_proof") return false;
    const { serverTime } = error.detail;
    if (serverTime === undefined || !Number.isFinite(serverTime)) return false;
    this.offset = serverTime - this.now();
    return true;
  }

  private noted(error: ConnectError, operation: string) {
    const refused = planRefusal(error);
    if (refused) {
      // Last again, because the newest is shown.
      this.refusals.delete(operation);
      this.refusals.set(operation, { refusal: refused, until: this.elapsed() + refusedMs });
    }
    // A full account is no reason to hold back other requests: ending a session makes room.
    else if (error.detail.status === 429 && error.retryAfterMs) this.quietUntil = this.elapsed() + error.retryAfterMs;
    return error;
  }

  private async send(method: string, path: string, headers: Record<string, string>, body?: string): Promise<unknown> {
    const wait = this.quietUntil - this.elapsed();
    // The limit counts every request, so asking again early only prolongs it.
    if (wait > 0) throw new ConnectError("rate_limited", { status: 429, retryAfterMs: wait });
    let response: Response;
    let text: string;
    try {
      response = await this.fetcher(this.origin + path, {
        method, headers: { Accept: "application/json", ...headers }, body, redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await readText(response);
    } catch (error) {
      if (error instanceof ConnectError) throw error;
      throw new ConnectError(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network");
    }
    if (!response.ok) {
      throw this.noted(refusal(this.origin, response.status, response.headers.get("retry-after"), text), operation(method, path));
    }
    this.refusals.delete(operation(method, path));
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new ConnectError("protocol");
    }
  }
}
