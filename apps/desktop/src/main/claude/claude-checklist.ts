import type { AppServerThreadEntry, AppServerThreadPlanEntry, AppServerThreadPlanStep } from "@pwragent/shared/contracts/normalized-app-server";

type TaskStep = AppServerThreadPlanStep & { taskId: string };
type ChecklistIdentity = { listId: string; taskIds: string[] };
export type ClaudeChecklistPlan = AppServerThreadPlanEntry & { claudeChecklist: ChecklistIdentity };

export function isClaudeChecklistPlan(entry: AppServerThreadEntry): entry is ClaudeChecklistPlan {
  if (entry.type !== "plan" || !("claudeChecklist" in entry)) return false;
  const identity = record(entry.claudeChecklist);
  return typeof identity?.listId === "string" && Array.isArray(identity.taskIds)
    && identity.taskIds.length === entry.steps.length;
}

export type ChecklistTool = "TaskCreate" | "TaskUpdate" | "TaskList";

export function isClaudeChecklistTool(name: string): name is ChecklistTool {
  return name === "TaskCreate" || name === "TaskUpdate" || name === "TaskList";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isStatus(value: unknown): value is TaskStep["status"] {
  return value === "pending" || value === "in_progress" || value === "completed";
}

function taskStep(value: unknown, creating = false): TaskStep | undefined {
  const task = record(value);
  if (typeof task?.id !== "string" || !task.id || typeof task.subject !== "string" || !task.subject.trim()) return undefined;
  const status = creating ? "pending" : task.status;
  return isStatus(status) ? { taskId: task.id, step: task.subject, status } : undefined;
}

/** Only structured results from a correlated built-in call can change the plan. */
export class ClaudeChecklist {
  private tasks: Map<string, TaskStep>;

  constructor(plan?: ClaudeChecklistPlan) {
    this.tasks = new Map();
    plan?.steps.forEach((step, index) => {
      const taskId = plan.claudeChecklist.taskIds[index];
      if (typeof taskId === "string" && taskId) this.tasks.set(taskId, { ...step, taskId });
    });
  }

  apply(tool: ChecklistTool, result: unknown): boolean {
    const output = record(result);
    if (!output) return false;
    if (tool === "TaskList") {
      if (!Array.isArray(output.tasks)) return false;
      const next = new Map<string, TaskStep>();
      for (const task of output.tasks) {
        const step = taskStep(task);
        if (!step || next.has(step.taskId)) return false;
        next.set(step.taskId, step);
      }
      this.tasks = next;
      return true;
    }
    if (tool === "TaskCreate") {
      const step = taskStep(output.task, true);
      if (!step) return false;
      this.tasks.set(step.taskId, step);
      return true;
    }
    if (output.success !== true || typeof output.taskId !== "string" || !Array.isArray(output.updatedFields)) return false;
    const previous = this.tasks.get(output.taskId);
    if (!previous) return false;
    const status = record(output.statusChange)?.to;
    if (output.updatedFields.includes("deleted")) return this.tasks.delete(output.taskId);
    // A rename acknowledgement names the field, but only a later list supplies its saved value.
    if (!output.updatedFields.includes("status") || !isStatus(status) || previous.status === status) return false;
    this.tasks.set(output.taskId, { ...previous, status });
    return true;
  }

  plan(listId: string): Pick<ClaudeChecklistPlan, "steps" | "claudeChecklist"> {
    return {
      steps: Array.from(this.tasks.values(), ({ step, status }) => ({ step, status })),
      claudeChecklist: { listId, taskIds: [...this.tasks.keys()] },
    };
  }
}
