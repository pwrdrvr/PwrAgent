import type { AppServerThreadEntry, AppServerThreadPlanEntry, AppServerThreadPlanStep } from "@pwragent/shared/contracts/normalized-app-server";

type TaskStep = AppServerThreadPlanStep & { taskId: string };
export type ClaudeChecklistDelta = TaskStep | { taskId: string; deleted: true };
export type ClaudeChecklistDeltaRecord = {
  type: "pwragent_checklist_delta";
  id: string;
  change: ClaudeChecklistDelta;
};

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

// Live snapshots share unchanged rows. Keep the authoritative values independent of consumers.
function checklistStep({ step, status }: AppServerThreadPlanStep): AppServerThreadPlanStep {
  return Object.freeze({ step, status });
}

/** Only structured results from a correlated built-in call can change the plan. */
export class ClaudeChecklist {
  private tasks: Map<string, AppServerThreadPlanStep>;

  constructor(plan?: ClaudeChecklistPlan) {
    this.tasks = new Map();
    plan?.steps.forEach((step, index) => {
      const taskId = plan.claudeChecklist.taskIds[index];
      if (typeof taskId === "string" && taskId) this.tasks.set(taskId, checklistStep(step));
    });
  }

  apply(tool: ChecklistTool, result: unknown): "snapshot" | ClaudeChecklistDelta | undefined {
    const output = record(result);
    if (!output) return undefined;
    if (tool === "TaskList") {
      if (!Array.isArray(output.tasks)) return undefined;
      const next = new Map<string, AppServerThreadPlanStep>();
      for (const task of output.tasks) {
        const step = taskStep(task);
        if (!step || next.has(step.taskId)) return undefined;
        const saved = this.tasks.get(step.taskId);
        next.set(step.taskId, saved?.step === step.step && saved.status === step.status ? saved : checklistStep(step));
      }
      this.tasks = next;
      return "snapshot";
    }
    if (tool === "TaskCreate") {
      const step = taskStep(output.task, true);
      if (!step) return undefined;
      const existing = this.tasks.get(step.taskId);
      if (existing?.step === step.step && existing.status === step.status) return "snapshot";
      return this.applyDelta(step);
    }
    if (output.success !== true || typeof output.taskId !== "string" || !Array.isArray(output.updatedFields)) return undefined;
    const previous = this.tasks.get(output.taskId);
    if (!previous) return undefined;
    const status = record(output.statusChange)?.to;
    if (output.updatedFields.includes("deleted")) return this.applyDelta({ taskId: output.taskId, deleted: true });
    // A rename acknowledgement names the field, but only a later list supplies its saved value.
    if (!output.updatedFields.includes("status") || !isStatus(status) || previous.status === status) return undefined;
    return this.applyDelta({ taskId: output.taskId, step: previous.step, status });
  }

  applyDelta(change: ClaudeChecklistDelta): ClaudeChecklistDelta {
    if ("deleted" in change) this.tasks.delete(change.taskId);
    else this.tasks.set(change.taskId, checklistStep(change));
    return change;
  }

  plan(listId: string): Pick<ClaudeChecklistPlan, "steps" | "claudeChecklist"> {
    return {
      steps: [...this.tasks.values()],
      claudeChecklist: { listId, taskIds: [...this.tasks.keys()] },
    };
  }
}
