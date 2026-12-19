import { expect, it, vi } from "vitest";
import { defineScript } from "@pwragent/owner-core/script-registry";
import type { ScriptCaller } from "@pwragent/owner-core/script-runtime";
import type { ScriptCapabilities } from "@pwragent/shared/scripts";
import { runScriptFixture } from "../scripts/script-runner";
import { describeScriptSdk } from "../scripts/script-sdk";
import { workflowTools } from "../agent-tools/pwragent-workflow-graph-agent-tools";

const tools = ["workflow_task_start", "workflow_task_get", "workflow_task_cancel"];
function run(body: string, capabilities: ScriptCapabilities, caller: Partial<ScriptCaller>) {
  const script = defineScript({ slug: "probe", capabilities, timeoutMs: 5000 },
    "export default async function(ctx) { " + body + " }");
  return runScriptFixture(script, {}, { project: "test", tool: vi.fn(), prompt: vi.fn(), decision: vi.fn(), ...caller });
}

it("gives each direct invocation fresh claims, bounds task waits and validates both kinds of structured output", async () => {
  const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
  const prompt = vi.fn(async () => '{"ok":true}');
  const tool = vi.fn<ScriptCaller["tool"]>(async () => ({
    status: "completed", taskId: "id", output: { text: '{"ok":"false"}' },
  }));
  const invoke = () => run(`
    const schema = ${JSON.stringify(schema)};
    const model = await ctx.step.rawLlm("read", { prompt: "Read", schema });
    const task = await ctx.step.agentTask("do", { task: "Work", outputSchema: schema, timeoutMs: 8000 }).catch(e => e.code);
    const duplicate = await ctx.step.decision("read", { decisionId: "test", input: {} }).catch(e => e.code);
    return { model, task, duplicate, frozen: Object.isFrozen(ctx.step) };
  `, { tools, agentPrompt: true }, { tool, prompt });
  const expected = { status: "succeeded", result: { model: { ok: true }, task: "INVALID_OUTPUT", duplicate: "STEP_CONFLICT", frozen: true } };
  expect(await invoke()).toMatchObject(expected);
  expect(await invoke()).toMatchObject(expected);
  expect(prompt).toHaveBeenCalledTimes(2);
  expect(tool).toHaveBeenCalledTimes(2);
  expect(tool.mock.calls[0]![1].timeoutMs).toBeLessThanOrEqual(5000);
  expect(tool.mock.calls[0]![1].stepId).not.toBe(tool.mock.calls[1]![1].stepId);
});

it("returns a detached handle, scopes status and cancel to the handle, and surfaces bounded errors", async () => {
  const tool = vi.fn<ScriptCaller["tool"]>(async (name, args) => ({
    status: name === tools[2] ? "cancelled" : args.waitForCompletion ? "timeout" : "running", taskId: "child",
  }));
  expect(await run(`
    const handle = await ctx.step.agentTask("launch", { task: "Work", waitForCompletion: false });
    const state = await ctx.step.status("check", handle);
    const cancel = await ctx.step.cancel("stop", state);
    const timeout = await ctx.step.agentTask("again", { task: "Retry" }).catch(e => e.code);
    const failure = await ctx.step.agentTask("inspect", { task: "Inspect", failOnTaskFailure: false });
    return [state.status, cancel.status, timeout, failure.status];
  `, { tools }, { tool })).toMatchObject({ result: ["running", "cancelled", "TASK_TIMEOUT", "timeout"] });
  expect(tool.mock.calls.slice(1, 3).map(([name, args]) => [name, args])).toEqual([
    [tools[1], { taskId: "child" }], [tools[2], { taskId: "child" }],
  ]);
});

it("shares owner grants and the single graph admission with every legacy spelling", async () => {
  const decision = vi.fn(async () => ({ answer: true }));
  const tool = vi.fn();
  const prompt = vi.fn();
  const nested = vi.fn();
  expect(await run(`
    const code = e => e.code;
    return [
      await ctx.step.decision("judge", { decisionId: "review", input: {} }),
      await ctx.step.agentTask("start", { task: "Work" }).catch(code),
      await ctx.tools.workflow_task_start({ task: "Direct" }).catch(code),
      await ctx.agent.prompt({ prompt: "Another" }).catch(code),
      await ctx.step.swarmScript("call", { slug: "inner", source: "text" }).catch(code),
      await ctx.step.cancel("cancel", { taskId: "id" }).catch(code),
    ];
  `, { tools, agentPrompt: true, scripts: true, decisions: true },
  { tool, decision, prompt, nested, workflow: true, toolAllowlist: ["decisions_invoke"] })).toMatchObject({
    result: [{ answer: true }, "CAPABILITY_DENIED", "CAPABILITY_DENIED", "CAPABILITY_DENIED", "VALIDATION_ERROR", "CAPABILITY_DENIED"],
  });
  expect(decision).toHaveBeenCalledOnce();
  expect([...tool.mock.calls, ...prompt.mock.calls, ...nested.mock.calls]).toEqual([]);
});

it("exposes only advertised task methods in generated declarations", () => {
  const methods = workflowTools(vi.fn()).filter(tool => tools.includes(tool.name));
  const sdk = describeScriptSdk(methods, tools);
  const empty = describeScriptSdk([], []);
  if (!("definitions" in sdk) || !("definitions" in empty)) throw Error("Missing SDK declarations");
  for (const name of ["rawLlm", "agentTask", "status", "cancel", "swarmScript"]) {
    expect(sdk.definitions).toContain(name + "(label:");
  }
  expect(empty.definitions).not.toContain("agentTask(label:");
});
