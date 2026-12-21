import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  FEDERATION_CAPABILITIES,
  FEDERATION_PROTOCOL_VERSION,
  HOST_BUILD_IDENTITY_CAPABILITY,
  MAX_FEDERATION_BUILD_BRANCH_LENGTH,
  sanitizeFederationBuildInfo,
  sanitizeFederationHostInfo,
  type FederationHealthStatus,
  type FederationHostInfo,
  type FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import {
  bool,
  decodeValue,
  enumeration as one,
  literal as lit,
  optional as opt,
  struct as row,
  text,
  u32,
  u53,
} from "@pwragent/shared/contracts/pwf3-schema";
import { OwnerDirectory, type DirectoryRow } from "@pwragent/owner-core/owner-directory";
import {
  authenticateFederationReconnect,
  buildFederationProofMessage,
} from "@pwragent/federation/federation-enrollment";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { peerRow, readDelta } from "@pwragent/federation/pwf3-navigation/directory";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { directorySummary, nativeEntry } from "../federation/pwf3-directory";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { Pwf3ObservabilityHub } from "../federation/pwf3-observability";
import { Pwf3OtlpExporter } from "../federation/pwf3-otlp-exporter";

function createInMemoryStore(initialPeer: FederationPeerSummary & { pinnedPublicKeyPem: string }) {
  let stored = initialPeer;
  return {
    getPeer: (peerId: string) => (peerId === stored.id ? stored : undefined),
    upsertPeer: ({ peer }: { peer: FederationPeerSummary & { pinnedPublicKeyPem?: string } }) => {
      stored = { ...peer, pinnedPublicKeyPem: peer.pinnedPublicKeyPem ?? stored.pinnedPublicKeyPem };
    },
  };
}

function makeFakeSession(peerId: string): { session: Session; abort: () => void } {
  const controller = new AbortController();
  const session = {
    peer: peerId,
    features: 1n,
    profiles: new Map([[1, 2]]),
    signal: controller.signal,
    closeCode: undefined,
  } as unknown as Session;
  return { session, abort: () => controller.abort() };
}

describe("federation build diagnostics", () => {
  it("bounds and sanitizes build identity fields and rejects paths and credentials", () => {
    expect(sanitizeFederationBuildInfo(undefined)).toBeUndefined();
    expect(sanitizeFederationBuildInfo({ kind: "unknown" })).toBeUndefined();

    // Packaged builds drop any stray git fields.
    expect(
      sanitizeFederationBuildInfo({
        kind: "packaged",
        commitSha: "0123456789abcdef",
        branch: "main",
        detachedHead: true,
      }),
    ).toEqual({ kind: "packaged" });

    // Development builds normalize SHA, enforce hex, bound branch, and strip unsafe branches.
    expect(
      sanitizeFederationBuildInfo({
        kind: "development",
        commitSha: "  ABCDEF1234567890  ",
        branch: "feat/long-" + "a".repeat(120),
      }),
    ).toEqual({
      kind: "development",
      commitSha: "abcdef1234567890",
      branch: ("feat/long-" + "a".repeat(120)).slice(0, MAX_FEDERATION_BUILD_BRANCH_LENGTH),
    });

    // Reject paths, traversal, URLs, whitespace, and secret-like prefixes.
    for (const unsafeBranch of [
      "/Users/operator/repo",
      "~/secret",
      "feat/../escape",
      "https://user:pass@example.com/repo",
      "branch with spaces",
      "feat/ghp_1234567890abcdef",
      "fix/sk-live-secret",
      "feat/github_pat_abc",
      "feat/AKIAIOSFODNN7EXAMPLE",
    ]) {
      const sanitized = sanitizeFederationBuildInfo({
        kind: "development",
        commitSha: "abcdef1234567",
        branch: unsafeBranch,
      });
      expect(sanitized?.branch, unsafeBranch).toBeUndefined();
    }

    // Invalid commit SHA is omitted.
    expect(
      sanitizeFederationBuildInfo({
        kind: "development",
        commitSha: "/etc/passwd",
        branch: "main",
      }),
    ).toEqual({ kind: "development", branch: "main" });

    // Literal "HEAD" branch is normalized to detachedHead.
    expect(
      sanitizeFederationBuildInfo({
        kind: "development",
        commitSha: "abcdef1234567",
        branch: "HEAD",
      }),
    ).toEqual({
      kind: "development",
      commitSha: "abcdef1234567",
      detachedHead: true,
    });

    // Host sanitization strips invalid build payloads without dropping other host facts.
    expect(
      sanitizeFederationHostInfo({
        appVersion: "1.6.33",
        hostname: "dev-box",
        build: { kind: "bogus" as "packaged" },
      }),
    ).toEqual({ appVersion: "1.6.33", hostname: "dev-box" });
  });

  it("keeps PWF3 directory entries backward-compatible for older peers and round-trips for newer peers", () => {
    const devRow: DirectoryRow = {
      peer: {
        id: "peer-dev-a",
        label: "Dev A",
        role: "dual",
        status: "connected",
        capabilities: [...FEDERATION_CAPABILITIES],
        host: {
          appVersion: "1.6.33",
          platform: "darwin",
          hostname: "dev-a.local",
          build: {
            kind: "development",
            commitSha: "b565dfdc1234567890abcdef1234567890abcdef",
            branch: "feat/build-diagnostics",
          },
        },
      },
      features: 0x1a9n,
      profiles: new Map([[1, 2]]),
    };

    // Older peer schema (13 keys on host, closed record — no key 14 `build`).
    const label = text(1024);
    const legacyHostSchema = row({
      appVersion: opt(label), platform: opt(label), osVersion: opt(label), hostname: opt(label), arch: opt(label),
      cpuCount: opt(u32), cpuModel: opt(label), memoryBytes: opt(u53), diskFreeBytes: opt(u53),
      machineId: opt(label), virtualMachine: opt(bool),
      codexSandbox: opt(row({ status: one("ready", "failed"), checkedAt: label, error: opt(text(4096)) })),
      outpost: opt(row({
        kind: lit("outpost"), role: lit("remote_agent"), persistence: one("memory_and_disk", "disk_only", "none", "unknown"),
        retainUntil: opt(u53), threadStorage: lit("owner"), installKind: opt(one("docker", "npm", "unknown")),
        selfUpdateSupported: opt(bool),
      })),
    });

    // Older PWF3 recipient (without host_build_identity_v1): omits host.build so closed 13-key decoder accepts it.
    const olderEntry = nativeEntry(devRow, { includeHostBuild: false });
    expect(olderEntry.desktop?.host?.build).toBeUndefined();
    const olderWireRow = peerRow(olderEntry) as Map<number, unknown>;
    const olderDesktop = olderWireRow.get(6) as Map<number, unknown>;
    const olderHostWire = olderDesktop.get(13);
    expect(olderHostWire).toBeInstanceOf(Map);
    expect(() => decodeValue(legacyHostSchema, olderHostWire)).not.toThrow();

    // Newer PWF3 recipient (with host_build_identity_v1): carries host.build and round-trips cleanly.
    const newerEntry = nativeEntry(devRow, { includeHostBuild: true });
    expect(newerEntry.desktop?.host?.build).toEqual(devRow.peer.host!.build);
    const deltaBytes = encodeCbor(tuple(1, 0, 1, [peerRow(newerEntry)], []));
    const decodedDelta = readDelta(deltaBytes);
    const decodedSummary = directorySummary(decodedDelta.upserts[0]!);
    expect(decodedSummary.host?.appVersion).toBe("1.6.33");
    expect(decodedSummary.host?.build).toEqual({
      kind: "development",
      commitSha: "b565dfdc1234567890abcdef1234567890abcdef",
      branch: "feat/build-diagnostics",
    });

    // Verify metadata overhead is strictly bounded for both packaged and worst-case dev builds.
    const packagedRow: DirectoryRow = {
      ...devRow,
      peer: {
        ...devRow.peer,
        host: { appVersion: "1.6.33", build: { kind: "packaged" } },
      },
    };
    const worstCaseDevRow: DirectoryRow = {
      ...devRow,
      peer: {
        ...devRow.peer,
        host: {
          appVersion: "1.6.33",
          build: {
            kind: "development",
            commitSha: "a".repeat(64),
            branch: "b".repeat(MAX_FEDERATION_BUILD_BRANCH_LENGTH),
          },
        },
      },
    };
    const baseBytes = encodeCbor(peerRow(nativeEntry(packagedRow, { includeHostBuild: false }))).length;
    const packagedBytes = encodeCbor(peerRow(nativeEntry(packagedRow, { includeHostBuild: true }))).length;
    const worstDevBytes = encodeCbor(peerRow(nativeEntry(worstCaseDevRow, { includeHostBuild: true }))).length;
    expect(packagedBytes - baseBytes).toBeLessThanOrEqual(24);
    expect(worstDevBytes - baseBytes).toBeLessThanOrEqual(180);
    expect(Buffer.byteLength(JSON.stringify(packagedRow.peer.host!.build))).toBeLessThanOrEqual(32);
    expect(Buffer.byteLength(JSON.stringify(worstCaseDevRow.peer.host!.build))).toBeLessThanOrEqual(220);
  });

  it("clears stale build metadata on legacy reconnect and PWF3 directory replacement", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const peerId = "peer-replacing-1";
    const gatewayInstanceId = "gateway-1";
    const store = createInMemoryStore({
      id: peerId,
      label: "Peer 1",
      role: "client",
      status: "disconnected",
      capabilities: [HOST_BUILD_IDENTITY_CAPABILITY],
      host: {
        appVersion: "1.6.33",
        hostname: "peer-1.local",
        build: {
          kind: "development",
          commitSha: "1111111111111111111111111111111111111111",
          branch: "old-branch",
        },
      },
      pinnedPublicKeyPem: publicKeyPem,
    });

    const reconnect = (host: FederationHostInfo | undefined, nonce: string) => {
      const proof = buildFederationProofMessage({
        purpose: "reconnect",
        gatewayInstanceId,
        peerInstanceId: peerId,
        publicKeyPem,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        nonce,
        capabilities: [HOST_BUILD_IDENTITY_CAPABILITY],
      });
      const signatureBase64 = sign(null, Buffer.from(proof, "utf8"), privateKey).toString("base64");
      return authenticateFederationReconnect({
        store: store as unknown as Parameters<typeof authenticateFederationReconnect>[0]["store"],
        gatewayInstanceId,
        peerInstanceId: peerId,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        nonce,
        requestedCapabilities: [HOST_BUILD_IDENTITY_CAPABILITY],
        signatureBase64,
        host,
        now: 1_700_000_000_000,
      });
    };

    // 1. Replacement by a packaged build clears stale dev commitSha and branch.
    const packagedDecision = reconnect(
      { appVersion: "1.6.34", hostname: "peer-1.local", build: { kind: "packaged" } },
      "nonce-1",
    );
    expect(packagedDecision.accepted).toBe(true);
    if (packagedDecision.accepted) {
      expect(packagedDecision.peer.host?.build).toEqual({ kind: "packaged" });
    }

    // 2. Replacement by a newer dev build with detached HEAD replaces packaged.
    const devDecision = reconnect(
      {
        appVersion: "1.6.34",
        hostname: "peer-1.local",
        build: { kind: "development", commitSha: "2222222222222222", detachedHead: true },
      },
      "nonce-2",
    );
    expect(devDecision.accepted).toBe(true);
    if (devDecision.accepted) {
      expect(devDecision.peer.host?.build).toEqual({
        kind: "development",
        commitSha: "2222222222222222",
        detachedHead: true,
      });
    }

    // 3. Replacement by an older peer with host facts but no `build` clears stale build.
    const olderWithHost = reconnect({ appVersion: "1.6.32", hostname: "peer-1.local" }, "nonce-3");
    expect(olderWithHost.accepted).toBe(true);
    if (olderWithHost.accepted) {
      expect(olderWithHost.peer.host?.build).toBeUndefined();
      expect(olderWithHost.peer.host?.appVersion).toBe("1.6.32");
    }

    // 4. Re-seed dev build, then reconnect with a very old peer omitting `host` entirely: clears stale build.
    reconnect(
      {
        appVersion: "1.6.34",
        hostname: "peer-1.local",
        build: { kind: "development", commitSha: "3333333333333333", branch: "stale" },
      },
      "nonce-4",
    );
    const olderWithoutHost = reconnect(undefined, "nonce-5");
    expect(olderWithoutHost.accepted).toBe(true);
    if (olderWithoutHost.accepted) {
      expect(olderWithoutHost.peer.host?.hostname).toBe("peer-1.local");
      expect(olderWithoutHost.peer.host?.build).toBeUndefined();
    }

    // 5. PWF3 direct liveSelf replacement clears stale stored dev build in OwnerDirectory.resolve.
    const dir = new OwnerDirectory();
    const resolved = dir.resolve(
      peerId,
      {
        id: peerId,
        label: "Peer 1",
        role: "client",
        status: "connected",
        capabilities: [HOST_BUILD_IDENTITY_CAPABILITY],
        host: {
          appVersion: "1.6.33",
          build: { kind: "development", commitSha: "aaaaaaaa", branch: "stale-dev" },
        },
      },
      {
        id: peerId,
        label: "Peer 1",
        role: "client",
        status: "connected",
        capabilities: [HOST_BUILD_IDENTITY_CAPABILITY],
        host: {
          appVersion: "1.6.33",
          build: { kind: "packaged" },
        },
      },
      { capabilities: [HOST_BUILD_IDENTITY_CAPABILITY] },
      { self: true, label: () => "Peer 1", role: () => "client", live: () => true, version: 3 },
    );
    expect(resolved?.host?.build).toEqual({ kind: "packaged" });
  });

  it("exports local build identity in OTLP metrics/logs/traces and remote build identity in lifecycle logs linked to opaque peer alias", async () => {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      appVersion: "1.6.33",
      build: {
        kind: "development",
        commitSha: "aaaa111122223333",
        branch: "private/local-branch-name",
      },
      now: () => 1_700_000_000_000,
      fetchImpl: async (url, init) => {
        sent.push({ url, body: JSON.parse(init?.body ?? "{}") });
        return { ok: true, status: 200 };
      },
    });

    const remotePeerId = "peer-distinct-commit-alpha";
    const hub = new Pwf3ObservabilityHub({
      otlpExporter: exporter,
      now: () => 1_700_000_000_000,
      readPeerIdentity: (id) =>
        id === remotePeerId
          ? {
              appVersion: "1.6.33",
              build: {
                kind: "development",
                commitSha: "bbbb444455556666",
                branch: "private/remote-branch-name",
              },
            }
          : undefined,
    });
    hub.start({
      appVersion: "1.6.33",
      build: {
        kind: "development",
        commitSha: "aaaa111122223333",
        branch: "private/local-branch-name",
      },
    });

    // Open PWF3 session, record a frame, a legacy session, a peer identity update, and a slow trace span.
    const { session, abort } = makeFakeSession(remotePeerId);
    hub.observeSession(session, "outgoing");
    exporter.recordFrame({
      peerId: remotePeerId,
      protocol: "pwf3",
      direction: "sent",
      lane: "rpc",
      frameType: "RPC_REQ",
      wireBytes: 256,
    });
    hub.recordPeerIdentity({
      peerId: remotePeerId,
      protocol: "pwf3",
      appVersion: "1.6.33",
      build: {
        kind: "development",
        commitSha: "cccc777788889999",
        detachedHead: true,
      },
    });
    exporter.recordOperation("sqlite.write", 25, "ok");

    // Telemetry snapshot exposes local + remote build identity AND matching opaque otlpPeer alias.
    const health: FederationHealthStatus = {
      enabled: true,
      role: "dual",
      status: "listening",
      instanceId: "local-inst-1",
      peers: [
        {
          id: remotePeerId,
          label: "Remote Mac",
          role: "gateway",
          status: "connected",
          capabilities: [HOST_BUILD_IDENTITY_CAPABILITY],
          host: {
            appVersion: "1.6.33",
            build: {
              kind: "development",
              commitSha: "bbbb444455556666",
              branch: "feat/remote-branch",
            },
          },
        },
      ],
    };
    const telemetry = hub.snapshotTelemetry({
      health,
      localAppVersion: "1.6.33",
      localBuild: {
        kind: "development",
        commitSha: "aaaa111122223333",
        branch: "feat/local-branch",
      },
    });
    expect(telemetry.localAppVersion).toBe("1.6.33");
    expect(telemetry.localBuild).toEqual({
      kind: "development",
      commitSha: "aaaa111122223333",
      branch: "feat/local-branch",
    });
    expect(telemetry.peers[0]?.appVersion).toBe("1.6.33");
    expect(telemetry.peers[0]?.build).toEqual({
      kind: "development",
      commitSha: "bbbb444455556666",
      branch: "feat/remote-branch",
    });
    const peerAlias = telemetry.peers[0]?.otlpPeer;
    expect(peerAlias).toMatch(/^peer-\d+$/);

    // Flush OTLP metrics, logs, and traces.
    await exporter.flush({ force: true });
    abort();
    hub.stop();

    const metricsReq = sent.find((entry) => entry.url.endsWith("/v1/metrics"));
    const logsReq = sent.find((entry) => entry.url.endsWith("/v1/logs"));
    const tracesReq = sent.find((entry) => entry.url.endsWith("/v1/traces"));
    expect(metricsReq).toBeDefined();
    expect(logsReq).toBeDefined();
    expect(tracesReq).toBeDefined();

    // All three OTLP payloads include local build identity in resource attributes.
    const extractResourceAttrs = (payload: Record<string, unknown>, rootKey: string) => {
      const root = (payload[rootKey] as Array<{ resource: { attributes: Array<{ key: string; value: unknown }> } }>)[0]!;
      return new Map(root.resource.attributes.map((kv) => [kv.key, kv.value]));
    };
    for (const [req, rootKey] of [
      [metricsReq!, "resourceMetrics"],
      [logsReq!, "resourceLogs"],
      [tracesReq!, "resourceSpans"],
    ] as const) {
      const attrs = extractResourceAttrs(req.body, rootKey);
      expect(attrs.get("service.version")).toEqual({ stringValue: "1.6.33" });
      expect(attrs.get("pwragent.build.kind")).toEqual({ stringValue: "development" });
      expect(attrs.get("pwragent.build.commit")).toEqual({ stringValue: "aaaa111122223333" });
    }

    // No branch names or raw peer IDs leak anywhere in OTLP exports.
    const allOtlpJson = JSON.stringify(sent);
    expect(allOtlpJson).not.toContain("private/local-branch-name");
    expect(allOtlpJson).not.toContain("private/remote-branch-name");
    expect(allOtlpJson).not.toContain(remotePeerId);

    // Per-frame metrics contain NO build attributes.
    const metricsList = (
      metricsReq!.body.resourceMetrics as Array<{
        scopeMetrics: Array<{ metrics: Array<{ name: string; sum?: { dataPoints: Array<{ attributes: Array<{ key: string }> }> } }> }>;
      }>
    )[0]!.scopeMetrics[0]!.metrics;
    const wireBytesMetric = metricsList.find((m) => m.name === "pwragent.federation.wire.bytes");
    for (const dp of wireBytesMetric?.sum?.dataPoints ?? []) {
      const keys = dp.attributes.map((a) => a.key);
      expect(keys.some((k) => k.includes("build") || k.includes("commit") || k.includes("version"))).toBe(false);
    }

    // Connection lifecycle logs link remote build identity to the exact opaque peer alias.
    const logRecords = (
      logsReq!.body.resourceLogs as Array<{
        scopeLogs: Array<{
          logRecords: Array<{
            body: { stringValue: string };
            attributes: Array<{ key: string; value: unknown }>;
          }>;
        }>;
      }>
    )[0]!.scopeLogs[0]!.logRecords;

    const connectedLog = logRecords.find((r) => r.body.stringValue === "federation.pwf3.session.connected");
    expect(connectedLog).toBeDefined();
    const connectedAttrs = new Map(connectedLog!.attributes.map((kv) => [kv.key, kv.value]));
    expect(connectedAttrs.get("peer")).toEqual({ stringValue: peerAlias });
    expect(connectedAttrs.get("peer.version")).toEqual({ stringValue: "1.6.33" });
    expect(connectedAttrs.get("peer.build.kind")).toEqual({ stringValue: "development" });
    expect(connectedAttrs.get("peer.build.commit")).toEqual({ stringValue: "bbbb444455556666" });

    const identityLog = logRecords.find((r) => r.body.stringValue === "federation.peer.identity");
    expect(identityLog).toBeDefined();
    const identityAttrs = new Map(identityLog!.attributes.map((kv) => [kv.key, kv.value]));
    expect(identityAttrs.get("peer")).toEqual({ stringValue: peerAlias });
    expect(identityAttrs.get("peer.build.commit")).toEqual({ stringValue: "cccc777788889999" });
    expect(identityAttrs.get("peer.build.detached_head")).toEqual({ boolValue: true });
  });

  it("handles PWF3 host_build_identity_v1 capability transitions once for gateway and client-only instances", () => {
    type RuntimeInternals = {
      localInstanceId?: string;
      gatewayInstanceId?: string;
      server?: object;
      application?: object;
      router?: {
        getConnection: (id: string) => {
          peerId: string;
          wireVersion: 3;
          capabilities: string[];
        } | undefined;
      };
      directory: OwnerDirectory;
      remotePeerDirectoriesBySource: Map<string, Map<string, FederationPeerSummary>>;
      remotePeerDirectory: Map<string, FederationPeerSummary>;
      remotePeerSources: Map<string, string>;
      broadcastPeerDirectory: (keys?: Iterable<string>) => void;
      peerSupportsHostBuild: (peerId: string) => boolean;
      reconcileRemotePeerDirectory: (options: {
        changedIds?: ReadonlySet<string>;
        changedSourcePeerId?: string;
        disconnectReason: string;
        storedById?: ReadonlyMap<string, FederationPeerSummary>;
      }) => void;
    };

    const makePeer = (
      id: string,
      capabilities: FederationPeerSummary["capabilities"],
      commitSha: string,
    ): FederationPeerSummary => ({
      id,
      label: id,
      role: "dual",
      status: "connected",
      capabilities,
      host: {
        appVersion: "1.6.33",
        build: { kind: "development", commitSha },
      },
    });

    // 1. Gateway/dual peer: upgraded PWF3 peer (connection caps predate host_build_identity_v1)
    //    forgets and re-broadcasts ONCE on upgrade, never on subsequent steady-state updates.
    const gatewayRuntime = new DesktopFederationRuntime() as unknown as RuntimeInternals;
    gatewayRuntime.localInstanceId = "local-gw";
    gatewayRuntime.server = {};
    gatewayRuntime.application = { refreshNative: () => {} };
    const upgradedPeerId = "peer-upgraded";
    const alreadyCapablePeerId = "peer-already-capable";
    const conns = new Map([
      [upgradedPeerId, { peerId: upgradedPeerId, wireVersion: 3 as const, capabilities: ["gateway_relay", "thread_navigation"] }],
      [alreadyCapablePeerId, {
        peerId: alreadyCapablePeerId,
        wireVersion: 3 as const,
        capabilities: ["gateway_relay", "thread_navigation", HOST_BUILD_IDENTITY_CAPABILITY],
      }],
    ]);
    gatewayRuntime.router = { getConnection: (id) => conns.get(id) };
    const forgetSpy = vi.spyOn(gatewayRuntime.directory, "forget");
    const broadcastSpy = vi.spyOn(gatewayRuntime, "broadcastPeerDirectory").mockImplementation(() => {});

    expect(gatewayRuntime.peerSupportsHostBuild(upgradedPeerId)).toBe(false);
    expect(gatewayRuntime.peerSupportsHostBuild(alreadyCapablePeerId)).toBe(true);

    // First PEER_DIR_DELTA from upgradedPeerId advertises host_build_identity_v1.
    gatewayRuntime.remotePeerDirectoriesBySource.set(
      upgradedPeerId,
      new Map([[upgradedPeerId, makePeer(upgradedPeerId, ["gateway_relay", HOST_BUILD_IDENTITY_CAPABILITY], "aaaa111122223333")]]),
    );
    gatewayRuntime.reconcileRemotePeerDirectory({
      changedIds: new Set([upgradedPeerId]),
      changedSourcePeerId: upgradedPeerId,
      disconnectReason: "gone",
      storedById: new Map(),
    });
    expect(gatewayRuntime.peerSupportsHostBuild(upgradedPeerId)).toBe(true);
    expect(forgetSpy).toHaveBeenCalledTimes(1);
    expect(forgetSpy).toHaveBeenCalledWith(upgradedPeerId);
    expect(broadcastSpy).toHaveBeenCalledTimes(1);
    expect(broadcastSpy).toHaveBeenCalledWith(undefined);

    // Subsequent steady-state PEER_DIR_DELTA for upgradedPeerId must NOT forget again.
    gatewayRuntime.remotePeerDirectoriesBySource.set(
      upgradedPeerId,
      new Map([[upgradedPeerId, makePeer(upgradedPeerId, ["gateway_relay", HOST_BUILD_IDENTITY_CAPABILITY], "bbbb444455556666")]]),
    );
    gatewayRuntime.reconcileRemotePeerDirectory({
      changedIds: new Set([upgradedPeerId]),
      changedSourcePeerId: upgradedPeerId,
      disconnectReason: "gone",
      storedById: new Map(),
    });
    expect(forgetSpy).toHaveBeenCalledTimes(1);

    // First PEER_DIR_DELTA from alreadyCapablePeerId must NOT trigger a redundant forget().
    gatewayRuntime.remotePeerDirectoriesBySource.set(
      alreadyCapablePeerId,
      new Map([[alreadyCapablePeerId, makePeer(alreadyCapablePeerId, ["gateway_relay", HOST_BUILD_IDENTITY_CAPABILITY], "cccc777788889999")]]),
    );
    gatewayRuntime.reconcileRemotePeerDirectory({
      changedIds: new Set([alreadyCapablePeerId]),
      changedSourcePeerId: alreadyCapablePeerId,
      disconnectReason: "gone",
      storedById: new Map(),
    });
    expect(forgetSpy).toHaveBeenCalledTimes(1);

    // 2. Client-only PWF3 instance (!this.server, with this.application):
    //    must re-broadcast its own row with host.build when gateway upgrades.
    const clientRuntime = new DesktopFederationRuntime() as unknown as RuntimeInternals;
    clientRuntime.localInstanceId = "local-client";
    clientRuntime.gatewayInstanceId = "gw-upgraded";
    clientRuntime.server = undefined;
    clientRuntime.application = { refreshNative: () => {} };
    clientRuntime.router = {
      getConnection: (id) =>
        id === "gw-upgraded"
          ? { peerId: "gw-upgraded", wireVersion: 3 as const, capabilities: ["thread_navigation"] }
          : undefined,
    };
    const clientForgetSpy = vi.spyOn(clientRuntime.directory, "forget");
    const clientBroadcastSpy = vi.spyOn(clientRuntime, "broadcastPeerDirectory").mockImplementation(() => {});

    clientRuntime.remotePeerDirectoriesBySource.set(
      "gw-upgraded",
      new Map([["gw-upgraded", makePeer("gw-upgraded", ["thread_navigation", HOST_BUILD_IDENTITY_CAPABILITY], "dddd000011112222")]]),
    );
    clientRuntime.reconcileRemotePeerDirectory({
      changedIds: new Set(["gw-upgraded"]),
      changedSourcePeerId: "gw-upgraded",
      disconnectReason: "gone",
      storedById: new Map(),
    });

    expect(clientRuntime.peerSupportsHostBuild("gw-upgraded")).toBe(true);
    expect(clientForgetSpy).toHaveBeenCalledTimes(1);
    expect(clientForgetSpy).toHaveBeenCalledWith("gw-upgraded");
    expect(clientBroadcastSpy).toHaveBeenCalledTimes(1);
    expect(clientBroadcastSpy).toHaveBeenCalledWith(undefined);
  });
});
