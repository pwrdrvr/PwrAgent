import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canSeedNewThreadMcpConnection } from "@pwragent/shared/contracts/mcp-connections";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { toMcpToolResponse } from "../agent-tools/agent-tool-router";
import { searchPwrAgentMcpTools, searchPwrAgentTools } from "../agent-tools/pwragent-tool-search";
import { buildCodexConnectionMcpConfig } from "../app-server/codex-thread-config";
import { readProviderConfiguredMcpServers } from "../mcp-connections/agent-mcp-import";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { McpDiscovery } from "../mcp-connections/mcp-discovery";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import type { DesktopSettingsService } from "../settings/desktop-settings-service";
import { TokenMiserStore } from "../token-miser/token-miser-store";
import type { DynamicToolSpec } from "@pwrdrvr/codex-app-server-protocol/v2";

function createTempRegistry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-gate-test-"));
  const registry = new McpConnectionRegistry({
    configPath: path.join(dir, "config.toml"),
  });
  return {
    registry,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function createMemorySettings(initialCredentials?: string) {
  let saved = initialCredentials;
  return {
    readMcpConnectionCredentials: async () => saved,
    saveMcpConnectionCredentials: async (value: string) => { saved = value; },
    deleteMcpConnectionCredentials: async () => { saved = undefined; },
    readMcpRemoteConnectionSecrets: async () => undefined,
    saveMcpRemoteConnectionSecrets: async () => undefined,
    deleteMcpRemoteConnectionSecrets: async () => undefined,
    readMcpStdioConnectionSecrets: async () => undefined,
    saveMcpStdioConnectionSecrets: async () => undefined,
    deleteMcpStdioConnectionSecrets: async () => undefined,
  } as unknown as DesktopSettingsService;
}

function sandboxerStub() {
  return {
    cachedStatus: () => ({ configured: false, state: "disconnected" as const }),
    readStatus: async () => ({ configured: false, state: "disconnected" as const }),
    onStatusChanged: () => () => {},
  } as never;
}

describe("MCP startup gating, slimming, and Antigravity hot tools", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup();
    }
  });

  it("refuses bridge registration for an OAuth connection in reauthorization_required state when autoReauthorize is off", async () => {
    const { registry, cleanup } = createTempRegistry();
    cleanups.push(cleanup);
    const connection = registry.create({
      displayName: "Rovo",
      serverUrl: "https://rovo.example/mcp",
    });
    const settings = createMemorySettings(JSON.stringify({
      version: 1,
      credentials: {
        [connection.id]: {
          resourceUrl: connection.serverUrl,
          tokens: { access_token: "stale-token", token_type: "Bearer" },
        },
      },
    }));
    const service = new McpConnectionGatewayService({
      sandboxer: sandboxerStub(),
      registry,
      settings,
      leaseManager: null,
    });
    cleanups.push(() => service.close());

    // Simulate a prior OAuth refresh failure marking the connection as needing reauthorization
    // while stale credentials remain in the vault (configured === true).
    const coordinators = (service as unknown as {
      coordinators: Map<string, { state: string; detail?: string; configured: () => Promise<boolean> }>;
    }).coordinators;
    coordinators.set(connection.id, {
      state: "reauthorization_required",
      detail: "Rovo needs OAuth sign-in again.",
      configured: async () => true,
    });

    await expect(service.registerBridge(connection.id, "thread-1", undefined, "codex"))
      .rejects.toThrow(/reauthoriz/i);

    // Non-auth discovery failure must clear a stale discovery.authFailed flag,
    // and McpDiscovery.phase wrapping an authorization error must set it.
    const internal = service as unknown as {
      recordDiscoveryFailure: (id: string, err: unknown) => void;
      discoveryHealth: Map<string, { state: string; authFailed?: boolean }>;
    };
    const authDiscovery = new McpDiscovery(connection.id, Date.now() + 5_000);
    const authErr = await authDiscovery.phase("initialize", async () => {
      const err = new Error("Reauthorization required");
      err.name = "McpReauthorizationRequiredError";
      throw err;
    }).catch((err: unknown) => err);
    authDiscovery.close();
    internal.recordDiscoveryFailure(connection.id, authErr);
    expect(internal.discoveryHealth.get(connection.id)?.authFailed).toBe(true);

    const timeoutDiscovery = new McpDiscovery(connection.id, Date.now() + 5_000);
    const timeoutErr = await timeoutDiscovery.phase("initialize", async () => {
      const err = new Error("OAuth metadata request timed out") as Error & { code?: string };
      err.code = "ETIMEDOUT";
      throw err;
    }).catch((err: unknown) => err);
    timeoutDiscovery.close();
    internal.recordDiscoveryFailure(connection.id, timeoutErr);
    expect(internal.discoveryHealth.get(connection.id)?.authFailed).toBeUndefined();
  });

  it("withholds new-thread seeding when discovery recorded an auth failure", () => {
    expect(canSeedNewThreadMcpConnection({
      enabled: true,
      configured: true,
      state: "ready",
      autoReauthorize: false,
      discovery: {
        state: "failed",
        authFailed: true,
        lastFailure: { at: Date.now(), message: "401 Unauthorized" },
      },
    } as Parameters<typeof canSeedNewThreadMcpConnection>[0])).toBe(false);
  });

  it("returns compact JSON without pretty-printing from MCP tool_search and compacts bloated nested descriptions", () => {
    const catalogs = resolveAgentToolCatalogs({});
    const mcpTools = catalogs.flatMap((catalog) => catalog.router.buildMcpTools());
    const mcpResult = toMcpToolResponse(searchPwrAgentMcpTools(mcpTools, {
      query: "manage_thread_dependencies",
      limit: 1,
    }));
    const text = mcpResult.content[0]?.type === "text" ? mcpResult.content[0].text : "";
    // Compact JSON has no pretty-printed indentation.
    expect(text).not.toContain("\n  ");

    const dynamicCatalog: DynamicToolSpec[] = [{
      type: "namespace",
      name: "pwragent",
      description: "PwrAgent",
      tools: [{
        type: "function",
        name: "verbose_fixture_tool",
        description: "First concise sentence. " + "Extra verbose explanation. ".repeat(30),
        inputSchema: {
          type: "object",
          required: ["target"],
          additionalProperties: false,
          properties: {
            target: {
              type: "string",
              minLength: 1,
              description: "Target identifier. " + "Detailed redundant prose. ".repeat(20),
            },
            mode: {
              type: "string",
              enum: ["fast", "full"],
              description: "Execution mode. " + "Long optional guidance. ".repeat(20),
            },
          },
        },
      }],
    }];
    const [found] = searchPwrAgentTools(dynamicCatalog, "verbose fixture", 1);
    expect(found).toBeDefined();
    expect(found.description.length).toBeLessThanOrEqual(400);
    const props = (found.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(String(props.target.description).length).toBeLessThanOrEqual(160);
    expect(props.target.minLength).toBe(1);
    expect(props.mode.enum).toEqual(["fast", "full"]);
    expect((found.inputSchema as { required: string[] }).required).toEqual(["target"]);
  });

  it("exposes the hottest PwrAgent tools directly on Antigravity within the 16 KiB budget even with Token Miser enabled while keeping Gemini/Kimi minimal", async () => {
    const tokenMiserDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-ag-tm-"));
    cleanups.push(() => fs.rmSync(tokenMiserDir, { recursive: true, force: true }));
    const catalogs = resolveAgentToolCatalogs({
      appManagementAllowed: true,
      currentTurnInputSource: () => "unknown",
      tokenMiserStore: new TokenMiserStore(tokenMiserDir, { storage: {} as never }),
    }, { taskMonitorRole: "parent" });
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => catalogs,
      resolveCallContext: (ctx) => ({ backend: ctx.backend, threadId: ctx.threadId ?? "thread", turnId: "turn" }),
    });
    cleanups.push(() => server.close());

    const listNames = async (backend: "acp:antigravity" | "acp:gemini" | "acp:kimi") => {
      const client = await server.registerClient({ backend, threadId: "thread" });
      const response = await fetch(client.server.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: client.server.headers[0]!.value,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const payload = await response.json() as { result: { tools: Array<{ name: string }> } };
      return {
        names: payload.result.tools.map((t) => t.name),
        bytes: Buffer.byteLength(JSON.stringify(payload.result.tools)),
      };
    };

    const ag = await listNames("acp:antigravity");
    expect(ag.bytes).toBeLessThanOrEqual(16 * 1024);
    for (const hot of [
      "read_thread",
      "get_thread_status",
      "search_threads",
      "send_message_to_thread",
      "manage_thread_dependencies",
      "add_todo",
      "watch_thread_pull_request",
      "read_token_miser_output",
      "search_token_miser_output",
    ]) {
      expect(ag.names).toContain(hot);
    }
    // Deferred capability-oriented tools stay deferred.
    expect(ag.names).not.toContain("handoff_task");
    expect(ag.names).not.toContain("create_monitor_delegation");

    // Gemini and Kimi eagerly inline every listed schema, so they do not get the AG hot set.
    for (const eagerBackend of ["acp:gemini", "acp:kimi"] as const) {
      const listed = await listNames(eagerBackend);
      expect(listed.names).not.toContain("manage_thread_dependencies");
      expect(listed.names).not.toContain("read_thread");
    }
  });

  it("disables inherited auth-failed and duplicate Codex servers without emitting transport-less entries", () => {
    const config = buildCodexConnectionMcpConfig(
      [],
      ["runpod", "rovo", "pwrlab-control", "linear"],
      {
        isolateFromInherited: false,
        extraDisabledServerNames: ["runpod", "rovo", "pwrlab-control", "nonexistent-server"],
      },
    );
    expect(config).toEqual({
      mcp_servers: {
        runpod: { enabled: false },
        rovo: { enabled: false },
        "pwrlab-control": { enabled: false },
      },
    });
  });

  it("reads active Claude and Codex MCP configs from allowlisted files and skips disabled entries", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-import-home-"));
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-import-proj-"));
    cleanups.push(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(projectDir, { recursive: true, force: true }));

    fs.writeFileSync(path.join(homeDir, ".claude.json"), JSON.stringify({
      mcpServers: {
        "pwrlab-control": { type: "http", url: "https://lab.example/mcp" },
        disabledOne: { type: "http", url: "https://disabled.example/mcp", disabled: true },
      },
    }));
    fs.writeFileSync(path.join(projectDir, ".mcp.json"), JSON.stringify({
      mcpServers: {
        "project-tool": { command: "node", args: ["server.js"] },
      },
    }));
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".codex", "config.toml"), [
      "[mcp_servers.runpod]",
      'url = "https://runpod.example/mcp"',
      "",
      "[mcp_servers.disabled_codex]",
      'url = "https://disabled-codex.example/mcp"',
      "enabled = false",
      "",
    ].join("\n"));

    const claudeServers = await readProviderConfiguredMcpServers({
      sourceId: "claude_code",
      homeDir,
      env: {},
      projectDirectories: [projectDir],
    });
    expect(claudeServers.map((s) => s.serverName).sort()).toEqual(["project-tool", "pwrlab-control"]);

    const codexServers = await readProviderConfiguredMcpServers({
      sourceId: "codex",
      homeDir,
      env: {},
      projectDirectories: [projectDir],
    });
    expect(codexServers.map((s) => s.serverName)).toEqual(["runpod"]);
  });
});
