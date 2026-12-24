import type { IncomingMessage } from "node:http";
import type { FederationActiveConnection } from "@pwragent/shared/contracts/federation";
import { isIP } from "node:net";

/** How an incoming socket reached this computer. Display only: nothing is authorized on it. */
export type FederationIngress = Pick<FederationActiveConnection,
  "remoteAddress" | "localAddress" | "via" | "reportedClientAddress">;

export function isLoopbackAddress(address: string | undefined): boolean {
  return Boolean(address && (address === "::1" || /^(?:::ffff:)?127\./.test(address)));
}

const socketAddress = (address: string | undefined, port: number | undefined) =>
  address && port !== undefined ? `${address.includes(":") ? `[${address}]` : address}:${port}` : undefined;

/**
 * cloudflared dials the listener over loopback and adds Cloudflare's request
 * headers, so its own socket is the observed remote. Mark it for the connection
 * list rather than letting it read as a local peer. tailscaled's serve proxy
 * does the same. It marks a Funnel request `Tailscale-Funnel-Request: ?1` and
 * never adds identity headers to one; a tailnet-only Serve request carries
 * `Tailscale-User-Login`. Any local process could send these headers too.
 */
export function describeIngress({ headers, socket }: Pick<IncomingMessage, "headers" | "socket">): FederationIngress {
  const addresses = {
    remoteAddress: socketAddress(socket.remoteAddress, socket.remotePort),
    localAddress: socketAddress(socket.localAddress, socket.localPort),
  };
  if (!isLoopbackAddress(socket.remoteAddress)) return addresses;
  if (typeof headers["cf-ray"] === "string") {
    const client = headers["cf-connecting-ip"];
    return { ...addresses, via: "cloudflare-tunnel",
      ...(typeof client === "string" && isIP(client) ? { reportedClientAddress: client } : {}) };
  }
  if (headers["tailscale-funnel-request"] === "?1") return { ...addresses, via: "tailscale-funnel" };
  if (typeof headers["tailscale-user-login"] === "string") return { ...addresses, via: "tailscale-serve" };
  return addresses;
}
