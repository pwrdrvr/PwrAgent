import { useState } from "react";
import { validateWorkflowGraph, type WorkflowGraph, type WorkflowNode } from "@pwragent/shared/workflow-graph";
import type { WorkflowValues } from "@pwragent/shared/workflow-setup";
import { Select } from "../../components/Select";

type Edge = WorkflowGraph["edges"][number];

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

function fieldChanges(previous: unknown, current: unknown) {
  if (!previous || typeof previous !== "object" || !current || typeof current !== "object") return [];
  const left = new Map(Object.entries(previous));
  const right = new Map(Object.entries(current));
  return [...new Set([...left.keys(), ...right.keys()])].flatMap(name => {
    const from = JSON.stringify(left.get(name));
    const to = JSON.stringify(right.get(name));
    return from === to ? [] : [{ name, from, to }];
  });
}

export function WorkflowChanges({ before, after }: { before: WorkflowGraph; after: WorkflowGraph }) {
  const left = parts(before);
  const right = parts(after);
  const changes = [...new Set([...left.keys(), ...right.keys()])].filter(key =>
    JSON.stringify(left.get(key)) !== JSON.stringify(right.get(key)));
  return <>
    <h3>v{before.version} → v{after.version} · {changes.length ? "Changes" : "No changes"}</h3>
    {changes.map(key => <details key={key}>
      <summary>{key} · {!left.has(key) ? "Added" : !right.has(key) ? "Removed" : "Changed"}</summary>
      {fieldChanges(left.get(key), right.get(key)).map(({ name, from, to }) =>
        <p key={name}><strong>{name}</strong> · <code>{from ?? "—"}</code> → <code>{to ?? "—"}</code></p>)}
      <details>
        <summary>Compare definitions</summary>
        <div className="wf-compare">
          <pre>{JSON.stringify(left.get(key), null, 2) ?? "—"}</pre>
          <pre>{JSON.stringify(right.get(key), null, 2) ?? "—"}</pre>
        </div>
      </details>
    </details>)}
  </>;
}

function RouteEditor({ edge, graph, change }: {
  edge: Edge; graph: WorkflowGraph; change: (edge: Edge) => void;
}) {
  const { from, port } = edge;
  const targets = graph.nodes.slice(1).map(node => ({ label: node.id, value: node.id }));
  const mustExit = graph.nodes.some(node => node.id === from && node.type === "approval" && port === "rejected");
  return <div className="wf-field wf-route">
    <strong>{port}{mustExit && <small>Approval rejections must exit.</small>}</strong>
    <Select aria-label={"Destination " + port} value={edge.to ?? ""} disabled={mustExit}
      options={[{ label: "Exit", value: "" }, ...targets]}
      onChange={to => change(to ? { from, port, to } : { from, port, exit: port })} />
    {!edge.to && <input aria-label={"Exit " + port} value={edge.exit ?? ""}
      onChange={event => change({ from, port, exit: event.target.value })} />}
  </div>;
}

const nodeLabels: Record<string, string> = {
  timeoutMs: "Timeout (ms)", costUsd: "Estimated cost (USD)", role: "Role", reasoningEffort: "Reasoning effort",
  model: "Model", selector: "Model selector", template: "Prompt template", message: "Approval message", delayMs: "Delay (ms)",
  concurrency: "Parallel tasks", items: "Items path", path: "Result path", version: "Child version",
  prUrl: "Pull request URL", headSha: "Head SHA", baseRefName: "Base branch", turnId: "Turn ID",
};

function NodeFields({ node, change }: { node: WorkflowNode; change: (node: WorkflowNode) => void }) {
  return <>
    {Object.entries(node).filter(([key, value]) =>
      Object.hasOwn(nodeLabels, key) && (typeof value === "string" || typeof value === "number")).map(([key, value]) => {
      const label = nodeLabels[key];
      const numeric = typeof value === "number";
      return <label className="wf-field" key={key}>
        <strong>{label}</strong>
        {key === "message" || key === "template"
          ? <textarea rows={3} value={String(value)} onChange={event => change({ ...node, [key]: event.target.value })} />
          : <input type={numeric ? "number" : "text"} value={Number.isNaN(value) ? "" : value} step="any"
            onChange={event => change({ ...node, [key]: numeric ? event.target.valueAsNumber : event.target.value })} />}
      </label>;
    })}
  </>;
}

export function WorkflowEditor({ graph, initialNode, busy, blockSave, cancel, publish }: {
  blockSave: boolean;
  initialNode: string;
  graph: WorkflowGraph; busy: boolean; cancel: () => void;
  publish: (operation: "workflow_upsert" | "workflow_patch_node", args: WorkflowValues) => Promise<void>;
}) {
  const [working, setWorking] = useState(graph);
  const [index, select] = useState(() => Math.max(0, graph.nodes.findIndex(node => node.id === initialNode)));
  const [json, setJson] = useState<string>();
  const node = working.nodes[index]!;
  let candidate: WorkflowGraph | undefined;
  let error = "";
  try {
    const draft = json === undefined ? working : JSON.parse(json);
    candidate = validateWorkflowGraph({ ...draft, slug: graph.slug, id: graph.id, version: graph.version + 1 });
  } catch (e) {
    error = e instanceof Error ? e.message : "Check the graph definition.";
  }
  const changed = candidate && JSON.stringify({ ...candidate, version: graph.version }) !== JSON.stringify(graph);
  function save(next: WorkflowGraph) {
    const patches = next.nodes.filter((node, i) => JSON.stringify(node) !== JSON.stringify(graph.nodes[i]));
    const patch = patches[0];
    if (patch && patches.length === 1 && JSON.stringify({
      ...graph, version: next.version, nodes: graph.nodes.map(original => original.id === patch.id ? patch : original),
    }) === JSON.stringify(next)) {
      return publish("workflow_patch_node", { slug: graph.slug, version: graph.version, node: patch });
    }
    return publish("workflow_upsert", { graph: next });
  }
  return <div className="wf-form">
    <h3>Edit graph · v{graph.version} → v{graph.version + 1}</h3>
    <p>Saving creates a new version. Existing runs and triggers stay on their original version.</p>
    <fieldset disabled={busy}>
      <legend>Steps and routes</legend>
      {json === undefined ? <>
        <div className="wf-tools">
          <Select aria-label="Edit node" value={node.id}
            options={working.nodes.map(item => ({ label: item.id + " · " + item.type, value: item.id }))}
            onChange={id => select(working.nodes.findIndex(item => item.id === id))} />
          <button type="button" onClick={() => setJson(JSON.stringify(working, null, 2))}>Advanced graph JSON</button>
        </div>
        <NodeFields node={node} change={updated => setWorking({ ...working,
          nodes: working.nodes.map(item => item === node ? updated : item) })} />
        <h3>Outgoing routes</h3>
        {working.edges.filter(edge => edge.from === node.id).map(edge =>
          <RouteEditor key={edge.port} edge={edge} graph={working} change={updated => setWorking({ ...working,
            edges: working.edges.map(item => item === edge ? updated : item) })} />)}
      </> : <>
        <p>Edit steps, routes, limits and setup fields. The workflow ID, slug and version are managed automatically.</p>
        <textarea aria-label="Graph JSON" rows={16} value={json} onChange={event => setJson(event.target.value)} />
        <button type="button" disabled={!candidate} onClick={() => {
          if (candidate) { setWorking({ ...candidate, version: graph.version }); select(0); setJson(undefined); }
        }}>Apply to draft</button>
        <button type="button" onClick={() => setJson(undefined)}>Discard JSON edits</button>
      </>}
    </fieldset>
    {error && <p role="alert">{error}</p>}
    {candidate && changed && <WorkflowChanges before={graph} after={candidate} />}
    <div className="wf-tools">
      <button type="button" className="wf-primary" disabled={busy || blockSave || !changed}
        onClick={() => { if (candidate) void save(candidate); }}>Save version</button>
      <button type="button" onClick={cancel} disabled={busy}>Cancel editing</button>
    </div>
  </div>;
}
