import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateFederationNoiseStaticKeyPair } from "../federation/federation-noise";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { PWRDRVR_CONNECT_ENDPOINT, type PwrDrvrConnectHost } from "../federation/pwrdrvr-connect";
import { CloudflareAccessRefusedError, CloudflareSignInRequiredError } from "../federation/cloudflare-access-oauth";
import { classifyFederationClientFailure } from "../federation/federation-redaction";
import type { FederationClientWebSocketClient } from "../federation/federation-transport";
import type { FederationRuntimeConfig } from "../federation/federation-runtime-config";
import { FEDERATION_HEALTH_CHANGED_METHOD } from "@pwragent/shared/contracts/federation";

const metaStore = vi.hoisted(() => new Map<string, string>());
const clientClose = vi.hoisted(() => vi.fn());
// An upgrade refusal to answer instead of connecting, once.
const connectFailure = vi.hoisted(() => ({ next: undefined as Error | undefined }));
const connectCalls = vi.hoisted(
  () =>
    [] as Array<{
      url: string;
      headers?: Record<string, string>;
      clientCertificate?: string;
      clientPrivateKey?: string;
      createSocket?: () => unknown;
    }>,
);

vi.mock("../state/app-state", () => ({
  getAppStateDb: () => ({
    getMeta: (key: string) => metaStore.get(key) ?? "",
    setMeta: (key: string, value: string) => void metaStore.set(key, value),
    getOrInsertMeta: (key: string, value: string) => {
      if (!metaStore.has(key)) metaStore.set(key, value);
      return metaStore.get(key)!;
    },
  }),
  isAppStateInitialized: () => true,
}));

vi.mock("../federation/federation-transport", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  connectFederationClient: async (params: (typeof connectCalls)[number]): Promise<FederationClientWebSocketClient> => {
    connectCalls.push(params);
    const failure = connectFailure.next;
    connectFailure.next = undefined;
    if (failure) throw failure;
    return {
      sessionId: "federation-session:test",
      capabilities: [],
      startReceiving: () => undefined,
      sendEnvelope: () => undefined,
      close: clientClose,
    };
  },
}));

const cloudflareEndpoint = vi.hoisted(() => ({ value: "" }));
const direct = vi.hoisted(() => ({ route: undefined as "first" | "fallback" | undefined }));
const signIn = vi.hoisted(() => ({
  enabled: false,
  accessToken: vi.fn(async (_endpoint: string): Promise<string> => "oauth:access-token"),
  // Due now: the refresh timer then waits its one-minute floor.
  refreshDueAt: vi.fn(async (_endpoint: string): Promise<number | undefined> => Date.now()),
  signInGrant: vi.fn(async (_endpoint: string): Promise<{ signedInAt: number; expiresAt: number } | undefined> => undefined),
}));

vi.mock("../federation/cloudflare-access-sign-in", () => ({
  getCloudflareAccessSignIn: () => ({
    accessToken: signIn.accessToken,
    refreshDueAt: signIn.refreshDueAt,
    signInGrant: signIn.signInGrant,
    invalidateAccessToken: async () => undefined,
  }),
}));

vi.mock("../settings/desktop-settings-singleton", () => {
  const noise = generateFederationNoiseStaticKeyPair();
  return {
    getDesktopSettingsService: () => ({
      readFederationConfig: () => ({
        directConnections: !!direct.route,
        pwrdrvrConnectRoute: direct.route,
        protocolMode: direct.route ? "experimental_v3" : undefined,
        cloudflareEndpoint: cloudflareEndpoint.value,
        cloudflareMtlsEnabled: true,
        cloudflareAccessServiceAuthEnabled: true,
        cloudflareAccessOAuthEnabled: signIn.enabled,
      }),
      resolveFederationCloudflareCredentials: async () => ({
        clientCertificate: "PEM-CERT",
        clientPrivateKey: "PEM-KEY",
        accessClientId: "access-id",
        accessClientSecret: "access-secret",
      }),
      getOrCreateFederationIdentityKeyPair: async () => ({
        privateKeyPem: "identity-private",
        publicKeyPem: "identity-public",
      }),
      getOrCreateFederationNoiseStaticKeyPair: async () => noise,
    }),
  };
});

type CredentialHarness = {
  stopping: boolean;
  configuredEndpoints: string[];
  connectClient: (gatewayUrl: string) => Promise<void>;
  store: () => { appendAudit: (entry: unknown) => void };
};

function createHarness(configuredEndpoints: string[] = []): CredentialHarness {
  const runtime = new DesktopFederationRuntime() as unknown as CredentialHarness;
  runtime.stopping = false;
  runtime.configuredEndpoints = configuredEndpoints;
  runtime.store = () => ({ appendAudit: () => undefined });
  return runtime;
}

describe("federation endpoint credential scoping", () => {
  beforeEach(() => {
    connectCalls.length = 0;
    cloudflareEndpoint.value = "";
    direct.route = undefined;
    signIn.enabled = false;
    signIn.accessToken.mockReset();
    signIn.accessToken.mockImplementation(async () => "oauth:access-token");
    clientClose.mockReset();
    connectFailure.next = undefined;
    metaStore.clear();
    metaStore.set("federation_instance_id", "pwr_client-under-test");
    metaStore.set("federation_gateway_instance_id", "gateway_one");
    metaStore.set("federation_gateway_public_key_pem", "gateway-public-pem");
    metaStore.set(
      "federation_gateway_noise_public_key",
      generateFederationNoiseStaticKeyPair().publicKeyBase64,
    );
  });

  it("attaches Cloudflare credentials to the designated endpoint", async () => {
    cloudflareEndpoint.value = "wss://federation.example.com";
    await createHarness([
      "ws://192.168.1.20:47830",
      "wss://federation.example.com",
    ]).connectClient("wss://federation.example.com");

    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0].url).toBe("wss://federation.example.com");
    expect(connectCalls[0].headers).toMatchObject({
      "CF-Access-Client-Id": "access-id",
      "CF-Access-Client-Secret": "access-secret",
    });
    expect(connectCalls[0].clientCertificate).toBe("PEM-CERT");
    expect(connectCalls[0].clientPrivateKey).toBe("PEM-KEY");
    expect(connectCalls[0].createSocket).toBeUndefined();
  });

  // The core of the fix: these credentials ride the WebSocket upgrade, before
  // the Noise handshake pins anything, so a different wss:// host in the
  // fallback list must never receive them.
  it("never sends Cloudflare credentials to a different wss:// host", async () => {
    cloudflareEndpoint.value = "wss://federation.example.com";
    await createHarness([
      "wss://attacker.example",
      "wss://federation.example.com",
    ]).connectClient("wss://attacker.example");

    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0].headers).toBeUndefined();
    expect(connectCalls[0].clientCertificate).toBeUndefined();
    expect(connectCalls[0].clientPrivateKey).toBeUndefined();
  });

  it("presents a Cloudflare Access sign-in only to the designated endpoint", async () => {
    signIn.enabled = true;
    cloudflareEndpoint.value = "wss://federation.example.com";
    const harness = createHarness([
      "wss://attacker.example",
      "wss://federation.example.com",
    ]);
    await harness.connectClient("wss://federation.example.com");
    expect(connectCalls[0].headers).toMatchObject({ Authorization: "Bearer oauth:access-token" });
    expect(signIn.accessToken).toHaveBeenCalledWith("wss://federation.example.com");

    // A bearer token is as good as the person's sign-in for its lifetime; a
    // fallback host must not even cause one to be minted.
    signIn.accessToken.mockClear();
    await harness.connectClient("wss://attacker.example");
    expect(connectCalls[1].headers).toBeUndefined();
    expect(signIn.accessToken).not.toHaveBeenCalled();
  });

  it("fails before dialing when the Cloudflare sign-in has lapsed", async () => {
    signIn.enabled = true;
    cloudflareEndpoint.value = "wss://federation.example.com";
    signIn.accessToken.mockRejectedValue(new CloudflareSignInRequiredError());
    await expect(
      createHarness(["wss://federation.example.com"]).connectClient("wss://federation.example.com"),
    ).rejects.toThrow("Cloudflare Access sign-in is required");
    expect(connectCalls).toHaveLength(0);
  });

  it("walks on to a fallback endpoint when only the Cloudflare sign-in has lapsed", async () => {
    signIn.enabled = true;
    cloudflareEndpoint.value = "wss://federation.example.com";
    signIn.accessToken.mockRejectedValue(new CloudflareSignInRequiredError());
    const harness = createHarness([
      "wss://federation.example.com",
      "ws://192.168.1.20:47830",
    ]) as CredentialHarness & { walkGatewayEndpoints: () => Promise<void> };
    await harness.walkGatewayEndpoints();
    // The Cloudflare path was tried first and refused locally; the LAN path
    // still connected. A lapsed sign-in belongs to one endpoint, not the pairing.
    expect(signIn.accessToken).toHaveBeenCalledTimes(1);
    expect(connectCalls.map((call) => call.url)).toEqual(["ws://192.168.1.20:47830"]);
  });

  it("reports the lapsed sign-in when no endpoint connects", async () => {
    signIn.enabled = true;
    cloudflareEndpoint.value = "wss://federation.example.com";
    signIn.accessToken.mockRejectedValue(new CloudflareSignInRequiredError());
    const harness = createHarness([
      "wss://federation.example.com",
    ]) as CredentialHarness & { walkGatewayEndpoints: () => Promise<void> };
    // The actionable failure, not "unreachable on every configured endpoint".
    await expect(harness.walkGatewayEndpoints()).rejects.toBeInstanceOf(CloudflareSignInRequiredError);
  });

  // Access checks the bearer token only at the upgrade. Without a refresh
  // while connected, a person removed from the allowlist stayed connected for
  // hours in the live test, until the client happened to restart.
  it("ends a signed-in session when Access refuses its refresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      signIn.enabled = true;
      cloudflareEndpoint.value = "wss://federation.example.com";
      await createHarness(["wss://federation.example.com"]).connectClient("wss://federation.example.com");
      signIn.accessToken.mockRejectedValue(new CloudflareSignInRequiredError());
      await vi.advanceTimersByTimeAsync(59_000);
      expect(clientClose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(clientClose).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("keeps a signed-in session through a refresh that fails for another reason", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      signIn.enabled = true;
      cloudflareEndpoint.value = "wss://federation.example.com";
      await createHarness(["wss://federation.example.com"]).connectClient("wss://federation.example.com");
      signIn.accessToken.mockClear();
      signIn.accessToken.mockRejectedValueOnce(new Error("fetch failed"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(signIn.accessToken).toHaveBeenCalledTimes(1);
      expect(clientClose).not.toHaveBeenCalled();
      // Retried on the next schedule, and a successful refresh keeps it going.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(signIn.accessToken).toHaveBeenCalledTimes(2);
      expect(clientClose).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  // Cloudflare answered and refused the credential; "unreachable" sent the
  // operator after the network when a new setup file is what fixes it.
  it("reports a Cloudflare refusal of the client's credential, not an unreachable gateway", async () => {
    cloudflareEndpoint.value = "wss://federation.example.com";
    connectFailure.next = new Error("Unexpected server response: 403");
    const failure = await createHarness(["wss://federation.example.com"])
      .connectClient("wss://federation.example.com").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudflareAccessRefusedError);
    expect((failure as Error).message).toContain("refused this client's credential for federation.example.com");
    expect(classifyFederationClientFailure((failure as Error).message)).toBe("auth");
  });

  it("walks on to a fallback endpoint when Cloudflare refuses only its own credential", async () => {
    cloudflareEndpoint.value = "wss://federation.example.com";
    connectFailure.next = new Error("Unexpected server response: 403");
    const harness = createHarness([
      "wss://federation.example.com",
      "ws://192.168.1.20:47830",
    ]) as CredentialHarness & { walkGatewayEndpoints: () => Promise<void> };
    // A revoked service token closes the Cloudflare path, not the pairing.
    await harness.walkGatewayEndpoints();
    expect(connectCalls.map((call) => call.url)).toEqual([
      "wss://federation.example.com",
      "ws://192.168.1.20:47830",
    ]);
  });

  it("leaves a 403 from a host that got no Cloudflare credential as it was", async () => {
    connectFailure.next = new Error("Unexpected server response: 403");
    await expect(createHarness(["ws://192.168.1.20:47830"]).connectClient("ws://192.168.1.20:47830"))
      .rejects.toThrow("Unexpected server response: 403");
  });

  it("stops dialing a hopeless Cloudflare endpoint only when it is the one path", () => {
    type Parking = CredentialHarness & {
      handleClientConnectionFailure: (error: unknown) => void;
      reconnectTimer?: ReturnType<typeof setTimeout>;
      parked: boolean;
      disconnectAdvertisedPeers: () => { published: Set<string>; directoryChanged: boolean };
    };
    for (const [endpoints, parks] of [[["wss://federation.example.com"], true], [["wss://federation.example.com", "ws://192.168.1.20:47830"], false]] as const) {
      for (const error of [new CloudflareSignInRequiredError(), new CloudflareAccessRefusedError("federation.example.com")]) {
        const harness = createHarness([...endpoints]) as Parking;
        harness.disconnectAdvertisedPeers = () => ({ published: new Set(), directoryChanged: false });
        harness.handleClientConnectionFailure(error);
        // Signing in or importing a setup file restarts the runtime, which dials again.
        expect(harness.parked).toBe(parks);
        expect(Boolean(harness.reconnectTimer)).toBe(!parks);
        clearTimeout(harness.reconnectTimer);
      }
    }
  });

  // One configured URL can still mean two routes. Only park while every
  // eligible route needs the operator to renew Cloudflare Access.
  it.each([
    ["first", "timeout"],
    ["fallback", "timeout"],
    ["first", "signed out"],
    ["fallback", "pending invite"],
  ] as const)("keeps a recoverable gateway dial alive with Connect %s and %s", async (route, state) => {
    direct.route = route;
    const url = "wss://federation.example.com";
    cloudflareEndpoint.value = url;
    metaStore.set("federation_gateway_pwf3_migration", "saved");
    if (state === "pending invite") metaStore.set("federation_pending_invite_token", "pending");
    const runtime = createHarness([url]) as CredentialHarness & {
      gatewayAutomatic: boolean;
      productionCarrier: { adaptClient: () => void };
      pwrdrvrConnect: { available: boolean; attach(host: PwrDrvrConnectHost): Promise<void> };
      attachPwrDrvrConnect(mode: string, label: string, answers: boolean): Promise<void>;
      connectToGateway(): Promise<void>;
      handleClientConnectionFailure(error: unknown): void;
      lastConnectionError?: string;
      cloudflareClientConnection: DesktopFederationRuntime["cloudflareClientConnection"];
      disconnectAdvertisedPeers(): { published: Set<string>; directoryChanged: boolean };
      parked: boolean;
      reconnectTimer?: ReturnType<typeof setTimeout>;
    };
    runtime.gatewayAutomatic = true;
    runtime.productionCarrier = { adaptClient: vi.fn() };
    runtime.disconnectAdvertisedPeers = () => ({ published: new Set(), directoryChanged: false });
    const attach = vi.fn(async (_host: PwrDrvrConnectHost) => {});
    runtime.pwrdrvrConnect = { available: state !== "signed out", attach };
    await runtime.attachPwrDrvrConnect("dual", "client", true);
    const dial = vi.fn(async (endpoint: string) => {
      if (endpoint === url) throw new CloudflareSignInRequiredError();
      throw new Error("Connect timed out at wss://relay.example.test/session?ticket=private");
    });
    runtime.connectClient = dial;
    try {
      await runtime.connectToGateway().catch(error => runtime.handleClientConnectionFailure(error));
      const routes = [url, PWRDRVR_CONNECT_ENDPOINT];
      expect(dial.mock.calls.flat()).toEqual(state !== "timeout" ? [url] : route === "first" ? routes.reverse() : routes);
      expect(runtime.parked).toBe(state !== "timeout");
      expect(Boolean(runtime.reconnectTimer)).toBe(state === "timeout");
      if (state === "timeout") {
        expect(runtime.cloudflareClientConnection(url).state).toBe("rejected");
        expect(runtime.lastConnectionError).toContain("PwrDrvr Connect could not establish a session");
        expect(runtime.lastConnectionError).not.toMatch(/relay\.example|ticket|private/);
      }
      // Signing in to Connect can add a route without restarting Federation.
      runtime.pwrdrvrConnect.available = true;
      attach.mock.calls[0][0].online();
      expect(Boolean(runtime.reconnectTimer)).toBe(state !== "pending invite");
    } finally {
      clearTimeout(runtime.reconnectTimer);
    }
  });

  it("publishes local sign-in health before a peer exists and clears it after reconnect", async () => {
    signIn.enabled = true;
    cloudflareEndpoint.value = "wss://federation.example.com";
    const runtime = createHarness([cloudflareEndpoint.value]) as CredentialHarness & {
      cloudflareSignInRequiredEndpoint?: string;
      handleClientConnectionFailure: (error: unknown) => void;
      disconnectAdvertisedPeers: () => { published: Set<string>; directoryChanged: boolean };
      setAgentEventPublisher: DesktopFederationRuntime["setAgentEventPublisher"];
      health: DesktopFederationRuntime["health"];
      setCloudflareSignInPending: DesktopFederationRuntime["setCloudflareSignInPending"];
      readRuntimeConfig: () => FederationRuntimeConfig;
      visiblePeers: () => [];
      readClientEnrollment: () => undefined;
      activeCelestialAssignments: () => [];
    };
    runtime.disconnectAdvertisedPeers = () => ({ published: new Set(), directoryChanged: false });
    const config = runtime.readRuntimeConfig();
    runtime.readRuntimeConfig = () => ({ ...config, mode: "client", gatewayEndpoints: [cloudflareEndpoint.value] });
    runtime.visiblePeers = () => [];
    runtime.readClientEnrollment = () => undefined;
    runtime.activeCelestialAssignments = () => [];
    const publish = vi.fn();
    runtime.setAgentEventPublisher(publish);
    runtime.handleClientConnectionFailure(new CloudflareSignInRequiredError());
    expect(runtime.cloudflareSignInRequiredEndpoint).toBe(cloudflareEndpoint.value);
    expect((await runtime.health()).cloudflareSignInRequired).toEqual({ endpoint: cloudflareEndpoint.value });
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      backend: "codex", notification: { method: FEDERATION_HEALTH_CHANGED_METHOD, params: {} },
    });
    runtime.handleClientConnectionFailure(new CloudflareSignInRequiredError());
    expect(publish).toHaveBeenCalledOnce();
    // Every window reads the running sign-in from health, not its own state.
    runtime.setCloudflareSignInPending(true);
    runtime.setCloudflareSignInPending(true);
    expect((await runtime.health()).cloudflareSignInRequired).toEqual({ endpoint: cloudflareEndpoint.value, pending: true });
    expect(publish).toHaveBeenCalledTimes(2);
    runtime.setCloudflareSignInPending(false);
    expect((await runtime.health()).cloudflareSignInRequired).toEqual({ endpoint: cloudflareEndpoint.value });
    expect(publish).toHaveBeenCalledTimes(3);
    await runtime.connectClient(cloudflareEndpoint.value);
    expect(runtime.cloudflareSignInRequiredEndpoint).toBeUndefined();
    expect((await runtime.health()).cloudflareSignInRequired).toBeUndefined();
    expect(publish).toHaveBeenLastCalledWith({
      backend: "codex", notification: { method: FEDERATION_HEALTH_CHANGED_METHOD, params: {} },
    });
  });

  it("asks for a new sign-in a day before the grant ends, rechecking at least hourly", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      signIn.enabled = true;
      cloudflareEndpoint.value = "wss://federation.example.com";
      // The day-ahead prompt falls due 90 minutes after connecting.
      const expiresAt = Date.now() + 24 * 60 * 60_000 + 90 * 60_000;
      signIn.signInGrant.mockResolvedValue({ signedInAt: expiresAt - 336 * 60 * 60_000, expiresAt });
      const runtime = createHarness([cloudflareEndpoint.value]) as CredentialHarness & {
        handleClientConnectionFailure: (error: unknown) => void;
        disconnectAdvertisedPeers: () => { published: Set<string>; directoryChanged: boolean };
        setAgentEventPublisher: DesktopFederationRuntime["setAgentEventPublisher"];
        health: DesktopFederationRuntime["health"];
        setCloudflareSignInPending: DesktopFederationRuntime["setCloudflareSignInPending"];
        readRuntimeConfig: () => FederationRuntimeConfig;
        visiblePeers: () => [];
        readClientEnrollment: () => undefined;
        activeCelestialAssignments: () => [];
      };
      runtime.disconnectAdvertisedPeers = () => ({ published: new Set(), directoryChanged: false });
      const config = runtime.readRuntimeConfig();
      runtime.readRuntimeConfig = () => ({ ...config, mode: "client", gatewayEndpoints: [cloudflareEndpoint.value] });
      runtime.visiblePeers = () => [];
      runtime.readClientEnrollment = () => undefined;
      runtime.activeCelestialAssignments = () => [];
      const publish = vi.fn();
      runtime.setAgentEventPublisher(publish);
      const healthChanges = () => publish.mock.calls
        .filter(([event]) => event.notification.method === FEDERATION_HEALTH_CHANGED_METHOD).length;
      await runtime.connectClient(cloudflareEndpoint.value);
      await vi.advanceTimersByTimeAsync(0);
      expect((await runtime.health()).cloudflareSignInExpiring).toBeUndefined();
      // A sleeping Mac pauses timers, so the wait is checked again within the hour.
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(signIn.signInGrant).toHaveBeenCalledTimes(2);
      expect((await runtime.health()).cloudflareSignInExpiring).toBeUndefined();
      expect(healthChanges()).toBe(0);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect((await runtime.health()).cloudflareSignInExpiring).toEqual({
        endpoint: cloudflareEndpoint.value, expiresAt: new Date(expiresAt).toISOString(),
      });
      expect(healthChanges()).toBe(1);
      runtime.setCloudflareSignInPending(true);
      expect((await runtime.health()).cloudflareSignInExpiring?.pending).toBe(true);
      expect(healthChanges()).toBe(2);
      runtime.setCloudflareSignInPending(false);
      // Once the grant has ended, the requirement replaces the warning.
      runtime.handleClientConnectionFailure(new CloudflareSignInRequiredError());
      const health = await runtime.health();
      expect(health.cloudflareSignInRequired).toEqual({ endpoint: cloudflareEndpoint.value });
      expect(health.cloudflareSignInExpiring).toBeUndefined();
    } finally {
      signIn.signInGrant.mockReset();
      signIn.signInGrant.mockResolvedValue(undefined);
      vi.useRealTimers();
    }
  });

  it("warns in a short grant's last quarter, not the moment its sign-in completes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      signIn.enabled = true;
      cloudflareEndpoint.value = "wss://federation.example.com";
      const signedInAt = Date.now();
      const expiresAt = signedInAt + 12 * 60 * 60_000;
      signIn.signInGrant.mockResolvedValue({ signedInAt, expiresAt });
      const runtime = createHarness([cloudflareEndpoint.value]) as CredentialHarness & {
        cloudflareSignInExpiring?: { endpoint: string; expiresAt: number };
      };
      await runtime.connectClient(cloudflareEndpoint.value);
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.cloudflareSignInExpiring).toBeUndefined();
      await vi.advanceTimersByTimeAsync(9 * 60 * 60_000 - 1);
      expect(runtime.cloudflareSignInExpiring).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(runtime.cloudflareSignInExpiring).toEqual({ endpoint: cloudflareEndpoint.value, expiresAt });
    } finally {
      signIn.signInGrant.mockReset();
      signIn.signInGrant.mockResolvedValue(undefined);
      vi.useRealTimers();
    }
  });

  it("drops the expiry warning when Federation reconnects through an endpoint without the grant", async () => {
    signIn.enabled = true;
    cloudflareEndpoint.value = "wss://federation.example.com";
    const expiresAt = Date.now() + 60 * 60_000;
    signIn.signInGrant.mockResolvedValue({ signedInAt: expiresAt - 336 * 60 * 60_000, expiresAt });
    try {
      const runtime = createHarness([cloudflareEndpoint.value, "wss://lan.example"]) as CredentialHarness & {
        cloudflareSignInExpiring?: { endpoint: string; expiresAt: number };
      };
      await runtime.connectClient(cloudflareEndpoint.value);
      await vi.waitFor(() => expect(runtime.cloudflareSignInExpiring).toEqual({ endpoint: cloudflareEndpoint.value, expiresAt }));
      await runtime.connectClient("wss://lan.example");
      expect(runtime.cloudflareSignInExpiring).toBeUndefined();
    } finally {
      signIn.signInGrant.mockReset();
      signIn.signInGrant.mockResolvedValue(undefined);
    }
  });

  it("does not offer OAuth sign-in when Cloudflare refuses a service credential", () => {
    cloudflareEndpoint.value = "wss://federation.example.com";
    const runtime = createHarness([cloudflareEndpoint.value]) as CredentialHarness & {
      cloudflareSignInRequiredEndpoint?: string;
      handleClientConnectionFailure: (error: unknown) => void;
      disconnectAdvertisedPeers: () => { published: Set<string>; directoryChanged: boolean };
      setAgentEventPublisher: DesktopFederationRuntime["setAgentEventPublisher"];
      setCloudflareSignInPending: DesktopFederationRuntime["setCloudflareSignInPending"];
    };
    runtime.disconnectAdvertisedPeers = () => ({ published: new Set(), directoryChanged: false });
    const publish = vi.fn();
    runtime.setAgentEventPublisher(publish);
    runtime.handleClientConnectionFailure(new CloudflareAccessRefusedError("federation.example.com"));
    // A sign-in with no requirement to recover (a setup file) changes no notice.
    runtime.setCloudflareSignInPending(true);
    expect(runtime.cloudflareSignInRequiredEndpoint).toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
  });

  it("reports the connection through the Cloudflare endpoint for the setup pane", async () => {
    signIn.enabled = true;
    cloudflareEndpoint.value = "wss://federation.example.com";
    const runtime = createHarness(["wss://federation.example.com"]) as CredentialHarness & {
      cloudflareClientConnection: (endpoint: string) => { state: string; detail?: string };
      handleClientConnectionFailure: (error: unknown) => void;
      disconnectAdvertisedPeers: () => { published: Set<string>; directoryChanged: boolean };
    };
    runtime.disconnectAdvertisedPeers = () => ({ published: new Set(), directoryChanged: false });
    expect(runtime.cloudflareClientConnection("wss://federation.example.com").state).toBe("disconnected");
    await runtime.connectClient("wss://federation.example.com");
    expect(runtime.cloudflareClientConnection("wss://federation.example.com/").state).toBe("connected");
    expect(runtime.cloudflareClientConnection("wss://other.example.com").state).toBe("elsewhere");
    runtime.handleClientConnectionFailure(new CloudflareSignInRequiredError());
    expect(runtime.cloudflareClientConnection("wss://federation.example.com")).toMatchObject({
      state: "rejected", detail: expect.stringContaining("sign-in is required"),
    });
  });

  it("withholds credentials from every host when several are configured and none is designated", async () => {
    cloudflareEndpoint.value = "";
    await createHarness([
      "wss://one.example",
      "wss://two.example",
    ]).connectClient("wss://one.example");

    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0].headers).toBeUndefined();
    expect(connectCalls[0].clientCertificate).toBeUndefined();
  });

  it("keeps single-endpoint behavior working without an explicit designation", async () => {
    cloudflareEndpoint.value = "";
    await createHarness(["wss://federation.example.com"]).connectClient(
      "wss://federation.example.com",
    );

    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0].headers).toMatchObject({
      "CF-Access-Client-Id": "access-id",
    });
    expect(connectCalls[0].clientCertificate).toBe("PEM-CERT");
  });

  it("matches the designated endpoint case-insensitively and ignores its path", async () => {
    cloudflareEndpoint.value = "WSS://Federation.Example.com/pwragent";
    await createHarness([
      "wss://federation.example.com/other-path",
      "ws://lan",
    ]).connectClient("wss://federation.example.com/other-path");

    expect(connectCalls[0].headers).toMatchObject({
      "CF-Access-Client-Id": "access-id",
    });
  });

  it("never sends Cloudflare credentials on a plain ws:// endpoint", async () => {
    cloudflareEndpoint.value = "";
    await createHarness(["ws://192.168.1.20:47830"]).connectClient(
      "ws://192.168.1.20:47830",
    );

    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0].headers).toBeUndefined();
    expect(connectCalls[0].clientCertificate).toBeUndefined();
    expect(connectCalls[0].clientPrivateKey).toBeUndefined();
  });

  it("dials ssh:// endpoints through the SSH forward without edge credentials", async () => {
    await createHarness([
      "ssh://ops@gateway.lan/?forward=127.0.0.1:47831",
    ]).connectClient("ssh://ops@gateway.lan/?forward=127.0.0.1:47831");

    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0].url).toBe("ws://127.0.0.1:47831");
    expect(connectCalls[0].createSocket).toBeTypeOf("function");
    expect(connectCalls[0].headers).toBeUndefined();
    expect(connectCalls[0].clientCertificate).toBeUndefined();
  });
});
