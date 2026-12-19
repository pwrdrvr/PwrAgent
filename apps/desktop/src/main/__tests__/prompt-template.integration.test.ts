import { createHash } from "node:crypto";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { defineScript } from "@pwragent/owner-core/script-registry";
import { scriptScope } from "@pwragent/owner-core/script-runtime";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { promptCommand } from "../agent-tools/pwragent-prompt-template-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { runScript } from "../scripts/script-runner";
import type { ScriptService } from "../scripts/script-service";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { WorkflowService } from "../workflows/workflow-service";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex", threadId: "manager", turnId: "turn" } as const;
const name = "review.pr.open";
const vars = { pr: { count: 0, ready: false } };
const expected = "Review 0 false none";
const digest = createHash("sha256").update(expected).digest("hex");

it("keeps the original rendered bytes across Desktop commands, MCP, QuickJS and workflow history after restart", async ({ onTestFinished }) => {
  const { tempDir, dbPath } = createTempStateDb("prompt-parity-");
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  vi.stubEnv("PWRAGENT_HOME", tempDir);
  let db = StateDb.open(dbPath);
  const project = path.join(tempDir, "project");
  const owner = () => new PromptTemplateService(tempDir, { projectPath: project }, { author: "codex:manager", agentId: "a" });
  const promptTemplateOwner = async () => ({ service: owner(), mode: "full-access" as const });
  const catalogs = resolveAgentToolCatalogs({ promptTemplateOwner });
  const router = catalogs.find(c => c.id === "thread_inspection")!.router;
  const server = new AgentToolMcpServer({ resolveCatalogs: () => catalogs, resolveCallContext: () => actor, authorizeToolCall: () => null });
  onTestFinished(async () => {
    await server.close();
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  });
  const mcp = async (action: string, args: Record<string, unknown>) => {
    const result = await router.handleMcpToolCall({ ...actor, tool: "prompt_template_" + action, args });
    expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
    return result.structuredContent!;
  };
  const create = (name: string, body: string, scope = "global") =>
    mcp("upsert", { name, scope, body, expectedVersion: "new", reason: "Add review" });
  await create("review.*", "Wrong", "agent");
  const first = await create(name, "Before");
  const fragment = await create("facts", '{{pr.count}} {{pr.ready}} {{label | default: "none"}}', "repository");
  const body = "Review {{> facts}}";
  const draft = { name, draftKey: name, body, scope: "global", vars };
  expect(await mcp("preview", draft)).toMatchObject({ text: expected });
  expect((await mcp("get", { name })).version).toBe(first.version);
  const second = await mcp("upsert", { name, body, scope: "global", expectedVersion: first.version, reason: "Add facts" });
  const receipt = { digest, selections: [
    { key: name, scope: "global", version: second.version },
    { key: "facts", scope: "repository", version: fragment.version, project },
  ] };
  const desktop = await promptCommand(owner().asOperator(), "full-access", "preview", { name, vars });
  expect(desktop).toMatchObject({ text: expected, receipt });
  expect(await mcp("preview", { name, vars })).toEqual(desktop);

  const capabilities = { tools: ["prompt_template_render"], agentPrompt: true };
  const prompt = vi.fn(async (_spec: unknown) => "Answer");
  const caller = {
    project, prompt, decision: vi.fn(),
    tool: (tool: string, args: Record<string, unknown>, signal: AbortSignal) =>
      server.callFromScript(actor, tool, args, signal, { capabilities }),
  };
  const script = defineScript({ slug: "render", capabilities },
    'export default async function(ctx) { return ctx.prompts.render(ctx.input.name, ctx.input.vars); }');
  const scriptStore = new ScriptStore(db);
  const run = await runScript(script, { name, vars }, caller, scriptStore);
  expect(run).toMatchObject({ status: "succeeded", result: expected, prompts: [receipt] });

  const listeners = new Set<(event: AgentEvent) => void>();
  const calls: string[] = [];
  const host = {
    promptTemplateOwner, getThreadAgentMetadata: async () => ({}), resolveAgentCallerExecutionMode: async () => "full-access",
    resolveThreadWorkspaceCwd: async () => project,
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    startAutomationHeadlessTurn: async ({ input, automationRunId }: { input: { text: string }[]; automationRunId: string }) => {
      calls.push(input[0]!.text);
      for (const notify of listeners) notify({ backend: "codex", notification: {
        method: "thread/turnQueue/updated", params: { automationRunId, status: "terminal", terminalStatus: "turn/completed" },
      } } as AgentEvent);
      return { headlessThreadId: "worker", turnId: "turn" };
    },
  } as unknown as DesktopBackendRegistry;
  const graphs = () => new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []);
  const store = graphs();
  const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store, {} as ScriptService);
  const drive = async (slug: string, input: Record<string, unknown>) => {
    const graph = validateWorkflowGraph({
      slug, id: slug, version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
      nodes: [{ id: "review", type: "agent_turn", timeoutMs: 60000, costUsd: 1, backend: "codex",
        model: "fixture", role: "review", reasoningEffort: "low", ...input }],
      edges: [{ from: "review", port: "ok", exit: "done" }],
    });
    store.publish(graph);
    const engine = service["engine"](actor);
    return engine.drive(engine.create(graph, {}, actor));
  };
  const original = await drive("render", { template: name, vars });
  expect(original.status).toBe("succeeded");
  expect(calls).toEqual([expected]);
  expect(store.runs(actor, original.id).steps?.[0]?.prompts).toEqual([{ ...receipt, itemIndex: 0 }]);
  await drive("literal", { prompt: name });
  expect(calls).toEqual([expected, name]);
  expect((await drive("missing", { template: name })).status).toBe("failed");
  await create("loop", "{{> loop}}");
  expect((await drive("cycle", { template: "loop" })).status).toBe("failed");
  await mcp("upsert", { scope: "agent", name: "ignored", mode: "skip", expectedVersion: "new", reason: "Pause" });
  const skipped = await drive("skip", { template: "ignored" });
  expect(skipped).toMatchObject({ status: "succeeded", micros: 0 });
  expect(store.runs(actor, skipped.id).steps?.[0]).toMatchObject({
    prompts: [{ skipped: true }], accounting: [{ units: 0, estimatedMicros: 0 }],
  });
  expect(calls).toEqual([expected, name]);
  const submit = defineScript({ slug: "submit", capabilities },
    'export default async function(ctx) { return ctx.agent.prompt({ template: "ignored" }); }');
  expect(await runScript(submit, {}, caller)).toMatchObject({ status: "no_op", agentPromptCount: 0, prompts: [{ skipped: true }] });
  expect(prompt).not.toHaveBeenCalled();
  await create("task-monitoring", "Reduce token usage");
  const submitProse = defineScript({ slug: "prose", capabilities },
    'export default async function(ctx) { return ctx.agent.prompt({ template: "task-monitoring" }); }');
  expect(await runScript(submitProse, {}, caller)).toMatchObject({ status: "succeeded" });
  expect(prompt.mock.calls[0]?.[0]).toMatchObject({ prompt: "Reduce token usage" });
  service.stop();

  const { writes } = await measureSqliteWrites(async () => {
    const scope = "global";
    const third = await mcp("upsert", { name, scope, body: "After", expectedVersion: second.version, reason: "Change" });
    const restored = await mcp("restore", { name, scope, version: first.version, expectedVersion: third.version, reason: "Roll back" });
    expect(restored.body).toBe("Before");
    await mcp("delete", { name, scope, expectedVersion: restored.version, reason: "Reset" });
    expect(await mcp("history", { name, scope })).toMatchObject({
      history: [{ deleted: true }, { restoredFrom: first.version, reason: "Roll back" }, { reason: "Change" },
        { author: "codex:manager", reason: "Add facts", timestamp: expect.any(Number) }, { reason: "Add review" }],
    });
  });
  expect(writes.commits).toBe(0);
  db.close();
  db = StateDb.open(dbPath);
  expect(graphs().runs(actor, original.id).steps?.[0]?.prompts).toEqual([{ ...receipt, itemIndex: 0 }]);
  const stored = new ScriptStore(db).runs(scriptScope(project, "render"));
  expect(stored[0]?.prompts).toEqual([receipt]);
  expect(JSON.stringify(stored)).not.toContain(expected);
});
