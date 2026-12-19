import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { generateFederationNoiseStaticKeyPair } from "../federation/federation-noise";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import type { ResumableBlobTransport } from "@pwragent/federation/federation-blob-sender";

const mocks = vi.hoisted(() => ({
  meta: new Map<string, string>(),
  dial: vi.fn(),
  protocolMode: undefined as string | undefined,
  noise: vi.fn(),
  routes: {} as { gatewayEndpoints?: string[]; advertisedEndpoints?: string[]; cloudflareEndpoint?: string; cloudflareMtlsEnabled?: boolean },
  credentials: vi.fn(async () => ({ clientCertificate: "fixture", clientPrivateKey: "fixture" })),
}));
vi.mock("@pwragent/federation/pwf3-transport/client-dialer", () => ({ dial: mocks.dial }));
vi.mock("../state/app-state", () => ({
  getAppStateDb: () => ({ getOrInsertMeta: (key: string) => mocks.meta.get(key), getMeta: (key: string) => mocks.meta.get(key) ?? "" }),
  isAppStateInitialized: () => true,
}));
vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    readFederationConfig: () => ({ ...mocks.routes, protocolMode: mocks.protocolMode }),
    resolveFederationCloudflareCredentials: mocks.credentials,
    getOrCreateFederationIdentityKeyPair: async () => ({}),
    getOrCreateFederationNoiseStaticKeyPair: mocks.noise,
  }),
}));

it.each(["connected", "credentials", "handshake"])("publishes only current, router-ready connections (%s)", async phase => {
  const endpoint = "wss://gateway.example";
  const noise = generateFederationNoiseStaticKeyPair();
  mocks.meta.set("federation_instance_id", "pwr_client-under-test");
  mocks.meta.set("federation_gateway_instance_id", "gateway_one");
  mocks.meta.set("federation_gateway_public_key_pem",
    generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString());
  mocks.meta.set("federation_gateway_noise_public_key", noise.publicKeyBase64);
  const session = { close: vi.fn() };
  const client = {
    sessionId: "federation-session:test", capabilities: [], startReceiving: vi.fn(), sendEnvelope: vi.fn(), close: vi.fn(),
  };
  const registerConnection = vi.fn();
  const syncDesiredEventSubscriptions = vi.fn();
  const replayRelayedEventSubscriptions = vi.fn();
  const runtime = new DesktopFederationRuntime() as unknown as {
    walkEpoch: number;
    connectClient(endpoint: string): Promise<void>;
    client?: unknown;
    lastConnectedAt?: number;
    lastConnectionError?: string;
    pwf3Session?: unknown;
  };
  Object.assign(runtime, {
    stopping: false, configuredEndpoints: [endpoint], lastConnectionError: "previous",
    store: () => ({ appendAudit: vi.fn() }),
    router: { registerConnection, getConnection: vi.fn() },
    pwf3Config: { keys: { loadOrCreate: async () => ({}) }, adaptClient: () => client },
    syncDesiredEventSubscriptions, replayRelayedEventSubscriptions,
    publishPeerStatus: vi.fn(), broadcastCelestialIcons: vi.fn(), recordClientConnection: vi.fn(),
    shortNames: { announce: vi.fn() },
  });
  mocks.noise.mockImplementation(async () => {
    if (phase === "credentials") runtime.walkEpoch++;
    return noise;
  });
  mocks.dial.mockReset().mockImplementation(async () => {
    if (phase === "handshake") runtime.walkEpoch++;
    return { session, closed: new Promise<void>(() => {}) };
  });
  await runtime.connectClient(endpoint);
  if (phase === "connected") {
    expect(runtime.client).toBe(client);
    expect(registerConnection).toHaveBeenCalledOnce();
    expect(syncDesiredEventSubscriptions).toHaveBeenCalledOnce();
    expect(replayRelayedEventSubscriptions).toHaveBeenCalledOnce();
    expect(client.startReceiving).toHaveBeenCalledOnce();
    expect(runtime.lastConnectionError).toBeUndefined();
    expect(runtime.lastConnectedAt).toBeGreaterThan(0);
  } else {
    expect(runtime.pwf3Session).toBeUndefined();
    expect(registerConnection).not.toHaveBeenCalled();
    if (phase === "credentials") expect(mocks.dial).not.toHaveBeenCalled();
    else expect(session.close).toHaveBeenCalledOnce();
  }
});

it.each(["legacy", "force_legacy", "auto", "experimental_v3"])("checks %s before accessing an outbound carrier", async protocolMode => {
  mocks.protocolMode = protocolMode;
  const keys = generateKeyPairSync("ed25519");
  const pem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const loadOrCreate = vi.fn(async () => ({}));
  const carrier = { keys: { loadOrCreate }, adaptClient: vi.fn() };
  const runtime = new DesktopFederationRuntime() as unknown as {
    connectPwf3(options: object, epoch: number, generation: number): Promise<unknown>;
  };
  Object.assign(runtime, {
    stopping: false, walkEpoch: 1, connectionGeneration: 1,
    productionCarrier: carrier,
    pwf3Config: protocolMode === "force_legacy" ? carrier : undefined,
  });
  mocks.dial.mockReset().mockResolvedValue(undefined);
  try {
    await runtime.connectPwf3({ gatewayInstanceId: "gateway", gatewayPublicKeyPem: pem }, 1, 1);
    const calls = protocolMode === "experimental_v3" || protocolMode === "auto" ? 1 : 0;
    expect(loadOrCreate).toHaveBeenCalledTimes(calls);
    expect(mocks.dial).toHaveBeenCalledTimes(calls);
  } finally {
    mocks.protocolMode = undefined;
  }
});

it("updates CORE_ZSTD on productionCarrier from per-attempt capabilities without breaking non-production carriers", async () => {
  mocks.protocolMode = "auto";
  const keys = generateKeyPairSync("ed25519");
  const pem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const loadOrCreate = vi.fn(async () => ({}));
  const carrier = { features: 0x1a9n, keys: { loadOrCreate }, adaptClient: vi.fn() };
  const runtime = new DesktopFederationRuntime() as unknown as {
    connectPwf3(options: object, epoch: number, generation: number): Promise<unknown>;
  };
  Object.assign(runtime, {
    stopping: false, walkEpoch: 1, connectionGeneration: 1,
    productionCarrier: carrier,
  });
  mocks.dial.mockReset().mockResolvedValue(undefined);
  try {
    await runtime.connectPwf3({ gatewayInstanceId: "gateway", gatewayPublicKeyPem: pem, capabilities: ["remote_window"] }, 1, 1);
    expect(mocks.dial).toHaveBeenLastCalledWith(expect.objectContaining({ features: 0x1a8n }), expect.any(AbortSignal));

    await runtime.connectPwf3({ gatewayInstanceId: "gateway", gatewayPublicKeyPem: pem, capabilities: ["remote_window", "transport_brotli"] }, 1, 1);
    expect(mocks.dial).toHaveBeenLastCalledWith(expect.objectContaining({ features: 0x1a9n }), expect.any(AbortSignal));
  } finally {
    mocks.protocolMode = undefined;
  }
});

it.each([true, false])("binds a blob to its actual next hop (direct route: %s)", direct => {
  const upstream = "gateway";
  const target = "downstream";
  const rpc = {};
  const controller = new AbortController();
  const runtime = new DesktopFederationRuntime() as unknown as {
    resumableBlobTransport(target: { scope: "remote"; instanceId: string }): ResumableBlobTransport;
  };
  Object.assign(runtime, {
    gatewayInstanceId: upstream, pwf3Session: { signal: controller.signal },
    ensureLocalInstanceId: () => "dual",
    router: { getConnection: (id: string) => direct && id === target ? {} : undefined },
    nextHopPeerId: () => upstream,
    rpcFor: () => rpc,
    rpcByPeer: new Map([[target, rpc]]),
    supportsResumableBlobs: () => true,
    visiblePeers: () => [{ id: target, status: "connected" }],
  });
  const transport = runtime.resumableBlobTransport({ scope: "remote", instanceId: target });
  const connection = transport.connection();
  controller.abort();
  expect(connection.didDisconnect()).toBe(!direct);
  expect(transport.isConnected?.()).toBe(direct);
});

// Count array entries touched by the real walker, configuration projection
// and PWF3 route checks. The network is down on every route.
async function failedWalk(routes: string[], advertised: number) {
  const visits = { configured: 0, gateway: 0, advertised: 0 };
  function counted(values: string[], kind: keyof typeof visits) {
    return new Proxy(values, {
      get(array, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) visits[kind]++;
        return Reflect.get(array, key, receiver);
      },
    });
  }
  const noise = generateFederationNoiseStaticKeyPair();
  mocks.meta.set("federation_instance_id", "pwr_client-under-test");
  mocks.meta.set("federation_gateway_instance_id", "gateway_one");
  mocks.meta.set("federation_gateway_public_key_pem",
    generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString());
  mocks.meta.set("federation_gateway_noise_public_key", noise.publicKeyBase64);
  mocks.routes = {
    gatewayEndpoints: counted(routes, "gateway"),
    advertisedEndpoints: counted(Array<string>(advertised).fill("ws://local.example"), "advertised"),
    cloudflareEndpoint: "wss://edge.example", cloudflareMtlsEnabled: true,
  };
  mocks.noise.mockResolvedValue(noise);
  mocks.credentials.mockClear();
  mocks.dial.mockReset().mockRejectedValue(new Error("unreachable"));
  const runtime = Object.assign(new DesktopFederationRuntime(), {
    stopping: false, configuredEndpoints: counted(routes, "configured"),
    store: () => ({ appendAudit: vi.fn() }),
    pwf3Config: { keys: { loadOrCreate: async () => ({}) }, adaptClient: vi.fn() },
  }) as unknown as { connectToGateway(): Promise<void> };
  try {
    await expect(runtime.connectToGateway()).rejects.toThrow("unreachable on every configured endpoint");
    const attempts = mocks.dial.mock.calls.map(([options]) => options.endpoint);
    expect(attempts).toEqual([...new Set(routes)]);
    return { ...visits, credentials: mocks.credentials.mock.calls.length };
  } finally {
    mocks.routes = {};
  }
}

it("bounds route visits and Cloudflare credential reads across a failed PWF3 walk", async () => {
  const routes = [
    "ws://lan.example", "ws://tail.example", "ws://lan.example",
    "ws://third.example", "ws://fourth.example", "wss://edge.example",
  ];
  const work = await failedWalk(routes, 8);
  expect(work.credentials).toBe(1);
  expect(work.configured).toBeLessThanOrEqual(2 * routes.length);
  expect(work.gateway).toBeLessThanOrEqual(routes.length);
  expect(work.advertised).toBeLessThanOrEqual(8);
});

it("never reads Cloudflare credentials for an all-LAN walk", async () => {
  expect((await failedWalk(["ws://lan.example", "ws://tail.example"], 0)).credentials).toBe(0);
});
