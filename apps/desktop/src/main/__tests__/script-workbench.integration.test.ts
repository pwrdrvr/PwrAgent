import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import type { ScriptDraft, ScriptOwner, ScriptWorkbenchRequest } from "@pwragent/shared/script-workbench";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { builtinScripts } from "../scripts/builtin-scripts";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor: ScriptOwner = { backend: "codex", threadId: "alice" };
const draft: ScriptDraft = {
  slug: "echo", name: "Echo", description: "", source: "export default function(ctx) { return ctx.input }",
  inputSchema: {}, timeoutMs: 5000, capabilities: {},
};

it("shares MCP pins and checked heads, with no cross-owner or revoked source and no writes on inspection", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("script-workbench-");
  const db = StateDb.open(dbPath);
  const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), builtinScripts, compileScript);
  let allowed: string[] | undefined;
  const tools = vi.fn(async () => [{ toolName: "list", schemaRevision: "script-v1:" + "b".repeat(64) }]);
  const host = {
    scriptConnectorTools: tools,
    assignedAgents: { store: { tools: () => allowed } },
    getThreadAgentMetadata: async () => ({ name: "Agent" }),
    resolveThreadFileAccessRoots: async () => [tempDir],
    resolveAgentCallerExecutionMode: async () => "default",
    scriptMcpServers: async () => [{ name: "Git", connectionId: "git", config: { token: "never expose" } }],
    desktopScriptTools: async () => [],
  } as unknown as DesktopBackendRegistry;
  const service = new ScriptService(host, registry);
  const call = (request: ScriptWorkbenchRequest) => service.desktop(host, request);
  async function budget(scenario: string, note: string, run: () => Promise<unknown>) {
    const { writes } = await measureSqliteWrites(run);
    expectSqliteWriteBudget({ scenario: "script-workbench-" + scenario, note, writes, budgetFile: "script-workbench-budgets.json" });
  }
  const scope = "agent";
  const slug = draft.slug;
  try {
    const publish = { op: "publish", actor, draft, scope, expectedVersion: 0 } as const;
    await budget("create", "Publish a private script", async () => {
      expect(await call(publish)).toMatchObject({ op: "publish", item: { version: 1 } });
    });
    const list = await call({ op: "list", actor, scope });
    if (list.op !== "list") throw Error("Missing private publication");
    const { version, sourceHash, revision } = list.items[0];
    const target = { slug, scope, version, sourceHash, revision } as const;
    const get = { op: "get", actor, target } as const;
    const context = { ...actor, transport: "mcp" as const };
    expect(await service.handle("script_get", target, context)).toMatchObject({ source: draft.source, revision });
    await service.handle("script_upsert", { ...draft, scope, source: "export default function(){return 2}" }, context);
    await budget("inspect", "Exact read, stale save, denials, SDK, validation and fixture", async () => {
      expect(await call(get)).toMatchObject({ op: "get", source: draft.source, head: 2 });
      expect(await call({ ...get, target: { ...target, revision: "1".repeat(64) } })).toMatchObject({ op: "error" });
      expect(await call({ ...get, actor: { ...actor, threadId: "bob" } })).toMatchObject({ op: "error" });
      expect(await call({ ...publish, expectedVersion: 1 })).toMatchObject({ op: "error", code: "stale" });
      expect(await call({ ...publish, scope: "profile" })).toMatchObject({ op: "error", code: "denied" });
      expect(await call({ ...publish, expectedVersion: undefined } as unknown as ScriptWorkbenchRequest)).toMatchObject({ op: "error" });
      expect(await call({ op: "validate", actor, draft })).toEqual({ op: "validate", sourceHash });
      expect(await call({ op: "test", actor, draft, fixtures: {}, input: { test: true } }))
        .toMatchObject({ op: "test", record: { status: "succeeded", result: { test: true } } });
      const sdk = await call({ op: "sdk", actor });
      expect(sdk).toMatchObject({ op: "sdk", access: { connectors: [{ name: "Git" }] } });
      expect(JSON.stringify(sdk)).not.toContain("never expose");
      expect(await call({ op: "connector", actor, connectionId: "other" })).toMatchObject({ code: "denied" });
      expect(tools).not.toHaveBeenCalled();
      expect(await call({ op: "connector", actor, connectionId: "git" })).toMatchObject({
        op: "connector", grants: [{ toolName: "list", connectionId: "git" }],
      });
      tools.mockImplementationOnce(async () => {
        allowed = [];
        return [{ toolName: "list", schemaRevision: "script-v1:" + "b".repeat(64) }];
      });
      expect(await call({ op: "connector", actor, connectionId: "git" })).toMatchObject({ code: "denied" });
      allowed = ["script_list", "script_run"];
      expect(await call(get)).toEqual(expect.objectContaining({ op: "error", code: "denied" }));
      expect(await call({ op: "run", actor, target, input: {} })).toMatchObject({ op: "error" });
      allowed = undefined;
    });
    await budget("run", "Execute one pinned publication", async () => {
      expect(await call({ op: "run", actor, target, input: { live: true } })).toMatchObject({
        op: "run", record: { status: "succeeded", result: { live: true } },
      });
    });
    expect(await call({ op: "runs", actor, target })).toMatchObject({ items: [{ revision, version, savedMicros: 500000 }] });
    await budget("copy", "Copy a private revision", async () => {
      expect(await call({ op: "copy", actor, target, targetSlug: "other", targetScope: scope })).toMatchObject({ op: "copy" });
    });
    const current = await call({ op: "get", actor, target: { slug, scope } });
    if (current.op !== "get") throw Error("Missing head");
    await budget("retire", "Retire a checked head", async () => {
      expect(await call({ op: "delete", actor, target: current.item })).toEqual({ op: "delete" });
    });
    expect(await call(get)).toMatchObject({ op: "get", head: 0 });
    await budget("restore", "Restore an exact pin into a new version", async () => {
      expect(await call({ op: "restore", actor, target, expectedVersion: 0 })).toMatchObject({ op: "restore", item: { version: 3, sourceHash } });
    });
    const result = await call({ ...publish, draft: {
      ...draft, slug: "counter-example",
      source: "export default function(ctx){const n=(ctx.input.object.state.n??0)+1;return {value:{n},state:{n}}}",
      services: { objectVersion: 1, actions: [{
        name: "increment", inputSchema: { type: "object", properties: {}, additionalProperties: false },
        outputSchema: { type: "object", properties: { n: { type: "integer" } } }, expose: ["api"],
      }] },
    } });
    if (result.op !== "publish") throw Error(JSON.stringify(result));
    const method = { scope, slug: "counter-example", revision: result.item.revision, key: "sample" } as const;
    await budget("action", "Execute a keyed counter action and record the receipt", async () => {
      expect(await call({ actor, op: "services", request: { ...method, op: "call", action: "increment", args: {} } }))
        .toEqual({ op: "services", result: { op: "call", value: { n: 1 } } });
    });
    const inspect = { actor, op: "services", request: { ...method, op: "inspect" } } as const;
    for (const grant of ["script_get", "script_run"]) {
      allowed = [grant];
      expect(await call(inspect)).toMatchObject({ op: "error", code: "denied" });
    }
    allowed = ["script_get", "script_run"];
    expect(await call({ actor, op: "services", request: { ...method, op: "destroy" } }))
      .toMatchObject({ op: "error", code: "denied" });
    expect(await call(inspect))
      .toMatchObject({ result: { object: { state: { n: 1 } } } });
    expect(await call({ actor, op: "services", request: { ...method, op: "create", action: "increment" } }))
      .toMatchObject({ op: "error", code: "denied" });
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});
