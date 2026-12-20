import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { savingsPresets } from "@pwragent/shared/automation-savings";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type {
  WorkflowDesktopRequest, WorkflowPreview, WorkflowPrRun, WorkflowReceipt, WorkflowRunInfo, WorkflowRunPreview, WorkflowValues,
} from "@pwragent/shared/workflow-setup";
import { Select } from "../../components/Select";
import { useNavigationQueryResource } from "../../lib/useNavigationQueryResource";
import type { DesktopApi } from "../../lib/desktop-api";
import { SetupForm, TriggerForm } from "./WorkflowForms";
import { WorkflowRunPlan } from "./WorkflowRunPlan";
import { ScriptStepHistory } from "../scripts/ScriptStepHistory";
import { WorkflowInspector, workflowCount } from "./WorkflowInspector";
import { WorkflowCatalog, WorkflowCopy, stockEvent, type WorkflowEntry, type WorkflowTarget } from "./WorkflowCatalog";
import { WorkflowStepDetails, TurnLink, WorkflowTask, stepMode, type TaskRequest } from "./WorkflowStepDetails";
import { ReceiptDisclosure } from "./ReceiptDisclosure";
import { Identity, ReceiptAction, ReceiptNavigation, RunIdentity, RunLinks, type OpenTurn } from "./WorkflowReceiptLinks";
import { linkedRun, readRunPage, type ReceiptStep } from "./receipt-links";
import type { WorkflowDestination, WorkflowSetupTarget } from "./workflow-navigation";
import { WorkflowWebhook, type EndpointRequest } from "./WorkflowWebhook";
import { WorkflowRead } from "./workflow-draft";
import type { WorkflowProjects } from "./WorkflowProjects";
import { WorkflowEditor, WorkflowChanges } from "./WorkflowEditor";
import { WorkflowCreation } from "./WorkflowCreation";
import "./workflows.css";

type Request = NonNullable<DesktopApi["workflow"]>;
type StepAccounting = NonNullable<NonNullable<WorkflowReceipt["steps"]>[number]["accounting"]>[number];

const sections = ["Definition", "Setup", "Triggers", "Runs", "Savings", "Versions"] as const;
type Section = typeof sections[number];
const money = (micros: number) => "$" + (micros / 1e6).toFixed(micros > 0 && micros < 100 ? 6 : 4);
const cacheSavings = (micros?: number) => micros == null ? "unavailable" : money(micros);
const message = (error: unknown) => error instanceof Error ? error.message : "Workflow request failed";

function waitReason(node: WorkflowGraph["nodes"][number] | undefined, fallback: string) {
  return node?.type === "wait" ? node.when.replaceAll("_", " ") + " · " + node.id : fallback;
}

function StepCost({ charge, request }: { charge: StepAccounting; request?: TaskRequest }) {
  const { requested, turn } = charge;
  const routed = requested?.effective;
  const model = requested && [requested.backend, requested.model, requested.reasoningEffort].filter(Boolean).join(" / ");
  const source = requested && [
    requested.template && "Template " + requested.template, requested.selector && "Selector " + requested.selector,
  ].filter(Boolean).join(" · ");
  return <div>
    <small>Measured {charge.estimatedMicros && !charge.measuredMicros ? "unpriced" : money(charge.measuredMicros)}
      {" · Estimated "}{money(charge.estimatedMicros)}
      {" · Prompt cache savings "}{cacheSavings(charge.promptCacheSavedMicros)}
    </small>
    {turn && !charge.taskId && <TurnLink turn={turn} />}
    {charge.itemIndex !== undefined && <small>Item {charge.itemIndex + 1}</small>}
    {requested?.scriptRevision && <Identity label="Requested script revision" value={requested.scriptRevision} />}
    {requested?.renderedSha256 && <Identity label="Rendered prompt digest" value={requested.renderedSha256} />}
    {charge.taskId && <WorkflowTask charge={charge} request={request} />}
    <ScriptStepHistory steps={charge.scriptSteps} />
    {source && <small>{source}</small>}
    {model && <small>Requested · {model}</small>}
    {routed && <small>Routed · {[routed.backend, routed.model, routed.reasoningEffort].filter(Boolean).join(" / ")}
      {!!routed.skipped?.length && " · Skipped " + routed.skipped.join(", ")}</small>}
  </div>;
}

function prFilterLabel(prKey: string) {
  return prKey.replace(/^.*\/([^/]+)#(\d+)$/, "#$2 · $1");
}

export function WorkflowBrowser({ desktopApi, heldDestination, onLockedChange, request, threads, directories, project, onOpenPrompts, onOpenAgent, onOpenTurn, onOpenFactory, prKey, headSha, setupTarget }: WorkflowProjects & {
  setupTarget?: WorkflowSetupTarget;
  heldDestination?: WorkflowDestination;
  onLockedChange?: (locked: boolean) => void;
  headSha?: string;
  onOpenTurn?: OpenTurn;
  onOpenFactory?: (prKey: string) => void;
  prKey?: string;
  onOpenAgent?: (actor: NonNullable<WorkflowDesktopRequest["actor"]>) => void;
  request: Request; threads: NavigationThreadSummary[]; onOpenPrompts?: (section: "saved-prompts-stock" | "model-selectors") => void;
}) {
  const [links, setLinks] = useState<WorkflowPrRun[]>();
  const [linkError, setLinkError] = useState(false);
  const [navigation, navigate] = useState(0);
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
  // Pin the mounted definition across catalog refreshes while any tab has edits.
  const [draftEntry, setDraftEntry] = useState<WorkflowEntry>();
  const [creating, setCreating] = useState<WorkflowDesktopRequest["actor"]>();
  const locked = !!draftEntry || !!creating;
  useEffect(() => onLockedChange?.(locked), [locked, onLockedChange]);
  const [actorKey, setActorKey] = useState("");
  const [runActor, setRunActor] = useState<WorkflowDesktopRequest["actor"]>();
  const [setupRoute, setSetupRoute] = useState<WorkflowSetupTarget>();
  const applied = useRef<WorkflowSetupTarget | undefined>(undefined);
  useEffect(() => {
    if (!setupTarget || applied.current === setupTarget || locked) return;
    applied.current = setupTarget;
    setSetupRoute(setupTarget);
    setActorKey(buildThreadIdentityKey(setupTarget.actor.backend, setupTarget.actor.threadId));
    navigate(value => value + 1);
    open({ action: "use", slug: setupTarget.slug });
  }, [setupTarget, locked]);
  const [generation, refresh] = useState(0);
  const inventoryAgents = useMemo(() => (desktopApi.getNavigationQueryPage
    ? (page?.entries ?? []).map(({ row }) => row) : threads).flatMap(t => t.agent && !t.federation
    ? [{ label: t.agent.name + " · " + t.source + " · " + t.id.slice(-8), value: buildThreadIdentityKey(t.source, t.id),
      actor: { backend: t.source, threadId: t.id } }] : []), [threads, page, desktopApi]);
  const agents = [...inventoryAgents];
  // A revoked or paged-away Agent must not unmount another tab's draft.
  // Reads and actions still have to pass owner authorization.
  const linked = [setupRoute?.actor, runActor].find(actor => actor && buildThreadIdentityKey(actor.backend, actor.threadId) === actorKey);
  if (linked && !agents.some(option => option.value === actorKey)) {
    agents.push({ label: "Agent · " + linked.backend + " · " + linked.threadId.slice(-8), actor: linked, value: actorKey });
  }
  // Only the first PR read of this visit may choose a run. A catalog
  // refresh must not move the operator back from a manually selected run.
  const initialLookup = useRef(true);
  const previousLinks = useRef<WorkflowPrRun[] | undefined>(undefined);
  useEffect(() => {
    if (!prKey) return;
    let current = true;
    void request({ operation: "workflow_pr_runs", args: { prKey } }).then(result => {
      if (!current) return;
      const rows = result as WorkflowPrRun[];
      setLinkError(false);
      setLinks(rows);
      const link = linkedRun(rows, headSha);
      const select = initialLookup.current;
      initialLookup.current = false;
      if (select && link) {
        setRunActor(link.actor);
        setActorKey(buildThreadIdentityKey(link.actor.backend, link.actor.threadId));
        open({ action: "inspect", slug: link.slug, runId: link.id });
      }
    }, () => {
      if (current) { initialLookup.current = false; setLinks([]); setLinkError(true); }
    });
    return () => { current = false; };
  }, [prKey, headSha, request, generation]);
  useEffect(() => {
    if (locked || linkError || !links) return;
    const id = target?.runId;
    if (id && previousLinks.current?.some(row => row.id === id) && !links.some(row => row.id === id)) {
      open(undefined);
      setRunActor(undefined);
    }
    previousLinks.current = links;
  }, [links, locked, linkError, target?.runId]);
  const selectedAgent = agents.find(a => a.value === actorKey) ?? (!actorKey && agents.length === 1 ? agents[0] : undefined);
  // Inventory changes must not remount an editor or transfer a draft to
  // another implicit single-Agent selection.
  const [draftAgent, setDraftAgent] = useState<typeof selectedAgent>();
  const creationKey = creating && buildThreadIdentityKey(creating.backend, creating.threadId);
  const agent = creationKey ? agents.find(a => a.value === creationKey) : draftEntry ? draftAgent : selectedAgent;
  const markDraft = useCallback((next?: WorkflowEntry) => {
    setDraftEntry(next);
    setDraftAgent(previous => next ? previous ?? agent : undefined);
  }, [agent]);
  const mode = (desktopApi.getNavigationQueryPage ? (page?.entries ?? []).map(({ row }) => row) : threads)
    .find(t => !t.federation && t.id === agent?.actor.threadId && t.source === agent?.actor.backend)?.executionMode;
  const allowed = !!agent && agents.some(option => option.value === agent.value) && (!mode || mode === "full-access");
  useEffect(() => {
    void catalogRead.load(request({ operation: "workflow_list", args: {} }), result => {
      setCatalog(result as WorkflowEntry[]);
      setError("");
    }, e => setError(message(e)));
    return () => catalogRead.invalidate();
  }, [generation, request, catalogRead]);
  const latest = catalog?.find(item => item.slug === target?.slug);
  const requestedVersion = target?.action === "use" && target.slug === setupRoute?.slug
    && actorKey === buildThreadIdentityKey(setupRoute.actor.backend, setupRoute.actor.threadId) ? setupRoute.version : undefined;
  const entry = useMemo(() => draftEntry ?? (latest && requestedVersion !== undefined
    ? { ...latest, version: requestedVersion } : latest), [draftEntry, latest, requestedVersion]);
  const newer = draftEntry && latest && latest.version > draftEntry.version ? latest : undefined;
  const published = (graph: WorkflowGraph) => {
    catalogRead.invalidate();
    if (creationKey) setActorKey(creationKey);
    setCreating(undefined);
    markDraft(undefined);
    setCatalog(items => [...(items ?? []).filter(item => item.slug !== graph.slug),
      { slug: graph.slug, version: graph.version, id: graph.id }]);
    open({ slug: graph.slug, action: "inspect", event: target?.event ?? (target && stockEvent(target.slug)) });
  };
  if (prKey && !links && !linkError && !error) return <p role="status">Loading pull request runs…</p>;
  const pendingName = heldDestination
    ? heldDestination.prKey ? prFilterLabel(heldDestination.prKey) : heldDestination.setup?.slug ?? "Workflows"
    : setupTarget && applied.current !== setupTarget ? setupTarget.slug : undefined;
  return <section className="wf" aria-label="Workflow browser">
    {locked && pendingName && <p role="status">Save or discard the current edits to open {pendingName}.</p>}
    {target && catalog && !entry && <p role="alert">This workflow is unavailable.</p>}
    {prKey && <div className="wf-tools">
      <span title={prKey}>{prFilterLabel(prKey)} · {workflowCount(links?.length ?? 0, "run")}</span>
      {draftEntry && <span>Save or discard edits to switch runs.</span>}
      {linkError && <span role="alert">Couldn’t load pull request runs. Refresh to try again.</span>}
      {headSha && <Identity label="PR rail head" value={headSha} />}
      {!!links?.length && !target && <span>Choose an exact run to inspect.</span>}
      {links?.length ? <Select aria-label="Pull request workflow run" disabled={locked}
        value={links.some(row => row.id === target?.runId) ? target?.runId ?? "" : ""} placeholder="Open a run"
        options={links.map(link => ({ value: link.id, label: link.slug + " · v" + link.version + " · " + link.status + " · " + (link.headSha ?? "No head") + " · " + link.id }))}
        onChange={id => {
          const link = links.find(row => row.id === id)!;
          setRunActor(link.actor);
          setActorKey(buildThreadIdentityKey(link.actor.backend, link.actor.threadId));
          navigate(value => value + 1);
          open({ action: "inspect", slug: link.slug, runId: id });
        }} /> : !linkError && <span role="status">{links ? "No accessible workflow runs for this pull request." : "Loading runs…"}</span>}
    </div>}
    <div className="wf-tools">
      {target && <button type="button" disabled={locked} onClick={() => { setSetupRoute(undefined); open(undefined); }}>All templates</button>}
      <Select aria-label="Workflow definition" disabled={locked} placeholder="Browse workflows" value={entry?.slug ?? ""}
        onChange={slug => { setSetupRoute(undefined); open({ slug, action: "inspect" }); }}
        options={(catalog ?? []).map(item => ({ value: item.slug, label: item.slug + " · v" + (item.slug === entry?.slug ? entry.version : item.version) }))} />
      {(filter || page?.nextCursor) && <input type="search" disabled={locked} aria-label="Find local Agent"
        value={filter} onChange={e => setFilter(e.target.value)} placeholder="Find Agent" />}
      <Select aria-label="Run as Agent" disabled={locked} value={agent?.value ?? ""} placeholder="Choose a local Agent"
        options={agents} onChange={key => {
          setActorKey(key);
          if (target?.runId) open({ ...target, runId: undefined });
        }} />
      <button type="button" onClick={() => {
        // A changed Agent list can replace an implicit single-Agent selection.
        if (!locked) void inventory.refresh();
        refresh(v => v + 1);
      }}>Refresh</button>
    </div>
    {draftEntry && <div className="wf-tools">
      {newer ? <>
        <span>Your edits are on v{draftEntry.version}. A newer version is available.</span>
        <button type="button" onClick={() => { setSetupRoute(undefined); markDraft(undefined); }}>Discard edits and open v{newer.version}</button>
      </> : <small>Save or discard edits before changing workflows or Agents.</small>}
    </div>}
    {inventory.state?.error && <p role="alert">{inventory.state.error}</p>}
    {error && <p role="alert">{error}</p>}
    {project && <small>New triggers start with this project · {project}</small>}
    {!catalog && !error && <p role="status">Loading workflows…</p>}
    {catalog && !entry && !prKey && !creating && <div className="wf-tools">
      <button type="button" className="wf-primary" disabled={!allowed} onClick={() => setCreating(agent?.actor)}>New workflow</button>
      {!allowed && <small>Choose a local full-access Agent to create workflows.</small>}
    </div>}
    {creating && catalog && <WorkflowCreation actor={creating} catalog={catalog} request={request} desktopApi={desktopApi}
      allowed={allowed && agent?.actor.threadId === creating.threadId && agent.actor.backend === creating.backend}
      cancel={() => setCreating(undefined)} published={published} />}
    {catalog && !creating && !entry && <WorkflowCatalog key={agent?.value} catalog={catalog} canCopy={allowed}
      actor={agent?.actor} request={request} project={project} open={open} />}
    {catalog && !creating && entry && target && <WorkflowView catalog={catalog} allowed={allowed} key={entry.slug + ":" + entry.version + ":" + agent?.value + ":" + navigation}
      prKey={prKey} headSha={headSha} onOpenTurn={onOpenTurn} onOpenFactory={onOpenFactory}
      changeRun={id => open(active => active === target ? { ...target, runId: id } : active)}
      entry={entry} setDraftEntry={markDraft} actor={agent?.actor} agentName={agent?.label} target={target}
      projects={{ desktopApi, directories, project }} onOpenPrompts={onOpenPrompts}
      onOpenAgent={agent && onOpenAgent ? () => onOpenAgent(agent.actor) : undefined}
      request={request} generation={generation} published={published} />}
  </section>;
}

function WorkflowView({
  catalog, entry, setDraftEntry, allowed, actor, agentName, request, generation, target, projects, published, onOpenPrompts, onOpenAgent, onOpenTurn, onOpenFactory, prKey, headSha, changeRun,
}: {
  onOpenTurn?: OpenTurn;
  onOpenFactory?: (prKey: string) => void;
  prKey?: string;
  headSha?: string;
  allowed: boolean;
  changeRun: (id: string) => void;
  setDraftEntry: (entry?: WorkflowEntry) => void;
  onOpenAgent?: () => void;
  catalog: WorkflowEntry[]; entry: WorkflowEntry; actor: WorkflowDesktopRequest["actor"]; agentName?: string; request: Request; generation: number;
  target: WorkflowTarget; projects: WorkflowProjects; published: (graph: WorkflowGraph) => void; onOpenPrompts?: (section: "saved-prompts-stock" | "model-selectors") => void;
}) {
  const [section, setSection] = useState<Section>(target.runId ? "Runs" : target.action === "use" ? "Setup"
    : target.action === "triggers" ? "Triggers" : "Definition");
  const [graph, setGraph] = useState<WorkflowGraph>();
  const [copying, setCopying] = useState(target.action === "copy");
  const [editing, setEditing] = useState<string>();
  const [setupDirty, setSetupDirty] = useState(false);
  const [triggerDirty, setTriggerDirty] = useState(false);
  const formDirty = setupDirty || triggerDirty;
  const dirty = !!editing || (!!graph && !!actor && copying) || formDirty;
  useEffect(() => setDraftEntry(dirty ? entry : undefined), [dirty, entry, setDraftEntry]);
  const [setupRead] = useState(() => new WorkflowRead());
  const [compareRead] = useState(() => new WorkflowRead());
  const [publishRead] = useState(() => new WorkflowRead());
  useEffect(() => () => publishRead.invalidate(), [publishRead]);
  const [versions, setVersions] = useState<number[]>([]);
  const [previous, setPrevious] = useState<WorkflowGraph>();
  const [setup, setSetup] = useState<WorkflowPreview>();
  const [runs, setRuns] = useState<WorkflowRunInfo[]>([]);
  const runId = target.runId;
  const [jump, setJump] = useState<{ node: string; graph?: WorkflowGraph }>();
  const [pages, setPages] = useState<number[]>([]);
  const [reveal, setReveal] = useState<number>();
  const ledger = useRef<HTMLDivElement>(null);
  const beforeSeq = pages.at(-1);
  function selectRun(id: string) {
    setJump(undefined);
    setPages([]);
    setReveal(undefined);
    changeRun(id);
  }
  const [page, setPage] = useState<{ receipt: WorkflowReceipt; graph: WorkflowGraph; cursor?: number }>();
  const [pageError, setPageError] = useState(false);
  const [paging, setPaging] = useState(false);
  const [baseline, setBaseline] = useState("regular");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, reload] = useState(0);
  const { slug, version } = entry;
  const receipt = page?.receipt;
  const pinned = page?.graph;
  const stepNodes = useMemo(() => new Map(pinned?.nodes.map(node => [node.id, node])), [pinned]);
  const requestTask: TaskRequest = (operation, taskId) =>
    request({ operation, actor, args: { taskId } });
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
      const result = g as WorkflowGraph;
      if (result.slug !== slug || result.version !== version) throw new Error("The selected workflow version is unavailable.");
      setGraph(result);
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

  // A trigger or retry can return before the run list contains the new ID.
  const id = runId || runs[0]?.id;
  // Refresh can advance the implicit latest run without going through selectRun.
  // Clear the prior run's cursor before starting any reads for the new ID.
  const [selectedId, setSelectedId] = useState(id);
  if (selectedId !== id) {
    setSelectedId(id);
    setJump(undefined);
    setPages([]);
    setReveal(undefined);
    setPage(undefined);
  }
  useEffect(() => {
    let current = true;
    setPageError(false);
    if (id && threadId && (section === "Runs" || section === "Savings")) {
      setPaging(true);
      void readRunPage(id, slug,
        call("workflow_runs", { slug, runId: id, baseline, ...(beforeSeq && { beforeSeq }) }),
        version => call("workflow_get", { slug, version }), () => current,
      ).then(result => {
        if (current && result) setPage({ ...result, cursor: beforeSeq });
      }).catch(() => {
        if (current) { setPage(undefined); setPageError(true); }
      }).finally(() => { if (current) setPaging(false); });
    } else setPage(undefined);
    return () => { current = false; };
  }, [id, generation, revision, section, slug, baseline, threadId, call, beforeSeq]);

  function openStep(seq: number) {
    if (paging || !Number.isSafeInteger(seq) || seq < 1 || seq > 10000) return;
    setSection("Runs");
    if (!receipt?.steps?.some(step => step.seq === seq)) {
      // Start directly at the target. A child may have hundreds of pages
      // between it and the call site. No walking the graph or fetching gaps.
      setPages([seq + 1]);
    }
    setReveal(seq);
  }

  useEffect(() => {
    if (!reveal || paging || page?.cursor !== beforeSeq || !ledger.current) return;
    const row = ledger.current.querySelector<HTMLDetailsElement>('[data-step="' + reveal + '"]');
    if (row) {
      row.open = true;
      row.querySelector("summary")?.focus();
    } else setError("The requested step is unavailable.");
    setReveal(undefined);
  }, [page, reveal, paging, beforeSeq]);

  async function authorize() {
    if (!id || await call("workflow_receipt_check", { runId: id }) !== true) throw new Error("Run unavailable");
  }

  async function childGraph(step: ReceiptStep) {
    await authorize();
    const result = await call("workflow_get", { slug: step.slug, version: step.version }) as WorkflowGraph;
    if (result.slug !== step.slug || result.version !== step.version || !result.nodes.some(n => n.id === step.node)) {
      throw new Error("Child definition unavailable");
    }
    return () => setJump({ graph: result, node: step.node });
  }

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
      setError(args.triggers ? "Event rules were declined. Check the inputs and permissions, then refresh if setup changed." : message(e));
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
      if (result.id) selectRun(result.id);
      setSection("Runs");
      reload(v => v + 1);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  async function publish(operation: "workflow_copy" | "workflow_upsert" | "workflow_patch_node", args: WorkflowValues) {
    if (!allowed || busy) return;
    setBusy(true);
    setError("");
    // Finishing a copy in the background must not navigate away from the
    // workflow or Agent the operator has since selected.
    await publishRead.load(call(operation, args), result => published(result as WorkflowGraph),
      e => setError(message(e)));
    setBusy(false);
  }

  const run = receipt?.runs[0]?.id === id ? receipt?.runs[0] : undefined;
  const eventOnly = run?.source === "inbound_message" || run?.source === "event";
  const options = runs.map(item => {
    const r = run?.id === item.id ? run : item;
    return { value: r.id, label: (r.source ?? "Run") + " · " + r.status + " · v" + r.version + " · " + r.id };
  });
  if (id && !runs.some(r => r.id === id)) {
    options.unshift({ value: id, label: (run?.status ?? "Selected run") + " · " + id });
  }
  const proposal = run && receipt?.proposal;
  const spend = receipt?.spend;
  // Keep drafts mounted across refresh, but never submit an old form against
  // a new definition while the graph and setup requests are in flight.
  const endpoint: EndpointRequest = action => call("workflow_event_endpoint", { action }) as ReturnType<EndpointRequest>;
  const form = setup && { setup, save, busy: busy || setup.version !== version || graph?.version !== version };
  if (!graph) return <p role="status">{error || "Loading workflow…"}</p>;
  return <>
    <header><h2>{slug}</h2>
      <small>v{graph.version} · {entry.builtin ? "Built-in · read-only" : "Custom"}
        {" · "}{workflowCount(graph.nodes.length, "node")} · {workflowCount(graph.edges.length, "edge")}
        {" · "}{workflowCount(graph.limits.maxIterations, "iteration")} · {workflowCount(graph.limits.maxStepsPerRun, "step")}
        {graph.limits.maxCostUsd !== undefined && " · $" + graph.limits.maxCostUsd + " limit"}</small>
    </header>
    {!allowed && <p>Choose a local full-access Agent above to copy, edit or set up a workflow.</p>}
    {copying && <WorkflowCopy catalog={catalog} graph={graph} busy={busy} blocked={!allowed || formDirty || !!editing} cancel={() => setCopying(false)}
      copy={newSlug => void publish("workflow_copy", { slug, version, newSlug, newId: newSlug })} />}
    <div className="wf-tabs">
      {sections.map(label => <button type="button" key={label} aria-pressed={section === label}
        onClick={() => setSection(label)}>{label}</button>)}
    </div>
    {(setupDirty || triggerDirty || editing) && <small>
      Unsaved changes in {[editing && "Definition", setupDirty && "Setup", triggerDirty && "Triggers"].filter(Boolean).join(", ")}
    </small>}
    {error && <p role="alert">{error}</p>}
    {!form && actor && !error && section !== "Definition" && section !== "Versions" && <p role="status">Loading Agent settings…</p>}
    {section === "Definition" && !editing && <>
      <div className="wf-tools">
        <button type="button" className="wf-primary" onClick={() => setSection("Setup")}>{entry.builtin ? "Use template" : "Set up"}</button>
        {!copying && <button type="button" disabled={!allowed} onClick={() => setCopying(true)}>{entry.builtin ? "Copy template" : "Copy workflow"}</button>}
        {!entry.builtin && <button type="button" disabled={!allowed || busy || copying} onClick={() => setEditing(graph.nodes[0]!.id)}>Edit graph</button>}
      </div>
      {!entry.builtin && <details>
        <summary>Customize with an Agent</summary>
        <p>Tell your Agent which steps to change in <code>{slug}</code> v{version}. Ask it to validate the graph
          and save a new version. Refresh here to compare versions before moving the trigger.</p>
        {onOpenAgent && <button type="button" disabled={busy || dirty} onClick={onOpenAgent}>Open Agent thread</button>}
        {onOpenAgent && dirty && <p>Save or discard edits before opening the Agent thread.</p>}
      </details>}
      {setup && !setup.availability.scriptPins && graph.nodes.some(node =>
        node.type === "script" && node.pin || node.type === "foreach" && node.action.type === "script" && node.action.pin)
        && <p role="alert">This owner cannot execute pinned script revisions.</p>}
      <WorkflowInspector key={graph.version} graph={graph}
        editNode={!entry.builtin && allowed && !busy && !copying ? setEditing : undefined} />
    </>}
    {editing && !entry.builtin && <div hidden={section !== "Definition"}>
      {formDirty && <p>Save or discard changes in Setup and Triggers before publishing a version.</p>}
      <WorkflowEditor graph={graph} initialNode={editing} busy={busy} catalog={catalog}
        tasksAvailable={setup?.availability.tasks} validate={value => call("workflow_validate", { graph: value })}
        source={allowed && actor && projects.desktopApi.scriptWorkbench ? { api: projects.desktopApi.scriptWorkbench, actor } : undefined}
        blockSave={!allowed || formDirty || copying || graph.version !== version || !catalog.some(item =>
          item.id === entry.id && item.slug === slug && item.version === version)}
        cancel={() => setEditing(undefined)} publish={publish} />
    </div>}
    {setup?.version === version && setup.priorBinding && <div className="wf-tools">
      <strong>Automatic trigger still runs v{setup.activeVersion}.</strong>
      <button type="button" onClick={() => setSection(setup.priorForge ? "Setup" : "Triggers")}>Move trigger to v{version}</button>
      <button type="button" disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          const ref = { slug, version: setup.activeVersion };
          const old = await call("workflow_setup", { ...ref, action: "read" }) as WorkflowPreview;
          await call("workflow_setup", old.triggers?.length
            ? { ...ref, action: "pause_all", revision: setup.revision }
            : { ...ref, action: "bind", revision: setup.revision, binding: { ...old.binding, enabled: false } });
          reload(v => v + 1);
        } catch (e) { setError(message(e)); } finally { setBusy(false); }
      }}>Pause v{setup.activeVersion}</button>
    </div>}
    {form && <div hidden={section !== "Setup"}>
      {stockEvent(graph.slug) && !form.setup.availability.forge && <p>Pull request events are unavailable on this owner.</p>}
      <SetupForm {...form} onOpenAgent={onOpenAgent} graph={graph} projects={projects} agentName={agentName} suggestedEvent={target.event}
        onOpenPrompts={onOpenPrompts} otherDraft={triggerDirty || copying || !!editing} onDirty={setSetupDirty} />
    </div>}
    {form && section === "Triggers" && <WorkflowRunPlan key={generation + ":" + form.setup.revision}
      graph={graph} agentName={agentName} revision={form.setup.revision} busy={form.busy}
      load={() => call("workflow_run_preview", { slug, version, setupRevision: form.setup.revision }) as Promise<WorkflowRunPreview>} />}
    {!form && actor && error && section === "Triggers" && <WorkflowWebhook request={endpoint} agent={agentName} revokeOnly />}
    {form && <div hidden={section !== "Triggers"}><TriggerForm {...form} graph={graph}
      agentName={agentName} visible={section === "Triggers"} endpoint={endpoint}
      onDirty={setTriggerDirty} run={input => void control("workflow_trigger", { slug, version, input, setupRevision: form.setup.revision })} /></div>}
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
      {pageError && id && <div role="alert">
        <Identity label="Run ID" value={id} />
        This receipt is unavailable. Check the owner and run ID.
        <button type="button" onClick={() => reload(value => value + 1)}>Retry receipt</button>
      </div>}
      {!id && <p>No runs for this Agent.</p>}
      {id && <div className="wf-tools"><Select aria-label="Workflow run" value={id} onChange={selectRun} options={options} />
        {section === "Savings" && <Select aria-label="Savings baseline" value={baseline} onChange={setBaseline}
          options={savingsPresets.map(value => ({ label: value[0]!.toUpperCase() + value.slice(1), value }))} />}
        {run && !eventOnly && ["failed", "cancelled"].includes(run.status) && <button type="button" disabled={busy}
          onClick={() => void control("workflow_retry", { runId: id, from: run.failedStepRetry ? "failed_step" : "entry" })}>
          {run.failedStepRetry ? "Retry " + run.node : "Rerun from entry"}
        </button>}
        {run && ["waiting", "approval", "running"].includes(run.status) && <button type="button" disabled={busy}
          onClick={() => void control("workflow_cancel", { runId: id })}>Cancel run</button>}
      </div>}
      {run && actor && <ReceiptNavigation.Provider value={{
        actor, runId: run.id, openRun: selectRun, openStep, openTurn: dirty ? undefined : onOpenTurn,
        prompt: projects.desktopApi.factoryPrompt,
        authorize,
      }}>
      <RunLinks run={run} onOpenFactory={run.prKey === prKey ? undefined : onOpenFactory} headSha={run.prKey === prKey ? headSha : undefined} />
      {receipt?.retries?.map(child => <RunIdentity key={child.id} label={"Retry · " + child.status} id={child.id} />)}
      {run && <p>{run.source ?? "Unknown source"} · v{run.version} · Setup {run.setupRevision ?? "unavailable"} · {run.status}
        {" · "}{run.node} · {workflowCount(run.count, "step")}
        {run.exit && " · " + run.exit}
        {run.retryFrom && (run.retryFrom === "entry" ? " · From entry" : " · From failed step")}</p>}
      {run?.error && run.error !== "maxIterations" && <p role="alert">{run.error}</p>}
      {run && eventOnly && ["failed", "cancelled"].includes(run.status) && <p>
        A new matching {run.source === "event" ? "event" : "message"} starts a new run. Manual replay is unavailable.
      </p>}
      {run?.completion && <><h3>Completion</h3><pre>{run.completion}</pre></>}
      {proposal && <><h3>Proposal</h3><pre>{proposal}</pre></>}
      {run.status === "waiting" && <p>Waiting for {waitReason(run.activeChild ? undefined : stepNodes.get(run.node), run.activeChild?.node ?? run.node)}</p>}
      {run.status === "approval" && <p>Waiting for approval at {run.node}</p>}
      {run.status === "cancelled" && <p>Stopped by cancellation at {run.node}</p>}
      {run?.activeChild && <p>Running sub-workflow · {run.activeChild.slug} v{run.activeChild.version} · {run.activeChild.node}</p>}
      {run && !eventOnly && ["failed", "cancelled"].includes(run.status) && <p>
        {run.failedStepRetry ? "Retry reuses completed steps and resumes at " + run.node + "."
          : "Rerunning from entry may repeat earlier effects."}
        {" "}The pinned version is used. The owner can refuse an unsafe retry.
      </p>}
      {run && spend && <p>
        Measured spend · {spend.estimated && !spend.measured ? "unpriced" : money(spend.measured)}
        {" · Prompt cache savings · "}{cacheSavings(spend.promptCacheSavedMicros)}
        {" · Estimated spend · "}{money(spend.estimated)} · Child costs included once
      </p>}
      {run && !spend && <p>No spend receipts available.</p>}
      {run && <p title="The cap uses estimates. Managed conflict runs update them as prices arrive.">Cost cap usage · {money(run.micros)}</p>}
      {section === "Savings" && run && spend && <>
        <h3>{money(spend.saved)} modeled savings</h3>
        <p>Only modeled savings change with the baseline. Spend already reflects reported cache discounts.</p>
      </>}
      {section === "Runs" && run && pinned && receipt && <>
        {run.version !== version && <p>This run stays on v{run.version}. The latest definition is v{version}.</p>}
        {run.error === "maxIterations" && <p role="alert">Iteration limit reached. Check the loop and its limit in Definition before retrying.</p>}
        {jump?.graph && <div className="wf-tools">
          <strong>{jump.graph.slug} · v{jump.graph.version}</strong>
          <button type="button" onClick={() => setJump({ node: run.rootNode ?? run.node })}>Return to root graph</button>
        </div>}
        <WorkflowInspector key={run.id + ":" + (jump?.graph?.slug ?? pinned.slug)} graph={jump?.graph ?? pinned}
          steps={receipt.steps} current={jump?.graph ? undefined : run.activeChild ? run.rootNode : run.node} jump={jump}
          focusCurrent={target.runId === run.id && !pages.length} openStep={openStep} />
        <div className="wf-tools">
          <h3>Step receipts</h3>
          {!!receipt.steps?.length && <span>#{receipt.steps.at(-1)!.seq}–#{receipt.steps[0]!.seq}</span>}
          <button type="button" aria-disabled={paging || receipt.beforeSeq === undefined} onClick={() => {
            if (paging || receipt.beforeSeq === undefined) return;
            setJump(undefined);
            setPages([...pages, receipt.beforeSeq]);
          }}>Earlier steps</button>
          <button type="button" aria-disabled={paging || !pages.length} onClick={() => {
            if (paging || !pages.length) return;
            setJump(undefined);
            setPages(pages.slice(0, -1));
          }}>Later steps</button>
        </div>
        {!!receipt.steps?.length && <small>Step text is redacted. Unpriced usage is excluded.</small>}
        <div ref={ledger} key={run.id}>
        {[...(receipt.steps ?? [])].reverse().map((step: ReceiptStep) => <ReceiptDisclosure key={step.seq} step={step} timeline summary={<>
          <strong>#{step.seq} {step.slug} / {step.node} · {step.status} {step.port && "→ " + step.port}</strong>
          {!!step.recovered && <strong> · {step.recovered} recovered failure{step.recovered === 1 ? "" : "s"}</strong>}
          {step.slug === pinned.slug && step.version === pinned.version && <span> · {stepMode(stepNodes.get(step.node))}</span>}
          {step.attempt && <span> · Attempt {step.attempt}</span>}
          {step.iteration !== undefined && <span> · iteration {step.iteration}</span>}
          </>}>
          <small>{new Date(step.started).toLocaleString()} · Reserved {money(step.micros)}</small>
          {step.deadline !== undefined && <small>Deadline {new Date(step.deadline).toLocaleString()}</small>}
          {step.slug === pinned.slug && step.version === pinned.version
            ? <button type="button" onClick={() => setJump({ node: step.node })}>Show in graph</button>
            : <ReceiptAction label="Show child graph" resolve={() => childGraph(step)} />}
          <WorkflowStepDetails step={step} />
          {step.accounting?.map((charge, i) => <StepCost key={charge.taskId ?? i} charge={charge} request={setup?.availability.tasks ? requestTask : undefined} />)}
        </ReceiptDisclosure>)}
        </div>
      </>}
      </ReceiptNavigation.Provider>}
    </>}
  </>;
}
