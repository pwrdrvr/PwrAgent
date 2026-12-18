import { expect, it, vi } from "vitest";
import { defineScript } from "@pwragent/owner-core/script-registry";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ForgeReadHandler } from "../agent-tools/pwragent-forge-agent-tools";
import { ForgeReadService } from "../pr-status/forge-read-service";
import { resolveAgentToolCatalogs, type ResolvedAgentToolCatalog } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { TurnRoutingService } from "../turn-routing";
import { OpenAIDecisionsService } from "../openai-decisions/openai-decisions-service";
import { OpenAIDecisionStore } from "../storage/openai-decision-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { runScript } from "../scripts/script-runner";

const actor = { backend: "codex" as const, threadId: "owner", turnId: "turn" };

function fixture(decisions: OpenAIDecisionsService) {
  const denied = new Set<string>();
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => catalogs, resolveCallContext: () => actor,
    authorizeToolCall: ({ tool }) => denied.has(tool) ? "restricted" : null,
    discoverScriptTools: async (_, entries) => ({
      visible: new Set(entries.map(e => e.tool).filter(name => !denied.has(name))), executionMode: "default",
    }),
  });
  const pr: PrSummary = {
    provider: "github.com", org: "fixture", repo: "project", number: 7,
    url: "https://github.com/fixture/project/pull/7", state: "failing", headRefName: "main", headSha: "abc",
  };
  const refresh = vi.fn();
  const read = new ForgeReadService({ enabled: () => true, ci: { execute: vi.fn() }, refresh });
  const forge = vi.fn<ForgeReadHandler>((operation, args, context) => read.execute(operation, args, {
    attached: [pr], observations: [{ pr, fetchedAt: 1 }], remotes: [],
  }, context.signal));
  const invoke = vi.spyOn(decisions, "invoke");
  const prompts = new PromptTemplateService("fixture");
  vi.spyOn(prompts, "list").mockResolvedValue({ errors: undefined, prompts: [{ scope: "global", version: "a".repeat(64),
    id: "personal:fixture/Work.md", name: "work", body: "Work {{count}}", source: "personal", filePath: "fixture/Work.md",
  }] });
  const routing = new TurnRoutingService({
    list: () => [], get: vi.fn(), delete: vi.fn(), upsert: vi.fn(), record: vi.fn(),
  }, undefined, async () => undefined, () => false);
  const route = vi.spyOn(routing, "preview");
  const handoff = vi.fn(async () => ({ ok: true as const, data: {
    backend: "codex", threadId: "child", turnId: "first", threadUrl: "pwragent://thread/child",
  } }));
  const status = vi.fn(async (_request: unknown) => ({ ok: true as const, data: { thread: { threadId: "child", status: "idle" } } }));
  const catalogs: ResolvedAgentToolCatalog[] = resolveAgentToolCatalogs({
    scriptSdk: (_, names) => server.scriptCatalog(actor, names),
    forgeReadHandler: forge,
    openAIDecisionsHandler: decisions,
    promptTemplateOwner: async () => ({ mode: "default", service: prompts }),
    routingTools: { access: async () => "default", service: routing },
    threadOrchestrationHandler: handoff as unknown as Parameters<typeof resolveAgentToolCatalogs>[0]["threadOrchestrationHandler"],
    threadInspectionHandler: status as unknown as Parameters<typeof resolveAgentToolCatalogs>[0]["threadInspectionHandler"],
  });
  const inspect = async (args = {}) => {
    const router = catalogs.find(c => c.id === "automation_inspection")!.router;
    const response = await router.handleMcpToolCall({ ...actor, tool: "script_sdk", args });
    expect(response.isError).toBeFalsy();
    return response.structuredContent!;
  };
  return { catalogs, denied, server, inspect, forge, invoke, refresh, route, handoff, status };
}

function decisionFixture() {
  const db = openInMemoryStateDb();
  const fetch = vi.fn(async () => Response.json({
    model: "gpt-6-luna", answers: [{ type: "predicate", probability: 0.9 }],
    usage: { input_tokens: 10, output_tokens: 1 },
  }));
  const decisions = new OpenAIDecisionsService({
    store: new OpenAIDecisionStore(db), readApiKey: async () => "fixture-only",
    readAccountSettings: () => ({}), profileId: () => "fixture", recordUsageLines: vi.fn(),
    newDecisionId: () => "triage", fetch, endpoint: "https://fixture.test/v1/decisions",
  });
  return { decisions, fetch, close: async () => { await decisions.close(); db.close(); } };
}

it("projects live schemas, omits unavailable handlers and revokes access after discovery", async ({ onTestFinished }) => {
  const { decisions, close } = decisionFixture();
  onTestFinished(close);
  const { inspect, catalogs, denied, server, forge } = fixture(decisions);
  const { tools, effective } = await inspect();
  expect(effective).toEqual({ executionMode: "default" });
  expect(tools).toEqual(expect.arrayContaining(["get_forge_status", "decisions_list", "decisions_invoke", "handoff_task"]));
  for (const name of ["script_sdk", "prompt_template_upsert", "get_pull_request", "call_mcp_tool", "decisions_register"]) {
    expect(tools).not.toContain(name);
  }
  const schema = catalogs.find(c => c.id === "forge")!.router.buildMcpTools().find(t => t.name === "get_forge_status")!.inputSchema;
  expect(await inspect({ tool: "get_forge_status" })).toMatchObject({
    available: true, inputSchema: schema, capability: { tools: ["get_forge_status"] },
    definitions: expect.stringContaining('"github" | "gitlab"'), outputDescription: expect.any(String),
  });
  expect(await inspect({ tool: "not_a_tool" })).toMatchObject({ available: false });
  denied.add("get_forge_status");
  expect((await inspect()).tools).not.toContain("get_forge_status");
  expect(await inspect({ tool: "get_forge_status" })).toMatchObject({ available: false });
  await expect(server.callFromScript(actor, "get_forge_status", {}, new AbortController().signal))
    .rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  expect(forge).not.toHaveBeenCalled();
});

it("uses the registered routers for discovery, decisions, rendering, routing and child status", async ({ onTestFinished }) => {
  const { decisions, fetch, close } = decisionFixture();
  onTestFinished(close);
  await decisions.register(actor, {
    name: "triage", instructions: "Ready?", question: { type: "predicate" }, inputSchema: { type: "object" },
  });
  const { server, inspect, forge, invoke, refresh, handoff, status, route } = fixture(decisions);
  const tools = ["get_forge_status", "decisions_list", "prompt_template_preview", "routing_rule_test", "handoff_task", "get_thread_status"];
  const sdk = await inspect({ tools: [...tools, "decisions_invoke"] });
  expect(sdk.available).toBe(true);
  for (const name of tools) expect(sdk.definitions).toContain(JSON.stringify(name));
  const capabilities = { tools, decisions: true, agentPrompt: true };
  const script = defineScript({ slug: "triage", capabilities }, `export default async function(ctx) {
    const state = await ctx.tools.get_forge_status({ branch: "main" });
    const { decisions } = await ctx.tools.decisions_list({});
    const decision = await ctx.decisions.invoke(decisions[0].decisionId, state);
    const batch = await ctx.decisions.invokeBatch(decisions[0].decisionId, [state, state]);
    const adhoc = await ctx.decisions.classify({
      definition: { question: { type: "predicate", instructions: "Ready?" } }, inputs: [state]
    });
    const rendered = await ctx.tools.call("prompt_template_preview", { name: "work", vars: { count: 0 } });
    const route = await ctx.tools.routing_rule_test({ context: { backend: "codex" } });
    const answer = await ctx.agent.prompt({ prompt: rendered.text, maxTokens: 64 });
    const handle = await ctx.tools.handoff_task({ task: answer });
    const child = await ctx.tools.get_thread_status({ backend: handle.backend, threadId: handle.threadId });
    return { decision, batch, adhoc, child, route, handle };
  }`);
  const prompt = vi.fn(async (_request: unknown) => "review");
  const result = await runScript(script, {}, {
    project: "fixture", prompt,
    tool: (name, args, signal) => server.callFromScript(actor, name, args, signal, { capabilities }),
    decision: (args, signal) => server.callFromScript(actor, "decisions_invoke", args, signal, { capabilities }),
  });
  expect(result).toMatchObject({
    status: "succeeded", decisionCallCount: 3, agentPromptCount: 1,
    result: {
      decision: { decisionId: "triage", version: 1 }, batch: { succeeded: 2 }, adhoc: { succeeded: 1 },
      handle: { threadId: "child", turnId: "first" }, child: { thread: { status: "idle" } },
      route: { effective: { backend: "codex" } },
    },
  });
  expect(forge).toHaveBeenCalledTimes(1);
  expect(refresh).not.toHaveBeenCalled();
  expect(invoke.mock.calls[0]?.[1]).toMatchObject({
    decisionId: "triage", input: { source: "cache", observations: [{ pr: { headSha: "abc" } }] },
  });
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(route).toHaveBeenCalledTimes(1);
  expect(prompt.mock.calls[0]?.[0]).toMatchObject({ prompt: "Work 0", maxTokens: 64 });
  expect(handoff).toHaveBeenCalledTimes(1);
  expect(status.mock.calls[0]?.[0]).toMatchObject({ args: { threadId: "child" } });
});
