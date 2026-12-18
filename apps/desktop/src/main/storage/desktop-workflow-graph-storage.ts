import path from "node:path";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { getAppStateDb } from "../state/app-state";
import { resolveActiveProfileDir } from "../profile";

export function workflowGraphStorage(builtins: WorkflowGraph[]) {
  return new WorkflowGraphStore(getAppStateDb(), path.join(resolveActiveProfileDir(), "workflow-graphs"), builtins);
}

export type { WorkflowGraphStore };
export type { WorkflowEntry } from "@pwragent/sqlite-storage/workflow-graph-store";
export type { WorkflowDelivery } from "@pwragent/sqlite-storage/workflow-setup-store";
