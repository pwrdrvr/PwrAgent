import fc from "fast-check";
import { expect, it } from "vitest";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer, type AgentToolMcpCatalog } from "../agent-tools/agent-tool-mcp-server";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { scriptSdkTool } from "../agent-tools/pwragent-script-sdk-tool";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import type { DiscoveryTool } from "../messaging/messaging-agent-tool-service";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const actor = { backend: "codex" as const, threadId: "owner", turnId: "turn", transport: "mcp" as const };
const unexpected = async (): Promise<never> => { throw new Error("Discovery invoked a tool"); };
const catalogs = resolveAgentToolCatalogs({
  workflowHandler: unexpected,
  mcpGatewayTools: new McpGatewayToolService({
    selectedConnections: unexpected, connections: { requestGatewayToolOperation: unexpected }, approve: unexpected,
  }),
});

function owner(overrides: object, registry: AgentToolMcpCatalog[] = catalogs) {
  const host = Object.create(DesktopBackendRegistry.prototype) as DesktopBackendRegistry;
  const server = new AgentToolMcpServer({
    resolveCallContext: () => actor, resolveCatalogs: () => registry,
    authorizeToolCall: () => { throw new Error("Discovery audited an invocation"); },
    discoverScriptTools: (context, entries) => host.discoverScriptTools(context, entries),
  });
  Object.assign(host, {
    agentToolMcpServer: server, scriptHandler: unexpected,
    isFactoryBuilderCall: () => false, isLiveDynamicToolCall: () => true,
    overlayStore: { getThreadOverlayState: async () => ({ agent: true }) },
    resolveAgentCallerExecutionMode: async () => "full-access",
    readCausalMessagingContext: async () => ({}),
    ...overrides,
  });
  return { server, sdk: scriptSdkTool(host["scriptSdk"]!) };
}

const changes = ["downgrade", "unassign", "end", "steer", "unchanged"] as const;

async function replay(scheduler: fc.Scheduler, change: typeof changes[number], list: boolean) {
  let live = true;
  let agent = true;
  let mode = "full-access";
  let requestId = "original";
  let projected = 0;
  let changedBeforeReply = false;
  let changed = false;
  const step = (label: string) => scheduler.schedule(Promise.resolve(), label);
  const { sdk } = owner({
    isLiveDynamicToolCall: () => live,
    overlayStore: { getThreadOverlayState: async () => { await step("overlay"); return { agent }; } },
    resolveAgentCallerExecutionMode: async () => { await step("mode"); return mode; },
    readCausalMessagingContext: async () => {
      await step("origin");
      return { causalMessagingSource: { instanceId: "remote", ownerId: "peer", requestId } };
    },
    messagingAgentToolService: {
      discoverTools: async (_: unknown, tools: DiscoveryTool[]) => {
        projected++;
        void step(change).then(() => {
          if (change === "downgrade") mode = "default";
          if (change === "end") live = false;
          if (change === "unassign") agent = false;
          if (change === "steer") requestId = "new";
          changed = true;
        });
        await step("owner reply");
        changedBeforeReply = changed;
        return tools.map(t => t.tool);
      },
    },
  });
  const name = "workflow_trigger";
  let done = false;
  const reply = Promise.resolve(sdk.dispatch(list ? {} : { tool: name }, actor)).finally(() => { done = true; });
  await drainSchedulerUntil(scheduler, () => done && scheduler.count() === 0);
  const response = await reply;
  const data = response.data as { tools?: string[]; available?: boolean; effective?: { executionMode: string } } | undefined;
  const visible = response.ok && (list ? data?.tools?.includes(name) : data?.available);
  expect(projected).toBe(1);
  if (change === "unchanged") expect(visible).toBe(true);
  // An update that races after the reply can legitimately miss this snapshot.
  else if (changedBeforeReply) expect({ change, list, visible }).toEqual({ change, list, visible: false });
  if (change === "downgrade" && changedBeforeReply) expect(data?.effective?.executionMode).toBe("default");
}

it.each(changes)("checks the caller again across an owner reply (%s)", change =>
  replay(fc.schedulerFor(Array.from({ length: 20 }, (_, i) => i + 1)), change, false));

it("never returns Full Access definitions revoked before the messaging owner replies", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom(...changes), fc.boolean(), replay), {
    numRuns: dstRunCount(8),
  });
});

it.each([
  { selected: [], grants: ["call_mcp_tool"], allowed: false },
  { selected: ["one"], grants: ["call_mcp_tool"], allowed: false },
  { selected: ["other"], grants: ["call_mcp_tool", "mcp__one__issues.get"], allowed: false },
  { selected: ["one"], grants: ["call_mcp_tool", "mcp__one__issues.get"], allowed: true },
])("only advertises a gateway with an eligible target ($selected, $grants)", async ({ selected, grants, allowed }) => {
  const { server } = owner({
    assignedAgents: { store: { tools: () => grants } },
    overlayStore: { getThreadOverlayState: async () => ({ agent: true, mcpConnectionIds: selected }) },
  });
  expect((await server.scriptCatalog(actor, ["call_mcp_tool"])).available).toBe(allowed);
});

it("omits the gateway if the messaging owner denies connector access", async () => {
  const { server } = owner({
    readCausalMessagingContext: async () => ({ causalMessagingSource: { instanceId: "peer", requestId: "one" } }),
    overlayStore: { getThreadOverlayState: async () => ({ agent: true, mcpConnectionIds: ["one"] }) },
    messagingAgentToolService: { discoverTools: async () => [] },
  });
  expect((await server.scriptCatalog(actor, ["call_mcp_tool"])).available).toBe(false);
});

it("indexes role grants once per listing regardless of the number of registered tools", async () => {
  const role = Array.from({ length: 64 }, (_, i) => "fixture_" + i);
  let reads = 0;
  const grants = new Proxy(role, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const router = new AgentToolRouter(role.map(name => ({
    name, namespace: PWRAGENT_TOOL_NAMESPACE, description: name, inputSchema: { type: "object" },
    dispatch: () => { throw new Error("Unexpected call"); },
  })));
  const { server } = owner({ assignedAgents: { store: { tools: () => grants } } }, [{ id: "thread_inspection", router }]);
  expect((await server.scriptCatalog(actor)).tools).toEqual([...role].sort());
  expect(reads).toBeLessThanOrEqual(role.length);
});
