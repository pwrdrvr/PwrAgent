import { useEffect, useMemo, useRef, useState } from "react";
import type { ScriptSummary } from "@pwragent/shared/script-workbench";
import type { WorkflowGraph, WorkflowNode } from "@pwragent/shared/workflow-graph";
import type { WorkflowValues } from "@pwragent/shared/workflow-setup";
import type { WorkflowEntry } from "./WorkflowCatalog";
import { WorkflowChanges } from "./WorkflowChanges";
import { Choice, Numeric, TextField, WorkflowReferences } from "./WorkflowFields";
import { WorkflowInspector } from "./WorkflowInspector";
import { GraphSettings, update } from "./WorkflowSchemas";
import { InsertStep, ReplaceStep, Routes, StepOutline } from "./WorkflowRoutes";
import type { ScriptSource, ScriptContext } from "./WorkflowScriptFields";
import { WorkflowStepForm } from "./WorkflowStepForm";
import {
  changeStep, equal, insertStep, kinds, publication, referenceOptions, removeStep, validateDraft, type Edge,
} from "./workflow-authoring";
import { WorkflowRead } from "./workflow-draft";
import "./workflow-editor.css";

export { WorkflowChanges };

type Snapshot = { working: WorkflowGraph; selected: string };
type EditorProps = {
  graph: WorkflowGraph; initialNode: string; busy: boolean; blockSave: boolean;
  slug?: string; rename?: (v: string) => void;
  catalog: WorkflowEntry[]; source?: ScriptSource; creating?: boolean; tasksAvailable?: boolean;
  cancel: () => void;
  validate: (graph: WorkflowGraph) => Promise<unknown>;
  publish: (operation: "workflow_upsert" | "workflow_patch_node", args: WorkflowValues) => Promise<void>;
};

function useGraphHistory(graph: WorkflowGraph, initialNode: string) {
  const [current, setCurrent] = useState<Snapshot>({ working: graph, selected: initialNode });
  const [past, setPast] = useState<Snapshot[]>([]);
  const [future, setFuture] = useState<Snapshot[]>([]);
  return {
    ...current,
    select: (selected: string) => setCurrent({ ...current, selected }),
    apply: (working: WorkflowGraph, selected = current.selected) => {
      setPast([...past.slice(-49), current]);
      setFuture([]);
      setCurrent({ working, selected });
    },
    undo: past.length ? () => {
      setFuture([current, ...future]);
      setCurrent(past.at(-1)!);
      setPast(past.slice(0, -1));
    } : undefined,
    redo: future.length ? () => {
      setPast([...past, current]);
      setCurrent(future[0]!);
      setFuture(future.slice(1));
    } : undefined,
  };
}

function Validation({ graph, validate }: Pick<EditorProps, "graph" | "validate">) {
  const [read] = useState(() => new WorkflowRead());
  const [result, setResult] = useState<{ graph: WorkflowGraph; message: string; failed?: boolean }>();
  useEffect(() => () => read.invalidate(), [read, graph]);
  const active = result?.graph === graph ? result : undefined;
  return <>
    <button type="button" disabled={active?.message === "Checking…"} onClick={() => {
      setResult({ graph, message: "Checking…" });
      void read.load(validate(graph), () => setResult({ graph, message: "Owner validated definition" }),
        error => setResult({ graph, failed: true, message: error instanceof Error ? error.message : "Validation failed" }));
    }}>Validate with owner</button>
    {active && <span role={active.failed ? "alert" : "status"}>{active.message}</span>}
  </>;
}

function StepFields({ node, graph, change, source, catalog }: {
  node: WorkflowNode; graph: WorkflowGraph; change: (node: WorkflowNode) => void;
  source?: ScriptContext; catalog: WorkflowEntry[];
}) {
  const [collision, setCollision] = useState(false);
  const references = useMemo(() => {
    let options: string[] | undefined;
    return () => options ??= referenceOptions(graph, node);
  }, [graph, node]);
  return <>
    <h3>{kinds[node.type]} · {node.id}</h3>
    <div className="wf-controls">
      <TextField label="Step ID" value={node.id} change={id => {
        const duplicate = graph.nodes.some(n => n !== node && n.id === id);
        setCollision(duplicate);
        if (!duplicate) change({ ...node, id });
      }} />
      <TextField label="Output alias" value={node.alias ?? ""} change={alias => change(update(node, { alias: alias || undefined }))} />
      <Numeric label="Timeout (ms)" min={1} max={604800000} value={node.timeoutMs}
        change={timeoutMs => change({ ...node, timeoutMs })} />
    </div>
    {collision && <small role="alert">Step IDs must be unique.</small>}
    {node.alias && <small>Use <code>$aliases.{node.alias}</code> in arguments or prompt variables.</small>}
    <details>
      <summary>Data references</summary>
      <small>Use paths without $ in match, validation and item fields. An alias must run on every path to its consumer.</small>
      <p>{["$input", ...Object.entries(graph.inputs).map(([key, type]) => "$input." + key + ":" + type),
        ...Object.keys(graph.setup ?? {}).map(key => "$setup." + key),
        ...graph.nodes.filter(n => n !== node && n.alias).map(n => "$aliases." + n.alias)].join(" · ")}</p>
    </details>
    <WorkflowReferences.Provider value={references}>
      <WorkflowStepForm node={node} context={{ graph, source, catalog }} change={change} />
    </WorkflowReferences.Provider>
    <ReplaceStep node={node} change={change} />
  </>;
}

function hasInvalidNumber(value: unknown): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  return !!value && typeof value === "object" && Object.values(value).some(hasInvalidNumber);
}

export function WorkflowEditor({ graph, initialNode, busy, blockSave, cancel, publish, catalog,
  source, creating, validate, tasksAvailable, slug, rename }: EditorProps) {
  const { working, selected, apply, select, undo, redo } = useGraphHistory(graph, initialNode);
  const [addition, setAddition] = useState<Edge>();
  const [json, setJson] = useState<string>();
  const [confirm, setConfirm] = useState<"json" | "draft">();
  const [preview, setPreview] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const focusEditor = useRef(false);
  const edit = () => root.current?.querySelector<HTMLInputElement>('[aria-label="Step ID"]')?.focus();
  useEffect(() => {
    if (addition) root.current?.querySelector<HTMLButtonElement>('[aria-label="Step type"]')?.focus();
    else if (focusEditor.current) edit();
    focusEditor.current = !!addition;
  }, [addition, selected, preview, json]);
  const node = working.nodes.find(item => item.id === selected) ?? working.nodes[0]!;
  const definition = useMemo(() => slug === undefined ? working : { ...working, id: slug, slug }, [working, slug]);
  const [picks, setPicks] = useState(() => new Map<string, ScriptSummary>());
  const { candidate, error } = useMemo(() => validateDraft(definition, json, tasksAvailable, picks),
    [definition, json, tasksAvailable, picks]);
  const next = useMemo(() => candidate && { ...candidate, version: creating ? 1 : graph.version + 1 },
    [candidate, graph.version, creating]);
  const changed = creating || !equal(candidate, graph);
  const invalidNumber = hasInvalidNumber(working);
  const modifiedJson = json !== undefined && json !== JSON.stringify(definition, null, 2);
  const locked = busy || !!addition;
  const canSave = !locked && !blockSave && changed && !!next && !confirm;
  function save() {
    if (!canSave || !next) return;
    if (creating) return publish("workflow_upsert", { graph: next });
    const request = publication(graph, next);
    return publish(request.operation, request.args);
  }
  function discardJson() {
    if (modifiedJson && confirm !== "json") { setConfirm("json"); return; }
    setConfirm(undefined);
    setJson(undefined);
  }
  return <div ref={root} className="wf-form wf-editor">
    <h3>{creating ? "New workflow · v1" : "Edit graph · v" + graph.version + " → v" + (graph.version + 1)}</h3>
    <small>{creating ? "Saving creates the definition. Set up the Agent and triggers separately."
      : "Saving creates a new version. Existing runs and triggers stay on their original version."}</small>
    <fieldset disabled={busy}>
      <legend>Steps and routes</legend>
      {rename && <TextField label="Workflow slug" disabled={json !== undefined} value={slug ?? ""} change={rename} />}
      <div className="wf-tools">
        <button type="button" className="wf-primary" disabled={!canSave} onClick={() => void save()}>
          {creating ? "Create workflow" : "Save version"}
        </button>
        {!addition && !confirm && <button type="button" onClick={() => {
          if (!equal(working, graph) || modifiedJson) setConfirm("draft");
          else cancel();
        }}>Cancel editing</button>}
        {confirm && <>
          <strong>Discard unsaved {confirm === "json" ? "JSON edits" : "draft"}?</strong>
          <button type="button" onClick={confirm === "json" ? discardJson : cancel}>Discard changes</button>
          <button type="button" onClick={() => setConfirm(undefined)}>Keep editing</button>
        </>}
        {json === undefined && !addition && <>
          <button type="button" disabled={!undo} onClick={undo}>Undo</button>
          <button type="button" disabled={!redo} onClick={redo}>Redo</button>
          <button type="button" disabled={invalidNumber} onClick={() => setJson(JSON.stringify(definition, null, 2))}>Advanced graph JSON</button>
        </>}
      </div>
      {error && <p role="alert">{invalidNumber ? "Complete the numeric fields before saving or switching to JSON." : error}</p>}
      {next && !addition && <div className="wf-tools">
        <span>{next.nodes.length} steps · {next.edges.length} routes · {changed ? "Valid graph" : "No changes"}</span>
        <Validation graph={next} validate={validate} />
        <button type="button" aria-pressed={preview} onClick={() => setPreview(!preview)}>Graph preview</button>
      </div>}
      {preview && next && !addition && <WorkflowInspector graph={next} current={node.id}
        editNode={json !== undefined ? undefined : id => { focusEditor.current = true; select(id); setPreview(false); }} />}
      {addition ? <InsertStep graph={working} edge={addition} insert={added => {
        apply(insertStep(working, addition, added), added.id);
        setAddition(undefined);
      }} cancel={() => setAddition(undefined)} /> : json !== undefined ? <>
        <p>Keep the ID, slug and version unchanged. Review the changes below before applying.</p>
        <textarea aria-label="Graph JSON" rows={16} value={json} onChange={event => setJson(event.target.value)} />
        <button type="button" disabled={!candidate} onClick={() => {
          if (!candidate) return;
          if (!equal(definition, candidate)) apply(candidate, candidate.nodes.some(n => n.id === node.id) ? node.id : candidate.nodes[0]!.id);
          focusEditor.current = true;
          setJson(undefined);
          setConfirm(undefined);
        }}>Apply to draft</button>
        <button type="button" onClick={discardJson}>Discard JSON edits</button>
        {creating && candidate && modifiedJson && <WorkflowChanges before={definition} after={candidate} />}
      </> : <>
        <GraphSettings graph={working} change={apply} />
        <div className="wf-draft">
          <div>
            <Choice label="Edit node" value={node.id} change={select}
              options={Object.fromEntries(working.nodes.map(n => [n.id, n.id + " · " + n.type]))} />
            <StepOutline graph={working} select={select} selected={node.id} edit={edit} />
          </div>
          <div className="wf-inspect" key={working.nodes.indexOf(node)}>
            <StepFields graph={working} node={node} catalog={catalog}
              source={source && { ...source, picks, remember: item => setPicks(last => new Map(last).set(item.revision, item)) }}
              change={after => apply(changeStep(working, node, after), after.id)} />
            <Routes key={node.id} graph={working} node={node} select={select}
              route={(edge, next) => apply({ ...working, edges: working.edges.map(item => item === edge ? next : item) })}
              add={setAddition}
              remove={edge => {
                focusEditor.current = true;
                apply(removeStep(working, node.id, edge), edge.to ?? working.nodes[0]!.id);
              }} />
          </div>
        </div>
      </>}
    </fieldset>
    {next && changed && !creating && <WorkflowChanges before={graph} after={next} />}
  </div>;
}
