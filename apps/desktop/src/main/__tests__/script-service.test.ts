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

function fixture(overrides: Partial<DesktopBackendRegistry> = {}) {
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
    ...overrides,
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

it("gives versioned and revision-pinned legacy fixtures the same denial as execution", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "script-pin-"));
  vi.stubEnv("PWRAGENT_HOME", home);
  const { db, scripts, tool } = fixture();
  try {
    const slug = "legacy-connector";
    const { version, revision } = await scripts.handle("script_upsert", {
      slug, capabilities: { tools: ["call_mcp_tool", "mcp__selected__issues.get"] },
      source: `export default async function(ctx) {
        try {
          await ctx.tools.call_mcp_tool({ connectionId: "selected", toolName: "issues.get", schemaRevision: "session", arguments: {} });
          return { code: "called" };
        } catch (error) { return { code: error.code }; }
      }`,
    }, author) as { version: number; revision: string };
    const mockTools = { call_mcp_tool: { ok: true } };
    for (const pin of [{ version }, { revision }]) {
      for (const action of ["script_run", "script_test"] as const) {
        const args = action === "script_test" ? { slug, ...pin, mockTools } : { slug, ...pin };
        expect(await scripts.handle(action, args, author))
          .toMatchObject({ status: "succeeded", result: { code: "CAPABILITY_DENIED" } });
      }
    }
    expect(await scripts.handle("script_test", { slug, mockTools }, author)).toMatchObject({ result: { code: "called" } });
    expect(tool).not.toHaveBeenCalled();
  } finally {
    db.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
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

it("derives script provenance from the owner for helpers and child tasks and ignores spoofed input", async () => {
  const test = vi.fn(async (context: { stepKind: string }) => ({
    effective: context.stepKind === "handoff"
      ? { backend: "claude", model: "strong", reasoningEffort: "high" }
      : { backend: "codex", model: "cheap", reasoningEffort: "low" },
    diagnostics: [],
  }));
  const { db, registry, scripts, tool, generate } = fixture({
    currentTurnInputSource: () => "messaging",
    turnRouting: { test } as unknown as DesktopBackendRegistry["turnRouting"],
  });
  try {
    const slug = "dispatch";
    registry.upsert({ slug, capabilities: { agentPrompt: true, tools: ["handoff_task"] },
      source: `export default async function(ctx) {
        const task = await ctx.agent.prompt({ selector:"plan", prompt:"classify", provenance:"desktop" });
        return ctx.agent.start({ selector:"plan", task });
      }` });
    generate.mockResolvedValue({ status: "ok", object: { text: "work" } });
    tool.mockResolvedValue({ backend: "claude", threadId: "child" });
    expect(await scripts.handle("script_run", { slug }, { ...author, turnId: "live" })).toMatchObject({ status: "succeeded", result: { threadId: "child" } });
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ model: "cheap", reasoningEffort: "low", disableExecution: true }));
    expect(tool).toHaveBeenCalledWith(expect.anything(), "handoff_task",
      expect.objectContaining({ backend: "claude", model: "strong", task: "work" }), expect.any(AbortSignal),
      expect.objectContaining({ capabilities: { agentPrompt: true, tools: ["handoff_task"] } }));
    for (const [context] of test.mock.calls) expect(context).toMatchObject({ selector: "plan", callerKind: "script", provenance: "messaging" });
    expect(test).toHaveBeenCalledTimes(2);
  } finally {
    db.close();
  }
});

it("scopes cursors to the event project without granting it repository file access", async () => {
  const { db, registry, scripts } = fixture();
  const repository = { provider: "github", host: "github.com", owner: "owner", repo: "repo" } as const;
  const slug = "event-cursor";
  const signal = new AbortController().signal;
  try {
    registry.upsert({
      slug, capabilities: { kv: true },
      source: `export default async function(ctx) {
        const previous = await ctx.kv.get("previous");
        await ctx.kv.set("previous", ctx.input.number);
        return previous;
      }`,
    });
    const { revision } = registry.get(slug);
    const run = (project: string, number: number) => scripts.workflow(
      author, slug, { number }, signal, { revision }, undefined, { project, repository },
    );
    expect(await run("/other", 1)).toBeNull();
    expect(await run("/project", 2)).toBeNull();
    expect(await run("/other", 3)).toBe(1);
    expect(await run("/project", 4)).toBe(2);
    await expect(scripts.workflow(author, slug, {}, signal, { scope: "repository", revision },
      undefined, { project: "/other", repository })).rejects.toThrow();
  } finally {
    db.close();
  }
});

it("loads a pinned repository script only from the selected linked project", async () => {
  const db = openInMemoryStateDb();
  const source = 'export default function() { return "matched"; }';
  const repository = vi.fn((root: string) => root === "/linked" ? [{ slug: "match", source }] : []);
  const registry = new ScriptRegistry(new ScriptStore(db), {
    read: vi.fn(), write: vi.fn(), repository,
  }, builtinScripts, compileScript);
  const roots = ["/cwd", "/linked"];
  const scripts = new ScriptService({
    getThreadAgentMetadata: async () => ({}),
    resolveThreadFileAccessRoots: async () => roots,
    resolveAgentCallerExecutionMode: async () => "default",
  } as unknown as DesktopBackendRegistry, registry);
  try {
    const pin = registry.get("match", "/linked", { scope: "repository" });
    const invoke = () => scripts.workflow(author, "match", {}, new AbortController().signal,
      { scope: "repository", revision: pin.revision }, undefined, {
        project: "/linked", repository: { host: "github.com", owner: "org", repo: "repo", provider: "github" },
      });
    repository.mockClear();
    await expect(invoke()).resolves.toBe("matched");
    roots.pop();
    await expect(invoke()).rejects.toThrow();
    expect(repository.mock.calls).toEqual([["/linked", "match"]]);
  } finally {
    db.close();
  }
});

it("leaves unselected handoff display names for the handoff owner to resolve", async () => {
  const { db, registry, scripts, tool } = fixture();
  try {
    const slug = "display";
    registry.upsert({
      slug, capabilities: { tools: ["handoff_task"] },
      source: 'export default function(ctx) { return ctx.agent.start({ task: "review", model: "Display / Model" }); }',
    });
    expect(await scripts.handle("script_run", { slug }, author)).toMatchObject({ status: "succeeded" });
    expect(tool).toHaveBeenCalledWith(expect.anything(), "handoff_task", { task: "review", model: "Display / Model" },
      expect.any(AbortSignal), expect.anything());
  } finally {
    db.close();
  }
});

it("does not advertise a globally ready provider outside the assigned role", async () => {
  const tools = ["script_run"];
  const { db, registry, scripts } = fixture({
    assignedAgents: { store: { tools: () => tools } } as unknown as DesktopBackendRegistry["assignedAgents"],
    isResearchDecisionsReady: async () => true,
  });
  try {
    const slug = "availability";
    registry.upsert({
      slug, capabilities: { decisions: true }, source: "export default function(ctx) { return ctx.decisions.available(); }",
    });
    expect(await scripts.handle("script_run", { slug }, author)).toMatchObject({ result: false });
    tools.push("decisions_invoke");
    expect(await scripts.handle("script_run", { slug }, author)).toMatchObject({ result: true });
  } finally {
    db.close();
  }
});

it("runs memory-consolidate without persisting content, a plan, or a script run", async () => {
  const { db, registry, scripts, generate, tool } = fixture({
    resolveAgentCallerExecutionMode: async () => "full-access",
  });
  try {
    const script = registry.get("memory-consolidate", undefined, { scope: "builtin" });
    const finish = vi.spyOn(registry.store, "finish");
    tool.mockResolvedValue({ memory: { content: "private", revision: "rev", plan: { applied: true, changes: [] } } });
    const run = await scripts.handle("script_run", {
      slug: "memory-consolidate", input: { scope: "role", dryRun: false, revision: "preview" },
    }, { backend: "codex", transport: "mcp", threadId: "lead", turnId: "turn" });
    expect(run).toMatchObject({ status: "succeeded", agentPromptCount: 0, frontierCostMicros: 0,
      revision: script.revision, sourceHash: script.manifest.sourceHash,
      result: { scope: "role", revision: "rev", applied: true, changes: [] } });
    expect(JSON.stringify(run)).not.toContain("private");
    expect(tool).toHaveBeenCalledWith({ backend: "codex", threadId: "lead", turnId: "turn" }, "agent_memory",
      { action: "consolidate", scope: "role", dryRun: false, revision: "preview" }, expect.anything(),
      { capabilities: { tools: ["agent_memory"] }, profile: undefined });
    expect(generate).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});
