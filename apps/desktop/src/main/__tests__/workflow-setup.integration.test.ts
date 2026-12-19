import { WorkflowEngine } from "@pwragent/owner-core/workflow-graph-engine";
import { ScriptRegistry, type SelectedScript } from "@pwragent/owner-core/script-registry";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowPin } from "@pwragent/shared/workflow-setup";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { AutomationScheduler } from "../automations/automation-scheduler";
import type { AutomationSchedulerOptions } from "../automations/automation-scheduler";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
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
    let now = due;
    const scheduler = new AutomationScheduler({
      workflows: () => owner.schedules, now: () => now, setTimer: timer, clearTimer: () => {},
      store: { listAutomations: () => [], listEnabledDueAutomations: () => [], listDailyLimitPausedAutomations: () => [] },
    } as unknown as AutomationSchedulerOptions);
    scheduler.start();
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 0);
    designation = undefined;
    await expect(setup({ action: "read" })).rejects.toThrow("full-access");
    await scheduler.evaluateDueAutomations();
    expect(store.runs(local).runs).toEqual([]);
    designation = "Renamed";
    now += 60000;
    expect(await setup({ action: "read" }, { ...actor, threadId: "different" })).toMatchObject({ revision: 0, values: {} });
    const scheduled = await measureSqliteWrites(async () => {
      await Promise.all([scheduler.evaluateDueAutomations(), scheduler.evaluateDueAutomations()]);
      await vi.waitFor(() => expect(store.runs(local).runs).toMatchObject([
        { source: "schedule", exit: "skipped", setupRevision: 2 },
      ]));
    });
    expectSqliteWriteBudget({ scenario: "workflow-scheduled-match", note: "Claim one window with initial run checkpoint", writes: scheduled.writes });
    scheduler.stop();
    expect(owner.schedules.next()).toBe(due + 120000);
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
    await owner.schedules.evaluate(40, () => true);
    expect(owner.schedules.next()).toBe(33);
    await owner.schedules.evaluate(40, () => true);
    await vi.waitFor(() => expect(store.runs(local).runs).toMatchObject([{ exit: "skipped" }]));
    expect(owner.schedules.next()).toBe(60033);
  } finally {
    owner.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("dispatches the stored script revision after publication and never falls back on mismatch or an older owner", async () => {
  const { dbPath, tempDir } = createTempStateDb("workflow-pins-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
  const host = {
    resolveThreadFileAccessRoots: async () => [tempDir],
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({ name: "Grower" }),
  } as unknown as DesktopBackendRegistry;
  const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir, tempDir), [], compileScript);
  const scripts = new ScriptService(host, registry);
  const dispatch = vi.spyOn(scripts, "workflow");
  const legacy = { workflow: vi.fn() };
  const service = (runtime: ScriptService) =>
    new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store, runtime);
  const older = service(legacy as unknown as ScriptService);
  const owner = service(scripts);
  const caller = { ...actor, transport: "mcp" as const };
  const slug = "sample";
  const publish = (value: number) => scripts.handle("script_upsert", {
    slug, source: `export default function() { return ${value} }`,
  }, caller);
  async function run(workflows: WorkflowService, version: number, expected: { status: string; exit?: string }) {
    const { id } = await workflows.handle("workflow_trigger", { ...ref, version }, caller) as { id: string };
    await vi.waitFor(() => expect(store.runs({ ...actor, turnId: "" }, id).runs[0]).toMatchObject(expected));
  }
  try {
    await publish(1);
    const { scope, revision, manifest: { version, sourceHash } } =
      await scripts.handle("script_get", { slug }, caller) as SelectedScript;
    const pin = { scope, version, sourceHash, revision } satisfies Required<WorkflowPin>;
    const inspect = { id: "inspect", type: "script", slug, pin, timeoutMs: 5000 };
    const definition = {
      ...ref, id: ref.slug, inputs: {}, limits: graph.limits,
      nodes: [inspect, { id: "verify", type: "match", path: "nodes.inspect", op: "eq", value: 1, timeoutMs: 1000 }],
      edges: [
        { from: "inspect", port: "ok", to: "verify" },
        { from: "verify", port: "true", exit: "historical" },
        { from: "verify", port: "false", exit: "wrong_revision" },
      ],
    };
    await owner.handle("workflow_upsert", { graph: definition }, caller);
    expect(await publish(2)).toMatchObject({ version: 2 });
    expect(await owner.handle("workflow_get", ref, caller)).toMatchObject({ nodes: [inspect, { id: "verify" }] });
    expect(await older.handle("workflow_setup", { ...ref, action: "read" }, caller))
      .toMatchObject({ availability: { scriptPins: false } });
    await run(older, 1, { status: "failed" });
    expect(legacy.workflow).not.toHaveBeenCalled();

    expect(await owner.handle("workflow_setup", { ...ref, action: "read" }, caller))
      .toMatchObject({ availability: { scriptPins: true } });
    await run(owner, 1, { status: "succeeded", exit: "historical" });
    const journal = expect.objectContaining({ recovering: false, runId: expect.any(String), claim: expect.any(Function) });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining(actor), slug, {}, expect.any(AbortSignal), pin,
      undefined, undefined, expect.any(Function), expect.any(Function), false, journal);
    const mismatch = { ...pin, sourceHash: "0".repeat(64) };
    await owner.handle("workflow_patch_node", { ...ref, node: { ...inspect, pin: mismatch } }, caller);
    await run(owner, 2, { status: "failed" });
    expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining(actor), slug, {}, expect.any(AbortSignal), mismatch,
      undefined, undefined, expect.any(Function), expect.any(Function), false, journal);
    expect(await scripts.handle("script_runs", { slug }, caller)).toMatchObject([
      { slug, version: 1, sourceHash, revision, status: "succeeded" },
    ]);
  } finally {
    older.stop();
    owner.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

function deliveryFixture() {
  const { dbPath, tempDir } = createTempStateDb("workflow-observe-");
  const db = StateDb.open(dbPath);
  const other = StateDb.open(dbPath);
  const open = (connection: StateDb) => new WorkflowGraphStore(connection, path.join(tempDir, "graphs"), builtinWorkflows);
  const store = open(db);
  const peer = open(other);
  const local = { ...actor, turnId: "local" };
  const listeners = new Set<(event: AgentEvent) => void>();
  const access = vi.fn(async (_actor: typeof actor) => "full-access");
  const host = {
    resolveAgentCallerExecutionMode: access,
    getThreadAgentMetadata: async () => ({ name: "Apples" }),
    onEvent(listener: (e: AgentEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as DesktopBackendRegistry;
  const owner = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String,
    store, {} as import("../scripts/script-service").ScriptService);
  const emit = () => {
    for (const listener of listeners) listener({ backend: actor.backend, notification: { method: "turn/completed",
      params: { threadId: actor.threadId, turnId: "fruit", turn: { id: "fruit", status: "completed" } } } } as AgentEvent);
  };
  const setup = (args: Record<string, unknown>) => owner.handle("workflow_setup", { ...ref, ...args }, { ...actor, transport: "mcp" });
  const binding = { kind: "turn_completed" as const, enabled: true, turnId: "fruit", input: { dry: true } };
  store.publish(validateWorkflowGraph({ ...graph, nodes: graph.nodes.slice(1), edges: graph.edges.slice(1) }));
  return { store, peer, owner, access, local, emit, setup, binding, close: () => {
    owner.stop();
    other.close();
    db.close();
    removeTempStateDbDir(tempDir);
  } };
}

it("an inspection-only instance cannot arm or consume a shared turn binding", async () => {
  const { owner, store, local, emit, setup, binding, close } = deliveryFixture();
  try {
    owner.start({ available: () => false, eventsEnabled: () => false, changed: () => {} });
    store.setup.commit(local, ref.slug, { version: 1, revision: 0, values: { enabled: true }, binding }, "bind", 0);
    emit();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(store.runs(local).runs).toEqual([]);
    expect(await setup({ action: "read" })).toMatchObject({ delivered: false, availability: { turn_completed: false } });
    await expect(setup({ action: "bind", revision: 1, binding })).rejects.toThrow("unavailable");
  } finally { close(); }
});

it.each(["patch", "pause", "replace"])("revalidates an observed completion across a concurrent WAL %s", async action => {
  const { owner, store, peer, local, emit, setup, binding, access, close } = deliveryFixture();
  try {
    owner.start({ available: () => false, eventsEnabled: () => true, changed: () => {} });
    await setup({ action: "patch", revision: 0, values: { enabled: false } });
    await setup({ action: "bind", revision: 1, binding });
    const pending = Promise.withResolvers<string>();
    access.mockImplementationOnce(() => pending.promise);
    emit();
    const prior = peer.setup.read(local, ref.slug, 1);
    peer.setup.commit(local, ref.slug, { ...prior, values: { enabled: true },
      binding: { ...binding, enabled: action !== "pause" } }, action === "replace" ? "bind" : action, 1);
    pending.resolve("full-access");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(store.runs(local).runs).toMatchObject(action === "patch" ? [{ exit: "picked", setupRevision: 3 }] : []);
    expect(await setup({ action: "read" })).toMatchObject({ delivered: action === "patch" });
  } finally { close(); }
});

it("coalesces late windows on the original interval grid", async () => {
  const { owner, store, local, setup, close } = deliveryFixture();
  try {
    owner.start({ available: () => true, changed: () => {} });
    await setup({ action: "patch", revision: 0, values: { enabled: false } });
    await setup({ action: "bind", revision: 1, binding: { kind: "schedule", enabled: true, input: { dry: true },
      schedule: { kind: "interval", every: 15, unit: "minutes" } } });
    const due = owner.schedules.next()!;
    await owner.schedules.evaluate(due + 22 * 60000, () => true);
    await vi.waitFor(() => expect(store.runs(local).runs[0]?.exit).toBe("skipped"));
    expect(owner.schedules.next()).toBe(due + 30 * 60000);
  } finally { close(); }
});

it("keeps a failed binding's retry separate from healthy workflow and automation deadlines", async () => {
  const { owner, store, local, access, close } = deliveryFixture();
  const timer = vi.fn(() => ({ unref() {} }));
  const scheduler = new AutomationScheduler({
    workflows: () => owner.schedules, now: () => 1000, setTimer: timer, clearTimer: () => {},
    store: { listAutomations: () => [{ status: "enabled", nextRunAt: 6000 }],
      listEnabledDueAutomations: () => [], listDailyLimitPausedAutomations: () => [] },
  } as unknown as AutomationSchedulerOptions);
  try {
    access.mockImplementation(async who => who.threadId === actor.threadId ? "read-only" : "full-access");
    for (const [threadId, nextAt] of [[actor.threadId, 1000], ["healthy", 8000]] as const) {
      store.setup.commit({ ...local, threadId }, ref.slug, { version: 1, revision: 0, values: { enabled: false }, nextAt,
        binding: { kind: "schedule", enabled: true, input: { dry: true },
          schedule: { kind: "interval", every: 1, unit: "minutes" } } }, "bind", 0);
    }
    scheduler.start();
    await scheduler.evaluateDueAutomations();
    expect(timer).toHaveBeenLastCalledWith(expect.any(Function), 5000);
    expect(owner.schedules.next()).toBe(8000);
  } finally { scheduler.stop(); close(); }
});

it("reads and republishes deep definitions losslessly while redacting nested secrets", async () => {
  const { owner, store, close } = deliveryFixture();
  const caller = { ...actor, transport: "mcp" as const };
  const nested = (leaf: unknown) => Array.from({ length: 7 }).reduce<unknown>(value => ({ values: [value] }), leaf);
  const definition = (leaf: unknown, version: number) => validateWorkflowGraph({
    ...graph, version, nodes: [{ ...graph.nodes[0], args: { payload: nested(leaf) } }, graph.nodes[1]],
  });
  try {
    const deep = definition({ fruit: "pear" }, 2);
    store.publish(deep);
    const get = () => owner.handle("workflow_get", { slug: ref.slug }, caller);
    expect(await get()).toEqual(deep);
    await owner.handle("workflow_upsert", { graph: { ...deep, version: 3 } }, caller);
    store.publish(definition({ password: "private" }, 4));
    expect(await get()).toEqual(definition({ password: "[redacted]" }, 4));
    await expect(owner.handle("workflow_upsert", { graph: definition({ password: "private" }, 5) }, caller))
      .rejects.toThrow("credential");
  } finally { close(); }
});

it.each(["failed", "cancelled"])("retains admitted child cost on a %s step", async status => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { store, local, close } = deliveryFixture();
  try {
    const definition = store.publish(validateWorkflowGraph({
      ...ref, version: 2, id: ref.slug, inputs: {}, limits: graph.limits,
      nodes: [{ id: "review", type: "agent_turn", template: "review", role: "review", backend: "codex",
        model: "test", reasoningEffort: "low", vars: {}, costUsd: 1, timeoutMs: 5000 }],
      edges: [{ from: "review", port: "ok", exit: "done" }],
    }));
    const turn = { ...local, threadId: "worker", turnId: "child" };
    const engine = new WorkflowEngine(store, {
      now: Date.now, sleep: async () => {}, gate: async () => "ok",
      action: async (_node, _args, _signal, accepted) => {
        accepted(turn);
        if (status === "cancelled") engine.cancel();
        throw new Error("child interrupted");
      },
    });
    const run = engine.create(definition, {}, local);
    const { writes } = await measureSqliteWrites(async () => { await engine.drive(run); });
    expectSqliteWriteBudget({ scenario: "workflow-child-" + status,
      note: "Dispatch, admit child and close step with accounting", writes });
    const receipt = store.runs(local, run.id);
    expect(receipt.spend?.estimated).toBe(1000000);
    expect(receipt.steps).toMatchObject([{ status, accounting: [{ turn, estimatedMicros: receipt.spend?.estimated }] }]);
  } finally { vi.unstubAllEnvs(); close(); }
});
