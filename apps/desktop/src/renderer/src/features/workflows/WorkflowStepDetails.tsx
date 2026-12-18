import { useContext, useState } from "react";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { WorkflowNode } from "@pwragent/shared/workflow-graph";
import type { WorkflowReceipt, WorkflowTaskDetail } from "@pwragent/shared/workflow-setup";
import { Identity, PromptLink, ReceiptAction, ReceiptNavigation, RunIdentity, ScriptLink } from "./WorkflowReceiptLinks";
import type { ReceiptStep } from "./receipt-links";
import { RouteDecisionView } from "../saved-prompts/ModelSelectorsSettings";

type Step = NonNullable<WorkflowReceipt["steps"]>[number];
type Charge = NonNullable<Step["accounting"]>[number];
export type TaskRequest = (operation: "workflow_task_get" | "workflow_task_cancel", taskId: string) => Promise<unknown>;

function matchesTask(task: WorkflowTaskDetail, id: string, recorded?: Charge["turn"]) {
  return task.taskId === id && (!recorded || (task.turn?.threadId === recorded.threadId
    && task.turn.turnId === recorded.turnId && (!recorded.backend || task.turn.backend === recorded.backend)));
}

export function TurnLink({ turn, taskId, request }: {
  turn: NonNullable<Charge["turn"]>; taskId?: string; request?: TaskRequest;
}) {
  const nav = useContext(ReceiptNavigation);
  const { backend, threadId, turnId } = turn;
  return <>
    <Identity label="Child thread" value={backend ? backend + ":" + threadId : threadId} />
    <Identity label="Child turn" value={turnId}>
      {backend && isAppServerBackendKind(backend) && threadId && turnId && nav?.openTurn && taskId && request
        ? <ReceiptAction label="Open turn" resolve={async () => {
          // Headless workers without a workflow task may have been released.
          const refreshed = await request("workflow_task_get", taskId) as WorkflowTaskDetail;
          if (!matchesTask(refreshed, taskId, turn)) throw new Error("Turn unavailable");
          return () => nav.openTurn!({ backend, threadId, turnId });
        }} /> : <small>{!backend ? "Backend was not recorded." : "Turn navigation unavailable."}</small>}
    </Identity>
  </>;
}

export function WorkflowTask({ charge, request }: { charge: Charge; request?: TaskRequest }) {
  const [task, setTask] = useState<WorkflowTaskDetail>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!charge.taskId) return null;
  const status = task?.status ?? charge.taskStatus ?? "unknown";
  const active = status === "running" || status === "dispatching";
  const refresh = async (cancel: boolean) => {
    if (!request) return;
    setBusy(true);
    try {
      const detail = await request(cancel ? "workflow_task_cancel" : "workflow_task_get", charge.taskId!) as WorkflowTaskDetail;
      if (!matchesTask(detail, charge.taskId!, charge.turn ?? task?.turn)) throw new Error("Task mismatch");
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
    <Identity label="Task ID" value={charge.taskId} />
    {status === "unknown" && <small>This task won’t retry automatically.</small>}
    {charge.replayed && <small>Replayed · same task</small>}
    {task && <>
      <small>Run {task.runId} · {task.stepId} v{task.version} · iteration {task.iteration} · item {task.itemIndex + 1}</small>
      <small>Deadline {new Date(task.deadline).toLocaleString()}</small>
      <RunIdentity label="Task run" id={task.runId} />
      {task.todoId && <small>Sent to to-do {task.todoId}</small>}
    </>}
    {(task?.turn ?? charge.turn) && <TurnLink turn={(task?.turn ?? charge.turn)!} taskId={charge.taskId} request={request} />}
    {request && <div className="wf-tools">
      <button type="button" disabled={busy} onClick={() => void refresh(false)}>{task ? "Refresh status" : "Open task"}</button>
      {active && <button type="button" disabled={busy} onClick={() => void refresh(true)}>Cancel task</button>}
    </div>}
    {error && <p role="status">{error} Showing its last known status.</p>}
  </div>;
}

export function WorkflowStepDetails({ step }: { step: ReceiptStep }) {
  const nav = useContext(ReceiptNavigation);
  return <>
    {step.retryAt !== undefined && <small>Retry scheduled for {new Date(step.retryAt).toLocaleString()}</small>}
    {nav && <div className="wf-tools">
      {step.parentSeq && <button type="button" onClick={() => nav.openStep(step.parentSeq!)}>Parent step #{step.parentSeq}</button>}
      {step.childSeq && <button type="button" onClick={() => nav.openStep(step.childSeq!)}>Child workflow · step #{step.childSeq}</button>}
      {step.retryOfSeq && <button type="button" onClick={() => nav.openStep(step.retryOfSeq!)}>Previous attempt · step #{step.retryOfSeq}</button>}
    </div>}
    {step.script && <ScriptLink script={step.script} />}
    {step.verificationRevision && <Identity label="Verification revision" value={step.verificationRevision} />}
    <small>Input · {step.inputShape ?? "unavailable"}</small>
    {step.inputPreview !== undefined && <pre>{step.inputPreview}</pre>}
    <small>Output · {step.outputShape ?? "unavailable"}</small>
    {step.outputPreview !== undefined && <pre>{step.outputPreview}</pre>}
    {step.answerStatus && <strong>Structured answer · {step.answerStatus}</strong>}
    {step.replayedFrom && <><RunIdentity label="Reused from" id={step.replayedFrom} />
      <small>Spend belongs to the original attempt.</small></>}
    {step.prompts?.map((prompt, index) => <div key={index}>
      <strong>Prompt{prompt.itemIndex !== undefined && " · item " + (prompt.itemIndex + 1)}{prompt.skipped && " · skipped"}</strong>
      {prompt.selections.map((selection, i) => <PromptLink key={i + selection.version} selection={selection} />)}
      <Identity label="Digest" value={prompt.digest} />
    </div>)}
    {step.routes?.map((route, index) => <details key={index}>
      <summary>Model route{route.trace?.itemIndex !== undefined && " · item " + (route.trace.itemIndex + 1)}</summary>
      <RouteDecisionView decision={route} />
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
