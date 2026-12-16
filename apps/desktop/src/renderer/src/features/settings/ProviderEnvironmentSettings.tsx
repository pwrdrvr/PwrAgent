import { useMemo, useRef, useState, type FormEvent } from "react";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import {
  claudeOverlayUsesAlternateEndpoint,
  providerEnvKeyEligibilityAt,
  providerEnvBaseUrl,
  tidyProviderEnvOverlay,
  validateProviderCustomModels,
  validateProviderEnvEntries,
  type ProviderCustomModel,
  type ProviderEnvEntry,
  type ProviderEnvOverlay,
} from "@pwragent/shared/provider-env-overlays";
import type { DesktopApi } from "../../lib/desktop-api";
import { ApiKeyPicker } from "./ApiKeyPicker";
import { SegmentedControl, SettingsSection } from "./SettingsLayout";
import { providerEnvHint, providerEnvPresets } from "./provider-env-presets";
import { appendRowKeys, displayRowKeys, removeRowKey } from "./provider-env-row-keys";
import { useSettingsDraft } from "./useSettingsDraft";
import { useUnsavedSettingsChanges } from "./UnsavedSettingsChanges";
import "./provider-environment-settings.css";

type EditorRow = { name: string; kind: "literal" | "secretRef"; value: string; apiKeyId: string };
type EditorState = { env: EditorRow[]; models: ProviderCustomModel[] };

const EMPTY_OVERLAY: ProviderEnvOverlay = { env: [], customModels: [] };

function editorState(overlay: ProviderEnvOverlay | undefined): EditorState {
  const saved = overlay ?? EMPTY_OVERLAY;
  return {
    env: saved.env.map((entry) => entry.value.kind === "secretRef"
      ? { name: entry.name, kind: "secretRef", value: "", apiKeyId: entry.value.apiKeyId }
      : { name: entry.name, kind: "literal", value: entry.value.value, apiKeyId: "" }),
    models: saved.customModels.map((model) => ({ ...model })),
  };
}

function overlayFromEditor(state: EditorState): ProviderEnvOverlay {
  return tidyProviderEnvOverlay({
    env: state.env.map((row): ProviderEnvEntry => ({
      name: row.name,
      value: row.kind === "secretRef"
        ? { kind: "secretRef", apiKeyId: row.apiKeyId }
        : { kind: "literal", value: row.value },
    })),
    customModels: state.models,
  });
}

/**
 * Each row's problem, worded for that row. Vault rows also need a key that
 * exists, is enabled for Agent environment and, when pinned, matches this
 * agent's base URL.
 */
export function providerEnvRowProblems(
  backendId: string,
  overlay: ProviderEnvOverlay,
  keys: NonNullable<DesktopSettingsSnapshot["apiKeys"]>["keys"],
): Map<number, string> {
  const problems = new Map<number, string>();
  for (const problem of validateProviderEnvEntries(backendId, overlay.env)) {
    problems.set(problem.index, problem.message);
  }
  // Looked up once for all rows, so a render reads the rows a fixed number of times.
  const baseUrl = providerEnvBaseUrl(overlay.env);
  const keysById = new Map(keys.map((key) => [key.id, key]));
  overlay.env.forEach((entry, index) => {
    if (problems.has(index) || entry.value.kind !== "secretRef") return;
    const record = keysById.get(entry.value.apiKeyId);
    if (!record) {
      problems.set(index, "This vault key was deleted. Choose another.");
      return;
    }
    const eligibility = providerEnvKeyEligibilityAt(record, baseUrl);
    if (!eligibility.enabled) {
      problems.set(index, `${record.name} is not enabled for Agent environment.`);
    } else if (eligibility.originMismatch) {
      problems.set(index, `${record.name} only works with ${record.baseUrl}. Set the base URL variable to that address.`);
    } else if (!record.secretStored) {
      problems.set(index, `${record.name} has no stored value. Replace it in API keys.`);
    } else if (record.expiresAt && !(Date.parse(record.expiresAt) > Date.now())) {
      problems.set(index, `${record.name} has expired. Replace it in API keys or choose another.`);
    }
  });
  return problems;
}

/**
 * The Environment and models section of a Claude or ACP agent's Settings
 * pane: variables PwrAgent adds when it starts the agent, and model IDs to
 * offer beside the agent's own list. An explicit-save form.
 */
export function ProviderEnvironmentSettings(props: {
  /** `claude` or `acp:<id>`. */
  backendId: string;
  providerLabel: string;
  snapshot: DesktopSettingsSnapshot;
  desktopApi?: DesktopApi;
  saving: boolean;
  /** Resolves false when the write failed. */
  onSave: (overlay: ProviderEnvOverlay) => Promise<boolean>;
  onApplySnapshot?: (snapshot: DesktopSettingsSnapshot) => void;
}) {
  const savedOverlay = props.snapshot.models.providerEnvOverlays?.[props.backendId];
  const savedJson = useMemo(() => JSON.stringify(editorState(savedOverlay)), [savedOverlay]);
  const draft = useSettingsDraft({ json: savedJson });
  const state = JSON.parse(draft.values.json) as EditorState;
  const setState = (next: EditorState) => draft.set("json", JSON.stringify(next));
  const keys = props.snapshot.apiKeys?.keys ?? [];
  const overlay = overlayFromEditor(state);
  const rowProblems = providerEnvRowProblems(props.backendId, overlay, keys);
  const modelProblems = validateProviderCustomModels(overlay.customModels);
  const [attempted, setAttempted] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [modelDraft, setModelDraft] = useState({ id: "", label: "", contextWindow: "" });
  const [modelError, setModelError] = useState<string>();
  const sectionRef = useRef<HTMLDivElement>(null);
  // React keys for the rows (provider-env-row-keys.ts). A removal takes its
  // key along, so the rows after it keep theirs and their pickers' state.
  const nextRowKey = useRef(0);
  const [storedRowKeys, setStoredRowKeys] = useState<string[]>([]);
  const rowKeys = displayRowKeys(storedRowKeys, state.env.length);
  const addRowKeys = (count: number) => setStoredRowKeys(appendRowKeys(rowKeys, count, () => `new-${nextRowKey.current++}`));
  const discardDraft = () => {
    draft.discard();
    // The saved rows come back; their keys start over from their positions.
    setStoredRowKeys([]);
  };
  const presets = providerEnvPresets(props.backendId);
  const baseUrl = providerEnvBaseUrl(overlay.env);
  const exampleModels = presets.find((preset) => preset.rows.every((row) =>
    state.env.some((existing) => existing.name.trim().toUpperCase() === row.name)))?.exampleModels;

  const updateRow = (index: number, next: Partial<EditorRow>) => {
    setSaved(false);
    setState({ ...state, env: state.env.map((row, i) => i === index ? { ...row, ...next } : row) });
  };

  const submit = async (): Promise<boolean> => {
    setAttempted(true);
    setSaveError(undefined);
    if (rowProblems.size > 0 || modelProblems.length > 0) {
      sectionRef.current?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
      return false;
    }
    let ok: boolean;
    try {
      ok = await props.onSave(overlay);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Could not save the environment.");
      return false;
    }
    if (ok) {
      draft.discard();
      setAttempted(false);
      setSaved(true);
    } else {
      setSaveError("Could not save the environment.");
    }
    return ok;
  };

  useUnsavedSettingsChanges(draft.dirty
    ? { label: `${props.providerLabel} environment and models`, save: submit, discard: discardDraft }
    : undefined);

  const addModel = (event: FormEvent) => {
    event.preventDefault();
    const contextText = modelDraft.contextWindow.replace(/[,_\s]/gu, "");
    const contextWindow = contextText ? Number(contextText) : undefined;
    const candidate: ProviderCustomModel = {
      id: modelDraft.id.trim(),
      ...(modelDraft.label.trim() ? { label: modelDraft.label.trim() } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
    if (contextText && !/^\d+$/u.test(contextText)) {
      setModelError("Context window is a whole number of tokens from 1,000 to 10,000,000, or blank.");
      return;
    }
    const problem = validateProviderCustomModels([...overlay.customModels, candidate])
      .find((entry) => entry.index === overlay.customModels.length);
    if (problem) {
      setModelError(problem.message);
      return;
    }
    setModelError(undefined);
    setSaved(false);
    setState({ ...state, models: [...state.models, candidate] });
    setModelDraft({ id: "", label: "", contextWindow: "" });
  };

  const routesAway = props.backendId === "claude" && claudeOverlayUsesAlternateEndpoint(overlay.env);

  return (
    <SettingsSection
      eyebrow="Launch"
      title="Environment and models"
      sectionId="environment"
      description={`Variables PwrAgent adds when it starts ${props.providerLabel}, and model IDs to offer beside the ones it lists.`}
    >
      <div className="provider-env" ref={sectionRef}>
        <div className="provider-env__group">
          <h4 className="provider-env__title">Environment</h4>
          <p className="provider-env__sub">Keys come from the API key vault. config.toml keeps only the key's name and id.</p>
          {presets.length > 0 ? (
            <div className="provider-env__presets" role="group" aria-label="Start from a preset">
              <span className="provider-env__presets-label">Start from</span>
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  className="button button--secondary provider-env__preset"
                  disabled={props.saving}
                  type="button"
                  onClick={() => {
                    const names = new Set(state.env.map((row) => row.name.trim().toUpperCase()));
                    const added = preset.rows
                      .filter((row) => !names.has(row.name))
                      .map((row): EditorRow => ({
                        name: row.name,
                        kind: row.secret ? "secretRef" : "literal",
                        value: row.value ?? "",
                        apiKeyId: "",
                      }));
                    setSaved(false);
                    addRowKeys(added.length);
                    setState({ ...state, env: [...state.env, ...added] });
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          ) : null}
          {routesAway ? (
            <p className="provider-env__note" role="note">
              <strong>Claude turn keys are off with this setup.</strong>{" "}
              Routing rules that pick an Anthropic turn key send it to api.anthropic.com, so PwrAgent refuses them while Claude Code uses another endpoint.
            </p>
          ) : null}
          {state.env.length === 0 ? (
            <p className="provider-env__empty">No variables. {props.providerLabel} starts with your login environment.</p>
          ) : (
            <ul className="provider-env__rows">
              {state.env.map((row, index) => {
                // Saved rows show their problems too: a vault key can be
                // deleted, disabled or expire after the rows were saved.
                const problem = rowProblems.get(index);
                const hint = providerEnvHint(row.name);
                const nameId = `provider-env-${props.backendId}-${index}-name`;
                const metaId = `provider-env-${props.backendId}-${index}-meta`;
                const label = row.name.trim() || `variable ${index + 1}`;
                return (
                  <li key={rowKeys[index]} className={`provider-env__row${problem ? " provider-env__row--error" : ""}`}>
                    <input
                      aria-describedby={problem || hint ? metaId : undefined}
                      aria-invalid={problem ? "true" : undefined}
                      aria-label={`Name of ${label}`}
                      autoComplete="off"
                      className="settings-input provider-env__name"
                      disabled={props.saving}
                      id={nameId}
                      placeholder="VARIABLE_NAME"
                      spellCheck={false}
                      value={row.name}
                      onChange={(event) => updateRow(index, { name: event.currentTarget.value })}
                    />
                    <SegmentedControl<EditorRow["kind"]>
                      disabled={props.saving}
                      label={`Value source for ${label}`}
                      options={[
                        { label: "Value", value: "literal" },
                        { label: "Vault key", value: "secretRef" },
                      ]}
                      value={row.kind}
                      onChange={(kind) => updateRow(index, { kind })}
                    />
                    <div className="provider-env__value">
                      {row.kind === "literal" ? (
                        <input
                          aria-describedby={problem || hint ? metaId : undefined}
                          aria-label={`Value of ${label}`}
                          autoComplete="off"
                          className="settings-input provider-env__literal"
                          disabled={props.saving}
                          placeholder="value"
                          spellCheck={false}
                          value={row.value}
                          onChange={(event) => updateRow(index, { value: event.currentTarget.value })}
                        />
                      ) : (
                        <ApiKeyPicker
                          inline
                          deferBind
                          label={`Vault key for ${label}`}
                          feature="agent_environment"
                          snapshot={props.snapshot}
                          desktopApi={props.desktopApi}
                          selectedKeyId={row.apiKeyId || undefined}
                          endpointUrl={baseUrl}
                          disabled={props.saving}
                          onApplySnapshot={props.onApplySnapshot}
                          onSelectKeyId={(apiKeyId) => updateRow(index, { apiKeyId: apiKeyId ?? "" })}
                        />
                      )}
                    </div>
                    <button
                      aria-label={`Remove ${label}`}
                      className="button button--ghost provider-env__remove"
                      disabled={props.saving}
                      type="button"
                      onClick={() => {
                        setSaved(false);
                        setStoredRowKeys(removeRowKey(rowKeys, index));
                        setState({ ...state, env: state.env.filter((_, i) => i !== index) });
                      }}
                    >
                      Remove
                    </button>
                    {problem || hint ? (
                      <p
                        className={`provider-env__meta${problem ? " provider-env__meta--error" : ""}`}
                        id={metaId}
                        role={problem && attempted ? "alert" : undefined}
                      >
                        {problem ?? hint}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
          <div className="settings-inline-actions">
            <button
              className="button button--secondary"
              disabled={props.saving}
              type="button"
              onClick={() => {
                setSaved(false);
                addRowKeys(1);
                setState({ ...state, env: [...state.env, { name: "", kind: "literal", value: "", apiKeyId: "" }] });
              }}
            >
              Add variable
            </button>
          </div>
        </div>

        <div className="provider-env__group">
          <h4 className="provider-env__title">Custom models</h4>
          <p className="provider-env__sub">Shown in the model picker and usable in routing rules. {props.providerLabel} receives the ID as written.</p>
          {state.models.length > 0 ? (
            <ul className="provider-env__models">
              {state.models.map((model, index) => (
                <li key={model.id || index} className="provider-env__model">
                  <div className="provider-env__model-text">
                    <span className="provider-env__model-id">{model.id}</span>
                    <span className="provider-env__model-line">
                      {model.label ?? "No label"}
                      {" · "}
                      {model.contextWindow !== undefined
                        ? `${model.contextWindow.toLocaleString("en-US")} tokens`
                        : "Window from the model"}
                    </span>
                  </div>
                  <button
                    aria-label={`Remove ${model.id}`}
                    className="button button--ghost"
                    disabled={props.saving}
                    type="button"
                    onClick={() => {
                      setSaved(false);
                      setState({ ...state, models: state.models.filter((_, i) => i !== index) });
                    }}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <form className="provider-env__model-form" noValidate onSubmit={addModel}>
            <label className="provider-env__field">
              <span>Model ID</span>
              <input
                aria-invalid={modelError ? "true" : undefined}
                autoComplete="off"
                className="settings-input provider-env__literal"
                disabled={props.saving}
                placeholder={exampleModels?.[0] ?? "provider/model-id"}
                spellCheck={false}
                value={modelDraft.id}
                onChange={(event) => setModelDraft({ ...modelDraft, id: event.currentTarget.value })}
              />
            </label>
            <label className="provider-env__field">
              <span>Label (optional)</span>
              <input
                autoComplete="off"
                className="settings-input"
                disabled={props.saving}
                value={modelDraft.label}
                onChange={(event) => setModelDraft({ ...modelDraft, label: event.currentTarget.value })}
              />
            </label>
            <label className="provider-env__field">
              <span>Context window (tokens)</span>
              <input
                autoComplete="off"
                className="settings-input provider-env__literal"
                disabled={props.saving}
                inputMode="numeric"
                placeholder="200000"
                value={modelDraft.contextWindow}
                onChange={(event) => setModelDraft({ ...modelDraft, contextWindow: event.currentTarget.value })}
              />
            </label>
            <button className="button button--secondary" disabled={props.saving} type="submit">Add model</button>
            {modelError ? <p className="settings-error provider-env__wide" role="alert">{modelError}</p> : null}
            {exampleModels?.length ? (
              <p className="provider-env__sub provider-env__wide">Examples for this provider: {exampleModels.join(", ")}</p>
            ) : null}
          </form>
          {attempted && modelProblems[0] ? (
            <p className="settings-error" role="alert">{`Custom model ${modelProblems[0].index + 1}: ${modelProblems[0].message}`}</p>
          ) : null}
        </div>

        <div className="provider-env__savebar">
          <p className="provider-env__sub provider-env__savebar-note">
            {props.backendId === "claude"
              ? "Applies to new Claude sessions now. Running sessions pick it up before their next turn."
              : `Applies when PwrAgent next starts ${props.providerLabel}. An idle agent restarts with it.`}
          </p>
          {saveError ? <p className="settings-error" role="alert">{saveError}</p> : null}
          {saved && !draft.dirty ? <span className="provider-env__saved" role="status">Saved</span> : null}
          <button
            aria-label="Discard environment and models changes"
            className="button button--ghost"
            disabled={props.saving || !draft.dirty}
            type="button"
            onClick={() => {
              discardDraft();
              setAttempted(false);
              setSaveError(undefined);
            }}
          >
            Discard
          </button>
          <button
            aria-label="Save environment and models"
            className="button button--primary"
            disabled={props.saving || !draft.dirty}
            type="button"
            onClick={() => { void submit(); }}
          >
            Save
          </button>
        </div>
      </div>
    </SettingsSection>
  );
}
