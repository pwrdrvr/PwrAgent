import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { compileScript } from "../scripts/script-worker";
import { defineScript } from "@pwragent/owner-core/script-registry";
import type { ScriptCaller } from "@pwragent/owner-core/script-runtime";
import { runScript } from "../scripts/script-runner";
import { builtinScripts } from "../scripts/builtin-scripts";

beforeAll(() => {
  const home = mkdtempSync(path.join(tmpdir(), "script-runner-"));
  vi.stubEnv("PWRAGENT_HOME", home);
  return () => rmSync(home, { force: true, recursive: true });
});
afterAll(() => { vi.unstubAllEnvs(); });

const caller: ScriptCaller = {
  project: "/repo",
  tool: vi.fn(async () => ({ observations: [{ pr: { headSha: "abc" } }], todos: [{ createdAt: "2001-01-01", title: "old", id: "one" }] })),
  decision: vi.fn(async (spec) => spec),
  prompt: vi.fn(async () => "ok"),
};

function run(body: string, capabilities = {}, timeoutMs = 3000) {
  return runScript(defineScript({ slug: "test", capabilities, timeoutMs },
    "export default async function(ctx) { " + body + " }"), { nested: {} }, caller);
}

it("keeps ambient APIs absent and freezes guest JSON and the bridge", async () => {
  expect(await run(`
    return [typeof process, typeof require, typeof fetch, typeof fs, typeof Buffer,
      Object.isFrozen(ctx), Object.isFrozen(ctx.input.nested), Object.isFrozen(ctx.tools)];
  `)).toMatchObject({ status: "succeeded", result: ["undefined", "undefined", "undefined", "undefined", "undefined", true, true, true] });
});

it.each([
  'return process.env',
  'return require("node:fs")',
  'return ctx.log.constructor("return this")()',
  'return ctx.input.constructor.constructor("return this")()',
  'return import("node:fs")',
  'return ctx.tools.other({})',
  'return ctx.tools.call("other", {})',
  'return ctx.decisions.classify({})',
  'return ctx.kv.get("other")',
  'return ctx.kv.digest("other")',
  'return ctx.agent.prompt({prompt:"hello"})',
  'return "x".repeat(70000)',
])("rejects %s", async (body) => {
  expect((await run(body)).status).toBe("failed");
});

it("terminates a busy continuation and an unresolved promise", async () => {
  expect((await run("await Promise.resolve(); while (true) {}", {}, 200)).status).toBe("timed_out");
  expect((await run("await new Promise(() => {})", {}, 200)).status).toBe("timed_out");
});

it("bounds logs, redacts structured secrets and uses a single bounded helper", async () => {
  const result = await run(`
    ctx.warn({ token: "hidden" });
    ctx.error("Bearer hidden");
    for (let i = 0; i < 200; i++) ctx.log("x".repeat(200));
    return { answer: await ctx.agent.prompt({ prompt: "hi" }), password: "hidden" };
  `, { agentPrompt: true });
  expect(result).toMatchObject({ status: "succeeded", agentPromptCount: 1, result: { answer: "ok" } });
  expect(JSON.stringify(result)).not.toContain("hidden");
  expect(result.logs.length).toBeGreaterThan(1);
  expect(Buffer.byteLength(result.logs.join(""))).toBeLessThanOrEqual(8192);
});

it("runs all starters with the real tool response shapes and preserves decision batches", async () => {
  const [pr, ci, todos] = builtinScripts;
  expect((await runScript(pr!, {}, caller)).result).toEqual({ prs: [{ headSha: "abc" }] });
  expect((await runScript(todos!, {}, caller)).result).toEqual({ stale: ["old"] });
  for (const failures of [["one"], ["one", "two"]]) {
    if (failures.length > 1) vi.mocked(caller.decision).mockImplementationOnce(async (spec) => ({
      ...spec, state: "completed", failed: 0, pending: 0, succeeded: failures.length,
    }));
    const run = await runScript(ci!, { attemptId: "job", decisionId: "ci", failures }, caller);
    expect(run.result).toMatchObject({ decisionId: "ci", ...(failures.length === 1 ? { input: "one" } : { inputs: failures }) });
  }
});

it("passes multiple classification questions and datasets inline while excluding file options", async () => {
  const spec = {
    definition: { provider: "local_clef", questions: ["ready?", "urgent?"] },
    inputs: [{ run: "one" }, { run: "two" }],
  };
  const result = await run(`return ctx.decisions.classify(${JSON.stringify({ ...spec, outputFile: "unused", background: true })})`,
    { decisions: true });
  expect(result).toMatchObject({ status: "succeeded", result: spec, decisionCallCount: 1 });
  expect(result.result).toEqual(spec);
});

it("aborts a pending host operation at the worker deadline", async () => {
  const script = defineScript({ slug: "hang", timeoutMs: 500, capabilities: { tools: ["wait"] } },
    'export default async function(ctx) { await ctx.tools.wait({}); }');
  const aborted = vi.fn();
  const record = await runScript(script, {}, {
    ...caller,
    tool: async (_name, _args, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => { aborted(); resolve(null); });
    }),
  });
  expect(record.status).toBe("timed_out");
  expect(aborted).toHaveBeenCalledOnce();
});

it.each(["stopped", "cancelled", "completed"])("rejects incomplete %s batches before advancing the cursor", async (state) => {
  const result = await runScript(builtinScripts[1]!, { decisionId: "ci", attemptId: "job", failures: ["one", "two"] }, {
    ...caller, decision: async () => ({ state, failed: 1, pending: 0, succeeded: 1 }),
  });
  expect(result.status).toBe("failed");
});

it("rejects schemas incompatible with the JSON object context", async () => {
  const script = defineScript({ slug: "bad", inputSchema: { type: "string" } }, "export default function() {}");
  expect(() => compileScript(script)).toThrow(/object/);
});

it("exposes only declared tool methods and returns typed errors without forwarding invalid arguments", async () => {
  const tool = vi.fn(async () => "accepted");
  const script = defineScript({ slug: "boundary", capabilities: { tools: ["inspect"] } }, `
    export default async function(ctx) {
      const errors = [];
      for (const args of [null, false, [], "bad"]) {
        try { await ctx.tools.inspect(args); } catch (error) { errors.push(error.code); }
      }
      try { await ctx.tools.call("other", {}); } catch (error) { errors.push(error.code); }
      return [typeof ctx.tools.other, typeof ctx.tools.constructor, typeof eval,
        typeof Function, errors, await ctx.tools.inspect({})];
    }
  `);
  const record = await runScript(script, {}, { ...caller, tool });
  expect(record.result).toEqual(["undefined", "undefined", "undefined", "undefined",
    [...Array(4).fill("VALIDATION_ERROR"), "CAPABILITY_DENIED"], "accepted"]);
  expect(tool).toHaveBeenCalledOnce();
});

it("denies even a one-item workflow batch before a prompt, and cannot infer again", async () => {
  const script = defineScript({ slug: "one", capabilities: { decisions: true, agentPrompt: true } },
    `export default async function(ctx) {
      const code = error => error.code;
      return [
        await ctx.decisions.invokeBatch("id", [{}]).catch(code),
        await ctx.agent.prompt({ prompt: "only" }),
        await ctx.decisions.invoke("id", {}).catch(code),
      ];
    }`);
  const decision = vi.fn();
  expect(await runScript(script, {}, { ...caller, workflow: true, decision })).toMatchObject({
    status: "succeeded", agentPromptCount: 1, decisionCallCount: 0,
    result: ["CAPABILITY_DENIED", "ok", "CAPABILITY_DENIED"],
  });
  expect(decision).not.toHaveBeenCalled();
});

it("enforces the underlying tool grants for every SDK operation and keeps task handles distinct from inference", async () => {
  const task = { backend: "codex", threadId: "child", turnId: "one" };
  const tool = vi.fn(async (name: string, args) => {
    if (name === "prompt_template_render") return { text: "Rendered " + args.vars.subject };
    if (name === "handoff_task") return task;
    if (name === "call_mcp_tool") return { vectors: [[1, 0]] };
    return { state: "complete" };
  });
  const source = `export default async function(ctx) {
    const vars = { subject: "PR" };
    const selection = await ctx.agent.select({ selector: "test", stepKind: "handoff" });
    const handle = await ctx.agent.start({ template: "review", vars, selector: "test" });
    const status = await ctx.agent.status(handle);
    const answer = await ctx.agent.prompt({ template: "ask", vars, selector: "cheap" });
    const vectors = await ctx.embeddings.embed({connectionId:"selected", toolName:"embed", schemaRevision:"r1",
      arguments:{input:[answer]}});
    return { handle, status, answer, vectors, selection };
  }`;
  const tools = ["routing_rule_test", "handoff_task", "get_thread_status", "prompt_template_render", "call_mcp_tool"];
  const allowed = { ...caller, tool, select: async () => ({ matchedRuleIds: ["first"] }) };
  const script = defineScript({
    slug: "sdk", capabilities: { tools: [...tools, "mcp__selected__embed"], agentPrompt: true },
  }, source);
  for (const excluded of tools) {
    expect((await runScript(script, {}, { ...allowed, toolAllowlist: tools.filter(t => t !== excluded) })).status).toBe("failed");
  }
  expect(await runScript(script, {}, allowed)).toMatchObject({
    status: "succeeded", agentPromptCount: 1, result: { handle: task, status: { state: "complete" },
      answer: "ok", vectors: { vectors: [[1, 0]] }, selection: { matchedRuleIds: ["first"] } },
  });
  expect(tool).toHaveBeenCalledWith("handoff_task", { selector: "test", task: "Rendered PR" }, expect.any(AbortSignal));
  expect(tool).toHaveBeenCalledWith("get_thread_status", { backend: "codex", threadId: "child" }, expect.any(AbortSignal));
});

it("rejects a multibyte expanded request without quarantining the script", async () => {
  const script = defineScript({ slug: "large-template", capabilities: {
    tools: ["prompt_template_render", "handoff_task"],
  } }, `export default async function(ctx) {
    return ctx.agent.start({ template: "large" }).catch(e => e.code);
  }`);
  const tool = vi.fn().mockResolvedValueOnce({ text: "界".repeat(22000) })
    .mockResolvedValueOnce({ text: "small" }).mockResolvedValueOnce({ threadId: "new" });
  const run = () => runScript(script, {}, { ...caller, tool });
  expect(await run()).toMatchObject({ status: "succeeded", result: "VALIDATION_ERROR" });
  expect(await run()).toMatchObject({ status: "succeeded", result: { threadId: "new" } });
  expect(tool).toHaveBeenCalledTimes(3);
});

it("does not inspect the parent if a handoff was redirected", async () => {
  const script = defineScript({ slug: "redirect", capabilities: { tools: ["handoff_task", "get_thread_status"] } },
    `export default async function(ctx) {
      return ctx.agent.status(await ctx.agent.start({ task: "review" }));
    }`);
  const tool = vi.fn(async () => ({ backend: "codex", redirectedToTodo: true }));
  expect((await runScript(script, {}, { ...caller, tool })).status).toBe("failed");
  expect(tool).toHaveBeenCalledOnce();
});

it("uses the permitted prompt when an automation allowlist omits Decisions", async () => {
  const script = defineScript({ slug: "fallback", capabilities: { decisions: true, agentPrompt: true } },
    `export default async function(ctx) {
      if (await ctx.decisions.available()) return ctx.decisions.invoke("blocked", {});
      return ctx.agent.prompt({ prompt: "classify" });
    }`);
  const decision = vi.fn();
  expect(await runScript(script, {}, {
    ...caller, decision, toolAllowlist: ["get_pull_request"], decisionsAvailable: () => true,
  })).toMatchObject({ status: "succeeded", result: "ok", agentPromptCount: 1, decisionCallCount: 0 });
  expect(decision).not.toHaveBeenCalled();
});

it("reserves the single call before the workflow deadline and replaces the estimate when priced", async () => {
  const script = defineScript({ slug: "metered", capabilities: { decisions: true } },
    'export default function(ctx) { return ctx.decisions.invoke("classify", {}); }');
  const controller = new AbortController();
  const reportSpend = vi.fn();
  const estimate = { estimatedMicros: 1000, measuredMicros: 0, tokens: 0 };
  let snapshot: unknown;
  const timedOut = await runScript(script, {}, {
    ...caller, workflow: true, reportSpend,
    decision: async () => {
      snapshot = reportSpend.mock.lastCall?.[0];
      controller.abort("timeout");
      return { usage: { estimatedCostUsd: 1 } };
    },
  }, undefined, controller.signal);
  expect(timedOut.status).toBe("failed");
  expect(snapshot).toEqual(estimate);
  expect(reportSpend.mock.calls).toEqual([[estimate]]);
  reportSpend.mockClear();
  const priced = await runScript(script, {}, {
    ...caller, workflow: true, reportSpend,
    decision: async () => ({ usage: { estimatedCostUsd: 0.00005, inputTokens: 5, outputTokens: 2 } }),
  });
  expect(priced.status).toBe("succeeded");
  expect(reportSpend.mock.calls).toEqual([[estimate], [{ estimatedMicros: 0, measuredMicros: 50, tokens: 7 }]]);
});

it("queues workflow scripts above the worker cap and withdraws cancelled waiters", async () => {
  const script = defineScript({ slug: "burst", timeoutMs: 10000, capabilities: { tools: ["wait"] } },
    'export default async function(ctx) { return await ctx.tools.wait({}); }');
  const busy = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const visits: number[] = [];
  const runOne = (index: number, signal?: AbortSignal) => runScript(script, {}, {
    ...caller, workflow: true, tool: async () => {
      visits.push(index);
      if (visits.length === 8) busy.resolve();
      await release.promise;
      return index;
    },
  }, undefined, signal);
  const workers = Array.from({ length: 8 }, (_, i) => runOne(i));
  await Promise.race([busy.promise, Promise.all(workers)]);
  const stop = new AbortController();
  const cancelled = runOne(8, stop.signal);
  const next = runOne(9);
  stop.abort();
  release.resolve();
  const results = await Promise.all([...workers, next]);
  expect(results.map(r => r.result)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 9]);
  expect((await cancelled).error).toMatch(/cancel/i);
  expect(visits).not.toContain(8);
  expect(visits.at(-1)).toBe(9);
});

it("memory-consolidate defaults to preview with no model or new thread", async () => {
  const script = builtinScripts.find((entry) => entry.manifest.slug === "memory-consolidate");
  expect(script).toBeDefined();
  const tool = vi.fn(async () => ({ memory: { plan: { changes: [], applied: false } } }));
  const record = await runScript(script!, {}, { ...caller, tool });
  expect(record).toMatchObject({ status: "succeeded", agentPromptCount: 0, frontierCostMicros: 0, decisionCallCount: 0 });
  expect(tool).toHaveBeenCalledWith("agent_memory", { action: "consolidate", scope: "project", dryRun: true }, expect.anything());
});
