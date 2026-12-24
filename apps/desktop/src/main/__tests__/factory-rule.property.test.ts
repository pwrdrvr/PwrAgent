import fc from "fast-check";
import { expect, it } from "vitest";
import { matchingTurnRules } from "@pwragent/owner-core/turn-routing-engine";
import { parseTurnRoutingRule } from "@pwragent/shared/turn-routing";

const projectKey = "directory:/work";
const backend = "codex" as const;
const match = { projectKey, role: "investigation" };
const group = [{ backend, model: "alternate", reasoningEffort: "high" }];
const rule = { id: "temporary", match, set: {}, group, factory: { startsAt: 100, expiresAt: 200 } };

it("keeps a timed Factory preference out of ordinary turns even on a matching project", () => {
  const saved = { ...parseTurnRoutingRule(rule), version: 1 };
  expect(saved.factory).toEqual(rule.factory);
  expect(matchingTurnRules({ backend, ...match }, [saved])).toEqual([]);
});

it("never accepts an empty or reversed interval", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 100 }), expiresAt => {
    expect(() => parseTurnRoutingRule({ ...rule, factory: { startsAt: 100, expiresAt } })).toThrow();
  }));
});
