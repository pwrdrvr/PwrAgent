import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  GITHUB_MCP_DEFAULT_TOOLSETS,
  GITHUB_MCP_PUBLIC_HOST,
  GITHUB_MCP_TOOLSETS,
  defaultGithubMcpSettingsInput,
  deriveGithubSuggestedState,
  expandGithubScopes,
  extractGithubMcpStdioHost,
  githubMcpDeployment,
  githubMcpFeatures,
  githubMcpHostedHeaders,
  githubMcpHostedHost,
  githubMcpHostedUrl,
  githubMcpLocalArgs,
  githubMcpServerUrlHost,
  isGithubMcpServerUrl,
  isReservedGithubMcpHost,
  missingGithubMcpScopes,
  normalizeGithubMcpToolsets,
  parseGithubHostInput,
  type GithubMcpToolset,
} from "../github-mcp";

const toolset = fc.constantFrom(...GITHUB_MCP_TOOLSETS);
const toolsets = fc.uniqueArray(toolset, { minLength: 1 }).map(normalizeGithubMcpToolsets);
const settings = fc.record({
  toolsets,
  readOnly: fc.boolean(),
  skills: fc.boolean(),
  pullRequestArtifacts: fc.boolean(),
  issueArtifacts: fc.boolean(),
});
const SCOPES = [
  "repo", "public_repo", "repo:status", "security_events", "notifications", "project", "read:project",
  "gist", "read:org", "write:org", "admin:org", "workflow", "read:discussion", "write:discussion", "user",
];
const scopes = fc.uniqueArray(fc.constantFrom(...SCOPES));

/**
 * The hosted server's own reading of its headers, as `docs/remote-server.md`
 * states it: toolsets are a comma-separated list, and read-only is false for
 * an empty value, "false", "f", "no", "n", "0" or "off", true otherwise.
 * Feature flags are a comma-separated list (`docs/feature-flags.md`).
 */
function hostedReading(headers: Record<string, string>) {
  const lower = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  const readOnlyValue = (lower.get("x-mcp-readonly") ?? "").trim().toLowerCase();
  const featureList = (lower.get("x-mcp-features") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  return {
    toolsets: (lower.get("x-mcp-toolsets") ?? "").split(",").map((item) => item.trim()).filter(Boolean),
    readOnly: !["", "false", "f", "no", "n", "0", "off"].includes(readOnlyValue),
    skills: featureList.includes("skills"),
    pullRequestArtifacts: featureList.includes("pull_request_artifacts"),
    issueArtifacts: featureList.includes("issue_artifacts"),
  };
}

/** `github-mcp-server`'s flag reading (cobra/pflag), for the flags we pass. */
function localReading(args: string[]) {
  expect(args[0]).toBe("stdio");
  let ghHost: string | undefined;
  let toolsetList: string[] = [];
  let readOnly = false;
  let features: string[] = [];
  for (const arg of args.slice(1)) {
    const [flag, value] = arg.split(/=(.*)/s, 2) as [string, string | undefined];
    if (flag === "--gh-host") ghHost = value;
    else if (flag === "--toolsets") toolsetList = (value ?? "").split(",").filter(Boolean);
    else if (flag === "--read-only") readOnly = value === undefined || value === "true";
    else if (flag === "--features") features = (value ?? "").split(",").filter(Boolean);
    else throw new Error(`unexpected argument ${arg}`);
  }
  return {
    ...(ghHost ? { ghHost } : {}),
    toolsets: toolsetList,
    readOnly,
    skills: features.includes("skills"),
    pullRequestArtifacts: features.includes("pull_request_artifacts"),
    issueArtifacts: features.includes("issue_artifacts"),
  };
}

describe("GitHub MCP settings", () => {
  it("normalizes toolsets to known names, once each, in catalog order", () => {
    fc.assert(fc.property(fc.array(fc.oneof(toolset, fc.string())), (values) => {
      const once = normalizeGithubMcpToolsets(values);
      expect(normalizeGithubMcpToolsets(once)).toEqual(once);
      expect(new Set(once).size).toBe(once.length);
      expect(once.every((name) => values.includes(name))).toBe(true);
      expect(values.filter((value): value is GithubMcpToolset =>
        (GITHUB_MCP_TOOLSETS as readonly string[]).includes(value)).every((name) => once.includes(name))).toBe(true);
      const positions = once.map((name) => GITHUB_MCP_TOOLSETS.indexOf(name));
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    }));
  });

  it("starts with GitHub's defaults minus the toolsets PwrAgent covers, skills on", () => {
    const input = defaultGithubMcpSettingsInput();
    expect(input.toolsets).toEqual(["context", "repos", "issues", "users"]);
    expect(input.toolsets).not.toContain("pull_requests");
    expect(input.toolsets).not.toContain("actions");
    expect(input).toMatchObject({ account: "gh_cli", server: "hosted", readOnly: false, skills: true });
    expect(GITHUB_MCP_DEFAULT_TOOLSETS).toEqual(input.toolsets);
  });

  it("says to the hosted server exactly what the settings say", () => {
    fc.assert(fc.property(settings, (value) => {
      const headers = githubMcpHostedHeaders(value);
      expect(hostedReading(headers)).toEqual(value);
      const features = githubMcpFeatures(value);
      if (features.length === 0) expect(headers["X-MCP-Features"]).toBeUndefined();
      else expect(headers["X-MCP-Features"]).toBe(features.join(","));
    }));
  });

  it("says to the local server exactly what the settings say", () => {
    fc.assert(fc.property(
      settings,
      fc.constantFrom(undefined, "github.com", "acme.ghe.com", "github.acme.com", "git.acme.internal:8443"),
      (value, host) => {
        const expected = host && host !== GITHUB_MCP_PUBLIC_HOST
          ? { ghHost: `https://${host}`, ...value }
          : value;
        const args = githubMcpLocalArgs({ ...value, ...(host ? { host } : {}) });
        expect(localReading(args)).toEqual(expected);
        const features = githubMcpFeatures(value);
        if (features.length === 0) expect(args.some((arg) => arg.startsWith("--features="))).toBe(false);
        else expect(args).toContain(`--features=${features.join(",")}`);
      },
    ));
  });
});

describe("missing GitHub scopes", () => {
  it("claims nothing when GitHub reported no scopes", () => {
    fc.assert(fc.property(toolsets, fc.boolean(), (chosen, readOnly) => {
      expect(missingGithubMcpScopes({ toolsets: chosen, readOnly, scopes: undefined }))
        .toEqual({ toolsets: [], scopes: [] });
    }));
  });

  it("never reports a scope the login already covers, and adding what it reports clears it", () => {
    fc.assert(fc.property(toolsets, fc.boolean(), scopes, (chosen, readOnly, granted) => {
      const missing = missingGithubMcpScopes({ toolsets: chosen, readOnly, scopes: granted });
      const covered = expandGithubScopes(granted);
      expect(missing.scopes.some((scope) => covered.has(scope))).toBe(false);
      expect(missing.toolsets.every((name) => chosen.includes(name))).toBe(true);
      expect(missingGithubMcpScopes({ toolsets: chosen, readOnly, scopes: [...granted, ...missing.scopes] }))
        .toEqual({ toolsets: [], scopes: [] });
    }));
  });

  it("never needs more when the login gains a scope", () => {
    fc.assert(fc.property(toolsets, fc.boolean(), scopes, fc.constantFrom(...SCOPES), (chosen, readOnly, granted, extra) => {
      const before = missingGithubMcpScopes({ toolsets: chosen, readOnly, scopes: granted });
      const after = missingGithubMcpScopes({ toolsets: chosen, readOnly, scopes: [...granted, extra] });
      expect(after.toolsets.every((name) => before.toolsets.includes(name))).toBe(true);
    }));
  });

  it("finds only projects missing from gh's default login", () => {
    // gh auth login asks for repo, read:org, workflow and gist.
    expect(missingGithubMcpScopes({
      toolsets: ["context", "repos", "issues", "users", "notifications", "projects", "gists"],
      readOnly: false,
      scopes: ["gist", "read:org", "repo", "workflow"],
    })).toEqual({ toolsets: ["projects"], scopes: ["project"] });
    expect(missingGithubMcpScopes({ toolsets: ["projects"], readOnly: true, scopes: ["repo"] }).scopes)
      .toEqual(["read:project"]);
  });
});

/** The runtime's WHATWG URL parser; this package's own types declare no DOM. */
const PlatformUrl = (globalThis as unknown as { URL: new (value: string) => { hostname: string } }).URL;

describe("isGithubMcpServerUrl and githubMcpServerUrlHost", () => {
  const hosts = fc.oneof(
    fc.constant("api.githubcopilot.com"),
    fc.constant("API.GitHubCopilot.com"),
    fc.constant("copilot-api.acme.ghe.com"),
    fc.constant("COPILOT-API.OctoCorp.GHE.COM"),
    fc.constant("copilot-api.ghe.com"),
    fc.constant("api.githubcopilot.com.evil.example"),
    fc.constant("githubcopilot.com"),
    fc.constant("evil.example"),
    fc.domain(),
  );
  const paths = fc.constantFrom("", "/", "/mcp/", "/mcp", "/mcp/readonly", "/mcp/x/repos", "?a=1", "#frag");

  it("agrees with the platform URL parser on whose host it is", () => {
    fc.assert(fc.property(
      fc.constantFrom("https://", "http://", ""),
      fc.constantFrom("", "user@", "user:pw@"),
      hosts,
      fc.constantFrom("", ":443", ":8443"),
      paths,
      (scheme, userInfo, host, port, rest) => {
        const typed = `${scheme}${userInfo}${host}${port}${rest}`;
        const hostname = new PlatformUrl(scheme ? typed : `https://${typed}`).hostname.replace(/\.$/, "");
        let oracleHost: string | undefined;
        if (hostname === "api.githubcopilot.com") {
          oracleHost = "github.com";
        } else if (hostname.startsWith("copilot-api.") && hostname.endsWith(".ghe.com")) {
          const tenant = hostname.slice("copilot-api.".length);
          const prefix = tenant.slice(0, -".ghe.com".length);
          if (tenant.length > ".ghe.com".length && !prefix.includes(".") && prefix !== "api" && prefix !== "copilot-api") {
            oracleHost = tenant;
          }
        }
        expect(githubMcpServerUrlHost(typed)).toBe(oracleHost);
        expect(isGithubMcpServerUrl(typed)).toBe(oracleHost !== undefined);
      },
    ));
  });

  it("is not fooled by a lookalike path, query, scheme, nested ghe.com subdomain, or invalid port", () => {
    expect(isGithubMcpServerUrl("https://evil.example/api.githubcopilot.com/mcp/")).toBe(false);
    expect(isGithubMcpServerUrl("https://evil.example/?u=https://api.githubcopilot.com/mcp/")).toBe(false);
    expect(isGithubMcpServerUrl("https://api.githubcopilot.com@evil.example/mcp/")).toBe(false);
    expect(isGithubMcpServerUrl("https://evil.example/copilot-api.acme.ghe.com/mcp")).toBe(false);
    expect(isGithubMcpServerUrl("evil.example/https://copilot-api.acme.ghe.com/mcp")).toBe(false);
    expect(isGithubMcpServerUrl("ftp://copilot-api.acme.ghe.com/mcp")).toBe(false);
    expect(isGithubMcpServerUrl("https://copilot-api.acme.ghe.com:99999/mcp")).toBe(false);
    expect(isGithubMcpServerUrl("https://copilot-api.acme.ghe.com:0/mcp")).toBe(false);
    expect(isGithubMcpServerUrl("https://copilot-api.acme.ghe.com:abc/mcp")).toBe(false);
    expect(isGithubMcpServerUrl("https://copilot-api.api.ghe.com/mcp")).toBe(false);
    expect(isGithubMcpServerUrl("https://copilot-api.foo.acme.ghe.com/mcp")).toBe(false);
    expect(isGithubMcpServerUrl("  api.githubcopilot.com/mcp/  ")).toBe(true);
    expect(githubMcpServerUrlHost("https://copilot-api.acme.ghe.com/mcp")).toBe("acme.ghe.com");
  });
});

describe("GitHub Enterprise host parsing and deployment classification", () => {
  const tenantLabel = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,12}[a-z0-9]$/).filter(
    (label) => label !== "api" && label !== "copilot-api",
  );
  const serverHost = fc.tuple(
    fc.stringMatching(/^[a-z][a-z0-9-]{0,10}[a-z0-9]$/),
    fc.constantFrom("acme.com", "corp.internal", "example.org"),
  ).map(([sub, dom]) => `${sub}.${dom}`);

  it("classifies public, GHE.com tenant, and Enterprise Server hosted URLs consistently", () => {
    expect(githubMcpDeployment("github.com")).toBe("github");
    expect(githubMcpHostedHost("github.com")).toBe("api.githubcopilot.com");
    expect(githubMcpHostedUrl("github.com")).toBe("https://api.githubcopilot.com/mcp/");

    fc.assert(fc.property(tenantLabel, (label) => {
      const host = `${label}.ghe.com`;
      expect(githubMcpDeployment(host)).toBe("tenant");
      expect(githubMcpHostedHost(host)).toBe(`copilot-api.${host}`);
      expect(githubMcpHostedUrl(host)).toBe(`https://copilot-api.${host}/mcp`);
      expect(githubMcpServerUrlHost(githubMcpHostedUrl(host)!)).toBe(host);
    }));

    fc.assert(fc.property(serverHost, fc.constantFrom("", ":8443"), (host, port) => {
      const full = `${host}${port}`;
      expect(githubMcpDeployment(full)).toBe("server");
      expect(githubMcpHostedHost(full)).toBeUndefined();
      expect(githubMcpHostedUrl(full)).toBeUndefined();
    }));
  });

  it("matches the platform URL oracle for arbitrary enterprise host inputs", () => {
    fc.assert(fc.property(
      fc.oneof(
        tenantLabel.map((label) => ({ kind: "tenant" as const, host: `${label}.ghe.com` })),
        serverHost.map((host) => ({ kind: "server" as const, host })),
      ),
      fc.constantFrom("", "https://", "http://"),
      fc.constantFrom("", "api.", "copilot-api."),
      fc.constantFrom("", ":443", ":8443"),
      fc.constantFrom("", "/", "/acme/payments/pull/42", "/api/v3", "/mcp"),
      (target, scheme, subPrefix, port, path) => {
        // Ports do not apply to GHE.com api/copilot-api tenant shortcuts.
        const usePrefix = target.kind === "tenant" && port === "" ? subPrefix : "";
        const usePort = target.kind === "server" ? port : (port === ":443" ? ":443" : "");
        const raw = `${scheme}${usePrefix}${target.host}${usePort}${path}`;
        const parsed = parseGithubHostInput(raw);
        expect("host" in parsed).toBe(true);
        if (!("host" in parsed)) return;
        const expectedHost = usePort === ":8443" ? `${target.host}:8443` : target.host;
        expect(parsed.host).toBe(expectedHost);
        expect(parsed.deployment).toBe(target.kind);
        expect(Boolean(parsed.insecure)).toBe(scheme === "http://");
        if (usePrefix === "copilot-api.") {
          expect(parsed.from).toBe("copilot");
          expect(parsed.serverHint).toBe("hosted");
        } else if (usePrefix === "api.") {
          expect(parsed.from).toBe("api");
        }
      },
    ));
  });

  it("handles the documented enterprise host examples", () => {
    expect(parseGithubHostInput("github.acme.com")).toEqual({
      host: "github.acme.com", deployment: "server", from: "host",
    });
    expect(parseGithubHostInput("acme.ghe.com")).toEqual({
      host: "acme.ghe.com", deployment: "tenant", from: "host",
    });
    expect(parseGithubHostInput("https://copilot-api.acme.ghe.com/mcp")).toEqual({
      host: "acme.ghe.com", deployment: "tenant", from: "copilot", serverHint: "hosted",
    });
    expect(parseGithubHostInput("api.acme.ghe.com")).toEqual({
      host: "acme.ghe.com", deployment: "tenant", from: "api",
    });
    expect(parseGithubHostInput("https://github.acme.com/acme/payments/pull/42")).toEqual({
      host: "github.acme.com", deployment: "server", from: "url",
    });
    expect(parseGithubHostInput("https://github.acme.com/api/v3")).toEqual({
      host: "github.acme.com", deployment: "server", from: "url",
    });
    expect(parseGithubHostInput("git.acme.internal:8443")).toEqual({
      host: "git.acme.internal:8443", deployment: "server", from: "host",
    });
    expect(parseGithubHostInput("http://github.acme.com")).toEqual({
      host: "github.acme.com", deployment: "server", from: "url", insecure: true,
    });
    expect(parseGithubHostInput("git@github.acme.com:acme/payments.git")).toEqual({
      host: "github.acme.com", deployment: "server", from: "url",
    });
    expect(parseGithubHostInput("git@acme.ghe.com:acme/payments.git")).toEqual({
      host: "acme.ghe.com", deployment: "tenant", from: "url",
    });
    expect(parseGithubHostInput("ssh://git@github.acme.com:2222/acme/payments.git")).toEqual({
      host: "github.acme.com", deployment: "server", from: "url",
    });
    for (const pub of [
      "github.com",
      "www.github.com",
      "api.github.com",
      "api.githubcopilot.com",
      "git@github.com:org/repo.git",
      "ssh://git@github.com/org/repo.git",
    ]) {
      expect(parseGithubHostInput(pub)).toEqual({ error: "public" });
    }
    for (const bad of [
      "acme",
      "*.acme.com",
      "ghe.com",
      "api.ghe.com",
      "copilot-api.ghe.com",
      "git@api.ghe.com:org/repo.git",
      "git@copilot-api.ghe.com:org/repo.git",
      "git@ghe.com:org/repo.git",
      "git@gitlab.com:org/repo.git",
      "ftp://github.acme.com",
      "github.acme.com:99999",
    ]) {
      expect(parseGithubHostInput(bad)).toEqual({ error: "invalid" });
    }
    expect(parseGithubHostInput("git@api.acme.ghe.com:acme/repo.git")).toEqual({
      host: "acme.ghe.com",
      deployment: "tenant",
      from: "api",
    });
    expect(githubMcpDeployment("api.ghe.com")).toBe("server");
    expect(githubMcpDeployment("copilot-api.ghe.com")).toBe("server");
    expect(githubMcpDeployment("foo.acme.ghe.com")).toBe("server");
    expect(githubMcpHostedUrl("foo.acme.ghe.com")).toBeUndefined();
    for (const reserved of [
      "ghe.com",
      "api.ghe.com",
      "copilot-api.ghe.com",
      "api.acme.ghe.com",
      "copilot-api.acme.ghe.com",
      "gitlab.com",
      "www.github.com",
      "api.github.com",
      "api.githubcopilot.com",
    ]) {
      expect(isReservedGithubMcpHost(reserved)).toBe(true);
    }
    for (const allowed of ["github.com", "acme.ghe.com", "github.acme.com", "git.corp.internal:8443"]) {
      expect(isReservedGithubMcpHost(allowed)).toBe(false);
    }
    expect(parseGithubHostInput("   ")).toEqual({ error: "empty" });
  });

  it("extracts host and command from github-mcp-server stdio definitions", () => {
    expect(extractGithubMcpStdioHost({
      command: "/opt/homebrew/bin/github-mcp-server",
      args: ["stdio", "--gh-host=https://github.acme.com"],
    })).toEqual({ host: "github.acme.com", enterprise: true, command: "/opt/homebrew/bin/github-mcp-server" });
    expect(extractGithubMcpStdioHost({
      command: "github-mcp-server",
      args: ["stdio", "--gh-host", "https://acme.ghe.com"],
    })).toEqual({ host: "acme.ghe.com", enterprise: true, command: "github-mcp-server" });
    expect(extractGithubMcpStdioHost({
      command: "github-mcp-server",
      args: ["stdio"],
      env: [{ name: "GITHUB_HOST", value: "https://git.corp.internal:8443" }],
    })).toEqual({ host: "git.corp.internal:8443", enterprise: true, command: "github-mcp-server" });
    expect(extractGithubMcpStdioHost({
      command: "github-mcp-server",
      args: ["stdio"],
    })).toEqual({ host: "github.com", enterprise: false, command: "github-mcp-server" });
    // Unexpanded env placeholders or invalid enterprise host values stay Enterprise with no host
    // rather than silently collapsing to public github.com.
    expect(extractGithubMcpStdioHost({
      command: "github-mcp-server",
      args: ["stdio", "--gh-host=${GITHUB_HOST}"],
    })).toEqual({ enterprise: true, command: "github-mcp-server" });
    expect(extractGithubMcpStdioHost({
      command: "github-mcp-server",
      args: ["stdio"],
      env: [{ name: "GITHUB_HOST", value: "$GHE_HOST" }],
    })).toEqual({ enterprise: true, command: "github-mcp-server" });
    expect(extractGithubMcpStdioHost({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
    })).toBeUndefined();
  });

  it("derives Suggested GitHub row visibility and unadded enterprise hosts from connections and discovery", () => {
    const hostPool = fc.constantFrom("github.com", "acme.ghe.com", "github.acme.com", "git.corp.internal:8443");
    fc.assert(fc.property(
      fc.boolean(),
      fc.array(fc.oneof(
        fc.constant({ kind: "remote" as const }),
        hostPool.map((host) => ({
          kind: "github" as const,
          github: host === "github.com" ? {} : { host },
        })),
      )),
      fc.array(hostPool),
      (githubAvailable, connections, discovered) => {
        const state = deriveGithubSuggestedState({
          githubAvailable,
          connections,
          discoveredEnterpriseHosts: discovered,
        });
        const hasPublic = connections.some(
          (c) => c.kind === "github" && (c.github?.host ?? "github.com") === "github.com",
        );
        expect(state.suggestPublicGithub).toBe(githubAvailable && !hasPublic);
        expect(state.showEnterpriseAddRow).toBe(githubAvailable);
        // No unadded discovered host can be public or already added.
        const added = new Set(state.addedEnterpriseHosts);
        expect(state.unaddedDiscoveredHosts.every((h) => h !== "github.com" && !added.has(h))).toBe(true);
        expect(new Set(state.unaddedDiscoveredHosts).size).toBe(state.unaddedDiscoveredHosts.length);
      },
    ));
  });
});
