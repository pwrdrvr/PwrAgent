import { Pwf3OtlpExporter } from "../federation/pwf3-otlp-exporter";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Pwf3CoreFeature,
  Pwf3Flag,
  Pwf3FrameType,
  Pwf3ProfileId,
  WireErrorCode,
} from "@pwragent/shared/contracts/pwf3";
import type { FederationHealthStatus, FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import type { GetFederationTelemetryResult } from "@pwragent/shared/contracts/federation-tools";
import { fields, Session, type FrameObserver } from "@pwragent/federation/pwf3-transport/session";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { subscriptionReset } from "@pwragent/federation/pwf3-transport/subscriptions";
import {
  buildPwrAgentFederationToolDefinitions,
  buildPwrAgentFederationToolRouter,
} from "../agent-tools/pwragent-federation-agent-tools";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import { buildFederationHealthStatus, publicPeerSummary } from "../federation/federation-health";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import {
  FederationTrafficHistory,
  recordFederationTraffic,
  resetFederationTrafficHistory,
} from "../federation/federation-traffic-capture";
import { FederationTransferLedger } from "../federation/federation-transfer-ledger";
import type { Pwf3LiveSessions } from "../federation/pwf3-live-sessions";
import { FederationGatewayWebSocketServer } from "../federation/federation-transport";
import { Pwf3ObservabilityHub } from "../federation/pwf3-observability";
import { observePwf3Session, resetPwf3Telemetry } from "../federation/pwf3-telemetry";
import { measureSqliteWrites, readSqliteWriteMetrics, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { FederationStore } from "../storage/federation-store";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    readFederationConfig: () => ({
      instanceLabel: "M4 Mini",
      instanceNotes: "",
      allowRemoteShells: true,
      allowPortForwarding: false,
      allowFilePush: false,
      allowFilePull: false,
      allowFilePullOutsideThreadDirectories: false,
    }),
  }),
}));

afterEach(() => {
  resetPwf3Telemetry();
  resetFederationTrafficHistory();
  vi.unstubAllEnvs();
});

function createEd25519Identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

async function createConnectedPwf3Pair(options?: { zstd?: boolean }) {
  const host = createEd25519Identity("pwr_m4_mini");
  const viewer = createEd25519Identity("pwr_m5_max");
  const serverReady = Promise.withResolvers<Session>();
  const clientReady = Promise.withResolvers<Session>();
  let now = 1_700_000_000_000;

  const port = (peer: () => Session) => ({
    pause() {},
    resume() {},
    close() {},
    write(bytes: Buffer, done: () => void) {
      queueMicrotask(() => {
        peer().receive(bytes);
        done();
      });
    },
  });

  const features = Pwf3CoreFeature.CORE_NATIVE
    | Pwf3CoreFeature.CORE_PEER_DIR_DELTA
    | (options?.zstd ? Pwf3CoreFeature.CORE_ZSTD : 0n);
  const profiles = new Map<number, number>([
    [Pwf3ProfileId.NAVIGATION, 1],
    [Pwf3ProfileId.THREADS_CORE, 2],
  ]);

  const handledByServer: Pwf3Frame[] = [];
  const server: Session = new Session(port(() => client), {
    identity: host,
    scopes: 8191n,
    features,
    profiles,
    pins: () => [viewer],
    now: () => now,
    ready: (s) => serverReady.resolve(s),
    handle: async (frame, _signal, session) => {
      handledByServer.push(frame);
      if (frame.lane === 2 && frame.frameType === 1) {
        now += 15;
        session.send({
          lane: 2,
          frameType: Pwf3FrameType.InteractiveRpc.RPC_OK,
          streamId: frame.streamId,
          flags: options?.zstd ? Pwf3Flag.COMPRESSED_ZSTD : 0,
          payload: fields("a".repeat(2048)),
        });
      }
    },
  });

  const client: Session = new Session(port(() => server), {
    identity: viewer,
    scopes: 8191n,
    features,
    profiles,
    pins: () => [host],
    now: () => now,
    ready: (s) => clientReady.resolve(s),
    handle: async () => {},
  }, host);

  await Promise.all([serverReady.promise, clientReady.promise]);
  return {
    server,
    client,
    handledByServer,
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

describe("PWF3 live observability integration", () => {
  it("feeds PWF3 wire bytes, zstd compression, SUB_RESETs, and session audits end-to-end", async () => {
    const { server, client, now, advance } = await createConnectedPwf3Pair({ zstd: true });
    const db = openInMemoryStateDb();
    const store = new FederationStore(db);
    const ledger = new FederationTransferLedger();
    const history = new FederationTrafficHistory();
    const hub = new Pwf3ObservabilityHub({
      onWireTransfer: (info) => ledger.record(info),
      onTrafficRecord: (dir, f) => {
        history.record(dir, f, now());
        recordFederationTraffic(dir, f);
      },
      appendAudit: (entry) => {
        store.appendAudit(entry);
      },
      now,
    });

    try {
      observePwf3Session(server, hub.observeSession(server, "incoming"));

      // Client sends a compressible RPC request; server replies with a 2 KiB zstd-compressible body.
      client.request(1, "navigation.read", 5_000, new Map([[1, "x".repeat(1024)]]), client.signal);
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Server emits a SUB_RESET frame on lane 3.
      server.send(subscriptionReset(7, WireErrorCode.ERR_OVERLOADED_BUSY));
      await new Promise((resolve) => setTimeout(resolve, 15));

      const transfer = ledger.snapshot("pwr_m5_max");
      expect(transfer).toBeDefined();
      expect(transfer!.bytesReceived).toBeGreaterThan(0);
      expect(transfer!.bytesSent).toBeGreaterThan(0);

      const compression = hub.snapshotCompression("pwr_m5_max");
      expect(compression).toBeDefined();
      expect(compression!.compressedFramesSent).toBeGreaterThan(0);
      expect(compression!.savedBytesSent).toBeGreaterThan(0);
      expect(compression!.uncompressedBytesSent).toBeGreaterThan(compression!.wireBytesSent);

      const summary = history.summarize(now(), { peerId: "pwr_m5_max" });
      expect(summary.recordCount).toBeGreaterThanOrEqual(3);
      expect(summary.topTalkers.some((row) => row.protocol === "pwf3" && row.lane === "rpc")).toBe(true);
      expect(
        summary.topTalkers.some(
          (row) => row.protocol === "pwf3" && row.lane === "events" && row.frameType === "SUB_RESET",
        ),
      ).toBe(true);

      const active = hub.getActiveSession("pwr_m5_max");
      expect(active).toMatchObject({
        peerId: "pwr_m5_max",
        direction: "incoming",
        zstdEnabled: true,
        features: expect.arrayContaining(["zstd", "native", "peer_dir_delta"]),
        profiles: { navigation: 1, threads_core: 2 },
      });

      const health: FederationHealthStatus = buildFederationHealthStatus({
        config: { mode: "gateway", publicUrl: "" },
        instanceId: "pwr_m4_mini",
        listenUrl: "ws://127.0.0.1:47830",
        peers: [
          {
            id: "pwr_m5_max",
            label: "M5 Max",
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation"],
            protocolVersion: 3,
            transportProtocol: "pwf3",
            pwf3Features: active!.features,
            pwf3Profiles: active!.profiles,
            transfer,
            host: { appVersion: "1.6.30", platform: "darwin" },
          },
        ],
      });

      // Local-only fields survive buildFederationHealthStatus but never leak into publicPeerSummary.
      expect(health.peers[0].transfer).toEqual(transfer);
      expect(health.peers[0].transportProtocol).toBe("pwf3");
      expect(health.peers[0].pwf3Features).toContain("zstd");
      expect(publicPeerSummary(health.peers[0])).not.toHaveProperty("transfer");
      expect(publicPeerSummary(health.peers[0])).not.toHaveProperty("transportProtocol");
      expect(publicPeerSummary(health.peers[0])).not.toHaveProperty("pwf3Features");

      const telemetry = hub.snapshotTelemetry({
        health,
        localAppVersion: "1.6.30",
        now: now() + 1_000,
      });
      expect(telemetry.byteAccounting).toContain("before record encryption");
      expect(telemetry.peers[0]).toMatchObject({
        peerId: "pwr_m5_max",
        protocol: "pwf3",
        protocolVersion: 3,
        appVersion: "1.6.30",
        zstdEnabled: true,
        transfer,
      });
      expect(telemetry.resetsAndRefusals.subResetsSent).toBe(1);
      expect(telemetry.resetsAndRefusals.subResetsByReason.ERR_OVERLOADED_BUSY).toBe(1);

      // Disconnect records the lifecycle audit row cleanly.
      advance(5_000);
      server.close(WireErrorCode.ERR_PEER_DISCONNECTED);
      const audits = store.listAudit({ peerId: "pwr_m5_max", limit: 10 });
      expect(audits.map((row) => ({ kind: row.kind, detail: row.detail }))).toEqual([
        { kind: "disconnected", detail: "pwf3_closed:ERR_PEER_DISCONNECTED" },
        { kind: "connected", detail: "pwf3_accept:zstd" },
      ]);
    } finally {
      client.close();
      server.close();
      db.close();
    }
  });

  it("audits session replacement in causal order without emitting a duplicate disconnect row", () => {
    const db = openInMemoryStateDb();
    const store = new FederationStore(db);
    let now = 50_000;
    const hub = new Pwf3ObservabilityHub({
      appendAudit: (entry) => {
        store.appendAudit(entry);
      },
      now: () => now,
    });
    try {
      const c1 = new AbortController();
      const c2 = new AbortController();
      const s1 = {
        peer: "pwr_m5_max",
        sessionBindingId: Buffer.alloc(32, 1),
        signal: c1.signal,
        features: Pwf3CoreFeature.CORE_ZSTD,
        profiles: new Map([[Pwf3ProfileId.NAVIGATION, 1]]),
      } as unknown as Session;
      const s2 = {
        peer: "pwr_m5_max",
        sessionBindingId: Buffer.alloc(32, 2),
        signal: c2.signal,
        features: Pwf3CoreFeature.CORE_ZSTD,
        profiles: new Map([[Pwf3ProfileId.NAVIGATION, 1]]),
      } as unknown as Session;

      hub.observeSession(s1, "incoming");
      now += 1_000;
      hub.observeSession(s2, "incoming");
      // Aborting replaced s1 must not emit a second disconnected row.
      c1.abort();
      now += 2_000;
      c2.abort();

      const audits = store.listAudit({ peerId: "pwr_m5_max", limit: 10 }).reverse();
      expect(audits.map((row) => ({ kind: row.kind, detail: row.detail }))).toEqual([
        { kind: "connected", detail: "pwf3_accept:zstd" },
        { kind: "disconnected", detail: "pwf3_replaced" },
        { kind: "connected", detail: "pwf3_accept:zstd" },
        { kind: "disconnected", detail: "pwf3_closed" },
      ]);
    } finally {
      db.close();
    }
  });

  it("adds zero SQLite writes for high-volume PWF3 frame telemetry and snapshots", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const db = openInMemoryStateDb();
    try {
      expect(readSqliteWriteMetrics()).toBeDefined();
      const ledger = new FederationTransferLedger();
      const hub = new Pwf3ObservabilityHub({
        onWireTransfer: (info) => ledger.record(info),
        onTrafficRecord: recordFederationTraffic,
      });
      const controller = new AbortController();
      const session = {
        peer: "pwr_m5_max",
        sessionBindingId: Buffer.alloc(32, 3),
        signal: controller.signal,
        features: Pwf3CoreFeature.CORE_ZSTD,
        profiles: new Map([[Pwf3ProfileId.NAVIGATION, 1]]),
      } as unknown as Session;
      const observer: FrameObserver = hub.observeSession(session, "outgoing");
      const health: FederationHealthStatus = {
        enabled: true,
        role: "client",
        status: "connected",
        instanceId: "pwr_m5_max",
        peers: [],
      };

      const { writes } = await measureSqliteWrites(() => {
        for (let i = 0; i < 5_000; i += 1) {
          observer.sent(2, 1, 180, "collection.read", {
            uncompressedBytes: 512,
            compressed: true,
          });
          observer.received(2, 2, 240, undefined, {
            uncompressedBytes: 900,
            compressed: true,
            method: "collection.read",
            latencyMs: 8,
          });
        }
        hub.snapshotTelemetry({ health });
      });

      expect(writes.commits).toBe(0);
      expect(writes.statements).toBe(0);
      expect(writes.walBytes).toBe(0);
      controller.abort();
    } finally {
      db.close();
    }
  });
});

describe("get_federation_telemetry MCP tool and list_federation_instances transport metadata", () => {
  const context = { backend: "codex" as const, threadId: "thread-1", callId: "call-1", turnId: "turn-1" };

  it("validates get_federation_telemetry arguments and advertises readOnlyHint", async () => {
    const handler = vi.fn(async () => ({
      ok: true as const,
      data: {
        capturedAt: 1000,
        federationEnabled: true,
        otlpExporter: { enabled: false },
        peers: [],
        peersTruncated: false,
        resetsAndRefusals: {
          subResetsSent: 0,
          subResetsReceived: 0,
          subResetsByReason: {},
          refusalsTotal: 0,
          refusalsByReason: {},
        },
        recentTraffic60s: {
          windowMs: 60_000,
          capturedAt: 1000,
          recordCount: 0,
          capacityDropped: 0,
          totalWireBytesSent: 0,
          totalWireBytesReceived: 0,
          totalUncompressedBytesSent: 0,
          totalUncompressedBytesReceived: 0,
          topTalkers: [],
          truncated: false,
        },
      } satisfies GetFederationTelemetryResult,
    }));
    const router = buildPwrAgentFederationToolRouter(handler);
    const defs = buildPwrAgentFederationToolDefinitions(handler);
    const def = defs.find((entry) => entry.name === "get_federation_telemetry");
    expect(def?.annotations?.readOnlyHint).toBe(true);

    for (const invalidArgs of [
      { unknown: 1 },
      { peerId: "   " },
      { topTalkersLimit: 0 },
      { topTalkersLimit: 51 },
      { topTalkersLimit: 1.5 },
      { includeCounters: "yes" },
    ]) {
      const response = await router.handleDynamicToolCall({
        backend: "codex",
        call: {
          ...context,
          namespace: "pwragent",
          tool: "get_federation_telemetry",
          arguments: invalidArgs,
        },
      });
      expect(response.success).toBe(false);
    }
    expect(handler).not.toHaveBeenCalled();

    const valid = await router.handleDynamicToolCall({
      backend: "codex",
      call: {
        ...context,
        namespace: "pwragent",
        tool: "get_federation_telemetry",
        arguments: { peerId: " pwr_m5_max ", topTalkersLimit: 10, includeCounters: false },
      },
    });
    expect(valid.success).toBe(true);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "get_federation_telemetry",
        args: { peerId: "pwr_m5_max", topTalkersLimit: 10, includeCounters: false },
      }),
    );
  });

  it("surfaces protocolVersion, transportProtocol, pwf3Features, and refreshed appVersion in list_federation_instances", async () => {
    const peer: FederationPeerSummary = {
      id: "pwr_m5_max",
      label: "M5 Max",
      role: "dual",
      status: "connected",
      capabilities: ["thread_navigation"],
      protocolVersion: 3,
      transportProtocol: "pwf3",
      pwf3Features: ["zstd", "native"],
      host: { appVersion: "1.6.30", platform: "darwin" },
    };
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => ({ appVersion: "1.6.30", platform: "darwin" }),
      runtime: () =>
        ({
          health: async () => ({
            enabled: true,
            role: "gateway",
            status: "listening",
            instanceId: "pwr_m4_mini",
            peers: [peer],
          }),
        }) as unknown as DesktopFederationRuntime,
    });
    const response = await handler({
      operation: "list_federation_instances",
      context,
      args: {},
    });
    expect(response.ok).toBe(true);
    if (!response.ok) return;
    const data = response.data as { instances: Array<Record<string, unknown>> };
    const remote = data.instances.find((entry) => entry.instanceId === "pwr_m5_max");
    expect(remote).toMatchObject({
      instanceId: "pwr_m5_max",
      protocolVersion: 3,
      transportProtocol: "pwf3",
      pwf3Features: ["zstd", "native"],
      host: { appVersion: "1.6.30", platform: "darwin" },
    });
  });

  it("replaces stale SQLite host.appVersion and legacy protocolVersion=1 with live PWF3 session & self-advertised host", async () => {
    const runtime = new DesktopFederationRuntime() as unknown as {
      localInstanceId: string;
      router: {
        listConnections(): Array<{ peerId: string; capabilities: string[] }>;
        getConnection(peerId: string): { peerId: string; capabilities: string[] } | undefined;
      };
      store(): { listPeers(): FederationPeerSummary[] };
      remotePeerDirectory: Map<string, FederationPeerSummary>;
      remotePeerSources: Map<string, string>;
      liveSessions: Pwf3LiveSessions;
      readFederationTelemetry(): Promise<GetFederationTelemetryResult>;
      readRuntimeConfig(): { mode: "gateway"; publicUrl: string; gatewayEndpoints: string[]; cloudflareAccessOAuthEnabled: boolean };
      readClientEnrollment(): undefined;
      activeCelestialAssignments(): [];
      health(): Promise<FederationHealthStatus>;
    };
    runtime.localInstanceId = "pwr_m4_mini";
    const directConn = { wireVersion: 3, peerId: "pwr_m5_max", capabilities: ["thread_navigation", "gateway_relay"] };
    runtime.router = {
      listConnections: () => [directConn],
      getConnection: (id) => (id === "pwr_m5_max" ? directConn : undefined),
    };
    runtime.store = () => ({
      listPeers: () => [
        {
          id: "pwr_m5_max",
          label: "M5 Max",
          role: "dual",
          status: "disconnected",
          capabilities: ["thread_navigation"],
          protocolVersion: 1,
          host: { appVersion: "1.6.29", platform: "darwin" },
        },
      ],
    });
    // Live self-announcement from the directly connected PWF3 peer after upgrading to 1.6.30.
    runtime.remotePeerDirectory.set("pwr_m5_max", {
      id: "pwr_m5_max",
      label: "M5 Max",
      role: "gateway",
      status: "connected",
      capabilities: ["thread_navigation", "gateway_relay"],
      protocolVersion: 1,
      host: { appVersion: "1.6.30", platform: "darwin" },
    });
    runtime.remotePeerSources.set("pwr_m5_max", "pwr_m5_max");
    runtime.readRuntimeConfig = () => ({
      mode: "gateway",
      publicUrl: "",
      gatewayEndpoints: [],
      cloudflareAccessOAuthEnabled: false,
    });
    runtime.readClientEnrollment = () => undefined;
    runtime.activeCelestialAssignments = () => [];

    const controller = new AbortController();
    runtime.liveSessions.open(
      {
        peer: "pwr_m5_max",
        sessionBindingId: Buffer.alloc(32, 9),
        signal: controller.signal,
        features: Pwf3CoreFeature.CORE_ZSTD | Pwf3CoreFeature.CORE_NATIVE,
        profiles: new Map([[Pwf3ProfileId.NAVIGATION, 1]]),
      } as unknown as Session,
      "incoming",
    );

    try {
      const health = await runtime.health();
      expect(health.peers).toHaveLength(1);
      expect(health.peers[0]).toMatchObject({
        id: "pwr_m5_max",
        status: "connected",
        protocolVersion: 3,
        transportProtocol: "pwf3",
        pwf3Features: ["zstd", "native"],
        host: { appVersion: "1.6.30", platform: "darwin" },
      });
      expect(health.activeConnections).toContainEqual({
        peerId: "pwr_m5_max",
        direction: "incoming",
        carrier: "websocket",
        protocol: "pwf3",
        pwf3Features: ["zstd", "native"],
      });

      // A legacy replacement owns the router before the superseded socket
      // finishes closing. Diagnostics must agree even in that interval.
      directConn.wireVersion = 1;
      expect((await runtime.health()).peers[0]).toMatchObject({ transportProtocol: "legacy", protocolVersion: 1 });
      expect((await runtime.readFederationTelemetry()).peers[0]).toMatchObject({ protocol: "legacy", protocolVersion: 1 });
      controller.abort();
      runtime.router = { getConnection: () => undefined, listConnections: () => [] };
      runtime.remotePeerDirectory.clear();
      const disconnected = await runtime.health();
      expect(disconnected.activeConnections).toEqual([]);
      expect(disconnected.peers[0]?.transportProtocol).toBeUndefined();
      expect((await runtime.readFederationTelemetry()).peers[0]?.protocol).toBe("disconnected");
    } finally {
      controller.abort();
    }
  });
});

it("counts legacy sockets without projecting them or refreshing gauges on a stale native close", () => {
  const server = Object.create(FederationGatewayWebSocketServer.prototype);
  server.connections = new Map([["legacy", { peerId: "legacy" }]]);
  const enumerate = vi.spyOn(server, "activeConnections");
  const runtime = new DesktopFederationRuntime() as unknown as {
    server: FederationGatewayWebSocketServer;
    pwf3Observability: Pwf3ObservabilityHub;
    liveSessions: Pwf3LiveSessions;
  };
  runtime.server = server;
  const hub = runtime.pwf3Observability;
  const gauges = vi.fn();
  let sample: (() => void) | undefined;
  Object.assign(hub, { otlp: {
    setActiveConnections: gauges, recordLogEvent() {}, setResourceIdentity() {}, start() {},
    setBeforeFlush(fn: () => void) { sample = fn; },
  } });
  hub.start();
  function accept() {
    const controller = new AbortController();
    const session = { peer: "native", signal: controller.signal, features: 256n } as Session;
    hub.observeSession(session, "incoming", { registration: runtime.liveSessions.open(session, "incoming") });
    return controller;
  }
  const old = accept();
  const current = accept();
  expect(gauges).not.toHaveBeenCalled();
  sample!();
  expect(gauges).toHaveBeenCalledWith("legacy", 1);
  expect.soft(enumerate).not.toHaveBeenCalled();
  gauges.mockClear();
  old.abort();
  expect(gauges).not.toHaveBeenCalled();
  expect(runtime.liveSessions.active.get("native")?.signal).toBe(current.signal);
  current.abort();
  expect(gauges).not.toHaveBeenCalled();
  sample!();
  expect(gauges).toHaveBeenCalledWith("pwf3", 0);
});

it("maps both link protocols to bounded local aliases and preserves total bytes and frames", async () => {
  const exporter = new Pwf3OtlpExporter({ endpoint: "http://127.0.0.1:4318" });
  const hub = new Pwf3ObservabilityHub({ otlpExporter: exporter });
  const peers: FederationPeerSummary[] = [];
  for (let i = 0; i < 128; i++) {
    const id = "private-peer-" + i;
    peers.push({ id, label: id, role: "client", status: "connected", capabilities: [] });
    hub.recordLegacyTransfer({ peerId: id, direction: "sent", wireBytes: 3, frameType: "request" });
    exporter.recordFrame({ peerId: id, direction: "received", protocol: "pwf3", wireBytes: 5, lane: "rpc", frameType: "RPC_OK" });
  }
  const health = buildFederationHealthStatus({ config: { mode: "gateway", publicUrl: "" }, instanceId: "local", peers });
  const first = hub.snapshotTelemetry({ health }).peers[0].otlpPeer;
  expect(first).toMatch(/^peer-/);
  const payload = await exporter.collectMetricsPayload();
  expect(JSON.stringify(payload)).not.toContain("private-peer-");
  const metrics = payload.resourceMetrics[0].scopeMetrics[0].metrics;
  for (const [suffix, total] of [["wire.bytes", 128 * 8], ["frames", 128 * 2]] as const) {
    const metric = metrics.find(row => row.name === "pwragent.federation.peer." + suffix);
    if (!metric || !("sum" in metric)) throw new Error("Missing peer counters");
    const points = metric.sum.dataPoints;
    expect(points.reduce((sum, point) => sum + Number(point.asInt), 0)).toBe(total);
    expect(points.length).toBeLessThanOrEqual(2 * 65);
    const aliases = points.map(point => point.attributes.find(attr => attr.key === "peer")?.value);
    expect(aliases).toContainEqual({ stringValue: "other" });
    expect(aliases.filter(alias => alias && "stringValue" in alias && alias.stringValue === first)).toHaveLength(2);
  }
});

it("reports the router code on both telemetry surfaces without exporting the peer", async () => {
  const exporter = new Pwf3OtlpExporter({ endpoint: "http://127.0.0.1:4318" });
  const hub = new Pwf3ObservabilityHub({ otlpExporter: exporter });
  hub.recordRefusal({ peerId: "private-peer", surface: "router", reason: "instance_shutting_down" });
  const health = buildFederationHealthStatus({
    config: { mode: "gateway", publicUrl: "" },
    instanceId: "private-instance",
    peers: [],
  });
  expect(hub.snapshotTelemetry({ health }).resetsAndRefusals.refusalsByReason).toEqual({ instance_shutting_down: 1 });
  const metrics = JSON.stringify(await exporter.collectMetricsPayload());
  expect(metrics).toContain("instance_shutting_down");
  expect(metrics).not.toContain("private-peer");
});
