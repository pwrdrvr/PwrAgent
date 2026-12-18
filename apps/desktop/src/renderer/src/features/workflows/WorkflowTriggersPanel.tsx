import { useEffect, useId, useState } from "react";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowEventRule, WorkflowPreview, WorkflowValues } from "@pwragent/shared/workflow-setup";
import { workflowEventCatalog, type WorkflowEventSample } from "@pwragent/shared/workflow-event-catalog";
import { Select } from "../../components/Select";
import { SettingsSwitch } from "../settings/SettingsSwitch";
import { CatalogFields, EventInputs } from "./WorkflowEventFields";
import { WorkflowEventExample } from "./WorkflowEventExample";
import { WorkflowWebhook, type EndpointRequest } from "./WorkflowWebhook";
import { WorkflowRead } from "./workflow-draft";
import { allowsIncomingEvents, eventRequest, eventExample, parseEventRules, type EventMode } from "./workflow-event-draft";
import "./workflow-triggers.css";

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

type Draft = {
  revision: number;
  rows: WorkflowEventRule[];
  raw?: string;
  invalid?: boolean;
};
type Props = {
  setup: WorkflowPreview; graph: WorkflowGraph; busy: boolean; primaryDraft: boolean; endpoint?: EndpointRequest;
  agent?: string; save: (args: WorkflowValues) => Promise<WorkflowPreview | undefined>; onDirty: (dirty: boolean) => void;
};

function label(rule: WorkflowEventRule) {
  if (rule.kind === "turn_completed") return "Local turn " + rule.turnId;
  if (rule.kind === "event") return rule.eventName === "webhook" ? "Signed webhook" : rule.eventName;
  return "Inbound message · " + [rule.platform, rule.conversationId, rule.actorId, rule.prefix].filter(Boolean).join(" / ");
}

const options = workflowEventCatalog.map(({ name }) => ({ value: name, label: name === "webhook" ? "Signed webhook" : name }));

export function WorkflowTriggersPanel({ setup, graph, save, busy, primaryDraft, onDirty, endpoint, agent }: Props) {
  const { revision, availability, priorTriggers } = setup;
  const [draft, setDraft] = useState<Draft>();
  const [validated, setValidated] = useState<Draft>();
  const [sample, setSample] = useState<WorkflowEventSample>();
  const [preview, setPreview] = useState<WorkflowPreview["eventTest"]>();
  const [selected, select] = useState<number>();
  const [source, setSource] = useState("webhook");
  const [error, setError] = useState("");
  const [review] = useState(() => new WorkflowRead());
  const [pending, setPending] = useState(false);
  const [open, setOpen] = useState(false);
  const hint = useId();
  const eligibilityHint = useId();
  const eligible = allowsIncomingEvents(graph, availability.scriptPins);
  const rows = draft?.rows ?? setup.triggers ?? [];
  const stale = !!draft && draft.revision !== revision;
  const locked = busy || primaryDraft || pending || stale || !!setup.priorBinding;
  const disabled = locked || !!draft?.invalid;
  const full = disabled || rows.length >= 16;
  const blocked = !eligible && rows.some(row => row.enabled && (row.kind === "event" || row.kind === "inbound_message"));
  const approved = !!draft && validated === draft && !stale && !blocked;
  useEffect(() => onDirty(!!draft), [onDirty, draft]);
  useEffect(() => {
    setPreview(undefined);
    setSample(undefined);
    setValidated(undefined);
    return () => review.invalidate();
  }, [revision, review]);

  function edit(next?: Draft, index = selected) {
    setError("");
    review.invalidate();
    setDraft(next);
    setValidated(undefined);
    setSample(undefined);
    setPreview(undefined);
    select(next ? index : undefined);
  }
  function write(next: WorkflowEventRule[], index = selected) {
    edit({ revision, rows: next }, index);
    setOpen(true);
  }
  function add(rule: WorkflowEventRule) {
    write([...rows, rule], rows.length);
  }
  function move(from: number, to: number) {
    const next = rows.slice();
    next.splice(to, 0, ...next.splice(from, 1));
    write(next, to);
  }
  async function submit(mode: EventMode) {
    if (disabled || blocked || (mode === "save" && !approved)) return;
    setError("");
    setPreview(undefined);
    if (mode === "validate") setValidated(undefined);
    let request;
    try {
      request = eventRequest(mode, rows, graph.inputs, revision, sample, setup.legacy?.revision);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Check the event fields.");
      return;
    }
    setPending(true);
    const failed = () => setError("The owner could not confirm this request. Refresh to check saved rules.");
    const denied = () => setError("The owner declined these rules or setup changed. Review the fields and refresh if needed.");
    try {
      // Saving updates the parent's setup revision. Only read-only responses
      // belong to the review lane invalidated by a revision change.
      if (mode === "save") {
        const saved = await save(request);
        if (saved?.version === setup.version) edit();
        else denied();
        return;
      }
      await review.load(save(request), result => {
        if (!result || result.version !== setup.version || result.revision !== revision) denied();
        else if (mode === "test") {
          if (result.eventTest) setPreview(result.eventTest);
          else setError("The owner did not return a test result.");
        } else if (result.valid) setValidated(draft);
        else setError("Complete required Agent settings in Setup before saving.");
      }, failed);
    } catch {
      failed();
    } finally {
      setPending(false);
    }
  }

  return <section className="wf-incoming" aria-label="Incoming triggers">
    <h3>Incoming triggers · v{graph.version}</h3>
    <p>{rows.length} of 16 rules · The first enabled match sets the inputs and cooldown.
      {" "}Saving rules keeps the primary trigger on this version.</p>
    {!eligible && <p id={eligibilityHint}>Catalog events and signed webhooks require only conditions or pinned scripts
      without inference, tool or data access. Reserved scripts are unavailable. You can save paused rules or remove them.</p>}
    {!availability.events && <p>Signed events are unavailable on this owner.</p>}
    {endpoint && availability.events !== undefined && <WorkflowWebhook key={String(availability.events)}
      request={endpoint} agent={agent} revokeOnly={!availability.events} />}
    {(!open || stale) && setup.triggers?.map((rule, i) => <small key={i}>
      {i + 1} · {rule.enabled ? "Enabled" : "Paused"} · {label(rule)} · {(rule.cooldownMs ?? 0) / 1000} s cooldown
    </small>)}
    {!!priorTriggers?.length && !setup.triggers?.length && <div className="wf-tools">
      v{setup.priorTriggersVersion} has {priorTriggers.length} incoming rules.
      {setup.priorBinding ? " Pause that version before rebinding." : " Check mappings and enable only the rules you want."}
      <button type="button" disabled={locked || !!draft}
        onClick={() => write(priorTriggers.map(rule => ({ ...rule, enabled: false })), 0)}>
        Copy into v{setup.version} as paused
      </button>
    </div>}
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Close rule editor" : "Edit event rules"}</button>
    {open && <>
      {setup.priorBinding && <p>Pause v{setup.activeVersion} before editing incoming triggers on this version.</p>}
      <div className="wf-tools">
        <Select aria-label="Event catalog" value={source} options={options} disabled={full || !availability.events} onChange={setSource} />
        <button type="button" disabled={full || !availability.events}
          onClick={() => add({ kind: "event", eventName: source, enabled: false, input: {}, cooldownMs: 0 })}>Add event rule</button>
        <button type="button" disabled={full}
          onClick={() => add({ kind: "turn_completed", turnId: "", enabled: false, input: {}, cooldownMs: 0 })}>Add completion rule</button>
        <button type="button" disabled={full}
          onClick={() => add({ kind: "inbound_message", platform: "", conversationId: "", actorId: "", enabled: false, input: {}, cooldownMs: 0 })}>Add message rule</button>
      </div>
      {rows.some(rule => rule.enabled) && <button type="button" disabled={disabled}
        onClick={() => write(rows.map(rule => ({ ...rule, enabled: false })))}>Pause all incoming rules</button>}
      <small>Inbound messages · {availability.inbound_message ? "Listening for authorized messages" : "Unavailable on this owner"}.
        {" "}Message rules require conditions or pinned scripts without tool or data access.</small>
      {rows.map((rule, index) => {
        const change = (next: WorkflowEventRule) => write(rows.map((r, i) => i === index ? next : r));
        const name = "Rule " + (index + 1);
        const action = "rule " + (index + 1);
        const restricted = rule.kind !== "turn_completed" && !eligible;
        const available = !restricted && (rule.kind === "event" ? availability.events : availability[rule.kind]);
        return <div className="wf-rule" key={index}>
          <div className="wf-tools">
            <button type="button" aria-expanded={selected === index} onClick={() => select(selected === index ? undefined : index)}>
              {name} · {label(rule)}
            </button>
            {rule.enabled ? available ? "Enabled" : "Unavailable" : "Paused"}
            <SettingsSwitch describedBy={restricted ? eligibilityHint : undefined} label={"Enable " + action} checked={rule.enabled} disabled={disabled || (!available && !rule.enabled)}
              onChange={enabled => change({ ...rule, enabled })} />
            <small>{rule.cooldownMs ? rule.cooldownMs / 1000 + " s cooldown" : "No cooldown"}</small>
            {index > 0 && <button type="button" disabled={disabled} onClick={() => move(index, index - 1)}>Move {action} up</button>}
            {index < rows.length - 1 && <button type="button" disabled={disabled} onClick={() => move(index, index + 1)}>Move {action} down</button>}
          </div>
          {selected === index && <fieldset disabled={disabled}>
            <legend>{name} settings</legend>
            {rule.kind === "event" ? <CatalogFields rule={rule} disabled={disabled} change={change} />
              : Object.entries(rule.kind === "turn_completed" ? { turnId: "Turn ID" } : {
                platform: "Platform", connectionId: "Connection ID (optional)", conversationId: "Conversation ID",
                actorId: "Sender ID", prefix: "Message prefix (optional)",
              }).map(([key, field]) => <label key={key} className="wf-field">{field}
                <input value={String((rule as WorkflowValues)[key] ?? "")} onChange={event =>
                  change({ ...rule, [key]: event.target.value || undefined })} />
              </label>)}
            <EventInputs rule={rule} inputs={graph.inputs} disabled={disabled} change={change} />
            <Cooldown value={rule.cooldownMs ?? 0} disabled={disabled} change={cooldownMs => change({ ...rule, cooldownMs })} />
            <div className="wf-tools">
              {rule.kind === "event" && <button type="button" disabled={disabled || !availability.events || blocked} onClick={() => {
                setPreview(undefined);
                setSample(eventExample(rule, graph.inputs));
              }}>Try with example</button>}
              <button type="button" disabled={disabled} onClick={() => write(rows.filter((_, i) => i !== index), -1)}>
                Remove {action}
              </button>
            </div>
          </fieldset>}
        </div>;
      })}
      {sample && <WorkflowEventExample sample={sample} disabled={disabled || blocked} rows={rows} result={preview}
        update={value => { setPreview(undefined); setSample(value); }} test={() => void submit("test")} />}
      <details>
        <summary>Advanced event rules JSON</summary>
        <textarea aria-label="Event rules JSON" rows={10} disabled={locked} value={draft?.raw ?? JSON.stringify(rows, null, 2)}
          aria-invalid={!!draft?.invalid} aria-describedby={draft?.invalid ? hint : undefined} onChange={e => {
            const raw = e.target.value;
            const parsed = parseEventRules(raw);
            edit({ revision, raw, rows: parsed ?? rows, invalid: !parsed });
          }} />
        {draft?.invalid && <p role="alert" id={hint}>Enter up to 16 supported rules without credentials. Fields show the last valid rules.</p>}
      </details>
      {stale && <p role="alert">Setup changed. Compare the saved rules before keeping edits.
        <button type="button" disabled={busy || pending} onClick={() => edit({ ...draft, revision })}>Keep event edits</button>
      </p>}
      {draft && !rows.length && <p>Saving will remove all incoming rules. The primary trigger is unchanged.</p>}
      {primaryDraft ? <p>Save or discard trigger edits before editing event rules.</p>
        : draft && <p role="status">{approved ? "Rules validated." : "Validate rules before saving."}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="wf-tools">
        <button type="button" disabled={disabled || blocked || !draft} onClick={() => void submit("validate")}>Validate rules</button>
        <button type="button" className="wf-primary" disabled={disabled || !approved || !!setup.missing.length}
          onClick={() => void submit("save")}>Save event rules</button>
        <button type="button" disabled={busy || pending || !draft} onClick={() => edit()}>Discard event edits</button>
      </div>
    </>}
  </section>;
}
