import { scriptRevision } from "@pwragent/owner-core/script-registry";
import { builtinScripts } from "../scripts/builtin-scripts";
import type { WorkflowGraph, WorkflowNode } from "@pwragent/shared/workflow-graph";

export const conflictPolicy = builtinScripts.find(script => script.manifest.slug === "merge-conflict-policy")!;

// These tools are scoped to an admitted live incident. They deliberately have
// no public MCP entry point for acquiring a checkout or publishing its head.
const stage = (id: string, args: Record<string, string> = {}): WorkflowNode => ({
  id, type: "tool", name: "merge_conflict_" + id, args, timeoutMs: 1_800_000,
});

// Only the PR coordinator supplies the transient checkout and push authority.
export const conflictGraph: WorkflowGraph = {
  id: "pr-merge-conflict-resolution", slug: "pr-merge-conflict-resolution", version: 1,
  inputs: { prKey: "string", headSha: "string", baseRefName: "string", baseSha: "string" },
  limits: { maxStepsPerRun: 5000, maxIterations: 1000 },
  nodes: [
    stage("preflight"),
    { id: "conflicted", type: "match", path: "nodes.preflight.conflicted", op: "eq", value: true, timeoutMs: 1000 },
    stage("classify", { template: "merge-classify" }),
    stage("resolve", { template: "merge-resolve", low: "merge-low", high: "merge-high" }),
    { id: "more", type: "match", path: "nodes.resolve.more", op: "eq", value: true, timeoutMs: 1000 },
    stage("inspect"),
    stage("judge", { template: "merge-judge", selector: "merge-judge" }),
    { id: "policy", type: "script", slug: conflictPolicy.manifest.slug, revision: scriptRevision(conflictPolicy.manifest), timeoutMs: 10_000,
      args: { decision: "$nodes.judge" } },
    { id: "approved", type: "match", path: "nodes.policy.approved", op: "eq", value: true, timeoutMs: 1000 },
    stage("verify", { template: "merge-verify", selector: "merge-verify" }),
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
