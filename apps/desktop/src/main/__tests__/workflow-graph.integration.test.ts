import path from "node:path";
import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { WorkflowEngine, type WorkflowRun, type WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { validateWorkflowGraph, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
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

const actor = { backend: "codex" as const, threadId: "author", turnId: "turn" };
const gate: WorkflowGraph = {
  slug: "gate", id: "gate", version: 1, inputs: { private: "string" },
  limits: { maxStepsPerRun: 2, maxIterations: 1 },
  nodes: [
    { id: "ci", type: "wait", when: "ci_passed", timeoutMs: 60000 },
    { id: "sign", type: "approval", message: "Proceed?", timeoutMs: 60000 },
  ],
  edges: [
    { from: "ci", port: "ok", to: "sign" },
    { from: "sign", port: "approved", exit: "done" },
    { from: "sign", port: "rejected", exit: "rejected" },
  ],
};

it("pins immutable versions and fences stale workers after SQLite reopen at each gate", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("workflow-writes-");
  let db = StateDb.open(dbPath);
  const storage = () => new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
  let store = storage();
  const pending = Promise.withResolvers<"ok">();
  const approval = Promise.withResolvers<"approved">();
  const entered = Promise.withResolvers<void>();
  const engine = () => new WorkflowEngine(store, {
    now: () => 1000, sleep: (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    gate: (node) => {
      if (node.type === "wait") return pending.promise;
      entered.resolve();
      return approval.promise;
    },
    action: async () => { throw new Error("Unexpected action"); },
  });
  const measure = async (scenario: string, note: string, fn: () => Promise<void>) => {
    const { writes } = await measureSqliteWrites(fn);
    expectSqliteWriteBudget({ scenario, note, writes });
  };
  try {
    await measure("workflow-publish", "Publish an immutable workflow version", async () => { store.publish(gate); });
    expect(() => store.publish(gate)).toThrow("conflict");
    expect(() => store.publish(builtinWorkflows[0]!)).toThrow("Read-only");
    const first = engine();
    await measure("workflow-checkpoint", "Trigger through durable CI wait registration", async () => {
      const run = first.create(gate, { private: "PRIVATE BODY" }, actor);
      const driving = first.drive(run);
      first.suspend();
      await driving;
    });
    await measure("workflow-idle", "Read a suspended run without writes", async () => {
      expect(store.runs(actor).runs[0]?.status).toBe("waiting");
      expect(store.recover(() => true)).toEqual([]);
      expect(store.list()).toHaveLength(4);
    });
    store.publish({ ...gate, version: 2 });
    db.close();
    db = StateDb.open(dbPath);
    store = storage();
    const [waiting] = store.recover(() => false);
    const stale = structuredClone(waiting!);
    expect(waiting!.frames[0]!.version).toBe(1);
    const second = engine();
    await measure("workflow-resume", "Claim a wait, complete it and pause for approval", async () => {
      const running = second.drive(waiting!);
      pending.resolve("ok");
      await entered.promise;
      second.suspend();
      await running;
    });
    expect(() => store.save(stale)).toThrow("Stale");
    db.close();
    db = StateDb.open(dbPath);
    store = storage();
    const [sign] = store.recover(() => false);
    expect(sign!.status).toBe("approval");
    await measure("workflow-approve", "Resume approval and commit the terminal outcome", async () => {
      approval.resolve("approved");
      expect(await engine().drive(sign!)).toMatchObject({ status: "succeeded", exit: "done", count: 2 });
    });
    expect(store.recover(() => false)).toEqual([]);
    expect(store.runs(actor, sign!.id).steps?.map((s) => s.status)).toEqual(["succeeded", "succeeded"]);
    expect(store.runs({ ...actor, threadId: "other" }).runs).toEqual([]);
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM workflow_graph_runs").all())).not.toContain("PRIVATE BODY");
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM workflow_graph_versions").all())).not.toContain("Proceed?");
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it("runs both starters from MCP through real BB-2 scripts, BB-3 rendering and simulated owner notifications", async () => {
  const { dbPath, tempDir } = createTempStateDb("workflow-starters-");
  const db = StateDb.open(dbPath);
  let terminal = Promise.withResolvers<WorkflowRun>();
  class ObservedStore extends WorkflowGraphStore {
    override save(run: WorkflowRun, step?: WorkflowStep) {
      super.save(run, step);
      if (["failed", "succeeded", "cancelled"].includes(run.status)) terminal.resolve(run);
    }
  }
  const store = new ObservedStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
  const listeners = new Set<(event: AgentEvent) => void>();
  function emit(method: string, params: Record<string, unknown>) {
    for (const listener of listeners) listener({ backend: "codex", notification: { method, params } } as AgentEvent);
  }
  const turns: string[] = [];
  let reviews = 0;
  let mode = "full-access";
  let choice = "flake";
  const tools: string[] = [];
  const host = {
    resolveThreadFileAccessRoots: async () => [tempDir],
    resolveThreadWorkspaceCwd: async () => tempDir,
    resolveAgentCallerExecutionMode: async () => mode,
    getThreadAgentMetadata: async () => ({}),
    workflowGitState: async () => ({ dirtyFiles: 0, unpushedCommits: 0, baseBehindCommitCount: 1, baseBranch: "main" }),
    promptTemplateOwner: async () => ({ service: new PromptTemplateService(tempDir) }),
    callScriptTool: async (_actor: unknown, tool: string) => {
      tools.push(tool);
      if (tool === "read_ci_job_log") return { text: "failure" };
      if (tool === "decisions_invoke") return { answers: [{ choice }] };
      return { ok: true };
    },
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    workflowReview: async () => {
      const findings = reviews++ === 0 ? [{ title: "Fix me" }] : [];
      emit("item/completed", { threadId: actor.threadId, turnId: "review",
        item: { type: "exitedReviewMode", data: { reviewOutput: { findings } } } });
      return { ...actor, reviewThreadId: "child", turnId: "review" };
    },
    startAutomationHeadlessTurn: async ({ automationRunId, routing }: { automationRunId: string; routing: { role: string } }) => {
      turns.push(routing.role);
      emit("thread/turnQueue/updated", { automationRunId, status: "terminal", terminalStatus: "turn/completed" });
      return { headlessThreadId: "worker", turnId: "child" };
    },
  } as unknown as DesktopBackendRegistry;
  const scripts = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), builtinScripts, compileScript);
  scripts.upsert({ slug: "workflow-verify", source: "export default async function(ctx) { return { tested: true }; }" });
  const observe = vi.fn(async () => "satisfied" as const);
  const service = new WorkflowService(host, observe, () => false, store, new ScriptService(host, scripts));
  const router = resolveAgentToolCatalogs({ workflowHandler: service.handle }).find((c) => c.id === "automation_inspection")!.router;
  const call = (tool: string, args: Record<string, unknown>) => router.handleMcpToolCall({ ...actor, tool, args });
  async function run(slug: string, input: Record<string, unknown>) {
    terminal = Promise.withResolvers<WorkflowRun>();
    const response = await call("workflow_trigger", { slug, input });
    expect(response.isError, JSON.stringify(response.structuredContent)).toBeFalsy();
    return terminal.promise;
  }
  try {
    for (const g of builtinWorkflows) expect(validateWorkflowGraph(g)).toBe(g);
    expect(await run("pr-ready-to-merge", { prUrl: "fixture" })).toMatchObject({ exit: "ready_to_merge" });
    expect(turns).toEqual(["rebase", "autofix"]);
    expect([reviews, observe.mock.calls.length]).toEqual([2, 2]);
    turns.length = 0;
    const input = { decisionId: "triage", runId: 1, jobId: 2 };
    expect(await run("ci-red-triage-and-fix", input)).toMatchObject({ exit: "rerun_requested", micros: 1000 });
    expect(turns).toEqual([]);
    expect(tools).toEqual(["read_ci_job_log", "decisions_invoke", "rerun_failed_ci_jobs"]);
    choice = "bug";
    expect(await run("ci-red-triage-and-fix", input)).toMatchObject({ exit: "fix_attempted" });
    expect(turns).toEqual(["triage"]);
    expect(listeners.size).toBe(0);
    expect(store.recover(() => false)).toEqual([]);
    expect((await call("workflow_upsert", { graph: gate })).isError).toBeFalsy();
    const patch = { slug: "gate", version: 1, node: { ...gate.nodes[1], message: "Authorize?" } };
    expect((await call("workflow_patch_node", patch)).isError).toBeFalsy();
    expect((await call("workflow_patch_node", patch)).isError).toBe(true);
    expect((await call("workflow_validate", { graph: { ...gate, nope: true } })).isError).toBe(true);
    expect(await run("factory-issue-delivery", { issue: "fixture", prUrl: "fixture" })).toMatchObject({ status: "failed" });
    const wait = { ...gate, slug: "timer", id: "timer", nodes: [
      { id: "timer", type: "wait", when: "timer", delayMs: 30000, timeoutMs: 60000 },
    ], edges: [{ from: "timer", port: "ok", exit: "done" }] };
    expect((await call("workflow_upsert", { graph: wait })).isError).toBeFalsy();
    terminal = Promise.withResolvers<WorkflowRun>();
    const start = await call("workflow_trigger", { slug: "timer", input: { private: "value" } });
    const runId = start.structuredContent?.id;
    expect((await call("workflow_cancel", { runId })).isError).toBeFalsy();
    expect((await terminal.promise).status).toBe("cancelled");
    terminal = Promise.withResolvers<WorkflowRun>();
    const retry = await call("workflow_retry", { runId });
    expect(retry.structuredContent?.id).not.toBe(runId);
    expect((await call("workflow_cancel", { runId: retry.structuredContent?.id })).isError).toBeFalsy();
    expect((await terminal.promise).status).toBe("cancelled");
    expect(store.recover(() => false)).toEqual([]);
    mode = "default";
    expect((await call("workflow_trigger", { slug: "ci-red-triage-and-fix", input })).isError).toBe(true);
    expect((await call("workflow_upsert", { graph: gate })).isError).toBe(true);
    expect((await call("workflow_list", {})).isError).toBeFalsy();
  } finally {
    service.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
