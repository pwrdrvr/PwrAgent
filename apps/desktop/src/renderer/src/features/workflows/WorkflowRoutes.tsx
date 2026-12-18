import { useState, type KeyboardEvent } from "react";
import type { WorkflowGraph, WorkflowNode } from "@pwragent/shared/workflow-graph";
import { Choice, TextField } from "./WorkflowFields";
import { groupRoutes, kinds, newNode, nodePorts, type Edge, type Kind } from "./workflow-authoring";

export function StepOutline({ graph, selected, select, edit }: {
  graph: WorkflowGraph; selected: string; select: (id: string) => void; edit: () => void;
}) {
  const routes = groupRoutes(graph.edges);
  const index = new Map(graph.nodes.map((node, i) => [node.id, i]));
  const incoming = new Map<string, string>();
  for (const edge of graph.edges) if (edge.to && !incoming.has(edge.to)) incoming.set(edge.to, edge.from);
  function move(event: KeyboardEvent<HTMLButtonElement>, i: number) {
    const destinations = routes.get(selected) ?? [];
    const next = destinations.find(edge => edge.to)?.to;
    const keys = new Map([
      ["Home", 0], ["End", graph.nodes.length - 1], ["ArrowDown", Math.min(i + 1, graph.nodes.length - 1)],
      ["ArrowUp", Math.max(i - 1, 0)], ["ArrowLeft", index.get(incoming.get(selected) ?? "")],
      ["ArrowRight", next ? index.get(next) : undefined],
    ]);
    if (event.key === "Enter") {
      event.preventDefault();
      edit();
      return;
    }
    const target = keys.get(event.key);
    if (target === undefined) return;
    event.preventDefault();
    select(graph.nodes[target]!.id);
    event.currentTarget.parentElement?.querySelectorAll("button")[target]?.focus();
  }
  return <nav className="wf-draft-outline" aria-label="Draft steps">
    <small>↑ ↓ Select · ← → Follow · Enter to edit</small>
    {graph.nodes.map((node, i) =>
      <button type="button" key={i} aria-pressed={selected === node.id} tabIndex={selected === node.id ? 0 : -1}
        onClick={() => select(node.id)} onKeyDown={event => move(event, i)}>
        <strong>{i === 0 ? "Entry" : i + 1} · {node.id}</strong>
        <small>{kinds[node.type]}{node.alias && " · " + node.alias}</small>
        {routes.get(node.id)?.map(edge => <span key={edge.port}>{edge.port} → {edge.to ?? "Exit " + edge.exit}</span>)}
      </button>)}
  </nav>;
}

export function ReplaceStep({ node, change }: { node: WorkflowNode; change: (value: WorkflowNode) => void }) {
  const [kind, setKind] = useState<Kind>();
  const replacement = kind && newNode(kind, []);
  if (!replacement) return <button type="button" onClick={() => setKind(node.type)}>Replace step</button>;
  if (node.type === "decision" && replacement.type === "decision") replacement.ports = node.ports;
  const newPorts = new Set(nodePorts(replacement));
  const dropped = nodePorts(node).filter(port => !newPorts.has(port));
  return <div className="wf-preview">
    <Choice label="Replacement type" value={kind!} options={kinds} change={v => setKind(v as Kind)} />
    <p>Reset this step’s configuration and keep its ID, alias and incoming routes.</p>
    {dropped.length > 0 && <p>Remove outgoing routes · {dropped.join(", ")}</p>}
    <div className="wf-tools">
      <button type="button" onClick={() => {
        change({ ...replacement, id: node.id, ...(node.alias && { alias: node.alias }) });
        setKind(undefined);
      }}>Confirm replacement</button>
      <button type="button" onClick={() => setKind(undefined)}>Keep configuration</button>
    </div>
  </div>;
}

type RoutesProps = {
  graph: WorkflowGraph; node: WorkflowNode; select: (id: string) => void;
  route: (edge: Edge, next: Edge) => void; add: (edge: Edge) => void; remove: (edge: Edge) => void;
};

export function Routes({ graph, node, route, add, remove, select }: RoutesProps) {
  const [removing, setRemoving] = useState(false);
  const [port, setPort] = useState("");
  const outgoing = graph.edges.filter(edge => edge.from === node.id);
  const incoming = graph.edges.filter(edge => edge.to === node.id && edge.from !== node.id);
  const options = outgoing.filter(edge => edge.to !== node.id);
  const redirect = options.find(edge => edge.port === port) ?? options[0];
  const targets = Object.fromEntries(graph.nodes.slice(1).map(n => [n.id, n.id + (node.id === n.id ? " · repeat" : "")]));
  return <>
    <h3>Outgoing routes</h3>
    <small>Routes may loop back to any step except the entry. Each cycle-closing route can be traversed up to {graph.limits.maxIterations} times.
      The total budget is {graph.limits.maxStepsPerRun} steps per run.</small>
    {outgoing.map(edge => {
      const { from, port } = edge;
      const mustExit = node.type === "approval" && port === "rejected";
      return <div key={port} className="wf-controls">
        <Choice label={"Destination " + port} value={edge.to ?? ""} disabled={mustExit}
          options={{ "": "Exit", ...targets }}
          change={to => route(edge, to ? { from, port, to } : { from, port, exit: port })} />
        {!edge.to && <TextField label={"Exit " + port} value={edge.exit ?? ""}
          change={exit => route(edge, { from, port, exit })} />}
        {mustExit ? <small>Approval rejections must exit.</small>
          : <button type="button" disabled={graph.nodes.length >= 128} onClick={() => add(edge)}>Add step after {port}</button>}
      </div>;
    })}
    {graph.nodes[0] !== node && <>
      <div className="wf-tools">Reached from
        {incoming.map(e => <button key={e.from + "." + e.port} type="button" onClick={() => select(e.from)}>
          {e.from} · {e.port}
        </button>)}
        {!incoming.length && <span role="alert">No incoming route</span>}
      </div>
      {!removing ? <button type="button" onClick={() => setRemoving(true)}>Remove {node.id}</button>
        : <div className="wf-tools">
          {redirect && <Choice label="Reconnect incoming routes to" value={redirect.port}
            options={Object.fromEntries(options.map(e => [e.port, e.port + " → " + (e.to ?? "Exit " + e.exit)]))}
            change={setPort} />}
          <button type="button" disabled={!redirect && incoming.length > 0}
            onClick={() => remove(redirect ?? outgoing[0]!)}>Remove and reconnect</button>
          <button type="button" onClick={() => setRemoving(false)}>Keep step</button>
        </div>}
    </>}
  </>;
}

export function InsertStep({ graph, edge, insert, cancel }: {
  graph: WorkflowGraph; edge: Edge; insert: (node: WorkflowNode) => void; cancel: () => void;
}) {
  const [kind, setKind] = useState<Kind>("wait");
  const next = newNode(kind, graph.nodes);
  return <div className="wf-preview">
    <h3>Insert after {edge.from} · {edge.port}</h3>
    <Choice label="Step type" value={kind} options={kinds} change={v => setKind(v as Kind)} />
    <p>The first port continues to {edge.to ?? "exit " + edge.exit}. Other branches start with named exits.</p>
    <div className="wf-tools">
      <button type="button" onClick={() => insert(next)}>Insert step</button>
      <button type="button" onClick={cancel}>Discard step</button>
    </div>
  </div>;
}
