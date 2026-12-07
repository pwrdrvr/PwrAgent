import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpConnectionRecord } from "@pwragent/shared/contracts/mcp-connections";
import {
  buildAgentMcpConfigSources,
  parseMcpServersToml,
  resolveAgentMcpCopyRequest,
  resolveAgentMcpCopyRequests,
  scanAgentMcpConfigs,
} from "../mcp-connections/agent-mcp-import";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import { McpStdioSecretVault, type McpStdioSecretSettings } from "../mcp-connections/mcp-stdio-secret-vault";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "pwragent-agent-mcp-import-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createMemorySecretSettings(): McpStdioSecretSettings {
  let stored: string | undefined;
  return {
    resolveMcpStdioConnectionSecrets: async () => stored,
    saveMcpStdioConnectionSecrets: async (value: string) => {
      stored = value;
    },
    clearMcpStdioConnectionSecrets: async () => {
      stored = undefined;
    },
  };
}

describe("agent-mcp-import", () => {
  it("discovers servers across Claude Code, Codex, Cursor, Gemini, Grok, and VS Code while strictly redacting all secrets", async () => {
    const homeDir = await makeTempDir("pwragent-import-home-");
    const projectDir = await makeTempDir("pwragent-import-project-");
    const codexHome = path.join(homeDir, ".codex");

    const claudeSecret = ["ghp", "claudeSuperSecretToken987654321"].join("_");
    const codexSecret = ["sk", "ant", "codexSuperSecretToken123456"].join("-");
    const cursorSecret = ["lin", "api", "cursorSecretToken555555555"].join("_");
    const geminiSecret = ["xoxb", "1234567890", "geminiSecretToken"].join("-");
    const ipcToken = "ipc-local-session-secret-token-777";

    // Write external CLI configs (including unrelated auth/token fields that must never leak)
    const claudePath = path.join(homeDir, ".claude.json");
    const claudeRaw = JSON.stringify({
      oauthAccount: { accessToken: "MUST_NEVER_BE_READ_OAUTH_TOKEN" },
      mcpServers: {
        github: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: {
            GITHUB_TOKEN: claudeSecret,
            LOG_LEVEL: "info",
          },
        },
      },
    }, null, 2);
    await writeFile(claudePath, claudeRaw, "utf8");

    await mkdir(codexHome, { recursive: true });
    const codexConfigPath = path.join(codexHome, "config.toml");
    const codexRaw = [
      'model = "gpt-5.4"',
      "",
      "[mcp_servers.context7]",
      'command = "npx"',
      'args = ["-y", "@upstash/context7-mcp"]',
      "",
      "[mcp_servers.context7.env]",
      `UPSTASH_API_KEY = "${codexSecret}"`,
      'REGION = "us-east"',
      "",
      '[mcp_servers."my.remote"]',
      'url = "https://mcp.example.com/mcp"',
      "",
    ].join("\n");
    await writeFile(codexConfigPath, codexRaw, "utf8");

    // Place a decoy Codex auth file with 0o000 permissions — scanner must never touch it.
    const decoyAuth = path.join(codexHome, "auth.json");
    await writeFile(decoyAuth, '{"token":"DO_NOT_OPEN"}', "utf8");
    if (process.platform !== "win32") await chmod(decoyAuth, 0o000);

    await mkdir(path.join(homeDir, ".cursor"), { recursive: true });
    const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
    const cursorRaw = JSON.stringify({
      mcpServers: {
        linear: {
          url: "unix:///tmp/linear-local.sock/mcp",
          headers: {
            Authorization: `Bearer ${ipcToken}`,
            "X-Client": "cursor",
          },
        },
        sentry: {
          command: "uvx",
          args: ["mcp-server-sentry"],
          env: { SENTRY_AUTH_TOKEN: cursorSecret },
        },
      },
    });
    await writeFile(cursorPath, cursorRaw, "utf8");

    await mkdir(path.join(homeDir, ".gemini"), { recursive: true });
    const geminiPath = path.join(homeDir, ".gemini", "settings.json");
    await writeFile(
      geminiPath,
      JSON.stringify({
        mcpServers: {
          slack: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-slack"],
            env: { SLACK_BOT_TOKEN: geminiSecret },
          },
        },
      }),
      "utf8",
    );

    await mkdir(path.join(projectDir, ".vscode"), { recursive: true });
    const vscodePath = path.join(projectDir, ".vscode", "mcp.json");
    const vscodeRaw = JSON.stringify({
      servers: {
        postgres: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-postgres"],
          env: { PGPASSWORD: "YOUR_PASSWORD" },
        },
      },
    });
    await writeFile(vscodePath, vscodeRaw, "utf8");

    // Lock files read-only on POSIX to prove zero writes happen
    if (process.platform !== "win32") {
      await chmod(claudePath, 0o444);
      await chmod(codexConfigPath, 0o444);
      await chmod(cursorPath, 0o444);
      await chmod(vscodePath, 0o444);
    }

    const result = await scanAgentMcpConfigs({
      homeDir,
      env: { CODEX_HOME: codexHome },
      platform: "darwin",
      projectDirectories: [projectDir],
      existingConnections: [],
    });

    // Strict redaction: NONE of the secret values or decoy auth values may appear anywhere in the IPC response.
    const serialized = JSON.stringify(result);
    for (const forbidden of [
      claudeSecret,
      codexSecret,
      cursorSecret,
      geminiSecret,
      ipcToken,
      "MUST_NEVER_BE_READ_OAUTH_TOKEN",
      "DO_NOT_OPEN",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    expect(result.candidates).toHaveLength(7);
    const byName = new Map(result.candidates.map((c) => [`${c.sourceId}:${c.serverName}`, c]));

    const claudeGithub = byName.get("claude_code:github");
    expect(claudeGithub).toMatchObject({
      kind: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      secretCount: 1,
      hasPlaceholders: false,
      canDirectImport: true,
      conflict: "none",
    });
    expect(claudeGithub?.env).toEqual([
      { name: "GITHUB_TOKEN", secret: true, hasValue: true, placeholder: false, maskedHint: "••••" },
      { name: "LOG_LEVEL", secret: false, value: "info", hasValue: true, placeholder: false },
    ]);

    const codexContext7 = byName.get("codex:context7");
    expect(codexContext7).toMatchObject({
      kind: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      secretCount: 1,
      canDirectImport: true,
    });
    expect(codexContext7?.env).toEqual([
      { name: "UPSTASH_API_KEY", secret: true, hasValue: true, placeholder: false, maskedHint: "••••" },
      { name: "REGION", secret: false, value: "us-east", hasValue: true, placeholder: false },
    ]);

    const cursorLinear = byName.get("cursor:linear");
    expect(cursorLinear).toMatchObject({
      kind: "remote",
      transport: "ipc",
      serverUrl: "unix:///tmp/linear-local.sock/mcp",
      secretCount: 1,
      canDirectImport: true,
    });

    const vscodePg = byName.get("vscode:postgres");
    expect(vscodePg).toMatchObject({
      scope: "project",
      hasPlaceholders: true,
      secretCount: 1,
    });

    // Main-process copy transfers real secrets directly into McpStdioSecretVault while config.toml stays secret-free.
    const copyReq = await resolveAgentMcpCopyRequest(claudeGithub!.importId, {
      homeDir,
      env: { CODEX_HOME: codexHome },
      platform: "darwin",
      projectDirectories: [projectDir],
    });
    expect(copyReq.stdio).toBeDefined();
    const secretEntry = copyReq.stdio?.env.find((e) => e.name === "GITHUB_TOKEN");
    expect(secretEntry).toEqual({ name: "GITHUB_TOKEN", secret: true, value: claudeSecret });

    // Persist into real McpConnectionRegistry + McpStdioSecretVault and prove zero secret leakage into config.toml
    const pwrConfigDir = await makeTempDir("pwragent-config-");
    const pwrConfigPath = path.join(pwrConfigDir, "config.toml");
    const registry = new McpConnectionRegistry({ configPath: pwrConfigPath });
    const vault = new McpStdioSecretVault({ settings: createMemorySecretSettings() });

    const created = registry.createStdio({
      displayName: copyReq.displayName,
      launch: {
        command: "/usr/local/bin/npx",
        args: copyReq.stdio!.args,
        env: copyReq.stdio!.env.map((e) =>
          e.secret ? { name: e.name, secret: true } : { name: e.name, secret: false, value: e.value ?? "" },
        ),
      },
    });
    await vault.write(created.id, { GITHUB_TOKEN: claudeSecret });

    const writtenToml = await readFile(pwrConfigPath, "utf8");
    expect(writtenToml).not.toContain(claudeSecret);
    expect(writtenToml).toContain("GITHUB_TOKEN");
    expect(await vault.read(created.id)).toEqual({ GITHUB_TOKEN: claudeSecret });

    // Verify IPC bearer token is transferred on main-process copy for IPC URLs
    const ipcCopyReq = await resolveAgentMcpCopyRequest(cursorLinear!.importId, {
      homeDir,
      env: { CODEX_HOME: codexHome },
      platform: "darwin",
      projectDirectories: [projectDir],
    });
    expect(ipcCopyReq).toEqual({
      displayName: "linear",
      serverUrl: "unix:///tmp/linear-local.sock/mcp",
      ipcBearerToken: ipcToken,
    });

    // Verify external files are byte-for-byte untouched
    expect(await readFile(claudePath, "utf8")).toBe(claudeRaw);
    expect(await readFile(codexConfigPath, "utf8")).toBe(codexRaw);
    expect(await readFile(cursorPath, "utf8")).toBe(cursorRaw);
    expect(await readFile(vscodePath, "utf8")).toBe(vscodeRaw);

    if (process.platform !== "win32") await chmod(decoyAuth, 0o600);
  });

  it("detects exact duplicates and name collisions against existing PwrAgent connections", async () => {
    const homeDir = await makeTempDir("pwragent-import-collisions-");
    await writeFile(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          linear: { url: "https://mcp.linear.app/mcp" },
          filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
          custom: { url: "https://other.example.com/mcp" },
        },
      }),
      "utf8",
    );

    const existing: McpConnectionRecord[] = [
      {
        id: "linear",
        displayName: "Linear",
        serverUrl: "https://mcp.linear.app/mcp",
        authMode: "oauth",
        kind: "remote",
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "files",
        displayName: "Files",
        serverUrl: "stdio:files",
        authMode: "none",
        kind: "stdio",
        stdio: {
          command: "/opt/homebrew/bin/npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
          env: [],
        },
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "custom",
        displayName: "Custom",
        serverUrl: "https://existing.example.com/mcp",
        authMode: "oauth",
        kind: "remote",
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const result = await scanAgentMcpConfigs({
      homeDir,
      env: {},
      platform: "darwin",
      existingConnections: existing,
    });

    const byName = new Map(result.candidates.map((c) => [c.serverName, c]));
    expect(byName.get("linear")).toMatchObject({
      conflict: "duplicate",
      existingConnectionId: "linear",
      existingConnectionName: "Linear",
      canDirectImport: false,
    });
    expect(byName.get("filesystem")).toMatchObject({
      conflict: "duplicate",
      existingConnectionId: "files",
      existingConnectionName: "Files",
      canDirectImport: false,
    });
    expect(byName.get("custom")).toMatchObject({
      conflict: "name_collision",
      existingConnectionId: "custom",
      suggestedName: "custom (Claude Code)",
      canDirectImport: true,
    });
  });

  it("handles malformed and missing external files gracefully without blocking valid sources", async () => {
    const homeDir = await makeTempDir("pwragent-import-malformed-");
    await writeFile(path.join(homeDir, ".claude.json"), "{ invalid json !!!", "utf8");
    await mkdir(path.join(homeDir, ".cursor"), { recursive: true });
    await writeFile(
      path.join(homeDir, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { ok: { url: "https://mcp.ok.example/mcp" } } }),
      "utf8",
    );

    const result = await scanAgentMcpConfigs({ homeDir, env: {}, platform: "darwin" });
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.serverName).toBe("ok");
    expect(result.warnings.some((w) => w.includes(".claude.json"))).toBe(true);
  });

  it("parses Codex TOML mcp_servers tables including inline tables, quoted keys, and multiline arrays", () => {
    const toml = [
      "[auth]",
      'token = "ignored-section"',
      "",
      "[mcp_servers.fetch]",
      'command = "uvx"',
      "args = [",
      '  "mcp-server-fetch",',
      '  "--user-agent=test",',
      "]",
      'env = { API_KEY = "sk-1234567890abcdef", DEBUG = "true" }',
      "",
      '[mcp_servers."dotted.name"]',
      'url = "https://mcp.example.com/sse"',
      "enabled = false",
      "",
      '[mcp_servers."dotted.name".http_headers]',
      '"X-Api-Key" = "secret-val"',
    ].join("\n");

    const parsed = parseMcpServersToml(toml);
    expect(Object.keys(parsed)).toEqual(["fetch", "dotted.name"]);
    expect(parsed.fetch).toMatchObject({
      command: "uvx",
      args: ["mcp-server-fetch", "--user-agent=test"],
      env: { API_KEY: "sk-1234567890abcdef", DEBUG: "true" },
    });
    expect(parsed["dotted.name"]).toMatchObject({
      url: "https://mcp.example.com/sse",
      enabled: false,
      http_headers: { "X-Api-Key": "secret-val" },
    });
  });

  it("never includes auth, credential, or foreign session/database files in allowlisted config sources", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      const sources = buildAgentMcpConfigSources({
        homeDir: "/Users/operator",
        env: { CODEX_HOME: "/Users/operator/.codex", APPDATA: "C:\\Users\\operator\\AppData\\Roaming" },
        platform,
        projectDirectories: ["/Users/operator/work/repo"],
      });
      for (const source of sources) {
        expect(source.configPath).not.toMatch(/auth\.json|credentials|oauth|sessions|history|rollout|\.db$|sqlite|\.jsonl$/i);
      }
    }
  });

  it("counts secret HTTP headers and IPC bearer tokens in remote secretCount", async () => {
    const homeDir = await makeTempDir("pwragent-import-remote-secrets-");
    const httpBearer = ["sk", "live", "storedHttpHeader123456"].join("-");
    const ipcBearer = "ipc-only-vault-token-999";
    await writeFile(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          remoteHttps: {
            url: "https://mcp.example.com/mcp",
            headers: { Authorization: `Bearer ${httpBearer}` },
          },
          localIpc: {
            url: "unix:///tmp/local.sock/mcp",
            headers: { Authorization: `Bearer ${ipcBearer}` },
          },
        },
      }),
      "utf8",
    );

    const scan = await scanAgentMcpConfigs({ homeDir, env: {}, platform: "darwin" });
    expect(JSON.stringify(scan)).not.toContain(httpBearer);
    expect(JSON.stringify(scan)).not.toContain(ipcBearer);

    const byName = new Map(scan.candidates.map((c) => [c.serverName, c]));
    expect(byName.get("remoteHttps")?.secretCount).toBe(1);
    expect(byName.get("localIpc")?.secretCount).toBe(1);
  });

  it("parses Codex TOML dotted keys (env.KEY, http_headers.KEY) and surfaces env_vars/env_http_headers warnings", async () => {
    const homeDir = await makeTempDir("pwragent-import-toml-dotted-");
    const codexHome = path.join(homeDir, ".codex");
    await mkdir(codexHome, { recursive: true });
    const secret = ["ghp", "codexDottedEnvSecret123456"].join("_");
    const authVal = "Bearer codex-dotted-header-secret";

    await writeFile(
      path.join(codexHome, "config.toml"),
      [
        "[mcp_servers.dotted_stdio]",
        'command = "npx"',
        'args = ["-y", "@org/dotted"]',
        `env.GITHUB_TOKEN = "${secret}"`,
        'env.LOG_LEVEL = "debug"',
        'env_vars = ["AWS_PROFILE"]',
        "",
        "[mcp_servers.dotted_remote]",
        'url = "https://mcp.example.com/mcp"',
        `http_headers.Authorization = "${authVal}"`,
        "",
        "[mcp_servers.dotted_remote.env_http_headers]",
        '"X-Api-Key" = "MY_API_KEY"',
      ].join("\n"),
      "utf8",
    );

    const scan = await scanAgentMcpConfigs({ homeDir, env: { CODEX_HOME: codexHome }, platform: "darwin" });
    expect(JSON.stringify(scan)).not.toContain(secret);
    expect(JSON.stringify(scan)).not.toContain(authVal);

    const byName = new Map(scan.candidates.map((c) => [c.serverName, c]));
    const stdio = byName.get("dotted_stdio");
    expect(stdio?.secretCount).toBe(1);
    expect(stdio?.env).toEqual([
      { name: "GITHUB_TOKEN", secret: true, hasValue: true, placeholder: false, maskedHint: "••••" },
      { name: "LOG_LEVEL", secret: false, value: "debug", hasValue: true, placeholder: false },
    ]);
    expect(stdio?.warnings.some((w) => /env_vars.*AWS_PROFILE/.test(w))).toBe(true);

    const remote = byName.get("dotted_remote");
    expect(remote?.secretCount).toBe(1);
    expect(remote?.headers).toEqual([
      { name: "Authorization", secret: true, hasValue: true, placeholder: false, maskedHint: "••••" },
      { name: "X-Api-Key", secret: false, value: "${MY_API_KEY}", hasValue: true, placeholder: false },
    ]);

    const remoteCopyReq = await resolveAgentMcpCopyRequest(remote!.importId, {
      homeDir,
      env: { CODEX_HOME: codexHome },
      platform: "darwin",
    });
    expect(remoteCopyReq.authMode).toBe("none");
    expect(remoteCopyReq.headers).toEqual([
      { name: "Authorization", secret: true, value: authVal },
      { name: "X-Api-Key", secret: false, value: "${MY_API_KEY}" },
    ]);

    const copyReq = await resolveAgentMcpCopyRequest(stdio!.importId, {
      homeDir,
      env: { CODEX_HOME: codexHome },
      platform: "darwin",
    });
    expect(copyReq.stdio?.env.find((e) => e.name === "GITHUB_TOKEN")).toEqual({
      name: "GITHUB_TOKEN",
      secret: true,
      value: secret,
    });
  });

  it("discovers and copies Antigravity and Kiro user/project MCP servers with static and env headers", async () => {
    const homeDir = await makeTempDir("pwragent-import-agy-kiro-");
    const projectDir = await makeTempDir("pwragent-import-kiro-project-");
    const agySecret = ["sk", "antigravity", "998877665544332211"].join("_");
    await mkdir(path.join(homeDir, ".gemini", "antigravity"), { recursive: true });
    await writeFile(
      path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          acme_api: {
            serverUrl: "https://mcp.acme.example/mcp",
            headers: {
              Authorization: `Bearer ${agySecret}`,
              "X-Tenant": "${ACME_TENANT:-default}",
            },
          },
        },
      }),
      "utf8",
    );
    await mkdir(path.join(homeDir, ".kiro", "settings"), { recursive: true });
    await writeFile(
      path.join(homeDir, ".kiro", "settings", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          kiro_local: {
            command: "npx",
            args: ["-y", "kiro-mcp-demo"],
          },
        },
      }),
      "utf8",
    );
    await mkdir(path.join(projectDir, ".kiro", "settings"), { recursive: true });
    await writeFile(
      path.join(projectDir, ".kiro", "settings", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          kiro_proj: {
            url: "https://mcp.project.example/mcp",
            disabled: true,
          },
        },
      }),
      "utf8",
    );

    const scan = await scanAgentMcpConfigs({
      homeDir,
      projectDirectories: [projectDir],
      platform: "darwin",
    });
    expect(JSON.stringify(scan)).not.toContain(agySecret);

    const agyCandidate = scan.candidates.find((c) => c.sourceId === "antigravity" && c.serverName === "acme_api");
    expect(agyCandidate).toMatchObject({
      sourceLabel: "Antigravity",
      kind: "remote",
      secretCount: 1,
      canDirectImport: true,
    });
    expect(agyCandidate?.headers).toEqual([
      { name: "Authorization", secret: true, hasValue: true, placeholder: false, maskedHint: "••••" },
      { name: "X-Tenant", secret: false, value: "${ACME_TENANT:-default}", hasValue: true, placeholder: false },
    ]);

    const agyCopy = await resolveAgentMcpCopyRequest(agyCandidate!.importId, {
      homeDir,
      projectDirectories: [projectDir],
      platform: "darwin",
    });
    expect(agyCopy).toMatchObject({
      serverUrl: "https://mcp.acme.example/mcp",
      authMode: "none",
      headers: [
        { name: "Authorization", secret: true, value: `Bearer ${agySecret}` },
        { name: "X-Tenant", secret: false, value: "${ACME_TENANT:-default}" },
      ],
    });

    const kiroUser = scan.candidates.find((c) => c.sourceId === "kiro" && c.scope === "user");
    expect(kiroUser).toMatchObject({
      sourceLabel: "Kiro",
      serverName: "kiro_local",
      kind: "stdio",
      canDirectImport: true,
    });

    const kiroProj = scan.candidates.find((c) => c.sourceId === "kiro" && c.scope === "project");
    expect(kiroProj).toMatchObject({
      sourceLabel: "Kiro",
      serverName: "kiro_proj",
      disabled: true,
    });
  });

  it("rejects copying duplicate remote or stdio servers in resolveAgentMcpCopyRequest", async () => {
    const homeDir = await makeTempDir("pwragent-import-dup-guard-");
    await writeFile(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          linear: { url: "https://mcp.linear.app/mcp" },
          fetch: { command: "uvx", args: ["mcp-server-fetch"] },
        },
      }),
      "utf8",
    );

    const existing: McpConnectionRecord[] = [
      {
        id: "linear",
        displayName: "Linear",
        serverUrl: "https://mcp.linear.app/mcp",
        authMode: "oauth",
        kind: "remote",
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "fetch",
        displayName: "Fetch",
        serverUrl: "stdio:fetch",
        authMode: "none",
        kind: "stdio",
        stdio: { command: "/opt/homebrew/bin/uvx", args: ["mcp-server-fetch"], env: [] },
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const scan = await scanAgentMcpConfigs({ homeDir, env: {}, platform: "darwin", existingConnections: existing });
    for (const candidate of scan.candidates) {
      await expect(
        resolveAgentMcpCopyRequest(candidate.importId, {
          homeDir,
          env: {},
          platform: "darwin",
          existingConnections: existing,
        }),
      ).rejects.toThrow(/already configured in PwrAgent/i);
    }
  });

  it("matches TOML 1.0 multiline strings, unicode escapes, [mcp_servers] dotted keys, and isolates malformed sections", () => {
    const validToml = [
      "[mcp_servers]",
      'github.command = "npx"',
      'github.args = ["-y", """@org/demo"""]',
      'github.env.API_KEY = "\\u0061\\u0062\\u0063"',
    ].join("\n");
    const parsedValid = parseMcpServersToml(validToml);
    expect(parsedValid.github).toEqual({
      command: "npx",
      args: ["-y", "@org/demo"],
      env: { API_KEY: "abc" },
    });

    const partialMalformedToml = [
      "[mcp_servers.broken]",
      'command = "npx"',
      'args = ["-y"',
      "[mcp_servers.good]",
      'command = "uvx"',
      'args = ["mcp-server-fetch"]',
    ].join("\n");
    const recovered = parseMcpServersToml(partialMalformedToml);
    expect(recovered.good).toEqual({
      command: "uvx",
      args: ["mcp-server-fetch"],
    });
  });

  it("rejects platform-mismatched or malformed IPC URLs and clamps >80-char colliding names", async () => {
    const homeDir = await makeTempDir("pwragent-import-ipc-name-");
    const longName = "a".repeat(72);
    await writeFile(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          [longName]: { url: "https://long-name.example.com/mcp" },
          winPipe: { url: "pipe:///pipe/demo-mcp#/mcp" },
          badIpc: { url: "unix://relative/not-abs.sock" },
        },
      }),
      "utf8",
    );

    const existing: McpConnectionRecord[] = [
      {
        id: "existing-long",
        displayName: longName,
        serverUrl: "https://other-long.example.com/mcp",
        authMode: "oauth",
        kind: "remote",
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const darwinScan = await scanAgentMcpConfigs({
      homeDir,
      env: {},
      platform: "darwin",
      existingConnections: existing,
    });
    const winPipeCandidate = darwinScan.candidates.find((c) => c.serverName === "winPipe");
    const badIpcCandidate = darwinScan.candidates.find((c) => c.serverName === "badIpc");
    const longCandidate = darwinScan.candidates.find((c) => c.serverName === longName);

    expect(winPipeCandidate).toMatchObject({ canDirectImport: false, importHint: "unsupported_url" });
    expect(badIpcCandidate).toMatchObject({ canDirectImport: false, importHint: "unsupported_url" });
    expect(longCandidate?.canDirectImport).toBe(true);
    expect(longCandidate!.suggestedName.length).toBeLessThanOrEqual(80);
    expect(longCandidate!.suggestedName).not.toBe(longName);

    // Same pipe:// URL is supported on Windows.
    const winScan = await scanAgentMcpConfigs({ homeDir, env: {}, platform: "win32" });
    expect(winScan.candidates.find((c) => c.serverName === "winPipe")?.canDirectImport).toBe(true);
  });

  it("bounds config file stats to 1 for targeted single copy and 1 scan per batch copy while deduplicating names and targets", async () => {
    const homeDir = await makeTempDir("pwragent-import-scaling-");
    const projDir = await makeTempDir("pwragent-import-scaling-proj-");
    await mkdir(path.join(homeDir, ".cursor"), { recursive: true });

    const claudeServers: Record<string, { url: string }> = {};
    for (let i = 0; i < 8; i += 1) {
      claudeServers[`svc_${i}`] = { url: `https://svc-${i}.example.com/mcp` };
    }
    claudeServers.shared = { url: "https://one.example.com/mcp" };
    await writeFile(path.join(homeDir, ".claude.json"), JSON.stringify({ mcpServers: claudeServers }), "utf8");
    await writeFile(
      path.join(projDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: { url: "https://two.example.com/mcp" },
        },
      }),
      "utf8",
    );
    await writeFile(
      path.join(homeDir, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          sameUpperUrl: { url: "https://ONE.EXAMPLE.COM:443/mcp" },
        },
      }),
      "utf8",
    );

    const scan = await scanAgentMcpConfigs({
      homeDir,
      env: {},
      platform: "darwin",
      projectDirectories: [projDir],
    });
    expect(scan.candidates).toHaveLength(11);

    // Targeted single copy must stat only the 1 matching allowlisted file (not all 14 files).
    let singleStats = 0;
    const first = scan.candidates[0]!;
    await resolveAgentMcpCopyRequest(first.importId, {
      homeDir,
      env: {},
      platform: "darwin",
      projectDirectories: [projDir],
      configPath: first.configPath,
      onConfigFileStat: () => {
        singleStats += 1;
      },
    });
    expect(singleStats).toBe(1);

    // Batch copy of all 11 items across 3 config files must stat only those 3 files once (not 11 * 14 = 154).
    let batchStats = 0;
    const batch = await resolveAgentMcpCopyRequests(
      scan.candidates.map((c) => ({ importId: c.importId, configPath: c.configPath })),
      {
        homeDir,
        env: {},
        platform: "darwin",
        projectDirectories: [projDir],
        onConfigFileStat: () => {
          batchStats += 1;
        },
      },
    );
    expect(batchStats).toBe(3);

    const succeeded = batch.filter((r) => r.ok);
    const failed = batch.filter((r) => !r.ok);
    expect(succeeded).toHaveLength(10);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.error).toMatch(/already configured/i);

    // Every resolved displayName in the batch is unique and <= 80 chars.
    const resolvedNames = succeeded.map((r) => r.request.displayName);
    expect(new Set(resolvedNames.map((n) => n.toLowerCase())).size).toBe(resolvedNames.length);
    for (const name of resolvedNames) {
      expect(name.length).toBeLessThanOrEqual(80);
    }
  });
});
