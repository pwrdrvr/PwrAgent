import { useEffect, useState } from "react";
import { formatAutomationScheduleSummary } from "@pwragent/shared/contracts/automations";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import {
  workflowForgeEvents, workflowForgeInputType, type WorkflowField, type WorkflowForgeBinding,
  type WorkflowForgeEvent, type WorkflowPreview, type WorkflowValues,
} from "@pwragent/shared/workflow-setup";
import { forgeLabels, stockEvent } from "./WorkflowCatalog";
import { ProjectPicker, type WorkflowProjects } from "./WorkflowProjects";
import { forgeBinding, workflowInput } from "./workflow-draft";
import { Select } from "../../components/Select";

type FormProps = {
  setup: WorkflowPreview;
  save: (args: WorkflowValues) => Promise<WorkflowPreview | undefined>;
  busy: boolean;
};

function Field({ field, value, change, disabled }: { disabled?: boolean; field: WorkflowField; value: unknown; change: (value: unknown) => void }) {
  const options = field.type === "boolean" ? ["true", "false"] : field.choices;
  const numeric = field.type === "integer" || field.type === "number";
  if (options) return <Select disabled={disabled} aria-label={field.label} value={String(value ?? "")}
    options={[{ label: "Use default", value: "" }, ...options.map(v => ({ label: v, value: v }))]}
    onChange={v => change(!v ? null : field.type === "boolean" ? v === "true" : v)} />;
  return <input disabled={disabled} aria-label={field.label} type={numeric ? "number" : "text"}
    min={numeric ? field.min : undefined} max={numeric ? field.max : undefined}
    step={field.type === "integer" ? 1 : "any"} maxLength={numeric ? undefined : field.max ?? 4096}
    value={String(value ?? "")} onChange={event => {
      const next = event.target.value;
      change(numeric ? next === "" ? null : Number(next) : next);
    }} />;
}

type SetupProps = FormProps & {
  graph?: WorkflowGraph;
  projects?: WorkflowProjects;
  suggestedEvent?: WorkflowForgeEvent;
  agentName?: string;
  onOpenPrompts?: () => void;
};

const scopes = [
  { value: "all", label: "All projects" },
  { value: "only", label: "Only selected projects" },
  { value: "except", label: "All except selected projects" },
] as const;

function scopeLabel(binding: WorkflowForgeBinding) {
  if (binding.scope === "all") return "All projects";
  return (binding.scope === "only" ? "Only " : "All except ") + binding.projects.join(", ");
}

export function SetupForm({ setup, save, busy, graph, projects, suggestedEvent, agentName, onOpenPrompts }: SetupProps) {
  const [changes, setChanges] = useState<WorkflowValues>({});
  const [preview, setPreview] = useState<WorkflowPreview>();
  const [draft, setDraft] = useState<WorkflowForgeBinding>();
  const [error, setError] = useState("");
  const saved = setup.binding?.kind === "forge" ? setup.binding : undefined;
  const stock = graph && stockEvent(graph.slug);
  const initial = saved ?? setup.priorForge;
  const event = stock ?? suggestedEvent;
  const binding: WorkflowForgeBinding = draft ?? initial ?? {
    kind: "forge", event: event ?? "merge-conflict", enabled: true,
    scope: projects?.project ? "only" : "all", projects: projects?.project ? [projects.project] : [], input: {},
  };
  const forge = !!(stock || initial || draft || suggestedEvent);
  const [base, setBase] = useState(setup.version + ":" + setup.revision);
  const current = setup.version + ":" + setup.revision;
  const dirty = !!draft || Object.keys(changes).length > 0;
  const stale = dirty && base !== current;
  const edit = () => {
    if (!dirty) setBase(current);
    setError("");
    setPreview(undefined);
  };
  const update = (patch: Partial<WorkflowForgeBinding>) => {
    edit();
    setDraft({ ...binding, ...patch });
  };
  const clear = () => {
    setChanges({});
    setDraft(undefined);
    setError("");
    setPreview(undefined);
  };
  const change = (key: string, value: unknown) => {
    edit();
    setChanges({ ...changes, [key]: value });
  };
  const submit = async (action: string) => {
    setError("");
    setPreview(undefined);
    try {
      const trigger = graph && forge && (action === "bind" || action === "preview")
        ? { binding: forgeBinding(graph, binding) } : {};
      const result = await save({ action, revision: setup.revision, values: changes, ...trigger });
      if (!result) return;
      if (action === "preview") setPreview(result);
      else clear();
    } catch (e) {
      setError(e instanceof SyntaxError ? "Check the JSON inputs." : String(e));
    }
  };
  const currentPreview = !stale && preview?.revision === setup.revision && preview.version === setup.version ? preview : undefined;
  const available = setup.availability.forge;
  const fixedInputs = Object.entries(graph?.inputs ?? {}).filter(([key]) => !workflowForgeInputType(key));
  const injected = Object.keys(graph?.inputs ?? {}).filter(key => workflowForgeInputType(key));
  const hasPrompts = Object.entries(setup.schema).some(([key, field]) => /prompt|template|selector|continuation/i.test(key + " " + field.label));
  return <div className="wf-form">
    <h3>Agent setup · revision {setup.revision}</h3>
    <p>Settings persist for this Agent and version. A running workflow keeps its original values.</p>
    {saved && <div className="wf-tools">
      <strong>{saved.enabled ? "Enabled" : "Paused"} · {forgeLabels[saved.event]}</strong> {scopeLabel(saved)}
      {saved.enabled && <button type="button" disabled={busy} onClick={async () => {
        if (await save({ action: "bind", revision: setup.revision, binding: { ...saved, enabled: false } })) setPreview(undefined);
      }}>Pause workflow</button>}
    </div>}
    {!forge && available && <button type="button" disabled={busy} onClick={() => update({})}>Set up Forge event</button>}
    {forge && <>
      <div className="wf-field">
        <strong>Forge event</strong>
        <Select<WorkflowForgeEvent> aria-label="Forge event" value={binding.event} disabled={busy || !!stock}
          options={workflowForgeEvents.map(value => ({ value, label: forgeLabels[value] }))}
          onChange={event => update({ event })} />
      </div>
      <div className="wf-field">
        <strong>Project scope</strong>
        <Select<WorkflowForgeBinding["scope"]> aria-label="Project scope" value={binding.scope} disabled={busy}
          options={scopes} onChange={scope => update({ scope })} />
      </div>
      {projects && binding.scope !== "all" && <ProjectPicker {...projects} selected={binding.projects}
        disabled={busy} change={projects => update({ projects })} />}
      <p>Only selected projects takes precedence over a default. A project can have one explicit workflow per event.</p>
      {injected.length > 0 && <small>Supplied by the event · {injected.join(", ")}</small>}
      {fixedInputs.map(([key, type]) => <div key={key} className="wf-field">
        <strong>{key} · {type}</strong>
        <Field disabled={busy} field={{ label: key, type: type === "array" || type === "object" ? "string" : type }}
          value={typeof binding.input[key] === "object" ? JSON.stringify(binding.input[key]) : binding.input[key]}
          change={value => update({ input: { ...binding.input, [key]: value } })} />
      </div>)}
      {!available && <p role="alert">Forge triggers are unavailable on this owner.</p>}
    </>}
    {hasPrompts && onOpenPrompts && <div className="wf-tools">
      <button type="button" disabled={busy || dirty} onClick={onOpenPrompts}>Open saved prompts</button>
      {dirty && <span>Save or discard edits before leaving.</span>}
    </div>}
    {!forge && !Object.keys(setup.schema).length && <p>No setup fields declared. Supply run inputs in Triggers.</p>}
    {Object.entries(setup.schema).map(([key, field]) => {
      const edited = Object.hasOwn(changes, key);
      const value = edited ? changes[key] : setup.effective[key];
      return <div key={key} className="wf-field">
        <div><strong>{field.label}</strong> {field.required && "· Required"}
          <small>{key} · {field.type} {field.min !== undefined && " · min " + field.min}
            {field.max !== undefined && " · max " + field.max}</small>
          {field.description && <p>{field.description}</p>}
        </div>
        <div>
          <Field disabled={busy} field={field} value={value} change={next => change(key, next)} />
          <small>Default {String(field.default ?? "—")} · Effective {String(setup.effective[key] ?? "—")}</small>
        </div>
        <button type="button" disabled={busy} onClick={() => change(key, null)}>Clear</button>
      </div>;
    })}
    {stale && <p role="alert">The saved revision changed. Review the effective values before applying your edits.
      <button type="button" disabled={busy} onClick={() => { setBase(current); setPreview(undefined); }}>Keep edits on revision {setup.revision}</button></p>}
    {error && <p role="alert">{error}</p>}
    {currentPreview && <div role="status" className="wf-preview">
      <strong>{forge ? "Applicability preview" : "Effective preview"}</strong>
      {forge && <p>{agentName} · {graph?.slug} v{setup.version} · {forgeLabels[binding.event]} · {scopeLabel(binding)}</p>}
      {forge && (setup.binding?.enabled || setup.priorBinding) && <p>Replaces the trigger on v{setup.activeVersion ?? setup.version}.</p>}
      {Object.entries(currentPreview.effective).map(([key, value]) => <small key={key}>
        {setup.schema[key]?.label ?? key} · {String(value)}
      </small>)}
      {currentPreview.missing.length > 0 && <p>Required · {currentPreview.missing.join(", ")}</p>}
    </div>}
    <div className="wf-tools">
      <button type="button" disabled={busy || stale || (forge && !available)} onClick={() => void submit("preview")}>
        {forge ? "Preview applicability" : "Preview"}
      </button>
      {forge && <button type="button" className="wf-primary"
        disabled={busy || !available || !currentPreview?.valid || !!currentPreview.missing.length}
        onClick={() => void submit("bind")}>{saved?.enabled ? "Update workflow" : "Enable workflow"}</button>}
      {!draft && !setup.priorBinding && <button type="button" className={forge ? "" : "wf-primary"} disabled={busy || stale || !dirty}
        onClick={() => void submit("patch")}>Save setup</button>}
      <button type="button" disabled={busy || !dirty} onClick={clear}>Discard edits</button>
    </div>
    <details><summary>Reset setup and remove trigger</summary>
      <button type="button" disabled={busy || stale} onClick={() => void submit("reset")}>Confirm reset</button>
    </details>
  </div>;
}

export function TriggerForm({ setup, save, busy, graph, run }: FormProps & {
  graph: WorkflowGraph; run: (input: WorkflowValues) => void;
}) {
  const { binding, availability } = setup;
  const initialSource = binding?.kind === "turn_completed" ? "turn_completed" : "schedule";
  const [source, setSource] = useState<"schedule" | "turn_completed">(initialSource);
  const [turnId, setTurn] = useState(binding?.kind === "turn_completed" ? binding.turnId : "");
  const interval = binding?.kind === "schedule" && binding.schedule.kind === "interval" ? binding.schedule : undefined;
  const [every, setEvery] = useState(String(interval?.every ?? 60));
  const [unit, setUnit] = useState(interval?.unit ?? "minutes");
  const [advanced, setAdvanced] = useState(binding?.kind === "schedule" && !interval);
  const [schedule, setSchedule] = useState(JSON.stringify(binding?.kind === "schedule"
    ? binding.schedule : { kind: "interval", every: 60, unit: "minutes" }, null, 2));
  const [values, setValues] = useState<WorkflowValues>(binding?.input ?? {});
  const [error, setError] = useState("");
  const current = setup.version + ":" + setup.revision;
  const [draft, setDraft] = useState<string>();
  const stale = !!draft && current !== draft;
  const edit = () => setDraft(draft ?? current);
  useEffect(() => {
    if (draft) return;
    setSource(initialSource);
    setEvery(String(interval?.every ?? 60));
    setUnit(interval?.unit ?? "minutes");
    setAdvanced(binding?.kind === "schedule" && !interval);
    setTurn(binding?.kind === "turn_completed" ? binding.turnId : "");
    setSchedule(JSON.stringify(binding?.kind === "schedule" ? binding.schedule
      : { kind: "interval", every: 60, unit: "minutes" }, null, 2));
    setValues(binding?.input ?? {});
  }, [binding, draft, interval, initialSource]);
  function submit(manual: boolean) {
    try {
      setError("");
      const input = workflowInput(graph.inputs, values, false);
      if (manual) return run(input);
      const details = source === "schedule" ? {
        schedule: advanced ? JSON.parse(schedule) : { kind: "interval", every: Number(every), unit },
      } : { turnId };
      void save({ action: "bind", revision: setup.revision, binding: { kind: source, ...details, enabled: true, input } })
        .then(result => { if (result) setDraft(undefined); });
    } catch (e) {
      setError(e instanceof SyntaxError ? "Check the JSON values." : String(e));
    }
  }
  const ready = !busy && !stale && !setup.missing.length;
  return <div className="wf-form">
    {stale && <p role="alert">This trigger draft is based on an older revision.
      <button type="button" onClick={() => setDraft(current)}>Keep edits</button>
      <button type="button" onClick={() => setDraft(undefined)}>Discard edits</button>
    </p>}
    <h3>Run inputs</h3>
    <p>Each manual run uses these inputs once. A saved trigger reuses them until replaced or paused.</p>
    {Object.entries(graph.inputs).map(([key, type]) => <div className="wf-field" key={key}>
      <strong>{key} · {type}</strong>
      <Field field={{ label: key, type: type === "array" || type === "object" ? "string" : type }}
        value={typeof values[key] === "object" ? JSON.stringify(values[key]) : values[key]}
        change={value => { edit(); setValues({ ...values, [key]: value }); }} />
    </div>)}
    {setup.missing.length > 0 && <p>Required setup · {setup.missing.join(", ")}</p>}
    <button type="button" className="wf-primary" disabled={!ready} onClick={() => submit(true)}>Run now</button>
    <h3>Automatic trigger</h3>
    {binding && <div className="wf-tools">
      <strong>{setup.delivered ? "Delivered" : binding.enabled ? "Enabled" : "Paused"}</strong>
      {binding.kind === "schedule" ? formatAutomationScheduleSummary(binding.schedule)
        : binding.kind === "turn_completed" ? "Turn " + binding.turnId : forgeLabels[binding.event] + " · " + scopeLabel(binding)}
      {setup.nextAt && " · Next " + new Date(setup.nextAt).toLocaleString()}
      {binding.enabled && !setup.delivered && <button type="button" disabled={busy}
        onClick={() => void save({ action: "bind", revision: setup.revision, binding: { ...binding, enabled: false } })}>Pause</button>}
    </div>}
    <Select aria-label="Trigger source" value={source} onChange={value => { edit(); setSource(value); }} options={[
      { value: "schedule", label: "Schedule" }, { value: "turn_completed", label: "Local turn completed" },
    ]} />
    {source === "schedule" ? <>
      <div className="wf-tools">
        <Select aria-label="Schedule format" value={advanced ? "advanced" : "interval"}
          options={[{ value: "interval", label: "Repeat every" }, { value: "advanced", label: "Advanced schedule" }]}
          onChange={v => { edit(); setAdvanced(v === "advanced"); }} />
        {!advanced && <>
          <input type="number" min={1} max={8760} aria-label="Repeat interval" value={every}
            onChange={e => { edit(); setEvery(e.target.value); }} />
          <Select aria-label="Interval unit" value={unit} options={[
            { value: "minutes", label: "minutes" }, { value: "hours", label: "hours" },
          ]} onChange={v => { edit(); setUnit(v); }} />
        </>}
      </div>
      {advanced && <>
        <p>Use an interval, weekdays or weekly automation schedule in local time.</p>
        <textarea aria-label="Automation schedule JSON" rows={6} value={schedule} onChange={e => { edit(); setSchedule(e.target.value); }} />
      </>}
    </> : <label>Turn ID · one successful completion in this Agent while the owner is online
      <input value={turnId} onChange={e => { edit(); setTurn(e.target.value); }} /></label>}
    {!availability[source] && <p>This trigger source is unavailable on this owner.</p>}
    {availability.forge && <p>Configure pull request events in Setup.</p>}
    {error && <p role="alert">{error}</p>}
    <button type="button" disabled={!ready || !availability[source]} onClick={() => submit(false)}>
      {binding?.enabled ? "Replace trigger" : "Enable trigger"}
    </button>
  </div>;
}
