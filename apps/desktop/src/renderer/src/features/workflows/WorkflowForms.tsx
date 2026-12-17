import { useEffect, useState } from "react";
import { formatAutomationScheduleSummary } from "@pwragent/shared/contracts/automations";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowField, WorkflowPreview, WorkflowValues } from "@pwragent/shared/workflow-setup";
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

export function SetupForm({ setup, save, busy }: FormProps) {
  const [changes, setChanges] = useState<WorkflowValues>({});
  const [preview, setPreview] = useState<WorkflowPreview>();
  const [base, setBase] = useState(setup.version + ":" + setup.revision);
  const current = setup.version + ":" + setup.revision;
  const dirty = Object.keys(changes).length > 0;
  const stale = dirty && base !== current;
  const change = (key: string, value: unknown) => {
    if (!dirty) setBase(current);
    setPreview(undefined);
    setChanges({ ...changes, [key]: value });
  };
  const submit = async (action: string) => {
    const result = await save({ action, revision: setup.revision, values: changes });
    if (!result) return;
    if (action === "preview") setPreview(result);
    else {
      setChanges({});
      setPreview(undefined);
    }
  };
  return <div className="wf-form">
    <h3>Agent setup · revision {setup.revision}</h3>
    <p>Settings persist for this Agent and version. A running workflow keeps its original values.</p>
    {Object.keys(setup.schema).length === 0 && <p>No setup fields declared. Supply run inputs in Triggers.</p>}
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
      <button type="button" disabled={busy} onClick={() => setBase(current)}>Keep edits on revision {setup.revision}</button></p>}
    {preview && <div role="status"><strong>Effective preview</strong>
      <pre>{JSON.stringify(preview.effective, null, 2)}</pre>
      {preview.missing.length > 0 && <p>Required · {preview.missing.join(", ")}</p>}</div>}
    <div className="wf-tools">
      <button type="button" disabled={busy || stale} onClick={() => void submit("preview")}>Preview</button>
      <button type="button" className="wf-primary" disabled={busy || stale || !dirty}
        onClick={() => void submit("patch")}>Save setup</button>
      <button type="button" disabled={busy || !dirty} onClick={() => { setChanges({}); setPreview(undefined); }}>Discard edits</button>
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
  const [source, setSource] = useState<"schedule" | "turn_completed">(binding?.kind ?? "schedule");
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
    setSource(binding?.kind ?? "schedule");
    setEvery(String(interval?.every ?? 60));
    setUnit(interval?.unit ?? "minutes");
    setAdvanced(binding?.kind === "schedule" && !interval);
    setTurn(binding?.kind === "turn_completed" ? binding.turnId : "");
    setSchedule(JSON.stringify(binding?.kind === "schedule" ? binding.schedule
      : { kind: "interval", every: 60, unit: "minutes" }, null, 2));
    setValues(binding?.input ?? {});
  }, [binding, draft, interval]);
  function submit(manual: boolean) {
    try {
      setError("");
      const input = Object.fromEntries(Object.entries(graph.inputs).map(([key, type]) => {
        const value = values[key];
        if (value === null || value === undefined || value === "") throw new Error("Supply " + key);
        return [key, (type === "array" || type === "object") && typeof value === "string" ? JSON.parse(value) : value];
      }));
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
      {binding.kind === "schedule" ? formatAutomationScheduleSummary(binding.schedule) : "Turn " + binding.turnId}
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
    <p>PR and inbound message events are unavailable here.</p>
    {error && <p role="alert">{error}</p>}
    <button type="button" disabled={!ready || !availability[source]} onClick={() => submit(false)}>
      {binding?.enabled ? "Replace trigger" : "Enable trigger"}
    </button>
  </div>;
}
