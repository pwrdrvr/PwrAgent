import { scriptRevision } from "@pwragent/owner-core/script-registry";
import type { WorkflowRun, WorkflowStore } from "@pwragent/owner-core/workflow-graph-engine";
import type { WorkflowData, WorkflowGraph, WorkflowNode } from "@pwragent/shared/workflow-graph";
import { SAVED_PROMPT_NAME_MAX_LENGTH } from "@pwragent/shared/saved-prompts";
import type { WorkflowSchema } from "@pwragent/shared/workflow-setup";
import { prEventScripts } from "../scripts/pr-event-scripts";

function script(id: string, slug: string, args: WorkflowData): WorkflowNode {
  const { manifest } = prEventScripts.find(entry => entry.manifest.slug === slug)!;
  return {
    id, type: "script", slug, args, timeoutMs: manifest.timeoutMs,
    pin: { scope: "builtin", revision: scriptRevision(manifest), version: manifest.version, sourceHash: manifest.sourceHash },
    ...(manifest.capabilities.agentPrompt || manifest.capabilities.decisions ? { inference: "bounded" as const } : {}),
  };
}

function match(id: string, path: string): WorkflowNode {
  return { id, type: "match", path, op: "eq", value: true, timeoutMs: 1000 };
}

function setup(template: string, selector: string): WorkflowSchema {
  return {
    template: {
      type: "string", format: "prompt", label: "Prompt template", required: true,
      max: SAVED_PROMPT_NAME_MAX_LENGTH, default: template,
      description: "Name of the saved prompt to render for this step.",
    },
    selector: {
      type: "string", format: "selector", label: "Model selector", required: true, max: 160, default: selector,
      description: "Selector matched by routing rules for the data-only helper.",
    },
  };
}

const limits = { maxStepsPerRun: 5, maxIterations: 1, maxCostUsd: 0.1 };
const ci: WorkflowGraph = {
  id: "pr-ci-failure", slug: "pr-ci-failure", version: 1, limits, inputs: { number: "number", headSha: "string" },
  setup: setup("ci-compare", "ci-classifier"),
  nodes: [
    script("evidence", "pr-ci-evidence", { number: "$input.number", headSha: "$input.headSha" }),
    match("current", "nodes.evidence.active"),
    script("classify", "pr-ci-classify", { evidence: "$nodes.evidence", template: "$setup.template", selector: "$setup.selector" }),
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
  setup: setup("review-screen", "review-safety"),
  nodes: [
    script("screen", "pr-review-screen", {
      number: "$input.number", kind: "$input.kind", commentId: "$input.commentId", template: "$setup.template", selector: "$setup.selector",
    }),
    match("safe", "nodes.screen.safe"),
  ],
  edges: [
    { from: "screen", port: "ok", to: "safe" },
    { from: "safe", port: "false", exit: "withheld" },
    { from: "safe", port: "true", exit: "screened" },
  ],
};

const continuation = {
  number: "$input.number", continuation: "$input.continuation", savedContinuation: "$setup.continuation",
};

const merged: WorkflowGraph = {
  id: "pr-merged-continuation", slug: "pr-merged-continuation", version: 1, limits,
  inputs: { number: "number", continuation: "string" },
  setup: {
    ...setup("merged-continuation", "merged-plan"),
    continuation: {
      type: "string", label: "After merge", default: "",
      description: "Used when the incoming continuation is blank. A nonblank manual instruction takes precedence.",
    },
  },
  nodes: [
    script("check", "pr-merged-check", continuation),
    match("ready", "nodes.check.ready"),
    script("plan", "pr-merged-plan", {
      ...continuation, template: "$setup.template", selector: "$setup.selector",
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
  const frame = run.frames[0];
  if (!frame || !run.exit || !["triaged", "also_on_base", "screened", "proposed"].includes(run.exit)) return;
  function read(key?: string): WorkflowData {
    const value = key && store.read(key);
    return value && typeof value === "object" && !Array.isArray(value) ? value as WorkflowData : {};
  }
  // Copies can rename the workflow and replace its scripts. Accept only
  // known exit/output pairs and make no claims about arbitrary extra steps.
  const { number } = read(frame.input);
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return;
  const prefix = "PR #" + number;
  if (run.exit === "triaged" || run.exit === "also_on_base") {
    const { risk, same, cached } = read(frame.outputs.classify);
    if ((risk === "low" || risk === "high" || risk === "uncertain") && (same === "yes" || same === "no" || same === "unknown")) {
      const reused = frame.slug === ci.slug && cached === true;
      return prefix + " · CI repair risk " + risk + " · recent base failure match " + same
        + (reused ? " · reused CI verdict, no classifier call." : ".");
    }
  }
  if (run.exit === "screened") {
    const { safe, topic } = read(frame.outputs.screen);
    if (safe === true && typeof topic === "string"
      && ["tests", "correctness", "documentation", "style", "question", "other"].includes(topic)) {
      return prefix + " · Screened review feedback about " + topic + ".";
    }
  }
  if (run.exit === "proposed" && read(frame.outputs.check).ready === true && read(frame.outputs.plan).drafted === true
    && /^[a-f0-9-]{36}$/.test(run.id)) {
    const { backend, threadId } = run.actor;
    const owner = run.forge?.owner;
    if (owner && (owner.backend !== backend || owner.threadId !== threadId)) {
      const agent = "pwragent://thread/" + encodeURIComponent(threadId) + "?backend=" + encodeURIComponent(backend);
      return prefix + " merged. Open the executing Agent (" + agent
        + ") and request its continuation proposal with workflow_runs for run " + run.id + ".";
    }
    return prefix + " merged. A continuation proposal is available in workflow_runs (" + run.id + ").";
  }
}
