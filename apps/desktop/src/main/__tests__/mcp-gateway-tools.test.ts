import { afterEach, describe, expect, it, vi } from "vitest";
import { McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AgentToolCallContext } from "../agent-tools/agent-tool-definition";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { buildMcpGatewayToolDefinitions } from "../agent-tools/pwragent-mcp-gateway-tools";
import {
  MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS,
  MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS,
} from "../mcp-connections/mcp-connection-timeouts";
import { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import { gatewayCatalogRevision, gatewayToolRequiresApproval, gatewayToolRevision, validateGatewayArguments, type McpGatewayTool } from "../mcp-connections/mcp-gateway-catalog";
import { gatewayInvocationName } from "../mcp-connections/mcp-gateway-attribution";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";

const context: AgentToolCallContext = { backend: "codex", threadId: "thread-a", turnId: "turn-a", callId: "call-a", transport: "codex_dynamic_tool" };
function tool(connectionId = "one", name = "lookup"): McpGatewayTool {
  const definition = {
    name, description: "Look up a fixture record.",
    inputSchema: { type: "object" as const, additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
  };
  return { connectionId, serverName: connectionId, toolName: name, schemaRevision: gatewayToolRevision(connectionId, 1, definition), definition };
}
function fixture() {
  const selected = new Map([["thread-a", ["one"]], ["thread-b", ["two"]]]);
  const catalog = new Map([["one", [tool()]], ["two", [tool("two")]]]);
  const approve = vi.fn(async () => true);
  const result: CallToolResult = { content: [{ type: "text", text: "fixture" }] };
  const requestGatewayToolOperation = vi.fn(async (params: Parameters<NonNullable<ConstructorParameters<typeof McpGatewayToolService>[0]>["connections"]["requestGatewayToolOperation"]>[0]) => {
    params.signal.throwIfAborted();
    if (params.operation === "gateway/tools/list") return catalog.get(params.connectionId) ?? [];
    return result;
  });
  const service = new McpGatewayToolService({
    connections: { requestGatewayToolOperation }, approve,
    selectedConnections: async (caller) => selected.get(caller.threadId) ?? [],
  });
  const args = { connectionId: "one", toolName: "lookup", schemaRevision: tool().schemaRevision, arguments: { id: "record" } };
  return { service, args, selected, catalog, approve, requestGatewayToolOperation, result };
}

afterEach(() => vi.restoreAllMocks());

describe("fixed MCP gateway tools", () => {
  it.each([
    { backend: "codex", listTool: "list_mcp_resources", readTool: "read_mcp_resource" },
    { backend: "claude", listTool: "ListMcpResourcesTool", readTool: "ReadMcpResourceTool" },
    { backend: "acp:fixture", listTool: undefined, readTool: undefined },
    { backend: "acp:claude", listTool: undefined, readTool: undefined },
  ] as const)("advertises only supported resource tools for $backend", async ({ backend, listTool, readTool }) => {
    const f = fixture();
    let alias: string | undefined = "native-resource-server";
    const service = new McpGatewayToolService({
      connections: { requestGatewayToolOperation: f.requestGatewayToolOperation }, approve: f.approve,
      selectedConnections: async () => ["one"], serverNameInAgent: () => alias,
    });
    const found = await service.search({ query: "lookup" }, { ...context, backend });
    expect(found.servers![0].serverNameInAgent).toBe(alias);
    expect(found.servers![0].resourceDiscovery).toEqual(listTool ? { server: alias, listTool, readTool } : undefined);
    alias = undefined;
    expect((await service.search({ query: "lookup" }, { ...context, backend })).servers).toBeUndefined();
    expect(f.approve).not.toHaveBeenCalled();
  });

  it.each(["standalone", "desktop"])("returns a host-resolved resource route for a %s server", async (owner) => {
    const f = fixture();
    f.catalog.set("one", [{ ...tool(), serverIdentity: {
      serverInfo: { name: "pwrdisk", version: "1" },
      metadata: { interface: { owner }, serverNameInAgent: "untrusted-alias" },
    } }, tool("one", "lookup_more")]);
    let alias: string | undefined = "pwragent_one_native-1";
    const service = new McpGatewayToolService({
      connections: { requestGatewayToolOperation: f.requestGatewayToolOperation }, approve: f.approve,
      selectedConnections: async () => f.selected.get("thread-a") ?? [],
      serverNameInAgent: (id, caller) => {
        expect(id).toBe("one");
        expect(caller).toBe(context);
        return alias;
      },
    });
    const found = await service.search({ query: "lookup" }, context);
    expect(found.servers).toHaveLength(1);
    expect(found.servers![0]).toMatchObject({
      serverNameInAgent: alias,
      resourceDiscovery: { server: alias, listTool: "list_mcp_resources", readTool: "read_mcp_resource" },
    });
    expect(found.serverInstructions).toBeUndefined();
    alias = "pwragent_one_native-2";
    expect((await service.search({ query: "lookup" }, context)).servers![0].resourceDiscovery?.server).toBe(alias);
    alias = undefined;
    const withoutBridge = await service.search({ query: "lookup" }, context);
    expect(withoutBridge.servers![0].serverNameInAgent).toBeUndefined();
    expect(withoutBridge.servers![0].resourceDiscovery).toBeUndefined();
    f.selected.set("thread-a", []);
    expect(await service.search({ query: "lookup" }, context)).toEqual({ tools: [], unavailable: [] });
    expect(f.approve).not.toHaveBeenCalled();
    expect(f.requestGatewayToolOperation.mock.calls.every(([call]) => call.operation === "gateway/tools/list")).toBe(true);
  });

  // A server's skills steer the agent toward its tools, so a server whose
  // every tool host policy hides shows none of its skills either.
  it("names no skills for a server whose every tool host policy hides", async () => {
    const f = fixture();
    const serverSkills = { skills: [{ name: "lookup-guide", uri: "skill://one/lookup/SKILL.md" }], complete: true };
    const listed = { tools: [tool()], serverName: "one", serverSkills };
    const search = async (allowed: boolean) => await new McpGatewayToolService({
      connections: { requestGatewayToolOperation: async () => listed }, approve: f.approve,
      selectedConnections: async () => ["one"], serverNameInAgent: () => "pwragent_one_native",
      toolAllowed: () => allowed,
    }).search({ query: "guide" }, context);
    expect((await search(true)).servers).toEqual([expect.objectContaining({ connectionId: "one", skills: serverSkills.skills })]);
    expect(await search(false)).toEqual({ tools: [], unavailable: [] });
  });

  it("offers Events recovery only for proven delays on visible, still selected routes", async () => {
    let selected = true;
    let allow = true;
    let deselect = false;
    let tools = [tool()];
    let eventDiscovery: "late" | "timed_out" | "unavailable" = "late";
    const service = new McpGatewayToolService({
      selectedConnections: async () => selected ? ["one"] : [],
      connections: { requestGatewayToolOperation: async (request) => {
        expect(request.skills).toBeUndefined();
        if (deselect) selected = false;
        return { tools, serverName: "one", ...(request.eventDiscovery ? { eventDiscovery } : {}) };
      } },
      approve: async () => false,
      toolAllowed: () => allow,
    });
    const search = async (query = "events") => (await service.search({ query }, { ...context, backend: "acp:fixture" })).unavailable;
    expect(await search("look")).toEqual([]);
    expect(await search()).toEqual([{
      connectionId: "one", toolName: "pwragent_events_list", message: expect.stringMatching(/Reconnect.*PwrAgent MCPs/),
    }]);
    allow = false;
    expect(await search()).toEqual([]);
    allow = true;
    tools = [tool("one", "pwragent_events_list")];
    expect(await search("pwragent_events_list")).toEqual([]);
    tools = [];
    eventDiscovery = "timed_out";
    expect(await search()).toMatchObject([{ message: expect.stringMatching(/did not answer/) }]);
    eventDiscovery = "unavailable";
    expect(await search()).toMatchObject([{ message: expect.stringMatching(/did not offer/) }]);
    deselect = true;
    expect(await search()).toEqual([{ connectionId: "one", message: expect.stringContaining("no longer selected") }]);
  });

  it("keeps shortened Events notices scoped to the missing tool at maximum fan-out", async () => {
    const ids = Array.from({ length: 64 }, (_, i) => String(i).padStart(64, "a"));
    const service = new McpGatewayToolService({
      selectedConnections: async () => ids,
      connections: { requestGatewayToolOperation: async () => ({
        eventDiscovery: "late" as const, serverName: "Game", tools: [],
      }) },
      approve: async () => false,
    });
    const result = await service.search({ query: "events" }, context);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(24_000);
    expect(result.unavailable.map((item) => item.connectionId)).toEqual(ids);
    expect(result.unavailable.every((item) => item.toolName === "pwragent_events_list")).toBe(true);
  });

  it("keeps real failures and exact schema retries ahead of optional Events notices", async () => {
    const ids = Array.from({ length: 64 }, (_, i) => String(i).padStart(64, "b"));
    const failures = new Set(ids.slice(-13));
    const tools = Array.from({ length: 5 }, (_, i) => {
      const entry = tool(ids[0], `events${i}${"\u0001".repeat(493)}`);
      return { ...entry, definition: { ...entry.definition, description: "x".repeat(25_000) } };
    });
    const service = new McpGatewayToolService({
      selectedConnections: async () => ids,
      connections: { requestGatewayToolOperation: async ({ connectionId }) => {
        if (failures.has(connectionId)) throw new Error("Offline.");
        if (connectionId === ids[0]) return tools;
        return { eventDiscovery: "late" as const, serverName: "Game", tools: [] };
      } },
      approve: async () => false,
    });
    const result = await service.search({ query: "events", limit: 5 }, { ...context, backend: "acp:antigravity" });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(24_000);
    const errors = result.unavailable.filter((item) => !item.toolName);
    expect(errors.map((item) => item.connectionId)).toEqual([...failures]);
    expect(result.unavailable.slice(-5).map((item) => item.toolName)).toEqual(tools.map((item) => item.toolName));
  });

  it("drops resource routes when selection changes during discovery", async () => {
    const f = fixture();
    const serverNameInAgent = vi.fn(() => "pwragent_one_native");
    f.requestGatewayToolOperation.mockImplementation(async () => {
      f.selected.set("thread-a", []);
      return [tool()];
    });
    const service = new McpGatewayToolService({
      connections: { requestGatewayToolOperation: f.requestGatewayToolOperation }, approve: f.approve,
      selectedConnections: async () => f.selected.get("thread-a") ?? [], serverNameInAgent,
    });
    const found = await service.search({ query: "lookup" }, context);
    expect(found.tools).toEqual([]);
    expect(found.servers).toBeUndefined();
    expect(serverNameInAgent).not.toHaveBeenCalled();
  });

  it("reports supplied process identity once without inferring a desktop owner", async () => {
    const f = fixture();
    const serverIdentity = { serverInfo: { name: "fixture", version: "3" }, metadata: { interface: { owner: "standalone", relayVersion: null } } };
    f.catalog.set("one", [{ ...tool(), serverIdentity }, tool("one", "lookup_again")]);
    const result = await f.service.search({ query: "lookup" }, context);
    expect(result.servers).toEqual([{ connectionId: "one", serverName: "one", ...serverIdentity }]);
    expect(result.tools.every((entry) => !("serverIdentity" in entry))).toBe(true);
  });

  it("binds server consent to every tool revision, independent of listing order", () => {
    const first = tool("one", "lookup");
    const second = tool("one", "write");
    const revision = gatewayCatalogRevision([first, second]);
    expect(gatewayCatalogRevision([second, first])).toBe(revision);
    expect(gatewayCatalogRevision([first])).not.toBe(revision);
    expect(gatewayCatalogRevision([first, { ...second, schemaRevision: "changed-authorization-or-schema" }])).not.toBe(revision);
  });

  it("serves late additions to an already initialized ACP MCP client", async () => {
    const f = fixture();
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [{ id: "mcp_connections", router: new AgentToolRouter(buildMcpGatewayToolDefinitions(f.service)) }],
      resolveCallContext: (client) => client.threadId ? { ...client, threadId: client.threadId, turnId: "turn-a" } : undefined,
    });
    const client = new Client({ name: "fixture", version: "1" });
    try {
      const registration = await server.registerClient({ backend: "acp:fixture", threadId: "thread-a" });
      await client.connect(new StreamableHTTPClientTransport(new URL(registration.server.url), {
        requestInit: { headers: Object.fromEntries(registration.server.headers.map(({ name, value }) => [name, value])) },
      }));
      expect((await client.listTools()).tools.map((entry) => entry.name)).toEqual(["call_mcp_tool", "search_mcp_tools"]);
      f.catalog.set("one", [tool("one", "late_tool")]);
      const found = await client.callTool({ name: "search_mcp_tools", arguments: { query: "late_tool" } });
      expect(JSON.stringify(found)).toContain("late_tool");
      const entry = f.catalog.get("one")![0];
      const called = await client.callTool({ name: "call_mcp_tool", arguments: {
        connectionId: entry.connectionId, toolName: entry.toolName, schemaRevision: entry.schemaRevision, arguments: { id: "x" },
      } });
      expect(called._meta?.["pwragent/source"]).toMatchObject({ connectionId: "one", toolName: "late_tool" });
      expect(f.approve).toHaveBeenCalledWith(expect.objectContaining({ toolName: "late_tool" }), expect.objectContaining({ backend: "acp:fixture", threadId: "thread-a", turnId: "turn-a" }), expect.any(AbortSignal), undefined, gatewayCatalogRevision([entry]));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("uses one registered router to discover and invoke tools added later", async () => {
    const f = fixture();
    const router = new AgentToolRouter(buildMcpGatewayToolDefinitions(f.service));
    const registered = router.buildDynamicToolSpecs();
    f.selected.set("thread-a", []);
    expect((await f.service.search({ query: "lookup" }, context)).tools).toEqual([]);
    f.catalog.set("late", [tool("late", "new_operation")]);
    f.selected.set("thread-a", ["late"]);
    const discovered = await f.service.search({ query: "new_operation" }, context);
    expect(discovered.tools[0]).toMatchObject({ connectionId: "late", invocation: { codeModeName: "pwragent__call_mcp_tool" } });
    const entry = discovered.tools[0];
    const response = await router.handleDynamicToolCall({ backend: "codex", call: {
      threadId: context.threadId, turnId: context.turnId!, callId: "late-call", namespace: "pwragent", tool: "call_mcp_tool",
      arguments: { connectionId: entry.connectionId, toolName: entry.toolName, schemaRevision: entry.schemaRevision, arguments: { id: "x" } },
    } });
    expect(response.success).toBe(true);
    expect(router.buildDynamicToolSpecs()).toEqual(registered);
    expect(router.acceptsDynamicToolCall({ namespace: "pwragent", tool: "new_operation" })).toBe(false);
    expect(f.approve).toHaveBeenCalledOnce();
  });

  it("isolates selected connections and handles same-name tools without alias collisions", async () => {
    const f = fixture();
    await expect(f.service.call(f.args, { ...context, threadId: "thread-b" })).rejects.toThrow("selected");
    f.selected.set("thread-a", ["one", "two"]);
    const result = await f.service.search({ query: "lookup" }, context);
    expect(result.tools.map((entry) => entry.connectionId)).toEqual(["one", "two"]);
    expect(f.requestGatewayToolOperation.mock.calls.every(([call]) => call.scopeKey === '["gateway","codex","thread-a"]')).toBe(true);
    expect(f.approve).not.toHaveBeenCalled();
  });

  it("returns each server's instructions once, beside its tools", async () => {
    const f = fixture();
    f.selected.set("thread-a", ["one", "two"]);
    f.catalog.set("one", [
      { ...tool("one", "lookup"), serverInstructions: "Call stop_sandbox when you are done." },
      tool("one", "lookup_more"),
    ]);
    const result = await f.service.search({ query: "lookup", limit: 5 }, context);
    expect(result.tools.map((entry) => entry.toolName)).toEqual(["lookup", "lookup", "lookup_more"]);
    expect(result.tools.some((entry) => "serverInstructions" in entry)).toBe(false);
    expect(result.serverInstructions).toEqual([
      { connectionId: "one", serverName: "one", instructions: "Call stop_sandbox when you are done." },
    ]);
    // A server whose tools were not returned contributes no instructions.
    expect((await f.service.search({ query: "lookup", connectionId: "two" }, context)).serverInstructions).toBeUndefined();
  });

  it("rechecks selection after discovery and after approval, without an upstream action", async () => {
    const f = fixture();
    await f.service.search({ query: "lookup" }, context);
    f.approve.mockImplementation(async () => { f.selected.set("thread-a", []); return true; });
    await expect(f.service.call(f.args, context)).rejects.toThrow("no longer selected");
    expect(f.requestGatewayToolOperation.mock.calls.some(([call]) => call.operation === "gateway/tools/call")).toBe(false);
  });

  it("searches four connections in parallel within a 60-second budget", async () => {
    const f = fixture();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    f.selected.set("thread-a", ["one", "two", "three", "four", "five", "six", "one"]);
    let releaseFirst!: () => void;
    let releaseOthers!: () => void;
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const others = new Promise<void>((resolve) => { releaseOthers = resolve; });
    f.requestGatewayToolOperation.mockImplementation(async ({ connectionId }) => {
      await (connectionId === "one" ? first : others);
      if (connectionId === "two") throw new Error("Fixture server unavailable.");
      return [tool(connectionId)];
    });
    const searching = f.service.search({ query: "lookup", limit: 5 }, context);
    try {
      await vi.waitFor(() => expect(f.requestGatewayToolOperation).toHaveBeenCalledTimes(4));
      expect(timeout).toHaveBeenCalledWith(61_000);
      expect(f.requestGatewayToolOperation.mock.calls.map(([call]) => call.connectionId))
        .toEqual(["one", "two", "three", "four"]);
      releaseFirst();
      await vi.waitFor(() => expect(f.requestGatewayToolOperation).toHaveBeenCalledTimes(5));
    } finally {
      releaseFirst();
      releaseOthers();
      await searching;
    }
    const result = await searching;
    expect(f.requestGatewayToolOperation).toHaveBeenCalledTimes(6);
    expect(result.tools).toHaveLength(5);
    expect(result.unavailable).toEqual([{ connectionId: "two", message: "Fixture server unavailable." }]);
  });

  it("preserves healthy results when another connection exhausts discovery", async () => {
    const f = fixture();
    f.selected.set("thread-a", ["one", "stalled"]);
    const startedAt = Date.now();
    f.requestGatewayToolOperation.mockImplementation(async ({ connectionId, deadlineAt, signal }) => {
      expect(deadlineAt).toBeGreaterThanOrEqual(startedAt + MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS);
      expect(deadlineAt).toBeLessThanOrEqual(Date.now() + MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS);
      expect(signal.aborted).toBe(false);
      if (connectionId === "one") return [tool()];
      throw new McpError(-32000, "stalled: initialize — discovery deadline expired (discovery fixture).");
    });
    const result = await f.service.search({ query: "lookup" }, context);
    expect(result.tools).toMatchObject([{ connectionId: "one" }]);
    expect(result.unavailable).toEqual([{ connectionId: "stalled", message: expect.stringContaining("initialize — discovery deadline expired") }]);

    // A targeted single-connection search keeps the full 60-second discovery budget.
    const targetedStart = Date.now();
    f.requestGatewayToolOperation.mockImplementationOnce(async ({ deadlineAt, signal }) => {
      expect(deadlineAt).toBeGreaterThanOrEqual(targetedStart + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS);
      expect(deadlineAt).toBeLessThanOrEqual(Date.now() + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS);
      expect(signal.aborted).toBe(false);
      return [tool("stalled")];
    });
    const targeted = await f.service.search({ query: "lookup", connectionId: "stalled" }, context);
    expect(targeted.tools).toMatchObject([{ connectionId: "stalled" }]);
  });

  it("rejects stale schemas, invalid arguments and denied approvals before dispatch", async () => {
    const f = fixture();
    await expect(f.service.call({ ...f.args, schemaRevision: "stale" }, context)).rejects.toThrow("changed");
    await expect(f.service.call({ ...f.args, arguments: { id: 42 } }, context)).rejects.toThrow("validated");
    expect(f.approve).not.toHaveBeenCalled();
    f.approve.mockResolvedValue(false);
    await expect(f.service.call(f.args, context)).rejects.toThrow("not approved");
    expect(f.requestGatewayToolOperation.mock.calls.some(([call]) => call.operation === "gateway/tools/call")).toBe(false);
  });

  it("keeps schema $id validation isolated across connections and revisions", async () => {
    const a = tool();
    a.definition.inputSchema.$id = "https://fixture.invalid/schema";
    const b = structuredClone(a);
    b.definition.inputSchema.properties = { id: { type: "number" } };
    await expect(validateGatewayArguments(a.definition, { id: "text" })).resolves.toBeUndefined();
    await expect(validateGatewayArguments(b.definition, { id: "text" })).rejects.toThrow("validated");
    await expect(validateGatewayArguments(b.definition, { id: 4 })).resolves.toBeUndefined();
    b.definition.inputSchema.$async = true;
    await expect(validateGatewayArguments(b.definition, { id: "invalid" })).rejects.toThrow("Asynchronous schemas");
  });

  // Codex's requires_mcp_tool_approval_for_mode, case for case.
  it.each([
    { mode: "auto", annotations: undefined, asks: true },
    { mode: "auto", annotations: { readOnlyHint: true }, asks: false },
    { mode: "auto", annotations: { readOnlyHint: true, destructiveHint: true }, asks: true },
    { mode: "auto", annotations: { destructiveHint: false }, asks: true },
    { mode: "auto", annotations: { destructiveHint: false, openWorldHint: false }, asks: false },
    { mode: "auto", annotations: { openWorldHint: false }, asks: true },
    { mode: "prompt", annotations: { readOnlyHint: true }, asks: true },
    { mode: "approve", annotations: { destructiveHint: true }, asks: false },
  ] as const)("asks for approval in $mode mode for $annotations: $asks", ({ mode, annotations, asks }) => {
    expect(gatewayToolRequiresApproval(annotations, mode)).toBe(asks);
  });

  it("cancels a pending approval on thread changes", async () => {
    const f = fixture();
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const service = new McpGatewayToolService({
      connections: { requestGatewayToolOperation: f.requestGatewayToolOperation },
      selectedConnections: async () => ["one"],
      approve: async (_invocation, _context, signal) => await new Promise<boolean>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        entered();
      }),
    });
    const call = service.call(f.args, context);
    const rejected = expect(call).rejects.toThrow("cancelled");
    await waiting;
    service.cancel("codex", "thread-b");
    service.cancel("codex", "thread-a");
    await rejected;
    expect(f.requestGatewayToolOperation.mock.calls.some(([request]) => request.operation === "gateway/tools/call")).toBe(false);
  });

  it("does not publish partially truncated schemas or expose deselected inventories", async () => {
    const f = fixture();
    f.catalog.get("one")![0].definition.description = "lookup ".repeat(5_000);
    const result = await f.service.search({ query: "lookup" }, context);
    expect(result.tools).toEqual([]);
    expect(result.unavailable[0].message).toContain("size budget");
    await expect(f.service.search({ query: "lookup", connectionId: "two" }, context)).rejects.toThrow("not selected");
  });

  it("preserves MCP content and structured errors, with one copy of multimodal data", async () => {
    const f = fixture();
    f.result.content = [
      { type: "text", text: "fixture" }, { type: "image", data: "YWJj", mimeType: "image/png" },
      { type: "resource_link", name: "record", uri: "https://fixture.invalid/record" },
    ];
    f.result.structuredContent = { value: 4 };
    f.result.isError = true;
    const router = new AgentToolRouter(buildMcpGatewayToolDefinitions(f.service));
    const mcp = await router.handleMcpToolCall({ backend: "acp:fixture", threadId: "thread-a", turnId: "turn-a", tool: "call_mcp_tool", args: f.args });
    expect(mcp).toMatchObject(f.result);
    const direct = await router.handleDynamicToolCall({ backend: "codex", call: { threadId: "thread-a", turnId: "turn-a", callId: "m", namespace: "pwragent", tool: "call_mcp_tool", arguments: f.args } });
    expect(direct.success).toBe(false);
    expect(JSON.stringify(direct).match(/YWJj/g)).toHaveLength(1);
    expect(direct.contentItems.some((item) => item.type === "inputImage")).toBe(true);
    f.requestGatewayToolOperation.mockRejectedValue(new McpError(-32602, "fixture error", { reason: "bad argument" }));
    const failed = await router.handleMcpToolCall({ backend: "codex", threadId: "thread-a", turnId: "turn-a", tool: "call_mcp_tool", args: f.args });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed)).toContain("-32602");
    expect(JSON.stringify(failed)).toContain("bad argument");
  });

  it("sends upstream forms to the host's form handler for the call only, never to approval", async () => {
    const f = fixture();
    const form = { message: "Confirm?", requestedSchema: { type: "object" as const, properties: {} } };
    const answer = { action: "decline" };
    const elicit = vi.fn(async () => answer);
    const service = new McpGatewayToolService({
      connections: { requestGatewayToolOperation: f.requestGatewayToolOperation }, approve: f.approve, elicit,
      selectedConnections: async (caller) => f.selected.get(caller.threadId) ?? [],
    });
    let forwarded: unknown;
    f.requestGatewayToolOperation.mockImplementation(async (params) => {
      if (params.operation === "gateway/tools/list") {
        expect(params.elicit).toBeUndefined();
        return f.catalog.get(params.connectionId) ?? [];
      }
      const formSignal = new AbortController();
      forwarded = await params.elicit!(form, formSignal.signal);
      formSignal.abort();
      return f.result;
    });

    await service.call(f.args, context);

    expect(forwarded).toBe(answer);
    expect(f.approve).toHaveBeenCalledTimes(1);
    expect(elicit).toHaveBeenCalledWith(
      form,
      expect.objectContaining({ connectionId: "one", toolName: "lookup", arguments: { id: "record" } }),
      context,
      expect.any(AbortSignal),
    );
  });

  it("retains original source attribution without confusing delimiters", () => {
    expect(gatewayInvocationName("pwragent__call_mcp_tool", { connectionId: "one", toolName: "search" })).toBe('mcp:["one","search"]');
    expect(gatewayInvocationName("pwragent", { tool: "call_mcp_tool", arguments: { connectionId: "one", toolName: "search" } })).toBe('mcp:["one","search"]');
    expect(gatewayInvocationName("unrelated", { connectionId: "one", toolName: "search" })).toBeUndefined();
  });
});
