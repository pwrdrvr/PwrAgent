import path from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { WorkflowRun, WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex", threadId: "manager", turnId: "owner", transport: "mcp" } as const;
const role = { slug: "lead", name: "Lead", description: "Design", mode: "singleton", scope: "profile",
  defaultBackend: "codex", defaultModel: "test", defaultReasoningEffort: "low", instructionsTemplateId: "guide",
  toolAllowlist: ["tool_search"] } as const;

it("dispatches through MCP and workflow targets, prices only selected turns and never stores output", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("assigned-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const service = new PromptTemplateService(tempDir, { thread: { id: actor.threadId } });
    await service.upsert({ name: "guide", body: "Plan {{count}} for {{thread.id}}" });
    await service.upsert({ name: "work", body: "Implement {{count}}" });
    const listeners = new Set<(event: AgentEvent) => void>();
    let turn = 0;
    let mode = "full-access";
    const startTurn = vi.fn(async ({ backend, threadId }: typeof actor) => {
      const turnId = String(++turn);
      for (const listener of listeners) listener({ backend, notification: {
        method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed" } },
      } } as AgentEvent);
      return { backend, threadId, turnId };
    });
    const host = {
      getCachedThreadSummary: () => ({ projectKey: "demo", title: "Project" }),
      resolveAgentCallerExecutionMode: async () => mode,
      getThreadAgentMetadata: async () => ({}),
      promptTemplateOwner: async () => ({ service }), turnRouting: {},
      resolveThreadWorkspaceCwd: async () => tempDir,
      getActiveTurnForThread: () => undefined, getThreadInfo: () => undefined,
      isThreadActiveForService: async () => true,
      startThread: vi.fn(async () => ({ backend: "codex", threadId: "persistent" })),
      startTurn, onEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as DesktopBackendRegistry;
    host.assignedAgents = new DesktopAssignedAgents(host, store);
    const finished = Promise.withResolvers<WorkflowRun>();
    class ObservedStore extends WorkflowGraphStore {
      override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
        super.save(run, ...steps);
        if (run.status !== "running") finished.resolve(run);
      }
    }
    const graphs = new ObservedStore(db, path.join(tempDir, "graphs"), []);
    const workflow = new WorkflowService(host, async () => ({ state: "satisfied" }), () => false, String, graphs, {} as import("../scripts/script-service").ScriptService);
    const router = resolveAgentToolCatalogs({ workflowHandler: workflow.handle, assignedAgentHandler: host.assignedAgents.handle })
      .find((catalog) => catalog.id === "automation_inspection")!.router;
    const call = (tool: string, args: Record<string, unknown>) => router.handleMcpToolCall({ ...actor, tool, args });
    const measure = async (scenario: string, note: string, work: () => Promise<void>) => {
      const { writes } = await measureSqliteWrites(work);
      expectSqliteWriteBudget({ scenario, note, writes });
    };
    await measure("assigned-upsert", "Register one profile singleton", async () => {
      expect((await call("assigned_agent_upsert", role)).structuredContent).toMatchObject({ slug: "lead" });
    });
    const request = { slug: "lead", task: "PRIVATE BODY", vars: { count: 3 } };
    mode = "default";
    expect((await call("assigned_agent_dispatch", request)).isError).toBe(true);
    mode = "full-access";
    expect((await call("assigned_agent_dispatch", { ...request, sandbox: "danger-full-access" })).isError).toBe(true);
    await measure("assigned-first", "Admit, restrict, bind and complete the first role turn", async () => {
      const first = await call("assigned_agent_dispatch", request);
      expect(first.structuredContent).toMatchObject({ threadId: "persistent", turnId: "1" });
    });
    expect(startTurn.mock.calls[0]![0]).toMatchObject({
      input: [{ text: "Plan 3 for manager\n\nPRIVATE BODY" }], routing: { callerKind: "assigned_agent", role: "lead" },
    });
    await measure("assigned-reuse", "Queue and complete a second turn on the same thread", async () => {
      expect((await call("assigned_agent_dispatch", request)).isError).toBeFalsy();
    });
    graphs.publish({
      id: "test", slug: "test", version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
      nodes: [{ type: "agent_turn", id: "step", template: "work", target: { agent: "lead" },
        timeoutMs: 60000, vars: { count: 4 }, costUsd: 1 }],
      edges: [{ from: "step", port: "ok", exit: "done" }],
    });
    expect((await call("workflow_trigger", { slug: "test", input: {} })).isError).toBeFalsy();
    expect(await finished.promise).toMatchObject({ status: "succeeded" });
    expect(startTurn.mock.calls[2]![0]).toMatchObject({
      input: [{ text: "Plan 4 for manager\n\nImplement 4" }], routing: { callerKind: "workflow", role: "lead" },
    });
    expect(host.startThread).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM task_edges").all())).not.toContain("PRIVATE BODY");
    db.raw.prepare("INSERT INTO threads(thread_id, payload) VALUES (?, ?)").run("codex:child", JSON.stringify({
      backend: "codex", threadId: "child", handoffOrigin: { sourceBackend: "codex", sourceThreadId: "persistent",
        sourceTurnId: "2", taskTitle: "Review", createdAt: 1 },
    }));
    for (const id of [1, 2, 3, 99]) {
      db.raw.prepare(`INSERT INTO thread_usage_lines(usage_line_id, backend, thread_id, turn_id, source, scope, status,
        created_at, input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens, reasoning_output_tokens,
        total_tokens, price_status, currency, uncached_input_cost_micros, cached_input_cost_micros, output_cost_micros,
        total_cost_micros, updated_at) VALUES (?, 'codex', 'persistent', ?, 'test', 'turn', 'final', 1, 0,0,0,0,0,0,
        'priced','USD',0,0,0,?,1)`).run(String(id), String(id), id * 100000);
    }
    await measure("assigned-idle", "Read registry and nested lineage with no commits", async () => {
      expect(store.list()).toHaveLength(1);
      const result = await call("task_lineage_get", {});
      expect(result.structuredContent).toMatchObject({ tasks: 5, agents: 3, totalCostMicros: 600000 });
    });
    await measure("assigned-delete", "Forget role, retaining lineage and thread restrictions", async () => {
      expect((await call("assigned_agent_delete", { slug: "lead", scope: "profile" })).structuredContent).toEqual({ deleted: true });
    });
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});
