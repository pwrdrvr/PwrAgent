import { useEffect, useRef, useState } from "react";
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

function structuralEdits(before: WorkflowGraph, after: WorkflowGraph) {
  function routes(graph: WorkflowGraph) {
    const byId = new Map<string, Omit<Edge, "from">[]>();
    for (const { from, ...route } of graph.edges) {
      if (!byId.has(from)) byId.set(from, []);
      byId.get(from)!.push(route);
    }
    return byId;
  }
  const previous = routes(before);
  const next = routes(after);
  const old = new Map(before.nodes.map(node => [node.id, node]));
  const changes: WorkflowValues[] = [];
  for (const node of after.nodes) {
    const id = node.id;
    const change: WorkflowValues = { id };
    if (!old.has(id)) change.insert = node;
    else if (JSON.stringify(old.get(id)) !== JSON.stringify(node)) change.node = node;
    if (JSON.stringify(previous.get(id)) !== JSON.stringify(next.get(id))) change.edges = next.get(id);
    if (Object.keys(change).length > 1) changes.push(change);
    old.delete(id);
  }
  for (const id of old.keys()) changes.push({ id, remove: true });
  return changes;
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
  const [fullEdit, setFullEdit] = useState(false);
  const [addition, setAddition] = useState<{ edge: Edge; text: string }>();
  const [json, setJson] = useState<string>();
  const insertField = useRef<HTMLTextAreaElement>(null);
  const aliasField = useRef<HTMLInputElement>(null);
  const returnTo = useRef<HTMLButtonElement | null>(null);
  const inserting = !!addition;
  useEffect(() => {
    if (inserting) insertField.current?.focus();
    else if (returnTo.current) {
      (returnTo.current.isConnected ? returnTo.current : aliasField.current)?.focus();
      returnTo.current = null;
    }
  }, [inserting]);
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
  function insert(edge: Edge, text: string) {
    const added = JSON.parse(text) as WorkflowNode;
    const routes = working.edges.map(route => route === edge ? { from: edge.from, port: edge.port, to: added.id } : route);
    const onward = edge.to ? { to: edge.to } : { exit: edge.exit };
    const port = added.type === "approval" ? "approved" : "ok";
    routes.push({ from: added.id, port, ...onward });
    if (added.type === "approval") routes.push({ from: added.id, port: "rejected", exit: "rejected" });
    return validateWorkflowGraph({ ...working, nodes: [...working.nodes, added], edges: routes });
  }
  let expanded: WorkflowGraph | undefined;
  if (addition) {
    try {
      expanded = insert(addition.edge, addition.text);
    } catch (e) {
      error = e instanceof SyntaxError ? "Check the step JSON." : e instanceof Error ? e.message : "Invalid step.";
    }
  }
  const outgoing = working.edges.filter(edge => edge.from === node.id);
  const onward = outgoing.length === 1 ? outgoing[0] : undefined;
  function remove() {
    if (!onward || index === 0) return;
    const nodes = working.nodes.filter(item => item !== node);
    const edges = working.edges.filter(edge => edge.from !== node.id).map(edge => edge.to === node.id
      ? { from: edge.from, port: edge.port, ...(onward.to ? { to: onward.to } : { exit: onward.exit }) } : edge);
    setWorking({ ...working, nodes, edges });
    select(Math.max(0, nodes.findIndex(item => item.id === onward.to)));
  }
  function save(next: WorkflowGraph) {
    const patches = next.nodes.filter((node, i) => JSON.stringify(node) !== JSON.stringify(graph.nodes[i]));
    const patch = patches[0];
    if (patch && patches.length === 1 && JSON.stringify({
      ...graph, version: next.version, nodes: graph.nodes.map(original => original.id === patch.id ? patch : original),
    }) === JSON.stringify(next)) {
      return publish("workflow_patch_node", { slug: graph.slug, version: graph.version, node: patch });
    }
    if (json === undefined && !fullEdit) {
      const changes = structuralEdits(graph, next);
      return publish("workflow_patch_node", { slug: graph.slug, version: graph.version, changes });
    }
    return publish("workflow_upsert", { graph: next });
  }
  return <div className="wf-form">
    <h3>Edit graph · v{graph.version} → v{graph.version + 1}</h3>
    <p>Saving creates a new version. Existing runs and triggers stay on their original version.</p>
    <fieldset disabled={busy || !!addition}>
      <legend>Steps and routes</legend>
      {json === undefined ? <>
        <div className="wf-tools">
          <Select aria-label="Edit node" value={node.id}
            options={working.nodes.map(item => ({ label: item.id + " · " + item.type, value: item.id }))}
            onChange={id => select(working.nodes.findIndex(item => item.id === id))} />
          <button type="button" onClick={() => setJson(JSON.stringify(working, null, 2))}>Advanced graph JSON</button>
        </div>
        <label className="wf-field">Output alias
          <input ref={aliasField} value={node.alias ?? ""} onChange={event => {
            const updated = { ...node };
            if (event.target.value) updated.alias = event.target.value;
            else delete updated.alias;
            setWorking({ ...working, nodes: working.nodes.map(item => item === node ? updated : item) });
          }} />
        </label>
        {node.alias && <small>Reference this output with <code>$aliases.{node.alias}</code> in arguments or prompt variables.</small>}
        {node.type === "agent_turn" && node.answerSchema && <p>Answer fields · {Object.keys(node.answerSchema).join(", ")} · validated separately from task metadata.</p>}
        <NodeFields node={node} change={updated => setWorking({ ...working,
          nodes: working.nodes.map(item => item === node ? updated : item) })} />
        <h3>Outgoing routes</h3>
        {outgoing.map(edge => <div key={edge.port}>
          <RouteEditor edge={edge} graph={working} change={updated => setWorking({ ...working,
            edges: working.edges.map(item => item === edge ? updated : item) })} />
          {!(node.type === "approval" && edge.port === "rejected") && <button type="button"
            onClick={event => {
              const ids = new Set(working.nodes.map(step => step.id));
              let suffix = 1;
              while (ids.has("wait-" + suffix)) suffix++;
              returnTo.current = event.currentTarget;
              setAddition({ edge, text: JSON.stringify({
                id: "wait-" + suffix, type: "wait", when: "timer", delayMs: 1000, timeoutMs: 30000,
              }, null, 2) });
            }}>Add step after {edge.port}</button>}
        </div>)}
        {index !== 0 && !onward && <p>Use graph JSON to remove this step and reconnect its branches.</p>}
        {index !== 0 && onward && <button type="button" onClick={remove}>
          Remove {node.id} and connect to {onward.to ?? "exit " + onward.exit}
        </button>}
      </> : <>
        <p>Edit steps, routes, limits and setup fields. The workflow ID, slug and version are managed automatically.</p>
        <textarea aria-label="Graph JSON" rows={16} value={json} onChange={event => setJson(event.target.value)} />
        <button type="button" disabled={!candidate} onClick={() => {
          if (candidate) { setFullEdit(true); setWorking({ ...candidate, version: graph.version }); select(Math.max(0, candidate.nodes.findIndex(item => item.id === node.id))); setJson(undefined); }
        }}>Apply to draft</button>
        <button type="button" onClick={() => setJson(undefined)}>Discard JSON edits</button>
      </>}
    </fieldset>
    {addition && <fieldset disabled={busy}>
      <legend>Insert after {addition.edge.from} · {addition.edge.port}</legend>
      <p>Enter a step with one ok route, or an approval. Use graph JSON for multiple branches.</p>
      <textarea ref={insertField} aria-label="New step JSON" rows={8} value={addition.text}
        onChange={event => setAddition({ ...addition, text: event.target.value })} />
      <button type="button" disabled={!expanded} onClick={() => {
        if (!expanded) return;
        setWorking(expanded);
        select(expanded.nodes.length - 1);
        setAddition(undefined);
      }}>Insert step</button>
      <button type="button" onClick={() => setAddition(undefined)}>Discard step</button>
    </fieldset>}
    {error && <p role="alert">{error}</p>}
    {candidate && changed && <WorkflowChanges before={graph} after={candidate} />}
    <div className="wf-tools">
      <button type="button" className="wf-primary" disabled={busy || blockSave || !!addition || !changed}
        onClick={() => { if (candidate) void save(candidate); }}>Save version</button>
      <button type="button" onClick={cancel} disabled={busy}>Cancel editing</button>
    </div>
  </div>;
}
