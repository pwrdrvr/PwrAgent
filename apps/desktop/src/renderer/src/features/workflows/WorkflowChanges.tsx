import { useState } from "react";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { equal } from "./workflow-authoring";

function parts(graph: WorkflowGraph) {
  return new Map<string, unknown>([
    ["Entry", graph.nodes[0]?.id],
    ["Limits", graph.limits],
    ["Inputs", graph.inputs],
    ["Setup", graph.setup],
    ...graph.nodes.map(node => ["Node · " + node.id, node] as const),
    ...graph.edges.map(edge => ["Route · " + edge.from + " / " + edge.port, edge] as const),
  ]);
}

function fieldChanges(previous: unknown, current: unknown, path = ""): { name: string; from?: string; to?: string }[] {
  if (previous === current) return [];
  if (!previous || typeof previous !== "object" || !current || typeof current !== "object"
    || Array.isArray(previous) !== Array.isArray(current)) {
    return [{ name: path, from: JSON.stringify(previous), to: JSON.stringify(current) }];
  }
  const left = new Map(Object.entries(previous));
  const right = new Map(Object.entries(current));
  return [...new Set([...left.keys(), ...right.keys()])].flatMap(name =>
    fieldChanges(left.get(name), right.get(name), path ? path + "." + name : name));
}

function Difference({ label, before, after }: { label: string; before: unknown; after: unknown }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{label} · {before === undefined ? "Added" : after === undefined ? "Removed" : "Changed"}</summary>
    {open && <>
      {fieldChanges(before, after).map(({ name, from, to }, index) =>
        <p key={index}><strong>{name}</strong> <code>{from ?? "—"}</code> → <code>{to ?? "—"}</code></p>)}
      <details>
        <summary>Compare definitions</summary>
        <div className="wf-compare">
          <pre>{JSON.stringify(before, null, 2) ?? "—"}</pre>
          <pre>{JSON.stringify(after, null, 2) ?? "—"}</pre>
        </div>
      </details>
    </>}
  </details>;
}

export function WorkflowChanges({ before, after }: { before: WorkflowGraph; after: WorkflowGraph }) {
  const left = parts(before);
  const right = parts(after);
  const changes = [...new Set([...left.keys(), ...right.keys()])].filter(key => !equal(left.get(key), right.get(key)));
  for (const [name, order] of [
    ["Step order", (graph: WorkflowGraph) => graph.nodes.map(node => node.id)],
    ["Port order", (graph: WorkflowGraph) => graph.edges.map(edge => edge.from + "." + edge.port)],
  ] as const) {
    const old = order(before);
    const next = order(after);
    const previous = new Set(old);
    const current = new Set(next);
    if (!equal(old.filter(id => current.has(id)), next.filter(id => previous.has(id)))) {
      left.set(name, old);
      right.set(name, next);
      changes.push(name);
    }
  }
  return <>
    <h3>v{before.version} → v{after.version} · {changes.length ? "Changes" : "No changes"}</h3>
    {changes.map(key => <Difference key={key} label={key} before={left.get(key)} after={right.get(key)} />)}
  </>;
}
