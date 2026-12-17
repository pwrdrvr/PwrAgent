import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  FactoryRoutingRequest,
  FactoryRoutingResult,
  StoredTurnRoutingRule,
  TurnRouteContext,
  TurnRouteDecision,
  TurnRoutingRule,
} from "@pwragent/shared/turn-routing";
import { Select } from "../../components/Select";
import { useModalDialog } from "../../lib/useModalDialog";
import { SettingsSection, settingsChipClassName, type SettingsChipTone } from "../settings/SettingsLayout";
import { SettingsSwitch } from "../settings/SettingsSwitch";
import {
  anyModelEfforts,
  checkSelectorRule,
  describeMatch,
  describeTarget,
  groupSelectorRules,
  modelOptionKey,
  nextSelectorRuleId,
  selectorMatchDefaults,
  selectorModelOptions,
  stockSelectors,
  type SelectorCaller,
  type SelectorGroup,
  type SelectorModelOption,
} from "./model-selectors";

type FactoryRouting = (request: FactoryRoutingRequest) => Promise<FactoryRoutingResult>;

const callerOptions: { value: SelectorCaller; label: string }[] = [
  { value: "workflow", label: "Workflow step" },
  { value: "script", label: "Script helper" },
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Settings › Saved Prompts › Model selectors: a selector is a name a
 * workflow step or a script helper asks for, and its rules say which model
 * and effort that request runs on. The editor reads and writes only rules
 * that name a selector; every other routing rule stays as it is.
 */
export function ModelSelectorsSettings(props: {
  factoryRouting?: FactoryRouting;
  backends?: readonly BackendSummary[];
}) {
  const { factoryRouting } = props;
  const [rules, setRules] = useState<StoredTurnRoutingRule[]>();
  const [loadError, setLoadError] = useState<string>();
  const [editing, setEditing] = useState<{ rule: TurnRoutingRule; isNew: boolean; newSelector: boolean }>();
  const [deleting, setDeleting] = useState<StoredTurnRoutingRule>();
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const options = useMemo(() => selectorModelOptions(props.backends), [props.backends]);

  useEffect(() => {
    if (!factoryRouting) return;
    let current = true;
    factoryRouting({ action: "list" }).then((result) => {
      if (!current) return;
      setRules(result.rules);
      setLoadError(undefined);
    }, (error: unknown) => {
      if (current) setLoadError(errorMessage(error));
    });
    return () => { current = false; };
  }, [factoryRouting]);

  const groups = useMemo(() => groupSelectorRules(rules ?? []), [rules]);

  if (!factoryRouting) return null;

  const startRule = (selector: string, button: HTMLButtonElement, newSelector = false) => {
    returnFocus.current = button;
    const defaults = selectorMatchDefaults(selector);
    setEditing({
      isNew: true,
      newSelector,
      rule: {
        id: newSelector ? "" : nextSelectorRuleId(selector, rules ?? []),
        priority: 0,
        enabled: true,
        match: { selector, callerKind: defaults.callerKind, ...(defaults.provenance ? { provenance: defaults.provenance } : {}) },
        set: {},
      },
    });
  };

  return (
    <>
      <SettingsSection
        title="Model selectors"
        sectionId="model-selectors"
        chip={rules ? `${rules.length}` : undefined}
        description="Rules choose the model and reasoning effort for workflow steps and script helpers. Unmatched requests keep their model. Script prompts without a model use a lightweight fallback. An invalid target stops the step."
      >
        {loadError ? (
          <p className="settings-row__error model-selectors__notice" role="alert">Selectors could not be read. {loadError}</p>
        ) : null}
        {!rules && !loadError ? (
          <p className="settings-row__description model-selectors__notice" role="status">Reading selectors…</p>
        ) : null}
        {rules ? (
          <ul className="model-selectors__groups">
            {groups.map((group) => (
              <SelectorGroupRows
                key={group.selector}
                group={group}
                onAdd={(button) => startRule(group.selector, button)}
                onDelete={(rule, button) => {
                  returnFocus.current = button;
                  setDeleting(rule);
                }}
                onEdit={(rule, button) => {
                  returnFocus.current = button;
                  setEditing({ rule, isNew: false, newSelector: false });
                }}
              />
            ))}
          </ul>
        ) : null}
        {rules ? (
          <div className="model-selectors__footer">
            <button
              aria-haspopup="dialog"
              className="button button--secondary"
              type="button"
              onClick={(event) => startRule("", event.currentTarget, true)}
            >
              New selector
            </button>
          </div>
        ) : null}
      </SettingsSection>

      {rules ? <SelectorDryRun factoryRouting={factoryRouting} groups={groups} options={options} /> : null}

      {editing ? (
        <SelectorRuleDialog
          factoryRouting={factoryRouting}
          isNew={editing.isNew}
          newSelector={editing.newSelector}
          options={options}
          returnFocus={returnFocus}
          rule={editing.rule}
          rules={rules ?? []}
          onClose={() => setEditing(undefined)}
          onSaved={(next) => {
            setRules(next);
            setEditing(undefined);
          }}
        />
      ) : null}
      {deleting ? (
        <DeleteSelectorRuleDialog
          returnFocus={returnFocus}
          rule={deleting}
          onCancel={() => setDeleting(undefined)}
          onDelete={async () => {
            const result = await factoryRouting({ action: "delete", id: deleting.id, expectedVersion: deleting.version });
            setRules(result.rules);
            setDeleting(undefined);
          }}
        />
      ) : null}
    </>
  );
}

function SelectorGroupRows(props: {
  group: SelectorGroup;
  onAdd: (button: HTMLButtonElement) => void;
  onEdit: (rule: StoredTurnRoutingRule, button: HTMLButtonElement) => void;
  onDelete: (rule: StoredTurnRoutingRule, button: HTMLButtonElement) => void;
}) {
  const { group } = props;
  const headingId = useId();
  return (
    <li className="model-selectors__group" aria-labelledby={headingId}>
      <div className="model-selectors__group-head">
        <span className="saved-prompts-settings__text">
          <span className="saved-prompts-settings__name" id={headingId}>
            {group.selector}
            <span className="saved-prompts-settings__badge">{group.stock ? "Stock" : "Custom"}</span>
          </span>
          <span className="saved-prompts-settings__summary">
            {group.stock ? `${group.stock.description} Role ${group.stock.role}.` : "Available to workflows and scripts by name."}
          </span>
        </span>
        <button
          aria-haspopup="dialog"
          aria-label={`Add rule to ${group.selector}`}
          className="button button--secondary"
          type="button"
          onClick={(event) => props.onAdd(event.currentTarget)}
        >
          Add rule
        </button>
      </div>
      {group.rules.length === 0 ? (
        <p className="model-selectors__empty">No selector rules.</p>
      ) : (
        <ul className="model-selectors__rules" aria-label={`${group.selector} rules`}>
          {group.rules.map((rule) => (
            <li key={rule.id} className={`model-selectors__rule${rule.enabled ? "" : " is-off"}`}>
              <span className="saved-prompts-settings__text">
                <span className="model-selectors__target">
                  {describeTarget(rule.set)}
                  {rule.enabled ? null : <span className="saved-prompts-settings__badge">Off</span>}
                </span>
                <span className="saved-prompts-settings__summary">
                  {[describeMatch(rule), `priority ${rule.priority}`, `${rule.id} (v${rule.version})`].filter(Boolean).join(" · ")}
                </span>
              </span>
              <span className="saved-prompts-settings__actions">
                <button
                  aria-haspopup="dialog"
                  aria-label={`Edit rule ${rule.id}`}
                  className="button button--secondary"
                  type="button"
                  onClick={(event) => props.onEdit(rule, event.currentTarget)}
                >
                  Edit
                </button>
                <button
                  aria-haspopup="dialog"
                  aria-label={`Delete rule ${rule.id}`}
                  className="button button--secondary"
                  type="button"
                  onClick={(event) => props.onDelete(rule, event.currentTarget)}
                >
                  Delete
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

const routeVerdicts: Record<TurnRouteDecision["auditReason"], { label: string; tone: SettingsChipTone }> = {
  fallback: { label: "Lightweight fallback", tone: "ok" },
  routed: { label: "Routed", tone: "ok" },
  unchanged: { label: "Matched, no change", tone: "muted" },
  no_match: { label: "No rule matched", tone: "muted" },
  rejected: { label: "Rejected", tone: "err" },
};

/** What the router decided for one request: the target asked for, the one that runs, and why. */
export function RouteDecisionView(props: { decision: TurnRouteDecision }) {
  const { decision } = props;
  const verdict = routeVerdicts[decision.auditReason];
  const { selection } = decision;
  const reasons = {
    disabled: "Off", mismatch: "Request differs", shadowed: "Overridden by a higher-ranked rule",
    rejected: "Combined target rejected",
  };
  const ruleName = ({ id, version }: { id: string; version: number }) => version ? `${id} (v${version})` : `${id} (draft)`;
  return (
    <div className="model-selectors__decision">
      <span className={settingsChipClassName(verdict.tone)}>{verdict.label}</span>
      <dl className="model-selectors__decision-grid">
        <dt>Caller asked for</dt>
        <dd>{describeTarget(decision.original) || "Backend default"}</dd>
        <dt>Runs on</dt>
        <dd>{decision.auditReason === "rejected" ? "Blocked" : describeTarget(decision.effective) || "Backend default"}</dd>
        {selection ? (
          <>
            <dt>Request</dt>
            <dd>{[selection.selector, selection.callerKind, selection.provenance, selection.role, selection.stepKind === selection.role ? undefined : selection.stepKind]
              .filter(Boolean).join(" · ")}</dd>
            <dt>Model source</dt>
            <dd>{{ catalog: "Lightweight catalog fallback", request: "Caller", default: "Backend default",
              rule: "Routing rule", rejected: "No valid target" }[selection.modelSource]}</dd>
            <dt>Chosen</dt>
            <dd>{selection.chosen.length ? selection.chosen.map(rule => (
              <div key={rule.id}>{ruleName(rule)} · {rule.fields.join(", ")}</div>
            )) : "No rule"}</dd>
            {selection.skipped.length ? (
              <>
                <dt>Skipped</dt>
                <dd>{selection.skipped.map(rule => (
                  <div key={rule.id}>
                    {ruleName(rule)} · {reasons[rule.reason]}{rule.fields.length ? ` (${rule.fields.join(", ")})` : ""}
                  </div>
                ))}</dd>
              </>
            ) : null}
          </>
        ) : (
          <>
            <dt>Rules matched</dt>
            <dd>{decision.matchedRules.map(ruleName).join(", ") || "None"}</dd>
          </>
        )}
        {decision.fallback?.skipped.length ? (
          <>
            <dt>Models skipped</dt>
            <dd>
              {decision.fallback.skipped.map(({ model, reason }, index) => (
                <div key={index}>{model} · {reason}</div>
              ))}
              {decision.fallback.omitted > 0 ? <div>{decision.fallback.omitted} more skipped</div> : null}
            </dd>
          </>
        ) : null}
      </dl>
      {decision.auditReason === "fallback" ? (
        <p className="settings-row__description">No model was specified. The first compatible lightweight model in the catalog runs.</p>
      ) : null}
      {decision.diagnostics.length ? (
        <ul className="model-selectors__diagnostics">
          {decision.diagnostics.map((diagnostic) => <li key={diagnostic}>{diagnostic}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

function ModelPicker(props: {
  label: string;
  options: readonly SelectorModelOption[];
  value: string;
  emptyLabel?: string;
  /** A stored choice no listed model matches, shown so it is not silently dropped. */
  unavailable?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Select<string>
      aria-label={props.label}
      className="settings-select"
      disabled={props.disabled}
      options={[
        ...(props.emptyLabel === undefined ? [] : [{ value: "", label: props.emptyLabel }]),
        ...(props.unavailable ? [{ value: props.value, label: `${props.unavailable} (unavailable)`, disabled: true }] : []),
        ...props.options.map((option) => ({ value: option.value, label: option.label })),
      ]}
      value={props.value}
      onChange={props.onChange}
    />
  );
}

function SelectorDryRun(props: {
  factoryRouting: FactoryRouting;
  groups: readonly SelectorGroup[];
  options: readonly SelectorModelOption[];
}) {
  const { options } = props;
  const firstSelector = props.groups[0]?.selector ?? "";
  const [selector, setSelector] = useState(firstSelector);
  const [caller, setCaller] = useState<SelectorCaller>(() => selectorMatchDefaults(firstSelector).callerKind);
  const [provenance, setProvenance] = useState(() => selectorMatchDefaults(firstSelector).provenance ?? "");
  const [role, setRole] = useState(props.groups[0]?.stock?.role ?? "");
  const [step, setStep] = useState("prompt");
  const [model, setModel] = useState(options[0]?.value ?? "");
  const [effort, setEffort] = useState("");
  const [busy, setBusy] = useState(false);
  const [decision, setDecision] = useState<TurnRouteDecision>();
  const [error, setError] = useState<string>();
  const automatic = caller === "script" && step === "prompt";
  const models = automatic ? [
    ...[...new Set(options.map(option => option.backend))].map(backend => ({
      backend, model: "", efforts: anyModelEfforts(options.filter(option => option.backend === backend)),
      value: modelOptionKey(backend, ""), label: backend + " · Automatic",
    })),
    ...options,
  ] : options;
  const current = models.find((option) => option.value === model);
  const requestKey = JSON.stringify([caller, selector, provenance, role, step, model, effort, props.groups, options]);
  const [resultKey, setResultKey] = useState("");

  useEffect(() => {
    if (!current && options[0]) setModel(options[0].value);
  }, [current, options]);

  const run = async () => {
    if (!current) return;
    setDecision(undefined);
    setResultKey(requestKey);
    setBusy(true);
    setError(undefined);
    try {
      const context: TurnRouteContext = {
        backend: current.backend,
        ...(current.model ? { model: current.model } : {}),
        ...(role.trim() ? { role: role.trim() } : {}),
        ...(caller === "script" ? { stepKind: step } : role.trim() ? { stepKind: role.trim() } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
        selector,
        callerKind: caller,
        ...(provenance.trim() ? { provenance: provenance.trim() } : {}),
      };
      const result = await props.factoryRouting({ action: "preview", context });
      setDecision(result.decision);
      if (!result.decision) setError("PwrAgent returned no decision for this request.");
    } catch (cause) {
      setDecision(undefined);
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection
      title="Dry run"
      sectionId="model-selectors-dry-run"
      description="Ask the router what a request would run on with today's rules. Nothing runs and nothing is saved."
    >
      <form
        className="model-selectors__dry-run"
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <label className="model-selectors__field">
          <span>Selector</span>
          <Select<string>
            aria-label="Dry run selector"
            className="settings-select"
            options={props.groups.map((group) => ({ value: group.selector, label: group.selector }))}
            value={selector}
            onChange={(next) => {
              setSelector(next);
              const defaults = selectorMatchDefaults(next);
              setCaller(defaults.callerKind);
              setProvenance(defaults.provenance ?? "");
              setRole(props.groups.find(group => group.selector === next)?.stock?.role ?? "");
              setStep("prompt");
              if (defaults.callerKind === "script" && current) {
                setModel(modelOptionKey(current.backend, ""));
              }
            }}
          />
        </label>
        <label className="model-selectors__field">
          <span>Caller</span>
          <Select<SelectorCaller>
            aria-label="Dry run caller"
            className="settings-select"
            options={callerOptions}
            value={caller}
            onChange={setCaller}
          />
        </label>
        <label className="model-selectors__field">
          <span>Provenance</span>
          <input
            aria-label="Dry run provenance"
            className="settings-input"
            placeholder="Any"
            spellCheck={false}
            value={provenance}
            onChange={(event) => setProvenance(event.target.value)}
          />
        </label>
        <label className="model-selectors__field">
          <span>Role</span>
          <input aria-label="Dry run role" className="settings-input" value={role} placeholder="None"
            onChange={event => setRole(event.target.value)} />
        </label>
        {caller === "script" ? (
          <label className="model-selectors__field">
            <span>Step</span>
            <Select<string> aria-label="Dry run step" className="settings-select" value={step} onChange={setStep}
              options={[{ value: "prompt", label: "Prompt" }, { value: "handoff", label: "Handoff" }]} />
          </label>
        ) : null}
        <label className="model-selectors__field">
          <span>Caller&apos;s model</span>
          <ModelPicker label="Caller's model" options={models} value={model} onChange={next => {
            setModel(next);
            if (!models.find(option => option.value === next)?.efforts.includes(effort)) setEffort("");
          }} />
        </label>
        <label className="model-selectors__field">
          <span>Caller&apos;s effort</span>
          <Select<string>
            aria-label="Caller's effort"
            className="settings-select"
            options={[
              { value: "", label: "Model default" },
              ...(current?.efforts ?? []).map((value) => ({ value, label: value })),
            ]}
            value={effort}
            onChange={setEffort}
          />
        </label>
        <div className="model-selectors__dry-run-actions">
          <button className="button button--primary" disabled={busy || !current || !selector} type="submit">
            {busy ? "Asking…" : "Dry run"}
          </button>
          {options.length === 0 ? (
            <span className="settings-row__description">No backend has listed its models yet.</span>
          ) : null}
        </div>
      </form>
      <div className="model-selectors__result model-selectors__result--section" role="status">
        {requestKey === resultKey && error ? <p className="settings-row__error">{error}</p> : null}
        {requestKey === resultKey && decision ? <RouteDecisionView decision={decision} /> : null}
      </div>
    </SettingsSection>
  );
}

function SelectorRuleDialog(props: {
  factoryRouting: FactoryRouting;
  rule: TurnRoutingRule;
  rules: readonly StoredTurnRoutingRule[];
  isNew: boolean;
  newSelector: boolean;
  options: readonly SelectorModelOption[];
  returnFocus: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onSaved: (rules: StoredTurnRoutingRule[]) => void;
}) {
  const { rule: original, options } = props;
  const headingId = useId();
  const { selector: originalSelector, callerKind, role: originalRole, provenance: originalProvenance, ...otherMatch } = original.match;
  const { backend: originalBackend, model: originalModel, reasoningEffort: originalEffort, ...otherSet } = original.set;
  const [selector, setSelector] = useState(originalSelector ?? "");
  const [caller, setCaller] = useState(callerKind ?? "");
  const [role, setRole] = useState(originalRole ?? "");
  const [provenance, setProvenance] = useState(originalProvenance ?? "");
  const originalKey = originalBackend || originalModel ? modelOptionKey(originalBackend ?? "", originalModel ?? "") : "";
  const [model, setModel] = useState(originalKey);
  const [effort, setEffort] = useState(originalEffort ?? "");
  const [priority, setPriority] = useState(String(original.priority));
  const [enabled, setEnabled] = useState(original.enabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [decision, setDecision] = useState<TurnRouteDecision>();
  const ref = useModalDialog({
    onClose: () => { if (!busy) props.onClose(); },
    returnFocus: props.returnFocus,
  });

  const current = options.find((option) => option.value === model);
  const keepsOriginalModel = model !== "" && model === originalKey;
  const efforts = current?.efforts ?? anyModelEfforts(options);
  const id = props.newSelector ? nextSelectorRuleId(selector.trim(), props.rules) : original.id;
  const priorityValue = /^-?\d{1,9}$/.test(priority.trim()) ? Number(priority.trim()) : undefined;

  const candidate: TurnRoutingRule = {
    id,
    priority: priorityValue ?? 0,
    enabled,
    match: {
      ...otherMatch,
      selector: selector.trim(),
      ...(caller ? { callerKind: caller } : {}),
      ...(role.trim() ? { role: role.trim() } : {}),
      ...(provenance.trim() ? { provenance: provenance.trim() } : {}),
    },
    set: {
      ...otherSet,
      ...(current
        ? { backend: current.backend, model: current.model }
        : keepsOriginalModel
          ? { ...(originalBackend ? { backend: originalBackend } : {}), ...(originalModel ? { model: originalModel } : {}) }
          : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
    },
  };
  const problem = priorityValue === undefined ? "Priority is a whole number." : checkSelectorRule(candidate);
  const version = props.isNew ? 0 : props.rules.find(rule => rule.id === id)?.version;
  const draftKey = JSON.stringify([candidate, options, props.rules]);
  const [testedKey, setTestedKey] = useState("");
  const preserved = describeMatch({ ...candidate, match: otherMatch });

  const save = async () => {
    if (problem) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await props.factoryRouting({ action: "upsert", rule: candidate, expectedVersion: version });
      props.onSaved(result.rules);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  };

  const dryRun = async () => {
    // The request asks for a model the rule's own conditions accept.
    const { match } = candidate;
    const asked = options.find((option) =>
      (!match.backend || option.backend === match.backend) && (!match.model || option.model === match.model))
      ?? options[0];
    if (problem || !asked) return;
    setBusy(true);
    setError(undefined);
    try {
      setTestedKey(draftKey);
      setDecision(undefined);
      // Use the stock request as a sample without narrowing the saved predicates.
      const stock = stockSelectors.find(item => item.selector === match.selector);
      const sampleCaller = match.callerKind ?? stock?.callerKind;
      const sampleRole = match.role ?? stock?.role;
      const sampleStep = match.stepKind ?? (sampleCaller === "script" ? "prompt" : sampleRole);
      const context: TurnRouteContext = {
        ...(stock && stock.callerKind === sampleCaller ? { provenance: stock.provenance } : {}),
        ...match, backend: match.backend ?? asked.backend,
        ...(sampleCaller ? { callerKind: sampleCaller } : {}),
        ...(sampleRole ? { role: sampleRole } : {}),
        ...(sampleStep ? { stepKind: sampleStep } : {}),
        ...(sampleCaller === "script" && sampleStep === "prompt" && !match.model ? {} : { model: match.model ?? asked.model }),
      };
      const result = await props.factoryRouting({ action: "preview", context, rule: candidate });
      setDecision(result.decision);
    } catch (cause) {
      setDecision(undefined);
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const unavailable = model && !current
    ? [originalBackend, originalModel].filter(Boolean).join(" · ")
    : undefined;

  return createPortal(
    <div className="settings-confirm-modal" role="presentation">
      <div
        ref={ref}
        aria-labelledby={headingId}
        aria-modal="true"
        className="settings-confirm-dialog save-prompt-dialog model-selectors__dialog"
        role="dialog"
        tabIndex={-1}
      >
        <h2 id={headingId}>
          {props.newSelector ? "New selector" : props.isNew ? `Add rule to ${original.match.selector}` : `Edit rule ${original.id}`}
        </h2>
        <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <label className="save-prompt-dialog__field">
            <span>Selector</span>
            <input
              aria-label="Selector"
              className="settings-input"
              disabled={busy}
              placeholder="review-cheap"
              readOnly={!props.newSelector}
              spellCheck={false}
              value={selector}
              onChange={(event) => setSelector(event.target.value)}
            />
          </label>
          <div className="model-selectors__dialog-grid">
            <label className="save-prompt-dialog__field">
              <span>Caller</span>
              <Select<string>
                aria-label="Caller"
                className="settings-select"
                disabled={busy}
                options={[
                  { value: "", label: "Any caller" },
                  ...callerOptions,
                  ...(callerKind && !callerOptions.some(option => option.value === callerKind)
                    ? [{ value: callerKind, label: callerKind }] : []),
                ]}
                value={caller}
                onChange={setCaller}
              />
            </label>
            <label className="save-prompt-dialog__field">
              <span>Provenance</span>
              <input
                aria-label="Provenance"
                className="settings-input"
                disabled={busy}
                placeholder="Any"
                spellCheck={false}
                value={provenance}
                onChange={(event) => setProvenance(event.target.value)}
              />
            </label>
            <label className="save-prompt-dialog__field">
              <span>Role</span>
              <input aria-label="Role" className="settings-input" disabled={busy} placeholder="Any"
                value={role} onChange={event => setRole(event.target.value)} />
            </label>
            <label className="save-prompt-dialog__field">
              <span>Model</span>
              <ModelPicker
                disabled={busy}
                emptyLabel="Caller's model"
                label="Model"
                options={options}
                unavailable={unavailable}
                value={model}
                onChange={(next) => {
                  setModel(next);
                  const picked = options.find((option) => option.value === next);
                  if (picked && effort && !picked.efforts.includes(effort)) setEffort("");
                }}
              />
            </label>
            <label className="save-prompt-dialog__field">
              <span>Reasoning effort</span>
              <Select<string>
                aria-label="Reasoning effort"
                className="settings-select"
                disabled={busy}
                options={[
                  { value: "", label: "Caller's effort" },
                  ...(effort && !efforts.includes(effort) ? [{ value: effort, label: `${effort} (unavailable)`, disabled: true }] : []),
                  ...efforts.map((value) => ({ value, label: value })),
                ]}
                value={effort}
                onChange={setEffort}
              />
            </label>
            <label className="save-prompt-dialog__field">
              <span>Priority</span>
              <input
                aria-label="Priority"
                className="settings-input"
                disabled={busy}
                inputMode="numeric"
                value={priority}
                onChange={(event) => setPriority(event.target.value)}
              />
            </label>
            <span className="save-prompt-dialog__field model-selectors__enabled">
              <span aria-hidden="true">Enabled</span>
              <SettingsSwitch checked={enabled} disabled={busy} label="Enabled" onChange={setEnabled} />
            </span>
          </div>
          {preserved ? (
            <p className="save-prompt-dialog__hint">This rule still matches {preserved}.</p>
          ) : null}
          <p className="save-prompt-dialog__hint">
            {problem ?? `Rule ID ${id}${version ? ` (v${version})` : ""}. Higher priority wins per field.`}
          </p>
          {error ? <p className="settings-row__error" role="alert">{error}</p> : null}
          <div className="model-selectors__result" role="status">
            {decision && testedKey === draftKey ? <RouteDecisionView decision={decision} /> : null}
          </div>
          <div className="settings-confirm-dialog__actions">
            <button className="button button--secondary" disabled={busy} type="button" onClick={props.onClose}>Cancel</button>
            <button
              className="button button--secondary"
              disabled={busy || Boolean(problem) || options.length === 0}
              type="button"
              onClick={() => { void dryRun(); }}
            >
              Dry run
            </button>
            <button className="button button--primary" disabled={busy || Boolean(problem)} type="submit">
              {props.isNew ? "Add rule" : "Save rule"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}

function DeleteSelectorRuleDialog(props: {
  rule: StoredTurnRoutingRule;
  returnFocus: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onDelete: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const headingId = useId();
  const onCancel = props.onCancel;
  const close = useCallback(() => { if (!busy) onCancel(); }, [busy, onCancel]);
  const dialogRef = useModalDialog({ onClose: close, returnFocus: props.returnFocus });
  return createPortal(
    <div className="settings-confirm-modal" role="presentation">
      <div ref={dialogRef} aria-labelledby={headingId} aria-modal="true" className="settings-confirm-dialog" role="dialog">
        <h2 id={headingId}>Delete rule {props.rule.id}?</h2>
        <p>
          Requests for {props.rule.match.selector} stop using {describeTarget(props.rule.set) || "this rule"}.
          Other rules for the selector still apply.
        </p>
        {error ? <p className="settings-row__error" role="alert">{error}</p> : null}
        <div className="settings-confirm-dialog__actions">
          <button className="button button--secondary" disabled={busy} type="button" onClick={props.onCancel}>
            Cancel
          </button>
          <button
            className="button button--danger"
            disabled={busy}
            type="button"
            onClick={() => {
              setBusy(true);
              setError(undefined);
              props.onDelete().catch((cause: unknown) => {
                setError(errorMessage(cause));
                setBusy(false);
              });
            }}
          >
            {busy ? "Deleting…" : "Delete Rule"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
