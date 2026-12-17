import { SAVED_PROMPT_NAME_MAX_LENGTH } from "@pwragent/shared/saved-prompts";
import { scriptRevision } from "@pwragent/owner-core/script-registry";
import { builtinScripts } from "../scripts/builtin-scripts";
import { DEFAULT_MERGE_CONFLICT_WORKFLOW as defaults, type MergeConflictWorkflowSettings } from "@pwragent/shared/contracts/settings";
import { effectiveSetup, type WorkflowSchema } from "@pwragent/shared/workflow-setup";
import { workflowCheck, type WorkflowData, type WorkflowGraph, type WorkflowNode } from "@pwragent/shared/workflow-graph";

export const conflictPolicy = builtinScripts.find(script => script.manifest.slug === "merge-conflict-policy")!;

const { thresholds } = defaults;
const setup = {
  lowRiskMaxFiles: { type: "integer", label: "Low-risk file limit", default: thresholds.lowRiskMaxFiles, min: 0 },
  lowRiskMaxConflictLines: { type: "integer", label: "Low-risk line limit", default: thresholds.lowRiskMaxConflictLines, min: 0 },
  highRiskPathPatterns: {
    type: "string", label: "High-risk paths", description: "Enter one glob per line. Matching files always use the high-risk resolver.",
    default: thresholds.highRiskPathPatterns.join("\n"),
  },
  maxFixIterations: { type: "integer", label: "Maximum repair attempts", default: thresholds.maxFixIterations, min: 0 },
  maxCostUsd: { type: "number", label: "Spending limit per run (USD)", default: thresholds.maxCostUsd, min: 0.000001 },
  requireDatabaseMigrationCheck: {
    type: "boolean", label: "Require database migration check", default: false,
    description: "Before every push, the owner runs checks/database-migration in the active profile against the rebased commit. Missing or stale results block publication, even when other checks are skipped.",
  },
  verificationPolicy: {
    type: "choice", label: "Verification", choices: ["auto", "always", "never"], default: defaults.verificationPolicy,
    description: "Auto follows the judge. A rejected resolution always requires repair and another inspection.",
  },
  classifier: { type: "choice", label: "Decision classifier", choices: ["default", "none"], default: defaults.modelPlan.classifier },
  judge: { type: "choice", label: "Judge model", choices: ["default", "lowRisk"], default: defaults.modelPlan.judge },
  classifyTemplate: { type: "string", format: "prompt", label: "Classification template", default: "merge-classify", min: 1, max: SAVED_PROMPT_NAME_MAX_LENGTH },
  resolveTemplate: { type: "string", format: "prompt", label: "Resolver template", default: "merge-resolve", min: 1, max: SAVED_PROMPT_NAME_MAX_LENGTH },
  judgeTemplate: { type: "string", format: "prompt", label: "Judge template", default: "merge-judge", min: 1, max: SAVED_PROMPT_NAME_MAX_LENGTH },
  verifyTemplate: { type: "string", format: "prompt", label: "Verification template", default: "merge-verify", min: 1, max: SAVED_PROMPT_NAME_MAX_LENGTH },
  lowRiskSelector: { type: "string", format: "selector", label: "Low-risk model selector", default: "merge-low", min: 1, max: 160 },
  highRiskSelector: { type: "string", format: "selector", label: "High-risk model selector", default: "merge-high", min: 1, max: 160 },
  judgeSelector: { type: "string", format: "selector", label: "Judge model selector", default: "merge-judge", min: 1, max: 160 },
  verifySelector: { type: "string", format: "selector", label: "Verification model selector", default: "merge-verify", min: 1, max: 160 },
} satisfies WorkflowSchema;

// A copy can add fields or change defaults. Check its effective controls against
// the owner's schema even if the author weakened or removed a field constraint.
export function conflictControls(graph: WorkflowGraph, values: WorkflowData) {
  const { effective } = effectiveSetup(graph.setup ?? {}, values);
  const controls = Object.fromEntries(Object.entries(effective).filter(([key]) => Object.hasOwn(setup, key)));
  const checked = effectiveSetup(setup, controls).effective as { [K in keyof typeof setup]: (typeof setup)[K]["default"] };
  const { lowRiskMaxFiles, lowRiskMaxConflictLines, maxCostUsd, maxFixIterations, verificationPolicy, classifier, judge } = checked;
  const highRiskPathPatterns = checked.highRiskPathPatterns.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  workflowCheck(highRiskPathPatterns.length <= 64 && highRiskPathPatterns.every(p => p.length <= 256 && !/\p{Cc}/u.test(p)),
    "high-risk path patterns");
  return {
    requireDatabaseMigrationCheck: checked.requireDatabaseMigrationCheck,
    modelPlan: { classifier, judge }, verificationPolicy,
    thresholds: { lowRiskMaxFiles, lowRiskMaxConflictLines, maxCostUsd, maxFixIterations, highRiskPathPatterns },
  } satisfies Pick<MergeConflictWorkflowSettings, "modelPlan" | "verificationPolicy" | "thresholds">
    & { requireDatabaseMigrationCheck: boolean };
}

// These tools are scoped to an admitted live incident. They deliberately have
// no public MCP entry point for acquiring a checkout or publishing its head.
const stage = (id: string, args: Record<string, string> = {}): WorkflowNode => ({
  id, type: "tool", name: "merge_conflict_" + id, args, timeoutMs: 1_800_000,
});

// Only the PR coordinator supplies the transient checkout and push authority.
export const conflictGraph: WorkflowGraph = {
  id: "pr-merge-conflict-resolution", slug: "pr-merge-conflict-resolution", version: 1,
  setup,
  inputs: { prKey: "string", headSha: "string", baseRefName: "string", baseSha: "string" },
  limits: { maxStepsPerRun: 5000, maxIterations: 1000 },
  nodes: [
    stage("preflight"),
    { id: "conflicted", type: "match", path: "nodes.preflight.conflicted", op: "eq", value: true, timeoutMs: 1000 },
    stage("classify", { template: "$setup.classifyTemplate" }),
    stage("resolve", { template: "$setup.resolveTemplate", low: "$setup.lowRiskSelector", high: "$setup.highRiskSelector" }),
    { id: "more", type: "match", path: "nodes.resolve.more", op: "eq", value: true, timeoutMs: 1000 },
    stage("inspect"),
    stage("judge", { template: "$setup.judgeTemplate", selector: "$setup.judgeSelector" }),
    { id: "policy", type: "script", slug: conflictPolicy.manifest.slug,
      pin: { scope: "builtin", revision: scriptRevision(conflictPolicy.manifest) }, timeoutMs: 10_000,
      args: { decision: "$nodes.judge" } },
    { id: "approved", type: "match", path: "nodes.policy.approved", op: "eq", value: true, timeoutMs: 1000 },
    stage("verify", { template: "$setup.verifyTemplate", selector: "$setup.verifySelector" }),
    stage("push"),
  ],
  edges: [
    { from: "preflight", port: "ok", to: "conflicted" },
    { from: "conflicted", port: "false", to: "inspect" },
    { from: "conflicted", port: "true", to: "classify" },
    { from: "classify", port: "ok", to: "resolve" },
    { from: "resolve", port: "ok", to: "more" },
    { from: "more", port: "true", to: "classify" },
    { from: "more", port: "false", to: "inspect" },
    { from: "inspect", port: "ok", to: "judge" },
    { from: "judge", port: "ok", to: "policy" },
    { from: "policy", port: "ok", to: "approved" },
    { from: "approved", port: "true", to: "push" },
    { from: "approved", port: "false", to: "verify" },
    { from: "verify", port: "ok", to: "inspect" },
    { from: "push", port: "ok", exit: "resolved" },
  ],
};
