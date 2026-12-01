import { FORGE_PRODUCTS, type ForgeKind } from "./forge-product";

const CANONICAL_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?$/;

export type ForgeHostSelectionMode = "all" | "selected";

export type ForgeHostSelectionConfig = {
  mode: ForgeHostSelectionMode;
  allowedHosts: readonly string[];
};

export type DiscoveredForgeHost = {
  kind: ForgeKind;
  host: string;
  accounts: string[];
  activeLogin?: string;
  scopes?: string[];
  environmentToken?: string;
};

export type ForgeHostDiscoverySnapshot = {
  state: "ready" | "missing" | "upgrade" | "unavailable";
  hosts: DiscoveredForgeHost[];
};

export type ResolvedForgeHostRow = {
  kind: ForgeKind;
  host: string;
  enabled: boolean;
  discovered: boolean;
  accounts: string[];
  activeLogin?: string;
  scopes?: string[];
  environmentToken?: string;
};

/** Canonical lowercase hostname with optional non-default port. */
export function canonicalForgeHost(value: unknown): string | undefined {
  const host = typeof value === "string"
    ? value.trim().toLowerCase().replace(/:443$/, "")
    : "";
  return CANONICAL_HOST_PATTERN.test(host) ? host : undefined;
}

/**
 * GitHub Enterprise Cloud with Data Residency (`<tenant>.ghe.com`).
 * These tenancies use `https://api.<host>` and `GH_TOKEN` like github.com,
 * not `/api/v3` or `/api/graphql` like self-hosted GitHub Enterprise Server.
 */
export function isGithubCloudTenancyHost(host: string): boolean {
  const canonical = canonicalForgeHost(host);
  return Boolean(
    canonical
    && !canonical.includes(":")
    && canonical.endsWith(".ghe.com")
    && canonical.length > ".ghe.com".length,
  );
}

/** REST API root (without trailing slash) for github.com, *.ghe.com, or GHE Server. */
export function githubRestApiRoot(host: string): string {
  const canonical = canonicalForgeHost(host) ?? FORGE_PRODUCTS.github.saasHost;
  if (canonical === FORGE_PRODUCTS.github.saasHost) return "https://api.github.com";
  if (isGithubCloudTenancyHost(canonical)) return `https://api.${canonical}`;
  return `https://${canonical}/api/v3`;
}

/** GraphQL endpoint URL for github.com, *.ghe.com, or GHE Server. */
export function githubGraphqlApiUrl(host: string): string {
  const canonical = canonicalForgeHost(host) ?? FORGE_PRODUCTS.github.saasHost;
  if (canonical === FORGE_PRODUCTS.github.saasHost) return "https://api.github.com/graphql";
  if (isGithubCloudTenancyHost(canonical)) return `https://api.${canonical}/graphql`;
  return `https://${canonical}/api/graphql`;
}

/**
 * Base URL for `@octokit/graphql` (which appends `/graphql`).
 * Undefined for github.com so Octokit keeps its built-in default.
 */
export function githubGraphqlBaseUrl(host: string): string | undefined {
  const canonical = canonicalForgeHost(host) ?? FORGE_PRODUCTS.github.saasHost;
  if (canonical === FORGE_PRODUCTS.github.saasHost) return undefined;
  if (isGithubCloudTenancyHost(canonical)) return `https://api.${canonical}`;
  return `https://${canonical}/api`;
}

/** Stable per-forge, per-host key for independent rate limits, cooldowns, and slots. */
export function forgeHostBucketKey(kind: ForgeKind, host: string): string {
  const canonical = canonicalForgeHost(host) ?? host.trim().toLowerCase();
  return `${kind}:${canonical || FORGE_PRODUCTS[kind].saasHost}`;
}

export function normalizeForgeHostList(values: readonly unknown[] | undefined): string[] {
  const seen = new Set<string>();
  for (const entry of values ?? []) {
    const host = canonicalForgeHost(entry);
    if (host) seen.add(host);
  }
  return [...seen];
}

/**
 * Build the settings rows for one forge product (`github` or `gitlab`).
 * SaaS host appears first when present, followed by discovered hosts in order,
 * followed by any saved hosts not currently discovered.
 */
export function resolveForgeHostRows(params: {
  kind: ForgeKind;
  config: ForgeHostSelectionConfig;
  discovered: readonly DiscoveredForgeHost[];
  extraKnownHosts?: readonly string[];
}): ResolvedForgeHostRow[] {
  const saasHost = FORGE_PRODUCTS[params.kind].saasHost;
  const discoveredByHost = new Map<string, DiscoveredForgeHost>();
  for (const entry of params.discovered) {
    if (entry.kind !== params.kind) continue;
    const host = canonicalForgeHost(entry.host);
    if (host && !discoveredByHost.has(host)) {
      discoveredByHost.set(host, { ...entry, host });
    }
  }
  const allowedSet = new Set(normalizeForgeHostList(params.config.allowedHosts));
  const orderedHosts: string[] = [];
  const addHost = (raw: string | undefined) => {
    const host = canonicalForgeHost(raw);
    if (host && !orderedHosts.includes(host)) orderedHosts.push(host);
  };

  if (discoveredByHost.has(saasHost) || allowedSet.has(saasHost)) {
    addHost(saasHost);
  }
  for (const host of discoveredByHost.keys()) addHost(host);
  for (const host of allowedSet) addHost(host);
  for (const host of params.extraKnownHosts ?? []) addHost(host);

  return orderedHosts.map((host) => {
    const found = discoveredByHost.get(host);
    const enabled = params.config.mode === "all"
      ? true
      : allowedSet.has(host);
    return {
      kind: params.kind,
      host,
      enabled,
      discovered: Boolean(found),
      accounts: found?.accounts ?? [],
      ...(found?.activeLogin ? { activeLogin: found.activeLogin } : {}),
      ...(found?.scopes?.length ? { scopes: found.scopes } : {}),
      ...(found?.environmentToken ? { environmentToken: found.environmentToken } : {}),
    };
  });
}

/**
 * Whether requests to `host` are permitted for `kind`.
 * - In `"all"` mode (default): every discovered host, SaaS host, and explicitly
 *   known host is enabled.
 * - In `"selected"` mode (after unselecting any host): only hosts explicitly in
 *   `config.allowedHosts` are enabled, so newly discovered hosts stay off until
 *   selected.
 */
export function isForgeHostEnabled(params: {
  kind: ForgeKind;
  host: string;
  config: ForgeHostSelectionConfig;
  discovered?: readonly DiscoveredForgeHost[];
  extraKnownHosts?: readonly string[];
}): boolean {
  const canonical = canonicalForgeHost(params.host);
  if (!canonical) return false;
  if (params.config.mode === "selected") {
    return normalizeForgeHostList(params.config.allowedHosts).includes(canonical);
  }
  if (canonical === FORGE_PRODUCTS[params.kind].saasHost) return true;
  if (normalizeForgeHostList(params.config.allowedHosts).includes(canonical)) return true;
  if (normalizeForgeHostList(params.extraKnownHosts).includes(canonical)) return true;
  return (params.discovered ?? []).some(
    (entry) => entry.kind === params.kind && canonicalForgeHost(entry.host) === canonical,
  );
}

/**
 * Apply a user toggle for one host.
 * Unselecting any host transitions from `"all"` to `"selected"` (materializing
 * all other currently known hosts as allowed), so any future host discovered
 * later must be explicitly selected before PwrAgent checks it.
 */
export function toggleForgeHostSelection(params: {
  kind: ForgeKind;
  config: ForgeHostSelectionConfig;
  discovered: readonly DiscoveredForgeHost[];
  host: string;
  enabled: boolean;
  extraKnownHosts?: readonly string[];
}): { mode: ForgeHostSelectionMode; allowedHosts: string[] } {
  const target = canonicalForgeHost(params.host);
  const currentAllowed = normalizeForgeHostList(params.config.allowedHosts);
  if (!target) {
    return { mode: params.config.mode, allowedHosts: currentAllowed };
  }

  if (!params.enabled) {
    if (params.config.mode === "all") {
      const rows = resolveForgeHostRows({
        kind: params.kind,
        config: params.config,
        discovered: params.discovered,
        extraKnownHosts: params.extraKnownHosts,
      });
      return {
        mode: "selected",
        allowedHosts: rows.map((row) => row.host).filter((host) => host !== target),
      };
    }
    return {
      mode: "selected",
      allowedHosts: currentAllowed.filter((host) => host !== target),
    };
  }

  if (params.config.mode === "selected") {
    return {
      mode: "selected",
      allowedHosts: currentAllowed.includes(target)
        ? currentAllowed
        : [...currentAllowed, target],
    };
  }
  return {
    mode: "all",
    allowedHosts: currentAllowed,
  };
}
