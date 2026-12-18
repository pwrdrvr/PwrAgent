import { expect, it, vi } from "vitest";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { McpToolReauthorized, staleGatewayTool } from "../mcp-connections/mcp-connection-rpc-client";
import { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import { mcpTypes } from "../mcp-connections/mcp-sdk";

it("keeps the exact connected tool, arguments, current revision and approval grant together", async () => {
  const actor = { backend: "codex" as const, threadId: "agent", turnId: "turn" };
  const connectionId = "selected-1";
  const name = "call_mcp_tool";
  const toolName = "inspect";
  const entry = {
    connectionId, toolName, serverName: "Fixture", schemaRevision: "current", priorSchemaRevision: "old",
    definition: { name: toolName, inputSchema: {
      type: "object" as const, properties: { number: { type: "integer", minimum: 1 } }, required: ["number"],
    } },
  };
  let allowed = true;
  const approve = vi.fn(async () => true);
  const invoke = vi.fn(async () => ({ content: [], structuredContent: { status: "ok" } }));
  const service = new McpGatewayToolService({
    selectedConnections: async () => [connectionId],
    connections: { requestGatewayToolOperation: async ({ operation }) =>
      operation === "gateway/tools/list" ? [entry] : await invoke() },
    approve,
  });
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => resolveAgentToolCatalogs({ mcpGatewayTools: service }),
    resolveCallContext: () => actor, authorizeToolCall: () => allowed ? null : "revoked",
  });
  const valid = { connectionId, toolName, schemaRevision: "current", arguments: { number: 1 } };
  const grants = [name, "mcp__selected-1__inspect"];
  let role = [...grants, "script_run"];
  let live = true;
  let agent = true;
  const host = {
    agentToolMcpServer: server,
    isLiveDynamicToolCall: () => live,
    getThreadAgentMetadata: async () => agent ? { name: "Fixture" } : undefined,
    scriptMcpServers: async () => [{ name: "Fixture", connectionId }],
    resolveAgentCallerExecutionMode: async () => "default",
    assignedAgents: { store: { tools: () => role } },
  } as unknown as DesktopBackendRegistry;
  const call = (args = valid, tools = grants) => DesktopBackendRegistry.prototype.callScriptTool.call(
    host, actor, name, args, new AbortController().signal, { capabilities: { tools } },
  );
  await expect(call(valid, [name])).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  await expect(call({ ...valid, toolName: "write" })).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  await expect(call({ ...valid, schemaRevision: "old" })).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  await expect(call({ ...valid, arguments: { number: 0 } })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect(approve).not.toHaveBeenCalled();
  approve.mockImplementationOnce(async () => { allowed = false; return true; });
  await expect(call()).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  allowed = true;
  approve.mockImplementationOnce(async () => { role = [name]; return true; });
  await expect(call()).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  expect(invoke).not.toHaveBeenCalled();
  role = [...grants, "script_run"];
  approve.mockImplementationOnce(async () => { role = grants; return true; });
  await expect(call()).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  role = [...grants, "script_run"];
  approve.mockImplementationOnce(async () => { live = false; return true; });
  await expect(call()).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  live = true;
  approve.mockImplementationOnce(async () => { agent = false; return true; });
  await expect(call()).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  agent = true;
  expect(invoke).not.toHaveBeenCalled();
  // Final owner check can still reject the revision after approval. Never retry.
  const { McpError, ErrorCode } = await mcpTypes.load();
  invoke.mockRejectedValueOnce(new McpToolReauthorized("new"));
  await expect(call()).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  invoke.mockRejectedValueOnce(staleGatewayTool(new McpError(ErrorCode.InvalidParams, "Revision changed")));
  await expect(call()).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  invoke.mockRejectedValueOnce(new McpError(ErrorCode.InvalidParams, "Revision changed", { staleTool: true }));
  await expect(call()).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect(invoke).toHaveBeenCalledTimes(3);
  invoke.mockClear();
  await expect(call()).resolves.toEqual({ status: "ok" });
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("refuses a script whose role changes during the post-approval selection read", async () => {
  let approved = false;
  let permitted = true;
  const invoke = vi.fn(async () => ({ content: [] }));
  const request = { connectionId: "probe", toolName: "read", schemaRevision: "session", arguments: {} };
  const service = new McpGatewayToolService({
    selectedConnections: async () => {
      if (approved) permitted = false;
      return ["probe"];
    },
    connections: { requestGatewayToolOperation: async ({ operation }) => operation === "gateway/tools/list"
      ? [{ ...request, serverName: "probe", definition: { name: "read", inputSchema: { type: "object" as const } } }]
      : invoke() },
    approve: async () => { approved = true; return true; },
  });
  await expect(service.call(request, {
    backend: "codex", threadId: "owner", turnId: "turn", transport: "mcp",
    recheckScriptAccess: async () => { if (!permitted) throw new Error("Role revoked"); },
  })).rejects.toThrow("Role revoked");
  expect(approved).toBe(true);
  expect(invoke).not.toHaveBeenCalled();
});
