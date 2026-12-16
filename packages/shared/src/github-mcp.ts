import { canonicalForgeHost, isGithubCloudTenancyHost } from "./forge-hosts";

/**
 * GitHub's MCP server as a PwrAgent-managed connection.
 *
 * Neither of the general paths can reach it without hand setup. GitHub's
 * hosted server names `github.com/login/oauth` as its sign-in server, which
 * has no dynamic client registration, and a Server URL connection cannot send
 * a fixed bearer header. So a GitHub connection holds its own host (absent =
 * `github.com`), account source (the GitHub CLI sign-in, read on each connect,
 * or a stored token) and server choice (GitHub-hosted on `github.com` or
 * `*.ghe.com` tenants, or `github-mcp-server stdio` on this computer), and
 * this module turns those into GitHub's documented headers and flags.
 *
 * Header and flag names follow github/github-mcp-server:
 * `docs/remote-server.md`, `docs/feature-flags.md` and
 * `cmd/github-mcp-server/main.go`.
 */

export const GITHUB_MCP_PUBLIC_HOST = "github.com";
export const GITHUB_MCP_HOSTED_URL = "https://api.githubcopilot.com/mcp/";
export const GITHUB_MCP_HOSTED_HOST = "api.githubcopilot.com";
/** The program the local server option runs, resolved on the login PATH. */
export const GITHUB_MCP_LOCAL_PROGRAM = "github-mcp-server";
/** The variable `github-mcp-server stdio` reads its token from. */
export const GITHUB_MCP_TOKEN_ENV = "GITHUB_PERSONAL_ACCESS_TOKEN";
/** The variable `github-mcp-server` reads a custom GitHub host from. */
export const GITHUB_MCP_HOST_ENV = "GITHUB_HOST";

/** Whose access a GitHub connection uses. */
export type GithubMcpAccountSource = "gh_cli" | "token";
/** Where its server runs. */
export type GithubMcpServerLocation = "hosted" | "local";
/** Which GitHub deployment a host belongs to. */
export type GithubMcpDeployment = "github" | "tenant" | "server";

export function isGithubMcpAccountSource(value: unknown): value is GithubMcpAccountSource {
  return value === "gh_cli" || value === "token";
}

export function isGithubMcpServerLocation(value: unknown): value is GithubMcpServerLocation {
  return value === "hosted" || value === "local";
}

/**
 * Every toolset the form offers, in the order it shows them. The first ten
 * are always visible; the rest sit behind "More toolsets".
 */
export const GITHUB_MCP_TOOLSETS = [
  "context",
  "repos",
  "issues",
  "users",
  "discussions",
  "notifications",
  "projects",
  "pull_requests",
  "actions",
  "code_security",
  "gists",
  "labels",
  "git",
  "orgs",
  "stargazers",
  "code_quality",
  "dependabot",
  "secret_protection",
  "security_advisories",
  "copilot",
  "copilot_issue_intents",
  "governance",
] as const;

export type GithubMcpToolset = (typeof GITHUB_MCP_TOOLSETS)[number];

/** How many toolsets the form shows before "More toolsets". */
export const GITHUB_MCP_PRIMARY_TOOLSET_COUNT = 10;

/**
 * Toolsets PwrAgent's own forge tools already cover. Their own tools keep the
 * PR chips, watches and Continue After in sync, so GitHub's copies start off.
 */
export const GITHUB_MCP_BUILT_IN_OVERLAP_TOOLSETS: readonly GithubMcpToolset[] = [
  "pull_requests",
  "actions",
];

/**
 * GitHub's own default set (context, repos, issues, pull_requests, users)
 * without the toolsets PwrAgent already covers.
 */
export const GITHUB_MCP_DEFAULT_TOOLSETS: readonly GithubMcpToolset[] = [
  "context",
  "repos",
  "issues",
  "users",
];

export function isGithubMcpToolset(value: unknown): value is GithubMcpToolset {
  return GITHUB_MCP_TOOLSETS.some((toolset) => toolset === value);
}

/**
 * Known toolsets only, each once, in catalog order. GitHub ignores a name it
 * does not know, so keeping one would only make the row claim a toolset
 * nobody gets.
 */
export function normalizeGithubMcpToolsets(values: unknown): GithubMcpToolset[] {
  if (!Array.isArray(values)) return [];
  const chosen = new Set(values.filter(isGithubMcpToolset));
  return GITHUB_MCP_TOOLSETS.filter((toolset) => chosen.has(toolset));
}

/** Optional GitHub MCP feature flags sent via `X-MCP-Features` / `--features`. */
export const GITHUB_MCP_FEATURE_FLAGS = [
  "skills",
  "pull_request_artifacts",
  "issue_artifacts",
] as const;

export type GithubMcpFeatureFlag = (typeof GITHUB_MCP_FEATURE_FLAGS)[number];

/** A GitHub connection as stored. */
export type GithubMcpSettings = {
  /**
   * Canonical GitHub host (e.g. `acme.ghe.com` or `github.acme.com`).
   * Omitted/absent means `github.com`.
   */
  host?: string;
  account: GithubMcpAccountSource;
  server: GithubMcpServerLocation;
  /**
   * The absolute path of `github-mcp-server`, for the local server only.
   * Absent on a federation peer's copy: it describes the owner's machine.
   */
  command?: string;
  /** Never empty: GitHub reads an empty list as its own defaults. */
  toolsets: GithubMcpToolset[];
  readOnly: boolean;
  skills: boolean;
  /** Enable GitHub MCP's `pull_request_artifacts` preview feature flag. */
  pullRequestArtifacts?: boolean;
  /** Enable GitHub MCP's `issue_artifacts` preview feature flag. */
  issueArtifacts?: boolean;
};

/** A GitHub connection as the Settings form submits it. */
export type GithubMcpSettingsInput = {
  /**
   * Canonical GitHub host. Absent or `github.com` targets public GitHub.
   */
  host?: string;
  account: GithubMcpAccountSource;
  server: GithubMcpServerLocation;
  /**
   * The local server's program, a name looked up on the login PATH or a full
   * path. Absent uses `github-mcp-server`.
   */
  command?: string;
  toolsets: string[];
  readOnly: boolean;
  skills: boolean;
  pullRequestArtifacts?: boolean;
  issueArtifacts?: boolean;
  /**
   * A personal access token, for the token account only. On an edit,
   * omitting it keeps the stored one, so the window never reads it back.
   */
  token?: string;
};

export function defaultGithubMcpSettingsInput(): GithubMcpSettingsInput {
  return {
    account: "gh_cli",
    server: "hosted",
    toolsets: [...GITHUB_MCP_DEFAULT_TOOLSETS],
    readOnly: false,
    skills: true,
  };
}

/** Validate a port suffix on a canonical host string (`host:port`). */
function hasValidPort(host: string): boolean {
  const colon = host.lastIndexOf(":");
  if (colon === -1) return true;
  const portText = host.slice(colon + 1);
  if (!/^\d{1,5}$/.test(portText)) return false;
  const port = Number(portText);
  return port >= 1 && port <= 65_535;
}

/** Canonical host for a GitHub MCP connection; absent means `github.com`. */
export function githubMcpHost(settings?: { host?: string }): string {
  const raw = settings?.host?.trim();
  if (!raw) return GITHUB_MCP_PUBLIC_HOST;
  const canonical = canonicalForgeHost(raw.replace(/\.$/, ""));
  return canonical && hasValidPort(canonical) ? canonical : GITHUB_MCP_PUBLIC_HOST;
}

/** Canonical non-public GitHub host, or undefined when invalid or `github.com`. */
export function canonicalGithubMcpHost(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\.$/, "");
  if (!trimmed) return undefined;
  const canonical = canonicalForgeHost(trimmed);
  if (!canonical || !hasValidPort(canonical)) return undefined;
  return canonical;
}

/** Whether `host` is a `<tenant>.ghe.com` isolated cloud tenancy (not `api.ghe.com`, `copilot-api.ghe.com`, or nested subdomains). */
function isTenantGheHost(canonical: string): boolean {
  if (!isGithubCloudTenancyHost(canonical)) return false;
  const prefix = canonical.slice(0, -".ghe.com".length);
  return !prefix.includes(".") && prefix !== "api" && prefix !== "copilot-api";
}

/** Deployment classification for a canonical GitHub host. */
export function githubMcpDeployment(host: string): GithubMcpDeployment {
  const canonical = canonicalGithubMcpHost(host) ?? GITHUB_MCP_PUBLIC_HOST;
  if (canonical === GITHUB_MCP_PUBLIC_HOST) return "github";
  if (isTenantGheHost(canonical)) return "tenant";
  return "server";
}

/** Human label for an enterprise deployment; undefined for public GitHub. */
export function githubMcpDeploymentLabel(deployment: GithubMcpDeployment): string | undefined {
  if (deployment === "tenant") return "GHE.com tenant";
  if (deployment === "server") return "Enterprise Server";
  return undefined;
}

/** Hosted MCP server host for `host`, or undefined when GitHub hosts none (Enterprise Server). */
export function githubMcpHostedHost(host: string): string | undefined {
  const canonical = canonicalGithubMcpHost(host) ?? GITHUB_MCP_PUBLIC_HOST;
  const deployment = githubMcpDeployment(canonical);
  if (deployment === "github") return GITHUB_MCP_HOSTED_HOST;
  if (deployment === "tenant") return `copilot-api.${canonical}`;
  return undefined;
}

/** Hosted MCP server URL for `host`, or undefined when GitHub hosts none (Enterprise Server). */
export function githubMcpHostedUrl(host: string): string | undefined {
  const canonical = canonicalGithubMcpHost(host) ?? GITHUB_MCP_PUBLIC_HOST;
  const deployment = githubMcpDeployment(canonical);
  if (deployment === "github") return GITHUB_MCP_HOSTED_URL;
  if (deployment === "tenant") return `https://copilot-api.${canonical}/mcp`;
  return undefined;
}

/** Whether `host` carries an explicit port (`gh auth login` rejects ports). */
export function githubMcpHostHasPort(host: string): boolean {
  const canonical = canonicalGithubMcpHost(host);
  return Boolean(canonical && canonical.includes(":"));
}

/** Personal access token creation page for `host`. */
export function githubMcpTokenUrl(host: string): string {
  const canonical = canonicalGithubMcpHost(host) ?? GITHUB_MCP_PUBLIC_HOST;
  return `https://${canonical}/settings/tokens`;
}

/**
 * The GitHub host a hosted MCP URL belongs to, or undefined when `value` is
 * not GitHub's hosted MCP server (`api.githubcopilot.com` → `"github.com"`,
 * `copilot-api.<tenant>.ghe.com` → `"<tenant>.ghe.com"`).
 */
export function githubMcpServerUrlHost(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // No URL global in this package. The authority is what follows an
  // optional http(s) scheme, up to the first path, query or fragment; any
  // user info and port are dropped before the host is compared.
  const match = /^(?:https?:\/\/)?([^/?#\s]+)(?:[/?#]|$)/i.exec(trimmed);
  if (!match) return undefined;
  const authority = match[1]!.slice(match[1]!.lastIndexOf("@") + 1);
  if (authority.includes(":") && !hasValidPort(authority)) {
    return undefined;
  }
  const host = authority.replace(/:\d*$/, "").toLowerCase().replace(/\.$/, "");
  if (host === GITHUB_MCP_HOSTED_HOST) return GITHUB_MCP_PUBLIC_HOST;
  if (host.startsWith("copilot-api.")) {
    const tenant = host.slice("copilot-api.".length);
    const canonical = canonicalGithubMcpHost(tenant);
    if (canonical && isTenantGheHost(canonical)) return canonical;
  }
  return undefined;
}

/** Whether `value` is GitHub's hosted MCP address (public or GHE.com tenant), typed with or without a scheme. */
export function isGithubMcpServerUrl(value: string): boolean {
  return githubMcpServerUrlHost(value) !== undefined;
}

const PUBLIC_GITHUB_ALIASES = new Set([
  "github.com",
  "www.github.com",
  "api.github.com",
  "api.githubcopilot.com",
]);

const RESERVED_GITHUB_MCP_HOSTS = new Set([
  "ghe.com",
  "api.ghe.com",
  "copilot-api.ghe.com",
  "gitlab.com",
  "www.github.com",
  "api.github.com",
  "api.githubcopilot.com",
]);

/**
 * Whether `host` is a reserved alias or non-GitHub root that cannot be saved
 * directly as a GitHub MCP host (e.g. `ghe.com`, `api.ghe.com`, `api.github.com`,
 * or a `copilot-api.<tenant>.ghe.com` endpoint instead of `<tenant>.ghe.com`).
 */
export function isReservedGithubMcpHost(host: string): boolean {
  const canonical = canonicalGithubMcpHost(host);
  if (!canonical) return false;
  const bare = canonical.includes(":") ? canonical.slice(0, canonical.lastIndexOf(":")) : canonical;
  if (RESERVED_GITHUB_MCP_HOSTS.has(bare)) return true;
  if (bare.startsWith("api.") && isTenantGheHost(bare.slice("api.".length))) return true;
  if (bare.startsWith("copilot-api.") && isTenantGheHost(bare.slice("copilot-api.".length))) return true;
  return false;
}

export type GithubHostInput =
  | {
      host: string;
      deployment: "tenant" | "server";
      /** What the host was read from, driving the confirmation line copy. */
      from: "host" | "url" | "copilot" | "api";
      /** Set when a `copilot-api.<tenant>.ghe.com` URL was pasted. */
      serverHint?: "hosted";
      /** True when the input started with `http://`. */
      insecure?: boolean;
    }
  | {
      error: "empty" | "public" | "invalid";
    };

/**
 * Parse a free-text enterprise host or pasted GitHub URL into a canonical
 * enterprise host and deployment classification.
 */
export function parseGithubHostInput(text: string): GithubHostInput {
  const trimmed = text.trim();
  if (!trimmed) return { error: "empty" };
  if (/\s/.test(trimmed)) return { error: "invalid" };

  let rest = trimmed;
  let hadScheme = false;
  let insecure = false;
  let isSsh = false;
  let hadScp = false;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== "https" && scheme !== "http" && scheme !== "ssh") return { error: "invalid" };
    hadScheme = true;
    insecure = scheme === "http";
    isSsh = scheme === "ssh";
    rest = rest.slice(schemeMatch[0].length);
  } else {
    // Accept SCP-style git remote addresses such as `git@github.acme.com:acme/repo.git`.
    const scpMatch = /^([^/@:\s]+)@([^/:@\s]+):(.+)$/.exec(rest);
    if (scpMatch) {
      hadScp = true;
      isSsh = true;
      rest = scpMatch[2]!;
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(rest) && !/^[^/:]+:\d+(?:[/?#]|$)/.test(rest)) {
      return { error: "invalid" };
    }
  }

  const sepIndex = rest.search(/[/?#]/);
  const hadExtra = sepIndex !== -1;
  const rawAuthority = sepIndex === -1 ? rest : rest.slice(0, sepIndex);
  if (!rawAuthority || rawAuthority.includes("*")) return { error: "invalid" };

  const atIndex = rawAuthority.lastIndexOf("@");
  const hadUserInfo = atIndex !== -1;
  const hostPort = atIndex === -1 ? rawAuthority : rawAuthority.slice(atIndex + 1);
  if (!hostPort) return { error: "invalid" };

  // Strip trailing dot on hostname before port, if any. For `ssh://`, drop the
  // SSH port because HTTPS API and MCP traffic won't use it.
  const colonIndex = hostPort.lastIndexOf(":");
  const rawHostname = colonIndex === -1 ? hostPort : hostPort.slice(0, colonIndex);
  const rawPort = colonIndex === -1 || isSsh ? "" : hostPort.slice(colonIndex);
  const cleanedHostPort = `${rawHostname.replace(/\.$/, "")}${rawPort}`;
  const canonical = canonicalGithubMcpHost(cleanedHostPort);
  if (!canonical) return { error: "invalid" };

  const bareHost = canonical.includes(":") ? canonical.slice(0, canonical.lastIndexOf(":")) : canonical;
  if (PUBLIC_GITHUB_ALIASES.has(bareHost)) return { error: "public" };
  if (bareHost === "ghe.com" || bareHost === "gitlab.com") return { error: "invalid" };

  if (bareHost.startsWith("copilot-api.") && !canonical.includes(":")) {
    const tenant = bareHost.slice("copilot-api.".length);
    if (isTenantGheHost(tenant)) {
      return {
        host: tenant,
        deployment: "tenant",
        from: "copilot",
        serverHint: "hosted",
        ...(insecure ? { insecure: true } : {}),
      };
    }
    if (tenant === "ghe.com") return { error: "invalid" };
  }

  if (bareHost.startsWith("api.") && !canonical.includes(":")) {
    const tenant = bareHost.slice("api.".length);
    if (isTenantGheHost(tenant)) {
      return {
        host: tenant,
        deployment: "tenant",
        from: "api",
        ...(insecure ? { insecure: true } : {}),
      };
    }
    if (tenant === "ghe.com") return { error: "invalid" };
  }

  const deployment = githubMcpDeployment(canonical);
  if (deployment === "github") return { error: "public" };
  const from = hadScheme || hadExtra || hadUserInfo || hadScp ? "url" : "host";
  return {
    host: canonical,
    deployment,
    from,
    ...(insecure ? { insecure: true } : {}),
  };
}

/**
 * Inspect a stdio MCP server definition to see if it runs `github-mcp-server`,
 * extracting its target host from `--gh-host` or `GITHUB_HOST` when present.
 */
export function extractGithubMcpStdioHost(input: {
  command?: string;
  args?: readonly string[];
  env?: ReadonlyArray<{ name: string; value?: string }>;
}): { host?: string; enterprise: boolean; command?: string } | undefined {
  const command = input.command?.trim();
  if (!command) return undefined;
  const base = command.split(/[\\/]/).pop()?.toLowerCase();
  if (base !== GITHUB_MCP_LOCAL_PROGRAM && base !== `${GITHUB_MCP_LOCAL_PROGRAM}.exe`) {
    return undefined;
  }
  let rawHost: string | undefined;
  const args = input.args ?? [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith("--gh-host=")) {
      rawHost = arg.slice("--gh-host=".length);
      break;
    }
    if (arg === "--gh-host" && i + 1 < args.length) {
      rawHost = args[i + 1];
      break;
    }
  }
  if (!rawHost) {
    rawHost = input.env?.find((entry) => entry.name === GITHUB_MCP_HOST_ENV)?.value;
  }
  if (!rawHost?.trim()) {
    return { host: GITHUB_MCP_PUBLIC_HOST, enterprise: false, command };
  }
  const parsed = parseGithubHostInput(rawHost);
  if ("host" in parsed) return { host: parsed.host, enterprise: true, command };
  if (parsed.error === "public") return { host: GITHUB_MCP_PUBLIC_HOST, enterprise: false, command };
  // A non-empty `--gh-host` or `GITHUB_HOST` that did not parse as public GitHub
  // (e.g. an unexpanded `${GITHUB_HOST}` placeholder) targets Enterprise rather
  // than public github.com; leave `host` unset so the Enterprise form asks for it.
  return { enterprise: true, command };
}

/**
 * Active GitHub MCP feature flags in canonical catalog order, for both
 * hosted `X-MCP-Features` and local `--features=...`.
 */
export function githubMcpFeatures(
  settings: Pick<GithubMcpSettings, "skills" | "pullRequestArtifacts" | "issueArtifacts">,
): GithubMcpFeatureFlag[] {
  const features: GithubMcpFeatureFlag[] = [];
  if (settings.skills) features.push("skills");
  if (settings.pullRequestArtifacts) features.push("pull_request_artifacts");
  if (settings.issueArtifacts) features.push("issue_artifacts");
  return features;
}

/**
 * The headers the hosted server reads its configuration from
 * (`docs/remote-server.md`). Feature flags use `X-MCP-Features`
 * (`docs/feature-flags.md`). The token is not here: the transport adds it.
 */
export function githubMcpHostedHeaders(
  settings: Pick<GithubMcpSettings, "toolsets" | "readOnly" | "skills" | "pullRequestArtifacts" | "issueArtifacts">,
): Record<string, string> {
  const features = githubMcpFeatures(settings);
  return {
    "X-MCP-Toolsets": settings.toolsets.join(","),
    ...(settings.readOnly ? { "X-MCP-Readonly": "true" } : {}),
    ...(features.length > 0 ? { "X-MCP-Features": features.join(",") } : {}),
  };
}

/** The arguments of `github-mcp-server` (`cmd/github-mcp-server/main.go`). */
export function githubMcpLocalArgs(
  settings: Pick<GithubMcpSettings, "host" | "toolsets" | "readOnly" | "skills" | "pullRequestArtifacts" | "issueArtifacts">,
): string[] {
  const host = githubMcpHost(settings);
  const features = githubMcpFeatures(settings);
  return [
    "stdio",
    ...(host !== GITHUB_MCP_PUBLIC_HOST ? [`--gh-host=https://${host}`] : []),
    `--toolsets=${settings.toolsets.join(",")}`,
    ...(settings.readOnly ? ["--read-only"] : []),
    ...(features.length > 0 ? [`--features=${features.join(",")}`] : []),
  ];
}

/**
 * The classic OAuth scope each toolset's tools ask for, from the README's
 * per-tool "OAuth Challenge Scopes". `context` needs none for `get_me`.
 * Projects ask for `project` to write and `read:project` to read.
 */
function requiredScope(toolset: GithubMcpToolset, readOnly: boolean): string | undefined {
  switch (toolset) {
    case "context":
      return undefined;
    case "notifications":
      return "notifications";
    case "projects":
      return readOnly ? "read:project" : "project";
    case "gists":
      return "gist";
    case "orgs":
    case "governance":
      return "read:org";
    case "code_security":
    case "dependabot":
    case "secret_protection":
    case "security_advisories":
      return "security_events";
    default:
      return "repo";
  }
}

/**
 * Scopes a granted scope also covers, from GitHub's scope documentation.
 * `repo` covers notifications too: the notifications API accepts either.
 */
const IMPLIED_SCOPES: Readonly<Record<string, readonly string[]>> = {
  repo: ["repo:status", "repo_deployment", "public_repo", "repo:invite", "security_events", "notifications"],
  project: ["read:project"],
  "admin:org": ["write:org", "read:org"],
  "write:org": ["read:org"],
  "write:discussion": ["read:discussion"],
};

/** Every scope a set of granted scopes covers, including implied ones. */
export function expandGithubScopes(granted: readonly string[]): Set<string> {
  const covered = new Set<string>();
  const pending = granted.map((scope) => scope.trim()).filter(Boolean);
  while (pending.length > 0) {
    const scope = pending.pop()!;
    if (covered.has(scope)) continue;
    covered.add(scope);
    pending.push(...(IMPLIED_SCOPES[scope] ?? []));
  }
  return covered;
}

export type GithubMcpMissingScopes = {
  /** Selected toolsets whose scope the login lacks, in catalog order. */
  toolsets: GithubMcpToolset[];
  /** The scopes to add, each once, in the order those toolsets need them. */
  scopes: string[];
};

/**
 * What the selected toolsets need that the login lacks.
 *
 * `scopes` undefined means GitHub did not report any, which is how a
 * fine-grained token answers: PwrAgent cannot tell, so it claims nothing.
 */
export function missingGithubMcpScopes(input: {
  toolsets: readonly GithubMcpToolset[];
  readOnly: boolean;
  scopes: readonly string[] | undefined;
}): GithubMcpMissingScopes {
  if (input.scopes === undefined) return { toolsets: [], scopes: [] };
  const covered = expandGithubScopes(input.scopes);
  const toolsets: GithubMcpToolset[] = [];
  const scopes: string[] = [];
  for (const toolset of GITHUB_MCP_TOOLSETS) {
    if (!input.toolsets.includes(toolset)) continue;
    const scope = requiredScope(toolset, input.readOnly);
    if (!scope || covered.has(scope)) continue;
    toolsets.push(toolset);
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  return { toolsets, scopes };
}

/**
 * Where a connection's account stands.
 *
 * - `ready`: a token was read and GitHub accepted it.
 * - `gh_missing`: no GitHub CLI on this computer.
 * - `signed_out`: the CLI is installed but has no github.com login.
 * - `token_missing`: no token is stored, or it can no longer be read back.
 * - `rejected`: GitHub answered 401 for the token.
 * - `unreachable`: a token was read, but GitHub could not be asked about it.
 *   Connecting may still work, so this does not block.
 */
export type GithubMcpAccountState =
  | "ready"
  | "gh_missing"
  | "signed_out"
  | "token_missing"
  | "rejected"
  | "unreachable";

/** What a check found. Never carries the token. */
export type GithubMcpAccountCheck = {
  source: GithubMcpAccountSource;
  state: GithubMcpAccountState;
  /** The GitHub login, when GitHub answered. */
  login?: string;
  /**
   * Classic scopes GitHub reported for the token. Absent when it reported
   * none, as for a fine-grained token.
   */
  scopes?: string[];
};

/** Whether threads can be handed this account at all. */
export function githubMcpAccountUsable(state: GithubMcpAccountState): boolean {
  return state === "ready" || state === "unreachable";
}

/** The two- or three-word chip a connection row shows for a blocking state. */
export function githubMcpAccountHeadline(check: GithubMcpAccountCheck): string {
  switch (check.state) {
    case "gh_missing":
      return "GitHub CLI missing";
    case "signed_out":
      return "gh signed out";
    case "token_missing":
      return "Token missing";
    case "rejected":
      return check.source === "gh_cli" ? "Sign-in rejected" : "Token rejected";
    case "unreachable":
      return "Unverified";
    default:
      return "Ready";
  }
}

/** One sentence naming the fix, in the operator's terms. */
export function describeGithubMcpAccount(
  check: GithubMcpAccountCheck,
  host: string = GITHUB_MCP_PUBLIC_HOST,
): string {
  const canonical = canonicalGithubMcpHost(host) ?? GITHUB_MCP_PUBLIC_HOST;
  const isPublic = canonical === GITHUB_MCP_PUBLIC_HOST;
  switch (check.state) {
    case "gh_missing":
      return isPublic
        ? "PwrAgent can't find gh on this computer. Install it and run gh auth login, or use a personal access token."
        : `PwrAgent can't find gh on this computer. Install it and sign in to ${canonical}, or use a personal access token.`;
    case "signed_out":
      return isPublic
        ? "gh is installed but not signed in to github.com. Run gh auth login in a terminal, then check again."
        : `gh is installed but not signed in to ${canonical}. Sign in in a terminal, then check again.`;
    case "token_missing":
      return "PwrAgent holds no readable token for this connection. Paste a personal access token.";
    case "rejected":
      if (check.source === "gh_cli") {
        return isPublic
          ? "GitHub rejected the GitHub CLI sign-in (401). Run gh auth login again."
          : `${canonical} rejected the GitHub CLI sign-in (401). Sign in again.`;
      }
      return isPublic
        ? "GitHub rejected the token (401). It may have expired or been revoked. Paste a new one."
        : `${canonical} rejected the token (401). It may have expired or been revoked. Paste a new one.`;
    case "unreachable":
      return isPublic
        ? "PwrAgent could not ask GitHub about this account. Threads will try it when they connect."
        : `PwrAgent could not ask ${canonical} about this account. Threads will try it when they connect.`;
    default:
      if (check.login) {
        return isPublic ? `Signed in as @${check.login}.` : `Signed in to ${canonical} as @${check.login}.`;
      }
      return isPublic ? "GitHub accepted the token." : `${canonical} accepted the token.`;
  }
}

/** One enterprise host discovered from `gh auth status --json hosts`. */
export type GithubMcpDiscoveredEnterpriseHost = {
  host: string;
  deployment: "tenant" | "server";
  login?: string;
  accounts: string[];
};

export type GithubMcpEnterpriseDiscoveryState = "ready" | "missing" | "upgrade" | "unavailable";

/**
 * Check a GitHub connection's account and server before anything is saved:
 * the GitHub CLI sign-in for `host` (default `github.com`), discovered
 * enterprise hosts, and whether `github-mcp-server` is installed.
 * Nothing is written, and the token never leaves the main process.
 */
export type InspectGithubMcpSetupRequest = {
  /** Target host to check `gh` sign-in against; absent uses `github.com`. */
  host?: string;
  /** The local server program to look for; absent uses `github-mcp-server`. */
  command?: string;
  /**
   * When true, only discover enterprise `gh` hosts and check for
   * `github-mcp-server`; skip checking `gh` sign-in against any host.
   */
  discoverOnly?: boolean;
  /**
   * When true, bypass the short in-memory enterprise host discovery cache
   * and run `gh auth status --json hosts` again (e.g. "Check again").
   */
  refreshDiscovery?: boolean;
};

export type InspectGithubMcpSetupResponse = {
  /** Omitted when `discoverOnly` is true or while re-inspecting a new host. */
  cli?: GithubMcpAccountCheck;
  /** The absolute path of `github-mcp-server`, when it is installed. */
  localCommand?: string;
  /** Enterprise hosts `gh` is currently signed in to on this computer. */
  enterpriseHosts?: GithubMcpDiscoveredEnterpriseHost[];
  /** Status of `gh auth status --json hosts` enterprise discovery. */
  discovery?: GithubMcpEnterpriseDiscoveryState;
};

/**
 * Sign in, list the tools and skills, and disconnect, before anything is
 * saved. `connectionId` lets an edit use the stored token when the form
 * left it blank.
 */
export type TestGithubMcpConnectionRequest = {
  github: GithubMcpSettingsInput;
  connectionId?: string;
};

export type GithubMcpTestProblem =
  /** A field is malformed: no toolset chosen, no token entered, bad host. */
  | "invalid"
  /** The managed gateway is off, so PwrAgent starts no servers. */
  | "gateway_off"
  /** The account cannot be used; `account` says why. */
  | "account"
  /** `github-mcp-server` is not installed, or cannot be run. */
  | "not_found"
  /** The host could not be reached (DNS, timeout, connection refused). */
  | "unreachable"
  /** TLS certificate verification failed (e.g. private enterprise CA). */
  | "certificate"
  /** The server started or answered, but the MCP handshake failed. */
  | "failed";

export type TestGithubMcpConnectionResponse =
  | {
      ok: true;
      account: GithubMcpAccountCheck;
      /** The local server's absolute path. Saving stores it. */
      command?: string;
      serverVersion?: string;
      toolCount: number;
      /** Absent when the server does not offer skills. */
      skillCount?: number;
      elapsedMs: number;
    }
  | {
      ok: false;
      problem: GithubMcpTestProblem;
      message: string;
      account?: GithubMcpAccountCheck;
      /** The end of a local server's own output, with the token masked. */
      output?: string;
    };

/**
 * Derived visibility and summary state for the Suggested GitHub rows and
 * Plugin Store GitHub tiles. Pure function of installed connections and
 * optional discovered enterprise hosts.
 */
export function deriveGithubSuggestedState(input: {
  githubAvailable: boolean;
  connections: ReadonlyArray<{ kind?: string; github?: Pick<GithubMcpSettings, "host"> }>;
  discoveredEnterpriseHosts?: readonly string[];
}): {
  suggestPublicGithub: boolean;
  showEnterpriseAddRow: boolean;
  publicConnectionCount: number;
  enterpriseConnectionCount: number;
  addedEnterpriseHosts: string[];
  unaddedDiscoveredHosts: string[];
} {
  const githubConnections = input.connections.filter((connection) => connection.kind === "github");
  let publicConnectionCount = 0;
  let enterpriseConnectionCount = 0;
  const addedEnterpriseHosts: string[] = [];
  const addedEnterpriseSet = new Set<string>();
  for (const connection of githubConnections) {
    const host = githubMcpHost(connection.github);
    if (host === GITHUB_MCP_PUBLIC_HOST) {
      publicConnectionCount += 1;
    } else {
      enterpriseConnectionCount += 1;
      if (!addedEnterpriseSet.has(host)) {
        addedEnterpriseSet.add(host);
        addedEnterpriseHosts.push(host);
      }
    }
  }
  const unaddedDiscoveredHosts: string[] = [];
  const seenDiscovered = new Set<string>();
  for (const raw of input.discoveredEnterpriseHosts ?? []) {
    const host = canonicalGithubMcpHost(raw);
    if (!host || host === GITHUB_MCP_PUBLIC_HOST) continue;
    if (addedEnterpriseSet.has(host) || seenDiscovered.has(host)) continue;
    seenDiscovered.add(host);
    unaddedDiscoveredHosts.push(host);
  }
  return {
    suggestPublicGithub: input.githubAvailable && publicConnectionCount === 0,
    showEnterpriseAddRow: input.githubAvailable,
    publicConnectionCount,
    enterpriseConnectionCount,
    addedEnterpriseHosts,
    unaddedDiscoveredHosts,
  };
}
