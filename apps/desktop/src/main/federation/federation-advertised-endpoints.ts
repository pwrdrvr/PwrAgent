// Default endpoint set written into new enrollment invites when the operator
// has not pinned an explicit advertised list.
//
// An invite is copied once and lived with for months, so the one thing it must
// not carry alone is a DHCP literal. When the lease moves, every enrolled
// client keeps dialing an address that now belongs to a different machine,
// which answers the SYN with a reset — an endless ECONNREFUSED with no way
// back short of re-enrolling. Names that follow the machine therefore come
// first, and address literals stay only as the fallback for networks that
// block mDNS.
//
// Widening the list is safe by construction: every endpoint in an invite
// authenticates against the same pinned gateway signing key and Noise static
// key, so a stale or wrong candidate can only cost a dial, never reach a
// different gateway (see federation-endpoints.ts for the walk order). It is
// not free, though — a candidate that blackholes rather than refuses burns a
// full connect timeout on every reconnect cycle. So this builder emits few,
// plausible candidates rather than every address the host owns.

import os from "node:os";
import {
  type FederationTailscaleStatus,
  isFederationGatewayEndpointUrl,
} from "@pwragent/shared/contracts/federation";

/**
 * Upper bound on a synthesized list. Each unreachable candidate costs a
 * client one connect timeout per reconnect cycle, so the default set stays
 * short; an operator who needs more paths pins them explicitly.
 */
const MAX_ADVERTISED_ENDPOINTS = 6;

const LOOPBACK_LISTEN_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const WILDCARD_LISTEN_HOSTS = new Set(["", "0.0.0.0", "::", "[::]", "*"]);

/** Conservative DNS-label shape: rejects the spaces and quotes a descriptive
 * machine name can carry, which would otherwise reach clients as an
 * unparseable URL. */
const DNS_NAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

export type FederationInterfaceAddress = {
  name: string;
  address: string;
  family: string | number;
  internal: boolean;
};

/**
 * Interface name prefixes whose addresses cannot serve a remote peer: host-only
 * bridges for VMs and Internet Sharing, container bridges, and the link-local
 * radios macOS uses for AirDrop. They are not marked `internal`, so without
 * this list a machine running Docker or a VM advertises an address that every
 * client dials and every client times out on. `veth` also covers the Windows
 * Hyper-V switches named `vEthernet (...)`. VPN tunnels are deliberately
 * absent — a corporate tunnel can be a real path, and Tailscale's own address
 * is handled by the CGNAT rule below.
 */
const HOST_ONLY_INTERFACE_PREFIXES = [
  "anpi",
  "awdl",
  "br-",
  "bridge",
  "cni",
  "docker",
  "llw",
  "lxcbr",
  "veth",
  "virbr",
  "vmenet",
  "vmnet",
  "vboxnet",
];

export type FederationTailscaleAdvertisement = {
  dnsName?: string;
  serveUrl?: string;
};

export type FederationAdvertisedEndpointInputs = {
  listenHost: string;
  listenPort: number;
  hostname: string;
  platform: NodeJS.Platform;
  publicUrl?: string;
  interfaceAddresses?: readonly FederationInterfaceAddress[];
  tailscale?: FederationTailscaleAdvertisement;
};

/**
 * The name an invite should carry for this machine, or undefined when the
 * hostname cannot serve as one.
 *
 * macOS already returns the mDNS name from `os.hostname()` (`Studio.local`),
 * so any dotted name is used as-is — that also covers a real FQDN on a
 * managed network. A bare name gets `.local` appended only where the platform
 * answers mDNS for it: Windows advertises over LLMNR rather than mDNS, so a
 * synthesized `.local` there would never resolve and would cost every client
 * a dial timeout on each cycle.
 */
export function federationHostnameEndpointCandidate(params: {
  hostname: string;
  platform: NodeJS.Platform;
}): string | undefined {
  const hostname = params.hostname.trim().replace(/\.$/, "");
  if (!hostname || !DNS_NAME_PATTERN.test(hostname)) return undefined;
  if (hostname.includes(".")) return hostname;
  if (params.platform === "win32") return hostname;
  return `${hostname}.local`;
}

/**
 * Endpoints for a new invite, most durable first: the operator's public URL,
 * this machine's name, its tailnet path, then address literals.
 */
export function buildFederationAdvertisedEndpoints(
  inputs: FederationAdvertisedEndpointInputs,
): string[] {
  const port = inputs.listenPort;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return [];
  const listenHost = inputs.listenHost.trim().toLowerCase();
  const candidates: string[] = [];
  const publicUrl = inputs.publicUrl?.trim();
  if (publicUrl) candidates.push(publicUrl);

  if (LOOPBACK_LISTEN_HOSTS.has(listenHost)) {
    // A loopback-bound gateway serves nothing off this machine directly, so
    // only an outer proxy (publicUrl or a configured Tailscale Serve/Funnel
    // handler) can reach it from another host. It must never append the
    // loopback literal behind an outer URL: on another machine that literal
    // reaches the client's OWN listener, and a gateway-identity mismatch is an
    // auth-class failure, which aborts the endpoint walk rather than falling
    // through to the next candidate.
    const serveUrl = inputs.tailscale?.serveUrl?.trim();
    if (serveUrl) candidates.push(serveUrl);
    if (!publicUrl && !serveUrl) candidates.push(formatEndpoint(listenHost, port));
    return finalizeEndpoints(candidates);
  }

  const hostname = federationHostnameEndpointCandidate({
    hostname: inputs.hostname,
    platform: inputs.platform,
  });
  if (hostname) candidates.push(formatEndpoint(hostname, port));

  const tailnet = tailscaleCandidates({
    tailscale: inputs.tailscale,
    listenHost,
    port,
  });
  candidates.push(...tailnet);

  candidates.push(
    ...literalCandidates({
      listenHost,
      port,
      interfaceAddresses: inputs.interfaceAddresses ?? [],
      hasTailnetCandidate: tailnet.length > 0,
    }),
  );

  return finalizeEndpoints(candidates);
}

/**
 * Narrows a Tailscale status to what an invite can advertise. A Serve or
 * Funnel handler is carried only once configured; it is ordered ahead of the
 * raw tailnet dial because the operator set it up deliberately and it survives
 * a firewall that blocks the federation port on the tailnet interface.
 */
export function federationTailscaleAdvertisementFromStatus(
  status: FederationTailscaleStatus,
): FederationTailscaleAdvertisement | undefined {
  if (!status.connected) return undefined;
  const serveActive = status.serve
    ? status.serve.state === "on"
    : (status.serveConfigured || status.funnelConfigured);
  const serveUrl = serveActive ? status.gatewayUrl : undefined;
  const dnsName = status.magicDnsEnabled === false ? undefined : status.dnsName;
  if (!serveUrl && !dnsName) return undefined;
  return {
    ...(dnsName ? { dnsName } : {}),
    ...(serveUrl ? { serveUrl } : {}),
  };
}

/** Tailscale's fd7a:115c:a1e0::/48 ULA prefix. */
export function isTailscaleUlaIpv6(address: string): boolean {
  return /^fd7a:115c:a1e0:/i.test(address.trim());
}

/**
 * Tailscale's own addresses on this computer's network interfaces.
 *
 * CGNAT (100.64.0.0/10) is shared with other VPNs, so an IPv4 literal is
 * accepted only when one of three Tailscale-identity checks holds: the same
 * interface also carries a Tailscale ULA IPv6 address, the interface name is a
 * Tailscale adapter (`tailscale*`), or Tailscale's CLI explicitly listed it in
 * `Self.TailscaleIPs`.
 */
export function collectTailscaleInterfaceAddresses(
  interfaceAddresses: readonly FederationInterfaceAddress[] = collectFederationInterfaceAddresses(),
  cliTailscaleIps?: readonly string[],
): { ipv4?: string; ipv6?: string } {
  const cliIpSet = new Set(
    (cliTailscaleIps ?? []).map((entry) => entry.trim()).filter(Boolean),
  );
  const byInterface = new Map<string, FederationInterfaceAddress[]>();
  for (const entry of interfaceAddresses) {
    if (entry.internal) continue;
    const list = byInterface.get(entry.name);
    if (list) list.push(entry);
    else byInterface.set(entry.name, [entry]);
  }

  let ipv4: string | undefined;
  let ipv6: string | undefined;

  for (const [name, entries] of byInterface) {
    const hasTailscaleUla = entries.some(
      (entry) =>
        (entry.family === "IPv6" || entry.family === 6)
        && isTailscaleUlaIpv6(entry.address),
    );
    const isNamedTailscale = /^tailscale(?:\d+|ipv[46])?$/i.test(name.trim());

    for (const entry of entries) {
      const address = entry.address.trim();
      if (!address) continue;
      if (!ipv6 && (entry.family === "IPv6" || entry.family === 6) && isTailscaleUlaIpv6(address)) {
        ipv6 = address.split("%")[0];
      }
      if (!ipv4 && (entry.family === "IPv4" || entry.family === 4) && isCarrierGradeNat(address)) {
        if (hasTailscaleUla || isNamedTailscale || cliIpSet.has(address)) {
          ipv4 = address;
        }
      }
    }
  }

  return {
    ...(ipv4 ? { ipv4 } : {}),
    ...(ipv6 ? { ipv6 } : {}),
  };
}

/** Non-internal interface addresses of this machine, in `os` order. */
export function collectFederationInterfaceAddresses(): FederationInterfaceAddress[] {
  const collected: FederationInterfaceAddress[] = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      collected.push({
        name,
        address: entry.address,
        family: entry.family,
        internal: entry.internal,
      });
    }
  }
  return collected;
}

/**
 * Tailnet paths to this gateway, the operator's Serve handler first.
 *
 * Both are emitted when both apply: a Serve handler is configured separately
 * from the app and can drift out of date, and when it does the raw dial is the
 * only tailnet path left. The raw dial is conditional, though — it reaches the
 * federation port on the tailnet interface, which only a wildcard listener
 * binds. Behind a listener pinned to one address it can never answer, so it
 * would cost every client a connect timeout on every reconnect cycle.
 */
function tailscaleCandidates(params: {
  tailscale: FederationTailscaleAdvertisement | undefined;
  listenHost: string;
  port: number;
}): string[] {
  const candidates: string[] = [];
  const serveUrl = params.tailscale?.serveUrl?.trim();
  if (serveUrl) candidates.push(serveUrl);
  const dnsName = params.tailscale?.dnsName?.trim().replace(/\.$/, "");
  if (
    dnsName
    && DNS_NAME_PATTERN.test(dnsName)
    && WILDCARD_LISTEN_HOSTS.has(params.listenHost)
  ) {
    candidates.push(formatEndpoint(dnsName, params.port));
  }
  return candidates;
}

function literalCandidates(params: {
  listenHost: string;
  port: number;
  interfaceAddresses: readonly FederationInterfaceAddress[];
  hasTailnetCandidate: boolean;
}): string[] {
  if (!WILDCARD_LISTEN_HOSTS.has(params.listenHost)) {
    // Bound to one address: that address is the only literal that can serve,
    // so enumerating the other interfaces would only add dead candidates.
    return [formatEndpoint(params.listenHost, params.port)];
  }
  const literals: string[] = [];
  for (const entry of params.interfaceAddresses) {
    if (entry.internal || isHostOnlyInterface(entry.name)) continue;
    // IPv6 is deliberately omitted: link-local addresses need a scope id that
    // does not survive the trip to another machine, and a routable v6 address
    // is reached through the same names already advertised above.
    if (entry.family !== "IPv4" && entry.family !== 4) continue;
    const address = entry.address.trim();
    if (!address || address.startsWith("169.254.")) continue;
    // The tailnet name already covers this address and resolves from any
    // network, so the CGNAT literal would be a redundant extra dial.
    if (params.hasTailnetCandidate && isCarrierGradeNat(address)) continue;
    literals.push(formatEndpoint(address, params.port));
  }
  return literals;
}

function isHostOnlyInterface(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return HOST_ONLY_INTERFACE_PREFIXES.some((prefix) =>
    normalized.startsWith(prefix),
  );
}

/** Tailscale's 100.64.0.0/10 range. */
export function isCarrierGradeNat(address: string): boolean {
  const octets = address.trim().split(".");
  if (octets.length !== 4 || octets[0] !== "100") return false;
  for (const octet of octets) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(octet) || Number(octet) > 255) {
      return false;
    }
  }
  const second = Number(octets[1]);
  return second >= 64 && second <= 127;
}

function formatEndpoint(host: string, port: number): string {
  const authority = host.includes(":") && !host.startsWith("[")
    ? `[${host}]`
    : host;
  return `ws://${authority}:${port}`;
}

function finalizeEndpoints(candidates: readonly string[]): string[] {
  const seen = new Set<string>();
  const endpoints: string[] = [];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed || !isFederationGatewayEndpointUrl(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    endpoints.push(trimmed);
    if (endpoints.length >= MAX_ADVERTISED_ENDPOINTS) break;
  }
  return endpoints;
}
