import fc from "fast-check";
import { expect, it } from "vitest";
import type { StoredTurnRoutingRule, TurnRouteContext } from "@pwragent/shared/turn-routing";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { buildTurnRoutingTools } from "../agent-tools/pwragent-turn-routing-agent-tools";
import { buildLaunchpadOptions } from "../app-server/thread-model-options";
import { setProviderAutomationPoliciesResolver } from "../settings/provider-automation-policy-service";
import { factoryRouting } from "../factory-routing";
import { TurnRoutingService } from "../turn-routing";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const context: TurnRouteContext = {
  backend: "codex", selector: "ci-classifier", role: "classifier", callerKind: "script",
  stepKind: "prompt", provenance: "workflow",
};
const rule = {
  id: "ci", enabled: true, priority: 2, match: { selector: context.selector }, set: { model: "large" },
};

function fixture(schedule = (models: { id: string }[]) => Promise.resolve(models)) {
  const rules = new Map<string, StoredTurnRoutingRule>();
  let version = 0;
  return new TurnRoutingService({
    list: () => Object.freeze([...rules.values()]),
    get: id => rules.get(id),
    upsert: input => {
      const entry = { ...input, version: ++version };
      rules.set(entry.id, entry);
      return entry;
    },
    delete: id => rules.delete(id),
    record: () => { throw new Error("Preview wrote a receipt"); },
  }, undefined, async () => ({
    models: await schedule([{ id: "gemini-pro" }, { id: "gpt-mini" }, { id: "large" }]),
  }), () => false);
}

it("explains field winners, shadowed, disabled and wrong-role rules identically over MCP and IPC", async () => {
  const service = fixture();
  service.storage.upsert(rule);
  service.storage.upsert({ ...rule, id: "off", enabled: false });
  service.storage.upsert({ ...rule, id: "other", match: { ...rule.match, role: "resolver" } });
  service.storage.upsert({ ...rule, id: "base", priority: 1, set: { model: "gpt-mini", backend: "codex" } });
  const router = new AgentToolRouter(buildTurnRoutingTools({ service, access: async () => "full-access" }));
  const call = (tool: string, args: unknown) => router.handleMcpToolCall({
    backend: "codex", threadId: "agent", turnId: "active", tool, args,
  });
  expect((await call("routing_rule_list", {})).structuredContent).toMatchObject({
    stockSelectors: expect.arrayContaining([
      expect.objectContaining({ selector: "merge-low", role: "low-risk-resolver", template: "merge-resolve" }),
      expect.objectContaining({ selector: "review-safety", stepKind: "prompt", provenance: "workflow" }),
      expect.objectContaining({ selector: "merged-plan", role: "continuation" }),
      expect.objectContaining({ selector: "ci-classifier", template: "ci-compare" }),
    ]),
  });
  const desktop = await factoryRouting(service, { action: "preview", context });
  const agent = await call("routing_rule_test", { context });
  expect(agent.structuredContent).toEqual(desktop.decision);
  expect(desktop.decision?.selection).toMatchObject({
    modelSource: "rule", selector: "ci-classifier", role: "classifier", provenance: "workflow",
    chosen: [{ id: "ci", version: 1, fields: ["model"] }, { id: "base", version: 4, fields: ["backend"] }],
    skipped: expect.arrayContaining([
      { id: "base", version: 4, reason: "shadowed", fields: ["model"] },
      { id: "other", version: 3, reason: "mismatch", fields: ["role"] },
      { id: "off", version: 2, reason: "disabled", fields: [] },
    ]),
  });
  expect((await call("routing_rule_delete", { id: "ci", expectedVersion: 2 })).isError).toBe(true);
  expect((await call("routing_rule_upsert", { rule, expectedVersion: 1 })).isError).toBeFalsy();
  await expect(factoryRouting(service, { action: "delete", id: "ci", expectedVersion: 1 })).rejects.toThrow(/changed/);
});

it("uses only an eligible lightweight fallback for a named prompt, even with no matching rules", async () => {
  const service = fixture();
  const result = await service.test(context, undefined, true);
  expect(result).toMatchObject({
    original: { backend: "codex" }, effective: { model: "gpt-mini" }, changed: true,
    selection: { modelSource: "catalog", chosen: [], skipped: [] },
    fallback: { chosen: "gpt-mini", skipped: [{ model: "gemini-pro", reason: "Not a lightweight model." }], omitted: 0 },
  });
  expect(result.original.model).toBeUndefined();
  expect(await service.preview(context)).toEqual(result);
  expect((await fixture(async () => [{ id: "gemini-pro" }]).preview(context)).auditReason).toBe("rejected");
  expect(await service.preview({ ...context, backend: "claude" })).toMatchObject({
    auditReason: "rejected", diagnostics: [expect.stringContaining("data-only")],
  });
  expect((await service.preview({ ...context, model: "large" })).selection?.modelSource).toBe("request");
  expect((await service.preview({ ...context, stepKind: "handoff" })).effective.model).toBeUndefined();
  for (const set of [{ model: "unknown" }, { serviceTier: "priority" }, { authProfileId: "profile" }]) {
    service.storage.upsert({ ...rule, set });
    expect(await service.preview(context)).toMatchObject({
      auditReason: "rejected", selection: { modelSource: "rejected", chosen: [] },
    });
  }
});

it("requires discovered models for script inference even when the picker has synthetic defaults", async () => {
  expect(buildLaunchpadOptions("codex", [])?.models?.length).toBeGreaterThan(0);
  const service = new TurnRoutingService(fixture().storage, undefined, async (backend, discoveredOnly) =>
    buildLaunchpadOptions(backend, [], { allowFallbackModels: !discoveredOnly }), () => true);
  expect(await service.preview(context)).toMatchObject({ auditReason: "rejected", fallback: { skipped: [] } });
});

it("checks automated dispatch on the routed backend before listing its models", async () => {
  const service = fixture(async () => { throw new Error("read a blocked provider's catalog"); });
  service.storage.upsert({ ...rule, set: { backend: "acp:grok" } });
  setProviderAutomationPoliciesResolver(() => ({
    "acp:grok": { provider: "acp:grok", mode: "require_human_dispatch" },
  }));
  try {
    expect(await service.preview(context)).toMatchObject({
      auditReason: "rejected", diagnostics: [expect.stringMatching(/human/i)],
      selection: { modelSource: "rejected", chosen: [] },
    });
  } finally {
    setProviderAutomationPoliciesResolver(undefined);
  }
});

it("skips incompatible lightweight models and bounds the catalog explanation", async () => {
  const candidates = Array.from({ length: 30 }, (_, i) => ({ id: "mini-" + i, supportsReasoning: false }));
  const service = fixture(async () => [
    ...candidates,
    { id: "mini-last", supportsReasoning: true, reasoningEfforts: ["low"] },
  ]);
  const result = await service.preview({ ...context, reasoningEffort: "low" });
  expect(result.effective.model).toBe("mini-last");
  expect(result.fallback?.skipped[0]).toMatchObject({ model: "mini-0", reason: expect.stringContaining("effort") });
  expect(result.fallback?.omitted).toBeGreaterThan(0);
  expect(result.fallback!.skipped.length + result.fallback!.omitted).toBe(candidates.length);
});

it("returns the same versions in a desktop preview and its rule list during a concurrent replacement", async () => {
  const service = fixture();
  service.storage.upsert(rule);
  const preview = factoryRouting(service, { action: "preview", context });
  service.storage.upsert({ ...rule, enabled: false });
  const { decision, rules } = await preview;
  expect(decision?.matchedRules).toEqual([{ id: "ci", version: 1 }]);
  expect(rules).toMatchObject([{ id: "ci", version: 1, enabled: true }]);
});

// A catalog read can complete after a concurrent replace. Both the explanation
// and the selected model must describe the same snapshot as the request.
it("keeps the routing snapshot across catalog reads and competing edits", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, enabled) => {
    const service = fixture(models => scheduler.schedule(Promise.resolve(models), "catalog"));
    service.storage.upsert({ ...rule, enabled });
    const request = { action: "preview", context } as const;
    const first = factoryRouting(service, request);
    const update = scheduler.schedule(Promise.resolve(), "replace").then(() => {
      service.storage.upsert({ ...rule, enabled: !enabled });
      return factoryRouting(service, request);
    });
    let done = false;
    const pending = Promise.all([first, update]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const results = await pending;
    for (const [index, response] of results.entries()) {
      const active = index === 0 ? enabled : !enabled;
      expect(response.rules).toMatchObject([{ version: index + 1, enabled: active }]);
      const decision = response.decision!;
      expect(decision.effective.model).toBe(active ? "large" : "gpt-mini");
      expect(decision.selection?.modelSource).toBe(active ? "rule" : "catalog");
      expect(active ? decision.selection?.chosen : decision.selection?.skipped)
        .toMatchObject([{ id: "ci", version: index + 1 }]);
    }
  }), { numRuns: dstRunCount(25) });
});
