import { useState } from "react";
import type { WorkflowNode } from "@pwragent/shared/workflow-graph";
import type { WorkflowReceipt } from "@pwragent/shared/workflow-setup";

type Step = NonNullable<WorkflowReceipt["steps"]>[number];
type Charge = NonNullable<Step["accounting"]>[number];
type TaskDetail = {
  taskId: string; status: string; runId: string; stepId: string; iteration: number; itemIndex: number; version: number;
  deadline: number; turn?: { threadId: string; turnId: string }; todoId?: string;
};
export type TaskRequest = (operation: "workflow_task_get" | "workflow_task_cancel", taskId: string) => Promise<unknown>;

export function WorkflowTask({ charge, request }: { charge: Charge; request?: TaskRequest }) {
  const [task, setTask] = useState<TaskDetail>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!charge.taskId) return null;
  const status = task?.status ?? charge.taskStatus ?? "unknown";
  const active = status === "running" || status === "dispatching";
  const refresh = async (cancel: boolean) => {
    if (!request) return;
    setBusy(true);
    try {
      const detail = await request(cancel ? "workflow_task_cancel" : "workflow_task_get", charge.taskId!) as TaskDetail;
      if (detail.taskId !== charge.taskId) throw new Error("Task mismatch");
      setTask(detail);
      setError("");
    } catch {
      setError(cancel ? "Couldn’t cancel this task." : "Couldn’t read this task.");
    } finally {
      setBusy(false);
    }
  };
  return <div>
    <strong>Task {charge.taskId} · {status === "unknown" ? "Unconfirmed outcome" : status.replaceAll("_", " ")}</strong>
    {status === "unknown" && <small>This task won’t retry automatically.</small>}
    {charge.replayed && <small>Replayed · same task</small>}
    {task && <>
      <small>Run {task.runId} · {task.stepId} v{task.version} · iteration {task.iteration} · item {task.itemIndex + 1}</small>
      <small>Deadline {new Date(task.deadline).toLocaleString()}</small>
      {task.turn && <small>Thread {task.turn.threadId} · turn {task.turn.turnId}</small>}
      {task.todoId && <small>Sent to to-do {task.todoId}</small>}
    </>}
    {request && <div className="wf-tools">
      <button type="button" disabled={busy} onClick={() => void refresh(false)}>{task ? "Refresh status" : "Open task"}</button>
      {active && <button type="button" disabled={busy} onClick={() => void refresh(true)}>Cancel task</button>}
    </div>}
    {error && <p role="status">{error} Showing its last known status.</p>}
  </div>;
}

export function WorkflowStepDetails({ step }: { step: Step }) {
  return <>
    <small>Input · {step.inputShape ?? "unavailable"}</small>
    {step.inputPreview !== undefined && <pre>{step.inputPreview}</pre>}
    <small>Output · {step.outputShape ?? "unavailable"}</small>
    {step.outputPreview !== undefined && <pre>{step.outputPreview}</pre>}
    {step.answerStatus && <strong>Structured answer · {step.answerStatus}</strong>}
    {step.replayedFrom && <small>Reused from {step.replayedFrom} · spend belongs to the original attempt</small>}
    {step.prompts?.map((prompt, index) => <div key={index}>
      <strong>Prompt{prompt.itemIndex !== undefined && " · item " + (prompt.itemIndex + 1)}{prompt.skipped && " · skipped"}</strong>
      {prompt.selections.map((selection, i) => <small key={i}>{selection.key} · {selection.scope} · {selection.version}</small>)}
      <small>Digest <code>{prompt.digest}</code></small>
    </div>)}
    {step.routes?.map((route, index) => <details key={index}>
      <summary>Model route{route.itemIndex !== undefined && " · item " + (route.itemIndex + 1)}</summary>
      <pre>{JSON.stringify({ effective: route.effective, rules: route.matchedRules, trace: route.trace }, null, 2)}</pre>
    </details>)}
  </>;
}

export function stepMode(node?: WorkflowNode) {
  const action = node?.type === "foreach" ? node.action : node;
  if (!action) return "";
  if (action.type === "agent_turn") return "Delegated task";
  if (action.type === "script" && action.inference === "bounded") return "Direct inference";
  return action.type.replaceAll("_", " ");
}
