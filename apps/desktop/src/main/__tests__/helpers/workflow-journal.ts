import type { WorkflowEntry, WorkflowGraphStore } from "../../storage/desktop-workflow-graph-storage";

export function workflowJournal() {
  const claims = new Map<string, WorkflowEntry>();
  const byId = new Map<string, WorkflowEntry>();
  let writes = 0;
  let reads = 0;
  const store = {
    claimTask(entry: WorkflowEntry) {
      reads++;
      const key = JSON.stringify([entry.runId, entry.stepId, entry.iteration, entry.itemIndex]);
      const prior = claims.get(key);
      if (prior) return byId.get(prior.taskId)!;
      claims.set(key, entry);
      byId.set(entry.taskId, entry);
      writes++;
      return entry;
    },
    transitionTask(entry: WorkflowEntry, status: WorkflowEntry["status"], patch: Partial<WorkflowEntry>, commit?: () => void) {
      const current = byId.get(entry.taskId)!;
      if (current.status !== entry.status) return current;
      const next = { ...entry, ...patch, status };
      writes++;
      byId.set(entry.taskId, next);
      commit?.();
      return next;
    },
    task(_: unknown, id: string) { reads++; return byId.get(id)!; },
    write() { return "file"; },
  };
  return { store: store as unknown as WorkflowGraphStore, count: () => ({ writes, reads }) };
}
