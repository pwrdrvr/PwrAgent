import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { ConnectError } from "@pwragent/federation/pwr-connect/errors";
import { DeviceKey } from "@pwragent/federation/pwr-connect/key";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateFederationIdentityKeyPair } from "../federation/federation-identity";
import { generateFederationNoiseStaticKeyPair } from "../federation/federation-noise";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { CloudflareSignInRequiredError } from "../federation/cloudflare-access-oauth";
import { resolveFederationRuntimeConfig, type FederationRuntimeConfig } from "../federation/federation-runtime-config";
import { Pwf3QuicUpgrader } from "../federation/pwf3-quic-upgrade";
import { PWRDRVR_CONNECT_ENDPOINT, PwrDrvrConnect } from "../federation/pwrdrvr-connect";
import { createFileKeyEncryption } from "../headless/file-key-encryption";
import { DbBackedSafeStorageSecretStore } from "../state/secret-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { FederationStore } from "../storage/federation-store";
import { fakePwrDrvrConnect } from "./fake-pwrdrvr-connect";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// Two real runtimes, a real gateway socket and a real link process per side.
// Set PWR_LINK_BIN to run the same checks over native QUIC.

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  db: vi.fn(),
  submit: vi.fn(),
  read: vi.fn(),
  profile: "",
}));
vi.mock("../profile", async importOriginal => ({
  ...await importOriginal<typeof import("../profile")>(),
  resolveActiveProfilePath: (name: string) => join(mocks.profile, name),
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("../settings/desktop-settings-singleton", () => ({ getDesktopSettingsService: mocks.settings }));
vi.mock("../federation/cloudflare-access-sign-in", () => ({
  getCloudflareAccessSignIn: () => ({
    accessToken: async () => { throw new CloudflareSignInRequiredError(); },
  }),
}));
vi.mock("../state/app-state", () => ({ isAppStateInitialized: () => false, getAppStateDb: mocks.db }));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({
    onEvent: () => () => {},
    submitTurn: mocks.submit,
    getTurnError: () => undefined,
    assertProjectAcceptsThreadMessage: () => {},
    getLocalFilePrivateStorageRoots: () => [],
    listThreads: async () => [{ id: "thread_one", linkedDirectories: [], projectKey: "/tmp" }],
    isThreadActiveForService: async () => true,
    readThread: mocks.read,
  }),
}));
vi.mock("../terminal/integrated-terminal-service", () => ({
  spawnTerminalPty: async () => {
    let echo: (text: string) => void = () => {};
    const exits = new Set<(event: { exitCode: number }) => void>();
    return { startupNotice: "Ready", cwd: "/tmp", shell: { file: "/bin/sh", args: [] }, pty: {
      pid: 0, pause() {}, resume() {}, resize() {}, kill() { for (const listener of exits) listener({ exitCode: 0 }); },
      write(text: string) { echo(text); },
      onData(listener: typeof echo) { echo = listener; return { dispose() {} }; },
      onExit(listener: (event: { exitCode: number }) => void) { exits.add(listener); return { dispose() { exits.delete(listener); } }; },
    } };
  },
}));

type Runtime = {
  startAfterLeaseAcquired(mode: string, config: FederationRuntimeConfig): Promise<void>;
  listenUrl: string;
  gatewayUrl?: string;
  lastConnectionError?: string;
  handleClientConnectionFailure(error: unknown): void;
  pwf3Session?: Session;
  pwrdrvrConnect: PwrDrvrConnect;
  rpcFor(target: object): { request(input: object): Promise<unknown> };
  router: { getConnection(peer: string): unknown; registerHandler(method: string, handler: () => Promise<unknown>): void };
  revokePeer: DesktopFederationRuntime["revokePeer"];
  readFederationTelemetry: DesktopFederationRuntime["readFederationTelemetry"];
  health: DesktopFederationRuntime["health"];
  onPeerStatusChanged: DesktopFederationRuntime["onPeerStatusChanged"];
  application?: { client(peer: string): unknown };
  liveSessions: { active: ReadonlyMap<string, { carrier: string }> };
  remoteBackend: DesktopFederationRuntime["remoteBackend"];
  remotePty: DesktopFederationRuntime["remotePty"];
  onRemotePtyEvent: DesktopFederationRuntime["onRemotePtyEvent"];
  stop(): Promise<void>;
};

const target = { scope: "remote" as const, instanceId: "gateway_one" };
// Native ICE may need a second attempt, and each one can take 15 seconds.
const waiting = { timeout: process.env.PWR_LINK_BIN ? 50000 : 15000, interval: 20 };
const thread = { backend: "codex" as const, threadId: "thread_one" };
const testMs = waiting.timeout * 3;
let cleanup: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  mocks.profile = mkdtempSync(join(tmpdir(), "pwf3-quic-"));
  let turns = 0;
  mocks.submit.mockReset().mockImplementation(async (entry: object) => ({
    status: "started", entry: { ...entry, id: "entry" }, turnId: "turn-" + ++turns,
  }));
});
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
  rmSync(mocks.profile, { force: true, recursive: true });
});

/** An executable that records its process id and then becomes the link. */
function linkCommand(name: string, extraArgs: readonly string[] = []) {
  const pids = join(mocks.profile, name + ".pids");
  const startFile = join(mocks.profile, name + ".start.json");
  const command = join(mocks.profile, name);
  const binary = process.env.PWR_LINK_BIN;
  const fixture = resolve(import.meta.dirname, "../../../../../packages/federation/src/pwf3-quic/__tests__/fixture-link.mjs");
  const extra = binary ? "" : ` ${[`--record-start=${startFile}`, ...extraArgs].map(arg => `"${arg}"`).join(" ")}`;
  const run = binary ? `"${binary}"` : `"${process.execPath}" "${fixture}"${extra}`;
  writeFileSync(command, `#!/bin/sh\necho $$ >> "${pids}"\nexec ${run}\n`);
  chmodSync(command, 0o755);
  const started = () => existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").map(Number) : [];
  const alive = () => started().filter(pid => {
    try { return process.kill(pid, 0); } catch { return false; }
  });
  const startMessage = () => existsSync(startFile)
    ? JSON.parse(readFileSync(startFile, "utf8")) as Record<string, unknown>
    : undefined;
  return { command, started, alive, startMessage };
}

type Service = Awaited<ReturnType<typeof fakePwrDrvrConnect>>;

/** A computer that already signed in to PwrDrvr Connect. */
function signedIn(service: Service) {
  const key = DeviceKey.generate();
  const account = new PwrDrvrConnect({
    load: async () => ({ origin: service.origin, privateKeyPem: key.toPem(), login: {
      origin: service.origin, deviceId: key.id, workspace: service.workspace, refreshToken: "refresh-" + key.id,
    } }),
    save: async () => {}, openExternal: async () => {}, origin: () => service.origin,
  });
  // Both peers are local, even when the installed native link runs this test.
  vi.spyOn(account, "iceServers", "get").mockReturnValue([]);
  return account;
}

async function pair(
  quic: { gateway?: string; client?: string; viewerDbPath?: string },
  service?: Service,
  vpnPreference?: { gateway?: "avoid" | "prefer"; client?: "avoid" | "prefer" },
  beforeClientStart?: (gateway: Runtime) => void | (() => void),
) {
  const db = openInMemoryStateDb();
  const viewer = quic.viewerDbPath ? StateDb.open(quic.viewerDbPath) : openInMemoryStateDb();
  const gatewayKeys = generateFederationIdentityKeyPair();
  const viewerKeys = generateFederationIdentityKeyPair();
  const noise = generateFederationNoiseStaticKeyPair();
  const viewerNoise = generateFederationNoiseStaticKeyPair();
  const secrets = new DbBackedSafeStorageSecretStore(createFileKeyEncryption(join(mocks.profile, "keys")), viewer);
  await secrets.setSecret("federationInstancePrivateKey", viewerKeys.privateKeyPem);
  const store = new FederationStore(db);
  store.upsertPeer({ peer: {
    id: "client_one", label: "Viewer", role: "client", status: "disconnected",
    pinnedPublicKeyPem: viewerKeys.publicKeyPem, protocolVersion: 1, capabilities: ["remote_window"],
  }, updatedAt: Date.now() });
  viewer.setMeta("federation_gateway_instance_id", "gateway_one");
  viewer.setMeta("federation_gateway_public_key_pem", gatewayKeys.publicKeyPem);
  viewer.setMeta("federation_gateway_noise_public_key", noise.publicKeyBase64);
  const runtime = (id: string, storage: FederationStore) => Object.assign(new DesktopFederationRuntime(), {
    localInstanceId: id, store: () => storage, ...(service ? { pwrdrvrConnect: signedIn(service) } : {}),
    quicUpgrade: new Pwf3QuicUpgrader({ firstMs: 50, retryMs: 200 }),
  }) as unknown as Runtime;
  const gateway = runtime("gateway_one", store);
  const client = runtime("client_one", new FederationStore(viewer));
  const configure = (host: boolean, change: {
    gatewayEndpoints?: string[];
    cloudflareEndpoint?: string;
    cloudflareAccessOAuthEnabled?: boolean;
    directConnections?: boolean;
    pwrdrvrConnectRoute?: "first";
    vpnPreference?: "avoid" | "prefer";
  } = {}) => {
    const config = { allowPortForwarding: true, allowFilePush: true, allowRemoteShells: true, protocolMode: "auto" as const,
      listenHost: "127.0.0.1", listenPort: 0, mode: host ? "gateway" as const : "client" as const,
      gatewayEndpoints: host ? [] : [gateway.listenUrl], quicLinkPath: host ? quic.gateway : quic.client,
      vpnPreference: host ? vpnPreference?.gateway : vpnPreference?.client,
      directConnections: service !== undefined, ...change };
    mocks.db.mockReturnValue(host ? db : viewer);
    mocks.settings.mockReturnValue({
      readFederationConfig: () => config,
      readSecretStorageState: () => host ? { available: true, encrypted: true, backend: "safeStorage" } : secrets.describe(),
      getOrCreateFederationNoiseStaticKeyPair: async () => host ? noise : viewerNoise,
      getOrCreateFederationIdentityKeyPair: async () => host ? gatewayKeys : viewerKeys,
      resolveFederationCloudflareCredentials: async () => ({}),
    });
    return resolveFederationRuntimeConfig(config);
  };
  cleanup.push(() => { db.close(); viewer.close(); }, () => gateway.stop(), () => client.stop());
  await gateway.startAfterLeaseAcquired("gateway", configure(true));
  const stopObserving = beforeClientStart?.(gateway);
  if (stopObserving) cleanup.push(stopObserving);
  await client.startAfterLeaseAcquired("client", configure(false));
  await vi.waitFor(() => expect(client.pwf3Session?.peer, client.lastConnectionError).toBe("gateway_one"), waiting);
  mocks.read.mockResolvedValue({ backend: "codex", threadId: thread.threadId, fetchedAt: 1,
    replay: { entries: [], messages: [], pagination: { supportsPagination: true } } });
  const read = () => client.remoteBackend(target).readThread(thread);
  const onCarrier = (carrier: string) => vi.waitFor(() => {
    expect(client.pwf3Session?.carrier).toBe(carrier);
    expect(client.pwf3Session?.signal.aborted).toBe(false);
    expect(gateway.liveSessions.active.get("client_one")?.carrier).toBe(carrier);
    expect(client.router.getConnection("gateway_one")).toBeTruthy();
  }, waiting);
  /** Starts the client again with other settings. */
  const restart = async (change: Parameters<typeof configure>[1]) => {
    await client.stop();
    await client.startAfterLeaseAcquired("client", configure(false, change));
  };
  return { gateway, client, store, read, onCarrier, restart };
}

const turn = (client: Runtime) => client.remoteBackend(target)
  .startTurn({ ...thread, input: [{ type: "text", text: "Review" }] });
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

// The wrapper needs a POSIX shell. Windows packaging is not part of this slice.
describe.skipIf(process.platform === "win32")("QUIC between two desktop runtimes", () => {
  it("moves an idle connection, serves calls on it and leaves no process after stop", async () => {
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    const { gateway, client, read, onCarrier } = await pair({ gateway: a.command, client: b.command });
    const first = client.pwf3Session!;
    expect(first.carrier).toBe("websocket");
    await onCarrier("quic");
    // The addresses of the first socket no longer describe this connection.
    for (const [runtime, direction] of [[gateway, "incoming"], [client, "outgoing"]] as const) {
      const [connection] = (await runtime.health()).activeConnections!;
      expect(connection).toMatchObject({ direction, carrier: "quic", path: { kind: expect.stringMatching(/^direct-/), rttMs: expect.any(Number) } });
      expect(connection.remoteAddress).toBeUndefined();
    }
    expect(first.signal.aborted).toBe(true);
    await expect(read()).resolves.toMatchObject({ threadId: thread.threadId });
    await turn(client);
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect([a.alive().length, b.alive().length]).toEqual([1, 1]);
    const report = await client.readFederationTelemetry();
    expect(report.peers).toEqual([expect.objectContaining({
      peerId: "gateway_one", protocol: "pwf3", pwf3Carrier: "quic",
      pwf3Path: { kind: expect.stringMatching(/^direct-/), rttMs: expect.any(Number), changes: expect.any(Number) },
    })]);
    await client.stop();
    await gateway.stop();
    await vi.waitFor(() => expect([...a.alive(), ...b.alive()]).toEqual([]), waiting);
  }, testMs);

  it("upgrades a gateway session to QUIC without publishing a disconnected transition or throwing from application.client", async () => {
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    let sawPwf3Websocket = false;
    const postWebsocketStatuses: string[] = [];
    const clientErrors: unknown[] = [];
    const { read, onCarrier } = await pair({ gateway: a.command, client: b.command }, undefined, undefined, gateway =>
      gateway.onPeerStatusChanged((instanceId, status) => {
        if (instanceId !== "client_one") return;
        const carrier = gateway.liveSessions.active.get(instanceId)?.carrier;
        if (sawPwf3Websocket) {
          postWebsocketStatuses.push(status);
        } else if (status === "connected" && carrier === "websocket") {
          sawPwf3Websocket = true;
        }
        try {
          gateway.application?.client(instanceId);
        } catch (error) {
          clientErrors.push(error);
        }
      }),
    );
    await onCarrier("quic");
    await expect(read()).resolves.toMatchObject({ threadId: thread.threadId });
    expect(sawPwf3Websocket).toBe(true);
    expect(postWebsocketStatuses).not.toContain("disconnected");
    expect(clientErrors).toEqual([]);
  }, testMs);

  it("waits for an admitted native mutation awaiting its receipt", async () => {
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    let finish!: () => void;
    const gate = new Promise<void>(done => { finish = done; });
    mocks.submit.mockImplementation(async (entry: object) => {
      await gate;
      return { status: "started", entry: { ...entry, id: "entry" }, turnId: "turn-1" };
    });
    const { client, onCarrier } = await pair({ gateway: a.command, client: b.command });
    const first = client.pwf3Session!;
    const pending = turn(client);
    pending.catch(() => {});
    await vi.waitFor(() => expect([a.started().length, b.started().length]).toEqual([1, 1]), waiting);
    await pause(500);
    expect(client.pwf3Session).toBe(first);
    finish();
    await expect(pending).resolves.toMatchObject({ turnId: "turn-1" });
    await onCarrier("quic");
    expect(mocks.submit).toHaveBeenCalledTimes(1);
  }, testMs);

  it("waits for a reply to a native history request", async () => {
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    let finish!: () => void;
    const gate = new Promise<void>(done => { finish = done; });
    const { client, read, onCarrier } = await pair({ gateway: a.command, client: b.command });
    const first = client.pwf3Session!;
    const handler = vi.fn(async () => {
      await gate;
      return { backend: "codex", threadId: thread.threadId, fetchedAt: 1,
        replay: { entries: [], messages: [], pagination: { supportsPagination: true } } };
    });
    mocks.read.mockImplementation(handler);
    const pending = read()
      .then(() => "answered", (error: Error) => error.message);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1), { timeout: 3000 });
    await vi.waitFor(() => expect([a.started().length, b.started().length]).toEqual([1, 1]), waiting);
    await pause(500);
    const stayed = client.pwf3Session === first;
    finish();
    expect(await pending).toBe("answered");
    expect(stayed).toBe(true);
    await onCarrier("quic");
    expect(handler).toHaveBeenCalledTimes(1);
  }, testMs);

  it("closes a QUIC connection when the gateway revokes the peer, and does not let it back", async () => {
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    const { gateway, client, onCarrier } = await pair({ gateway: a.command, client: b.command });
    await onCarrier("quic");
    const revoked = client.pwf3Session!;
    await gateway.revokePeer("client_one");
    await vi.waitFor(() => expect(revoked.signal.aborted).toBe(true), waiting);
    await vi.waitFor(() => expect([...a.alive(), ...b.alive()]).toEqual([]), waiting);
    await pause(1500);
    expect(gateway.liveSessions.active.size).toBe(0);
    expect(client.pwf3Session?.signal.aborted ?? true).toBe(true);
  }, testMs);

  it("does not move a connection while a mutation or a terminal is open", async () => {
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    let finish!: () => void;
    const gate = new Promise<void>(done => { finish = done; });
    mocks.submit.mockImplementation(async (entry: object) => {
      await gate;
      return { status: "started", entry: { ...entry, id: "entry" }, turnId: "turn-1" };
    });
    const { client, onCarrier } = await pair({ gateway: a.command, client: b.command });
    const first = client.pwf3Session!;
    const pty = client.remotePty(target);
    const { sessionId } = await pty.open({ ...thread, cols: 80, rows: 25 });
    const pending = turn(client);
    await vi.waitFor(() => expect([a.started().length, b.started().length]).toEqual([1, 1]), waiting);
    await pause(500);
    expect(client.pwf3Session).toBe(first);
    finish();
    await expect(pending).resolves.toMatchObject({ turnId: "turn-1" });
    await pause(300);
    expect(client.pwf3Session).toBe(first);
    const events = vi.fn();
    cleanup.push(client.onRemotePtyEvent(events));
    const dataBase64 = Buffer.from("still here").toString("base64");
    await pty.input({ sessionId, dataBase64 });
    await vi.waitFor(() => expect(events).toHaveBeenCalledWith(expect.objectContaining({
      kind: "output", params: expect.objectContaining({ dataBase64 }),
    })), waiting);
    await pty.close({ sessionId });
    await onCarrier("quic");
    expect(mocks.submit).toHaveBeenCalledTimes(1);
  }, testMs);

  it("returns to WebSocket when QUIC dies, never repeats a mutation, then moves again", async () => {
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    const { client, read, onCarrier } = await pair({ gateway: a.command, client: b.command });
    await onCarrier("quic");
    const lost = client.pwf3Session!;
    let finish!: () => void;
    const gate = new Promise<void>(done => { finish = done; });
    mocks.submit.mockImplementation(async (entry: object) => {
      await gate;
      return { status: "started", entry: { ...entry, id: "entry" }, turnId: "turn-1" };
    });
    const outcome = turn(client).then(result => result.turnId, () => "unconfirmed");
    await vi.waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1), waiting);
    for (const pid of b.alive()) process.kill(pid, "SIGKILL");
    await vi.waitFor(() => {
      expect(lost.signal.aborted).toBe(true);
      expect(client.pwf3Session?.signal.aborted).toBe(false);
    }, waiting);
    finish();
    // The owner ran it once. The caller learns the result or that it is unknown.
    expect(["turn-1", "unconfirmed"]).toContain(await outcome);
    await expect(read()).resolves.toMatchObject({ threadId: thread.threadId });
    await onCarrier("quic");
    await expect(read()).resolves.toMatchObject({ threadId: thread.threadId });
    expect(mocks.submit).toHaveBeenCalledTimes(1);
  }, testMs);

  it.each(["gateway", "client"] as const)("stays on WebSocket when only the %s opted in", async side => {
    const link = linkCommand("link");
    const { client, read } = await pair({ [side]: link.command });
    const first = client.pwf3Session!;
    await pause(500);
    expect(client.pwf3Session).toBe(first);
    expect(first.carrier).toBe("websocket");
    expect(link.started()).toEqual([]);
    await expect(read()).resolves.toMatchObject({ threadId: thread.threadId });
  }, testMs);

  it("passes vpnPreference to pwr-link on both the dialing and listening sides", async () => {
    if (process.env.PWR_LINK_BIN) return;
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    const { onCarrier } = await pair({ gateway: a.command, client: b.command }, undefined, {
      gateway: "prefer",
      client: "prefer",
    });
    await onCarrier("quic");
    expect(a.startMessage()).toMatchObject({ role: "listen", vpnPreference: "prefer" });
    expect(b.startMessage()).toMatchObject({ role: "dial", vpnPreference: "prefer" });
  }, testMs);

  it("keeps working on WebSocket when the link cannot start", async () => {
    const a = linkCommand("gateway-link");
    const { client, read } = await pair({ gateway: a.command, client: join(mocks.profile, "missing") });
    const first = client.pwf3Session!;
    // Several retries at the shortened test delay.
    await pause(1200);
    expect(client.pwf3Session).toBe(first);
    await expect(read()).resolves.toMatchObject({ threadId: thread.threadId });
    await vi.waitFor(() => expect(a.alive()).toEqual([]), waiting);
  }, testMs);
});

describe.skipIf(process.platform === "win32")("PwrDrvr Connect between two paired desktop runtimes", () => {
  // Nothing listens there, as when the gateway is behind another network's NAT.
  const unreachable = ["ws://127.0.0.1:9"];
  const service = async () => {
    const started = await fakePwrDrvrConnect();
    cleanup.push(() => started.stop());
    return started;
  };
  const connected = (client: Runtime) => vi.waitFor(() => {
    expect(client.pwf3Session?.signal.aborted, client.lastConnectionError).toBe(false);
    expect(client.router.getConnection("gateway_one")).toBeTruthy();
  }, waiting);

  it("reaches a gateway that no configured address reaches, moves to QUIC, and obeys a revocation", async () => {
    const shared = await service();
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    const { client, read, onCarrier, restart } = await pair({ gateway: a.command, client: b.command }, shared);
    await restart({ gatewayEndpoints: unreachable });
    await connected(client);
    expect(client.gatewayUrl).toBe(PWRDRVR_CONNECT_ENDPOINT);
    await expect(read()).resolves.toMatchObject({ threadId: thread.threadId });
    await onCarrier("quic");
    expect(client.gatewayUrl).toBe(PWRDRVR_CONNECT_ENDPOINT);
    await expect(read()).resolves.toMatchObject({ threadId: thread.threadId });
    // The relay socket stays, so removing a device still ends a direct connection.
    expect(shared.rooms.filter(room => room.state === "accepted" && room.sockets.size === 2)).toHaveLength(1);
    const direct = client.pwf3Session!;
    shared.end("revoked");
    await vi.waitFor(() => expect(direct.signal.aborted).toBe(true), waiting);
    await vi.waitFor(() => expect([...a.alive(), ...b.alive()].length).toBeLessThanOrEqual(2), waiting);
    await connected(client);
    await client.stop();
    await vi.waitFor(() => expect(shared.rooms.every(room => room.state === "ended")).toBe(true), waiting);
    await vi.waitFor(() => expect([...a.alive(), ...b.alive()]).toEqual([]), waiting);
  }, testMs);

  it("budgets one recurring gateway retry with expired Access", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    cleanup.push(() => { vi.unstubAllEnvs(); });
    const shared = await service();
    const { client, restart } = await pair({ viewerDbPath: join(mocks.profile, "viewer.db") }, shared);
    const cloudflareEndpoint = "wss://gateway.example.test";
    const dial = vi.spyOn(client.pwrdrvrConnect, "dial").mockRejectedValue(new ConnectError("expired"));
    await restart({
      gatewayEndpoints: [cloudflareEndpoint], cloudflareEndpoint, cloudflareAccessOAuthEnabled: true,
      pwrdrvrConnectRoute: "first",
    });
    expect(client.lastConnectionError).toContain("Cloudflare Access sign-in is required");
    expect(dial).toHaveBeenCalledOnce();
    // The initial walk seeded both audit rows. Measure the next timer-driven
    // failure, including any UPDATEs that collapse repeated diagnostics.
    const failed = vi.spyOn(client, "handleClientConnectionFailure");
    const { writes } = await measureSqliteWrites(() => vi.waitFor(() => expect(failed).toHaveBeenCalledOnce(), waiting));
    expect(dial).toHaveBeenCalledTimes(2);
    expectSqliteWriteBudget({
      scenario: "federation-gateway-retry",
      writes,
      note: "One repeated Connect failure with Access expired, including attempt and error audits.",
    });
  }, testMs);

  it("reports both failed routes and restores reads after a QUIC gateway stops answering with Access expired", async () => {
    const shared = await service();
    const { client, read, onCarrier, restart } = await pair({
      gateway: linkCommand("gateway-link").command, client: linkCommand("client-link").command,
    }, shared);
    const cloudflareEndpoint = "wss://gateway.example.test";
    await restart({
      gatewayEndpoints: [cloudflareEndpoint], cloudflareEndpoint, cloudflareAccessOAuthEnabled: true,
      pwrdrvrConnectRoute: "first",
    });
    await onCarrier("quic");
    const original = client.pwf3Session!;
    // A suspended gateway may still be listed online when the next offer expires.
    const dial = vi.spyOn(client.pwrdrvrConnect, "dial").mockRejectedValueOnce(new ConnectError("expired"));
    shared.end("expired");
    await vi.waitFor(() => expect(client.lastConnectionError).toContain("Cloudflare Access sign-in is required"), waiting);
    const outage = await client.health();
    expect(original.signal.aborted).toBe(true);
    await connected(client);
    await onCarrier("quic");
    await expect(read()).resolves.toMatchObject({ threadId: thread.threadId });
    expect(dial.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(outage.status).toBe("connecting");
    expect(outage.unavailableReason).toContain("PwrDrvr Connect: expired");
    expect(outage.cloudflareSignInRequired?.endpoint).toBe(cloudflareEndpoint);
    expect((await client.health()).unavailableReason).toBeUndefined();
  }, testMs);

  it("works through the relay alone when neither side has a link program", async () => {
    const shared = await service();
    const { gateway, client, read, restart } = await pair({}, shared);
    // A plain socket reports no path. Its own addresses say where it came from.
    const [plain] = (await gateway.health()).activeConnections!;
    expect(plain).toMatchObject({ direction: "incoming", remoteAddress: expect.stringMatching(/^127\.0\.0\.1:\d+$/) });
    expect(plain.path).toBeUndefined();
    await restart({ gatewayEndpoints: unreachable });
    await connected(client);
    await vi.waitFor(async () => {
      for (const runtime of [gateway, client]) {
        expect((await runtime.health()).activeConnections).toEqual([expect.objectContaining({ path: { kind: "connect-relay" }, carrier: "websocket" })]);
      }
    }, waiting);
    await expect(read()).resolves.toMatchObject({ threadId: thread.threadId });
    await turn(client);
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect(client.pwf3Session!.carrier).toBe("websocket");
  }, testMs);

  it("prefers a working address unless the operator puts PwrDrvr Connect first", async () => {
    const shared = await service();
    const { gateway, client, restart } = await pair({}, shared);
    await vi.waitFor(() => expect(shared.online).toBe(2), waiting);
    await restart({});
    await connected(client);
    expect(client.gatewayUrl).toBe(gateway.listenUrl);
    expect(shared.rooms).toEqual([]);
    await restart({ pwrdrvrConnectRoute: "first" });
    await connected(client);
    expect(client.gatewayUrl).toBe(PWRDRVR_CONNECT_ENDPOINT);
  }, testMs);

  it("declines a signed-in computer that Federation revoked", async () => {
    const shared = await service();
    const { gateway, client, restart } = await pair({}, shared);
    await gateway.revokePeer("client_one");
    await restart({ gatewayEndpoints: unreachable, pwrdrvrConnectRoute: "first" });
    await vi.waitFor(() => expect(shared.rooms.length).toBeGreaterThan(0), waiting);
    await vi.waitFor(() => expect(shared.rooms[0].endedReason).toBe("declined"), waiting);
    expect(shared.rooms[0].sockets.size).toBe(0);
    expect(client.pwf3Session).toBeUndefined();
    expect(gateway.liveSessions.active.size).toBe(0);
  }, testMs);

  it("never contacts the service while direct connections are off", async () => {
    const shared = await service();
    const { client, restart } = await pair({}, shared);
    await vi.waitFor(() => expect(shared.online).toBe(2), waiting);
    await restart({ directConnections: false, pwrdrvrConnectRoute: "first" });
    await connected(client);
    await vi.waitFor(() => expect(shared.online).toBe(1), waiting);
    const { length } = shared.requests;
    await pause(500);
    expect(shared.requests).toHaveLength(length);
  }, testMs);
});

it("uses a Dormer that appeared after the start only when asked, and restarts only for that", async () => {
  mocks.settings.mockReturnValue({ readFederationConfig: () => ({ directConnections: true }) });
  let dormer: unknown = { state: "outdated", path: "/opt/example/dormer" };
  const restart = vi.fn(async () => {});
  const runtime = Object.assign(new DesktopFederationRuntime(), { dormerLinks: { find: async () => dormer }, restart });
  const quicCommand = () => (runtime as unknown as { quicCommand(): Promise<string[] | undefined> }).quicCommand();
  await runtime.recheckDormer();
  await expect(quicCommand()).resolves.toBeUndefined();
  await runtime.recheckDormer();
  expect(restart).not.toHaveBeenCalled();
  dormer = { state: "ready", command: ["/opt/example/dormer", "pwr-link"], version: "0.2.0", vpnPreference: true };
  await runtime.recheckDormer();
  expect(restart).toHaveBeenCalledTimes(1);
  await expect(quicCommand()).resolves.toEqual(["/opt/example/dormer", "pwr-link"]);
  await runtime.recheckDormer();
  expect(restart).toHaveBeenCalledTimes(1);
});
