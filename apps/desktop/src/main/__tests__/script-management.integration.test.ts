import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import type { ScriptManifest } from "@pwragent/shared/scripts";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { builtinScripts } from "../scripts/builtin-scripts";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("copies a starter through MCP, edits, tests and restores it without changing the starter", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("script-management-");
  const db = StateDb.open(dbPath);
  const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), builtinScripts, compileScript);
  const tool = vi.fn(async () => ({ observations: [] }));
  const scripts = new ScriptService({
    getThreadAgentMetadata: async () => ({ name: "Agent" }),
    resolveThreadFileAccessRoots: async () => [tempDir],
    resolveAgentCallerExecutionMode: async () => "default",
    callScriptTool: tool,
  } as unknown as DesktopBackendRegistry, registry);
  const catalogs = resolveAgentToolCatalogs({ scriptHandler: scripts.handle });
  const router = catalogs.find(({ id }) => id === "automation_inspection")!.router;
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await router.handleMcpToolCall({
      backend: "codex", threadId: "author", turnId: "turn", tool: name, args,
    });
    expect(response.isError, JSON.stringify(response.structuredContent)).toBeFalsy();
    return response.structuredContent!;
  };
  async function budget(scenario: string, note: string, fn: () => Promise<unknown>) {
    const { writes } = await measureSqliteWrites(fn);
    expectSqliteWriteBudget({ scenario, note, writes });
  }
  const slug = "my-check";
  const starter = "pr-preflight-check";
  try {
    const stock = await call("script_get", { slug: starter });
    await budget("script-copy", "Copy a stock script into a private publication", async () => {
      expect(await call("script_copy", { slug: starter, scope: "builtin", targetSlug: slug }))
        .toMatchObject({ version: 1, slug, scope: "agent" });
    });
    const first = await call("script_get", { slug }) as { source: string; revision: string; manifest: ScriptManifest };
    expect(first.source).toBe(stock.source);
    const pin = { slug, revision: first.revision };
    await budget("script-update", "Replace a private head with a checked version", () =>
      call("script_upsert", { slug, scope: "agent", source: "export default function() { return 2 }", expectedVersion: 1 }));
    const input = { url: "https://github.com/fixture/project/pull/1" };
    await budget("script-inspect", "Read history, inspect and fixture-test a historical revision", async () => {
      expect((await call("script_history", { slug })).result).toMatchObject([
        { version: 2, active: true }, { version: 1, active: false, revision: first.revision },
      ]);
      expect((await call("script_get", pin)).source).toBe(stock.source);
      expect(await call("script_test", { ...pin, input, mockTools: { get_forge_status: { observations: [] } } }))
        .toMatchObject({ version: 1, status: "succeeded" });
      expect(tool).not.toHaveBeenCalled();
    });
    await budget("script-pinned-run", "Run a historical revision and persist its digest", async () => {
      expect(await call("script_run", { ...pin, input })).toMatchObject({ version: 1, status: "succeeded" });
    });
    expect(tool).toHaveBeenCalledOnce();
    await call("script_delete", { slug, scope: "agent", expectedVersion: 2 });
    await budget("script-restore", "Republish a deleted script from an exact revision", async () => {
      expect(await call("script_restore", { ...pin, version: 1, expectedVersion: 0 }))
        .toMatchObject({ version: 3, sourceHash: first.manifest.sourceHash });
    });
    expect((await call("script_runs", { slug })).result)
      .toMatchObject([{ version: 1, sourceHash: first.manifest.sourceHash, revision: first.revision }]);
    expect(await call("script_get", { slug: starter })).toEqual(stock);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});
