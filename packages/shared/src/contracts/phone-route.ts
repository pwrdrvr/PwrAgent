import type { FederationTailscaleStatus } from "./federation";
import type { DesktopFederationMode } from "./settings";

const TAILNET_MAGIC_DNS_PATTERN = /^[a-z0-9-]{1,63}\.[a-z0-9-]{1,63}\.ts\.net$/;
const CANONICAL_PORT_PATTERN = /^[1-9]\d{0,4}$/;
const CANONICAL_IPV4_OCTET = /^(?:0|[1-9]\d{0,2})$/;

export function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65_535;
}

export function parseCanonicalPort(raw: string): number | undefined {
  if (!CANONICAL_PORT_PATTERN.test(raw)) return undefined;
  const port = Number(raw);
  return isValidPort(port) ? port : undefined;
}

export function normalizeMagicDnsHost(host: string | undefined): string | undefined {
  if (!host) return undefined;
  const normalized = host.trim().replace(/\.$/, "").toLowerCase();
  return tailnetMagicDnsHost(normalized) ? normalized : undefined;
}

/** Matches the iOS Tailscale MagicDNS validation (`name.tailnet.ts.net`, lowercase). */
export function tailnetMagicDnsHost(host: string): boolean {
  return host.length <= 253 && TAILNET_MAGIC_DNS_PATTERN.test(host);
}

export function stripIpv4MappedPrefix(address: string): string {
  const trimmed = address.trim().toLowerCase();
  const withoutZone = trimmed.includes("%") ? trimmed.slice(0, trimmed.indexOf("%")) : trimmed;
  return withoutZone.startsWith("::ffff:") ? withoutZone.slice(7) : withoutZone;
}

/** Canonical RFC 6598 CGNAT IPv4 address (`100.64.0.0/10`) used by Tailscale. */
export function isTailnetCgnatIpv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (CANONICAL_IPV4_OCTET.test(part) ? Number(part) : -1));
  if (octets.some((value) => value < 0 || value > 255)) return false;
  return octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127;
}

/** Tailscale ULA IPv6 range (`fd7a:115c:a1e0::/48`). */
export function isTailnetUlaIpv6(address: string): boolean {
  const normalized = stripIpv4MappedPrefix(address);
  return normalized.startsWith("fd7a:115c:a1e0:");
}

export function isTailnetPeerIp(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = stripIpv4MappedPrefix(address);
  return isTailnetCgnatIpv4(normalized) || isTailnetUlaIpv6(normalized);
}

export function isDirectTailnetHost(host: string): boolean {
  return tailnetMagicDnsHost(host) || isTailnetCgnatIpv4(host);
}

/**
 * Validates HTTP `Host` header for Tailscale Serve phone upgrades.
 * Port 443 accepts `host` or `host:443`; non-default ports require exact `host:port`.
 */
export function serveHostHeaderMatches(
  headerHost: string | undefined,
  expectedHost: string,
  expectedPort: number,
): boolean {
  if (!headerHost) return false;
  const actual = headerHost.trim().toLowerCase();
  const host = expectedHost.toLowerCase();
  if (expectedPort === 443) {
    return actual === host || actual === `${host}:443`;
  }
  return actual === `${host}:${expectedPort}`;
}

/**
 * Validates HTTP `Host` header for Direct over tailnet phone upgrades.
 * Apple's Network.framework (`NWConnection`) sends `Host` without the port while
 * other WebSocket clients include `host:port`; accept both for the saved host.
 */
export function directHostHeaderMatches(
  headerHost: string | undefined,
  expectedHost: string,
  expectedPort: number,
): boolean {
  if (!headerHost) return false;
  const actual = headerHost.trim().toLowerCase();
  const host = expectedHost.toLowerCase();
  return actual === host || actual === `${host}:${expectedPort}`;
}

export const SERVE_REACHABLE_LISTEN_HOSTS = new Set(["127.0.0.1", "0.0.0.0"]);

export function isServeReachableListenHost(host: string | undefined): boolean {
  return host !== undefined && SERVE_REACHABLE_LISTEN_HOSTS.has(host.trim().toLowerCase());
}

export type ServePhoneProblemCode =
  | "mode-off"
  | "incompatible-host"
  | "listener-off"
  | "tailscale-off"
  | "status-unreadable"
  | "no-magic-dns"
  | "no-handler"
  | "funnel-enabled"
  | "wrong-host"
  | "http-only"
  | "wrong-target"
  | "stale-port"
  | "saved-name-changed"
  | "saved-port-gone";

export type ServePhoneAddressResult =
  | { ok: true; hostname: string; port: number; proxyPort: number }
  | { ok: false; code: ServePhoneProblemCode; transient: boolean; detail: string };

/**
 * Single validator for Tailscale Serve phone routing used by both desktop main
 * (before issuing a QR and on every upgrade) and desktop settings readiness.
 */
export function servePhoneAddress(input: {
  status: FederationTailscaleStatus | undefined;
  mode?: DesktopFederationMode;
  listenHost?: string;
  listenerRunning?: boolean;
  expectedListenPort?: number;
  savedHost?: string;
  savedPort?: number;
}): ServePhoneAddressResult {
  const { status, mode, listenHost, listenerRunning, expectedListenPort, savedHost, savedPort } = input;
  if (mode !== undefined && mode !== "gateway" && mode !== "dual") {
    return {
      ok: false,
      code: "mode-off",
      transient: false,
      detail: "Federation isn’t accepting connections. Set Mode to gateway or dual.",
    };
  }
  if (listenHost !== undefined && !isServeReachableListenHost(listenHost)) {
    const label = listenHost.trim() || "(empty)";
    return {
      ok: false,
      code: "incompatible-host",
      transient: false,
      detail: `PwrAgent listens on ${label} only. Tailscale Serve needs 127.0.0.1 or 0.0.0.0.`,
    };
  }
  if (!status) {
    if (listenerRunning === false) {
      return {
        ok: false,
        code: "listener-off",
        transient: true,
        detail: "The Federation listener isn’t running.",
      };
    }
    return {
      ok: false,
      code: "tailscale-off",
      transient: true,
      detail: "Tailscale isn’t connected on this computer.",
    };
  }
  if (!status.connected) {
    return {
      ok: false,
      code: "tailscale-off",
      transient: true,
      detail: "Tailscale isn’t connected on this computer.",
    };
  }
  if (status.diagnostic?.command === "serve-status") {
    return {
      ok: false,
      code: "status-unreadable",
      transient: true,
      detail: "Tailscale didn’t report its Serve settings.",
    };
  }
  const dnsName = normalizeMagicDnsHost(status.dnsName);
  if (!dnsName) {
    return {
      ok: false,
      code: "no-magic-dns",
      transient: false,
      detail: "This computer has no MagicDNS name. Turn on MagicDNS in your tailnet’s DNS settings.",
    };
  }
  const handlers = status.serve.handlers ?? [];
  if (status.serve.state === "off" || handlers.length === 0) {
    return {
      ok: false,
      code: "no-handler",
      transient: false,
      detail: "Tailscale Serve isn’t set up for PwrAgent.",
    };
  }
  if (status.serve.funnel || handlers.some((handler) => handler.funnel)) {
    return {
      ok: false,
      code: "funnel-enabled",
      transient: false,
      detail: "Funnel makes this address public, so iPhones can’t use it. Turn off Funnel.",
    };
  }
  const hostMatches = handlers.filter((handler) => handler.host.toLowerCase() === dnsName);
  if (hostMatches.length === 0) {
    return {
      ok: false,
      code: "wrong-host",
      transient: false,
      detail: `Serve answers for ${handlers[0]!.host}, but this computer is ${dnsName}. Set up Serve again.`,
    };
  }
  const httpsHandlers = hostMatches.filter((handler) => handler.https && isValidPort(handler.port));
  if (httpsHandlers.length === 0) {
    return {
      ok: false,
      code: "http-only",
      transient: false,
      detail: `Serve uses HTTP on port ${hostMatches[0]!.port}. iPhones need HTTPS.`,
    };
  }
  const loopbackHandlers = httpsHandlers.filter(
    (handler) => handler.loopbackTarget && isValidPort(handler.proxyPort),
  );
  if (loopbackHandlers.length === 0) {
    return {
      ok: false,
      code: "wrong-target",
      transient: false,
      detail: "Serve doesn’t forward straight to PwrAgent on 127.0.0.1. Set up Serve again.",
    };
  }
  if (listenerRunning === false) {
    return {
      ok: false,
      code: "listener-off",
      transient: true,
      detail: "The Federation listener isn’t running.",
    };
  }
  const matchingPortHandlers = expectedListenPort !== undefined
    ? loopbackHandlers.filter((handler) => handler.proxyPort === expectedListenPort)
    : loopbackHandlers;
  if (matchingPortHandlers.length === 0) {
    return {
      ok: false,
      code: "stale-port",
      transient: false,
      detail: `Serve forwards to port ${loopbackHandlers[0]!.proxyPort}, but PwrAgent listens on ${expectedListenPort}. Update Serve.`,
    };
  }
  const normalizedSavedHost = savedHost?.trim().replace(/\.$/, "").toLowerCase();
  if (normalizedSavedHost && normalizedSavedHost !== dnsName) {
    return {
      ok: false,
      code: "saved-name-changed",
      transient: false,
      detail: `iPhones were paired with ${normalizedSavedHost}, but this computer is now ${dnsName}. Restore the old name, or unlink and pair again.`,
    };
  }
  if (savedPort !== undefined) {
    const exactSaved = matchingPortHandlers.find((handler) => handler.port === savedPort);
    if (!exactSaved) {
      return {
        ok: false,
        code: "saved-port-gone",
        transient: false,
        detail: `iPhones were paired with HTTPS port ${savedPort}, which Serve no longer uses for PwrAgent. Restore it, or unlink and pair again.`,
      };
    }
    return {
      ok: true,
      hostname: dnsName,
      port: exactSaved.port,
      proxyPort: exactSaved.proxyPort!,
    };
  }
  const chosen = matchingPortHandlers.find((handler) => handler.port === 443)
    ?? [...matchingPortHandlers].sort((a, b) => a.port - b.port)[0]!;
  return {
    ok: true,
    hostname: dnsName,
    port: chosen.port,
    proxyPort: chosen.proxyPort!,
  };
}

export type DirectPhoneProblemCode =
  | "mode-off"
  | "listener-off"
  | "loopback-only"
  | "other-host"
  | "tailscale-off"
  | "no-address"
  | "magic-dns-off"
  | "saved-name-changed"
  | "saved-port-changed";

export type DirectPhoneAddressResult =
  | { ok: true; hostname: string; port: number; tailnetIps: string[] }
  | { ok: false; code: DirectPhoneProblemCode; transient: boolean; detail: string };

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::", "[::]", "*"]);

/**
 * Single validator for Direct over tailnet phone routing used by both desktop
 * main (before issuing a QR and on every upgrade) and desktop settings readiness.
 */
export function directPhoneAddress(input: {
  mode: DesktopFederationMode;
  listenHost: string;
  listenPort: number;
  listenerRunning: boolean;
  status: FederationTailscaleStatus | undefined;
  savedHost?: string;
  savedPort?: number;
}): DirectPhoneAddressResult {
  const { mode, listenHost, listenPort, listenerRunning, status, savedHost, savedPort } = input;
  if (mode !== "gateway" && mode !== "dual") {
    return {
      ok: false,
      code: "mode-off",
      transient: false,
      detail: "Federation isn’t accepting connections. Set Mode to gateway or dual.",
    };
  }
  const normalizedListenHost = listenHost.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(normalizedListenHost)) {
    return {
      ok: false,
      code: "loopback-only",
      transient: false,
      detail: `PwrAgent accepts connections from this computer only (${listenHost.trim()}). Turn on Direct over tailnet in Tailscale settings.`,
    };
  }
  const tailscaleActive = Boolean(
    status && (
      status.connected
      || status.deviceState === "running"
      || (status.deviceState === "cli-blocked" && Boolean(status.tailnetIPv4 || status.tailnetIPv6))
    ),
  );
  if (!tailscaleActive || !status) {
    return {
      ok: false,
      code: "tailscale-off",
      transient: true,
      detail: "Tailscale isn’t connected on this computer.",
    };
  }
  const tailnetIpv4 = status.tailnetIPv4 && isTailnetCgnatIpv4(status.tailnetIPv4.trim())
    ? status.tailnetIPv4.trim()
    : undefined;
  const tailnetIpv6 = status.tailnetIPv6 && isTailnetUlaIpv6(status.tailnetIPv6)
    ? stripIpv4MappedPrefix(status.tailnetIPv6)
    : undefined;
  const tailnetIps = [tailnetIpv4, tailnetIpv6].filter((value): value is string => Boolean(value));
  const wildcard = WILDCARD_HOSTS.has(normalizedListenHost);
  const boundTailnetIpv4 = Boolean(tailnetIpv4 && normalizedListenHost === tailnetIpv4);
  if (!wildcard && !boundTailnetIpv4) {
    return {
      ok: false,
      code: "other-host",
      transient: false,
      detail: `PwrAgent listens on ${listenHost.trim()} only, which your tailnet can’t reach.`,
    };
  }
  if (!listenerRunning || !isValidPort(listenPort)) {
    return {
      ok: false,
      code: "listener-off",
      transient: true,
      detail: "The Federation listener isn’t running.",
    };
  }
  const dnsName = status.magicDnsEnabled !== false ? normalizeMagicDnsHost(status.dnsName) : undefined;
  const normalizedSavedHost = savedHost?.trim().replace(/\.$/, "").toLowerCase();
  if (tailnetIps.length === 0 || (!normalizedSavedHost && !dnsName && !tailnetIpv4)) {
    return {
      ok: false,
      code: "no-address",
      transient: false,
      detail: "This computer has no tailnet IPv4 address.",
    };
  }
  if (savedPort !== undefined && savedPort !== listenPort) {
    return {
      ok: false,
      code: "saved-port-changed",
      transient: false,
      detail: `iPhones were paired with port ${savedPort}, but PwrAgent listens on ${listenPort}. Change Listen port back, or unlink and pair again.`,
    };
  }
  if (normalizedSavedHost) {
    if (tailnetMagicDnsHost(normalizedSavedHost)) {
      if (status.magicDnsEnabled === false) {
        return {
          ok: false,
          code: "magic-dns-off",
          transient: false,
          detail: `MagicDNS is off, so iPhones can’t find ${normalizedSavedHost}. Turn it on in your tailnet’s DNS settings.`,
        };
      }
      if (dnsName) {
        if (dnsName !== normalizedSavedHost) {
          return {
            ok: false,
            code: "saved-name-changed",
            transient: false,
            detail: `iPhones were paired with ${normalizedSavedHost}, but this computer is now ${dnsName}. Restore the old name, or unlink and pair again.`,
          };
        }
        return { ok: true, hostname: normalizedSavedHost, port: listenPort, tailnetIps };
      }
      // Tailscale CLI is blocked, so the DNS name cannot be read; trust the saved name
      // and enforce the local-address check against the live tailnet interface IPs.
      if (status.deviceState === "cli-blocked") {
        return { ok: true, hostname: normalizedSavedHost, port: listenPort, tailnetIps };
      }
      return {
        ok: false,
        code: "magic-dns-off",
        transient: false,
        detail: `MagicDNS is off, so iPhones can’t find ${normalizedSavedHost}. Turn it on in your tailnet’s DNS settings.`,
      };
    }
    if (tailnetIpv4 && tailnetIpv4 === normalizedSavedHost) {
      return { ok: true, hostname: normalizedSavedHost, port: listenPort, tailnetIps };
    }
    if (tailnetIpv4) {
      return {
        ok: false,
        code: "saved-name-changed",
        transient: false,
        detail: `iPhones were paired with ${normalizedSavedHost}, but this computer is now ${tailnetIpv4}. Restore the old name, or unlink and pair again.`,
      };
    }
    return {
      ok: false,
      code: "no-address",
      transient: false,
      detail: "This computer has no tailnet IPv4 address.",
    };
  }
  return {
    ok: true,
    hostname: dnsName ?? tailnetIpv4!,
    port: listenPort,
    tailnetIps,
  };
}
