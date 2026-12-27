import type { FederationActiveConnection, FederationConnectionPath } from "@pwragent/shared/contracts/federation";

/**
 * How an instance is reached, in the words Dormer uses for the same paths.
 * Display only: a native QUIC or Connect session reports its path, and any
 * other route is inferred from addresses this instance observed. Nothing here
 * comes from a peer's claim, and nothing is authorized on it.
 */
export type FederationTransportTag =
  | "Direct LAN"
  | "Direct WAN"
  | "Direct VPN"
  | "Local"
  | "Tailscale"
  | "TS Funnel"
  | "Cloudflare"
  | "SSH"
  | "WAN"
  | "Relay UDP"
  | "Relay TCP"
  | "Via gateway"
  | "Connected";

/** What a tag's colour says: straight to the other computer, through a tunnel or proxy, or relayed. */
export type FederationTransportTone = "direct" | "tunnel" | "relay";

const TRANSPORTS: Record<FederationTransportTag, { tone: FederationTransportTone; detail: string }> = {
  "Direct LAN": { tone: "direct", detail: "Straight to that computer on your network." },
  "Direct WAN": { tone: "direct", detail: "Straight to that computer over the internet." },
  "Direct VPN": { tone: "direct", detail: "Straight to that computer inside your VPN." },
  Local: { tone: "direct", detail: "Over this computer's own loopback address." },
  Tailscale: { tone: "tunnel", detail: "Through your Tailscale network." },
  "TS Funnel": { tone: "tunnel", detail: "Through Tailscale Funnel." },
  Cloudflare: { tone: "tunnel", detail: "Through a Cloudflare Tunnel." },
  SSH: { tone: "tunnel", detail: "Through an SSH tunnel." },
  WAN: { tone: "tunnel", detail: "Through a public address, which may be a proxy." },
  "Relay UDP": { tone: "relay", detail: "Through a TURN relay, until a direct path works." },
  "Relay TCP": { tone: "relay", detail: "Through the PwrDrvr Connect relay, until a direct path works." },
  "Via gateway": { tone: "relay", detail: "Through another instance." },
  Connected: { tone: "tunnel", detail: "The route is not known." },
};

export const federationTransportTone = (tag: FederationTransportTag): FederationTransportTone => TRANSPORTS[tag].tone;
export const federationTransportDetail = (tag: FederationTransportTag): string => TRANSPORTS[tag].detail;

function pathTag({ kind, vpn }: FederationConnectionPath): FederationTransportTag {
  switch (kind) {
    case "connect-relay": return "Relay TCP";
    case "turn-udp": return "Relay UDP";
    case "direct-lan": return vpn ? "Direct VPN" : "Direct LAN";
    case "direct-wan": return vpn ? "Direct VPN" : "Direct WAN";
  }
}

/** The route PwrDrvr Connect stands for. It is not an address anyone can dial. */
export function isPwrDrvrConnectEndpoint(endpoint: string | undefined): boolean {
  return endpoint?.startsWith("pwrdrvr-connect:") ?? false;
}

/** Strip a port and IPv6 brackets: `[fd00::1]:47830` → `fd00::1`. */
function hostOf(address: string): string {
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(address);
  if (bracketed) return bracketed[1];
  const colons = address.split(":").length - 1;
  return colons === 1 ? address.slice(0, address.lastIndexOf(":")) : address;
}

function ipv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : undefined;
}

/** An IPv4 address inside IPv6. `URL` rewrites its dotted form as two hex groups. */
function unmapped(host: string): string {
  const [, dotted, high, low] = /^::ffff:(?:(\d[\d.]*\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(host) ?? [];
  if (dotted) return dotted;
  if (high === undefined || low === undefined) return host;
  return [high, low].map((group) => parseInt(group, 16)).flatMap((value) => [value >> 8, value & 255]).join(".");
}

function classifyHost(rawHost: string): FederationTransportTag {
  const host = unmapped(rawHost.toLowerCase().replace(/%.*$/, "").replace(/\.$/, ""));
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "::") return "Local";
  if (host.endsWith(".ts.net")) return "Tailscale";
  if (host.endsWith(".local")) return "Direct LAN";
  const v4 = ipv4(host);
  if (v4) {
    const [a, b] = v4;
    if (a === 127 || a === 0) return "Local";
    // Tailscale's CGNAT range, 100.64.0.0/10.
    if (a === 100 && b >= 64 && b <= 127) return "Tailscale";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 169 && b === 254)) return "Direct LAN";
    return "Direct WAN";
  }
  if (host.includes(":")) {
    if (host.startsWith("fd7a:115c:a1e0:")) return "Tailscale";
    if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return "Direct LAN";
    return "Direct WAN";
  }
  // A bare name resolves on this network or a tailnet, and does not say which.
  if (!host.includes(".")) return "Connected";
  // A public name can lead to a proxy as easily as to the other computer.
  return "WAN";
}

export function federationTransportTag(connection: FederationActiveConnection): FederationTransportTag {
  // The addresses describe the first socket. A session on another carrier left it.
  if (connection.path) return pathTag(connection.path);
  if (connection.via === "cloudflare-tunnel") return "Cloudflare";
  if (connection.via === "tailscale-funnel") return "TS Funnel";
  if (connection.via === "tailscale-serve") return "Tailscale";
  if (connection.direction === "outgoing") {
    if (!connection.endpoint || isPwrDrvrConnectEndpoint(connection.endpoint)) return "Connected";
    try {
      const { protocol, hostname } = new URL(connection.endpoint);
      return protocol === "ssh:" ? "SSH" : classifyHost(hostname.replace(/^\[|\]$/g, ""));
    } catch {
      return "Connected";
    }
  }
  return connection.remoteAddress ? classifyHost(hostOf(connection.remoteAddress)) : "Connected";
}

/**
 * What carries a session now, or nothing when the session did not say. An
 * endpoint only shows how a session began: `ws://` can be on QUIC by now.
 */
function federationCarrier({ carrier, path }: FederationActiveConnection): FederationActiveConnection["carrier"] {
  // Only native QUIC and the Connect relay know their path.
  if (path) return path.kind === "connect-relay" ? "websocket" : "quic";
  return carrier;
}

/** The carrier beside a route, where space is short: `Direct LAN · QUIC`. */
export function federationCarrierTag(connection: FederationActiveConnection): "QUIC" | "WebSocket" | undefined {
  const carrier = federationCarrier(connection);
  return carrier && (carrier === "quic" ? "QUIC" : "WebSocket");
}

/** The carrier in full, for a connection's own row. */
export function federationCarrierLabel(connection: FederationActiveConnection): string | undefined {
  if (connection.path?.kind === "connect-relay") return "PwrDrvr Connect relay";
  const tag = federationCarrierTag(connection);
  return tag === "QUIC" ? "Native QUIC" : tag;
}

/** The round trip the current path measured, when it measured one. */
export function federationRttLabel({ path }: FederationActiveConnection): string | undefined {
  return path?.rttMs ? `${path.rttMs < 1 ? "<1" : Math.round(path.rttMs)} ms` : undefined;
}

/** The route an incoming connection took through a local connector, in words. */
export function federationViaLabel(via: FederationActiveConnection["via"]): string | undefined {
  return via === "cloudflare-tunnel" ? "Cloudflare Tunnel"
    : via === "tailscale-funnel" ? "Tailscale Funnel"
      : via === "tailscale-serve" ? "Tailscale Serve"
        : undefined;
}
