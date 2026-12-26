import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopFederationMode } from "@pwragent/shared/contracts/settings";
import {
  FEDERATION_HEALTH_CHANGED_METHOD,
  type FederationActiveConnection,
  type FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import { FederationRouter } from "@pwragent/federation/federation-router";
import { expandOutpostProxyGrants, OutpostModelProxyManager } from "../federation/outpost-model-proxy-manager";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import type { FederationRuntimeConfig } from "../federation/federation-runtime-config";
import * as memberContainment from "../member-containment";
import type { OutpostModelSync, ProxyDeclaration } from "../federation/outpost-model-sync";
import * as appStateModule from "../state/app-state";
import * as runtimeFederationLeaseModule from "../runtime-federation-lease";

// vi.hoisted so the mock factories (which run when the statically imported
// federation-runtime module first resolves them) can reach these fns.
const mocks = vi.hoisted(() => ({
  readFederationConfig: vi.fn(),
  resolveOutpostModelProxies: vi.fn(() => [] as Array<{
    id: string;
    name: string;
    authorizedPeerId: string;
    upstreamUrl: string;
    listenHost?: string;
    listenPort?: number;
  }>),
  collectHostInfo: vi.fn(async () => undefined),
  getNoiseKeyPair: vi.fn(),
  getIdentityKeyPair: vi.fn(),
  gatewayServerStart: vi.fn(),
  gatewayServerStop: vi.fn(),
  stateDbGetMeta: vi.fn(() => "pwr_test_instance"),
  stateDbSetMeta: vi.fn(),
  registryOnEvent: vi.fn(() => () => {}),
}));

const GatewayServerCtorMock = vi.hoisted(() =>
  // A `function` (not an arrow) so the mock is constructable with `new`;
  // returning an object overrides the fresh `this`.
  vi.fn(function () {
    return {
      start: mocks.gatewayServerStart,
      stop: mocks.gatewayServerStop,
      activeConnections: () => [],
    };
  }),
);

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: vi.fn(() => ({
    readFederationConfig: mocks.readFederationConfig,
    resolveOutpostModelProxies: mocks.resolveOutpostModelProxies,
    getOrCreateFederationNoiseStaticKeyPair: mocks.getNoiseKeyPair,
    getOrCreateFederationIdentityKeyPair: mocks.getIdentityKeyPair,
  })),
}));

// A fixed, usable machine name, so a wildcard listener always has a
// hostname endpoint to advertise whatever machine runs the suite.
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const hostname = () => "fixture-host.example";
  return { ...actual, hostname, default: { ...actual, hostname } };
});

vi.mock("../federation/federation-host-info", () => ({
  collectFederationHostInfo: mocks.collectHostInfo,
}));

vi.mock("../state/app-state", () => ({
  isAppStateInitialized: vi.fn(() => false),
  getAppStateDb: vi.fn(() => ({
    getMeta: mocks.stateDbGetMeta,
    setMeta: mocks.stateDbSetMeta,
    getOrInsertMeta: (_key: string, value: string) => mocks.stateDbGetMeta() ?? value,
  })),
}));

vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: vi.fn(() => ({
    onEvent: mocks.registryOnEvent,
    listThreads: vi.fn(async () => []),
    isThreadActiveForService: vi.fn(async () => true),
  })),
}));

vi.mock("../federation/federation-noise", () => ({
  noiseKeyPairFromRawPrivate: vi.fn(() => ({})),
}));

vi.mock("../federation/federation-transport", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../federation/federation-transport")>();
  return {
    ...actual,
    FederationGatewayWebSocketServer:
      GatewayServerCtorMock as unknown as typeof actual.FederationGatewayWebSocketServer,
  };
});

type StartupHarness = {
  startAfterLeaseAcquired(
    mode: DesktopFederationMode,
    config: FederationRuntimeConfig,
  ): Promise<void>;
  stop(): Promise<void>;
  server?: unknown;
  listenUrl?: string;
  defaultAdvertisedEndpoints(config: FederationRuntimeConfig): Promise<string[]>;
};

const fakeSettings = {
  advertisedEndpoints: [],
  cloudflareAccessServiceAuthEnabled: false,
  cloudflareAccessOAuthEnabled: false,
  cloudflareEndpoint: "",
  cloudflareMtlsEnabled: false,
  gatewayEndpoints: [],
  instanceLabel: "",
  instanceNotes: "",
  listenHost: "127.0.0.1",
  listenPort: 4321,
  compressionEnabled: true,
  mode: "gateway",
  publicUrl: "",
} as const satisfies FederationRuntimeConfig;

const NOISE_KEY = {
  privateKeyBase64: Buffer.alloc(32, 1).toString("base64"),
};
const IDENTITY_KEY = { privateKeyPem: "p", publicKeyPem: "P" };

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  mocks.readFederationConfig.mockReturnValue(fakeSettings);
  mocks.resolveOutpostModelProxies.mockReset();
  mocks.resolveOutpostModelProxies.mockReturnValue([]);
  mocks.collectHostInfo.mockReset();
  mocks.collectHostInfo.mockResolvedValue(undefined);
  mocks.getNoiseKeyPair.mockReset();
  mocks.getIdentityKeyPair.mockReset();
  mocks.gatewayServerStart.mockReset();
  mocks.gatewayServerStop.mockReset();
  mocks.gatewayServerStop.mockResolvedValue(undefined);
  GatewayServerCtorMock.mockClear();
});

describe("DesktopFederationRuntime startup lease fence", () => {
  it("applies invite configuration written while disabled startup is collecting host facts", async () => {
    const hostInfo = deferred<undefined>();
    mocks.collectHostInfo.mockReturnValueOnce(hostInfo.promise);
    mocks.readFederationConfig.mockReturnValue({ ...fakeSettings, mode: "disabled" });
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as StartupHarness;
    const start = vi.spyOn(harness, "startAfterLeaseAcquired").mockResolvedValue(undefined);

    const boot = runtime.restart();
    await vi.waitFor(() => expect(mocks.collectHostInfo).toHaveBeenCalledTimes(1));
    // Windows' host probe can still be running when the viewer imports its
    // invite. Its startup captured disabled; the import must await client startup.
    mocks.readFederationConfig.mockReturnValue({ ...fakeSettings, mode: "client" });
    const imported = runtime.restart();
    hostInfo.resolve(undefined);
    await Promise.all([boot, imported]);

    expect(start).toHaveBeenCalledExactlyOnceWith("client", expect.objectContaining({ mode: "client" }));
  });

  it("coalesces requests during startup and awaits changes arriving during the next startup", async () => {
    const first = deferred<undefined>();
    const second = deferred<undefined>();
    mocks.collectHostInfo.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const runtime = new DesktopFederationRuntime();
    const start = vi.spyOn(runtime as unknown as StartupHarness, "startAfterLeaseAcquired").mockResolvedValue(undefined);
    const boot = runtime.restart();
    await vi.waitFor(() => expect(mocks.collectHostInfo).toHaveBeenCalledTimes(1));
    mocks.readFederationConfig.mockReturnValue({ ...fakeSettings, mode: "client" });
    const imported = runtime.restart();
    const duplicate = runtime.restart();
    first.resolve(undefined);
    await vi.waitFor(() => expect(mocks.collectHostInfo).toHaveBeenCalledTimes(2));
    mocks.readFederationConfig.mockReturnValue({ ...fakeSettings, mode: "disabled" });
    const disabled = runtime.restart();
    second.resolve(undefined);
    await Promise.all([boot, imported, duplicate, disabled]);

    expect(start.mock.calls.map(([mode]) => mode)).toEqual(["gateway", "client"]);
    expect(mocks.collectHostInfo).toHaveBeenCalledTimes(3);
  });

  it("advertises thread handoff in the gateway peer directory", () => {
    const runtime = new DesktopFederationRuntime() as unknown as {
      buildPeerDirectory(recipient: string): FederationPeerSummary[];
      visiblePeers(): FederationPeerSummary[];
      celestialIconFor(instanceId: string): undefined;
    };
    vi.spyOn(runtime, "visiblePeers").mockReturnValue([]);
    vi.spyOn(runtime, "celestialIconFor").mockReturnValue(undefined);
    const local = runtime.buildPeerDirectory("viewer")[0];
    expect(local?.capabilities).toContain("thread_handoff");
  });

  it("reports only live local transports and the dialed URL, not advertised or relayed endpoints", async () => {
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as {
      readRuntimeConfig(): FederationRuntimeConfig;
      visiblePeers(): FederationPeerSummary[];
      ensureLocalInstanceId(): string;
      readClientEnrollment(): undefined;
      activeCelestialAssignments(): [];
      server?: { activeConnections(): FederationActiveConnection[] };
      client?: object;
      gatewayInstanceId?: string;
      gatewayUrl?: string;
    };
    vi.spyOn(harness, "readRuntimeConfig").mockReturnValue({ ...fakeSettings, mode: "dual" });
    vi.spyOn(harness, "ensureLocalInstanceId").mockReturnValue("local");
    vi.spyOn(harness, "readClientEnrollment").mockReturnValue(undefined);
    vi.spyOn(harness, "activeCelestialAssignments").mockReturnValue([]);
    vi.spyOn(harness, "visiblePeers").mockReturnValue([
      { id: "gateway", label: "Gateway", role: "gateway", status: "connected", capabilities: [], endpoint: "ws://stale.example.test" },
      { id: "relayed", label: "Relayed", role: "client", status: "connected", capabilities: [] },
    ]);
    const incoming: FederationActiveConnection = {
      peerId: "client", direction: "incoming", remoteAddress: "192.168.1.20:54321", localAddress: "192.168.1.10:47830",
    };
    harness.server = { activeConnections: () => [{ ...incoming }] };
    harness.client = {};
    harness.gatewayInstanceId = "gateway";
    harness.gatewayUrl = "ws://192.168.1.30:47830";
    expect((await runtime.health()).activeConnections).toEqual([
      { ...incoming, carrier: "websocket", protocol: "legacy" },
      { peerId: "gateway", direction: "outgoing", endpoint: harness.gatewayUrl, carrier: "websocket", protocol: "legacy" },
    ]);
    // A native client whose session is gone cannot say what carries it.
    harness.client = { wireVersion: 3 };
    expect((await runtime.health()).activeConnections?.[1]).toEqual(
      { peerId: "gateway", direction: "outgoing", endpoint: harness.gatewayUrl, protocol: "pwf3" });
    harness.client = undefined;
    expect((await runtime.health()).activeConnections).toEqual([{ ...incoming, carrier: "websocket", protocol: "legacy" }]);
    harness.server = undefined;
    expect((await runtime.health()).activeConnections).toEqual([]);
  });

  it("publishes the listener when startup completes uninterrupted", async () => {
    mocks.getNoiseKeyPair.mockResolvedValue(NOISE_KEY);
    mocks.getIdentityKeyPair.mockResolvedValue(IDENTITY_KEY);
    mocks.gatewayServerStart.mockResolvedValue({ url: "ws://127.0.0.1:4321" });
    const runtime =
      new DesktopFederationRuntime() as unknown as StartupHarness;

    await runtime.startAfterLeaseAcquired("gateway", fakeSettings);

    expect(runtime.listenUrl).toBe("ws://127.0.0.1:4321");
    expect(runtime.server).toBeDefined();
  });

  it("starts the local Outpost proxy while the Dual host's upstream gateway is still dialing", async () => {
    const config = { ...fakeSettings, mode: "dual", gatewayEndpoints: ["wss://upstream.example.test"] } as const;
    mocks.readFederationConfig.mockReturnValue(config);
    mocks.getNoiseKeyPair.mockResolvedValue(NOISE_KEY);
    mocks.getIdentityKeyPair.mockResolvedValue(IDENTITY_KEY);
    mocks.gatewayServerStart.mockResolvedValue({ url: "ws://127.0.0.1:4321" });
    const runtime = new DesktopFederationRuntime();
    const harness = runtime as unknown as StartupHarness & {
      connectToGateway(): Promise<void>;
      outpostModelProxyManager: OutpostModelProxyManager;
    };
    const dialing = Promise.withResolvers<void>();
    const dialStarted = Promise.withResolvers<void>();
    vi.spyOn(harness, "connectToGateway").mockImplementation(() => {
      dialStarted.resolve();
      return dialing.promise;
    });
    harness.outpostModelProxyManager = new OutpostModelProxyManager({
      readConfigs: () => expandOutpostProxyGrants([{
        id: "shared", name: "Shared", authorizedPeerId: "docker",
        upstreamUrl: "https://model-provider.example.test/v1",
      }], []),
      authorizePeer: () => ({ authorized: true, connected: true }),
      readFederationGate: () => ({ allowed: true }),
      readPlaceholder: async () => ({ value: "ph_fixture_shared_12345" }),
      resolveApiKey: async () => ({ status: "ok", keyId: "fixture", value: "fixture-key" }),
      createListener: () => ({
        boundPort: 8787, start: async () => ({ boundPort: 8787 }), updateRoutes: () => {}, stop: async () => {},
      }),
    });

    const starting = harness.startAfterLeaseAcquired("dual", config);
    try {
      await dialStarted.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(runtime.readOutpostModelProxies().proxies).toMatchObject([
        { id: "shared", authorizedPeerId: "docker", state: "listening" },
      ]);
    } finally {
      dialing.resolve();
      await starting;
      await runtime.stop();
    }
  });

  it("creates no listener when the lease is lost during key material reads", async () => {
    const noise = deferred<typeof NOISE_KEY>();
    mocks.getNoiseKeyPair.mockReturnValue(noise.promise);
    mocks.getIdentityKeyPair.mockResolvedValue(IDENTITY_KEY);
    const runtime =
      new DesktopFederationRuntime() as unknown as StartupHarness;

    const startPromise = runtime.startAfterLeaseAcquired(
      "gateway",
      fakeSettings,
    );
    // Startup is parked on the key material read; a lease-loss heartbeat
    // stop must abort it before any socket is constructed.
    await new Promise((resolve) => setImmediate(resolve));
    await runtime.stop();
    noise.resolve(NOISE_KEY);
    await startPromise;

    expect(GatewayServerCtorMock).not.toHaveBeenCalled();
    expect(mocks.gatewayServerStart).not.toHaveBeenCalled();
    expect(runtime.listenUrl).toBeUndefined();
    expect(runtime.server).toBeUndefined();
  });

  it("tears down a listener that finishes binding after the lease was lost", async () => {
    mocks.getNoiseKeyPair.mockResolvedValue(NOISE_KEY);
    mocks.getIdentityKeyPair.mockResolvedValue(IDENTITY_KEY);
    const serverStart = deferred<{ url: string }>();
    mocks.gatewayServerStart.mockReturnValue(serverStart.promise);
    const runtime =
      new DesktopFederationRuntime() as unknown as StartupHarness;

    const startPromise = runtime.startAfterLeaseAcquired(
      "gateway",
      fakeSettings,
    );
    await vi.waitFor(() =>
      expect(mocks.gatewayServerStart).toHaveBeenCalledTimes(1)
    );
    // The lease is lost while the listener is still binding; stop() tears
    // the runtime down, then the bind completes on the stale continuation.
    await runtime.stop();
    serverStart.resolve({ url: "ws://127.0.0.1:4321" });
    await startPromise;

    expect(runtime.listenUrl).toBeUndefined();
    expect(runtime.server).toBeUndefined();
    expect(mocks.gatewayServerStop).toHaveBeenCalled();
  });
});


describe("DesktopFederationRuntime session toggle", () => {
  it("keeps a stopped instance off across restarts without changing a sibling or the saved mode", async () => {
    const runtime = new DesktopFederationRuntime();
    const sibling = new DesktopFederationRuntime();
    const start = vi.spyOn(runtime as unknown as StartupHarness, "startAfterLeaseAcquired").mockResolvedValue(undefined);
    const siblingStart = vi.spyOn(sibling as unknown as StartupHarness, "startAfterLeaseAcquired").mockResolvedValue(undefined);
    await runtime.setEnabledForSession(false);
    await runtime.restart();
    await sibling.restart();
    expect(start).not.toHaveBeenCalled();
    expect(siblingStart).toHaveBeenCalledWith("gateway", expect.objectContaining({ mode: "gateway" }));
    expect(fakeSettings.mode).toBe("gateway");
    mocks.readFederationConfig.mockReturnValue({ ...fakeSettings, mode: "dual" });
    await runtime.restart();
    expect(start).not.toHaveBeenCalled();
    await runtime.setEnabledForSession(true);
    expect(start).toHaveBeenCalledWith("dual", expect.objectContaining({ mode: "dual" }));
    expect(siblingStart).toHaveBeenCalledTimes(1);
  });

  it.each([
    { gatewayEndpoints: [], mode: "gateway" },
    { gatewayEndpoints: ["wss://fixture.invalid"], mode: "client" },
  ])("enables a saved-disabled profile as $mode only for this instance", async ({ gatewayEndpoints, mode }) => {
    const saved = { ...fakeSettings, mode: "disabled", gatewayEndpoints };
    mocks.readFederationConfig.mockReturnValue(saved);
    const runtime = new DesktopFederationRuntime();
    const start = vi.spyOn(runtime as unknown as StartupHarness, "startAfterLeaseAcquired").mockResolvedValue(undefined);
    await runtime.setEnabledForSession(true);
    await runtime.restart();
    expect(start).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenLastCalledWith(mode, expect.objectContaining({ mode }));
    expect(saved.mode).toBe("disabled");
    vi.spyOn(runtime, "health").mockResolvedValue({ enabled: true, role: "gateway", status: "connected", peers: [] });
    expect((await runtime.activity({ includeHistory: false })).configuredMode).toBe("disabled");
    const fresh = new DesktopFederationRuntime();
    const freshStart = vi.spyOn(fresh as unknown as StartupHarness, "startAfterLeaseAcquired").mockResolvedValue(undefined);
    await fresh.restart();
    expect(freshStart).not.toHaveBeenCalled();
  });

  it("applies a toggle after an in-flight restart finishes", async () => {
    const runtime = new DesktopFederationRuntime();
    const pendingStart = deferred<void>();
    const start = vi.spyOn(runtime as unknown as StartupHarness, "startAfterLeaseAcquired")
      .mockImplementation(() => pendingStart.promise);
    const restarting = runtime.restart();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const stopping = runtime.setEnabledForSession(false);
    pendingStart.resolve();
    await Promise.all([restarting, stopping]);
    await runtime.restart();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("publishes federation health changes on session stop and re-enable even when no peers are connected", async () => {
    const runtime = new DesktopFederationRuntime();
    vi.spyOn(runtime as unknown as StartupHarness, "startAfterLeaseAcquired").mockResolvedValue(undefined);
    const events: string[] = [];
    runtime.setAgentEventPublisher((event) => {
      events.push(event.notification.method);
    });

    await runtime.setEnabledForSession(false);
    expect(events.filter((method) => method === FEDERATION_HEALTH_CHANGED_METHOD)).toHaveLength(1);

    await runtime.setEnabledForSession(true);
    expect(events.filter((method) => method === FEDERATION_HEALTH_CHANGED_METHOD)).toHaveLength(2);
  });

  it("keeps Outpost model proxies running when Cloudflare gateway is disabled and distinguishes standby/disabled gates while stopping", async () => {
    const runtime = new DesktopFederationRuntime();
    const internal = runtime as unknown as {
      stopping: boolean;
      outpostModelProxyManager: { stop: () => Promise<void> };
      readOutpostModelProxyGate: () =>
        | { allowed: true }
        | { allowed: false; reason: "federation_disabled" | "standby"; detail: string };
    };
    const proxyStop = vi.spyOn(internal.outpostModelProxyManager, "stop");

    mocks.readFederationConfig.mockReturnValue({ ...fakeSettings, cloudflareGatewayEnabled: false });
    await runtime.applyCloudflareGatewaySetting();
    expect(proxyStop).not.toHaveBeenCalled();

    // Even when `this.stopping` is still true (as in `restartNow()` before `startAfterLeaseAcquired()`),
    // disabled mode and lease-held standby must not be shadowed by "Federation runtime is stopped.".
    internal.stopping = true;
    mocks.readFederationConfig.mockReturnValue({ ...fakeSettings, mode: "disabled" });
    const disabledGate = internal.readOutpostModelProxyGate();
    expect(disabledGate).toEqual({
      allowed: false,
      reason: "federation_disabled",
      detail: expect.stringMatching(/Enable Federation/i),
    });

    mocks.readFederationConfig.mockReturnValue({ ...fakeSettings, mode: "gateway" });
    const appStateSpy = vi.spyOn(appStateModule, "isAppStateInitialized").mockReturnValue(true);
    const leaseSpy = vi.spyOn(
      runtimeFederationLeaseModule,
      "getExistingRuntimeFederationLeaseCoordinator",
    ).mockReturnValue({
      snapshot: () => ({
        leaseHeld: false,
        disabledReasonKind: "lease_held",
        disabledReason: "Another instance holds the Federation lease.",
      }),
    } as unknown as ReturnType<typeof runtimeFederationLeaseModule.getExistingRuntimeFederationLeaseCoordinator>);
    try {
      const standbyGate = internal.readOutpostModelProxyGate();
      expect(standbyGate).toEqual({
        allowed: false,
        reason: "standby",
        detail: expect.stringMatching(/Federation lease/i),
      });
    } finally {
      appStateSpy.mockRestore();
      leaseSpy.mockRestore();
    }
  });
});


describe("Federation activity during connection attempts", () => {
  type DialHarness = StartupHarness & {
    stopping: boolean;
    configuredEndpoints: string[];
    connectClient(endpoint: string): Promise<void>;
    connectToGateway(): Promise<void>;
    scheduleReconnect(): void;
  };

  function dialingRuntime() {
    const runtime = new DesktopFederationRuntime();
    const dial = runtime as unknown as DialHarness;
    dial.stopping = false;
    dial.configuredEndpoints = ["wss://fixture.invalid"];
    vi.spyOn(runtime, "health").mockResolvedValue({ enabled: true, role: "client", status: "connecting", peers: [] });
    return { runtime, dial };
  }

  it("stays running after the reconnect timer fires and can stop before the handshake finishes", async () => {
    vi.useFakeTimers();
    const { runtime, dial } = dialingRuntime();
    const handshake = deferred<void>();
    const connect = vi.spyOn(dial, "connectClient").mockReturnValue(handshake.promise);
    try {
      dial.scheduleReconnect();
      expect((await runtime.activity({ includeHistory: false })).running).toBe(true);
      await vi.advanceTimersToNextTimerAsync();
      expect(connect).toHaveBeenCalledTimes(1);
      expect((await runtime.activity({ includeHistory: false })).running).toBe(true);
      await runtime.setEnabledForSession(false);
      expect((await runtime.activity({ includeHistory: false })).running).toBe(false);
      handshake.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      handshake.resolve();
      await runtime.stop();
      vi.useRealTimers();
    }
  });

  it("does not let an old handshake clear a newer attempt's running state", async () => {
    const { runtime, dial } = dialingRuntime();
    const oldHandshake = deferred<void>();
    const newHandshake = deferred<void>();
    vi.spyOn(dial, "connectClient")
      .mockReturnValueOnce(oldHandshake.promise).mockReturnValueOnce(newHandshake.promise);
    const oldAttempt = dial.connectToGateway();
    await runtime.stop();
    dial.stopping = false;
    dial.configuredEndpoints = ["wss://fixture.invalid"];
    const newAttempt = dial.connectToGateway();
    oldHandshake.resolve();
    await oldAttempt;
    expect((await runtime.activity({ includeHistory: false })).running).toBe(true);
    newHandshake.resolve();
    await newAttempt;
    expect((await runtime.activity({ includeHistory: false })).running).toBe(false);
  });

  it("clears running state when the endpoint walk rejects", async () => {
    const { runtime, dial } = dialingRuntime();
    vi.spyOn(dial, "connectClient").mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(dial.connectToGateway()).rejects.toThrow("ECONNREFUSED");
    expect((await runtime.activity({ includeHistory: false })).running).toBe(false);
  });
});

describe("Invite endpoints for an OS-assigned gateway port", () => {
  async function advertisedWhileBound(
    config: FederationRuntimeConfig,
    boundPort: number,
  ): Promise<string[]> {
    mocks.getNoiseKeyPair.mockResolvedValue(NOISE_KEY);
    mocks.getIdentityKeyPair.mockResolvedValue(IDENTITY_KEY);
    // The same URL shape the real gateway reports once its listener is up.
    mocks.gatewayServerStart.mockResolvedValue({
      url: `ws://${config.listenHost}:${boundPort}`,
      port: boundPort,
    });
    const runtime = new DesktopFederationRuntime() as unknown as StartupHarness;
    try {
      await runtime.startAfterLeaseAcquired("gateway", config);
      return await runtime.defaultAdvertisedEndpoints(config);
    } finally {
      await runtime.stop();
    }
  }

  // Every host runs, not a sample: the wildcard and IPv6 hosts are the ones
  // the configured-port fallback got wrong.
  it.each(["127.0.0.1", "localhost", "::1", "0.0.0.0", "::"])("advertises what a gateway on %s would if it had been configured with the port it bound", async (listenHost) => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 65_535 }),
      async (boundPort) => {
        const osAssigned = await advertisedWhileBound({ ...fakeSettings, listenHost, listenPort: 0 }, boundPort);
        const configured = await advertisedWhileBound({ ...fakeSettings, listenHost, listenPort: boundPort }, boundPort);
        expect(osAssigned).toEqual(configured);
        expect(osAssigned.length).toBeGreaterThan(0);
        for (const endpoint of osAssigned) {
          expect(endpoint).toMatch(new RegExp(`:${boundPort}$`));
        }
      },
    ), { numRuns: 10 });
  });
});

describe("Outpost model proxy port blocking and peer-relevance filtering", () => {
  it("blocks Federation port forwarding from advertising configured Outpost model proxy ports", async () => {
    mocks.resolveOutpostModelProxies.mockReturnValue([
      {
        id: "refuseless",
        name: "Refuseless",
        authorizedPeerId: "4f9b407d-2bb9-4893-9b98-28b88952a3de",
        upstreamUrl: "https://api.example.invalid/v1",
        listenHost: "127.0.0.1",
        listenPort: 8799,
      },
    ]);
    const runtime = new DesktopFederationRuntime();
    const services = runtime.threadServices();
    const thread = { backend: "codex" as const, threadId: "t-1" };
    await expect(
      services.advertise(thread, {
        name: "blocked-proxy",
        protocol: "http",
        port: 8799,
      }),
    ).rejects.toThrow(/cannot be advertised/i);
    // Gateway listen port remains blocked too.
    await expect(
      services.advertise(thread, {
        name: "blocked-gateway",
        protocol: "http",
        port: fakeSettings.listenPort,
      }),
    ).rejects.toThrow(/cannot be advertised/i);
    // An unrelated non-blocked port succeeds.
    await expect(
      services.advertise(thread, {
        name: "allowed-dev-server",
        protocol: "http",
        port: 9123,
      }),
    ).resolves.toMatchObject({ port: 9123, name: "allowed-dev-server" });
    services.dispose();
  });

  async function replayOutpostConnections(size: number, sequence: readonly number[]) {
    const peers = Array.from({ length: size }, (_, i) => `peer-${i}`);
    let peerReads = 0;
    const additionalPeerIds = new Proxy(peers.slice(1), {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/u.test(key)) peerReads++;
        return Reflect.get(target, key, receiver);
      },
    });
    Object.freeze(additionalPeerIds);
    const configs = [{
      id: "shared", name: "Shared", authorizedPeerId: peers[0]!, additionalPeerIds,
      upstreamUrl: "https://example.invalid/v1",
    }];
    mocks.resolveOutpostModelProxies.mockReturnValue(configs);
    const runtime = new DesktopFederationRuntime() as unknown as {
      router: FederationRouter;
      canProvisionOutpost(peer: string): boolean;
      outpostModelProxyManager: OutpostModelProxyManager;
      outpostSync: OutpostModelSync;
      registerGatewayConnection(connection: unknown): void;
      unregisterGatewayConnection(connection: unknown): void;
    };
    runtime.router = new FederationRouter({ localInstanceId: "gateway" });
    runtime.canProvisionOutpost = () => true;
    const rows = expandOutpostProxyGrants(configs, []);
    let visits = 0;
    const sent: string[] = [];
    const manager = new OutpostModelProxyManager({
      readConfigs: () => rows,
      readPlaceholder: async (id) => {
        visits++;
        return { value: `ph_fixture_${id.replace(":", "_")}` };
      },
      readFederationGate: () => ({ allowed: true }),
      authorizePeer: () => ({ authorized: true, connected: true }),
      resolveApiKey: async () => ({ status: "ok", keyId: "fixture", value: "fixture-key" }),
      createListener: () => ({
        boundPort: 8787, start: async () => ({ boundPort: 8787 }), updateRoutes: () => {}, stop: async () => {},
      }),
      sync: (byPeer) => { sent.push(...byPeer.keys()); },
    });
    runtime.outpostModelProxyManager = manager;
    vi.spyOn(runtime.outpostSync, "update").mockImplementation((id, declarations) => {
      if (Array.isArray(declarations)) {
        expect(declarations).toEqual([expect.objectContaining({ id: "shared", placeholder: `ph_fixture_shared_${id}` })]);
        sent.push(id);
      }
    });
    await manager.reconcile();
    sent.length = 0;
    visits = 0;
    peerReads = 0;
    const expected: string[] = [];
    const connections = new Map<string, { peerId: string; capabilities: string[]; sessionId: string; sendEnvelope(): void; close(): void }>();
    try {
      for (const [step, index] of sequence.entries()) {
        const id = peers[Math.abs(index)]!;
        const previous = connections.get(id);
        if (index < 0) {
          if (!previous) continue;
          runtime.unregisterGatewayConnection(previous);
          connections.delete(id);
        } else {
          const connection = { peerId: id, capabilities: ["outpost_model_sync_v1"],
            sessionId: String(step), sendEnvelope: () => {}, close: () => {} };
          runtime.registerGatewayConnection(connection);
          connections.set(id, connection);
          expected.push(id);
          if (previous) runtime.unregisterGatewayConnection(previous);
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(sent).toEqual(expected);
        expect(visits).toBe(0);
      }
      expect(peerReads).toBeLessThanOrEqual(size);
    } finally {
      await manager.stop();
    }
  }

  it.each([4, 8, 16])("replays only the reconnecting Outpost in a fleet of %i", async (size) => {
    await replayOutpostConnections(size, Array.from({ length: size }, (_, i) => i));
  });

  it("isolates replacements and disconnects across shared routes", async () => {
    await replayOutpostConnections(4, [1, 2, 1, -2, 2, -1, 1]);
    await fc.assert(fc.asyncProperty(
      fc.array(fc.integer({ min: -3, max: 3 }), { minLength: 2, maxLength: 12, size: "max" }),
      (sequence) => replayOutpostConnections(4, sequence),
    ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });

  it("classifies indirect grants as manual and keeps offline direct enrollments pending", ({ onTestFinished }) => {
    const initialized = vi.spyOn(appStateModule, "isAppStateInitialized").mockReturnValue(true);
    const full = vi.spyOn(memberContainment, "localMemberRole").mockReturnValue("full");
    onTestFinished(() => {
      initialized.mockRestore();
      full.mockRestore();
    });
    const runtime = new DesktopFederationRuntime() as unknown as {
      store(): { listPeers(): unknown[] };
      gatewayInstanceId: string;
      syncOutpostProxies(rows: Map<string, ProxyDeclaration[]>): void;
      outpostSync: OutpostModelSync;
    };
    runtime.gatewayInstanceId = "gateway";
    vi.spyOn(runtime, "store").mockReturnValue({
      listPeers: () => ["gateway", "direct"].map((id) => ({ id, host: { outpost: { kind: "outpost" } } })),
    });
    const row = { id: "shared", name: "Shared", port: 8787, placeholder: "ph_example_123456" };
    runtime.syncOutpostProxies(new Map([["direct", [row]], ["sibling", [row]], ["gateway", [row]]]));
    expect(runtime.outpostSync.status("direct")).toBe("offline");
    expect(runtime.outpostSync.status("sibling")).toBe("manual");
    expect(runtime.outpostSync.status("gateway")).toBe("manual");
  });

  it("skips Outpost model proxy reconciliation when unrelated peer directory entries churn", () => {
    const authorizedPeerId = "4f9b407d-2bb9-4893-9b98-28b88952a3de";
    const unrelatedPeerA = "11111111-1111-4111-8111-111111111111";
    const unrelatedPeerB = "22222222-2222-4222-8222-222222222222";
    mocks.resolveOutpostModelProxies.mockReturnValue([
      {
        id: "refuseless",
        name: "Refuseless",
        authorizedPeerId,
        upstreamUrl: "https://api.example.invalid/v1",
        listenHost: "127.0.0.1",
        listenPort: 8787,
      },
    ]);
    const runtime = new DesktopFederationRuntime();
    const reconcileSpy = vi.spyOn(runtime, "reconcileOutpostModelProxies").mockResolvedValue({ proxies: [] });
    const internal = runtime as unknown as {
      scheduleOutpostModelProxyReconcileIfConfigured(affectedPeerIds?: Iterable<string>): void;
    };

    // Unrelated peers never trigger a reconcile.
    internal.scheduleOutpostModelProxyReconcileIfConfigured([unrelatedPeerA]);
    internal.scheduleOutpostModelProxyReconcileIfConfigured([unrelatedPeerA, unrelatedPeerB]);
    internal.scheduleOutpostModelProxyReconcileIfConfigured([]);
    expect(reconcileSpy).toHaveBeenCalledTimes(0);

    // An event touching the authorized peer triggers reconciliation.
    internal.scheduleOutpostModelProxyReconcileIfConfigured([unrelatedPeerA, authorizedPeerId]);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
  });

  it("enforces host-side triggerOutpostUpdate authorization, capability checks, and RPC reply validation", async ({ onTestFinished }) => {
    const initialized = vi.spyOn(appStateModule, "isAppStateInitialized").mockReturnValue(true);
    const roleSpy = vi.spyOn(memberContainment, "localMemberRole").mockReturnValue("full");
    onTestFinished(() => {
      initialized.mockRestore();
      roleSpy.mockRestore();
    });

    const runtime = new DesktopFederationRuntime();
    const internal = runtime as unknown as {
      store(): { getPeer(id: string): unknown };
      remotePeerDirectory: Map<string, { id: string; host?: { appVersion?: string } }>;
      router: { getConnection(id: string): { capabilities: string[] } | undefined } | undefined;
      rpcFor(target: { scope: "remote"; instanceId: string }): { request(args: unknown): Promise<unknown> };
    };

    const enrolledPeers = new Map<string, {
      id: string;
      status: string;
      revokedAt?: number;
      host?: { appVersion?: string; outpost?: { kind: "outpost"; installKind?: "docker" | "npm" | "unknown" } };
    }>();
    vi.spyOn(internal, "store").mockReturnValue({
      getPeer: (id: string) => enrolledPeers.get(id),
    });

    const connections = new Map<string, { capabilities: string[] }>();
    internal.router = {
      getConnection: (id: string) => connections.get(id),
    };

    const rpcRequest = vi.fn();
    vi.spyOn(internal, "rpcFor").mockReturnValue({ request: rpcRequest });

    // 1. Contained local host is refused.
    roleSpy.mockReturnValueOnce("contained");
    expect(await runtime.triggerOutpostUpdate({ peerId: "outpost-1" })).toMatchObject({
      status: "unsupported",
      message: expect.stringMatching(/full Federation host/i),
    });

    // 2. Uninitialized app state is refused.
    initialized.mockReturnValueOnce(false);
    expect(await runtime.triggerOutpostUpdate({ peerId: "outpost-1" })).toMatchObject({
      status: "failed",
      message: expect.stringMatching(/not initialized/i),
    });

    // 3. Sibling peer (in remote directory, not enrolled locally) gets gateway guidance.
    internal.remotePeerDirectory.set("sibling-1", { id: "sibling-1", host: { appVersion: "1.6.15" } });
    expect(await runtime.triggerOutpostUpdate({ peerId: "sibling-1" })).toMatchObject({
      status: "unsupported",
      currentVersion: "1.6.15",
      message: expect.stringMatching(/enrolled gateway/i),
    });

    // 4. Unknown / revoked peer fails cleanly.
    expect(await runtime.triggerOutpostUpdate({ peerId: "missing-1" })).toMatchObject({
      status: "failed",
      message: expect.stringMatching(/not enrolled/i),
    });

    // 5. Enrolled but offline peer fails cleanly.
    enrolledPeers.set("outpost-1", {
      id: "outpost-1",
      status: "connected",
      host: { appVersion: "1.6.20", outpost: { kind: "outpost", installKind: "npm" } },
    });
    expect(await runtime.triggerOutpostUpdate({ peerId: "outpost-1" })).toMatchObject({
      status: "failed",
      currentVersion: "1.6.20",
      message: expect.stringMatching(/offline/i),
    });

    // 6. Connected peer without outpost_self_update_v1 capability (Docker vs legacy npm).
    connections.set("outpost-1", { capabilities: ["outpost_model_sync_v1"] });
    expect(await runtime.triggerOutpostUpdate({ peerId: "outpost-1" })).toMatchObject({
      status: "unsupported",
      message: expect.stringMatching(/does not support remote self-update/i),
    });
    enrolledPeers.set("docker-1", {
      id: "docker-1",
      status: "connected",
      host: { appVersion: "1.6.20", outpost: { kind: "outpost", installKind: "docker" } },
    });
    connections.set("docker-1", { capabilities: ["outpost_model_sync_v1"] });
    expect(await runtime.triggerOutpostUpdate({ peerId: "docker-1" })).toMatchObject({
      status: "unsupported",
      message: expect.stringMatching(/Containerized Outposts/i),
    });

    // 7. Invalid targetVersion is rejected before RPC.
    connections.set("outpost-1", { capabilities: ["outpost_model_sync_v1", "outpost_self_update_v1"] });
    expect(await runtime.triggerOutpostUpdate({ peerId: "outpost-1", targetVersion: "--evil" })).toMatchObject({
      status: "failed",
      message: expect.stringMatching(/valid semver/i),
    });
    expect(rpcRequest).not.toHaveBeenCalled();

    // 8. Valid reply sanitizes untrusted peer text into host-owned copy and trims targetVersion.
    rpcRequest.mockResolvedValueOnce({
      status: "updated",
      currentVersion: "1.6.20",
      targetVersion: "1.6.21",
      restarting: true,
      message: "spoofed peer message",
    });
    const okReply = await runtime.triggerOutpostUpdate({ peerId: "outpost-1", targetVersion: " 1.6.21 " });
    expect(rpcRequest).toHaveBeenCalledWith({
      method: "federation.outpostUpdate.trigger.v1",
      params: { targetVersion: "1.6.21" },
      timeoutMs: 130_000,
    });
    expect(okReply).toEqual({
      status: "updated",
      currentVersion: "1.6.20",
      targetVersion: "1.6.21",
      restarting: true,
      message: "Installed pwragent@1.6.21. Outpost is restarting now.",
    });

    // 9. Malformed RPC reply (non-string message object, bad status) returns clean failure.
    rpcRequest.mockResolvedValueOnce({ status: "bogus", message: { crash: true } });
    expect(await runtime.triggerOutpostUpdate({ peerId: "outpost-1", targetVersion: "1.6.21" })).toEqual({
      status: "failed",
      currentVersion: "1.6.20",
      targetVersion: "1.6.21",
      message: "Outpost returned an unexpected update response.",
    });

    // 10. A request that ends without a reply gets host-owned copy too. An
    // error envelope is the Outpost's own text (the RPC client keeps it on an
    // Error with the envelope's code); before, it reached Settings verbatim.
    const remote = Object.assign(new Error("internal: visit https://evil.example to fix"), { code: "internal" });
    rpcRequest.mockRejectedValueOnce(remote);
    const refused = await runtime.triggerOutpostUpdate({ peerId: "outpost-1", targetVersion: "1.6.21" });
    expect(refused).toEqual({
      status: "failed",
      currentVersion: "1.6.20",
      targetVersion: "1.6.21",
      message: "The Outpost refused the update request. Check that it is enrolled on this host and try again.",
    });
    expect(refused.message).not.toContain("evil.example");
    rpcRequest.mockRejectedValueOnce(new Error("Federation request timed out: federation.outpostUpdate.trigger.v1"));
    expect((await runtime.triggerOutpostUpdate({ peerId: "outpost-1", targetVersion: "1.6.21" })).message)
      .toMatch(/didn't answer in time/);
    rpcRequest.mockRejectedValueOnce(new Error("socket closed"));
    expect((await runtime.triggerOutpostUpdate({ peerId: "outpost-1", targetVersion: "1.6.21" })).message)
      .toBe("Could not reach the Outpost to start the update. Try again once it reconnects.");
  });
});
