import { generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FEDERATION_CAPABILITIES,
  FEDERATION_PROTOCOL_VERSION,
  HOST_BUILD_IDENTITY_CAPABILITY,
  MAX_FEDERATION_APP_VERSION_LENGTH,
  MAX_FEDERATION_BUILD_BRANCH_LENGTH,
  sanitizeFederationAppVersion,
  sanitizeFederationBuildInfo,
  sanitizeFederationHostInfo,
  type FederationBuildInfo,
  type FederationHealthStatus,
  type FederationHostInfo,
  type FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import { OwnerDirectory, type DirectoryRow } from "@pwragent/owner-core/owner-directory";
import {
  authenticateFederationReconnect,
  buildFederationProofMessage,
} from "@pwragent/federation/federation-enrollment";
import {
  PeerDirectoryPublisher,
  peerRow,
  readDelta,
} from "@pwragent/federation/pwf3-navigation/directory";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { directorySummary, nativeEntry } from "../federation/pwf3-directory";
import { Pwf3ObservabilityHub } from "../federation/pwf3-observability";
import { createSimulatedClock, dstRunCount } from "./helpers/dst-kit";

type IdentityVariant =
  | { kind: "packaged"; version: string }
  | { kind: "dev-branch"; version: string; sha: string; branch: string }
  | { kind: "dev-detached"; version: string; sha: string }
  | { kind: "older-host-no-build"; version: string }
  | { kind: "older-no-host" };

function toHostInfo(variant: IdentityVariant): FederationHostInfo | undefined {
  switch (variant.kind) {
    case "packaged":
      return { appVersion: variant.version, hostname: "host.local", build: { kind: "packaged" } };
    case "dev-branch":
      return {
        appVersion: variant.version,
        hostname: "host.local",
        build: { kind: "development", commitSha: variant.sha, branch: variant.branch },
      };
    case "dev-detached":
      return {
        appVersion: variant.version,
        hostname: "host.local",
        build: { kind: "development", commitSha: variant.sha, detachedHead: true },
      };
    case "older-host-no-build":
      return { appVersion: variant.version, hostname: "host.local" };
    case "older-no-host":
      return undefined;
  }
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

const identityVariantArb: fc.Arbitrary<IdentityVariant> = fc.oneof(
  fc.record({
    kind: fc.constant("packaged" as const),
    version: fc.constantFrom("1.6.33", "1.6.34"),
  }),
  fc.record({
    kind: fc.constant("dev-branch" as const),
    version: fc.constantFrom("1.6.33", "1.6.34"),
    sha: fc.constantFrom("aaaa111122223333", "bbbb444455556666", "cccc777788889999"),
    branch: fc.constantFrom("main", "feat/private-branch-alpha", "fix/detached-test"),
  }),
  fc.record({
    kind: fc.constant("dev-detached" as const),
    version: fc.constantFrom("1.6.33", "1.6.34"),
    sha: fc.constantFrom("dddd000011112222", "eeee333344445555"),
  }),
  fc.record({
    kind: fc.constant("older-host-no-build" as const),
    version: fc.constantFrom("1.6.20", "1.6.32"),
  }),
  fc.constant({ kind: "older-no-host" as const }),
);

type OtlpCmd =
  | { type: "toggleOtlp"; enabled: boolean; port: number }
  | { type: "pwf3Connect"; peer: string; identity: IdentityVariant }
  | { type: "pwf3Disconnect"; peer: string }
  | { type: "legacyConnect"; peer: string; identity: IdentityVariant }
  | { type: "legacyDisconnect"; peer: string }
  | { type: "dirUpdate"; peer: string; identity: IdentityVariant }
  | { type: "frame"; peer: string }
  | { type: "clockStep"; deltaMs: number }
  | { type: "flush" };

const peerIdArb = fc.constantFrom("peer-dst-alpha", "peer-dst-beta");

const otlpCmdArb: fc.Arbitrary<OtlpCmd> = fc.oneof(
  fc.record({
    type: fc.constant("toggleOtlp" as const),
    enabled: fc.boolean(),
    port: fc.constantFrom(4318, 18889),
  }),
  fc.record({ type: fc.constant("pwf3Connect" as const), peer: peerIdArb, identity: identityVariantArb }),
  fc.record({ type: fc.constant("pwf3Disconnect" as const), peer: peerIdArb }),
  fc.record({ type: fc.constant("legacyConnect" as const), peer: peerIdArb, identity: identityVariantArb }),
  fc.record({ type: fc.constant("legacyDisconnect" as const), peer: peerIdArb }),
  fc.record({ type: fc.constant("dirUpdate" as const), peer: peerIdArb, identity: identityVariantArb }),
  fc.record({ type: fc.constant("frame" as const), peer: peerIdArb }),
  fc.record({ type: fc.constant("clockStep" as const), deltaMs: fc.constantFrom(-5_000, 0, 1_000, 30_000) }),
  fc.constant({ type: "flush" as const }),
);

describe("federation build diagnostics DST, MBT, and scaling audit", () => {
  it("sanitization is idempotent, bounded, and strips control chars, paths, and credentials", () => {
    const hostileStringArb = fc.oneof(
      fc.string({ minLength: 0, maxLength: 160 }),
      fc.constantFrom(
        "/Users/operator/repo",
        "~/private",
        "feat/../escape",
        "1.6.33\nInjected: true",
        "feat/ghp_secret123",
        "fix/sk-secret123",
        "HEAD",
        "   ",
        "a".repeat(200),
      ),
    );
    const rawBuildArb = fc.record({
      kind: fc.oneof(fc.constant("packaged"), fc.constant("development"), fc.string({ maxLength: 16 })),
      commitSha: fc.option(hostileStringArb, { nil: undefined }),
      branch: fc.option(hostileStringArb, { nil: undefined }),
      detachedHead: fc.option(fc.boolean(), { nil: undefined }),
      appPath: fc.option(hostileStringArb, { nil: undefined }),
      checkoutPath: fc.option(hostileStringArb, { nil: undefined }),
    });

    fc.assert(
      fc.property(hostileStringArb, rawBuildArb, (rawVersion, rawBuild) => {
        const cleanVersion = sanitizeFederationAppVersion(rawVersion);
        if (cleanVersion !== undefined) {
          expect(cleanVersion.length).toBeLessThanOrEqual(MAX_FEDERATION_APP_VERSION_LENGTH);
          expect(cleanVersion).not.toMatch(/[\r\n\x00-\x1F\x7F]/);
          expect(sanitizeFederationAppVersion(cleanVersion)).toBe(cleanVersion);
        }

        const cleanBuild = sanitizeFederationBuildInfo(rawBuild);
        expect(sanitizeFederationBuildInfo(cleanBuild)).toEqual(cleanBuild);
        if (cleanBuild) {
          expect("appPath" in cleanBuild).toBe(false);
          expect("checkoutPath" in cleanBuild).toBe(false);
          if (cleanBuild.kind === "packaged") {
            expect(cleanBuild).toEqual({ kind: "packaged" });
          } else {
            if (cleanBuild.commitSha !== undefined) {
              expect(cleanBuild.commitSha).toMatch(/^[0-9a-f]{7,64}$/);
            }
            if (cleanBuild.detachedHead) {
              expect(cleanBuild.branch).toBeUndefined();
            }
            if (cleanBuild.branch !== undefined) {
              expect(cleanBuild.branch.length).toBeLessThanOrEqual(MAX_FEDERATION_BUILD_BRANCH_LENGTH);
              expect(cleanBuild.branch).toMatch(/^[A-Za-z0-9._/-]+$/);
              expect(cleanBuild.branch.startsWith("/")).toBe(false);
              expect(cleanBuild.branch.includes("..")).toBe(false);
            }
          }
        }

        const cleanHost = sanitizeFederationHostInfo({
          appVersion: rawVersion,
          build: rawBuild as unknown as FederationBuildInfo,
        });
        expect(cleanHost?.appVersion).toBe(cleanVersion);
        expect(cleanHost?.build).toEqual(cleanBuild);
      }),
      { numRuns: dstRunCount(40) },
    );
  });

  // Pinned counterexample caught by DST audit: connecting while OTLP is disabled
  // must not suppress federation.peer.identity after OTLP is later enabled.
  it("emits remote peer build identity after OTLP is enabled post-connect (regression)", async () => {
    const sentLogs: Array<Record<string, unknown>> = [];
    const clock = createSimulatedClock();
    try {
      const hub = new Pwf3ObservabilityHub({
        now: clock.now,
        otlpFetch: async (url, init) => {
          if (url.endsWith("/v1/logs")) sentLogs.push(JSON.parse(init?.body ?? "{}"));
          return { ok: true, status: 200 };
        },
        readPeerIdentity: () => ({
          appVersion: "1.6.33",
          build: { kind: "development", commitSha: "aaaa111122223333", branch: "feat/private" },
        }),
      });
      hub.start({ appVersion: "1.6.33", build: { kind: "packaged" } });

      // Peer connects while OTLP is disabled.
      const { session, abort } = makeFakeSession("peer-post-enable");
      hub.observeSession(session, "outgoing");

      // Operator enables OTLP live, then a directory update arrives for the peer.
      await hub.configureOtlp({ otlpEnabled: true, otlpEndpoint: "http://127.0.0.1:4318" });
      hub.recordPeerIdentity({
        peerId: "peer-post-enable",
        protocol: "pwf3",
        appVersion: "1.6.33",
        build: { kind: "development", commitSha: "aaaa111122223333", branch: "feat/private" },
      });
      await hub.configureOtlp({ flushNow: true });
      abort();
      hub.stop();

      const bodies = sentLogs.flatMap((payload) =>
        (payload.resourceLogs as Array<{ scopeLogs: Array<{ logRecords: Array<{ body: { stringValue: string } }> }> }>)
          .flatMap((rl) => rl.scopeLogs.flatMap((sl) => sl.logRecords.map((r) => r.body.stringValue))),
      );
      expect(bodies).toContain("federation.peer.identity");
      expect(JSON.stringify(sentLogs)).not.toContain("feat/private");
    } finally {
      clock.restore();
    }
  });

  it("DST: OTLP lifecycle events, toggles, replacements, and clock jumps preserve privacy and deduplication", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(otlpCmdArb, { minLength: 4, maxLength: 20, size: "max" }),
        async (commands) => {
          const clock = createSimulatedClock();
          const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
          const activePwf3 = new Map<string, () => void>();
          const knownIdentity = new Map<string, { appVersion?: string; build?: FederationBuildInfo }>();
          const hub = new Pwf3ObservabilityHub({
            now: clock.now,
            otlpFetch: async (url, init) => {
              sent.push({ url, body: JSON.parse(init?.body ?? "{}") });
              return { ok: true, status: 200 };
            },
            readPeerIdentity: (peerId) => knownIdentity.get(peerId),
          });
          hub.start({
            appVersion: "1.6.33",
            build: { kind: "development", commitSha: "ffff111122223333", branch: "feat/local-secret" },
          });

          try {
            for (const cmd of commands) {
              switch (cmd.type) {
                case "toggleOtlp":
                  await hub.configureOtlp(
                    cmd.enabled
                      ? { otlpEnabled: true, otlpEndpoint: `http://127.0.0.1:${cmd.port}` }
                      : { otlpEnabled: false },
                  );
                  break;
                case "pwf3Connect": {
                  const host = toHostInfo(cmd.identity);
                  if (host) knownIdentity.set(cmd.peer, { appVersion: host.appVersion, build: host.build });
                  else knownIdentity.delete(cmd.peer);
                  const { session, abort } = makeFakeSession(cmd.peer);
                  activePwf3.get(cmd.peer)?.();
                  activePwf3.set(cmd.peer, abort);
                  hub.observeSession(session, "outgoing");
                  break;
                }
                case "pwf3Disconnect":
                  activePwf3.get(cmd.peer)?.();
                  activePwf3.delete(cmd.peer);
                  break;
                case "legacyConnect": {
                  const host = toHostInfo(cmd.identity);
                  if (host) knownIdentity.set(cmd.peer, { appVersion: host.appVersion, build: host.build });
                  else knownIdentity.delete(cmd.peer);
                  hub.recordLegacySessionConnected({
                    peerId: cmd.peer,
                    direction: "incoming",
                    appVersion: host?.appVersion,
                    build: host?.build,
                  });
                  break;
                }
                case "legacyDisconnect":
                  hub.recordLegacySessionDisconnected({ peerId: cmd.peer, direction: "incoming" });
                  break;
                case "dirUpdate": {
                  const host = toHostInfo(cmd.identity);
                  if (host) knownIdentity.set(cmd.peer, { appVersion: host.appVersion, build: host.build });
                  else knownIdentity.delete(cmd.peer);
                  hub.recordPeerIdentity({
                    peerId: cmd.peer,
                    protocol: activePwf3.has(cmd.peer) ? "pwf3" : "relayed",
                    appVersion: host?.appVersion,
                    build: host?.build,
                  });
                  break;
                }
                case "frame":
                  hub.recordLegacyTransfer({
                    peerId: cmd.peer,
                    direction: "sent",
                    wireBytes: 128,
                    frameType: "request",
                  });
                  break;
                case "clockStep":
                  clock.jump(cmd.deltaMs);
                  break;
                case "flush":
                  await hub.configureOtlp({ flushNow: true });
                  break;
              }
            }
            await hub.configureOtlp({ flushNow: true });
            const health: FederationHealthStatus = {
              enabled: true,
              role: "dual",
              status: "listening",
              peers: [...knownIdentity.entries()].map(([id, ident]) => ({
                id,
                label: id,
                role: "client",
                status: "connected",
                capabilities: [HOST_BUILD_IDENTITY_CAPABILITY],
                host: { appVersion: ident.appVersion, build: ident.build },
              })),
            };
            const snap = hub.snapshotTelemetry({ health, localAppVersion: "1.6.33" });

            // Privacy: no branch names or raw peer IDs ever leak into OTLP payloads.
            const serialized = JSON.stringify(sent);
            expect(serialized).not.toContain("feat/local-secret");
            expect(serialized).not.toContain("feat/private-branch-alpha");
            expect(serialized).not.toContain("fix/detached-test");
            expect(serialized).not.toContain("peer-dst-alpha");
            expect(serialized).not.toContain("peer-dst-beta");

            // Alias consistency: every reported otlpPeer is bounded and matches peer-N or other.
            for (const peer of snap.peers) {
              if (peer.otlpPeer !== undefined) {
                expect(peer.otlpPeer).toMatch(/^(peer-\d+|other)$/);
              }
            }
          } finally {
            for (const abort of activePwf3.values()) abort();
            hub.stop();
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(10) },
    );
  });

  it("MBT: legacy reconnect and PWF3 replacement sequences never retain stale build metadata", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const peerId = "peer-mbt-1";
    const gatewayInstanceId = "gateway-mbt";
    const ownerDir = new OwnerDirectory();

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            via: fc.constantFrom("legacy-reconnect" as const, "pwf3-self" as const),
            identity: identityVariantArb,
          }),
          { minLength: 2, maxLength: 10, size: "max" },
        ),
        (steps) => {
          let stored: FederationPeerSummary & { pinnedPublicKeyPem: string } = {
            id: peerId,
            label: "Peer MBT",
            role: "client",
            status: "disconnected",
            capabilities: [...FEDERATION_CAPABILITIES],
            pinnedPublicKeyPem: publicKeyPem,
          };
          const store = {
            getPeer: (id: string) => (id === peerId ? stored : undefined),
            upsertPeer: ({ peer }: { peer: FederationPeerSummary & { pinnedPublicKeyPem?: string } }) => {
              stored = { ...peer, pinnedPublicKeyPem: peer.pinnedPublicKeyPem ?? stored.pinnedPublicKeyPem };
            },
          };

          for (const [idx, step] of steps.entries()) {
            const host = toHostInfo(step.identity);
            const expectedBuild = host?.build;
            if (step.via === "legacy-reconnect") {
              const nonce = `nonce-${idx}`;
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
              const decision = authenticateFederationReconnect({
                store: store as unknown as Parameters<typeof authenticateFederationReconnect>[0]["store"],
                gatewayInstanceId,
                peerInstanceId: peerId,
                protocolVersion: FEDERATION_PROTOCOL_VERSION,
                nonce,
                requestedCapabilities: [HOST_BUILD_IDENTITY_CAPABILITY],
                signatureBase64,
                host,
                now: 1_700_000_000_000 + idx,
              });
              expect(decision.accepted).toBe(true);
              if (decision.accepted) {
                expect(decision.peer.host?.build).toEqual(expectedBuild);
              }
            } else if (host !== undefined) {
              const advertised: FederationPeerSummary = {
                id: peerId,
                label: "Peer MBT",
                role: "client",
                status: "connected",
                capabilities: [HOST_BUILD_IDENTITY_CAPABILITY],
                host,
              };
              const resolved = ownerDir.resolve(
                peerId,
                stored,
                advertised,
                { capabilities: [HOST_BUILD_IDENTITY_CAPABILITY] },
                { self: true, label: () => "Peer MBT", role: () => "client", live: () => true, version: 3 },
              );
              expect(resolved?.host?.build).toEqual(expectedBuild);
            }
          }
        },
      ),
      { numRuns: dstRunCount(10) },
    );
  });

  it("scaling probe: PWF3 cohort encoding stays O(1) per cohort across subscribers and linear in peers", () => {
    const sizes = [8, 16, 32] as const;
    const perPeerDeltaBytes: number[] = [];

    for (const peerCount of sizes) {
      const rows: DirectoryRow[] = Array.from({ length: peerCount }, (_, i) => ({
        peer: {
          id: `peer-scale-${i}`,
          label: `Peer ${i}`,
          role: "client",
          status: "connected",
          capabilities: [HOST_BUILD_IDENTITY_CAPABILITY],
          host: {
            appVersion: "1.6.33",
            platform: "darwin",
            build: i % 2 === 0
              ? { kind: "packaged" }
              : { kind: "development", commitSha: "a".repeat(40), branch: `feat/branch-${i}` },
          },
        },
        features: 0x1a9n,
        profiles: new Map([[1, 2]]),
      }));

      // Verify WeakMap projection caching returns the exact same object per cohort.
      const withBuild1 = rows.map((r) => nativeEntry(r, { includeHostBuild: true }));
      const withBuild2 = rows.map((r) => nativeEntry(r, { includeHostBuild: true }));
      const withoutBuild1 = rows.map((r) => nativeEntry(r, { includeHostBuild: false }));
      const withoutBuild2 = rows.map((r) => nativeEntry(r, { includeHostBuild: false }));
      for (let i = 0; i < peerCount; i += 1) {
        expect(withBuild1[i]).toBe(withBuild2[i]);
        expect(withoutBuild1[i]).toBe(withoutBuild2[i]);
        expect(withBuild1[i]).not.toBe(withoutBuild1[i]);
      }

      // 8 subscribers per cohort share 1 encoded CBOR buffer per cohort (2 total, not 16).
      const encodedWithBuild = new Map<string, Uint8Array>();
      const encodedWithoutBuild = new Map<string, Uint8Array>();
      let withBuildBytes = 0;
      let withoutBuildBytes = 0;
      for (let sub = 0; sub < 8; sub += 1) {
        const pubNew = new PeerDirectoryPublisher(1n);
        pubNew.subscribe((payload) => {
          withBuildBytes = payload.length;
          // Newer cohort decodes all build entries cleanly.
          const decoded = readDelta(payload);
          expect(decoded.upserts.length).toBe(peerCount);
          expect(directorySummary(decoded.upserts[1]!).host?.build?.kind).toBe("development");
        });
        pubNew.publish(withBuild1, [], encodedWithBuild, true);

        const pubOld = new PeerDirectoryPublisher(1n);
        pubOld.subscribe((payload) => {
          withoutBuildBytes = payload.length;
          const decoded = readDelta(payload);
          for (const entry of decoded.upserts) {
            expect(entry.desktop?.host?.build).toBeUndefined();
            const wire = peerRow(entry) as Map<number, unknown>;
            const hostMap = (wire.get(6) as Map<number, unknown>).get(13) as Map<number, unknown>;
            expect(hostMap.has(14)).toBe(false);
          }
        });
        pubOld.publish(withoutBuild1, [], encodedWithoutBuild, true);
      }
      expect(encodedWithBuild.size).toBe(1);
      expect(encodedWithoutBuild.size).toBe(1);
      perPeerDeltaBytes.push((withBuildBytes - withoutBuildBytes) / peerCount);
    }

    // Per-peer CBOR build overhead stays constant (linear total growth, never quadratic).
    for (const overhead of perPeerDeltaBytes) {
      expect(overhead).toBeGreaterThan(0);
      expect(overhead).toBeLessThanOrEqual(80);
    }
  });
});
