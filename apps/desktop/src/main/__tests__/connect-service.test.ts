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
import { connectPeerDisplayLabels, connectSessionShowsMismatch, disposeManagedConnect, getManagedConnect } from "../federation/connect-service";
import { ConnectReads } from "../federation/connect-reads";
import type { PhoneIngress } from "../federation/pwrdrvr-connect";
import { PhoneRelay } from "@pwragent/federation/pwf3-transport/phone-relay";
import { phoneGatewayTag } from "@pwragent/federation/pwr-connect/phone";

const tailHost = "studio.example.ts.net";
const tailHeaders = { host: tailHost, "tailscale-user-login": "operator@example.com" };
const defaultServeHandler = {
  host: tailHost, port: 443, https: true, funnel: false, proxyPort: 12345, loopbackTarget: true,
};
const serve = vi.hoisted(() => vi.fn<() => Promise<{
  connected: boolean;
  dnsName?: string;
  deviceState?: string;
  tailnetIPv4?: string;
  tailnetIPv6?: string;
  magicDnsEnabled?: boolean;
  diagnostic?: { code: string; command: string; checkedAt: string };
  serve: { state: string; proxyPort?: number; funnel: boolean; handlers?: Array<{ host: string; port: number; https: boolean; funnel: boolean; proxyPort?: number; loopbackTarget: boolean }> };
}>>(async () => ({
  connected: true, dnsName: "studio.example.ts.net", deviceState: "running",
  tailnetIPv4: "100.64.10.1", tailnetIPv6: "fd7a:115c:a1e0::1", magicDnsEnabled: true,
  serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [
    { host: "studio.example.ts.net", port: 443, https: true, funnel: false, proxyPort: 12345, loopbackTarget: true },
  ] },
})));
vi.mock("../federation/federation-tailscale", () => ({ getFederationTailscaleService: () => ({ readStatus: serve }) }));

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
  localId: "pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  peers: [] as Array<{ target: { scope: "remote"; instanceId: string }; label: string; shortLabel?: string }>,
  omissions: [] as { label: string; reason: string }[],
  labels: vi.fn<(listener: () => void) => () => void>(() => () => {}),
  saved: undefined as ConnectRegistration | undefined,
  release: vi.fn(), secure: vi.fn(), load: vi.fn(), boundary: vi.fn(), probe: vi.fn(),
  remote: vi.fn<(listener: (event: object) => void) => () => void>(() => () => {}),
  ingress: undefined as PhoneIngress | undefined, lease: true,
  version: 1, offline: false, subscribe: vi.fn<(listener: (change: object) => void) => () => void>(() => () => {}),
  listener: { mode: "gateway" as "disabled" | "client" | "gateway" | "dual", listenHost: "0.0.0.0", listenPort: 12345, listenerRunning: true },
  loopbackPort: 12345 as number | undefined,
  failSave: false,
}));
let gateway: FederationGatewayWebSocketServer;
let endpoint = "";
const connectBridge = new ConnectBridge();
vi.mock("../federation/federation-runtime", () => ({ getDesktopFederationRuntime: () => ({
  connectBridge,
  connectGateway: () => (state.offline ? undefined : gateway),
  directConnectGateway: () => (state.offline || !state.listener.listenerRunning ? undefined : gateway),
  directListenerInfo: () => state.listener,
  loopbackListenPort: () => (state.offline ? undefined : state.loopbackPort),
  localFederationDisplayName: () => state.name,
  localFederationInstanceId: () => state.localId,
  connectedPeerTargets: () => state.peers,
  phoneOmissions: () => state.omissions,
  onPeerLabelsChanged: state.labels,
  onRemoteBackendEvent: state.remote,
  setPhoneIngress: (ingress?: PhoneIngress) => { state.ingress = ingress; },
}) }));
vi.mock("../federation/cloudflare-security-validation", () => ({ validateCloudflareBoundary: state.boundary }));
vi.mock("../federation/cloudflare-access-sign-in", () => ({ getCloudflareAccessSignIn: () => ({ probe: state.probe }) }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({ onEvent: state.subscribe }) }));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [] }) }));
vi.mock("../runtime-lease-manager", () => ({
  getRuntimeLeaseManager: () => ({
    acquire: () => ({ acquired: true }), release: state.release, snapshot: () => ({ leaseHeld: state.lease }),
  }),
}));
vi.mock("../federation/cloudflare-setup-storage", async importOriginal => {
  const actual = await importOriginal<typeof import("../federation/cloudflare-setup-storage")>();
  return {
    ...actual,
    requireSecureStorage: state.secure,
    loadCloudflareSetup: state.load,
    getCloudflareSetupStorageVersion: () => state.version,
    hasConnectRegistration: async () => Boolean(state.saved),
    loadConnectRegistration: async () => state.saved,
    saveConnectRegistration: async (registration?: ConnectRegistration) => {
      if (state.failSave) throw new Error("storage locked");
      state.saved = registration;
    },
  };
});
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
  state.lease = true;
  state.name = "Studio";
  state.ingress = undefined;
  state.listener = { mode: "gateway", listenHost: "0.0.0.0", listenPort: 12345, listenerRunning: true };
  state.loopbackPort = 12345;
  state.failSave = false;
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

it("reads another computer again when something starts or stops waiting there", async () => {
  await prepare();
  const read = vi.spyOn(ConnectReads.prototype, "invalidateRemote").mockImplementation(() => {});
  await getManagedConnect().run({ action: "connect-gateway" });
  const receive = state.remote.mock.lastCall![0];
  const reads = (method: string, params: object, scope = "remote") => {
    read.mockClear();
    receive({ backend: "codex", federationTarget: { scope, instanceId: "owner" }, notification: { method, params } });
    return read.mock.calls.map(([owner]) => owner);
  };
  // An approval changes no thread row, and neither does a to-do.
  expect(reads("thread/operatorRequests/changed", { reason: "requests" })).toEqual(["owner"]);
  expect(reads("thread/operatorRequests/changed", { reason: "questions", backend: "codex", threadId: "t" })).toEqual(["owner"]);
  expect(reads("thread/todos/delta", { epoch: "e", revision: 1 })).toEqual(["owner"]);
  expect(reads("thread/todos/changed", {})).toEqual(["owner"]);
  // Looking at one answers nothing.
  expect(reads("thread/operatorRequests/changed", { reason: "seen" })).toEqual([]);
  expect(reads("thread/operatorRequests/changed", { reason: "requests" }, "local")).toEqual([]);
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
  const emit = (method: string, threadId: string, extra = {}, params = {}) => {
    for (const [event] of state.subscribe.mock.calls) event({ backend: "codex", notification: { method, params: { threadId, ...params } }, ...extra });
  };
  emit("thread/rewound", "remote", { federationTarget: { scope: "remote" } });
  emit("item/agentMessage/delta", "stream");
  // Only a phone with the thread open shows a call that starts. ConnectLive
  // tells it, without rereading every list and dashboard.
  emit("item/started", "tool", {}, { item: { id: "call", type: "commandExecution", command: "pnpm test" } });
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
  // Neither has revoked anyone, so neither may say that its list is empty.
  expect(detached).toThrow("not active");
  await service.run({ action: "connect-revoke", key });
  expect(pins().map(pin => pin.id)).toEqual(["device-" + retained]);
  state.version++;
  expect(pins).toThrow("not active");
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

it("admits only tailnet Serve upgrades for a Tailscale phone", async () => {
  await prepare();
  const service = getManagedConnect();
  await service.run({ action: "connect-tailscale" });
  expect(service.status.state).toBe("online");
  await service.run({ action: "connect-pair" });
  for (const host of [hostname, tailHost]) for (const user of ["", "operator"]) for (const cloudflare of [false, true]) {
    const socket = new WebSocket(endpoint, subprotocol, { headers: {
      ...deviceHeaders, host, "tailscale-user-login": user, ...(cloudflare && { "cf-ray": "ray" }),
    } });
    if (host === tailHost && user && !cloudflare) {
      await once(socket, "open");
      socket.close();
    } else await expect(once(socket, "open")).rejects.toThrow("403");
  }
});

it.each([false, true])("refuses a stale listener or Funnel (funnel=%s)", async funnel => {
  await prepare();
  serve.mockResolvedValueOnce({ connected: true, dnsName: tailHost,
    serve: { state: funnel ? "on" : "stale-port", proxyPort: 12345, funnel } });
  await getManagedConnect().run({ action: "connect-tailscale" });
  expect(getManagedConnect().status.state).toBe("failed");
  expect(state.saved).toBeUndefined();
});

it("supports non-default Serve HTTPS port end to end and rejects mismatched Serve host or HTTP-only handler before QR", async () => {
  await prepare();
  // Mismatched Serve hostname must be rejected before issuing a QR.
  serve.mockResolvedValueOnce({
    connected: true, dnsName: tailHost,
    serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [
      { host: "other.example.ts.net", port: 443, https: true, funnel: false, proxyPort: 12345, loopbackTarget: true },
    ] },
  });
  await getManagedConnect().run({ action: "connect-tailscale" });
  expect(getManagedConnect().status.state).toBe("failed");
  expect(getManagedConnect().status.detail).toMatch(/other\.example\.ts\.net/);
  expect(state.saved).toBeUndefined();

  // HTTP-only Serve handler must be rejected before issuing a QR.
  serve.mockResolvedValueOnce({
    connected: true, dnsName: tailHost,
    serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [
      { host: tailHost, port: 8080, https: false, funnel: false, proxyPort: 12345, loopbackTarget: true },
    ] },
  });
  await getManagedConnect().run({ action: "connect-tailscale" });
  expect(getManagedConnect().status.state).toBe("failed");
  expect(getManagedConnect().status.detail).toMatch(/HTTP.*8080/);
  expect(state.saved).toBeUndefined();

  // Alternate HTTPS port 8443 works end to end and requires matching Host: host:8443.
  serve.mockImplementation(async () => ({
    connected: true, dnsName: tailHost,
    serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [
      { host: tailHost, port: 8443, https: true, funnel: false, proxyPort: 12345, loopbackTarget: true },
    ] },
  }));
  try {
    const service = getManagedConnect();
    await service.run({ action: "connect-tailscale" });
    expect(service.status.state).toBe("online");
    expect(service.status.port).toBe(8443);
    expect(state.saved?.port).toBe(8443);
    await service.run({ action: "connect-pair" });
    const params = new URL(service.status.invite!.url).searchParams;
    expect(params.get("access")).toBe("tailscale");
    expect(params.get("host")).toBe(tailHost);
    expect(params.get("port")).toBe("8443");

    // Host without :8443 is rejected; Host with :8443 is admitted.
    const wrongHost = new WebSocket(endpoint, subprotocol, { headers: { ...deviceHeaders, ...tailHeaders } });
    await expect(once(wrongHost, "open")).rejects.toThrow("403");
    const rightHost = new WebSocket(endpoint, subprotocol, { headers: { ...deviceHeaders, ...tailHeaders, host: `${tailHost}:8443` } });
    await once(rightHost, "open");
    rightHost.close();
  } finally {
    serve.mockImplementation(async () => ({
      connected: true, dnsName: tailHost,
      serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] },
    }));
  }
});

it("property: Serve QR is issued only when a handler matches dnsName, HTTPS, loopback target, Funnel off, and listen port", async () => {
  await prepare();
  try {
    await fc.assert(fc.asyncProperty(
      fc.record({
        host: fc.constantFrom(tailHost, "other.example.ts.net"),
        port: fc.constantFrom(443, 8443, 10000),
        https: fc.boolean(),
        funnel: fc.boolean(),
        loopbackTarget: fc.boolean(),
        proxyPort: fc.constantFrom(12345, 9999),
      }),
      async handler => {
        await disposeManagedConnect();
        state.saved = undefined;
        serve.mockResolvedValue({
          connected: true,
          dnsName: tailHost,
          serve: {
            state: handler.proxyPort === 12345 ? "on" : "stale-port",
            proxyPort: handler.proxyPort,
            funnel: handler.funnel,
            handlers: [handler],
          },
        });
        const service = getManagedConnect();
        await service.run({ action: "connect-tailscale" });
        const valid = handler.host === tailHost && handler.https && !handler.funnel
          && handler.loopbackTarget && handler.proxyPort === 12345;
        expect(service.status.state).toBe(valid ? "online" : "failed");
        if (valid) {
          await service.run({ action: "connect-pair" });
          const url = new URL(service.status.invite!.url);
          expect(url.searchParams.get("host")).toBe(tailHost);
          expect(url.searchParams.get("port")).toBe(handler.port === 443 ? null : String(handler.port));
        } else {
          expect(state.saved).toBeUndefined();
          await expect(service.run({ action: "connect-pair" })).rejects.toThrow("offline");
        }
      },
    ), { numRuns: 24 });
  } finally {
    serve.mockImplementation(async () => ({
      connected: true, dnsName: tailHost,
      serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] },
    }));
  }
});

it.each([[false, false], [true, false], [false, true], [true, true]])("restores only explicitly approved phone keys and persists revocation (send=%s, tailscale=%s)", async (send, tailscale) => {
  await prepare();
  const ingress = vi.spyOn(connectBridge, "phone");
  await getManagedConnect().run({ action: tailscale ? "connect-tailscale" : "connect-gateway" });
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
  expect(params.get("access")).toBe(tailscale ? "tailscale" : "oauth");
  expect(params.get("host")).toBe(tailscale ? tailHost : hostname);
  expect(params.get("name")).toBe("Studio");
  expect(params.get("team")).toBe(tailscale ? null : setup.teamDomain);
  const connect = async (id: string) => {
    const headers = tailscale ? tailHeaders : { host: hostname, "cf-access-jwt-assertion": "valid" };
    const socket = new WebSocket(endpoint, subprotocol, { headers: { ...deviceHeaders, ...headers } });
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

it("restores saved Tailscale Serve phones on offline cold start and allows durable revocation without attaching the route", async () => {
  await prepare();
  const attach = vi.spyOn(gateway, "attachPhone");
  const phoneA = Buffer.alloc(32, 1).toString("base64url");
  const phoneB = Buffer.alloc(32, 2).toString("base64url");
  state.saved = {
    host: randomUUID(),
    hostname: tailHost,
    tailscale: true,
    privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
    devices: [
      { key: phoneA, send: true, permissions: ["attachments", "git"] },
      { key: phoneB, send: false },
    ],
  };
  serve.mockResolvedValue({ connected: true, dnsName: tailHost, serve: { state: "off", funnel: false } });
  const service = getManagedConnect();
  await service.run({ action: "restore" });
  expect(service.status.linked).toBe(true);
  expect(service.status.state).toBe("failed");
  expect(service.status.hostname).toBe(tailHost);
  expect(service.status.devices).toEqual([
    { key: phoneA, send: true, permissions: ["attachments", "git"] },
    { key: phoneB, send: false },
  ]);
  expect(attach).not.toHaveBeenCalled();
  expect(state.ingress).toBeUndefined();
  await expect(service.run({ action: "connect-pair" })).rejects.toThrow("offline");
  await expect(service.run({ action: "connect-permission", key: phoneA, permission: "terminal", allow: true })).rejects.toThrow("offline");

  await service.run({ action: "connect-permission", key: phoneA, permission: "attachments", allow: false });
  await service.run({ action: "connect-revoke", key: phoneB });
  expect(attach).not.toHaveBeenCalled();
  expect(state.ingress).toBeUndefined();
  expect(state.saved.devices).toEqual([{ key: phoneA, send: true, permissions: ["git"] }]);
  expect(state.saved.removed).toEqual([phoneB]);
  expect(service.status.devices).toEqual([{ key: phoneA, send: true, permissions: ["git"] }]);

  // Restart while still offline, then recover Serve.
  await disposeManagedConnect();
  const restarted = getManagedConnect();
  await restarted.run({ action: "restore" });
  expect(restarted.status.devices).toEqual([{ key: phoneA, send: true, permissions: ["git"] }]);
  expect(attach).not.toHaveBeenCalled();

  serve.mockResolvedValue({ connected: true, dnsName: tailHost, serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] } });
  await restarted.run({ action: "connect-retry" });
  expect(restarted.status.state).toBe("online");
  expect(attach).toHaveBeenCalledTimes(1);
  expect(state.ingress).toBeUndefined();
  expect(restarted.status.devices).toEqual([{ key: phoneA, send: true, permissions: ["git"] }]);
  expect(attach.mock.calls[0]![1].local!.pins().map(pin => pin.id)).toEqual(["device-" + phoneA]);
});

it("model: offline restore, revoke, permission withdrawal and restart never re-enable revoked phones or attach offline", async () => {
  await prepare();
  const attach = vi.spyOn(gateway, "attachPhone");
  const keys = [1, 2, 3].map(n => Buffer.alloc(32, n).toString("base64url"));
  try {
    await fc.assert(fc.asyncProperty(
    fc.array(fc.oneof(
      fc.record({ kind: fc.constant("serve-state" as const), online: fc.boolean() }),
      fc.record({ kind: fc.constant("restore" as const) }),
      fc.record({ kind: fc.constant("retry" as const) }),
      fc.record({ kind: fc.constant("restart" as const) }),
      fc.record({ kind: fc.constant("revoke" as const), key: fc.constantFrom(...keys) }),
      fc.record({ kind: fc.constant("withdraw-attachments" as const), key: fc.constantFrom(...keys) }),
    ), { minLength: 4, maxLength: 16 }),
    async steps => {
      await disposeManagedConnect();
      attach.mockClear();
      let serveOnline = false;
      serve.mockImplementation(async () => serveOnline
        ? { connected: true, dnsName: tailHost, serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] } }
        : { connected: true, dnsName: tailHost, serve: { state: "off", funnel: false } });
      state.saved = {
        host: randomUUID(),
        hostname: tailHost,
        tailscale: true,
        privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
        devices: keys.map(key => ({ key, send: true, permissions: ["attachments"] })),
      };
      const expectedKeys = new Set(keys);
      const expectedAttachments = new Set(keys);
      let loaded = false;
      for (const step of steps) {
        const service = getManagedConnect();
        if (step.kind === "serve-state") {
          serveOnline = step.online;
        } else if (step.kind === "restart") {
          await disposeManagedConnect();
          loaded = false;
        } else if (step.kind === "restore" || step.kind === "retry") {
          const beforeAttach = attach.mock.calls.length;
          await service.run({ action: step.kind === "restore" ? "restore" : "connect-retry" });
          loaded = true;
          expect(service.status.linked).toBe(true);
          expect(service.status.route).toBe("tailscale-serve");
          expect(service.status.devices?.map(d => d.key)).toEqual([...expectedKeys]);
          expect(state.ingress).toBeUndefined();
          if (!serveOnline) {
            expect(attach.mock.calls.length).toBe(beforeAttach);
            expect(service.status.state).toBe("failed");
          } else {
            expect(service.status.state).toBe("online");
            const latestPins = attach.mock.calls.at(-1)![1].local!.pins();
            expect(latestPins.map(pin => pin.id)).toEqual([...expectedKeys].map(k => "device-" + k));
          }
        } else if (step.kind === "revoke") {
          if (!loaded) continue;
          const beforeAttach = attach.mock.calls.length;
          await service.run({ action: "connect-revoke", key: step.key });
          expectedKeys.delete(step.key);
          expectedAttachments.delete(step.key);
          expect(attach.mock.calls.length).toBe(beforeAttach);
          expect(state.ingress).toBeUndefined();
          expect(state.saved?.devices.map(d => d.key)).toEqual([...expectedKeys]);
        } else if (step.kind === "withdraw-attachments") {
          if (!loaded || !expectedKeys.has(step.key)) continue;
          const beforeAttach = attach.mock.calls.length;
          await service.run({ action: "connect-permission", key: step.key, permission: "attachments", allow: false });
          expectedAttachments.delete(step.key);
          expect(attach.mock.calls.length).toBe(beforeAttach);
          expect(state.ingress).toBeUndefined();
          const savedDevice = state.saved?.devices.find(d => d.key === step.key);
          expect(savedDevice?.permissions?.includes("attachments") ?? false).toBe(false);
        }
      }
    },
  ), { numRuns: 12 });
  } finally {
    serve.mockImplementation(async () => ({
      connected: true, dnsName: tailHost, serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] },
    }));
  }
});

it("does not drop a live Tailscale Serve route on Cloudflare storage changes or a wrong-route request", async () => {
  await prepare();
  const service = getManagedConnect();
  await service.run({ action: "connect-tailscale" });
  expect(service.status.state).toBe("online");
  expect(service.status.route).toBe("tailscale-serve");
  // Cloudflare setup changes and closeCloudflareConnections must leave Serve open.
  state.version++;
  gateway.closeCloudflareConnections();
  // A mismatched Cloudflare link request must fail without tearing down Serve.
  await expect(service.run({ action: "connect-gateway" })).rejects.toThrow(/Unlink/);
  expect(service.status.state).toBe("online");
  expect(service.status.route).toBe("tailscale-serve");
  await service.run({ action: "connect-pair" });
  const socket = new WebSocket(endpoint, subprotocol, { headers: { ...deviceHeaders, ...tailHeaders } });
  await once(socket, "open");
  socket.close();
});

it("explains missing computers only while a phone is paired", async () => {
  await prepare();
  await getManagedConnect().run({ action: "connect-gateway" });
  const key = "A".repeat(43);
  await disposeManagedConnect();
  state.saved = { ...state.saved!, devices: [{ key, send: true }] };
  state.omissions = [{ label: "Laptop", reason: "protocol" }];
  onTestFinished(() => { state.omissions = []; });
  const service = getManagedConnect();
  await service.run({ action: "restore" });
  expect(service.status.omitted).toEqual(state.omissions);
  expect(service.status.relayGateway).toBe(state.localId);
  expect(service.status.relayGateway).not.toBe(state.saved?.host);
  // Without a phone there is nothing to explain.
  await service.run({ action: "connect-revoke", key });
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

it("prefers short peer labels and never exposes raw pwr_ instance IDs in Connect invite or dashboard labels", async () => {
  await prepare();
  const peerAId = "pwr_10000001-aaaa-4bbb-8ccc-000000000001";
  const peerBId = "pwr_10000002-aaaa-4bbb-8ccc-000000000002";
  const devId = "pwr_11111111-2222-4333-8444-555555555555";
  state.name = state.localId;
  state.peers = [
    { target: { scope: "remote", instanceId: peerAId }, label: peerAId },
    { target: { scope: "remote", instanceId: peerBId }, label: "Build-Laptop.local", shortLabel: "Workstation B" },
    { target: { scope: "remote", instanceId: devId }, label: "Workstation A / dev" },
  ];
  try {
    const labels = connectPeerDisplayLabels(state.peers);
    expect(labels.has(peerAId)).toBe(false);
    expect(labels.get(peerBId)).toBe("Workstation B");
    expect(labels.get(devId)).toBe("Workstation A / dev");
    const service = getManagedConnect();
    await service.run({ action: "connect-gateway" });
    await service.run({ action: "connect-pair" });
    const inviteUrl = new URL(service.status.invite!.url);
    expect(inviteUrl.searchParams.get("name")).toBe("Computer");
    expect(inviteUrl.searchParams.get("name")).not.toContain("pwr_");
    await disposeManagedConnect();
  } finally {
    state.name = "Studio";
    state.peers = [];
  }
});

const [phoneA, phoneB] = [1, 2].map(byte => Buffer.alloc(32, byte).toString("base64url")) as [string, string];

/** A linked gateway with two approved phones. */
async function linked() {
  await prepare();
  await getManagedConnect().run({ action: "connect-gateway" });
  await disposeManagedConnect();
  expect(state.ingress).toBeUndefined();
  state.saved = { ...state.saved!, devices: [{ key: phoneA, send: true }, { key: phoneB, send: false }] };
  return getManagedConnect();
}

it("answers approved phones over PwrDrvr Connect whatever the state of Cloudflare", async () => {
  const service = await linked();
  const failures = {
    "edge down": () => state.boundary.mockResolvedValue(Array.from({ length: 4 }, () => ({ passed: false, transient: true }))),
    "checks refused": () => state.boundary.mockResolvedValue(Array.from({ length: 4 }, () => ({ passed: false, label: "x" }))),
    "validator expired": () => {
      state.load.mockResolvedValue({ ...setup, verifier: { ...setup.verifier, expiresAt: "2020-01-01T00:00:00Z" } });
      state.boundary.mockResolvedValue([{ id: "https-auth", passed: false }, ...Array.from({ length: 3 }, () => ({ passed: true }))]);
    },
    "no listener": () => { state.offline = true; },
    "no sign-in discovery": () => state.probe.mockRejectedValue(new Error("down")),
    "DNS pending": () => state.load.mockResolvedValue({ ...setup, dnsCheckAfter: Date.now() + 120_000 }),
  };
  for (const [name, fail] of Object.entries(failures)) {
    fail();
    await service.run({ action: "restore" });
    expect(service.status.state, name).not.toBe("online");
    expect(state.ingress!.keys(), name).toEqual([phoneA, phoneB]);
    // The operator still sees whom this computer admits.
    expect(service.status.devices, name).toHaveLength(2);
    state.load.mockResolvedValue(setup);
    state.boundary.mockResolvedValue(Array.from({ length: 4 }, () => ({ passed: true })));
    state.probe.mockResolvedValue(hostname);
    state.offline = false;
  }
  const { ingress } = state;
  await service.run({ action: "restore" });
  expect(service.status.state).toBe("online");
  // Cloudflare coming back does not end the sessions that did not need it.
  expect(state.ingress).toBe(ingress);
  const key = Pwf3IdentityKeyStore.fromPem(state.saved!.host, state.saved!.privateKeyPem).key;
  expect(ingress!.tag).toBe(phoneGatewayTag(key));
});

it("admits nobody over PwrDrvr Connect once the approvals no longer stand", async () => {
  const service = await linked();
  const changes = [
    { gate: "service-token" }, { verifier: { ...setup.verifier, revoked: true } }, { hostname: "other.example.com" },
    { applicationId: "another" }, { applicationAud: "another" }, { teamDomain: "another.cloudflareaccess.com" }, { dnsId: undefined },
  ];
  for (const change of changes) {
    state.load.mockResolvedValue(setup);
    await service.run({ action: "restore" });
    const { keys } = state.ingress!;
    expect(keys()).toHaveLength(2);
    state.load.mockResolvedValue({ ...setup, ...change });
    await service.run({ action: "restore" });
    expect(state.ingress).toBeUndefined();
    expect(keys()).toEqual([]);
  }
  state.load.mockResolvedValue(setup);
  await service.run({ action: "restore" });
  const { keys } = state.ingress!;
  // Another process took the profile over.
  state.lease = false;
  expect(keys()).toEqual([]);
  state.lease = true;
  expect(keys()).toHaveLength(2);
  // Someone saved another gateway setup. Nothing checked it yet.
  state.version++;
  expect(keys()).toEqual([]);
  await service.run({ action: "restore" });
  expect(state.ingress!.keys()).toHaveLength(2);
  const { gateway: _gateway, ...legacy } = state.saved!;
  state.saved = legacy;
  await service.run({ action: "restore" });
  expect(state.ingress).toBeUndefined();
});

it("removes a phone at once while a check of Cloudflare holds everything else up", async () => {
  const service = await linked();
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<object[]>();
  state.boundary.mockImplementationOnce(() => { checking.resolve(); return release.promise; });
  const restoring = service.run({ action: "restore" });
  await checking.promise;
  let pins!: () => readonly { id: string }[];
  const refreshed = vi.fn();
  vi.spyOn(PhoneRelay.prototype, "answer").mockImplementation(function (this: PhoneRelay) {
    const { local } = (this as unknown as { options: { local: { pins: typeof pins; subscribe(run: () => void): void } } }).options;
    pins = local.pins;
    local.subscribe(refreshed);
    return Promise.reject(new Error("not in this test"));
  });
  await expect(state.ingress!.answer(phoneA, {} as never, AbortSignal.timeout(1000))).rejects.toThrow();
  expect(pins()).toHaveLength(2);
  const removing = service.run({ action: "connect-revoke", key: phoneA });
  expect(refreshed).toHaveBeenCalledOnce();
  expect(pins().map(pin => pin.id)).toEqual(["device-" + phoneB]);
  expect(state.ingress!.keys()).toEqual([phoneB]);
  // The check began with the older list. Its end must not bring the phone back.
  release.resolve(Array.from({ length: 4 }, () => ({ passed: false, transient: true })));
  await restoring;
  expect(state.ingress!.keys()).toEqual([phoneB]);
  // Cloudflare is still down, and the removal is saved all the same.
  await removing;
  expect(state.saved!.devices).toEqual([{ key: phoneB, send: false }]);
  expect(service.status.devices).toEqual([{ key: phoneB, send: false }]);
  // It was away. When it comes back, also after a restart here, it is told so, and has no approval.
  expect(state.ingress!.removed!()).toEqual([phoneA]);
  await disposeManagedConnect();
  const restarted = getManagedConnect();
  await restarted.run({ action: "restore" });
  expect([state.ingress!.keys(), state.ingress!.removed!()]).toEqual([[phoneB], [phoneA]]);
  await restarted.run({ action: "connect-unlink" });
  expect(state.ingress).toBeUndefined();
  expect(pins).toThrow("not active");
});

it("keeps optional phone permissions per device, including across restore and a delayed policy check", async () => {
  const service = await linked();
  const attach = vi.spyOn(gateway, "attachPhone");
  await service.run({ action: "restore" });
  const local = attach.mock.calls.at(-1)![1].local!;
  const grants = () => local.pins().map(pin => pin.scopes);
  const edit = (allow: boolean, key = phoneA) => service.run({ action: "connect-permission", permission: "attachments", key, allow });
  expect(grants()).toEqual([15n, 3n]);
  await expect(edit(true, phoneB)).rejects.toThrow(/sending/);
  await expect(edit(true, "missing")).rejects.toThrow(/sending/);
  await expect(service.run({ action: "connect-permission", permission: "admin", key: phoneA, allow: true } as never)).rejects.toThrow(/permission/);
  await edit(true);
  expect(grants()).toEqual([527n, 3n]);
  expect(state.saved!.devices[0].permissions).toEqual(["attachments"]);
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<object[]>();
  state.boundary.mockImplementationOnce(() => { checking.resolve(); return release.promise; });
  const restoring = service.run({ action: "restore" });
  await checking.promise;
  let active!: () => readonly { scopes: bigint }[];
  const refreshed = vi.fn();
  vi.spyOn(PhoneRelay.prototype, "answer").mockImplementation(function (this: PhoneRelay) {
    const { local } = (this as unknown as { options: { local: { pins: typeof active; subscribe(run: () => void): void } } }).options;
    active = local.pins;
    local.subscribe(refreshed);
    return Promise.reject(new Error("not in this test"));
  });
  await expect(state.ingress!.answer(phoneA, {} as never, AbortSignal.timeout(1000))).rejects.toThrow();
  expect(active()[0].scopes).toBe(527n);
  const disabling = edit(false);
  try {
    expect(active()[0].scopes).toBe(15n);
    expect(refreshed).toHaveBeenCalledOnce();
  } finally {
    release.resolve(Array.from({ length: 4 }, () => ({ passed: false, transient: true })));
    await restoring;
    await disabling;
  }
  expect(active()[0].scopes).toBe(15n);
  expect(state.saved!.devices[0]).toEqual({ key: phoneA, send: true });
});

it.each([4, 8, 16])("never reopens attachments across queued grant changes on %i paired phones", async count => {
  const service = await linked();
  const devices = Array.from({ length: count }, (_, index) => ({
    key: Buffer.alloc(32, index + 1).toString("base64url"), send: true,
  }));
  state.saved = { ...state.saved!, devices };
  const attach = vi.spyOn(gateway, "attachPhone");
  await service.run({ action: "restore" });
  const local = attach.mock.calls.at(-1)![1].local!;
  const observed: bigint[][] = [];
  const stop = local.subscribe(() => observed.push(local.pins().map(pin => pin.scopes)));
  const change = (allow: boolean) => service.run({ action: "connect-permission", permission: "attachments", key: phoneA, allow });
  try {
    // Deliberately queue both before the first approval has finished saving.
    await Promise.all([change(true), change(false)]);
    expect(observed.length).toBe(3);
    expect(observed.flat()).toEqual(Array(count * 3).fill(15n));
    await change(true);
    expect(local.pins().map(pin => pin.scopes)).toEqual([527n, ...Array(count - 1).fill(15n)]);
    await Promise.all([change(false), change(true), change(false)]);
    expect(observed.slice(4).flat()).toEqual(Array(count * 5).fill(15n));
    expect(state.saved!.devices).toEqual(devices);
  } finally {
    stop();
  }
});

it("pairs over Direct over tailnet with Tailscale Serve off, isolates PwrDrvr Connect and Cloudflare, and supports offline revocation", async () => {
  await prepare();
  state.load.mockResolvedValue(undefined);
  // Serve is completely off; Direct over tailnet must still work.
  serve.mockImplementation(async () => ({
    connected: true,
    deviceState: "running",
    dnsName: "studio.example.ts.net",
    magicDnsEnabled: true,
    tailnetIPv4: "100.64.10.1",
    tailnetIPv6: "fd7a:115c:a1e0::1",
    serve: { state: "off", funnel: false, handlers: [] },
  }));
  const attach = vi.spyOn(gateway, "attachPhone");
  try {
    const service = getManagedConnect();
    await service.run({ action: "connect-tailscale-direct" });
    expect(service.status).toMatchObject({
      linked: true,
      state: "online",
      route: "tailscale-direct",
      hostname: "studio.example.ts.net",
      port: 12345,
    });
    // Direct never persists `tailscale: true` (protects older builds on downgrade)
    // and never registers PwrDrvr Connect relay ingress or touches Cloudflare checks.
    expect(state.saved?.direct).toBe(true);
    expect(state.saved?.tailscale).toBeUndefined();
    expect(state.saved?.port).toBe(12345);
    expect(state.ingress).toBeUndefined();
    expect(state.boundary).not.toHaveBeenCalled();
    expect(attach.mock.calls.at(-1)?.[2]).toMatchObject({ kind: "tailscale-direct", port: 12345 });

    // Issue a Direct pairing QR and inspect its parameters.
    await service.run({ action: "connect-pair" });
    const inviteUrl = new URL(service.status.invite!.url);
    expect(inviteUrl.searchParams.get("access")).toBe("tailscale-direct");
    expect(inviteUrl.searchParams.get("host")).toBe("studio.example.ts.net");
    expect(inviteUrl.searchParams.get("port")).toBe("12345");
    expect(inviteUrl.searchParams.get("team")).toBeNull();

    // Wrong-route requests fail BEFORE stopping the live Direct route.
    await expect(service.run({ action: "connect-tailscale" })).rejects.toThrow(/Unlink the existing gateway first/);
    await expect(service.run({ action: "connect-gateway" })).rejects.toThrow(/Unlink the existing gateway first/);
    expect(service.status.state).toBe("online");
    expect(service.status.route).toBe("tailscale-direct");

    // Cloudflare setup storage changes do not drop the Direct phone route.
    const local = attach.mock.calls.at(-1)![1].local!;
    state.version++;
    expect(local.pins()).toEqual([]);

    // Save two approved phones and restart offline (loopback-only blocks Direct).
    state.saved = {
      ...state.saved!,
      devices: [
        { key: phoneA, send: true, permissions: ["attachments"] },
        { key: phoneB, send: false },
      ],
    };
    await disposeManagedConnect();
    attach.mockClear();
    state.listener = { mode: "gateway", listenHost: "127.0.0.1", listenPort: 12345, listenerRunning: true };
    const offlineService = getManagedConnect();
    await offlineService.run({ action: "restore" });
    expect(offlineService.status).toMatchObject({
      linked: true,
      state: "failed",
      route: "tailscale-direct",
      hostname: "studio.example.ts.net",
      port: 12345,
      devices: [
        { key: phoneA, send: true, permissions: ["attachments"] },
        { key: phoneB, send: false },
      ],
    });
    expect(offlineService.status.detail).toContain("127.0.0.1");
    expect(attach).not.toHaveBeenCalled();

    // Durable revocation & permission withdrawal while offline.
    await offlineService.run({ action: "connect-revoke", key: phoneB });
    await offlineService.run({ action: "connect-permission", key: phoneA, permission: "attachments", allow: false });
    expect(state.saved?.devices).toEqual([{ key: phoneA, send: true }]);
    expect(state.saved?.removed).toEqual([phoneB]);

    // Bring listener back on 0.0.0.0 and confirm recovery keeps the revocation.
    state.listener = { mode: "gateway", listenHost: "0.0.0.0", listenPort: 12345, listenerRunning: true };
    await offlineService.run({ action: "connect-retry" });
    expect(offlineService.status.state).toBe("online");
    expect(offlineService.status.devices).toEqual([{ key: phoneA, send: true }]);
    expect(attach).toHaveBeenCalledOnce();
    expect(state.ingress).toBeUndefined();

    // Unlink reports that the Federation listener is unchanged.
    await offlineService.run({ action: "connect-unlink" });
    expect(offlineService.status).toMatchObject({
      linked: false,
      state: "off",
      detail: "Phone access removed. The Federation listener is unchanged.",
    });
    expect(state.saved).toBeUndefined();
  } finally {
    serve.mockImplementation(async () => ({
      connected: true, dnsName: "studio.example.ts.net", deviceState: "running",
      tailnetIPv4: "100.64.10.1", tailnetIPv6: "fd7a:115c:a1e0::1", magicDnsEnabled: true,
      serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] },
    }));
  }
});

it("falls back to tailnet IPv4 for Direct over tailnet when Tailscale CLI is blocked or MagicDNS is off", async () => {
  await prepare();
  serve.mockImplementation(async () => ({
    connected: false,
    deviceState: "cli-blocked",
    tailnetIPv4: "100.64.22.5",
    magicDnsEnabled: false,
    serve: { state: "off", funnel: false, handlers: [] },
  }));
  try {
    const service = getManagedConnect();
    await service.run({ action: "connect-tailscale-direct" });
    expect(service.status).toMatchObject({
      linked: true,
      state: "online",
      route: "tailscale-direct",
      hostname: "100.64.22.5",
      port: 12345,
    });
    await service.run({ action: "connect-pair" });
    const inviteUrl = new URL(service.status.invite!.url);
    expect(inviteUrl.searchParams.get("access")).toBe("tailscale-direct");
    expect(inviteUrl.searchParams.get("host")).toBe("100.64.22.5");
    expect(inviteUrl.searchParams.get("port")).toBe("12345");
  } finally {
    serve.mockImplementation(async () => ({
      connected: true, dnsName: "studio.example.ts.net", deviceState: "running",
      tailnetIPv4: "100.64.10.1", tailnetIPv6: "fd7a:115c:a1e0::1", magicDnsEnabled: true,
      serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] },
    }));
  }
});

// Review Finding 1: never issue a QR or stay Online when Serve Funnel turns on or Direct loses Tailscale.
it("drops Online state and refuses to issue a QR when Serve Funnel turns on or Direct loses Tailscale", async () => {
  await prepare();
  let currentServe: Awaited<ReturnType<typeof serve>> = {
    connected: true,
    deviceState: "running",
    dnsName: "studio.example.ts.net",
    magicDnsEnabled: true,
    tailnetIPv4: "100.64.10.1",
    tailnetIPv6: "fd7a:115c:a1e0::1",
    serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] },
  };
  serve.mockImplementation(async () => currentServe);
  try {
    const service = getManagedConnect();
    await service.run({ action: "connect-tailscale" });
    expect(service.status.state).toBe("online");

    // Funnel turns on while Serve is online: connect-pair must validate, drop route, and issue NO QR.
    currentServe = {
      ...currentServe,
      serve: { state: "on", proxyPort: 12345, funnel: true, handlers: [{ ...defaultServeHandler, funnel: true }] },
    };
    await service.run({ action: "connect-pair" });
    expect(service.status.state).toBe("failed");
    expect(service.status.invite).toBeUndefined();
    expect(service.status.detail).toContain("Funnel");

    // Turn Funnel back off, bring Serve back online, then turn Funnel on and trigger recheck().
    currentServe = {
      ...currentServe,
      serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] },
    };
    await service.run({ action: "connect-retry" });
    expect(service.status.state).toBe("online");
    currentServe = {
      ...currentServe,
      serve: { state: "on", proxyPort: 12345, funnel: true, handlers: [{ ...defaultServeHandler, funnel: true }] },
    };
    service.recheck();
    await vi.waitFor(() => expect(service.status.state).toBe("failed"));
    expect(service.status.detail).toContain("Funnel");

    // Same for Direct over tailnet when Tailscale disconnects while online.
    await service.run({ action: "connect-unlink" });
    currentServe = {
      ...currentServe,
      serve: { state: "off", funnel: false, handlers: [] },
    };
    await service.run({ action: "connect-tailscale-direct" });
    expect(service.status.state).toBe("online");
    currentServe = {
      ...currentServe,
      connected: false,
      deviceState: "stopped",
    };
    await service.run({ action: "connect-pair" });
    expect(service.status.state).toBe("reconnecting");
    expect(service.status.invite).toBeUndefined();
    expect(service.status.detail).toContain("Tailscale isn’t connected");
  } finally {
    serve.mockImplementation(async () => ({
      connected: true, dnsName: "studio.example.ts.net", deviceState: "running",
      tailnetIPv4: "100.64.10.1", tailnetIPv6: "fd7a:115c:a1e0::1", magicDnsEnabled: true,
      serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] },
    }));
  }
});

// Review Finding 3: a failed unlink keeps saved phones, route, and Revoke buttons visible.
it("preserves saved route and phones when unlink fails to delete storage", async () => {
  await prepare();
  serve.mockImplementation(async () => ({
    connected: true,
    deviceState: "running",
    dnsName: "studio.example.ts.net",
    magicDnsEnabled: true,
    tailnetIPv4: "100.64.10.1",
    tailnetIPv6: "fd7a:115c:a1e0::1",
    serve: { state: "off", funnel: false, handlers: [] },
  }));
  try {
    const service = getManagedConnect();
    await service.run({ action: "connect-tailscale-direct" });
    state.saved = { ...state.saved!, devices: [{ key: phoneA, send: true }] };
    await service.run({ action: "connect-retry" });
    expect(service.status.devices).toEqual([{ key: phoneA, send: true }]);

    state.failSave = true;
    await service.run({ action: "connect-unlink" });
    expect(service.status).toMatchObject({
      linked: true,
      state: "failed",
      route: "tailscale-direct",
      hostname: "studio.example.ts.net",
      port: 12345,
      devices: [{ key: phoneA, send: true }],
      detail: "Couldn’t unlink. These iPhones are still saved. Try again.",
    });
  } finally {
    serve.mockImplementation(async () => ({
      connected: true, dnsName: "studio.example.ts.net", deviceState: "running",
      tailnetIPv4: "100.64.10.1", tailnetIPv6: "fd7a:115c:a1e0::1", magicDnsEnabled: true,
      serve: { state: "on", proxyPort: 12345, funnel: false, handlers: [defaultServeHandler] },
    }));
  }
});

// Review Finding 7: Serve explains tailnet-only listener instead of saying the listener isn't running.
it("explains when Tailscale Serve is blocked by a tailnet-IP-only listener", async () => {
  await prepare();
  state.loopbackPort = undefined;
  state.listener = { mode: "gateway", listenHost: "100.64.10.1", listenPort: 12345, listenerRunning: true };
  const service = getManagedConnect();
  await service.run({ action: "connect-tailscale" });
  expect(service.status.state).toBe("failed");
  expect(service.status.detail).toBe("PwrAgent listens on 100.64.10.1 only. Tailscale Serve needs 127.0.0.1 or 0.0.0.0.");
});

it.each(["::1", "[::1]", "::", "[::]", "localhost", "*", ""])(
  "fails immediately without a retry loop when Tailscale Serve sees incompatible listenHost %j",
  async (listenHost) => {
    await prepare();
    state.loopbackPort = undefined;
    state.listener = { mode: "gateway", listenHost, listenPort: 12345, listenerRunning: true };
    const service = getManagedConnect();
    await service.run({ action: "connect-tailscale" });
    expect(service.status.state).toBe("failed");
    expect(service.status.detail).toContain("Tailscale Serve needs 127.0.0.1 or 0.0.0.0.");
  },
);

it.each(["disabled", "client"] as const)(
  "fails immediately when Tailscale Serve is started with Federation mode %s",
  async (mode) => {
    await prepare();
    state.loopbackPort = undefined;
    state.listener = { mode, listenHost: "127.0.0.1", listenPort: 12345, listenerRunning: false };
    const service = getManagedConnect();
    await service.run({ action: "connect-tailscale" });
    expect(service.status.state).toBe("failed");
    expect(service.status.detail).toContain("Set Mode to gateway or dual.");
  },
);
