import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { AutomationScheduler } from "../automations/automation-scheduler";
import type { AutomationSchedulerOptions } from "../automations/automation-scheduler";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { builtinWorkflows } from "../workflows/builtin-workflows";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "author" };
const graph = {
  id: "orchard", slug: "orchard", version: 1, inputs: { dry: "boolean" },
  setup: {
    enabled: { type: "boolean", label: "Enable picking", required: true },
    count: { type: "integer", label: "Crates", min: 0, max: 5, default: 0 },
    variety: { type: "choice", label: "Fruit", choices: ["pear", "plum"], default: "pear" },
  },
  nodes: [
    { id: "pick", type: "tool", name: "inspect_fruit", timeoutMs: 5000,
      args: { on: "$setup.enabled", n: "$setup.count", label: "$setup.variety", preview: "$input.dry" } },
    { id: "check", type: "match", path: "setup.enabled", op: "eq", value: false, timeoutMs: 5000 },
  ],
  edges: [
    { from: "pick", port: "ok", to: "check" },
    { from: "check", port: "true", exit: "skipped" },
    { from: "check", port: "false", exit: "picked" },
  ],
  limits: { maxStepsPerRun: 2, maxIterations: 1 },
};
const ref = { slug: graph.slug, version: 1 };
it("uses the same versioned Agent setup from MCP and the desktop and freezes it at admission", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("workflow-setup-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
  let mode = "full-access";
  const output = Promise.withResolvers<unknown>();
  const tool = vi.fn(async (_actor: unknown, _tool: string, _args: unknown) => output.promise);
  const host = {
    resolveAgentCallerExecutionMode: async () => mode,
    getThreadAgentMetadata: async () => ({}),
    callScriptTool: tool,
  } as unknown as DesktopBackendRegistry;
  const owner = new WorkflowService(host, async () => ({ state: "satisfied" }), () => false, String, store, {} as import("../scripts/script-service").ScriptService);
  const router = resolveAgentToolCatalogs({ workflowHandler: owner.handle }).find(c => c.id === "automation_inspection")!.router;
  const call = (tool: string, args: Record<string, unknown>) => router.handleMcpToolCall({ ...actor, tool, args });
  const setup = (args: Record<string, unknown>) => call("workflow_setup", { ...ref, ...args });
  try {
    const published = await call("workflow_upsert", { graph });
    expect(published.isError, JSON.stringify(published.structuredContent)).toBeFalsy();
    const patch = { ...ref, action: "patch", revision: 0, values: { enabled: false } };
    const { writes: idle } = await measureSqliteWrites(async () => {
      const preview = await setup({ ...patch, action: "preview" });
      expect(preview.structuredContent).toMatchObject({ effective: { enabled: false, count: 0, variety: "pear" } });
      for (const values of [{ count: 6 }, { enabled: 0 }, { variety: "pine" }, { extra: true }]) {
        expect((await setup({ ...patch, values })).isError).toBe(true);
      }
      expect((await call("workflow_trigger", { ...ref, input: { dry: true } })).isError).toBe(true);
    });
    expectSqliteWriteBudget({ scenario: "workflow-setup-preview", note: "Preview and rejected edits", writes: idle });
    const { writes } = await measureSqliteWrites(async () => {
      expect(await owner.desktop({ actor, operation: "workflow_setup", args: patch })).toMatchObject({ revision: 1 });
    });
    expectSqliteWriteBudget({ scenario: "workflow-setup-edit", note: "Commit one setup revision", writes });
    expect((await setup(patch)).isError).toBe(true);
    expect((await setup({ action: "read" })).structuredContent).toMatchObject({ revision: 1, effective: { enabled: false } });
    expect((await call("workflow_trigger", { ...ref, input: { dry: true }, setupRevision: 0 })).isError).toBe(true);
    const start = await owner.desktop({ actor, operation: "workflow_trigger", args: { ...ref, input: { dry: true } } });
    expect(start).toHaveProperty("id");
    expect((await setup({ ...patch, revision: 1, values: { enabled: true } })).isError).toBeFalsy();
    output.resolve({ private: "hidden" });
    await vi.waitFor(() => expect(store.runs({ ...actor, turnId: "" }).runs[0]?.exit).toBe("skipped"));
    expect(tool.mock.calls[0]?.[2]).toEqual({ on: false, n: 0, label: "pear", preview: true });
    const receipt = await call("workflow_runs", { runId: (start as { id: string }).id });
    expect(receipt.structuredContent).toMatchObject({ steps: [{ port: "true" }, { port: "ok" }] });
    expect(JSON.stringify(receipt)).not.toContain("hidden");
    const copied = await call("workflow_copy", { ...ref, newSlug: "copy", newId: "copy" });
    expect(copied.isError).toBeFalsy();
    expect((await setup({ action: "read", slug: "copy" })).structuredContent)
      .toMatchObject({ revision: 0, values: {}, missing: ["enabled"] });
    expect((await call("workflow_upsert", { graph: { ...graph, version: 2 } })).isError).toBeFalsy();
    expect((await setup({ ...patch, revision: 2 })).isError).toBe(true);
    expect((await call("workflow_versions", { slug: ref.slug })).structuredContent).toMatchObject({ result: [2, 1] });
    expect((await setup({ action: "read", version: 2 })).structuredContent)
      .toMatchObject({ activeVersion: 1, values: {}, revision: 2 });
    mode = "read-only";
    for (const action of ["read", "preview", "patch", "reset", "bind"]) {
      expect((await setup({ action, revision: 2 })).isError).toBe(true);
      await expect(owner.desktop({ actor, operation: "workflow_setup", args: { ...ref, action, revision: 2 } }))
        .rejects.toThrow("full-access");
    }
  } finally {
    owner.stop();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("admits at most one delivery per due time or pinned completion after restart and permission changes", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("workflow-delivery-");
  let db = StateDb.open(dbPath);
  const open = () => new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
  let store = open();
  const local = { ...actor, turnId: "operator" };
  let designation: string | undefined = "Apples";
  let event: (value: AgentEvent) => void = () => {};
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => designation ? { name: designation } : undefined,
    onEvent: (listener: typeof event) => { event = listener; return () => { event = () => {}; }; },
  } as unknown as DesktopBackendRegistry;
  const openOwner = () => new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String,
    store, {} as import("../scripts/script-service").ScriptService);
  let owner = openOwner();
  const scheduling = { available: () => true, changed: () => {} };
  const setup = (args: Record<string, unknown>, as = actor) =>
    owner.handle("workflow_setup", { ...ref, ...args }, { ...as, transport: "mcp" });
  const trigger = { kind: "schedule", enabled: true, input: { dry: true }, schedule: { kind: "interval", every: 1, unit: "minutes" } };
  const emit = (turnId: string) => event({ backend: actor.backend, notification: { method: "turn/completed",
    params: { threadId: actor.threadId, turnId, turn: { id: turnId, status: "completed" } } } } as AgentEvent);
  try {
    owner.start(scheduling);
    await owner.handle("workflow_upsert", { graph: { ...graph, nodes: graph.nodes.slice(1), edges: graph.edges.slice(1) } },
      { ...actor, transport: "mcp" });
    await setup({ action: "patch", revision: 0, values: { enabled: false } });
    const bound = await measureSqliteWrites(async () => {
      await setup({ action: "bind", revision: 1, binding: trigger });
    });
    expectSqliteWriteBudget({ scenario: "workflow-setup-bind", note: "Install an Agent trigger", writes: bound.writes });
    const due = owner.schedules.next()!;
    expect(due).toBeGreaterThan(Date.now());
    owner.stop();
    db.close();
    db = StateDb.open(dbPath);
    store = open();
    owner = openOwner();
    owner.start(scheduling);
    const timer = vi.fn(() => ({ unref() {} }));
    const scheduler = new AutomationScheduler({
      workflows: () => owner.schedules, now: () => due, setTimer: timer, clearTimer: () => {},
      store: { listAutomations: () => [], listEnabledDueAutomations: () => [], listDailyLimitPausedAutomations: () => [] },
    } as unknown as AutomationSchedulerOptions);
    scheduler.start();
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 0);
    designation = undefined;
    await expect(setup({ action: "read" })).rejects.toThrow("full-access");
    await scheduler.evaluateDueAutomations();
    expect(store.runs(local).runs).toEqual([]);
    designation = "Renamed";
    expect(await setup({ action: "read" }, { ...actor, threadId: "different" })).toMatchObject({ revision: 0, values: {} });
    const scheduled = await measureSqliteWrites(async () => {
      await Promise.all([scheduler.evaluateDueAutomations(), scheduler.evaluateDueAutomations()]);
      await vi.waitFor(() => expect(store.runs(local).runs).toMatchObject([
        { source: "schedule", exit: "skipped", setupRevision: 2 },
      ]));
    });
    expectSqliteWriteBudget({ scenario: "workflow-scheduled-match", note: "Claim one window with initial run checkpoint", writes: scheduled.writes });
    scheduler.stop();
    expect(owner.schedules.next()).toBe(due + 60000);
    await setup({ action: "bind", revision: 2, binding: { kind: "turn_completed", enabled: true, input: { dry: true }, turnId: "pinned" } });
    expect(owner.schedules.next()).toBeUndefined();
    emit("other");
    const notified = await measureSqliteWrites(async () => {
      emit("pinned");
      emit("pinned");
      await vi.waitFor(() => expect(store.runs(local).runs).toMatchObject([
        { source: "turn_completed", exit: "skipped" }, { source: "schedule" },
      ]));
    });
    expectSqliteWriteBudget({ scenario: "workflow-completion-match", note: "Consume one completion with initial checkpoint", writes: notified.writes });
    expect(await setup({ action: "read" })).toMatchObject({ delivered: true });
    const reset = await measureSqliteWrites(async () => {
      await setup({ action: "reset", revision: 3 });
    });
    expectSqliteWriteBudget({ scenario: "workflow-setup-reset", note: "Remove overrides and binding", writes: reset.writes });
    expect(await setup({ action: "read" })).toMatchObject({ revision: 4, missing: ["enabled"], values: {} });
  } finally {
    owner.stop();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("reaches authorized work behind a page of overdue schedules whose Agents lost access", async () => {
  const { dbPath, tempDir } = createTempStateDb("workflow-fair-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async ({ threadId }: typeof actor) => threadId === actor.threadId ? { name: "Grower" } : undefined,
  } as unknown as DesktopBackendRegistry;
  const owner = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store,
    {} as import("../scripts/script-service").ScriptService);
  const local = { ...actor, turnId: "" };
  try {
    await owner.handle("workflow_upsert", { graph: { ...graph, nodes: graph.nodes.slice(1), edges: graph.edges.slice(1) } },
      { ...actor, transport: "mcp" });
    for (let i = 0; i <= 32; i++) {
      store.setup.commit(i === 32 ? local : { ...local, threadId: "removed-" + i }, ref.slug, {
        version: 1, revision: 0, values: { enabled: false }, nextAt: 1 + i,
        binding: { kind: "schedule", enabled: true, input: { dry: true }, schedule: { kind: "interval", every: 1, unit: "minutes" } },
      }, "bind", 0);
    }
    await expect(owner.schedules.evaluate(40, () => true)).rejects.toThrow("not admitted");
    await owner.schedules.evaluate(40, () => true);
    await vi.waitFor(() => expect(store.runs(local).runs).toMatchObject([{ exit: "skipped" }]));
    expect(owner.schedules.next()).toBe(1);
  } finally {
    owner.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("never falls back to an unpinned script on an older owner", async () => {
  const { dbPath, tempDir } = createTempStateDb("workflow-pins-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({ name: "Grower" }),
  } as unknown as DesktopBackendRegistry;
  const pin = { scope: "agent", version: 7, revision: "a".repeat(64), sourceHash: "b".repeat(64) };
  const scripts = { supportsWorkflowPins: false, workflow: vi.fn(async () => ({})) };
  const owner = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store,
    scripts as unknown as import("../scripts/script-service").ScriptService);
  const caller = { ...actor, transport: "mcp" as const };
  try {
    const definition = {
      ...ref, id: ref.slug, inputs: {}, limits: graph.limits,
      nodes: [{ id: "inspect", type: "script", slug: "sample", pin, timeoutMs: 5000 }],
      edges: [{ from: "inspect", port: "ok", exit: "done" }],
    };
    await owner.handle("workflow_upsert", { graph: definition }, caller);
    for (const supported of [false, true]) {
      scripts.supportsWorkflowPins = supported;
      expect(await owner.handle("workflow_setup", { ...ref, action: "read" }, caller))
        .toMatchObject({ availability: { scriptPins: supported } });
      const run = await owner.handle("workflow_trigger", ref, caller) as { id: string };
      await vi.waitFor(() => expect(store.runs({ ...actor, turnId: "" }, run.id).runs[0]?.status)
        .toBe(supported ? "succeeded" : "failed"));
      expect(scripts.workflow).toHaveBeenCalledTimes(Number(supported));
    }
    expect(scripts.workflow).toHaveBeenCalledWith(expect.objectContaining(actor), "sample", {}, expect.any(AbortSignal), pin);
  } finally {
    owner.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
