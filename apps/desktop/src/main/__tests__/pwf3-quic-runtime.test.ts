import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateFederationIdentityKeyPair } from "../federation/federation-identity";
import { generateFederationNoiseStaticKeyPair } from "../federation/federation-noise";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { resolveFederationRuntimeConfig, type FederationRuntimeConfig } from "../federation/federation-runtime-config";
import { Pwf3QuicUpgrader } from "../federation/pwf3-quic-upgrade";
import { createFileKeyEncryption } from "../headless/file-key-encryption";
import { DbBackedSafeStorageSecretStore } from "../state/secret-store-sqlite";
import { FederationStore } from "../storage/federation-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// Two real runtimes, a real gateway socket and a real link process per side.
// Set PWR_LINK_BIN to run the same checks over native QUIC.

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  db: vi.fn(),
  submit: vi.fn(),
  profile: "",
}));
vi.mock("../profile", async importOriginal => ({
  ...await importOriginal<typeof import("../profile")>(),
  resolveActiveProfilePath: (name: string) => join(mocks.profile, name),
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("../settings/desktop-settings-singleton", () => ({ getDesktopSettingsService: mocks.settings }));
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
    readThread: async () => ({ replay: { entries: [], messages: [], pagination: { supportsPagination: true } } }),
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
  lastConnectionError?: string;
  pwf3Session?: Session;
  rpcFor(target: object): { request(input: object): Promise<unknown> };
  router: { getConnection(peer: string): unknown; registerHandler(method: string, handler: () => Promise<unknown>): void };
  revokePeer: DesktopFederationRuntime["revokePeer"];
  readFederationTelemetry: DesktopFederationRuntime["readFederationTelemetry"];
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
function linkCommand(name: string) {
  const pids = join(mocks.profile, name + ".pids");
  const command = join(mocks.profile, name);
  const binary = process.env.PWR_LINK_BIN;
  const fixture = resolve(import.meta.dirname, "../../../../../packages/federation/src/pwf3-quic/__tests__/fixture-link.mjs");
  const run = binary ? `"${binary}"` : `"${process.execPath}" "${fixture}"`;
  writeFileSync(command, `#!/bin/sh\necho $$ >> "${pids}"\nexec ${run}\n`);
  chmodSync(command, 0o755);
  const started = () => existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").map(Number) : [];
  const alive = () => started().filter(pid => {
    try { return process.kill(pid, 0); } catch { return false; }
  });
  return { command, started, alive };
}

async function pair(quic: { gateway?: string; client?: string }) {
  const db = openInMemoryStateDb();
  const viewer = openInMemoryStateDb();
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
    localInstanceId: id, store: () => storage, quicUpgrade: new Pwf3QuicUpgrader({ firstMs: 50, retryMs: 200 }),
  }) as unknown as Runtime;
  const gateway = runtime("gateway_one", store);
  const client = runtime("client_one", new FederationStore(viewer));
  const configure = (host: boolean) => {
    const config = { allowPortForwarding: true, allowFilePush: true, allowRemoteShells: true, protocolMode: "auto" as const,
      listenHost: "127.0.0.1", listenPort: 0, mode: host ? "gateway" as const : "client" as const,
      gatewayEndpoints: host ? [] : [gateway.listenUrl], quicLinkPath: host ? quic.gateway : quic.client };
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
  await client.startAfterLeaseAcquired("client", configure(false));
  await vi.waitFor(() => expect(client.pwf3Session?.peer, client.lastConnectionError).toBe("gateway_one"), waiting);
  const role = () => client.rpcFor(target).request({ method: "federation.peerRole.v1", params: {}, timeoutMs: 5000 });
  const onCarrier = (carrier: string) => vi.waitFor(() => {
    expect(client.pwf3Session?.carrier).toBe(carrier);
    expect(client.pwf3Session?.signal.aborted).toBe(false);
    expect(gateway.liveSessions.active.get("client_one")?.carrier).toBe(carrier);
    expect(client.router.getConnection("gateway_one")).toBeTruthy();
  }, waiting);
  return { gateway, client, store, role, onCarrier };
}

const turn = (client: Runtime) => client.remoteBackend(target)
  .startTurn({ ...thread, input: [{ type: "text", text: "Review" }] });
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

// The wrapper needs a POSIX shell. Windows packaging is not part of this slice.
describe.skipIf(process.platform === "win32")("QUIC between two desktop runtimes", () => {
  it("moves an idle connection, serves calls on it and leaves no process after stop", async () => {
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    const { gateway, client, role, onCarrier } = await pair({ gateway: a.command, client: b.command });
    const first = client.pwf3Session!;
    expect(first.carrier).toBe("websocket");
    await onCarrier("quic");
    expect(first.signal.aborted).toBe(true);
    await expect(role()).resolves.toEqual({ role: "full" });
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

  it("waits for a mutation whose envelope is acknowledged but whose reply is still due", async () => {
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

  it("waits for a reply to a request inside an acknowledged envelope", async () => {
    const [a, b] = [linkCommand("gateway-link"), linkCommand("client-link")];
    let finish!: () => void;
    const gate = new Promise<void>(done => { finish = done; });
    const { gateway, client, role, onCarrier } = await pair({ gateway: a.command, client: b.command });
    const first = client.pwf3Session!;
    const handler = vi.fn(async () => { await gate; return { role: "full" }; });
    gateway.router.registerHandler("federation.peerRole.v1", handler);
    const pending = role()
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
    const { client, role, onCarrier } = await pair({ gateway: a.command, client: b.command });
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
    await expect(role()).resolves.toEqual({ role: "full" });
    await onCarrier("quic");
    await expect(role()).resolves.toEqual({ role: "full" });
    expect(mocks.submit).toHaveBeenCalledTimes(1);
  }, testMs);

  it.each(["gateway", "client"] as const)("stays on WebSocket when only the %s opted in", async side => {
    const link = linkCommand("link");
    const { client, role } = await pair({ [side]: link.command });
    const first = client.pwf3Session!;
    await pause(500);
    expect(client.pwf3Session).toBe(first);
    expect(first.carrier).toBe("websocket");
    expect(link.started()).toEqual([]);
    await expect(role()).resolves.toEqual({ role: "full" });
  }, testMs);

  it("keeps working on WebSocket when the link cannot start", async () => {
    const a = linkCommand("gateway-link");
    const { client, role } = await pair({ gateway: a.command, client: join(mocks.profile, "missing") });
    const first = client.pwf3Session!;
    // Several retries at the shortened test delay.
    await pause(1200);
    expect(client.pwf3Session).toBe(first);
    await expect(role()).resolves.toEqual({ role: "full" });
    await vi.waitFor(() => expect(a.alive()).toEqual([]), waiting);
  }, testMs);
});
