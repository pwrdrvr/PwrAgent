import http from "node:http";
import { expect, it, vi } from "vitest";
import { createFederationEnrollmentInvite } from "../federation/federation-enrollment";
import { generateFederationIdentityKeyPair } from "../federation/federation-identity";
import { generateFederationNoiseStaticKeyPair, generateNoiseStaticKeyPair } from "../federation/federation-noise";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { resolveFederationRuntimeConfig, type FederationRuntimeConfig } from "../federation/federation-runtime-config";
import { connectFederationClient } from "../federation/federation-transport";
import { FederationStore } from "../storage/federation-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  db: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("../log", () => ({
  getMainLogger: () => ({ warn: mocks.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("../settings/desktop-settings-singleton", () => ({ getDesktopSettingsService: mocks.settings }));
vi.mock("../state/app-state", () => ({ isAppStateInitialized: () => false, getAppStateDb: mocks.db }));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({ onEvent: () => () => {}, listThreads: async () => [] }),
}));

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

it.each(["unset", "legacy", "force_legacy", "experimental_v3", "key failure", "route failure"] as const)(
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
    const failure = scenario === "key failure" || scenario === "route failure";
    const mode = failure ? "dual" : "gateway";
    const settings = {
      mode, listenHost: "127.0.0.1", listenPort: 0, gatewayEndpoints: ["wss://gateway.example"],
      protocolMode: failure ? "experimental_v3" : scenario === "unset" ? undefined : scenario,
    } satisfies Parameters<typeof resolveFederationRuntimeConfig>[0];
    const storage = vi.fn(() => ({ available: true, encrypted: true, backend: "safeStorage" }));
    mocks.settings.mockReturnValue({
      readFederationConfig: () => settings,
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
      if (scenario === "experimental_v3") {
        expect(runtime.productionCarrier).toBeDefined();
        expect(runtime.productionCarrier!.pins()).toContainEqual(expect.objectContaining({
          id: "offline_one", scopes: 1n,
        }));
        store.revokePeer("offline_one", 2);
        expect(runtime.productionCarrier!.pins().some(pin => pin.id === "offline_one" && pin.scopes !== 0n)).toBe(false);
        // Preparation is opt-in, but no partial carrier may advertise itself.
      } else if (failure) {
        expect(clientStart).toHaveBeenCalledOnce();
        expect(mocks.warn.mock.calls.some(([message]) => /PWF3/.test(message))).toBe(true);
        expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain("private-error-marker");
      } else {
        expect(loadOrCreate).not.toHaveBeenCalled();
        expect(storage).not.toHaveBeenCalled();
      }
      if (scenario !== "experimental_v3") expect(runtime.productionCarrier).toBeUndefined();
      for (const path of ["ws", "pair/info", "pair/cpace", "pair/sas"]) {
        expect(await status(runtime.listenUrl, "/v3/fed/" + path)).toBe(404);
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
    } finally {
      await runtime.stop();
      db.close();
    }
  },
);
