import {
  DEFAULT_NETWORK_PROXY_MODE,
  PROTECTED_NO_PROXY_HOSTS,
  isNetworkProxyMode,
  mergeNoProxyEntries,
  parseNoProxyEntries,
  splitNoProxyInput,
  validateProxyUrl,
  type NetworkProxyKind,
  type NetworkProxyMode,
  type NetworkProxySettings,
} from "@pwragent/shared/network-proxy";
import type { DesktopSettingsConfigPatch } from "@pwragent/shared/contracts/settings";
import type { TomlEdit, TomlValue } from "./toml-editor";

/**
 * `[network.proxy]` in `config.toml`. Additive: no older shape exists, so
 * there is no legacy key to keep. URLs never hold a password.
 *
 * ```toml
 * [network.proxy]
 * mode = "manual"
 * http_proxy = "http://alice@proxy.corp.example:3128"
 * https_proxy = "http://alice@proxy.corp.example:3128"
 * all_proxy = "socks5h://proxy.corp.example:1080"
 * no_proxy = [".corp.example", "10.0.0.0/8"]
 * ```
 */
export type DesktopNetworkProxyConfig = {
  mode?: NetworkProxyMode;
  httpProxy?: string;
  httpsProxy?: string;
  allProxy?: string;
  noProxy?: string[];
};

export const NETWORK_PROXY_TABLE = ["network", "proxy"] as const;

const URL_KEYS = [
  { kind: "http", key: "httpProxy", toml: "http_proxy", label: "HTTP proxy" },
  { kind: "https", key: "httpsProxy", toml: "https_proxy", label: "HTTPS proxy" },
  { kind: "all", key: "allProxy", toml: "all_proxy", label: "SOCKS / all traffic proxy" },
] as const satisfies ReadonlyArray<{
  kind: NetworkProxyKind;
  key: keyof DesktopNetworkProxyConfig;
  toml: string;
  label: string;
}>;

function readTrimmedString(value: TomlValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Read the table as written. A hand-edited `no_proxy = "a, b"` string is
 * accepted beside the canonical array; an unknown `mode` reads as unset.
 */
export function readNetworkProxyConfig(
  table: Record<string, TomlValue> | undefined,
): DesktopNetworkProxyConfig {
  if (!table) return {};
  const noProxyValue = table.no_proxy;
  const noProxy = Array.isArray(noProxyValue)
    ? splitNoProxyInput(noProxyValue.filter((item): item is string => typeof item === "string"))
    : typeof noProxyValue === "string"
      ? splitNoProxyInput(noProxyValue)
      : undefined;
  const config: DesktopNetworkProxyConfig = {};
  if (isNetworkProxyMode(table.mode)) config.mode = table.mode;
  for (const { key, toml } of URL_KEYS) {
    const value = readTrimmedString(table[toml]);
    if (value !== undefined) config[key] = value;
  }
  if (noProxy && noProxy.length > 0) config.noProxy = noProxy;
  return config;
}

/** What the child-environment builder applies. */
export function resolveNetworkProxySettings(
  config: DesktopNetworkProxyConfig | undefined,
): NetworkProxySettings {
  return {
    mode: config?.mode ?? DEFAULT_NETWORK_PROXY_MODE,
    ...(config?.httpProxy ? { httpProxy: config.httpProxy } : {}),
    ...(config?.httpsProxy ? { httpsProxy: config.httpsProxy } : {}),
    ...(config?.allProxy ? { allProxy: config.allProxy } : {}),
    ...(config?.noProxy?.length ? { noProxy: config.noProxy } : {}),
  };
}

type NetworkProxyPatch = NonNullable<NonNullable<DesktopSettingsConfigPatch["network"]>["proxy"]>;

/**
 * Refuse a patch the writer would otherwise have to guess about: an invalid
 * URL, a password typed into a URL, or a new bypass entry no reader
 * understands. An entry already in config.toml is kept as written, so a
 * hand-edited one (`<local>`) never blocks saving the rest of the list.
 * Messages name the field, since they reach the operator as a save error.
 */
export function assertNetworkProxyPatch(
  patch: NetworkProxyPatch,
  current: DesktopNetworkProxyConfig | undefined,
): void {
  if (patch.mode !== undefined && !isNetworkProxyMode(patch.mode)) {
    throw new Error("Choose System, Manual or Direct for the proxy.");
  }
  for (const { kind, key, label } of URL_KEYS) {
    const value = patch[key];
    if (value === undefined) continue;
    const result = validateProxyUrl(value, kind);
    if (!result.ok) throw new Error(`${label}: ${result.error}`);
    if (!result.empty && result.password !== undefined) {
      throw new Error(`${label}: enter the password in its Password field, not in the URL.`);
    }
  }
  if (patch.noProxy !== undefined) {
    const kept = new Set(current?.noProxy ?? []);
    const invalid = parseNoProxyEntries(patch.noProxy).invalid.filter((entry) => !kept.has(entry));
    if (invalid.length > 0) {
      throw new Error(`Bypass list: not a host name, domain, IP address or CIDR range: ${invalid.join(", ")}`);
    }
  }
}

/** Path-based edits for a validated patch; defaults and blanks delete their key. */
export function networkProxyPatchEdits(patch: NetworkProxyPatch): TomlEdit[] {
  const edits: TomlEdit[] = [];
  if (patch.mode !== undefined) {
    edits.push(patch.mode === DEFAULT_NETWORK_PROXY_MODE
      ? { op: "delete", path: [...NETWORK_PROXY_TABLE, "mode"] }
      : { op: "set", path: [...NETWORK_PROXY_TABLE, "mode"], value: patch.mode });
  }
  for (const { kind, key, toml } of URL_KEYS) {
    const value = patch[key];
    if (value === undefined) continue;
    const result = validateProxyUrl(value, kind);
    edits.push(result.ok && !result.empty
      ? { op: "set", path: [...NETWORK_PROXY_TABLE, toml], value: result.url }
      : { op: "delete", path: [...NETWORK_PROXY_TABLE, toml] });
  }
  if (patch.noProxy !== undefined) {
    // As written: the form checks typed entries, and the assert above refuses
    // new invalid ones. Re-parsing here would drop a kept hand-edited entry.
    const entries = mergeNoProxyEntries(patch.noProxy).slice(PROTECTED_NO_PROXY_HOSTS.length);
    edits.push(entries.length > 0
      ? { op: "set", path: [...NETWORK_PROXY_TABLE, "no_proxy"], value: entries }
      : { op: "delete", path: [...NETWORK_PROXY_TABLE, "no_proxy"] });
  }
  return edits;
}
