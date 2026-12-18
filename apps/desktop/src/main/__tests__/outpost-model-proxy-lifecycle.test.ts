import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FederationPeerRole } from "@pwragent/shared/contracts/federation";
import {
  parseLegacyOutpostModelProxyInput,
  type OutpostModelProxyConfig,
} from "@pwragent/shared/outpost-model-proxy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  expandOutpostProxyGrants,
  OutpostModelProxyManager,
  type OutpostModelProxyFederationGate,
  type OutpostModelProxyPeerCheck,
} from "../federation/outpost-model-proxy-manager";
import type { ProxyDeclaration } from "../federation/outpost-model-sync";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { DbBackedSafeStorageSecretStore } from "../state/secret-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { StateDb } from "../state/state-db";

const AUTHORIZED_OUTPOST_ID = "4f9b407d-2bb9-4893-9b98-28b88952a3de";
const OTHER_OUTPOST_ID = "88888888-2bb9-4893-9b98-28b88952a3de";
const REAL_UPSTREAM_KEY = "sk-refuseless-host-owned-secret-0123456789";
const MIGRATED_PLACEHOLDER = "ph_existing9876543210abcdef";

function createTestEncryption() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "safeStorage",
    encryptString: (value: string) => Buffer.from(`enc:${Buffer.from(value, "utf8").toString("base64")}`, "utf8"),
    decryptString: (ciphertext: Buffer) => {
      const text = ciphertext.toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("invalid ciphertext");
      return Buffer.from(text.slice(4), "base64").toString("utf8");
    },
  };
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function httpJsonRequest(
  url: string,
  options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
  const target = new URL(url);
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: target.hostname,
        port: Number(target.port),
        method: options.method ?? "GET",
        path: `${target.pathname}${target.search}`,
        headers: options.headers,
        agent: false,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe("durable host-owned Outpost model proxy lifecycle", () => {
  let rootDir: string;
  let upstreamServer: http.Server;
  let upstreamUrl: string;
  let upstreamSeen: Array<{ method: string; url: string; authorization?: string; body: string }>;
  const cleanup: Array<() => Promise<void> | void> = [];

  beforeEach(async () => {
    rootDir = mkdtempSync(path.join(tmpdir(), "pwragent-outpost-proxy-"));
    upstreamSeen = [];
    upstreamServer = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
        upstreamSeen.push({
          method: req.method ?? "GET",
          url: req.url ?? "",
          authorization: req.headers.authorization,
          body,
        });
        if (req.url === "/v1/stream") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("data: ready\n\n");
          return;
        }
        if (req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "refuseless-benign-1" }] }));
          return;
        }
        if (req.url === "/v1/responses") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "resp_1", output_text: "ok-from-mock-upstream" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    upstreamUrl = `http://127.0.0.1:${upstreamPort}/v1`;
  });

  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) {
      await fn();
    }
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    rmSync(rootDir, { force: true, recursive: true });
  });

  function openHostProfile(options: {
    profileDir: string;
    gate?: () => OutpostModelProxyFederationGate;
    peers: Map<string, { label: string; role: FederationPeerRole; revoked?: boolean; connected?: boolean }>;
    encryptionAvailable?: boolean;
    sync?: (byPeer: Map<string, ProxyDeclaration[]>) => void;
  }) {
    const configPath = path.join(options.profileDir, "config.toml");
    const dbPath = path.join(options.profileDir, "state", "state.db");
    const stateDb = StateDb.open(dbPath);
    const encryption = createTestEncryption();
    if (options.encryptionAvailable === false) {
      encryption.isEncryptionAvailable = () => false;
    }
    const secretStore = new DbBackedSafeStorageSecretStore(encryption, stateDb);
    const configStore = new DesktopConfigStore({
      configPath,
      appVersion: "1.6.16",
    });
    const settings = new DesktopSettingsService({
      configStore,
      configPath,
      secretStore,
    });
    const logEvents: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const manager = new OutpostModelProxyManager({
      readConfigs: () => options.sync
        ? expandOutpostProxyGrants(settings.resolveOutpostModelProxies(), settings.resolveCodexModelProviders(), [...options.peers.keys()])
        : settings.resolveOutpostModelProxies(),
      ...(options.sync ? {
        sync: options.sync,
        readPlaceholders: () => settings.prepareOutpostModelProxyPlaceholders(true, [...options.peers.keys()]),
      } : {}),
      readPlaceholder: (proxyId) => settings.readOutpostModelProxyPlaceholder(proxyId),
      resolveApiKey: (proxy) => settings.resolveOutpostModelProxyApiKey(proxy),
      readFederationGate: options.gate ?? (() => ({ allowed: true })),
      authorizePeer: (peerId): OutpostModelProxyPeerCheck => {
        const peer = options.peers.get(peerId);
        if (!peer) return { authorized: false, code: "peer_not_enrolled" };
        if (peer.revoked) {
          return { authorized: false, code: "peer_revoked", label: peer.label, role: peer.role, connected: false };
        }
        return { authorized: true, label: peer.label, role: peer.role, connected: peer.connected ?? true };
      },
      log: (event, fields) => {
        logEvents.push({ event, fields });
      },
    });
    const unsubscribeSecrets = settings.onOutpostModelProxySecretsChanged(() => {
      void manager.reconcile();
    });

    const closeHost = async () => {
      unsubscribeSecrets();
      await manager.stop();
      configStore.dispose();
      stateDb.close();
    };
    cleanup.push(closeHost);
    return { configPath, settings, manager, logEvents, closeHost, secretStore };
  }

  it("budgets real secret writes for automatic grants, enrollment, reconnect and migration", async ({ onTestFinished }) => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const peer = { label: "Docker", role: "contained" as const };
    const peers = new Map([[AUTHORIZED_OUTPOST_ID, peer]]);
    const host = openHostProfile({ profileDir: path.join(rootDir, "budget"), peers, sync: () => {} });
    const provider = { id: "existing", name: "Shared", baseUrl: upstreamUrl };
    await host.settings.setCodexModelProviderApiKey(provider.id, REAL_UPSTREAM_KEY);
    // Seed the provider before linking it so no key-change listener races the measurement.
    await host.settings.writeConfigPatchTargeted({ models: { codex: { providers: [provider] } } });
    await host.settings.writeConfigPatchTargeted({
      federation: { outpostModelProxies: [{
        id: "shared", name: "Shared", allOutposts: true, authorizedPeerId: "",
        codexProviderId: provider.id, upstreamUrl: "", listenPort: await allocateFreePort(),
      }] },
    });
    const initial = await measureSqliteWrites(() => host.manager.reconcile());
    peers.set(OTHER_OUTPOST_ID, peer);
    const expanded = await measureSqliteWrites(() => host.manager.reconcile());
    const reconnect = await measureSqliteWrites(() => host.manager.reconcile());
    expect(initial.result.proxies.map((grant) => grant.state)).toEqual(["listening"]);
    expect(expanded.result.proxies.map((grant) => grant.state)).toEqual(["listening", "listening"]);
    expect(reconnect.result.proxies).toEqual(expanded.result.proxies);
    const legacy = openHostProfile({ profileDir: path.join(rootDir, "migration"), peers });
    await legacy.settings.writeConfigPatchTargeted({ federation: { outpostModelProxies: [
      { id: "old", name: "Old", upstreamUrl, authorizedPeerId: AUTHORIZED_OUTPOST_ID },
    ] } });
    await legacy.secretStore.setSecret("outpostModelProxyPlaceholders", JSON.stringify({ old: MIGRATED_PLACEHOLDER }));
    const migrated = await measureSqliteWrites(() => legacy.settings.prepareOutpostModelProxyPlaceholders());
    for (const [scenario, note, { writes }] of [
      ["outpost-grant-initial", "Create the first all-enrolled placeholder", initial],
      ["outpost-grant-expand", "Add one enrollment to a shared provider", expanded],
      ["outpost-grant-reconnect", "Reconcile two unchanged grants", reconnect],
      ["outpost-grant-migrate", "Bind one legacy placeholder to its original peer", migrated],
    ] as const) {
      expectSqliteWriteBudget({ scenario, note, writes });
    }
  });

  it("retires all-enrolled tokens on roster removal, including the last peer", async ({ onTestFinished }) => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const peer = { label: "Docker", role: "contained" as const };
    const peers = new Map([[AUTHORIZED_OUTPOST_ID, peer], [OTHER_OUTPOST_ID, peer]]);
    let wire = new Map<string, ProxyDeclaration[]>();
    const host = openHostProfile({ profileDir: path.join(rootDir, "roster"), peers, sync: (rows) => { wire = rows; } });
    const provider = { id: "linked", name: "Linked", baseUrl: upstreamUrl };
    await host.settings.setCodexModelProviderApiKey(provider.id, REAL_UPSTREAM_KEY);
    await host.settings.writeConfigPatchTargeted({ models: { codex: { providers: [provider] } } });
    await host.settings.writeConfigPatchTargeted({ federation: { outpostModelProxies: [{
      id: "shared", name: "Shared", allOutposts: true, authorizedPeerId: "",
      codexProviderId: provider.id, upstreamUrl: "", listenPort: await allocateFreePort(),
    }, {
      id: "paused", name: "Paused", enabled: false, authorizedPeerId: AUTHORIZED_OUTPOST_ID, upstreamUrl,
    }] } });
    await host.manager.reconcile();
    const first = wire.get(AUTHORIZED_OUTPOST_ID)![0]!.placeholder;
    const second = wire.get(OTHER_OUTPOST_ID)![0]!.placeholder;
    peers.delete(AUTHORIZED_OUTPOST_ID);
    const removed = await measureSqliteWrites(() => host.manager.reconcile());
    expect(wire.get(OTHER_OUTPOST_ID)![0]!.placeholder).toBe(second);
    peers.clear();
    const last = await measureSqliteWrites(() => host.manager.reconcile());
    expectSqliteWriteBudget({ scenario: "outpost-grant-retire", note: "Retire one dynamic grant", writes: removed.writes });
    expectSqliteWriteBudget({ scenario: "outpost-grant-retire-last", note: "Retire the final dynamic grant", writes: last.writes });
    peers.set(AUTHORIZED_OUTPOST_ID, peer);
    peers.set(OTHER_OUTPOST_ID, peer);
    await host.manager.reconcile();
    expect(wire.get(AUTHORIZED_OUTPOST_ID)![0]!.placeholder === first).toBe(false);
    expect(wire.get(OTHER_OUTPOST_ID)![0]!.placeholder === second).toBe(false);
  });

  it("shares a linked provider, persists isolated grants, refreshes only managed rows and revokes one peer", async () => {
    const a = AUTHORIZED_OUTPOST_ID;
    const b = OTHER_OUTPOST_ID;
    const peers = new Map([a, b].map((id) => [id, { label: id, role: "contained" as const }]));
    let wire = new Map<string, ProxyDeclaration[]>();
    const host = openHostProfile({ profileDir: path.join(rootDir, "gateway"), peers, sync: (rows) => { wire = rows; } });
    const remote = openHostProfile({ profileDir: path.join(rootDir, "outpost"), peers });
    const listenPort = await allocateFreePort();
    const provider = { id: "existing", name: "Shared", baseUrl: upstreamUrl, discoverModels: false, models: ["manual-model"] };
    const proxy = { id: "shared", name: "Shared", authorizedPeerId: a, additionalPeerIds: [b],
      listenPort, codexProviderId: provider.id, upstreamUrl: "" };
    const local = { id: "localtest", name: "Local", baseUrl: "http://localhost:9999/v1" };
    await remote.settings.writeConfigPatchTargeted({ models: { codex: { providers: [local] } } });
    await host.settings.setCodexModelProviderApiKey(provider.id, REAL_UPSTREAM_KEY);
    await host.settings.writeConfigPatchTargeted({ models: { codex: { providers: [provider] } },
      federation: { outpostModelProxies: [proxy] } });
    const status = await host.manager.reconcile();
    expect(status.proxies.map((p) => [p.id, p.authorizedPeerId, p.boundPort])).toEqual([
      ["shared", a, listenPort], ["shared", b, listenPort],
    ]);
    const [first] = wire.get(a)!;
    const [second] = wire.get(b)!;
    expect(first!.placeholder).not.toBe(second!.placeholder);
    expect(JSON.stringify([...wire])).not.toContain(REAL_UPSTREAM_KEY);
    expect(JSON.stringify([...wire])).not.toContain(upstreamUrl);
    const url = (row: ProxyDeclaration) => `http://127.0.0.1:${listenPort}/${row.placeholder}/v1/models`;
    for (const row of [first!, second!]) expect((await httpJsonRequest(url(row))).status).toBe(200);
    expect(upstreamSeen.at(-1)?.authorization).toBe(`Bearer ${REAL_UPSTREAM_KEY}`);
    expect(readFileSync(host.configPath, "utf8")).not.toContain("upstream_url");
    expect(readFileSync(host.configPath, "utf8")).not.toContain(first!.placeholder);
    let reloads = 0;
    remote.settings.onCodexModelProviderKeysChanged(() => { reloads++; });
    for (const _attempt of [1, 2]) expect(await remote.settings.syncOutpostProviders("gateway", wire.get(b))).toBe("synced");
    expect(reloads).toBe(1);
    expect(remote.settings.resolveCodexModelProviders()).toMatchObject([local, {
      id: "shared", discoverModels: false, models: ["manual-model"], baseUrl: `http://pwragent-outpost-egress:${listenPort}/${second!.placeholder}/v1`,
    }]);
    expect(readFileSync(remote.configPath, "utf8")).not.toContain(REAL_UPSTREAM_KEY);
    const stream = (row: ProxyDeclaration) => new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = http.get(url(row).replace("/models", "/stream"), (res) => {
        res.once("data", () => resolve(res));
        res.on("error", reject);
      });
      request.on("error", reject);
    });
    const [streamA, streamB] = await Promise.all([stream(first!), stream(second!)]);
    const closed = new Promise<void>((resolve) => streamA.once("close", resolve));
    await host.settings.writeConfigPatchTargeted({ federation: { outpostModelProxies: [
      { ...proxy, authorizedPeerId: b, additionalPeerIds: [] },
    ] } });
    await host.manager.reconcile();
    await closed;
    expect(streamA.complete).toBe(false);
    expect(streamB.destroyed).toBe(false);
    streamB.destroy();
    expect(wire.has(a)).toBe(false);
    expect(wire.get(b)).toEqual([second]);
    expect((await httpJsonRequest(url(first!))).status).toBe(403);
    expect((await httpJsonRequest(url(second!))).status).toBe(200);
    await host.settings.setCodexModelProviderApiKey(provider.id, "sk-rotated");
    await host.manager.reconcile();
    await httpJsonRequest(url(second!));
    expect(upstreamSeen.at(-1)?.authorization).toBe("Bearer sk-rotated");
    await host.settings.writeConfigPatchTargeted({ models: { codex: { providers: [] } } });
    expect((await host.manager.reconcile()).proxies[0]?.code).toBe("missing_api_key");
    await remote.settings.syncOutpostProviders("gateway", wire.get(b) ?? []);
    expect(remote.settings.resolveCodexModelProviders()).toEqual([local]);
    expect(reloads).toBe(2);
    expect(JSON.stringify([host.logEvents, status])).not.toContain(REAL_UPSTREAM_KEY);
  });

  it("checks the linked named key against both feature grants and follows provider endpoint edits", async () => {
    const peers = new Map([[AUTHORIZED_OUTPOST_ID, { label: "A", role: "contained" as const }]]);
    const host = openHostProfile({ profileDir: path.join(rootDir, "linked"), peers, sync: () => {} });
    const provider = { id: "existing", name: "Shared", baseUrl: upstreamUrl };
    const proxy = { id: "model", name: "Model", authorizedPeerId: AUTHORIZED_OUTPOST_ID,
      listenPort: await allocateFreePort(), codexProviderId: provider.id, upstreamUrl: "" };
    const key = await host.settings.createApiKey({
      provider: "custom", baseUrl: upstreamUrl, name: "Private", value: "sk-private-0123456789",
      allowedFeatures: ["codex_model_provider"],
    });
    await host.settings.writeConfigPatchTargeted({
      models: { codex: { providers: [{ ...provider, apiKeyId: key.key!.id }] } },
      federation: { outpostModelProxies: [proxy] },
    });
    expect((await host.manager.reconcile()).proxies[0]?.code).toBe("api_key_ineligible");
    const shared = await host.settings.createApiKey({
      provider: "custom", baseUrl: upstreamUrl, name: "Shared", value: REAL_UPSTREAM_KEY,
      allowedFeatures: ["codex_model_provider", "outpost_model_proxy"],
    });
    const linked = { ...provider, apiKeyId: shared.key!.id };
    await host.settings.writeConfigPatchTargeted({ models: { codex: { providers: [linked] } } });
    expect((await host.manager.reconcile()).proxies[0]?.code).toBe("listening");
    await host.settings.writeConfigPatchTargeted({ models: { codex: {
      providers: [{ ...linked, baseUrl: "https://changed.invalid/v1" }],
    } } });
    expect((await host.manager.reconcile()).proxies[0]?.state).toBe("degraded");
  });

  it("keeps the original peer token when adding grants to legacy TOML and never transfers it", async () => {
    const host = openHostProfile({ profileDir: path.join(rootDir, "legacy"), peers: new Map() });
    const proxy = { id: "old", name: "Old", upstreamUrl, authorizedPeerId: AUTHORIZED_OUTPOST_ID };
    await host.settings.writeConfigPatchTargeted({ federation: { outpostModelProxies: [proxy] } });
    await host.secretStore.setSecret("outpostModelProxyPlaceholders", JSON.stringify({ old: MIGRATED_PLACEHOLDER }));
    await host.settings.writeConfigPatchTargeted({ federation: { outpostModelProxies: [
      { ...proxy, additionalPeerIds: [OTHER_OUTPOST_ID] },
    ] } });
    const before = await host.settings.prepareOutpostModelProxyPlaceholders();
    expect(before.placeholders[`old:${AUTHORIZED_OUTPOST_ID}`]).toBe(MIGRATED_PLACEHOLDER);
    await host.settings.writeConfigPatchTargeted({ federation: { outpostModelProxies: [
      { ...proxy, authorizedPeerId: OTHER_OUTPOST_ID },
    ] } });
    const after = await host.settings.prepareOutpostModelProxyPlaceholders();
    expect(Object.values(after.placeholders)).toEqual([before.placeholders[`old:${OTHER_OUTPOST_ID}`]]);
    expect(Object.values(after.placeholders)).not.toContain(MIGRATED_PLACEHOLDER);
    await host.settings.setOutpostModelProxyPlaceholder("old", undefined);
    expect((await host.settings.prepareOutpostModelProxyPlaceholders()).placeholders[`old:${OTHER_OUTPOST_ID}`]).toBeUndefined();
  });

  it("migrates from a disposable worktree, survives worktree removal plus host and Outpost restarts, and enforces Outpost authorization", async () => {
    const hostProfileDir = path.join(rootDir, "host-profile");
    const disposableWorktreeDir = path.join(rootDir, "disposable-worktree");
    const outpostConfigPath = path.join(rootDir, "outpost-config.toml");
    const proxyPort = await allocateFreePort();

    // 1. Seed a disposable worktree with legacy .env + an Outpost retaining its proxy URL & placeholder.
    mkdtempSync(path.join(rootDir, "tmp-"));
    writeFileSync(
      outpostConfigPath,
      [
        "[[models.codex.providers]]",
        'id = "refuseless"',
        'name = "Refuseless (key proxy)"',
        `base_url = "http://127.0.0.1:${proxyPort}/${MIGRATED_PLACEHOLDER}/v1"`,
      ].join("\n"),
      "utf8",
    );
    const legacyEnvContent = [
      `MODEL_PROXY_UPSTREAM=${upstreamUrl}`,
      `MODEL_PROXY_PLACEHOLDER=${MIGRATED_PLACEHOLDER}`,
      `MODEL_PROXY_LISTEN=127.0.0.1:${proxyPort}`,
      `MODEL_PROXY_API_KEY=${REAL_UPSTREAM_KEY}`,
    ].join("\n");
    const worktreeRoot = mkdtempSync(path.join(rootDir, "worktree-"));
    writeFileSync(path.join(worktreeRoot, ".env"), legacyEnvContent, "utf8");
    writeFileSync(path.join(worktreeRoot, "model-key-proxy.mjs"), "// disposable script\n", "utf8");

    // 2. Migrate into host PwrAgent Secure Storage + durable host profile config.toml.
    const peers = new Map<string, { label: string; role: FederationPeerRole; revoked?: boolean; connected?: boolean }>([
      [AUTHORIZED_OUTPOST_ID, { label: "research-outpost", role: "contained", connected: true }],
      [OTHER_OUTPOST_ID, { label: "other-outpost", role: "contained", connected: true }],
    ]);
    const host1 = openHostProfile({ profileDir: hostProfileDir, peers });

    const migrated = parseLegacyOutpostModelProxyInput(readFileSync(path.join(worktreeRoot, ".env"), "utf8"));
    expect(migrated.upstreamUrl).toBe(upstreamUrl);
    expect(migrated.placeholder).toBe(MIGRATED_PLACEHOLDER);
    expect(migrated.listenPort).toBe(proxyPort);
    expect(migrated.warnings.some((w) => w.includes("MODEL_PROXY_API_KEY"))).toBe(true);

    const createdKey = await host1.settings.createApiKey({
      provider: "custom",
      name: "Refuseless Outpost Key",
      value: REAL_UPSTREAM_KEY,
      baseUrl: upstreamUrl,
      allowedFeatures: ["outpost_model_proxy"],
    });
    expect(createdKey.key?.id).toBeDefined();

    const proxyConfig: OutpostModelProxyConfig = {
      id: "refuseless",
      name: "Refuseless",
      enabled: true,
      authorizedPeerId: AUTHORIZED_OUTPOST_ID,
      upstreamUrl: migrated.upstreamUrl!,
      listenHost: migrated.listenHost!,
      listenPort: migrated.listenPort!,
      apiKeyId: createdKey.key!.id,
    };
    await host1.settings.writeConfigPatchTargeted({
      federation: { outpostModelProxies: [proxyConfig] },
    });
    await host1.settings.setOutpostModelProxyPlaceholder("refuseless", migrated.placeholder!);

    const status1 = await host1.manager.reconcile();
    expect(status1.proxies).toHaveLength(1);
    expect(status1.proxies[0]).toMatchObject({
      id: "refuseless",
      state: "listening",
      code: "listening",
      boundPort: proxyPort,
      authorizedPeerId: AUTHORIZED_OUTPOST_ID,
      authorizedPeerRole: "contained",
    });

    // Host config.toml and settings projection must NEVER contain the real key or placeholder.
    const hostConfigToml = readFileSync(host1.configPath, "utf8");
    expect(hostConfigToml).not.toContain(REAL_UPSTREAM_KEY);
    expect(hostConfigToml).not.toContain(MIGRATED_PLACEHOLDER);
    const projection = await host1.settings.readSettingsProjection();
    expect(JSON.stringify(projection)).not.toContain(REAL_UPSTREAM_KEY);
    expect(JSON.stringify(projection)).not.toContain(MIGRATED_PLACEHOLDER);
    expect(projection.federation.outpostModelProxies?.[0]).toMatchObject({
      id: "refuseless",
      hasApiKey: true,
      hasPlaceholder: true,
    });

    // 3. Remove the disposable source worktree completely.
    rmSync(worktreeRoot, { force: true, recursive: true });
    rmSync(disposableWorktreeDir, { force: true, recursive: true });

    // Benign Outpost reads ONLY its own config.toml (no real key anywhere in Outpost).
    const readOutpostBaseUrl = () => {
      const content = readFileSync(outpostConfigPath, "utf8");
      expect(content).not.toContain(REAL_UPSTREAM_KEY);
      const match = /base_url = "([^"]+)"/u.exec(content);
      return match![1]!;
    };

    const modelsBeforeRestart = await httpJsonRequest(`${readOutpostBaseUrl()}/models`);
    expect(modelsBeforeRestart.status).toBe(200);
    expect(JSON.parse(modelsBeforeRestart.body)).toEqual({ data: [{ id: "refuseless-benign-1" }] });
    expect(upstreamSeen.at(-1)?.authorization).toBe(`Bearer ${REAL_UPSTREAM_KEY}`);

    // 4. Simulate host PwrAgent shutdown -> Outpost fails while host is down -> host restarts + Outpost restarts.
    await host1.closeHost();
    await expect(httpJsonRequest(`${readOutpostBaseUrl()}/models`)).rejects.toThrow();

    // Fresh host PwrAgent boot from durable profile state (source worktree stays deleted).
    const host2 = openHostProfile({ profileDir: hostProfileDir, peers });
    const statusAfterHostRestart = await host2.manager.reconcile();
    expect(statusAfterHostRestart.proxies[0]).toMatchObject({
      id: "refuseless",
      state: "listening",
      code: "listening",
      boundPort: proxyPort,
      authorizedPeerRole: "contained",
    });

    // Simulated Outpost restart: re-reads its retained config.toml and sends a /responses turn.
    const turnAfterRestart = await httpJsonRequest(`${readOutpostBaseUrl()}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer outpost-placeholder-or-spoof" },
      body: JSON.stringify({ model: "refuseless-benign-1", input: "ping" }),
    });
    expect(turnAfterRestart.status).toBe(200);
    expect(JSON.parse(turnAfterRestart.body)).toEqual({ id: "resp_1", output_text: "ok-from-mock-upstream" });
    expect(upstreamSeen.at(-1)?.authorization).toBe(`Bearer ${REAL_UPSTREAM_KEY}`);

    // 5. Unauthorized callers (wrong placeholder / other Outpost) are refused.
    const seenBeforeUnauthorized = upstreamSeen.length;
    const wrongToken = await httpJsonRequest(`http://127.0.0.1:${proxyPort}/ph_other_outpost_wrong/v1/models`);
    expect(wrongToken.status).toBe(403);
    expect(upstreamSeen).toHaveLength(seenBeforeUnauthorized);

    // 6. Revoking the authorized Outpost in Federation immediately refuses requests even with its valid placeholder.
    peers.set(AUTHORIZED_OUTPOST_ID, { label: "research-outpost", role: "contained", revoked: true, connected: false });
    const revokedRes = await httpJsonRequest(`${readOutpostBaseUrl()}/models`);
    expect(revokedRes.status).toBe(403);
    expect(upstreamSeen).toHaveLength(seenBeforeUnauthorized);

    const statusWhenRevoked = await host2.manager.reconcile();
    expect(statusWhenRevoked.proxies[0]).toMatchObject({
      id: "refuseless",
      state: "degraded",
      code: "peer_revoked",
    });
    expect(statusWhenRevoked.proxies[0]?.actionableMessage).toMatch(/revoked/i);

    // Zero secret leakage across all host logs and status snapshots.
    const allOutput = JSON.stringify([host1.logEvents, host2.logEvents, statusAfterHostRestart, statusWhenRevoked]);
    expect(allOutput).not.toContain(REAL_UPSTREAM_KEY);
    expect(allOutput).not.toContain(MIGRATED_PLACEHOLDER);
  });

  it("reports actionable errors for missing credentials, origin-changed keys, port conflicts, and duplicate placeholders, and recovers cleanly", async () => {
    const hostProfileDir = path.join(rootDir, "host-errors-profile");
    const peers = new Map<string, { label: string; role: FederationPeerRole; revoked?: boolean; connected?: boolean }>([
      [AUTHORIZED_OUTPOST_ID, { label: "outpost-a", role: "contained", connected: true }],
      [OTHER_OUTPOST_ID, { label: "outpost-b", role: "contained", connected: true }],
    ]);
    let gate: OutpostModelProxyFederationGate = { allowed: true };
    const host = openHostProfile({
      profileDir: hostProfileDir,
      peers,
      gate: () => gate,
    });
    const proxyPort = await allocateFreePort();

    // Missing placeholder & missing API key -> actionable missing_placeholder first, then missing_api_key.
    await host.settings.writeConfigPatchTargeted({
      federation: {
        outpostModelProxies: [{
          id: "refuseless",
          name: "Refuseless",
          authorizedPeerId: AUTHORIZED_OUTPOST_ID,
          upstreamUrl,
          listenHost: "127.0.0.1",
          listenPort: proxyPort,
        }],
      },
    });
    let snap = await host.manager.reconcile();
    expect(snap.proxies[0]).toMatchObject({ state: "degraded", code: "missing_placeholder" });
    expect(snap.proxies[0]?.actionableMessage).toMatch(/placeholder/i);

    const generated = await host.settings.generateOutpostModelProxyPlaceholder("refuseless");
    expect(generated.placeholder).toMatch(/^ph_[0-9a-f]{32}$/u);
    snap = await host.manager.reconcile();
    expect(snap.proxies[0]).toMatchObject({ state: "degraded", code: "missing_api_key" });
    expect(snap.proxies[0]?.actionableMessage).toMatch(/API key/i);

    // Bind an API key, but occupy the port with a leftover manual process -> actionable EADDRINUSE.
    const createdKey = await host.settings.createApiKey({
      provider: "custom",
      name: "Refuseless Key",
      value: REAL_UPSTREAM_KEY,
      baseUrl: upstreamUrl,
      allowedFeatures: ["outpost_model_proxy"],
    });
    await host.settings.writeConfigPatchTargeted({
      federation: {
        outpostModelProxies: [{
          id: "refuseless",
          name: "Refuseless",
          authorizedPeerId: AUTHORIZED_OUTPOST_ID,
          upstreamUrl,
          listenHost: "127.0.0.1",
          listenPort: proxyPort,
          apiKeyId: createdKey.key!.id,
          placeholderFingerprint: generated.fingerprint,
        }],
      },
    });

    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(proxyPort, "127.0.0.1", () => resolve()));
    try {
      snap = await host.manager.reconcile();
      expect(snap.proxies[0]).toMatchObject({ state: "degraded", code: "bind_failed" });
      expect(snap.proxies[0]?.actionableMessage).toMatch(/EADDRINUSE/);
      expect(snap.proxies[0]?.actionableMessage).toMatch(/model-key-proxy\.mjs/);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    // Reconcile after stopping the blocker -> recovers immediately.
    snap = await host.manager.reconcile();
    expect(snap.proxies[0]).toMatchObject({ state: "listening", code: "listening", boundPort: proxyPort });

    // Origin change on upstreamUrl automatically unbinds apiKeyId so the secret never redirects.
    await host.settings.writeConfigPatchTargeted({
      federation: {
        outpostModelProxies: [{
          id: "refuseless",
          name: "Refuseless",
          authorizedPeerId: AUTHORIZED_OUTPOST_ID,
          upstreamUrl: "https://other-host.invalid/v1",
          listenHost: "127.0.0.1",
          listenPort: proxyPort,
          apiKeyId: createdKey.key!.id,
        }],
      },
    });
    expect(host.settings.resolveOutpostModelProxies()[0]?.apiKeyId).toBeUndefined();
    snap = await host.manager.reconcile();
    expect(snap.proxies[0]).toMatchObject({ state: "degraded", code: "missing_api_key" });

    // Two proxies sharing a port with identical placeholders fail closed on both.
    await host.settings.writeConfigPatchTargeted({
      federation: {
        outpostModelProxies: [
          {
            id: "proxy-a",
            name: "Proxy A",
            authorizedPeerId: AUTHORIZED_OUTPOST_ID,
            upstreamUrl,
            listenHost: "127.0.0.1",
            listenPort: proxyPort,
            apiKeyId: createdKey.key!.id,
          },
          {
            id: "proxy-b",
            name: "Proxy B",
            authorizedPeerId: OTHER_OUTPOST_ID,
            upstreamUrl,
            listenHost: "127.0.0.1",
            listenPort: proxyPort,
            apiKeyId: createdKey.key!.id,
          },
        ],
      },
    });
    await host.settings.setOutpostModelProxyPlaceholder("proxy-a", "ph_duplicate_token_123456");
    await host.settings.setOutpostModelProxyPlaceholder("proxy-b", "ph_duplicate_token_123456");
    snap = await host.manager.reconcile();
    expect(snap.proxies.map((p) => p.code)).toEqual(["duplicate_placeholder", "duplicate_placeholder"]);

    // Standby gate (another PwrAgent instance holds the federation lease) stops listeners cleanly.
    gate = { allowed: false, reason: "standby", detail: "Another active PwrAgent instance holds the Federation lease." };
    snap = await host.manager.reconcile();
    expect(snap.proxies.map((p) => p.code)).toEqual(["standby", "standby"]);
  });

  it("preserves other proxies on transient Secure Storage read errors during clear and recovers from malformed JSON on set", async () => {
    const profileDir = path.join(rootDir, "host-placeholder-storage-safety");
    mkdirSync(profileDir, { recursive: true });
    const configPath = path.join(profileDir, "config.toml");
    const store = new DesktopConfigStore({ configPath });
    const backing = new Map<string, string>();
    let accessError: string | undefined;

    const secretStore: ConstructorParameters<typeof DesktopSettingsService>[0]["secretStore"] = {
      describe: () => ({ available: true, backend: "safeStorage", encrypted: true }),
      getSecret: async (name) => (accessError ? undefined : backing.get(name)),
      getSecretAccessError: (name) => (name === "outpostModelProxyPlaceholders" ? accessError : undefined),
      hasSecret: async (name) => backing.has(name),
      setSecret: async (name, value) => {
        backing.set(name, value);
      },
      deleteSecret: async (name) => {
        backing.delete(name);
      },
    };
    const settings = new DesktopSettingsService({ configStore: store, secretStore });
    cleanup.push(() => store.dispose());

    await settings.setOutpostModelProxyPlaceholder("proxy-a", "ph_aaaa0123456789abcdef");
    await settings.setOutpostModelProxyPlaceholder("proxy-b", "ph_bbbb0123456789abcdef");

    // Transient Keychain/storage error during clear MUST throw and MUST NOT wipe proxy-b.
    accessError = "macOS Keychain is locked";
    await expect(settings.setOutpostModelProxyPlaceholder("proxy-a", undefined)).rejects.toThrow(/Keychain is locked/);
    accessError = undefined;
    expect(await settings.readOutpostModelProxyPlaceholder("proxy-a")).toEqual({
      value: "ph_aaaa0123456789abcdef",
    });
    expect(await settings.readOutpostModelProxyPlaceholder("proxy-b")).toEqual({
      value: "ph_bbbb0123456789abcdef",
    });

    // Malformed stored JSON rejects clear, but allows recovery via set or generate.
    backing.set("outpostModelProxyPlaceholders", "{corrupt-json");
    await expect(settings.setOutpostModelProxyPlaceholder("proxy-a", undefined)).rejects.toThrow(/malformed/i);
    await expect(
      settings.setOutpostModelProxyPlaceholder("proxy-a", "ph_recovered0123456789"),
    ).resolves.toMatchObject({ fingerprint: expect.any(String) });
    expect(await settings.readOutpostModelProxyPlaceholder("proxy-a")).toEqual({
      value: "ph_recovered0123456789",
    });

    // Generic replaceSecret / clearSecret must refuse direct mutations to the
    // dedicated placeholder map so the cached ID set cannot drift or wipe keys.
    await expect(
      settings.replaceSecret("outpostModelProxyPlaceholders", "{}"),
    ).rejects.toThrow(/Outpost Model Proxies settings/i);
    await expect(
      settings.clearSecret("outpostModelProxyPlaceholders"),
    ).rejects.toThrow(/Outpost Model Proxies settings/i);
    expect(await settings.readOutpostModelProxyPlaceholder("proxy-a")).toEqual({
      value: "ph_recovered0123456789",
    });
  });

  it("records unmatched HTTP 403 placeholder rejections on the listener snapshot and clears them once a valid request succeeds", async () => {
    const profileDir = path.join(rootDir, "host-unmatched-403");
    mkdirSync(profileDir, { recursive: true });
    const proxyPort = await allocateFreePort();
    const peers = new Map<string, { label: string; role: FederationPeerRole; connected: boolean; revoked?: boolean }>([
      [AUTHORIZED_OUTPOST_ID, { label: "docker-outpost", role: "contained", connected: true }],
    ]);
    const host = openHostProfile({ profileDir, peers });
    const createdKey = await host.settings.createApiKey({
      provider: "custom",
      name: "Refuseless Key",
      value: REAL_UPSTREAM_KEY,
      baseUrl: upstreamUrl,
      allowedFeatures: ["outpost_model_proxy"],
    });
    await host.settings.writeConfigPatchTargeted({
      federation: {
        outpostModelProxies: [{
          id: "refuseless",
          name: "Refuseless",
          enabled: true,
          authorizedPeerId: AUTHORIZED_OUTPOST_ID,
          upstreamUrl,
          listenHost: "127.0.0.1",
          listenPort: proxyPort,
          apiKeyId: createdKey.key!.id,
        }],
      },
    });
    await host.settings.setOutpostModelProxyPlaceholder("refuseless", MIGRATED_PLACEHOLDER);
    await host.manager.reconcile();

    // Send a request with a stale/wrong placeholder (reproducing the Outpost 403 mismatch).
    const rejected = await httpJsonRequest(`http://127.0.0.1:${proxyPort}/ph_stale_wrong_token_999/v1/models`);
    expect(rejected.status).toBe(403);
    const snapAfter403 = host.manager.snapshot();
    expect(snapAfter403.listenerRejections).toEqual([
      expect.objectContaining({
        listenHost: "127.0.0.1",
        listenPort: proxyPort,
        rejectedCount: 1,
        lastReason: "bad_placeholder_or_path",
      }),
    ]);

    // Once a valid request succeeds on the listener, the stale unmatched rejection alert clears.
    const ok = await httpJsonRequest(`http://127.0.0.1:${proxyPort}/${MIGRATED_PLACEHOLDER}/v1/models`);
    expect(ok.status).toBe(200);
    expect(host.manager.snapshot().listenerRejections).toBeUndefined();
  });

  it("reports a degraded no_enrolled_outposts status when all_outposts=true has zero enrolled peers", async () => {
    const rawConfig: OutpostModelProxyConfig = {
      id: "refuseless",
      name: "Refuseless",
      enabled: true,
      allOutposts: true,
      authorizedPeerId: "",
      codexProviderId: "refuseless",
      upstreamUrl: "",
      listenHost: "127.0.0.1",
      listenPort: 8787,
    };
    const clientManager = new OutpostModelProxyManager({
      readConfigs: () => [],
      readRawConfigs: () => [rawConfig],
      readFederationMode: () => "client",
      readPlaceholder: async () => ({}),
      resolveApiKey: async () => ({ status: "missing", reason: "missing" }),
      readFederationGate: () => ({ allowed: true }),
      authorizePeer: () => ({ authorized: false, code: "peer_not_enrolled" }),
    });
    const clientSnap = await clientManager.reconcile();
    expect(clientSnap.proxies).toHaveLength(1);
    expect(clientSnap.proxies[0]).toMatchObject({
      id: "refuseless",
      state: "degraded",
      code: "no_enrolled_outposts",
    });
    expect(clientSnap.proxies[0]!.actionableMessage).toMatch(/Client mode/i);
    expect(clientSnap.proxies[0]!.actionableMessage).toMatch(/Dual mode/i);
  });
});
