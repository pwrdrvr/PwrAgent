import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { ProviderConcurrencyScheduler } from "@pwragent/owner-core/provider-concurrency-scheduler";
import { StaleWorkflowCheckpoint, type WorkflowRun, type WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { WorkflowGraphStore, type WorkflowEntry } from "@pwragent/sqlite-storage/workflow-graph-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { StateDb } from "../state/state-db";
import { TurnRoutingStore } from "../storage/turn-routing-storage";
import { TurnRoutingService } from "../turn-routing";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { workflowScriptJournal } from "../workflows/workflow-script-journal";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "owner", turnId: "turn" };
const labelDigest = (label: string) => createHash("sha256").update(label).digest("hex");

function loseGuestResult(db: StateDb, id: string) {
  // Recreate a cut after label commit but before the outer action returned.
  const lost = db.raw.prepare(`UPDATE workflow_action_journal SET state = 'running',
    metadata = json_set(json_remove(metadata, '$.result'), '$.status', 'running')
    WHERE run = ? AND json_extract(metadata, '$.stepId') = 'run' AND state = 'completed'`).run(id);
  expect(lost.changes).toBe(1);
}

it.each(["model", "nested"])("reopens twice with one recorded %s failure and one success", async failure => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("script-step-");
  const nested = vi.fn(async () => {
    if (failure === "nested") throw Error("private nested error");
    return { number: 7 };
  });
  const models = ["first", "second"].map(id => ({
    id, supportsReasoning: true, reasoningEfforts: ["low"], defaultReasoningEffort: "low",
  }));
  const selection = { model: { kind: "group", members: models.map(({ id }) => ({ backend: "codex", model: id })) } };
  const prompt = vi.fn(async ({ model }: { model: string }) => {
    if (failure === "model") throw Error("private provider error");
    if (model === "first") return { status: "unavailable", reason: "configured_helper_model_unavailable" };
    return { status: "ok", object: { text: "private answer" } };
  });
  const host = {
    onProviderConcurrencyAdmitted: () => () => {},
    getThreadAgentMetadata: async () => ({}), resolveAgentCallerExecutionMode: async () => "full-access",
    resolveThreadFileAccessRoots: async () => [tempDir], callScriptTool: nested, generateStructuredObject: prompt,
  } as unknown as DesktopBackendRegistry;

  function open(crash: boolean) {
    const db = StateDb.open(dbPath);
    const scheduler = new ProviderConcurrencyScheduler();
    Object.assign(host, {
      turnRouting: new TurnRoutingService(new TurnRoutingStore(db), undefined, async () => ({ models }), () => true),
      getProviderConcurrencyScheduler: () => scheduler,
    });
    const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), [], compileScript);
    const scripts = new ScriptService(host, registry);
    const terminal = Promise.withResolvers<WorkflowRun>();
    class Store extends WorkflowGraphStore {
      override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
        const done = ["failed", "succeeded"].includes(run.status);
        if (done && crash) {
          terminal.resolve(structuredClone(run));
          throw new StaleWorkflowCheckpoint("Lost owner before checkpoint");
        }
        super.save(run, ...steps);
        if (done) terminal.resolve(run);
      }
      override recover() { return super.recover(() => false); }
      override pendingTasks() { return super.pendingTasks(() => false); }
    }
    const store = new Store(db, path.join(tempDir, "graphs"), []);
    const service = new WorkflowService(host, vi.fn(), () => false, url => url, store, scripts);
    return { store, db, service, registry, scripts, terminal: terminal.promise, close() { service.stop(); db.close(); } };
  }

  let owner = open(true);
  try {
    owner.registry.upsert({ slug: "inner", capabilities: { tools: ["get_forge_status"] },
      source: "export default async function(ctx) { return ctx.tools.get_forge_status({}); }" });
    const child = owner.registry.get("inner");
    owner.registry.upsert({ slug: "parent", capabilities: { tools: ["get_forge_status"], scripts: true, agentPrompt: true },
      source: `export default async function(ctx) {
        const result = await ctx.step.swarmScript("private label", { slug: "inner", revision: "${child.revision}" }).catch(e => e.code);
        const answer = await ctx.step.rawLlm("review", { prompt: "private prompt", selection: ${JSON.stringify(selection)} }).catch(e => e.code);
        if ("${failure}" === "model" ? result.number === 7 && answer === "CALL_FAILED"
          : result === "CALL_FAILED" && answer === "private answer") return "accepted";
        throw Error("wrong replay");
      }` });
    const pin = { revision: owner.registry.get("parent").revision };
    owner.store.publish({ id: "probe", slug: "probe", version: 1, inputs: {},
      nodes: [{ id: "run", type: "script", slug: "parent", inference: "bounded", pin, timeoutMs: 30000 }],
      edges: [{ from: "run", port: "ok", exit: "done" }], limits: { maxStepsPerRun: 2, maxIterations: 1 } });
    const { writes } = await measureSqliteWrites(async () => {
      await owner.service.handle("workflow_trigger", { slug: "probe", input: {} }, { ...actor, transport: "mcp" });
      await owner.terminal;
    });
    const original = await owner.terminal;
    expect(original).toMatchObject({ status: "succeeded", count: 1 });
    // Simulate process loss before parent history insertion. A reconstructed
    // record must carry exactly the counters and receipts of a live guest.
    const runs = (slug: string) => owner.scripts.handle("script_runs", { slug }, { ...actor, transport: "mcp" });
    const [live] = await runs("parent") as import("@pwragent/shared/scripts").ScriptRunRecord[];
    const steps = [
      { kind: "swarmScript", labelDigest: labelDigest("private label"), outcome: failure === "nested" ? "failed" : "completed" },
      { kind: "rawLlm", labelDigest: labelDigest("review"), outcome: failure === "model" ? "failed" : "completed" },
    ];
    expect(live).toMatchObject({ steps });
    expect(JSON.stringify(live)).not.toContain("private label");
    const final = failure === "model"
      ? { chosenIndex: 0, stopped: "unconfirmed", failures: [{ index: 0, reason: "unconfirmed" }] }
      : { chosenIndex: 1, failures: [{ index: 0, reason: "model_unavailable" }] };
    expect(live).toMatchObject({ toolCallCount: 1, agentPromptCount: 1, prompts: [expect.anything()] });
    expect(live?.routes?.at(-1)?.trace).toMatchObject(final);
    owner.db.raw.prepare("DELETE FROM script_runs WHERE json_extract(metadata, '$.runId') = ?").run(live!.runId);
    for (const crash of [true, false]) {
      loseGuestResult(owner.db, original.id);
      owner.close();
      owner = open(crash);
      const guest = vi.spyOn(owner.scripts, "workflow");
      owner.service.start();
      expect(await owner.terminal).toMatchObject({ id: original.id, status: "succeeded", count: 1 });
      expect(guest).toHaveBeenCalledOnce();
      expect(nested).toHaveBeenCalledOnce();
      expect(prompt.mock.calls.map(([request]) => request.model)).toEqual(failure === "model" ? ["first"] : ["first", "second"]);
    }
    const parents = await runs("parent") as { runId: string }[];
    const recovered = steps.map(step => ({ ...step, replayed: true }));
    expect(parents).toEqual([{ ...live, durationMs: expect.any(Number), steps: recovered }]);
    expect(await runs("inner")).toMatchObject([{ parentRunId: parents[0]!.runId, revision: child.revision }]);
    const history = owner.store.runs(actor, original.id);
    expect(history.steps![0]!.accounting).toMatchObject([{ estimatedMicros: 100000, scriptSteps: recovered }]);
    const detail = await owner.service.handle("workflow_runs", { runId: original.id }, { ...actor, transport: "mcp" });
    expect(detail).toMatchObject({ steps: [{ accounting: [{ scriptSteps: recovered }] }] });
    expect(JSON.stringify(detail)).not.toContain("private label");
    expect(history.steps![0]!.prompts).toHaveLength(1);
    const routes = history.steps![0]!.routes!;
    expect(routes.at(-1)?.trace).toMatchObject(final);
    expect(new Set(routes.map(route => route.trace!.dispatchId)).size).toBe(1);
    expect(owner.db.raw.prepare("SELECT id FROM automation_savings WHERE run_id = ?").all(original.id)).toHaveLength(1);
    expect(JSON.stringify(owner.db.raw.prepare("SELECT * FROM workflow_action_journal").all())).not.toContain("private");
    if (failure === "model") {
      expectSqliteWriteBudget({ scenario: "workflow-script-steps", note: "Pinned nested success and paid failure before lost graph checkpoint", writes });
    } else {
      expectSqliteWriteBudget({ scenario: "workflow-script-fallback", note: "Pinned nested failure and one accepted group helper after refusal", writes });
    }
  } finally {
    owner.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it.each(["reattach", "after-label", "failed-label", "mixed", "cancel", "retire"] as const)("keeps task ownership across %s", async scenario => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("script-step-task-");
  const turn = { ...actor, threadId: "worker", turnId: "answer" };
  const handoff = vi.fn(async () => turn);
  const admission = Promise.withResolvers<void>();
  const requests: string[] = [];
  const labeled = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  let answerFile: string | undefined;
  let runId: string | undefined;

  const replayLabel = scenario === "after-label" || scenario === "failed-label";
  const workerStatus = scenario === "failed-label" ? "failed" : "completed";
  function open(ready: boolean, crash = false) {
    const db = StateDb.open(dbPath);
    const terminal = Promise.withResolvers<WorkflowRun>();
    class Store extends WorkflowGraphStore {
      override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
        if (crash && ["failed", "succeeded"].includes(run.status)) {
          terminal.resolve(structuredClone(run));
          throw new StaleWorkflowCheckpoint("Lost owner before checkpoint");
        }
        super.save(run, ...steps);
        runId = run.id;
        if (["failed", "succeeded", "cancelled"].includes(run.status)) terminal.resolve(run);
      }
      override transitionTask(...args: Parameters<WorkflowGraphStore["transitionTask"]>): WorkflowEntry {
        const next = super.transitionTask(...args);
        if (next.kind === "handoff" && args[2].result) {
          answerFile = path.join(tempDir, "graphs", args[2].result);
          late.resolve();
        }
        if (next.scriptTask && next.status === workerStatus) labeled.resolve();
        return next;
      }
      override recover() { return super.recover(() => false); }
      override pendingTasks() { return super.pendingTasks(() => false); }
      override admitTurn(run: WorkflowRun, step: WorkflowStep, index: number) {
        super.admitTurn(run, step, index);
        admission.resolve();
      }
    }
    const store = new Store(db, path.join(tempDir, "graphs"), []);
    const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), [], compileScript);
    const host = {
      getThreadAgentMetadata: async () => ({}), resolveAgentCallerExecutionMode: async () => "full-access",
      resolveThreadFileAccessRoots: async () => [tempDir], onEvent: () => () => {}, interruptTurn: vi.fn(async () => {}),
      readThread: async () => ({ replay: { entries: [{
        type: "message", role: "assistant", turn: { id: "answer", status: workerStatus }, text: '{"ok":true}',
      }] } }),
      callScriptTool: async (...args: Parameters<DesktopBackendRegistry["callScriptTool"]>) => {
        const [who, name, params, signal, policy] = args;
        requests.push(name);
        if (name === "handoff_task") return handoff();
        return server.callFromScript(who, name, params, signal, policy, async () => true);
      },
    } as unknown as DesktopBackendRegistry;
    const scripts = new ScriptService(host, registry);
    const workflow = vi.spyOn(scripts, "workflow");
    const service = new WorkflowService(host, async () => ({ state: ready ? "satisfied" : "waiting" }),
      () => false, url => url, store, scripts);
    const catalogs = resolveAgentToolCatalogs({ workflowHandler: service.handle });
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => catalogs, resolveCallContext: () => actor, authorizeToolCall: () => null,
    });
    return { service, store, registry, db, workflow, terminal: terminal.promise, async close() {
      service.stop();
      await Promise.allSettled(workflow.mock.results.map(result => result.value));
      db.close();
    } };
  }

  let owner = open(scenario !== "reattach" && scenario !== "cancel");
  try {
    owner.registry.upsert({ slug: "task", capabilities: { tools: ["workflow_task_start"], kv: scenario === "mixed" },
      source: `export default async function(ctx) {
        const result = await ctx.step.agentTask("answer", { task: "Check", timeoutMs: 20000,
          outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }).catch(e => e.code);
        if ("${workerStatus}" === "failed") {
          if (result !== "TASK_FAILED") throw Error("wrong failure");
          return "accepted";
        }
        if (!result.ok) throw Error("missing structured answer");
        ${scenario === "mixed" ? 'await ctx.kv.set("ok", result.ok);' : ""}
        return result;
      }` });
    owner.store.publish({ id: "probe", slug: "probe", version: 1, inputs: {},
      nodes: [{ id: "run", type: "script", slug: "task", inference: "bounded",
        pin: { revision: owner.registry.get("task").revision }, timeoutMs: 30000 }],
      edges: [{ from: "run", port: "ok", exit: "done" }], limits: { maxStepsPerRun: 2, maxIterations: 1 } });
    const { writes } = await measureSqliteWrites(async () => {
      await owner.service.handle("workflow_trigger", { slug: "probe", input: {} }, { ...actor, transport: "mcp" });
      expect(await Promise.race([admission.promise, owner.terminal])).toBeUndefined();
      if (scenario === "mixed" || scenario === "retire") await owner.terminal;
      if (scenario === "cancel") {
        await owner.service.handle("workflow_cancel", { runId }, { ...actor, transport: "mcp" });
        expect((await owner.terminal).status).toBe("cancelled");
      }
    });
    const handle = () => owner.db.raw.prepare(`SELECT task, json_extract(metadata, '$.deadline') AS deadline
      FROM workflow_action_journal WHERE json_extract(metadata, '$.kind') = 'handoff'`).get() as { task: string; deadline: number };
    const initial = handle();
    if (replayLabel) {
      // Stop after the result commits and before the guest can reply.
      expect(await Promise.race([labeled.promise, owner.terminal])).toBeUndefined();
      for (const crash of [true, false]) {
        await owner.close();
        owner = open(true, crash);
        owner.service.start();
        const recovered = await owner.terminal;
        expect(recovered).toMatchObject({ id: runId, status: "succeeded" });
        expect(owner.workflow).toHaveBeenCalledOnce();
        expect(handoff).toHaveBeenCalledOnce();
        if (crash) loseGuestResult(owner.db, recovered.id);
      }
    } else if (scenario !== "mixed" && scenario !== "retire") {
      await owner.close();
      owner = open(true);
      owner.service.start();
    }
    if (scenario === "cancel") {
      expect(owner.store.pendingTasks()).toEqual([]);
      expectSqliteWriteBudget({ scenario: "workflow-script-cancel", note: "Cancel admitted task and retire abandoned script label", writes });
      // Model the observer outliving the graph. Only the handoff was still
      // running at this cut. Its private answer has no remaining consumer.
      owner.db.raw.prepare(`UPDATE workflow_action_journal SET state = 'running',
        metadata = json_set(metadata, '$.status', 'running') WHERE task = ?`).run(initial.task);
      await owner.close();
      owner = open(true);
      owner.service.start();
      await late.promise;
      expect(owner.store.task(actor, initial.task).result).toBeUndefined();
      expect(existsSync(answerFile!)).toBe(false);
      return;
    }
    const run = await owner.terminal;
    expect(run.status).toBe("succeeded");
    expect(handle()).toEqual(initial);
    expect(requests).toEqual(["workflow_task_start", "handoff_task"]);
    expect(handoff).toHaveBeenCalledOnce();
    expect(owner.store.runs(actor, run.id).steps![0]!.accounting).toMatchObject([
      { turn, taskId: initial.task, taskStatus: workerStatus, scriptSteps: [{
        kind: "agentTask", labelDigest: labelDigest("answer"), outcome: workerStatus, ...(replayLabel && { replayed: true }),
      }] },
    ]);
    expect(owner.store.savings().workflowReceipts(run.id)).toHaveLength(1);
    if (scenario === "mixed") {
      expect(owner.db.raw.prepare("SELECT value FROM script_kv WHERE key = 'ok'").get()).toEqual({ value: "true" });
      expect(owner.db.raw.prepare(`SELECT state, json_type(metadata, '$.script') AS proof FROM workflow_action_journal
        WHERE run = ? AND json_extract(metadata, '$.stepId') = 'run'`).get(run.id)).toEqual({ state: "completed", proof: null });
      expectSqliteWriteBudget({ scenario: "workflow-script-mixed", note: "Complete task, revoke replay proof and commit guest KV", writes });
    }
    if (scenario === "reattach") {
      expectSqliteWriteBudget({ scenario: "workflow-script-task", note: "Claim graph script and admit its exact handoff turn", writes });
    }
    if (scenario === "retire") {
      expect(owner.store.task(actor, initial.task).runId).toBe(run.id);
      expect(answerFile).toBeDefined();
      expect(owner.store.task(actor, initial.task).result).toBeUndefined();
      expect(existsSync(answerFile!)).toBe(false);
      expectSqliteWriteBudget({ scenario: "workflow-script-retire", note: "Checkpoint script result and retire its raw handoff payload", writes });
    }
  } finally {
    await owner.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("charges grandchildren to the same eight-call limit after the fourth nested label commits", async () => {
  const { dbPath, tempDir } = createTempStateDb("script-step-depth-");
  const db = StateDb.open(dbPath);
  try {
    const stop = new AbortController();
    let completions = 0;
    class Store extends WorkflowGraphStore {
      override transitionTask(...args: Parameters<WorkflowGraphStore["transitionTask"]>) {
        const next = super.transitionTask(...args);
        if (next.status === "completed" && ++completions === 4) stop.abort("shutdown");
        return next;
      }
    }
    const store = new Store(db, path.join(tempDir, "graphs"), []);
    const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), [], compileScript);
    const calls = vi.fn(async () => ({ number: 7 }));
    const scripts = new ScriptService({
      getThreadAgentMetadata: async () => ({}), resolveAgentCallerExecutionMode: async () => "full-access",
      resolveThreadFileAccessRoots: async () => [tempDir], callScriptTool: calls,
    } as unknown as DesktopBackendRegistry, registry);
    const tools = ["get_forge_status"];
    registry.upsert({ slug: "leaf", capabilities: { tools },
      source: "export default async function(ctx) { return ctx.tools.get_forge_status({}); }" });
    const leaf = JSON.stringify({ slug: "leaf", revision: registry.get("leaf").revision });
    registry.upsert({ slug: "inner", capabilities: { tools, scripts: true },
      source: `export default async function(ctx) { return ctx.scripts.run(${leaf}); }` });
    const inner = JSON.stringify({ slug: "inner", revision: registry.get("inner").revision });
    registry.upsert({ slug: "outer", capabilities: { tools, scripts: true },
      source: `export default async function(ctx) {
        for (let i = 0; i < 4; i++) await ctx.step.swarmScript("pair/" + i, ${inner});
        return ctx.step.swarmScript("ninth", ${leaf}).catch(error => error.code);
      }` });
    const pin = { revision: registry.get("outer").revision };
    const parent = store.claimTask({
      actor, runId: "run", stepId: "step", seq: 1, iteration: 1, itemIndex: 0, version: 1,
      deadline: Date.now() + 30000, taskId: "parent", kind: "action", detached: false, status: "dispatching",
    });
    const execute = (signal: AbortSignal) => scripts.workflow(actor, "outer", {}, signal, pin,
      undefined, undefined, undefined, undefined, false, workflowScriptJournal(store, store.task(actor, parent.taskId),
        { units: 0, estimatedMicros: 0, measuredMicros: 0, tokens: 0 }, {}, signal, vi.fn(), vi.fn(), vi.fn()));
    await expect(execute(stop.signal)).rejects.toThrow("Workflow script failed");
    expect(calls).toHaveBeenCalledTimes(4);
    await expect(execute(new AbortController().signal)).resolves.toBe("CAPABILITY_DENIED");
    expect(calls).toHaveBeenCalledTimes(4);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
