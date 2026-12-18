import path from "node:path";
import { expect, it, vi } from "vitest";
import { StaleWorkflowCheckpoint, type WorkflowRun, type WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { ScriptFileStore } from "../scripts/script-file-store";
import { compileScript } from "../scripts/script-worker";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { ScriptService } from "../scripts/script-service";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { observeWorkflowCondition } from "../workflows/workflow-evidence";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "author", turnId: "turn" };
const input = { prUrl: "https://github.com/test/project/pull/7" };
const graph: WorkflowGraph = {
  id: "review", slug: "review", version: 1, inputs: { prUrl: "string" },
  nodes: [{ id: "worker", type: "agent_turn", role: "review", template: "workflow/rebase",
    vars: { pr: "$input.prUrl" }, backend: "codex", model: "m", reasoningEffort: "low", costUsd: 0.5, timeoutMs: 60000 }],
  limits: { maxStepsPerRun: 4, maxIterations: 2 },
  edges: [{ from: "worker", port: "ok", exit: "done" }],
};

it("runs a pinned nested script under the parent ceiling and records the parent run", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("nested-script-");
  const db = StateDb.open(dbPath);
  try {
    const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), [], compileScript);
    const tool = vi.fn(async () => ({ number: 7 }));
    const inference = vi.fn(async () => ({ status: "ok", object: { text: "ready" } }));
    const scripts = new ScriptService({
      resolveThreadFileAccessRoots: async () => [tempDir], getThreadAgentMetadata: async () => ({}),
      resolveAgentCallerExecutionMode: async () => "full-access", callScriptTool: tool, generateStructuredObject: inference,
    } as unknown as DesktopBackendRegistry, registry);
    registry.upsert({ slug: "inner", capabilities: { tools: ["get_forge_status"] },
      source: "export default async function(ctx) { return ctx.tools.get_forge_status({}); }" });
    const { revision } = registry.get("inner");
    const parent = (slug: string, tools: string[]) => registry.upsert({
      slug, capabilities: { tools, scripts: true },
      source: `export default async function(ctx) {
        return ctx.scripts.run({slug:"inner",revision:"${revision}",input:ctx.input});
      }`,
    });
    parent("denied", []);
    parent("allowed", ["get_forge_status"]);
    const run = (slug: string) => scripts.handle("script_run", { slug, input }, { ...actor, transport: "mcp" });
    expect(await run("denied")).toMatchObject({ status: "failed" });
    expect(tool).not.toHaveBeenCalled();
    const { result, writes } = await measureSqliteWrites(async () => await run("allowed") as { runId: string });
    expect(result).toMatchObject({ status: "succeeded", result: { number: 7 } });
    expect(tool).toHaveBeenCalledOnce();
    const history = await scripts.handle("script_runs", { slug: "inner" }, { ...actor, transport: "mcp" });
    expect(history).toContainEqual(expect.objectContaining({ parentRunId: result.runId, revision }));
    expect(inference).not.toHaveBeenCalled();
    registry.upsert({ slug: "prompt", capabilities: { agentPrompt: true },
      source: "export default async function(ctx) { return ctx.agent.prompt({prompt:ctx.input.prUrl,maxTokens:16}); }" });
    const prompt = registry.get("prompt");
    await expect(scripts.workflow(actor, "prompt", input, new AbortController().signal, { revision: prompt.revision }))
      .rejects.toThrow("deterministic");
    expect(inference).not.toHaveBeenCalled();
    const report = vi.fn();
    await expect(scripts.workflow(actor, "prompt", input, new AbortController().signal, { revision: prompt.revision }, report))
      .resolves.toBe("ready");
    expect(inference).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ disableExecution: true, prompt: input.prUrl }));
    expect(report).toHaveBeenCalledExactlyOnceWith({ estimatedMicros: 100000, measuredMicros: 0, tokens: 0 });
    expect(db.raw.prepare("SELECT * FROM workflow_action_journal").all()).toEqual([]);
    expectSqliteWriteBudget({ scenario: "workflow-nested-script", note: "Record a pinned nested script and its parent", writes });
  } finally {
    vi.unstubAllEnvs();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

function fixture() {
  const { dbPath, tempDir } = createTempStateDb("durable-child-");
  const listeners = new Set<(event: AgentEvent) => void>();
  const dispatch = vi.fn(async ({ automationRunId }: { automationRunId: string }) => ({
    headlessThreadId: "worker", turnId: automationRunId,
  }));
  const terminalState = { value: "waiting" as "waiting" | "completed" | "failed" };
  const host = {
    readThread: async () => ({ replay: { entries: [{
      type: "message", role: "assistant", turn: { id: dispatch.mock.calls[0]![0].automationRunId, status: "completed" },
      text: "fixture answer",
    }] } }),
    resolveThreadWorkspaceCwd: async () => tempDir,
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({}),
    promptTemplateOwner: async () => ({ service: { render: async () => "Review fixture" } }),
    startAutomationHeadlessTurn: dispatch,
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    callScriptTool: vi.fn(async () => ({ number: 7 })),
    interruptTurn: vi.fn(async () => {}),
  };
  function emit(success: boolean, index = 0, answer = "fixture answer") {
    const { automationRunId } = dispatch.mock.calls[index]![0];
    for (const listener of listeners) listener({ backend: "codex", notification: {
      method: "thread/turnQueue/updated", params: { automationRunId, status: "terminal", finalText: answer,
        terminalStatus: success ? "turn/completed" : "turn/failed" },
    } } as AgentEvent);
  }
  function open(crash = false, scripts: Partial<Pick<ScriptService, "workflow" | "supportsWorkflowPins">> = {}) {
    const db = StateDb.open(dbPath);
    const terminal = Promise.withResolvers<WorkflowRun>();
    const accepted = Promise.withResolvers<void>();
    class Store extends WorkflowGraphStore {
      override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
        const done = ["failed", "succeeded", "cancelled"].includes(run.status);
        if (done && crash) {
          // The engine rolls back its staged exit after a failed save.
          terminal.resolve(structuredClone(run));
          throw new StaleWorkflowCheckpoint("Host lost before final checkpoint");
        }
        super.save(run, ...steps);
        if (done) terminal.resolve(run);
      }
      override admitTurn(run: WorkflowRun, step: WorkflowStep, index: number) {
        super.admitTurn(run, step, index);
        accepted.resolve();
      }
      override recover(_alive: (pid: number) => boolean) {
        return super.recover(() => false);
      }
    }
    const store = new Store(db, path.join(tempDir, "graphs"), []);
    const service = new WorkflowService(host as unknown as DesktopBackendRegistry,
      (turn, node) => observeWorkflowCondition(turn, node, async () => ({
        prs: [], turns: terminalState.value === "waiting" ? [] : [{
          id: turn.turnId, status: terminalState.value,
        }],
      }), String, async () => undefined), () => false, url => url, store, scripts as ScriptService);
    const router = resolveAgentToolCatalogs({ workflowHandler: service.handle }).find(c => c.id === "automation_inspection")!.router;
    return {
      db, store, service, accepted: accepted.promise, terminal: terminal.promise,
      call: (tool: string, args: Record<string, unknown>) => router.handleMcpToolCall({ ...actor, tool, args }),
      close() { service.stop(); db.close(); },
    };
  }
  return { open, emit, host, dispatch, terminalState, tempDir, cleanup: () => removeTempStateDbDir(tempDir) };
}

it.each([true, false])("replays child terminal success=%s twice across lost final checkpoints", async success => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const f = fixture();
  let owner = f.open(true);
  try {
    owner.store.publish(graph);
    const { writes } = await measureSqliteWrites(async () => {
      const trigger = await owner.call("workflow_trigger", { slug: graph.slug, input });
      expect(trigger.isError).toBeFalsy();
      await owner.accepted;
      f.emit(success);
      await owner.terminal;
    });
    const original = await owner.terminal;
    const status = success ? "succeeded" : "failed";
    expect(original.status).toBe(status);
    if (success) {
      const id = f.dispatch.mock.calls[0]![0].automationRunId;
      const task = owner.store.task(actor, id);
      expect(owner.store.read(task.result!)).toEqual({ value: { text: "fixture answer", turnId: id } });
    }
    for (const crash of [true, false]) {
      owner.close();
      owner = f.open(crash);
      owner.service.start();
      expect(await owner.terminal).toMatchObject({ status, id: original.id, count: 1 });
      expect(f.dispatch).toHaveBeenCalledTimes(1);
    }
    const [step] = owner.store.runs(actor, original.id).steps!;
    expect(step).toMatchObject({ iteration: 1, version: 1, accounting: [{
      itemIndex: 0, taskId: expect.any(String), taskStatus: success ? "completed" : "failed", replayed: true,
    }] });
    owner.db.raw.prepare(`INSERT INTO thread_usage_lines(usage_line_id, backend, thread_id, turn_id, source, scope, status,
      created_at, input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens, reasoning_output_tokens,
      total_tokens, price_status, currency, uncached_input_cost_micros, cached_input_cost_micros, output_cost_micros,
      total_cost_micros, updated_at, completed_at) VALUES ('usage', 'codex', 'worker', ?, 'test', 'turn', 'final', 1, 0,0,0,0,0,0,
      'priced','USD',0,0,0,27000,1,1)`).run(step!.accounting![0]!.turn!.turnId);
    expect(owner.store.runs(actor, original.id)).toMatchObject({
      spend: { measured: 27000, estimated: 0 }, steps: [{ accounting: [{ measuredMicros: 27000, estimatedMicros: 0 }] }],
    });
    const rows = owner.db.raw.prepare("SELECT id FROM automation_savings WHERE run_id = ?").all(original.id);
    expect(rows).toEqual([{ id: "workflow:" + original.id + ":1:0" }]);
    expectSqliteWriteBudget({ scenario: "workflow-task-" + status, note: "Reserve, admit and journal child before lost checkpoint", writes });
  } finally {
    owner.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});

it("returns the handle before completion, then cancels just that turn from desktop", async () => {
  const f = fixture();
  const owner = f.open();
  try {
    const worker = graph.nodes[0]!;
    if (worker.type !== "agent_turn") throw new Error("fixture");
    owner.store.publish({ ...graph, nodes: [{ ...worker, waitForCompletion: false }] });
    expect((await owner.call("workflow_trigger", { slug: graph.slug, input })).isError).toBeFalsy();
    const run = await owner.terminal;
    expect(run.status).toBe("succeeded");
    const taskId = owner.store.runs(actor, run.id).steps![0]!.accounting![0]!.taskId!;
    const request = { actor, operation: "workflow_task_get" as const, args: { taskId } };
    const turn = { backend: "codex", threadId: "worker", turnId: taskId };
    expect(await owner.service.desktop(request)).toMatchObject({ taskId, status: "running", runId: run.id, turn });
    expect(await owner.service.desktop({ operation: "workflow_runs", actor, args: { runId: run.id } }))
      .toMatchObject({ steps: [{ accounting: [{ taskId, turn }] }] });
    await expect(owner.service.desktop({ ...request, actor: { ...actor, threadId: "other" } })).rejects.toThrow();
    expect((await owner.call("workflow_task_get", { taskId })).structuredContent).toMatchObject({ status: "running" });
    expect(await owner.service.desktop({ ...request, operation: "workflow_task_cancel" })).toMatchObject({ status: "cancelled" });
    expect(f.host.interruptTurn).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "worker", turnId: taskId });
    f.emit(true);
    expect(owner.store.savings().workflowReceipts(run.id)).toMatchObject([{ units: 0 }]);
    expect(await owner.service.desktop(request)).toMatchObject({ status: "cancelled" });
    expect(owner.store.runs(actor, run.id).steps![0]!.accounting![0]!.taskStatus).toBe("cancelled");
  } finally {
    owner.close();
    f.cleanup();
  }
});

it("does not redispatch an unacknowledged submission after owner death", async () => {
  const f = fixture();
  const started = Promise.withResolvers<void>();
  f.dispatch.mockImplementation(async () => {
    started.resolve();
    return new Promise<never>(() => {});
  });
  let owner = f.open();
  try {
    owner.store.publish(graph);
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    await started.promise;
    owner.db.raw.prepare("UPDATE workflow_action_journal SET owner = 2147483647").run();
    owner.close();
    owner = f.open();
    owner.service.start();
    const run = await owner.terminal;
    expect(run).toMatchObject({ status: "failed", error: "interrupted" });
    expect(owner.store.runs(actor, run.id).steps![0]!.accounting![0]!.taskStatus).toBe("unknown");
    expect(f.dispatch).toHaveBeenCalledOnce();
  } finally {
    owner.close();
    f.cleanup();
  }
});

it("assigns a new task at iteration two without revising the graph", async () => {
  const f = fixture();
  const owner = f.open();
  try {
    const worker = graph.nodes[0]!;
    owner.store.publish({ ...graph,
      limits: { ...graph.limits, maxStepsPerRun: 5 },
      nodes: [{ id: "entry", type: "match", path: "input.prUrl", op: "eq", value: input.prUrl, timeoutMs: 5000 }, worker, { id: "again", type: "match", path: "nodes.worker.text", op: "eq", value: "retry", timeoutMs: 5000 }],
      edges: [{ from: "entry", port: "true", to: "worker" }, { from: "entry", port: "false", exit: "skip" },
        { from: "worker", port: "ok", to: "again" }, { from: "again", port: "true", to: "worker" },
        { from: "again", port: "false", exit: "done" }],
    });
    f.dispatch.mockImplementation(async ({ automationRunId }) => {
      f.emit(true, f.dispatch.mock.calls.length - 1, f.dispatch.mock.calls.length === 1 ? "retry" : "done");
      return { headlessThreadId: "worker", turnId: automationRunId };
    });
    expect((await owner.call("workflow_trigger", { slug: graph.slug, input })).isError).toBeFalsy();
    const run = await owner.terminal;
    expect(run).toMatchObject({ status: "succeeded", count: 5 });
    const steps = owner.store.runs(actor, run.id).steps!.filter(step => step.node === "worker");
    expect(steps.map(step => step.iteration)).toEqual([2, 1]);
    expect(new Set(steps.map(step => step.accounting![0]!.taskId)).size).toBe(2);
    expect(f.dispatch).toHaveBeenCalledTimes(2);
  } finally {
    owner.close();
    f.cleanup();
  }
});

it("keeps step costs attached to original item IDs when admission order reverses", async () => {
  const f = fixture();
  const owner = f.open();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  try {
    const first = graph.nodes[0]!;
    if (first.type !== "agent_turn" || first.template === undefined) throw new Error("fixture");
    const { id, timeoutMs, ...action } = first;
    owner.store.publish({ ...graph, inputs: { jobs: "array" }, nodes: [{
      id, timeoutMs, type: "foreach", items: "input.jobs", concurrency: 2, failure: "fail",
      action: { ...action, vars: { pr: "$item" } },
    }] });
    f.dispatch.mockImplementation(async ({ automationRunId }) => {
      const index = calls.push(automationRunId) - 1;
      if (!index) await release.promise;
      f.emit(true, index);
      return { headlessThreadId: "worker", turnId: automationRunId };
    });
    expect((await owner.call("workflow_trigger", { slug: graph.slug, input: { jobs: ["one", "two"] } })).isError).toBeFalsy();
    await owner.accepted;
    release.resolve();
    const run = await owner.terminal;
    expect(run.status).toBe("succeeded");
    expect(owner.store.runs(actor, run.id).steps![0]!.accounting).toMatchObject(calls.map((taskId, itemIndex) => ({
      taskId, itemIndex, turn: { turnId: taskId },
    })));
    expect(owner.store.savings().workflowReceipts(run.id).map(row => [row.id, row.turnId]))
      .toEqual(calls.map((taskId, index) => ["workflow:" + run.id + ":3:" + index, taskId]));
  } finally {
    owner.close();
    f.cleanup();
  }
});

it.each(["completed", "failed"] as const)("recovers an admitted turn from Continue After evidence (%s)", async outcome => {
  const f = fixture();
  let owner = f.open();
  try {
    owner.store.publish(graph);
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    await owner.accepted;
    const id = f.dispatch.mock.calls[0]![0].automationRunId;
    const initial = owner.store.task(actor, id);
    expect(initial).toMatchObject({ status: "running", turn: { turnId: id } });
    f.terminalState.value = outcome;
    let payload: string | undefined;
    for (const crash of [true, false]) {
      owner.close();
      owner = f.open(crash);
      owner.service.start();
      const expected = outcome === "completed" ? "succeeded" : "failed";
      expect(await owner.terminal).toMatchObject({ id: initial.runId, status: expected });
      const task = owner.store.task(actor, id);
      expect(task).toMatchObject({ status: outcome, taskId: id, version: 1, iteration: 1, itemIndex: 0 });
      if (outcome === "completed") {
        if (crash) {
          payload = task.result;
          expect(owner.store.read(payload!)).toEqual({ value: { text: "fixture answer", turnId: id } });
        } else {
          expect(task.result).toBeUndefined();
          expect(() => owner.store.read(payload!)).toThrow();
        }
      }
      expect(JSON.stringify(owner.db.raw.prepare("SELECT * FROM workflow_action_journal").all())).not.toContain("fixture answer");
    }
    expect(f.dispatch).toHaveBeenCalledOnce();
  } finally {
    owner.close();
    f.cleanup();
  }
});

it("cancels a waiting run when its awaited task is cancelled by desktop", async () => {
  const f = fixture();
  const owner = f.open();
  try {
    owner.store.publish(graph);
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    await owner.accepted;
    const taskId = f.dispatch.mock.calls[0]![0].automationRunId;
    expect(await owner.service.desktop({ actor, operation: "workflow_task_cancel", args: { taskId } }))
      .toMatchObject({ status: "cancelled" });
    expect(await owner.terminal).toMatchObject({ status: "cancelled", error: "cancelled" });
    expect(f.host.interruptTurn).toHaveBeenCalledOnce();
  } finally {
    owner.close();
    f.cleanup();
  }
});

it("bounds journal writes per item and never replays an already returned Forge operation", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const f = fixture();
  let owner = f.open(true);
  try {
    owner.store.publish({ ...graph, inputs: { jobs: "array" }, limits: { ...graph.limits, maxStepsPerRun: 5 },
      nodes: [{ id: "worker", timeoutMs: 60000, type: "foreach", items: "input.jobs", concurrency: 2, failure: "fail",
        action: { type: "tool", name: "get_forge_status", args: { branch: "$item" } } }] });
    const { writes } = await measureSqliteWrites(async () => {
      await owner.call("workflow_trigger", { slug: graph.slug, input: { jobs: ["a", "b", "c", "d"] } });
      expect((await owner.terminal).status).toBe("succeeded");
    });
    owner.close();
    owner = f.open();
    owner.service.start();
    expect((await owner.terminal).status).toBe("succeeded");
    expect(f.host.callScriptTool).toHaveBeenCalledTimes(4);
    expectSqliteWriteBudget({ scenario: "workflow-item-journal", note: "Claim and return four tool items before a lost checkpoint", writes });
  } finally {
    owner.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});

it("interrupts a late admission without losing its exact cost ID or reopening the task", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const f = fixture();
  const owner = f.open();
  const submitted = Promise.withResolvers<string>();
  const late = Promise.withResolvers<{ headlessThreadId: string; turnId: string }>();
  f.dispatch.mockImplementation(({ automationRunId }) => {
    submitted.resolve(automationRunId);
    return late.promise;
  });
  try {
    owner.store.publish(graph);
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    const taskId = await submitted.promise;
    await owner.service.desktop({ actor, operation: "workflow_task_cancel", args: { taskId } });
    const run = await owner.terminal;
    expect(run.status).toBe("cancelled");
    const { writes } = await measureSqliteWrites(async () => {
      late.resolve({ headlessThreadId: "late", turnId: "accepted" });
      await new Promise<void>(resolve => setImmediate(resolve));
    });
    expect(f.host.interruptTurn).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "late", turnId: "accepted" });
    expect(owner.store.task(actor, taskId)).toMatchObject({ status: "cancelled", turn: { threadId: "late", turnId: "accepted" } });
    expect(owner.store.savings().workflowReceipts(run.id)).toMatchObject([{
      id: "workflow:" + run.id + ":1:0", threadId: "late", turnId: "accepted", units: 0, estimatedMicros: 500000,
    }]);
    expectSqliteWriteBudget({ scenario: "workflow-late-admission", note: "Attach a cancelled turn and its late pricing key", writes });
  } finally {
    vi.unstubAllEnvs();
    owner.close();
    f.cleanup();
  }
});

it("rejects revoked Agent access before dispatch with no admission or spend", async () => {
  const f = fixture();
  const owner = f.open();
  try {
    owner.store.publish(graph);
    let grants = 1;
    f.host.resolveAgentCallerExecutionMode = async () => grants-- ? "full-access" : "default";
    const response = await owner.call("workflow_trigger", { slug: graph.slug, input });
    expect(response.isError).toBeFalsy();
    const run = await owner.terminal;
    expect(run.status).toBe("failed");
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(owner.store.savings().workflowReceipts(run.id)).toEqual([]);
  } finally {
    owner.close();
    f.cleanup();
  }
});

it("reuses an on-time result even if the next owner starts after the deadline", async () => {
  const f = fixture();
  let owner = f.open(true);
  try {
    owner.store.publish(graph);
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    await owner.accepted;
    f.emit(true);
    const run = await owner.terminal;
    owner.close();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120000);
    owner = f.open();
    owner.service.start();
    expect(await owner.terminal).toMatchObject({ id: run.id, status: "succeeded" });
    expect(f.dispatch).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    owner.close();
    f.cleanup();
  }
});

it("replays a skipped template after a prompt edit without selecting a model or creating a child", async () => {
  const f = fixture();
  const prompts = new PromptTemplateService(f.tempDir);
  const prepareSelection = vi.fn();
  Object.assign(f.host, { promptTemplateOwner: async () => ({ service: prompts }), turnRouting: { prepareSelection } });
  let owner = f.open(true);
  try {
    const original = await prompts.upsert({ name: "paused", body: "Do not send", mode: "skip" });
    owner.store.publish({ ...graph, nodes: [{ id: "worker", type: "agent_turn", template: "paused",
      selection: { worker: { kind: "unassigned" } }, answerSchema: { approved: "boolean" }, costUsd: 0.5, timeoutMs: 60000 }] });
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    const run = await owner.terminal;
    expect(run).toMatchObject({ status: "succeeded", micros: 0 });
    owner.close();
    await prompts.upsert({ name: "paused", body: "New instructions", mode: "render", expectedVersion: original.version });
    owner = f.open();
    owner.service.start();
    expect(await owner.terminal).toMatchObject({ id: run.id, status: "succeeded", micros: 0 });
    const step = owner.store.runs(actor, run.id).steps![0]!;
    expect(step.prompts).toMatchObject([{ skipped: true, itemIndex: 0, selections: [{ version: original.version }] }]);
    expect(step.accounting).toMatchObject([{ replayed: true, units: 0, measuredMicros: 0, estimatedMicros: 0 }]);
    expect(step.accounting![0]).not.toHaveProperty("taskId");
    expect(owner.store.savings().workflowReceipts(run.id)).toEqual([]);
    expect(prepareSelection).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
  } finally {
    owner.close();
    f.cleanup();
  }
});

it.each([true, false])("replays owner suppression=%s without trusting a guest lookalike", async skipped => {
  const f = fixture();
  const workflow = vi.fn<ScriptService["workflow"]>(async (_actor, _slug, _args, _signal, _pin, report, _forge, prompt, route) => {
    report?.({ measuredMicros: 0, estimatedMicros: 0, tokens: 0 });
    prompt?.({ digest: "d".repeat(64), selections: [], skipped });
    if (!skipped) route?.({
      original: { backend: "codex" }, effective: { backend: "codex", model: "second" },
      trace: { requested: {}, worker: { kind: "unassigned" }, source: "caller", defaults: {},
        phase: "dispatch", chosenIndex: 1, skipped: [], hops: [1] },
      matchedRuleIds: [], matchedRules: [], changed: true, auditReason: "fallback", diagnostics: [],
    });
    return { suppressed: true, skipped: true };
  });
  const scripts = { supportsWorkflowPins: true, workflow } as const;
  let owner = f.open(true, scripts);
  try {
    owner.store.publish({ ...graph, nodes: [{ id: "worker", type: "script", slug: "infer", timeoutMs: 5000,
      inference: "bounded", pin: { revision: "a".repeat(64) } }] });
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    const original = await owner.terminal;
    const expected = { status: "succeeded", exit: skipped ? "skipped" : "done", micros: skipped ? 0 : 100000 };
    expect(original).toMatchObject(expected);
    owner.close();
    owner = f.open(false, scripts);
    owner.service.start();
    expect(await owner.terminal).toMatchObject({ ...expected, id: original.id });
    const step = owner.store.runs(actor, original.id).steps![0]!;
    expect(step.prompts).toEqual([{ digest: "d".repeat(64), selections: [], itemIndex: 0, skipped }]);
    if (!skipped) expect(step.routes).toMatchObject([{ trace: { chosenIndex: 1, itemIndex: 0 } }]);
    expect(workflow).toHaveBeenCalledOnce();
    expect(f.dispatch).not.toHaveBeenCalled();
  } finally {
    owner.close();
    f.cleanup();
  }
});

it("records no spend on a bounded script rejected before admission", async () => {
  const f = fixture();
  const owner = f.open();
  try {
    owner.store.publish({ ...graph, nodes: [{ id: "worker", type: "script", slug: "infer", timeoutMs: 5000,
      inference: "bounded", pin: { revision: "a".repeat(64) } }] });
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    const run = await owner.terminal;
    expect(run.status).toBe("failed");
    expect(owner.store.savings().workflowReceipts(run.id)).toEqual([]);
  } finally {
    owner.close();
    f.cleanup();
  }
});

it("enforces an orphan's deadline even if the run checkpoint is unavailable and no viewer is polling", async () => {
  const f = fixture();
  vi.useFakeTimers();
  const owner = f.open();
  try {
    const taskId = "dead-owner";
    const claim = owner.store.claimTask({ actor, taskId, kind: "child", status: "dispatching", detached: false,
      runId: "lost", stepId: "worker", iteration: 1, itemIndex: 0, version: 1, seq: 1, deadline: Date.now() + 500 });
    const turn = { ...actor, threadId: "child" };
    owner.store.transitionTask(claim, "running", { turn });
    owner.db.raw.prepare("UPDATE workflow_action_journal SET owner = 2147483647").run();
    owner.service.start();
    await vi.advanceTimersByTimeAsync(501);
    expect(f.host.interruptTurn).toHaveBeenCalledExactlyOnceWith(turn);
    expect(owner.store.task(actor, taskId).status).toBe("timeout");
  } finally {
    vi.useRealTimers();
    owner.close();
    f.cleanup();
  }
});

it("refuses standalone delegation without a stable caller turn", async () => {
  const f = fixture();
  const owner = f.open();
  try {
    await expect(owner.service.handle("workflow_task_start", { task: "Test", stepId: "start", timeoutMs: 500 },
      { backend: actor.backend, threadId: actor.threadId, transport: "mcp" })).rejects.toThrow();
    expect(f.host.callScriptTool).not.toHaveBeenCalled();
  } finally {
    owner.close();
    f.cleanup();
  }
});

it("honors cancellation from a second owner between submission and admission", async () => {
  const f = fixture();
  const owner = f.open();
  const viewer = f.open();
  const started = Promise.withResolvers<string>();
  const late = Promise.withResolvers<{ headlessThreadId: string; turnId: string }>();
  f.dispatch.mockImplementation(({ automationRunId }) => {
    started.resolve(automationRunId);
    return late.promise;
  });
  try {
    owner.store.publish(graph);
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    const taskId = await started.promise;
    await viewer.service.desktop({ actor, operation: "workflow_task_cancel", args: { taskId } });
    late.resolve({ headlessThreadId: "late", turnId: "accepted" });
    expect(await owner.terminal).toMatchObject({ status: "cancelled" });
    expect(f.host.interruptTurn).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "late", turnId: "accepted" });
    expect(viewer.store.task(actor, taskId)).toMatchObject({ status: "cancelled", turn: { threadId: "late", turnId: "accepted" } });
  } finally {
    viewer.close();
    owner.close();
    f.cleanup();
  }
});

it("replays a timed-out collect batch as timeout without taking the partial edge", async () => {
  vi.useFakeTimers();
  const f = fixture();
  let owner = f.open(true);
  try {
    const first = graph.nodes[0]!;
    if (first.type !== "agent_turn" || first.template === undefined) throw new Error("fixture");
    const { id, timeoutMs, ...action } = first;
    owner.store.publish({ ...graph, inputs: { jobs: "array" }, nodes: [
      { id, timeoutMs, type: "foreach", items: "input.jobs", concurrency: 1, failure: "collect",
        action: { ...action, vars: { pr: "$item" } } }],
      edges: [...graph.edges, { from: id, port: "partial", exit: "partial" }],
    });
    await owner.call("workflow_trigger", { slug: graph.slug, input: { jobs: ["one"] } });
    await owner.accepted;
    await vi.advanceTimersByTimeAsync(timeoutMs + 1);
    expect(await owner.terminal).toMatchObject({ status: "failed", error: "timeout" });
    owner.close();
    owner = f.open();
    owner.service.start();
    expect(await owner.terminal).toMatchObject({ status: "failed", error: "timeout" });
    expect(f.dispatch).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    owner.close();
    f.cleanup();
  }
});

it("cancels the admitted turn when admission wins the status read race", async () => {
  const f = fixture();
  const owner = f.open();
  const viewer = f.open();
  try {
    const taskId = "cancel-race";
    const turn = { ...actor, threadId: "worker" };
    const claim = owner.store.claimTask({ actor, taskId, kind: "child", status: "dispatching", detached: false,
      runId: "run", stepId: "worker", iteration: 1, itemIndex: 0, version: 1, seq: 1, deadline: Date.now() + 60000 });
    const read = viewer.store.task.bind(viewer.store);
    vi.spyOn(viewer.store, "task").mockImplementationOnce((who, id) => {
      const stale = read(who, id);
      owner.store.transitionTask(claim, "running", { turn });
      return stale;
    });
    expect(await viewer.service.desktop({ actor, operation: "workflow_task_cancel", args: { taskId } }))
      .toMatchObject({ status: "cancelled", turn });
    expect(f.host.interruptTurn).toHaveBeenCalledExactlyOnceWith(turn);
  } finally {
    viewer.close();
    owner.close();
    f.cleanup();
  }
});

it("has only one replacement observer after a dead owner and no idle writes", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const f = fixture();
  const winner = f.open();
  const peer = f.open();
  try {
    const entry = winner.store.claimTask({ actor, taskId: "watch", kind: "child", status: "dispatching", detached: true,
      runId: "run", stepId: "worker", iteration: 1, itemIndex: 0, version: 1, seq: 1, deadline: Date.now() + 60000 });
    winner.store.transitionTask(entry, "running", { turn: { ...actor, threadId: "worker" } });
    winner.db.raw.prepare("UPDATE workflow_action_journal SET owner = 2147483647").run();
    const observe = vi.spyOn(f.host, "onEvent");
    const { writes } = await measureSqliteWrites(async () => {
      winner.service.start();
      await new Promise<void>(resolve => setImmediate(resolve));
    });
    const initial = observe.mock.calls.length;
    const idle = await measureSqliteWrites(async () => {
      peer.service.start();
      await new Promise<void>(resolve => setImmediate(resolve));
    });
    expect(observe.mock.calls.length - initial).toBe(initial - 1);
    expectSqliteWriteBudget({ scenario: "workflow-task-claim", note: "Take over a dead owner's detached worker", writes });
    expectSqliteWriteBudget({ scenario: "workflow-task-idle", note: "A second owner has no tasks to claim", writes: idle.writes });
  } finally {
    winner.close();
    peer.close();
    f.cleanup();
    vi.unstubAllEnvs();
  }
});

it("credits a detached turn only when it succeeds", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const f = fixture();
  const owner = f.open();
  try {
    const first = graph.nodes[0]!;
    if (first.type !== "agent_turn") throw new Error("fixture");
    owner.store.publish({ ...graph, nodes: [{ ...first, waitForCompletion: false }] });
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    const run = await owner.terminal;
    expect(owner.store.savings().workflowReceipts(run.id)).toMatchObject([{ units: 0 }]);
    const { writes } = await measureSqliteWrites(async () => {
      f.emit(true);
      await new Promise<void>(resolve => setImmediate(resolve));
    });
    expect(owner.store.savings().workflowReceipts(run.id)).toMatchObject([{ units: 1 }]);
    expect(f.dispatch.mock.calls[0]![0]).toHaveProperty("persistWorkflowTurn", true);
    expectSqliteWriteBudget({ scenario: "workflow-detached-credit", note: "Credit one detached worker with its terminal transition", writes });
  } finally {
    vi.unstubAllEnvs();
    owner.close();
    f.cleanup();
  }
});

it("never charges a denied decision reservation on replay", async () => {
  const f = fixture();
  let owner = f.open(true);
  try {
    owner.store.publish({ ...graph, nodes: [{ id: "worker", type: "decision", timeoutMs: 60000, path: "result",
      args: { decisionId: "deny", input: { pr: "$input.prUrl" } }, ports: ["ok"] }] });
    f.host.callScriptTool.mockRejectedValueOnce(new Error("denied"));
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    const run = await owner.terminal;
    expect(owner.store.savings().workflowReceipts(run.id)).toEqual([]);
    owner.close();
    owner = f.open();
    owner.service.start();
    expect((await owner.terminal).status).toBe("failed");
    expect(owner.store.savings().workflowReceipts(run.id)).toEqual([]);
    expect(f.host.callScriptTool).toHaveBeenCalledOnce();
  } finally {
    owner.close();
    f.cleanup();
  }
});

it("retains handle semantics before an incident-fenced tool without running that tool", async () => {
  const f = fixture();
  const owner = f.open();
  try {
    const first = graph.nodes[0]!;
    if (first.type !== "agent_turn") throw new Error("fixture");
    owner.store.publish({ ...graph, nodes: [
      { id: "entry", type: "match", path: "input.prUrl", op: "eq", value: input.prUrl, timeoutMs: 5000 },
      { ...first, waitForCompletion: false },
      { id: "merge", type: "tool", name: "merge_pull_request", timeoutMs: 1000 }],
      edges: [...graph.edges, { from: "entry", port: "true", to: "worker" },
        { from: "entry", port: "false", to: "merge" }, { from: "merge", port: "ok", exit: "merged" }] });
    await owner.call("workflow_trigger", { slug: graph.slug, input });
    await owner.accepted;
    await new Promise<void>(resolve => setImmediate(resolve));
    const taskId = f.dispatch.mock.calls[0]![0].automationRunId;
    expect(owner.store.task(actor, taskId)).toMatchObject({ detached: true, status: "running" });
    expect(await owner.terminal).toMatchObject({ status: "succeeded", requiresIncident: true });
    expect(f.host.callScriptTool).not.toHaveBeenCalled();
  } finally {
    owner.close();
    f.cleanup();
  }
});
