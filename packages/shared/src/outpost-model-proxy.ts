/**
 * Host-owned model key proxy contracts, validation, and migration helpers
 * for contained PwrAgent Outposts.
 *
 * Security invariants:
 * - Real upstream API keys live ONLY in host PwrAgent Secure Storage
 *   (`[[api_keys.keys]]` -> encrypted `state.db` slot `apiKey:<id>`).
 * - Proxy placeholder tokens live ONLY in host PwrAgent Secure Storage
 *   (`outpostModelProxyPlaceholders`) and in the authorized Outpost's
 *   provider `base_url`. They are NEVER written to host `config.toml`,
 *   snapshots, logs, diagnostics, or launch arguments.
 * - `OutpostModelProxyConfig` (in host `config.toml` under
 *   `[[federation.outpost_model_proxies]]`) holds ONLY non-secret routing
 *   and authorization metadata.
 * - Wildcard listen hosts (`0.0.0.0`, `::`, `*`) are forbidden so the proxy
 *   is never accidentally exposed to an untrusted LAN.
 */

import { isValidCodexModelProviderId } from "./codex-model-providers";
import { isValidApiKeyId } from "./api-keys";
import { isFederationInstanceId, type FederationPeerRole } from "./contracts/federation";

// `packages/shared` compiles without DOM or Node types; every target runtime
// provides the WHATWG URL global.
type ParsedUrl = {
  protocol: string;
  hostname: string;
  port: string;
  pathname: string;
  username: string;
  password: string;
  search: string;
  hash: string;
  origin: string;
  toString(): string;
};
declare const URL: new (input: string) => ParsedUrl;

export const OUTPOST_MODEL_PROXY_LIMIT = 16;
export const DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST = "127.0.0.1";
export const DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT = 8787;
export const MIN_OUTPOST_MODEL_PROXY_PLACEHOLDER_LENGTH = 8;
export const MAX_OUTPOST_MODEL_PROXY_PLACEHOLDER_LENGTH = 256;

const PROXY_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const IPV4_PATTERN = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/;
const IPV6_GROUP_PATTERN = /^[0-9a-fA-F]{1,4}$/;

/** Non-secret configuration stored in host `config.toml` under `[[federation.outpost_model_proxies]]`. */
export type OutpostModelProxyConfig = {
  /** Stable proxy id, e.g. `refuseless`. */
  id: string;
  /** Human display name, e.g. `Refuseless`. */
  name: string;
  /** Whether host PwrAgent should serve this proxy. Defaults to true. */
  enabled?: boolean;
  /** First grant. Kept as a scalar so existing single-peer profiles need no conversion. */
  authorizedPeerId: string;
  additionalPeerIds?: string[];
  allOutposts?: boolean;
  /** Resolve both endpoint and key on the host. Never persist copies of either binding. */
  codexProviderId?: string;
  /** Upstream OpenAI Responses-compatible base URL (no credentials/query/hash). */
  upstreamUrl: string;
  /** Host bind address (loopback or explicit non-wildcard interface IP; default `127.0.0.1`). */
  listenHost?: string;
  /** Host TCP port (`1..65535`; default `8787`). */
  listenPort?: number;
  /** Named API key id from `[[api_keys.keys]]` stored in host Secure Storage. */
  apiKeyId?: string;
  /** Display-only masked fingerprint of the stored placeholder (never the token). */
  placeholderFingerprint?: string;
};

/** Renderer-safe settings snapshot entry. Never carries raw API keys or placeholders. */
export type DesktopOutpostModelProxySnapshotEntry = OutpostModelProxyConfig & {
  hasPlaceholder: boolean;
  placeholderError?: string;
  hasApiKey: boolean;
  apiKeyError?: string;
};

export type OutpostModelProxyStatusCode =
  | "listening"
  | "disabled"
  | "standby"
  | "federation_disabled"
  | "no_enrolled_outposts"
  | "missing_api_key"
  | "api_key_unreadable"
  | "api_key_ineligible"
  | "missing_placeholder"
  | "placeholder_unreadable"
  | "peer_not_enrolled"
  | "peer_revoked"
  | "duplicate_placeholder"
  | "bind_failed";

export type OutpostModelProxyProvisioningReason =
  | "outpost_outdated"
  | "not_enrolled_gateway"
  | "gateway_outdated"
  | "contained_host"
  | "legacy_outpost_identity";

export type OutpostModelProxyListenerRejection = {
  listenHost: string;
  listenPort: number;
  rejectedCount: number;
  lastReason: string;
  lastRejectedAt: number;
};

export type OutpostModelProxyStatusEntry = {
  id: string;
  name: string;
  authorizedPeerId: string;
  authorizedPeerLabel?: string;
  authorizedPeerRole?: FederationPeerRole;
  authorizedPeerConnected?: boolean;
  provisioning?: "offline" | "manual" | "pending" | "synced" | "failed" | "conflict";
  provisioningReason?: OutpostModelProxyProvisioningReason;
  provisionedAt?: number;
  provisioningError?: string;
  upstreamOrigin: string;
  listenHost: string;
  listenPort: number;
  boundPort?: number;
  state: "listening" | "degraded" | "stopped";
  code: OutpostModelProxyStatusCode;
  /** Actionable operator-facing guidance. Never contains credentials or placeholders. */
  actionableMessage: string;
  lastStartedAt?: number;
  lastRequestAt?: number;
  requestCount: number;
  rejectedCount: number;
  lastRejectionReason?: string;
  lastRejectionAt?: number;
  lastError?: string;
};

export type OutpostModelProxyRuntimeSnapshot = {
  proxies: OutpostModelProxyStatusEntry[];
  /** Listener-level rejections where no route matched (e.g. stale/wrong placeholder token). */
  listenerRejections?: OutpostModelProxyListenerRejection[];
};

export function isValidOutpostModelProxyId(value: unknown): value is string {
  return typeof value === "string" && PROXY_ID_PATTERN.test(value);
}

export function suggestOutpostModelProxyId(
  base: string,
  taken: ReadonlySet<string>,
): string {
  const stem = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^[^a-z]+/u, "")
    .replace(/-+$/u, "")
    .slice(0, 32)
    .replace(/-+$/u, "") || "proxy";
  const free = (id: string) => isValidCodexModelProviderId(id) && !taken.has(id);
  if (free(stem)) return stem;
  for (let suffix = 2; ; suffix += 1) {
    const tail = `-${suffix}`;
    const id = `${stem.slice(0, 32 - tail.length).replace(/-+$/u, "")}${tail}`;
    if (free(id)) return id;
  }
}

export function validateOutpostModelProxyUpstreamUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("An Outpost model proxy needs an upstream URL.");
  }
  let url: ParsedUrl;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("The upstream URL is not a valid URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("The upstream URL must use http or https.");
  }
  if (url.username || url.password) {
    throw new Error("Store the API key in Secure Storage, not in the upstream URL.");
  }
  if (url.search || url.hash) {
    throw new Error("The upstream URL cannot include a query string or fragment.");
  }
  return url.toString().replace(/\/+$/, "");
}

function parseIpv4Octets(
  host: string,
): { octets: [number, number, number, number]; hasLeadingZeros: boolean } | undefined {
  const match = IPV4_PATTERN.exec(host);
  if (!match) return undefined;
  const rawOctets = match.slice(1);
  const octets: number[] = [];
  let hasLeadingZeros = false;
  for (const raw of rawOctets) {
    if (raw.length > 1 && raw.startsWith("0")) hasLeadingZeros = true;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
    octets.push(n);
  }
  return {
    octets: octets as [number, number, number, number],
    hasLeadingZeros,
  };
}

function parseIpv6Hextets(host: string): number[] | undefined {
  const stripped = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!stripped || !stripped.includes(":")) return undefined;
  const halves = stripped.split("::");
  if (halves.length > 2) return undefined;

  const parseSide = (side: string, allowEmbeddedIpv4: boolean): number[] | undefined => {
    if (!side) return [];
    const parts = side.split(":");
    const result: number[] = [];
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (!part) return undefined;
      if (allowEmbeddedIpv4 && index === parts.length - 1 && part.includes(".")) {
        const ipv4 = parseIpv4Octets(part);
        if (!ipv4) return undefined;
        // Reject leading-zero IPv4 tails unless all-zero (which is caught as wildcard below).
        if (ipv4.hasLeadingZeros && !ipv4.octets.every((octet) => octet === 0)) return undefined;
        result.push((ipv4.octets[0] << 8) | ipv4.octets[1]);
        result.push((ipv4.octets[2] << 8) | ipv4.octets[3]);
      } else {
        if (!IPV6_GROUP_PATTERN.test(part)) return undefined;
        result.push(Number.parseInt(part, 16));
      }
    }
    return result;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0], true);
    if (!groups || groups.length !== 8) return undefined;
    return groups;
  }

  const left = parseSide(halves[0], false);
  const right = parseSide(halves[1], true);
  if (!left || !right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isWildcardIpv6(hextets: readonly number[]): boolean {
  if (hextets.every((group) => group === 0)) return true;
  // IPv4-mapped unspecified address ::ffff:0.0.0.0 / ::ffff:0:0
  return (
    hextets[0] === 0
    && hextets[1] === 0
    && hextets[2] === 0
    && hextets[3] === 0
    && hextets[4] === 0
    && hextets[5] === 0xffff
    && hextets[6] === 0
    && hextets[7] === 0
  );
}

/**
 * Format 8 IPv6 hextets into their RFC 5952 canonical representation so
 * equivalent spellings (`::1`, `[::1]`, `::0001`, `0:0:0:0:0:0:0:1`) always
 * collapse to the same endpoint key and listener.
 */
function formatCanonicalIpv6(hextets: readonly number[]): string {
  // RFC 5952 §5: IPv4-mapped IPv6 addresses use dotted-quad notation.
  if (
    hextets[0] === 0
    && hextets[1] === 0
    && hextets[2] === 0
    && hextets[3] === 0
    && hextets[4] === 0
    && hextets[5] === 0xffff
  ) {
    const a = (hextets[6]! >> 8) & 0xff;
    const b = hextets[6]! & 0xff;
    const c = (hextets[7]! >> 8) & 0xff;
    const d = hextets[7]! & 0xff;
    return `::ffff:${a}.${b}.${c}.${d}`;
  }

  // RFC 5952 §4.2: shorten the first longest run of >= 2 zero hextets.
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (hextets[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return hextets.map((group) => group.toString(16)).join(":");
  }
  const left = hextets.slice(0, bestStart).map((group) => group.toString(16)).join(":");
  const right = hextets.slice(bestStart + bestLen).map((group) => group.toString(16)).join(":");
  return `${left}::${right}`;
}

/**
 * Validate the host bind address. Loopback (`127.0.0.1`, `::1`, `localhost`)
 * and explicit non-wildcard interface IPs (such as a Docker bridge IP on Linux)
 * are allowed. Wildcards (`0.0.0.0`, `::`, `*`, alternate all-zero encodings,
 * and `::ffff:0.0.0.0`) are refused so the proxy is never exposed to an
 * untrusted LAN.
 */
export function validateOutpostModelProxyListenHost(value: unknown): string {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST;
  }
  if (typeof value !== "string") {
    throw new Error("Listen host must be a string.");
  }
  const trimmed = value.trim();
  if (!trimmed) return DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST;
  const lowered = trimmed.toLowerCase();
  if (lowered === "*") {
    throw new Error("Listen host cannot be a wildcard address (0.0.0.0 or ::). Use 127.0.0.1 or a specific bridge IP.");
  }
  if (/[\s/?#\\\0\r\n]/u.test(trimmed)) {
    throw new Error("Listen host contains invalid characters.");
  }
  if (lowered === "localhost") return "127.0.0.1";
  const ipv4 = parseIpv4Octets(trimmed);
  if (ipv4) {
    if (ipv4.octets.every((octet) => octet === 0)) {
      throw new Error("Listen host cannot be a wildcard address (0.0.0.0 or ::). Use 127.0.0.1 or a specific bridge IP.");
    }
    if (ipv4.hasLeadingZeros) {
      throw new Error("Listen host must be a canonical IPv4 address without leading zeros.");
    }
    return trimmed;
  }
  const ipv6 = parseIpv6Hextets(trimmed);
  if (ipv6) {
    if (isWildcardIpv6(ipv6)) {
      throw new Error("Listen host cannot be a wildcard address (0.0.0.0 or ::). Use 127.0.0.1 or a specific bridge IP.");
    }
    return formatCanonicalIpv6(ipv6);
  }
  throw new Error("Listen host must be 127.0.0.1, ::1, or a specific IP address.");
}

export function validateOutpostModelProxyListenPort(value: unknown): number {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error("Listen port must be a whole number from 1 to 65535.");
  }
  return value;
}

/**
 * Validate a placeholder token for an Outpost model proxy.
 * Placeholders appear as the first path segment of the Outpost provider's
 * `base_url` (`http://<egress>:<port>/<placeholder>/v1`), so they must be
 * single, non-empty URL path segments without traversal or control characters.
 */
export function validateOutpostModelProxyPlaceholder(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Placeholder token must be a string.");
  }
  const trimmed = value.trim();
  if (trimmed.length < MIN_OUTPOST_MODEL_PROXY_PLACEHOLDER_LENGTH) {
    throw new Error(`Placeholder token must be at least ${MIN_OUTPOST_MODEL_PROXY_PLACEHOLDER_LENGTH} characters.`);
  }
  if (trimmed.length > MAX_OUTPOST_MODEL_PROXY_PLACEHOLDER_LENGTH) {
    throw new Error(`Placeholder token must be at most ${MAX_OUTPOST_MODEL_PROXY_PLACEHOLDER_LENGTH} characters.`);
  }
  if (trimmed === "." || trimmed === ".." || /[\s/?#%\\\0\r\n]/u.test(trimmed)) {
    throw new Error("Placeholder token must be a single URL-safe token without spaces, slashes, or percent escapes.");
  }
  return trimmed;
}

export function outpostProxyPeers(proxy: OutpostModelProxyConfig, enrolled: readonly string[] = []): string[] {
  return proxy.allOutposts ? [...enrolled] : [proxy.authorizedPeerId, ...proxy.additionalPeerIds ?? []];
}

// Neither component permits a colon. Moving a grant within a list preserves its identity.
export function outpostProxyGrantId(proxyId: string, peerId: string): string {
  return `${proxyId}:${peerId}`;
}

export function validateOutpostModelProxies(value: unknown): OutpostModelProxyConfig[] {
  if (!Array.isArray(value) || value.length > OUTPOST_MODEL_PROXY_LIMIT) {
    throw new Error(`federation.outpost_model_proxies must contain at most ${OUTPOST_MODEL_PROXY_LIMIT} proxies.`);
  }
  const seen = new Set<string>();
  const linkedProviders = new Set<string>();
  return value.map((raw, index) => {
    const label = `federation.outpost_model_proxies[${index}]`;
    const entry = raw && typeof raw === "object" && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : undefined;
    if (!entry) throw new Error(`${label} must be a table.`);
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!isValidOutpostModelProxyId(id)) {
      throw new Error(`${label}.id must start with a lowercase letter and use only lowercase letters, digits, _ or -.`);
    }
    if (seen.has(id)) throw new Error(`${label}.id "${id}" is used twice.`);
    seen.add(id);
    const name = typeof entry.name === "string" && entry.name.trim()
      ? entry.name.trim().slice(0, 60)
      : id;
    const enabled = entry.enabled === undefined ? true : Boolean(entry.enabled);
    const authorizedPeerId = typeof entry.authorizedPeerId === "string" ? entry.authorizedPeerId.trim() : "";
    const allOutposts = entry.allOutposts === true;
    if (!allOutposts && !isFederationInstanceId(authorizedPeerId)) {
      throw new Error(`${label}.authorizedPeerId must be a valid Federation instance ID.`);
    }
    const additional = entry.additionalPeerIds === undefined ? [] : entry.additionalPeerIds;
    if (!Array.isArray(additional) || (allOutposts && (additional.length || authorizedPeerId || !entry.codexProviderId)) || additional.length > 63 || !additional.every(isFederationInstanceId)
      || new Set([authorizedPeerId, ...additional]).size !== additional.length + 1) {
      throw new Error(`${label} needs 1–64 distinct Federation peer IDs.`);
    }
    const codexProviderId = entry.codexProviderId;
    if (codexProviderId !== undefined && (typeof codexProviderId !== "string"
      || !isValidCodexModelProviderId(codexProviderId) || entry.apiKeyId)) {
      throw new Error(`${label} needs a valid Codex provider without a separate API key.`);
    }
    if (codexProviderId) {
      if (linkedProviders.has(codexProviderId)) throw new Error("Edit the existing proxy for this provider to add Outposts.");
      linkedProviders.add(codexProviderId);
    }
    const upstreamUrl = codexProviderId ? "" : validateOutpostModelProxyUpstreamUrl(entry.upstreamUrl);
    const listenHost = validateOutpostModelProxyListenHost(entry.listenHost);
    const listenPort = validateOutpostModelProxyListenPort(entry.listenPort);
    const apiKeyId = typeof entry.apiKeyId === "string" ? entry.apiKeyId.trim() : undefined;
    if (apiKeyId !== undefined && apiKeyId !== "" && !isValidApiKeyId(apiKeyId)) {
      throw new Error(`${label}.apiKeyId must be a valid API key id.`);
    }
    const placeholderFingerprint = typeof entry.placeholderFingerprint === "string"
      && entry.placeholderFingerprint.trim().length > 0
      && entry.placeholderFingerprint.trim().length <= 64
      && !/[\0\r\n]/u.test(entry.placeholderFingerprint)
      ? entry.placeholderFingerprint.trim()
      : undefined;
    return {
      id,
      name,
      enabled,
      authorizedPeerId,
      ...(allOutposts ? { allOutposts } : {}),
      ...(additional.length ? { additionalPeerIds: [...additional] } : {}),
      ...(codexProviderId ? { codexProviderId } : {}),
      upstreamUrl,
      listenHost,
      listenPort,
      ...(apiKeyId ? { apiKeyId } : {}),
      ...(placeholderFingerprint ? { placeholderFingerprint } : {}),
    };
  });
}

export type LegacyOutpostModelProxyMigrationParse = {
  id?: string;
  name?: string;
  upstreamUrl?: string;
  listenHost?: string;
  listenPort?: number;
  /** Extracted placeholder token (secret; caller must persist only in Secure Storage). */
  placeholder?: string;
  warnings: string[];
};

function stripOptionalQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseProviderBaseUrlForMigration(rawUrl: string): {
  listenPort?: number;
  placeholder?: string;
} {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return {};
    const port = parsed.port ? Number(parsed.port) : undefined;
    const listenPort = port !== undefined && Number.isInteger(port) && port >= 1 && port <= 65_535
      ? port
      : undefined;
    const segments = parsed.pathname.split("/").filter(Boolean);
    const candidate = segments[0];
    if (!candidate) return { ...(listenPort ? { listenPort } : {}) };
    const decoded = decodeURIComponent(candidate);
    const placeholder = validateOutpostModelProxyPlaceholder(decoded);
    return {
      ...(listenPort ? { listenPort } : {}),
      placeholder,
    };
  } catch {
    return {};
  }
}

/**
 * Parse an existing Outpost proxy configuration for one-step migration into
 * host PwrAgent ownership. Accepts any combination of:
 * - Legacy `.env` lines (`MODEL_PROXY_UPSTREAM`, `MODEL_PROXY_PLACEHOLDER`, `MODEL_PROXY_LISTEN`)
 * - Outpost `config.toml` `[[models.codex.providers]]` block (`id`, `name`, `base_url`)
 * - A standalone Outpost provider `base_url` (`http://pwragent-outpost-egress:8787/<placeholder>/v1`)
 * - A standalone placeholder token (`ph_...`)
 *
 * Security: never extracts or returns a raw `MODEL_PROXY_API_KEY` into non-secret
 * fields; emits a warning reminding the operator to store the key in PwrAgent's
 * Secure Storage (API Keys) instead.
 */
export function parseLegacyOutpostModelProxyInput(rawInput: string): LegacyOutpostModelProxyMigrationParse {
  const result: LegacyOutpostModelProxyMigrationParse = { warnings: [] };
  const trimmed = rawInput.trim();
  if (!trimmed) return result;

  const lines = trimmed.split(/\r?\n/u);
  let matchedStructured = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("[")) continue;

    // Key = value (TOML or .env)
    const eqIndex = line.indexOf("=");
    if (eqIndex > 0) {
      const key = line.slice(0, eqIndex).trim();
      const rawValue = stripOptionalQuotes(line.slice(eqIndex + 1));
      if (!rawValue) continue;

      if (key === "MODEL_PROXY_API_KEY" || key === "MODEL_PROXY_API_KEY_FILE") {
        matchedStructured = true;
        result.warnings.push(
          `Ignored ${key} from pasted text. Add the real upstream API key directly in PwrAgent Secure Storage (API Keys) and remove any plaintext key from .env files.`,
        );
        continue;
      }
      if (key === "MODEL_PROXY_UPSTREAM") {
        matchedStructured = true;
        try {
          result.upstreamUrl = validateOutpostModelProxyUpstreamUrl(rawValue);
        } catch (error) {
          result.warnings.push(error instanceof Error ? error.message : "Invalid MODEL_PROXY_UPSTREAM.");
        }
        continue;
      }
      if (key === "MODEL_PROXY_PLACEHOLDER") {
        matchedStructured = true;
        try {
          result.placeholder = validateOutpostModelProxyPlaceholder(rawValue);
        } catch (error) {
          result.warnings.push(error instanceof Error ? error.message : "Invalid MODEL_PROXY_PLACEHOLDER.");
        }
        continue;
      }
      if (key === "MODEL_PROXY_LISTEN") {
        matchedStructured = true;
        const lastColon = rawValue.lastIndexOf(":");
        if (lastColon > 0) {
          const hostPart = rawValue.slice(0, lastColon);
          const portPart = Number(rawValue.slice(lastColon + 1));
          try {
            result.listenHost = validateOutpostModelProxyListenHost(hostPart);
          } catch (error) {
            result.warnings.push(
              `${error instanceof Error ? error.message : "Invalid listen host."} Defaulting to ${DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST}.`,
            );
            result.listenHost = DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST;
          }
          try {
            result.listenPort = validateOutpostModelProxyListenPort(portPart);
          } catch (error) {
            result.warnings.push(error instanceof Error ? error.message : "Invalid listen port.");
          }
        }
        continue;
      }
      if (key === "id") {
        matchedStructured = true;
        if (isValidOutpostModelProxyId(rawValue)) result.id = rawValue;
        continue;
      }
      if (key === "name") {
        matchedStructured = true;
        result.name = rawValue.slice(0, 60);
        continue;
      }
      if (key === "base_url") {
        matchedStructured = true;
        const parsed = parseProviderBaseUrlForMigration(rawValue);
        if (parsed.listenPort && result.listenPort === undefined) result.listenPort = parsed.listenPort;
        if (parsed.placeholder && result.placeholder === undefined) result.placeholder = parsed.placeholder;
        continue;
      }
    }
  }

  // Fallback for single-line URL or single-line raw placeholder token.
  if (!matchedStructured && lines.length === 1) {
    if (/^https?:\/\//iu.test(trimmed)) {
      const parsed = parseProviderBaseUrlForMigration(trimmed);
      if (parsed.listenPort !== undefined) result.listenPort = parsed.listenPort;
      if (parsed.placeholder !== undefined) result.placeholder = parsed.placeholder;
    } else {
      try {
        result.placeholder = validateOutpostModelProxyPlaceholder(trimmed);
      } catch (error) {
        result.warnings.push(error instanceof Error ? error.message : "Could not parse input.");
      }
    }
  }

  return result;
}

/**
 * Redact the leading placeholder segment from a proxy request path so logs and
 * diagnostics never contain the bearer placeholder token.
 */
export function redactOutpostModelProxyPath(rawUrl: string | undefined): string {
  return (rawUrl || "").replace(/^\/[^/?#]+/u, "/<token>");
}

const STRICT_SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u;
export const MIN_OUTPOST_MODEL_SYNC_VERSION = "1.6.20";

/**
 * Validate a strict semver string (`major.minor.patch[-prerelease]`), excluding `"latest"`.
 */
export function isStrictOutpostSemver(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return STRICT_SEMVER_PATTERN.test(value.trim());
}

/**
 * Validate a target version for Outpost self-update (`"latest"` or strict semver).
 * Never allows npm flags, URLs, git refs, or shell metacharacters.
 */
export function isValidOutpostUpdateTargetVersion(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed === "latest" || STRICT_SEMVER_PATTERN.test(trimmed);
}

/**
 * Compare two strict semver strings (`major.minor.patch[-prerelease]`).
 * Returns -1 when left < right, 0 when equal, 1 when left > right, or undefined if either is unparseable.
 */
export function compareOutpostVersions(
  left: string | undefined,
  right: string | undefined,
): -1 | 0 | 1 | undefined {
  if (!left || !right) return undefined;
  const a = STRICT_SEMVER_PATTERN.exec(left.trim());
  const b = STRICT_SEMVER_PATTERN.exec(right.trim());
  if (!a || !b) return undefined;
  for (let i = 1; i <= 3; i += 1) {
    const na = Number(a[i]);
    const nb = Number(b[i]);
    if (na < nb) return -1;
    if (na > nb) return 1;
  }
  const preA = a[4];
  const preB = b[4];
  if (!preA && !preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  const partsA = preA.split(".");
  const partsB = preB.split(".");
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const numA = /^\d+$/u.test(pa) ? Number(pa) : undefined;
    const numB = /^\d+$/u.test(pb) ? Number(pb) : undefined;
    if (numA !== undefined && numB !== undefined) {
      if (numA < numB) return -1;
      if (numA > numB) return 1;
    } else if (numA !== undefined) {
      return -1;
    } else if (numB !== undefined) {
      return 1;
    } else if (pa < pb) {
      return -1;
    } else if (pa > pb) {
      return 1;
    }
  }
  return 0;
}

export type OutpostDiagnosticPeer = {
  id: string;
  label: string;
  role: "gateway" | "client" | "dual";
  permissionRole?: FederationPeerRole;
  status: string;
  capabilities: readonly string[];
  canRevoke?: boolean;
  revokedAt?: number;
  host?: {
    appVersion?: string;
    platform?: string;
    outpost?: {
      kind: "outpost";
      installKind?: "docker" | "npm" | "unknown";
      selfUpdateSupported?: boolean;
    };
  };
};

/**
 * Older Outposts (prior to advertising `host.outpost`) still identify themselves
 * by declaring containment (`permissionRole === "contained"`) while lacking
 * `outpost_model_sync_v1`. Require an active connection (offline directory entries
 * may omit capabilities) and exclude Windows (headless Outposts support Linux/macOS).
 * Never use this to grant auto-sync — only to surface upgrade and setup diagnostics.
 */
export function isLikelyLegacyOutpostPeer(peer: OutpostDiagnosticPeer): boolean {
  return (
    peer.role !== "gateway"
    && !peer.revokedAt
    && peer.status === "connected"
    && peer.host?.platform !== "win32"
    && peer.host?.outpost?.kind !== "outpost"
    && peer.permissionRole === "contained"
    && !(peer.capabilities ?? []).includes("outpost_model_sync_v1")
  );
}

export function isOutpostDiagnosticPeer(peer: OutpostDiagnosticPeer): boolean {
  return (
    !peer.revokedAt
    && peer.status !== "revoked"
    && (peer.host?.outpost?.kind === "outpost" || isLikelyLegacyOutpostPeer(peer))
  );
}

export type OutpostSetupDiagnosticCode =
  | "unmatched_placeholder_rejection"
  | "client_mode_topology"
  | "all_outposts_no_enrolled_peers"
  | "outpost_outdated"
  | "gateway_outdated"
  | "sibling_outpost_not_directly_enrolled"
  | "provider_id_conflict";

export type OutpostSetupDiagnostic = {
  id: string;
  code: OutpostSetupDiagnosticCode;
  severity: "error" | "warning";
  title: string;
  detail: string;
  remediation?: string;
  peerId?: string;
  peerLabel?: string;
  action?: "switch_to_dual" | "update_outpost";
  upgradeCommand?: string;
  /** Longer how-to, shown behind a disclosure so the summary stays one line. */
  steps?: string[];
  targetVersion?: string;
};

export function diagnoseOutpostModelProxySetup(input: {
  federationMode: "disabled" | "client" | "gateway" | "dual";
  localAppVersion?: string;
  localMemberRole?: FederationPeerRole;
  gatewayId?: string;
  peers: readonly OutpostDiagnosticPeer[];
  proxies: readonly Pick<OutpostModelProxyConfig, "id" | "name" | "enabled" | "allOutposts" | "authorizedPeerId" | "additionalPeerIds" | "listenHost" | "listenPort">[];
  runtime?: OutpostModelProxyRuntimeSnapshot;
}): OutpostSetupDiagnostic[] {
  const diagnostics: OutpostSetupDiagnostic[] = [];
  const activeProxies = input.proxies.filter((proxy) => proxy.enabled !== false);
  const gatewayPeer = input.peers.find((peer) =>
    (input.gatewayId && peer.id === input.gatewayId) || peer.role === "gateway");
  const gatewayLabel = gatewayPeer?.label || "your Federation gateway";

  // 1. Unmatched placeholder / path rejections on active listeners (HTTP 403).
  for (const rejection of input.runtime?.listenerRejections ?? []) {
    if (rejection.rejectedCount <= 0) continue;
    const endpoint = `${rejection.listenHost}:${rejection.listenPort}`;
    diagnostics.push({
      id: `unmatched:${endpoint}`,
      code: "unmatched_placeholder_rejection",
      severity: "error",
      title: `${endpoint} rejected ${rejection.rejectedCount} request${rejection.rejectedCount === 1 ? "" : "s"} (HTTP 403)`,
      detail: "An Outpost called with a placeholder token this host doesn't recognize. Its config.toml likely holds an old or mistyped token.",
      remediation: "Import the Outpost's current token, or rotate the token and copy the new provider entry to the Outpost.",
    });
  }

  // Classify active Outpost peers (both modern `host.outpost` and legacy contained Outposts).
  const outpostPeers = input.peers.filter((peer) =>
    peer.id !== input.gatewayId && isOutpostDiagnosticPeer(peer));
  const enrolledOutposts = outpostPeers.filter((peer) =>
    peer.canRevoke === true && peer.host?.outpost?.kind === "outpost");
  const siblingOutposts = outpostPeers.filter((peer) => !peer.canRevoke);
  const hasAllOutpostsProxy = activeProxies.some((proxy) => proxy.allOutposts === true);

  // 2. Client-mode machine trying to share/serve Outposts (e.g., Docker running on a Client laptop).
  if (
    input.federationMode === "client"
    && (activeProxies.length > 0 || siblingOutposts.length > 0)
  ) {
    const contained = input.localMemberRole === "contained";
    diagnostics.push({
      id: "topology:client-mode",
      code: "client_mode_topology",
      severity: activeProxies.length > 0 ? "error" : "warning",
      title: "Client mode can't configure Outposts",
      detail: `This machine is a Federation client, so its Outposts enroll on ${gatewayLabel} and only ${gatewayLabel} can sync models to them.${hasAllOutpostsProxy ? " \"All enrolled Outposts\" matches none here, so the proxy port is closed." : ""}`,
      remediation: contained
        ? `This machine is also contained, so it can't host Outpost model proxies. Share the provider from ${gatewayLabel}.`
        : `Switch to Dual mode to enroll local Outposts here while staying connected to ${gatewayLabel}, or share the provider from ${gatewayLabel}.`,
      ...(contained
        ? {}
        : {
            action: "switch_to_dual" as const,
            steps: [
              `Switch to Dual mode. This machine stays connected to ${gatewayLabel}.`,
              "Create an invite here and re-enroll the Outpost against this machine (host.docker.internal from Docker).",
              `Outposts enrolled here are managed from here, not through ${gatewayLabel}.`,
              `To keep the Outpost on ${gatewayLabel} instead, share the provider from ${gatewayLabel} and point the Outpost egress relay's port 8787 at it.`,
            ],
          }),
    });
  } else if (
    (input.federationMode === "gateway" || input.federationMode === "dual")
    && hasAllOutpostsProxy
    && enrolledOutposts.length === 0
  ) {
    // 3. Gateway/Dual mode with `all_outposts = true` but zero enrolled modern Outposts.
    const hasLegacyEnrolled = outpostPeers.some((peer) => peer.canRevoke === true && isLikelyLegacyOutpostPeer(peer));
    diagnostics.push({
      id: "topology:all-outposts-empty",
      code: "all_outposts_no_enrolled_peers",
      severity: "error",
      title: hasLegacyEnrolled ? "Enrolled Outposts are too old to sync" : "No Outposts enrolled here yet",
      detail: hasLegacyEnrolled
        ? "\"All enrolled Outposts\" serves only Outposts that report their identity, and the one enrolled here runs an older build. The proxy port is closed."
        : "\"All enrolled Outposts\" has nothing to serve, so the proxy port is closed.",
      remediation: hasLegacyEnrolled
        ? `Update the Outpost to PwrAgent ${input.localAppVersion ?? MIN_OUTPOST_MODEL_SYNC_VERSION}+, or grant it to this proxy by hand.`
        : "Enroll an Outpost on this machine and it is configured automatically.",
    });
  }

  const trimmedLocalVersion = typeof input.localAppVersion === "string"
    ? input.localAppVersion.trim()
    : undefined;
  const targetVersion = trimmedLocalVersion && isStrictOutpostSemver(trimmedLocalVersion)
    ? trimmedLocalVersion
    : undefined;

  // 4. Outdated upstream gateway (cannot auto-sync Outposts enrolled on it).
  if (
    gatewayPeer
    && gatewayPeer.status === "connected"
    && !(gatewayPeer.capabilities ?? []).includes("outpost_model_sync_v1")
    && (activeProxies.length > 0 || siblingOutposts.length > 0)
  ) {
    const gwVersion = gatewayPeer.host?.appVersion;
    diagnostics.push({
      id: `gateway-outdated:${gatewayPeer.id}`,
      code: "gateway_outdated",
      severity: "warning",
      title: `Update ${gatewayLabel} to sync Outposts`,
      detail: `${gatewayLabel} ${gwVersion ? `runs v${gwVersion}` : "runs an older build"}. Automatic Outpost model sync needs PwrAgent ${MIN_OUTPOST_MODEL_SYNC_VERSION} or later.`,
      remediation: `Update PwrAgent on ${gatewayLabel} to ${targetVersion ? `v${targetVersion}` : `v${MIN_OUTPOST_MODEL_SYNC_VERSION}+`} before sharing providers from it.`,
      peerId: gatewayPeer.id,
      peerLabel: gatewayLabel,
    });
  }

  // 5. Outdated Outpost peers (missing `outpost_model_sync_v1`, missing `host.outpost`, or older `appVersion`).
  for (const peer of outpostPeers) {
    const caps = peer.capabilities ?? [];
    const missingSync = peer.status === "connected" && !caps.includes("outpost_model_sync_v1");
    const legacyIdentity = peer.host?.outpost?.kind !== "outpost";
    const peerVersion = peer.host?.appVersion;
    const versionBehind = Boolean(
      peerVersion
      && targetVersion
      && compareOutpostVersions(peerVersion, targetVersion) === -1,
    );
    if (!missingSync && !legacyIdentity && !versionBehind) continue;

    const installKind = peer.host?.outpost?.installKind ?? "unknown";
    const canSelfUpdate = Boolean(
      input.localMemberRole !== "contained"
      && peer.canRevoke
      && peer.status === "connected"
      && !legacyIdentity
      && installKind !== "docker"
      && caps.includes("outpost_self_update_v1")
      && peer.host?.outpost?.selfUpdateSupported !== false,
    );
    const desiredLabel = targetVersion ? `v${targetVersion}` : `v${MIN_OUTPOST_MODEL_SYNC_VERSION}+`;
    const npmSpec = targetVersion ? `pwragent@${targetVersion}` : "pwragent@latest";
    // The Outpost Dockerfile copies `pwragent.tgz`; npm pack names the archive
    // after the resolved version and prints that name last, so stage it.
    const upgradeCommand = installKind === "docker" || legacyIdentity
      ? `mv "$(npm pack ${npmSpec} | tail -n 1)" pwragent.tgz && docker build -t pwragent-outpost:${targetVersion ?? "latest"} .`
      : `npm install -g ${npmSpec}`;
    const whyNoSelfUpdate = installKind === "docker"
      ? "Docker Outposts can't update in place. Rebuild the image on its Docker host, then recreate the container with the same volume."
      : input.localMemberRole === "contained"
        ? "Remote updates must be started from a full Federation gateway host."
        : !peer.canRevoke
          ? `Remote updates must be started from ${gatewayLabel}, where it is enrolled.`
          : peer.status !== "connected"
            ? `Wait for ${peer.label} to reconnect, or upgrade it on its host.`
            : peer.host?.outpost?.selfUpdateSupported === false
              ? "Remote update is off here, or the Outpost lacks a service manager that restarts it or a writable npm prefix. Upgrade it on its host."
              : "This build predates remote update. Upgrade it once on its host; later updates can run from here.";
    const cannotSync = missingSync || legacyIdentity;
    // A build at or past the sync release that still withholds sync is not
    // "too old"; say what is missing instead of naming a version it already has.
    const atSyncRelease = peerVersion !== undefined
      && (compareOutpostVersions(peerVersion, MIN_OUTPOST_MODEL_SYNC_VERSION) ?? -1) >= 0;

    diagnostics.push({
      id: `outpost-outdated:${peer.id}`,
      code: "outpost_outdated",
      severity: cannotSync ? "error" : "warning",
      title: cannotSync ? `${peer.label} can't sync models` : `Update available for ${peer.label}`,
      detail: cannotSync
        ? atSyncRelease
          ? `It runs v${peerVersion} but doesn't offer automatic model sync.`
          : `${peerVersion ? `It runs v${peerVersion}. ` : ""}Automatic model sync needs PwrAgent ${MIN_OUTPOST_MODEL_SYNC_VERSION} or later.`
        : `It runs v${peerVersion}; this host runs ${desiredLabel}.`,
      remediation: canSelfUpdate
        ? `Update installs PwrAgent ${desiredLabel} on ${peer.label} and restarts it.`
        : whyNoSelfUpdate,
      peerId: peer.id,
      peerLabel: peer.label,
      ...(canSelfUpdate ? { action: "update_outpost" as const } : {}),
      upgradeCommand,
      ...(targetVersion ? { targetVersion } : {}),
    });
  }

  // 6. Sibling Outposts visible from a Gateway/Dual host (enrolled on a different gateway).
  if (input.federationMode === "dual" && siblingOutposts.length > 0 && activeProxies.length > 0) {
    for (const peer of siblingOutposts) {
      diagnostics.push({
        id: `sibling:${peer.id}`,
        code: "sibling_outpost_not_directly_enrolled",
        severity: "warning",
        title: `${peer.label} is managed by ${gatewayLabel}`,
        detail: `It is enrolled on ${gatewayLabel}, so this machine won't configure it automatically.`,
        remediation: "To manage it here, re-enroll it with an invite from this machine.",
        steps: [
          "Create an invite on this machine.",
          `Re-enroll ${peer.label} with it, pointing its egress ports 47833 and 8787 at host.docker.internal.`,
        ],
        peerId: peer.id,
        peerLabel: peer.label,
      });
    }
  }

  // 7. Provider ID conflicts on synced Outposts (leftover manual `[[models.codex.providers]]` block).
  for (const grant of input.runtime?.proxies ?? []) {
    if (grant.provisioning !== "conflict") continue;
    const label = grant.authorizedPeerLabel ?? grant.authorizedPeerId;
    diagnostics.push({
      id: `conflict:${grant.id}:${grant.authorizedPeerId}`,
      code: "provider_id_conflict",
      severity: "error",
      title: `Provider "${grant.id}" is taken on ${label}`,
      detail: "Its config.toml already defines a provider with this ID (or Codex reserves it), so sync won't overwrite it.",
      remediation: "Remove that [[models.codex.providers]] entry from the Outpost, then choose Sync now. Or give this proxy a different ID.",
      peerId: grant.authorizedPeerId,
      peerLabel: label,
    });
  }

  return diagnostics;
}
