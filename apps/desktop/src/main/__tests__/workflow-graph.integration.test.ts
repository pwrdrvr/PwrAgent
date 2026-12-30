import fs from "node:fs";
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
import { observeWorkflowCondition } from "../workflows/workflow-evidence";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const canonicalize = (url: string) => url === "alias" ? "canonical" : url;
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
      expect(store.list()).toHaveLength(new Set(builtinWorkflows.map(graph => graph.slug)).size + 1);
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
    const parent: WorkflowGraph = {
      ...gate, id: "parent", slug: "parent", limits: { maxStepsPerRun: 3, maxIterations: 1 },
      nodes: [{ id: "child", type: "sub_workflow", slug: gate.slug, version: 1,
        args: { private: "$input.private" }, timeoutMs: 60000 }],
      edges: [{ from: "child", port: "ok", exit: "delivered" }],
    };
    store.publish(parent);
    const nested = engine();
    const run = nested.create(parent, { private: "PRIVATE BODY" }, actor);
    await measure("workflow-nested", "Enter child, finish CI and commit approval with parent exit", async () => {
      const driving = nested.drive(run);
      const waiting = store.runs(actor, run.id);
      expect(await driving).toMatchObject({ status: "succeeded", exit: "delivered", count: 3 });
      expect(waiting.runs[0]).toMatchObject({ status: "waiting", activeChild: { seq: 2 } });
      expect(waiting.steps).toMatchObject([{ seq: 2, parentSeq: 1 }, { seq: 1, childSeq: 2 }]);
    });
    // A returned frame is still addressable in both directions.
    expect(store.runs(actor, run.id).steps).toMatchObject([
      { seq: 3, parentSeq: 1 }, { seq: 2, parentSeq: 1 }, { seq: 1, childSeq: 2 },
    ]);
    expect(store.runs(actor, run.id).steps?.map((s) => [s.node, s.status])).toEqual([
      ["sign", "succeeded"], ["ci", "succeeded"], ["child", "succeeded"],
    ]);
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
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("workflow-starters-");
  const db = StateDb.open(dbPath);
  let terminal = Promise.withResolvers<WorkflowRun>();
  class ObservedStore extends WorkflowGraphStore {
    override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
      super.save(run, ...steps);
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
  const pr = {
    provider: "github.com" as const, org: "test", repo: "project", number: 7, url: "canonical",
    headSha: "a".repeat(40), baseRefName: "feature", headRefName: "stack", state: "passing" as const,
  };
  const git = vi.fn(async () => ({ dirtyFiles: 0, unpushedCommits: 0, baseBehindCommitCount: 1, baseBranch: "origin/feature" }));
  let incorrect = false;
  let pushed = false;
  let grant = false;
  const approve = vi.fn(async () => "approved" as const);
  const host = {
    resolveThreadFileAccessRoots: async () => [tempDir],
    resolveThreadWorkspaceCwd: async () => tempDir,
    resolveAgentCallerExecutionMode: async () => mode,
    getThreadAgentMetadata: async () => ({}),
    workflowGitState: git,
    workflowApproval: approve,
    promptTemplateOwner: async () => ({ service: new PromptTemplateService(tempDir) }),
    callScriptTool: async (_actor: unknown, tool: string) => {
      tools.push(tool);
      if (tool === "read_ci_job_log") return { log: { failureExcerpts: ["failure"], next: null } };
      if (tool === "decisions_invoke") return { answers: [{ choice }] };
      return { ok: true };
    },
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    workflowReview: async (_actor: unknown, base: string, _signal: AbortSignal, target: unknown) => {
      expect(base).toBe("origin/feature");
      expect(target).toEqual({ prUrl: pr.url, headSha: pr.headSha, baseRefName: pr.baseRefName });
      const findings = reviews++ === 0 ? [{ title: "Fix me" }] : [];
      emit("item/completed", { threadId: actor.threadId, turnId: "review",
        item: { type: "exitedReviewMode", data: {
          context: { pullRequestSnapshot: { headCommit: pr.headSha, pullRequest: { url: pr.url, baseRefName: pr.baseRefName } } },
          reviewOutput: { findings, overall_correctness: incorrect ? "patch is incorrect" : "patch is correct" },
        } } });
      if (pushed) pr.headSha = "b".repeat(40);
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
  const observe = vi.fn(async () => ({ state: "satisfied" as const, pr: { ...pr } }));
  const service = new WorkflowService(host, observe, () => grant, canonicalize, store, new ScriptService(host, scripts));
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
    expect(git).toHaveBeenCalledWith(actor.backend, actor.threadId, pr);
    expect(reviews).toBe(2);
    expect(db.raw.prepare(`SELECT units FROM automation_savings WHERE kind = 'workflow'
      AND backend = ? AND thread_id = 'child' AND turn_id = 'review'`).all(actor.backend))
      .toEqual([{ units: 1 }, { units: 1 }]);
    incorrect = true;
    expect(await run("pr-ready-to-merge", { prUrl: "fixture" })).toMatchObject({ status: "failed" });
    incorrect = false;
    pushed = true;
    expect(await run("pr-ready-to-merge", { prUrl: "fixture" })).toMatchObject({ status: "failed" });
    pushed = false;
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
    expect(approve).not.toHaveBeenCalled();
    const factory = { ...gate, id: "authority", slug: "authority", nodes: [{ ...gate.nodes[1], authority: "factory" }],
      edges: gate.edges.slice(1) };
    expect((await call("workflow_upsert", { graph: factory })).isError).toBeFalsy();
    grant = true;
    approve.mockImplementationOnce(async () => { grant = false; return "approved"; });
    expect(await run("authority", { private: "value" })).toMatchObject({ status: "failed" });
    expect(approve).toHaveBeenCalledTimes(1);
    grant = true;
    expect(await run("authority", { private: "value" })).toMatchObject({ exit: "done" });
    expect(approve).toHaveBeenCalledTimes(2);
    const wait = { ...gate, slug: "timer", id: "timer", nodes: [
      { id: "timer", type: "wait", when: "timer", delayMs: 30000, timeoutMs: 60000 },
    ], edges: [{ from: "timer", port: "ok", exit: "done" }] };
    expect((await call("workflow_upsert", { graph: wait })).isError).toBeFalsy();
    terminal = Promise.withResolvers<WorkflowRun>();
    const start = await call("workflow_trigger", { slug: "timer", input: { private: "value" } });
    const runId = start.structuredContent?.id;
    const cancel = await measureSqliteWrites(async () => {
      expect((await call("workflow_cancel", { runId })).isError).toBeFalsy();
      expect((await terminal.promise).status).toBe("cancelled");
    });
    expectSqliteWriteBudget({ scenario: "workflow-cancel", note: "Cancel a waiting run and close its active steps", writes: cancel.writes });
    terminal = Promise.withResolvers<WorkflowRun>();
    const retry = await call("workflow_retry", { runId });
    expect(retry.structuredContent?.id).not.toBe(runId);
    const retryId = String(retry.structuredContent?.id);
    vi.spyOn(store, "write").mockImplementationOnce(() => { throw new Error("Disk full"); });
    const failed = await measureSqliteWrites(async () => {
      expect((await call("workflow_cancel", { runId: retryId })).isError).toBeFalsy();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(store.load(actor, retryId)).toMatchObject({ status: "failed", error: "persistence_failed" });
      expect(store.runs(actor, retryId).steps?.map((s) => s.status)).toEqual(["failed"]);
    });
    expectSqliteWriteBudget({ scenario: "workflow-write-failure", note: "Fence a failed checkpoint without writing a file", writes: failed.writes });
    const restarted = await call("workflow_retry", { runId: retryId });
    expect(restarted.isError).toBeFalsy();
    const restartedId = String(restarted.structuredContent?.id);
    vi.spyOn(store, "write").mockImplementationOnce(() => { throw new Error("Disk full"); });
    vi.spyOn(store, "failActive").mockImplementationOnce(() => { throw new Error("SQLite unavailable"); });
    expect((await call("workflow_cancel", { runId: restartedId })).isError).toBeFalsy();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(store.runs(actor, restartedId).runs[0]?.status).toBe("waiting");
    const setup = { slug: "timer", version: 1, revision: 0 };
    const dry = await measureSqliteWrites(async () => {
      await service.desktop({ operation: "workflow_setup", actor, args: {
        ...setup, action: "preview", sample: { eventName: "webhook", payload: {} }, triggers: [],
      } });
    });
    expectSqliteWriteBudget({ scenario: "workflow-catalog-preview", note: "Desktop preview of an unsaved rule and sample", writes: dry.writes });
    expect(store.runs(actor, restartedId).runs[0]?.status).toBe("waiting");
    expect((await call("workflow_setup", { ...setup, action: "patch", values: {} })).isError).toBeFalsy();
    expect(store.runs(actor, restartedId).runs[0]?.status).toBe("failed");
    expect(store.recover(() => false)).toEqual([]);
    mode = "default";
    expect((await call("workflow_trigger", { slug: "ci-red-triage-and-fix", input })).isError).toBe(true);
    expect((await call("workflow_upsert", { graph: gate })).isError).toBe(true);
    expect((await call("workflow_list", {})).isError).toBeFalsy();
  } finally {
    service.stop();
    vi.unstubAllEnvs();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("recovers healthy runs after a missing checkpoint and reclaims replaced outputs only after commit", async () => {
  const { dbPath, tempDir } = createTempStateDb("workflow-recovery-");
  const db = StateDb.open(dbPath);
  const dir = path.join(tempDir, "graphs");
  const store = new WorkflowGraphStore(db, dir, [gate]);
  const engine = new WorkflowEngine(store, {
    now: () => 1, action: async () => ({}), sleep: async () => {}, gate: async () => "ok",
  });
  try {
    const broken = engine.create(gate, { private: "broken" }, actor);
    const healthy = engine.create(gate, { private: "healthy" }, actor);
    const stale = structuredClone(healthy);
    const output = store.write("large");
    healthy.frames[0]!.outputs.check = output;
    store.save(healthy);
    expect(() => store.save(stale)).toThrow("Stale");
    expect(store.read(output)).toBe("large");
    healthy.frames[0]!.outputs.check = store.write("replacement");
    store.save(healthy);
    const child = { ...healthy.frames[0]!, input: store.write("child"), outputs: { child: store.write("nested") } };
    healthy.frames.push(child);
    store.save(healthy);
    healthy.frames.pop();
    store.save(healthy);
    expect(fs.existsSync(path.join(dir, child.input))).toBe(false);
    expect(fs.existsSync(path.join(dir, child.outputs.child))).toBe(false);
    const row = db.raw.prepare("SELECT checkpoint FROM workflow_graph_runs WHERE id = ?").get(broken.id) as { checkpoint: string };
    fs.unlinkSync(path.join(dir, row.checkpoint));
    expect(store.recover(() => false).map((r) => r.id)).toEqual([healthy.id]);
    expect(store.runs(actor, broken.id).runs[0]).toMatchObject({ status: "failed", error: "checkpoint_unavailable" });
    expect(fs.existsSync(path.join(dir, output))).toBe(false);
    vi.spyOn(store, "read").mockImplementationOnce(() => {
      store.save(healthy);
      throw new Error("Superseded");
    });
    const report = vi.fn();
    expect(store.recover(() => false, report)).toEqual([]);
    expect(report).not.toHaveBeenCalled();
    expect(store.recover(() => false)).toEqual([healthy]);
    const invalid = db.raw.prepare("SELECT checkpoint FROM workflow_graph_runs WHERE id = ?").get(healthy.id) as { checkpoint: string };
    fs.writeFileSync(path.join(dir, invalid.checkpoint), "{}");
    expect(store.recover(() => false, report)).toEqual([]);
    expect(report).toHaveBeenCalledWith(healthy.id, healthy.revision, false);
    expect(store.runs(actor, healthy.id).runs[0]?.error).toBe("checkpoint_unavailable");
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it.each(["completed", "interrupted", "cancelled", "ci_passed"] as const)("uses live %s evidence without trusting a stale history read", async (outcome) => {
  const when = outcome === "ci_passed" ? outcome : "turn_completed";
  const { dbPath, tempDir } = createTempStateDb("workflow-events-");
  const db = StateDb.open(dbPath);
  const done = Promise.withResolvers<WorkflowRun>();
  class TestStore extends WorkflowGraphStore {
    override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
      super.save(run, ...steps);
      if (run.status === "succeeded" || run.status === "failed") done.resolve(run);
    }
  }
  const graph: WorkflowGraph = {
    ...gate, nodes: [{ id: "event", type: "wait", when, timeoutMs: 1000,
      ...(when === "turn_completed" ? { turnId: "pinned" } : { prUrl: "alias" }) }],
    edges: [{ from: "event", port: "ok", exit: "done" }],
  };
  const store = new TestStore(db, path.join(tempDir, "graphs"), [graph]);
  const subscribed = Promise.withResolvers<(event: AgentEvent) => void>();
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({}),
    onEvent: (listener: (event: AgentEvent) => void) => {
      subscribed.resolve(listener);
      return () => {};
    },
  } as unknown as DesktopBackendRegistry;
  let observed = false;
  const observe = vi.fn(async () => ({ state: observed ? "satisfied" as const : "waiting" as const }));
  const service = new WorkflowService(host, observe, () => false, canonicalize, store, {} as ScriptService);
  try {
    await service.handle("workflow_trigger", { slug: graph.slug, input: { private: "data" } }, { ...actor, transport: "mcp" });
    const emit = await subscribed.promise;
    if (when === "ci_passed") {
      emit({ backend: actor.backend, notification: {
        method: "pullRequest/status/updated", params: { pr: { url: "unrelated" } },
      } } as AgentEvent);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(observe).toHaveBeenCalledTimes(1);
    }
    observed = when === "ci_passed";
    emit({ backend: actor.backend, notification: when === "ci_passed"
      ? { method: "pullRequest/status/updated", params: { pr: { url: "canonical" } } }
      : { method: "turn/completed", params: { threadId: actor.threadId, turnId: "pinned",
        turn: { id: "pinned", status: outcome, output: [] } } } } as AgentEvent);
    const success = outcome === "completed" || outcome === "ci_passed";
    expect(await done.promise).toMatchObject(success ? { exit: "done" } : { status: "failed", error: "step_failed" });
    if (when === "turn_completed") expect(observe).toHaveBeenCalledTimes(1);
  } finally {
    service.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it.each(["passing", "failing", "conflicting"] as const)("requires a matching checkout before accepting %s CI evidence", async (state) => {
  const pr = {
    provider: "github.com" as const, org: "test", repo: "project", number: 7, url: "canonical", headSha: "old",
    state: state === "conflicting" ? "passing" as const : state,
    ...(state === "conflicting" ? { mergeState: "conflicting" as const } : {}),
  };
  const observe = (headOid: string) => observeWorkflowCondition(actor,
    { type: "wait", when: "ci_passed", workspaceHead: true, prUrl: "alias" },
    async () => ({ turns: [], prs: [{ pr, fetchedAt: Date.now() }] }),
    canonicalize, async () => ({ headOid, dirty: false }));
  expect((await observe("new")).state).toBe("waiting");
  expect((await observe("old")).state).toBe(state === "passing" ? "satisfied" : "failed");
});

it("forks a pinned failed step once, keeping child outputs, receipts and admission authority separate", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("workflow-retry-");
  const db = StateDb.open(dbPath);
  const terminal = Promise.withResolvers<WorkflowRun>();
  let watched: string | undefined;
  class ObservedStore extends WorkflowGraphStore {
    override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
      super.save(run, ...steps);
      if (watched && run.retryOf === watched && ["succeeded", "failed"].includes(run.status)) terminal.resolve(run);
    }
  }
  const store = new ObservedStore(db, path.join(tempDir, "graphs"), []);
  const child: WorkflowGraph = {
    ...gate, nodes: [
      { id: "ci", type: "tool", name: "inspect", args: { value: "$input.private" }, timeoutMs: 1000 },
      gate.nodes[1]!,
      { id: "finish", type: "tool", name: "report", args: { value: "$nodes.ci.value" }, timeoutMs: 1000 },
    ],
    edges: [gate.edges[0]!, { from: "sign", port: "approved", to: "finish" }, gate.edges[2]!,
      { from: "finish", port: "ok", exit: "done" }],
    limits: { maxIterations: 1, maxStepsPerRun: 3 },
  };
  const graph: WorkflowGraph = {
    ...gate, slug: "root", id: "root", limits: { maxIterations: 1, maxStepsPerRun: 4 },
    nodes: [{ type: "sub_workflow", id: "inner", slug: child.slug, version: 1, args: { private: "$input.private" }, timeoutMs: 5000 }],
    edges: [{ from: "inner", port: "ok", exit: "done" }],
  };
  const calls: unknown[] = [];
  let allowed = false;
  const owner = new WorkflowService({
    getThreadAgentMetadata: async () => ({}),
    resolveAgentCallerExecutionMode: async () => allowed ? "full-access" : "read-only",
    workflowApproval: async () => "approved",
    callScriptTool: async (_actor: unknown, name: string, args: unknown) => { calls.push([name, args]); return {}; },
  } as unknown as DesktopBackendRegistry, async () => ({ state: "satisfied" }), () => false, String, store, {} as ScriptService);
  try {
    store.publish(child);
    store.publish(graph);
    const engine = new WorkflowEngine(store, {
      now: () => 0, sleep: async () => new Promise<void>(() => {}),
      gate: async () => { throw new Error("operator offline"); },
      action: async (_, args, _signal, admitted) => { admitted(actor); return args; },
    });
    const source = engine.create(graph, { private: "PRIVATE BODY" }, actor, {}, { setupRevision: 7 });
    await engine.drive(source);
    store.publish({ ...child, version: 2 });
    store.publish({ ...graph, version: 2 });
    const prior = store.runs(actor, source.id);
    expect(prior.runs[0]).toMatchObject({ failedStepRetry: true, activeChild: { slug: "gate", version: 1, node: "sign" } });
    const middle = engine.retry(store.load(actor, source.id), actor, "failed_step");
    expect((await engine.drive(middle)).status).toBe("failed");
    watched = middle.id;
    const stale = store.load(actor, middle.id);
    const retry = () => owner.handle("workflow_retry", { runId: middle.id, from: "failed_step" }, { ...actor, transport: "mcp" });
    await expect(retry()).rejects.toThrow("full-access");
    allowed = true;
    const { writes } = await measureSqliteWrites(async () => {
      expect(await retry()).toMatchObject({ version: 1, setupRevision: 7, retryOf: middle.id, retryFrom: "failed_step" });
      expect(await terminal.promise).toMatchObject({ status: "succeeded", count: 4 });
    });
    expect(calls).toEqual([["report", { value: "PRIVATE BODY" }]]);
    const attempt = await terminal.promise;
    const result = store.runs(actor, attempt.id);
    expect(store.runs(actor, source.id).retries).toEqual([{ id: middle.id, status: "failed" }]);
    expect(store.runs(actor, middle.id).retries).toEqual([{ id: attempt.id, status: "succeeded" }]);
    expect(result.runs[0]).toMatchObject({ retryOf: middle.id, attempt: 3 });
    expect(store.runs({ ...actor, threadId: "other" }, middle.id)).toEqual({ runs: [] });
    expect(result.steps?.map(s => [s.node, s.status])).toEqual([
      ["finish", "succeeded"], ["sign", "succeeded"], ["ci", "succeeded"], ["inner", "succeeded"],
    ]);
    expect(store.savings().workflowReceipts(attempt.id).map(event => event.id)).toEqual(["workflow:" + attempt.id + ":4:0"]);
    expect(result.steps?.find(step => step.node === "ci")?.accounting?.[0]?.turn).toEqual(actor);
    expect(() => engine.retry(stale, actor, "failed_step")).toThrow();
    expect(store.runs(actor, source.id).steps).toEqual(prior.steps);
    // Pricing may arrive after multiple attempts. Only the admission owns it.
    db.raw.prepare("UPDATE automation_savings SET measured = ? WHERE run_id = ?").run(1234, source.id);
    const priced = store.runs(actor, attempt.id);
    expect(priced.steps?.find(step => step.node === "ci")).toMatchObject({
      replayedFrom: source.id, accounting: [{ turn: actor, measuredMicros: 1234 }],
    });
    expect(priced.spend).toEqual(result.spend);
    expect(store.read(store.load(actor, source.id).frames[1]!.outputs.ci!)).toEqual({ value: "PRIVATE BODY" });
    expect(JSON.stringify(result)).not.toContain("PRIVATE BODY");
    expectSqliteWriteBudget({ scenario: "workflow-retry-step", note: "Resume nested approval, consume child output and exit", writes });
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it("reclaims rolled-back outputs and replays a durable child result through a second disk failure", async () => {
  const { dbPath, tempDir } = createTempStateDb("workflow-double-failure-");
  const dir = path.join(tempDir, "graphs");
  const graph: WorkflowGraph = {
    ...gate, inputs: {},
    nodes: [
      { id: "work", type: "tool", name: "inspect", timeoutMs: 1000 },
      { id: "finish", type: "tool", name: "report", args: { value: "$nodes.work.value" }, timeoutMs: 1000 },
    ],
    edges: [{ from: "work", port: "ok", to: "finish" }, { from: "finish", port: "ok", exit: "done" }],
  };
  let db = StateDb.open(dbPath);
  let store = new WorkflowGraphStore(db, dir, [graph]);
  const calls: unknown[] = [];
  const engine = () => new WorkflowEngine(store, {
    now: () => 0, sleep: async () => new Promise<void>(() => {}), gate: async () => "ok",
    action: async (_, args, _signal, admitted, step) => {
      calls.push([step.node, args]);
      if (step.node === "work") admitted(actor);
      return { value: 42 };
    },
  });
  try {
    const first = engine();
    const source = first.create(graph, {}, actor);
    db.raw.exec(`CREATE TEMP TRIGGER fail_transition BEFORE INSERT ON workflow_graph_steps
      WHEN NEW.status = 'succeeded' BEGIN SELECT RAISE(ABORT, 'transaction failed'); END`);
    expect(await first.drive(source)).toMatchObject({ status: "failed", failedStepRetry: true });
    db.raw.exec("DROP TRIGGER fail_transition");
    const row = db.raw.prepare("SELECT checkpoint FROM workflow_graph_runs WHERE id = ?").get(source.id) as { checkpoint: string };
    const leaf = source.frames[0]!;
    expect.soft(fs.readdirSync(dir).sort()).toEqual([row.checkpoint, leaf.input, leaf.returned!].sort());
    const second = engine();
    const replay = second.retry(store.load(actor, source.id), actor, "failed_step");
    const fault = vi.spyOn(store, "write").mockImplementation(() => { throw new Error("disk full"); });
    await expect(second.drive(replay)).rejects.toThrow("disk full");
    expect(fault).toHaveBeenCalledTimes(2);
    fault.mockRestore();
    expect(store.failActive(replay.id, replay.revision, "persistence_failed")).toBe(true);
    db.close();
    db = StateDb.open(dbPath);
    store = new WorkflowGraphStore(db, dir, [graph]);
    expect(store.runs(actor, replay.id).runs[0]).toMatchObject({ error: "persistence_failed", failedStepRetry: true });
    const third = engine();
    const final = third.retry(store.load(actor, replay.id), actor, "failed_step");
    expect(await third.drive(final)).toMatchObject({ status: "succeeded", count: 2 });
    expect(calls).toEqual([["work", {}], ["finish", { value: 42 }]]);
    expect(store.savings().workflowReceipts(replay.id)).toEqual([]);
    expect(store.runs(actor, final.id).steps?.find(step => step.node === "work")?.replayedFrom).toBe(source.id);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
