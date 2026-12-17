import path from "node:path";
import { expect, it, vi } from "vitest";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowDesktopRequest, WorkflowForgeBinding } from "@pwragent/shared/workflow-setup";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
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
