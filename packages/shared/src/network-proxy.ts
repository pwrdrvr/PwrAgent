/**
 * Global outbound proxy settings for processes PwrAgent starts: provider
 * backends (Codex, Claude, ACP), local MCP servers, terminals and setup
 * commands.
 *
 * Invariants every caller relies on:
 * - Loopback is never proxied. Whenever the environment this module produces
 *   still carries a proxy, `NO_PROXY` starts with `localhost`, `127.0.0.1`
 *   and `::1`, whatever the operator or the login shell supplied. PwrAgent's
 *   MCP gateway, IPC endpoint, Codex App Server and same-machine Federation
 *   peers all listen on loopback.
 * - Proxy passwords never reach `config.toml`. The URL keeps at most a
 *   username; the password lives in secret storage and is joined in only when
 *   the child environment is built.
 * - Anything that may be logged or shown goes through
 *   `redactUrlCredentials` first.
 */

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
};
declare const URL: new (input: string) => ParsedUrl;

export type NetworkProxyMode = "system" | "manual" | "none";

export const NETWORK_PROXY_MODES: readonly NetworkProxyMode[] = ["system", "manual", "none"];

export const DEFAULT_NETWORK_PROXY_MODE: NetworkProxyMode = "system";

export function isNetworkProxyMode(value: unknown): value is NetworkProxyMode {
  return value === "system" || value === "manual" || value === "none";
}

export type NetworkProxyKind = "http" | "https" | "all";

export type NetworkProxyKindSpec = {
  kind: NetworkProxyKind;
  /** The uppercase variable name; the lowercase twin is derived. */
  envName: "HTTP_PROXY" | "HTTPS_PROXY" | "ALL_PROXY";
  /** URL schemes this variable accepts, preferred first. */
  schemes: readonly string[];
  defaultPort: (scheme: string) => number;
};

const httpDefaultPort = (scheme: string) => (scheme === "https" ? 443 : 80);

export const NETWORK_PROXY_KINDS: readonly NetworkProxyKindSpec[] = [
  { kind: "http", envName: "HTTP_PROXY", schemes: ["http", "https"], defaultPort: httpDefaultPort },
  { kind: "https", envName: "HTTPS_PROXY", schemes: ["http", "https"], defaultPort: httpDefaultPort },
  {
    kind: "all",
    envName: "ALL_PROXY",
    schemes: ["socks5h", "socks5", "socks4a", "socks4", "socks", "http", "https"],
    defaultPort: (scheme) => (scheme.startsWith("socks") ? 1080 : httpDefaultPort(scheme)),
  },
];

export function networkProxyKindSpec(kind: NetworkProxyKind): NetworkProxyKindSpec {
  return NETWORK_PROXY_KINDS.find((spec) => spec.kind === kind)!;
}

/** Hosts that always bypass the proxy. Order is the order they lead `NO_PROXY`. */
export const PROTECTED_NO_PROXY_HOSTS = ["localhost", "127.0.0.1", "::1"] as const;

/** Every variable this module owns, uppercase. */
export const NETWORK_PROXY_ENV_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"] as const;

/** What `[network.proxy]` holds once read. URLs carry no password. */
export type NetworkProxySettings = {
  mode: NetworkProxyMode;
  httpProxy?: string;
  httpsProxy?: string;
  allProxy?: string;
  noProxy?: readonly string[];
};

export type NetworkProxyPasswords = Partial<Record<NetworkProxyKind, string>>;

export function networkProxyUrlFor(
  settings: NetworkProxySettings,
  kind: NetworkProxyKind,
): string | undefined {
  switch (kind) {
    case "http":
      return settings.httpProxy;
    case "https":
      return settings.httpsProxy;
    case "all":
      return settings.allProxy;
  }
}

export type ProxyUrlValidation =
  | { ok: true; empty: true }
  | {
      ok: true;
      empty?: false;
      /** Scheme, username (if any), host and port as typed. Never a password. */
      url: string;
      scheme: string;
      host: string;
      port: number;
      /** True when the URL named no port and `port` is the scheme default. */
      portDefaulted: boolean;
      username?: string;
      /** A password typed into the URL, to move to secret storage. */
      password?: string;
    }
  | { ok: false; error: string };

const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\//i;
// Visible ASCII only. Rejecting whitespace and control characters keeps a URL
// from splitting into several variables or arguments anywhere downstream.
const NON_VISIBLE_ASCII = /[^\x21-\x7e]/;

function exampleUrl(spec: NetworkProxyKindSpec): string {
  const scheme = spec.schemes[0]!;
  return `${scheme}://proxy.example.com:${spec.defaultPort(scheme) === 1080 ? 1080 : 3128}`;
}

/**
 * Validate one proxy URL for the variable `kind`. Blank is valid (unset).
 * The returned `url` drops any password, a trailing `/`, and normalizes the
 * scheme and host case.
 */
export function validateProxyUrl(raw: string, kind: NetworkProxyKind): ProxyUrlValidation {
  const spec = networkProxyKindSpec(kind);
  const value = raw.trim();
  if (!value) return { ok: true, empty: true };
  if (NON_VISIBLE_ASCII.test(value) || value.includes(",")) {
    return { ok: false, error: "Remove spaces, commas and other separators from the URL." };
  }
  const match = SCHEME_PATTERN.exec(value);
  if (!match) {
    return { ok: false, error: `Start with a scheme, such as ${exampleUrl(spec)}.` };
  }
  const scheme = match[1]!.toLowerCase();
  if (!spec.schemes.includes(scheme)) {
    return { ok: false, error: `Use ${spec.schemes.map((candidate) => `${candidate}://`).join(", ")}.` };
  }
  const authority = value.slice(match[0].length).replace(/\/$/, "");
  if (/[/?#]/.test(authority)) {
    return { ok: false, error: "A proxy URL has no path, query or fragment." };
  }
  const at = authority.lastIndexOf("@");
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
  const portMatch = /:(\d+)$/.exec(hostPort);
  if (portMatch) {
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: "Use a port from 1 to 65535." };
    }
  } else if (/:[^\]]*$/.test(hostPort) && !hostPort.startsWith("[")) {
    return { ok: false, error: "Use a port from 1 to 65535." };
  }
  let parsed: ParsedUrl;
  try {
    // Parse with a scheme URL knows so special-scheme rules (socks5h) don't
    // change how the authority is read.
    parsed = new URL(`http://${authority}`);
  } catch {
    return { ok: false, error: "That is not a valid URL." };
  }
  if (!parsed.hostname) return { ok: false, error: "Add the proxy host." };
  const explicitPort = portMatch ? Number(portMatch[1]) : undefined;
  const username = parsed.username;
  const password = parsed.password;
  const host = parsed.hostname.toLowerCase();
  const url = `${scheme}://${username ? `${username}@` : ""}${host}${
    explicitPort !== undefined ? `:${explicitPort}` : ""
  }`;
  return {
    ok: true,
    url,
    scheme,
    host: host.startsWith("[") ? host.slice(1, -1) : host,
    port: explicitPort ?? spec.defaultPort(scheme),
    portDefaulted: explicitPort === undefined,
    ...(username ? { username: safeDecode(username) } : {}),
    ...(password ? { password: safeDecode(password) } : {}),
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Join a stored password into a validated, password-free proxy URL. */
export function proxyUrlWithPassword(url: string, password: string | undefined): string {
  if (!password) return url;
  const match = SCHEME_PATTERN.exec(url);
  if (!match) return url;
  const rest = url.slice(match[0].length);
  const at = rest.lastIndexOf("@");
  // No username: a password alone means nothing to a proxy.
  if (at < 0) return url;
  const userinfo = rest.slice(0, at);
  const username = userinfo.includes(":") ? userinfo.slice(0, userinfo.indexOf(":")) : userinfo;
  return `${match[0]}${username}:${encodeURIComponent(password)}@${rest.slice(at + 1)}`;
}

// `'`, `(`, `)`, `*` and `!` are legal unencoded in userinfo
// (`encodeURIComponent` leaves them), so only whitespace, the authority
// terminators and characters that can't appear unencoded end the match.
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"<>]+@/gi;

/**
 * Replace the userinfo of every URL in `text` with `***`. Covers a password,
 * and a token used as a username (`https://ghp_x@github.com`). Safe on any
 * string, so loggers apply it to everything they write.
 */
export function redactUrlCredentials(text: string): string {
  if (!text.includes("@")) return text;
  return text.replace(URL_CREDENTIALS, "$1***@");
}

/** For display only: keep the username, hide a password. */
export function maskProxyUrlPassword(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^:@/]*):[^/?#]*@/i, "$1$2:***@");
}

// ---------------------------------------------------------------------------
// NO_PROXY

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOST_LABEL = "[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?";
const DOMAIN_PATTERN = new RegExp(`^(?:\\*\\.|\\.)?${HOST_LABEL}(?:\\.${HOST_LABEL})*$`, "i");

function isIpv4(value: string): boolean {
  const match = IPV4_PATTERN.exec(value);
  return Boolean(match && match.slice(1).every((octet) => Number(octet) <= 255));
}

function isIpv6(value: string): boolean {
  if (!value.includes(":") || !/^[0-9a-f:.]+$/i.test(value)) return false;
  const doubleColons = value.split("::").length - 1;
  if (doubleColons > 1) return false;
  const groups = value.split(":").filter((group) => group !== "");
  const last = groups.at(-1);
  const embeddedV4 = last !== undefined && last.includes(".");
  if (embeddedV4 && !isIpv4(last)) return false;
  const width = groups.length + (embeddedV4 ? 1 : 0);
  if (groups.some((group, index) => !(embeddedV4 && index === groups.length - 1) && !/^[0-9a-f]{1,4}$/i.test(group))) {
    return false;
  }
  return doubleColons === 1 ? width < 8 : width === 8;
}

function validPort(value: string): boolean {
  const port = Number(value);
  return /^\d{1,5}$/.test(value) && port >= 1 && port <= 65535;
}

/**
 * One `NO_PROXY` entry as the common readers (curl, Go, Node, Python)
 * understand it: `*`, a host or domain (a leading `.` or `*.` matches
 * subdomains), an IPv4 or IPv6 address or CIDR range, and an optional port.
 */
export function isValidNoProxyEntry(entry: string): boolean {
  if (entry === "*") return true;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
  if (bracketed) return isIpv6(bracketed[1]!) && (bracketed[2] === undefined || validPort(bracketed[2]));
  const cidr = /^(.+)\/(\d{1,3})$/.exec(entry);
  if (cidr) {
    const bits = Number(cidr[2]);
    if (isIpv4(cidr[1]!)) return bits <= 32;
    if (isIpv6(cidr[1]!)) return bits <= 128;
    return false;
  }
  if (isIpv6(entry)) return true;
  const hostPort = /^(.+):(\d+)$/.exec(entry);
  const host = hostPort ? hostPort[1]! : entry;
  if (hostPort && !validPort(hostPort[2]!)) return false;
  if (isIpv4(host)) return true;
  if (/^[\d.]+$/.test(host)) return false;
  return host.length <= 253 && DOMAIN_PATTERN.test(host);
}

function canonicalNoProxyEntry(entry: string): string {
  const lowered = entry.toLowerCase();
  // `[::1]` and `::1` name the same host; keep the bare form readers agree on.
  const bracketed = /^\[([^\]]+)\]$/.exec(lowered);
  return bracketed ? bracketed[1]! : lowered;
}

export function isProtectedNoProxyEntry(entry: string): boolean {
  return (PROTECTED_NO_PROXY_HOSTS as readonly string[]).includes(canonicalNoProxyEntry(entry.trim()));
}

export type NoProxyParseResult = {
  /** Valid, lowercase, de-duplicated, in input order. Excludes protected hosts. */
  entries: string[];
  invalid: string[];
  /** Entries already present earlier in the input or among the protected hosts. */
  duplicates: string[];
};

/** Split on commas and whitespace, the separators readers accept. */
export function splitNoProxyInput(input: string | readonly string[]): string[] {
  const parts = typeof input === "string" ? [input] : input;
  return parts.flatMap((part) => part.split(/[\s,]+/)).map((part) => part.trim()).filter(Boolean);
}

/**
 * Parse operator-entered `NO_PROXY` entries strictly: anything a reader
 * might misread is reported as invalid rather than passed along.
 */
export function parseNoProxyEntries(input: string | readonly string[]): NoProxyParseResult {
  const entries: string[] = [];
  const invalid: string[] = [];
  const duplicates: string[] = [];
  const seen = new Set<string>(PROTECTED_NO_PROXY_HOSTS);
  for (const raw of splitNoProxyInput(input)) {
    if (!isValidNoProxyEntry(raw)) {
      invalid.push(raw);
      continue;
    }
    const canonical = canonicalNoProxyEntry(raw);
    if (seen.has(canonical)) {
      duplicates.push(raw);
      continue;
    }
    seen.add(canonical);
    entries.push(canonical);
  }
  return { entries, invalid, duplicates };
}

/**
 * The full `NO_PROXY` list: protected loopback hosts first, then `entries`
 * without duplicates. `entries` may come from a login shell, so they are kept
 * as written unless they are empty or hold characters no reader accepts.
 */
export function mergeNoProxyEntries(...lists: ReadonlyArray<readonly string[]>): string[] {
  const merged: string[] = [...PROTECTED_NO_PROXY_HOSTS];
  const seen = new Set<string>(PROTECTED_NO_PROXY_HOSTS);
  for (const raw of lists.flatMap((list) => splitNoProxyInput(list))) {
    if (NON_VISIBLE_ASCII.test(raw)) continue;
    const canonical = canonicalNoProxyEntry(raw);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    merged.push(raw);
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Child-process environment

export type ProxyEnvironment = Record<string, string | undefined>;

function isProxyEnvName(name: string): boolean {
  return (NETWORK_PROXY_ENV_NAMES as readonly string[]).includes(name.toUpperCase());
}

/** Every value set under `name` in any casing, uppercase first. */
function readAllCasings(env: ProxyEnvironment, upperName: string): string[] {
  return Object.keys(env)
    .filter((key) => key.toUpperCase() === upperName)
    .sort((a, b) => (a === upperName ? -1 : b === upperName ? 1 : a.localeCompare(b)))
    .map((key) => env[key])
    .filter((value): value is string => typeof value === "string" && value.trim() !== "");
}

function deleteAllCasings(env: ProxyEnvironment, upperName: string): void {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upperName) delete env[key];
  }
}

/**
 * Windows treats variable names case-insensitively, so it gets one uppercase
 * name. Elsewhere curl, wget and Python read the lowercase name (curl ignores
 * `HTTP_PROXY` altogether) while Go and Node read either, so both are set.
 */
function setBothCasings(env: ProxyEnvironment, upperName: string, value: string, platform: string): void {
  deleteAllCasings(env, upperName);
  env[upperName] = value;
  if (platform !== "win32") env[upperName.toLowerCase()] = value;
}

export function hasProxyEnvironment(env: ProxyEnvironment): boolean {
  return NETWORK_PROXY_KINDS.some((spec) => readAllCasings(env, spec.envName).length > 0);
}

/**
 * Apply the proxy settings to `env` in place and return it.
 *
 * - `system` keeps the inherited proxy variables. If any proxy is present,
 *   loopback is put in front of the inherited `NO_PROXY`.
 * - `manual` removes every inherited proxy variable, then sets the configured
 *   URLs (with their stored passwords) and the merged `NO_PROXY`.
 * - `none` removes every proxy variable.
 */
export function applyNetworkProxyEnvironment<T extends ProxyEnvironment>(
  env: T,
  settings: NetworkProxySettings,
  options: { passwords?: NetworkProxyPasswords; platform?: string } = {},
): T {
  const platform = options.platform ?? "linux";
  if (settings.mode === "none") {
    for (const name of NETWORK_PROXY_ENV_NAMES) deleteAllCasings(env, name);
    return env;
  }
  if (settings.mode === "manual") {
    for (const name of NETWORK_PROXY_ENV_NAMES) deleteAllCasings(env, name);
    for (const spec of NETWORK_PROXY_KINDS) {
      const raw = networkProxyUrlFor(settings, spec.kind);
      if (!raw) continue;
      const validation = validateProxyUrl(raw, spec.kind);
      // The writer validates; a hand-edited file can still hold anything.
      if (!validation.ok || validation.empty) continue;
      const password = options.passwords?.[spec.kind] ?? validation.password;
      setBothCasings(env, spec.envName, proxyUrlWithPassword(validation.url, password), platform);
    }
    if (hasProxyEnvironment(env)) {
      setBothCasings(
        env,
        "NO_PROXY",
        mergeNoProxyEntries(parseNoProxyEntries(settings.noProxy ?? []).entries).join(","),
        platform,
      );
    }
    return env;
  }
  if (platform === "win32") collapseWindowsCasings(env);
  if (hasProxyEnvironment(env)) {
    const inherited = readAllCasings(env, "NO_PROXY");
    setBothCasings(env, "NO_PROXY", mergeNoProxyEntries(inherited).join(","), platform);
  }
  return env;
}

/**
 * A merged environment object can hold `HTTP_PROXY` and `http_proxy` at
 * once, but Windows keeps one variable per name and which one a child sees
 * depends on spawn order. Keep the uppercase value (else the first set one).
 */
function collapseWindowsCasings(env: ProxyEnvironment): void {
  for (const name of NETWORK_PROXY_ENV_NAMES) {
    const keys = Object.keys(env).filter((key) => key.toUpperCase() === name);
    if (keys.length <= 1) continue;
    const [value] = readAllCasings(env, name);
    deleteAllCasings(env, name);
    if (value !== undefined) env[name] = value;
  }
}

/** Only the proxy variables of `env`, for handing to an allowlisted child. */
export function pickProxyEnvironment(env: ProxyEnvironment): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && isProxyEnvName(key)) picked[key] = value;
  }
  return picked;
}

/** The proxy variables of `env` with credentials hidden, for diagnostics. */
export function describeProxyEnvironment(env: ProxyEnvironment): Array<{ name: string; value: string }> {
  return Object.entries(pickProxyEnvironment(env))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, value: redactUrlCredentials(value) }));
}

/** A stable key for caching an environment built from these settings. */
export function networkProxyCacheKey(settings: NetworkProxySettings, passwords: NetworkProxyPasswords): string {
  return JSON.stringify([
    settings.mode,
    settings.httpProxy ?? "",
    settings.httpsProxy ?? "",
    settings.allProxy ?? "",
    settings.noProxy ?? [],
    // Presence and length only: the key is held in memory beside the env,
    // never logged, but there's no reason for it to carry the secret.
    NETWORK_PROXY_KINDS.map((spec) => passwords[spec.kind]?.length ?? 0),
    simpleHash(NETWORK_PROXY_KINDS.map((spec) => passwords[spec.kind] ?? "").join("\u0000")),
  ]);
}

function simpleHash(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
