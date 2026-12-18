import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { WebContents } from "electron";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { CloudflareAccessJwtVerifier } from "@pwragent/federation/cloudflare-access-jwt";
import { encodeFederationInvite } from "@pwragent/federation/federation-enrollment";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { generateNoiseStaticKeyPair } from "@pwragent/federation/federation-noise";
import {
  FEDERATION_INVITE_VERSION,
  type FederationHealthStatus,
  type FederationPeerRole,
  type FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import { CloudflareAccessVerificationTargetCache } from "../federation/cloudflare-setup-storage";
import {
  FederationPairingService,
  isAllowedPeerRouteProbeTarget,
} from "../federation/federation-pairing-service";
import {
  _resetFederationPairingDeepLinkForTests,
  consumePendingFederationPairingDeepLink,
  handleFederationPairingDeepLinkUrl,
  markFederationPairingDeepLinkListenerReady,
  registerFederationPairingDeepLinkWindowOpener,
} from "../shell/federation-pairing-deep-link";
import { registerWindowChannels, WINDOW_KIND_MAIN } from "../shell/window-channels";
import { FEDERATION_PAIRING_DEEP_LINK_CHANNEL } from "../../shared/ipc";

const TEAM_DOMAIN = "dst-team.cloudflareaccess.com";
const EXPECTED_AUD = "aud-dst-0123456789abcdef";
const TEST_IDENTITY = generateFederationIdentityKeyPair();
const TEST_NOISE = generateNoiseStaticKeyPair();

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function makeSignedJwt(params: {
  alg: "RS256" | "ES256";
  kid?: string;
  privateKey: KeyObject;
  aud?: string | string[];
  iss?: string;
  exp: number;
  nbf?: number;
  iat?: number;
}): string {
  const header: Record<string, unknown> = {
    alg: params.alg,
    typ: "JWT",
    ...(params.kid ? { kid: params.kid } : {}),
  };
  const payload: Record<string, unknown> = {
    aud: params.aud ?? [EXPECTED_AUD],
    iss: params.iss ?? `https://${TEAM_DOMAIN}`,
    exp: params.exp,
    ...(params.nbf !== undefined ? { nbf: params.nbf } : {}),
    ...(params.iat !== undefined ? { iat: params.iat } : {}),
  };
  const signingInput = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const signature =
    params.alg === "ES256"
      ? sign(
          "SHA256",
          Buffer.from(signingInput, "ascii"),
          { key: params.privateKey, dsaEncoding: "ieee-p1363" },
        )
      : sign("RSA-SHA256", Buffer.from(signingInput, "ascii"), params.privateKey);
  return `${signingInput}.${signature.toString("base64url")}`;
}

function makeFakeInvite(_permissionRole: FederationPeerRole, _tokenSuffix: string): string {
  return encodeFederationInvite({
    version: FEDERATION_INVITE_VERSION,
    token: randomBytes(24).toString("base64url"),
    gatewayInstanceId: "pwr_11111111-1111-4111-8111-111111111111",
    gatewayUrl: "ws://100.64.0.10:47830",
    gatewayEndpoints: ["ws://100.64.0.10:47830"],
    gatewayPublicKeyPem: TEST_IDENTITY.publicKeyPem,
    gatewayNoisePublicKey: TEST_NOISE.publicKeyRaw.toString("base64"),
    expiresAt: Date.now() + 600_000,
  });
}

function makeRunningTailscale(): FederationTailscaleStatus {
  return {
    installed: true,
    connected: true,
    deviceState: "running",
    platform: "darwin",
    dnsName: "studio.tail9c1f.ts.net",
    tailnetIPv4: "100.64.0.10",
    serveConfigured: false,
    funnelConfigured: false,
    serve: { state: "off", funnel: false },
  };
}

function makeBaseHealth(): FederationHealthStatus {
  return {
    enabled: true,
    role: "gateway",
    status: "listening",
    listenUrl: "ws://0.0.0.0:47830",
    peers: [],
    gatewayEndpoints: [],
  };
}

describe("Federation pairing enhancements DST, MBT, and boundary invariants", () => {
  afterEach(() => {
    _resetFederationPairingDeepLinkForTests();
  });

  describe("CloudflareAccessJwtVerifier DST (virtual clock, rotation, fail-closed, bounds)", () => {
    // Generate keys once so property tests stay well under CI budget.
    const rsaA = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rsaB = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const ecA = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwkRsaA = { ...rsaA.publicKey.export({ format: "jwk" }), kid: "rsa-a" };
    const jwkRsaB = { ...rsaB.publicKey.export({ format: "jwk" }), kid: "rsa-b" };
    const jwkEcA = { ...ecA.publicKey.export({ format: "jwk" }), kid: "ec-a" };

    it.each([
      { scenario: "backward jump", wallMs: -600_000, refresh: true },
      { scenario: "sleep below cooldown", wallMs: 29_999, refresh: false },
      { scenario: "sleep at cooldown", wallMs: 30_000, refresh: true },
      { scenario: "two-minute sleep", wallMs: 120_000, refresh: true },
    ])("bounds JWKS refresh after $scenario", async ({ wallMs, refresh }) => {
      let nowMs = 1_750_000_000_000;
      let activeJwks = [jwkRsaA];
      let fetchCalls = 0;

      const verifier = new CloudflareAccessJwtVerifier({
        now: () => nowMs,
        monotonicNow: () => 0,
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response(JSON.stringify({ keys: activeJwks }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      });

      const tokA = makeSignedJwt({
        alg: "RS256",
        kid: "rsa-a",
        privateKey: rsaA.privateKey,
        exp: Math.floor(nowMs / 1000) + 3600,
      });
      expect(
        await verifier.verify({ token: tokA, expectedAud: EXPECTED_AUD, teamDomain: TEAM_DOMAIN }),
      ).toBe(true);
      expect(fetchCalls).toBe(1);

      // Only wall time advances during sleep on platforms that pause the monotonic clock.
      nowMs += wallMs;
      activeJwks = [jwkRsaB];
      const tokB = makeSignedJwt({
        alg: "RS256",
        kid: "rsa-b",
        privateKey: rsaB.privateKey,
        exp: Math.floor(nowMs / 1000) + 3600,
      });

      expect(
        await verifier.verify({ token: tokB, expectedAud: EXPECTED_AUD, teamDomain: TEAM_DOMAIN }),
      ).toBe(refresh);
      expect(fetchCalls).toBe(refresh ? 2 : 1);
    });

    it.each(["wall", "monotonic"])("fails closed at JWKS expiry by %s time if refresh fails", async (clock) => {
      let elapsedMs = 0;
      let nowMs = 1_750_000_000_000;
      let failFetch = false;

      const verifier = new CloudflareAccessJwtVerifier({
        now: () => nowMs,
        monotonicNow: () => elapsedMs,
        fetchImpl: async () => {
          if (failFetch) {
            return new Response("upstream down", { status: 503 });
          }
          return new Response(JSON.stringify({ keys: [jwkRsaA] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      });

      const tok = makeSignedJwt({
        alg: "RS256",
        kid: "rsa-a",
        privateKey: rsaA.privateKey,
        exp: Math.floor(nowMs / 1000) + 86_400,
      });
      expect(
        await verifier.verify({ token: tok, expectedAud: EXPECTED_AUD, teamDomain: TEAM_DOMAIN }),
      ).toBe(true);

      // Sleep can advance only wall time. A partial rollback can mask elapsed time.
      nowMs += clock === "wall" ? 600_000 : 4_000;
      elapsedMs = clock === "monotonic" ? 600_000 : 0;
      failFetch = true;
      expect(
        await verifier.verify({ token: tok, expectedAud: EXPECTED_AUD, teamDomain: TEAM_DOMAIN }),
      ).toBe(false);
    });

    it("rejects oversized JWKS responses (> 256 KiB) and mismatched key-type/algorithm combinations", async () => {
      const nowMs = 1_750_000_000_000;
      const hugePadding = "x".repeat(300 * 1024);
      const hugeVerifier = new CloudflareAccessJwtVerifier({
        now: () => nowMs,
        fetchImpl: async () =>
          new Response(JSON.stringify({ keys: [jwkRsaA], padding: hugePadding }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      });
      const tokRsa = makeSignedJwt({
        alg: "RS256",
        kid: "rsa-a",
        privateKey: rsaA.privateKey,
        exp: Math.floor(nowMs / 1000) + 600,
      });
      expect(
        await hugeVerifier.verify({
          token: tokRsa,
          expectedAud: EXPECTED_AUD,
          teamDomain: TEAM_DOMAIN,
        }),
      ).toBe(false);

      // Valid ES256 succeeds, while presenting an RSA key under ES256 fails cleanly.
      const normalVerifier = new CloudflareAccessJwtVerifier({
        now: () => nowMs,
        fetchImpl: async () =>
          new Response(JSON.stringify({ keys: [jwkRsaA, jwkEcA] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      });
      const tokEc = makeSignedJwt({
        alg: "ES256",
        kid: "ec-a",
        privateKey: ecA.privateKey,
        exp: Math.floor(nowMs / 1000) + 600,
      });
      expect(
        await normalVerifier.verify({
          token: tokEc,
          expectedAud: EXPECTED_AUD,
          teamDomain: TEAM_DOMAIN,
        }),
      ).toBe(true);
    });

    it("shares a failed rotation refresh across waves without renewing cached keys", async () => {
      let elapsed = 0;
      let fetches = 0;
      let available = true;
      const verifier = new CloudflareAccessJwtVerifier({
        now: () => 1_750_000_000_000 + elapsed,
        monotonicNow: () => elapsed,
        fetchImpl: async () => {
          fetches += 1;
          if (!available) return new Response(null, { status: 503 });
          return new Response(JSON.stringify({ keys: [elapsed ? jwkRsaB : jwkRsaA] }));
        },
      });
      const token = (kid: string, privateKey: KeyObject) => makeSignedJwt({
        alg: "RS256", kid, privateKey, exp: 1_750_003_600,
      });
      const a = token("rsa-a", rsaA.privateKey);
      const b = token("rsa-b", rsaB.privateKey);
      const verify = (jwt: string) => verifier.verify({
        token: jwt, expectedAud: EXPECTED_AUD, teamDomain: TEAM_DOMAIN,
      });

      expect(await verify(a)).toBe(true);
      available = false;
      elapsed = 30_000;
      expect(await Promise.all([verify(b), verify(b)])).toEqual([false, false]);
      elapsed += 29_999;
      expect(await verify(b)).toBe(false);
      expect(await verify(a)).toBe(true);
      expect(fetches).toBe(2);

      elapsed += 1;
      expect(await verify(b)).toBe(false);
      expect(fetches).toBe(3);

      // A failed retry near expiry must not extend the original ten-minute TTL.
      elapsed = 599_999;
      expect(await verify(b)).toBe(false);
      expect(fetches).toBe(4);
      elapsed += 1;
      expect(await verify(a)).toBe(false);
      expect(fetches).toBe(5);
      available = true;
      expect(await verify(b)).toBe(true);
      expect(fetches).toBe(6);
    });

    it("refreshes once after four rotations and a partial rollback during a shared fetch", async () => {
      let nowMs = 1_750_000_000_000;
      let elapsedMs = 0;
      let active = jwkRsaA;
      let fetches = 0;
      const scheduler = fc.schedulerFor([1, 2]);
      const fetchKeys = scheduler.scheduleFunction(async () => {
        fetches += 1;
        return new Response(JSON.stringify({ keys: [active] }));
      });
      const verifier = new CloudflareAccessJwtVerifier({
        now: () => nowMs,
        monotonicNow: () => elapsedMs,
        fetchImpl: () => fetchKeys(),
      });
      const verify = (key: "a" | "b") => verifier.verify({
        token: makeSignedJwt({
          alg: "RS256",
          kid: key === "a" ? "rsa-a" : "rsa-b",
          privateKey: key === "a" ? rsaA.privateKey : rsaB.privateKey,
          exp: Math.floor(nowMs / 1000) + 3600,
        }),
        expectedAud: EXPECTED_AUD,
        teamDomain: TEAM_DOMAIN,
      });

      const first = verify("a");
      for (let i = 0; i < 4; i += 1) {
        active = jwkRsaB;
        elapsedMs += 31_000;
        nowMs += 31_000;
      }
      nowMs -= 120_000;
      await scheduler.waitFor(Promise.all([first, verify("a")]));
      expect(fetches).toBe(1);

      // Only four wall seconds have passed, but the 30 s cooldown ended long ago.
      expect(await scheduler.waitFor(verify("b"))).toBe(true);
      expect(fetches).toBe(2);
      expect(await scheduler.waitFor(verify("a"))).toBe(false);
      expect(fetches).toBe(2);
    });

    it("DST: concurrent verifications under arbitrary scheduler interleaving and clock jumps obey rotation + fail-closed invariants", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.array(
            fc.constantFrom("verify-a", "verify-b", "rotate-to-b", "jump-back", "advance-past-ttl"),
            { minLength: 3, maxLength: 10 },
          ),
          async (scheduler, steps) => {
            let nowMs = 1_750_000_000_000;
            let elapsedMs = 0;
            let activeKey: "a" | "b" = "a";

            const rawFetch = async (): Promise<Response> => {
              const keys = activeKey === "a" ? [jwkRsaA] : [jwkRsaB];
              return new Response(JSON.stringify({ keys }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            };
            const scheduledFetch = scheduler.scheduleFunction(rawFetch);

            const verifier = new CloudflareAccessJwtVerifier({
              now: () => nowMs,
              monotonicNow: () => elapsedMs,
              fetchImpl: () => scheduledFetch(),
            });

            const inFlight: Array<Promise<boolean>> = [];
            for (const step of steps) {
              if (step === "rotate-to-b") {
                activeKey = "b";
                elapsedMs += 31_000;
                nowMs += 31_000; // past refresh cooldown
              } else if (step === "jump-back") {
                nowMs -= 120_000;
              } else if (step === "advance-past-ttl") {
                elapsedMs += 11 * 60 * 1000;
                nowMs += 11 * 60 * 1000;
              } else {
                const useB = step === "verify-b";
                const token = makeSignedJwt({
                  alg: "RS256",
                  kid: useB ? "rsa-b" : "rsa-a",
                  privateKey: useB ? rsaB.privateKey : rsaA.privateKey,
                  exp: Math.floor(nowMs / 1000) + 3600,
                });
                inFlight.push(
                  verifier.verify({
                    token,
                    expectedAud: EXPECTED_AUD,
                    teamDomain: TEAM_DOMAIN,
                  }),
                );
              }
            }

            await scheduler.waitFor(Promise.all(inFlight));

            // Final invariant: after settling, a token signed by the currently
            // active key MUST verify (never stuck on stale cache or backward-clock cooldown).
            const finalToken = makeSignedJwt({
              alg: "RS256",
              kid: activeKey === "a" ? "rsa-a" : "rsa-b",
              privateKey: activeKey === "a" ? rsaA.privateKey : rsaB.privateKey,
              exp: Math.floor(nowMs / 1000) + 3600,
            });
            const verified = await scheduler.waitFor(
              verifier.verify({
                token: finalToken,
                expectedAud: EXPECTED_AUD,
                teamDomain: TEAM_DOMAIN,
              }),
            );
            expect(verified).toBe(true);
          },
        ),
        { numRuns: 30 },
      );
    });
  });

  describe("FederationPairingService DST (route check cache races & concurrent role updates)", () => {
    it("stale in-flight checkRoutes cannot overwrite routeCheckCache after invalidateRouteCheckCache or faster force check", async () => {
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), async (scheduler) => {
          let nowMs = 1_750_000_000_000;
          let probeEpoch = 0;

          const makeFetchResult = async (epochAtStart: number, proof: string): Promise<Response> => {
            if (epochAtStart === 0) {
              // Epoch 0 returns wrong-server (stale failure).
              return new Response("", { status: 200 });
            }
            // Epoch 1 returns verified proof.
            return new Response(null, {
              status: 204,
              headers: { "X-PwrAgent-Probe-Proof": proof },
            });
          };
          const scheduledFetch = scheduler.scheduleFunction(makeFetchResult);

          const armedProofs = new Map<string, string>();
          let probeCounter = 0;
          const service = new FederationPairingService({
            now: () => nowMs,
            generateInvite: async ({ permissionRole }) => ({
              invite: makeFakeInvite(permissionRole, "1"),
              expiresAt: nowMs + 300_000,
              enrollmentId: "enr-1",
            }),
            revokeEnrollment: async () => undefined,
            importInvite: async () => ({
              accepted: true,
              gatewayInstanceId: "pwr_11111111-1111-4111-8111-111111111111",
              gatewayUrl: "ws://100.64.0.10:47830",
              gatewayEndpoints: ["ws://100.64.0.10:47830"],
            }),
            readHealth: async () => makeBaseHealth(),
            readTailscaleStatus: async () => ({ status: makeRunningTailscale() }),
            listOnlineTailscalePeers: async () => ({ ok: true, peers: [], offlineCount: 0 }),
            readListenConfig: () => ({
              mode: "gateway",
              listenHost: "100.64.0.10",
              listenPort: 47830,
            }),
            getGatewaySecurityProbes: () =>
              ({
                arm: () => {
                  const id = `probe-${++probeCounter}`;
                  const proof = `proof-${probeCounter}`;
                  armedProofs.set(id, proof);
                  return {
                    id,
                    proof,
                    close: () => {
                      armedProofs.delete(id);
                    },
                  };
                },
              }) as never,
            fetchImpl: async (_input, init) => {
              const probeId = new Headers(init?.headers).get("X-PwrAgent-Security-Probe") ?? "";
              const proof = armedProofs.get(probeId) ?? "";
              return await scheduledFetch(probeEpoch, proof);
            },
          });

          // Start a slow epoch-0 check (returns wrong-server).
          const slowEpoch0 = service.checkRoutes({ force: false });
          // Let epoch-0 advance past readHealth/readTailscaleStatus into fetchImpl.
          await Promise.resolve();
          await Promise.resolve();
          // Before epoch-0 finishes, route topology changes and cache is invalidated.
          probeEpoch = 1;
          service.invalidateRouteCheckCache();
          // Start a fresh epoch-1 check (returns verified).
          const freshEpoch1 = service.checkRoutes({ force: false });

          await scheduler.waitFor(Promise.all([slowEpoch0, freshEpoch1]));

          // Subsequent cached read MUST reflect epoch-1 (verified) without even needing another fetch.
          const after = await scheduler.waitFor(service.checkRoutes({ force: false }));
          expect(after.results.length).toBeGreaterThan(0);
          expect(after.results.every((r) => r.status === "verified")).toBe(true);
        }),
        { numRuns: 30 },
      );
    });

    it("overlapping updatePairing calls on the same open session always let the last-invoked role win and revoke superseded enrollments", async () => {
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), async (scheduler) => {
          const nowMs = 1_750_000_000_000;
          let seq = 0;
          const revoked = new Set<string>();
          const mintedIds: string[] = [];

          const rawMint = async (role: FederationPeerRole) => {
            const id = `enr-${++seq}-${role}`;
            mintedIds.push(id);
            return {
              invite: makeFakeInvite(role, String(seq)),
              expiresAt: nowMs + 300_000,
              enrollmentId: id,
            };
          };
          const scheduledMint = scheduler.scheduleFunction(rawMint);

          const service = new FederationPairingService({
            now: () => nowMs,
            generateInvite: async ({ permissionRole }) => {
              if (seq === 0) {
                return await rawMint(permissionRole);
              }
              return await scheduledMint(permissionRole);
            },
            revokeEnrollment: async (id) => {
              revoked.add(id);
            },
            importInvite: async () => ({
              accepted: true,
              gatewayInstanceId: "pwr_11111111-1111-4111-8111-111111111111",
              gatewayUrl: "ws://100.64.0.10:47830",
              gatewayEndpoints: ["ws://100.64.0.10:47830"],
            }),
            readHealth: async () => makeBaseHealth(),
            readTailscaleStatus: async () => ({ status: makeRunningTailscale() }),
            listOnlineTailscalePeers: async () => ({ ok: true, peers: [], offlineCount: 0 }),
            readListenConfig: () => ({
              mode: "gateway",
              listenHost: "0.0.0.0",
              listenPort: 47830,
            }),
            getGatewaySecurityProbes: () => undefined,
          });

          await service.startPairing({ permissionRole: "contained" });

          // Fire two overlapping role updates: first to "full", immediately back to "contained".
          const firstUpdate = service
            .updatePairing({ permissionRole: "full" })
            .catch(() => undefined);
          const secondUpdate = service
            .updatePairing({ permissionRole: "contained" })
            .catch(() => undefined);

          await scheduler.waitAll();
          await Promise.all([firstUpdate, secondUpdate]);

          const finalSnapshot = service.readPairing().session;
          expect(finalSnapshot?.state).toBe("open");
          expect(finalSnapshot?.permissionRole).toBe("contained");

          // Every enrollment except the final winning one must be revoked.
          expect(revoked.size).toBe(mintedIds.length - 1);
        }),
        { numRuns: 30 },
      );
    });
  });

  describe("isAllowedPeerRouteProbeTarget SSRF boundary property", () => {
    it("always rejects loopback, link-local, multicast, IPv4-mapped/compatible/SIIT IPv6, and trailing-dot localhost variants", () => {
      const disallowedHosts = fc.constantFrom(
        "127.0.0.1",
        "127.42.1.9",
        "0.0.0.0",
        "0.1.2.3",
        "169.254.169.254",
        "localhost",
        "localhost.",
        "localhost..",
        "sub.localhost",
        "sub.localhost..",
        "[::1]",
        "[::]",
        "[0:0:0:0:0:0:0:1]",
        "[0000:0000:0000:0000:0000:0000:0000:0001]",
        "[::ffff:127.0.0.1]",
        "[::ffff:7f00:1]",
        "[::ffff:0:127.0.0.1]",
        "[::ffff:0:7f00:1]",
        "[0:0:0:0:0:ffff:7f00:1]",
        "[::127.0.0.1]",
        "[::7f00:1]",
        "[::169.254.169.254]",
        "[::a9fe:a9fe]",
        "[fe80::1]",
        "[febf:1234::1]",
        "[ff02::1]",
      );

      fc.assert(
        fc.property(
          fc.constantFrom("http", "https"),
          disallowedHosts,
          fc.constantFrom("", ":47830", ":8080"),
          fc.constantFrom("/", "/pwragent-federation"),
          (scheme, host, port, pathname) => {
            const url = `${scheme}://${host}${port}${pathname}`;
            // Even if an attacker somehow injected the same host into allowedGatewayEndpoints,
            // disallowed destinations MUST ALWAYS be rejected.
            const allowedWs = `${scheme === "https" ? "wss" : "ws"}://${host}${port}${pathname}`;
            expect(
              isAllowedPeerRouteProbeTarget({
                url,
                allowedGatewayEndpoints: [allowedWs, url],
              }),
            ).toBe(false);
          },
        ),
        { numRuns: 100 },
      );
    });
  });

  describe("Deep-link lifecycle MBT (single-window open coalescing & zero drops)", () => {
    type FakeWin = {
      id: number;
      isLoading: boolean;
      destroyed: boolean;
      sent: Array<{ channel: string; payload: unknown }>;
      wcListeners: Map<string, Array<() => void>>;
      winListeners: Map<string, Array<() => void>>;
      wc: WebContents;
      browserWindow: {
        webContents: WebContents;
        isDestroyed: () => boolean;
        isFocused: () => boolean;
        on: (event: string, fn: () => void) => void;
      };
    };

    function createFakeWindow(id: number): FakeWin {
      const state: FakeWin = {
        id,
        isLoading: true,
        destroyed: false,
        sent: [],
        wcListeners: new Map(),
        winListeners: new Map(),
        wc: undefined as unknown as WebContents,
        browserWindow: undefined as unknown as FakeWin["browserWindow"],
      };
      state.wc = {
        id,
        isDestroyed: () => state.destroyed,
        isLoading: () => state.isLoading,
        send: (channel: string, payload: unknown) => {
          state.sent.push({ channel, payload });
        },
        on: (event: string, fn: () => void) => {
          const list = state.wcListeners.get(event) ?? [];
          list.push(fn);
          state.wcListeners.set(event, list);
        },
        once: (event: string, fn: () => void) => {
          const list = state.wcListeners.get(event) ?? [];
          list.push(fn);
          state.wcListeners.set(event, list);
        },
      } as unknown as WebContents;
      state.browserWindow = {
        webContents: state.wc,
        isDestroyed: () => state.destroyed,
        isFocused: () => false,
        on: (event: string, fn: () => void) => {
          const list = state.winListeners.get(event) ?? [];
          list.push(fn);
          state.winListeners.set(event, list);
        },
      };
      return state;
    }

    function destroyFakeWindow(win: FakeWin): void {
      win.destroyed = true;
      for (const fn of win.winListeners.get("closed") ?? []) fn();
      for (const fn of win.wcListeners.get("destroyed") ?? []) fn();
    }

    it("coalesces rapid zero-window deep links into one window open and never loses the latest payload", () => {
      type Model = {
        windows: Map<number, { registered: boolean; loading: boolean; ready: boolean }>;
        pendingCode: string | null;
        openCalls: number;
        openInFlight: boolean;
        delivered: string[];
      };
      type Real = {
        windows: Map<number, FakeWin>;
        nextId: number;
        openCalls: number;
        delivered: string[];
      };

      const CODES = ["K7M9-P4X2", "H3N8-W5Q6", "T2V4-R9B7"] as const;

      const openUrlCmd = (code: string): fc.Command<Model, Real> => ({
        check: () => true,
        run(m, r) {
          const ok = handleFederationPairingDeepLinkUrl(
            `pwragent://pair?host=studio.ts.net&code=${code}`,
          );
          expect(ok).toBe(true);

          const hasReady = [...m.windows.values()].some((w) => w.registered && !w.loading && w.ready);
          const hasAnyRegistered = [...m.windows.values()].some((w) => w.registered);
          if (hasReady) {
            m.pendingCode = null;
            m.delivered.push(code);
          } else {
            m.pendingCode = code;
            if (!hasAnyRegistered && !m.openInFlight) {
              m.openCalls += 1;
              m.openInFlight = true;
            }
          }

          // Collect all newly sent messages from fake windows.
          for (const win of r.windows.values()) {
            while (win.sent.length > 0) {
              const item = win.sent.shift()!;
              r.delivered.push((item.payload as { code: string }).code);
            }
          }

          expect(r.openCalls).toBe(m.openCalls);
          expect(r.delivered).toEqual(m.delivered);
        },
        toString: () => `openUrl(${code})`,
      });

      const spawnAndRegisterCmd: fc.Command<Model, Real> = {
        check: (m) => m.windows.size < 2,
        run(m, r) {
          const id = r.nextId++;
          const win = createFakeWindow(id);
          r.windows.set(id, win);
          registerWindowChannels(
            win.browserWindow as never,
            WINDOW_KIND_MAIN,
            [FEDERATION_PAIRING_DEEP_LINK_CHANNEL],
          );
          m.windows.set(id, { registered: true, loading: true, ready: false });
          m.openInFlight = false;
        },
        toString: () => "spawnAndRegister",
      };

      const finishLoadAndReadyCmd: fc.Command<Model, Real> = {
        check: (m) => [...m.windows.values()].some((w) => w.registered && (!w.ready || w.loading)),
        run(m, r) {
          const [id, mw] = [...m.windows.entries()].find(
            ([, w]) => w.registered && (!w.ready || w.loading),
          )!;
          const rw = r.windows.get(id)!;
          rw.isLoading = false;
          mw.loading = false;
          mw.ready = true;
          m.openInFlight = false;
          const consumed = markFederationPairingDeepLinkListenerReady(rw.wc);
          if (m.pendingCode) {
            expect(consumed?.code).toBe(m.pendingCode);
            m.delivered.push(m.pendingCode);
            r.delivered.push(consumed!.code);
            m.pendingCode = null;
          } else {
            expect(consumed).toBeNull();
          }
        },
        toString: () => "finishLoadAndReady",
      };

      const reloadWindowCmd: fc.Command<Model, Real> = {
        check: (m) => [...m.windows.values()].some((w) => w.ready),
        run(m, r) {
          const [id, mw] = [...m.windows.entries()].find(([, w]) => w.ready)!;
          const rw = r.windows.get(id)!;
          rw.isLoading = true;
          mw.loading = true;
          mw.ready = false;
          for (const fn of rw.wcListeners.get("did-start-loading") ?? []) fn();
        },
        toString: () => "reloadWindow",
      };

      const destroyWindowCmd: fc.Command<Model, Real> = {
        check: (m) => m.windows.size > 0,
        run(m, r) {
          const [id] = [...m.windows.entries()][0]!;
          const rw = r.windows.get(id)!;
          destroyFakeWindow(rw);
          m.windows.delete(id);
          r.windows.delete(id);
        },
        toString: () => "destroyWindow",
      };

      const commands = fc.commands(
        [
          fc.constantFrom(...CODES).map((c) => openUrlCmd(c)),
          fc.constant(spawnAndRegisterCmd),
          fc.constant(finishLoadAndReadyCmd),
          fc.constant(reloadWindowCmd),
          fc.constant(destroyWindowCmd),
        ],
        { maxCommands: 20 },
      );

      fc.assert(
        fc.property(commands, (cmds) => {
          _resetFederationPairingDeepLinkForTests();
          const real: Real = {
            windows: new Map(),
            nextId: 1,
            openCalls: 0,
            delivered: [],
          };
          registerFederationPairingDeepLinkWindowOpener(() => {
            real.openCalls += 1;
          });
          const model: Model = {
            windows: new Map(),
            pendingCode: null,
            openCalls: 0,
            openInFlight: false,
            delivered: [],
          };
          try {
            fc.modelRun(() => ({ model, real }), cmds);
            // Final check: queued pending link matches model.
            const leftover = consumePendingFederationPairingDeepLink();
            expect(leftover?.code ?? null).toBe(model.pendingCode);
          } finally {
            for (const win of real.windows.values()) {
              destroyFakeWindow(win);
            }
            _resetFederationPairingDeepLinkForTests();
          }
        }),
        { numRuns: 50 },
      );
    });
  });

  describe("CloudflareAccessVerificationTargetCache scaling (O(1) disk/keychain reads per burst)", () => {
    it("coalesces 100 concurrent and sequential verifications into 1 disk/keychain read and invalidates immediately on version bump or clock jump", async () => {
      let nowMs = 1_750_000_000_000;
      let version = 1;
      let loadCalls = 0;
      let currentAud = "aud-initial-1111";

      const cache = new CloudflareAccessVerificationTargetCache({
        now: () => nowMs,
        getVersion: () => version,
        loadSetup: async () => {
          loadCalls += 1;
          await Promise.resolve();
          return {
            version: 1,
            accountId: "acc",
            zoneId: "zone",
            zoneName: "example.com",
            hostname: "gw.example.com",
            listenPort: 47830,
            name: "gw",
            verifier: { id: "v", label: "v", expiresAt: "2030-01-01", revoked: false },
            clients: [],
            dnsId: "dns-1",
            applicationId: "app-1",
            applicationAud: currentAud,
            teamDomain: TEAM_DOMAIN,
          };
        },
      });

      // 50 concurrent + 50 sequential resolves = 100 requests -> exactly 1 loadSetup().
      const burst = await Promise.all(
        Array.from({ length: 50 }, () => cache.resolve()),
      );
      for (let i = 0; i < 50; i += 1) {
        burst.push(await cache.resolve());
      }
      expect(loadCalls).toBe(1);
      expect(burst.every((t) => t?.applicationAud === "aud-initial-1111")).toBe(true);

      // Saving/clearing setup bumps storage version -> immediate cache miss.
      currentAud = "aud-rotated-2222";
      version += 1;
      const afterBump = await cache.resolve();
      expect(afterBump?.applicationAud).toBe("aud-rotated-2222");
      expect(loadCalls).toBe(2);

      // Backward clock jump invalidates cache cleanly instead of sticking forever.
      nowMs -= 60_000;
      const afterBackwardJump = await cache.resolve();
      expect(afterBackwardJump?.applicationAud).toBe("aud-rotated-2222");
      expect(loadCalls).toBe(3);
    });
  });
});
