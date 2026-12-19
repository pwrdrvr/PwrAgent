import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import {
  workflowForgeInputType, type WorkflowForgeBinding, type WorkflowValues,
} from "@pwragent/shared/workflow-setup";

// A refresh, version selection or write supersedes every earlier read in its lane.
export class WorkflowRead {
  private generation = 0;

  invalidate() {
    this.generation++;
  }

  async load<T>(request: Promise<T>, accept: (value: T) => void, reject: (error: unknown) => void) {
    const generation = ++this.generation;
    try {
      const result = await request;
      if (generation === this.generation) accept(result);
    } catch (error) {
      if (generation === this.generation) reject(error);
    }
  }
}

export function checkWorkflowNumbers(value: unknown) {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Complete all numeric values.");
  if (value && typeof value === "object") Object.values(value).forEach(checkWorkflowNumbers);
}

export function workflowInput(inputs: WorkflowGraph["inputs"], values: WorkflowValues, forge: boolean) {
  const entries: [string, unknown][] = [];
  for (const [key, type] of Object.entries(inputs)) {
    const dynamic = forge && workflowForgeInputType(key);
    if (dynamic) {
      if (dynamic !== type) throw new Error("Forge supplies " + key + " as " + dynamic + ".");
      continue;
    }
    let value = Object.hasOwn(values, key) ? values[key] : undefined;
    if (value === null || value === undefined || value === "") throw new Error("Supply " + key + ".");
    if (type === "array" || type === "object") {
      if (typeof value === "string") value = JSON.parse(value);
      if (!value || typeof value !== "object" || Array.isArray(value) !== (type === "array")) {
        throw new Error("Supply a JSON " + type + " for " + key + ".");
      }
    } else if (typeof value !== type || (type === "number" && !Number.isFinite(value))) {
      throw new Error("Check the " + type + " value for " + key + ".");
    }
    checkWorkflowNumbers(value);
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

export function forgeBinding(graph: WorkflowGraph, draft: WorkflowForgeBinding): WorkflowForgeBinding {
  const projects = draft.scope === "all" ? [] : [...new Set(draft.projects)];
  if (draft.scope !== "all" && !projects.length) throw new Error("Select at least one project.");
  return { ...draft, enabled: true, projects, input: workflowInput(graph.inputs, draft.input, true) };
}
