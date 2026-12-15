import path from "node:path";
import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import type { WorkflowRun, WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import { parseOpenAIDecisionAdHocDefinition } from "@pwragent/shared/openai-decisions";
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
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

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
    expect(parseOpenAIDecisionAdHocDefinition(args.definition).ok).toBe(true);
    expect(args.inputs).toHaveLength(8);
    return { state: "completed", usage: { estimatedCostUsd: 0.00032, inputTokens: 900 },
      results: args.inputs.map((_: unknown, index: number) => ({ index, ok: true,
        answers: [{ choice: ["script_candidate", "routing_rule_candidate", "workflow_patch_candidate"][index] ?? "ignore" }],
      })) };
  });
  const host = {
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
    expect(await run()).toMatchObject({ exit: "no_waste", micros: 0 });
    expect(callScriptTool).not.toHaveBeenCalled();
    for (let i = 0; i < 20; i++) {
      store.savings().record("fixture-" + i, { at: Date.now(), kind: "workflow", runId: "run-" + i,
        slug: "ci-" + (i % 10), units: 1, measuredMicros: 2_000_000, estimatedMicros: 0 });
    }
    const before = scripts.list();
    const { writes } = await measureSqliteWrites(async () => {
      expect(await run()).toMatchObject({ exit: "review_ready", micros: 8000 });
    });
    expect(cards).toHaveLength(3);
    expect(callScriptTool.mock.calls.map(([, name]) => name)).toEqual(["decisions_invoke", "add_todo", "add_todo", "add_todo"]);
    const args = JSON.parse(cards[0]!.detail.split("script_test ")[1]!);
    expect(await scriptService.handle("script_test", args, { ...actor, transport: "mcp" })).toMatchObject({ status: "succeeded" });
    expect(cards[1]!.detail).toContain("routing_rule_test");
    expect(cards[2]!.action.prompt).toContain("workflow_validate");
    expect(scripts.list()).toEqual(before);
    const routing = new TurnRoutingStore(db);
    expect(routing.list()).toEqual([]);
    const route = await measureSqliteWrites(async () => routing.recordDownshift("fixture", actor));
    const idle = await measureSqliteWrites(async () => {
      const summary = await call("automation_savings_summary", {});
      expect(summary.structuredContent).toMatchObject({ measuredTokens: 900, measuredUsd: 40.00032, topScripts: [] });
      expect((await call("automation_savings_summary", { days: 365 })).isError).toBe(true);
    });
    const plan = db.raw.prepare("EXPLAIN QUERY PLAN " + savingsWindowSql).all(0, Date.now(), 20001);
    expect(JSON.stringify(plan)).toContain("automation_savings_window");
    expect(JSON.stringify(plan)).toContain("idx_thread_usage_lines_turn");
    expectSqliteWriteBudget({ scenario: "savings-idle", note: "Repeated profile summary reads", writes: idle.writes });
    expectSqliteWriteBudget({ scenario: "savings-routing", note: "One accepted downshift, no streaming writes", writes: route.writes });
    expectSqliteWriteBudget({ scenario: "savings-dreaming", note: "One eight-item batch, two scripts and three proposed cards at checkpoint boundaries", writes });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});
