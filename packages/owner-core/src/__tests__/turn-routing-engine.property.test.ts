import fc from "fast-check";
import { expect, it } from "vitest";
import { parseTurnRoutingRule, type TurnRouteAction } from "@pwragent/shared/turn-routing";
import { resolveTurnRoute } from "../turn-routing-engine";

const context = { backend: "codex", model: "source", reasoningEffort: "high", stepKind: "rebase" } as const;
const options = {
  models: ["source", "gpt-6.3-astra"].map((id) => ({ id, supportsReasoning: true, reasoningEfforts: ["high", "low"] })),
};
const rule = (set: TurnRouteAction) => ({
  match: { stepKind: "rebase" }, enabled: true, priority: 0, id: "a", version: 1, set,
});

it("takes the highest priority per field, breaking ties by id, independent of input order", () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: -2, max: 2 }), { minLength: 1, maxLength: 9 }), (priorities) => {
    const rules = priorities.map((priority, i) => ({
      ...rule({ reasoningEffort: i % 2 ? "high" : "low" }), priority, id: String(i),
    }));
    const first = priorities.indexOf(Math.max(...priorities));
    const result = resolveTurnRoute(context, rules, options);
    expect(result.effective.reasoningEffort).toBe(rules[first].set.reasoningEffort);
    expect(result.matchedRuleIds[0]).toBe(String(first));
    expect(resolveTurnRoute(context, rules.reverse(), options)).toEqual(result);
  }));
});

it("does not re-enter rules against the remapped model", () => {
  const down = rule({ model: "gpt-6.3-astra", reasoningEffort: "low" });
  const up = { ...rule({ model: "source" }), id: "b", match: { model: "gpt-6.3-astra" } };
  expect(resolveTurnRoute(context, [up, down], options)).toMatchObject({
    matchedRuleIds: ["a"], effective: down.set, auditReason: "routed",
  });
});

it("rejects an invalid tuple atomically", () => {
  fc.assert(fc.property(fc.nat(), (n) => {
    const result = resolveTurnRoute(context, [rule({ reasoningEffort: "bad" + n, model: "gpt-6.3-astra" })], options);
    expect(result.auditReason).toBe("rejected");
    expect(result.effective).toEqual(result.original);
  }));
});

it("compares only the winning project effort to the independent profile ceiling", () => {
  const efforts = ["low", "medium", "high"];
  const caps = { models: [{ id: "source", supportsReasoning: true, reasoningEfforts: efforts }] };
  const match = { projectKey: "p" };
  for (const ceiling of efforts) {
    for (const winner of efforts) {
      for (const loser of efforts) {
        const result = resolveTurnRoute({ ...context, ...match }, [
          { ...rule({ reasoningEffort: ceiling }), id: "profile" },
          { ...rule({ reasoningEffort: loser }), match, priority: 1 },
          { ...rule({ reasoningEffort: winner }), match, priority: 2, id: "winner" },
        ], caps);
        const rejected = efforts.indexOf(winner) > efforts.indexOf(ceiling);
        expect(result.auditReason === "rejected").toBe(rejected);
        expect(result.effective.reasoningEffort).toBe(rejected ? context.reasoningEffort : winner);
      }
    }
  }
});

it("a project cannot change provider, billing, credential or raise effort", () => {
  for (const set of [
    { backend: "claude" as const }, { model: "source" }, { serviceTier: "priority" },
    { apiKeyId: "ak_12345678" }, { authProfileId: "other" }, { reasoningEffort: "high" },
  ]) {
    const scoped = { ...rule(set), match: { projectKey: "p" } };
    expect(resolveTurnRoute({ ...context, projectKey: "p", reasoningEffort: "low" }, [scoped], options).auditReason)
      .toBe("rejected");
  }
});

it("never accepts secret-shaped fields or repeats them in diagnostics", () => {
  fc.assert(fc.property(fc.string(), (suffix) => {
    const secret = "sk-ant-" + suffix;
    for (const set of [{ apiKeyId: secret }, { model: secret }, { apiKey: secret }]) {
      expect(() => parseTurnRoutingRule({ id: "redact", match: {}, set })).toThrow(/^Invalid routing (fields|value or vault reference)\.$/);
    }
  }));
});
