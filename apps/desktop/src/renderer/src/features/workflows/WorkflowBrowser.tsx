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
import { WorkflowCatalog, WorkflowCopy, stockEvent, type WorkflowEntry, type WorkflowTarget } from "./WorkflowCatalog";
import { WorkflowRead } from "./workflow-draft";
import type { WorkflowProjects } from "./WorkflowProjects";
import { WorkflowEditor, WorkflowChanges } from "./WorkflowEditor";
import "./workflows.css";

type Request = NonNullable<DesktopApi["workflow"]>;

const sections = ["Definition", "Setup", "Triggers", "Runs", "Savings", "Versions"] as const;
type Section = typeof sections[number];
const money = (micros: number) => "$" + (micros / 1e6).toFixed(4);
const message = (error: unknown) => error instanceof Error ? error.message : "Workflow request failed";

export function WorkflowBrowser({ desktopApi, request, threads, directories, project, onOpenPrompts, onOpenAgent }: WorkflowProjects & {
  onOpenAgent?: (actor: NonNullable<WorkflowDesktopRequest["actor"]>) => void;
  request: Request; threads: NavigationThreadSummary[]; onOpenPrompts?: (section: "saved-prompts-stock" | "model-selectors") => void;
}) {
  const [filter, setFilter] = useState("");
  const inventory = useNavigationQueryResource({
    desktopApi, active: true,
    request: desktopApi.getNavigationQueryPage ? {
      protocol: 2, consumer: "settings", query: { kind: "messaging-threads", agentOnly: true, filter }, pageSize: 100,
    } : undefined,
  });
  const page = inventory.state?.page;
  const [catalog, setCatalog] = useState<WorkflowEntry[]>();
  const [catalogRead] = useState(() => new WorkflowRead());
  const [error, setError] = useState("");
  const [target, open] = useState<WorkflowTarget>();
  const [actorKey, setActorKey] = useState("");
  const [generation, refresh] = useState(0);
  const agents = useMemo(() => (desktopApi.getNavigationQueryPage
    ? (page?.entries ?? []).map(({ row }) => row) : threads).flatMap(t => t.agent && !t.federation
    ? [{ label: t.agent.name + " · " + t.source + " · " + t.id.slice(-8), value: buildThreadIdentityKey(t.source, t.id),
      actor: { backend: t.source, threadId: t.id } }] : []), [threads, page, desktopApi]);
  const agent = agents.find(a => a.value === actorKey) ?? (!actorKey && agents.length === 1 ? agents[0] : undefined);
  useEffect(() => {
    void catalogRead.load(request({ operation: "workflow_list", args: {} }), result => {
      setCatalog(result as WorkflowEntry[]);
      setError("");
    }, e => setError(message(e)));
    return () => catalogRead.invalidate();
  }, [generation, request, catalogRead]);
  const entry = catalog?.find(item => item.slug === target?.slug);
  const published = (graph: WorkflowGraph) => {
    catalogRead.invalidate();
    setCatalog(items => [...(items ?? []).filter(item => item.slug !== graph.slug),
      { slug: graph.slug, version: graph.version, id: graph.id }]);
    open({ slug: graph.slug, action: "inspect", event: target?.event ?? (target && stockEvent(target.slug)) });
  };
  return <section className="wf" aria-label="Workflow browser">
    <div className="wf-tools">
      {target && <button type="button" onClick={() => open(undefined)}>All templates</button>}
      <Select aria-label="Workflow definition" placeholder="Browse workflows" value={entry?.slug ?? ""}
        onChange={slug => open({ slug, action: "inspect" })}
        options={(catalog ?? []).map(item => ({ value: item.slug, label: item.slug + " · v" + item.version }))} />
      {(filter || page?.nextCursor) && <input type="search" aria-label="Find local Agent"
        value={filter} onChange={e => setFilter(e.target.value)} placeholder="Find Agent" />}
      <Select aria-label="Run as Agent" value={agent?.value ?? ""} placeholder="Choose a local Agent"
        options={agents} onChange={setActorKey} />
      <button type="button" onClick={() => { void inventory.refresh(); refresh(v => v + 1); }}>Refresh</button>
    </div>
    {inventory.state?.error && <p role="alert">{inventory.state.error}</p>}
    {error && <p role="alert">{error}</p>}
    {project && <small>New triggers start with this project · {project}</small>}
    {!catalog && !error && <p role="status">Loading workflows…</p>}
    {catalog && !entry && <WorkflowCatalog key={agent?.value} catalog={catalog}
      actor={agent?.actor} request={request} project={project} open={open} />}
    {catalog && entry && target && <WorkflowView catalog={catalog} key={entry.slug + ":" + entry.version + ":" + agent?.value}
      entry={entry} actor={agent?.actor} agentName={agent?.label} target={target}
      projects={{ desktopApi, directories, project }} onOpenPrompts={onOpenPrompts}
      onOpenAgent={agent && onOpenAgent ? () => onOpenAgent(agent.actor) : undefined}
      request={request} generation={generation} published={published} />}
  </section>;
}

function WorkflowView({ catalog, entry, actor, agentName, request, generation, target, projects, published, onOpenPrompts, onOpenAgent }: {
  onOpenAgent?: () => void;
  catalog: WorkflowEntry[]; entry: WorkflowEntry; actor: WorkflowDesktopRequest["actor"]; agentName?: string; request: Request; generation: number;
  target: WorkflowTarget; projects: WorkflowProjects; published: (graph: WorkflowGraph) => void; onOpenPrompts?: (section: "saved-prompts-stock" | "model-selectors") => void;
}) {
  const [section, setSection] = useState<Section>(target.action === "use" ? "Setup" : "Definition");
  const [copying, setCopying] = useState(target.action === "copy");
  const [editing, setEditing] = useState<string>();
  const [setupRead] = useState(() => new WorkflowRead());
  const [compareRead] = useState(() => new WorkflowRead());
  const [publishRead] = useState(() => new WorkflowRead());
  useEffect(() => () => publishRead.invalidate(), [publishRead]);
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
  const backend = actor?.backend;
  const threadId = actor?.threadId;
  const call = useCallback((operation: WorkflowDesktopRequest["operation"], args: WorkflowValues) =>
    request({ operation, args, actor: backend && threadId ? { backend, threadId } : undefined }),
  [request, backend, threadId]);

  useEffect(() => {
    let current = true;
    setError("");
    void Promise.all([call("workflow_get", { slug, version }), call("workflow_versions", { slug })]).then(([g, list]) => {
      if (!current) return;
      setGraph(g as WorkflowGraph);
      setVersions(list as number[]);
    }).catch(e => { if (current) setError(message(e)); });
    if (threadId) {
      void setupRead.load(call("workflow_setup", { slug, version, action: "read" }),
        result => setSetup(result as WorkflowPreview), e => setError(message(e)));
      void call("workflow_runs", { slug }).then(result => {
        if (current) setRuns((result as WorkflowReceipt).runs);
      }).catch(e => { if (current) setError(message(e)); });
    }
    return () => { current = false; setupRead.invalidate(); };
  }, [generation, revision, slug, version, threadId, call, setupRead]);

  const id = runs.find(run => run.id === runId)?.id ?? runs[0]?.id;
  useEffect(() => {
    let current = true;
    setReceipt(undefined);
    setPinned(undefined);
    if (id && threadId && (section === "Runs" || section === "Savings")) void (async () => {
      const detail = await call("workflow_runs", { slug, runId: id, baseline }) as WorkflowReceipt;
      const run = detail.runs[0];
      if (!run || !current) return;
      const definition = await call("workflow_get", { slug, version: run.version }) as WorkflowGraph;
      if (current) { setReceipt(detail); setPinned(definition); }
    })().catch(e => { if (current) setError(message(e)); });
    return () => { current = false; };
  }, [id, generation, revision, section, slug, baseline, threadId, call]);

  async function save(args: WorkflowValues) {
    setBusy(true);
    setError("");
    try {
      const saved = await call("workflow_setup", { slug, version, ...args }) as WorkflowPreview;
      if (args.action !== "preview") {
        setupRead.invalidate();
        setSetup(saved);
      }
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

  async function publish(operation: "workflow_copy" | "workflow_upsert" | "workflow_patch_node", args: WorkflowValues) {
    setBusy(true);
    setError("");
    // Finishing a copy in the background must not navigate away from the
    // workflow or Agent the operator has since selected.
    await publishRead.load(call(operation, args), result => published(result as WorkflowGraph),
      e => setError(message(e)));
    setBusy(false);
  }

  const run = receipt?.runs[0]?.id === id ? receipt?.runs[0] : undefined;
  const proposal = run && receipt?.proposal;
  const spend = receipt?.spend;
  // Keep drafts mounted across refresh, but never submit an old form against
  // a new definition while the graph and setup requests are in flight.
  const form = setup && { setup, save, busy: busy || setup.version !== version || graph?.version !== version };
  if (!graph) return <p role="status">{error || "Loading workflow…"}</p>;
  return <>
    <header><h2>{slug}</h2>
      <small>v{graph.version} · {entry.builtin ? "Built-in · read-only" : "Custom"} · {graph.nodes.length} nodes · {graph.edges.length} edges
        {" · "}{graph.limits.maxIterations} iterations · {graph.limits.maxStepsPerRun} steps
        {graph.limits.maxCostUsd !== undefined && " · $" + graph.limits.maxCostUsd + " limit"}</small>
    </header>
    {!actor && <p>Choose a local full-access Agent above to copy, edit or set up a workflow.</p>}
    {copying && <WorkflowCopy catalog={catalog} graph={graph} busy={busy || !actor} cancel={() => setCopying(false)}
      copy={newSlug => void publish("workflow_copy", { slug, version, newSlug, newId: newSlug })} />}
    <div className="wf-tabs">
      {sections.map(label => <button type="button" key={label} aria-pressed={section === label}
        onClick={() => setSection(label)}>{label}</button>)}
    </div>
    {error && <p role="alert">{error}</p>}
    {!form && actor && !error && section !== "Definition" && section !== "Versions" && <p role="status">Loading Agent settings…</p>}
    {section === "Definition" && !editing && <>
      <div className="wf-tools">
        <button type="button" className="wf-primary" onClick={() => setSection("Setup")}>{entry.builtin ? "Use template" : "Set up"}</button>
        {!copying && <button type="button" onClick={() => setCopying(true)}>{entry.builtin ? "Copy template" : "Copy workflow"}</button>}
        {!entry.builtin && <button type="button" disabled={!actor || busy} onClick={() => setEditing(graph.nodes[0]!.id)}>Edit graph</button>}
      </div>
      {!entry.builtin && <details>
        <summary>Customize with an Agent</summary>
        <p>Tell your Agent which steps to change in <code>{slug}</code> v{version}. Ask it to validate the graph
          and save a new version. Refresh here to compare versions before moving the trigger.</p>
        {onOpenAgent && <button type="button" disabled={busy} onClick={onOpenAgent}>Open Agent thread</button>}
      </details>}
      {setup && !setup.availability.scriptPins && graph.nodes.some(node =>
        node.type === "script" && node.pin || node.type === "foreach" && node.action.type === "script" && node.action.pin)
        && <p role="alert">This owner cannot execute pinned script revisions.</p>}
      <WorkflowInspector key={graph.version} graph={graph}
        editNode={!entry.builtin && actor && !busy ? setEditing : undefined} />
    </>}
    {editing && !entry.builtin && <div hidden={section !== "Definition"}>
      <WorkflowEditor graph={graph} initialNode={editing} busy={busy} cancel={() => setEditing(undefined)} publish={publish} />
    </div>}
    {setup?.version === version && setup.priorBinding && <div className="wf-tools">
      <strong>Automatic trigger still runs v{setup.activeVersion}.</strong>
      <button type="button" onClick={() => setSection("Setup")}>Move trigger to v{version}</button>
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
    {form && <div hidden={section !== "Setup"}>
      <SetupForm {...form} graph={graph} projects={projects} agentName={agentName} suggestedEvent={target.event}
        onOpenPrompts={onOpenPrompts} />
    </div>}
    {form && <div hidden={section !== "Triggers"}><TriggerForm {...form} graph={graph}
      run={input => void control("workflow_trigger", { slug, version, input, setupRevision: form.setup.revision })} /></div>}
    {section === "Versions" && <>
      <h3>Compare with v{graph.version}</h3>
      <div className="wf-tools">{versions.map(v => <button key={v} type="button"
        aria-pressed={previous?.version === v} onClick={() => {
          setPrevious(undefined);
          void compareRead.load(call("workflow_get", { slug, version: v }),
            g => setPrevious(g as WorkflowGraph), e => setError(message(e)));
        }}>v{v}</button>)}</div>
      {previous && <>
        <WorkflowChanges before={previous} after={graph} />
        <WorkflowInspector key={previous.version} graph={previous} />
      </>}
      {setup && <><h3>Agent setup history</h3>
        {setup.history.map(row => <p key={row.revision}>Revision {row.revision} · v{row.version} · {row.action}
          {" · "}{new Date(row.at).toLocaleString()}</p>)}</>}
    </>}
    {form && (section === "Runs" || section === "Savings") && <>
      {!runs.length && <p>No runs for this Agent.</p>}
      {!!runs.length && <div className="wf-tools"><Select aria-label="Workflow run" value={id ?? ""} onChange={setRunId}
        options={runs.map(r => ({ value: r.id, label: (r.source ?? "Run") + " · " + r.status
          + " · v" + r.version + " · " + r.id.slice(0, 8) }))} />
        {section === "Savings" && <Select aria-label="Savings baseline" value={baseline} onChange={setBaseline}
          options={savingsPresets.map(value => ({ label: value, value }))} />}
        {run && ["failed", "cancelled"].includes(run.status) && <button type="button" disabled={busy}
          onClick={() => void control("workflow_retry", { runId: id, from: run.failedStepRetry ? "failed_step" : "entry" })}>
          {run.failedStepRetry ? "Retry " + run.node : "Rerun from entry"}
        </button>}
        {run && ["waiting", "approval", "running"].includes(run.status) && <button type="button" disabled={busy}
          onClick={() => void control("workflow_cancel", { runId: id })}>Cancel run</button>}
      </div>}
      {run && <p>{run.source ?? "Unknown source"} · v{run.version} · Setup {run.setupRevision ?? "unavailable"} · {run.status}
        {" · "}{run.node} · {run.count} steps · {money(run.micros)} reserved
        {run.exit && " · " + run.exit} {run.error} {run.retryOf && " · Retry of " + run.retryOf}
        {run.retryFrom && (run.retryFrom === "entry" ? " · From entry" : " · From failed step")}</p>}
      {run?.completion && <><h3>Completion</h3><pre>{run.completion}</pre></>}
      {proposal && <><h3>Proposal</h3><pre>{proposal}</pre></>}
      {run?.activeChild && <p>Active child · {run.activeChild.slug} v{run.activeChild.version} · {run.activeChild.node}</p>}
      {run && ["failed", "cancelled"].includes(run.status) && <p>
        {run.failedStepRetry ? "Retry reuses completed steps and resumes at " + run.node + "."
          : "Rerunning from entry may repeat earlier effects."}
        {" "}The pinned version is used. The owner can refuse an unsafe retry.
      </p>}
      {section === "Savings" && run && (spend ? <>
        <h3>{money(spend.saved)} estimated savings</h3>
        <p>Measured {money(spend.measured)} · Estimated spend {money(spend.estimated)} · Reserved {money(run.micros)}</p>
        <p>Based on the selected run’s retained ledger receipts. The baseline changes estimated savings only.</p>
      </> : <p>No spend receipts available. Reserved {money(run.micros)}.</p>)}
      {section === "Runs" && run && pinned && receipt && <>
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
