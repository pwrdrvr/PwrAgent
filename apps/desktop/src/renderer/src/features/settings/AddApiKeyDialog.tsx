import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  API_KEY_EXPIRY_PRESETS,
  API_KEY_FEATURE_META,
  API_KEY_NAME_MAX_LENGTH,
  API_KEY_NOTE_MAX_LENGTH,
  API_KEY_PROVIDER_META,
  API_KEY_PROVIDERS,
  compatibleFeaturesForProvider,
  defaultAllowedFeaturesForProvider,
  computeApiKeySha256Prefix,
  computeExpiryPresetDate,
  detectApiKeyProvider,
  isFeatureCompatibleWithProvider,
  detectJwtExpiresAt,
  findDuplicateApiKeys,
  formatApiKeyDateInput,
  suggestApiKeyName,
  validateApiKeyBaseUrl,
  validateApiKeyName,
  validateApiKeyNote,
  validateApiKeyRawValue,
  validateOpenAiDashboardId,
  type ApiKeyExpiresAtSource,
  type ApiKeyExpiryPreset,
  type ApiKeyFeatureId,
  type ApiKeyProvider,
  type DesktopApiKeySnapshotEntry,
} from "@pwragent/shared/api-keys";
import type {
  CreateApiKeyRequest,
  DesktopSettingsSnapshot,
  TestApiKeyResponse,
} from "@pwragent/shared/contracts/settings";
import { Select } from "../../components/Select";
import { CloseIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { useModalDialog } from "../../lib/useModalDialog";
import "./api-keys-settings.css";

const PRESET_LABELS: Record<ApiKeyExpiryPreset, string> = {
  never: "Never",
  "30d": "30d",
  "90d": "90d",
  "1y": "1y",
};

export type AddApiKeyBindTarget = {
  feature: ApiKeyFeatureId;
  targetId?: string;
  label?: string;
};

function isFeatureCurrentlyUnbound(
  snapshot: DesktopSettingsSnapshot,
  feature: ApiKeyFeatureId,
): boolean {
  const legacy = snapshot.apiKeys?.legacySlots;
  switch (feature) {
    case "audio_transcription":
      return !snapshot.models.audioTranscriptionApiKeyId && !legacy?.audioTranscription;
    case "openai_decisions":
      return !snapshot.models.openaiDecisions?.apiKeyId && !legacy?.openaiDecisions;
    case "decision_jev":
      return !snapshot.models.decisionModels?.jev?.apiKeyId && !legacy?.decisionJev;
    case "decision_local":
      return !snapshot.models.decisionModels?.local?.apiKeyId && !legacy?.decisionLocal;
    case "research_mathos":
      return !snapshot.research?.mathos?.apiKeyId && !legacy?.researchMathos;
    case "research_harness_model":
      return !snapshot.research?.harness?.apiKeyId && !snapshot.research?.harness?.apiKeyEnv;
    case "embeddings": // Key selection happens in the Embeddings form.
    case "claude_turn":
    case "agent_environment":
    case "codex_model_provider":
    case "outpost_model_proxy":
      return false;
  }
}

export function AddApiKeyDialog(props: {
  snapshot: DesktopSettingsSnapshot;
  desktopApi?: DesktopApi;
  initialProvider?: ApiKeyProvider;
  /** Restrict provider choices when opened from a single-provider feature picker. */
  allowedProviders?: readonly ApiKeyProvider[];
  /** Optional target feature (and Codex provider id) that should immediately select this key on save. */
  bindTarget?: AddApiKeyBindTarget;
  /** Feature whose config binding is deferred to a parent draft form (do not auto-bind on create). */
  suppressAutoBindFeature?: ApiKeyFeatureId;
  /** Pre-fill base URL origin pin when opened from a custom endpoint screen. */
  initialBaseUrl?: string;
  onCreated: (
    key: DesktopApiKeySnapshotEntry | undefined,
    snapshot: DesktopSettingsSnapshot,
  ) => void;
  onClose: () => void;
}) {
  const existingKeys = useMemo(
    () => props.snapshot.apiKeys?.keys ?? [],
    [props.snapshot.apiKeys?.keys],
  );
  const providerChoices = props.allowedProviders?.length
    ? props.allowedProviders
    : API_KEY_PROVIDERS;
  const defaultProvider: ApiKeyProvider =
    props.initialProvider && providerChoices.includes(props.initialProvider)
      ? props.initialProvider
      : providerChoices[0] ?? "openai";

  const keyInputRef = useRef<HTMLInputElement>(null);
  const [rawValue, setRawValue] = useState("");
  const [revealKey, setRevealKey] = useState(false);
  const [provider, setProvider] = useState<ApiKeyProvider>(defaultProvider);
  const [providerManuallyChosen, setProviderManuallyChosen] = useState(false);
  const [name, setName] = useState(() => suggestApiKeyName(defaultProvider, existingKeys));
  const [nameEdited, setNameEdited] = useState(false);
  const [note, setNote] = useState("");
  const [expiresAt, setExpiresAt] = useState<string>("");
  const [expiresAtSource, setExpiresAtSource] = useState<ApiKeyExpiresAtSource | undefined>(undefined);
  const [activePreset, setActivePreset] = useState<ApiKeyExpiryPreset | undefined>("never");
  const [organizationId, setOrganizationId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [baseUrl, setBaseUrl] = useState(props.initialBaseUrl ?? "");
  // The feature the dialog was opened for is ticked even when it is opt-in,
  // so the new key can be picked where the operator asked for it.
  const openedFor = props.bindTarget?.feature ?? props.suppressAutoBindFeature;
  const initialAllowedFeatures = (nextProvider: ApiKeyProvider): ApiKeyFeatureId[] => {
    const defaults = defaultAllowedFeaturesForProvider(nextProvider);
    return openedFor && !defaults.includes(openedFor) && isFeatureCompatibleWithProvider(nextProvider, openedFor)
      ? [...defaults, openedFor]
      : defaults;
  };
  const [allowedFeatures, setAllowedFeatures] = useState<ApiKeyFeatureId[]>(
    () => initialAllowedFeatures(defaultProvider),
  );
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestApiKeyResponse>();
  const [error, setError] = useState<string>();

  const contentRef = useModalDialog({
    onClose: () => {
      if (!saving) props.onClose();
    },
    initialFocus: keyInputRef,
  });

  const compatibleFeatures = useMemo(
    () => compatibleFeaturesForProvider(provider),
    [provider],
  );
  const providerMeta = API_KEY_PROVIDER_META[provider];

  const duplicates = useMemo(() => {
    const trimmed = rawValue.trim();
    if (trimmed.length < 6) return [];
    const prefix = computeApiKeySha256Prefix(trimmed);
    return findDuplicateApiKeys(existingKeys, prefix);
  }, [existingKeys, rawValue]);

  const applyProviderChange = (nextProvider: ApiKeyProvider, manual: boolean) => {
    setProvider(nextProvider);
    if (manual) setProviderManuallyChosen(true);
    setAllowedFeatures(initialAllowedFeatures(nextProvider));
    if (!nameEdited) {
      setName(suggestApiKeyName(nextProvider, existingKeys));
    }
    setTestResult(undefined);
  };

  const handleKeyChange = (nextRaw: string) => {
    setRawValue(nextRaw);
    setError(undefined);
    setTestResult(undefined);

    const detected = detectApiKeyProvider(nextRaw);
    if (detected && !providerManuallyChosen && providerChoices.includes(detected)) {
      if (detected !== provider) {
        applyProviderChange(detected, false);
      } else if (!nameEdited && !name.trim()) {
        setName(suggestApiKeyName(detected, existingKeys));
      }
    }

    const jwtExpiry = detectJwtExpiresAt(nextRaw);
    if (jwtExpiry && (!expiresAt || expiresAtSource === "detected")) {
      setExpiresAt(jwtExpiry);
      setExpiresAtSource("detected");
      setActivePreset(undefined);
    } else if (!jwtExpiry && expiresAtSource === "detected") {
      setExpiresAt("");
      setExpiresAtSource(undefined);
      setActivePreset("never");
    }
  };

  const handlePresetClick = (preset: ApiKeyExpiryPreset) => {
    setActivePreset(preset);
    const date = computeExpiryPresetDate(preset);
    setExpiresAt(date ?? "");
    setExpiresAtSource(date ? "user" : undefined);
  };

  const handleDateChange = (dateValue: string) => {
    setActivePreset(dateValue ? undefined : "never");
    setExpiresAt(dateValue);
    setExpiresAtSource(dateValue ? "user" : undefined);
  };

  const allSelected =
    compatibleFeatures.length > 0
    && compatibleFeatures.every((feature) => allowedFeatures.includes(feature));

  const toggleAllFeatures = () => {
    if (allSelected) {
      setAllowedFeatures([]);
    } else {
      setAllowedFeatures([...compatibleFeatures]);
    }
  };

  const toggleFeature = (feature: ApiKeyFeatureId) => {
    setAllowedFeatures((current) =>
      current.includes(feature)
        ? current.filter((item) => item !== feature)
        : [...current, feature],
    );
  };

  const handleTest = async () => {
    if (!props.desktopApi?.testApiKey || testing) return;
    const valueProblem = validateApiKeyRawValue(rawValue);
    if (valueProblem) {
      setError(valueProblem);
      return;
    }
    setError(undefined);
    setTesting(true);
    try {
      const response = await props.desktopApi.testApiKey({
        provider,
        value: rawValue.trim(),
        ...(provider === "openai" && organizationId.trim()
          ? { organizationId: organizationId.trim() }
          : {}),
        ...(provider === "openai" && projectId.trim()
          ? { projectId: projectId.trim() }
          : {}),
        ...(provider === "custom" && baseUrl.trim()
          ? { baseUrl: baseUrl.trim() }
          : {}),
      });
      setTestResult(response);
      if (response.detectedExpiresAt && (!expiresAt || expiresAtSource === "detected")) {
        setExpiresAt(response.detectedExpiresAt);
        setExpiresAtSource(response.detectedExpiresAtSource ?? "detected");
        setActivePreset(undefined);
      }
    } catch (testError) {
      setTestResult({
        ok: false,
        summary: testError instanceof Error ? testError.message : "Verification failed.",
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async () => {
    if (saving) return;
    if (!props.desktopApi?.createApiKey) {
      setError("API key storage is unavailable in this window.");
      return;
    }
    const valueProblem = validateApiKeyRawValue(rawValue);
    if (valueProblem) {
      setError(valueProblem);
      return;
    }
    const nameProblem = validateApiKeyName(name, provider, existingKeys);
    if (nameProblem) {
      setError(nameProblem);
      return;
    }
    const noteProblem = validateApiKeyNote(note);
    if (noteProblem) {
      setError(noteProblem);
      return;
    }
    if (provider === "openai") {
      const orgProblem = validateOpenAiDashboardId(organizationId);
      if (orgProblem) {
        setError(`Organization ID: ${orgProblem}`);
        return;
      }
      const projProblem = validateOpenAiDashboardId(projectId);
      if (projProblem) {
        setError(`Project ID: ${projProblem}`);
        return;
      }
    }
    if (provider === "custom") {
      const baseResult = validateApiKeyBaseUrl(baseUrl);
      if (!baseResult.ok) {
        setError(baseResult.error);
        return;
      }
    }

    const bindFeatures: NonNullable<CreateApiKeyRequest["bindFeatures"]> = [];
    if (props.bindTarget && allowedFeatures.includes(props.bindTarget.feature)) {
      bindFeatures.push({
        feature: props.bindTarget.feature,
        ...(props.bindTarget.targetId ? { targetId: props.bindTarget.targetId } : {}),
        force: true,
      });
    }
    for (const feature of allowedFeatures) {
      if (props.bindTarget && feature === props.bindTarget.feature) continue;
      if (props.suppressAutoBindFeature && feature === props.suppressAutoBindFeature) continue;
      if (API_KEY_FEATURE_META[feature].singleton && isFeatureCurrentlyUnbound(props.snapshot, feature)) {
        bindFeatures.push({ feature, force: false });
      }
    }

    setSaving(true);
    setError(undefined);
    try {
      const response = await props.desktopApi.createApiKey({
        provider,
        name: name.trim(),
        value: rawValue.trim(),
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(provider === "openai" && organizationId.trim()
          ? { organizationId: organizationId.trim() }
          : {}),
        ...(provider === "openai" && projectId.trim()
          ? { projectId: projectId.trim() }
          : {}),
        ...(provider === "custom" && baseUrl.trim()
          ? { baseUrl: baseUrl.trim() }
          : {}),
        ...(expiresAt ? { expiresAt, expiresAtSource: expiresAtSource ?? "user" } : {}),
        allowedFeatures,
        ...(bindFeatures.length > 0 ? { bindFeatures } : {}),
      });
      props.onCreated(response.key, response.snapshot);
      props.onClose();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not save API key.");
    } finally {
      setSaving(false);
    }
  };

  if (typeof document === "undefined") return null;

  const detectedProvider = detectApiKeyProvider(rawValue);
  const providerMismatchNotice =
    detectedProvider
    && detectedProvider !== provider
    && !providerChoices.includes(detectedProvider)
      ? `This key looks like a ${API_KEY_PROVIDER_META[detectedProvider].label} key.`
      : undefined;

  return createPortal(
    <div
      className="subagent-modal api-key-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-api-key-title"
      onClick={() => {
        if (!saving) props.onClose();
      }}
    >
      <div
        ref={contentRef}
        className="subagent-modal__content api-key-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="subagent-modal__head">
          <div className="subagent-modal__identity">
            <p className="decisions-setup__eyebrow">API Keys</p>
            <h2 className="subagent-modal__title" id="add-api-key-title">Add API key</h2>
            <p className="decisions-setup__lede">
              Stored encrypted in this profile’s local secret store. Never written to config.toml or federated.
            </p>
          </div>
          <div className="subagent-modal__actions">
            <button
              type="button"
              className="subagent-modal__close"
              aria-label="Close"
              disabled={saving}
              onClick={props.onClose}
            >
              <CloseIcon size={18} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="subagent-modal__body">
          <form
            className="api-key-form"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
          >
            <div className="api-key-form__field">
              <div className="api-key-form__label-row">
                <label className="api-key-form__label" htmlFor="add-api-key-value">
                  API key
                </label>
                {detectedProvider ? (
                  <span className="api-key-chip api-key-chip--detected">
                    Detected {API_KEY_PROVIDER_META[detectedProvider].label}
                  </span>
                ) : null}
              </div>
              <div className="api-key-form__secret-row">
                <input
                  ref={keyInputRef}
                  id="add-api-key-value"
                  aria-label="API key"
                  className="settings-input"
                  type={revealKey ? "text" : "password"}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={providerMeta.keyPlaceholder}
                  disabled={saving}
                  value={rawValue}
                  onChange={(event) => handleKeyChange(event.currentTarget.value)}
                />
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={saving}
                  onClick={() => setRevealKey((current) => !current)}
                >
                  {revealKey ? "Hide" : "Show"}
                </button>
              </div>
              {providerMismatchNotice ? (
                <p className="api-key-banner api-key-banner--warn" role="status">
                  {providerMismatchNotice}
                </p>
              ) : null}
              {duplicates.length > 0 ? (
                <p className="api-key-banner api-key-banner--warn" role="status">
                  This key matches an existing saved key ({duplicates.map((entry) => entry.name).join(", ")}). You can reuse the existing key instead of saving a duplicate.
                </p>
              ) : null}
            </div>

            <div className="api-key-form__row">
              <div className="api-key-form__field">
                <label className="api-key-form__label" htmlFor="add-api-key-provider">
                  Provider
                </label>
                <Select
                  id="add-api-key-provider"
                  aria-label="Provider"
                  className="settings-input"
                  disabled={saving || providerChoices.length === 1}
                  value={provider}
                  options={providerChoices.map((entry) => ({
                    value: entry,
                    label: API_KEY_PROVIDER_META[entry].label,
                  }))}
                  onChange={(next) => applyProviderChange(next as ApiKeyProvider, true)}
                />
              </div>
              <div className="api-key-form__field">
                <label className="api-key-form__label" htmlFor="add-api-key-name">
                  Name
                </label>
                <input
                  id="add-api-key-name"
                  aria-label="Name"
                  className="settings-input"
                  maxLength={API_KEY_NAME_MAX_LENGTH}
                  placeholder={providerMeta.label}
                  disabled={saving}
                  value={name}
                  onChange={(event) => {
                    setName(event.currentTarget.value);
                    setNameEdited(true);
                    setError(undefined);
                  }}
                />
              </div>
            </div>

            <div className="api-key-form__field">
              <label className="api-key-form__label" htmlFor="add-api-key-note">
                Note (optional)
              </label>
              <textarea
                id="add-api-key-note"
                aria-label="Note"
                className="settings-input api-key-form__textarea"
                maxLength={API_KEY_NOTE_MAX_LENGTH}
                placeholder="Project name, spend limit, or account owner"
                rows={2}
                disabled={saving}
                value={note}
                onChange={(event) => setNote(event.currentTarget.value)}
              />
            </div>

            <div className="api-key-form__field">
              <div className="api-key-form__label-row">
                <label className="api-key-form__label" htmlFor="add-api-key-expiry">
                  Expiration (optional)
                </label>
                {expiresAt && expiresAtSource === "detected" ? (
                  <span className="api-key-chip api-key-chip--detected">Detected</span>
                ) : null}
              </div>
              <div className="api-key-form__expiry-row">
                <div className="api-key-form__presets" role="group" aria-label="Expiration presets">
                  {API_KEY_EXPIRY_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`api-key-preset-btn${activePreset === preset ? " is-active" : ""}`}
                      aria-pressed={activePreset === preset}
                      disabled={saving}
                      onClick={() => handlePresetClick(preset)}
                    >
                      {PRESET_LABELS[preset]}
                    </button>
                  ))}
                </div>
                <input
                  id="add-api-key-expiry"
                  aria-label="Expiration date"
                  className="settings-input api-key-form__date-input"
                  type="date"
                  disabled={saving}
                  value={formatApiKeyDateInput(expiresAt)}
                  onChange={(event) => handleDateChange(event.currentTarget.value)}
                />
              </div>
            </div>

            {providerMeta.supportsOrgProject ? (
              <details className="api-key-form__details">
                <summary>OpenAI Organization &amp; Project IDs (optional)</summary>
                <div className="api-key-form__details-body">
                  <div className="api-key-form__row">
                    <div className="api-key-form__field">
                      <label className="api-key-form__label" htmlFor="add-api-key-org">
                        Organization ID
                      </label>
                      <input
                        id="add-api-key-org"
                        aria-label="Organization ID"
                        className="settings-input"
                        placeholder="org-…"
                        spellCheck={false}
                        disabled={saving}
                        value={organizationId}
                        onChange={(event) => setOrganizationId(event.currentTarget.value)}
                      />
                    </div>
                    <div className="api-key-form__field">
                      <label className="api-key-form__label" htmlFor="add-api-key-project">
                        Project ID
                      </label>
                      <input
                        id="add-api-key-project"
                        aria-label="Project ID"
                        className="settings-input"
                        placeholder="proj_…"
                        spellCheck={false}
                        disabled={saving}
                        value={projectId}
                        onChange={(event) => setProjectId(event.currentTarget.value)}
                      />
                    </div>
                  </div>
                </div>
              </details>
            ) : null}

            {providerMeta.supportsBaseUrl ? (
              <details className="api-key-form__details" open={Boolean(props.initialBaseUrl)}>
                <summary>Endpoint origin pin (optional)</summary>
                <div className="api-key-form__details-body">
                  <div className="api-key-form__field">
                    <label className="api-key-form__label" htmlFor="add-api-key-base-url">
                      Base URL
                    </label>
                    <input
                      id="add-api-key-base-url"
                      aria-label="Base URL"
                      className="settings-input"
                      placeholder="https://api.example.com/v1"
                      spellCheck={false}
                      disabled={saving}
                      value={baseUrl}
                      onChange={(event) => setBaseUrl(event.currentTarget.value)}
                    />
                    <p className="api-key-form__hint">
                      When set, PwrAgent refuses to send this key to any other origin.
                    </p>
                  </div>
                </div>
              </details>
            ) : null}

            <div className="api-key-features">
              <div className="api-key-features__head">
                <span className="api-key-form__label">Enable for features</span>
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={saving}
                  onClick={toggleAllFeatures}
                >
                  {allSelected ? "Clear all" : "Select all"}
                </button>
              </div>
              <ul className="api-key-features__list">
                {compatibleFeatures.map((feature) => {
                  const meta = API_KEY_FEATURE_META[feature];
                  const checked = allowedFeatures.includes(feature);
                  const isDirectTarget = props.bindTarget?.feature === feature;
                  const isDeferredTarget = props.suppressAutoBindFeature === feature;
                  const unbound = meta.singleton && isFeatureCurrentlyUnbound(props.snapshot, feature);
                  const hint = !checked
                    ? meta.description
                    : isDirectTarget
                      ? `Will select for ${props.bindTarget?.label ?? meta.label}`
                      : isDeferredTarget
                        ? "Will select in this form (applied on Save)"
                        : feature === "embeddings"
                          ? "Available to pick in Embeddings"
                          : unbound
                            ? "Will auto-select (currently unset)"
                            : meta.singleton
                              ? "Available to pick (keeps current key)"
                              : "Available to pick for matching providers";
                  return (
                    <li key={feature} className="api-key-features__item">
                      <input
                        id={`add-api-key-feature-${feature}`}
                        type="checkbox"
                        checked={checked}
                        disabled={saving}
                        onChange={() => toggleFeature(feature)}
                      />
                      <label
                        className="api-key-features__item-copy"
                        htmlFor={`add-api-key-feature-${feature}`}
                      >
                        <span className="api-key-features__item-label">{meta.label}</span>
                        <span className="api-key-features__item-sub">{hint}</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>

            {testResult ? (
              <p
                className={`api-key-banner ${testResult.ok ? "api-key-banner--ok" : "api-key-banner--danger"}`}
                role="status"
              >
                {testResult.summary}
                {testResult.accountLabel ? ` (${testResult.accountLabel})` : ""}
                {testResult.detail ? ` — ${testResult.detail}` : ""}
              </p>
            ) : null}

            {error ? (
              <p className="api-key-banner api-key-banner--danger" role="alert">
                {error}
              </p>
            ) : null}

            <div className="api-key-modal__foot">
              <div className="api-key-modal__foot-group">
                {props.desktopApi?.testApiKey ? (
                  <button
                    type="button"
                    className="button button--ghost"
                    disabled={saving || testing || !rawValue.trim()}
                    onClick={() => void handleTest()}
                  >
                    {testing ? "Testing…" : "Test key"}
                  </button>
                ) : null}
              </div>
              <div className="api-key-modal__foot-group">
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={saving}
                  onClick={props.onClose}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="button button--primary"
                  disabled={saving || !rawValue.trim() || !name.trim()}
                >
                  {saving ? "Saving…" : "Save key"}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>,
    document.body,
  );
}
