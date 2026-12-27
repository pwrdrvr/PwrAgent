import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectClient } from "@pwragent/federation/pwr-connect/client";
import { ConnectError } from "@pwragent/federation/pwr-connect/errors";
import type { PwrDrvrConnectAccount } from "../federation/cloudflare-setup-storage";
import { generateFederationIdentityKeyPair } from "../federation/federation-identity";
import { PwrDrvrConnect, type PwrDrvrConnectHost } from "../federation/pwrdrvr-connect";
import { dstRunCount } from "./helpers/dst-kit";

const origin = "https://connect.example.test";
const { privateKeyPem: identityPrivateKeyPem } = generateFederationIdentityKeyPair();
const workspace = { id: "0".repeat(32), name: "Home" };

const browser = vi.hoisted(() => ({ login: undefined as unknown as (client: ConnectClient, signal: AbortSignal) => Promise<unknown> }));
vi.mock("@pwragent/federation/pwr-connect/browser-login", () => ({
  browserLogin: (client: ConnectClient, _opened: unknown, signal: AbortSignal) => browser.login(client, signal),
}));

/** The service and the profile's key store, which every process of the profile shares. */
class World {
  live = new Set<string>();
  logins = 0;
  devices: unknown[] = [];
  directoryMs: number[] = [];
  saveMs = 0;
  saveFails = false;
  /** Whether the account may use the service. Signing in works either way. */
  paid = true;
  usage?: unknown;
  usageReads = 0;
  /** What the directory answers instead of its list. */
  directoryRefusal?: { status: number; body: unknown; retryAfter?: number };
  directoryReads = 0;
  /** Whether the service answers at all. */
  reachable = true;
  /** The address in the settings, as the operator typed it. */
  address = origin;
  disk?: PwrDrvrConnectAccount;

  fetch = async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const form = new URLSearchParams(path.startsWith("/oauth") ? init?.body as string : "");
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (path === "/.well-known/pwrdrvr-connect") return json({ service: "pwrdrvr-connect", contract: 1, origin, products: ["pwragent"] });
    if (!this.reachable) throw new TypeError("fetch failed");
    if (path === "/oauth/revoke") {
      this.live.delete(form.get("token")!);
      return json({});
    }
    if (path === "/oauth/token") {
      let token = form.get("refresh_token");
      if (!token) this.live.add(token = "login-" + ++this.logins);
      return this.live.has(token)
        ? json({ access_token: "for-" + token, refresh_token: token, expires_in: 900, product: "pwragent", workspace })
        : json({ error: "invalid_grant" }, 400);
    }
    // Access tokens end with their login.
    const token = new Headers(init?.headers).get("authorization")?.replace("DPoP for-", "");
    if (!this.live.has(token ?? "")) return json({ error: "invalid_token" }, 401);
    if (!this.paid) return json({ error: "subscription_required", upgradeUrl: origin + "/billing" }, 402);
    if (path === "/v1/usage") {
      this.usageReads++;
      return json(this.usage ?? {});
    }
    if (path === "/v1/devices") {
      this.directoryReads++;
      if (this.directoryRefusal) {
        const { status, body, retryAfter } = this.directoryRefusal;
        return new Response(JSON.stringify(body), { status, headers: retryAfter ? { "Retry-After": String(retryAfter) } : {} });
      }
      const devices = this.devices;
      const ms = this.directoryMs.shift();
      if (ms) await new Promise(resolve => setTimeout(resolve, ms));
      return json({ devices });
    }
    return json({});
  };

  process(host: Partial<PwrDrvrConnectHost> = {}) {
    const connect = new PwrDrvrConnect({
      load: async () => this.disk && structuredClone(this.disk),
      save: async account => {
        if (this.saveMs) await new Promise(resolve => setTimeout(resolve, this.saveMs));
        if (this.saveFails) throw new Error("The key store is locked.");
        this.disk = account && structuredClone(account);
      },
      openExternal: async () => {}, origin: () => this.address,
    });
    const attach = () => connect.attach({
      name: "Studio", roles: ["viewer"], identityPrivateKeyPem, trusted: () => false, paired: () => new Set(),
      answer: () => Promise.reject(new Error("unused")), online: () => {}, ...host,
    });
    return { connect, attach };
  }
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Stands in for the socket: online once the login works. */
const sockets: { emit: (event: string, ...values: unknown[]) => void }[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  browser.login = client => client.signIn({ grant_type: "authorization_code" });
  vi.spyOn(ConnectClient.prototype, "openSocket").mockImplementation(async function (this: ConnectClient) {
    await this.token();
    const handlers = new Map<string, (...values: unknown[]) => void>();
    const socket = {
      on: (name: string, run: (...values: unknown[]) => void) => handlers.set(name, run),
      emit: (name: string, ...values: unknown[]) => handlers.get(name)?.(...values),
      resume: () => socket.emit("message", Buffer.from(JSON.stringify({ type: "hello", deviceId: this.key.id, contract: 1 })), false),
      send: () => socket.emit("message", Buffer.from("pong"), false),
      close: () => {}, terminate: () => {},
    };
    sockets.push(socket);
    return socket as never;
  });
});
afterEach(() => {
  sockets.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Step = "signIn" | "signOut" | "handOver" | "restart" | "removed" | "status";

async function replay(steps: Step[]) {
  const world = new World();
  vi.stubGlobal("fetch", world.fetch);
  // Only the process that runs Federation changes the account. The other can still show its settings.
  let [owner, other] = [world.process(), world.process()];
  let signedIn = false;
  await owner.attach();
  for (const [index, step] of steps.entries()) {
    if (step === "signIn") {
      await owner.connect.signIn();
      signedIn = true;
    } else if (step === "signOut") {
      await owner.connect.signOut();
      signedIn = false;
    } else if (step === "restart") await owner.attach();
    else if (step === "status") await other.connect.status();
    else if (step === "handOver") {
      owner.connect.detach();
      [owner, other] = [other, owner];
      await owner.attach();
    } else if (step === "removed") {
      // Someone ends this computer's login on the service. The next refresh tells.
      world.live.clear();
      await owner.attach();
      signedIn = false;
    }
    await tick(100);
    const status = await owner.connect.status();
    expect({ index, step, account: status.account, online: status.presence === "online", live: world.live.size, stored: !!world.disk?.login })
      .toEqual({ index, step, account: signedIn ? "signed_in" : "signed_out", online: signedIn, live: signedIn ? 1 : 0, stored: signedIn });
  }
  owner.connect.detach();
  other.connect.detach();
  await tick(3000);
  expect(vi.getTimerCount()).toBe(0);
}

it("uses the account that another process changed when it takes over", () =>
  replay(["status", "signIn", "handOver", "signOut", "signIn", "handOver"]));

it("keeps one account whichever process runs Federation", async () => {
  const step = fc.constantFrom<Step>("signIn", "signOut", "handOver", "restart", "removed", "status");
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 12 }), async steps => {
    vi.clearAllTimers();
    await replay(steps);
  }), { numRuns: dstRunCount(20) });
});

it("leaves no login behind when it cannot be stored, or is cancelled while it is stored", async () => {
  for (const kind of ["fails", "cancelled"]) {
    const world = new World();
    vi.stubGlobal("fetch", world.fetch);
    const { connect, attach } = world.process();
    await attach();
    world.saveMs = 1000;
    world.saveFails = kind === "fails";
    const signing = connect.signIn();
    await tick(500);
    expect(world.live.size).toBe(1);
    if (kind === "cancelled") connect.cancelSignIn();
    await tick(5000);
    await signing;
    const { account, notice, presence } = await connect.status();
    expect([kind, account, presence, notice, world.live.size, world.disk?.login])
      .toEqual([kind, "signed_out", "stopped", kind === "fails" ? "sign_in_failed" : undefined, 0, undefined]);
    connect.detach();
  }
});

it("signs out while the service is away and the key store is slow", async () => {
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  try {
    const world = new World();
    vi.stubGlobal("fetch", world.fetch);
    const { connect, attach } = world.process();
    await attach();
    await connect.signIn();
    world.reachable = false;
    world.saveMs = 1000;
    const done = connect.signOut();
    await tick(10);
    // Node reports a rejection that nobody handles after its microtasks.
    vi.useRealTimers();
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(unhandled).not.toHaveBeenCalled();
    connect.detach();
    void done.catch(() => undefined);
  } finally {
    process.off("unhandledRejection", unhandled);
  }
});

it.each([
  [4409, "replaced", false],
  [4400, "failed", false],
  [1006, "waiting", true],
] as const)("offers the gateway a retry only for recoverable presence after close %i", async (closeCode, state, retry) => {
  const world = new World();
  vi.stubGlobal("fetch", world.fetch);
  const { connect, attach } = world.process();
  await connect.signIn();
  vi.mocked(ConnectClient.prototype.openSocket).mockRejectedValueOnce(new ConnectError("closed", { closeCode }));
  await attach();
  try {
    await tick(0);
    expect((await connect.status()).presence).toBe(state);
    expect(connect.available).toBe(retry);
  } finally {
    connect.detach();
  }
});

it.each([-60_000, 60_000])("bounds the initial Connect wait by elapsed time across a %i ms clock correction", async jump => {
  const world = new World();
  vi.stubGlobal("fetch", world.fetch);
  const { connect, attach } = world.process();
  await connect.signIn();
  // Hold the opening handshake beyond the dial's ten-second grace period.
  vi.mocked(ConnectClient.prototype.openSocket).mockImplementationOnce(() => new Promise(() => {}));
  await attach();
  try {
    await tick(0);
    expect((await connect.status()).presence).toBe("connecting");
    const outcome = vi.fn();
    void connect.dial("absent", vi.fn(), new AbortController().signal).catch(outcome);
    await tick(100);
    vi.setSystemTime(Date.now() + jump);
    await tick(9800);
    expect(outcome).not.toHaveBeenCalled();
    await tick(100);
    expect(outcome).toHaveBeenCalledOnce();
  } finally {
    connect.detach();
  }
});

it("never lets an older directory answer replace a newer one", async () => {
  const device = (name: string) => ({ deviceId: name, publicKey: "x", name, roles: [], self: false, online: true });
  const world = new World();
  vi.stubGlobal("fetch", world.fetch);
  world.devices = [device("before")];
  world.directoryMs = [5000, 10];
  const { connect, attach } = world.process();
  await attach();
  await connect.signIn();
  // Nothing is listed yet, so both changes are read at once.
  await tick(1600);
  world.devices = [device("after")];
  sockets.at(-1)!.emit("message", Buffer.from(JSON.stringify({ type: "devices" })), false);
  await tick(1600);
  expect((await connect.status()).computers.map(({ name }) => name)).toEqual(["after"]);
  await tick(5000);
  expect((await connect.status()).computers.map(({ name }) => name)).toEqual(["after"]);
  connect.detach();
});

it("checks each computer once per directory read, however often its status is shown", async () => {
  const work = async (computers: number) => {
    const world = new World();
    vi.stubGlobal("fetch", world.fetch);
    world.devices = Array.from({ length: computers }, (_, i) => ({ deviceId: "d" + i, publicKey: "x", name: "n", roles: [] }));
    const paired = vi.fn(() => new Set<string>());
    const verified = vi.spyOn(ConnectClient.prototype, "identityOf").mockClear();
    const { connect, attach } = world.process({ paired });
    await attach();
    await connect.signIn();
    await tick(1600);
    for (let polls = 0; polls < 10; polls++) expect((await connect.status()).computers).toHaveLength(computers);
    connect.detach();
    return [verified.mock.calls.length, paired.mock.calls.length];
  };
  expect([await work(10), await work(20), await work(40)]).toEqual([[10, 10], [20, 10], [40, 10]]);
});

it("reads the directory for whoever looks at it, not for every computer that comes or goes", async () => {
  const world = new World();
  const reads = vi.fn();
  vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith("/v1/devices")) reads();
    return world.fetch(input, init);
  });
  world.devices = [{ deviceId: "d", publicKey: "x", name: "first", roles: [] }];
  const { connect, attach } = world.process();
  await attach();
  await connect.signIn();
  await tick(1);
  // The service allows 240 requests a minute from one address, for all computers behind it.
  for (let i = 0; i < 40; i++) {
    sockets.at(-1)!.emit("message", Buffer.from(JSON.stringify({ type: "devices" })), false);
    await tick(2000);
  }
  expect(reads).toHaveBeenCalledTimes(1);
  world.devices = [{ deviceId: "d", publicKey: "x", name: "second", roles: [] }];
  expect((await connect.status()).computers).toMatchObject([{ name: "first" }]);
  await tick(10);
  for (let i = 0; i < 5; i++) expect((await connect.status()).computers).toMatchObject([{ name: "second" }]);
  expect(reads).toHaveBeenCalledTimes(2);
  connect.detach();
});

it("reads the directory again after a read failed", async () => {
  const world = new World();
  vi.stubGlobal("fetch", world.fetch);
  world.devices = [{ deviceId: "d", publicKey: "x", name: "first", roles: [] }];
  const { connect, attach } = world.process();
  await attach();
  await connect.signIn();
  world.reachable = false;
  await tick(1600);
  expect((await connect.status()).computers).toEqual([]);
  await tick(10);
  world.reachable = true;
  await connect.status();
  await tick(10);
  expect((await connect.status()).computers).toMatchObject([{ name: "first" }]);
  connect.detach();
});

it("keeps the sign-in and the device key while the account is unpaid, and returns by itself once it is paid", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), async plan => {
    vi.clearAllTimers();
    const world = new World();
    vi.stubGlobal("fetch", world.fetch);
    const { connect, attach } = world.process();
    await attach();
    world.paid = plan[0]!;
    await connect.signIn();
    const stored = structuredClone(world.disk);
    expect(stored?.login).toBeDefined();
    for (const paid of plan) {
      world.paid = paid;
      // Losing the socket makes the device enroll again, which is where an unpaid account is refused.
      await attach();
      await tick(400_000);
      expect(await connect.status()).toMatchObject({ account: "signed_in", presence: paid ? "online" : "waiting" });
      expect((await connect.status()).limit).toEqual(
        paid ? undefined : { kind: "subscription_required", upgradeUrl: origin + "/billing" });
      expect(world.disk).toEqual(stored);
    }
    world.paid = true;
    await tick(400_000);
    const { presence, limit, notice } = await connect.status();
    expect([presence, limit, notice]).toEqual(["online", undefined, undefined]);
    connect.detach();
    await tick(3000);
  }), { numRuns: dstRunCount(20) });
});

it("explains a sign-in that the plan refused, and keeps the key for the next one", async () => {
  const world = new World();
  vi.stubGlobal("fetch", world.fetch);
  const { connect, attach } = world.process();
  await attach();
  await connect.signIn();
  await connect.signOut();
  const key = world.disk!.privateKeyPem;
  const signIn = browser.login;
  browser.login = async () => {
    throw new ConnectError("subscription_required", { status: 402, upgradeUrl: origin + "/billing" });
  };
  await connect.signIn();
  const refused = await connect.status();
  expect(refused).toMatchObject({ account: "signed_out", limit: { kind: "subscription_required", upgradeUrl: origin + "/billing" } });
  expect(refused.notice).toBeUndefined();
  expect(world.disk!.privateKeyPem).toBe(key);
  browser.login = signIn;
  await connect.signIn();
  expect((await connect.status()).limit).toBeUndefined();
  expect(world.disk).toMatchObject({ privateKeyPem: key, login: {} });
  connect.detach();
});

it("reads usage only for whoever looks at it, and says when the relay is used up", async () => {
  const world = new World();
  vi.stubGlobal("fetch", world.fetch);
  const usage = (bytes: number, more = {}) => ({
    limits: { relayBytesPerMonth: 1_000_000 }, devices: 1, sessions: 0, relay: { month: "2026-12", bytes, reserved: 0 },
    turn: { day: "2026-12-24", issued: 0, bytesMeasured: false }, ...more,
  });
  world.usage = usage(1_000_000);
  const { connect, attach } = world.process();
  await attach();
  await connect.signIn();
  await tick(600_000);
  expect(world.usageReads).toBe(0);
  for (let polls = 0; polls < 50; polls++) {
    await connect.status();
    await tick(5000);
  }
  expect(world.usageReads).toBe(1);
  expect((await connect.status()).limit).toEqual({ kind: "relay_used_up" });
  world.usage = usage(1_000_000, { billing: { relayBytesLimit: 2_000_000, upgradeUrl: origin + "/billing" } });
  await tick(300_000);
  await connect.status();
  await tick(10);
  expect((await connect.status()).limit).toBeUndefined();
  expect(world.usageReads).toBe(2);
  connect.detach();
});

it("does not repeat a refused directory read before the service allows it", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom({ status: 429, error: "limit_reached", ms: 60_000 }, { status: 402, error: "subscription_required", ms: 300_000 }),
    fc.option(fc.integer({ min: 10, max: 600 }), { nil: undefined }),
    async ({ status, error, ms }, retryAfter) => {
      vi.clearAllTimers();
      const world = new World();
      vi.stubGlobal("fetch", world.fetch);
      world.devices = [{ deviceId: "d", publicKey: "x", name: "first", roles: [] }];
      world.directoryRefusal = { status, body: { error }, retryAfter };
      const { connect, attach } = world.process();
      await attach();
      await connect.signIn();
      await tick(1600);
      expect(world.directoryReads).toBe(1);
      const wait = retryAfter === undefined ? ms : retryAfter * 1000;
      // Settings asks for the status every 5 seconds.
      for (let waited = 1600; waited + 5000 < wait; waited += 5000) {
        await connect.status();
        await tick(5000);
      }
      expect(world.directoryReads).toBe(1);
      world.directoryRefusal = undefined;
      await tick(10_000);
      await connect.status();
      await tick(10);
      expect((await connect.status()).computers).toMatchObject([{ name: "first" }]);
      connect.detach();
      await tick(3000);
    }), { numRuns: dstRunCount(20) });
});

it("says nothing about a limit while the route is not in use", async () => {
  const world = new World();
  vi.stubGlobal("fetch", world.fetch);
  const { connect, attach } = world.process();
  await attach();
  world.paid = false;
  await connect.signIn();
  await tick(10);
  expect((await connect.status()).limit).toMatchObject({ kind: "subscription_required" });
  connect.detach();
  expect(await connect.status()).toMatchObject({ account: "signed_in", presence: "stopped" });
  expect((await connect.status()).limit).toBeUndefined();
});

it("links only to the service in the settings, whatever that was before", async () => {
  await fc.assert(fc.asyncProperty(
    fc.boolean(), fc.array(fc.constantFrom(origin, "https://other.example.test", "not a url", "ftp://other.example.test"), { minLength: 1, maxLength: 4 }),
    async (refused, addresses) => {
      vi.clearAllTimers();
      const world = new World();
      vi.stubGlobal("fetch", world.fetch);
      const { connect, attach } = world.process();
      await attach();
      const signIn = browser.login;
      if (refused) {
        browser.login = async () => {
          throw new ConnectError("subscription_required", { status: 402, upgradeUrl: origin + "/billing" });
        };
      }
      await connect.signIn();
      browser.login = signIn;
      expect((await connect.status()).limit?.upgradeUrl).toBe(refused ? origin + "/billing" : undefined);
      for (const address of addresses) {
        world.address = address;
        const { limit, manageUrl } = await connect.status();
        expect(manageUrl).toBe(address.startsWith("https:") ? address + "/dashboard" : undefined);
        if (limit?.upgradeUrl) expect(limit.upgradeUrl).toBe(address + "/billing");
      }
      connect.detach();
      await tick(3000);
    }), { numRuns: dstRunCount(30) });
});
