import { unlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { configureWorkflow } from "../workflows/workflow-setup";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const author = { backend: "codex" as const, threadId: "shared", turnId: "turn" };
const peer = { ...author, backend: "claude" as const };
const graph = validateWorkflowGraph({
  id: "review", slug: "review", version: 1, inputs: {},
  setup: { greeting: { type: "string", label: "Greeting", default: "Welcome" } },
  nodes: [{ id: "inspect", type: "tool", name: "inspect_fruit", timeoutMs: 5000 }],
  edges: [{ from: "inspect", port: "ok", exit: "done" }],
  limits: { maxStepsPerRun: 1, maxIterations: 1 },
});
const values = { greeting: "Hello" };
const forge = { kind: "forge", enabled: true, scope: "all", event: "pr-review", projects: [], input: {} };
const legacy = [
  { kind: "schedule", enabled: true, schedule: { kind: "interval", every: 10, unit: "minutes" }, input: {} },
  { kind: "turn_completed", enabled: true, turnId: "turn", input: {} },
];
const bind = { action: "bind", revision: 0, binding: forge, values };
let db: StateDb;
let tempDir: string;
let store: WorkflowGraphStore;

beforeEach(() => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("forge-recovery-");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
  store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []);
  store.publish(graph);
});

afterEach(() => {
  db.close();
  removeTempStateDbDir(tempDir);
  vi.unstubAllEnvs();
});

function setup(args: Record<string, unknown>, actor: typeof author | typeof peer = author) {
  return configureWorkflow(store, actor, { slug: graph.slug, version: 1, ...args },
    { schedule: true, turn_completed: true, forge: true, scriptPins: false }, () => {});
}

const winner = () => store.setup.matchForge("pr-review", "/repo")?.actor.backend;

it("releases the exact permanently forgotten owner, preserving another backend with the same thread ID", async () => {
  const overlays = new SqliteOverlayStore(db);
  setup(bind);
  setup({ ...bind, binding: { ...forge, scope: "only", projects: ["/repo"] } }, peer);
  const before = store.setup.read(peer, graph.slug, 1);
  await overlays.observeArchivedThreads([peer], 1000);
  expect(winner()).toBe("claude");
  const { writes } = await measureSqliteWrites(() => overlays.forgetThreadArchiveStates([peer]));
  expect(winner()).toBe("codex");
  expect(() => store.setup.commit(peer, graph.slug, before, "patch", 2)).toThrow(/conflict/i);
  const replacement = { ...author, threadId: "new" };
  setup({ ...bind, binding: { ...forge, scope: "only", projects: ["/repo"] } }, replacement);
  expect(store.setup.matchForge("pr-review", "/repo")?.actor.threadId).toBe("new");
  expectSqliteWriteBudget({ scenario: "workflow-forge-forget", note: "Permanently forget an overlay and one Forge assignment", writes });
});

it("previews the exact same inherited values that a value-only patch saves after a pause", () => {
  setup(bind);
  setup({ action: "bind", revision: 1, binding: { ...forge, enabled: false } });
  store.publish({ ...graph, version: 2 });
  const args = { version: 2, revision: 2, values: {} };
  const preview = setup({ ...args, action: "preview" });
  expect(preview.values).toEqual(values);
  expect(setup({ ...args, action: "patch" }).values).toEqual(preview.values);
  expect(winner()).toBeUndefined();
});

it.each(legacy)("uses the same saved values in $kind proposal and bind", binding => {
  const preview = setup({ ...bind, binding, action: "preview" });
  const validate = setup({ ...bind, binding, action: "validate" });
  const saved = setup({ ...bind, binding });
  expect(saved.values).toEqual({});
  expect(preview.effective).toEqual(saved.effective);
  expect(validate.effective).toEqual(saved.effective);
});

it.each(legacy)("can replace a missing $kind payload with a healthy successor", binding => {
  setup({ ...bind, binding });
  const { file } = db.raw.prepare("SELECT file FROM workflow_setup_history").get() as { file: string };
  unlinkSync(path.join(tempDir, "graphs", file));
  store.publish({ ...graph, version: 2 });
  expect(setup({ version: 2, action: "read" }).priorBinding).toBe(true);
  expect(setup({ ...bind, version: 2, revision: 1 }).binding).toEqual(forge);
  expect(winner()).toBe("codex");
});

it("requires explicit rebind after a legacy writer advances only the setup pointer", () => {
  setup(bind);
  const file = store.write({ values, binding: forge });
  db.raw.prepare(`INSERT INTO workflow_setup_history (scope, slug, revision, version, at, action, file)
    SELECT scope, slug, 2, version, at, 'patch', ? FROM workflow_setup_history WHERE revision = 1`).run(file);
  db.raw.prepare("UPDATE workflow_bindings SET revision = 2").run();
  expect(winner()).toBeUndefined();
  expect(setup({ action: "read" }).binding).toMatchObject({ enabled: false });
  setup({ action: "patch", revision: 2, values: { greeting: "Changed" } });
  expect(winner()).toBeUndefined();
  setup({ ...bind, revision: 3 });
  expect(winner()).toBe("codex");
});

it("removes a live Forge assignment with one setup commit", async () => {
  setup(bind);
  const { writes } = await measureSqliteWrites(async () => setup({ action: "reset", revision: 1 }));
  expect(winner()).toBeUndefined();
  expectSqliteWriteBudget({ scenario: "workflow-forge-remove", note: "Reset one active Forge binding and release its scope", writes });
});
