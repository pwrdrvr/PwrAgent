import path from "node:path";
import { AgentToolRouter } from "@pwragent/agent-tools/agent-tool-router";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import type { DesktopBackendRegistry } from "../../src/main/app-server/backend-registry";
import { workflowTools } from "../../src/main/agent-tools/pwragent-workflow-graph-agent-tools";
import { builtinWorkflows } from "../../src/main/workflows/builtin-workflows";
import { WorkflowService } from "../../src/main/workflows/workflow-service";
import { StateDb } from "../../src/main/state/state-db";
import { SqliteOverlayStore } from "../../src/main/storage/overlay-store-sqlite";
import type { ScriptService } from "../../src/main/scripts/script-service";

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
    } as unknown as DesktopBackendRegistry;
    const store = new WorkflowGraphStore(db, path.join(path.dirname(dbPath), "..", "workflow-graphs"), builtinWorkflows);
    const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store, {} as ScriptService);
    const router = new AgentToolRouter(workflowTools(service.handle));
    const result = await router.handleMcpToolCall({ ...actor, tool, args });
    if (result.isError) throw new Error(JSON.stringify(result.structuredContent));
    return result.structuredContent;
  } finally {
    db.close();
  }
}
