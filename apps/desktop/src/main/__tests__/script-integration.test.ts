import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import type { PwrAgentOpenAIDecisionsHandler } from "../agent-tools/pwragent-openai-decisions-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { registerAutomationTargetMessageDeliveryHandler } from "../automations/automation-action-executor";
import { DesktopAutomationService } from "../automations/desktop-automation-service";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { AutomationStore } from "../storage/automation-store";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("authors, tests, binds and runs a cursor script twice without a frontier turn", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("script-automation-");
  const db = StateDb.open(dbPath);
  const context = { backend: "codex" as const, threadId: "author", turnId: "turn" };
  const invoke = vi.fn(async () => ({ label: "ready" }));
  const forge = vi.fn(async () => ({ head: "abc" }));
  const authorize = vi.fn((): string | null => null);
  const generate = vi.fn();
  const headless = vi.fn();
  const store = new AutomationStore(db);
  const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), [], compileScript);
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => catalogs,
    resolveCallContext: () => context,
    authorizeToolCall: authorize,
    discoverScriptTools: async (_, entries) => ({
      visible: new Set(entries.map(e => e.tool)), executionMode: "default",
    }),
  });
  const events = vi.fn();
  const deliver = vi.fn(async ({ text }: { text: string }) => ({ ok: true, message: text }));
  const unregister = registerAutomationTargetMessageDeliveryHandler(deliver);
  const host = {
    resolveThreadFileAccessRoots: async () => [tempDir],
    resolveAgentCallerExecutionMode: async () => "default",
    callScriptTool: server.callFromScript.bind(server),
    startAutomationHeadlessTurn: headless,
    generateStructuredObject: generate,
    getThreadAgentMetadata: async () => ({ name: "Author" }),
    publishLocalEvent: events,
  } as unknown as DesktopBackendRegistry;
  const scripts = new ScriptService(host, registry);
  const catalogs = resolveAgentToolCatalogs({
    scriptHandler: scripts.handle, forgeReadHandler: forge,
    scriptSdk: (_, names) => server.scriptCatalog(context, names),
    openAIDecisionsHandler: { invoke } as unknown as PwrAgentOpenAIDecisionsHandler,
  });
  const service = new DesktopAutomationService({ registry: host, store, scripts });
  const router = catalogs.find((c) => c.id === "automation_inspection")!.router;
  const call = async (tool: string, args: Record<string, unknown>) => {
    const response = await router.handleMcpToolCall({ ...context, tool, args });
    expect(response.isError, JSON.stringify(response.structuredContent)).toBeFalsy();
    return response.structuredContent;
  };
  const slug = "poll";
  const source = `export default async function(ctx) {
    const state = await ctx.tools.get_forge_status({ branch: ctx.input.branch });
    if (await ctx.kv.get("cursor") === state.head) return { status: "no_op" };
    const result = await ctx.decisions.invoke("triage", state);
    await ctx.kv.set("cursor", state.head);
    return result;
  }`;
  const input = { branch: "main" };
  const budgets: Parameters<typeof expectSqliteWriteBudget>[0][] = [];
  async function measure(scenario: string, note: string, fn: () => Promise<unknown>) {
    const { writes } = await measureSqliteWrites(fn);
    budgets.push({ scenario, note, writes });
  }
  try {
    await measure("script-register", "Publish one new script version", async () => {
      expect(await call("script_upsert", {
        slug, scope: "agent", source, capabilities: { tools: ["get_forge_status"], decisions: true, kv: true },
      })).toMatchObject({ version: 1 });
    });
    await measure("script-idle", "List, read and dry-run without any durable write", async () => {
      const sdk = await call("script_sdk", {}) as { tools: string[]; methods: Record<string, string> };
      expect(sdk.tools).toContain("get_forge_status");
      expect(sdk.tools).not.toContain("script_run");
      expect(Object.values(sdk.methods)).toContain("decisions_invoke");
      expect(Object.values(sdk.methods)).not.toContain("handoff_task");
      expect(await call("script_sdk", { tool: "decisions_invoke" })).toMatchObject({
        capability: { decisions: true },
      });
      expect(await call("script_sdk", { tool: "get_forge_status" })).toMatchObject({
        name: "get_forge_status", capability: { tools: ["get_forge_status"] },
        inputSchema: { type: "object", properties: { refresh: { default: false } } },
      });
      await call("script_list", {});
      await call("script_get", { slug });
      expect(await call("script_test", {
        slug, input, mockTools: { get_forge_status: { head: "abc" } }, mockDecisions: { triage: { label: "fixture" } },
      })).toMatchObject({ status: "succeeded", result: { label: "fixture" } });
      expect(forge).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    });
    const { automation } = await service.create({
      backend: "codex", threadId: context.threadId, name: "Poll", taskPrompt: "",
      executionMode: "script", scriptSlug: slug, scriptInput: input,
      schedule: { kind: "interval", every: 5, unit: "minutes" },
    });
    expect(store.getAutomation(automation.id)?.scriptScope).toBe("agent");
    const trigger = async () => {
      const { run } = await service.runNow({ automationId: automation.id });
      await vi.waitFor(() => expect(events).toHaveBeenCalledWith(expect.objectContaining({
        notification: expect.objectContaining({
          method: "automation/run/updated", params: expect.objectContaining({ runId: run.id }),
        }),
      })));
      return { run: store.getRun(run.id)! };
    };
    await measure("script-automation", "One manual script trigger including scheduler, history and cursor", async () => {
      expect((await trigger()).run).toMatchObject({ status: "completed", usage: { totalCostMicros: 0 } });
    });
    await measure("script-no-op", "One unchanged script trigger including scheduler and history", async () => {
      expect((await trigger()).run).toMatchObject({ status: "completed", usage: { totalCostMicros: 0 } });
    });
    expect(forge).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(store.countRunsSince({ automationId: automation.id, sinceMs: 0 })).toBe(2);
    await service.update({
      automationId: automation.id, outputActions: [{
        id: "post", kind: "messaging_target", target: { channel: "slack", conversationId: "triage" },
      }],
    });
    forge.mockResolvedValueOnce({ head: "def" });
    await measure("script-delivery", "One manual trigger with a delivery marker and metadata receipt", async () => {
      const posted = await trigger();
      expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("ready") }));
      const artifact = store.getRunArtifact(posted.run.id);
      expect(artifact?.actionResults).toContainEqual(expect.objectContaining({ actionId: "post", status: "completed" }));
      expect(JSON.stringify(artifact)).not.toContain("ready");
    });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ tool: "decisions_invoke", threadId: context.threadId }));
    expect(headless).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect((await call("script_runs", { slug }))?.result).toMatchObject([
      { status: "succeeded", agentPromptCount: 0 },
      { status: "no_op", decisionCallCount: 0, agentPromptCount: 0 },
      { status: "succeeded", decisionCallCount: 1, toolCallCount: 1, agentPromptCount: 0 },
    ]);
    authorize.mockReturnValueOnce("denied");
    expect(await call("script_run", { slug, input })).toMatchObject({ status: "failed", toolCallCount: 1 });
    expect(forge).toHaveBeenCalledTimes(3);
    expect(await call("script_test", { source, input, capabilities: { tools: ["get_forge_status"] } }))
      .toMatchObject({ status: "failed", error: expect.stringContaining("fixture") });
    expect(forge).toHaveBeenCalledTimes(3);
    await call("script_upsert", { slug, scope: "agent", source: "export default function(){ return 2 }" });
    await service.update({ automationId: automation.id, executionMode: "script", name: "Renamed" });
    expect(store.getAutomation(automation.id)?.scriptRevision).toBe(automation.scriptRevision);
    expect((await trigger()).run.status).toBe("failed");
    await measure("script-delete", "Retire one active version", () => call("script_delete", { slug, scope: "agent" }));
    for (const budget of budgets) expectSqliteWriteBudget(budget);
  } finally {
    unregister();
    service.dispose();
    await server.close();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("quarantines a missing catalog operation across automation timeout overrides and direct runs", async () => {
  const { dbPath, tempDir } = createTempStateDb("script-quarantine-");
  vi.stubEnv("PWRAGENT_HOME", tempDir);
  const db = StateDb.open(dbPath);
  const actor = { backend: "codex" as const, threadId: "author", turnId: "turn", transport: "mcp" as const };
  const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), [], compileScript);
  const forge = vi.fn();
  const authorize = vi.fn(() => null);
  const catalogs = resolveAgentToolCatalogs({ forgeReadHandler: forge });
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => catalogs, resolveCallContext: () => actor, authorizeToolCall: authorize,
  });
  const callScriptTool = vi.fn(server.callFromScript.bind(server));
  const host = {
    resolveThreadFileAccessRoots: async () => [tempDir],
    resolveAgentCallerExecutionMode: async () => "default",
    getThreadAgentMetadata: async () => ({}),
    callScriptTool,
  } as unknown as DesktopBackendRegistry;
  try {
    const scripts = new ScriptService(host, registry);
    const slug = "unknown-message";
    await scripts.handle("script_upsert", {
      slug, capabilities: { tools: ["invented_message", "get_forge_status"] },
      source: `export default async function(ctx) {
        try { await ctx.tools.invented_message({}); } catch {}
        return ctx.tools.get_forge_status({});
      }`,
    }, actor);
    const binding = await scripts.bind(actor, { executionMode: "script", scriptSlug: slug });
    const record = new AutomationStore(db).createAutomation({
      ...binding, backend: actor.backend, threadId: actor.threadId, name: "Check", taskPrompt: "",
      schedule: { kind: "interval", every: 5, unit: "minutes" },
    });
    expect(await scripts.automate({ ...record, runTimeoutMs: 5000 }, new AbortController().signal))
      .toMatchObject({ status: "failed", error: expect.stringContaining("UNKNOWN_OPERATION") });
    expect(await new ScriptService(host, registry).handle("script_run", { slug }, actor))
      .toMatchObject({ status: "failed", error: expect.stringContaining("quarantined") });
    expect(callScriptTool).toHaveBeenCalledOnce();
    expect(authorize).not.toHaveBeenCalled();
    expect(forge).not.toHaveBeenCalled();
  } finally {
    await server.close();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});
