export const FEDERATION_PAIRING_CODE_ALPHABET =
  "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const FEDERATION_PAIRING_CODE_LENGTH = 8;
export const FEDERATION_PAIRING_GROUP_SIZE = 4;
export const FEDERATION_PAIRING_PROTOCOL_VERSION = 2;
export const FEDERATION_PAIRING_DEFAULT_PORT = 47830;
export const FEDERATION_PAIRING_TTL_MS = 5 * 60 * 1000;
export const FEDERATION_PAIRING_MAX_ATTEMPTS = 5;
export const FEDERATION_PAIRING_URI_SCHEME = "pwragent:";
export const FEDERATION_PAIRING_URI_HOST = "pair";

const PAIRING_URI_MAX_LENGTH = 512;
const PAIRING_URI_MAX_HOST_LENGTH = 256;

const PAIRING_ALPHABET_SET = new Set(FEDERATION_PAIRING_CODE_ALPHABET.split(""));
const AMBIGUOUS_PAIRING_CHARS = new Set(["0", "1", "I", "O"]);
const PAIRING_SEPARATORS = /[\s\-–—_]/;
const DNS_SUFFIX_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const HOSTNAME_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isFullFederationInvitePrefix(raw: string): boolean {
  return raw.trim().toLowerCase().startsWith("pwragent-federation:");
}

export function formatPairingCode(raw: string): string {
  const upper = raw.toUpperCase();
  let chars = "";
  for (const ch of upper) {
    if (PAIRING_ALPHABET_SET.has(ch)) {
      chars += ch;
      if (chars.length >= FEDERATION_PAIRING_CODE_LENGTH) break;
    }
  }
  if (chars.length <= FEDERATION_PAIRING_GROUP_SIZE) {
    return chars;
  }
  return `${chars.slice(0, FEDERATION_PAIRING_GROUP_SIZE)}-${chars.slice(FEDERATION_PAIRING_GROUP_SIZE)}`;
}

export type NormalizedPairingCodeResult =
  | {
      kind: "invite";
      invite: string;
    }
  | {
      kind: "code";
      normalized: string;
      formatted: string;
      complete: boolean;
      valid: boolean;
      ambiguousChars: string[];
      invalidChars: string[];
    };

export function normalizePairingCode(raw: string): NormalizedPairingCodeResult {
  if (isFullFederationInvitePrefix(raw)) {
    return { kind: "invite", invite: raw.trim() };
  }
  const upper = raw.toUpperCase();
  let normalized = "";
  const ambiguousChars: string[] = [];
  const invalidChars: string[] = [];
  for (const ch of upper) {
    if (PAIRING_SEPARATORS.test(ch)) continue;
    if (PAIRING_ALPHABET_SET.has(ch)) {
      normalized += ch;
    } else {
      invalidChars.push(ch);
      if (AMBIGUOUS_PAIRING_CHARS.has(ch)) {
        ambiguousChars.push(ch);
      }
    }
  }
  const truncated = normalized.slice(0, FEDERATION_PAIRING_CODE_LENGTH);
  const formatted = formatPairingCode(truncated);
  const exactLength = normalized.length === FEDERATION_PAIRING_CODE_LENGTH;
  const valid = exactLength && invalidChars.length === 0;
  return {
    kind: "code",
    normalized: truncated,
    formatted,
    complete: valid,
    valid,
    ambiguousChars,
    invalidChars,
  };
}

export type FormattedPairingCodeInput =
  | {
      kind: "invite";
      invite: string;
    }
  | {
      kind: "code";
      value: string;
      normalized: string;
      caret: number;
      hadAmbiguousChar: boolean;
      hadOtherInvalidChar: boolean;
    };

/**
 * Formats an 8-character pairing code input as `XXXX-XXXX` while preserving
 * the caret's logical character offset across pasted separators, lowercase
 * input, and dropped ambiguous characters (`0`, `1`, `I`, `O`).
 */
export function formatPairingCodeInputWithCaret(
  raw: string,
  caret: number,
): FormattedPairingCodeInput {
  if (isFullFederationInvitePrefix(raw)) {
    return { kind: "invite", invite: raw.trim() };
  }
  const clampedCaret = Math.max(0, Math.min(caret, raw.length));
  let normalized = "";
  let logicalCaret = 0;
  let hadAmbiguousChar = false;
  let hadOtherInvalidChar = false;
  for (let idx = 0; idx < raw.length; idx += 1) {
    const ch = raw[idx]!.toUpperCase();
    if (PAIRING_SEPARATORS.test(ch)) continue;
    if (PAIRING_ALPHABET_SET.has(ch)) {
      if (normalized.length < FEDERATION_PAIRING_CODE_LENGTH) {
        normalized += ch;
        if (idx < clampedCaret) {
          logicalCaret += 1;
        }
      }
      continue;
    }
    if (AMBIGUOUS_PAIRING_CHARS.has(ch)) {
      hadAmbiguousChar = true;
    } else {
      hadOtherInvalidChar = true;
    }
  }
  const value = formatPairingCode(normalized);
  const nextCaret =
    logicalCaret > FEDERATION_PAIRING_GROUP_SIZE
      ? logicalCaret + 1
      : logicalCaret;
  return {
    kind: "code",
    value,
    normalized,
    caret: Math.min(nextCaret, value.length),
    hadAmbiguousChar,
    hadOtherInvalidChar,
  };
}

export function spellPairingCodeForAria(code: string): string {
  const formatted = formatPairingCode(code);
  const [first = "", second = ""] = formatted.split("-");
  const left = first.split("").join(" ");
  const right = second.split("").join(" ");
  if (!right) {
    return `Pairing code ${left}`.trim();
  }
  return `Pairing code ${left}, ${right}`;
}

export type NormalizedPairAddressResult =
  | {
      kind: "invite";
      invite: string;
    }
  | {
      kind: "invalid";
      reason: "empty" | "whitespace" | "invalid-port" | "invalid-host";
    }
  | {
      kind: "candidates";
      displayHost: string;
      candidates: string[];
    };

function isValidPortNumber(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function parseStrictPort(portText: string): number | undefined {
  if (!/^[0-9]{1,5}$/.test(portText)) return undefined;
  const parsed = Number(portText);
  return isValidPortNumber(parsed) ? parsed : undefined;
}

function isValidIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part)) return false;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return false;
  }
  return true;
}

function isValidIpv6Literal(host: string): boolean {
  if (!host.includes(":")) return false;
  if (!/^[0-9a-fA-F:.]+$/.test(host)) return false;
  if (host.includes(":::")) return false;
  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return false;

  const parseGroups = (segment: string): { groups: number; hasIpv4Tail: boolean } | undefined => {
    if (segment === "") return { groups: 0, hasIpv4Tail: false };
    const tokens = segment.split(":");
    let groups = 0;
    let hasIpv4Tail = false;
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (!token) return undefined;
      if (token.includes(".")) {
        if (i !== tokens.length - 1 || !isValidIpv4(token)) return undefined;
        groups += 2;
        hasIpv4Tail = true;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(token)) {
        groups += 1;
      } else {
        return undefined;
      }
    }
    return { groups, hasIpv4Tail };
  };

  if (doubleColonParts.length === 1) {
    const parsed = parseGroups(doubleColonParts[0]!);
    return parsed !== undefined && parsed.groups === 8;
  }
  const left = parseGroups(doubleColonParts[0]!);
  const right = parseGroups(doubleColonParts[1]!);
  if (!left || !right || left.hasIpv4Tail) return false;
  return left.groups + right.groups < 8;
}

function isValidHostname(host: string): boolean {
  const cleaned = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!cleaned || cleaned.length > 253) return false;
  if (isValidIpv4(cleaned)) return true;
  const labels = cleaned.split(".");
  for (const label of labels) {
    if (!HOSTNAME_LABEL_PATTERN.test(label)) return false;
  }
  return true;
}

/** A Connect address names exactly one secure origin. No route guessing or fallback. */
export function connectComputerEndpoint(address: string): string | undefined {
  if (typeof address !== "string" || address.length > 270) return undefined;
  const host = /^(?:(?:wss|https):\/\/)?([a-z0-9.-]+)\/?$/i.exec(address.trim())?.[1]?.toLowerCase();
  if (!host || !isValidHostname(host) || !/\.[a-z][a-z0-9-]*$/.test(host)
    || host.endsWith(".localhost") || host.endsWith(".local")) return undefined;
  return `wss://${host}`;
}

function pairingPathFromPathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  if (
    trimmed === "/pwragent-federation"
    || trimmed === "/pwragent-federation/pair"
  ) {
    return "/pwragent-federation/pair";
  }
  if (trimmed === "/pair") {
    return "/pair";
  }
  return "/pwragent-pair";
}

function pushUnique(target: string[], url: string): void {
  if (!target.includes(url)) {
    target.push(url);
  }
}

/**
 * Normalizes operator-entered host addresses into ordered candidate pairing
 * base URLs (`http://` or `https://`, port 1–65535). Pure and shared between
 * main and renderer.
 */
export function normalizePairAddress(
  raw: string,
  options?: {
    defaultPort?: number;
    tailnetSuffix?: string;
  },
): NormalizedPairAddressResult {
  if (isFullFederationInvitePrefix(raw)) {
    return { kind: "invite", invite: raw.trim() };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { kind: "invalid", reason: "empty" };
  }
  if (/\s/.test(trimmed)) {
    return { kind: "invalid", reason: "whitespace" };
  }

  const defaultPort =
    options?.defaultPort !== undefined && isValidPortNumber(options.defaultPort)
      ? options.defaultPort
      : FEDERATION_PAIRING_DEFAULT_PORT;
  const rawSuffix = options?.tailnetSuffix?.trim().replace(/^\.+|\.+$/g, "");
  const tailnetSuffix =
    rawSuffix && DNS_SUFFIX_PATTERN.test(rawSuffix)
      ? rawSuffix.toLowerCase()
      : undefined;

  // Explicit URL with scheme (`ws://`, `wss://`, `http://`, `https://`).
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (
      scheme !== "http"
      && scheme !== "https"
      && scheme !== "ws"
      && scheme !== "wss"
    ) {
      return { kind: "invalid", reason: "invalid-host" };
    }
    const httpScheme = scheme === "wss" || scheme === "https" ? "https" : "http";
    const remainder = trimmed.slice(schemeMatch[0].length);
    const pathStart = remainder.search(/[/?#]/);
    const authority = pathStart === -1 ? remainder : remainder.slice(0, pathStart);
    const rawPathAndRest = pathStart === -1 ? "" : remainder.slice(pathStart);
    const pathname = rawPathAndRest.split(/[?#]/, 1)[0] ?? "";
    if (!authority || authority.includes("@")) {
      return { kind: "invalid", reason: "invalid-host" };
    }

    let host: string;
    let explicitPort: number | undefined;
    if (authority.startsWith("[")) {
      const bracketMatch = /^\[([^\]]+)\](?::(.*))?$/.exec(authority);
      if (!bracketMatch || !isValidIpv6Literal(bracketMatch[1]!)) {
        return { kind: "invalid", reason: "invalid-host" };
      }
      host = `[${bracketMatch[1]!.toLowerCase()}]`;
      if (bracketMatch[2] !== undefined) {
        explicitPort = parseStrictPort(bracketMatch[2]);
        if (explicitPort === undefined) {
          return { kind: "invalid", reason: "invalid-port" };
        }
      }
    } else {
      const colonIdx = authority.indexOf(":");
      const lastColonIdx = authority.lastIndexOf(":");
      if (colonIdx !== lastColonIdx) {
        return { kind: "invalid", reason: "invalid-host" };
      }
      const rawHost = (colonIdx === -1 ? authority : authority.slice(0, colonIdx)).replace(/\.$/, "");
      if (!isValidHostname(rawHost)) {
        return { kind: "invalid", reason: "invalid-host" };
      }
      host = rawHost.toLowerCase();
      if (colonIdx !== -1) {
        explicitPort = parseStrictPort(authority.slice(colonIdx + 1));
        if (explicitPort === undefined) {
          return { kind: "invalid", reason: "invalid-port" };
        }
      }
    }

    const pairingPath = pairingPathFromPathname(pathname);
    const portSuffix =
      explicitPort !== undefined
        ? (httpScheme === "http" && explicitPort === 80)
          || (httpScheme === "https" && explicitPort === 443)
          ? ""
          : `:${explicitPort}`
        : scheme === "ws"
          ? `:${defaultPort}`
          : "";
    const baseUrl = `${httpScheme}://${host}${portSuffix}${pairingPath}`;
    return {
      kind: "candidates",
      displayHost: `${host}${explicitPort ? `:${explicitPort}` : ""}`,
      candidates: [baseUrl],
    };
  }

  // Reject other scheme-like prefixes (`ftp:...`, `javascript:...`) except IPv6 and `host:port`.
  if (trimmed.includes("/") || trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("@")) {
    return { kind: "invalid", reason: "invalid-host" };
  }

  // Bracketed IPv6 with optional `:port`.
  if (trimmed.startsWith("[")) {
    const bracketMatch = /^\[([^\]]+)\](?::(.*))?$/.exec(trimmed);
    if (!bracketMatch) {
      return { kind: "invalid", reason: "invalid-host" };
    }
    const ipv6 = bracketMatch[1]!;
    if (!isValidIpv6Literal(ipv6)) {
      return { kind: "invalid", reason: "invalid-host" };
    }
    let port = defaultPort;
    if (bracketMatch[2] !== undefined) {
      const parsedPort = parseStrictPort(bracketMatch[2]);
      if (parsedPort === undefined) {
        return { kind: "invalid", reason: "invalid-port" };
      }
      port = parsedPort;
    }
    const normalizedHost = `[${ipv6.toLowerCase()}]`;
    return {
      kind: "candidates",
      displayHost: `${normalizedHost}:${port}`,
      candidates: [`http://${normalizedHost}:${port}/pwragent-pair`],
    };
  }

  // Unbracketed bare IPv6 (contains >= 2 colons).
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon !== -1 && firstColon !== lastColon) {
    if (!isValidIpv6Literal(trimmed)) {
      return { kind: "invalid", reason: "invalid-host" };
    }
    const normalizedHost = `[${trimmed.toLowerCase()}]`;
    return {
      kind: "candidates",
      displayHost: `${normalizedHost}:${defaultPort}`,
      candidates: [`http://${normalizedHost}:${defaultPort}/pwragent-pair`],
    };
  }

  // `host:port` (single colon).
  if (firstColon !== -1) {
    const hostPart = trimmed.slice(0, firstColon).replace(/\.$/, "");
    const portPart = trimmed.slice(firstColon + 1);
    const port = parseStrictPort(portPart);
    if (port === undefined) {
      return { kind: "invalid", reason: "invalid-port" };
    }
    if (!isValidHostname(hostPart)) {
      return { kind: "invalid", reason: "invalid-host" };
    }
    const lowerHost = hostPart.toLowerCase();
    return {
      kind: "candidates",
      displayHost: `${lowerHost}:${port}`,
      candidates: [`http://${lowerHost}:${port}/pwragent-pair`],
    };
  }

  // Bare IPv4 or hostname.
  const bareHost = trimmed.replace(/\.$/, "");
  if (!isValidHostname(bareHost)) {
    return { kind: "invalid", reason: "invalid-host" };
  }
  const lowerHost = bareHost.toLowerCase();
  const candidates: string[] = [];
  pushUnique(candidates, `http://${lowerHost}:${defaultPort}/pwragent-pair`);

  const isIp = isValidIpv4(lowerHost);
  const isDotlessName = !isIp && !lowerHost.includes(".") && lowerHost !== "localhost";
  const isTsNet = lowerHost.endsWith(".ts.net");

  if (isTsNet || isDotlessName) {
    pushUnique(candidates, `https://${lowerHost}/pwragent-federation/pair`);
  } else if (!isIp && lowerHost !== "localhost") {
    pushUnique(candidates, `https://${lowerHost}/pwragent-pair`);
  }
  if (isDotlessName && tailnetSuffix) {
    const fqdn = `${lowerHost}.${tailnetSuffix}`;
    pushUnique(candidates, `http://${fqdn}:${defaultPort}/pwragent-pair`);
    pushUnique(candidates, `https://${fqdn}/pwragent-federation/pair`);
  }

  return {
    kind: "candidates",
    displayHost: lowerHost,
    candidates,
  };
}

export type ParsedFederationPairingUri = {
  host: string;
  code: string;
  formattedCode: string;
};

/**
 * Builds a `pwragent://pair?host=<encoded>&code=<XXXX-XXXX>` URI suitable for
 * QR codes and desktop deep links. Returns `undefined` if either the host or
 * code is invalid.
 */
export function buildFederationPairingUri(params: {
  host: string;
  code: string;
}): string | undefined {
  const trimmedHost = params.host.trim();
  if (!trimmedHost || trimmedHost.length > PAIRING_URI_MAX_HOST_LENGTH) {
    return undefined;
  }
  const normalizedHost = normalizePairAddress(trimmedHost);
  if (normalizedHost.kind !== "candidates") {
    return undefined;
  }
  const normalizedCode = normalizePairingCode(params.code);
  if (normalizedCode.kind !== "code" || !normalizedCode.valid) {
    return undefined;
  }
  return `pwragent://${FEDERATION_PAIRING_URI_HOST}?host=${encodeURIComponent(trimmedHost)}&code=${encodeURIComponent(normalizedCode.formatted)}`;
}

/**
 * Strictly parses a `pwragent://pair?host=<encoded>&code=<XXXX-XXXX>` URI.
 * Rejects unknown schemes, non-`pair` hosts, credentials, oversized inputs,
 * non-empty paths, fragments, invalid hosts, or invalid/incomplete pairing codes.
 */
export function parseFederationPairingUri(
  raw: string,
): ParsedFederationPairingUri | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > PAIRING_URI_MAX_LENGTH) {
    return undefined;
  }
  const match = /^pwragent:\/\/pair\/?\?([^#]+)$/i.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const query = match[1]!;
  let rawHost: string | undefined;
  let rawCode: string | undefined;
  for (const segment of query.split("&")) {
    if (!segment) continue;
    const eqIdx = segment.indexOf("=");
    if (eqIdx === -1) continue;
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(segment.slice(0, eqIdx).replace(/\+/g, " "));
      value = decodeURIComponent(segment.slice(eqIdx + 1).replace(/\+/g, " "));
    } catch {
      return undefined;
    }
    if (key === "host" && rawHost === undefined) {
      rawHost = value.trim();
    } else if (key === "code" && rawCode === undefined) {
      rawCode = value.trim();
    }
  }
  if (!rawHost || rawHost.length > PAIRING_URI_MAX_HOST_LENGTH || !rawCode) {
    return undefined;
  }
  const normalizedHost = normalizePairAddress(rawHost);
  if (normalizedHost.kind !== "candidates") {
    return undefined;
  }
  const normalizedCode = normalizePairingCode(rawCode);
  if (normalizedCode.kind !== "code" || !normalizedCode.valid) {
    return undefined;
  }
  return {
    host: rawHost,
    code: normalizedCode.normalized,
    formattedCode: normalizedCode.formatted,
  };
}
