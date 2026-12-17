import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import {
  DEFAULT_MERGE_CONFLICT_WORKFLOW,
  type MergeConflictWorkflowModel,
  type MergeConflictWorkflowSettings,
} from "@pwragent/shared/contracts/settings";
import { workflowKey } from "@pwragent/shared/workflow-graph";
import type { TomlEdit, TomlTables } from "./toml-editor";

const section = "git.merge_conflict_workflow";
const tiers = [
  ["lowRisk", "low_risk"],
  ["highRisk", "high_risk"],
  ["testRunner", "test_runner"],
] as const;

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[^\s\p{Cc}]{1,256}$/u.test(id);
}

function validTier(value: MergeConflictWorkflowModel): boolean {
  return value != null && typeof value.backend === "string" && isAppServerBackendKind(value.backend)
    && validId(value.model)
    && (value.reasoningEffort === undefined || validId(value.reasoningEffort));
}

function checkWorkflow(value: MergeConflictWorkflowSettings): void {
  const { modelPlan, thresholds, enabled, verificationPolicy } = value;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  workflowKey(value.workflowSlug);
  if (typeof enabled !== "boolean"
    || !["auto", "always", "never"].includes(verificationPolicy)
    || !["default", "none"].includes(modelPlan.classifier)
    || !["default", "lowRisk"].includes(modelPlan.judge)
    || tiers.some(([key]) => modelPlan[key] !== undefined && !validTier(modelPlan[key]))
    || !count(thresholds.lowRiskMaxFiles)
    || !count(thresholds.lowRiskMaxConflictLines)
    || !count(thresholds.maxFixIterations)
    || !Number.isFinite(thresholds.maxCostUsd) || thresholds.maxCostUsd <= 0
    || !Array.isArray(thresholds.highRiskPathPatterns)
    || thresholds.highRiskPathPatterns.length > 64
    || !thresholds.highRiskPathPatterns.every((pattern) =>
      typeof pattern === "string" && pattern.trim() && pattern.length <= 256 && !/\p{Cc}/u.test(pattern))
  ) {
    throw new Error("Invalid merge conflict workflow settings. Check the model plan, policy and thresholds.");
  }
}

export function readMergeConflictWorkflow(tables: TomlTables): MergeConflictWorkflowSettings | undefined {
  const root = tables[section];
  if (!root) return undefined;
  const plan = tables[section + ".model_plan"] ?? {};
  const limits = tables[section + ".thresholds"] ?? {};
  const defaults = DEFAULT_MERGE_CONFLICT_WORKFLOW;
  const result = {
    enabled: root.enabled ?? defaults.enabled,
    workflowSlug: root.workflow_slug ?? defaults.workflowSlug,
    verificationPolicy: root.verification_policy ?? defaults.verificationPolicy,
    modelPlan: {
      classifier: plan.classifier ?? defaults.modelPlan.classifier,
      judge: plan.judge ?? defaults.modelPlan.judge,
    },
    thresholds: {
      lowRiskMaxFiles: limits.low_risk_max_files ?? defaults.thresholds.lowRiskMaxFiles,
      lowRiskMaxConflictLines: limits.low_risk_max_conflict_lines ?? defaults.thresholds.lowRiskMaxConflictLines,
      maxFixIterations: limits.max_fix_iterations ?? defaults.thresholds.maxFixIterations,
      maxCostUsd: limits.max_cost_usd ?? defaults.thresholds.maxCostUsd,
      highRiskPathPatterns: limits.high_risk_path_patterns ?? defaults.thresholds.highRiskPathPatterns,
    },
  } as MergeConflictWorkflowSettings;
  for (const [key, name] of tiers) {
    const tier = tables[section + ".model_plan." + name];
    if (tier && Object.keys(tier).length > 0) {
      result.modelPlan[key] = {
        backend: tier.backend,
        model: tier.model,
        reasoningEffort: tier.reasoning_effort,
      } as MergeConflictWorkflowModel;
    }
  }
  try {
    checkWorkflow(result);
    return result;
  } catch {
    // A malformed plan or cap must never enable automatic pushes.
    return undefined;
  }
}

export function mergeConflictWorkflowEdits(value: MergeConflictWorkflowSettings): TomlEdit[] {
  checkWorkflow(value);
  const { modelPlan, thresholds } = value;
  const edits: TomlEdit[] = [];
  const put = (key: string, item: string | number | boolean | string[] | undefined) => {
    const path = [...section.split("."), ...key.split(".")];
    edits.push(item === undefined ? { op: "delete", path } : { op: "set", path, value: item });
  };
  put("enabled", value.enabled);
  put("workflow_slug", value.workflowSlug);
  put("verification_policy", value.verificationPolicy);
  put("model_plan.classifier", modelPlan.classifier);
  put("model_plan.judge", modelPlan.judge);
  for (const [key, name] of tiers) {
    const prefix = "model_plan." + name + ".";
    put(prefix + "backend", modelPlan[key]?.backend);
    put(prefix + "model", modelPlan[key]?.model);
    put(prefix + "reasoning_effort", modelPlan[key]?.reasoningEffort);
  }
  put("thresholds.low_risk_max_files", thresholds.lowRiskMaxFiles);
  put("thresholds.low_risk_max_conflict_lines", thresholds.lowRiskMaxConflictLines);
  put("thresholds.max_fix_iterations", thresholds.maxFixIterations);
  put("thresholds.max_cost_usd", thresholds.maxCostUsd);
  put("thresholds.high_risk_path_patterns", thresholds.highRiskPathPatterns);
  return edits;
}
