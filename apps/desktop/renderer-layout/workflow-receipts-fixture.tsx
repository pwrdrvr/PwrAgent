import { createRoot } from "react-dom/client";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowDesktopRequest, WorkflowPreview } from "@pwragent/shared/workflow-setup";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { WorkflowBrowser } from "../src/renderer/src/features/workflows/WorkflowBrowser";
import { checkInteractiveHitTests, checkNoHorizontalOverflow } from "./ui-invariants";
import "../src/renderer/src/styles/app.css";

// A linked PR run with a long digest, a fallback route and a detached child.
// Only the data bridge is synthetic. Render the same inspector and task controls.
const slug = "orchard-review";
const graph: WorkflowGraph = {
  slug, id: slug, version: 1, inputs: {}, limits: { maxStepsPerRun: 3, maxIterations: 1 },
  nodes: [{ type: "agent_turn", id: "review", template: "review.pull_request",
    selection: { worker: { kind: "role", role: "reviewer" } }, waitForCompletion: false, timeoutMs: 60000, costUsd: 1 }],
  edges: [{ from: "review", port: "ok", exit: "done" }],
};
const run = { slug, version: 1, id: "d138f8ea-f7c2-42f6-9abc-139c0c936ddb",
  status: "succeeded", node: "review", count: 1, micros: 1000000 };
const taskId = "e3c00111-cf99-4d12-af32-b2aa4949bcd4";
const started = Date.UTC(2026, 1, 1);
async function request({ operation }: WorkflowDesktopRequest) {
  switch (operation) {
    case "workflow_list": return [{ slug, version: 1, id: slug }];
    case "workflow_get": return graph;
    case "workflow_versions": return [1];
    case "workflow_run_preview": return { incomplete: false, rows: [{ node: "review", worker: "reviewer",
      prompt: { key: "review.pull_request", scope: "repository", version: "b".repeat(64) },
      route: { backend: "codex", model: "backup", candidates: ["primary", "backup"], skipped: [0], chosen: 1 },
    }] };
    case "workflow_pr_runs": return [{ ...run, actor: { backend: "codex", threadId: "review-agent" } }];
    case "workflow_event_endpoint": return { enabled: true, url: "http://127.0.0.1:1234/events/" + "a".repeat(48) };
    case "workflow_setup": return { scope: "agent", version: 1, revision: 1, schema: {}, effective: {},
      values: {}, missing: [], valid: true, availability: { events: true, tasks: true, scriptPins: true, schedule: true, turn_completed: true },
      history: [] } satisfies WorkflowPreview;
    case "workflow_runs": return {
      runs: [run], spend: { baseline: "regular", saved: 920000, measured: 80000, estimated: 0, promptCacheSavedMicros: 36 },
      steps: [{ slug, version: 1, seq: 1, iteration: 1, node: run.node, status: run.status, port: "ok",
        started, micros: run.micros, prompts: [{ itemIndex: 0, digest: "a".repeat(64),
          selections: [{ key: "review.pull_request", scope: "repository", version: "b".repeat(64) }] }],
        routes: [{ original: { backend: "codex" }, effective: { backend: "codex", model: "backup" },
          trace: { itemIndex: 0, requested: {}, source: "caller", chosenIndex: 1, phase: "dispatch",
            worker: { kind: "role", role: "reviewer" }, defaults: {}, skipped: [], hops: [1] },
          matchedRuleIds: [], matchedRules: [], changed: true, auditReason: "fallback", diagnostics: [] }],
        accounting: [{ taskId, taskStatus: "running", itemIndex: 0, measuredMicros: 80000,
          estimatedMicros: 0, promptCacheSavedMicros: 36 }] }],
    };
    case "workflow_task_get": return { taskId, status: "running", runId: run.id, stepId: run.node,
      iteration: 1, itemIndex: 0, version: 1, deadline: started + 60000 };
    default: throw new Error("Unexpected operation " + operation);
  }
}

const root = document.getElementById("root")!;
createRoot(root).render(<WorkflowBrowser desktopApi={{} as DesktopApi} request={request}
  threads={[]} directories={[]} prKey="github.com/example/orchard#22" />);
Object.assign(window, { measureWorkflow() {
  const surface = "Workflow receipts";
  const view = root.querySelector(".wf")!;
  return { bounds: checkNoHorizontalOverflow(view, { surface }), hits: checkInteractiveHitTests(view, { surface }) };
} });
