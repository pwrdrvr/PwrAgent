import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { createHash } from "node:crypto";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { CodexThreadBusyBeforeStartError } from "../codex-app-server/desktop-client";
import { ModelStartRefused } from "@pwragent/owner-core/ordered-model-dispatch";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import type { WorkflowRun, WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import type { FactorySelection } from "@pwragent/shared/turn-routing";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { resolveAgentToolCatalogs, type ResolvedAgentToolCatalog } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { factoryRouting } from "../factory-routing";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { TurnRoutingStore } from "../storage/turn-routing-storage";
import { TurnRoutingService } from "../turn-routing";
import { WorkflowService } from "../workflows/workflow-service";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { MockBackendClient, createOverlayStoreMock, createTestDesktopBackendRegistry } from "./helpers/backend-registry-fixture";

const actor = { backend: "codex", threadId: "parent", turnId: "turn", transport: "mcp" } as const;
const group = ["offline", "first", "second"].map(model => ({ backend: actor.backend, model, reasoningEffort: "low" }));
const selection: FactorySelection = { worker: { kind: "unassigned" }, model: { kind: "profile", name: "test" } };
const rule = { id: "plan", match: { selector: "test" }, enabled: true, priority: 1, group, set: {} };

async function fixture(sourceModel?: string, pr?: { defaultAutoFix: boolean }) {
  const { dbPath, tempDir } = createTempStateDb("selection-");
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  vi.stubEnv("PWRAGENT_HOME", tempDir);
  const db = StateDb.open(dbPath);
  const store = new TurnRoutingStore(db);
  const models = ["first", "second"].map(id => ({
    id, supportsReasoning: true, reasoningEfforts: ["low", "high"], defaultReasoningEffort: "low",
  }));
  let offered = models;
  const routing = new TurnRoutingService(store, undefined, async () => ({ models: offered }), () => true);
  const client = new MockBackendClient({ models, threads: [
    { id: "parent", title: "Parent", titleSource: "explicit", source: "codex", linkedDirectories: [], updatedAt: 1000 },
  ] });
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => catalogs, resolveCallContext: () => actor, authorizeToolCall: () => null,
    discoverScriptTools: async (_, entries) => ({
      visible: new Set(entries.map(e => e.tool)), executionMode: "full-access",
    }),
  });
  const overlays = pr && new SqliteOverlayStore(db);
  const host = createTestDesktopBackendRegistry({
    codexClient: client, turnRouting: routing,
    ...(pr ? { resolveDefaultPrAutoDispatchEnabled: () => pr.defaultAutoFix } : {}),
    overlayStore: overlays ?? createOverlayStoreMock({ overlays: {
      "codex:parent": { backend: "codex", threadId: "parent", model: sourceModel, extraLinkedDirectories: [] },
    } }),
    threadTitleGenerationService: null, createScratchProjectDirectory: async () => tempDir,
  });
  const prompt = new PromptTemplateService(tempDir);
  await prompt.upsert({ name: "work", body: "PRIVATE TASK" });
  Object.assign(host, {
    resolveThreadFileAccessRoots: async () => [tempDir], resolveThreadWorkspaceCwd: async () => tempDir,
    resolveAgentCallerExecutionMode: async () => "full-access", getThreadAgentMetadata: async () => ({ name: "Parent" }),
    promptTemplateOwner: async () => ({ service: prompt }), currentTurnInputSource: () => "desktop",
  });
  host.assignedAgents = new DesktopAssignedAgents(host, new AssignedAgentStore(db, () => true));
  const scripts = new ScriptService(host, new ScriptRegistry(
    new ScriptStore(db), new ScriptFileStore(tempDir, tempDir), [], compileScript,
  ));
  const finished = Promise.withResolvers<WorkflowRun>();
  class ObservedStore extends WorkflowGraphStore {
    override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
      super.save(run, ...steps);
      if (run.status !== "running") finished.resolve(run);
    }
  }
  const graphs = new ObservedStore(db, path.join(tempDir, "graphs"), []);
  const workflows = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, graphs, scripts);
  const catalogs: ResolvedAgentToolCatalog[] = resolveAgentToolCatalogs({
    scriptHandler: scripts.handle, workflowHandler: workflows.handle, assignedAgentHandler: host.assignedAgents.handle,
    routingTools: { access: async () => "full-access", service: routing },
    threadOrchestrationHandler: host["threadOrchestrationHandler"],
  });
  const call = async (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const router = catalogs.find(c => c.router.acceptsMcpToolCall({ tool }))!.router;
    const response = await router.handleMcpToolCall({ ...actor, tool, args, signal });
    expect(response.isError, JSON.stringify(response.structuredContent)).toBeFalsy();
    return response.structuredContent!;
  };
  onTestFinished(async () => {
    workflows.stop();
    await host.close();
    await server.close();
    db.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  });
  await host.publishLocalEvent({ backend: "codex", notification: {
    method: "turn/started", params: { threadId: "parent", turnId: "turn", turn: { id: "turn" } },
  } });
  await factoryRouting(routing, { action: "upsert", rule, expectedVersion: 0 });
  return { host, call, server, client, store, routing, graphs, workflows, finished, tempDir, models, prompt, overlays,
    offer: (from: number) => { offered = models.slice(from); } };
}

it("rechecks an ordered profile through the QuickJS guest, MCP handoff and actual registry admission", async () => {
  const { host, call, server, client, store, routing, offer } = await fixture();
  const context = { callerKind: "script", provenance: "desktop", stepKind: "handoff", backend: actor.backend };
  const { writes: preview } = await measureSqliteWrites(async () => {
    const dry = await factoryRouting(routing, { action: "preview", context, selection });
    expect(await call("routing_rule_test", { context, selection })).toEqual(JSON.parse(JSON.stringify(dry.decision)));
    expect(dry.decision?.trace?.chosenIndex).toBe(1);
  });
  expect(preview.commits).toBe(0);
  const capabilities = { tools: ["routing_rule_test", "handoff_task"] };
  const slug = "delegate";
  await call("script_upsert", { slug, scope: "agent", capabilities, source: `export default async function(ctx) {
    const selection = ctx.input.selection;
    const dry = await ctx.agent.select({ selection, stepKind: "handoff" });
    const child = await ctx.agent.start({ selection, task: "PRIVATE TASK", workspaceMode: "none" });
    return { preview: dry.trace.chosenIndex, child: child.threadId };
  }` });
  const dispatch = host.callScriptTool.bind(host);
  // Route through the in-process MCP server while keeping the registry's
  // live caller, argument validation, grants and launch path.
  Object.assign(host, { agentToolMcpServer: server });
  vi.spyOn(host, "callScriptTool").mockImplementation((actor, name, ...args) => {
    if (name === "handoff_task") offer(1);
    return dispatch(actor, name, ...args);
  });
  const result = await call("script_run", { slug, scope: "agent", input: { selection } });
  expect(result).toMatchObject({ status: "succeeded", result: { preview: 1 },
    routes: [{ trace: { chosenIndex: 2, phase: "dispatch" }, matchedRules: [{ id: "plan", version: 1 }] }] });
  expect(client.startTurnCalls.map(call => call.model)).toEqual(["second"]);
  store.delete(rule.id);
  expect(store.recent()[0]).toMatchObject({ effective: { model: "second" }, selection: { callerKind: "script" } });
  expect(JSON.stringify(store.recent())).not.toContain("PRIVATE TASK");
});

it("keeps selection provenance through a durable QuickJS handoff and reuses its exact task", async () => {
  const { host, call, client, server, offer } = await fixture();
  Object.assign(host, { agentToolMcpServer: server });
  const slug = "delegate-once";
  const capabilities = { tools: ["workflow_task_start"] };
  const { revision } = await call("script_upsert", { slug, scope: "agent", capabilities,
    source: `export default async function(ctx) {
      return ctx.tools.workflow_task_start({ stepId: "check", selection: ctx.input.selection,
        workspaceMode: "none", task: "Review", waitForCompletion: false, timeoutMs: 60000 });
    }` });
  const run = () => call("script_run", { slug, scope: "agent", revision, input: { selection } });
  offer(1);
  const first = await run();
  expect(first).toMatchObject({ status: "succeeded", result: { taskId: expect.any(String), status: "running" },
    routes: [{ trace: { chosenIndex: 2, phase: "dispatch" }, matchedRules: [{ id: "plan", version: 1 }],
      selection: { callerKind: "script", stepKind: "handoff", provenance: "desktop" } }] });
  offer(0);
  const { taskId } = first.result as { taskId: string };
  expect(await run()).toMatchObject({ status: "succeeded", result: { taskId } });
  expect(client.startTurnCalls.map(call => call.model)).toEqual(["second"]);
  await call("workflow_task_cancel", { taskId });
});

it("refuses task workspace overrides and role dispatch without a separate grant before launching", async () => {
  const { host, call, client, server } = await fixture();
  Object.assign(host, { agentToolMcpServer: server });
  const slug = "delegate-denied";
  await call("script_upsert", { slug, scope: "agent", capabilities: { tools: ["workflow_task_start"] },
    source: `export default async function(ctx) {
      try {
        return await ctx.tools.workflow_task_start({ stepId: "blocked", ...ctx.input,
          task: "Review", waitForCompletion: false, timeoutMs: 60000 });
      } catch (error) {
        return { code: error.code };
      }
    }` });
  const run = (input: unknown) => call("script_run", { slug, scope: "agent", input });
  const assigned = { worker: { kind: "role", role: "reviewer" } };
  expect(await run({ selection: assigned })).toMatchObject({ result: { code: "CAPABILITY_DENIED" } });
  expect(await run({ selection, workspaceMode: "project_local" })).toMatchObject({ result: { code: "VALIDATION_ERROR" } });
  expect(client.startTurnCalls).toHaveLength(0);
});

it.each([1, 2])("rechecks workflow admission with %i models removed, never charging a blocked turn", async removed => {
  const { host, call, client, store, graphs, finished, offer } = await fixture();
  const listeners = new Set<(event: AgentEvent) => void>();
  const start = host.startAutomationHeadlessTurn.bind(host);
  Object.assign(host, {
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    startAutomationHeadlessTurn: async (params: Parameters<typeof start>[0]) => {
      offer(removed);
      const response = await start(params);
      for (const listener of listeners) listener({ backend: "codex", notification: {
        method: "thread/turnQueue/updated", params: {
          automationRunId: params.automationRunId, status: "terminal", terminalStatus: "turn/completed", turnId: response.turnId,
        },
      } } as AgentEvent);
      return response;
    },
  });
  graphs.publish({
    id: "route", slug: "route", version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
    nodes: [{ type: "agent_turn", id: "step", template: "work", selection, timeoutMs: 60000, costUsd: 1 }],
    edges: [{ from: "step", port: "ok", exit: "done" }],
  });
  await call("workflow_trigger", { slug: "route", input: {} });
  const run = await finished.promise;
  expect(client.startTurnCalls.map(call => call.model)).toEqual(removed === 1 ? ["second"] : []);
  expect(run.status).toBe(removed === 1 ? "succeeded" : "failed");
  store.delete(rule.id);
  const detail = await call("workflow_runs", { runId: run.id });
  expect(detail).toMatchObject({ steps: [{ routes: [{ trace: { itemIndex: 0, phase: "dispatch" },
    matchedRules: [{ id: "plan", version: 1 }] }] }] });
  expect(JSON.stringify(detail)).not.toContain("PRIVATE TASK");
});

it("retains one receipt commit for a selector with no matching rule", async () => {
  const { routing } = await fixture();
  const { writes } = await measureSqliteWrites(() => routing.admitSelection({
    context: { backend: "codex", callerKind: "workflow" },
    selection: { model: { kind: "group", members: group } },
  }, "thread"));
  expectSqliteWriteBudget({ scenario: "factory-selector-admission", note: "One audited selection across all fallback hops", writes });
});

it("distinguishes declared workers, role and repository defaults from the engine and provider", async () => {
  const { host, call } = await fixture();
  const role = {
    slug: "lead", name: "Lead", description: "Review", mode: "isolated", scope: "profile",
    defaultBackend: "codex", defaultModel: "first", defaultReasoningEffort: "low",
  } as const;
  const projectKey = "directory:/B";
  host.assignedAgents!.store.upsert(role);
  host.assignedAgents!.store.upsert({ ...role, scope: "project", projectKey, defaultModel: "second" });
  const context = { backend: "codex", callerKind: "workflow" };
  const preview = (worker: FactorySelection["worker"], extra = {}) =>
    call("routing_rule_test", { context: { ...context, ...extra }, selection: { worker, reason: "Review" } });
  const named = { kind: "worker", agent: "lead" } as const;
  const byRole = { kind: "role", role: "lead" } as const;
  const free = { kind: "unassigned" } as const;
  expect(await preview(named)).toMatchObject({ trace: { worker: named, source: "role" }, effective: { model: "first" } });
  expect(await preview(byRole, { projectKey })).toMatchObject({
    trace: { worker: byRole, source: "repository", defaults: { role: { model: "first" }, repository: { model: "second" } } },
    effective: { model: "second" },
  });
  expect(await preview(free, { model: "second" })).toMatchObject({ trace: { source: "engine" }, effective: { model: "second" } });
  expect(await preview(free)).toMatchObject({ trace: { source: "provider" }, effective: { model: "first" } });
  expect(await preview({ kind: "role", role: "removed" })).toMatchObject({ auditReason: "rejected" });
});

it.each(["worker", "role"] as const)("starts an assigned %s on its authorized model through handoff_task", async kind => {
  const { host, call, client, tempDir } = await fixture();
  host.assignedAgents!.store.upsert({
    slug: "reviewer", name: "Reviewer", description: "Review", mode: "isolated", scope: "profile",
    defaultBackend: "codex", defaultModel: "second", defaultReasoningEffort: "low", toolAllowlist: [],
  });
  const worker = kind === "worker" ? { kind, agent: "reviewer" } : { kind, role: "reviewer" };
  const controller = new AbortController();
  const response = await call("handoff_task", { task: "PRIVATE TASK", selection: { worker } }, controller.signal);
  controller.abort();
  expect(client.interruptTurnCallCount).toBe(0);
  expect(response).toMatchObject({ assigned: true, route: { trace: { worker, source: "role" } } });
  expect(client.lastStartThreadParams).toMatchObject({ cwd: tempDir, model: "second" });
  expect(client.lastStartTurnParams).toMatchObject({ model: "second", reasoningEffort: "low" });
  const { threadId, turnId } = response as { threadId: string; turnId: string };
  expect(host.assignedAgents!.store.tools({ backend: "codex", threadId })).toEqual([]);
  await host.publishLocalEvent({ backend: "codex", notification: {
    method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
  } });
});

it("blocks an ineligible bounded prompt without model spend", async () => {
  const { call, host, offer } = await fixture();
  offer(2);
  const generate = vi.spyOn(host, "generateStructuredObject").mockRejectedValue(new Error("Unexpected model call"));
  const slug = "prompt";
  await call("script_upsert", { slug, scope: "agent", capabilities: { agentPrompt: true },
    source: `export default async function(ctx) {
      return await ctx.agent.prompt({ prompt: "PRIVATE TASK", selection: ctx.input.selection });
    }` });
  const result = await call("script_run", { slug, scope: "agent", input: { selection } });
  expect(result).toMatchObject({ status: "failed", frontierCostMicros: 0, agentPromptCount: 0,
    routes: [{ auditReason: "rejected", trace: { hops: [0, 1, 2] } }] });
  expect(generate).not.toHaveBeenCalled();
});

const singleton = {
  slug: "reviewer", name: "Reviewer", description: "Review", mode: "singleton", scope: "profile",
  defaultBackend: "codex", defaultModel: "first", defaultReasoningEffort: "low",
} as const;
const reviewer = { kind: "role", role: "reviewer" } as const;

function completeAssignedTurns(host: Awaited<ReturnType<typeof fixture>>["host"]) {
  const start = host.startAssignedTurn.bind(host);
  return vi.spyOn(host, "startAssignedTurn").mockImplementation(async (...args) => {
    const turn = await start(...args);
    if (turn !== "busy") await host.publishLocalEvent({ backend: actor.backend, notification: {
      method: "turn/completed", params: { threadId: args[0].threadId, turnId: turn.turnId,
        turn: { id: turn.turnId, status: "completed", output: [] } },
    } });
    return turn;
  });
}

it("previews the same repository role, model and scoped prompt as manual dispatch without starting a child", async () => {
  const { host, graphs, workflows, finished, tempDir } = await fixture();
  const projectKey = "directory:" + tempDir;
  Object.assign(host, { getCachedThreadSummary: () => ({ projectKey, linkedDirectories: [] }) });
  host.assignedAgents!.store.upsert(singleton);
  host.assignedAgents!.store.upsert({ ...singleton, mode: "isolated", scope: "project", projectKey, defaultModel: "second" });
  const turns = completeAssignedTurns(host);
  const ref = { slug: "review", version: 1 };
  graphs.publish({
    ...ref, id: ref.slug, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
    nodes: [{ type: "agent_turn", id: "step", template: "work", selection: { worker: reviewer }, timeoutMs: 60000, costUsd: 1 }],
    edges: [{ from: "step", port: "ok", exit: "done" }],
  });
  const args = { ...ref, setupRevision: 0 };
  const preview = await workflows.desktop({ actor, operation: "workflow_run_preview", args });
  expect(preview).toMatchObject({ rows: [{
    worker: "reviewer", prompt: { key: "work", version: expect.any(String) },
    route: { backend: "codex", source: "repository", model: "second" },
  }] });
  expect(JSON.stringify(preview)).not.toContain("PRIVATE TASK");
  expect(turns).not.toHaveBeenCalled();
  await workflows.desktop({ actor, operation: "workflow_trigger", args });
  expect(await finished.promise).toMatchObject({ status: "succeeded" });
  expect(turns).toHaveBeenCalledOnce();
  expect(turns.mock.calls[0]![0].model).toBe("second");
});

it.each(["singleton", "isolated"] as const)("keeps a new %s role out of Auto-fix when its checkout changes PRs", async mode => {
  const { host, client, overlays, tempDir } = await fixture(undefined, { defaultAutoFix: true });
  if (!overlays) throw new Error("Missing PR fixture");
  const parent = { backend: actor.backend, threadId: actor.threadId };
  await overlays.setThreadPrAutoDispatchEnabled({ ...parent, enabled: false });
  const assigned = host.assignedAgents!;
  Object.assign(host, { getCachedThreadSummary: () => ({ projectKey: "directory:" + tempDir, linkedDirectories: [] }) });
  assigned.store.upsert({ ...singleton, mode, scope: "project", projectKey: "directory:" + tempDir });
  const turns = completeAssignedTurns(host);
  const dispatch = () => assigned.dispatch(actor, singleton.slug, "Review", {}, "workflow", undefined, undefined,
    undefined, { origin: { runId: "r", slug: "g", nodeId: "n" }, accepted: () => {} }, { worker: reviewer });
  await dispatch();
  const worker = { backend: actor.backend, threadId: turns.mock.calls[0]![0].threadId };
  expect(worker.threadId).not.toBe(parent.threadId);
  expect(await overlays.getThreadOverlayState(worker)).toMatchObject({ prAutoDispatchEnabled: false });
  const elect = async (prKey: string) => {
    await overlays.syncThreadPrAutoDispatchCandidatesBatch({
      threads: [parent, worker].map(ref => ({ ...ref, prKeys: [prKey] })), now: Date.now(),
    });
    return overlays.getPrAutoDispatchCandidateWinner({ prKey });
  };
  // The same checkout can move to a different PR after the role turn ends.
  expect(await elect("github.com/example/repo#1")).toBeUndefined();
  expect(await elect("github.com/example/repo#2")).toBeUndefined();
  await overlays.setThreadPrAutoDispatchEnabled({ ...parent, enabled: true });
  expect(await elect("github.com/example/repo#2")).toMatchObject(parent);
  await overlays.setThreadPrAutoDispatchEnabled({ ...parent, enabled: false });
  await overlays.setThreadPrAutoDispatchEnabled({ ...worker, enabled: true });
  if (mode === "singleton") {
    vi.spyOn(host, "isThreadActiveForService").mockResolvedValue(true);
    vi.spyOn(client, "startTurn").mockResolvedValueOnce({ threadId: worker.threadId, turnId: "turn-2" });
    const create = vi.spyOn(host, "startThread");
    await dispatch();
    expect(create).not.toHaveBeenCalled();
    expect(turns.mock.calls[1]![0]).toMatchObject(worker);
  }
  expect(await elect("github.com/example/repo#2")).toMatchObject(worker);
  // Ordinary thread creation must still honor the desktop preference.
  vi.spyOn(client, "startThread").mockResolvedValueOnce({ threadId: "regular" });
  const regular = await host.startThread({ backend: actor.backend, cwd: tempDir });
  expect(await overlays.getThreadOverlayState(regular)).toMatchObject({ prAutoDispatchEnabled: true });
});

it("journals the B role, model and combined prompt for a Forge event with same-name A and B workers", async () => {
  const { host, client, graphs, workflows, tempDir } = await fixture();
  const a = path.join(tempDir, "one", "repo");
  const b = path.join(tempDir, "two", "repo");
  const store = host.assignedAgents!.store;
  const configure = async (projectPath: string, label: string, defaultModel: string) => {
    const role = store.upsert({ ...singleton, scope: "project", projectKey: "directory:" + projectPath,
      defaultModel, instructionsTemplateId: "guide", toolAllowlist: [] });
    const service = new PromptTemplateService(tempDir, { projectPath });
    const task = await service.upsert({ scope: "repository", name: "work", body: "Task " + label });
    const guide = await service.upsert({ scope: "repository", name: "guide", body: "Guide " + label });
    return { role, task, guide };
  };
  const first = await configure(a, "A", "first");
  const second = await configure(b, "B", "second");
  const workerA = { backend: actor.backend, threadId: "worker-a" };
  store.bind(first.role, workerA);
  Object.assign(host, {
    resolveThreadFileAccessRoots: async () => [a, b],
    resolveThreadWorkspaceCwd: async (_: string, id: string) => id === actor.threadId || id === workerA.threadId ? a : b,
    promptTemplateOwner: async ({ scriptProject = a }) => ({
      service: new PromptTemplateService(tempDir, { projectPath: scriptProject }),
    }),
  });
  const assigned = completeAssignedTurns(host);
  const graph = graphs.publish({
    id: "scope", slug: "scope", version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
    nodes: [{ type: "agent_turn", id: "step", template: "work", selection: { worker: reviewer }, timeoutMs: 5000, costUsd: 1 }],
    edges: [{ from: "step", port: "ok", exit: "done" }],
  });
  const forge = { owner: actor, event: "ci-failure", project: b, prKey: "github.com/example/repo#1",
    repository: { host: "github.com", owner: "example", repo: "repo", provider: "github" } } as const;
  const engine = workflows["engine"](actor, forge);
  const run = await engine.drive(engine.create(graph, {}, actor, {}, { source: "forge", forge }));
  expect(run.status).toBe("succeeded");
  expect(client.lastStartThreadParams).toMatchObject({ cwd: b, model: "second" });
  expect(client.startTurnCalls).toMatchObject([{ model: "second", input: [{ text: "Guide B\n\nTask B" }] }]);
  expect(store.get(singleton.slug, first.role.projectKey)?.activeSingletonThreadRef).toEqual(workerA);
  expect(assigned.mock.calls[0]?.[0].routing).toMatchObject({ projectKey: "directory:" + b, provenance: "forge" });
  const detail = graphs.runs(actor, run.id);
  // The owner sees the exact directory. Receipts deliberately omit local paths.
  expect(detail.steps?.[0]?.routes?.[0]?.selection).not.toHaveProperty("projectKey");
  expect(detail.steps?.[0]).toMatchObject({
    prompts: [{ itemIndex: 0, digest: createHash("sha256").update("Guide B\n\nTask B").digest("hex"),
      selections: [{ key: "work", version: second.task.version }, { key: "guide", version: second.guide.version }] }],
    routes: [{ selection: { provenance: "forge" }, effective: { model: "second" },
      trace: { phase: "dispatch", worker: reviewer, itemIndex: 0 } }],
    accounting: [{ taskId: expect.any(String), taskStatus: "completed" }],
  });
  expect(JSON.stringify(detail)).not.toContain("Guide B");
});

it("releases the singleton queue ticket without launching if the caller cancels before admission", async () => {
  const { host, client } = await fixture();
  const store = host.assignedAgents!.store;
  store.upsert(singleton);
  const cancellation = new AbortController();
  const release = vi.spyOn(store, "release");
  const events: string[] = [];
  vi.spyOn(store, "first").mockImplementationOnce(() => {
    events.push("queued");
    cancellation.abort();
    events.push("cancelled", "available");
    return true;
  });
  const result = await host["threadOrchestrationHandler"]({
    operation: "handoff_task", context: actor, signal: cancellation.signal,
    args: { task: "Review", selection: { worker: reviewer } },
  });
  expect(events).toEqual(["queued", "cancelled", "available"]);
  expect(result.ok).toBe(false);
  expect(release).toHaveBeenCalledTimes(1);
  expect(client.startTurnCalls).toEqual([]);
});

it("skips workers' incompatible backends and Codex providers during preview", async () => {
  const { host, call, models } = await fixture();
  const store = host.assignedAgents!.store;
  const agent = store.upsert(singleton);
  models.push(Object.assign({ ...models[0]!, id: "@other/first" }, { providerId: "other" }));
  const members = [{ backend: "claude", model: "first" }, { backend: "codex", model: "@other/first" }, group[1]];
  const preview = () => call("routing_rule_test", { context: { backend: "codex", callerKind: "workflow" },
    selection: { worker: reviewer, model: { kind: "group", members } } });
  expect(await preview()).toMatchObject({ trace: { chosenIndex: 1, skipped: [{ index: 0 }] } });
  store.bind(agent, { backend: "codex", threadId: "worker" });
  expect(await preview()).toMatchObject({ trace: { chosenIndex: 2, skipped: [{ index: 0 }, { index: 1 }] } });
});

it("looks up Forge worker instructions in the selected project", async () => {
  const { host } = await fixture();
  host.assignedAgents!.store.upsert({ ...singleton, instructionsTemplateId: "work" });
  const lookup = vi.spyOn(host, "promptTemplateOwner").mockRejectedValue(new Error("Stop after lookup"));
  const roots = vi.spyOn(host, "resolveThreadFileAccessRoots");
  const scope = { forgeProject: "/B", origin: { runId: "r", slug: "g", nodeId: "n" }, accepted: () => {} };
  await expect(host.assignedAgents!.dispatch(actor, singleton.slug, "Review", {}, "workflow", undefined, undefined,
    undefined, scope)).rejects.toThrow("Forge project outside");
  expect(lookup).not.toHaveBeenCalled();
  roots.mockResolvedValue(["/A", "/B"]);
  await expect(host.assignedAgents!.dispatch(actor, singleton.slug, "Review", {}, "workflow", undefined, undefined,
    undefined, scope))
    .rejects.toThrow("Stop after lookup");
  expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ scriptProject: "/B" }), true);
});

it("resolves a direct handoff profile with the live calling turn's provenance", async () => {
  const { call, routing } = await fixture();
  await factoryRouting(routing, { action: "upsert", expectedVersion: 1, rule: {
    ...rule, match: { selector: "test", callerKind: "handoff", provenance: "desktop" },
  } });
  expect(await call("handoff_task", { task: "Review", selection, workspaceMode: "none" }))
    .toMatchObject({ route: { selection: { provenance: "desktop" }, effective: { model: "first" } } });
});

it("rechecks the provisional choice after creating the child and before validating its turn", async () => {
  const { host, call, client, offer, models } = await fixture();
  const start = host.startThread.bind(host);
  vi.spyOn(host, "startThread").mockImplementation(async params => {
    const child = await start(params);
    offer(1);
    Object.assign(host, { getBackendLaunchpadOptions: async () => ({ models: models.slice(1) }) });
    return child;
  });
  const result = await call("handoff_task", { task: "Review", selection, workspaceMode: "none" });
  expect(client.lastStartTurnParams?.model).toBe("second");
  expect(result).toMatchObject({ route: { trace: { chosenIndex: 2, phase: "dispatch" } } });
});

it("uses the script preview defaults instead of the source thread model", async () => {
  const { host, call, client, server } = await fixture("second");
  Object.assign(host, { agentToolMcpServer: server });
  const slug = "defaults";
  await call("script_upsert", { slug, scope: "agent", capabilities: { tools: ["routing_rule_test", "handoff_task"] },
    source: `export default async function(ctx) {
      const selection = { worker: { kind: "unassigned" } };
      const dry = await ctx.agent.select({ selection, stepKind: "handoff" });
      await ctx.agent.start({ selection, task: "Review", workspaceMode: "none" });
      return dry.effective.model;
    }` });
  const result = await call("script_run", { slug, scope: "agent", input: {} });
  expect(result).toMatchObject({ status: "succeeded", result: "first" });
  expect(client.lastStartTurnParams?.model).toBe("first");
});

it("admits legacy group selectors for prompts and handoffs, recording both hops at dispatch", async () => {
  const { host, call, client, server, offer } = await fixture();
  Object.assign(host, { agentToolMcpServer: server, generateStructuredObject: async () => ({ status: "ok", object: { text: "ok" } }) });
  const slug = "legacy";
  const dispatch = host.callScriptTool.bind(host);
  vi.spyOn(host, "callScriptTool").mockImplementation((caller, name, ...args) => {
    if (name === "handoff_task") offer(1);
    return dispatch(caller, name, ...args);
  });
  await call("script_upsert", { slug, scope: "agent", capabilities: { agentPrompt: true, tools: ["handoff_task"] },
    source: `export default async function(ctx) {
      await ctx.agent.prompt({ selector: "test", prompt: "Review" });
      await ctx.agent.start({ selector: "test", task: "Review", workspaceMode: "none" });
      return true;
    }` });
  const result = await call("script_run", { slug, scope: "agent", input: {} });
  expect(result).toMatchObject({ status: "succeeded", routes: [
    { trace: { chosenIndex: 1, phase: "dispatch" } }, { trace: { chosenIndex: 2, phase: "dispatch" } },
  ] });
  expect(client.lastStartTurnParams?.model).toBe("second");
});

it("pins a newly created Codex child's provider even when a higher-ranked model comes back", async () => {
  const { host, call, client, models } = await fixture();
  const start = host.startThread.bind(host);
  vi.spyOn(host, "startThread").mockImplementation(async params => {
    const child = await start(params);
    models.push(Object.assign({ ...models[0]!, id: "@other/first" }, { providerId: "other" }));
    return child;
  });
  const members = [{ backend: "codex", model: "@other/first" }, group[1]];
  const result = await call("handoff_task", { task: "Review", workspaceMode: "none",
    selection: { model: { kind: "group", members } } });
  expect(client.lastStartTurnParams?.model).toBe("first");
  expect(result).toMatchObject({ route: { trace: { chosenIndex: 1, skipped: [{ index: 0 }] } } });
});

it("stops before child creation and records a single rejection if all members disappear during setup", async () => {
  const { host, store, client, routing, offer } = await fixture();
  const prepare = routing.prepareSelection.bind(routing);
  vi.spyOn(routing, "prepareSelection").mockImplementation(async (...args) => {
    const settings = await prepare(...args);
    offer(2);
    return settings;
  });
  const create = vi.spyOn(host, "startThread");
  await host["threadOrchestrationHandler"]({
    operation: "handoff_task", context: actor, args: { task: "Review", selection, workspaceMode: "none" },
  });
  expect(create).not.toHaveBeenCalled();
  expect(client.startTurnCalls).toEqual([]);
  expect(store.recent()).toMatchObject([{ auditReason: "rejected", trace: { phase: "dispatch", hops: [0, 1, 2] } }]);
});

it("advances a live group when the exact helper refuses the model before starting, within one prompt budget", async () => {
  const { call, host, store } = await fixture();
  const slots = host.getProviderConcurrencyScheduler();
  const caller = buildThreadIdentityKey(actor.backend, actor.threadId);
  slots.setCap(actor.backend, 1);
  slots.markInFlight(actor.backend, caller);
  const active = vi.spyOn(host, "getActiveTurnForThread").mockReturnValue(actor);
  const requestSlot = slots.requestSlot.bind(slots);
  vi.spyOn(slots, "requestSlot").mockImplementation(params => {
    const slot = requestSlot(params);
    if (slot.decision === "held") throw Error("Caller cannot finish until its synchronous script returns");
    return slot;
  });
  const generate = vi.spyOn(host, "generateStructuredObject")
    .mockResolvedValueOnce({ status: "unavailable", reason: "configured_helper_model_unavailable" })
    .mockResolvedValueOnce({ status: "ok", object: { text: "done" } });
  await call("script_upsert", { slug: "fallback", scope: "agent", capabilities: { agentPrompt: true },
    source: `export default async function(ctx) {
      return await ctx.agent.prompt({ prompt: "PRIVATE TASK", selection: ctx.input.selection });
    }` });
  const result = await call("script_run", { slug: "fallback", scope: "agent", input: { selection } });
  expect(generate.mock.calls.map(([request]) => request.model)).toEqual(["first", "second"]);
  expect(slots.isThreadInFlight(actor.backend, caller)).toBe(true);
  expect(result).toMatchObject({ status: "succeeded", result: "done", agentPromptCount: 1 });
  expect(store.recent()[0]).toMatchObject({ effective: { model: "second" }, trace: {
    chosenIndex: 2, requested: selection, failures: [{ index: 1, reason: "model_unavailable" }],
  } });
  expect(JSON.stringify(store.recent())).not.toContain("PRIVATE TASK");

  // Neither a stale actor nor a replacement turn can lend this reservation.
  active.mockReturnValue({ ...actor, turnId: "replacement" });
  expect(await call("script_run", { slug: "fallback", scope: "agent", input: { selection } }))
    .toMatchObject({ status: "failed", agentPromptCount: 0 });
  expect(generate).toHaveBeenCalledTimes(2);
  expect(slots.isThreadInFlight(actor.backend, caller)).toBe(true);
});

it("serializes simultaneous helper calls sharing the same live caller reservation", async () => {
  const { call, host } = await fixture();
  const slots = host.getProviderConcurrencyScheduler();
  const caller = buildThreadIdentityKey(actor.backend, actor.threadId);
  slots.setCap(actor.backend, 1);
  slots.markInFlight(actor.backend, caller);
  const started = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let waiting = false;
  vi.spyOn(host, "getActiveTurnForThread").mockImplementation(() => {
    if (waiting) queued.resolve();
    return actor;
  });
  const generate = vi.spyOn(host, "generateStructuredObject").mockImplementation(async () => {
    started.resolve();
    await finish.promise;
    return { status: "ok", object: { text: "done" } };
  });
  await call("script_upsert", { slug: "share", scope: "agent", capabilities: { agentPrompt: true },
    source: `export default async function(ctx) {
      return await ctx.agent.prompt({ prompt: "Review", selection: ctx.input.selection });
    }` });
  const run = () => call("script_run", { slug: "share", scope: "agent", input: { selection } });
  const first = run();
  await started.promise;
  waiting = true;
  const second = run();
  await queued.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  const concurrent = generate.mock.calls.length;
  finish.resolve();
  expect(await Promise.all([first, second])).toMatchObject([{ status: "succeeded" }, { status: "succeeded" }]);
  expect(concurrent).toBe(1);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(slots.isThreadInFlight(actor.backend, caller)).toBe(true);
});

it("keeps one durable task, child and accepted turn across provider refusal and redelivery", async () => {
  const { host, call, client, server, store } = await fixture();
  Object.assign(host, { agentToolMcpServer: server });
  const start = vi.spyOn(client, "startTurn").mockRejectedValueOnce(new ModelStartRefused("overloaded"));
  const create = vi.spyOn(client, "startThread");
  const args = { stepId: "review", selection, task: "Review", workspaceMode: "none", waitForCompletion: false, timeoutMs: 60000 };
  const task = await call("workflow_task_start", args);
  expect(start.mock.calls.map(([params]) => params.model)).toEqual(["first", "second"]);
  expect(create).toHaveBeenCalledTimes(1);
  expect(task).toMatchObject({ status: "running", turn: { threadId: start.mock.calls[0]![0].threadId },
    modelRoute: { chosenIndex: 2, skipped: [{ index: 0 }], failures: [{ index: 1, reason: "overloaded" }] } });
  expect(await call("workflow_task_start", args)).toEqual(task);
  expect(start).toHaveBeenCalledTimes(2);
  expect(store.recent()[0]?.trace).toMatchObject({ failures: [{ index: 1, reason: "overloaded" }], chosenIndex: 2 });
});

it.each(["success", "exhausted", "ambiguous", "revoked", "cancel"] as const)(
  "keeps the workflow journal authoritative after provider failure (%s)", async scenario => {
    const { call, host, client, store, graphs, finished } = await fixture();
    let taskId: string | undefined;
    const listeners = new Set<(event: AgentEvent) => void>();
    const submit = host.startAutomationHeadlessTurn.bind(host);
    Object.assign(host, {
      onEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      startAutomationHeadlessTurn: async (params: Parameters<typeof submit>[0]) => {
        taskId = params.automationRunId;
        const turn = await submit(params);
        for (const listener of listeners) listener({ backend: "codex", notification: {
          method: "thread/turnQueue/updated", params: {
            automationRunId: params.automationRunId, status: "terminal", terminalStatus: "turn/completed", turnId: turn.turnId,
          },
        } } as AgentEvent);
        return turn;
      },
    });
    const send = client.startTurn.bind(client);
    const start = vi.spyOn(client, "startTurn").mockImplementationOnce(async () => {
      if (scenario === "ambiguous") throw Object.assign(Error("PRIVATE TASK 429"), { retryable: true, effects: "none" });
      if (scenario === "revoked") store.delete(rule.id);
      throw new ModelStartRefused("overloaded");
    });
    if (scenario === "exhausted") start.mockRejectedValueOnce(new ModelStartRefused("overloaded"));
    if (scenario === "cancel") start.mockImplementationOnce(async () => {
      await call("workflow_task_cancel", { taskId });
      throw Error("Acceptance unknown");
    });
    let spare: string | undefined;
    if (scenario === "success") {
      const slots = host.getProviderConcurrencyScheduler();
      // The fixture also has a live parent. Leave two worker slots.
      slots.setCap("codex", slots.statusForProvider("codex").inFlightCount + 2);
      start.mockImplementationOnce(async params => {
        // Simulate backend-registry-wiring observing turn/started before startTurn returns.
        slots.markInFlight("codex", buildThreadIdentityKey("codex", params.threadId));
        spare = slots.requestSlot({ provider: "codex", id: "other", threadKey: "other", tier: "background" }).decision;
        return send(params);
      });
    }
    const create = vi.spyOn(client, "startThread");
    graphs.publish({
      id: "route", slug: "route", version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
      nodes: [{ type: "agent_turn", id: "step", template: "work", selection, timeoutMs: 60000, costUsd: 1 }],
      edges: [{ from: "step", port: "ok", exit: "done" }],
    });
    await call("workflow_trigger", { slug: "route", input: {} });
    const run = await finished.promise;
    const retried = scenario === "success" || scenario === "exhausted" || scenario === "cancel";
    expect(start.mock.calls.map(([params]) => params.model)).toEqual(retried ? ["first", "second"] : ["first"]);
    expect(create).toHaveBeenCalledTimes(1);
    const success = scenario === "success";
    if (success) expect(spare).toBe("admitted");
    expect(run.status).toBe(success ? "succeeded" : scenario === "cancel" ? "cancelled" : "failed");
    const detail = await call("workflow_runs", { runId: run.id });
    expect(JSON.stringify(detail)).not.toContain("PRIVATE TASK");
    expect(detail).toMatchObject({ steps: [{ accounting: [{
      taskStatus: success ? "completed" : scenario === "cancel" ? "cancelled" : "failed",
      estimatedMicros: success || scenario === "ambiguous" || scenario === "cancel" ? 1_000_000 : 0,
      ...(success ? { requested: { effective: { model: "second" } } } : {}),
    }] }] });
    if (scenario === "cancel") return;
    const trace = store.recent()[0]?.trace;
    expect(trace?.failures?.map(f => f.reason)).toEqual(scenario === "ambiguous" ? ["unconfirmed"]
      : scenario === "exhausted" ? ["overloaded", "overloaded"] : ["overloaded"]);
    expect(trace?.stopped).toBe(success ? undefined : scenario === "revoked" ? "blocked"
      : scenario === "ambiguous" ? "unconfirmed" : "exhausted");
  },
);

it("persists exhaustion without billing refused helpers or reopening the guest shot", async () => {
  const { call, host, store } = await fixture();
  const generate = vi.spyOn(host, "generateStructuredObject")
    .mockResolvedValue({ status: "unavailable", reason: "configured_helper_model_unavailable" });
  await call("script_upsert", { slug: "refuse", scope: "agent", capabilities: { agentPrompt: true },
    source: `export default async function(ctx) {
      try { await ctx.agent.prompt({ prompt: "PRIVATE TASK", selection: ctx.input.selection }); } catch {}
      return await ctx.agent.prompt({ prompt: "SECOND TASK", selection: ctx.input.selection });
    }` });
  const { result, writes } = await measureSqliteWrites(() =>
    call("script_run", { slug: "refuse", scope: "agent", input: { selection } }));
  expect(generate.mock.calls.map(([request]) => request.model)).toEqual(["first", "second"]);
  expect(result).toMatchObject({ status: "failed", agentPromptCount: 0, frontierCostMicros: 0 });
  const history = await call("script_runs", { slug: "refuse", scope: "agent" });
  expect(JSON.stringify(history)).toContain('"stopped":"exhausted"');
  expect(JSON.stringify(history)).not.toContain("PRIVATE TASK");
  expect(store.recent()[0]?.trace?.failures?.map(f => f.index)).toEqual([1, 2]);
  expectSqliteWriteBudget({ scenario: "factory-model-refusal",
    note: "Two ordered prompt admissions, exhaustion and failed script receipt", writes });
});

it("never replays an invalid partial helper answer, even with a retryable-looking reason", async () => {
  const { call, host, store } = await fixture();
  const generate = vi.spyOn(host, "generateStructuredObject").mockResolvedValue({
    status: "failed", reason: "configured_helper_model_unavailable", tokenUsage: { totalTokens: 23 },
  });
  await call("script_upsert", { slug: "partial", scope: "agent", capabilities: { agentPrompt: true },
    source: `export default async function(ctx) {
      return await ctx.agent.prompt({ prompt: "PRIVATE TASK", selection: ctx.input.selection });
    }` });
  expect(await call("script_run", { slug: "partial", scope: "agent", input: { selection } }))
    .toMatchObject({ status: "failed", agentPromptCount: 1 });
  expect(generate).toHaveBeenCalledTimes(1);
  expect(store.recent()[0]?.trace?.stopped).toBe("unconfirmed");
});

it.each(["before", "after"])("stops on a busy assigned worker %s fallback admission", async phase => {
  const { host, client, store } = await fixture();
  host.assignedAgents!.store.upsert({ ...singleton, mode: "isolated" });
  const original = host.startAssignedTurn.bind(host);
  const turns = completeAssignedTurns(host);
  const start = vi.spyOn(client, "startTurn").mockRejectedValueOnce(new ModelStartRefused("overloaded"));
  if (phase === "before") turns.mockImplementationOnce(original).mockResolvedValueOnce("busy");
  else start.mockRejectedValueOnce(new CodexThreadBusyBeforeStartError("busy"));
  const create = vi.spyOn(client, "startThread");
  await expect(host.assignedAgents!.dispatch(actor, singleton.slug, "Review", {}, "workflow", undefined, undefined,
    undefined, { origin: { runId: "r", slug: "g", nodeId: "n" }, accepted: () => {} }, { ...selection, worker: reviewer }))
    .rejects.toThrow(/busy/i);
  expect(turns).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledTimes(1);
  expect(store.recent()[0]?.trace).toMatchObject({ stopped: "blocked", failures: [{ index: 1, reason: "overloaded" }] });
});

it("recovers within a single assigned worker instead of starting a replacement", async () => {
  const { host, client } = await fixture();
  host.assignedAgents!.store.upsert({ ...singleton, mode: "isolated" });
  const turns = completeAssignedTurns(host);
  const start = vi.spyOn(client, "startTurn").mockRejectedValueOnce(new ModelStartRefused("overloaded"));
  await host.assignedAgents!.dispatch(actor, singleton.slug, "Review", {}, "workflow", undefined, undefined,
    undefined, { origin: { runId: "r", slug: "g", nodeId: "n" }, accepted: () => {} }, { ...selection, worker: reviewer });
  expect(start.mock.calls.map(([params]) => params.model)).toEqual(["first", "second"]);
  expect(new Set(turns.mock.calls.map(([ref]) => ref.threadId)).size).toBe(1);
});
