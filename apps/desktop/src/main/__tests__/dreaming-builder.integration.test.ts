import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import type { WorkflowRun, WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { ThreadTodoStore } from "@pwragent/sqlite-storage/thread-todo-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { builtinScripts } from "../scripts/builtin-scripts";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { ThreadTodoService, type ThreadTodoActionRunners } from "../thread-todos/thread-todo-service";
import { builtinWorkflows } from "../workflows/builtin-workflows";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { savingsWorker } from "./helpers/savings-worker";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { buildPwrAgentThreadTodoToolRouter, type PwrAgentThreadTodoHandler } from "../agent-tools/pwragent-thread-todo-agent-tools";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { KnowledgeService } from "../knowledge/knowledge-service";
import { KnowledgeStore } from "../knowledge/knowledge-store";

it("turns recurring low-cost failures into one isolated operator start across schedule replay and reopen", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("corrections-");
  const db = StateDb.open(dbPath);
  const actor = { backend: "codex" as const, threadId: "operator", turnId: "one" };
  class Observed extends WorkflowGraphStore {
    override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
      super.save(run, ...steps);
      if (run.status === "failed" || run.status === "succeeded") terminal.resolve(run);
    }
  }
  const store = new Observed(db, path.join(tempDir, "graphs"), builtinWorkflows);
  const records = new ThreadTodoStore(db);
  let terminal = Promise.withResolvers<WorkflowRun>();
  const project = { key: "directory:" + tempDir, path: tempDir, label: "Fixture", kind: "directory" as const,
    repositoryKey: "github.com/fixture/original" };
  const projectKey = project.key;
  const startThread = vi.fn(async () => ({ threadId: "repair", backend: "codex" as const }));
  let available: Omit<typeof project, "repositoryKey"> & { repositoryKey?: string } | undefined;
  const runners = {
    startThread: async ({ claimBuilder }) => {
      claimBuilder?.(available);
      return startThread();
    },
  } as ThreadTodoActionRunners;
  const todos = new ThreadTodoService({ store: records, runners });
  const todoRouter = buildPwrAgentThreadTodoToolRouter({
    add: async (context, input) => todos.add({ ...context, targetProject: project, input }),
  } as PwrAgentThreadTodoHandler);
  const overlay = new SqliteOverlayStore(db);
  const knowledge = new KnowledgeService(new KnowledgeStore(tempDir));
  await knowledge.change({ projectKey }, "project", { action: "save", text: "pnpm test uses the staged runtime." }, async () => {});
  await knowledge.change({ projectKey: "directory:/elsewhere" }, "project", { action: "save", text: "pnpm test PRIVATE" }, async () => {});
  const recall = vi.spyOn(knowledge, "recall");
  let sourceState = "visible";
  const host = {
    dreamingKnowledge: knowledge,
    resolveThreadFileAccessRoots: async () => [tempDir], resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({}),
    getCachedThreadSummary: ({ threadId, backend }: { threadId: string; backend: string }) => {
      const state = threadId === "two" ? sourceState : "";
      if (state === "gone") return;
      return { id: threadId, source: state === "other backend" ? "claude" : backend, title: "PRIVATE",
        archivedAt: state === "archived" ? 1 : undefined,
        linkedDirectories: [{ path: threadId === "elsewhere" || state === "moved" ? "/elsewhere" : tempDir }] };
    },
    callScriptTool: vi.fn(async (_: unknown, name: string, args: Record<string, unknown>) => {
      if (name === "workflow_trigger") return service.handle(name, args, { ...actor, transport: "mcp" });
      if (name !== "add_todo" || args.project !== projectKey) throw new Error("Unexpected dispatch");
      const result = await todoRouter.handleMcpToolCall({ ...actor, tool: name, args });
      if (result.isError) throw new Error("To-do rejected");
      return result.structuredContent;
    }),
  } as unknown as DesktopBackendRegistry;
  const scripts = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), builtinScripts, compileScript);
  const script = new ScriptService(host, scripts);
  const service: WorkflowService = new WorkflowService(host, async () => { throw new Error(); }, () => false, String, store,
    script, async () => [project]);
  const preview = () => service.dreaming({ action: "preview", projectKey }, () => undefined);
  try {
    await savingsWorker(tempDir);
    const now = Date.now() - 100;
    for (const threadId of ["one", "two", "elsewhere"]) {
      for (const index of [0, 1]) {
        overlay.observeToolCompletion({
          backend: "codex", threadId, turnId: "turn", itemId: String(index), invocationId: threadId + index,
          toolName: "exec_command", normalizedCommand: "pnpm test PRIVATE", category: "shell",
          status: index ? "completed" : "failed", observedAt: now + index, updatedAt: now + index,
          outputChars: 0, outputLines: 0, estimatedOutputTokens: 0, warningLines: 0, errorLines: 1 - index,
          infoLines: 0, debugLines: 0, outputTruncated: false, noisy: false,
        }, false);
      }
      overlay.finishToolTurn("codex", threadId, "turn");
    }
    expect(db.raw.prepare("SELECT count(*) FROM thread_tool_invocations").pluck().get()).toBe(0);
    expect(JSON.stringify(db.raw.prepare("SELECT procedures FROM thread_tool_turn_summaries").all())).not.toContain("PRIVATE");
    // Even a profile with no priced savings must see scoped failure evidence.
    expect((await preview()).preview?.proposals).toMatchObject([{ slug: "pnpm-test", failures: 2, retries: 2 }]);
    const router = resolveAgentToolCatalogs({ workflowHandler: service.handle }).find(c => c.id === "automation_inspection")!.router;
    for (let i = 0; i < 2; i++) {
      store.savings().record("spend" + i, { at: now, kind: "workflow", runId: "job" + i, slug: "legacy",
        units: 1, measuredMicros: 700_000, estimatedMicros: 0 });
    }
    const profile = service.dreaming({ action: "preview" }, () => undefined);
    await expect(service.dreaming({ action: "preview", projectKey: null } as never, () => undefined)).rejects.toThrow();
    expect((await profile).preview?.candidates).toMatchObject([{ slug: "legacy", runs: 2 }]);
    const before = await preview();
    expect.soft(before.preview).toMatchObject({ projectKey });
    expect.soft(before.preview?.proposals?.[0]?.sources?.map(s => s.threadId)).toEqual(["one", "two"]);
    expect.soft(before.preview?.proposals?.[0]?.knowledge).toBeUndefined();
    const inspected = await router.handleMcpToolCall({ ...actor, tool: "dreaming_preview", args: { projectKey } });
    expect(inspected.structuredContent).toMatchObject({ proposals: before.preview!.proposals });
    expect(before.preview?.candidates).toEqual([]);
    expect(before.preview?.proposals).toMatchObject([{ projectKey, slug: "pnpm-test", failures: 2, retries: 2,
      runs: 2, errors: 2, tokens: 0, status: "new" }]);
    expect(JSON.stringify(before)).not.toContain("PRIVATE");
    expect(recall).not.toHaveBeenCalled();
    const [local, agent] = await Promise.all([
      service.dreaming({ action: "preview", projectKey }, () => undefined, "operator"),
      preview(),
    ]);
    expect.soft(local.preview?.proposals?.[0]?.knowledge).toEqual([
      { citation: expect.stringMatching(/^note-/), text: "pnpm test uses the staged runtime." },
    ]);
    expect.soft(agent).toEqual(before);
    expect(before.scans ?? []).toEqual([]);
    expect.soft(JSON.stringify(local)).not.toContain("PRIVATE");
    expect.soft(recall).toHaveBeenCalledTimes(1);
    await expect(service.dreaming({ action: "run", actor, projectKey: "directory:/elsewhere" }, () => undefined)).rejects.toThrow();
    const { writes } = await measureSqliteWrites(async () => {
      await service.dreaming({ action: "run", actor, projectKey }, () => undefined);
      expect(await terminal.promise).toMatchObject({ exit: "improvements_ready", micros: 0 });
    });
    expectSqliteWriteBudget({ scenario: "dreaming-build", note: "One scoped repair card and its receipt in one transaction, without inference", writes });
    expect.soft(store.savings().dreamingStatus().last).toMatchObject({ projectKey });
    const [card] = todos.list();
    const owner = { backend: actor.backend, threadId: actor.threadId };
    const second = StateDb.open(dbPath);
    try {
      const reopened = new WorkflowGraphStore(second, path.join(tempDir, "graphs"), builtinWorkflows);
      const saved = reopened.savings().dreamingStatus();
      expect(saved.scans).toEqual([{ projectKey, actor: owner, sampled: true, at: expect.any(Number),
        open: [{ actor: owner, key: card!.key, todoId: card!.id }] }]);
      expect(JSON.stringify(saved.scans)).not.toContain("PRIVATE");
      const cold = new WorkflowService(host, async () => { throw new Error(); }, () => false, String, reopened,
        script, async () => [project]);
      const status = (viewer?: "operator") => cold.dreaming({ action: "status" }, () => undefined, viewer);
      expect((await status()).reviewSources).toBeUndefined();
      const local = await status("operator");
      expect(local.reviewSources).toMatchObject([{ todoId: card!.id, actor: owner, key: card!.key,
        sources: [{ threadId: "one" }, { threadId: "two" }] }]);
      expect(JSON.stringify(local.reviewSources)).not.toContain("PRIVATE");
      for (sourceState of ["moved", "gone", "other backend", "archived"]) {
        expect.soft((await status("operator")).reviewSources, sourceState).toMatchObject([{
          sources: [{ threadId: "one" }], unavailable: 1,
        }]);
      }
      sourceState = "visible";
      cold.stop();
    } finally {
      second.close();
    }
    expect(card).toMatchObject({ key: before.preview!.proposals![0]!.key, targetProject: { key: projectKey, path: tempDir },
      action: { type: "start_thread", workMode: "worktree", executionMode: "default" } });
    expect(startThread).not.toHaveBeenCalled();
    expect(JSON.stringify(card)).not.toContain("staged runtime");
    expect((await preview()).preview?.proposals).toMatchObject([{
      status: "open", todoId: card!.id, actor: { backend: actor.backend, threadId: actor.threadId },
    }]);
    await expect(todos.runAction(card!.id, { workMode: "local" })).rejects.toThrow();
    await expect(todos.runAction(card!.id, { messageTarget: { backend: "codex", threadId: "replace" } })).rejects.toThrow();
    expect(() => todos.setAccess({ id: card!.id, executionMode: "full-access" })).toThrow();
    expect(() => todos.update({ id: card!.id, targetProject: null })).toThrow();
    expect(() => todos.resolve({ id: card!.id, status: "done", resolution: "sent_here" })).toThrow();
    expect(await todos.runAction(card!.id)).toMatchObject({ status: "open", error: expect.stringMatching(/no longer available/) });
    expect(startThread).not.toHaveBeenCalled();
    available = { ...project, repositoryKey: undefined };
    expect(await todos.runAction(card!.id)).toMatchObject({ status: "open", error: expect.stringMatching(/no longer available/) });
    expect(startThread).not.toHaveBeenCalled();
    available = { ...project, repositoryKey: "github.com/fixture/replacement" };
    expect(await todos.runAction(card!.id)).toMatchObject({ status: "open", error: expect.stringMatching(/no longer available/) });
    expect(startThread).not.toHaveBeenCalled();
    available = project;
    const { writes: launch } = await measureSqliteWrites(async () => {
      await Promise.allSettled([todos.runAction(card!.id), todos.runAction(card!.id)]);
    });
    expect(startThread).toHaveBeenCalledTimes(1);
    expectSqliteWriteBudget({ scenario: "dreaming-launch", note: "Claim one builder and record the start", writes: launch });
    expect((await preview()).preview?.proposals).toMatchObject([{ status: "done", launched: true }]);
    const status = await service.dreaming({ action: "status" }, () => undefined);
    expect(status.scans).toMatchObject([{ projectKey, open: [] }]);
    expect((await service.dreaming({ action: "status" }, () => undefined, "operator")).reviewSources ?? []).toEqual([]);
    expect(status.startedFixes).toMatchObject([{ actor: { threadId: actor.threadId }, todoId: card!.id, projectKey,
      startedThread: { backend: "codex", threadId: "repair" } }]);
    const fix = status.startedFixes![0]!;
    // A stale result and matching key alone must not advertise an original
    // agent or a Mark live target if the card no longer matches its receipt.
    records.replaceContent({ ...card!, title: "Different repair", now: Date.now() });
    const changed = await preview();
    expect(changed.startedFixes).toEqual([]);
    expect(changed.preview?.proposals?.[0]?.actor).toBeUndefined();
    records.replaceContent({ ...card!, now: Date.now() });
    const track = (id = fix.actor.threadId) => service.dreaming({
      action: "track", actor: { ...fix.actor, threadId: id }, todoId: fix.todoId,
    }, key => records.get(key));
    await expect(track("another")).rejects.toThrow();
    await expect(service.dreaming({ action: "track", actor, todoId: card!.id },
      key => ({ ...records.get(key)!, targetProject: undefined }))).rejects.toThrow();
    const { writes: tracked } = await measureSqliteWrites(async () => {
      expect((await track()).evaluations).toMatchObject([
        { id: card!.id, metric: "failurePct", before: 100, beforeRuns: 2, status: "collecting", projectKey },
      ]);
      expect((await track()).evaluations).toHaveLength(1);
    });
    expectSqliteWriteBudget({ scenario: "dreaming-live", note: "Mark a launched repair live twice", writes: tracked });
    expect((await preview()).startedFixes).toEqual([]);
    // A new viewer has no session-local start response. Only the operator
    // should be able to reopen a verified repair from an ongoing comparison.
    const trackedStatus = async () => (await service.dreaming({ action: "status" }, () => undefined, "operator")).evaluations;
    expect.soft(await trackedStatus()).toMatchObject([{ id: card!.id, startedThread: fix.startedThread }]);
    expect.soft((await preview()).evaluations[0]).not.toHaveProperty("startedThread");
    records.replaceContent({ ...card!, title: "Mismatched receipt", now: Date.now() });
    expect.soft((await trackedStatus())[0]).not.toHaveProperty("startedThread");
    records.replaceContent({ ...card!, now: Date.now() });
    const reopened = new ThreadTodoService({ store: records, runners });
    await expect(reopened.runAction(card!.id)).rejects.toThrow();
    expect(() => reopened.resolve({ id: card!.id, status: "open" })).toThrow();
    const baseline = store.savings().studies()[0]!;
    for (let i = 1; i < 8; i++) {
      store.savings().track({ ...baseline, builderKey: undefined, id: "other-" + i });
    }
    expect(() => store.savings().track({ ...baseline, builderKey: undefined, id: "ninth" })).toThrow(/collecting/);
    expect(store.savings().studies()).toContainEqual(baseline);
    terminal = Promise.withResolvers<WorkflowRun>();
    const binding = await script.bind(actor, { executionMode: "script", scriptSlug: "dreaming", scriptInput: { projectKey } });
    const scheduled = await script.automate({ backend: actor.backend, threadId: actor.threadId, ...binding } as Parameters<ScriptService["automate"]>[0], new AbortController().signal);
    expect(scheduled).toMatchObject({ status: "succeeded" });
    expect(await terminal.promise).toMatchObject({ exit: "no_waste", micros: 0 });
    expect(store.savings().dreamingStatus().scans).toMatchObject([{ projectKey, open: [] }]);
    expect(todos.list({ status: "all" })).toHaveLength(1);
    expect(startThread).toHaveBeenCalledTimes(1);
    const end = baseline.startedAt + 7 * 86_400_000;
    vi.spyOn(Date, "now").mockReturnValue(end);
    for (const threadId of ["one", "elsewhere"]) {
      const own = threadId === "one";
      for (const index of [1, 2]) {
        overlay.observeToolCompletion({
          backend: "codex", threadId, turnId: "new" + index, itemId: "t", invocationId: "new" + threadId + index,
          toolName: "exec_command", normalizedCommand: "pnpm test", category: "shell",
          status: own ? "completed" : "failed", observedAt: end - index, updatedAt: end - index,
          outputChars: 400, outputLines: 1, estimatedOutputTokens: 100, warningLines: 0, errorLines: own ? 0 : 1,
          infoLines: 0, debugLines: 0, outputTruncated: false, noisy: false,
        }, false);
        overlay.finishToolTurn("codex", threadId, "new" + index);
      }
    }
    expect(db.raw.prepare("SELECT count(*) FROM thread_tool_invocations").pluck().get()).toBe(0);
    const result = await service.dreaming({ action: "status" }, () => undefined);
    store.savings().finishStudies(result.evaluations, end);
    expect(store.savings().studies().find(item => item.id === card!.id)?.final).toMatchObject({
      afterRuns: 2, after: 0, afterSuccessPct: 100, status: "improved", sampled: true,
    });
    const finished = await trackedStatus();
    expect.soft(finished.find(item => item.id === card!.id)).toMatchObject({ status: "improved", startedThread: fix.startedThread });
    expect.soft(finished.filter(item => "startedThread" in item)).toHaveLength(1);
  } finally {
    service.stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("offers review-only guidance once for an enrolled project and never submits the file to a model", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("guidance-");
  const db = StateDb.open(dbPath);
  const actor = { backend: "codex" as const, threadId: "owner", turnId: "fixture" };
  let terminal = Promise.withResolvers<WorkflowRun>();
  class Observed extends WorkflowGraphStore {
    override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
      super.save(run, ...steps);
      if (run.status === "failed" || run.status === "succeeded") terminal.resolve(run);
    }
  }
  const store = new Observed(db, path.join(tempDir, "graphs"), builtinWorkflows);
  const projectKey = "directory:" + tempDir;
  const project = { key: projectKey, path: tempDir, kind: "directory" as const, label: "Example" };
  const todos = new ThreadTodoService({ store: new ThreadTodoStore(db), runners: {} as never });
  const router = buildPwrAgentThreadTodoToolRouter({
    add: async (context, input) => todos.add({ ...context, targetProject: project, input }),
  } as PwrAgentThreadTodoHandler);
  const assigned = new AssignedAgentStore(db, () => true);
  const reads = vi.spyOn(assigned, "reflectionOutcomes");
  const tools = vi.fn(async (_: unknown, name: string, args: Record<string, unknown>) => {
    if (name !== "add_todo" || args.project !== projectKey || args.action) throw new Error("Unexpected dispatch");
    const result = await router.handleMcpToolCall({ ...actor, tool: name, args });
    if (result.isError) throw new Error("Review to-do rejected");
    return result.structuredContent;
  });
  const host = {
    assignedAgents: { store: assigned }, resolveThreadFileAccessRoots: async () => [tempDir],
    resolveAgentCallerExecutionMode: async () => "full-access", getThreadAgentMetadata: async () => ({}),
    callScriptTool: tools,
  } as unknown as DesktopBackendRegistry;
  const scripts = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), builtinScripts, compileScript);
  const service = new WorkflowService(host, async () => { throw new Error(); }, () => false, String,
    store, new ScriptService(host, scripts), async () => [project]);
  const file = path.join(tempDir, "AGENTS.md");
  const paragraph = "PRIVATE fixture evidence ".repeat(12).trim() + "\n";
  const original = "# Guidance\n\n" + paragraph + "\n" + paragraph;
  const preview = () => service.dreaming({ action: "preview", projectKey }, () => undefined, "operator");
  try {
    await savingsWorker(tempDir);
    await writeFile(file, original);
    await service.dreaming({ action: "preview" }, () => undefined);
    await service.dreaming({ action: "preview", targetProjectKey: projectKey }, () => undefined);
    expect(reads).not.toHaveBeenCalled();
    const before = await preview();
    expect(before.preview).toMatchObject({
      proposals: [], estimatedUsd: 0, guidance: [{ file: "AGENTS.md", beforeBytes: Buffer.byteLength(original),
        afterBytes: Buffer.byteLength(original) - Buffer.byteLength(paragraph) }],
    });
    expect(JSON.stringify(before)).not.toContain("PRIVATE");
    expect(tools).not.toHaveBeenCalled();
    const { writes } = await measureSqliteWrites(async () => {
      await service.dreaming({ action: "run", actor, projectKey }, () => undefined);
      expect(await terminal.promise).toMatchObject({ exit: "improvements_ready", micros: 0 });
    });
    const [card] = todos.list();
    expect(card).toMatchObject({ key: expect.stringMatching(/^reflection-/), detail: expect.stringContaining("Review only") });
    expect(card?.action).toBeUndefined();
    expect(store.savings().dreamingStatus().scans).toMatchObject([{ projectKey,
      open: [{ key: card!.key, todoId: card!.id, actor: { threadId: actor.threadId } }] }]);
    expect(JSON.stringify(tools.mock.calls)).not.toContain("PRIVATE");
    expect((await preview()).preview?.guidance).toEqual([]);
    terminal = Promise.withResolvers<WorkflowRun>();
    await service.dreaming({ action: "run", actor, projectKey }, () => undefined);
    expect(await terminal.promise).toMatchObject({ exit: "no_waste", micros: 0 });
    // No new guidance does not settle the original operator review.
    expect(store.savings().dreamingStatus().scans).toMatchObject([{ projectKey,
      open: [{ key: card!.key, todoId: card!.id, actor: { threadId: actor.threadId } }] }]);
    new ThreadTodoStore(db).setStatus({ id: card!.id, status: "dismissed", now: Date.now() });
    expect(store.savings().dreamingStatus().scans).toMatchObject([{ projectKey, open: [] }]);
    expect(tools).toHaveBeenCalledTimes(1);
    expect(await readFile(file, "utf8")).toEqual(original);
    expectSqliteWriteBudget({ scenario: "dreaming-guidance", note: "One project scan offering an inert guidance review", writes });
  } finally {
    service.stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("keeps one completed scan per exact scope, retains the offering Agent and never revives a resolved key", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("scan-history-");
  const db = StateDb.open(dbPath);
  try {
    const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
    const todos = new ThreadTodoStore(db);
    const actor = { backend: "codex" as const, threadId: "owner" };
    const projectKey = "directory:/example";
    const key = "correction-" + "a".repeat(64);
    const offer = { ...actor, kind: "reminder" as const, key, title: "Review", now: 1 };
    todos.insert({ ...offer, id: "sibling", threadId: "other" });
    todos.insert({ ...offer, id: "original" });
    let seq = 0;
    const finish = (scope: { projectKey?: string; targetProjectKey?: string }, status: "failed" | "succeeded" = "succeeded") => {
      const id = String(++seq);
      const run: WorkflowRun = {
        id, actor: { ...actor, turnId: id }, count: 1, micros: 0, status: "running", revision: 0,
        frames: [{ slug: "dreaming", version: 2, input: store.write({ scope }), outputs: {},
          trail: [], cycles: {}, count: 1, micros: 0, node: "scan" }],
      };
      store.save(run);
      run.frames[0]!.outputs = {
        scan: store.write({ openKeys: [], cards: [], sampled: false }),
        draft: store.write({ cards: [{ key }, { key }] }),
      };
      run.status = status;
      if (status === "succeeded") run.exit = "review_ready";
      store.save(run);
    };
    const status = () => store.savings().dreamingStatus().scans!;
    finish({});
    finish({ projectKey });
    finish({ targetProjectKey: projectKey });
    finish({ projectKey }, "failed");
    expect(status().map(s => [s.projectKey, s.targetProjectKey, s.open.map(item => item.todoId)])).toEqual([
      [undefined, projectKey, ["original"]], [projectKey, undefined, ["original"]], [undefined, undefined, ["original"]],
    ]);
    // Reusing the original native ID under another Agent cannot bind a
    // different review to the previous actor's scan.
    const move = db.raw.prepare("UPDATE thread_todos SET thread_id = ? WHERE todo_id = 'original'");
    move.run("other-owner");
    expect.soft(status().flatMap(s => s.open)).toEqual([]);
    move.run(actor.threadId);
    todos.setStatus({ id: "original", status: "dismissed", now: 2 });
    todos.insert({ ...offer, id: "later", now: 3 });
    expect(status().flatMap(s => s.open)).toEqual([]);
    finish({ projectKey });
    expect(status()).toHaveLength(3);
    expect(status()[0]).toMatchObject({ projectKey, open: [{ todoId: "later", actor, key }] });
    for (let i = 0; i < 17; i++) finish({ projectKey: "directory:/" + i });
    expect(status().map(s => s.projectKey)).toEqual(Array.from({ length: 16 }, (_, i) => "directory:/" + (16 - i)));
    const idle = await measureSqliteWrites(async () => { status(); });
    expect(idle.writes.commits).toBe(0);
  } finally {
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it("keeps overflow partial across empty scans and restores exact coverage as reviews close", () => {
  const { dbPath, tempDir } = createTempStateDb("scan-overflow-");
  const db = StateDb.open(dbPath);
  try {
    const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
    const todos = new ThreadTodoStore(db);
    const scan = (threadId: string, count: number) => {
      const actor = { backend: "codex" as const, threadId, turnId: threadId };
      const run: WorkflowRun = {
        id: threadId, actor, count: 1, micros: 0, revision: 0, status: "running",
        frames: [{ slug: "dreaming", version: 2, input: store.write({ scope: {} }), outputs: {},
          trail: [], cycles: {}, count: 1, micros: 0, node: "scan" }],
      };
      store.save(run);
      const cards = Array.from({ length: count }, (_, i) => {
        const id = threadId + "-" + i;
        const key = "correction-" + (threadId + i).padStart(64, "0");
        const record = { ...actor, id, key, title: "Review", kind: "reminder" as const, now: 1,
          dreamingReview: { runId: run.id } };
        todos.insert(record);
        return { key };
      });
      run.frames[0]!.outputs.scan = store.write({ openKeys: [], cards, sampled: false });
      run.status = "succeeded";
      run.exit = "improvements_ready";
      store.save(run);
      return store.savings().dreamingStatus().scans![0]!;
    };
    for (const agent of ["a", "b", "c", "d", "e"]) scan(agent, 8);
    expect(scan("f", 1).sampled).toBe(true);
    const carried = scan("next", 0);
    expect(carried.open).toHaveLength(40);
    expect(carried.sampled).toBe(true);
    todos.setStatus({ id: "f-0", now: 2, status: "dismissed" });
    const complete = scan("last", 0);
    expect(complete.sampled).toBe(false);
    expect(complete.open).toHaveLength(40);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("rolls back an incomplete offer and fences a lost acknowledgement across independent SQLite owners", async () => {
  const { dbPath, tempDir } = createTempStateDb("builder-claims-");
  const first = StateDb.open(dbPath);
  const second = StateDb.open(dbPath);
  const actor = { backend: "codex" as const, threadId: "actor" };
  const project = { key: "directory:" + tempDir, label: "Project", path: tempDir, kind: "directory" as const };
  const card = {
    key: "dream-build-" + "b".repeat(64), title: "Bound output", project: project.key,
    action: { type: "start_thread" as const, prompt: "Bound output", workMode: "worktree" as const, executionMode: "default" as const },
  };
  const evidence = { projectKey: null, source: "tool", slug: "rg" };
  const lost = Promise.withResolvers<void>();
  let dispatches = 0;
  const owner = (db: StateDb) => new ThreadTodoService({
    store: new ThreadTodoStore(db),
    runners: {
      async mergePullRequest() { throw new Error("Unexpected merge"); },
      async startThread({ claimBuilder }) {
        claimBuilder!(project);
        dispatches++;
        if (dispatches === 1) await lost.promise;
        throw new Error("Unknown launch outcome");
      },
    },
  });
  try {
    const { dreamingOffer } = await import("../thread-todos/dreaming-offer");
    const a = owner(first);
    const b = owner(second);
    const add = () => a.add({ ...actor, input: card, sourceProject: project });
    expect(add).toThrow(/reserved/);
    expect(() => dreamingOffer.run({ actor, card: { ...card, title: "Changed" }, evidence }, add)).toThrow();
    expect(b.list()).toHaveLength(0);
    const { todo } = dreamingOffer.run({ actor, card, evidence }, add);
    const pending = a.runAction(todo.id);
    await expect(b.runAction(todo.id)).rejects.toThrow(/already launched/);
    lost.resolve();
    expect(await pending).toMatchObject({ status: "open", error: "Unknown launch outcome" });
    await expect(owner(second).runAction(todo.id)).rejects.toThrow(/already launched/);
    expect(dispatches).toBe(1);
    // The original dispatch is eventually acknowledged. Its explicit
    // destination does not turn a profile signal into a project signal.
    const records = new ThreadTodoStore(second);
    records.setStatus({ id: todo.id, status: "done", now: Date.now(),
      result: { startedThread: { ...actor, threadId: "child" } } });
    const ledger = new WorkflowGraphStore(second, path.join(tempDir, "graphs"), builtinWorkflows).savings();
    const started = ledger.dreamingStatus().startedFixes!;
    expect(started).toMatchObject([{ todoId: todo.id, actor, targetProjectKey: project.key }]);
    expect(started[0]).not.toHaveProperty("projectKey");
  } finally {
    lost.resolve();
    second.close();
    first.close();
    removeTempStateDbDir(tempDir);
  }
});
