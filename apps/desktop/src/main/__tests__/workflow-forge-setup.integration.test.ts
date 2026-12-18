import path from "node:path";
import { expect, it, vi } from "vitest";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import { DEFAULT_MERGE_CONFLICT_WORKFLOW } from "@pwragent/shared/contracts/settings";
import type { WorkflowDesktopRequest, WorkflowForgeBinding } from "@pwragent/shared/workflow-setup";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { workflowTools } from "../agent-tools/pwragent-workflow-graph-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { configureWorkflow } from "../workflows/workflow-setup";
import { conflictGraph } from "../workflows/merge-conflict-graph";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "author" };
const other = { backend: "claude" as const, threadId: "author" };
const ref = { slug: "pr-review-screen", version: 1 };
const stock = validateWorkflowGraph({
  ...ref, id: ref.slug, inputs: { number: "number", headSha: "string", dry: "boolean" },
  setup: { greeting: { type: "string", label: "Greeting", default: "Welcome" } },
  nodes: [{ id: "inspect", type: "tool", name: "inspect_fruit", timeoutMs: 5000 }],
  edges: [{ from: "inspect", port: "ok", exit: "done" }],
  limits: { maxStepsPerRun: 1, maxIterations: 1 },
});
const rule: WorkflowForgeBinding = {
  kind: "forge", enabled: true, event: "pr-review", scope: "except", projects: ["/excluded"], input: { dry: true },
};
const only = { ...rule, scope: "only", projects: ["/repo"] };
const bind = { ...ref, revision: 0, action: "bind", binding: rule, values: { greeting: "Hello" } };

it("preserves legacy retry arguments and rejects unknown retry modes before dispatch", async () => {
  const retry = workflowTools(async (_operation, args) => args).find(tool => tool.name === "workflow_retry")!;
  const runId = "12345678-1234-1234-1234-123456789abc";
  const context = { ...actor, transport: "mcp" as const };
  for (const args of [{ runId }, { runId, from: "entry" }, { runId, from: "failed_step" }]) {
    expect(await retry.dispatch(args, context)).toMatchObject({ ok: true, data: args });
  }
  expect(await retry.dispatch({ runId, from: "latest" }, context)).toMatchObject({ ok: false });
});

it("selects one profile-wide winner across backend scopes after restart, including inside admission", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("forge-setup-");
  let db = StateDb.open(dbPath);
  const open = () => new WorkflowGraphStore(db, path.join(tempDir, "graphs"), [stock]);
  let store = open();
  let mode = "full-access";
  let named = true;
  const host = {
    resolveAgentCallerExecutionMode: async () => mode,
    getThreadAgentMetadata: async () => named ? { name: "Reviewer" } : undefined,
  } as unknown as DesktopBackendRegistry;
  const owner = new WorkflowService(host, async () => ({ state: "satisfied" }), () => false, String, store, {} as ScriptService);
  const router = resolveAgentToolCatalogs({ workflowHandler: owner.handle }).find(c => c.id === "automation_inspection")!.router;
  const mcp = (args: Record<string, unknown>) => router.handleMcpToolCall({ ...actor, tool: "workflow_setup", args });
  const desktop = (args: Record<string, unknown>, as: WorkflowDesktopRequest["actor"] = actor) =>
    owner.desktop({ operation: "workflow_setup", args, actor: as });
  try {
    // The desktop fixes the event on stock templates. MCP and typed
    // setup must agree even when the other event supplies the same fields.
    for (const action of ["preview", "validate", "bind"]) {
      const wrong = { ...bind, action, binding: { ...rule, event: "ci-failure" } };
      expect((await mcp(wrong)).isError).toBe(true);
      await expect(desktop(wrong)).rejects.toThrow(/event/i);
    }
    const preview = await mcp({ ...bind, action: "preview" });
    expect(preview.structuredContent).toMatchObject({
      revision: 0, latestVersion: 1, binding: rule, availability: { forge: true }, effective: bind.values,
    });
    const { writes } = await measureSqliteWrites(async () => {
      expect((await mcp(bind)).structuredContent).toMatchObject({ revision: 1, binding: rule });
    });
    expectSqliteWriteBudget({ scenario: "workflow-forge-bind", note: "Bind a Forge trigger and index its scope", writes });
    const { writes: idle } = await measureSqliteWrites(async () => {
      await expect(desktop(bind, other)).rejects.toThrow(/conflict/i);
      await expect(desktop({ ...bind, action: "preview" }, other)).rejects.toThrow(/conflict/i);
      expect(await desktop({ ...ref, action: "read" }, other)).toMatchObject({ revision: 0, values: {} });
      expect(store.setup.matchForge("pr-review", "/repo")?.actor).toEqual(actor);
      for (const invalid of [
        { event: "unknown" }, { projects: [] }, { projects: ["/repo", "/repo"] },
        { projects: ["directory:/repo"] }, { scope: "all" }, { scope: "some" }, { actor: other },
        { input: {} }, { input: { dry: 1 } }, { input: { dry: true, number: 40 } },
        { input: { dry: true, headSha: "stale" } },
      ]) {
        await expect(desktop({ ...bind, revision: 1, binding: { ...only, ...invalid } })).rejects.toThrow(/invalid/i);
      }
    });
    expectSqliteWriteBudget({ scenario: "workflow-forge-read", note: "Inspect, match and reject conflicting Forge rules", writes: idle });
    mode = "read-only";
    await expect(desktop({ ...bind, binding: only }, other)).rejects.toThrow("full-access");
    mode = "full-access";
    named = false;
    expect((await mcp({ ...bind, revision: 1, action: "reset" })).isError).toBe(true);
    named = true;
    const saved = await desktop({ ...bind, binding: only }, other) as { history: { at: number }[] };
    owner.stop();
    db.close();
    db = StateDb.open(dbPath);
    store = open();
    const match = (project: string) => store.setup.matchForge("pr-review", project);
    expect(db.raw.transaction(() => match("/repo")).immediate()).toEqual({
      actor: other, ...ref, revision: 1, since: saved.history[0]!.at, values: bind.values, binding: only,
    });
    expect(match("/repo/")?.actor).toEqual(actor);
    expect(match("/excluded")).toBeUndefined();
    expect(store.setup.matchForge("ci-failure", "/repo")).toBeUndefined();
  } finally {
    owner.stop();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("keeps a copied graph pinned until an explicit, compatible upgrade and protects its revision across owners", async () => {
  const { dbPath, tempDir } = createTempStateDb("forge-upgrade-");
  const db = StateDb.open(dbPath);
  const peer = StateDb.open(dbPath);
  const directory = path.join(tempDir, "graphs");
  const store = new WorkflowGraphStore(db, directory, [stock]);
  const second = new WorkflowGraphStore(peer, directory, [stock]);
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({ name: "Reviewer" }),
  } as unknown as DesktopBackendRegistry;
  const service = new WorkflowService(host, async () => ({ state: "satisfied" }), () => false, String, store, {} as ScriptService);
  let enabled = true;
  service.start({ eventsEnabled: () => enabled, available: () => false, changed: () => {} });
  const call = (operation: WorkflowDesktopRequest["operation"], args: Record<string, unknown>) =>
    service.desktop({ actor, operation, args });
  const slug = "my-review";
  const setup = (args: Record<string, unknown>) => call("workflow_setup", { slug, version: 1, ...args });
  const winner = () => second.setup.matchForge("pr-review", "/repo");
  const copy = { ...bind, slug, binding: only };
  try {
    await call("workflow_setup", bind);
    await expect(call("workflow_patch_node", { ...ref, node: stock.nodes[0] })).rejects.toThrow(/read-only/i);
    await expect(call("workflow_upsert", { graph: { ...stock, version: 2 } })).rejects.toThrow(/read-only/i);
    const graph = validateWorkflowGraph(await call("workflow_copy", { ...ref, newId: slug, newSlug: slug }));
    expect(await setup({ action: "read" })).toMatchObject({ revision: 0, values: {} });
    expect(winner()?.slug).toBe(stock.slug);
    await setup(copy);
    const local = { ...actor, turnId: "turn" };
    const stale = second.setup.read(local, slug, 1);
    const next = await call("workflow_patch_node", { slug, version: 1, node: { ...graph.nodes[0], timeoutMs: 125 } });
    expect(next).toMatchObject({ version: 2, slug });
    expect(() => second.setup.commit(local, slug, stale, "patch", 1)).toThrow(/conflict/i);
    expect(await setup({ action: "read", version: 2 })).toMatchObject({
      activeVersion: 1, latestVersion: 2, revision: 1, priorBinding: true, priorForge: only, priorForgeValues: bind.values,
    });
    const upgrade = { ...copy, version: 2, revision: 1, values: {} };
    await expect(setup({ ...upgrade, action: "patch" })).rejects.toThrow(/previous version/i);
    await expect(setup({ ...copy, revision: 1 })).rejects.toThrow(/conflict/i);
    expect(await setup({ ...upgrade, action: "preview" })).toMatchObject({ effective: bind.values });
    expect(await setup({ ...upgrade, action: "validate", values: { greeting: null } }))
      .toMatchObject({ effective: { greeting: "Welcome" } });
    expect(winner()).toMatchObject({ slug, revision: 1, version: 1 });
    expect(await setup(upgrade)).toMatchObject({ revision: 2, values: bind.values });
    expect(winner()).toMatchObject({ slug, revision: 2, version: 2 });
    await call("workflow_upsert", { graph: { ...graph, version: 3, setup: { greeting: { type: "boolean", label: "Enable" } } } });
    const update = { ...upgrade, version: 3, revision: 2 };
    await expect(setup(update)).rejects.toThrow(/greeting/);
    expect(winner()).toMatchObject({ slug, revision: 2, version: 2 });
    await setup({ ...update, values: { greeting: false } });
    expect(winner()).toMatchObject({ slug, revision: 3, version: 3, values: { greeting: false } });
    enabled = false;
    expect(await setup({ action: "read", version: 3 })).toMatchObject({ availability: { forge: false } });
    await expect(setup({ ...update, revision: 3 })).rejects.toThrow(/unavailable/);
    await setup({ ...update, revision: 3, binding: { ...only, enabled: false } });
    expect(winner()?.slug).toBe(stock.slug);
    await call("workflow_setup", { ...ref, revision: 1, action: "reset" });
    expect(winner()).toBeUndefined();
  } finally {
    service.stop();
    peer.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

function previewBinding(graph: typeof stock, binding: Record<string, unknown>, action: string) {
  const store = {
    get: () => graph, versions: () => [1],
    setup: {
      read: () => ({ values: {}, revision: 0, version: 1 }), checkForge: vi.fn(), commit: vi.fn(),
    },
  } as unknown as WorkflowGraphStore;
  return configureWorkflow(store, { ...actor, turnId: "configure" },
    { slug: graph.slug, version: 1, action, revision: 0, binding },
    { schedule: true, turn_completed: true, scriptPins: true, forge: true }, vi.fn());
}

it("requires a live merge incident for any enabled binding with owner-only stages", () => {
  const input = { headSha: "a", baseSha: "b", baseRefName: "main", prKey: "repository#2" };
  const copy = { ...conflictGraph, id: "copy", slug: "copy" };
  for (const graph of [conflictGraph, copy]) {
    for (const trigger of [{ kind: "turn_completed", turnId: "once" },
      { kind: "schedule", schedule: { kind: "interval", every: 5, unit: "minutes" } }]) {
      for (const action of ["preview", "validate", "bind"]) {
        expect(() => previewBinding(graph, { ...trigger, enabled: true, input }, action)).toThrow(/merge/i);
      }
      expect(() => previewBinding(graph, { ...trigger, enabled: false, input }, "bind")).not.toThrow();
    }
  }
});

it("admits a copied comment reader only for an event that supplies its feedback ID", () => {
  const graph = { ...stock, slug: "screen-copy", inputs: { number: "number", commentId: "number" } } as typeof stock;
  for (const event of ["pr-review", "merge-conflict", "pr-merged", "ci-failure"]) {
    for (const action of ["preview", "validate", "bind"]) {
      const preview = () => previewBinding(graph, { ...only, event, input: {} }, action);
      if (event === "pr-review") expect(preview).not.toThrow();
      else expect(preview).toThrow(/commentId/);
    }
  }
});

it("dates Forge events from activation through setup edits and advances the cutoff on reactivation", () => {
  const { dbPath, tempDir } = createTempStateDb("forge-cutoff-");
  const db = StateDb.open(dbPath);
  const directory = path.join(tempDir, "graphs");
  const store = new WorkflowGraphStore(db, directory, [stock]);
  const author = { ...actor, turnId: "edit" };
  const save = (revision: number, action: string, enabled: boolean, at: number) =>
    store.setup.commit(author, stock.slug, {
      ...store.setup.read(author, stock.slug, 1), revision, values: { greeting: String(at) }, binding: { ...rule, enabled },
    }, action, at);
  try {
    save(0, "bind", true, 10);
    save(1, "patch", true, 20);
    save(2, "patch", true, 30);
    const reader = new WorkflowGraphStore(db, directory, [stock]);
    expect(reader.setup.matchForge("pr-review", "/repo")).toMatchObject({ since: 10, values: { greeting: "30" } });
    expect(reader.setup.read(author, stock.slug, 1).history[0]?.at).toBe(30);
    // Desktop Update workflow resubmits the unchanged binding with new values.
    save(3, "bind", true, 35);
    expect(reader.setup.matchForge("pr-review", "/repo")?.since).toBe(10);
    save(4, "bind", false, 40);
    save(5, "bind", true, 50);
    expect(reader.setup.matchForge("pr-review", "/repo")?.since).toBe(50);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it.each(["workflow_validate", "workflow_upsert"])("allows every stock setup field through %s", name => {
  const tool = workflowTools(async () => ({})).find(candidate => candidate.name === name)!;
  const schema = tool.inputSchema as { properties: { graph: { properties: {
    setup: { additionalProperties: { properties: Record<string, unknown> } };
  } } } };
  const fields = schema.properties.graph.properties.setup.additionalProperties.properties;
  for (const field of Object.values(conflictGraph.setup!)) {
    expect(Object.keys(field).filter(key => !Object.hasOwn(fields, key))).toEqual([]);
  }
  expect(fields.format).toEqual({ type: "string", enum: ["prompt", "selector"] });
});

it.each(["changed", "oversized"])("requires explicit review of %s legacy inputs before binding", scenario => {
  const { dbPath, tempDir } = createTempStateDb("legacy-review-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), [conflictGraph]);
  const legacy = structuredClone(DEFAULT_MERGE_CONFLICT_WORKFLOW);
  const binding = { ...only, event: "merge-conflict", input: {} };
  const configure = (action: string, args: Record<string, unknown> = {}) =>
    configureWorkflow(store, { ...actor, turnId: "edit" },
      { slug: conflictGraph.slug, version: 1, revision: 0, action, binding, ...args },
      { forge: true, turn_completed: false, schedule: false, scriptPins: true }, vi.fn(), legacy);
  try {
    legacy.thresholds.maxCostUsd = 2;
    if (scenario === "changed") {
      const preview = configure("preview");
      expect(preview.effective.maxCostUsd).toBe(2);
      legacy.thresholds.maxCostUsd = 10;
      expect(() => configure("bind", { legacyRevision: preview.legacy?.revision })).toThrow(/Git Settings changed/);
      expect(configure("read")).toMatchObject({ revision: 0, effective: { maxCostUsd: 10 } });
    } else {
      legacy.thresholds.highRiskPathPatterns = Array.from({ length: 64 }, (_, i) => i + "/" + "a".repeat(80));
      expect(configure("read")).toMatchObject({ valid: false, legacy: { invalid: ["highRiskPathPatterns"] } });
      for (const action of ["preview", "bind"]) {
        expect(() => configure(action)).toThrow(/High-risk paths/);
      }
    }
    expect(store.setup.matchForge("merge-conflict", "/repo")).toBeFalsy();
    const values = { highRiskPathPatterns: null };
    const preview = configure("preview", { values });
    expect(preview.valid).toBe(true);
    const saved = configure("bind", { values, legacyRevision: preview.legacy?.revision });
    expect(saved.effective).toEqual(preview.effective);
    expect(saved.revision).toBe(1);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("refuses a copied resolver upgrade that drops the bound migration requirement", async () => {
  const { dbPath, tempDir } = createTempStateDb("migration-upgrade-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []);
  const slug = "with-migrations";
  const graph = { ...conflictGraph, id: slug, slug };
  const binding = { ...only, event: "merge-conflict", input: {} };
  const configure = (args: Record<string, unknown>) => configureWorkflow(store, { ...actor, turnId: "edit" },
    { slug, binding, ...args }, { forge: true, turn_completed: false, schedule: false, scriptPins: true }, vi.fn());
  try {
    store.publish(graph);
    configure({ action: "bind", version: 1, revision: 0, values: { requireDatabaseMigrationCheck: true } });
    const setup = { ...graph.setup };
    delete setup.requireDatabaseMigrationCheck;
    store.publish({ ...graph, setup, version: 2 });
    for (const action of ["preview", "validate", "bind"]) {
      expect(() => configure({ action, version: 2, revision: 1 })).toThrow(/^v2 .*migration.*v1/);
    }
    expect(store.setup.matchForge("merge-conflict", "/repo")).toMatchObject({
      version: 1, revision: 1, values: { requireDatabaseMigrationCheck: true },
    });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
