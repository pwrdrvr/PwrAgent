import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { ReceiptDisclosure } from "./ReceiptDisclosure";
import { groupVisits } from "./receipt-links";
import { WorkflowStepDetails } from "./WorkflowStepDetails";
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
  let laneChecks = 0;
  let lanes = 0;
  const edges = nodes.flatMap(({ ports, top }) => ports.map((edge, i) => {
    const target = edge.to ? positions.get(edge.to) : undefined;
    const y = top + i * 32 + 16;
    const end = target ? target.top - (loops.has(edge) ? 24 : 10) : y;
    return { edge, y, end, back: loops.has(edge), lane: 0 };
  })).sort((a, b) => Math.min(a.y, a.end) - Math.min(b.y, b.end));
  // Sweep in vertical order. Each track becomes available exactly once
  // per assignment, even when every loop returns to the same step.
  const ends = edges.filter(route => route.edge.to)
    .sort((a, b) => Math.max(a.y, a.end) - Math.max(b.y, b.end));
  const free: number[] = [];
  let released = 0;
  for (const route of edges) {
    if (!route.edge.to) continue;
    while (released < ends.length) {
      const prior = ends[released]!;
      laneChecks++;
      if (Math.max(prior.y, prior.end) >= Math.min(route.y, route.end)) break;
      free.push(prior.lane);
      released++;
    }
    route.lane = free.pop() ?? lanes++;
  }
  const exitLeft = 352 + lanes * 14;
  return { nodes, edges, laneChecks, height, exitLeft, width: exitLeft + 212 };
}

export function WorkflowInspector({ graph, steps = [], editNode, current, jump, focusCurrent, openStep }: {
  openStep?: (seq: number) => void;
  jump?: { node: string };
  focusCurrent?: boolean;
  current?: string;
  editNode?: (id: string) => void;
  graph: WorkflowGraph; steps?: WorkflowReceipt["steps"];
}) {
  const marker = useId();
  const [outline, setOutline] = useState(false);
  const canvas = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState<number>();
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const [zoom, setZoom] = useState(1);
  const { nodes, edges, width, height, exitLeft } = useMemo(() => layoutWorkflow(graph), [graph]);
  const positions = useMemo(() => new Map(nodes.map(row => [row.node.id, row.index])), [nodes]);
  const selected = nodes[index ?? positions.get(current ?? "") ?? 0] ?? nodes[0]!;
  const found = query && nodes.find(row => row.node.id.toLowerCase().includes(query.toLowerCase())
    || row.node.alias?.toLowerCase().includes(query.toLowerCase()));
  // The browser keys the inspector by run. Loading another snapshot of
  // that run must leave keyboard focus on the control the user chose.
  const focused = useRef(false);
  const lastJump = useRef<typeof jump>(undefined);
  useEffect(() => {
    if (jump ? lastJump.current === jump : focused.current) return;
    const id = jump?.node ?? (focusCurrent ? current : undefined);
    const i = id && positions.get(id);
    if (typeof i !== "number") return;
    focused.current = true;
    lastJump.current = jump;
    setIndex(i);
    canvas.current?.querySelector<HTMLButtonElement>('[data-node-index="' + i + '"]')?.focus();
  }, [jump, focusCurrent, current, positions]);
  const trace = steps.filter(s => s.slug === graph.slug && s.version === graph.version);
  const visits = groupVisits(trace.filter(s => s.node === selected.node.id));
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
  const move = (event: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const row = nodes[i]!;
    const taken = row.ports.find(edge => used.has(row.node.id + ":" + edge.port)) ?? row.ports[0];
    switch (event.key) {
      case "Home": focus(0); break;
      case "End": focus(nodes.length - 1); break;
      case "ArrowUp": focus(i - 1); break;
      case "ArrowDown": focus(i + 1); break;
      case "ArrowRight": if (taken?.to) focus(positions.get(taken.to)!); break;
      case "ArrowLeft": {
        const prior = edges.find(({ edge }) => edge.to === row.node.id && used.has(edge.from + ":" + edge.port))
          ?? edges.find(({ edge }) => edge.to === row.node.id);
        if (prior) focus(positions.get(prior.edge.from)!);
        break;
      }
      case "J": case "j": if (current) focus(positions.get(current) ?? 0); break;
      case "/": search.current?.focus(); break;
      default: return;
    }
    event.preventDefault();
  };
  return <>
    <div className="wf-tools" id={marker + "-legend"}>
      <button type="button" aria-pressed={!outline} onClick={() => setOutline(false)}>Graph</button>
      <button type="button" aria-pressed={outline} onClick={() => setOutline(true)}>Outline</button>
      <input type="search" ref={search} aria-label="Find step" placeholder="Find step or alias" value={query}
        onChange={e => setQuery(e.target.value)} onKeyDown={e => {
          if (e.key === "Enter" && found) { e.preventDefault(); focus(found.index); }
        }} />
      {query && (found ? <button type="button" onClick={() => focus(found.index)}>Go to {found.node.id}</button>
        : <span role="status">No matching step</span>)}
      {current && positions.has(current) && <button type="button" onClick={() => focus(positions.get(current)!)}>Current step</button>}
      <span><span aria-hidden="true">→ </span>Solid transition</span>
      {edges.some(route => route.back) && <span><span aria-hidden="true">⇢ </span>Dashed loop · limit {graph.limits.maxIterations}</span>}
      {steps.length > 0 && <strong><span aria-hidden="true">◆ </span>Executed on this page · steps {steps.at(-1)!.seq}–{steps[0]!.seq}</strong>}
      <span>↑ ↓ Navigate · Home / End · → Follow route · / Find{current && " · J Current"}</span>
      {!outline && <><button type="button" onClick={() => setZoom(Math.max(.6, zoom - .2))} aria-label="Zoom out">−</button>
      <button type="button" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
      <button type="button" onClick={() => setZoom(Math.min(1.6, zoom + .2))} aria-label="Zoom in">+</button></>}
    </div>
    <div className="wf-split">
      <div className="wf-viewport" ref={canvas} role="group" aria-label={graph.slug + " · " + workflowCount(nodes.length, "step")}
        aria-describedby={marker + "-legend"}>
        {outline && <ol className="wf-outline">{nodes.map(({ node, index: i, ports }) =>
          <li key={node.id}>
            <button type="button" data-node-index={i} tabIndex={selected.index === i ? 0 : -1}
              onKeyDown={event => move(event, i)} aria-current={current === node.id ? "step" : undefined} aria-pressed={selected.index === i}
              onClick={() => setIndex(i)}>{node.id} · {node.type}{visited.has(node.id) && " · executed"}</button>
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
              aria-label={node.id + " " + (i === 0 ? "Entry" : i + 1) + " · " + node.type + (visited.has(node.id) ? ", executed" : "")
                + ". " + ports.map(edge => edge.port + " to " + (edge.to ?? "exit " + edge.exit)).join(", ")}
              aria-current={current === node.id ? "step" : undefined} onKeyDown={event => move(event, i)}>
              <span>{visited.has(node.id) ? "◆ " : ""}{node.id}{" "}</span>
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
      <section className="wf-detail" aria-label="Node inspector">
        <small role="status">{selected.node.id} · step {selected.index + 1} of {nodes.length} · {workflowCount(visits.length, "visit")} on this page</small>
        <h3>{selected.node.id}</h3>
        <p>{selected.node.type} · {selected.node.timeoutMs / 1000}s timeout</p>
        {selected.ports.map(edge => <div key={edge.port}>
          {used.has(selected.node.id + ":" + edge.port) && <strong>Taken ×{used.get(selected.node.id + ":" + edge.port)} · </strong>}
          <code>{edge.port}</code> → {edge.to
            ? <button type="button" onClick={() => focus(positions.get(edge.to!)!)}>{edge.to}</button>
            : "Exit " + edge.exit}
        </div>)}
        {visits.map(group => <div key={group[0]!.seq}>
          {group[0]!.iteration && <h4>Iteration {group[0]!.iteration}</h4>}
          {group.map(step => <ReceiptDisclosure key={step.seq} step={step} summary={<>
            Step {step.seq} · {step.status} · {step.port ?? "No port"}
            {step.attempt && " · Attempt " + step.attempt}
            {step.recovered ? " · " + step.recovered + " failures collected" : ""}
          </>}>
            {openStep && <button type="button" onClick={() => openStep(step.seq)}>Show receipt #{step.seq}</button>}
            <WorkflowStepDetails step={step} />
          </ReceiptDisclosure>)}
        </div>)}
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
