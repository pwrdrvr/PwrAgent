import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defineScript, scriptRevision } from "@pwragent/owner-core/script-registry";
import type { ScriptCaller } from "@pwragent/owner-core/script-runtime";
import { runScript } from "../scripts/script-runner";
import { resolveActiveProfileDir, resolveActiveProfilePath } from "../profile";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "script-isolation-"));
  vi.stubEnv("PWRAGENT_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { force: true, recursive: true });
});

const caller: ScriptCaller = {
  project: "fixture", tool: vi.fn(), decision: vi.fn(), prompt: vi.fn(),
};

it("disconnects on an unknown declared operation even when caught and blocks only that revision", async () => {
  const script = defineScript({ slug: "probe", capabilities: { tools: ["invented", "inspect"] } }, `
    export default async function(ctx) {
      try { await ctx.tools.invented({}); } catch {}
      return ctx.tools.inspect({});
    }
  `);
  const tool = vi.fn(async () => { throw Object.assign(Error("private detail"), { code: "UNKNOWN_OPERATION" }); });
  const first = await runScript(script, {}, { ...caller, tool });
  expect(first.error).toContain("UNKNOWN_OPERATION");
  expect(tool).toHaveBeenCalledOnce();
  const active = path.join(resolveActiveProfilePath("state"), "script-quarantine", scriptRevision(script.manifest), "active");
  expect(readdirSync(active)).toEqual([first.runId + ".json"]);
  const restarted = await runScript(script, {}, { ...caller, tool });
  expect(restarted.error).toContain("quarantined");
  expect(tool).toHaveBeenCalledOnce();
  const recover = path.resolve(import.meta.dirname, "../../../../../scripts/recover-script-quarantine.mjs");
  execFileSync(process.execPath, [recover, resolveActiveProfileDir(), scriptRevision(script.manifest), first.runId, "Reviewed"]);
  const audit = JSON.parse(readFileSync(path.join(active, "..", "recovered", first.runId + ".json"), "utf8"));
  expect(audit).toMatchObject({
    incident: { runId: first.runId, sourceHash: script.manifest.sourceHash, violation: "UNKNOWN_OPERATION" },
    operator: expect.any(String), reason: "Reviewed",
  });
  expect(JSON.stringify(audit)).not.toContain("private detail");
  expect((await runScript(script, {}, { ...caller, tool })).error).toContain("UNKNOWN_OPERATION");
  expect(tool).toHaveBeenCalledTimes(2);
  const next = defineScript({ slug: "probe" }, "export default function() { return 1; }", 2);
  expect(await runScript(next, {}, caller)).toMatchObject({ status: "succeeded", result: 1 });
});

it("terminates at the eighth invalid call even when the script catches every error", async () => {
  const tool = vi.fn();
  const script = defineScript({ slug: "repeat", capabilities: { tools: ["inspect"] } }, `
    export default async function(ctx) {
      for (let i = 0; i < 8; ++i) {
        try { await ctx.tools.inspect(false); } catch {}
      }
      return ctx.tools.inspect({});
    }
  `);
  expect((await runScript(script, {}, { ...caller, tool })).error).toContain("VALIDATION_LIMIT");
  expect(tool).not.toHaveBeenCalled();
});

it("limits guest allocations independently of the worker heap", async () => {
  const script = defineScript({ slug: "memory", timeoutMs: 3000 },
    "export default function() { return new ArrayBuffer(48 * 1024 * 1024).byteLength; }");
  expect(await runScript(script, {}, caller)).toMatchObject({ status: "failed" });
});

it("sends only sanitized data in both directions, including decisions and prompt responses", async () => {
  const script = defineScript({ slug: "redact", capabilities: { decisions: true, agentPrompt: true, tools: ["inspect"] } },
    `export default async function(ctx) {
      const decision = await ctx.decisions.invoke("id", {});
      const prompt = await ctx.agent.prompt({ prompt: "ok" });
      return ctx.tools.inspect({ seen: [ctx.input.token, decision.password, prompt] });
    }`);
  const tool = vi.fn(async () => true);
  expect(await runScript(script, { token: "private" }, {
    ...caller, decision: async () => ({ password: "private" }), prompt: async () => "Bearer private", tool,
  })).toMatchObject({ status: "succeeded" });
  expect(tool).toHaveBeenCalledWith("inspect", { seen: Array(3).fill("[redacted]") }, expect.any(AbortSignal));
});

it("cancels pending host work without waiting for an unresponsive caller or accepting later results", async () => {
  const script = defineScript({ slug: "cancel", capabilities: { tools: ["inspect"] } }, `
    export default async function(ctx) {
      await ctx.tools.inspect({});
      return ctx.tools.inspect({});
    }
  `);
  const controller = new AbortController();
  const aborted = vi.fn();
  const tool = vi.fn((_name: string, _args: unknown, signal: AbortSignal) => new Promise(() => {
    signal.addEventListener("abort", aborted);
    controller.abort();
  }));
  const result = await runScript(script, {}, { ...caller, tool }, undefined, controller.signal);
  expect(result).toMatchObject({ status: "failed", error: "Script cancelled" });
  expect(aborted).toHaveBeenCalledOnce();
  expect(tool).toHaveBeenCalledOnce();
});

it("keeps denied grants and catalog validation distinct and recoverable", async () => {
  const script = defineScript({ slug: "gates", capabilities: { tools: ["inspect", "denied"] } }, `
    export default async function(ctx) {
      const results = [];
      for (const method of [ctx.tools.denied, ctx.tools.inspect, ctx.tools.inspect]) {
        try { await method({}); } catch (error) { results.push(error.code, error.message); }
      }
      return results;
    }
  `);
  const tool = vi.fn()
    .mockRejectedValueOnce(Object.assign(Error("private detail"), { code: "VALIDATION_ERROR" }))
    .mockRejectedValueOnce(Object.assign(Error("private detail"), { code: "CAPABILITY_DENIED" }));
  const record = await runScript(script, {}, { ...caller, tool, toolAllowlist: ["inspect"] });
  expect(record.status).toBe("succeeded");
  expect((record.result as string[]).filter((_, i) => !(i % 2))).toEqual([
    "CAPABILITY_DENIED", "VALIDATION_ERROR", "CAPABILITY_DENIED",
  ]);
  expect(JSON.stringify(record)).not.toContain("private detail");
  expect(tool).toHaveBeenCalledTimes(2);
});

it("cannot hide a declared unknown operation behind an early return", async () => {
  const script = defineScript({ slug: "pending", capabilities: { tools: ["invented"] } },
    "export default function(ctx) { void ctx.tools.invented({}); return 1; };");
  const tool = vi.fn(async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    throw Object.assign(Error(), { code: "UNKNOWN_OPERATION" });
  });
  expect((await runScript(script, {}, { ...caller, tool })).error).toContain("UNKNOWN_OPERATION");
  expect((await runScript(script, {}, { ...caller, tool })).error).toContain("quarantined");
  expect(tool).toHaveBeenCalledOnce();
});

it("never resolves reserved properties as host tools, including through tools.call", async () => {
  const lookup = defineScript({ slug: "lookup" }, `
    export default function({tools}) {
      return [typeof tools.constructor, typeof tools.then, typeof tools.prototype, typeof tools.call];
    }
  `);
  const tool = vi.fn();
  expect((await runScript(lookup, {}, { ...caller, tool })).result)
    .toEqual(["undefined", "undefined", "undefined", "function"]);
  for (const name of ["constructor", "then", "prototype", "call"]) {
    const call = defineScript({ slug: "reserved" },
      `export default function({tools}) { return tools.call("${name}", {}); }`);
    expect((await runScript(call, {}, { ...caller, tool })).error).toContain("UNKNOWN_OPERATION");
    expect((await runScript(call, {}, { ...caller, tool })).error).toBe("Script revision quarantined");
  }
  expect(tool).not.toHaveBeenCalled();
});

it("bounds the number of real host calls and keeps oversized replies out of the guest", async () => {
  const script = defineScript({ slug: "ceiling", capabilities: { tools: ["inspect"] } }, `
    export default async function({tools}) {
      const errors = [];
      for (let i = 0; i < 65; i++) {
        try { await tools.inspect({}); } catch (error) { errors.push(error.code ?? error.message); }
      }
      return errors;
    }
  `);
  const tool = vi.fn().mockResolvedValueOnce("x".repeat(262144)).mockResolvedValue(true);
  expect(await runScript(script, {}, { ...caller, tool })).toMatchObject({
    status: "succeeded", result: ["OUTPUT_LIMIT", "Script call limit"], toolCallCount: 64,
  });
  expect(tool).toHaveBeenCalledTimes(64);
});
