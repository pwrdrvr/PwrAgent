import type { TaskThread } from "@pwragent/shared/assigned-agents";
import type { PersonaDirectory, PersonaRelationship, PersonaWorker } from "@pwragent/shared/persona-directory";

export function workerKey(worker: TaskThread) {
  return JSON.stringify([worker.backend, worker.threadId]);
}

export function indexDirectory(directory: PersonaDirectory) {
  const workers = new Map<string, PersonaWorker[]>();
  const links = new Map<string, PersonaRelationship[]>();
  const unassigned: PersonaWorker[] = [];
  for (const role of directory.roles) workers.set(role.id, []);
  for (const worker of directory.workers) {
    const group = worker.roleId && workers.get(worker.roleId);
    if (group) group.push(worker);
    else unassigned.push(worker);
  }
  for (const link of directory.relationships) {
    const key = link.worker ? workerKey(link.worker) : link.roleId;
    if (!key) continue;
    const group = links.get(key);
    if (group) group.push(link);
    else links.set(key, [link]);
  }
  return { workers, unassigned, links };
}
