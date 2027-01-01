import { expect, it } from "vitest";
import { setupPreferences } from "../agent-tools/factory-project-setup-validation";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { factoryModelChoices, factoryModelPlan, factorySetupModelCatalog, projectSetupSnapshot } from "../factory/factory-project-setup";
import { projectAutomationFields, readProjectAutomation, setupDigest } from "../settings/factory-project-automation";
import { setupOwner } from "./helpers/factory-setup";
import { resolveFactoryProjectAutomation, type FactoryProjectAutomation } from "@pwragent/shared/factory-workflow";

const models = { decision: "jev-latest", investigation: "coder", review: "coder", repair: "coder", fallback: "coder" };
const account = { accountId: "fixture", planType: "pro" };
const accountRef = setupDigest(["codex", undefined, "fixture", "pro"]);
const decision = { model: models.decision, accountRevision: "f".repeat(64) };
const catalog = [{
  kind: "codex" as const, available: true, account,
  launchpadOptions: { models: [{ id: "coder", supportsReasoning: true, reasoningEfforts: ["low", "high"], contextWindow: 200000 }] },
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
      const permitted = (kind === "codex" || kind === "acp:test") && reviewRunner;
      expect(factoryModelChoices(backends, []).coding[0]?.roles.includes("review")).toBe(permitted);
      expect(factoryModelPlan(models, backends, decision).holds.length === 0).toBe(permitted);
    }
  }
  const claude = { ...catalog[0]!, kind: "claude" as const };
  expect(factoryModelChoices([{ ...claude, account: undefined }], []).holds.join()).toContain("implementing thread");
  expect(factoryModelChoices([claude], []).coding[0]?.sessionRequirement).toContain("no background work");
  expect(factoryModelChoices(catalog, []).coding[0]).not.toHaveProperty("sessionRequirement");
  expect(factoryModelPlan(models, [claude], decision).summaries.join()).toContain("implementing thread");
});

it("names the closed Claude session instead of the operator's costs, and restores the same approval with the session", async () => {
  const key = "directory:/fixture";
  const claude = { kind: "claude" as const, available: true, launchpadOptions: { models: [{ id: "opus" }] } };
  const live = { ...claude, account };
  const chosen = { decision: models.decision, investigation: "opus", repair: "opus", review: "coder" };
  const attestedPlanDigest = factoryModelPlan(chosen, [...catalog, live], decision).digest;
  const policy = parseFactoryPolicy(undefined, { ref: "refs/heads/main", commitOid: "a".repeat(40), found: false });
  const read = async (backend: typeof claude, attested: string | undefined) => {
    const saved = { workflowId: "pr-late", attestedPlanDigest: attested, automation: {
      ...resolveFactoryProjectAutomation(), models: chosen, mode: "live" as const, spendUsd: 4, turnMaxUsd: 2,
    } };
    const environment = await setupOwner(() => ({ workflows: [], snippets: [], assignments: { [key]: saved } })).environment(key);
    return projectSetupSnapshot(key, { ...environment, ...factorySetupModelCatalog([...catalog, backend], [decision]) }, policy);
  };
  const closed = await read(claude, attestedPlanDigest);
  expect(factoryModelChoices([...catalog, claude], []).awaitingSession).toEqual(["opus"]);
  expect(closed.plan.holds).toEqual([expect.stringMatching(/No live Claude session .*opus.*ordinary completed turn/)]);
  expect(closed.plan.digest).not.toBe(attestedPlanDigest);
  // Still withheld: a clearer reason grants nothing.
  expect(closed.automation).not.toHaveProperty("turnMaxUsd");
  expect((await read(claude, undefined)).plan.holds).toContainEqual(expect.stringMatching(/confirm the current model costs/));
  const restored = await read(live, attestedPlanDigest);
  expect(restored.plan).toMatchObject({ digest: attestedPlanDigest, holds: [] });
  expect(restored.automation.turnMaxUsd).toBe(2);
});

it.each([64, 128, 256])("scans the catalog linearly over a complete role plan with %i choices", (count) => {
  let visits = 0;
  const rows = Array.from({ length: count }, (_, i) => ({
    get id() { visits++; return i === count - 1 ? "coder" : "model-" + i; },
    supportsReasoning: true, reasoningEfforts: ["high"], contextWindow: 200000,
  }));
  const plan = factoryModelPlan(models, [{ ...catalog[0]!, launchpadOptions: { models: rows } }], decision, {
    review: options, repair: options, investigation: options, fallback: options,
  });
  expect(plan.holds).toEqual([]);
  expect(visits).toBeLessThanOrEqual(6 * count);
});

it.each(["gpt-5-mini", "nano", "claude-haiku-4", "gemini-flash", "jev-latest", "luna"])(
  "does not advertise or attest launch-excluded model %s", (id) => {
    const backends = [{ ...catalog[0]!, launchpadOptions: { models: [{ id }, { id: "coder" }] } }];
    expect(factoryModelChoices(backends, []).coding.map((choice) => choice.model)).toEqual(["coder"]);
    expect(factoryModelPlan({ ...models, investigation: id }, backends, decision).holds.join()).toContain("investigation");
  },
);

it("keeps startup parsing of saved alternatives in step with the first-use tool validator", () => {
  const choice = { backend: " codex ", model: " coder ", accountRef };
  const full = { ...choice, reasoningEffort: " high ", contextWindow: 200000 };
  const row = projectAutomationFields({ workflowId: "pr-late", automation: { ...resolveFactoryProjectAutomation(), models } });
  for (const alternatives of [
    [choice], [choice, full], [choice, full, choice], [choice, full, choice, full], [], null, [null],
    ...[{ extra: true }, { backend: " " }, { model: "x".repeat(129) }, { accountRef: "bad" },
      { reasoningEffort: "x".repeat(65) }, { contextWindow: 0 }, { contextWindow: 1.5 },
      { contextWindow: Number.MAX_SAFE_INTEGER + 1 }].map(patch => [choice, { ...full, ...patch }]),
  ]) {
    const result = setupPreferences.safeParse({ modelOptions: { investigation: { alternatives } } });
    const saved = readProjectAutomation({ ...row, investigation_alternatives: JSON.stringify(alternatives) });
    if (result.success) expect(saved.automation?.modelOptions).toEqual(result.data.modelOptions);
    else expect(saved.automation).toMatchObject({ mode: "observe", paused: true, models: {} });
  }
});

it("binds the ordered role list to the plan across storage and rejects a partial account", () => {
  const backend = "codex";
  const backends = [{ ...catalog[0]!, launchpadOptions: { models: ["coder", "one", "two"].map(id => ({
    ...catalog[0]!.launchpadOptions.models[0]!, id,
  })) } }];
  const alternatives = ["one", "two"].map(model => ({ model, backend, ...options }));
  const selection = { investigation: { ...options, alternatives } };
  const plan = factoryModelPlan(models, backends, decision, selection);
  expect(plan.holds).toEqual([]);
  const row = projectAutomationFields({ workflowId: "pr-late", automation: {
    ...resolveFactoryProjectAutomation(), models, modelOptions: selection,
  } });
  const saved = readProjectAutomation(row).automation!;
  expect(saved.modelOptions).toEqual(selection);
  expect(factoryModelPlan(models, backends, decision, saved.modelOptions).digest).toBe(plan.digest);
  alternatives.reverse();
  expect(factoryModelPlan(models, backends, decision, selection).digest).not.toBe(plan.digest);
  row.investigation_alternatives = JSON.stringify([{ ...alternatives[0], accountRef: "abc" }]);
  expect(readProjectAutomation(row).automation).toMatchObject({ paused: true, mode: "observe", models: {} });
});
