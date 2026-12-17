import { DEFAULT_FORGE_AGENT_TOOL_POLICY } from "@pwragent/shared/contracts/forge-agent-tools";
import { afterEach, expect, it, vi } from "vitest";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { getDesktopFederationRuntime, initializeDesktopFederationRuntime } from "../federation/federation-runtime";
import { DesktopMessagingRuntime } from "../messaging/messaging-runtime";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { messagingAccessHarness } from "./fixtures/messaging-access-harness";

const actor = { backend: "codex" as const, threadId: "fixture-thread", turnId: "fixture-turn" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fixture(mode = "default") {
  const host = Object.create(DesktopBackendRegistry.prototype) as DesktopBackendRegistry;
  const basic = {
    isFactoryBuilderCall: () => false,
    isLiveDynamicToolCall: () => true,
    readCausalMessagingContext: async () => ({}),
    readTurnCausalMessagingOrigin: async () => undefined,
    currentTurnInputSource: () => "desktop",
    resolveAgentCallerExecutionMode: async () => mode,
    overlayStore: { getThreadOverlayState: async () => ({ agent: true }) },
    messagingWorkingUpdatesSettings: {},
  };
  Object.assign(host, basic);
  const handler = vi.fn(async () => ({ slug: "one" }));
  const catalogs = resolveAgentToolCatalogs({
    assignedAgentHandler: vi.fn(), workflowHandler: vi.fn(), scriptHandler: handler,
    openAIDecisionsHandler: {
      invoke: vi.fn(), register: vi.fn(), list: vi.fn(), update: vi.fn(), delete: vi.fn(),
      batchResults: async () => ({ batches: [] }), cancelBatch: vi.fn(),
    },
    routingTools: { service: {} as never, access: async () => undefined },
    messagingWorkingUpdatesHandler: vi.fn(), threadInspectionHandler: vi.fn(),
    automationInspectionHandler: vi.fn(), forgeReadHandler: vi.fn(),
  });
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => catalogs, resolveCallContext: () => actor,
    authorizeToolCall: params => host["authorizeAgentToolMcpCall"](params),
    discoverScriptTools: (context, entries) => host.discoverScriptTools(context, entries),
  });
  Object.assign(host, { agentToolMcpServer: server });
  return { host, server, handler, catalogs };
}

it("preserves workflow owner calls without granting their names to scripts", async () => {
  const { host, handler } = fixture();
  const args = { slug: "one" };
  const signal = new AbortController().signal;
  await expect(host.callScriptTool(actor, "script_get", args, signal)).resolves.toEqual(args);
  await expect(host.callScriptTool(actor, "decisions_batch_results", {}, signal)).resolves.toEqual({ batches: [] });
  await expect(host.callScriptTool(actor, "script_get", args, signal, { capabilities: { tools: ["script_get"] } }))
    .rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  expect(handler).toHaveBeenCalledOnce();
});

it("exposes privileged operations only at their owner's access level", async () => {
  const privileged = [
    "assigned_agent_list", "task_lineage_get", "workflow_trigger", "workflow_cancel", "workflow_setup", "workflow_copy",
  ];
  for (const mode of ["auto", "default", "full-access"] as const) {
    const { server } = fixture(mode);
    const list = await server.scriptCatalog(actor);
    expect(list.tools).toContain("workflow_get");
    expect(list.tools).toContain("workflow_versions");
    for (const name of privileged) {
      expect(list.tools?.includes(name)).toBe(mode === "full-access");
      expect(await server.scriptCatalog(actor, [name])).toMatchObject({ available: mode === "full-access" });
    }
  }
});

it("hides retained-actor operations from desktop turns even in Full Access", async () => {
  const { server } = fixture("full-access");
  for (const name of ["routing_rule_test", "get_messaging_working_updates_default", "set_messaging_working_updates_default"]) {
    expect(await server.scriptCatalog(actor, [name])).toMatchObject({ available: false });
  }
});

it("projects a restricted actor once without auditing unattempted calls", async ({ onTestFinished }) => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const f = await messagingAccessHarness();
  onTestFinished(() => f.close());
  f.policy.named.add("tools.instance_management");
  f.controllerOptions.adapter.retainedSourceConnectionId = () => "fixture-connection";
  f.controllerOptions.adapter.authorizeRetainedSource = async () => true;
  const { server, host } = fixture();
  const service = Object.create(DesktopMessagingRuntime.prototype) as DesktopMessagingRuntime;
  Object.assign(service, { controllersForTurn: () => [f.controller] });
  const origin = { causalMessagingSource: f.source.ref };
  Object.assign(host, { messagingAgentToolService: service, readCausalMessagingContext: async () => origin });
  const { writes } = await measureSqliteWrites(async () => {
    const list = await server.scriptCatalog(actor);
    expect(list.tools).toContain("workflow_list");
    expect(list.tools).not.toContain("get_thread_status");
    expect(await server.scriptCatalog(actor, ["get_thread_status"])).toMatchObject({ available: false });
  });
  expect(f.activity.list()).toHaveLength(0);
  expectSqliteWriteBudget({ writes, scenario: "script-discovery-restricted", note: "List and inspect without auditing denied tools" });
  await expect(server.callFromScript(actor, "get_thread_status", {}, new AbortController().signal))
    .rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  expect(f.activity.list()).toHaveLength(1);

  Object.assign(host, {
    readTurnCausalMessagingOrigin: async () => origin,
    changingCodexAgentThreadIds: new Set(), appManagementCallSources: new WeakMap(),
  });
  const routing = () => server.scriptCatalog(actor, ["routing_rule_test"]);
  expect(await routing()).toMatchObject({ available: false });
  f.policy.named.add("tools.instance_lifecycle");
  expect(await routing()).toMatchObject({ available: true });
  expect(f.activity.list()).toHaveLength(1);
});

it("makes one federated projection request per listing and fails closed on older peers", async () => {
  const { server, host } = fixture();
  const service = Object.create(DesktopMessagingRuntime.prototype) as DesktopMessagingRuntime;
  const origin = { causalMessagingSource: { instanceId: "peer", ownerId: "other", requestId: "id" } };
  Object.assign(host, { messagingAgentToolService: service, readCausalMessagingContext: async () => origin });
  initializeDesktopFederationRuntime();
  const federation = getDesktopFederationRuntime();
  vi.spyOn(federation, "messagingSourceInstanceId").mockReturnValue("local");
  const rpc = vi.spyOn(federation, "requestMessagingDestination").mockResolvedValue({ allowed: false, visibleTools: ["get_thread_status"] });
  const list = await server.scriptCatalog(actor);
  expect(rpc).toHaveBeenCalledOnce();
  expect(list.tools).toContain("get_thread_status");
  expect(list.tools).not.toContain("workflow_get");
  rpc.mockResolvedValue({ allowed: true });
  expect((await server.scriptCatalog(actor)).tools).not.toContain("get_thread_status");
  expect(rpc).toHaveBeenCalledTimes(2);
});

it("uses canonical connector grant syntax in the role schema and handler", async () => {
  const { catalogs } = fixture();
  const router = catalogs.find(c => c.id === "automation_inspection")!.router;
  const tool = "assigned_agent_upsert";
  const schema = router.buildMcpTools().find(t => t.name === tool)!.inputSchema;
  const { validateJsonSchemaValue } = await import("../mcp-connections/mcp-gateway-catalog");
  for (const [grant, valid] of [
    ["mcp__c__issues.get", true], ["mcp__c__" + "a".repeat(115), true],
    ["mcp__c__*", false], ["mcp__c__", false], ["get_thread_status", true],
  ] as const) {
    const args = { slug: "reader", name: "Reader", scope: "profile", description: "", mode: "isolated",
      defaultBackend: "codex", defaultModel: "fixture", defaultReasoningEffort: "low", toolAllowlist: [grant] };
    expect(await validateJsonSchemaValue(schema, args).then(() => true, () => false)).toBe(valid);
    expect(!(await router.handleMcpToolCall({ ...actor, tool, args })).isError).toBe(valid);
  }
});

it("distinguishes exact disabled Forge operations from unknown names", async () => {
  const server = new AgentToolMcpServer({
    resolveCallContext: () => actor, authorizeToolCall: () => null,
    resolveCatalogs: () => resolveAgentToolCatalogs({
      forgeToolPolicy: { ...DEFAULT_FORGE_AGENT_TOOL_POLICY, enabled: false },
    }),
  });
  for (const [name, code] of [
    ["get_forge_status", "CAPABILITY_DENIED"], ["get_pull_request", "CAPABILITY_DENIED"],
    ["get_forge_unknown", "UNKNOWN_OPERATION"],
  ] as const) {
    await expect(server.callFromScript(actor, name, {}, new AbortController().signal, { capabilities: { tools: [name] } }))
      .rejects.toMatchObject({ code });
  }
});
