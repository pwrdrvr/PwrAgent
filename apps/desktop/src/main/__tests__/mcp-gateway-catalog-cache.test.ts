import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { AgentToolCallContext } from "../agent-tools/agent-tool-definition";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import {
  MCP_GATEWAY_CATALOG_TTL_MS,
  MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS,
  MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS,
} from "../mcp-connections/mcp-connection-timeouts";
import { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import { McpReauthorizationRequiredError } from "../mcp-connections/mcp-oauth-session-coordinator";
import { mcpTypes } from "../mcp-connections/mcp-sdk";

const services: McpConnectionGatewayService[] = [];
const directories: string[] = [];

const context: AgentToolCallContext = {
  backend: "codex",
  threadId: "thread-cache",
  turnId: "turn-cache",
  callId: "call-cache",
  transport: "codex_dynamic_tool",
};

function createSettings() {
  return {
    resolvePwrSnapMcpCredential: async () => undefined,
    resolvePwrGitMcpCredential: async () => undefined,
    resolveMcpConnectionCredentials: async () => undefined,
    clearPwrSnapMcpCredential: async () => undefined,
    clearPwrGitMcpCredential: async () => undefined,
    clearMcpConnectionCredentials: async () => undefined,
    savePwrSnapMcpCredential: async () => undefined,
    saveMcpConnectionCredentials: async () => undefined,
  };
}

function createFixture(options: {
  listChanged?: boolean;
  authMode?: "none" | "oauth";
  tools?: () => Tool[];
  onListTools?: (signal?: AbortSignal) => Promise<void>;
} = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-mcp-cache-"));
  directories.push(directory);
  const registry = new McpConnectionRegistry({ configPath: path.join(directory, "config.toml") });
  const connection = registry.create({
    displayName: "Linear",
    serverUrl: "https://linear.example/mcp",
    authMode: options.authMode ?? "none",
  });
  if (options.authMode === "oauth") {
    registry.update({ connectionId: connection.id, autoReauthorize: true });
  }
  let selectedIds = [connection.id];
  const service = new McpConnectionGatewayService({
    registry,
    settings: createSettings(),
    leaseManager: null,
    readGatewaySelection: async () => selectedIds,
  });
  services.push(service);

  const defaultTools: Tool[] = [
    {
      name: "list_documents",
      description: "List workspace documents.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { team: { type: "string" } },
      },
    },
  ];
  let listCalls = 0;
  let closeSessionCallback: (() => void) | undefined;
  let lastListSignal: AbortSignal | undefined;
  const callTool = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
  const close = vi.fn(async () => undefined);
  const notificationHandlers = new Map<string, (notification: { method: string; params?: unknown }) => void>();
  const listTools = vi.fn(async (_params?: unknown, requestOptions?: { signal?: AbortSignal }) => {
    listCalls += 1;
    lastListSignal = requestOptions?.signal;
    await options.onListTools?.(requestOptions?.signal);
    return { tools: options.tools ? options.tools() : defaultTools };
  });
  const getServerCapabilities = () => ({
    tools: options.listChanged ? { listChanged: true } : {},
  });
  Object.assign(service, {
    connectUpstreamClient: vi.fn(async (_conn: unknown, connectOptions?: { onClose?: (client: unknown) => void }) => {
      await mcpTypes.load();
      const client = {
        listTools,
        callTool,
        close,
        getServerCapabilities,
        setNotificationHandler: (
          schema: { shape?: { method?: { value?: string } } },
          handler: (n: { method: string; params?: unknown }) => void,
        ) => {
          const method = schema?.shape?.method?.value;
          if (method) notificationHandlers.set(method, handler);
        },
      };
      (service as unknown as {
        installDiscoveryNotifications: (c: unknown, conn: unknown, threadSession: boolean) => void;
      }).installDiscoveryNotifications(client, connection, true);
      closeSessionCallback = () => connectOptions?.onClose?.(client);
      return { client, transport: { close } };
    }),
  });
  const approve = vi.fn(async () => true);
  const gateway = new McpGatewayToolService({
    connections: service,
    selectedConnections: async () => selectedIds,
    approve,
  });
  return {
    connection,
    registry,
    service,
    gateway,
    approve,
    listTools,
    callTool,
    get listCalls() { return listCalls; },
    get lastListSignal() { return lastListSignal; },
    setSelected(ids: string[]) { selectedIds = ids; },
    emitListChanged() {
      notificationHandlers.get("notifications/tools/list_changed")?.({ method: "notifications/tools/list_changed" });
    },
    triggerSessionClose() {
      closeSessionCallback?.();
    },
  };
}

afterEach(async () => {
  await Promise.all(services.splice(0).map(async (service) => await service.close()));
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("MCP gateway catalog caching and deduplication", () => {
  it("reuses warm session catalog across search and immediate-approval tool calls without double tools/list", async () => {
    const f = createFixture({ listChanged: false });
    const found = await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(found.tools).toHaveLength(1);
    expect(f.listCalls).toBe(1);

    // Follow-up search reuses the warm catalog.
    const foundAgain = await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(foundAgain.tools).toHaveLength(1);
    expect(f.listCalls).toBe(1);

    // Immediate auto-approval tool calls must not trigger redundant upstream tools/list sweeps.
    const entry = found.tools[0];
    for (let index = 0; index < 3; index += 1) {
      await f.gateway.call({
        connectionId: entry.connectionId,
        toolName: entry.toolName,
        schemaRevision: entry.schemaRevision,
        arguments: { team: `eng-${index}` },
      }, context);
    }
    expect(f.callTool).toHaveBeenCalledTimes(3);
    expect(f.listCalls).toBe(1);
  });

  it("performs only one upstream tools/list when a cold call_mcp_tool auto-approves immediately", async () => {
    let nowOffset = 0;
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + nowOffset);
    const f = createFixture({ listChanged: false });
    const found = await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(f.listCalls).toBe(1);

    // Expire the non-listChanged catalog TTL so preparingCall must refresh upstream.
    nowOffset += MCP_GATEWAY_CATALOG_TTL_MS + 1;
    const entry = found.tools[0];
    await f.gateway.call({
      connectionId: entry.connectionId,
      toolName: entry.toolName,
      schemaRevision: entry.schemaRevision,
      arguments: { team: "eng" },
    }, context);
    // preparingCall refreshed once; gateway/tools/call right after auto-approval reused it.
    expect(f.callTool).toHaveBeenCalledTimes(1);
    expect(f.listCalls).toBe(2);
  });

  it("forces upstream revalidation when cache TTL expires during slow interactive human approval", async () => {
    let nowOffset = 0;
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + nowOffset);
    let schemaVersion = "v1";
    const f = createFixture({
      listChanged: false,
      tools: () => [{
        name: "list_documents",
        description: `List workspace documents (${schemaVersion}).`,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: { team: { type: "string" } },
        },
      }],
    });
    const found = await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(f.listCalls).toBe(1);

    // Human takes longer than the cache TTL to approve, and the tool schema mutates in the meantime.
    f.approve.mockImplementationOnce(async () => {
      schemaVersion = "v2";
      nowOffset += MCP_GATEWAY_CATALOG_TTL_MS + 1;
      return true;
    });

    const entry = found.tools[0];
    await expect(f.gateway.call({
      connectionId: entry.connectionId,
      toolName: entry.toolName,
      schemaRevision: entry.schemaRevision,
      arguments: { team: "eng" },
    }, context)).rejects.toThrow("schema or authorization changed");
    expect(f.listCalls).toBe(2);
    expect(f.callTool).not.toHaveBeenCalled();
  });

  it("keeps listChanged sessions cached across long idle intervals and invalidates immediately on notifications/tools/list_changed", async () => {
    let nowOffset = 0;
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + nowOffset);
    let description = "Initial description";
    const f = createFixture({
      listChanged: true,
      tools: () => [{
        name: "list_documents",
        description,
        inputSchema: { type: "object", properties: { team: { type: "string" } } },
      }],
    });
    const found = await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(f.listCalls).toBe(1);

    // Well past the non-listChanged TTL, a listChanged-capable session stays cached.
    nowOffset += MCP_GATEWAY_CATALOG_TTL_MS * 10;
    const entry = found.tools[0];
    await f.gateway.call({
      connectionId: entry.connectionId,
      toolName: entry.toolName,
      schemaRevision: entry.schemaRevision,
      arguments: { team: "eng" },
    }, context);
    expect(f.listCalls).toBe(1);
    expect(f.callTool).toHaveBeenCalledTimes(1);

    // Server emits notifications/tools/list_changed mid-approval: must invalidate immediately.
    f.approve.mockImplementationOnce(async () => {
      description = "Updated description";
      f.emitListChanged();
      return true;
    });
    await expect(f.gateway.call({
      connectionId: entry.connectionId,
      toolName: entry.toolName,
      schemaRevision: entry.schemaRevision,
      arguments: { team: "eng" },
    }, context)).rejects.toThrow("schema or authorization changed");
    expect(f.listCalls).toBe(2);
    expect(f.callTool).toHaveBeenCalledTimes(1);
  });

  it("invalidates cached catalog on session close, disconnect, disable, reauth, and deselection", async () => {
    const f = createFixture({ listChanged: true });
    const found = await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(f.listCalls).toBe(1);

    // 1. Session close evicts cache and forces fresh tools/list on the new session.
    f.triggerSessionClose();
    const afterClose = await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(f.listCalls).toBe(2);
    expect(afterClose.tools[0].schemaRevision).not.toBe(found.tools[0].schemaRevision);

    // 2. Deselection fails closed live and evicts cache so reselecting refreshes upstream.
    f.setSelected([]);
    await expect(f.gateway.call({
      connectionId: afterClose.tools[0].connectionId,
      toolName: afterClose.tools[0].toolName,
      schemaRevision: afterClose.tools[0].schemaRevision,
      arguments: { team: "eng" },
    }, context)).rejects.toThrow("no longer selected");
    f.setSelected([f.connection.id]);
    // Also test direct broker deselection eviction.
    f.setSelected([]);
    await expect(f.service.requestGatewayToolOperation({
      connectionId: f.connection.id,
      scopeKey: JSON.stringify(["gateway", context.backend, context.threadId]),
      operation: "gateway/tools/list",
      signal: new AbortController().signal,
    })).rejects.toThrow("no longer selected");
    f.setSelected([f.connection.id]);
    await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(f.listCalls).toBe(3);

    // 3. Disconnect invalidates the cache.
    await f.service.disconnectConnection(f.connection.id);
    await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(f.listCalls).toBe(4);

    // 4. Disable -> enable invalidates the cache.
    await f.service.setConnectionEnabled(f.connection.id, false);
    await f.service.setConnectionEnabled(f.connection.id, true);
    await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(f.listCalls).toBe(5);
  });

  it("invalidates cached catalog on OAuth reauthorization recovery", async () => {
    let reauthorized = false;
    const f = createFixture({
      listChanged: true,
      authMode: "oauth",
      tools: () => [{
        name: "list_documents",
        description: reauthorized ? "Post-reauth description" : "Pre-reauth description",
        inputSchema: { type: "object", properties: { team: { type: "string" } } },
      }],
    });
    const coordinator = {
      state: "ready",
      configured: async () => true,
      abandonAuthorization: vi.fn(),
      authorize: vi.fn(async () => {
        reauthorized = true;
        coordinator.state = "ready";
      }),
    };
    Object.assign(f.service, { coordinators: new Map([[f.connection.id, coordinator]]) });
    f.callTool.mockImplementationOnce(async () => {
      coordinator.state = "reauthorization_required";
      throw new McpReauthorizationRequiredError();
    });

    const found = await f.gateway.search({ query: "list_documents", connectionId: f.connection.id }, context);
    expect(f.listCalls).toBe(1);

    await expect(f.gateway.call({
      connectionId: found.tools[0].connectionId,
      toolName: found.tools[0].toolName,
      schemaRevision: found.tools[0].schemaRevision,
      arguments: { team: "eng" },
    }, context)).rejects.toThrow("changed");
    // Reauth invalidated the cached pre-reauth catalog and fetched the changed schema live.
    expect(f.listCalls).toBe(2);
    expect(coordinator.authorize).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent gateway/tools/list reads and isolates individual waiter cancellation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const f = createFixture({
      listChanged: false,
      onListTools: async () => {
        entered();
        await gate;
      },
    });
    const scopeKey = JSON.stringify(["gateway", context.backend, context.threadId]);
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = f.service.requestGatewayToolOperation({
      connectionId: f.connection.id,
      scopeKey,
      operation: "gateway/tools/list",
      signal: firstController.signal,
    });
    const second = f.service.requestGatewayToolOperation({
      connectionId: f.connection.id,
      scopeKey,
      operation: "gateway/tools/list",
      signal: secondController.signal,
    });
    await started;

    // Cancelling the first waiter must not abort the shared upstream sweep for the second waiter.
    firstController.abort();
    await expect(first).rejects.toThrow("cancelled");
    expect(f.lastListSignal?.aborted).toBe(false);

    release();
    await expect(second).resolves.toMatchObject([{ toolName: "list_documents" }]);
    expect(f.listCalls).toBe(1);
  });

  it("aborts the upstream tools/list when all coalesced waiters cancel and never caches failed reads", async () => {
    let fail = true;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const f = createFixture({
      listChanged: false,
      onListTools: async (signal) => {
        if (!fail) return;
        entered();
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });
    const scopeKey = JSON.stringify(["gateway", context.backend, context.threadId]);
    const c1 = new AbortController();
    const c2 = new AbortController();
    const first = f.service.requestGatewayToolOperation({
      connectionId: f.connection.id,
      scopeKey,
      operation: "gateway/tools/list",
      signal: c1.signal,
    });
    const second = f.service.requestGatewayToolOperation({
      connectionId: f.connection.id,
      scopeKey,
      operation: "gateway/tools/list",
      signal: c2.signal,
    });
    await started;
    c1.abort();
    c2.abort();
    await expect(first).rejects.toThrow("cancelled");
    await expect(second).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(f.lastListSignal?.aborted).toBe(true));
    expect(f.listCalls).toBe(1);

    // Failed/aborted read was not cached; next read succeeds cleanly.
    fail = false;
    await expect(f.service.requestGatewayToolOperation({
      connectionId: f.connection.id,
      scopeKey,
      operation: "gateway/tools/list",
      signal: new AbortController().signal,
    })).resolves.toMatchObject([{ toolName: "list_documents" }]);
    expect(f.listCalls).toBe(2);
  });

  it("bounds multi-connection search per server so one hung server does not stall healthy results for 60s", async () => {
    vi.useFakeTimers();
    const fastTool = {
      connectionId: "fast",
      serverName: "Fast",
      toolName: "list_issues",
      schemaRevision: "rev-fast",
      definition: { name: "list_issues", inputSchema: { type: "object" as const } },
    };
    const deadlines = new Map<string, number>();
    const requestGatewayToolOperation = vi.fn(async (params: Parameters<ConstructorParameters<typeof McpGatewayToolService>[0]["connections"]["requestGatewayToolOperation"]>[0]) => {
      if (params.deadlineAt !== undefined) deadlines.set(params.connectionId, params.deadlineAt - Date.now());
      if (params.connectionId === "fast") return [fastTool];
      return await new Promise<never>((_resolve, reject) => {
        params.signal.addEventListener("abort", () => reject(params.signal.reason), { once: true });
      });
    });
    const gateway = new McpGatewayToolService({
      connections: { requestGatewayToolOperation },
      selectedConnections: async () => ["fast", "hung"],
      approve: async () => true,
    });

    const searching = gateway.search({ query: "list_issues" }, context);
    // Advance past the 20s per-connection multi-search timeout + 1s grace (far short of 60s).
    await vi.advanceTimersByTimeAsync(MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS + 1_000);
    const result = await searching;

    expect(result.tools).toMatchObject([{ connectionId: "fast", toolName: "list_issues" }]);
    expect(result.unavailable).toEqual([{
      connectionId: "hung",
      message: expect.stringContaining("multi-connection search"),
    }]);
    expect(deadlines.get("fast")).toBeLessThanOrEqual(MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS);
    expect(deadlines.get("hung")).toBeLessThanOrEqual(MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS);

    // Explicit connectionId retains the full 60s discovery budget.
    let singleDeadlineDelta = 0;
    requestGatewayToolOperation.mockImplementationOnce(async (params) => {
      singleDeadlineDelta = (params.deadlineAt ?? 0) - Date.now();
      return [fastTool];
    });
    await gateway.search({ query: "list_issues", connectionId: "fast" }, context);
    expect(singleDeadlineDelta).toBe(MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS);
  });
});
