import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { CloudflareOriginProbes } from "@pwragent/federation/cloudflare-origin-probes";
import {
  encodeFederationInvite,
  type FederationInvitePayload,
} from "@pwragent/federation/federation-enrollment";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { generateNoiseStaticKeyPair } from "@pwragent/federation/federation-noise";
import {
  FederationPairingSessions,
  PAIRING_CLOSED_HEADER,
  PAIRING_CLOSED_HEADER_VALUE,
} from "@pwragent/federation/federation-pairing";
import {
  FEDERATION_INVITE_VERSION,
  type FederationHealthStatus,
  type FederationInstanceId,
  type FederationPairClaimProgressEvent,
  type FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import {
  classifyRouteProbeFailure,
  FederationPairingService,
} from "../federation/federation-pairing-service";
import { FederationTailscaleService } from "../federation/federation-tailscale";
import { expectProcessFanoutBudget } from "./fixtures/process-fanout-budget";

const FAST_KDF = { N: 1024, r: 8, p: 1 };

function makeInvitePayload(): FederationInvitePayload {
  const gatewayId =
    "pwr_11111111-1111-4111-8111-111111111111" as FederationInstanceId;
  const identity = generateFederationIdentityKeyPair();
  const noise = generateNoiseStaticKeyPair();
  return {
    version: FEDERATION_INVITE_VERSION,
    token: randomBytes(24).toString("base64url"),
    gatewayInstanceId: gatewayId,
    gatewayPublicKeyPem: identity.publicKeyPem,
    gatewayNoisePublicKey: noise.publicKeyRaw.toString("base64"),
    gatewayUrl: "ws://100.64.0.9:47830",
    gatewayEndpoints: ["ws://100.64.0.9:47830"],
    expiresAt: Date.now() + 300_000,
  };
}

function makeRunningTailscaleStatus(): FederationTailscaleStatus {
  return {
    installed: true,
    connected: true,
    version: "1.96.4",
    deviceState: "running",
    platform: "darwin",
    dnsName: "mac-studio.tail4f2a.ts.net",
    hostName: "mac-studio",
    tailnetName: "example-tailnet",
    magicDnsSuffix: "tail4f2a.ts.net",
    tailnetIPv4: "100.64.0.9",
    addressSource: "cli",
    magicDnsEnabled: true,
    httpsCertificatesEnabled: true,
    serveConfigured: true,
    funnelConfigured: true,
    gatewayUrl: "wss://mac-studio.tail4f2a.ts.net/pwragent-federation",
    serve: { state: "on", proxyPort: 47830, funnel: true },
  };
}

function makeBaseHealth(
  overrides: Partial<FederationHealthStatus> = {},
): FederationHealthStatus {
  return {
    enabled: true,
    role: "gateway",
    status: "listening",
    listenUrl: "ws://0.0.0.0:47830",
    peers: [],
    gatewayEndpoints: [],
    ...overrides,
  };
}

describe("FederationPairingService & Tailscale listOnlinePeers", () => {
  it("listOnlinePeers reads online peers on demand without exposing keys, logins, or tags", async () => {
    const runCommand = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({
        BackendState: "Running",
        Self: {
          Online: true,
          HostName: "my-laptop",
          DNSName: "my-laptop.tail4f2a.ts.net.",
          TailscaleIPs: ["100.64.0.2"],
        },
        CurrentTailnet: {
          Name: "example-tailnet",
          MagicDNSSuffix: "tail4f2a.ts.net",
        },
        Peer: {
          "nodekey:secret1": {
            Online: true,
            HostName: "mac-studio",
            DNSName: "mac-studio.tail4f2a.ts.net.",
            TailscaleIPs: ["100.64.0.9", "fd7a:115c:a1e0::9"],
            OS: "macOS",
            UserID: 12345,
            Tags: ["tag:prod"],
            ExitNode: true,
          },
          "nodekey:secret2": {
            Online: false,
            HostName: "offline-box",
            DNSName: "offline-box.tail4f2a.ts.net.",
            TailscaleIPs: ["100.64.0.10"],
            OS: "linux",
          },
        },
      }),
      stderr: "",
    });

    const tailscale = new FederationTailscaleService({
      platform: "darwin",
      discoverCommand: async () => ({
        command: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        source: "app-bundle",
        version: "1.96.4",
      }),
      runCommand,
      collectInterfaceAddresses: () => [],
      detectAppVariant: async () => "standalone",
    });

    const res = await tailscale.listOnlinePeers();
    expect(runCommand).toHaveBeenCalledWith(
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      ["status", "--json"],
    );
    expect(res).toEqual({
      ok: true,
      tailnetName: "example-tailnet",
      magicDnsSuffix: "tail4f2a.ts.net",
      offlineCount: 1,
      peers: [
        {
          hostName: "mac-studio",
          dnsName: "mac-studio.tail4f2a.ts.net",
          ipv4: "100.64.0.9",
          os: "macOS",
        },
      ],
    });
  });

  it("caps candidate hello probes at <= 16 desktop-first peers (<= 32 requests), skips mobile probing, coalesces single-flight, and sorts showingCode first", async () => {
    const probedUrls: string[] = [];
    const peers = [
      {
        hostName: "iphone-16",
        dnsName: "iphone-16.tail4f2a.ts.net",
        ipv4: "100.64.1.1",
        os: "iOS",
      },
      ...Array.from({ length: 24 }, (_, idx) => ({
        hostName: `dev-box-${String(idx).padStart(2, "0")}`,
        dnsName: `dev-box-${String(idx).padStart(2, "0")}.tail4f2a.ts.net`,
        ipv4: `100.64.2.${idx + 1}`,
        os: idx % 2 === 0 ? "macOS" : "linux",
      })),
    ];

    let inFlight = 0;
    let peakConcurrency = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      inFlight += 1;
      peakConcurrency = Math.max(peakConcurrency, inFlight);
      probedUrls.push(url);
      await Promise.resolve();
      inFlight -= 1;
      if (url.includes("dev-box-05")) {
        return new Response(JSON.stringify({ v: 1, open: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("", {
        status: 404,
        headers: { [PAIRING_CLOSED_HEADER]: PAIRING_CLOSED_HEADER_VALUE },
      });
    });

    const listOnlineTailscalePeers = vi.fn(async () => ({
      ok: true as const,
      tailnetName: "example-tailnet",
      magicDnsSuffix: "tail4f2a.ts.net",
      offlineCount: 3,
      peers,
    }));

    const service = new FederationPairingService({
      generateInvite: async () => ({
        invite: encodeFederationInvite(makeInvitePayload()),
        expiresAt: Date.now() + 300_000,
        enrollmentId: "e-1",
      }),
      revokeEnrollment: async () => undefined,
      importInvite: async () => ({
        accepted: true,
        gatewayInstanceId:
          "pwr_11111111-1111-4111-8111-111111111111" as FederationInstanceId,
        gatewayUrl: "ws://100.64.0.9:47830",
        gatewayEndpoints: ["ws://100.64.0.9:47830"],
      }),
      readHealth: async () => makeBaseHealth(),
      readTailscaleStatus: async () => ({
        status: makeRunningTailscaleStatus(),
      }),
      listOnlineTailscalePeers,
      readListenConfig: () => ({
        mode: "disabled",
        listenHost: "127.0.0.1",
        listenPort: 47830,
      }),
      getGatewaySecurityProbes: () => undefined,
      fetchImpl,
    });

    // Overlapping calls share one single-flight run.
    const [resA, resB] = await Promise.all([
      service.listPairCandidates(),
      service.listPairCandidates(),
    ]);
    expect(listOnlineTailscalePeers).toHaveBeenCalledTimes(1);
    expect(resA).toEqual(resB);

    // Budget: <= 16 peers probed, <= 32 HTTP hello requests, mobile skipped from probing but still listed.
    expect(probedUrls.length).toBeLessThanOrEqual(32);
    expect(probedUrls.some((url) => url.includes("iphone-16"))).toBe(false);
    expect(resA.candidates.some((c) => c.hostName === "iphone-16")).toBe(true);
    expect(resA.candidates[0]?.hostName).toBe("dev-box-05");
    expect(resA.candidates[0]?.showingCode).toBe(true);
    expect(resA.offlineCount).toBe(3);

    expectProcessFanoutBudget({
      scenario: "federation-pair-candidates-25-peers",
      note: "25 Tailscale peers (1 mobile skipped + 24 desktop, capped at 16 probed x 2 routes, 2 overlapping single-flight calls)",
      counts: {
        helloProbes: probedUrls.length,
        peakConcurrency,
        tailscaleSpawns: listOnlineTailscalePeers.mock.calls.length,
      },
    });
  });

  it("checkRoutes probes Direct DNS, Direct IPv4, Direct LAN, and Serve (never Funnel), caches 60s, and classifies verified/wrong-server/not-answering", async () => {
    let clock = 1_700_000_000_000;
    const probes = new CloudflareOriginProbes();
    const calls: string[] = [];

    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(url);
      const headerId =
        (init?.headers as Record<string, string> | undefined)?.[
          "X-PwrAgent-Security-Probe"
        ];
      if (url.includes("100.64.0.9")) {
        const proof = probes.observe({
          headers: { "x-pwragent-security-probe": headerId },
        } as unknown as IncomingMessage);
        return new Response(null, {
          status: 204,
          headers: proof ? { "X-PwrAgent-Probe-Proof": proof } : {},
        });
      }
      if (url.includes("192.168.1.42")) {
        return new Response("other app", { status: 200 });
      }
      if (url.includes("https://mac-studio")) {
        throw new Error("ERR_TLS_CERT_ALTNAME_INVALID");
      }
      throw new Error("connect ECONNREFUSED");
    });

    const service = new FederationPairingService({
      now: () => clock,
      generateInvite: async () => ({
        invite: encodeFederationInvite(makeInvitePayload()),
        expiresAt: clock + 300_000,
        enrollmentId: "e-1",
      }),
      revokeEnrollment: async () => undefined,
      importInvite: async () => ({
        accepted: true,
        gatewayInstanceId:
          "pwr_11111111-1111-4111-8111-111111111111" as FederationInstanceId,
        gatewayUrl: "ws://100.64.0.9:47830",
        gatewayEndpoints: ["ws://100.64.0.9:47830"],
      }),
      readHealth: async () => makeBaseHealth(),
      readTailscaleStatus: async () => ({
        status: makeRunningTailscaleStatus(),
        advertisedEndpointsPreview: [
          "wss://mac-studio.tail4f2a.ts.net/pwragent-federation",
          "ws://100.64.0.9:47830",
          "ws://192.168.1.42:47830",
        ],
      }),
      listOnlineTailscalePeers: async () => ({
        ok: false,
        deviceState: "not-installed",
      }),
      readListenConfig: () => ({
        mode: "gateway",
        listenHost: "0.0.0.0",
        listenPort: 47830,
      }),
      getGatewaySecurityProbes: () => probes,
      fetchImpl,
    });

    const first = await service.checkRoutes();
    expect(calls).toHaveLength(4);
    expect(first.results.find((r) => r.kind === "direct-ipv4")?.status).toBe(
      "verified",
    );
    expect(first.results.find((r) => r.kind === "direct-lan")?.status).toBe(
      "wrong-server",
    );
    expect(first.results.find((r) => r.kind === "serve")).toMatchObject({
      status: "not-answering",
      reason: "tls",
    });
    expect(first.results.find((r) => r.kind === "direct-dns")).toMatchObject({
      status: "not-answering",
      reason: "refused",
    });

    // Cached within 60 s.
    const coldRouteProbes = calls.length;
    clock += 30_000;
    await service.checkRoutes();
    const warmRouteProbes = calls.length - coldRouteProbes;
    expect(warmRouteProbes).toBe(0);

    // Force bypasses cache.
    await service.checkRoutes({ force: true });
    const forcedRouteProbes = calls.length - coldRouteProbes - warmRouteProbes;
    expect(forcedRouteProbes).toBe(4);

    expectProcessFanoutBudget({
      scenario: "federation-route-check-gateway",
      note: "Gateway route probe across Direct DNS, Direct IPv4, Direct LAN, and Serve (never Funnel): cold + 30s cached warm + forced refresh",
      counts: {
        coldRouteProbes,
        forcedRouteProbes,
        warmRouteProbes,
      },
    });
  });

  it("claimPairing streams progress events, completes handshake against coordinator, and reports enrolled-not-connected when WS stays failed", async () => {
    const invite = makeInvitePayload();
    const coordinator = new FederationPairingSessions({ kdf: FAST_KDF });
    const started = coordinator.start({
      invite,
      permissionRole: "contained",
    });
    const progressEvents: FederationPairClaimProgressEvent[] = [];

    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") {
        const res = coordinator.handleHello();
        return new Response(res.body ? JSON.stringify(res.body) : "", {
          status: res.status,
          headers: res.headers,
        });
      }
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      const res = url.endsWith("/start")
        ? coordinator.handleStart({ body: parsedBody, remoteAddress: "100.64.0.2" })
        : await coordinator.handleClaim({
            body: parsedBody,
            remoteAddress: "100.64.0.2",
          });
      return new Response(res.body ? JSON.stringify(res.body) : "", {
        status: res.status,
        headers: res.headers,
      });
    });

    let imported = false;
    const service = new FederationPairingService({
      generateInvite: async () => ({
        invite: encodeFederationInvite(invite),
        expiresAt: Date.now() + 300_000,
        enrollmentId: "e-1",
      }),
      revokeEnrollment: async () => undefined,
      importInvite: async () => {
        imported = true;
        return {
          accepted: true,
          gatewayInstanceId: invite.gatewayInstanceId,
          gatewayUrl: invite.gatewayUrl,
          gatewayEndpoints: [invite.gatewayUrl],
        };
      },
      readHealth: async () =>
        makeBaseHealth({
          enabled: true,
          role: "client",
          status: "connecting",
          gatewayEndpoints: [
            {
              url: invite.gatewayUrl,
              state: "failed",
              lastError: "Connection timed out",
            },
          ],
        }),
      readTailscaleStatus: async () => ({
        status: makeRunningTailscaleStatus(),
      }),
      listOnlineTailscalePeers: async () => ({
        ok: false,
        deviceState: "not-installed",
      }),
      readListenConfig: () => ({
        mode: "disabled",
        listenHost: "127.0.0.1",
        listenPort: 47830,
      }),
      getGatewaySecurityProbes: () => undefined,
      fetchImpl,
      connectWaitMs: 60,
      connectPollMs: 20,
      onClaimProgress: (evt) => progressEvents.push(evt),
    });

    const outcome = await service.claimPairing({
      target: { address: "100.64.0.9:47830" },
      code: started.session.formattedCode,
      claimId: "claim-1",
    });

    expect(imported).toBe(true);
    expect(progressEvents.map((e) => e.stage)).toEqual([
      "found",
      "code-accepted",
      "connecting",
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      result: "enrolled-not-connected",
      gatewayInstanceId: invite.gatewayInstanceId,
      helloReachedHost: true,
    });
    coordinator.dispose();
  });

  it("classifies route probe failure causes accurately", () => {
    expect(classifyRouteProbeFailure(new Error("AbortError: timeout"))).toBe("timeout");
    expect(classifyRouteProbeFailure(new Error("UNABLE_TO_VERIFY_LEAF_SIGNATURE"))).toBe("tls");
    expect(classifyRouteProbeFailure(new Error("connect ECONNREFUSED 127.0.0.1:47830"))).toBe("refused");
    expect(classifyRouteProbeFailure(new Error("unexpected socket drop"))).toBe("error");
  });
});
