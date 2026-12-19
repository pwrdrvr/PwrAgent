import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  FactoryAdvanceLocalStepRequestPayload, FactoryLocalItem, FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import type { FactoryAutomaticSchedulerPorts } from "../factory-automatic-scheduler";

/** A concurrent Hold is allowed to change the row during Git. Only merge our own result into that row. */
export function reserveFactoryLaunchControl(
  item: FactoryLocalItem,
  request: FactoryAdvanceLocalStepRequestPayload,
  store: FactoryAutomaticSchedulerPorts["store"],
) {
  const { backend, threadId, workflowId } = item;
  const { override, stepId } = request;
  const read = () => store.get(backend, threadId);
  const hold = override === "hold" || override === "release_hold";
  if (!hold && override !== "commit_only" && override !== "abort_rebase") {
    throw new Error("PR Late steps require the owning scheduler and current evidence.");
  }
  const now = Date.now();
  const initial = read();
  const empty: FactoryWorkflowRun = { backend, threadId, workflowId, updatedAt: now, done: [], resumedGates: [] };
  const manualActionId = randomUUID();
  if (!hold) {
    if (item.peer || item.agentRunning || initial?.running || !isDeepStrictEqual(initial, item.run)
      || (override === "commit_only" && !item.plan.some(({ step }) => step.id === stepId && step.kind === "commit"))
      || !store.compareAndSet(initial, {
        ...(initial ?? empty), updatedAt: now, running: { stepId, startedAt: now, manualActionId },
      })) throw new Error("This Factory checkout is busy or changed. Refresh before trying again.");
  }
  let completed: FactoryWorkflowRun | undefined;
  return {
    readWorkflowRun: () => initial,
    saveWorkflowRun: (run: FactoryWorkflowRun) => { completed = run; },
    finish() {
      if (hold && !completed) return;
      for (let attempt = 0; attempt < 4; attempt++) {
        const observed = read();
        const latest = observed ?? empty;
        if (!hold && latest.running?.manualActionId !== manualActionId) break;
        const entry = completed?.log?.at(-1);
        const next: FactoryWorkflowRun = {
          ...latest, updatedAt: Date.now(),
          ...(hold ? { heldUntil: completed?.heldUntil } : { running: undefined }),
          ...(entry ? { log: [...(latest.log ?? []), entry].slice(-24) } : {}),
          ...(!hold && completed ? { done: completed.done, failed: completed.failed } : {}),
        };
        if (store.compareAndSet(observed, next)) return;
      }
      throw new Error("The Factory workflow changed during this action. Refresh the thread.");
    },
  };
}
