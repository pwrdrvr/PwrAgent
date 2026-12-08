import { sandboxerStub } from "./helpers/sandboxer-stub";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GithubEnterpriseDiscovery } from "@pwragent/shared/contracts/settings";
import {
  describeGithubMcpConnection,
  mcpConnectionsForPeer,
  resolveMcpConnectionSetup,
} from "@pwragent/shared/contracts/mcp-connections";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import { McpStdioSecretVault } from "../mcp-connections/mcp-stdio-secret-vault";
import { probeMcpConnectionUrl } from "../mcp-connections/mcp-connection-probe";

/*
 * GitHub's MCP server through the gateway, end to end, against fakes:
 * `api.github.com/user` and the hosted MCP endpoint answer through an
 * injected fetch, the GitHub CLI is a pair of injected functions, and the
 * local server is a small Node script named `github-mcp-server` that records
 * the argv and token it was started with. Nothing reaches GitHub or runs gh.
 */
const FAKE_LOCAL_SERVER = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(__dirname);
fs.writeFileSync(path.join(dir, "local-start.json"), JSON.stringify({
  argv: process.argv.slice(2),
  token: process.env.GITHUB_PERSONAL_ACCESS_TOKEN ?? null,
  inherited: process.env.GITHUB_TOOLSETS ?? null,
}));
if (fs.existsSync(path.join(dir, "fail"))) {
  process.stderr.write("bad credentials for " + process.env.GITHUB_PERSONAL_ACCESS_TOKEN + "\n");
  process.exit(1);
}
const skills = process.argv.includes("--features=skills");
let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
function handle(message) {
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {}, resources: {}, ...(skills ? { extensions: { "io.modelcontextprotocol/skills": {} } } : {}) },
      serverInfo: { name: "github-mcp-server", version: "1.2.0" },
    } });
  } else if (message.method === "tools/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { tools: [
      { name: "get_me", inputSchema: { type: "object", properties: {} } },
      { name: "search_repositories", inputSchema: { type: "object", properties: {} } },
      { name: "list_issues", inputSchema: { type: "object", properties: {} } },
    ] } });
  } else if (message.method === "skills/list") {
    send({ jsonrpc: "2.0", id: message.id, result: { skills: [
      { uri: "skill://github.com/issue-authoring/SKILL.md", frontmatter: { name: "issue-authoring" } },
      { uri: "skill://github.com/repository-discovery/SKILL.md", frontmatter: { name: "repository-discovery" } },
    ] } });
  } else {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } });
  }
}
`;

type Fixture = { root: string; binDir: string };
type HostedRequest = { method: string; rpc?: string; headers: Headers };

const services: McpConnectionGatewayService[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
});

function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-github-"));
  temporaryDirectories.push(root);
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, "github-mcp-server"), FAKE_LOCAL_SERVER, { mode: 0o755 });
  return { root, binDir };
}

/** github.com's accounts: token → login and classic scopes. */
const ACCOUNTS: Record<string, { login: string; scopes: string }> = {
  gho_first0000: { login: "octo-dev", scopes: "repo, read:org, workflow, gist" },
  gho_second000: { login: "octo-second", scopes: "repo" },
  gho_tenant000: { login: "slee_acme", scopes: "repo, read:org" },
  gho_ghes00000: { login: "slee", scopes: "repo, read:org" },
  github_pat_narrow: { login: "octo-bot", scopes: "" },
};

/** A fake GitHub (public, *.ghe.com tenant, and GHES) recording each MCP request. */
function fakeGithub(options: {
  hostedError?: Error;
} = {}) {
  const hosted: Array<HostedRequest & { url: string }> = [];
  const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const bearer = headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const account = ACCOUNTS[bearer];
    if (
      url.href === "https://api.github.com/user"
      || url.href === "https://api.acme.ghe.com/user"
      || url.href === "https://github.acme.com/api/v3/user"
    ) {
      if (!account) return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      return new Response(JSON.stringify({ login: account.login }), {
        headers: { "content-type": "application/json", "x-oauth-scopes": account.scopes },
      });
    }
    if (url.origin !== "https://api.githubcopilot.com" && url.origin !== "https://copilot-api.acme.ghe.com") {
      throw new Error(`unexpected request to ${url.href}`);
    }
    if (options.hostedError) throw options.hostedError;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as { id?: number; method?: string } : undefined;
    hosted.push({ url: url.href, method, ...(body?.method ? { rpc: body.method } : {}), headers });
    if (!account) return new Response("unauthorized", { status: 401, headers: { "content-type": "text/plain" } });
    if (method === "GET") return new Response(null, { status: 405 });
    if (method === "DELETE") return new Response(null, { status: 200 });
    if (body?.id === undefined) return new Response(null, { status: 202 });
    const json = (result: unknown, extra: Record<string, string> = {}) => new Response(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result }),
      { headers: { "content-type": "application/json", ...extra } },
    );
    if (body.method === "initialize") {
      return json({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "github-mcp-server", version: "remote" },
        instructions: "GitHub's own instructions.",
      }, { "mcp-session-id": "session-1" });
    }
    if (body.method === "tools/list") {
      const toolsets = headers.get("x-mcp-toolsets")?.split(",") ?? [];
      return json({ tools: toolsets.map((name) => ({ name: `${name}_tool`, inputSchema: { type: "object" } })) });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unsupported" } }), {
      headers: { "content-type": "application/json" },
    });
  });
  return { fetchFn, hosted };
}

function createService(
  fixture: Fixture,
  cli: {
    installed: boolean;
    token: string | null;
    hostTokens?: Record<string, string | null>;
    enterpriseDiscovery?: GithubEnterpriseDiscovery;
    discoverEnterpriseAccounts?: () => Promise<GithubEnterpriseDiscovery>;
    hostedError?: Error;
  },
) {
  const github = fakeGithub({ hostedError: cli.hostedError });
  const registry = new McpConnectionRegistry({ configPath: path.join(fixture.root, "config.toml") });
  let stored: string | undefined;
  const secretSettings = {
    resolveMcpStdioConnectionSecrets: vi.fn(async () => stored),
    saveMcpStdioConnectionSecrets: vi.fn(async (value: string) => {
      stored = value;
    }),
    clearMcpStdioConnectionSecrets: vi.fn(async () => {
      stored = undefined;
    }),
  };
  const readGhToken = vi.fn(async (_command: string, host: string) => {
    const token = cli.hostTokens && Object.hasOwn(cli.hostTokens, host)
      ? cli.hostTokens[host]
      : cli.token;
    if (token === null || token === undefined) throw new Error(`GitHub CLI authentication status check failed for ${host}`);
    return token;
  });
  const service = new McpConnectionGatewayService({
    sandboxer: sandboxerStub(),
    bridgeEntryPath: "/test/mcp-connection-bridge.js",
    gatewayEnabled: () => true,
    leaseManager: null,
    registry,
    fetchFn: github.fetchFn as unknown as typeof fetch,
    settings: {
      clearMcpConnectionCredentials: vi.fn(async () => undefined),
      clearPwrSnapMcpCredential: vi.fn(async () => undefined),
      clearPwrGitMcpCredential: vi.fn(async () => undefined),
      resolveMcpConnectionCredentials: vi.fn(async () => undefined),
      resolvePwrSnapMcpCredential: vi.fn(async () => undefined),
      resolvePwrGitMcpCredential: vi.fn(async () => undefined),
      saveMcpConnectionCredentials: vi.fn(async () => undefined),
      savePwrSnapMcpCredential: vi.fn(async () => undefined),
    },
    resolveStdioSearchEnv: async () => ({ PATH: `${fixture.binDir}${path.delimiter}${process.env.PATH ?? ""}` }),
    stdioSecrets: new McpStdioSecretVault({ settings: secretSettings }),
    stdioTestTimeoutMs: 3_000,
    findGh: async () => cli.installed ? "/opt/homebrew/bin/gh" : undefined,
    readGhToken,
    ...(cli.discoverEnterpriseAccounts
      ? { discoverEnterpriseAccounts: cli.discoverEnterpriseAccounts }
      : cli.enterpriseDiscovery
        ? { discoverEnterpriseAccounts: async () => cli.enterpriseDiscovery! }
        : {}),
  });
  services.push(service);
  return { service, registry, github, readGhToken, stored: () => stored, secretSettings };
}

const DEFAULTS = { toolsets: ["context", "repos", "issues", "users"], readOnly: false, skills: true };

describe("GitHub MCP connections", () => {
  it("signs in with the GitHub CLI on every connect and never stores its token", async () => {
    const fixture = makeFixture();
    const cli = { installed: true, token: "gho_first0000" as string | null };
    const { service, registry, github, readGhToken, secretSettings } = createService(fixture, cli);

    const created = await service.createConnection({
      displayName: "GitHub",
      github: { account: "gh_cli", server: "hosted", ...DEFAULTS },
    });
    expect(created).toMatchObject({
      kind: "github",
      configured: true,
      githubAccount: { source: "gh_cli", state: "ready", login: "octo-dev", scopes: ["repo", "read:org", "workflow", "gist"] },
    });
    expect(secretSettings.saveMcpStdioConnectionSecrets).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(fixture.root, "config.toml"), "utf8")).not.toContain("gho_");
    expect(resolveMcpConnectionSetup({ connection: created, gatewayEnabled: true })).toMatchObject({
      state: "ready",
      detail: "Acts as @octo-dev through your GitHub CLI sign-in. Toolsets: context, repos, issues, users.",
    });

    const first = await service.listConnectionTools({ connectionId: created.id });
    expect(first.tools).toEqual(["context_tool", "repos_tool", "issues_tool", "users_tool"]);
    const initialize = github.hosted.find((request) => request.rpc === "initialize")!;
    expect(initialize.headers.get("authorization")).toBe("Bearer gho_first0000");
    expect(initialize.headers.get("x-mcp-toolsets")).toBe("context,repos,issues,users");
    expect(initialize.headers.get("x-mcp-features")).toBe("skills");
    expect(initialize.headers.get("x-mcp-readonly")).toBeNull();

    // gh switched accounts: the next connect uses the new login.
    cli.token = "gho_second000";
    github.hosted.length = 0;
    const callsBefore = readGhToken.mock.calls.length;
    await service.listConnectionTools({ connectionId: created.id, refresh: true });
    expect(readGhToken.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(github.hosted.find((request) => request.rpc === "initialize")!.headers.get("authorization"))
      .toBe("Bearer gho_second000");

    // gh signed out: the connect stops with the fix, and the row says so.
    cli.token = null;
    await expect(service.listConnectionTools({ connectionId: created.id, refresh: true }))
      .rejects.toThrow(/not signed in to github\.com\. Run gh auth login/);
    const [row] = (await service.listConnections()).filter((connection) => connection.id === created.id);
    expect(row).toMatchObject({ configured: false, githubAccount: { state: "signed_out" } });
    expect(resolveMcpConnectionSetup({ connection: row!, gatewayEnabled: true })).toMatchObject({
      state: "login_required",
      headline: "gh signed out",
    });
    expect(registry.get(created.id)?.github?.account).toBe("gh_cli");

    // gh auth login again: the next read says so at once, not after the
    // minute a failure would otherwise be cached, so a new thread's bridge
    // is not refused for a sign-in that is already fixed.
    cli.token = "gho_first0000";
    const [fixed] = (await service.listConnections()).filter((connection) => connection.id === created.id);
    expect(fixed).toMatchObject({ configured: true, githubAccount: { state: "ready", login: "octo-dev" } });
    cli.token = null;
    await service.listConnections();

    // A peer sees the connection but not whose account it is.
    expect(mcpConnectionsForPeer([row!])[0]).not.toHaveProperty("githubAccount");
  });

  it("stores a pasted token encrypted, tests it, and deletes it when the account moves to the CLI", async () => {
    const fixture = makeFixture();
    const { service, stored, github } = createService(fixture, { installed: false, token: null });

    await expect(service.createConnection({
      displayName: "GitHub bot",
      github: { account: "token", server: "hosted", ...DEFAULTS },
    })).rejects.toThrow(/Paste a personal access token/);

    const rejected = await service.testGithubConnection({
      github: { account: "token", server: "hosted", ...DEFAULTS, token: "gho_revoked00" },
    });
    expect(rejected).toEqual({
      ok: false,
      problem: "account",
      message: "GitHub rejected the token (401). It may have expired or been revoked. Paste a new one.",
      account: { source: "token", state: "rejected" },
    });

    const passed = await service.testGithubConnection({
      github: { account: "token", server: "hosted", ...DEFAULTS, readOnly: true, token: " github_pat_narrow " },
    });
    expect(passed).toMatchObject({ ok: true, toolCount: 4, account: { login: "octo-bot", scopes: [] } });
    expect(passed.ok && passed.skillCount).toBeFalsy();
    expect(github.hosted.at(-1)!.headers.get("x-mcp-readonly")).toBe("true");

    const created = await service.createConnection({
      displayName: "GitHub bot",
      github: { account: "token", server: "hosted", ...DEFAULTS, token: "github_pat_narrow" },
    });
    expect(created).toMatchObject({ configured: true, githubAccount: { login: "octo-bot" } });
    expect(stored()).toContain("github_pat_narrow");
    expect(JSON.stringify(await service.listConnections())).not.toContain("github_pat_narrow");

    // A test of an unsaved token in the edit dialog does not change whose
    // account the saved row reports.
    await service.testGithubConnection({
      connectionId: created.id,
      github: { account: "token", server: "hosted", ...DEFAULTS, token: "gho_second000" },
    });
    expect((await service.listConnections()).find((item) => item.id === created.id)?.githubAccount?.login)
      .toBe("octo-bot");

    // GitHub's MCP server rejecting the stored token on a connect shows on
    // the row at once.
    delete ACCOUNTS.github_pat_narrow;
    try {
      await expect(service.listConnectionTools({ connectionId: created.id, refresh: true })).rejects.toThrow();
      const rows = await service.listConnections({ cachedLocalStatus: true });
      expect(rows.find((item) => item.id === created.id)).toMatchObject({
        configured: false,
        githubAccount: { state: "rejected" },
      });
    } finally {
      ACCOUNTS.github_pat_narrow = { login: "octo-bot", scopes: "" };
    }

    // An edit that leaves the token blank keeps it.
    await service.updateConnection({
      connectionId: created.id,
      github: { account: "token", server: "hosted", toolsets: ["repos"], readOnly: false, skills: false },
    });
    expect(stored()).toContain("github_pat_narrow");

    await service.updateConnection({
      connectionId: created.id,
      github: { account: "gh_cli", server: "hosted", ...DEFAULTS },
    });
    expect(stored() ?? "").not.toContain("github_pat_narrow");
    const [row] = await service.listConnections().then((rows) => rows.filter((item) => item.id === created.id));
    expect(row).toMatchObject({ configured: false, githubAccount: { source: "gh_cli", state: "gh_missing" } });
  });

  // The fake server is a `#!/usr/bin/env node` script, which Windows cannot
  // execute directly; the local command suite skips Windows the same way.
  it.skipIf(process.platform === "win32")("starts the local server with GitHub's flags and the token as its one secret", async () => {
    const fixture = makeFixture();
    const { service } = createService(fixture, { installed: true, token: "gho_first0000" });

    expect(await service.inspectGithubSetup()).toEqual({
      cli: { source: "gh_cli", state: "ready", login: "octo-dev", scopes: ["repo", "read:org", "workflow", "gist"] },
      localCommand: path.join(fixture.binDir, "github-mcp-server"),
      enterpriseHosts: [],
      discovery: "ready",
    });

    const passed = await service.testGithubConnection({
      github: { account: "gh_cli", server: "local", toolsets: ["repos", "issues"], readOnly: true, skills: true },
    });
    expect(passed).toMatchObject({
      ok: true,
      command: path.join(fixture.binDir, "github-mcp-server"),
      serverVersion: "1.2.0",
      toolCount: 3,
      skillCount: 2,
    });
    expect(JSON.parse(fs.readFileSync(path.join(fixture.root, "local-start.json"), "utf8"))).toEqual({
      argv: ["stdio", "--toolsets=repos,issues", "--read-only", "--features=skills"],
      token: "gho_first0000",
      inherited: null,
    });

    // A server that fails prints the token; the operator sees it masked.
    fs.writeFileSync(path.join(fixture.root, "fail"), "");
    const failed = await service.testGithubConnection({
      github: { account: "gh_cli", server: "local", toolsets: ["repos"], readOnly: false, skills: false },
    });
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed)).not.toContain("gho_first0000");
    expect(!failed.ok && failed.output).toMatch(/bad credentials for/);

    fs.rmSync(path.join(fixture.binDir, "github-mcp-server"));
    expect(await service.testGithubConnection({
      github: { account: "gh_cli", server: "local", toolsets: ["repos"], readOnly: false, skills: false },
    })).toMatchObject({ ok: false, problem: "not_found" });
  });

  it("refuses an empty toolset list, which GitHub would read as its defaults", async () => {
    const fixture = makeFixture();
    const { service } = createService(fixture, { installed: true, token: "gho_first0000" });
    expect(await service.testGithubConnection({
      github: { account: "gh_cli", server: "hosted", toolsets: ["not-a-toolset"], readOnly: false, skills: true },
    })).toEqual({ ok: false, problem: "invalid", message: "Choose at least one toolset." });
  });

  it("connects a GHE.com tenant to copilot-api.<tenant>.ghe.com, persists host, and preserves host for federation peers", async () => {
    const fixture = makeFixture();
    const { service, github, readGhToken } = createService(fixture, {
      installed: true,
      token: "gho_first0000",
      hostTokens: { "acme.ghe.com": "gho_tenant000" },
      enterpriseDiscovery: {
        state: "ready",
        servers: [
          { host: "acme.ghe.com", accounts: ["slee_acme"], activeLogin: "slee_acme" },
          { host: "github.acme.com", accounts: ["slee"], activeLogin: "slee" },
        ],
      },
    });

    const discoveryOnly = await service.inspectGithubSetup({ discoverOnly: true });
    expect(discoveryOnly).toMatchObject({
      discovery: "ready",
      enterpriseHosts: [
        { host: "acme.ghe.com", deployment: "tenant", login: "slee_acme", accounts: ["slee_acme"] },
        { host: "github.acme.com", deployment: "server", login: "slee", accounts: ["slee"] },
      ],
    });
    expect(discoveryOnly.cli).toBeUndefined();
    expect(readGhToken).not.toHaveBeenCalled();

    const inspect = await service.inspectGithubSetup({ host: "acme.ghe.com" });
    expect(inspect).toMatchObject({
      cli: { source: "gh_cli", state: "ready", login: "slee_acme", scopes: ["repo", "read:org"] },
      discovery: "ready",
      enterpriseHosts: [
        { host: "acme.ghe.com", deployment: "tenant", login: "slee_acme", accounts: ["slee_acme"] },
        { host: "github.acme.com", deployment: "server", login: "slee", accounts: ["slee"] },
      ],
    });
    expect(readGhToken).toHaveBeenCalledWith("/opt/homebrew/bin/gh", "acme.ghe.com");

    const tested = await service.testGithubConnection({
      github: { host: "acme.ghe.com", account: "gh_cli", server: "hosted", ...DEFAULTS },
    });
    expect(tested).toMatchObject({ ok: true, account: { login: "slee_acme" }, toolCount: 4 });
    expect(github.hosted.some((req) => req.url === "https://copilot-api.acme.ghe.com/mcp")).toBe(true);

    const connection = await service.createConnection({
      displayName: "GitHub · acme.ghe.com",
      github: { host: "acme.ghe.com", account: "gh_cli", server: "hosted", ...DEFAULTS },
    });
    expect(connection.github).toMatchObject({ host: "acme.ghe.com", account: "gh_cli", server: "hosted" });
    expect(describeGithubMcpConnection(connection)).toContain("GHE.com tenant.");
    expect(describeGithubMcpConnection(connection)).toContain("on acme.ghe.com");
    const toml = fs.readFileSync(path.join(fixture.root, "config.toml"), "utf8");
    expect(toml).toContain('host = "acme.ghe.com"');

    // Host stays on a peer's copy (it is not machine-local), while githubAccount is stripped.
    const [peer] = mcpConnectionsForPeer([connection]);
    expect(peer?.github?.host).toBe("acme.ghe.com");
    expect(peer?.githubAccount).toBeUndefined();

    // Editing rejects changing the connection's host.
    await expect(service.updateConnection({
      connectionId: connection.id,
      github: { host: "other.ghe.com", account: "gh_cli", server: "hosted", ...DEFAULTS },
    })).rejects.toThrow(/keeps its host/);
  });

  it.skipIf(process.platform === "win32")("runs self-hosted Enterprise Server locally with --gh-host and refuses hosted server", async () => {
    const fixture = makeFixture();
    const { service } = createService(fixture, {
      installed: true,
      token: "gho_first0000",
      hostTokens: { "github.acme.com": "gho_ghes00000" },
    });

    // Hosted server is refused for self-hosted Enterprise Server.
    expect(await service.testGithubConnection({
      github: { host: "github.acme.com", account: "gh_cli", server: "hosted", ...DEFAULTS },
    })).toMatchObject({ ok: false, problem: "invalid", message: expect.stringContaining("hosts no MCP server") });

    const passed = await service.testGithubConnection({
      github: { host: "github.acme.com", account: "gh_cli", server: "local", toolsets: ["repos", "issues"], readOnly: false, skills: true },
    });
    expect(passed).toMatchObject({ ok: true, account: { login: "slee" }, toolCount: 3 });
    expect(JSON.parse(fs.readFileSync(path.join(fixture.root, "local-start.json"), "utf8"))).toEqual({
      argv: ["stdio", "--gh-host=https://github.acme.com", "--toolsets=repos,issues", "--features=skills"],
      token: "gho_ghes00000",
      inherited: null,
    });

    const connection = await service.createConnection({
      displayName: "GitHub · github.acme.com",
      github: { host: "github.acme.com", account: "gh_cli", server: "local", toolsets: ["repos", "issues"], readOnly: false, skills: true },
    });
    expect(describeGithubMcpConnection(connection)).toContain("Enterprise Server.");

    // Removing the binary marks the saved row as Server missing, and testing by connectionId
    // without repeating `host` still reports the Enterprise Server missing-binary guidance.
    fs.rmSync(path.join(fixture.binDir, "github-mcp-server"));
    expect(await service.testGithubConnection({
      connectionId: connection.id,
      github: { account: "gh_cli", server: "local", toolsets: ["repos", "issues"], readOnly: false, skills: true },
    })).toMatchObject({
      ok: false,
      problem: "not_found",
      message: expect.stringContaining("Enterprise Server needs it on this computer"),
    });
    const rows = await service.listConnections();
    const missingRow = rows.find((item) => item.id === connection.id)!;
    expect(missingRow).toMatchObject({ configured: false, githubSetupProblem: "server_missing" });
    expect(resolveMcpConnectionSetup({ connection: missingRow, gatewayEnabled: true })).toMatchObject({
      headline: "Server missing",
      tone: "err",
    });

    // A hand-edited config.toml setting server = "hosted" for GHES loads with Needs a local server.
    const configPath = path.join(fixture.root, "config.toml");
    const edited = fs.readFileSync(configPath, "utf8").replace('server = "local"', 'server = "hosted"');
    fs.writeFileSync(configPath, edited, "utf8");
    const { service: reloaded } = createService(fixture, {
      installed: true,
      token: "gho_ghes00000",
    });
    const reloadedRow = (await reloaded.listConnections()).find((item) => item.id === connection.id)!;
    expect(reloadedRow).toMatchObject({ configured: false, githubSetupProblem: "needs_local_server" });
    expect(resolveMcpConnectionSetup({ connection: reloadedRow, gatewayEnabled: true })).toMatchObject({
      headline: "Needs a local server",
      tone: "err",
    });
  });

  it("classifies TLS certificate and unreachable host failures during GitHub test", async () => {
    const fixture = makeFixture();
    const certErr = Object.assign(new Error("fetch failed"), {
      cause: Object.assign(new Error("self signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
    });
    const { service: certService } = createService(fixture, {
      installed: true,
      token: "gho_tenant000",
      hostedError: certErr,
    });
    expect(await certService.testGithubConnection({
      github: { host: "acme.ghe.com", account: "gh_cli", server: "hosted", ...DEFAULTS },
    })).toMatchObject({
      ok: false,
      problem: "certificate",
      message: expect.stringContaining("Keychain Access"),
    });

    const netErr = Object.assign(new Error("fetch failed"), {
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }),
    });
    const { service: netService } = createService(fixture, {
      installed: true,
      token: "gho_tenant000",
      hostedError: netErr,
    });
    expect(await netService.testGithubConnection({
      github: { host: "acme.ghe.com", account: "gh_cli", server: "hosted", ...DEFAULTS },
    })).toMatchObject({
      ok: false,
      problem: "unreachable",
      message: expect.stringContaining("VPN"),
    });
  });

  it("rejects gh_cli on hosts with ports and rejects reserved/alias hostnames server-side", async () => {
    const fixture = makeFixture();
    const { service } = createService(fixture, {
      installed: true,
      token: "gho_ghes00000",
    });

    const portResult = await service.testGithubConnection({
      github: { host: "git.corp.internal:8443", account: "gh_cli", server: "local", ...DEFAULTS },
    });
    expect(portResult).toMatchObject({
      ok: false,
      problem: "invalid",
      message: expect.stringContaining("port"),
    });
    await expect(service.createConnection({
      displayName: "GitHub · git.corp.internal:8443",
      github: { host: "git.corp.internal:8443", account: "gh_cli", server: "local", ...DEFAULTS },
    })).rejects.toThrow(/port/i);

    for (const reserved of [
      "ghe.com",
      "api.ghe.com",
      "copilot-api.ghe.com",
      "api.acme.ghe.com",
      "copilot-api.acme.ghe.com",
      "api.github.com",
      "www.github.com",
      "api.githubcopilot.com",
      "gitlab.com",
    ]) {
      expect(await service.testGithubConnection({
        github: { host: reserved, account: "token", token: "github_pat_narrow", server: "local", ...DEFAULTS },
      })).toMatchObject({
        ok: false,
        problem: "invalid",
      });
    }

    // Hand-edited config.toml with a reserved host is rejected on registry load.
    const configPath = path.join(fixture.root, "config.toml");
    fs.writeFileSync(configPath, [
      "[[mcp_connections.connections]]",
      'id = "bad-reserved"',
      'display_name = "Bad"',
      'transport = "github"',
      'host = "api.ghe.com"',
      'account = "token"',
      'server = "local"',
      `command = "${path.join(fixture.binDir, "github-mcp-server").replace(/\\/g, "\\\\")}"`,
      'toolsets = ["context"]',
      "skills = true",
      "enabled = true",
      "created_at = 1",
      "updated_at = 1",
    ].join("\n"), "utf8");
    const { service: reloaded } = createService(fixture, { installed: true, token: null });
    expect((await reloaded.listConnections()).find((item) => item.id === "bad-reserved")).toBeUndefined();
  });

  it("caches and deduplicates enterprise gh discovery across repeated host inspects unless refreshDiscovery is set", async () => {
    const fixture = makeFixture();
    let discoveryCalls = 0;
    const discoveryResult: GithubEnterpriseDiscovery = {
      state: "ready",
      servers: [
        { host: "acme.ghe.com", activeLogin: "slee_acme", accounts: ["slee_acme"] },
        { host: "github.acme.com", activeLogin: "slee", accounts: ["slee"] },
      ],
    };
    const { service } = createService(fixture, {
      installed: true,
      token: null,
      hostTokens: {
        "github.com": "gho_first0000",
        "acme.ghe.com": "gho_tenant000",
        "github.acme.com": "gho_ghes00000",
      },
      discoverEnterpriseAccounts: async () => {
        discoveryCalls += 1;
        return discoveryResult;
      },
    });

    // N concurrent + sequential host switches within TTL must spawn discovery once (O(1), not O(N)).
    const hosts = ["acme.ghe.com", "github.acme.com", "github.com", "acme.ghe.com", "github.acme.com"];
    const concurrent = await Promise.all(hosts.map((host) => service.inspectGithubSetup({ host })));
    expect(concurrent.every((r) => r.discovery === "ready" && r.enterpriseHosts?.length === 2)).toBe(true);
    expect(discoveryCalls).toBe(1);

    for (const host of hosts) {
      const res = await service.inspectGithubSetup({ host });
      expect(res.enterpriseHosts?.map((entry) => entry.host)).toEqual(["acme.ghe.com", "github.acme.com"]);
    }
    expect(discoveryCalls).toBe(1);

    // Explicit refreshDiscovery ("Check again") bypasses the cache once.
    await service.inspectGithubSetup({ host: "acme.ghe.com", refreshDiscovery: true });
    expect(discoveryCalls).toBe(2);

    // Transient unavailable discovery is never cached, so the next inspect retries.
    let failCount = 0;
    const { service: flaky } = createService(fixture, {
      installed: true,
      token: "gho_tenant000",
      discoverEnterpriseAccounts: async () => {
        failCount += 1;
        if (failCount === 1) throw new Error("gh timed out");
        return discoveryResult;
      },
    });
    expect((await flaky.inspectGithubSetup({ discoverOnly: true })).discovery).toBe("unavailable");
    expect((await flaky.inspectGithubSetup({ discoverOnly: true })).discovery).toBe("ready");
    expect(failCount).toBe(2);
  });

  it("strips local-only GitHub Enterprise fields across federation peer sanitization while preserving shared fields", async () => {
    const fixture = makeFixture();
    const { service } = createService(fixture, {
      installed: true,
      token: null,
      hostTokens: {
        "acme.ghe.com": "gho_tenant000",
        "github.acme.com": "gho_ghes00000",
      },
    });
    const tenant = await service.createConnection({
      displayName: "GitHub · acme.ghe.com",
      github: { host: "acme.ghe.com", account: "gh_cli", server: "hosted", ...DEFAULTS },
    });
    const ghes = await service.createConnection({
      displayName: "GitHub · github.acme.com",
      github: { host: "github.acme.com", account: "gh_cli", server: "local", ...DEFAULTS },
    });

    const localRows = await service.listConnections();
    const localTenant = localRows.find((item) => item.id === tenant.id)!;
    const localGhes = localRows.find((item) => item.id === ghes.id)!;
    expect(localTenant.githubAccount).toBeDefined();
    expect(localGhes.github?.command).toBeTruthy();

    const peerRows = mcpConnectionsForPeer([
      localTenant,
      {
        ...localGhes,
        discovery: {
          state: "failed",
          lastFailure: {
            at: 100,
            message: "connect failed",
            output: "stderr secret line",
          },
        },
      },
    ]);
    const peerTenant = peerRows.find((item) => item.id === tenant.id)!;
    const peerGhes = peerRows.find((item) => item.id === ghes.id)!;

    // Allowed shared metadata survives federation projection.
    expect(peerTenant.github).toEqual({
      host: "acme.ghe.com",
      account: "gh_cli",
      server: "hosted",
      toolsets: DEFAULTS.toolsets,
      readOnly: DEFAULTS.readOnly,
      skills: DEFAULTS.skills,
    });
    expect(peerGhes.github).toEqual({
      host: "github.acme.com",
      account: "gh_cli",
      server: "local",
      toolsets: DEFAULTS.toolsets,
      readOnly: DEFAULTS.readOnly,
      skills: DEFAULTS.skills,
    });
    // Local-only host/account/process/stderr fields are stripped.
    expect(peerTenant.githubAccount).toBeUndefined();
    expect(peerGhes.githubAccount).toBeUndefined();
    expect(peerGhes.github?.command).toBeUndefined();
    expect(peerGhes.discovery?.lastFailure?.output).toBeUndefined();
  });
});

describe("probeMcpConnectionUrl for GitHub", () => {
  it("names GitHub's server before any OAuth discovery runs, including GHE.com tenants", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 500 }));
    for (const typed of ["https://api.githubcopilot.com/mcp/", "api.githubcopilot.com/mcp/x/repos"]) {
      expect(await probeMcpConnectionUrl(typed, fetchFn as unknown as typeof fetch)).toMatchObject({
        ok: false,
        problem: "github_server",
        githubHost: "github.com",
      });
    }
    expect(await probeMcpConnectionUrl("https://copilot-api.acme.ghe.com/mcp", fetchFn as unknown as typeof fetch)).toMatchObject({
      ok: false,
      problem: "github_server",
      githubHost: "acme.ghe.com",
      message: expect.stringContaining("GitHub Enterprise"),
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
