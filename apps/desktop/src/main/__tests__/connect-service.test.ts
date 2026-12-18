import { randomUUID } from "node:crypto";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { once } from "node:events";
import WebSocket from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { bindSocket, subprotocol } from "@pwragent/federation/pwf3-transport/ws-carrier";
import { FederationGatewayWebSocketServer } from "@pwragent/federation/federation-transport";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3PeerRole, Pwf3CollectionId } from "@pwragent/shared/contracts/pwf3";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";
import type { ConnectRegistration } from "../federation/cloudflare-setup-storage";
import { disposeManagedConnect, getManagedConnect } from "../federation/connect-service";
import { ConnectReads } from "../federation/connect-reads";

const deviceHeaders = { "x-pwragent-device": "1" };
const desktopUpgrade = vi.fn();
const desktopPairing = vi.fn();
const hostname = "gateway.example.com";
const setup = {
  hostname, gate: "oauth", listenPort: 12345, dnsId: "dns", applicationId: "app", applicationAud: "aud",
  teamDomain: "team.cloudflareaccess.com", verifier: { clientId: "fixture", clientSecret: "private" },
};
const state = vi.hoisted(() => ({
  saved: undefined as ConnectRegistration | undefined,
  release: vi.fn(), secure: vi.fn(), load: vi.fn(), boundary: vi.fn(), probe: vi.fn(),
  version: 1, subscribe: vi.fn<(listener: (change: object) => void) => () => void>(() => () => {}),
}));
let gateway: FederationGatewayWebSocketServer;
let endpoint = "";
vi.mock("../federation/federation-runtime", () => ({ getDesktopFederationRuntime: () => ({ connectGateway: () => gateway }) }));
vi.mock("../federation/cloudflare-security-validation", () => ({ validateCloudflareBoundary: state.boundary }));
vi.mock("../federation/cloudflare-access-sign-in", () => ({ getCloudflareAccessSignIn: () => ({ probe: state.probe }) }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({ onEvent: state.subscribe }) }));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [] }) }));
vi.mock("../runtime-lease-manager", () => ({
  getRuntimeLeaseManager: () => ({
    acquire: () => ({ acquired: true }), release: state.release, snapshot: () => ({ leaseHeld: true }),
  }),
}));
vi.mock("../federation/cloudflare-setup-storage", () => ({
  requireSecureStorage: state.secure,
  loadCloudflareSetup: state.load,
  getCloudflareSetupStorageVersion: () => state.version,
  loadConnectRegistration: async () => state.saved,
  saveConnectRegistration: async (registration?: ConnectRegistration) => { state.saved = registration; },
}));
async function prepare(verify: (token: string) => boolean | Promise<boolean> = token => token === "valid") {
  const keys = generateFederationIdentityKeyPair();
  gateway = new FederationGatewayWebSocketServer({
    gatewayInstanceId: "gateway_one", host: "127.0.0.1", port: 0,
    gatewayPrivateKeyPem: keys.privateKeyPem, gatewayPublicKeyPem: keys.publicKeyPem,
    store: {
      upsertPeer: vi.fn(), getPeer: vi.fn(), createEnrollment: vi.fn(),
      findMatchingPendingEnrollment: vi.fn(), markEnrollmentUsed: vi.fn(), appendAudit: vi.fn(),
    },
    pwf3: () => ({
      upgrade(request, socket) {
        desktopUpgrade(request.url);
        socket.end("HTTP/1.1 418 Desktop handler\r\nConnection: close\r\n\r\n");
      },
      async handle(_request, response) {
        desktopPairing();
        response.writeHead(418).end();
      },
      stop() {},
    }),
    verifyCloudflareAccessAssertion: ({ token }) => verify(token),
  });
  endpoint = (await gateway.start()).url + "/v3/fed/ws";
  state.load.mockResolvedValue(setup);
  state.boundary.mockResolvedValue(Array.from({ length: 4 }, () => ({ passed: true })));
  state.probe.mockResolvedValue(hostname);
}

afterEach(async () => {
  await disposeManagedConnect();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await gateway?.stop();
  state.saved = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("does not probe the phone route while the newly published DNS record propagates", async () => {
  await prepare();
  state.load.mockResolvedValue({ ...setup, dnsCheckAfter: Date.now() + 120_000 });
  await getManagedConnect().run({ action: "connect-gateway" });
  expect(state.boundary).not.toHaveBeenCalled();
  expect(state.probe).not.toHaveBeenCalled();
  expect(state.saved).toBeUndefined();
});

it("binds only to the existing verified gateway and unlinks without stopping it", async () => {
  await prepare();
  const service = getManagedConnect();
  await service.run({ action: "connect-gateway" });
  expect(service.status).toMatchObject({ linked: true, state: "online", hostname, devices: [] });
  expect(state.boundary).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "https://" + hostname + "/v3/fed/ws" }));
  expect(JSON.stringify(service.status)).not.toContain("private");
  expect(JSON.stringify(state.saved)).not.toContain("fixture");
  expect(state.saved).not.toHaveProperty("credentials");
  await service.run({ action: "connect-unlink" });
  expect(state.saved).toBeUndefined();
  expect(state.release).toHaveBeenCalledWith("federation", "connect");
  expect((await gateway.start()).url + "/v3/fed/ws").toBe(endpoint);
});

it.each([false, true])("only activates when the phone selector reaches the upgrade handler (strip=%s)", async strip => {
  await prepare();
  const { validateCloudflareBoundary, requestCloudflareProbe } = await vi.importActual<typeof import("../federation/cloudflare-security-validation")>(
    "../federation/cloudflare-security-validation");
  // Forward the validator's actual headers to the disposable gateway.
  vi.spyOn(https, "request").mockImplementation((_url, options) => {
    const headers = typeof options === "object" ? options.headers : undefined;
    const request = http.request(endpoint.replace("ws:", "http:"), { headers, agent: false });
    if (strip) request.removeHeader("X-PwrAgent-Device");
    return request;
  });
  state.boundary.mockImplementationOnce(options => validateCloudflareBoundary({
    ...options, request: async input => input.credentials ? requestCloudflareProbe(input) : { status: 401, ray: "edge" },
  }));
  const service = getManagedConnect();
  await service.run({ action: "connect-gateway" });
  expect(service.status.state).toBe(strip ? "failed" : "online");
  expect(!!state.saved).toBe(!strip);
});

it("requires both authenticated and anonymous controls for HTTP and upgrade, including after restart", async () => {
  await prepare();
  const service = getManagedConnect();
  for (let mask = 0; mask < 16; mask++) {
    state.boundary.mockResolvedValueOnce(Array.from({ length: 4 }, (_, bit) => ({ passed: !!(mask & 1 << bit) })));
    await service.run({ action: "connect-gateway" });
    expect(service.status.state === "online").toBe(mask === 15);
    expect(!!state.saved).toBe(mask === 15);
  }
  await disposeManagedConnect();
  state.boundary.mockResolvedValueOnce([]);
  await getManagedConnect().run({ action: "restore" });
  await expect(getManagedConnect().run({ action: "connect-pair" })).rejects.toThrow("offline");
});

it.each(["starting", "denied", "bypass"] as const)("only retries an unavailable tunnel during restore (%s)", async reason => {
  await prepare();
  await getManagedConnect().run({ action: "connect-gateway" });
  await disposeManagedConnect();
  const { validateCloudflareBoundary } = await vi.importActual<typeof import("../federation/cloudflare-security-validation")>(
    "../federation/cloudflare-security-validation");
  state.boundary.mockImplementationOnce(options => validateCloudflareBoundary({
    ...options, request: async input => {
      if (input.credentials) return { status: reason === "denied" ? 403 : 530, ray: "edge" };
      if (reason === "bypass") gateway.securityProbes.observe({
        headers: { "x-pwragent-security-probe": input.id },
      } as unknown as IncomingMessage);
      return { status: 401, ray: "edge" };
    },
  }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const service = getManagedConnect();
  await service.run({ action: "restore" });
  await expect(service.run({ action: "connect-pair" })).rejects.toThrow("offline");
  expect(service.status.state).toBe(reason === "starting" ? "reconnecting" : "failed");
  await vi.advanceTimersByTimeAsync(2000);
  expect(service.status.state).toBe(reason === "starting" ? "online" : "failed");
});

it.each(["boundary", "probe"] as const)("cancels the active %s on shutdown before waiting for validation", async phase => {
  await prepare();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  state[phase].mockImplementationOnce((options, abort) => {
    signal = phase === "boundary" ? options.signal : abort;
    entered.resolve();
    return release.promise;
  });
  const service = getManagedConnect();
  const startup = service.run({ action: "connect-gateway" });
  await entered.promise;
  const closed = disposeManagedConnect();
  const aborted = signal?.aborted;
  release.resolve();
  await Promise.all([startup, closed]);
  expect(aborted).toBe(true);
  expect(service.status.state).toBe("off");
  expect(state.saved).toBeUndefined();
});

it("coalesces local navigation changes and invalidates the watched transcript on rewind", async () => {
  await prepare();
  const changes: Set<string>[] = [];
  vi.spyOn(ConnectReads.prototype, "invalidate").mockImplementation(keys => { changes.push(new Set(keys)); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await getManagedConnect().run({ action: "connect-gateway" });
  const [event] = state.subscribe.mock.calls[0];
  const emit = (method: string, threadId: string, extra = {}) =>
    event({ backend: "codex", notification: { method, params: { threadId } }, ...extra });
  emit("thread/rewound", "remote", { federationTarget: { scope: "remote" } });
  emit("item/agentMessage/delta", "stream");
  emit("thread/rewound", "a");
  emit("thread/name/updated", "b");
  emit("thread/archived", "c");
  await vi.advanceTimersByTimeAsync(300);
  expect(changes).toEqual([new Set(["a", "b", "c"].map(id => JSON.stringify(["codex", id])))]);
});

it("rejects an Access change while validation is in flight", async () => {
  await prepare();
  state.probe.mockImplementationOnce(async () => { state.version++; });
  await getManagedConnect().run({ action: "connect-gateway" });
  expect(state.saved).toBeUndefined();
  expect(getManagedConnect().status.state).toBe("failed");
});

it("reuses decoded phone pins only for the current registration and active gateway", async () => {
  await prepare();
  const attach = vi.spyOn(gateway, "attachPhone");
  const service = getManagedConnect();
  await service.run({ action: "connect-gateway" });
  const detached = attach.mock.calls[0][1].local!.pins;
  const key = Buffer.alloc(32, 1).toString("base64url");
  const retained = Buffer.alloc(32, 2).toString("base64url");
  state.saved = { ...state.saved!, devices: [{ key, send: true }, { key: retained, send: false }] };
  await service.run({ action: "restore" });
  const pins = attach.mock.calls[1][1].local!.pins;
  const initial = pins();
  expect(initial.map(pin => pin.scopes)).toEqual([7n, 3n]);
  // The digest cache keys by pin identity. Frame refreshes must reuse it.
  expect(pins()[0]).toBe(initial[0]);
  expect(detached()).toEqual([]);
  await service.run({ action: "connect-revoke", key });
  expect(pins().map(pin => pin.id)).toEqual(["device-" + retained]);
  state.version++;
  expect(pins()).toEqual([]);
});

it("cannot migrate a phone grant to a different Access boundary on restart", async () => {
  await prepare();
  await getManagedConnect().run({ action: "connect-gateway" });
  const linked = state.saved;
  expect(linked?.gateway).toEqual({ applicationId: "app", audience: "aud", team: setup.teamDomain });
  await disposeManagedConnect();
  state.boundary.mockClear();
  for (const change of [
    { gate: "service-token" }, { verifier: { ...setup.verifier, revoked: true } },
    { hostname: "other.example.com" }, { applicationId: "another" }, { applicationAud: "another" },
    { teamDomain: "another.cloudflareaccess.com" }, { dnsId: undefined },
  ]) {
    state.load.mockResolvedValueOnce({ ...setup, ...change });
    await getManagedConnect().run({ action: "restore" });
    expect(getManagedConnect().status).toMatchObject({ linked: true, state: "failed" });
    expect(state.saved).toEqual(linked);
  }
  expect(state.boundary).not.toHaveBeenCalled();
});

it("never admits a pairing upgrade across an Access application change", async () => {
  const verifying = Promise.withResolvers<void>();
  const verified = Promise.withResolvers<boolean>();
  await prepare(() => {
    verifying.resolve();
    return verified.promise;
  });
  const service = getManagedConnect();
  await service.run({ action: "connect-gateway" });
  await service.run({ action: "connect-pair" });
  const socket = new WebSocket(endpoint, subprotocol, {
    headers: { ...deviceHeaders, host: hostname, "cf-access-jwt-assertion": "valid" },
  });
  const opened = once(socket, "open").then(() => true, () => false);
  await verifying.promise;
  state.version++;
  verified.resolve(true);
  expect(await opened).toBe(false);
  expect(service.status.invite).toBeUndefined();
});

it("cannot begin provisioning without secure storage", async () => {
  state.secure.mockImplementationOnce(() => { throw new Error("Locked"); });
  await getManagedConnect().run({ action: "connect-gateway" });
  expect(getManagedConnect().status.state).toBe("failed");
  expect(getManagedConnect().status.detail).toContain("requires secure storage");
  expect(state.load).not.toHaveBeenCalled();
});

it("keeps device ingress isolated from peer, pairing and legacy routes even when detached", async () => {
  await prepare();
  const root = (await gateway.start()).url;
  const headers = { ...deviceHeaders, host: hostname, "cf-access-jwt-assertion": "valid" };
  const refused = async (path: string, protocol: string, expected: string, extra = {}) => {
    const socket = new WebSocket(root + path, protocol, { headers: { ...headers, ...extra } });
    await expect(once(socket, "open")).rejects.toThrow(expected);
  };
  for (const attached of [false, true, false]) {
    if (attached) {
      const service = getManagedConnect();
      await service.run({ action: "connect-gateway" });
      await service.run({ action: "connect-pair" });
    } else await disposeManagedConnect();
    for (const path of ["/v3/fed/lite", "/v3/fed/ws?extra", "/v3/fed/pair/info", "/"]) {
      await refused(path, subprotocol, "404");
      await refused(path, "legacy", "404");
    }
    await refused("/v3/fed/ws", "legacy", attached ? "426" : "404");
    await refused("/v3/fed/ws", subprotocol, "404", { "x-pwragent-device": "other" });
    if (!attached) await refused("/v3/fed/ws", subprotocol, "404");
    const response = await fetch(root.replace("ws:", "http:") + "/v3/fed/pair/info", { headers });
    expect(response.status).toBe(404);
  }
  const retired = new WebSocket(root + "/v3/fed/lite", subprotocol);
  await expect(once(retired, "open")).rejects.toThrow("404");
  expect(desktopPairing).not.toHaveBeenCalled();
  expect(desktopUpgrade).not.toHaveBeenCalled();
});

it("keeps direct and Access desktop upgrades on the peer carrier while phones are enabled", async () => {
  await prepare();
  await getManagedConnect().run({ action: "connect-gateway" });
  for (const headers of [undefined, { host: hostname, "cf-access-jwt-assertion": "valid" }]) {
    const socket = new WebSocket(endpoint, subprotocol, { headers });
    await expect(once(socket, "open")).rejects.toThrow("418");
  }
  expect(desktopUpgrade).toHaveBeenCalledTimes(2);
});

it("requires the exact host and a validated Access assertion even during pairing", async () => {
  await prepare();
  await getManagedConnect().run({ action: "connect-gateway" });
  await getManagedConnect().run({ action: "connect-pair" });
  for (const host of ["wrong.example.com", hostname]) {
    for (const token of ["", "invalid", "valid"]) {
      const socket = new WebSocket(endpoint, subprotocol, {
        headers: { ...deviceHeaders, host, ...(token ? { "cf-access-jwt-assertion": token } : {}) },
      });
      if (host === hostname && token === "valid") {
        await once(socket, "open");
        const closed = once(socket, "close");
        gateway.closeCloudflareConnections();
        await closed;
      } else await expect(once(socket, "open")).rejects.toThrow("403");
    }
  }
});

it.each([false, true])("restores only explicitly approved phone keys and persists revocation (send=%s)", async send => {
  await prepare();
  await getManagedConnect().run({ action: "connect-gateway" });
  const phone = Pwf3IdentityKeyStore.fromPem("test", generateFederationIdentityKeyPair().privateKeyPem);
  const key = Buffer.from(phone.key).toString("base64url");
  const restore = async () => {
    const service = getManagedConnect();
    await service.run({ action: "restore" });
    expect(service.status.state).toBe("online");
    return service;
  };
  const service = getManagedConnect();
  await service.run({ action: "connect-pair" });
  const invitation = service.status.invite!;
  const params = new URL(invitation.url).searchParams;
  const pin = { id: params.get("id")!, key: Buffer.from(params.get("key")!, "base64url"), scopes: 7n };
  const read = Promise.withResolvers<number>();
  expect(params.get("access")).toBe("oauth");
  expect(params.get("host")).toBe(hostname);
  expect(params.get("team")).toBe(setup.teamDomain);
  const connect = async (id: string) => {
    const socket = new WebSocket(endpoint, subprotocol, { headers: { ...deviceHeaders, host: hostname, "cf-access-jwt-assertion": "valid" } });
    await once(socket, "open");
    const closed = once(socket, "close");
    const ready = Promise.withResolvers<void>();
    socket.once("close", () => ready.reject(new Error("Connection closed")));
    const session = bindSocket(socket, {
      identity: { ...phone, id }, pins: () => [pin], now: () => performance.now(),
      role: Pwf3PeerRole.client, features: 0x120n, profiles: new Map([[1, 2], [2, 1]]), scopes: 7n,
      ready: () => ready.resolve(),
      handle: async frame => { if (frame.streamId === 1) read.resolve(frame.frameType); },
    }, pin);
    await ready.promise;
    return { session, closed };
  };
  // A pairing proposal authenticates the candidate but receives no SESSION_ROLE.
  await expect(connect("pair-" + params.get("nonce"))).rejects.toThrow("Connection closed");
  expect(state.saved?.devices).toEqual([]);
  expect(service.status.invite?.candidate?.key).toBe(key);
  await service.run({ action: "connect-approve", nonce: invitation.nonce, key, send });
  expect(service.status.invite).toBeUndefined();
  await disposeManagedConnect();
  const restored = await restore();
  expect(restored.status.devices).toEqual([{ key, send }]);
  const admitted = await connect("device-" + key);
  expect(admitted).toBeDefined();
  admitted!.session.request(1, "collection.read", 2000, tuple(Pwf3CollectionId.THREAD_LIST, tuple("lens", "summary", tuple("inventory"))), AbortSignal.timeout(3000));
  expect(await read.promise).toBe(2);
  expect(admitted!.session.scopes).toBe(send ? 7n : 3n);
  await restored.run({ action: "connect-revoke", key });
  await admitted!.closed;
  await disposeManagedConnect();
  expect((await restore()).status.devices).toEqual([]);
  await expect(connect("device-" + key)).rejects.toBeDefined();
});

it("never restarts a tunnel with no edge authentication, even with approved phones", async () => {
  const host = randomUUID();
  state.saved = { host, hostname: "pwa-" + host + ".example.com",
    privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem, devices: [{ key: "A".repeat(43), send: true }] };
  for (const action of ["restore", "connect-retry"] as const) {
    await getManagedConnect().run({ action });
    expect(state.boundary).not.toHaveBeenCalled();
    expect(getManagedConnect().status.state).toBe("failed");
    expect(getManagedConnect().status.invite).toBeUndefined();
  }
});
