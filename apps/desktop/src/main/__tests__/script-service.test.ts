import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ScriptService } from "../scripts/script-service";
import { builtinScripts } from "../scripts/builtin-scripts";
import { compileScript } from "../scripts/script-worker";
import { openInMemoryStateDb } from "./sqlite-test-utils";

function fixture() {
  const db = openInMemoryStateDb();
  let source = "";
  const registry = new ScriptRegistry(new ScriptStore(db), {
    read: () => source, write: (_, value) => { source = value; }, remove: vi.fn(), repository: () => [],
  }, builtinScripts, compileScript);
  const generate = vi.fn();
  const scripts = new ScriptService({
    getThreadAgentMetadata: async () => ({}),
    resolveThreadFileAccessRoots: async () => ["/project"],
    resolveAgentCallerExecutionMode: async () => "default",
    callScriptTool: async ({ threadId }: { threadId: string }) => ({
      todos: [{ id: threadId, title: threadId, createdAt: "2000-01-01" }],
    }),
    generateStructuredObject: generate,
  } as unknown as DesktopBackendRegistry, registry);
  return { db, registry, scripts, generate };
}

it("preserves independent seen sets when two threads alternate in one project", async () => {
  const { db, scripts } = fixture();
  try {
    for (const status of ["succeeded", "no_op"]) {
      for (const threadId of ["one", "two"]) {
        const run = await scripts.handle("script_run", { slug: "stale-todo-sweeper" }, {
          backend: "codex", transport: "mcp", threadId, turnId: "turn",
        });
        expect(run).toMatchObject({ status });
      }
    }
  } finally {
    db.close();
  }
});

it("bounds the Codex request by the remaining deadline and aborts it on cancellation", async () => {
  const { db, registry, scripts, generate } = fixture();
  const controller = new AbortController();
  try {
    registry.upsert({
      slug: "helper", capabilities: { agentPrompt: true }, timeoutMs: 5000,
      source: 'export default async function(ctx) { return ctx.agent.prompt({ prompt: "check" }); }',
    });
    generate.mockImplementation(() => {
      controller.abort();
      return { status: "ok", object: { text: "late" } };
    });
    await scripts.handle("script_run", { slug: "helper" }, {
      backend: "codex", transport: "mcp", threadId: "author", turnId: "turn", signal: controller.signal,
    });
    expect(generate).toHaveBeenCalledOnce();
    const request = generate.mock.calls[0]![0];
    expect(request.signal?.aborted).toBe(true);
    expect(request.turnTimeoutMs).toBeLessThan(5000);
    expect(request.timeoutMs).toBe(request.turnTimeoutMs);
  } finally {
    db.close();
  }
});
