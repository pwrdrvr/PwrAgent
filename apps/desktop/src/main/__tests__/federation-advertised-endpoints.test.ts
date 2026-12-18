import { describe, expect, it } from "vitest";
import type { FederationTailscaleStatus } from "@pwragent/shared/contracts/federation";
import {
  buildFederationAdvertisedEndpoints,
  collectTailscaleInterfaceAddresses,
  federationHostnameEndpointCandidate,
  federationTailscaleAdvertisementFromStatus,
  isCarrierGradeNat,
  isTailscaleUlaIpv6,
  type FederationAdvertisedEndpointInputs,
} from "../federation/federation-advertised-endpoints";

const LAN_INTERFACE = {
  name: "en0",
  address: "192.168.4.115",
  family: "IPv4" as const,
  internal: false,
};
const LOOPBACK_INTERFACE = {
  name: "lo0",
  address: "127.0.0.1",
  family: "IPv4" as const,
  internal: true,
};

function inputs(
  overrides: Partial<FederationAdvertisedEndpointInputs> = {},
): FederationAdvertisedEndpointInputs {
  return {
    listenHost: "0.0.0.0",
    listenPort: 47830,
    hostname: "studio.local",
    platform: "darwin",
    interfaceAddresses: [LOOPBACK_INTERFACE, LAN_INTERFACE],
    ...overrides,
  };
}

describe("federationHostnameEndpointCandidate", () => {
  it("uses a dotted hostname as-is", () => {
    expect(
      federationHostnameEndpointCandidate({
        hostname: "studio.local",
        platform: "darwin",
      }),
    ).toBe("studio.local");
  });

  it("appends .local to a bare name on an mDNS platform", () => {
    expect(
      federationHostnameEndpointCandidate({
        hostname: "studio",
        platform: "darwin",
      }),
    ).toBe("studio.local");
  });

  it("leaves a bare Windows name alone", () => {
    // Windows answers for its name over LLMNR, not mDNS, so a synthesized
    // .local would never resolve and would cost every client a dial timeout.
    expect(
      federationHostnameEndpointCandidate({
        hostname: "studio",
        platform: "win32",
      }),
    ).toBe("studio");
  });

  it("rejects a hostname that cannot be a URL authority", () => {
    expect(
      federationHostnameEndpointCandidate({
        hostname: "Harold's Mac.local",
        platform: "darwin",
      }),
    ).toBeUndefined();
    expect(
      federationHostnameEndpointCandidate({ hostname: "  ", platform: "linux" }),
    ).toBeUndefined();
  });
});

describe("buildFederationAdvertisedEndpoints", () => {
  it("advertises the machine name ahead of its current address", () => {
    expect(buildFederationAdvertisedEndpoints(inputs())).toEqual([
      "ws://studio.local:47830",
      "ws://192.168.4.115:47830",
    ]);
  });

  it("puts an operator public URL first", () => {
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({ publicUrl: "wss://federation.example.com" }),
      ),
    ).toEqual([
      "wss://federation.example.com",
      "ws://studio.local:47830",
      "ws://192.168.4.115:47830",
    ]);
  });

  it("dials the tailnet name directly when Serve is not configured", () => {
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({ tailscale: { dnsName: "studio.tail1234.ts.net" } }),
      ),
    ).toEqual([
      "ws://studio.local:47830",
      "ws://studio.tail1234.ts.net:47830",
      "ws://192.168.4.115:47830",
    ]);
  });

  it("keeps the raw tailnet dial behind a configured Serve URL", () => {
    // A Serve handler is configured outside the app and can drift out of
    // date; when it does, the raw dial is the only tailnet path left.
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({
          tailscale: {
            dnsName: "studio.tail1234.ts.net",
            serveUrl: "wss://studio.tail1234.ts.net/pwragent-federation",
          },
        }),
      ),
    ).toEqual([
      "ws://studio.local:47830",
      "wss://studio.tail1234.ts.net/pwragent-federation",
      "ws://studio.tail1234.ts.net:47830",
      "ws://192.168.4.115:47830",
    ]);
  });

  it("omits the raw tailnet dial when the listener is pinned to one address", () => {
    // The tailnet interface is not bound, so that endpoint could never answer.
    // The Serve handler still can — it proxies from the tailnet to loopback.
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({
          listenHost: "192.168.4.115",
          tailscale: {
            dnsName: "studio.tail1234.ts.net",
            serveUrl: "wss://studio.tail1234.ts.net/pwragent-federation",
          },
        }),
      ),
    ).toEqual([
      "ws://studio.local:47830",
      "wss://studio.tail1234.ts.net/pwragent-federation",
      "ws://192.168.4.115:47830",
    ]);
  });

  it("drops the CGNAT literal that the tailnet name already covers", () => {
    const endpoints = buildFederationAdvertisedEndpoints(
      inputs({
        interfaceAddresses: [
          LAN_INTERFACE,
          {
            name: "utun11",
            address: "100.102.158.117",
            family: "IPv4",
            internal: false,
          },
        ],
        tailscale: { dnsName: "studio.tail1234.ts.net" },
      }),
    );
    expect(endpoints).not.toContain("ws://100.102.158.117:47830");
  });

  it("keeps the CGNAT literal when no tailnet name was resolved", () => {
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({
          interfaceAddresses: [
            {
              name: "utun11",
              address: "100.102.158.117",
              family: "IPv4",
              internal: false,
            },
          ],
        }),
      ),
    ).toContain("ws://100.102.158.117:47830");
  });

  it("skips internal, link-local, and IPv6 addresses", () => {
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({
          hostname: "  ",
          interfaceAddresses: [
            LOOPBACK_INTERFACE,
            {
              name: "en1",
              address: "169.254.10.4",
              family: "IPv4",
              internal: false,
            },
            { name: "en0", address: "fe80::1", family: "IPv6", internal: false },
            {
              name: "en0",
              address: "fd3c:de03::1",
              family: "IPv6",
              internal: false,
            },
            LAN_INTERFACE,
          ],
        }),
      ),
    ).toEqual(["ws://192.168.4.115:47830"]);
  });

  it("skips host-only bridges that no peer can reach", () => {
    // A VM or Internet Sharing bridge is not flagged `internal`, so without
    // the name filter every client burns a connect timeout on it each cycle.
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({
          hostname: "  ",
          interfaceAddresses: [
            {
              name: "bridge100",
              address: "192.168.2.1",
              family: "IPv4",
              internal: false,
            },
            {
              name: "docker0",
              address: "172.17.0.1",
              family: "IPv4",
              internal: false,
            },
            LAN_INTERFACE,
          ],
        }),
      ),
    ).toEqual(["ws://192.168.4.115:47830"]);
  });

  it("advertises only the bound address when the listener is not on a wildcard", () => {
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({
          listenHost: "192.168.4.115",
          interfaceAddresses: [
            LAN_INTERFACE,
            {
              name: "en1",
              address: "10.9.0.2",
              family: "IPv4",
              internal: false,
            },
          ],
        }),
      ),
    ).toEqual(["ws://studio.local:47830", "ws://192.168.4.115:47830"]);
  });

  it("keeps a loopback-bound invite honest about the binding", () => {
    // Names and LAN literals would all refuse: nothing off this machine can
    // reach a loopback listener, and an invite must not imply otherwise.
    expect(
      buildFederationAdvertisedEndpoints(inputs({ listenHost: "127.0.0.1" })),
    ).toEqual(["ws://127.0.0.1:47830"]);
  });

  it("advertises a configured Serve URL on a loopback listener without appending loopback", () => {
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({
          listenHost: "127.0.0.1",
          tailscale: {
            dnsName: "studio.tail1234.ts.net",
            serveUrl: "wss://studio.tail1234.ts.net/pwragent-federation",
          },
        }),
      ),
    ).toEqual(["wss://studio.tail1234.ts.net/pwragent-federation"]);
  });

  it("never carries a loopback literal behind a public URL", () => {
    // On another machine that literal reaches the client's OWN listener. A
    // gateway-identity mismatch is an auth-class failure, which aborts the
    // endpoint walk rather than falling through, so a tunnel that is briefly
    // down would surface as a permanently rejected pairing.
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({
          listenHost: "127.0.0.1",
          publicUrl: "wss://federation.example.com",
        }),
      ),
    ).toEqual(["wss://federation.example.com"]);
  });

  it("de-duplicates a public URL that repeats a synthesized endpoint", () => {
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({ publicUrl: "ws://Studio.local:47830" }),
      ),
    ).toEqual(["ws://Studio.local:47830", "ws://192.168.4.115:47830"]);
  });

  it("returns nothing for an unusable port", () => {
    expect(buildFederationAdvertisedEndpoints(inputs({ listenPort: 0 }))).toEqual(
      [],
    );
  });
});

describe("federationTailscaleAdvertisementFromStatus", () => {
  function status(
    overrides: Partial<FederationTailscaleStatus> = {},
  ): FederationTailscaleStatus {
    return {
      installed: true,
      connected: true,
      serveConfigured: false,
      funnelConfigured: false,
      dnsName: "studio.tail1234.ts.net",
      gatewayUrl: "wss://studio.tail1234.ts.net/pwragent-federation",
      deviceState: "running",
      platform: "darwin",
      magicDnsEnabled: true,
      serve: { state: "off", funnel: false },
      ...overrides,
    };
  }

  it("ignores the Serve URL until Serve or Funnel is configured", () => {
    expect(federationTailscaleAdvertisementFromStatus(status())).toEqual({
      dnsName: "studio.tail1234.ts.net",
    });
  });

  it("carries the Serve URL once it is configured", () => {
    expect(
      federationTailscaleAdvertisementFromStatus(
        status({ serveConfigured: true, serve: { state: "on", proxyPort: 47_830, funnel: false } }),
      ),
    ).toEqual({
      dnsName: "studio.tail1234.ts.net",
      serveUrl: "wss://studio.tail1234.ts.net/pwragent-federation",
    });
  });

  it("omits a stale-port Serve URL from new invites", () => {
    expect(
      federationTailscaleAdvertisementFromStatus(
        status({ serveConfigured: true, serve: { state: "stale-port", proxyPort: 47_831, funnel: false } }),
      ),
    ).toEqual({
      dnsName: "studio.tail1234.ts.net",
    });
  });

  it("advertises nothing while the device is disconnected", () => {
    expect(
      federationTailscaleAdvertisementFromStatus(status({ connected: false })),
    ).toBeUndefined();
  });

  it("advertises nothing when Tailscale reports no name", () => {
    expect(
      federationTailscaleAdvertisementFromStatus(
        status({ dnsName: undefined, gatewayUrl: undefined }),
      ),
    ).toBeUndefined();
  });

  it("omits dnsName when MagicDNS is disabled", () => {
    expect(
      federationTailscaleAdvertisementFromStatus(
        status({ magicDnsEnabled: false }),
      ),
    ).toBeUndefined();
  });

  it("ignores whitespace-only Serve URL on loopback listeners", () => {
    expect(
      buildFederationAdvertisedEndpoints(
        inputs({
          listenHost: "127.0.0.1",
          tailscale: {
            dnsName: "studio.tail1234.ts.net",
            serveUrl: "   ",
          },
        }),
      ),
    ).toEqual(["ws://127.0.0.1:47830"]);
  });
});

describe("isCarrierGradeNat, isTailscaleUlaIpv6, and collectTailscaleInterfaceAddresses", () => {
  it("validates RFC 6598 100.64.0.0/10 boundaries and rejects malformed IPv4 strings", () => {
    expect(isCarrierGradeNat("100.63.255.255")).toBe(false);
    expect(isCarrierGradeNat("100.64.0.0")).toBe(true);
    expect(isCarrierGradeNat("100.120.240.52")).toBe(true);
    expect(isCarrierGradeNat("100.127.255.255")).toBe(true);
    expect(isCarrierGradeNat("100.128.0.0")).toBe(false);
    expect(isCarrierGradeNat("10.64.0.1")).toBe(false);
    expect(isCarrierGradeNat("100.64.999.1")).toBe(false);
    expect(isCarrierGradeNat("100.64.1.foo")).toBe(false);
    expect(isCarrierGradeNat("100.64.1")).toBe(false);
    expect(isCarrierGradeNat("100.64.01.1")).toBe(false);
    expect(isTailscaleUlaIpv6("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailscaleUlaIpv6("fe80::1")).toBe(false);
  });

  it("accepts CGNAT only when proven to belong to Tailscale via ULA, adapter name, or CLI IPs", () => {
    // Unverified CGNAT on another VPN interface is ignored.
    expect(
      collectTailscaleInterfaceAddresses([
        { name: "utun9", address: "100.64.1.10", family: "IPv4", internal: false },
      ]),
    ).toEqual({});

    // Verified by sibling Tailscale ULA IPv6 on the same interface.
    expect(
      collectTailscaleInterfaceAddresses([
        { name: "utun4", address: "100.64.1.10", family: "IPv4", internal: false },
        { name: "utun4", address: "fd7a:115c:a1e0::1%utun4", family: "IPv6", internal: false },
      ]),
    ).toEqual({ ipv4: "100.64.1.10", ipv6: "fd7a:115c:a1e0::1" });

    // Verified by explicit tailscale* adapter name.
    expect(
      collectTailscaleInterfaceAddresses([
        { name: "tailscale0", address: "100.100.1.2", family: "IPv4", internal: false },
      ]),
    ).toEqual({ ipv4: "100.100.1.2" });

    // Verified by CLI Self.TailscaleIPs list.
    expect(
      collectTailscaleInterfaceAddresses(
        [{ name: "utun9", address: "100.64.1.10", family: "IPv4", internal: false }],
        ["100.64.1.10"],
      ),
    ).toEqual({ ipv4: "100.64.1.10" });
  });
});
