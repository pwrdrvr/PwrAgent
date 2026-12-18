import path from "node:path";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import type { WorkflowRun, WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import { parseOpenAIDecisionAdHocDefinition } from "@pwragent/shared/openai-decisions";
import { parseTurnRouteContext, parseTurnRoutingRule } from "@pwragent/shared/turn-routing";
import { TurnRoutingService } from "../turn-routing";
import { savingsWindowSql } from "@pwragent/sqlite-storage/automation-savings-store";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { TurnRoutingStore } from "@pwragent/sqlite-storage/turn-routing-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { builtinScripts } from "../scripts/builtin-scripts";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { builtinWorkflows } from "../workflows/builtin-workflows";
import { ThreadTodoStore } from "@pwragent/sqlite-storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { dreamingCards } from "../workflows/dreaming-workflow";
import { verifiedDraft, testDraft } from "../workflows/dreaming-controls";
import { buildPwrAgentThreadTodoToolRouter, type PwrAgentThreadTodoHandler } from "../agent-tools/pwragent-thread-todo-agent-tools";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { savingsWorker } from "./helpers/savings-worker";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("short circuits quiet profiles, then classifies only eight recurring clusters and drafts without publishing", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("savings-");
  const db = StateDb.open(dbPath);
  const actor = { backend: "codex" as const, threadId: "operator", turnId: "one" };
  let terminal = Promise.withResolvers<WorkflowRun>();
  class Observed extends WorkflowGraphStore {
    override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
      super.save(run, ...steps);
      if (run.status === "failed" || run.status === "succeeded") terminal.resolve(run);
    }
  }
  const store = new Observed(db, path.join(tempDir, "graphs"), builtinWorkflows);
  const cards: { detail: string; action: { prompt: string } }[] = [];
  const callScriptTool = vi.fn(async (_caller, name, args) => {
    if (name === "add_todo") {
      cards.push(args);
      return { id: "proposal" };
    }
    if (name !== "decisions_invoke") throw new Error("Unexpected mutation");
    if (args.name === "dreaming_classify") return { state: "completed" };
    expect(parseOpenAIDecisionAdHocDefinition(args.definition).ok).toBe(true);
    expect(args.inputs).toHaveLength(8);
    return { state: "completed", succeeded: args.inputs.length, usage: { estimatedCostUsd: 0.00032, inputTokens: 900 },
      results: args.inputs.map((_: unknown, index: number) => ({ index, ok: true,
        answers: [{ choice: ["script_candidate", "routing_rule_candidate", "workflow_patch_candidate"][index] ?? "ignore" }],
      })) };
  });
  const catalog = async () => ({ models: [{ id: "offered", supportsReasoning: true, reasoningEfforts: ["low", "high"] }] });
  const host = {
    readBackendModelOptions: catalog,
    resolveThreadFileAccessRoots: async () => [tempDir], resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({}), callScriptTool,
  } as unknown as DesktopBackendRegistry;
  const scripts = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), builtinScripts, compileScript);
  const scriptService = new ScriptService(host, scripts);
  const service = new WorkflowService(host, async () => { throw new Error(); }, () => false, String, store, scriptService);
  const router = resolveAgentToolCatalogs({ workflowHandler: service.handle }).find((c) => c.id === "automation_inspection")!.router;
  const call = (tool: string, args: Record<string, unknown>) => router.handleMcpToolCall({ ...actor, tool, args });
  const run = async () => {
    terminal = Promise.withResolvers<WorkflowRun>();
    expect((await call("workflow_trigger", { slug: "dreaming" })).isError).toBeFalsy();
    return terminal.promise;
  };
  try {
    await savingsWorker(tempDir);
    const quiet = await measureSqliteWrites(async () => {
      expect(await run()).toMatchObject({ exit: "no_waste", micros: 0 });
    });
    expectSqliteWriteBudget({ scenario: "savings-quiet", note: "Dreaming scan and clean exit without a decision", writes: quiet.writes });
    expect(callScriptTool).not.toHaveBeenCalled();
    // A scan cannot substitute for work that never needed to be done.
    expect.soft((await call("automation_savings_summary", {})).structuredContent).toMatchObject({
      substitutions: 0, savedUsd: { p50: 0 }, topWorkflows: [],
    });
    for (let i = 0; i < 20; i++) {
      store.savings().record("fixture-" + i, { at: Date.now(), kind: "workflow", runId: "run-" + i,
        slug: "ci-" + (i % 10), units: 1, measuredMicros: 2_000_000, estimatedMicros: 0 });
    }
    for (const slug of ["ci-1", "ci-2"]) {
      store.publish({ id: slug, slug, version: 1, inputs: { issue: "string" },
        limits: { maxStepsPerRun: 2, maxIterations: 1 },
        nodes: [{ id: "check", type: "agent_turn", model: "offered", backend: "codex", reasoningEffort: "high",
          template: "workflow/builder", role: "builder", costUsd: 1, timeoutMs: 30000 }],
        edges: [{ from: "check", port: "ok", exit: "done" }] });
    }
    const before = scripts.list();
    const { writes } = await measureSqliteWrites(async () => {
      expect(await run()).toMatchObject({ exit: "review_ready", micros: 8000 });
    });
    expect(cards).toHaveLength(3);
    expect(cards[0]!.action).toMatchObject({ type: "send_message", target: { backend: "codex", threadId: "operator" } });
    // Only the 20 fixture runs qualify. Neither the proposals nor ignored
    // decisions have displaced any downstream work.
    expect.soft((await call("automation_savings_summary", {})).structuredContent).toMatchObject({
      substitutions: 20, dreamingCostUsd: 0.00032,
    });
    expect.soft((await call("workflow_trigger", { slug: "dreaming" })).isError).toBe(true);
    expect(callScriptTool.mock.calls.map(([, name]) => name)).toEqual(["decisions_invoke", "add_todo", "add_todo", "add_todo"]);
    const args = JSON.parse(cards[0]!.action.prompt.split("script_test ")[1]!.split("\n")[0]!);
    expect(await scriptService.handle("script_test", args, { ...actor, transport: "mcp" })).toMatchObject({ status: "succeeded" });
    expect(cards[1]!.action.prompt).toContain("routing_rule_test");
    expect(cards[2]!.action.prompt).toContain("workflow_validate");
    expect(scripts.list()).toEqual(before);
    const routing = new TurnRoutingStore(db);
    const preview = JSON.parse(cards[1]!.action.prompt.split("routing_rule_test ")[1]!.split("\n")[0]!);
    const previewService = new TurnRoutingService(routing, undefined, catalog, () => true);
    expect.soft(await previewService.preview(parseTurnRouteContext(preview.context), {
      ...parseTurnRoutingRule(preview.rule), version: 0,
    })).toMatchObject({ diagnostics: [], effective: { model: "offered", reasoningEffort: "low" } });
    Object.assign(host, { turnRouting: previewService });
    const todo = (id: string) => ({ ...actor, ...cards[Number(id)], status: "open", id } as unknown as ThreadTodo);
    const controls = await measureSqliteWrites(async () => {
      for (const todoId of ["0", "1", "2"]) {
        const control = await service.dreaming({ action: "test", actor, todoId }, todo);
        expect(control.test).toMatchObject({ passed: true });
      }
      await expect(service.dreaming({ action: "test", actor, todoId: "0" },
        id => ({ ...todo(id), detail: todo(id).detail + " tampered" }))).rejects.toThrow();
      await expect(service.dreaming({ action: "test", actor, todoId: "0" },
        id => ({ ...todo(id), threadId: "foreign" }))).rejects.toThrow();
      expect(await service.dreaming({ action: "preview" }, todo)).toMatchObject({
        last: { status: "succeeded", exit: "review_ready" }, preview: { estimatedUsd: 0.008 },
      });
    });
    expect(controls.writes.commits).toBe(0);
    expect(callScriptTool).toHaveBeenCalledTimes(4);
    expect(routing.list()).toEqual([]);
    const route = await measureSqliteWrites(async () => routing.recordDownshift("fixture", actor));
    const idle = await measureSqliteWrites(async () => {
      const summary = await call("automation_savings_summary", {});
      expect(summary.structuredContent).toMatchObject({ measuredTokens: 900, measuredUsd: 40.00032, topScripts: [] });
      expect((await call("automation_savings_summary", { days: 365 })).isError).toBe(true);
    });
    const late = { ...actor, turnId: "late" };
    const saved = store.savings();
    saved.record("workflow:late", {
      kind: "workflow", slug: "late", runId: "late", units: 1, measuredMicros: 0, estimatedMicros: 500000, at: Date.now(),
    }, late);
    const insert = db.raw.prepare(`INSERT INTO thread_usage_lines
      (usage_line_id, backend, thread_id, turn_id, provider, source, scope, status, created_at,
       completed_at, updated_at, input_tokens, cached_input_tokens, uncached_input_tokens,
       output_tokens, reasoning_output_tokens, total_tokens, price_status, currency,
       uncached_input_cost_micros, cached_input_cost_micros, output_cost_micros, total_cost_micros)
      VALUES (?, 'codex', 'operator', ?, 'openai', 'live', 'turn', 'finalized', ?, ?, ?,
        10, 2, 8, 3, 1, 13, 'priced', 'USD', 8, 2, 3, 100000)`);
    const now = Date.now();
    for (const turn of [late, actor]) insert.run(turn.turnId, turn.turnId, now, now, now);
    routing.recordDownshift("fixture", actor);
    const updated = await call("automation_savings_summary", {});
    expect(updated.structuredContent).toMatchObject({
      routingSavedUsd: 0.4, measuredUsd: 40.20032, estimatedUsd: 0, measuredTokens: 926,
    });
    // Unpriced routes are not free turns. They must still consume a slot in the read budget.
    db.raw.prepare("UPDATE automation_savings SET at = ?").run(now - 1);
    for (const n of [16, 32, 64]) {
      for (let i = 0; i < n; i++) routing.recordDownshift("pending", { ...actor, turnId: "pending-" + i });
      const sample = saved.read(0, Date.now(), 8);
      expect(sample).toHaveLength(8);
      expect(sample.every((row) => row.units === 0)).toBe(true);
    }
    const plan = db.raw.prepare("EXPLAIN QUERY PLAN " + savingsWindowSql).all(0, Date.now(), 20001);
    expect(JSON.stringify(plan)).toContain("SEARCH s USING PRIMARY KEY");
    expect(JSON.stringify(plan)).toContain("idx_thread_usage_lines_turn");
    expectSqliteWriteBudget({ scenario: "savings-idle", note: "Repeated profile summary reads", writes: idle.writes });
    expectSqliteWriteBudget({ scenario: "savings-routing", note: "One accepted downshift, no streaming writes", writes: route.writes });
    expectSqliteWriteBudget({ scenario: "savings-dreaming", note: "One eight-item batch, two scripts and three proposed cards at checkpoint boundaries", writes });
    const registered = { name: "dreaming_classify", version: 3, input: { text: "example" } };
    store.publish({ id: "custom", slug: "custom", version: 1, inputs: {}, limits: { maxStepsPerRun: 2, maxIterations: 1 },
      nodes: [{ id: "classify", type: "decision", args: registered, path: "state", ports: ["completed"], timeoutMs: 10000 }],
      edges: [{ from: "classify", port: "completed", exit: "done" }] });
    terminal = Promise.withResolvers<WorkflowRun>();
    expect((await call("workflow_trigger", { slug: "custom" })).isError).toBeFalsy();
    expect(await terminal.promise).toMatchObject({ exit: "done" });
    expect(callScriptTool.mock.calls.at(-1)?.[2]).toEqual(registered);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

it("delivers a long procedure draft through the actual To-do parser without truncating the test", async () => {
  const actor = { backend: "codex" as const, threadId: "operator" };
  const env = { workflow: () => { throw new Error(); }, catalog: async () => undefined };
  const { cards: [card] } = await dreamingCards({ proposals: [{
    source: "procedure", slug: "pnpm-test_then_git-diff", choice: "script_candidate", runs: 16, tokens: 49191, micros: 0,
  }] }, actor, env);
  const db = openInMemoryStateDb();
  const todos = new ThreadTodoService({ store: new ThreadTodoStore(db) });
  let saved: ThreadTodo | undefined;
  const router = buildPwrAgentThreadTodoToolRouter({
    add: async (context, input) => {
      const result = todos.add({ ...context, input });
      saved = result.todo;
      return result;
    },
  } as PwrAgentThreadTodoHandler);
  try {
    expect(card!.action.prompt.length).toBeGreaterThan(1000);
    const response = await router.handleMcpToolCall({ ...actor, tool: "add_todo", args: card! });
    expect(response.isError).toBeFalsy();
    const { draft } = await verifiedDraft(saved, actor, env);
    expect((await testDraft(draft)).passed).toBe(true);
  } finally {
    db.close();
  }
});
