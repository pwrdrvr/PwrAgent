import fc from "fast-check";
import { expect, it } from "vitest";
import { parseTurnRoutingRule, type TurnRouteAction } from "@pwragent/shared/turn-routing";
import { indexTurnRules, matchingTurnRules, resolveTurnRoute } from "../turn-routing-engine";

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

it("indexed matching agrees with a full scan across contexts, priorities and compound predicates", () => {
  const match = fc.record({
    role: fc.constantFrom("builder", "verifier"),
    backend: fc.constantFrom("codex" as const, "claude" as const),
    projectKey: fc.constantFrom("a", "b"),
    stepKind: fc.constantFrom("rebase", "review"),
  }, { requiredKeys: [] });
  fc.assert(fc.property(fc.array(fc.tuple(match, fc.boolean(), fc.integer({ min: 0, max: 3 })), {
    minLength: 1, maxLength: 24, size: "max",
  }), match, (entries, tags) => {
    const rules = entries.map(([match, enabled, priority], i) => ({
      ...rule({ reasoningEffort: "low" }), id: String(i), match, enabled, priority,
    }));
    const indexed = indexTurnRules(rules);
    for (const request of [context, { ...context, ...tags }]) {
      expect(indexed(request)).toEqual(matchingTurnRules(request, rules));
    }
  }));
});

it("does not re-enter rules against the remapped model", () => {
  const down = rule({ model: "gpt-6.3-astra", reasoningEffort: "low" });
  const up = { ...rule({ model: "source" }), id: "b", match: { model: "gpt-6.3-astra" } };
  expect(resolveTurnRoute(context, [up, down], options)).toMatchObject({
    matchedRuleIds: ["a"], effective: down.set, auditReason: "routed",
  });
});

it("a losing backend switch cannot erase a winning vault selection", () => {
  const apiKeyId = "ak_12345678";
  const rules = [
    rule({ apiKeyId }),
    { ...rule({ backend: "claude" }), id: "switch", priority: 1 },
    { ...rule({ backend: "codex" }), id: "pin", priority: 2 },
  ];
  const caps = { ...options, eligibleKeyIds: new Set([apiKeyId]) };
  expect(resolveTurnRoute(context, rules, caps).effective.apiKeyId).toBe(apiKeyId);
  expect(resolveTurnRoute(context, rules, options).auditReason).toBe("rejected");
});

it("validates explicit credentials at the final destination and drops inherited credentials on a switch", () => {
  const apiKeyId = "ak_12345678";
  const change = { ...rule({ backend: "claude" }), id: "switch", priority: 1 };
  const caps = { ...options, allowBackendChange: true };
  const explicit = [rule({ apiKeyId }), change];
  expect(resolveTurnRoute(context, explicit, caps).auditReason).toBe("rejected");
  expect(resolveTurnRoute(context, explicit, { ...caps, eligibleKeyIds: new Set([apiKeyId]) }).effective.apiKeyId).toBe(apiKeyId);
  const moved = resolveTurnRoute({ ...context, apiKeyId }, [change], caps);
  expect(moved.effective.backend).toBe("claude");
  expect(moved.effective.apiKeyId).toBeUndefined();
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
