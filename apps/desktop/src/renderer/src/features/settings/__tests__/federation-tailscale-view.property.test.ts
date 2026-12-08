import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  FederationTailscaleDeviceState,
  FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import type { DesktopFederationMode } from "@pwragent/shared/contracts/settings";
import {
  attributeActiveConnections,
  classifyGatewayEndpoint,
  directRouteView,
  funnelRouteView,
  normalizeObservedIpAddress,
  routeCheckView,
  serveRouteView,
  tailscaleDeviceNotice,
  tailscaleExampleDnsSuffix,
  tailscaleSectionChip,
} from "../federation-tailscale-view";

const DEVICE_STATES: FederationTailscaleDeviceState[] = [
  "not-installed",
  "cli-blocked",
  "stopped",
  "starting",
  "needs-login",
  "needs-approval",
  "running",
  "unknown",
];

const MODES: DesktopFederationMode[] = ["disabled", "gateway", "client", "dual"];

describe("federation-tailscale-view properties", () => {
  it("keeps header chip, route views, and Funnel disclosure consistent across all states", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...DEVICE_STATES),
        fc.constantFrom(...MODES),
        fc.constantFrom("0.0.0.0", "127.0.0.1", "192.168.1.10", "100.120.240.52"),
        fc.constantFrom("off", "on", "stale-port") as fc.Arbitrary<"off" | "on" | "stale-port">,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (
          deviceState,
          mode,
          listenHost,
          serveState,
          funnelOn,
          hasInterfaceIp,
          magicDnsEnabled,
          httpsCertificatesEnabled,
          funnelAllowed,
          operatorRequired,
        ) => {
          const connected = deviceState === "running";
          const effectiveServeState = connected ? serveState : "off";
          const effectiveFunnel = effectiveServeState !== "off" && funnelOn;
          // Deliberately allow stale tailnetIPv4 on disconnected states too, to
          // prove the view model never falsely marks Direct active when Tailscale
          // is stopped, signed out, starting, or unapproved.
          const tailnetIPv4 =
            connected || hasInterfaceIp ? "100.120.240.52" : undefined;
          const dnsName = connected && magicDnsEnabled ? "studio.tail.ts.net" : undefined;
          const status: FederationTailscaleStatus = {
            installed: deviceState !== "not-installed",
            connected,
            deviceState,
            platform: "linux",
            ...(dnsName ? { dnsName, gatewayUrl: `wss://${dnsName}/pwragent-federation` } : {}),
            ...(tailnetIPv4 ? { tailnetIPv4 } : {}),
            magicDnsEnabled,
            httpsCertificatesEnabled,
            funnelAllowed,
            ...(connected && operatorRequired ? { operatorRequired: true } : {}),
            serveConfigured: effectiveServeState !== "off",
            funnelConfigured: effectiveFunnel,
            serve: {
              state: effectiveServeState,
              ...(effectiveServeState !== "off"
                ? { proxyPort: effectiveServeState === "stale-port" ? 47_831 : 47_830 }
                : {}),
              funnel: effectiveFunnel,
            },
          };

          const chip = tailscaleSectionChip({
            status,
            mode,
            listenHost,
            loading: false,
          });
          const direct = directRouteView({
            status,
            listenHost,
            listenPort: 47_830,
            advertisedEndpointsPinned: false,
          });
          const serve = serveRouteView({ status, listenPort: 47_830 });
          const funnel = funnelRouteView({ status });

          // Disconnected device states must never report Direct active even if a
          // stale interface IP was present.
          if (deviceState !== "running" && deviceState !== "cli-blocked") {
            expect(direct.active).toBe(false);
            expect(chip.label.includes("Direct")).toBe(false);
          }

          // Gateway chip never claims Direct/Serve/Funnel unless the route row agrees.
          if (mode === "gateway" || mode === "dual") {
            expect(chip.label.includes("Direct")).toBe(direct.active);
            expect(chip.label.includes("Funnel")).toBe(serve.active && effectiveFunnel);
            expect(chip.label.includes("Serve")).toBe(serve.active && !effectiveFunnel);
          }

          // Direct never shows MagicDNS or HTTPS prerequisite errors.
          expect(direct.stateText).not.toMatch(/HTTPS|DNS settings/i);

          // Funnel disclosure is always locked open while Funnel is active.
          expect(funnel.lockedOpen).toBe(connected && effectiveFunnel);

          // Linux operator refusal always surfaces remediation in the Funnel panel
          // whenever Funnel is active or Funnel prerequisites pass.
          if (
            connected
            && operatorRequired
            && (effectiveFunnel || (magicDnsEnabled && httpsCertificatesEnabled && funnelAllowed))
          ) {
            expect(funnel.showOperatorNotice).toBe(true);
          }

          // Running devices never raise a top-level device blocker notice.
          if (deviceState === "running") {
            expect(tailscaleDeviceNotice(status, mode)).toBeUndefined();
          } else {
            expect(tailscaleDeviceNotice(status, mode)).toBeDefined();
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("never interpolates display tailnetName into example DNS suffixes", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("alice@gmail.com", "Example Tailnet", "org.github", "my team"),
        fc.option(fc.constantFrom("tail9c1f.ts.net", ".tail9c1f.ts.net.", "bad suffix@x"), {
          nil: undefined,
        }),
        fc.option(fc.constantFrom("studio.tail9c1f.ts.net", "box.example.ts.net"), {
          nil: undefined,
        }),
        (tailnetName, magicDnsSuffix, dnsName) => {
          const suffix = tailscaleExampleDnsSuffix({
            installed: true,
            connected: true,
            deviceState: "running",
            platform: "darwin",
            tailnetName,
            ...(magicDnsSuffix ? { magicDnsSuffix } : {}),
            ...(dnsName ? { dnsName } : {}),
            serveConfigured: false,
            funnelConfigured: false,
            serve: { state: "off", funnel: false },
          });
          expect(suffix).toMatch(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i);
          expect(suffix).not.toContain("@");
          expect(suffix).not.toContain(" ");
        },
      ),
      { numRuns: 100 },
    );
  });

  it("classifies gateway endpoints accurately by network class", () => {
    expect(classifyGatewayEndpoint("ws://studio.tail1234.ts.net:47830")).toBe("Tailnet");
    expect(classifyGatewayEndpoint("ws://100.120.240.52:47830")).toBe("Tailnet");
    expect(classifyGatewayEndpoint("ws://[fd7a:115c:a1e0::1]:47830")).toBe("Tailnet");
    expect(classifyGatewayEndpoint("ws://192.168.1.42:47830")).toBe("Local network");
    expect(classifyGatewayEndpoint("ws://studio.local:47830")).toBe("Local network");
    expect(classifyGatewayEndpoint("ssh://alice@studio?forward=127.0.0.1:47830")).toBe("SSH");
    expect(
      classifyGatewayEndpoint(
        "wss://pwragent.example.com",
        "wss://pwragent.example.com",
      ),
    ).toBe("Cloudflare");
    expect(classifyGatewayEndpoint("wss://relay.example.org")).toBe("Other");
  });

  it("attributes incoming connections accurately across CGNAT, Tailscale ULA, RFC 1918, link-local, ULA, loopback, ::ffff:, and proxy via headers", () => {
    expect(normalizeObservedIpAddress("[::ffff:100.64.0.9]:51234")).toBe("100.64.0.9");
    expect(normalizeObservedIpAddress("[fd7a:115c:a1e0::1]:47830")).toBe("fd7a:115c:a1e0::1");

    const attributed = attributeActiveConnections({
      peers: [
        { id: "p-serve", label: "MacBook Pro", role: "client", status: "connected", capabilities: [] },
        { id: "p-funnel", label: "Travel Air", role: "client", status: "connected", capabilities: [] },
        { id: "p-cf", label: "CF Client", role: "client", status: "connected", capabilities: [] },
        { id: "p-ts4", label: "Tailnet v4", role: "client", status: "connected", capabilities: [] },
        { id: "p-ts6", label: "Tailnet v6", role: "client", status: "connected", capabilities: [] },
        { id: "p-lan", label: "Office LAN", role: "client", status: "connected", capabilities: [] },
        { id: "p-local", label: "Same Host Profile", role: "client", status: "connected", capabilities: [] },
      ] as never,
      activeConnections: [
        { peerId: "p-serve", direction: "incoming", remoteAddress: "127.0.0.1:41000", via: "tailscale-serve" },
        { peerId: "p-funnel", direction: "incoming", remoteAddress: "127.0.0.1:41001", via: "tailscale-funnel" },
        { peerId: "p-cf", direction: "incoming", remoteAddress: "127.0.0.1:41002", via: "cloudflare-tunnel" },
        { peerId: "p-ts4", direction: "incoming", remoteAddress: "[::ffff:100.101.7.23]:52000" },
        { peerId: "p-ts6", direction: "incoming", remoteAddress: "[fd7a:115c:a1e0::42]:52001" },
        { peerId: "p-lan", direction: "incoming", remoteAddress: "192.168.1.42:52002" },
        // Bare loopback without `via` is ignored (another profile on this computer).
        { peerId: "p-local", direction: "incoming", remoteAddress: "127.0.0.1:52003" },
        // Outgoing connections are ignored.
        { peerId: "p-ts4", direction: "outgoing", remoteAddress: "100.64.0.1:47830" },
      ],
    });

    expect(attributed.map((entry) => [entry.peerId, entry.route])).toEqual([
      ["p-serve", "serve"],
      ["p-funnel", "funnel"],
      ["p-cf", "cloudflare"],
      ["p-ts4", "direct-tailnet"],
      ["p-ts6", "direct-tailnet"],
      ["p-lan", "direct-lan"],
    ]);
  });

  it("routeCheckView chip precedence invariant across local and remote confirmations: never claims In use without a connection, never claims Verified on mismatch, and Configured is always muted", () => {
    const probeArb = fc.record({
      status: fc.constantFrom(
        "verified" as const,
        "wrong-server" as const,
        "not-answering" as const,
      ),
      remoteStatus: fc.constantFrom(
        undefined,
        "verified" as const,
        "wrong-server" as const,
        "not-answering" as const,
      ),
    });

    fc.assert(
      fc.property(
        fc.constantFrom("direct" as const, "serve" as const),
        fc.boolean(),
        fc.boolean(),
        fc.array(probeArb, { maxLength: 3 }),
        fc.integer({ min: 0, max: 3 }),
        (routeKind, stalePort, checking, probeSpecs, connCount) => {
          const peerId = "pwr_55555555-5555-4555-8555-555555555555" as const;
          const probes = probeSpecs.map((spec, idx) => ({
            kind: routeKind === "serve" ? ("serve" as const) : ("direct-ipv4" as const),
            url: `http://100.64.0.${idx + 1}:47830/`,
            status: spec.status,
            checkedAt: "2026-12-08T17:00:00.000Z",
            ...(spec.remoteStatus
              ? {
                  remoteConfirmation: {
                    status: spec.remoteStatus,
                    peerId,
                    peerLabel: "Travel MacBook",
                    checkedAt: "2026-12-08T17:00:00.000Z",
                  },
                }
              : {}),
          }));
          const attributedConnections = Array.from({ length: connCount }, (_, idx) => ({
            peerId: `peer-${idx}`,
            label: `Peer ${idx}`,
            route: routeKind === "serve" ? ("serve" as const) : ("direct-tailnet" as const),
            address: `100.64.1.${idx + 1}`,
          }));

          const view = routeCheckView({
            routeKind,
            listenPort: 47830,
            stalePort,
            checking,
            probes,
            attributedConnections,
          });

          if (connCount > 0) {
            expect(view.chipLabel).toBe(`In use · ${connCount} connected`);
            expect(view.chipTone).toBe("ok");
            return;
          }
          expect(view.chipLabel.startsWith("In use")).toBe(false);
          if (routeKind === "serve" && stalePort) {
            expect(view.chipLabel).toBe("Out of date");
            expect(view.chipTone).toBe("warn");
            return;
          }
          const hasAnyWrongServer = probeSpecs.some(
            (p) => p.status === "wrong-server" || p.remoteStatus === "wrong-server",
          );
          if (hasAnyWrongServer) {
            expect(view.chipLabel).toBe("Wrong server");
            expect(view.chipTone).toBe("err");
            expect(view.chipLabel).not.toBe("Verified here");
            expect(view.chipLabel).not.toBe("Verified remotely");
            return;
          }
          const hasRemoteVerified = probeSpecs.some(
            (p) => p.remoteStatus === "verified",
          );
          if (hasRemoteVerified) {
            expect(view.chipLabel).toBe("Verified remotely");
            expect(view.chipTone).toBe("ok");
            return;
          }
          if (probeSpecs.some((p) => p.status === "not-answering")) {
            expect(view.chipLabel).toBe("Not answering");
            expect(view.chipTone).toBe("warn");
            return;
          }
          if (probeSpecs.some((p) => p.status === "verified")) {
            expect(view.chipLabel).toBe("Verified here");
            expect(view.chipTone).toBe("ok");
            return;
          }
          if (checking) {
            expect(view.chipLabel).toBe("Checking…");
            expect(view.chipTone).toBe("muted");
            return;
          }
          expect(view.chipLabel).toBe("Configured");
          expect(view.chipTone).toBe("muted");
        },
      ),
      { numRuns: 100 },
    );
  });

  it("promotes routeCheckView to Verified remotely when a peer confirms reachability and warns when remote check fails", () => {
    const checkedAt = new Date().toISOString();
    const peerId = "pwr_55555555-5555-4555-8555-555555555555" as const;

    const remoteVerified = routeCheckView({
      routeKind: "direct",
      listenPort: 47830,
      checking: false,
      attributedConnections: [],
      probes: [
        {
          kind: "direct-dns",
          url: "http://mac-studio.tail4f2a.ts.net:47830/",
          status: "verified",
          checkedAt,
          remoteConfirmation: {
            status: "verified",
            peerId,
            peerLabel: "Travel MacBook",
            checkedAt,
          },
        },
      ],
    });
    expect(remoteVerified.chipLabel).toBe("Verified remotely");
    expect(remoteVerified.chipTone).toBe("ok");
    expect(remoteVerified.verifyText).toContain("Confirmed from Travel MacBook");

    const remoteBlocked = routeCheckView({
      routeKind: "direct",
      listenPort: 47830,
      checking: false,
      attributedConnections: [],
      probes: [
        {
          kind: "direct-dns",
          url: "http://mac-studio.tail4f2a.ts.net:47830/",
          status: "verified",
          checkedAt,
          remoteConfirmation: {
            status: "not-answering",
            peerId,
            peerLabel: "Travel MacBook",
            checkedAt,
            reason: "timeout",
          },
        },
      ],
    });
    expect(remoteBlocked.chipLabel).toBe("Verified here");
    expect(remoteBlocked.showCheckAgain).toBe(true);
    expect(remoteBlocked.verifyText).toContain("Travel MacBook couldn't reach");

    // Local self-check fails (e.g. hairpin NAT) while remote peer cryptographically confirms reachability.
    const remoteOnlyVerified = routeCheckView({
      routeKind: "direct",
      listenPort: 47830,
      checking: false,
      attributedConnections: [],
      probes: [
        {
          kind: "direct-dns",
          url: "http://mac-studio.tail4f2a.ts.net:47830/",
          status: "not-answering",
          reason: "timeout",
          checkedAt,
          remoteConfirmation: {
            status: "verified",
            peerId,
            peerLabel: "Travel MacBook",
            checkedAt,
          },
        },
      ],
    });
    expect(remoteOnlyVerified.chipLabel).toBe("Verified remotely");
    expect(remoteOnlyVerified.chipTone).toBe("ok");
    expect(remoteOnlyVerified.verifyText).toContain("Confirmed from Travel MacBook");
    expect(remoteOnlyVerified.verifyText).not.toContain("also verified from this computer");
  });
});
