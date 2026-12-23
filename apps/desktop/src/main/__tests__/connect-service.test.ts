import { randomUUID } from "node:crypto";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { once } from "node:events";
import WebSocket from "ws";
import fc from "fast-check";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { bindSocket, subprotocol } from "@pwragent/federation/pwf3-transport/ws-carrier";
import { FederationGatewayWebSocketServer } from "@pwragent/federation/federation-transport";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3PeerRole, Pwf3CollectionId, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";
import type { ConnectRegistration } from "../federation/cloudflare-setup-storage";
import { connectSessionShowsMismatch, disposeManagedConnect, getManagedConnect } from "../federation/connect-service";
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
  name: "Studio",
  omissions: [] as { label: string; reason: string }[],
  labels: vi.fn<(listener: () => void) => () => void>(() => () => {}),
  saved: undefined as ConnectRegistration | undefined,
  release: vi.fn(), secure: vi.fn(), load: vi.fn(), boundary: vi.fn(), probe: vi.fn(),
  version: 1, offline: false, subscribe: vi.fn<(listener: (change: object) => void) => () => void>(() => () => {}),
}));
let gateway: FederationGatewayWebSocketServer;
let endpoint = "";
const connectBridge = new ConnectBridge();
vi.mock("../federation/federation-runtime", () => ({ getDesktopFederationRuntime: () => ({
  connectBridge,
  connectGateway: () => (state.offline ? undefined : gateway),
  localFederationDisplayName: () => state.name,
  phoneOmissions: () => state.omissions,
  onPeerLabelsChanged: state.labels,
  onRemoteBackendEvent: () => () => {},
}) }));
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
  state.offline = false;
  state.name = "Studio";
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

it("offers an owner without a listener and preserves its identity when attaching verified Access", async () => {
  await prepare();
  const service = getManagedConnect();
  await service.run({ action: "connect-owner" });
  const original = state.saved;
  expect(service.status).toMatchObject({ viaOnly: true, share: true, state: "online", devices: [] });
  expect(state.boundary).not.toHaveBeenCalled();
  await expect(service.run({ action: "connect-pair" })).rejects.toThrow();
  await service.run({ action: "connect-route-pair" });
  expect(service.status.invite).toMatchObject({ routed: true, url: "" });
  await service.run({ action: "connect-share", enabled: false });
  expect(service.status.invite).toBeUndefined();
  await expect(service.run({ action: "connect-route-pair" })).rejects.toThrow();
  await service.run({ action: "connect-gateway" });
  expect(state.boundary).toHaveBeenCalledOnce();
  expect(service.status).toMatchObject({ state: "online", hostname, share: false, viaOnly: false });
  expect(state.saved?.host).toBe(original?.host);
  expect(state.saved?.privateKeyPem).toBe(original?.privateKeyPem);
});

it("keeps one routed owner alive through direct gateway loss, restore and retry", async () => {
  await prepare();
  const service = getManagedConnect();
  await service.run({ action: "connect-owner" });
  await service.run({ action: "connect-gateway" });
  const original = state.saved?.host;
  await disposeManagedConnect();
  state.offline = true;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const activate = vi.spyOn(connectBridge, "activate");
  const restored = getManagedConnect();
  await restored.run({ action: "restore" });
  expect(activate).toHaveBeenCalledOnce();
  const [owner, signal] = activate.mock.calls[0];
  expect(owner.offer()?.id).toBe(original);
  await expect(restored.run({ action: "connect-pair" })).rejects.toThrow();
  await restored.run({ action: "connect-route-pair" });
  const invite = owner.offer()?.nonce;
  expect(invite).toBeTruthy();
  await restored.run({ action: "connect-retry" });
  state.offline = false;
  await restored.run({ action: "connect-retry" });
  expect(restored.status.state).toBe("online");
  expect(signal.aborted).toBe(false);
  expect(owner.offer()?.nonce).toBe(invite);
  expect(activate).toHaveBeenCalledOnce();
  state.offline = true;
  expect(owner.offer()?.id).toBe(original);
  await vi.advanceTimersByTimeAsync(2000);
  expect(restored.status.readiness?.kind).toBe("gateway-unavailable");
  expect(signal.aborted).toBe(false);
  expect(owner.offer()?.nonce).toBe(invite);
  state.offline = false;
  await vi.advanceTimersByTimeAsync(2000);
  expect(restored.status.state).toBe("online");
  expect(activate).toHaveBeenCalledOnce();
  await restored.run({ action: "connect-unlink" });
  expect(signal.aborted).toBe(true);
  expect(owner.offer()).toBeUndefined();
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

it("invalidates only for local display name changes and stops listening on shutdown", async () => {
  await prepare();
  const stop = vi.fn();
  state.labels.mockReturnValueOnce(stop);
  const changed = vi.spyOn(ConnectReads.prototype, "invalidateOwnerName");
  await getManagedConnect().run({ action: "connect-gateway" });
  const [notify] = state.labels.mock.calls[0];
  for (const name of ["Studio", "Home", "Home", "Studio"]) {
    state.name = name;
    notify();
  }
  expect(changed).toHaveBeenCalledTimes(2);
  await disposeManagedConnect();
  expect(stop).toHaveBeenCalledOnce();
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
  expect(initial.map(pin => pin.scopes)).toEqual([15n, 3n]);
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
  const ingress = vi.spyOn(connectBridge, "phone");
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
  expect(params.get("name")).toBe("Studio");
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
  // Ending a pairing proposal is not evidence of a build mismatch.
  expect(service.status.compatibility).toBeUndefined();
  expect(service.status.invite?.candidate?.key).toBe(key);
  await service.run({ action: "connect-approve", nonce: invitation.nonce, key, send });
  expect(service.status.invite).toBeUndefined();
  await disposeManagedConnect();
  const restored = await restore();
  expect(restored.status.devices).toEqual([{ key, send }]);
  const admitted = await connect("device-" + key);
  admitted.session.request(1, "collection.read", 2000, tuple(Pwf3CollectionId.THREAD_LIST, tuple("lens", "summary", tuple("inventory"))), AbortSignal.timeout(3000));
  expect(await read.promise).toBe(2);
  expect(ingress).toHaveBeenCalledTimes(1);
  const [gatewaySession] = ingress.mock.calls[0];
  expect(gatewaySession.authenticatedConnectIngress).toBe(true);
  expect(admitted.session.authenticatedConnectIngress).toBe(false);
  expect(admitted.session.scopes).toBe(send ? 7n : 3n);
  await restored.run({ action: "connect-revoke", key });
  await admitted.closed;
  expect(gatewaySession.authenticatedConnectIngress).toBe(false);
  expect(restored.status.compatibility).toBeUndefined();
  await disposeManagedConnect();
  expect((await restore()).status.devices).toEqual([]);
  await expect(connect("device-" + key)).rejects.toBeDefined();
});

it("does not read an earlier forwarding choice as permission to open other computers' threads", async () => {
  await prepare();
  const activate = vi.spyOn(connectBridge, "activate");
  await getManagedConnect().run({ action: "connect-gateway" });
  const key = "A".repeat(43), peer = "device-" + key;
  await disposeManagedConnect();
  state.saved = { ...state.saved!, devices: [{ key, send: true, forward: true }] };
  state.omissions = [{ label: "Laptop", reason: "protocol" }];
  onTestFinished(() => { state.omissions = []; });
  const service = getManagedConnect();
  await service.run({ action: "restore" });
  const local = activate.mock.calls.at(-1)![0];
  expect([local.forward(peer), local.open!(peer)]).toEqual([true, false]);
  expect(service.status.omitted).toEqual(state.omissions);
  for (const enabled of [true, false]) {
    await service.run({ action: "connect-forward", key, enabled });
    expect([local.forward(peer), local.open!(peer)]).toEqual([enabled, enabled]);
    expect(state.saved?.devices).toEqual([{ key, send: true, forward: enabled, open: enabled }]);
  }
  // Without a phone there is nothing to explain.
  await service.run({ action: "connect-revoke", key });
  expect(local.open!(peer)).toBe(false);
  expect(service.status.omitted).toBeUndefined();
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

it("explains an older sign-in gateway without Access verification values, then links once an audit saved them", async () => {
  await prepare();
  // Saved before PwrAgent recorded the Access audience and team domain; no account API token is loaded.
  state.load.mockResolvedValue({ ...setup, applicationAud: undefined, teamDomain: undefined });
  const service = getManagedConnect();
  await service.run({ action: "connect-gateway" });
  expect(service.status).toMatchObject({
    linked: false, state: "failed", readiness: { kind: "verification-metadata", missing: ["audience", "team-domain"] },
  });
  expect(service.status.detail).toContain("computer federation keep working");
  expect(service.status.detail).toContain("Choose Repair and pair iPhone");
  expect(service.status.detail).toContain("Nothing in Cloudflare changes");
  expect(service.status.detail).not.toMatch(/from scratch|version|build/i);
  expect(JSON.stringify(service.status)).not.toMatch(/private|fixture/);
  expect(state.boundary).not.toHaveBeenCalled();
  expect(state.saved).toBeUndefined();
  // An audit wrote the values back into the same saved gateway; nothing else changed.
  state.load.mockResolvedValue(setup);
  await service.run({ action: "connect-gateway" });
  expect(service.status).toMatchObject({ linked: true, state: "online" });
  expect(service.status.readiness).toBeUndefined();
  await service.run({ action: "connect-pair" });
  expect(new URL(service.status.invite!.url).searchParams.get("team")).toBe(setup.teamDomain);
});

const failing = (label: string, transient = false) => [
  { label, passed: false, transient }, ...Array.from({ length: 3 }, (_, index) => ({ label: "passing " + index, passed: true })),
];
it.each([
  ["no sign-in gateway", () => state.load.mockResolvedValue(undefined), { kind: "no-gateway" }],
  ["service-token gateway", () => state.load.mockResolvedValue({ ...setup, gate: "service-token" }),
    { kind: "not-sign-in", gate: "service-token" }],
  ["client-certificate gateway", () => state.load.mockResolvedValue({ ...setup, gate: undefined }), { kind: "not-sign-in", gate: "mtls" }],
  ["unfinished endpoint", () => state.load.mockResolvedValue({ ...setup, dnsId: undefined }), { kind: "unpublished" }],
  ["revoked validator", () => state.load.mockResolvedValue({ ...setup, verifier: { ...setup.verifier, revoked: true } }),
    { kind: "validator", revoked: true }],
  ["missing validator", () => state.load.mockResolvedValue({ ...setup, verifier: { clientId: "fixture" } }),
    { kind: "validator", revoked: false }],
  ["missing team domain", () => state.load.mockResolvedValue({ ...setup, teamDomain: undefined }),
    { kind: "verification-metadata", missing: ["team-domain"] }],
  ["gateway not listening", () => { state.offline = true; }, { kind: "gateway-unavailable" }],
  ["failed Access check", () => state.boundary.mockResolvedValue(failing("WebSocket upgrade without sign-in")),
    { kind: "access-checks", failed: ["WebSocket upgrade without sign-in"] }],
  ["unreachable edge", () => state.boundary.mockResolvedValue(failing("HTTPS request with service token", true)),
    { kind: "edge-unavailable" }],
  ["sign-in discovery", () => state.probe.mockRejectedValue(new Error("private")), { kind: "sign-in-discovery" }],
] as const)("names why a %s cannot pair phones, without exposing credentials", async (_name, arrange, readiness) => {
  await prepare();
  arrange();
  const service = getManagedConnect();
  await service.run({ action: "connect-gateway" });
  expect(service.status).toMatchObject({ linked: false, state: "failed", readiness });
  expect(service.status.detail).toBeTruthy();
  expect(service.status.compatibility).toBeUndefined();
  expect(JSON.stringify(service.status)).not.toMatch(/private|fixture/);
  if (readiness.kind !== "no-gateway") expect(service.status.detail).not.toMatch(/from scratch|version|build/i);
  expect(state.saved).toBeUndefined();
});

it("keeps retrying a linked gateway through transient problems and says why", async () => {
  await prepare();
  await getManagedConnect().run({ action: "connect-gateway" });
  await disposeManagedConnect();
  state.boundary.mockResolvedValueOnce(failing("HTTPS request with service token", true));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const service = getManagedConnect();
  await service.run({ action: "restore" });
  expect(service.status).toMatchObject({ linked: true, state: "reconnecting", readiness: { kind: "edge-unavailable" } });
  await vi.advanceTimersByTimeAsync(2000);
  expect(service.status).toMatchObject({ linked: true, state: "online" });
  expect(service.status.readiness).toBeUndefined();
});

it("brings a paired phone's route back after any transient outage, however long, without an operator", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom("gateway", "edge", "discovery", "network"), { minLength: 1, maxLength: 12 }),
    async outages => {
      await prepare();
      await getManagedConnect().run({ action: "connect-gateway" });
      await disposeManagedConnect();
      let next: typeof outages[number] | undefined;
      let attempts = 0;
      state.load.mockImplementation(async () => {
        next = outages[attempts++];
        state.offline = next === "gateway";
        return setup;
      });
      state.boundary.mockImplementation(async () => {
        if (next === "network") throw new Error("Endpoint probe failed (ENOTFOUND)");
        return next === "edge" ? failing("HTTPS request with service token", true)
          : Array.from({ length: 4 }, () => ({ passed: true }));
      });
      state.probe.mockImplementation(async () => {
        if (next === "discovery") throw new Error("unavailable");
        return hostname;
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const service = getManagedConnect();
        await service.run({ action: "restore" });
        for (let failed = 1; failed <= outages.length; failed++) {
          // Quiet at first, then visible to the operator, but never abandoned.
          expect(service.status).toMatchObject({ linked: true, state: failed <= 5 ? "reconnecting" : "failed" });
          expect(attempts).toBe(failed);
          // Exactly one check per period, so a long outage stays cheap.
          await vi.advanceTimersByTimeAsync(Math.min(60_000, 2000 * 2 ** (failed - 1)) - 1);
          expect(attempts).toBe(failed);
          await vi.advanceTimersByTimeAsync(1);
          await service.run({ action: "connect-status" });
        }
        expect(attempts).toBe(outages.length + 1);
        expect(service.status).toMatchObject({ linked: true, state: "online" });
      } finally {
        await disposeManagedConnect();
        vi.useRealTimers();
        state.offline = false;
        state.saved = undefined;
        await gateway.stop();
      }
    },
  ), { numRuns: 20, examples: [[Array.from({ length: 7 }, () => "edge" as const)]] });
});

it("blames an expired validator only when the edge refused it and the saved date has passed", async () => {
  await prepare();
  await getManagedConnect().run({ action: "connect-gateway" });
  const ids = ["https-auth", "https-anon", "wss-auth", "wss-anon"];
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom("passed", "failed", "transient"), { minLength: 4, maxLength: 4 }),
    fc.constantFrom(-86_400_000, 86_400_000, undefined),
    async (outcomes, offset) => {
      await disposeManagedConnect();
      const expiresAt = offset === undefined ? undefined : new Date(Date.now() + offset).toISOString();
      state.load.mockResolvedValue({ ...setup, verifier: { ...setup.verifier, expiresAt } });
      state.boundary.mockResolvedValue(outcomes.map((outcome, index) => ({
        id: ids[index], label: ids[index], passed: outcome === "passed", ...(outcome === "transient" && { transient: true }),
      })));
      const service = getManagedConnect();
      await service.run({ action: "restore" });
      // A stale saved date never takes a proven route down.
      const kind = outcomes.every(outcome => outcome === "passed") ? undefined
        : !outcomes.includes("failed") ? "edge-unavailable"
        : (outcomes[0] === "failed" || outcomes[2] === "failed") && offset !== undefined && offset < 0 ? "validator-expired"
        : "access-checks";
      expect(service.status.readiness?.kind).toBe(kind);
      expect(service.status.state === "online").toBe(kind === undefined);
    },
  ), { numRuns: 100, examples: [[["failed", "failed", "failed", "failed"], -86_400_000]] });
});

it("notes a likely build mismatch only for a paired phone that broke the session role exchange", async () => {
  const attach = vi.spyOn(FederationGatewayWebSocketServer.prototype, "attachPhone");
  await prepare();
  state.saved = {
    host: randomUUID(), hostname, privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
    gateway: { applicationId: "app", audience: "aud", team: setup.teamDomain }, devices: [{ key: "a", send: false }],
  };
  const service = getManagedConnect();
  await service.run({ action: "connect-gateway" });
  const closed = (session: Pick<Session, "peer" | "peerRole" | "closeCode">) => {
    expect(connectSessionShowsMismatch(session)).toBe(
      session.peer !== undefined && session.peerRole === undefined && session.closeCode === WireErrorCode.ERR_PROTOCOL_VIOLATION);
    attach.mock.calls[0][1].closed?.(session as Session);
  };
  const violation = WireErrorCode.ERR_PROTOCOL_VIOLATION;
  const dropped = WireErrorCode.ERR_PEER_DISCONNECTED;
  closed({ peer: undefined, peerRole: undefined, closeCode: violation });
  closed({ peer: "device-a", peerRole: undefined, closeCode: dropped });
  closed({ peer: "device-a", peerRole: undefined, closeCode: undefined });
  expect(service.status.compatibility).toBeUndefined();
  closed({ peer: "device-a", peerRole: undefined, closeCode: violation });
  expect(service.status).toMatchObject({
    linked: true, state: "online", compatibility: { detail: expect.stringContaining("matching PwrAgent builds") },
  });
  expect(service.status.readiness).toBeUndefined();
  closed({ peer: "device-a", peerRole: undefined, closeCode: dropped });
  expect(service.status.compatibility).toBeDefined();
  closed({ peer: "device-a", peerRole: Pwf3PeerRole.client, closeCode: violation });
  expect(service.status.compatibility).toBeUndefined();
  // A request arrives only after the role exchange: a matching build is now
  // connected, and the note goes before that session ever closes.
  closed({ peer: "device-a", peerRole: undefined, closeCode: violation });
  expect(service.status.compatibility).toBeDefined();
  const handle = attach.mock.calls[0][1].handle as (...args: unknown[]) => Promise<void>;
  await handle({ streamId: 1, lane: 1, frameType: 0, flags: 0 }, new AbortController().signal, { peer: "device-a" })
    .catch(() => {});
  expect(service.status.compatibility).toBeUndefined();
  // Unlinking discards the evidence along with the link.
  closed({ peer: "device-a", peerRole: undefined, closeCode: violation });
  await service.run({ action: "connect-unlink" });
  expect(service.status).toMatchObject({ linked: false, state: "off" });
  expect(service.status.compatibility).toBeUndefined();
});

type Phone = "a" | "b";
type PhoneStep =
  | { kind: "close"; phone: Phone; outcome: "mismatch" | "dropped" | "compatible" }
  | { kind: "request"; phone: Phone }
  | { kind: "revoke"; phone: Phone }
  | { kind: "setup-failure" }
  | { kind: "repair" }
  | { kind: "unlink" };

const phone = fc.constantFrom<Phone>("a", "b");
const phoneStep: fc.Arbitrary<PhoneStep> = fc.oneof(
  fc.record({ kind: fc.constant("close" as const), phone,
    outcome: fc.constantFrom("mismatch" as const, "dropped" as const, "compatible" as const) }),
  fc.record({ kind: fc.constant("request" as const), phone }),
  fc.record({ kind: fc.constant("revoke" as const), phone }),
  fc.constant({ kind: "setup-failure" as const }),
  fc.constant({ kind: "repair" as const }),
  fc.constant({ kind: "unlink" as const }),
);

/**
 * Replays phone sessions, revokes, setup failures and unlinks against the real
 * service. The note is evidence about one phone: it shows while Connect is
 * online and a phone still paired last broke the role exchange, and no other
 * phone's session or request speaks for it.
 */
async function replayPhones(steps: PhoneStep[]) {
  const attach = vi.spyOn(FederationGatewayWebSocketServer.prototype, "attachPhone");
  const keys = { a: Buffer.alloc(32, 1).toString("base64url"), b: Buffer.alloc(32, 2).toString("base64url") };
  state.saved = {
    host: randomUUID(), hostname, privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
    gateway: { applicationId: "app", audience: "aud", team: setup.teamDomain },
    devices: [{ key: keys.a, send: false }, { key: keys.b, send: false }],
  };
  const model = { linked: true, online: true, paired: new Set<Phone>(["a", "b"]), mismatched: new Set<Phone>() };
  const service = getManagedConnect();
  try {
    await service.run({ action: "restore" });
    for (const [index, step] of steps.entries()) {
      const options = attach.mock.lastCall?.[1];
      if (step.kind === "close" || step.kind === "request") {
        // Only a paired phone reaches an online Connect.
        if (!model.online || !options || !model.paired.has(step.phone)) continue;
        const peer = "device-" + keys[step.phone];
        if (step.kind === "request") {
          await options.handle({ streamId: 1, lane: 1, frameType: 0, flags: 0 } as never,
            new AbortController().signal, { peer } as Session).catch(() => {});
          model.mismatched.delete(step.phone);
        } else {
          options.closed?.({
            peer, peerRole: step.outcome === "compatible" ? Pwf3PeerRole.client : undefined,
            closeCode: step.outcome === "dropped" ? WireErrorCode.ERR_PEER_DISCONNECTED : WireErrorCode.ERR_PROTOCOL_VIOLATION,
          } as Session);
          if (step.outcome === "mismatch") model.mismatched.add(step.phone);
          else if (step.outcome === "compatible") model.mismatched.delete(step.phone);
        }
      } else if (step.kind === "revoke") {
        if (!model.online) continue;
        await service.run({ action: "connect-revoke", key: keys[step.phone] });
        model.paired.delete(step.phone);
      } else if (step.kind === "setup-failure" || step.kind === "repair") {
        if (!model.linked) continue;
        state.secure.mockImplementation(() => {
          if (step.kind === "setup-failure") throw new Error("No credential storage");
        });
        await service.run({ action: "connect-retry" });
        model.online = step.kind === "repair";
      } else {
        await service.run({ action: "connect-unlink" });
        model.linked = model.online = false;
        model.paired.clear();
        model.mismatched.clear();
      }
      const noted = model.online && [...model.mismatched].some(paired => model.paired.has(paired));
      expect({ index, state: service.status.state, noted: service.status.compatibility !== undefined })
        .toEqual({ index, state: model.online ? "online" : model.linked ? "failed" : "off", noted });
    }
  } finally {
    await disposeManagedConnect();
    attach.mockRestore();
    state.secure.mockReset();
    state.saved = undefined;
  }
}

it("keeps one phone's mismatch while another paired phone connects", async () => {
  await prepare();
  await replayPhones([
    { kind: "close", phone: "a", outcome: "mismatch" },
    { kind: "close", phone: "b", outcome: "compatible" },
    { kind: "request", phone: "b" },
  ]);
});

it("drops the note with the phone that showed the mismatch", async () => {
  await prepare();
  await replayPhones([{ kind: "close", phone: "a", outcome: "mismatch" }, { kind: "revoke", phone: "a" }]);
});

it("never shows the note beside a setup failure without a readiness", async () => {
  await prepare();
  await replayPhones([
    { kind: "close", phone: "a", outcome: "mismatch" },
    { kind: "setup-failure" },
    { kind: "repair" },
  ]);
});

it("shows the mismatch note only for a paired phone's latest evidence while online", async () => {
  await prepare();
  await fc.assert(fc.asyncProperty(fc.array(phoneStep, { minLength: 1, maxLength: 12 }), replayPhones), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});
