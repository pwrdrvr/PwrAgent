import { useEffect, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useModalDialog } from "../../lib/useModalDialog";
import { formatAutomationScheduleSummary } from "@pwragent/shared/contracts/automations";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import {
  workflowForgeEvents, workflowForgeInputType, type WorkflowField, type WorkflowForgeBinding,
  type WorkflowForgeEvent, type WorkflowPreview, type WorkflowValues,
} from "@pwragent/shared/workflow-setup";
import { forgeLabels, stockEvent } from "./WorkflowCatalog";
import { WorkflowConnectors } from "./WorkflowConnectors";
import { ProjectPicker, type WorkflowProjects } from "./WorkflowProjects";
import { forgeBinding, workflowInput } from "./workflow-draft";
import { Select } from "../../components/Select";
import { SettingsSwitch } from "../settings/SettingsSwitch";

type FormProps = {
  onDirty?: (dirty: boolean) => void;
  setup: WorkflowPreview;
  save: (args: WorkflowValues) => Promise<WorkflowPreview | undefined>;
  busy: boolean;
};

function valueLabel(value: unknown) {
  if (typeof value === "boolean") return value ? "On" : "Off";
  return value === "" ? "Empty" : String(value);
}

function PreviewValues({ preview }: { preview: WorkflowPreview }) {
  const overrides: ReactNode[] = [];
  const defaults: ReactNode[] = [];
  for (const [key, value] of Object.entries(preview.effective)) {
    const field = preview.schema[key];
    const list = Object.hasOwn(preview.values, key) ? overrides : defaults;
    list.push(<small key={key}>{field?.label ?? key} · {valueLabel(value)}</small>);
  }
  return <>
    {overrides.length > 0 && <><strong>Custom values</strong>{overrides}</>}
    {defaults.length > 0 && <details><summary>Using defaults ({defaults.length})</summary>{defaults}</details>}
  </>;
}

function Field({ field, value, change, disabled, multiline, errorId }: {
  errorId?: string;
  multiline?: boolean;
  disabled?: boolean;
  field: WorkflowField;
  value: unknown;
  change: (value: unknown) => void;
}) {
  const toggle = field.type === "boolean" && typeof field.default === "boolean";
  const options = field.type === "boolean" ? ["true", "false"] : field.choices;
  const numeric = field.type === "integer" || field.type === "number";
  if (options) return <Select disabled={disabled} aria-describedby={errorId} aria-label={field.label} value={String(value ?? "")}
    options={[{ label: toggle ? "Default (" + valueLabel(field.default) + ")" : "Use default", value: "" },
      ...options.map(v => ({ label: toggle ? valueLabel(v === "true") : v, value: v }))]}
    onChange={v => change(!v ? null : field.type === "boolean" ? v === "true" : v)} />;
  if (field.type === "string" && (multiline || String(field.default ?? "").includes("\n") || /per line/i.test(field.description ?? ""))) {
    return <textarea disabled={disabled} aria-label={field.label} aria-invalid={!!errorId} aria-describedby={errorId}
      rows={4} maxLength={field.max ?? 4096}
      value={String(value ?? "")} onChange={event => change(event.target.value)} />;
  }
  return <input disabled={disabled} aria-label={field.label} type={numeric ? "number" : "text"}
    aria-invalid={!!errorId} aria-describedby={errorId}
    min={numeric ? field.min : undefined} max={numeric ? field.max : undefined}
    step={field.type === "integer" ? 1 : "any"} maxLength={numeric ? undefined : field.type.endsWith("Ref") ? 80 : field.max ?? 4096}
    autoComplete={field.type.endsWith("Ref") ? "off" : undefined}
    value={String(value ?? "")} onChange={event => {
      const next = event.target.value;
      change(numeric ? next === "" ? null : Number(next) : next);
    }} />;
}

type SetupProps = FormProps & {
  otherDraft?: boolean;
  onOpenAgent?: () => void;
  graph?: WorkflowGraph;
  projects?: WorkflowProjects;
  suggestedEvent?: WorkflowForgeEvent;
  agentName?: string;
  onOpenPrompts?: (section: "saved-prompts-stock" | "model-selectors") => void;
};

const scopes = [
  { value: "all", label: "All projects" },
  { value: "only", label: "Only selected projects" },
  { value: "except", label: "All except selected projects" },
] as const;

function scopeLabel(binding: Pick<WorkflowForgeBinding, "projects" | "scope">) {
  if (binding.scope === "all") return "All projects";
  return (binding.scope === "only" ? "Only " : "All except ") + binding.projects.join(", ");
}

type ForgeDraft = Omit<WorkflowForgeBinding, "event"> & { event?: WorkflowForgeEvent };

export function SetupForm({
  setup, save, busy, graph, projects, suggestedEvent, agentName, onOpenAgent, onOpenPrompts, otherDraft, onDirty,
}: SetupProps) {
  const [changes, setChanges] = useState<WorkflowValues>({});
  const [preview, setPreview] = useState<WorkflowPreview>();
  const [connectorPreview, setConnectorPreview] = useState<{ base: WorkflowPreview; result: WorkflowPreview }>();
  const [draft, setDraft] = useState<ForgeDraft>();
  const [error, setError] = useState("");
  const saved = setup.binding?.kind === "forge" ? setup.binding : undefined;
  const stock = graph && stockEvent(graph.slug);
  const initial = saved ?? setup.priorForge;
  const previous = setup.priorForgeValues;
  const binding: ForgeDraft = draft ?? initial ?? {
    kind: "forge", event: stock ?? suggestedEvent, enabled: true,
    scope: projects?.project ? "only" : "all", projects: projects?.project ? [projects.project] : [], input: {},
  };
  const { event } = binding;
  const forge = !!(stock || initial || draft || suggestedEvent);
  const pausedUpgrade = !!setup.priorForge && !setup.priorForge.enabled && !setup.priorBinding;
  const [base, setBase] = useState(setup.version + ":" + setup.revision);
  const current = setup.version + ":" + setup.revision;
  const dirty = !!draft || Object.keys(changes).length > 0;
  useEffect(() => onDirty?.(dirty), [dirty, onDirty]);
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
  const submit = async (action: string, paused = false) => {
    setError("");
    setPreview(undefined);
    try {
      let trigger: { binding?: WorkflowForgeBinding } = {};
      if (graph && forge && (action === "bind" || action === "preview")) {
        if (!event) throw new Error("Choose a Forge event.");
        trigger = { binding: { ...forgeBinding(graph, { ...binding, event }), enabled: !paused } };
      }
      const source = action === "bind" ? currentPreview?.legacy ?? setup.legacy
        : action === "patch" ? setup.legacy : undefined;
      const result = await save({ action, revision: setup.revision, values: changes, ...trigger,
        ...(source && { legacyRevision: source.revision }) });
      if (!result) return;
      if (action === "preview") {
        setPreview(result);
        setConnectorPreview({ base: setup, result });
      } else clear();
    } catch (e) {
      setError(e instanceof SyntaxError ? "Check the JSON inputs." : e instanceof Error ? e.message : "Check the inputs.");
    }
  };
  const currentPreview = !stale && preview?.revision === setup.revision && preview.version === setup.version ? preview : undefined;
  // Selection and role are independent of form edits. A refreshed owner
  // snapshot supersedes a preview even when the setup revision is unchanged.
  const connectorSnapshot = !stale && connectorPreview?.base === setup
    && connectorPreview.result.version === setup.version && connectorPreview.result.revision === setup.revision
    ? connectorPreview.result : setup;
  const available = setup.availability.forge;
  const formId = useId();
  const invalid = new Set(setup.legacy?.invalid.filter(key => !Object.hasOwn(changes, key)
    && !(setup.priorForge && previous && Object.hasOwn(previous, key))));
  const [resetRevision, setResetRevision] = useState<string>();
  const confirmReset = resetRevision === current;
  const resetDialog = useModalDialog({ open: confirmReset, onClose: () => setResetRevision(undefined) });
  const fixedInputs = Object.entries(graph?.inputs ?? {}).filter(([key]) => !workflowForgeInputType(key));
  const injected = Object.keys(graph?.inputs ?? {}).filter(key => workflowForgeInputType(key));
  const hasPrompts = Object.entries(setup.schema).some(([key, field]) => /prompt|template|selector|continuation/i.test(key + " " + field.label));
  return <div className="wf-form">
    <h3>Agent setup · revision {setup.revision}</h3>
    <p>Settings apply to {agentName ?? "this Agent"} and v{setup.version}. A running workflow keeps its original values.</p>
    {setup.priorBinding && <p>Move or pause the trigger on v{setup.activeVersion} to save settings for v{setup.version}.
      {setup.priorForge && " Matching settings from the previous version are included below."}</p>}
    {pausedUpgrade && <p>The trigger on v{setup.activeVersion} is paused. Save its settings and project scope on v{setup.version}
      without enabling it, or preview to enable.</p>}
    {saved && <div className="wf-tools">
      <strong>{saved.enabled ? "Enabled" : "Paused"} · {forgeLabels[saved.event]}</strong> {scopeLabel(saved)}
      {saved.enabled && <button type="button" disabled={busy} onClick={async () => {
        const result = await save(setup.triggers?.length
          ? { action: "pause_all", revision: setup.revision }
          : { action: "bind", revision: setup.revision, binding: { ...saved, enabled: false } });
        if (result) setPreview(undefined);
      }}>Pause workflow</button>}
    </div>}
    {!forge && available && <button type="button" disabled={busy} onClick={() => update({})}>Set up Forge event</button>}
    {forge && <>
      <div className="wf-field">
        <strong>Forge event</strong>
        <Select<WorkflowForgeEvent | ""> aria-label="Forge event" value={event ?? ""} disabled={busy || !!stock}
          placeholder="Choose an event"
          options={workflowForgeEvents.map(value => ({ value, label: forgeLabels[value] }))}
          onChange={event => { if (event) update({ event }); }} />
      </div>
      <div className="wf-field">
        <strong>Project scope</strong>
        <Select<WorkflowForgeBinding["scope"]> aria-label="Project scope" value={binding.scope} disabled={busy}
          options={scopes} onChange={scope => update({ scope })} />
      </div>
      {projects && binding.scope !== "all" && <ProjectPicker {...projects} selected={binding.projects} excluded={binding.scope === "except"}
        disabled={busy} change={projects => update({ projects })} />}
      <small>“Only selected projects” takes priority over a broader rule for the same event. Preview checks for competing triggers.</small>
      <p>Use a local full-access Agent linked to the project with the required grants.</p>
      {(event === "merge-conflict" || event === "ci-failure") && <p>
        Turn on “Allow Auto-fix PR” in Git Settings and “Auto-fix PR” on the thread.
        Keep {event === "merge-conflict" ? "Merge conflicts" : "Failing CI"} on in Forge Automation.
        A match starts this workflow instead of a repair turn.
      </p>}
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
      <button type="button" disabled={busy || dirty || otherDraft} onClick={() => onOpenPrompts("saved-prompts-stock")}>Open saved prompts</button>
      <button type="button" disabled={busy || dirty || otherDraft} onClick={() => onOpenPrompts("model-selectors")}>Open model selectors</button>
      <span>The linked Agent needs prompt and routing tool grants to manage saved prompts and model selectors.</span>
      {(dirty || otherDraft) && <span>Save or discard edits before leaving.</span>}
    </div>}
    {!forge && !Object.keys(setup.schema).length && <p>No setup fields declared. Supply run inputs in Triggers.</p>}
    {!!invalid.size && <p role="alert">Check the highlighted values from Git Settings ({invalid.size}).</p>}
    {Object.entries(setup.schema).map(([key, field]) => {
      const errorId = invalid.has(key) ? formId + "-" + key : undefined;
      const edited = Object.hasOwn(changes, key);
      const inherited = setup.priorForge && previous && Object.hasOwn(previous, key);
      const effective = inherited ? previous[key] : setup.effective[key];
      const value = edited ? changes[key] : effective;
      return <div key={key} className="wf-field">
        <div><strong>{field.label}</strong> {field.required && "· Required"}
          {!edited && !inherited && !setup.revision && Object.hasOwn(setup.values, key) && <small>From Git Settings</small>}
          {errorId && <p id={errorId} className="settings-row__error">
            The value from Git Settings doesn’t fit this field. Edit it or select Reset to use the workflow default.
          </p>}
          {(field.min !== undefined || field.max !== undefined) && <small>
            {field.min !== undefined && field.max !== undefined ? field.min + "–" + field.max
              : field.min !== undefined ? field.min + " or more" : "Up to " + field.max}
            {field.type === "string" && " characters"}
          </small>}
          {field.description && <p>{field.description}</p>}
          {field.type === "apiKeyRef" && <p>Enter the saved key’s ID only. Never enter the key itself.</p>}
        </div>
        <div>
          <Field disabled={busy} errorId={errorId} multiline={key === "continuation" || String(effective ?? "").includes("\n")}
            field={field} value={value} change={next => change(key, next)} />
          {value !== field.default && field.default !== undefined && <small>Default · {valueLabel(field.default)}</small>}
        </div>
        <button type="button" disabled={busy} aria-label={"Reset " + field.label + " to default"}
          onClick={() => change(key, null)}>Reset</button>
      </div>;
    })}
    {stale && <p role="alert">The saved revision changed. Review the effective values before applying your edits.
      <button type="button" disabled={busy} onClick={() => { setBase(current); setPreview(undefined); }}>Keep edits on revision {setup.revision}</button></p>}
    {error && <p role="alert">{error}</p>}
    {currentPreview && <div role="status" className="wf-preview">
      <strong>{forge ? "Applicability preview" : "Effective preview"}</strong>
      {forge && event && <p>
        {forgeLabels[event]} · {scopeLabel(binding)}<br />
        Runs as {agentName ?? "this Agent"} · {graph?.slug} v{setup.version}
      </p>}
      {forge && (setup.binding?.enabled || setup.priorBinding) && <p>Replaces the trigger on v{setup.activeVersion ?? setup.version}.</p>}
      {currentPreview.availability.databaseMigrationCheck === false && <p>
        <strong>Push blocked.</strong> Install an executable at <code>checks/database-migration</code> (.exe on Windows)
        in the owner’s active profile. You can enable this workflow now, but it cannot push until the check passes.
      </p>}
      {currentPreview.availability.databaseMigrationCheck === true && <p>
        Migration checker found. It runs before each push.
      </p>}
      {currentPreview.missing.length > 0 && <p>Required · {currentPreview.missing.join(", ")}</p>}
      <PreviewValues preview={currentPreview} />
    </div>}
    <div className="wf-tools">
      <button type="button" disabled={busy || stale || (forge && (!available || !event))} onClick={() => void submit("preview")}>
        {forge ? "Preview applicability" : "Preview"}
      </button>
      {forge && <button type="button" className="wf-primary"
        disabled={busy || !available || !currentPreview?.valid || !!currentPreview.missing.length}
        onClick={() => void submit("bind")}>{saved?.enabled ? "Update workflow" : "Enable workflow"}</button>}
      {pausedUpgrade && <button type="button" disabled={busy || stale || !event || !dirty}
        onClick={() => void submit("bind", true)}>Save paused workflow</button>}
      {!draft && !setup.priorBinding && !setup.priorForge && !saved?.enabled && <button type="button" className={forge ? "" : "wf-primary"} disabled={busy || stale || !dirty}
        onClick={() => void submit("patch")}>Save setup</button>}
      <button type="button" disabled={busy || !dirty} onClick={clear}>Discard edits</button>
    </div>
    {forge && available && !currentPreview && !error && !stale && <small>
      {!event ? "Choose an event to preview." : binding.scope !== "all" && !binding.projects.length
        ? "Select at least one project to preview." : "Preview the current settings and project scope before enabling."}
    </small>}
    <WorkflowConnectors connectors={connectorSnapshot.connectors} unavailable={connectorSnapshot.connectorsUnavailable}
      onOpenAgent={onOpenAgent} busy={busy} dirty={dirty || !!otherDraft} />
    <details><summary>Reset setup and remove trigger</summary>
      <p>Clears saved values and stops this workflow from handling new events. Other matching workflows can still run.</p>
      <button type="button" disabled={busy || stale} onClick={() => setResetRevision(current)}>Reset and remove trigger</button>
    </details>
    {confirmReset && createPortal(<div className="settings-confirm-modal" role="presentation">
      <div ref={resetDialog} role="dialog" aria-modal="true" aria-labelledby={formId} className="settings-confirm-dialog">
        <h2 id={formId}>Reset setup for {agentName ?? "this Agent"}?</h2>
        <p>This clears saved values ({Object.keys(setup.values).length}) and removes the triggers for
          {" "}{graph?.slug ?? "this workflow"} v{setup.version}. Current runs keep their original settings.</p>
        <div className="settings-confirm-dialog__actions">
          <button type="button" className="button button--secondary" onClick={() => setResetRevision(undefined)}>Cancel</button>
          <button type="button" className="button button--danger" disabled={busy || stale} onClick={() => {
            setResetRevision(undefined);
            void submit("reset");
          }}>Confirm reset</button>
        </div>
      </div>
    </div>, document.body)}
  </div>;
}

const cooldownUnits = { seconds: 1000, minutes: 60000, hours: 3600000 };

function Cooldown({ value, change, disabled }: { value: number; change: (ms: number) => void; disabled: boolean }) {
  const [unit, setUnit] = useState<keyof typeof cooldownUnits>("seconds");
  const factor = cooldownUnits[unit];
  const [draft, setDraft] = useState<string>();
  const amount = draft !== undefined && Number(draft) * factor === value ? draft : String(value / factor);
  return <div className="wf-tools">
    <label>Cooldown
      <input inputMode="decimal" value={amount} disabled={disabled} onChange={e => {
        const text = e.target.value;
        if (!/^\d*(?:\.\d{0,3})?$/.test(text)) return;
        const next = Math.round(Number(text || 0) * factor);
        if (!Number.isSafeInteger(next) || next > 604800000) return;
        setDraft(text);
        change(next);
      }} onBlur={() => setDraft(undefined)} />
    </label>
    <Select aria-label="Cooldown unit" value={unit} disabled={disabled}
      options={Object.keys(cooldownUnits).map(value => ({ label: value, value }))}
      onChange={next => { setDraft(undefined); setUnit(next as keyof typeof cooldownUnits); }} />
  </div>;
}

function eventRows(text: string): Record<string, unknown>[] | undefined {
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.length <= 16 && parsed.every(rule => rule && typeof rule === "object"
      && ["turn_completed", "inbound_message"].includes(rule.kind))) return parsed;
  } catch {
    // An incomplete edit must not clear the last valid fields.
  }
  return undefined;
}

export function TriggerForm({ setup, save, busy, graph, run, onDirty }: FormProps & {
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
  const [events, setEvents] = useState<{ revision: number; text: string; previous?: Record<string, unknown>[] }>();
  const eventHint = useId();
  const [validated, setValidated] = useState<string>();
  const eventText = events?.text ?? JSON.stringify(setup.triggers ?? [], null, 2);
  const parsed = eventRows(eventText);
  const rows = parsed ?? events?.previous ?? [];
  function writeEvents(rules: unknown[]) {
    setValidated(undefined);
    setEvents({ revision: events?.revision ?? setup.revision, text: JSON.stringify(rules, null, 2) });
    setError("");
  }
  const stale = !!draft && current !== draft;
  const staleEvents = !!events && setup.revision !== events.revision;
  const primaryLocked = busy || !!events;
  const rulesLocked = busy || !!draft;
  const rowsLocked = rulesLocked || staleEvents || !parsed;
  async function submitEvents(action: "preview" | "bind_events") {
    try {
      setError("");
      const triggers = JSON.parse(eventText);
      const result = await save({ action, revision: setup.revision, triggers });
      if (!result) return;
      if (action === "preview") setValidated(eventText);
      else {
        setEvents(undefined);
        setValidated(undefined);
      }
    } catch {
      setError("Check the event rules JSON.");
    }
  }
  useEffect(() => onDirty?.(!!draft || !!events), [draft, events, onDirty]);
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
      setError(e instanceof SyntaxError ? "Check the JSON values." : e instanceof Error ? e.message : "Check the inputs.");
    }
  }
  const ready = !busy && !stale && !setup.missing.length;
  return <div className="wf-form">
    {stale && <p role="alert">This trigger draft is based on an older revision.
      <button type="button" onClick={() => setDraft(current)}>Keep edits</button>
      <button type="button" onClick={() => setDraft(undefined)}>Discard edits</button>
    </p>}
    {!stale && draft && <button type="button" disabled={busy} onClick={() => {
      setDraft(undefined);
      setError("");
    }}>Discard trigger edits</button>}
    <p>Manual runs · available. Schedule · {availability.schedule ? "available" : "unavailable"}.
      {" "}Local turn completion · {availability.turn_completed ? "available" : "unavailable"}.
      {" "}Forge · {availability.forge ? "configure in Setup" : "unavailable"}.</p>
    <h3>Run inputs</h3>
    <p>Each manual run uses these inputs once. A saved trigger reuses them until replaced or paused.</p>
    {Object.entries(graph.inputs).map(([key, type]) => <div className="wf-field" key={key}>
      <strong>{key} · {type}</strong>
      <Field disabled={primaryLocked} field={{ label: key, type: type === "array" || type === "object" ? "string" : type }}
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
      {binding.enabled && !setup.delivered && <button type="button" disabled={primaryLocked}
        onClick={() => void save({ action: "bind", revision: setup.revision, binding: { ...binding, enabled: false } })}>
        {setup.triggers?.length ? "Pause primary trigger" : "Pause"}
      </button>}
    </div>}
    <Select aria-label="Trigger source" disabled={primaryLocked} value={source} onChange={value => { edit(); setSource(value); }} options={[
      { value: "schedule", label: "Schedule" }, { value: "turn_completed", label: "Local turn completed" },
    ]} />
    {source === "schedule" ? <>
      <div className="wf-tools">
        <Select aria-label="Schedule format" disabled={primaryLocked} value={advanced ? "advanced" : "interval"}
          options={[{ value: "interval", label: "Repeat every" }, { value: "advanced", label: "Advanced schedule" }]}
          onChange={v => { edit(); setAdvanced(v === "advanced"); }} />
        {!advanced && <>
          <input inputMode="numeric" aria-label="Repeat interval" disabled={primaryLocked} value={every}
            onChange={e => { if (/^\d*$/.test(e.target.value)) { edit(); setEvery(e.target.value); } }} />
          <Select aria-label="Interval unit" disabled={primaryLocked} value={unit} options={[
            { value: "minutes", label: "minutes" }, { value: "hours", label: "hours" },
          ]} onChange={v => { edit(); setUnit(v); }} />
        </>}
      </div>
      {advanced && <>
        <p>Use an interval, weekdays or weekly automation schedule in local time.</p>
        <textarea aria-label="Automation schedule JSON" disabled={primaryLocked} rows={6} value={schedule}
          onChange={e => { edit(); setSchedule(e.target.value); }} />
      </>}
    </> : <label>Turn ID · one successful completion in this Agent while the owner is online
      <input disabled={primaryLocked} value={turnId} onChange={e => { edit(); setTurn(e.target.value); }} /></label>}
    {!availability[source] && <p>This trigger source is unavailable on this owner.</p>}
    {availability.forge && <p>{binding?.kind === "forge"
      ? forgeLabels[binding.event] + (binding.enabled ? " · enabled" : " · paused") + " · v" + setup.version + ". "
      : ""}Configure pull request events in Setup.</p>}
    {error && <p role="alert">{error}</p>}
    {events && <p>Save or discard event rule edits before changing the primary trigger.</p>}
    <button type="button" disabled={!ready || !!events || !availability[source]} onClick={() => submit(false)}>
      {binding?.enabled ? "Replace trigger" : "Enable trigger"}
    </button>
    {!stockEvent(graph.slug) && graph.slug !== "dreaming" && <>
      <h3>Additional event rules · v{graph.version}</h3>
      <p>Inbound messages · {availability.inbound_message ? "Listening for authorized messages" : "Unavailable on this owner"}.
        {" "}Choose a channel and sender. Message rules can only run conditions and pinned scripts without tool or data access.</p>
      <p>Up to 16 rules, in order. The first match sets inputs and cooldown. An event starts this workflow once per Agent.</p>
      {setup.triggers?.map((rule, i) => <small key={i}>
        {i + 1} · {rule.enabled ? "Enabled" : "Paused"} · {rule.kind === "turn_completed"
          ? "Local turn " + rule.turnId : rule.kind === "event" ? rule.eventName : [rule.platform, rule.conversationId, rule.actorId, rule.prefix].filter(Boolean).join(" / ")}
        {" · "}{(rule.cooldownMs ?? 0) / 1000} s cooldown
      </small>)}
      <details open={!!events || undefined}>
        <summary>Edit event rules</summary>
        <p>Use an empty array to clear additional rules. Message inputs may declare text, platform, connectionId, conversationId, actorId and id as strings.</p>
        <div className="wf-tools">
          {(["turn_completed", "inbound_message"] as const).map(kind => <button type="button" key={kind} disabled={rowsLocked}
            onClick={() => {
              try {
                const rules = JSON.parse(eventText);
                if (!Array.isArray(rules)) throw new Error();
                const fields = kind === "turn_completed" ? { turnId: "" }
                  : { platform: "", conversationId: "", actorId: "" };
                const rule = { kind, enabled: false, ...fields, input: {}, cooldownMs: 0 };
                if (rules.length >= 16) return setError("Remove a rule before adding another.");
                writeEvents([...rules, rule]);
              } catch {
                setError("Enter a JSON array of event rules.");
              }
            }}>{kind === "turn_completed" ? "Add completion rule" : "Add message rule"}</button>)}
        </div>
        {rows.map((rule, index) => {
          const fields = rule.kind === "turn_completed" ? { turnId: "Turn ID" } : {
            platform: "Platform", connectionId: "Connection ID (optional)", conversationId: "Conversation ID",
            actorId: "Sender ID", prefix: "Message prefix (optional)",
          };
          function update(key: string, value: unknown) {
            writeEvents(rows.map((row, i) => i === index ? { ...row, [key]: value } : row));
          }
          return <fieldset key={index} disabled={rowsLocked}>
            <legend>Rule {index + 1} · {rule.kind === "turn_completed" ? "Local turn completed" : "Inbound message"}</legend>
            {Object.entries(fields).map(([key, label]) => <label key={key} className="wf-field">{label}
              <input value={String(rule[key] ?? "")} onChange={event => update(key, event.target.value || undefined)} />
            </label>)}
            <Cooldown value={Number(rule.cooldownMs ?? 0)} disabled={rowsLocked} change={ms => update("cooldownMs", ms)} />
            <div className="wf-tools">Enabled
              <SettingsSwitch label={"Enable rule " + (index + 1)} checked={rule.enabled === true} disabled={rowsLocked}
                onChange={enabled => update("enabled", enabled)} />
            </div>
            <button type="button" onClick={() => writeEvents(rows.filter((_, i) => i !== index))}>Remove rule {index + 1}</button>
          </fieldset>;
        })}
        <p>Use the JSON below for fixed input values and rule order.</p>
        <textarea aria-label="Event rules JSON" rows={10} disabled={rulesLocked} value={eventText}
          aria-invalid={!parsed} aria-describedby={parsed ? undefined : eventHint} onChange={event => {
            setValidated(undefined);
            setEvents({ revision: events?.revision ?? setup.revision, text: event.target.value, previous: rows });
          }} />
        {!parsed && <p role="alert" id={eventHint}>Enter an array of up to 16 completion or message rules. The fields show the last valid rules.</p>}
        {staleEvents && <p role="alert">Setup changed. Compare the saved rules above before keeping your edits.
          <button type="button" onClick={() => {
            setValidated(undefined);
            setEvents({ revision: setup.revision, text: eventText, previous: rows });
          }}>Keep event edits</button></p>}
        {draft ? <p>Save or discard trigger edits before editing event rules.</p>
          : events && <p role="status">{validated === eventText ? "Rules validated." : "Validate rules before saving."}</p>}
        <button type="button" disabled={rowsLocked || !events} onClick={() => void submitEvents("preview")}>Validate rules</button>
        <button type="button" disabled={!ready || staleEvents || !!draft || validated !== eventText}
          onClick={() => void submitEvents("bind_events")}>Save event rules</button>
        <button type="button" disabled={busy || !events} onClick={() => {
          setEvents(undefined);
          setValidated(undefined);
          setError("");
        }}>Discard event edits</button>
      </details>
    </> }
  </div>;
}
