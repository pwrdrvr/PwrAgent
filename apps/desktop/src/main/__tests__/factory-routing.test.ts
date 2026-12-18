import { expect, it, vi } from "vitest";
import type { TurnRoutingStorage } from "@pwragent/owner-core/turn-routing-engine";
import type { StoredTurnRoutingRule } from "@pwragent/shared/turn-routing";
import { factoryRouting } from "../factory-routing";
import { TurnRoutingService } from "../turn-routing";

function fixture() {
  const rules = new Map<string, StoredTurnRoutingRule>();
  const storage: TurnRoutingStorage = {
    list: () => Object.freeze([...rules.values()]),
    get: id => rules.get(id),
    upsert: rule => {
      const version = (rules.get(rule.id)?.version ?? 0) + 1;
      const entry = { ...rule, version };
      rules.set(rule.id, entry);
      return entry;
    },
    delete: id => rules.delete(id),
    record: vi.fn(),
  };
  return new TurnRoutingService(storage, undefined, async () => ({
    models: ["source", "cheap", "strong"].map(id => ({ id, supportsReasoning: true, reasoningEfforts: ["high", "low"] })),
  }), () => false);
}

it("previews the same selector and provenance a live workflow applies, including across provider changes", async () => {
  const service = fixture();
  const routing = { selector: "merge-low", provenance: "forge", callerKind: "workflow" };
  const rule = { id: "low", match: routing, set: { backend: "claude", model: "cheap", reasoningEffort: "low" } };
  const context = { backend: "codex" as const, model: "source", ...routing };
  const preview = await factoryRouting(service, { action: "preview", context, rule });
  expect(preview.rules).toEqual([]);
  expect(preview.decision?.effective).toEqual(rule.set);
  const { rules } = await factoryRouting(service, { action: "upsert", rule });
  expect(rules).toMatchObject([{ id: "low", version: 1 }]);
  const target = await service.handoff(routing, "codex", { model: "source" });
  expect(target).toEqual(preview.decision?.effective);
  await expect(service.route({ backend: "claude", threadId: "author", routing }, target!))
    .resolves.toMatchObject({ model: "cheap", reasoningEffort: "low" });
  expect((await factoryRouting(service, { action: "delete", id: "low" })).rules).toEqual([]);
  await expect(service.route({ backend: "claude", threadId: "author", routing }, target!)).rejects.toThrow(/changed/);
});

it("selects by originating surface and provider without letting a selector editor mutate unrelated rules", async () => {
  const service = fixture();
  const base = { selector: "review", callerKind: "script" };
  for (const [id, priority, match, model] of [
    ["default", 0, base, "cheap"], ["override", 10, { ...base, backend: "codex", provenance: "messaging" }, "strong"],
  ] as const) {
    await factoryRouting(service, { action: "upsert", rule: { id, priority, match, set: { model } } });
  }
  for (const provenance of ["messaging", "desktop", "federation", "unknown"]) {
    for (const backend of ["codex", "claude"] as const) {
      const outcome = await service.preview({ ...base, backend, provenance, model: "source" });
      expect(outcome.effective.model).toBe(provenance === "messaging" && backend === "codex" ? "strong" : "cheap");
    }
  }
  service.storage.upsert({ id: "global", priority: 0, enabled: true, match: {}, set: { model: "strong" } });
  await expect(factoryRouting(service, { action: "delete", id: "global" })).rejects.toThrow(/outside/);
  for (const match of [{}, { ...base, projectKey: "restricted" }, { ...base, unknown: true }]) {
    await expect(factoryRouting(service, { action: "upsert", rule: { id: "invalid", match, set: { model: "cheap" } } })).rejects.toThrow();
  }
  expect(service.storage.get("global")).toBeDefined();
});
