import { useId, useMemo, useRef, useState } from "react";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowReceipt } from "@pwragent/shared/workflow-setup";

type Edge = WorkflowGraph["edges"][number];

export function workflowCount(value: number, noun: string) {
  return value + " " + noun + (value === 1 ? "" : "s");
}

// Ports occupy separate rows. Route transitions in the gutter, outside all
// labels and buttons. A backward transition can also be a self-loop.
export function layoutWorkflow(graph: WorkflowGraph) {
  const bySource = new Map<string, Edge[]>();
  for (const edge of graph.edges) {
    if (!bySource.has(edge.from)) bySource.set(edge.from, []);
    bySource.get(edge.from)!.push(edge);
  }
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const seen = new Set<string>();
  const path = new Set<string>();
  const loops = new Set<Edge>();
  function visit(id: string) {
    seen.add(id);
    path.add(id);
    for (const edge of bySource.get(id) ?? []) {
      if (!edge.to) continue;
      if (path.has(edge.to)) loops.add(edge);
      else if (!seen.has(edge.to)) visit(edge.to);
    }
    path.delete(id);
  }
  visit(graph.nodes[0]!.id);
  let height = 24;
  const nodes = [...seen].map((id, index) => {
    const node = byId.get(id)!;
    const top = height;
    const ports = bySource.get(node.id)!;
    height += Math.max(66, ports.length * 32) + 32;
    return { node, index, top, ports };
  });
  const positions = new Map(nodes.map(row => [row.node.id, row]));
  const lanes: number[] = [];
  const edges = nodes.flatMap(({ ports, top }) => ports.map((edge, i) => {
    const target = edge.to ? positions.get(edge.to) : undefined;
    const y = top + i * 32 + 16;
    const end = target ? target.top - (loops.has(edge) ? 24 : 10) : y;
    return { edge, y, end, back: loops.has(edge) };
  })).sort((a, b) => Math.min(a.y, a.end) - Math.min(b.y, b.end)).map(route => {
    if (!route.edge.to) return { ...route, lane: 0 };
    const free = lanes.findIndex(last => last < Math.min(route.y, route.end));
    const lane = free < 0 ? lanes.length : free;
    lanes[lane] = Math.max(route.y, route.end);
    return { ...route, lane };
  });
  const exitLeft = 352 + lanes.length * 14;
  return { nodes, edges, height, exitLeft, width: exitLeft + 212 };
}

export function WorkflowInspector({ graph, steps = [], editNode }: {
  editNode?: (id: string) => void;
  graph: WorkflowGraph; steps?: WorkflowReceipt["steps"];
}) {
  const marker = useId();
  const [outline, setOutline] = useState(false);
  const canvas = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  const { nodes, edges, width, height, exitLeft } = useMemo(() => layoutWorkflow(graph), [graph]);
  const selected = nodes[index] ?? nodes[0]!;
  const trace = steps.filter(s => s.slug === graph.slug && s.version === graph.version);
  const visits = trace.filter(s => s.node === selected.node.id);
  const used = new Map<string, number>();
  for (const step of trace) {
    const key = step.node + ":" + step.port;
    used.set(key, (used.get(key) ?? 0) + 1);
  }
  const visited = new Set(trace.map(s => s.node));
  const focus = (next: number) => {
    const i = Math.max(0, Math.min(next, nodes.length - 1));
    setIndex(i);
    canvas.current?.querySelector<HTMLButtonElement>('[data-node-index="' + i + '"]')?.focus();
  };
  return <>
    <div className="wf-tools" id={marker + "-legend"}>
      <button type="button" aria-pressed={!outline} onClick={() => setOutline(false)}>Graph</button>
      <button type="button" aria-pressed={outline} onClick={() => setOutline(true)}>Outline</button>
      <span>→ Solid transition</span>
      {edges.some(route => route.back) && <span>⇢ Dashed loop · limit {graph.limits.maxIterations}</span>}
      {steps.length > 0 && <strong>◆ Executed</strong>}
      {!outline && <><button type="button" onClick={() => setZoom(Math.max(.6, zoom - .2))} aria-label="Zoom out">−</button>
      <button type="button" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
      <button type="button" onClick={() => setZoom(Math.min(1.6, zoom + .2))} aria-label="Zoom in">+</button></>}
    </div>
    <div className="wf-split">
      <div className="wf-viewport" ref={canvas} role="group" aria-label={graph.slug + " · " + workflowCount(nodes.length, "step")}
        aria-describedby={marker + "-legend"}>
        {outline && <ol className="wf-outline">{nodes.map(({ node, index: i, ports }) =>
          <li key={node.id}>
            <button type="button" data-node-index={i} aria-pressed={selected.index === i}
              onClick={() => setIndex(i)}>{node.id} · {node.type}</button>
            {ports.map(edge => <small key={edge.port}>{used.has(node.id + ":" + edge.port) && "◆ "}
              {edge.port} → {edge.to ?? "Exit " + edge.exit}</small>)}
          </li>)}</ol>}
        {!outline && <>
        <div className="wf-canvas" style={{ height, width, zoom }}>
          <svg width={width} height={height} aria-hidden="true">
            <defs><marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto" markerUnits="userSpaceOnUse">
              <path d="M0 0 L6 3 L0 6 Z" fill="var(--text-secondary)" />
            </marker></defs>
            {edges.map(({ edge, y, end, lane, back }) => {
              const key = edge.from + ":" + edge.port;
              const x = 338 + lane * 14;
              return <path key={key} fill="none" className={used.has(key) ? "is-used" : ""}
                stroke="var(--text-muted)" strokeWidth={used.has(key) ? 2.5 : 1.25}
                strokeDasharray={back ? "5 4" : undefined} markerEnd={"url(#" + marker + ")"}
                d={edge.to ? "M318 " + y + " H" + x + " V" + end + (back ? " H52 v24" : " H96 v10")
                  : "M318 " + y + " H" + (exitLeft - 2)} />;
            })}
          </svg>
          {nodes.map(({ node, top, index: i, ports }) => <div key={node.id}>
            <button type="button" className="wf-node" style={{ top }} data-node-index={i} tabIndex={selected.index === i ? 0 : -1}
              aria-pressed={selected.index === i} onClick={() => setIndex(i)}
              aria-label={node.id + ", " + node.type + (visited.has(node.id) ? ", executed" : "")
                + ". " + ports.map(edge => edge.port + " to " + (edge.to ?? "exit " + edge.exit)).join(", ")}
              onKeyDown={event => {
                if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                focus(event.key === "Home" ? 0 : event.key === "End" ? nodes.length - 1 : i + (event.key === "ArrowDown" ? 1 : -1));
              }}>
              <span>{visited.has(node.id) ? "◆ " : ""}{node.id}</span>
              <small>{i === 0 ? "Entry" : i + 1} · {node.type}</small>
            </button>
            {ports.map((edge, j) => <div key={edge.port} style={{ top: top + j * 32 + 3 }}
              className={"wf-port" + (used.has(node.id + ":" + edge.port) ? " is-used" : "")}>
              <span>{edge.port}{used.has(node.id + ":" + edge.port) && " ×" + used.get(node.id + ":" + edge.port)}</span>
              {edge.exit && <span style={{ left: exitLeft - 180 }} title={edge.exit}>Exit · {edge.exit}</span>}
            </div>)}
          </div>)}
        </div></>}
      </div>
      <section className="wf-detail" aria-label="Node inspector" aria-live="polite">
        <h3>{selected.node.id}</h3>
        <p>{selected.node.type} · {selected.node.timeoutMs / 1000}s timeout</p>
        {selected.ports.map(edge => <div key={edge.port}>
          <code>{edge.port}</code> → {edge.to
            ? <button type="button" onClick={() => focus(nodes.findIndex(n => n.node.id === edge.to))}>{edge.to}</button>
            : "Exit " + edge.exit}
        </div>)}
        {visits.map(step => <p key={step.seq}>#{step.seq} {step.status} · {step.port ?? "No port"}
          {step.recovered ? " · " + step.recovered + " failures collected" : ""}</p>)}
        {editNode && <button type="button" onClick={() => editNode(selected.node.id)}>Edit {selected.node.id}</button>}
        <h4>Definition</h4>
        <dl>{Object.entries(selected.node).filter(([key]) => !["id", "type", "timeoutMs"].includes(key))
          .map(([key, value]) => <div key={key}><dt>{key}</dt>
            <dd>{typeof value === "object" ? <pre>{JSON.stringify(value, null, 2)}</pre> : String(value)}</dd>
          </div>)}</dl>
      </section>
    </div>
  </>;
}
