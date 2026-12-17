import { scriptRevision } from "@pwragent/owner-core/script-registry";
import type { WorkflowRun, WorkflowStore } from "@pwragent/owner-core/workflow-graph-engine";
import type { WorkflowData, WorkflowGraph, WorkflowNode } from "@pwragent/shared/workflow-graph";
import { prEventScripts } from "../scripts/pr-event-scripts";

function script(id: string, slug: string, args: WorkflowData): WorkflowNode {
  const { manifest } = prEventScripts.find(entry => entry.manifest.slug === slug)!;
  return {
    id, type: "script", slug, revision: scriptRevision(manifest), args, timeoutMs: manifest.timeoutMs,
    ...(manifest.capabilities.agentPrompt ? { inference: "bounded" as const } : {}),
  };
}

function match(id: string, path: string): WorkflowNode {
  return { id, type: "match", path, op: "eq", value: true, timeoutMs: 1000 };
}

const limits = { maxStepsPerRun: 5, maxIterations: 1, maxCostUsd: 0.1 };
const ci: WorkflowGraph = {
  id: "pr-ci-failure", slug: "pr-ci-failure", version: 1, limits, inputs: { number: "number", headSha: "string" },
  nodes: [
    script("evidence", "pr-ci-evidence", { number: "$input.number", headSha: "$input.headSha" }),
    match("current", "nodes.evidence.active"),
    script("classify", "pr-ci-classify", { evidence: "$nodes.evidence", template: "ci-compare", selector: "ci-classifier" }),
    { id: "baseline", type: "match", path: "nodes.classify.same", op: "eq", value: "yes", timeoutMs: 1000 },
  ],
  edges: [
    { from: "evidence", port: "ok", to: "current" },
    { from: "current", port: "false", exit: "stale" },
    { from: "current", port: "true", to: "classify" },
    { from: "classify", port: "ok", to: "baseline" },
    { from: "baseline", port: "true", exit: "also_on_base" },
    { from: "baseline", port: "false", exit: "triaged" },
  ],
};

const review: WorkflowGraph = {
  id: "pr-review-screen", slug: "pr-review-screen", version: 1, limits,
  inputs: { number: "number", kind: "string", commentId: "number" },
  nodes: [
    script("screen", "pr-review-screen", {
      number: "$input.number", kind: "$input.kind", commentId: "$input.commentId", template: "review-screen", selector: "review-safety",
    }),
    match("safe", "nodes.screen.safe"),
  ],
  edges: [
    { from: "screen", port: "ok", to: "safe" },
    { from: "safe", port: "false", exit: "withheld" },
    { from: "safe", port: "true", exit: "screened" },
  ],
};

const merged: WorkflowGraph = {
  id: "pr-merged-continuation", slug: "pr-merged-continuation", version: 1, limits,
  inputs: { number: "number", continuation: "string" },
  nodes: [
    script("check", "pr-merged-check", { number: "$input.number", continuation: "$input.continuation" }),
    match("ready", "nodes.check.ready"),
    script("plan", "pr-merged-plan", {
      number: "$input.number", continuation: "$input.continuation", template: "merged-continuation", selector: "merged-plan",
    }),
    match("drafted", "nodes.plan.drafted"),
  ],
  edges: [
    { from: "check", port: "ok", to: "ready" },
    { from: "ready", port: "false", exit: "no_action" },
    { from: "ready", port: "true", to: "plan" },
    { from: "plan", port: "ok", to: "drafted" },
    { from: "drafted", port: "true", exit: "proposed" },
    { from: "drafted", port: "false", exit: "no_action" },
  ],
};

export const prEventWorkflows = [ci, review, merged];

// Receipts are data from a closed vocabulary. No free-form comment, log,
// model output, ref, or user-defined graph exit is promoted into a turn.
export function eventReceipt(run: WorkflowRun, store: WorkflowStore): string | undefined {
  const frame = run.frames[0]!;
  if (!prEventWorkflows.some(graph => graph.slug === frame.slug && graph.version === frame.version)) return;
  const { number } = store.read(frame.input) as WorkflowData;
  if (!Number.isSafeInteger(number) || Number(number) <= 0) return;
  const prefix = "PR #" + number;
  if (frame.slug === ci.slug && frame.outputs.classify) {
    const { risk, same } = store.read(frame.outputs.classify) as WorkflowData;
    if ((risk === "low" || risk === "high" || risk === "uncertain") && (same === "yes" || same === "no" || same === "unknown")) {
      return prefix + " · CI repair risk " + risk + " · recent base failure match " + same + ". No changes made.";
    }
  }
  if (frame.slug === review.slug && run.exit === "screened") {
    const { topic } = store.read(frame.outputs.screen!) as WorkflowData;
    if (typeof topic === "string" && ["tests", "correctness", "documentation", "style", "question", "other"].includes(topic)) {
      return prefix + " · Screened review feedback about " + topic + ". No changes made.";
    }
  }
  if (frame.slug === merged.slug && run.exit === "proposed") {
    return prefix + " merged. A continuation proposal is available in workflow_runs (" + run.id + "). No actions taken.";
  }
}
