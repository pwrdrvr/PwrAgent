import { expect, it } from "vitest";
import { factoryModelChoices, factoryModelPlan } from "../factory/factory-project-setup";
import { projectAutomationFields, readProjectAutomation, setupDigest } from "../settings/factory-project-automation";
import { resolveFactoryProjectAutomation, type FactoryProjectAutomation } from "@pwragent/shared/factory-workflow";

const models = { decision: "jev-latest", investigation: "coder", review: "coder", repair: "coder", fallback: "coder" };
const account = { accountId: "fixture", planType: "pro" };
const accountRef = setupDigest(["codex", undefined, "fixture", "pro"]);
const decision = { model: models.decision, accountRevision: "f".repeat(64) };
const catalog = [{
  kind: "codex" as const, available: true, account,
  launchpadOptions: { models: [{ id: "coder", reasoningEfforts: ["low", "high"], contextWindow: 200000 }] },
}];
const options = { accountRef, reasoningEffort: "high", contextWindow: 200000 };

it.each(["investigation", "review", "repair", "fallback"] as const)("binds the offered %s effort, context and account to costs and storage", (role) => {
  const plan = (choice = options) => factoryModelPlan(models, catalog, decision, { [role]: choice });
  expect(plan().holds).toEqual([]);
  expect(plan().digest).not.toBe(plan({ ...options, reasoningEffort: "low" }).digest);
  for (const change of [{ reasoningEffort: "huge" }, { contextWindow: 1000000 }, { accountRef: "0".repeat(64) }]) {
    expect(plan({ ...options, ...change }).holds.join(" ")).toContain(role);
  }
  const automation: FactoryProjectAutomation = {
    ...resolveFactoryProjectAutomation(), models, modelOptions: { [role]: options, decision: { accountRef: decision.accountRevision } },
  };
  expect(readProjectAutomation(projectAutomationFields({ workflowId: "pr-late", automation })).automation).toEqual(automation);
});

it("does not bind a different named decision account even when its display prefix matches", () => {
  const plan = factoryModelPlan(models, catalog, decision, { decision: { accountRef: "f".repeat(63) + "0" } });
  expect(plan.holds.join(" ")).toMatch(/decision/i);
});

it("offers independent review only to Codex and managed ACP reviewers", () => {
  for (const kind of ["claude", "codex", "acp:test"] as const) {
    for (const reviewRunner of [true, false]) {
      const backends = [{ ...catalog[0]!, kind, capabilities: { reviewRunner } }];
      const permitted = kind === "codex" || (kind === "acp:test" && reviewRunner);
      expect(factoryModelChoices(backends, []).coding[0]?.roles.includes("review")).toBe(permitted);
      expect(factoryModelPlan(models, backends, decision).holds.length === 0).toBe(permitted);
    }
  }
  expect(factoryModelChoices([{ ...catalog[0]!, kind: "claude", account: undefined }], []).holds.join()).toContain("Claude");
});
