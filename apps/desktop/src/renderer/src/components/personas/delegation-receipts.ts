import type { TaskThread } from "@pwragent/shared/assigned-agents";
import type { PersonaTaskSummary } from "@pwragent/shared/persona-directory";
import { receiptKey, useDismissedReceipts } from "./dismissed-receipts";
import { isTaskActive } from "./RoleTasks";

/** Finished, with its result posted or never going to be. Work or a delivery still under way stays in view. */
export function delegationSettled(task: PersonaTaskSummary): boolean {
  return !isTaskActive(task.status) && task.deliveryState !== "pending" && task.deliveryState !== "submitting"
    && !task.children?.some((child) => isTaskActive(child.status));
}

/** The result failed, or may not have reached this thread. */
export function delegationNeedsLook(task: PersonaTaskSummary): boolean {
  return task.status !== "completed" || task.deliveryState === "failed" || task.deliveryState === "uncertain";
}

/**
 * Names one displayed result. The worker's turn identifies it when known: an
 * older dispatch leaves the owner's list before the record of the same turn.
 */
export function delegationReceiptKey({ id, child, status, deliveryState }: PersonaTaskSummary): string {
  return receiptKey(child?.turnId ? JSON.stringify([child.backend, child.threadId, child.turnId]) : id,
    status === "completed", deliveryState === "failed" || deliveryState === "uncertain" ? deliveryState : null);
}

/**
 * The turn's own record keeps no delivery state and has its own word for a
 * failure, so a result dismissed with a problem stays dismissed without one.
 */
export function delegationDismissed(task: PersonaTaskSummary, dismissed: ReadonlySet<string>): boolean {
  return dismissed.has(delegationReceiptKey(task))
    || task.deliveryState !== "failed" && task.deliveryState !== "uncertain"
      && (["failed", "uncertain"] as const).some((deliveryState) =>
        dismissed.has(delegationReceiptKey({ ...task, deliveryState })));
}

/** Written when an approved setup creates its Agent. It records the thread, not a task that ran. */
export function isSetupAgentRecord(task: PersonaTaskSummary): boolean {
  return task.roleSlug === "setup-agent" && task.status === "completed" && !task.child?.turnId;
}

/** Everything this thread delegated, active work first, then newest first. */
export function threadDelegations(tasks: readonly PersonaTaskSummary[], origin: TaskThread): PersonaTaskSummary[] {
  return tasks
    .filter((task) => task.parent?.backend === origin.backend && task.parent.threadId === origin.threadId)
    .sort((a, b) => Number(isTaskActive(b.status)) - Number(isTaskActive(a.status)) || b.startedAt - a.startedAt);
}

export function useDismissedDelegations() {
  return useDismissedReceipts("pwragent.delegations.dismissedReceipts");
}
