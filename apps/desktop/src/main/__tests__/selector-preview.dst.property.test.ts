import fc from "fast-check";
import { expect, it } from "vitest";
import type { StoredTurnRoutingRule, TurnRouteContext } from "@pwragent/shared/turn-routing";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { buildTurnRoutingTools } from "../agent-tools/pwragent-turn-routing-agent-tools";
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

// A catalog read can complete after a concurrent replace. Both the explanation
// and the selected model must describe the same snapshot as the request.
it("keeps the routing snapshot across catalog reads and competing edits", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, enabled) => {
    const service = fixture(models => scheduler.schedule(Promise.resolve(models), "catalog"));
    service.storage.upsert({ ...rule, enabled });
    const first = service.preview(context);
    const update = scheduler.schedule(Promise.resolve(), "replace").then(() => {
      service.storage.upsert({ ...rule, enabled: !enabled });
      return service.preview(context);
    });
    let done = false;
    const pending = Promise.all([first, update]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const results = await pending;
    for (const [index, decision] of results.entries()) {
      const active = index === 0 ? enabled : !enabled;
      expect(decision.effective.model).toBe(active ? "large" : "gpt-mini");
      expect(decision.selection?.modelSource).toBe(active ? "rule" : "catalog");
      expect(active ? decision.selection?.chosen : decision.selection?.skipped)
        .toMatchObject([{ id: "ci", version: index + 1 }]);
    }
  }), { numRuns: dstRunCount(25) });
});
