import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { generateFederationIdentityKeyPair } from "../federation-identity";
import { subprotocol } from "../pwf3-transport/ws-carrier";
import {
  FederationGatewayWebSocketServer,
  verifyDirectTailnetPhoneUpgrade,
} from "../federation-transport";
import {
  directHostHeaderMatches,
  directPhoneAddress,
  serveHostHeaderMatches,
} from "@pwragent/shared/contracts/phone-route";
import type { FederationTailscaleStatus } from "@pwragent/shared/contracts/federation";

describe("verifyDirectTailnetPhoneUpgrade matrix", () => {
  const baseParams = {
    remoteAddress: "100.64.10.2",
    localAddress: "100.64.10.1",
    headers: { host: "studio.example.ts.net" } as http.IncomingHttpHeaders,
    expectedHost: "studio.example.ts.net",
    expectedPort: 47830,
    allowedLocalTailnetIps: ["100.64.10.1", "fd7a:115c:a1e0::1"],
  };

  it.each([
    ["CGNAT IPv4 remote + bare Host (NWConnection)", {}, true],
    ["CGNAT IPv4 remote + host:port Host (URLSession/ws)", { headers: { host: "studio.example.ts.net:47830" } }, true],
    ["IPv4-mapped CGNAT remote + local", { remoteAddress: "::ffff:100.127.255.254", localAddress: "::ffff:100.64.10.1" }, true],
    ["Tailscale ULA IPv6 remote + local", { remoteAddress: "fd7a:115c:a1e0::9", localAddress: "fd7a:115c:a1e0::1" }, true],
    ["IPv4 literal expected host + bare Host", { expectedHost: "100.64.10.1", headers: { host: "100.64.10.1" } }, true],
    ["IPv4 literal expected host + host:port", { expectedHost: "100.64.10.1", headers: { host: "100.64.10.1:47830" } }, true],
    ["Uppercase Host header", { headers: { host: "STUDIO.EXAMPLE.TS.NET:47830" } }, true],
    // Rejected remote addresses
    ["Loopback IPv4 remote", { remoteAddress: "127.0.0.1" }, false],
    ["Loopback IPv6 remote", { remoteAddress: "::1" }, false],
    ["IPv4-mapped loopback remote", { remoteAddress: "::ffff:127.0.0.1" }, false],
    ["LAN 192.168 remote", { remoteAddress: "192.168.1.50" }, false],
    ["LAN 10.x remote", { remoteAddress: "10.0.0.2" }, false],
    ["Public IPv4 remote", { remoteAddress: "8.8.8.8" }, false],
    ["Out-of-range 100.63 remote", { remoteAddress: "100.63.255.254" }, false],
    ["Out-of-range 100.128 remote", { remoteAddress: "100.128.0.1" }, false],
    ["Link-local IPv6 remote", { remoteAddress: "fe80::1" }, false],
    ["Non-Tailscale ULA IPv6 remote", { remoteAddress: "fd00::1" }, false],
    ["Missing remote address", { remoteAddress: undefined }, false],
    // Rejected local addresses and self-dial
    ["Self-dial IPv4", { remoteAddress: "100.64.10.1", localAddress: "100.64.10.1" }, false],
    ["Self-dial IPv6", { remoteAddress: "fd7a:115c:a1e0::1", localAddress: "fd7a:115c:a1e0::1" }, false],
    ["Non-tailnet local loopback", { localAddress: "127.0.0.1" }, false],
    ["Non-tailnet local LAN", { localAddress: "192.168.1.10" }, false],
    ["Unlisted local tailnet IP", { localAddress: "100.64.10.99" }, false],
    ["Empty allowedLocalTailnetIps", { allowedLocalTailnetIps: [] }, false],
    ["Missing local address", { localAddress: undefined }, false],
    // Rejected Host headers
    ["Wrong Host", { headers: { host: "other.example.ts.net" } }, false],
    ["Wrong Host port", { headers: { host: "studio.example.ts.net:47831" } }, false],
    ["Missing Host header", { headers: {} }, false],
    // Rejected proxy / edge headers
    ["cf-connecting-ip header", { headers: { host: "studio.example.ts.net", "cf-connecting-ip": "1.2.3.4" } }, false],
    ["cf-access-jwt-assertion header", { headers: { host: "studio.example.ts.net", "cf-access-jwt-assertion": "jwt" } }, false],
    ["tailscale-user-login header", { headers: { host: "studio.example.ts.net", "tailscale-user-login": "a@b.com" } }, false],
    ["tailscale-funnel-request header", { headers: { host: "studio.example.ts.net", "tailscale-funnel-request": "?1" } }, false],
    ["forwarded header", { headers: { host: "studio.example.ts.net", forwarded: "for=100.64.10.2" } }, false],
    ["x-forwarded-for header", { headers: { host: "studio.example.ts.net", "x-forwarded-for": "100.64.10.2" } }, false],
    ["x-forwarded-host header", { headers: { host: "studio.example.ts.net", "x-forwarded-host": "studio.example.ts.net" } }, false],
    ["via header", { headers: { host: "studio.example.ts.net", via: "1.1 proxy" } }, false],
  ])("%s -> %s", (_label, overrides, expected) => {
    expect(verifyDirectTailnetPhoneUpgrade({ ...baseParams, ...overrides })).toBe(expected);
  });
});

describe("serveHostHeaderMatches vs directHostHeaderMatches", () => {
  it("enforces exact port on non-443 Serve while allowing bare or port on Direct", () => {
    expect(serveHostHeaderMatches("studio.example.ts.net", "studio.example.ts.net", 443)).toBe(true);
    expect(serveHostHeaderMatches("studio.example.ts.net:443", "studio.example.ts.net", 443)).toBe(true);
    expect(serveHostHeaderMatches("studio.example.ts.net:8443", "studio.example.ts.net", 443)).toBe(false);
    expect(serveHostHeaderMatches("studio.example.ts.net", "studio.example.ts.net", 8443)).toBe(false);
    expect(serveHostHeaderMatches("studio.example.ts.net:8443", "studio.example.ts.net", 8443)).toBe(true);

    expect(directHostHeaderMatches("studio.example.ts.net", "studio.example.ts.net", 47830)).toBe(true);
    expect(directHostHeaderMatches("studio.example.ts.net:47830", "studio.example.ts.net", 47830)).toBe(true);
    expect(directHostHeaderMatches("studio.example.ts.net:47831", "studio.example.ts.net", 47830)).toBe(false);
  });
});

describe("directPhoneAddress", () => {
  const runningTailscale: FederationTailscaleStatus = {
    platform: "darwin",
    appVariant: "standalone",
    deviceState: "running",
    installed: true,
    connected: true,
    dnsName: "studio.example.ts.net",
    magicDnsEnabled: true,
    tailnetIPv4: "100.64.10.1",
    tailnetIPv6: "fd7a:115c:a1e0::1",
    serveConfigured: false,
    funnelConfigured: false,
    serve: { state: "off", funnel: false },
  };

  it("prefers MagicDNS and falls back to tailnet IPv4 when MagicDNS is off or CLI is blocked", () => {
    expect(directPhoneAddress({
      mode: "gateway",
      listenHost: "0.0.0.0",
      listenPort: 47830,
      listenerRunning: true,
      status: runningTailscale,
    })).toEqual({
      ok: true,
      hostname: "studio.example.ts.net",
      port: 47830,
      tailnetIps: ["100.64.10.1", "fd7a:115c:a1e0::1"],
    });

    expect(directPhoneAddress({
      mode: "dual",
      listenHost: "100.64.10.1",
      listenPort: 47830,
      listenerRunning: true,
      status: { ...runningTailscale, magicDnsEnabled: false },
    })).toEqual({
      ok: true,
      hostname: "100.64.10.1",
      port: 47830,
      tailnetIps: ["100.64.10.1", "fd7a:115c:a1e0::1"],
    });

    expect(directPhoneAddress({
      mode: "gateway",
      listenHost: "0.0.0.0",
      listenPort: 47830,
      listenerRunning: true,
      status: {
        ...runningTailscale,
        deviceState: "cli-blocked",
        connected: false,
        dnsName: undefined,
      },
    })).toEqual({
      ok: true,
      hostname: "100.64.10.1",
      port: 47830,
      tailnetIps: ["100.64.10.1", "fd7a:115c:a1e0::1"],
    });
  });

  it("reports each prerequisite failure with explicit copy", () => {
    expect(directPhoneAddress({
      mode: "client",
      listenHost: "0.0.0.0",
      listenPort: 47830,
      listenerRunning: true,
      status: runningTailscale,
    })).toMatchObject({ ok: false, code: "mode-off", transient: false });

    expect(directPhoneAddress({
      mode: "gateway",
      listenHost: "127.0.0.1",
      listenPort: 47830,
      listenerRunning: true,
      status: runningTailscale,
    })).toMatchObject({ ok: false, code: "loopback-only", transient: false });

    expect(directPhoneAddress({
      mode: "gateway",
      listenHost: "192.168.1.5",
      listenPort: 47830,
      listenerRunning: true,
      status: runningTailscale,
    })).toMatchObject({ ok: false, code: "other-host", transient: false });

    expect(directPhoneAddress({
      mode: "gateway",
      listenHost: "0.0.0.0",
      listenPort: 47830,
      listenerRunning: false,
      status: runningTailscale,
    })).toMatchObject({ ok: false, code: "listener-off", transient: true });

    expect(directPhoneAddress({
      mode: "gateway",
      listenHost: "0.0.0.0",
      listenPort: 47831,
      listenerRunning: true,
      status: runningTailscale,
      savedHost: "studio.example.ts.net",
      savedPort: 47830,
    })).toMatchObject({ ok: false, code: "saved-port-changed", transient: false });

    // Review Finding 2: saved MagicDNS name survives cli-blocked without telling user to unlink.
    expect(directPhoneAddress({
      mode: "gateway",
      listenHost: "0.0.0.0",
      listenPort: 47830,
      listenerRunning: true,
      status: {
        ...runningTailscale,
        deviceState: "cli-blocked",
        connected: false,
        dnsName: undefined,
      },
      savedHost: "studio.example.ts.net",
      savedPort: 47830,
    })).toEqual({
      ok: true,
      hostname: "studio.example.ts.net",
      port: 47830,
      tailnetIps: ["100.64.10.1", "fd7a:115c:a1e0::1"],
    });

    // Review Finding 2: MagicDNS off explains MagicDNS instead of claiming a rename.
    expect(directPhoneAddress({
      mode: "gateway",
      listenHost: "0.0.0.0",
      listenPort: 47830,
      listenerRunning: true,
      status: { ...runningTailscale, magicDnsEnabled: false },
      savedHost: "studio.example.ts.net",
      savedPort: 47830,
    })).toEqual({
      ok: false,
      code: "magic-dns-off",
      transient: false,
      detail: "MagicDNS is off, so iPhones can’t find studio.example.ts.net. Turn it on in your tailnet’s DNS settings.",
    });

    // Genuine MagicDNS rename still reports saved-name-changed.
    expect(directPhoneAddress({
      mode: "gateway",
      listenHost: "0.0.0.0",
      listenPort: 47830,
      listenerRunning: true,
      status: { ...runningTailscale, dnsName: "renamed.example.ts.net" },
      savedHost: "studio.example.ts.net",
      savedPort: 47830,
    })).toMatchObject({ ok: false, code: "saved-name-changed", transient: false });
  });
});

describe("FederationGatewayWebSocketServer.closeCloudflareConnections isolation", () => {
  let server: FederationGatewayWebSocketServer | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it("closes a Cloudflare phone route while leaving Tailscale Direct and Serve attached", async () => {
    const keys = generateFederationIdentityKeyPair();
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_isolation",
      host: "127.0.0.1",
      port: 0,
      gatewayPrivateKeyPem: keys.privateKeyPem,
      gatewayPublicKeyPem: keys.publicKeyPem,
      store: {
        upsertPeer: vi.fn(),
        getPeer: vi.fn(),
        createEnrollment: vi.fn(),
        findMatchingPendingEnrollment: vi.fn(),
        markEnrollmentUsed: vi.fn(),
        appendAudit: vi.fn(),
      },
      verifyCloudflareAccessAssertion: async () => true,
    });
    await server.start();
    const makeOptions = (controller: AbortController) => ({
      signal: controller.signal,
      origin: "https://studio.example.ts.net",
      host: {
        id: "host_1",
        key: { publicKey: Buffer.alloc(32, 1), privateKey: Buffer.alloc(32, 2) },
      },
      pins: () => [],
      invite: () => undefined,
      approve: async () => {},
      candidate: () => {},
      open: async () => ({}),
    }) as never;

    const directController = new AbortController();
    const directAttached = server.attachPhone("studio.example.ts.net", makeOptions(directController), {
      kind: "tailscale-direct",
      port: 47830,
      ready: async () => ({ ok: true, localTailnetIps: ["100.64.10.1"] }),
    });
    server.closeCloudflareConnections();
    expect(directAttached()).toBe(true);
    directController.abort();
    expect(directAttached()).toBe(false);

    const serveController = new AbortController();
    const serveAttached = server.attachPhone("studio.example.ts.net", makeOptions(serveController), {
      kind: "tailscale-serve",
      port: 443,
      ready: async () => true,
    });
    server.closeCloudflareConnections();
    expect(serveAttached()).toBe(true);
    serveController.abort();
    expect(serveAttached()).toBe(false);

    const cfController = new AbortController();
    const cfAttached = server.attachPhone("gateway.example.com", makeOptions(cfController), { kind: "cloudflare" });
    expect(cfAttached()).toBe(true);
    server.closeCloudflareConnections();
    expect(cfAttached()).toBe(false);
    cfController.abort();
  });

  // Review Finding 9: real server upgrade admission and rejection for Direct over tailnet.
  it("admits a valid Direct over tailnet upgrade with 101 and rejects LAN, loopback, and wrong local address with 403", async () => {
    const keys = generateFederationIdentityKeyPair();
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_direct_upgrade",
      host: "127.0.0.1",
      port: 0,
      gatewayPrivateKeyPem: keys.privateKeyPem,
      gatewayPublicKeyPem: keys.publicKeyPem,
      store: {
        upsertPeer: vi.fn(),
        getPeer: vi.fn(),
        createEnrollment: vi.fn(),
        findMatchingPendingEnrollment: vi.fn(),
        markEnrollmentUsed: vi.fn(),
        appendAudit: vi.fn(),
      },
    });
    const started = await server.start();
    const controller = new AbortController();
    const rawHttpServer = (server as unknown as { httpServer: http.Server }).httpServer;
    let fakeRemote = "100.64.10.2";
    let fakeLocal = "100.64.10.1";
    rawHttpServer.prependListener("connection", (socket: net.Socket) => {
      Object.defineProperty(socket, "remoteAddress", { value: fakeRemote, configurable: true });
      Object.defineProperty(socket, "localAddress", { value: fakeLocal, configurable: true });
    });

    server.attachPhone("studio.example.ts.net", {
      signal: controller.signal,
      origin: "null",
      identity: {
        id: "host_direct",
        key: Buffer.alloc(32, 1),
        sign: () => Buffer.alloc(64, 3),
      },
      local: {
        pairing: () => true,
        observe: () => {},
        pins: () => [],
        subscribe: () => () => {},
      },
      services: new Map(),
      handle: async () => new Uint8Array(),
      closed: () => {},
    } as never, {
      kind: "tailscale-direct",
      port: started.port,
      ready: async () => ({ ok: true, localTailnetIps: ["100.64.10.1"] }),
    });

    const dial = (hostHeader: string) => new Promise<{ statusCode: number }>((resolve) => {
      const ws = new WebSocket(`${started.url}/v3/fed/ws`, subprotocol, {
        headers: {
          host: hostHeader,
          "x-pwragent-device": "1",
        },
      });
      ws.once("open", () => {
        ws.terminate();
        resolve({ statusCode: 101 });
      });
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve({ statusCode: res.statusCode ?? 0 });
      });
      ws.once("error", () => {
        // Handled by unexpected-response for HTTP 403 rejections.
      });
    });

    try {
      // Valid tailnet peer with bare Host (NWConnection) and host:port Host both get 101.
      fakeRemote = "100.64.10.2";
      fakeLocal = "100.64.10.1";
      expect(await dial("studio.example.ts.net")).toEqual({ statusCode: 101 });
      expect(await dial(`studio.example.ts.net:${started.port}`)).toEqual({ statusCode: 101 });

      // LAN peer gets 403.
      fakeRemote = "192.168.1.50";
      fakeLocal = "100.64.10.1";
      expect(await dial("studio.example.ts.net")).toEqual({ statusCode: 403 });

      // Loopback peer gets 403.
      fakeRemote = "127.0.0.1";
      fakeLocal = "100.64.10.1";
      expect(await dial("studio.example.ts.net")).toEqual({ statusCode: 403 });

      // Wrong local address gets 403.
      fakeRemote = "100.64.10.2";
      fakeLocal = "192.168.1.10";
      expect(await dial("studio.example.ts.net")).toEqual({ statusCode: 403 });
    } finally {
      controller.abort();
    }
  });

  // Scaling audit: invalid LAN/loopback/wrong-Host floods must short-circuit BEFORE invoking async Tailscale CLI readiness.
  it("short-circuits rejected Direct upgrades before calling ready() across repeated attempts", async () => {
    const keys = generateFederationIdentityKeyPair();
    server = new FederationGatewayWebSocketServer({
      gatewayInstanceId: "gateway_direct_scaling",
      host: "127.0.0.1",
      port: 0,
      gatewayPrivateKeyPem: keys.privateKeyPem,
      gatewayPublicKeyPem: keys.publicKeyPem,
      store: {
        upsertPeer: vi.fn(),
        getPeer: vi.fn(),
        createEnrollment: vi.fn(),
        findMatchingPendingEnrollment: vi.fn(),
        markEnrollmentUsed: vi.fn(),
        appendAudit: vi.fn(),
      },
    });
    const started = await server.start();
    const controller = new AbortController();
    const ready = vi.fn(async () => ({ ok: true, localTailnetIps: ["100.64.10.1"] }));
    server.attachPhone("studio.example.ts.net", {
      signal: controller.signal,
      origin: "null",
      identity: { id: "host_scale", key: Buffer.alloc(32, 1), sign: () => Buffer.alloc(64, 3) },
      local: { pairing: () => false, observe: () => {}, pins: () => [], subscribe: () => () => {} },
      services: new Map(),
      handle: async () => new Uint8Array(),
      closed: () => {},
    } as never, {
      kind: "tailscale-direct",
      port: started.port,
      ready,
    });

    const dialRejected = (headers: Record<string, string>) => new Promise<number>((resolve) => {
      const ws = new WebSocket(`${started.url}/v3/fed/ws`, subprotocol, { headers });
      ws.once("unexpected-response", (_req, res) => { res.resume(); resolve(res.statusCode ?? 0); });
      ws.once("error", () => {});
    });

    try {
      const attempts = Array.from({ length: 24 }, (_, idx) =>
        dialRejected({
          host: idx % 2 === 0 ? "studio.example.ts.net" : "evil.example.com",
          "x-pwragent-device": "1",
          ...(idx % 3 === 0 ? { "x-forwarded-for": "100.64.10.2" } : {}),
        }),
      );
      const statuses = await Promise.all(attempts);
      expect(statuses.every(code => code === 403)).toBe(true);
      expect(ready).toHaveBeenCalledTimes(0);
    } finally {
      controller.abort();
    }
  });
});
