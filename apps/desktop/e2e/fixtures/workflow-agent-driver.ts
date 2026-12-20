import path from "node:path";
import { AgentToolRouter } from "@pwragent/agent-tools/agent-tool-router";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import type { DesktopBackendRegistry } from "../../src/main/app-server/backend-registry";
import { workflowTools } from "../../src/main/agent-tools/pwragent-workflow-graph-agent-tools";
import { scriptTools } from "../../src/main/agent-tools/pwragent-script-agent-tools";
import { builtinWorkflows } from "../../src/main/workflows/builtin-workflows";
import { WorkflowService } from "../../src/main/workflows/workflow-service";
import { StateDb } from "../../src/main/state/state-db";
import { SqliteOverlayStore } from "../../src/main/storage/overlay-store-sqlite";
import { ScriptFileStore } from "../../src/main/scripts/script-file-store";
import { ScriptService } from "../../src/main/scripts/script-service";
import { compileScript } from "../../src/main/scripts/script-worker";

// A second client on the temporary WAL profile. No production test endpoint.
// The running desktop owns actual execution. The driver only edits and reads.
export async function workflowAgent(dbPath: string, tool: string, args: Record<string, unknown>) {
  const db = StateDb.open(dbPath);
  try {
    const overlays = new SqliteOverlayStore(db);
    const actor = { backend: "codex" as const, threadId: "thread-smoke" };
    const host = {
      resolveAgentCallerExecutionMode: async () => (await overlays.getThreadOverlayState(actor))?.executionMode,
      getThreadAgentMetadata: async () => (await overlays.getThreadOverlayState(actor))?.agent,
      resolveThreadFileAccessRoots: async () => [],
    } as unknown as DesktopBackendRegistry;
    const profile = path.dirname(path.dirname(dbPath));
    const files = new ScriptFileStore(path.resolve(profile, "../.."), profile);
    const scripts = new ScriptService(host, new ScriptRegistry(new ScriptStore(db), files, [], compileScript));
    const store = new WorkflowGraphStore(db, path.join(profile, "workflow-graphs"), builtinWorkflows);
    const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store, scripts);
    const router = new AgentToolRouter([...workflowTools(service.handle), ...scriptTools(scripts.handle)]);
    const result = await router.handleMcpToolCall({ ...actor, tool, args });
    if (result.isError) throw new Error(JSON.stringify(result.structuredContent));
    return result.structuredContent;
  } finally {
    db.close();
  }
}
