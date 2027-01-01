import { prepareThreadFiles } from "../app-server/thread-file-delivery";
import { dial, Pwf3CarrierUnavailableError } from "@pwragent/federation/pwf3-transport/client-dialer";
import { CloudflareAccessVerificationTargetCache } from "../federation/cloudflare-setup-storage";
import { CloudflareAccessRefusedError } from "../federation/cloudflare-access-oauth";
import { createFileKeyEncryption } from "../headless/file-key-encryption";
import { DbBackedSafeStorageSecretStore } from "../state/secret-store-sqlite";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, createServer } from "node:net";
import { Pwf3CollectionId, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { defaultFactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import { ThreadOrigins } from "../federation/pwf3-thread-origins";
import { Pwf3NavigationBridge } from "../federation/pwf3-navigation-bridge";
import type { bindApplication } from "../federation/pwf3-application";
import http from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFederationEnrollmentInvite } from "../federation/federation-enrollment";
import { generateFederationIdentityKeyPair } from "../federation/federation-identity";
import { generateFederationNoiseStaticKeyPair, generateNoiseStaticKeyPair } from "../federation/federation-noise";
import { migrationMethod } from "../federation/pwf3-migration";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { resolveFederationRuntimeConfig, type FederationRuntimeConfig } from "../federation/federation-runtime-config";
import { dialFederationSshEndpoint } from "../federation/federation-ssh";
import { connectFederationClient, type FederationClientWebSocketClient } from "../federation/federation-transport";
import { FederationStore } from "../storage/federation-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const mocks = vi.hoisted(() => ({
  invalidateAccessToken: vi.fn(async () => {}),
  accessToken: vi.fn(async () => "fixture-bearer"),
  settings: vi.fn(),
  db: vi.fn(),
  warn: vi.fn(),
  profile: "",
  shellInput: vi.fn(),
  submit: vi.fn(async (entry: { input: { type: string; text?: string }[] }) => ({
    status: "started", entry: { ...entry, id: "file-entry" }, turnId: "file-turn",
  })),
  emit: (_text: string) => {},
  exit: () => {},
  transcript: "text".repeat(200000),
}));
vi.mock("@pwragent/federation/pwf3-transport/client-dialer", async importOriginal => {
  const actual = await importOriginal<typeof import("@pwragent/federation/pwf3-transport/client-dialer")>();
  return { ...actual, dial: vi.fn(actual.dial) };
});
vi.mock("../federation/cloudflare-access-sign-in", () => ({
  getCloudflareAccessSignIn: () => ({
    accessToken: mocks.accessToken, invalidateAccessToken: mocks.invalidateAccessToken,
    refreshDueAt: async () => Date.now() + 60_000,
    signInGrant: async () => ({ signedInAt: Date.now() - 86400000, expiresAt: Date.now() + 60000 }),
  }),
}));
vi.mock("../profile", async importOriginal => ({
  ...await importOriginal<typeof import("../profile")>(),
  resolveActiveProfilePath: (name: string) => join(mocks.profile, name),
}));
vi.mock("../log", () => ({
  getMainLogger: () => ({ warn: mocks.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("../settings/desktop-settings-singleton", () => ({ getDesktopSettingsService: mocks.settings }));
vi.mock("../federation/federation-ssh", async importOriginal => ({
  ...await importOriginal<typeof import("../federation/federation-ssh")>(),
  dialFederationSshEndpoint: vi.fn((endpoint: { forwardPort: number }) => createConnection(endpoint.forwardPort, "127.0.0.1")),
}));
vi.mock("../federation/federation-transport", async importOriginal => {
  const actual = await importOriginal<typeof import("../federation/federation-transport")>();
  return { ...actual, connectFederationClient: vi.fn(actual.connectFederationClient) };
});
vi.mock("../state/app-state", () => ({ isAppStateInitialized: () => false, getAppStateDb: mocks.db }));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({
    onEvent: () => () => {},
    submitTurn: mocks.submit,
    getTurnError: () => undefined,
    materializeDirectoryLaunchpad: async (_request: unknown, options: { resolveInput: () => Promise<unknown[]> }) => {
      const input = await options.resolveInput();
      expect(input).toEqual([{ type: "text", text: expect.stringMatching(/^Start/) }]);
      return { backend: "codex", threadId: "file-child", executionMode: "default", workMode: "worktree" };
    },
    assertProjectAcceptsThreadMessage: () => {},
    getLocalFilePrivateStorageRoots: () => [],
    listThreads: async () => [{ id: "thread_one", linkedDirectories: [], projectKey: "/tmp" }],
    isThreadActiveForService: async () => true,
    readThread: async () => ({ replay: { entries: [], messages: [], pagination: { supportsPagination: true } }, text: mocks.transcript }),
  }),
}));
vi.mock("../terminal/integrated-terminal-service", () => ({
  spawnTerminalPty: async () => {
    let echo: (text: string) => void = () => {};
    const exits = new Set<(event: { exitCode: number }) => void>();
    mocks.emit = text => echo(text);
    mocks.exit = () => { for (const listener of exits) listener({ exitCode: 0 }); };
    return { startupNotice: "Ready", cwd: "/tmp", shell: { file: "/bin/sh", args: [] }, pty: {
      pid: 0, pause() {}, resume() {}, resize() {}, kill() { for (const listener of exits) listener({ exitCode: 0 }); },
      write(text: string) { mocks.shellInput(text); echo(text); },
      onData(listener: typeof echo) { echo = listener; return { dispose() {} }; },
      onExit(listener: (event: { exitCode: number }) => void) { exits.add(listener); return { dispose() { exits.delete(listener); } }; },
    } };
  },
}));

beforeEach(() => { mocks.profile = mkdtempSync(join(tmpdir(), "pwf3-runtime-")); });
afterEach(() => rmSync(mocks.profile, { force: true, recursive: true }));

function status(url: string, path: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = http.request(new URL(path, url.replace("ws:", "http:")), {
      agent: false,
      method: path.endsWith("info") || path.endsWith("ws") ? "GET" : "POST",
      headers: path.endsWith("ws") ? { Connection: "Upgrade", Upgrade: "websocket" } : {},
    }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("upgrade", (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end();
  });
}

it.each(["unset", "legacy", "force_legacy", "auto", "experimental_v3", "unencrypted", "unavailable", "key failure", "route failure"] as const)(
  "gates PWF3 without disrupting legacy peers in %s", async scenario => {
    const db = openInMemoryStateDb();
    mocks.db.mockReturnValue(db);
    mocks.warn.mockClear();
    const store = new FederationStore(db);
    const keys = generateFederationIdentityKeyPair();
    const offline = generateFederationIdentityKeyPair();
    store.upsertPeer({
      peer: {
        id: "offline_one", label: "Offline", role: "client", status: "disconnected",
        capabilities: [], protocolVersion: 1, pinnedPublicKeyPem: offline.publicKeyPem,
      },
      assignedRole: "contained", updatedAt: 1,
    });
    const noise = generateFederationNoiseStaticKeyPair();
    const unsafe = scenario === "unencrypted" || scenario === "unavailable";
    const failure = scenario === "key failure" || scenario === "route failure";
    const mode = failure ? "dual" : "gateway";
    const settings = {
      mode, listenHost: "127.0.0.1", listenPort: 0, gatewayEndpoints: ["wss://gateway.example"],
      protocolMode: failure || unsafe ? "experimental_v3" : scenario === "unset" ? undefined : scenario,
    } satisfies Parameters<typeof resolveFederationRuntimeConfig>[0];
    const storage = vi.fn(() => ({ available: scenario !== "unavailable", encrypted: !unsafe, backend: scenario === "auto" ? "file-key" : "safeStorage" }));
    const readConfig = vi.fn(() => settings);
    mocks.settings.mockReturnValue({
      readFederationConfig: readConfig,
      readSecretStorageState: storage,
      getOrCreateFederationNoiseStaticKeyPair: async () => noise,
      getOrCreateFederationIdentityKeyPair: async () => keys,
    });
    const clientStart = vi.fn(async () => {});
    const loadOrCreate = vi.fn(async () => {
      if (scenario !== "route failure") throw new Error("private-error-marker");
      return keys;
    });
    const runtime = new DesktopFederationRuntime() as unknown as {
      startAfterLeaseAcquired(mode: string, config: FederationRuntimeConfig): Promise<void>;
      listenUrl: string;
      productionCarrier?: { pins(): { id: string; scopes: bigint }[] };
      stop(): Promise<void>;
    };
    Object.assign(runtime, {
      store: () => store,
      ensureLocalInstanceId: () => "gateway_one",
      connectToGateway: clientStart,
      registerGatewayConnection: vi.fn(), unregisterGatewayConnection: vi.fn(),
      ...(failure || scenario === "force_legacy" ? { pwf3Config: {
        keys: { loadOrCreate }, subscribePins: () => { throw new Error("private-error-marker"); },
      } } : {}),
    });
    try {
      await runtime.startAfterLeaseAcquired(mode, resolveFederationRuntimeConfig(settings));
      expect(runtime.listenUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
      if (scenario === "experimental_v3" || scenario === "auto") {
        expect(runtime.productionCarrier).toBeDefined();
        expect(runtime.productionCarrier!.pins()).toContainEqual(expect.objectContaining({
          id: "offline_one", scopes: 1n,
        }));
        if (scenario === "auto") {
          for (let i = 0; i < 4; i++) {
            store.upsertPeer({ peer: {
              id: "peer_" + i, label: "Peer", role: "client", status: "disconnected",
              capabilities: i === 2 ? ["peer_roles_v1"] : [], protocolVersion: 1, pinnedPublicKeyPem: offline.publicKeyPem,
            }, assignedRole: "full", updatedAt: 1 });
          }
          const approved = ["peer_1"];
          const readEntry = vi.fn(() => "peer_1");
          Object.defineProperty(approved, 0, { get: readEntry });
          expect(runtime.productionCarrier!.pins().some(pin => pin.scopes & 4096n)).toBe(false);
          Object.assign(settings, { nativeThreadManagePeers: approved, nativePeerAdmins: ["peer_1", "peer_2"] });
          readConfig.mockClear();
          const pins = runtime.productionCarrier!.pins();
          expect(pins.filter(pin => pin.scopes & 8n).map(pin => pin.id)).toEqual(["peer_1"]);
          expect(readConfig).toHaveBeenCalledTimes(1);
          expect(readEntry).toHaveBeenCalledOnce();
          expect(pins.filter(pin => pin.scopes & 4096n).map(pin => pin.id)).toEqual(["peer_2"]);
          Object.assign(settings, { nativePeerAdmins: [] });
          expect(runtime.productionCarrier!.pins().some(pin => pin.scopes & 4096n)).toBe(false);
          Object.assign(settings, { nativeThreadManagePeers: ["peer_3"] });
          expect(runtime.productionCarrier!.pins().filter(pin => pin.scopes & 8n).map(pin => pin.id)).toEqual(["peer_3"]);
        }
        store.revokePeer("offline_one", 2);
        expect(runtime.productionCarrier!.pins().some(pin => pin.id === "offline_one" && pin.scopes !== 0n)).toBe(false);

      } else if (unsafe) {
        expect(storage).toHaveBeenCalledOnce();
      } else if (failure) {
        expect(clientStart).toHaveBeenCalledOnce();
        expect(mocks.warn.mock.calls.some(([message]) => /PWF3/.test(message))).toBe(true);
        expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain("private-error-marker");
      } else {
        expect(loadOrCreate).not.toHaveBeenCalled();
        expect(storage).not.toHaveBeenCalled();
      }
      if (scenario !== "experimental_v3" && scenario !== "auto") expect(runtime.productionCarrier).toBeUndefined();
      for (const path of ["ws", "pair/info", "pair/cpace", "pair/sas"]) {
        const expected = runtime.productionCarrier ? path === "ws" ? 426 : path === "pair/info" ? 200 : 403 : 404;
        expect(await status(runtime.listenUrl, "/v3/fed/" + path)).toBe(expected);
      }
      const peer = generateFederationIdentityKeyPair();
      const invite = createFederationEnrollmentInvite({ store, token: "fixture-token", gatewayInstanceId: "gateway_one",
        generatedAt: Date.now(), expiresAt: Date.now() + 60000 });
      const clientNoise = generateNoiseStaticKeyPair();
      for (const attempt of ["enroll", "reconnect"] as const) {
        const client = await connectFederationClient({
          url: runtime.listenUrl, mode: attempt, gatewayInstanceId: "gateway_one", gatewayPublicKeyPem: keys.publicKeyPem,
          peerInstanceId: "client_one", ...peer, role: "client", capabilities: ["remote_window"],
          noiseStatic: clientNoise, gatewayNoisePublicKey: Buffer.from(noise.publicKeyBase64, "base64"),
          inviteToken: attempt === "enroll" ? invite.token : undefined,
        });
        client.close();
        expect(client.navigationQueryProtocol).toBe(2);
        expect(store.getPeer("client_one")?.pinnedPublicKeyPem).toBe(peer.publicKeyPem);
      }
      if (scenario === "auto") {
        for (const [proxied, ready, rotate] of [
          [true, false, false], [true, true, false], [false, false, false], [true, true, true],
        ] as const) {
          let version = 0;
          const cache = new CloudflareAccessVerificationTargetCache({
            getVersion: () => version,
            loadSetup: async () => ready ? {
              version: 1, accountId: "account", zoneId: "zone", zoneName: "example.com", hostname: "edge.example.com",
              listenPort: 47830, name: "gateway", verifier: { id: "v", label: "v", expiresAt: "", revoked: false },
              clients: [], dnsId: "dns", applicationId: "app", applicationAud: "app", teamDomain: "team.cloudflareaccess.com",
            } : undefined,
          });
          const verify = vi.fn(async () => {
            if (rotate) version++;
            return true;
          });
          Object.assign(runtime, { cloudflareVerificationTargetCache: cache, cloudflareJwtVerifier: { verify } });
          const link = await connectFederationClient({
            url: runtime.listenUrl, mode: "reconnect", gatewayInstanceId: "gateway_one", gatewayPublicKeyPem: keys.publicKeyPem,
            peerInstanceId: "client_one", ...peer, capabilities: ["remote_window", "pwf3_ready_v1"],
            noiseStatic: clientNoise, gatewayNoisePublicKey: Buffer.from(noise.publicKeyBase64, "base64"),
            headers: proxied ? { "cf-ray": "edge", "cf-access-jwt-assertion": "fixture" } : undefined,
          });
          link.close();
          expect(link.capabilities.includes("pwf3_ready_v1"), JSON.stringify({ proxied, ready, rotate }))
            .toBe(!proxied || (ready && !rotate));
        }
      }
    } finally {
      await runtime.stop();
      db.close();
    }
  },
);

const upgradeCases = ["pre-fleet migration", "enroll once", "restart during enroll", "restart during migration", "restart after close",
  "gateway first", "client first", "changed signing identity", "migration timeout", "migration refused", "gateway key changed after override", "SSH fallback", "Cloudflare fallback", "OAuth", "mTLS",
  "secure invite", "missing primary", "unreachable primary", "certificate has expired", "bad certificate",
  "new shell permission", "disconnect during a read", "mixed routes", "missing route", "handshake closed"] as const;
it.each(upgradeCases)("honors the authenticated migration decision with %s", async first => {
  const db = openInMemoryStateDb();
  const viewer = openInMemoryStateDb();
  let gatewayKeys = generateFederationIdentityKeyPair();
  const viewerKeys = generateFederationIdentityKeyPair();
  const secrets = new DbBackedSafeStorageSecretStore(createFileKeyEncryption(join(mocks.profile, "keys")), viewer);
  await secrets.setSecret("federationInstancePrivateKey", viewerKeys.privateKeyPem);
  const identity = await new Pwf3IdentityKeyStore("client_one", secrets).loadOrCreate();
  expect(identity.id).toBe("client_one");
  const noise = generateFederationNoiseStaticKeyPair();
  const viewerNoise = generateFederationNoiseStaticKeyPair();
  const store = new FederationStore(db);
  const enrolling = first === "enroll once" || first.startsWith("restart ");
  if (!enrolling) store.upsertPeer({ peer: {
    id: "client_one", label: "Viewer", role: "client", status: "disconnected",
    pinnedPublicKeyPem: viewerKeys.publicKeyPem, protocolVersion: 1, capabilities: ["remote_window"],
  }, updatedAt: Date.now() });
  viewer.setMeta("federation_gateway_instance_id", "gateway_one");
  viewer.setMeta("federation_gateway_public_key_pem", gatewayKeys.publicKeyPem);
  viewer.setMeta("federation_gateway_noise_public_key", noise.publicKeyBase64);
  function runtime(id: string, storage: FederationStore) {
    return Object.assign(new DesktopFederationRuntime(), {
      localInstanceId: id, store: () => storage,
    }) as unknown as {
      startAfterLeaseAcquired(mode: string, config: FederationRuntimeConfig): Promise<void>;
      listenUrl: string;
      lastConnectionError?: string;
      rpcFor(target: object): { request(input: object): Promise<unknown> };
      connectClient(endpoint: string): Promise<void>;
      connectToGateway(): Promise<void>;
      restart(): Promise<void>;
      scheduleReconnect(migration?: boolean): number | undefined;
      migrationFailed: boolean;
      gatewayProtocol(): unknown;
      client: FederationClientWebSocketClient;
      router: { getConnection(peer: string): { resourceCheckoutProtocol?: 2 } | undefined };
      cloudflareSignInExpiring?: { endpoint: string };
      pwf3Session?: Session;
      application: ReturnType<typeof bindApplication>;
      instanceLabel: string;
      visiblePeers(): { id: string; label: string }[];
      broadcastPeerDirectory(): void;
      publishRemotePtyStreamEvent(envelope: { method: string }, peer: string): boolean;
      retryHandoffNow: DesktopFederationRuntime["retryHandoffNow"];
      threadServices: DesktopFederationRuntime["threadServices"];
      connectedPeerTargets: DesktopFederationRuntime["connectedPeerTargets"];
      listFactoryPlacementPeers: DesktopFederationRuntime["listFactoryPlacementPeers"];
      setFactoryPeerHandler: DesktopFederationRuntime["setFactoryPeerHandler"];
      remoteBackend: DesktopFederationRuntime["remoteBackend"];
      remotePty: DesktopFederationRuntime["remotePty"];
      onRemotePtyEvent: DesktopFederationRuntime["onRemotePtyEvent"];
      stop(): Promise<void>;
    };
  }
  let gateway = runtime("gateway_one", store);
  let client = runtime("client_one", new FederationStore(viewer));
  const settings = { allowPortForwarding: true, allowFilePush: first !== "client first", allowRemoteShells: first !== "new shell permission",
    protocolMode: "auto" as const, listenHost: "127.0.0.1", listenPort: 0 };
  const configure = (host: boolean, protocolMode: "auto" | "legacy" | "force_legacy" = "auto",
    gatewayEndpoints = [gateway.listenUrl], cloudflareEndpoint?: string) => {
    const config = { ...settings, protocolMode, mode: host ? "gateway" as const : "client" as const,
      gatewayEndpoints: host ? [] : gatewayEndpoints, cloudflareEndpoint, cloudflareAccessServiceAuthEnabled: !!cloudflareEndpoint && first === "Cloudflare fallback",
      cloudflareAccessOAuthEnabled: !!cloudflareEndpoint && first === "OAuth",
      cloudflareMtlsEnabled: !!cloudflareEndpoint && first === "mTLS" };
    mocks.db.mockReturnValue(host ? db : viewer);
    mocks.settings.mockReturnValue({
      readFederationConfig: () => config,
      readSecretStorageState: () => host ? { available: true, encrypted: true, backend: "safeStorage" } : secrets.describe(),
      getOrCreateFederationNoiseStaticKeyPair: async () => host ? noise : viewerNoise,
      getOrCreateFederationIdentityKeyPair: async () => host ? gatewayKeys : {
        ...viewerKeys, privateKeyPem: await secrets.getSecret("federationInstancePrivateKey"),
      },
      resolveFederationCloudflareCredentials: async () => ({ accessClientId: "fixture-id", accessClientSecret: "fixture-token",
        clientCertificate: "fixture-cert", clientPrivateKey: "fixture-key" }),
    });
    return resolveFederationRuntimeConfig(config);
  };
  const certificateFailure = first === "certificate has expired" || first === "bad certificate";
  const edge = certificateFailure || first === "Cloudflare fallback" || first === "OAuth" || first === "mTLS"
    ? "wss://fixture-access.example" : undefined;
  const endpoint = () => first === "SSH fallback"
    ? `ssh://fixture?forward=127.0.0.1:${new URL(gateway.listenUrl).port}`
    : edge ?? gateway.listenUrl;
  if (edge) {
    // Model the TLS edge with a loopback origin. Both protocol handshakes are real.
    const legacy = await vi.importActual<typeof import("../federation/federation-transport")>("../federation/federation-transport");
    const carrier = await vi.importActual<typeof import("@pwragent/federation/pwf3-transport/client-dialer")>(
      "@pwragent/federation/pwf3-transport/client-dialer");
    vi.mocked(connectFederationClient).mockImplementation(options =>
      legacy.connectFederationClient({ ...options, url: options.url === edge ? gateway.listenUrl : options.url }));
    vi.mocked(dial).mockImplementation((options, signal) => options.endpoint === edge
      ? carrier.dial({ ...options, endpoint: gateway.listenUrl, securePairing: false }, signal)
      : carrier.dial(options, signal));
  }
  try {
    if (enrolling) {
      await gateway.startAfterLeaseAcquired("gateway", configure(true));
      configure(false);
      const invite = createFederationEnrollmentInvite({ store, token: "fixture-token", gatewayInstanceId: "gateway_one",
        generatedAt: Date.now(), expiresAt: Date.now() + 60000 });
      viewer.setMeta("federation_pending_invite_token", invite.token);
      const legacy = await vi.importActual<typeof import("../federation/federation-transport")>("../federation/federation-transport");
      let restart: Promise<void> | undefined;
      let migrationStart: { token: unknown; dials: number } | undefined;
      vi.mocked(dial).mockClear();
      vi.mocked(connectFederationClient).mockClear().mockImplementationOnce(async options => {
        const connecting = legacy.connectFederationClient(options);
        if (first === "restart during enroll") restart = client.restart();
        const link = await connecting;
        const send = link.sendEnvelope.bind(link);
        link.sendEnvelope = (envelope, callbacks) => {
          send(envelope, callbacks);
          if ("method" in envelope && envelope.method === migrationMethod) {
            migrationStart = { token: viewer.getMeta("federation_pending_invite_token"), dials: vi.mocked(dial).mock.calls.length };
            if (first === "restart during migration") restart = client.restart();
          }
        };
        const close = link.close.bind(link);
        link.close = () => {
          close();
          if (migrationStart && first === "restart after close") restart ??= client.restart();
        };
        return link;
      });
      // The enrolling link itself must negotiate migration, even if another
      // startup pass would otherwise hide a missed offer on reconnect.
      await client.restart();
      await restart;
      expect(vi.mocked(connectFederationClient).mock.calls[0]?.[0].mode).toBe("enroll");
      expect(viewer.getMeta("federation_pending_invite_token")).toBeFalsy();
      expect(migrationStart).toEqual({ token: "", dials: 0 });
      expect(Boolean(restart)).toBe(first !== "enroll once");
      expect(client.migrationFailed).toBe(false);
      await vi.waitFor(() => expect(client.pwf3Session?.peer, client.lastConnectionError).toBe("gateway_one"));
      expect(viewer.getMeta("federation_gateway_pwf3_migration")).toBeTruthy();
      expect(connectFederationClient).toHaveBeenCalledOnce();
      return;
    }
    await gateway.startAfterLeaseAcquired("gateway", configure(true, first === "gateway first" || first === "Cloudflare fallback" ? "auto" : "legacy"));
    await client.startAfterLeaseAcquired("client", configure(false, first === "client first" || first === "OAuth" ? "auto" : "legacy", [endpoint()], edge));
    expect(client.client.capabilities).not.toContain("pwf3_ready_v1");
    expect(client.pwf3Session).toBeUndefined();
    expect(client.gatewayProtocol()).toEqual({ state: "legacy_allowed", negotiated: "legacy" });
    if (first === "gateway first") {
      expect(client.client.peerDirectoryDelta).toBe(true);
      const gatewayLabel = () => client.visiblePeers().find(peer => peer.id === "gateway_one")?.label;
      gateway.instanceLabel = "Legacy initial";
      gateway.broadcastPeerDirectory();
      await vi.waitFor(() => expect(gatewayLabel()).toBe("Legacy initial"));
      gateway.instanceLabel = "Legacy rename";
      gateway.broadcastPeerDirectory();
      await vi.waitFor(() => expect(gatewayLabel()).toBe("Legacy rename"));
      const sourcePath = join(mocks.profile, "legacy.py");
      writeFileSync(sourcePath, "pass");
      const files = await prepareThreadFiles([{ sourcePath }], { allowedRoots: [mocks.profile], privateStorageRoots: [] });
      const peer = client.remoteBackend({ scope: "remote", instanceId: "gateway_one" });
      await expect(peer.startTurn({
        backend: "codex", threadId: "thread_one", input: [{ type: "text", text: "Review" }, ...files],
      })).rejects.toThrow(/PWF3/);
    }
    const checkout = () => [
      client.router.getConnection("gateway_one")?.resourceCheckoutProtocol,
      gateway.router.getConnection("client_one")?.resourceCheckoutProtocol,
    ];
    const negotiated = checkout();
    expect(negotiated).toEqual([2, 2]);
    await client.stop();
    await gateway.stop();
    gateway = runtime("gateway_one", store);
    client = runtime("client_one", new FederationStore(viewer));
    await gateway.startAfterLeaseAcquired("gateway", configure(true));
    if (first === "secure invite") {
      const publicUrl = "wss://public.example";
      // An imported invite supplies the original scalar and a list of
      // advertised candidates. The plain hint is not a second pairing.
      const config = configure(false, "auto", [publicUrl, gateway.listenUrl]);
      const service = mocks.settings();
      const settings = service.readFederationConfig();
      service.readFederationConfig = () => ({ ...settings, gatewayUrl: publicUrl });
      vi.mocked(connectFederationClient).mockClear().mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
      await client.startAfterLeaseAcquired("client", config);
      expect(vi.mocked(connectFederationClient).mock.calls.map(([options]) => options.url)).toEqual([publicUrl]);
      expect(client.client).toBeUndefined();
      return;
    }
    if (first === "missing primary" || first === "unreachable primary" || certificateFailure) {
      // Drive exactly one replacement walk. A failed primary must not make
      // the offering gateway repeat its legacy migration indefinitely.
      const reconnect = vi.spyOn(client, "scheduleReconnect").mockReturnValue(undefined);
      const primary = "ws://unreachable.example";
      const legacy = await vi.importActual<typeof import("../federation/federation-transport")>("../federation/federation-transport");
      if (!certificateFailure) {
        vi.mocked(connectFederationClient).mockImplementation(options => options.url === primary
          ? Promise.reject(new Error("connect ECONNREFUSED"))
          : legacy.connectFederationClient(options));
      }
      const routes = certificateFailure ? [endpoint()] : [primary, endpoint()];
      await client.startAfterLeaseAcquired("client", configure(false, "auto", routes, edge));
      await vi.waitFor(() => expect(reconnect).toHaveBeenCalledWith(true));
      expect(client.gatewayProtocol()).toEqual({ state: "native_trial" });
      vi.mocked(connectFederationClient).mockClear();
      vi.mocked(dial).mockClear();
      if (certificateFailure) {
        vi.mocked(dial).mockRejectedValueOnce(new Error(first));
        await expect(client.connectToGateway()).rejects.toThrow(first);
        expect(connectFederationClient).not.toHaveBeenCalled();
        expect(viewer.getMeta("federation_gateway_pwf3_migration")).toBeFalsy();
        return;
      }
      if (first === "missing primary") vi.mocked(dial).mockResolvedValueOnce(undefined);
      else vi.mocked(dial).mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
      await client.connectToGateway();
      expect(vi.mocked(dial).mock.calls.map(([options]) => options.endpoint)).toEqual(routes);
      expect(client.pwf3Session?.peer).toBe("gateway_one");
      expect(viewer.getMeta("federation_gateway_pwf3_migration")).toBeTruthy();
      expect(reconnect).toHaveBeenCalledOnce();
      return;
    }
    const trial = first === "missing route" || first === "handshake closed";
    if (trial) {
      vi.mocked(connectFederationClient).mockClear();
      vi.mocked(dial).mockClear();
      mocks.warn.mockClear();
      if (first === "missing route") vi.mocked(dial).mockResolvedValueOnce(undefined);
      else vi.mocked(dial).mockRejectedValueOnce(new Pwf3CarrierUnavailableError("PWF3 transport closed during handshake"));
    }
    // The live legacy listener retains its original key. A different identity
    // signing the migration response must not be accepted on that channel.
    if (first === "changed signing identity") gatewayKeys = generateFederationIdentityKeyPair();
    const outage = first === "migration timeout" ? new Error("Federation request timed out.")
      : first === "migration refused" ? new Error("Migration peer unavailable") : undefined;
    let refusals = 0;
    if (outage) {
      vi.mocked(dial).mockClear();
      const rpcFor = client.rpcFor.bind(client);
      vi.spyOn(client, "rpcFor").mockImplementation(target => {
        const rpc = rpcFor(target);
        return new Proxy(rpc, { get(endpoint, key) {
          if (key !== "request") return Reflect.get(endpoint, key);
          return (input: { method: string }) => input.method === migrationMethod && !refusals++
            ? Promise.reject(outage) : endpoint.request(input);
        } });
      });
    }
    await client.startAfterLeaseAcquired("client", configure(false, "auto", [endpoint()], edge));
    if (outage) {
      // The pinned gateway is still authenticated on this link. Failing to
      // prepare a migration is no evidence against its identity.
      expect(refusals).toBe(1);
      expect(client.migrationFailed).toBe(false);
      expect(client.client, client.lastConnectionError).toBeDefined();
      expect(client.gatewayProtocol()).toEqual({ state: "legacy_allowed", negotiated: "legacy" });
      expect(dial).not.toHaveBeenCalled();
      expect(viewer.getMeta("federation_gateway_pwf3_migration")).toBeFalsy();
      // The next ordinary reconnect offers it again and completes.
      client.client.close();
      await vi.waitFor(() => expect(client.pwf3Session?.peer, client.lastConnectionError).toBe("gateway_one"), { timeout: 8000 });
      expect(viewer.getMeta("federation_gateway_pwf3_migration")).toBeTruthy();
      return;
    }
    if (first === "changed signing identity") {
      expect(client.migrationFailed).toBe(true);
      await vi.waitFor(() => expect(client.client).toBeUndefined());
      await expect(client.connectClient(gateway.listenUrl)).rejects.toThrow("migration failed");
      expect(client.pwf3Session).toBeUndefined();
      return;
    }
    if (trial) {
      expect(viewer.getMeta("federation_gateway_pwf3_migration")).toBeFalsy();
      await vi.waitFor(() => {
        expect(connectFederationClient).toHaveBeenCalledTimes(2);
        expect(client.router.getConnection("gateway_one")?.resourceCheckoutProtocol).toBe(2);
      });
      expect(dial).toHaveBeenCalledOnce();
      expect(client.gatewayProtocol()).toEqual({ state: "legacy_allowed", negotiated: "legacy" });
      expect(client.pwf3Session).toBeUndefined();
      expect(viewer.getMeta("federation_gateway_pwf3_migration")).toBeFalsy();
      expect(mocks.warn.mock.calls.some(([message]) => /PWF3.*legacy/.test(message))).toBe(true);
      await client.stop();
      client = runtime("client_one", new FederationStore(viewer));
      await client.startAfterLeaseAcquired("client", configure(false));
    }
    await vi.waitFor(() => expect(client.pwf3Session?.peer, client.lastConnectionError).toBe("gateway_one"), { timeout: 4000 });
    expect(viewer.getMeta("federation_gateway_pwf3_migration"), client.lastConnectionError).toBeTruthy();
    if (first === "pre-fleet migration") {
      // A pinned migration can predate fleet v3. Its full Factory grant still
      // admits queue and ownership reads. Reconnecting must discover support
      // without rewriting the saved capability list or changing grants.
      await client.stop();
      const key = "federation_gateway_pwf3_migration";
      const saved = JSON.parse(viewer.getMeta(key)!) as { capabilities: string[] };
      expect(saved.capabilities).toContain("factory_federation_v2");
      saved.capabilities = saved.capabilities.filter(cap => cap !== "factory_federation_v3" && cap !== "factory_verify_retry");
      const before = JSON.stringify(saved);
      viewer.setMeta(key, before);
      const repositoryKeys = ["github.com/pwrdrvr/pwragent"];
      const facts = { instanceId: "client_one", instanceLabel: "M2", sampledAt: 1,
        availability: { plan: defaultFactoryAvailabilityPlan() }, projects: [] };
      const readPeerStatus = vi.fn(async () => facts);
      const unused = async (): Promise<never> => { throw new Error("Unexpected Factory action"); };
      const query = { repositoryKeys, includeSettings: true };
      const gatewayStatus = vi.fn(async () => ({ ...facts, instanceId: "gateway_one" }));
      const advanceLocalStep = vi.fn(async () => ({ ok: true as const, action: "verifying" }));
      gateway.setFactoryPeerHandler({
        readPeerStatus: gatewayStatus, readPeerLocalItems: unused, readPeerPrStates: unused,
        advanceLocalStep, openLocalPullRequest: unused,
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        client = runtime("client_one", new FederationStore(viewer));
        const syncPeer = vi.fn(async (instanceId: string) => {
          const remote = client.remoteBackend({ scope: "remote", instanceId });
          await remote.readFactoryPeerStatus(query);
        });
        client.setFactoryPeerHandler({
          syncPeer,
          readPeerLocalItems: async () => ({ items: [], deliveryOwnership: { [repositoryKeys[0]!]: [] } }),
          readPeerStatus, readPeerPrStates: unused, advanceLocalStep, openLocalPullRequest: unused,
          configurePeer: async () => ({ ok: false, reason: "not_enrolled", detail: "Operator approval required." }),
          dispatchPeerThread: async () => ({ status: "refused", reason: "not_coordinator", detail: "No lease." }),
        });
        // Hold directory publication while the gateway starts its reconnect read.
        const waiting = new Set<Pwf3NavigationBridge>();
        const seed = vi.spyOn(Pwf3NavigationBridge.prototype, "directoryReady")
          .mockImplementation(function (this: Pwf3NavigationBridge) { waiting.add(this); });
        let earlyRead: Promise<unknown>;
        const target = { scope: "remote", instanceId: "client_one" } as const;
        try {
          await client.startAfterLeaseAcquired("client", configure(false));
          earlyRead = expect.soft(gateway.remoteBackend(target).readFactoryPeerStatus(query)).resolves.toEqual(facts);
          await vi.waitFor(() => expect(waiting.has(gateway.application.navigation("client_one")!)).toBe(true));
          expect(syncPeer).not.toHaveBeenCalled();
        } finally {
          seed.mockRestore();
          for (const bridge of waiting) bridge.directoryReady();
        }
        await earlyRead;
        const navigation = client.application.navigation("gateway_one")!;
        const peer = gateway.remoteBackend(target);
        await vi.waitFor(() => expect(navigation.directory?.peers.get("gateway_one")?.desktop?.capabilities)
          .toContain("factory_federation_v3"));
        expect(syncPeer).toHaveBeenCalledExactlyOnceWith("gateway_one");
        await syncPeer.mock.results[0]!.value;
        expect(gatewayStatus).toHaveBeenCalledTimes(attempt + 1);
        await expect(peer.readFactoryPeerLocalItems({ repositoryKeys, deliveryOwnership: true }))
          .resolves.toEqual({ items: [], deliveryOwnership: { [repositoryKeys[0]!]: [] } });
        await expect(peer.readFactoryPeerStatus(query)).resolves.toEqual(facts);
        expect(readPeerStatus).toHaveBeenLastCalledWith(query, "gateway_one");
        const { revision, updatedAt: _, ...plan } = facts.availability.plan;
        await expect(peer.configureFactoryPeer({ operation: "availability", expectedRevision: revision, plan }))
          .resolves.toMatchObject({ ok: false, reason: "not_enrolled" });
        await expect(peer.dispatchFactoryPeerThread({ operation: "settle", dispatchKey: "item" }))
          .resolves.toMatchObject({ status: "refused", reason: "not_coordinator" });
        const advertised = () => client.listFactoryPlacementPeers().find(p => p.instanceId === "gateway_one")?.capabilities;
        expect(advertised()).toContain("factory_federation_v3");
        const retry = { backend: "codex" as const, threadId: "worker", stepId: "verify", projectKey: "directory:/app",
          verifyRetry: { headOid: "a".repeat(40), baseOid: "b".repeat(40), policyKey: "f".repeat(64), failedAt: 42 } };
        for (const [source, instanceId] of [[client, "gateway_one"], [gateway, "client_one"]] as const) {
          const target = source.connectedPeerTargets({ factory: true }).find(p => p.target.instanceId === instanceId);
          expect(target?.factoryRoute).toBe("pwf3");
          expect(target?.capabilities).toContain("factory_verify_retry");
          await expect(source.remoteBackend({ scope: "remote", instanceId }).advanceFactoryLocalStep(retry))
            .resolves.toMatchObject({ ok: true, action: "verifying" });
        }
        expect(advanceLocalStep).toHaveBeenCalledTimes(2 * (attempt + 1));
        navigation.retireDirectory();
        expect(client.connectedPeerTargets({ factory: true })[0]?.capabilities).not.toContain("factory_verify_retry");
        expect(advertised()).not.toContain("factory_federation_v3");
        await expect(peer.readFactoryPeerStatus(query)).rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
        expect(readPeerStatus).toHaveBeenCalledTimes(2 * (attempt + 1));
        expect(syncPeer).toHaveBeenCalledTimes(1);
        expect(viewer.getMeta(key)).toBe(before);
        await client.stop();
      }
      return;
    }
    if (first === "gateway key changed after override") {
      const saved = viewer.getMeta("federation_gateway_pwf3_migration");
      await client.stop();
      client = runtime("client_one", new FederationStore(viewer));
      await client.startAfterLeaseAcquired("client", configure(false, "legacy"));
      expect(client.gatewayProtocol()).toEqual({ state: "explicit_legacy_override", negotiated: "legacy" });
      await client.stop();
      await gateway.stop();
      // Same logical gateway, but the process now holds a different signing
      // key. The viewer still holds the original valid proof and pin.
      gatewayKeys = generateFederationIdentityKeyPair();
      gateway = runtime("gateway_one", store);
      await gateway.startAfterLeaseAcquired("gateway", configure(true));
      client = runtime("client_one", new FederationStore(viewer));
      vi.mocked(connectFederationClient).mockClear();
      vi.mocked(dial).mockClear();
      await client.startAfterLeaseAcquired("client", configure(false));
      expect(dial).toHaveBeenCalledOnce();
      expect(connectFederationClient).not.toHaveBeenCalled();
      expect(client.gatewayProtocol()).toEqual({ state: "native_unavailable", refusal: "migration_pinned" });
      expect(client.client).toBeUndefined();
      expect(viewer.getMeta("federation_gateway_pwf3_migration")).toBe(saved);
      return;
    }
    if (first === "mixed routes") {
      await client.stop();
      client = runtime("client_one", new FederationStore(viewer));
      const cloudflare = "wss://fixture-access.example";
      vi.mocked(dial).mockClear();
      vi.mocked(connectFederationClient).mockClear();
      // Never send traffic to the synthetic secondary route.
      const actual = await vi.importActual<typeof import("@pwragent/federation/pwf3-transport/client-dialer")>(
        "@pwragent/federation/pwf3-transport/client-dialer");
      vi.mocked(dial).mockImplementation((options, signal) =>
        options.endpoint === cloudflare ? Promise.resolve(undefined) : actual.dial(options, signal));
      await client.startAfterLeaseAcquired("client", configure(false, "auto", [gateway.listenUrl, cloudflare], cloudflare));
      expect(client.pwf3Session?.peer, client.lastConnectionError).toBe("gateway_one");
      expect(dial).toHaveBeenCalledOnce();
      expect(connectFederationClient).not.toHaveBeenCalled();
      return;
    }
    if (first === "gateway first") {
      const sourcePath = join(mocks.profile, "big.py");
      const bytes = Buffer.from("if True:\n    print('keep whitespace')\n");
      writeFileSync(sourcePath, bytes);
      const files = await prepareThreadFiles([{ sourcePath }], { allowedRoots: [mocks.profile], privateStorageRoots: [] });
      const peer = client.remoteBackend({ scope: "remote", instanceId: "gateway_one" });
      const config = mocks.settings().readFederationConfig();
      config.allowFilePush = false;
      const child = await peer.materializeDirectoryLaunchpad({
        directoryKey: "test", input: [{ type: "text", text: "Start" }, ...files],
      });
      const sent = await peer.startTurn({
        backend: child.backend, threadId: child.threadId, input: [{ type: "text", text: "Review" }, ...files],
        messageOrigin: { kind: "agent", sourceThread: { backend: "codex", threadId: "sender" } },
      });
      expect(sent.turnId).toBe("file-turn");
      const input = mocks.submit.mock.calls.at(-1)![0].input;
      expect(input).toEqual([{ type: "text", text: expect.stringMatching(/^Review/) }]);
      const prompt = input[0]!.text!;
      expect(prompt).not.toContain("keep whitespace");
      const file = JSON.parse(prompt.split("\n").at(-1)!) as { path: string; sha256: string };
      expect(file.path).not.toBe(sourcePath);
      expect(file.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(readFileSync(file.path).equals(bytes)).toBe(true);
      config.allowFilePush = true;
    }
    if (edge || first === "SSH fallback") {
      const fallback = endpoint();
      const timers = vi.spyOn(globalThis, "setTimeout");
      const saved = viewer.getMeta("federation_gateway_pwf3_migration");
      const visited: Array<string | undefined> = [];
      const primary = http.createServer();
      primary.on("upgrade", (request, socket) => {
        visited.push(request.url);
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      });
      await new Promise<void>(resolve => primary.listen(0, "127.0.0.1", resolve));
      try {
        const fallbackDial = vi.mocked(dial);
        vi.mocked(connectFederationClient).mockClear();
        vi.mocked(dialFederationSshEndpoint).mockClear();
        await client.stop();
        client = runtime("client_one", new FederationStore(viewer));
        const primaryUrl = `ws://127.0.0.1:${(primary.address() as { port: number }).port}`;
        await client.startAfterLeaseAcquired("client", configure(false, "auto", [primaryUrl, fallback], edge));
        expect(client.client, client.lastConnectionError).toBeDefined();
        expect(client.pwf3Session?.peer).toBe("gateway_one");
        expect(connectFederationClient).not.toHaveBeenCalled();
        expect(viewer.getMeta("federation_gateway_pwf3_migration")).toBe(saved);
        if (!edge) {
          expect(visited).toEqual(["/v3/fed/ws"]);
          expect(dialFederationSshEndpoint).toHaveBeenCalledOnce();
        } else {
          // Reordering a plain advertised route ahead of the secure pairing
          // must never put even the WebSocket upgrade on the plain socket.
          expect(visited).toEqual([]);
          const credentials = first === "OAuth" ? { headers: { Authorization: "Bearer fixture-bearer" } }
            : first === "mTLS" ? { clientCertificate: "fixture-cert", clientPrivateKey: "fixture-key" }
            : { headers: { "CF-Access-Client-Id": "fixture-id", "CF-Access-Client-Secret": "fixture-token" } };
          expect(fallbackDial).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: fallback, ...credentials }), expect.anything());
          expect(JSON.stringify(mocks.warn.mock.calls)).not.toMatch(/fixture-(token|key|bearer)/);
          if (first === "OAuth") {
            await vi.waitFor(() => expect(client.cloudflareSignInExpiring?.endpoint).toBe(edge));
            const session = client.pwf3Session;
            const refresh = timers.mock.calls.findLast(([, delay]) => delay === 60_000)?.[0];
            if (typeof refresh !== "function") throw new Error("Missing refresh timer");
            const index = timers.mock.calls.findLastIndex(([callback]) => callback === refresh);
            clearTimeout(timers.mock.results[index].value);
            mocks.accessToken.mockClear();
            // Drive the scheduled refresh without advancing handshake/keepalive timers.
            refresh();
            await vi.waitFor(() => expect(mocks.accessToken).toHaveBeenCalledWith(edge));
            expect(client.pwf3Session).toBe(session);
            // Re-enter through the endpoint walker with the migration already pinned.
            const ssh = `ssh://fixture?forward=127.0.0.1:${new URL(gateway.listenUrl).port}`;
            // Replay a Cloudflare-forwarded upgrade against an origin with no verification target.
            await client.stop();
            client = runtime("client_one", new FederationStore(viewer));
            mocks.invalidateAccessToken.mockClear();
            const actual = await vi.importActual<typeof import("@pwragent/federation/pwf3-transport/client-dialer")>(
              "@pwragent/federation/pwf3-transport/client-dialer");
            fallbackDial.mockImplementationOnce((options, signal) => actual.dial({
              ...options, endpoint: gateway.listenUrl, securePairing: false,
              headers: { "cf-ray": "edge", "cf-access-jwt-assertion": "fixture" },
            }, signal));
            await client.startAfterLeaseAcquired("client", configure(false, "auto", [edge], edge));
            expect(mocks.invalidateAccessToken).not.toHaveBeenCalled();
            expect(client.lastConnectionError).toMatch(/gateway.*Cloudflare.*verification/i);
            expect(client.pwf3Session).toBeUndefined();
            for (const statusCode of [401, 403, undefined]) {
              await client.stop();
              client = runtime("client_one", new FederationStore(viewer));
              mocks.invalidateAccessToken.mockClear();
              vi.mocked(dialFederationSshEndpoint).mockClear();
              fallbackDial.mockClear();
              const failure = statusCode === undefined
                ? new Error("Unexpected federation auth response (untrusted PWF3 peer)")
                : Object.assign(new Error("Unexpected federation auth response (PWF3 upgrade refused)"), { statusCode });
              fallbackDial.mockRejectedValueOnce(failure);
              await client.startAfterLeaseAcquired("client", configure(false, "auto", [edge, ssh], edge));
              expect(fallbackDial.mock.calls[0][0].endpoint).toBe(edge);
              if (statusCode === undefined) {
                expect(mocks.invalidateAccessToken).not.toHaveBeenCalled();
                expect(dialFederationSshEndpoint).not.toHaveBeenCalled();
                expect(client.pwf3Session).toBeUndefined();
                expect(client.lastConnectionError).toContain("untrusted PWF3 peer");
              } else {
                expect(mocks.invalidateAccessToken).toHaveBeenCalledExactlyOnceWith(edge);
                expect(dialFederationSshEndpoint).toHaveBeenCalledOnce();
                expect(fallbackDial.mock.calls[1][0].headers).toBeUndefined();
                expect(client.pwf3Session?.peer).toBe("gateway_one");
              }
              expect(viewer.getMeta("federation_gateway_pwf3_migration")).toBe(saved);
            }
          } else {
            fallbackDial.mockRejectedValueOnce(Object.assign(new Error("refused"), { statusCode: 403 }));
            await expect(client.connectClient(fallback)).rejects.toBeInstanceOf(CloudflareAccessRefusedError);
          }
          expect(connectFederationClient).not.toHaveBeenCalled();
        }
        return;
      } finally {
        timers.mockRestore();
        vi.mocked(dial).mockReset();
        vi.mocked(connectFederationClient).mockReset();
        primary.close();
      }
    }
    if (first === "new shell permission") {
      expect(client.pwf3Session!.scopes & 64n).toBe(0n);
      await client.stop();
      await gateway.stop();
      settings.allowRemoteShells = true;
      gateway = runtime("gateway_one", store);
      client = runtime("client_one", new FederationStore(viewer));
      await gateway.startAfterLeaseAcquired("gateway", configure(true));
      await client.startAfterLeaseAcquired("client", configure(false));
      expect(client.pwf3Session!.scopes & 64n).toBe(64n);
      const pty = client.remotePty({ scope: "remote", instanceId: "gateway_one" });
      const { sessionId } = await pty.open({ backend: "codex", threadId: "thread_one", cols: 80, rows: 25 });
      await pty.close({ sessionId });
      return;
    }
    expect.soft(checkout()).toEqual(negotiated);
    const navigation = client.application.navigation("gateway_one")!;
    await vi.waitFor(() => expect(navigation.directory?.peers.has("gateway_one")).toBe(true));
    const request = { collection_id: Pwf3CollectionId.PEER_DIRECTORY, scope_params: null, page_limit: 25 };
    if (first === "disconnect during a read") {
      const pending = navigation.read(request, 2000, new AbortController().signal);
      client.pwf3Session!.close();
      const afterDisconnect = new Promise(resolve => setImmediate(() => resolve("still pending")));
      await expect(Promise.race([pending, afterDisconnect]))
        .resolves.toMatchObject({ ok: false, error: { code: WireErrorCode.ERR_PEER_DISCONNECTED, retryable: true } });
      await expect(navigation.read(request, 2000, new AbortController().signal))
        .resolves.toMatchObject({ ok: false, error: { code: WireErrorCode.ERR_PEER_DISCONNECTED, retryable: true } });
      return;
    }
    const page = await navigation.read(request, 2000, new AbortController().signal);
    expect(page.ok).toBe(true);
    const owner = gateway.application.navigation("client_one")!;
    gateway.application.origins.created(owner.authority("client_one"), "codex", "created");
    const recovered = new ThreadOrigins(join(mocks.profile, "state/pwf3/thread-origins"));
    expect(recovered.get("codex", "created")).toBe(owner.authority("client_one").creationOrigin);
    expect(recovered.get("codex", "thread_one")).toBeUndefined();
    // "gateway first" switched allowFilePush off and on above without a
    // settings event, and that permission is part of the gateway's row. Publish
    // it before counting: a refresh still pending from startup would otherwise
    // deliver it as its own, correct, change next to the rename.
    gateway.broadcastPeerDirectory();
    await vi.waitFor(() => expect(navigation.directory?.peers.get("gateway_one")?.desktop?.receiverPermissions?.filePush)
      .toBe(settings.allowFilePush));
    const beforeRename = navigation.directory!.seq;
    const subscription = {
      current: { state: 0, rangeRev: new Uint8Array(32), resumeSeq: beforeRename },
      apply: async (state: number) => ({ state: state + 1, rangeRev: new Uint8Array(32) }),
      reset: vi.fn(),
    };
    expect(() => navigation.events.open(123, request, subscription)).toThrow();
    gateway.instanceLabel = "Transient";
    gateway.broadcastPeerDirectory();
    gateway.instanceLabel = "Renamed";
    gateway.broadcastPeerDirectory();
    await vi.waitFor(() => expect(navigation.directory?.peers.get("gateway_one")?.displayName).toBe("Renamed"));
    expect(navigation.directory?.seq).toBe(beforeRename + 1n);
    expect(subscription.current.state).toBe(0);
    expect.soft(navigation.directory?.peers.has("client_one")).toBe(false);
    expect.soft(navigation.directory?.peers.get("gateway_one")?.statusFlags).toBe(1);
    const data = Buffer.alloc(512 * 1024, 17);
    const sha256 = createHash("sha256").update(data).digest("hex");
    await expect(client.client.sendEnvelopeWithBackpressure!({
      id: "test_blob", sourceInstanceId: "client_one", targetInstanceId: "gateway_one",
      protocolVersion: 1, createdAt: Date.now(), transferId: "blob_one", kind: "blob_chunk",
      chunkIndex: 0, chunkCount: 1, totalSize: data.length, sha256, name: "proof.bin", inputType: "localFile", data,
    })).rejects.toThrow("Native operation required");
    expect(() => readFileSync(join(mocks.profile, "state/federation-turn-inputs/client_one", sha256, "proof.bin")))
      .toThrow(expect.objectContaining({ code: "ENOENT" }));
    const thread = { backend: "codex" as const, threadId: "thread_one" };
    const terminal = client.remotePty({ scope: "remote", instanceId: "gateway_one" });
    const events = vi.fn();
    const legacyPty = vi.spyOn(client, "publishRemotePtyStreamEvent");
    const unsubscribe = client.onRemotePtyEvent(events);
    const { sessionId, snapshot } = await terminal.open({ ...thread, cols: 80, rows: 25 });
    const dataBase64 = Buffer.from("hello 雪").toString("base64");
    await terminal.input({ sessionId, dataBase64 });
    await vi.waitFor(() => expect(events).toHaveBeenCalledWith(expect.objectContaining({
      kind: "output", params: expect.objectContaining({ sessionId, dataBase64 }),
    })));
    expect(mocks.shellInput).toHaveBeenCalledWith("hello 雪");
    expect(snapshot!.seq).toBeGreaterThan(0);
    expect.soft(events).toHaveBeenCalledWith(expect.objectContaining({
      kind: "output", params: expect.objectContaining({ sessionId, seq: snapshot!.seq + 1 }),
    }));
    if (first === "gateway first") {
      const original = client.pwf3Session!;
      original.close();
      await vi.waitFor(() => expect(gateway.router.getConnection("client_one")).toBeUndefined());
      client.retryHandoffNow("gateway_one");
      await vi.waitFor(() => expect(client.pwf3Session?.peer).toBe("gateway_one"));
      expect(client.pwf3Session).not.toBe(original);
      expect(checkout()).toEqual(negotiated);
      const after = Buffer.from("after reconnect").toString("base64");
      await terminal.input({ sessionId, dataBase64: after });
      await vi.waitFor(() => expect(events).toHaveBeenCalledWith(expect.objectContaining({
        kind: "output", params: expect.objectContaining({ sessionId, dataBase64: after, seq: snapshot!.seq + 2 }),
      })));
      // The pane also gets the screen the new stream continues from.
      expect(events).toHaveBeenCalledWith(expect.objectContaining({
        kind: "output", reattached: true, params: expect.objectContaining({ sessionId, snapshot: expect.anything() }),
      }));
    }
    await terminal.close({ sessionId });
    // Close schedules a reap. The owner can still receive data during grace.
    const beforeLate = client.pwf3Session;
    mocks.emit("still running");
    await expect(client.application.navigation("gateway_one")!.read(request, 1500, new AbortController().signal))
      .resolves.toMatchObject({ ok: true });
    expect(client.pwf3Session).toBe(beforeLate);
    if (first === "gateway first") {
      // A shell that prints far more than one stream window and exits at once.
      const last = await terminal.open({ ...thread, cols: 80, rows: 25 });
      let printed = 0;
      const exited = new Promise<number>(resolve => {
        client.onRemotePtyEvent(event => {
          if (event.params.sessionId !== last.sessionId) return;
          if (event.kind === "output") printed += Buffer.from(event.params.dataBase64, "base64").length;
          else if (event.kind === "exit") resolve(printed);
        });
      });
      for (let block = 0; block < 3; block++) mocks.emit(String(block).repeat(100 * 1024));
      mocks.exit();
      await expect(exited).resolves.toBe(300 * 1024);
      expect(legacyPty.mock.calls.map(([envelope]) => envelope.method)).not.toContain("pty.output");
    }
    unsubscribe();
    const server = createServer(socket => socket.pipe(socket));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const services = gateway.threadServices();
      const service = await services.advertise(thread, { name: "echo", protocol: "tcp", port });
      const { leaseId } = await services.lease("client_one", thread, service.serviceId);
      const output = vi.fn();
      const tcp = await client.application.connectTcp("gateway_one", leaseId, port, output);
      await tcp.write(Buffer.from("echo"));
      await vi.waitFor(() => expect(output).toHaveBeenCalledWith(Buffer.from("echo")));
      await tcp.close();
    } finally {
      server.close();
    }
    const active = client.pwf3Session!;
    await client.stop();
    expect(active.signal.aborted).toBe(true);
    await gateway.stop();
    gateway = runtime("gateway_one", store);
    await gateway.startAfterLeaseAcquired("gateway", configure(true));
    client = runtime("client_one", new FederationStore(viewer));
    await client.startAfterLeaseAcquired("client", configure(false));
    // The first connection after recreating both runtimes must be PWF3 and
    // preserve the negotiated capabilities without another legacy handshake.
    expect(client.pwf3Session?.peer).toBe("gateway_one");
    await vi.waitFor(() => expect(checkout()).toEqual(negotiated));
    await client.stop();
    client = runtime("client_one", new FederationStore(viewer));
    await client.startAfterLeaseAcquired("client", configure(false, "force_legacy"));
    expect(client.client.capabilities).not.toContain("pwf3_ready_v1");
    expect(client.pwf3Session).toBeUndefined();
    expect(store.getPeer("client_one")?.pinnedPublicKeyPem).toBe(viewerKeys.publicKeyPem);
    await client.stop();
    client = runtime("client_one", new FederationStore(viewer));
    await client.startAfterLeaseAcquired("client", configure(false));
    expect(client.pwf3Session?.peer).toBe("gateway_one");
    await client.stop();
    viewer.setMeta("federation_gateway_public_key_pem", generateFederationIdentityKeyPair().publicKeyPem);
    client = runtime("client_one", new FederationStore(viewer));
    await client.startAfterLeaseAcquired("client", configure(false));
    expect(client.lastConnectionError).toContain("invalid saved PWF3 migration");
    expect(client.gatewayProtocol()).toEqual({ state: "native_unavailable", refusal: "migration_pinned" });
    expect(client.client).toBeUndefined();
    expect(client.pwf3Session).toBeUndefined();
  } finally {
    vi.mocked(dial).mockReset();
    vi.mocked(connectFederationClient).mockReset();
    await client.stop();
    await gateway.stop();
    db.close();
    viewer.close();
  }
});
