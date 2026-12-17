import { useCallback, useEffect, useMemo, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { savingsPresets } from "@pwragent/shared/automation-savings";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type {
  WorkflowDesktopRequest, WorkflowPreview, WorkflowReceipt, WorkflowRunInfo, WorkflowValues,
} from "@pwragent/shared/workflow-setup";
import { Select } from "../../components/Select";
import { useNavigationQueryResource } from "../../lib/useNavigationQueryResource";
import type { DesktopApi } from "../../lib/desktop-api";
import { SetupForm, TriggerForm } from "./WorkflowForms";
import { WorkflowInspector } from "./WorkflowInspector";
import "./workflows.css";

type Request = NonNullable<DesktopApi["workflow"]>;
type Entry = Pick<WorkflowGraph, "id" | "slug" | "version"> & { builtin?: boolean };
const sections = ["Definition", "Setup", "Triggers", "Runs", "Savings", "Versions"] as const;
type Section = typeof sections[number];
const money = (micros: number) => "$" + (micros / 1e6).toFixed(4);
const message = (error: unknown) => error instanceof Error ? error.message : "Workflow request failed";

export function WorkflowBrowser({ desktopApi, request, threads }: {
  desktopApi: DesktopApi; request: Request; threads: NavigationThreadSummary[];
}) {
  const [filter, setFilter] = useState("");
  const inventory = useNavigationQueryResource({
    desktopApi, active: true,
    request: desktopApi.getNavigationQueryPage ? {
      protocol: 2, consumer: "settings", query: { kind: "messaging-threads", agentOnly: true, filter }, pageSize: 100,
    } : undefined,
  });
  const page = inventory.state?.page;
  const [catalog, setCatalog] = useState<Entry[]>([]);
  const [error, setError] = useState("");
  const [slug, setSlug] = useState("");
  const [actorKey, setActorKey] = useState("");
  const [generation, refresh] = useState(0);
  const agents = useMemo(() => (desktopApi.getNavigationQueryPage
    ? (page?.entries ?? []).map(({ row }) => row) : threads).flatMap(t => t.agent && !t.federation
    ? [{ label: t.agent.name + " · " + t.source + " · " + t.id.slice(-8), value: buildThreadIdentityKey(t.source, t.id),
      actor: { backend: t.source, threadId: t.id } }] : []), [threads, page, desktopApi]);
  const agent = agents.find(a => a.value === actorKey) ?? (!actorKey && agents.length === 1 ? agents[0] : undefined);
  useEffect(() => {
    let current = true;
    void request({ operation: "workflow_list", args: {} }).then(result => {
      if (current) { setCatalog(result as Entry[]); setError(""); }
    }).catch(e => { if (current) setError(message(e)); });
    return () => { current = false; };
  }, [generation, request]);
  const entry = catalog.find(item => item.slug === slug) ?? catalog[0];
  return <section className="wf" aria-label="Workflow browser">
    <div className="wf-tools">
      <Select aria-label="Workflow definition" value={entry?.slug ?? ""} onChange={setSlug}
        options={catalog.map(item => ({ value: item.slug, label: item.slug + " · v" + item.version }))} />
      {(filter || page?.nextCursor) && <input type="search" aria-label="Find local Agent"
        value={filter} onChange={e => setFilter(e.target.value)} placeholder="Find Agent" />}
      <Select aria-label="Run as Agent" value={agent?.value ?? ""} placeholder="Choose a local Agent"
        options={agents} onChange={setActorKey} />
      <button type="button" onClick={() => { void inventory.refresh(); refresh(v => v + 1); }}>Refresh</button>
    </div>
    {inventory.state?.error && <p role="alert">{inventory.state.error}</p>}
    {error && <p role="alert">{error}</p>}
    {entry && <WorkflowView key={entry.slug + ":" + agent?.value} entry={entry} actor={agent?.actor}
      request={request} generation={generation} />}
  </section>;
}

function WorkflowView({ entry, actor, request, generation }: {
  entry: Entry; actor: WorkflowDesktopRequest["actor"]; request: Request; generation: number;
}) {
  const [section, setSection] = useState<Section>("Definition");
  const [graph, setGraph] = useState<WorkflowGraph>();
  const [versions, setVersions] = useState<number[]>([]);
  const [previous, setPrevious] = useState<WorkflowGraph>();
  const [setup, setSetup] = useState<WorkflowPreview>();
  const [runs, setRuns] = useState<WorkflowRunInfo[]>([]);
  const [runId, setRunId] = useState("");
  const [receipt, setReceipt] = useState<WorkflowReceipt>();
  const [baseline, setBaseline] = useState("regular");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, reload] = useState(0);
  const { slug, version } = entry;
  const [pinned, setPinned] = useState<WorkflowGraph>();
  const call = useCallback((operation: WorkflowDesktopRequest["operation"], args: WorkflowValues) =>
    request({ operation, args, actor }), [request, actor]);

  useEffect(() => {
    let current = true;
    setError("");
    void Promise.all([call("workflow_get", { slug, version }), call("workflow_versions", { slug })]).then(([g, list]) => {
      if (!current) return;
      setGraph(g as WorkflowGraph);
      setVersions(list as number[]);
    }).catch(e => { if (current) setError(message(e)); });
    if (actor) void Promise.all([
      call("workflow_setup", { slug, version, action: "read" }), call("workflow_runs", { slug }),
    ]).then(([s, result]) => {
      if (!current) return;
      setSetup(s as WorkflowPreview);
      setRuns((result as WorkflowReceipt).runs);
    }).catch(e => {
      if (current) { setError(message(e)); setSetup(undefined); setRuns([]); }
    });
    return () => { current = false; };
  }, [generation, revision, slug, version, actor, call]);

  const id = runId || runs[0]?.id;
  useEffect(() => {
    let current = true;
    setReceipt(undefined);
    setPinned(undefined);
    if (id && actor && (section === "Runs" || section === "Savings")) void (async () => {
      const detail = await call("workflow_runs", { slug, runId: id, baseline }) as WorkflowReceipt;
      const run = detail.runs[0];
      if (!run || !current) return;
      const definition = await call("workflow_get", { slug, version: run.version }) as WorkflowGraph;
      if (current) { setReceipt(detail); setPinned(definition); }
    })().catch(e => { if (current) setError(message(e)); });
    return () => { current = false; };
  }, [id, generation, revision, section, slug, baseline, actor, call]);

  async function save(args: WorkflowValues) {
    setBusy(true);
    setError("");
    try {
      const saved = await call("workflow_setup", { slug, version, ...args }) as WorkflowPreview;
      if (args.action !== "preview") setSetup(saved);
      return saved;
    } catch (e) {
      setError(message(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  async function control(operation: "workflow_trigger" | "workflow_cancel" | "workflow_retry", args: WorkflowValues) {
    setBusy(true);
    setError("");
    try {
      const result = await call(operation, args) as WorkflowRunInfo;
      if (result.id) setRunId(result.id);
      setSection("Runs");
      reload(v => v + 1);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  const run = receipt?.runs[0];
  const spend = receipt?.spend;
  // Keep drafts mounted across refresh, but never submit an old form against
  // a new definition while the graph and setup requests are in flight.
  const form = setup && { setup, save, busy: busy || setup.version !== version || graph?.version !== version };
  if (!graph) return <p role="status">{error || "Loading workflow…"}</p>;
  return <>
    <header><h2>{slug}</h2>
      <small>v{graph.version} · {entry.builtin ? "Built-in" : "Agent-authored"} · {graph.nodes.length} nodes · {graph.edges.length} edges
        {" · "}{graph.limits.maxIterations} iterations · {graph.limits.maxStepsPerRun} steps
        {graph.limits.maxCostUsd !== undefined && " · $" + graph.limits.maxCostUsd + " limit"}</small>
    </header>
    <div className="wf-tabs">
      {sections.map(label => <button type="button" key={label} aria-pressed={section === label}
        onClick={() => setSection(label)}>{label}</button>)}
    </div>
    {error && <p role="alert">{error}</p>}
    {!form && !error && section !== "Definition" && section !== "Versions" && <p>Choose a local full-access Agent to continue.</p>}
    {section === "Definition" && <>
      {setup && !setup.availability.scriptPins && graph.nodes.some(node =>
        node.type === "script" && node.pin || node.type === "foreach" && node.action.type === "script" && node.action.pin)
        && <p role="alert">This owner cannot execute pinned script revisions.</p>}
      <WorkflowInspector key={graph.version} graph={graph} />
    </>}
    {setup?.version === version && setup.priorBinding && <div className="wf-tools">
      <strong>Automatic trigger still runs v{setup.activeVersion}.</strong>
      <button type="button" disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          const ref = { slug, version: setup.activeVersion };
          const old = await call("workflow_setup", { ...ref, action: "read" }) as WorkflowPreview;
          await call("workflow_setup", { ...ref, action: "bind", revision: setup.revision,
            binding: { ...old.binding, enabled: false } });
          reload(v => v + 1);
        } catch (e) { setError(message(e)); } finally { setBusy(false); }
      }}>Pause v{setup.activeVersion}</button>
    </div>}
    {form && <div hidden={section !== "Setup"}><SetupForm {...form} /></div>}
    {form && <div hidden={section !== "Triggers"}><TriggerForm {...form} graph={graph}
      run={input => void control("workflow_trigger", { slug, version, input, setupRevision: form.setup.revision })} /></div>}
    {section === "Versions" && <>
      <h3>Compare with v{graph.version}</h3>
      <div className="wf-tools">{versions.map(v => <button key={v} type="button"
        onClick={() => void call("workflow_get", { slug, version: v }).then(g => setPrevious(g as WorkflowGraph))
          .catch(e => setError(message(e)))}>v{v}</button>)}</div>
      {previous && <>
        <p>v{previous.version} → v{graph.version} · Changed fields</p>
        {(["setup", "inputs", "limits", "nodes", "edges"] as const).map(key =>
          JSON.stringify(previous[key]) === JSON.stringify(graph[key]) ? null : <details key={key}>
            <summary>{key}</summary>
            <div className="wf-compare"><pre>{JSON.stringify(previous[key] ?? {}, null, 2)}</pre>
              <pre>{JSON.stringify(graph[key] ?? {}, null, 2)}</pre></div></details>)}
        <WorkflowInspector key={previous.version} graph={previous} />
      </>}
      {setup && <><h3>Agent setup history</h3>
        {setup.history.map(row => <p key={row.revision}>Revision {row.revision} · v{row.version} · {row.action}
          {" · "}{new Date(row.at).toLocaleString()}</p>)}</>}
    </>}
    {form && (section === "Runs" || section === "Savings") && <>
      {!runs.length && <p>No runs for this Agent.</p>}
      {!!runs.length && <div className="wf-tools"><Select aria-label="Workflow run" value={id ?? ""} onChange={setRunId}
        options={runs.map(r => ({ value: r.id, label: r.id.slice(0, 8) + " · v" + r.version + " · " + r.status }))} />
        {section === "Savings" && <Select aria-label="Savings baseline" value={baseline} onChange={setBaseline}
          options={savingsPresets.map(value => ({ label: value, value }))} />}
        {run && ["failed", "cancelled"].includes(run.status) && <button type="button" disabled={busy}
          onClick={() => void control("workflow_retry", { runId: id })}>Retry from entry</button>}
        {run && ["waiting", "approval", "running"].includes(run.status) && <button type="button" disabled={busy}
          onClick={() => void control("workflow_cancel", { runId: id })}>Cancel run</button>}
      </div>}
      {run && <p>{run.source ?? "Unknown source"} · Setup {run.setupRevision ?? "unavailable"} · {run.status}
        {run.exit && " · " + run.exit} {run.error} {run.retryOf && " · Retry of " + run.retryOf}</p>}
      {section === "Savings" && run && (spend ? <>
        <h3>{money(spend.saved)} estimated savings</h3>
        <p>Measured {money(spend.measured)} · Estimated spend {money(spend.estimated)} · Reserved {money(run.micros)}</p>
        <p>Based on the selected run’s retained ledger receipts. The baseline changes estimated savings only.</p>
      </> : <p>No spend receipts available. Reserved {money(run.micros)}.</p>)}
      {section === "Runs" && pinned && receipt && <>
        <WorkflowInspector graph={pinned} steps={receipt.steps} />
        <h3>Step receipts · last 100</h3>
        <p>Event values and free text are redacted. Costs exclude unpriced usage.</p>
        {[...(receipt.steps ?? [])].reverse().map(step => <div key={step.seq} className="wf-step">
          <strong>#{step.seq} {step.slug} / {step.node} · {step.status} {step.port && "→ " + step.port}</strong>
          {!!step.recovered && <strong> · {step.recovered} recovered failure{step.recovered === 1 ? "" : "s"}</strong>}
          <small>{new Date(step.started).toLocaleString()} · Input {step.inputShape ?? "unavailable"}
            {" · Output "}{step.outputShape ?? "unavailable"} · Reserved {money(step.micros)}</small>
          {step.accounting?.map((a, i) => <small key={i}>Measured {money(a.measuredMicros)}
            {" · Estimated "}{money(a.estimatedMicros)} {a.turn && " · Child " + a.turn.threadId + " / " + a.turn.turnId}</small>)}
        </div>)}
      </>}
    </>}
  </>;
}
