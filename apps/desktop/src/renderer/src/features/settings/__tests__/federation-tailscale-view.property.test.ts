import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  FederationTailscaleDeviceState,
  FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import type { DesktopFederationMode } from "@pwragent/shared/contracts/settings";
import {
  classifyGatewayEndpoint,
  directRouteView,
  funnelRouteView,
  serveRouteView,
  tailscaleDeviceNotice,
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
        ) => {
          const connected = deviceState === "running";
          const effectiveServeState = connected ? serveState : "off";
          const effectiveFunnel = effectiveServeState !== "off" && funnelOn;
          const tailnetIPv4 =
            connected || (deviceState === "cli-blocked" && hasInterfaceIp)
              ? "100.120.240.52"
              : undefined;
          const dnsName = connected && magicDnsEnabled ? "studio.tail.ts.net" : undefined;
          const status: FederationTailscaleStatus = {
            installed: deviceState !== "not-installed",
            connected,
            deviceState,
            platform: "darwin",
            ...(dnsName ? { dnsName, gatewayUrl: `wss://${dnsName}/pwragent-federation` } : {}),
            ...(tailnetIPv4 ? { tailnetIPv4 } : {}),
            magicDnsEnabled,
            httpsCertificatesEnabled,
            funnelAllowed,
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
});
