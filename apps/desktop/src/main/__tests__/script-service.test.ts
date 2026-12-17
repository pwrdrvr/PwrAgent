import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { scriptScope } from "@pwragent/owner-core/script-runtime";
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
    read: () => source, write: (_, value) => { source = value; }, repository: () => [],
  }, builtinScripts, compileScript);
  const generate = vi.fn();
  const tool = vi.fn(async ({ threadId }: { threadId: string }): Promise<unknown> => ({
    todos: [{ id: threadId, title: threadId, createdAt: "2000-01-01" }],
  }));
  const scripts = new ScriptService({
    getThreadAgentMetadata: async () => ({}),
    resolveThreadFileAccessRoots: async () => ["/project"],
    resolveAgentCallerExecutionMode: async () => "default",
    callScriptTool: tool,
    generateStructuredObject: generate,
  } as unknown as DesktopBackendRegistry, registry);
  return { db, registry, scripts, generate, tool };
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

const author = { backend: "codex", transport: "mcp", threadId: "author" } as const;

it("keeps independent preflight cursors when two targets alternate", async () => {
  const { db, scripts, tool } = fixture();
  try {
    for (const [number, state, status] of [
      [1, "pending", "succeeded"], [2, "passing", "succeeded"],
      [1, "pending", "no_op"], [1, "passing", "succeeded"], [2, "passing", "no_op"],
    ] as const) {
      const url = "https://github.com/fixture/project/pull/" + number;
      tool.mockResolvedValueOnce({ observations: [{ pr: { url, state } }] });
      const run = await scripts.handle("script_run", { slug: "pr-preflight-check", input: { url } }, author);
      expect(run).toMatchObject({ status });
    }
  } finally {
    db.close();
  }
});

it("stores a bounded preflight cursor even when the result exceeds the KV value limit", async () => {
  const { db, scripts, tool, registry } = fixture();
  try {
    const prs = Array.from({ length: 32 }, (_, i) => ({
      url: "https://github.com/fixture/project/pull/" + (i + 1), title: "x".repeat(240),
    }));
    tool.mockResolvedValue({ observations: prs.map((pr) => ({ pr })) });
    const poll = () => scripts.handle("script_run", { slug: "pr-preflight-check" }, author);
    expect(await poll()).toMatchObject({ status: "succeeded", result: { prs } });
    expect(await poll()).toMatchObject({ status: "no_op" });
    const cursor = registry.store.read(scriptScope("/project", "pr-preflight-check"), "head");
    expect(cursor).toBe(JSON.stringify(createHash("sha256").update(JSON.stringify(prs)).digest("hex")));
  } finally {
    db.close();
  }
});

it("runs each CI decision once per attempt even when classifiers share the project", async () => {
  const { db, scripts, tool } = fixture();
  try {
    tool.mockResolvedValue({ label: "ok" });
    for (const status of ["succeeded", "no_op"]) {
      for (const decisionId of ["triage", "priority"]) {
        const input = { decisionId, attemptId: "job-1", failures: ["timeout"] };
        expect(await scripts.handle("script_run", { slug: "ci-failure-classifier", input }, author))
          .toMatchObject({ status });
      }
    }
    expect(tool).toHaveBeenCalledTimes(2);
  } finally {
    db.close();
  }
});

it("mocks only an exact declared connector and never invokes a grant as a tool", async () => {
  const { db, scripts, tool } = fixture();
  const target = "mcp__selected__issues.get";
  const gateway = "call_mcp_tool";
  try {
    for (const [name, tools, status] of [
      [gateway, [gateway], "failed"],
      [gateway, [gateway, "mcp__other__issues.get"], "failed"],
      [target, [target], "failed"],
      [gateway, [gateway, target], "succeeded"],
    ] as const) {
      const result = await scripts.handle("script_test", {
        source: `export default async function(ctx) { return ctx.tools.call("${name}", {
          connectionId: "selected", toolName: "issues.get", schemaRevision: "current", arguments: {}
        }); }`,
        capabilities: { tools }, mockTools: { [name]: { ok: true } },
      }, author);
      expect(result).toMatchObject({ status });
    }
    expect(tool).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

it("isolates an oversized dry-run result from the published revision", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "script-dry-run-"));
  vi.stubEnv("PWRAGENT_HOME", home);
  const { db, scripts, tool } = fixture();
  try {
    const slug = "fixture-test";
    await scripts.handle("script_upsert", {
      slug, capabilities: { tools: ["get_forge_status"] },
      source: "export default function(ctx) { return ctx.tools.get_forge_status({}); }",
    }, author);
    const before = readdirSync(home, { recursive: true });
    const mockTools = { get_forge_status: { value: "x".repeat(65536) } };
    expect(await scripts.handle("script_test", { slug, mockTools }, author))
      .toMatchObject({ status: "failed", error: expect.stringContaining("INVALID_FRAME") });
    expect(tool).not.toHaveBeenCalled();
    expect(readdirSync(home, { recursive: true })).toEqual(before);
    expect(await scripts.handle("script_run", { slug }, author)).toMatchObject({ status: "succeeded" });
    expect(tool).toHaveBeenCalledOnce();
  } finally {
    db.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
