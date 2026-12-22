import { createHash } from "node:crypto";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { WorkflowRun, WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { AssignedMemory } from "../assigned-agents/assigned-memory";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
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
    const guide = await service.upsert({ name: "guide", body: "Plan {{count}} for {{thread.id}}" });
    const work = await service.upsert({ name: "work", body: "Implement {{count}}" });
    const listeners = new Set<(event: AgentEvent) => void>();
    let turn = 0;
    let mode = "full-access";
    const startTurn = vi.fn(async ({ backend, threadId }: typeof actor) => {
      const turnId = String(++turn);
      for (const listener of listeners) {
        for (const [id, text] of [[turnId, "Progress"], [turnId, "PRIVATE ANSWER"], ["other", "Wrong turn"]]) {
          listener({ backend, notification: { method: "item/completed", params: {
            threadId, turnId: id, item: { type: "agentMessage", id: "answer", text },
          } } } as AgentEvent);
        }
      }
      for (const listener of listeners) listener({ backend, notification: {
        method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed" } },
      } } as AgentEvent);
      return { backend, threadId, turnId };
    });
    const host = {
      buildAgentMessageOrigin: async () => ({ kind: "agent", sourceThread: {
        backend: actor.backend, threadId: actor.threadId, turnId: actor.turnId, title: "Project",
      } }),
      startAutomationHeadlessTurn: async ({ automationRunId, persistWorkflowTurn }: { automationRunId: string; persistWorkflowTurn?: true }) => {
        expect(persistWorkflowTurn).toBe(true);
        for (const listener of listeners) listener({ backend: "codex", notification: {
          method: "thread/turnQueue/updated", params: {
            automationRunId, status: "terminal", terminalStatus: "turn/completed", turnId: "inline",
          },
        } } as AgentEvent);
        return { headlessThreadId: "temporary", turnId: "inline" };
      },
      getCachedThreadSummary: () => ({ projectKey: "demo", title: "Project" }),
      committedHandoffDirectory: async () => undefined,
      getCachedNavigationThread: () => ({ projectKey: "demo", linkedDirectories: [] }),
      resolveAgentCallerExecutionMode: async () => mode,
      getThreadAgentMetadata: async () => ({}),
      promptTemplateOwner: async () => ({ service }), turnRouting: {},
      resolveThreadWorkspaceCwd: async () => tempDir,
      getActiveTurnForThread: () => undefined, getThreadInfo: () => undefined,
      isThreadActiveForService: vi.fn(async () => true),
      interruptTurn: vi.fn(async () => undefined),
      startThread: vi.fn(async () => ({ backend: "codex", threadId: "persistent" })),
      startAssignedTurn: startTurn, onEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as DesktopBackendRegistry;
    host.assignedAgents = new DesktopAssignedAgents(host, store);
    let finished = Promise.withResolvers<WorkflowRun>();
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
    const receipts = (run: WorkflowRun) => db.raw.prepare(`
      SELECT thread_id, turn_id, units FROM automation_savings WHERE kind='workflow' AND run_id=?
    `).all(run.id);
    const measure = async (scenario: string, note: string, work: () => Promise<void>) => {
      const { writes } = await measureSqliteWrites(work);
      expectSqliteWriteBudget({ scenario, note, writes });
    };
    await measure("assigned-upsert", "Register one profile singleton", async () => {
      expect((await call("assigned_agent_upsert", role)).structuredContent).toMatchObject({ slug: "lead" });
    });
    const request = { slug: "lead", task: "PRIVATE BODY", vars: { count: 3 } };
    mode = "default";
    await measure("assigned-refusal", "Refuse a queued request before starting a thread", async () => {
      expect((await call("assigned_agent_dispatch", request)).isError).toBe(true);
    });
    mode = "full-access";
    expect((await call("assigned_agent_dispatch", { ...request, sandbox: "danger-full-access" })).isError).toBe(true);
    await measure("assigned-first", "Admit, restrict, bind and complete the first role turn", async () => {
      const first = await call("assigned_agent_dispatch", request);
      expect.soft(first.structuredContent).toMatchObject({ threadId: "persistent", turnId: "1", text: "PRIVATE ANSWER" });
    });
    expect.soft(startTurn.mock.calls[0]).toMatchObject([{
      messageOrigin: { kind: "agent", sourceThread: { threadId: "manager", turnId: "owner" } },
    }, "agent"]);
    expect(startTurn.mock.calls[0]![0]).toMatchObject({
      input: [{ text: "Plan 3 for manager\n\nPRIVATE BODY" }], routing: { callerKind: "assigned_agent", role: "lead" },
    });
    await measure("assigned-reuse", "Queue and complete a second turn on the same thread", async () => {
      expect((await call("assigned_agent_dispatch", request)).isError).toBeFalsy();
    });
    graphs.publish({
      id: "test", slug: "test", version: 1, inputs: {}, limits: { maxStepsPerRun: 2, maxIterations: 1 },
      nodes: [
        { type: "agent_turn", id: "step", template: "work", target: { agent: "lead" },
          timeoutMs: 60000, vars: { count: 4 }, costUsd: 1 },
        { type: "match", id: "answer", path: "nodes.step.text", op: "eq", value: "PRIVATE ANSWER", timeoutMs: 60000 },
      ],
      edges: [
        { from: "step", port: "ok", to: "answer" },
        { from: "answer", port: "true", exit: "done" },
        { from: "answer", port: "false", exit: "missing" },
      ],
    });
    expect((await call("workflow_trigger", { slug: "test", input: {} })).isError).toBeFalsy();
    expect.soft(await finished.promise).toMatchObject({ status: "succeeded", exit: "done" });
    expect.soft(receipts(await finished.promise)).toEqual([{ thread_id: "persistent", turn_id: "3", units: 1 }]);
    expect(graphs.runs(actor, (await finished.promise).id).steps?.find(s => s.node === "step")?.prompts).toEqual([{
      selections: [
        { key: "work", scope: "global", version: work.version },
        { key: "guide", scope: "global", version: guide.version },
      ],
      itemIndex: 0,
      digest: createHash("sha256").update("Plan 4 for manager\n\nImplement 4").digest("hex"),
    }]);
    expect.soft(startTurn.mock.calls[2]).toMatchObject([{
      messageOrigin: { kind: "agent", sourceThread: { threadId: "manager" } },
    }, "automation"]);
    expect(startTurn.mock.calls[2]![0]).toMatchObject({
      input: [{ text: "Plan 4 for manager\n\nImplement 4" }], routing: { callerKind: "workflow", role: "lead" },
    });
    expect(host.startThread).toHaveBeenCalledTimes(1);
    expect.soft(host.isThreadActiveForService).toHaveBeenCalledWith({ backend: "codex", threadId: "persistent" }, "assigned");
    expect(listeners.size).toBe(0);
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM task_edges").all())).not.toContain("PRIVATE BODY");
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM task_edges").all())).not.toContain("PRIVATE ANSWER");
    const overlay = new SqliteOverlayStore(db);
    const handoff = await measureSqliteWrites(async () => {
      await overlay.setThreadHandoffOrigin({
        backend: "codex", threadId: "child", handoffOrigin: {
          sourceBackend: "codex", sourceThreadId: "persistent", sourceTurnId: "2", taskTitle: "Review", createdAt: 1,
          seedMode: "clean", groupingMode: "none",
          workspace: { mode: "same", cwd: tempDir, git: { kind: "git_local", worktreeCreationAvailable: true } },
        },
      });
    });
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
      const worker = { backend: "codex" as const, threadId: "persistent" };
      const latest = host.assignedAgents!.lineage(worker, {});
      expect.soft(latest).toMatchObject({
        tasks: 1, totalCostMicros: 300000, ancestors: [{ threadRef: { threadId: "manager" } }],
        root: { turnId: "3", workflow: { slug: "test", nodeId: "step", status: "succeeded", exit: "done" } },
        runs: [{ slug: "test", tasks: 1, costMicros: 300000 }],
      });
      const second = host.assignedAgents!.lineage(worker, { lineageFocus: { ...worker, turnId: "2" } });
      expect.soft(second).toMatchObject({ tasks: 2, totalCostMicros: 200000, root: { turnId: "2" } });
      expect(second.turns).toMatchObject([{ turnId: "3", tasks: 1 }, { turnId: "2", tasks: 2 }, { turnId: "1", tasks: 1 }]);
      const all = host.assignedAgents!.lineage(worker, { lineageFocus: worker });
      expect(all).toMatchObject({ tasks: 5, agents: 2, root: { children: [
        { turnId: "1", children: [] }, { turnId: "2", children: [{ title: "Review" }] }, { turnId: "3", children: [] },
      ] } });
      // A singleton asking about its own thread must see the same work,
      // including known turn charges before a thread summary is available.
      const self = await router.handleMcpToolCall({ ...actor, ...worker, tool: "task_lineage_get", args: {} });
      expect.soft(self.structuredContent).toMatchObject({
        tasks: 5, agents: 2, totalCostMicros: 600000, partial: true,
        root: { children: [{ turnId: "1" }, { turnId: "2" }, { turnId: "3" }] },
      });
      expect(self.structuredContent).not.toHaveProperty("ancestors");
      expect(self.structuredContent).not.toHaveProperty("turns");
      expect(self.structuredContent).toHaveProperty("root.children", expect.not.arrayContaining([
        expect.objectContaining({ startedByLabel: expect.any(String) }),
      ]));
      const fromChild = host.assignedAgents!.lineage({ backend: "codex", threadId: "child" }, {});
      expect.soft(fromChild).toMatchObject({
        tasks: 1, ancestors: [{ threadRef: { threadId: "manager" } }, { turnId: "2", roleSlug: "lead" }],
      });
      expect.soft((await call("task_lineage_get", { turnId: "owner", limit: 2 })).structuredContent)
        .toMatchObject({ totalCostMicros: 600000, truncated: true });
      expect((await call("task_lineage_get", { threadId: "persistent" })).isError).toBe(true);
    });
    graphs.publish({
      id: "inline", slug: "inline", version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
      nodes: [{ type: "agent_turn", id: "step", template: "work", role: "writer", backend: "codex",
        model: "test", reasoningEffort: "low", timeoutMs: 60000, vars: { count: 1 }, costUsd: 1 }],
      edges: [{ from: "step", port: "ok", exit: "done" }],
    });
    finished = Promise.withResolvers<WorkflowRun>();
    await measure("assigned-workflow", "Trigger a one-step inline workflow through terminal lineage and run checkpoints", async () => {
      expect((await call("workflow_trigger", { slug: "inline", input: {} })).isError).toBeFalsy();
      expect(await finished.promise).toMatchObject({ status: "succeeded" });
      expect.soft(receipts(await finished.promise)).toEqual([{ thread_id: "temporary", turn_id: "inline", units: 1 }]);
      const inline = host.assignedAgents!.lineage(actor).root.children.find((node) => node.threadRef.threadId === "temporary");
      expect.soft(inline).toMatchObject({ status: "completed", navigable: true,
        workflow: { slug: "inline", nodeId: "step", status: "succeeded", taskId: expect.any(String), iteration: 1, itemIndex: 0 } });
    });
    expectSqliteWriteBudget({
      scenario: "assigned-handoff", note: "Record an ordinary handoff and its parent lookup in one overlay commit", writes: handoff.writes,
    });
    graphs.publish({
      id: "expire", slug: "expire", version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
      nodes: [{ type: "agent_turn", id: "step", template: "work", role: "writer", backend: "codex",
        model: "test", reasoningEffort: "low", timeoutMs: 250, vars: { count: 1 }, costUsd: 1 }],
      edges: [{ from: "step", port: "ok", exit: "done" }],
    });
    const started = Promise.withResolvers<void>();
    Object.assign(host, { startAutomationHeadlessTurn: async () => {
      started.resolve();
      return { headlessThreadId: "slow", turnId: "expired" };
    } });
    finished = Promise.withResolvers<WorkflowRun>();
    expect((await call("workflow_trigger", { slug: "expire", input: {} })).isError).toBeFalsy();
    await started.promise;
    expect(await finished.promise).toMatchObject({ status: "failed", error: "timeout" });
    expect.soft(receipts(await finished.promise)).toEqual([{ thread_id: "slow", turn_id: "expired", units: 0 }]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const expired = host.assignedAgents!.lineage(actor);
    expect.soft(expired.root.children.find((node) => node.threadRef.threadId === "slow"))
      .toMatchObject({ phase: "failed", error: "The step reached its time limit." });
    expect.soft(expired.failed).toBe(1);
    await measure("assigned-delete", "Forget role, retaining lineage and thread restrictions", async () => {
      expect((await call("assigned_agent_delete", { slug: "lead", scope: "profile" })).structuredContent).toEqual({ deleted: true });
    });
    const persona = { ...role, scope: "project", mode: "isolated", projectKey: "directory:demo" };
    expect((await call("assigned_agent_upsert", persona)).isError).toBeFalsy();
    expect((await call("assigned_agent_get", { slug: "lead" })).structuredContent).toMatchObject(persona);
    expect((await call("assigned_agent_get", { slug: "lead", scope: "profile" })).isError).toBe(true);
    vi.mocked(host.startThread).mockResolvedValueOnce({ backend: "codex", threadId: "review", executionMode: "full-access" });
    await measure("assigned-isolated", "Restrict a fresh persona and record one task", async () => {
      expect((await call("assigned_agent_dispatch", request)).structuredContent).toMatchObject({ threadId: "review" });
    });
    expect(store.tools({ backend: "codex", threadId: "review" })).toEqual(["tool_search"]);
    vi.mocked(host.startThread).mockResolvedValueOnce({ backend: "codex", threadId: "limited", executionMode: "full-access" });
    startTurn.mockImplementationOnce(async ({ backend, threadId }) => {
      const turnId = "rate-limited";
      for (const listener of listeners) listener({ backend, notification: {
        method: "turn/failed", params: { threadId, turnId, turn: {
          id: turnId, status: "failed", error: { httpStatusCode: 429, message: "SENSITIVE DETAILS" },
        } },
      } } as AgentEvent);
      return { backend, threadId, turnId };
    });
    expect((await call("assigned_agent_dispatch", request)).isError).toBe(true);
    expect(host.assignedAgents!.lineage({ backend: "codex", threadId: "limited" }, {})).toMatchObject({
      failed: 1, root: { phase: "failed", error: "The provider reached its usage limit." },
    });
    expect(JSON.stringify(db.raw.prepare("SELECT * FROM task_edges").all())).not.toContain("SENSITIVE DETAILS");
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it("preserves a singleton across profile reopens and fences mutation behind other owners' tickets", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("assigned-reopen-");
  let first = StateDb.open(dbPath);
  const second = StateDb.open(dbPath);
  try {
    const left = new AssignedAgentStore(first, () => true);
    const right = new AssignedAgentStore(second, () => true);
    const lead = left.upsert({ ...role, toolAllowlist: [] });
    const a = left.enqueue(lead.id);
    const b = right.enqueue(lead.id);
    expect(right.first(lead.id, b)).toBe(false);
    expect(() => right.delete(lead)).toThrow("pending");
    const ref = { backend: "codex", threadId: "one" } as const;
    left.bind(lead, ref);
    left.release(a);
    expect(right.first(lead.id, b)).toBe(true);
    right.release(b);
    first.close();
    first = StateDb.open(dbPath);
    const reopened = new AssignedAgentStore(first, (pid) => pid === process.pid);
    expect(reopened.get("lead")?.activeSingletonThreadRef).toEqual(ref);
    for (let i = 0; i < 100; i++) right.enqueue(lead.id);
    second.raw.prepare("UPDATE assigned_waiters SET pid=0").run();
    const last = reopened.enqueue(lead.id);
    const { result, writes } = await measureSqliteWrites(async () => reopened.first(lead.id, last));
    expect(result).toBe(true);
    expect(writes.commits).toBe(1);
    expectSqliteWriteBudget({ scenario: "assigned-waiter-recovery", note: "Retire 100 abandoned tickets before admitting a live owner", writes });
    reopened.release(last);
    expect(reopened.upsert({ ...role, mode: "isolated", toolAllowlist: [] }).activeSingletonThreadRef).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    first.close();
    second.close();
    removeTempStateDbDir(tempDir);
  }
});

it("checks each owner once and retires a dead queue in one statement when editing a role", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("assigned-edit-");
  const db = StateDb.open(dbPath);
  try {
    const alive = vi.fn((pid: number) => pid === process.pid);
    const store = new AssignedAgentStore(db, alive);
    const definition = { ...role, toolAllowlist: [] };
    const lead = store.upsert(definition);
    const other = store.upsert({ ...definition, slug: "other" });
    const unrelated = store.enqueue(other.id);
    db.raw.transaction(() => {
      for (let i = 0; i < 16; i++) store.enqueue(lead.id);
      db.raw.prepare("UPDATE assigned_waiters SET pid=0 WHERE agent=?").run(lead.id);
    })();
    const live = store.enqueue(lead.id);
    const refusal = await measureSqliteWrites(() => {
      expect(() => store.delete(lead)).toThrow("pending");
    });
    expect.soft(alive.mock.calls.length).toBeLessThanOrEqual(2);
    expect.soft(refusal.writes.preparedDmlAttempts).toBe(0);
    store.release(live);
    alive.mockClear();
    const { writes } = await measureSqliteWrites(() => store.upsert({ ...definition, name: "Planner" }));
    expect.soft(alive).toHaveBeenCalledTimes(1);
    expect.soft(writes.statements).toBe(2);
    expect(db.raw.prepare("SELECT ticket FROM assigned_waiters").pluck().all()).toEqual([unrelated]);
    expectSqliteWriteBudget({
      scenario: "assigned-edit-recovery", note: "Edit a role after its owner abandoned 16 tickets", writes,
    });
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it("rejects transitive waits atomically across owners and permits the request after release", () => {
  const { dbPath, tempDir } = createTempStateDb("assigned-cycle-");
  const db = StateDb.open(dbPath);
  const other = StateDb.open(dbPath);
  try {
    const left = new AssignedAgentStore(db, () => true);
    const right = new AssignedAgentStore(other, () => true);
    const [a, b, c] = ["a", "b", "c"].map((slug) => {
      const ref = { backend: "codex" as const, threadId: slug };
      const agent = left.upsert({ ...role, slug, toolAllowlist: [] });
      left.bind(agent, ref);
      return { ...ref, id: agent.id };
    });
    const ab = left.enqueue(b!.id, a!);
    expect(() => right.enqueue(a!.id, b!)).toThrow(/cycle/i);
    const bc = right.enqueue(c!.id, b!);
    expect(() => right.enqueue(a!.id, c!)).toThrow(/cycle/i);
    expect(db.raw.prepare("SELECT COUNT(*) FROM assigned_waiters").pluck().get()).toBe(2);
    left.release(ab);
    right.release(bc);
    right.release(right.enqueue(a!.id, c!));
    const child = { backend: "codex" as const, threadId: "persona", turnId: "work" };
    left.start({ parent: a!, child, agentMode: "isolated", title: "Review", status: "running", startedAt: 1 });
    const cb = right.enqueue(b!.id, child);
    expect(() => left.enqueue(a!.id, b!)).toThrow(/cycle/i);
    left.finish(child, "completed");
    right.release(cb);
    right.release(right.enqueue(a!.id, b!));
  } finally {
    other.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("reconciles abandoned edges once, without changing live tasks or extending interrupted durations", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("assigned-loss-");
  const db = StateDb.open(dbPath);
  try {
    let alive = true;
    const store = new AssignedAgentStore(db, () => alive);
    const child = { backend: "codex" as const, threadId: "orphan", turnId: "one" };
    store.start({ parent: actor, child, title: "Review", startedAt: 1, status: "running" });
    const read = () => store.lineage({ backend: actor.backend, threadId: actor.threadId }, "root", () => ({ status: "idle" }));
    expect(read().root.children[0]?.status).toBe("running");
    alive = false;
    const { writes, result } = await measureSqliteWrites(async () => read());
    expect(result.root.children[0]?.status).toBe("interrupted");
    expectSqliteWriteBudget({ scenario: "assigned-recovery", note: "Reconcile one dead owner's running task on demand", writes });
    const again = await measureSqliteWrites(async () => read());
    expect(again.result.root.children).toEqual(result.root.children);
    expect(again.writes.commits).toBe(0);
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it.each(["interrupt", "persistence", "timeout", "cancel"])("keeps admission until the terminal on %s", async (failure) => {
  const { dbPath, tempDir } = createTempStateDb("assigned-abort-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const agent = store.upsert({ ...role, toolAllowlist: [], instructionsTemplateId: undefined });
    const controller = new AbortController();
    const accepted = Promise.withResolvers<void>();
    const child = { backend: "codex" as const, threadId: "active", turnId: "current" };
    let send: ((event: AgentEvent) => void) | undefined;
    const host = {
      resolveAgentCallerExecutionMode: async () => "full-access", getThreadAgentMetadata: async () => ({}),
      buildAgentMessageOrigin: async () => ({ kind: "agent" }), getCachedThreadSummary: () => undefined,
      committedHandoffDirectory: async () => undefined,
      getCachedNavigationThread: () => undefined, readMemoryThreadSummary: async () => undefined,
      turnRouting: {}, resolveThreadWorkspaceCwd: async () => tempDir,
      startThread: async () => child, startAssignedTurn: async () => child,
      interruptTurn: vi.fn(async () => { throw new Error("Interrupt unavailable"); }),
      onEvent: (listener: (event: AgentEvent) => void) => { send = listener; return () => { send = undefined; }; },
    } as unknown as DesktopBackendRegistry;
    const record = store.start.bind(store);
    vi.spyOn(store, "start").mockImplementation((edge) => {
      accepted.resolve();
      if (failure === "persistence") throw new Error("disk full");
      record(edge);
    });
    const service = new DesktopAssignedAgents(host, store);
    const workflow = failure === "timeout" || failure === "cancel";
    const dispatch = service.dispatch(actor, agent.slug, "Task", {}, workflow ? "workflow" : "assigned_agent", controller.signal);
    const outcome = dispatch.catch((error: unknown) => error);
    await accepted.promise;
    if (failure === "timeout") controller.abort("timeout");
    else if (failure !== "persistence") controller.abort(new Error("cancel"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (failure === "interrupt") {
      expect(host.interruptTurn).toHaveBeenCalledTimes(1);
      expect.soft(service.lineage(actor).root.children[0]?.status).toBe("running");
    }
    expect.soft(send).toBeDefined();
    const peer = store.enqueue(agent.id);
    expect.soft(store.first(agent.id, peer)).toBe(false);
    send?.({ backend: "codex", notification: { method: workflow ? "turn/cancelled" : "turn/completed", params: {
      threadId: child.threadId, turnId: child.turnId, turn: { id: child.turnId, status: workflow ? "cancelled" : "completed" },
    } } } as AgentEvent);
    if (failure === "timeout") {
      expect(await outcome).toBe("timeout");
      expect(service.lineage(actor)).toMatchObject({ failed: 1, root: { children: [
        { phase: "failed", error: "The step reached its time limit." },
      ] } });
    } else {
      expect(await outcome).toMatchObject({ message: expect.stringMatching(failure === "persistence" ? /accepted.*disk full/i : /cancel/) });
      if (failure === "cancel") expect(service.lineage(actor).root.children[0]?.phase).toBe("stopped");
    }
    expect(store.first(agent.id, peer)).toBe(true);
    if (failure === "interrupt") expect(service.lineage(actor).root.children[0]?.status).toBe("completed");
    expect(send).toBeUndefined();
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("counts child charges once, excludes unrelated singleton turns and flags ambiguous helper prices", () => {
  const { dbPath, tempDir } = createTempStateDb("assigned-helpers-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const root = { backend: actor.backend, threadId: actor.threadId };
    const read = () => store.lineage(root, "root", () => ({ status: "idle" }));
    db.raw.prepare(`INSERT INTO thread_pricing_summaries(provider, backend, thread_id, currency, usage_line_count,
      priced_usage_line_count, unpriced_usage_line_count, input_tokens, cached_input_tokens, uncached_input_tokens,
      output_tokens, reasoning_output_tokens, total_tokens, total_cost_micros, updated_at)
      VALUES ('openai','codex','manager','USD',1,1,0,0,0,0,0,0,0,1,1)`).run();
    for (const turnId of ["1", "2"]) {
      store.start({ parent: actor, child: { backend: "codex", threadId: "worker", turnId },
        title: "Task", startedAt: 1, status: "completed" });
    }
    const add = (id: string, thread: string, turn: string | null, cost: number) => {
      db.raw.prepare(`INSERT INTO thread_usage_lines(usage_line_id, backend, thread_id, turn_id, source, scope, status,
        created_at, input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens, reasoning_output_tokens,
        total_tokens, price_status, currency, uncached_input_cost_micros, cached_input_cost_micros, output_cost_micros,
        total_cost_micros, updated_at, parent_thread_id, source_item_id)
        VALUES (?, 'codex', ?, ?, 'test', 'turn', 'final',1,0,0,0,0,0,0,'priced','USD',0,0,0,?,1,?,?)`)
        .run(id, thread, turn, cost, thread === "worker" ? null : "worker", id);
    };
    add("extra", "helper", "1", 40);
    add("second-helper", "helper2", "1", 30);
    expect.soft(read()).toMatchObject({ totalCostMicros: 71, missingPrices: 2, partial: true });
    db.raw.prepare("DELETE FROM thread_usage_lines WHERE usage_line_id='second-helper'").run();
    add("one", "worker", "1", 10);
    add("two", "worker", "2", 20);
    add("third", "worker", "3", 300);
    add("elsewhere", "helper", "3", 500);
    add("monitor", "native", "native-turn", 60);
    db.raw.prepare(`INSERT INTO thread_sub_agents(thread_id, monitor_id, created_at, updated_at, status, card, monitor_thread_id)
      VALUES ('codex:worker', 'monitor', 1, 1, 'completed', ?, 'native')`).run(JSON.stringify({ parentTurnId: "2" }));
    expect.soft(read()).toMatchObject({ totalCostMicros: 131, partial: false });
    add("native-more", "native", "another-turn", 70);
    expect.soft(read()).toMatchObject({ totalCostMicros: 201, partial: false });
    db.raw.prepare(`INSERT INTO thread_pricing_summaries(provider, backend, thread_id, currency, usage_line_count,
      priced_usage_line_count, unpriced_usage_line_count, input_tokens, cached_input_tokens, uncached_input_tokens,
      output_tokens, reasoning_output_tokens, total_tokens, total_cost_micros, updated_at)
      VALUES ('openai','codex','worker','USD',7,7,0,0,0,0,0,0,0,1000,1)`).run();
    const all = store.lineage({ backend: "codex", threadId: "worker" }, "Worker", () => ({ status: "idle" }),
      { includeContext: true });
    expect(all).toMatchObject({ totalCostMicros: 1000, tasks: 3, agents: 1, partial: false,
      root: { costMicros: 800, children: [{ costMicros: 50 }, { costMicros: 150 }] } });
    add("ambiguous", "another", null, 700);
    expect(read()).toMatchObject({ totalCostMicros: 201, partial: true });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("backfills the source turn on old handoffs and follows reassignment without changing the parent thread", () => {
  const { dbPath, tempDir } = createTempStateDb("assigned-backfill-");
  let db = StateDb.open(dbPath);
  try {
    const payload = (sourceTurnId: string) => JSON.stringify({
      backend: "codex", threadId: "child", handoffOrigin: {
        sourceBackend: actor.backend, sourceThreadId: actor.threadId, sourceTurnId, createdAt: 1,
      },
    });
    db.raw.prepare("INSERT INTO threads(thread_id,payload) VALUES ('codex:child',?)").run(payload("before"));
    // Simulate a profile with the earlier thread-only lookup.
    db.raw.exec(`
      DROP INDEX task_handoff_parent;
      ALTER TABLE task_handoffs DROP COLUMN parent_turn;
      CREATE INDEX task_handoff_parent ON task_handoffs(parent_backend, parent_thread);
    `);
    db.close();
    db = StateDb.open(dbPath);
    const store = new AssignedAgentStore(db, () => true);
    const tasks = (turnId: string) => store.lineage({ ...actor, turnId }, "Work", () => ({ status: "idle" })).tasks;
    expect([tasks("before"), tasks("after")]).toEqual([2, 1]);
    db.raw.prepare("UPDATE threads SET payload=? WHERE thread_id='codex:child'").run(payload("after"));
    expect([tasks("before"), tasks("after")]).toEqual([1, 2]);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("reads only matching handoff payloads when one caller reuses a singleton across turns", () => {
  const { dbPath, tempDir } = createTempStateDb("assigned-handoff-scale-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const worker = { backend: actor.backend, threadId: "lead" };
    const add = db.raw.prepare("INSERT INTO threads(thread_id, payload) VALUES (?, ?)");
    const width = 16;
    for (let i = 0; i < width; i++) {
      const turnId = String(i);
      store.start({ parent: actor, child: { ...worker, turnId }, title: "Work", startedAt: i, status: "completed" });
      const threadId = "child-" + i;
      add.run("codex:" + threadId, JSON.stringify({ backend: "codex", threadId,
        handoffOrigin: { sourceBackend: "codex", sourceThreadId: "lead", sourceTurnId: turnId, createdAt: i } }));
    }
    // A single recursive CTE used to decode every sibling overlay twice
    // per turn, even on a focused read. Count the actual payload accesses.
    let reads = 0;
    db.raw.function("read_overlay", (payload: string) => { reads++; return payload; });
    db.raw.exec("CREATE TEMP VIEW threads AS SELECT thread_id, read_overlay(payload) AS payload FROM main.threads");
    const describe = () => ({ status: "idle" });
    const family = store.lineage(actor, "Caller", describe);
    expect(family.tasks).toBe(1 + 2 * width);
    expect(family.root.children.map((row) => row.children[0]?.threadRef.threadId))
      .toEqual(family.root.children.map((row) => "child-" + row.turnId));
    expect(reads).toBeGreaterThan(0);
    expect.soft(reads).toBeLessThanOrEqual(12 * width);
    reads = 0;
    const focus = store.lineage({ ...worker, turnId: "0" }, "Work", describe);
    expect(focus.tasks).toBe(2);
    expect.soft(reads).toBeLessThanOrEqual(12);
    reads = 0;
    const empty = store.lineage({ ...worker, turnId: "other" }, "Other turn", describe);
    expect(empty.tasks).toBe(1);
    expect.soft(reads).toBe(0);
    reads = 0;
    const desktop = store.lineage(worker, "Work", describe, { includeContext: true, latest: true });
    expect(desktop.turns?.map((turn) => turn.tasks)).toEqual(Array(width).fill(2));
    expect(reads).toBeLessThanOrEqual(12 + width * 2);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("keeps the selected turn across caller cycles and bounds response and statement counts as fan-out grows", () => {
  const { dbPath, tempDir } = createTempStateDb("assigned-focus-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const lead = { backend: "codex" as const, threadId: "lead", turnId: "before" };
    const parent = { ...lead, threadId: "planner", turnId: "plan" };
    const common = { title: "Task", status: "completed", roleSlug: "lead", startedAt: 1 };
    store.start({ ...common, parent, child: lead });
    store.start({ ...common, parent: lead, child: parent });
    // Newer work came from a different caller, with no connection to this branch.
    for (let i = 0; i < 34; i++) {
      store.start({ ...common, parent: actor, child: { ...lead, turnId: "later-" + i }, startedAt: i + 2 });
    }
    const read = () => store.lineage(lead, "Lead", () => ({ status: "idle" }), { includeContext: true, limit: 8 });
    // An agent narrowing its own work to a turn sees the same task as
    // Pricing, without the desktop's caller path or sibling turn picker.
    const own = store.lineage(lead, "Lead", () => ({ status: "idle" }));
    expect(own.root).toMatchObject({ title: "Task", roleSlug: "lead", status: "completed", turnId: "before" });
    expect(own.ancestors).toBeUndefined();
    expect(own.turns).toBeUndefined();
    const counts: number[] = [];
    let added = 0;
    for (const width of [16, 32, 64]) {
      db.raw.transaction(() => {
        while (added < width) {
          const index = added++;
          store.start({ ...common, parent: lead, child: { ...lead, threadId: "review-" + index },
            workflow: { slug: "review", nodeId: "run", runId: "batch" },
            status: index === 0 ? "failed" : "completed", startedAt: index + 10 });
        }
      })();
      const statements = vi.spyOn(db.raw, "prepare");
      const result = read();
      counts.push(statements.mock.calls.length);
      statements.mockRestore();
      expect(result.ancestors?.map((node) => node.threadRef.threadId)).toEqual(["planner"]);
      expect(result.turns?.find((turn) => turn.turnId === "before")).toMatchObject({ tasks: width + 2, failed: 1 });
      expect(result.root.children).toHaveLength(7);
      expect(result.root.children.some((node) => node.phase === "failed")).toBe(true);
      expect(result).toMatchObject({ tasks: width + 2, truncated: true, runs: [{ tasks: width, failed: 1 }] });
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(new Set(counts).size).toBe(1);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it.each(["before acceptance", "after acceptance", "refused"])("models an isolated callback %s across owners", async (stage) => {
  const { dbPath, tempDir } = createTempStateDb("assigned-isolated-cycle-");
  const db = StateDb.open(dbPath);
  const peer = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const remote = new AssignedAgentStore(peer, () => true);
    const lead = store.upsert({ ...role, toolAllowlist: [] });
    store.bind(lead, { backend: actor.backend, threadId: actor.threadId });
    store.upsert({ ...role, slug: "review", mode: "isolated", toolAllowlist: [], instructionsTemplateId: undefined });
    const child = { backend: "codex" as const, threadId: "review", turnId: "one" };
    const check = () => {
      // A successful enqueue would wait behind the parent forever.
      expect.soft(() => remote.release(remote.enqueue(lead.id, child))).toThrow(/cycle/);
    };
    let send!: (event: AgentEvent) => void;
    const host = {
      resolveAgentCallerExecutionMode: async () => "full-access", getThreadAgentMetadata: async () => ({}),
      buildAgentMessageOrigin: async () => ({ kind: "agent" }), getCachedThreadSummary: () => undefined,
      committedHandoffDirectory: async () => undefined,
      getCachedNavigationThread: () => undefined, readMemoryThreadSummary: async () => undefined,
      turnRouting: {}, resolveThreadWorkspaceCwd: async () => tempDir,
      startThread: async () => child,
      startAssignedTurn: async () => {
        if (stage === "refused") throw new Error("refused");
        if (stage === "before acceptance") check();
        setImmediate(() => {
          if (stage === "after acceptance") check();
          send({ backend: "codex", notification: { method: "turn/completed", params: {
            threadId: child.threadId, turnId: child.turnId, turn: { id: child.turnId, status: "completed" },
          } } } as AgentEvent);
        });
        return child;
      },
      onEvent: (listener: (event: AgentEvent) => void) => { send = listener; return () => {}; },
    } as unknown as DesktopBackendRegistry;
    const ticket = store.enqueue(lead.id);
    const result = new DesktopAssignedAgents(host, store).dispatch(actor, "review", "Task", {}, "assigned_agent");
    if (stage === "refused") await expect(result).rejects.toThrow("refused");
    else await expect(result).resolves.toMatchObject(child);
    store.release(ticket);
    remote.release(remote.enqueue(lead.id, child));
  } finally {
    peer.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("reads the selected turn and its counts at one WAL snapshot across an owner completion", () => {
  const { dbPath, tempDir } = createTempStateDb("assigned-snapshot-");
  const db = StateDb.open(dbPath);
  const peer = StateDb.open(dbPath);
  try {
    const reader = new AssignedAgentStore(db, () => true);
    const writer = new AssignedAgentStore(peer, () => true);
    const child = { backend: actor.backend, threadId: "reviewer", turnId: "review" };
    writer.start({ parent: actor, child, roleSlug: "reviewer", title: "Review", startedAt: 1, status: "running" });
    let completed = false;
    const read = () => reader.lineage(child, "Review", () => {
      if (!completed) {
        writer.finish(child, "failed");
        completed = true;
      }
      return { status: "idle" };
    }, { includeContext: true });
    const during = read();
    expect(completed).toBe(true);
    expect(during).toMatchObject({ failed: 0, root: { status: "running" }, turns: [{ failed: 0 }] });
    expect(read()).toMatchObject({ failed: 1, root: { status: "failed" }, turns: [{ failed: 1 }] });
  } finally {
    peer.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("checks owner liveness once per admission across repeated waits on the same singleton", () => {
  const { dbPath, tempDir } = createTempStateDb("assigned-wait-scale-");
  const db = StateDb.open(dbPath);
  try {
    const alive = vi.fn(() => true);
    const store = new AssignedAgentStore(db, alive);
    const lead = store.upsert({ ...role, toolAllowlist: [] });
    const worker = store.upsert({ ...role, slug: "builder", toolAllowlist: [] });
    const builder = { backend: actor.backend, threadId: "builder" };
    store.bind(lead, actor);
    store.bind(worker, builder);
    const counts: number[] = [];
    db.raw.transaction(() => {
      for (const width of [16, 32, 64]) {
        const tickets = Array.from({ length: width }, () => store.enqueue(worker.id, actor));
        alive.mockClear();
        for (let i = 0; i < width; i++) {
          store.release(store.enqueue(lead.id, { backend: actor.backend, threadId: "caller-" + i }));
        }
        counts.push(alive.mock.calls.length);
        expect(() => store.enqueue(lead.id, builder)).toThrow(/cycle/);
        for (const ticket of tickets) store.release(ticket);
      }
    })();
    expect(counts).toEqual([16, 32, 64]);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

const projectA = "/one/repo";
const projectB = "/two/repo";

// The caller's first root and the event's authorized repository can have
// identical names. Observe actual child creation and turn inputs, not a label.
function forgeTarget() {
  const { dbPath, tempDir } = createTempStateDb("assigned-forge-");
  const db = StateDb.open(dbPath);
  const store = new AssignedAgentStore(db, () => true);
  const graphs = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []);
  const a = store.upsert({ ...role, scope: "project", projectKey: "directory:" + projectA, defaultModel: "a", toolAllowlist: [] });
  const b = store.upsert({ ...role, scope: "project", projectKey: "directory:" + projectB, defaultModel: "b", toolAllowlist: [] });
  const workerA = { backend: actor.backend, threadId: "worker-a" };
  store.bind(a, workerA);
  const graph = graphs.publish({
    id: "delegate", slug: "delegate", version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
    nodes: [{ type: "agent_turn", id: "step", template: "work", target: { agent: "lead" }, timeoutMs: 60000, costUsd: 1 }],
    edges: [{ from: "step", port: "ok", exit: "done" }],
  });
  const access = { linked: true, full: true, workerDirectory: projectB, afterRender: () => {} };
  const listeners = new Set<(event: AgentEvent) => void>();
  const start = vi.fn(async () => ({ backend: actor.backend, threadId: "worker-b" }));
  let calls = 0;
  const turn = vi.fn(async ({ threadId }: { threadId: string }) => {
    const turnId = String(++calls);
    for (const notify of listeners) notify({ backend: actor.backend, notification: { method: "turn/completed",
      params: { threadId, turnId, turn: { id: turnId, status: "completed" } } } } as AgentEvent);
    return { threadId, turnId };
  });
  const templates: string[] = [];
  const host = {
    turnRouting: {}, getThreadAgentMetadata: async () => ({}),
    getCachedThreadSummary: ({ threadId }: { threadId: string }) => ({ projectKey: threadId === "worker-b" ? projectB : projectA }),
    resolveAgentCallerExecutionMode: async () => access.full ? "full-access" : "read-only",
    resolveThreadWorkspaceCwd: async (_: string, id: string) => id === "worker-b" ? access.workerDirectory : projectA,
    resolveThreadFileAccessRoots: async () => access.linked ? [projectA, projectB] : [projectA],
    promptTemplateOwner: async ({ scriptProject = projectA }) => ({ service: { render: async (name: string) => {
      templates.push(scriptProject);
      if (name === "guide") access.afterRender();
      return name + " " + scriptProject;
    } } }),
    buildAgentMessageOrigin: async () => ({}), startThread: start, startAssignedTurn: turn,
    getActiveTurnForThread: () => undefined, getThreadInfo: () => undefined, isThreadActiveForService: async () => true,
    onEvent: (notify: (event: AgentEvent) => void) => { listeners.add(notify); return () => listeners.delete(notify); },
  } as unknown as DesktopBackendRegistry;
  host.assignedAgents = new DesktopAssignedAgents(host, store);
  const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, graphs,
    {} as import("../scripts/script-service").ScriptService);
  const context = { owner: actor, event: "ci-failure", project: projectB, prKey: "github.com/org/repo#1",
    repository: { host: "github.com", owner: "org", repo: "repo", provider: "github" } } as const;
  const engine = service["engine"](actor, context);
  return {
    start, turn, templates, access, store, a, b, workerA,
    run: () => engine.drive(engine.create(graph, {}, actor, {}, { source: "forge", forge: context })),
    close: () => { service.stop(); db.close(); removeTempStateDbDir(tempDir); },
  };
}

it("selects B's role, instructions and worker twice without touching A's same-name singleton", async () => {
  const f = forgeTarget();
  try {
    expect(await f.run()).toMatchObject({ status: "succeeded" });
    expect(await f.run()).toMatchObject({ status: "succeeded" });
    expect(f.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: projectB, model: "b" }));
    expect(f.templates).toEqual([projectB, projectB, projectB, projectB]);
    expect(f.turn).toHaveBeenCalledTimes(2);
    for (const [params] of f.turn.mock.calls) expect(params).toMatchObject({
      threadId: "worker-b", model: "b", input: [{ text: "guide /two/repo\n\nwork /two/repo" }],
      routing: { projectKey: "directory:/two/repo", provenance: "forge" },
    });
    expect(f.store.get("lead", f.a.projectKey)?.activeSingletonThreadRef).toEqual(f.workerA);
    f.access.workerDirectory = projectA;
    expect(await f.run()).toMatchObject({ status: "failed" });
    expect(f.turn).toHaveBeenCalledTimes(2);
  } finally { f.close(); }
});

it("refuses an A singleton registered for B without starting a replacement", async () => {
  const f = forgeTarget();
  try {
    f.store.bind(f.b, f.workerA);
    expect(await f.run()).toMatchObject({ status: "failed" });
    expect(f.turn).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("rechecks B authorization after rendering role instructions, before creating a worker", async () => {
  const f = forgeTarget();
  try {
    f.access.afterRender = () => { f.access.linked = false; };
    expect(await f.run()).toMatchObject({ status: "failed" });
    expect(f.start).not.toHaveBeenCalled();
    expect(f.turn).not.toHaveBeenCalled();
    f.access.linked = true;
    f.access.afterRender = () => { f.access.full = false; };
    expect(await f.run()).toMatchObject({ status: "failed" });
    expect(f.start).not.toHaveBeenCalled();
    expect(f.turn).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("creates an isolated role under B and rejects a profile singleton still rooted in A", async () => {
  const f = forgeTarget();
  try {
    const isolated = f.store.upsert({ ...role, scope: "project", projectKey: f.b.projectKey,
      defaultModel: "isolated-b", mode: "isolated", toolAllowlist: [] });
    expect(await f.run()).toMatchObject({ status: "succeeded" });
    expect(f.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: projectB, model: "isolated-b" }));
    expect(f.store.delete(isolated)).toBe(true);
    const profile = f.store.upsert({ ...role, toolAllowlist: [] });
    f.store.bind(profile, f.workerA);
    expect(await f.run()).toMatchObject({ status: "failed" });
    expect(f.turn).toHaveBeenCalledTimes(1);
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.store.get("lead")?.activeSingletonThreadRef).toEqual(f.workerA);
  } finally { f.close(); }
});

it("does not delegate a tool removed from the caller while preparing B's role", async () => {
  const f = forgeTarget();
  try {
    f.store.upsert({ ...role, scope: "project", projectKey: f.b.projectKey, toolAllowlist: ["tool_search"] });
    f.access.afterRender = () => f.store.restrict(actor, []);
    expect(await f.run()).toMatchObject({ status: "failed" });
    expect(f.start).not.toHaveBeenCalled();
    expect(f.turn).not.toHaveBeenCalled();
  } finally { f.close(); }
});

it("keeps an operator pause across ordinary MCP edits until an explicit resume", async () => {
  const { dbPath, tempDir } = createTempStateDb("assigned-paused-edit-");
  const db = StateDb.open(dbPath);
  try {
    const store = new AssignedAgentStore(db, () => true);
    const host = {
      getCachedThreadSummary: () => undefined, resolveAgentCallerExecutionMode: async () => "full-access",
      committedHandoffDirectory: async () => undefined,
      getCachedNavigationThread: () => undefined, readMemoryThreadSummary: async () => undefined,
      getThreadAgentMetadata: async () => ({}),
    } as unknown as DesktopBackendRegistry;
    const agents = new DesktopAssignedAgents(host, store);
    const router = resolveAgentToolCatalogs({ assignedAgentHandler: agents.handle })
      .find(catalog => catalog.id === "automation_inspection")!.router;
    const original = store.upsert({ ...role, toolAllowlist: [] });
    store.changeRole({ ...original, paused: true }, original);
    const args = { ...role, description: "New description", toolAllowlist: [] };
    const edited = await router.handleMcpToolCall({ ...actor, tool: "assigned_agent_upsert", args });
    expect(edited.structuredContent).toMatchObject({ id: original.id, description: args.description, paused: true });
    expect(store.upsert({ ...args, paused: false }).paused).toBe(true);
    expect(await agents.previewWorker(actor, role.slug)).toBeUndefined();
    const paused = store.get(role.slug)!;
    store.changeRole({ ...paused, paused: false }, paused);
    expect(await agents.previewWorker(actor, role.slug)).toBeDefined();
    expect(store.upsert({ ...args, paused: true }).paused).toBe(false);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it.each(["workspace", "turn preparation", "memory binding", "selected start", "fallback mode"] as const)(
  "checks the live isolated revision after awaiting %s", async cut => {
    const { dbPath, tempDir } = createTempStateDb("assigned-paused-admission-");
    const db = StateDb.open(dbPath);
    const peer = StateDb.open(dbPath);
    try {
      const store = new AssignedAgentStore(db, () => true);
      const operator = new AssignedAgentStore(peer, () => true);
      const isolated = store.upsert({ ...role, mode: "isolated", instructionsTemplateId: undefined, toolAllowlist: [] });
      const pause = () => operator.changeRole({ ...isolated, paused: true }, isolated);
      const memory = new AssignedMemory(tempDir);
      const bind = vi.spyOn(memory, "bind");
      if (cut === "memory binding") bind.mockImplementationOnce(async () => { pause(); });
      const begin = vi.spyOn(store, "beginIsolated");
      const create = vi.fn(async () => ({ backend: "codex", threadId: "worker" }));
      const start = vi.fn(async () => { throw new Error("started after pause"); });
      let retrying = false;
      const host = {
        getCachedThreadSummary: () => undefined,
        committedHandoffDirectory: async () => undefined,
        getCachedNavigationThread: () => undefined, readMemoryThreadSummary: async () => undefined,
        resolveAgentCallerExecutionMode: async (ref: { threadId: string }) => {
          if (retrying && ref.threadId === "worker") pause();
          return "full-access";
        },
        getThreadAgentMetadata: async () => ({}),
        resolveThreadWorkspaceCwd: async () => {
          if (cut === "workspace") pause();
          return tempDir;
        },
        buildAgentMessageOrigin: async () => {
          if (cut === "turn preparation") pause();
          return { kind: "agent" };
        },
        turnRouting: {
          prepareSelection: async () => undefined,
          startSelected: async (_routing: unknown, _id: string, _signal: AbortSignal, submit: (retry: boolean) => Promise<unknown>) => {
            retrying = cut === "fallback mode";
            if (!retrying) pause();
            return submit(retrying);
          },
        },
        startThread: create, startAssignedTurn: start, onEvent: () => () => {},
      } as unknown as DesktopBackendRegistry;
      const agents = new DesktopAssignedAgents(host, store, undefined, memory);
      const selection = cut === "selected start" || cut === "fallback mode"
        ? { worker: { kind: "role" as const, role: role.slug } } : undefined;
      await expect(agents.dispatch(actor, role.slug, "Task", {}, "assigned_agent", undefined, undefined, undefined, undefined,
        selection)).rejects.toThrow(/paused|changed/);
      expect(create).toHaveBeenCalledTimes(cut === "workspace" ? 0 : 1);
      expect(bind).toHaveBeenCalledTimes(cut === "workspace" || cut === "turn preparation" ? 0 : 1);
      if (cut === "memory binding") expect(begin).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    } finally {
      peer.close();
      db.close();
      removeTempStateDbDir(tempDir);
    }
  },
);
