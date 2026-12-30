import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FederationActiveConnection } from "@pwragent/shared/contracts/federation";
import {
  federationCarrierLabel,
  federationCarrierTag,
  federationRttLabel,
  federationTransportTag,
  federationTransportTone,
} from "./federation-transport";

const incoming = (remoteAddress: string): FederationActiveConnection =>
  ({ peerId: "peer", direction: "incoming", remoteAddress, localAddress: "192.168.1.10:47830" });
const outgoing = (endpoint: string): FederationActiveConnection =>
  ({ peerId: "peer", direction: "outgoing", endpoint });

describe("federationTransportTag", () => {
  it.each([
    ["192.168.1.20:54321", "Direct LAN"],
    ["10.0.0.5:1", "Direct LAN"],
    ["172.20.1.1:1", "Direct LAN"],
    ["[fd00::2]:54322", "Direct LAN"],
    ["100.101.7.22:51210", "Tailscale"],
    ["[fd7a:115c:a1e0::5]:1", "Tailscale"],
    ["127.0.0.1:61876", "Local"],
    ["[::1]:1", "Local"],
    ["[::ffff:127.0.0.1]:1", "Local"],
    ["203.0.113.7:443", "Direct WAN"],
    ["100.128.0.1:1", "Direct WAN"],
    ["[2606:4700::1]:443", "Direct WAN"],
  ])("tags an incoming socket from %s as %s", (address, tag) => {
    expect(federationTransportTag(incoming(address))).toBe(tag);
  });

  it("names the Cloudflare Tunnel rather than the loopback it arrives on", () => {
    expect(federationTransportTag({ ...incoming("127.0.0.1:61876"), via: "cloudflare-tunnel" })).toBe("Cloudflare");
  });

  it("tells a public Funnel connection from a tailnet-only Serve one", () => {
    expect(federationTransportTag({ ...incoming("127.0.0.1:61876"), via: "tailscale-funnel" })).toBe("TS Funnel");
    expect(federationTransportTag({ ...incoming("127.0.0.1:61876"), via: "tailscale-serve" })).toBe("Tailscale");
  });

  it.each([
    ["ws://gateway.example.ts.net:47830", "Tailscale"],
    ["ws://192.168.1.20:47830", "Direct LAN"],
    ["ws://studio.local:47830", "Direct LAN"],
    ["wss://fed.example.net", "WAN"],
    ["ssh://studio.local", "SSH"],
    ["ws://[fd7a:115c:a1e0::1]:47830", "Tailscale"],
    ["not a url", "Connected"],
    ["ws://[::ffff:192.168.1.20]:47830", "Direct LAN"],
    ["ws://[::ffff:252.0.0.0]:47830", "Direct WAN"],
    ["ws://[fe90::1]:47830", "Direct LAN"],
    ["ws://studio.local.:47830", "Direct LAN"],
    ["ws://gateway.example.ts.net.:47830", "Tailscale"],
    ["ws://app.localhost:47830", "Local"],
    ["ws://studio:47830", "Connected"],
  ])("tags an outgoing connection to %s as %s", (endpoint, tag) => {
    expect(federationTransportTag(outgoing(endpoint))).toBe(tag);
  });

  // The first socket is only how the two found each other. Its address says
  // nothing about the carrier in use, in either direction.
  it.each([
    [{ kind: "direct-lan" }, "Direct LAN", "direct"],
    [{ kind: "direct-wan" }, "Direct WAN", "direct"],
    [{ kind: "direct-lan", vpn: true }, "Direct VPN", "direct"],
    [{ kind: "direct-wan", vpn: true }, "Direct VPN", "direct"],
    [{ kind: "turn-udp" }, "Relay UDP", "relay"],
    [{ kind: "connect-relay" }, "Relay TCP", "relay"],
  ] as const)("trusts a reported path %o over every address", (path, tag, tone) => {
    for (const connection of [
      incoming("192.168.1.20:1"), { ...incoming("127.0.0.1:1"), via: "cloudflare-tunnel" as const },
      outgoing("pwrdrvr-connect://gateway"), outgoing("ws://gateway.example.ts.net:47830"),
    ]) expect(federationTransportTag({ ...connection, path })).toBe(tag);
    expect(federationTransportTone(tag)).toBe(tone);
  });

  it("gives an IPv4 address one route, however it is written and whoever dialed", () => {
    fc.assert(fc.property(fc.ipV4(), (ip) => {
      const tags = [incoming(`${ip}:1`), incoming(`[::ffff:${ip}]:1`), outgoing(`ws://${ip}:1`), outgoing(`ws://[::ffff:${ip}]:1`)]
        .map(federationTransportTag);
      expect(tags).toEqual(tags.map(() => tags[0]));
    }), { numRuns: 100 });
  });

  // A session that began on `ws://` can be on QUIC by now, so no address may
  // decide the carrier, and a session that did not report one gets none.
  it.each([
    [{ carrier: "quic", path: { kind: "direct-lan", rttMs: 7.2 } }, "QUIC", "Native QUIC", "7 ms"],
    [{ carrier: "quic", path: { kind: "direct-wan", vpn: true, rttMs: 0.4 } }, "QUIC", "Native QUIC", "<1 ms"],
    [{ carrier: "quic", path: { kind: "turn-udp", rttMs: 0 } }, "QUIC", "Native QUIC", undefined],
    [{ path: { kind: "direct-wan" } }, "QUIC", "Native QUIC", undefined],
    [{ carrier: "websocket", path: { kind: "connect-relay" } }, "WebSocket", "PwrDrvr Connect relay", undefined],
    [{ carrier: "websocket" }, "WebSocket", "WebSocket", undefined],
    [{}, undefined, undefined, undefined],
  ] as const)("names the carrier of a session reporting %o, whatever address it began on", (session, tag, label, rtt) => {
    for (const began of [
      incoming("192.168.1.20:1"), { ...incoming("127.0.0.1:1"), via: "cloudflare-tunnel" as const },
      outgoing("pwrdrvr-connect://gateway"), outgoing("ws://192.168.1.20:47830"), outgoing("ssh://studio.local"),
    ]) {
      const connection = { ...began, ...session };
      expect([federationCarrierTag(connection), federationCarrierLabel(connection), federationRttLabel(connection)])
        .toEqual([tag, label, rtt]);
    }
  });

  it("claims no route it has no evidence for", () => {
    expect(federationTransportTag({ peerId: "peer", direction: "incoming" })).toBe("Connected");
    expect(federationTransportTag(outgoing("pwrdrvr-connect://gateway"))).toBe("Connected");
  });
});
