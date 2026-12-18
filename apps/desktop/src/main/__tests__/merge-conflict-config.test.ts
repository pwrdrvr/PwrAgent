import { describe, expect, it } from "vitest";
import {
  DEFAULT_MERGE_CONFLICT_WORKFLOW as defaults,
  type MergeConflictWorkflowSettings,
} from "@pwragent/shared/contracts/settings";
import { desktopSettingsPatchToEdits, parseDesktopSettingsToml } from "../settings/desktop-config";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";

const read = (text: string) => parseDesktopSettingsToml(text, "config.toml").git?.mergeConflictWorkflow;
const save = (source: string, mergeConflictWorkflow: MergeConflictWorkflowSettings) =>
  applyTomlEdits(source, desktopSettingsPatchToEdits(
    { git: { mergeConflictWorkflow } },
    parseTomlTables(source, "config.toml"),
  ));

describe("merge conflict workflow TOML", () => {
  it("requires explicit opt-in and supplies defaults for omitted settings", () => {
    expect(read("") ?? defaults).toMatchObject({ enabled: false });
    expect(read("[git.merge_conflict_workflow]\nenabled = true")).toEqual({
      ...defaults,
      enabled: true,
      thresholds: { ...defaults.thresholds, lowRiskMaxFiles: 3, lowRiskMaxConflictLines: 80, maxFixIterations: 2, maxCostUsd: 1.5 },
    });
  });

  it.each(["auto", "always", "never"] as const)("preserves the complete %s plan and can reset tiers", (verificationPolicy) => {
    const source = "[git]\n# hand edited\nwatch_merge_builds = false\n";
    const plan: MergeConflictWorkflowSettings = {
      enabled: true,
      verificationPolicy,
      workflowSlug: "custom",
      modelPlan: {
        classifier: "none",
        judge: "lowRisk",
        lowRisk: { backend: "codex", model: "@custom/model", reasoningEffort: "low" },
        highRisk: { backend: "claude", model: "resolver[200k]", reasoningEffort: "high" },
        testRunner: { backend: "acp:runner", model: "runner" },
      },
      thresholds: {
        maxCostUsd: 0.75, maxFixIterations: 0, lowRiskMaxFiles: 1,
        lowRiskMaxConflictLines: 9, highRiskPathPatterns: ["**/critical/**"],
      },
    };
    const text = save(source, plan);
    expect(text).toContain(source);
    expect(read(text)).toEqual(plan);
    expect(save(text, plan)).toBe(text);
    expect(read(save(text, defaults))).toEqual(defaults);
  });

  it.each([
    'verification_policy = "sometimes"',
    '[git.merge_conflict_workflow.thresholds]\nmax_cost_usd = -1',
    '[git.merge_conflict_workflow.thresholds]\nmax_cost_usd = nan',
    '[git.merge_conflict_workflow.thresholds]\nmax_fix_iterations = 1.5',
    '[git.merge_conflict_workflow.model_plan.low_risk]\nmodel = "missing-backend"',
  ])("disables malformed plans without losing unrelated keys (%s)", (entry) => {
    const text = "[git]\nwatch_merge_builds = false\n[git.merge_conflict_workflow]\nenabled = true\n" + entry;
    expect(read(text)?.enabled ?? false).toBe(false);
    expect(parseDesktopSettingsToml(text, "config.toml").git?.watchMergeBuilds).toBe(false);
  });

  it("rejects invalid writes and only emits the model identity fields", () => {
    expect(() => save("", { ...defaults, thresholds: { ...defaults.thresholds, maxCostUsd: NaN } })).toThrow();
    const tier = { backend: "claude" as const, model: "resolver", token: "unexpected" };
    expect(save("", { ...defaults, modelPlan: { ...defaults.modelPlan, lowRisk: tier } })).not.toContain("unexpected");
  });
});
