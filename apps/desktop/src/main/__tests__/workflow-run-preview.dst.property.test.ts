import fc from "fast-check";
import { expect, it } from "vitest";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowRunPreview } from "@pwragent/shared/workflow-setup";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import type { WorkflowGraphStore } from "../storage/desktop-workflow-graph-storage";
import { WorkflowService } from "../workflows/workflow-service";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const actor = { backend: "codex", threadId: "tester" } as const;
const revision = "a".repeat(64);
const pin = { revision, scope: "agent", version: 1, sourceHash: "b".repeat(64) };

function harness(count: number, groups: number, pause: (name: string) => Promise<void>) {
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: "step" + i, timeoutMs: 1000, ...(i % 2 === 0
      ? { type: "script", slug: "inspect", pin }
      : { type: "agent_turn", template: "audit", selection: { model: { kind: "profile", name: "route" + (i >> 1) % groups } },
        costUsd: 0.1 }),
  }));
  const graph = validateWorkflowGraph({
    id: "plan", slug: "plan", version: 1, inputs: {}, nodes, limits: { maxStepsPerRun: 128, maxIterations: 1 },
    edges: nodes.map(({ id }, i) => ({ from: id, port: "ok", ...(i + 1 === count ? { exit: "done" } : { to: "step" + (i + 1) }) })),
  });
  const calls = { pins: 0, routes: 0, prompts: 0, projects: 0 };
  let grants = ["script_get", "script_run", "prompt_template_render", "routing_rule_test"];
  const original = [...grants];
  let setup = 0;
  const host = {
    resolveAgentCallerExecutionMode: async () => { await pause("access"); return "full-access"; },
    getThreadAgentMetadata: async () => { await pause("metadata"); return {}; },
    assignedAgents: { store: { tools: (_: unknown, options?: { liveAssignment: boolean }) =>
      options?.liveAssignment ? grants : original } },
    resolveThreadWorkspaceCwd: async () => { calls.projects++; await pause("workspace"); return "/work"; },
    promptTemplateOwner: async () => {
      calls.prompts++;
      await pause("catalog");
      return { service: { selectionReader: () => async () => ({ key: "audit", scope: "agent", version: "old" }) } };
    },
    turnRouting: { test: async (_: unknown, _rules: unknown, _allow: boolean, selection: { model: { name: string } }) => {
      calls.routes++;
      await pause("model");
      return { effective: { backend: "codex", model: selection.model.name, apiKeyId: "private" }, diagnostics: [] };
    } },
  } as unknown as DesktopBackendRegistry;
  const store = { get: () => graph, setup: { read: () => ({ revision: setup, values: {} }) } } as unknown as WorkflowGraphStore;
  const scripts = { previewResolver: async () => {
    await pause("registry");
    return () => {
      calls.pins++;
      return { ...pin, manifest: { ...pin, capabilities: { tools: ["get_pull_request"] } } };
    };
  } } as unknown as ScriptService;
  const owner = new WorkflowService(host, async () => { throw Error("Unexpected wait"); }, () => false, url => url, store, scripts);
  return {
    calls,
    assign: (tools: string[]) => { grants = tools; },
    revoke: () => { grants = []; },
    update: () => { setup++; },
    read: () => owner.desktop({ operation: "workflow_run_preview", actor,
      args: { slug: "plan", version: 1, setupRevision: 0 } }) as Promise<WorkflowRunPreview>,
  };
}

it("looks up only granted resources and explains missing run grants in every preview role", async () => {
  const tools = ["script_get", "script_run", "get_pull_request", "prompt_template_render", "routing_rule_test"];
  for (let mask = 0; mask < 1 << tools.length; mask++) {
    const f = harness(2, 1, async () => {});
    const grants = tools.filter((_, index) => mask & (1 << index));
    f.assign(grants);
    const { rows: [script, turn] } = await f.read();
    const [inspect, run, pull, prompt, route] = tools.map(tool => grants.includes(tool));
    expect(f.calls, grants.join(", ")).toEqual({
      pins: Number(inspect), prompts: Number(prompt), routes: Number(route), projects: Number(route),
    });
    expect(script!.script?.revision).toBe(inspect ? revision : undefined);
    expect(script!.denied ?? []).toEqual(inspect && !pull ? ["get_pull_request"] : []);
    expect(script!.unavailable ?? []).toEqual(!inspect ? ["Script inspect"] : !run ? ["Script execution"] : []);
    expect([turn!.prompt?.version, turn!.route?.model]).toEqual([prompt ? "old" : undefined, route ? "route0" : undefined]);
  }
});

it("rejects a changed role even when the replacement list retains the same length", async () => {
  const f = harness(2, 1, async name => {
    if (name === "model") f.assign(["script_run", "script_run", "prompt_template_render", "routing_rule_test"]);
  });
  await expect(f.read()).rejects.toThrow(/access changed/);
});

it("drops the old role's pin and prompt when access changes during model discovery", async () => {
  const f = harness(2, 1, async name => { if (name === "model") f.revoke(); });
  await expect(f.read()).rejects.toThrow(/access changed/);
});

it("never hands out a stale plan after setup changes during an owner read", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 0, max: 8 }), async (scheduler, delay) => {
    const pause = (name: string) => scheduler.schedule(Promise.resolve(), name);
    const f = harness(4, 1, pause);
    let changed = false;
    let delivered = false;
    const edit = async () => {
      for (let i = 0; i < delay; i++) await pause("editor");
      f.update();
      changed = true;
    };
    const preview = f.read().then(() => { delivered = true; return !changed; }, error => {
      expect(String(error)).toMatch(/setup/);
      return changed;
    });
    let done = false;
    const both = Promise.all([preview, edit()]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    expect((await both)[0]).toBe(true);
    if (delivered) expect(f.calls.routes).toBe(1);
  }), { numRuns: dstRunCount(12) });
});

it.each([[32, 1], [64, 1], [128, 1], [128, 2], [128, 4]])(
  "resolves %i steps by unique pin, prompt catalog and %i distinct routes", async (count, groups) => {
    const f = harness(count, groups, async () => {});
    const plan = await f.read();
    expect(f.calls).toEqual({ pins: 1, prompts: 1, projects: 1, routes: groups });
    expect(plan.rows.map(row => row.script?.revision ?? row.route?.model)).toEqual(
      Array.from({ length: count }, (_, i) => i % 2 === 0 ? revision : "route" + (i >> 1) % groups));
    expect(JSON.stringify(plan)).not.toContain("private");
  });
