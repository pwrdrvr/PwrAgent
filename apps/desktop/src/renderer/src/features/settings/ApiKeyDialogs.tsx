import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  API_KEY_EXPIRY_PRESETS,
  API_KEY_FEATURE_META,
  API_KEY_NAME_MAX_LENGTH,
  API_KEY_NOTE_MAX_LENGTH,
  API_KEY_PROVIDER_META,
  compatibleFeaturesForProvider,
  computeExpiryPresetDate,
  detectJwtExpiresAt,
  formatApiKeyDateInput,
  validateApiKeyBaseUrl,
  validateApiKeyName,
  validateApiKeyNote,
  validateApiKeyRawValue,
  validateOpenAiDashboardId,
  type ApiKeyExpiresAtSource,
  type ApiKeyExpiryPreset,
  type ApiKeyFeatureId,
  type DesktopApiKeySnapshotEntry,
} from "@pwragent/shared/api-keys";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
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

export function EditApiKeyDialog(props: {
  entry: DesktopApiKeySnapshotEntry;
  existingKeys: readonly DesktopApiKeySnapshotEntry[];
  desktopApi?: DesktopApi;
  onUpdated: (snapshot: DesktopSettingsSnapshot) => void;
  onClose: () => void;
}) {
  const { entry } = props;
  const providerMeta = API_KEY_PROVIDER_META[entry.provider];
  const compatibleFeatures = compatibleFeaturesForProvider(entry.provider);
  const nameRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState(entry.name);
  const [note, setNote] = useState(entry.note ?? "");
  const [expiresAt, setExpiresAt] = useState(entry.expiresAt ?? "");
  const [expiresAtSource, setExpiresAtSource] = useState<ApiKeyExpiresAtSource | undefined>(
    entry.expiresAtSource,
  );
  const [activePreset, setActivePreset] = useState<ApiKeyExpiryPreset | undefined>(
    entry.expiresAt ? undefined : "never",
  );
  const [organizationId, setOrganizationId] = useState(entry.organizationId ?? "");
  const [projectId, setProjectId] = useState(entry.projectId ?? "");
  const [baseUrl, setBaseUrl] = useState(entry.baseUrl ?? "");
  const [allowedFeatures, setAllowedFeatures] = useState<ApiKeyFeatureId[]>([
    ...entry.allowedFeatures,
  ]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const contentRef = useModalDialog({
    onClose: () => {
      if (!saving) props.onClose();
    },
    initialFocus: nameRef,
  });

  const allSelected =
    compatibleFeatures.length > 0
    && compatibleFeatures.every((feature) => allowedFeatures.includes(feature));

  const unbindingWarnings = entry.boundFeatures.filter(
    (binding) => !allowedFeatures.includes(binding.feature),
  );

  const handleSave = async () => {
    if (saving) return;
    if (!props.desktopApi?.updateApiKey) {
      setError("API key editing is unavailable in this window.");
      return;
    }
    const nameProblem = validateApiKeyName(name, entry.provider, props.existingKeys, entry.id);
    if (nameProblem) {
      setError(nameProblem);
      return;
    }
    const noteProblem = validateApiKeyNote(note);
    if (noteProblem) {
      setError(noteProblem);
      return;
    }
    if (providerMeta.supportsOrgProject) {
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
    if (providerMeta.supportsBaseUrl) {
      const baseResult = validateApiKeyBaseUrl(baseUrl);
      if (!baseResult.ok) {
        setError(baseResult.error);
        return;
      }
    }

    setSaving(true);
    setError(undefined);
    try {
      const response = await props.desktopApi.updateApiKey({
        id: entry.id,
        name: name.trim(),
        note: note.trim() ? note.trim() : null,
        ...(providerMeta.supportsOrgProject
          ? {
              organizationId: organizationId.trim() ? organizationId.trim() : null,
              projectId: projectId.trim() ? projectId.trim() : null,
            }
          : {}),
        ...(providerMeta.supportsBaseUrl
          ? { baseUrl: baseUrl.trim() ? baseUrl.trim() : null }
          : {}),
        expiresAt: expiresAt.trim() ? expiresAt.trim() : null,
        ...(expiresAt.trim() ? { expiresAtSource: expiresAtSource ?? "user" } : {}),
        allowedFeatures,
      });
      props.onUpdated(response.snapshot);
      props.onClose();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not update API key.");
    } finally {
      setSaving(false);
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="subagent-modal api-key-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-api-key-title"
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
            <p className="decisions-setup__eyebrow">{providerMeta.label}</p>
            <h2 className="subagent-modal__title" id="edit-api-key-title">Edit API key</h2>
            <p className="decisions-setup__lede">
              {entry.fingerprint} · Changes update metadata without re-entering the secret.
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
              void handleSave();
            }}
          >
            <div className="api-key-form__field">
              <label className="api-key-form__label" htmlFor="edit-api-key-name">Name</label>
              <input
                ref={nameRef}
                id="edit-api-key-name"
                className="settings-input"
                maxLength={API_KEY_NAME_MAX_LENGTH}
                disabled={saving}
                value={name}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setError(undefined);
                }}
              />
            </div>

            <div className="api-key-form__field">
              <label className="api-key-form__label" htmlFor="edit-api-key-note">Note (optional)</label>
              <textarea
                id="edit-api-key-note"
                className="settings-input api-key-form__textarea"
                maxLength={API_KEY_NOTE_MAX_LENGTH}
                rows={2}
                disabled={saving}
                value={note}
                onChange={(event) => setNote(event.currentTarget.value)}
              />
            </div>

            <div className="api-key-form__field">
              <div className="api-key-form__label-row">
                <label className="api-key-form__label" htmlFor="edit-api-key-expiry">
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
                      onClick={() => {
                        setActivePreset(preset);
                        const date = computeExpiryPresetDate(preset);
                        setExpiresAt(date ?? "");
                        setExpiresAtSource(date ? "user" : undefined);
                      }}
                    >
                      {PRESET_LABELS[preset]}
                    </button>
                  ))}
                </div>
                <input
                  id="edit-api-key-expiry"
                  aria-label="Expiration date"
                  className="settings-input api-key-form__date-input"
                  type="date"
                  disabled={saving}
                  value={formatApiKeyDateInput(expiresAt)}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setActivePreset(next ? undefined : "never");
                    setExpiresAt(next);
                    setExpiresAtSource(next ? "user" : undefined);
                  }}
                />
              </div>
            </div>

            {providerMeta.supportsOrgProject ? (
              <div className="api-key-form__row">
                <div className="api-key-form__field">
                  <label className="api-key-form__label" htmlFor="edit-api-key-org">
                    Organization ID
                  </label>
                  <input
                    id="edit-api-key-org"
                    className="settings-input"
                    placeholder="org-…"
                    spellCheck={false}
                    disabled={saving}
                    value={organizationId}
                    onChange={(event) => setOrganizationId(event.currentTarget.value)}
                  />
                </div>
                <div className="api-key-form__field">
                  <label className="api-key-form__label" htmlFor="edit-api-key-proj">
                    Project ID
                  </label>
                  <input
                    id="edit-api-key-proj"
                    className="settings-input"
                    placeholder="proj_…"
                    spellCheck={false}
                    disabled={saving}
                    value={projectId}
                    onChange={(event) => setProjectId(event.currentTarget.value)}
                  />
                </div>
              </div>
            ) : null}

            {providerMeta.supportsBaseUrl ? (
              <div className="api-key-form__field">
                <label className="api-key-form__label" htmlFor="edit-api-key-base-url">
                  Base URL origin pin (optional)
                </label>
                <input
                  id="edit-api-key-base-url"
                  className="settings-input"
                  placeholder="https://api.example.com/v1"
                  spellCheck={false}
                  disabled={saving}
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.currentTarget.value)}
                />
              </div>
            ) : null}

            <div className="api-key-features">
              <div className="api-key-features__head">
                <span className="api-key-form__label">Enable for features</span>
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={saving}
                  onClick={() => setAllowedFeatures(allSelected ? [] : [...compatibleFeatures])}
                >
                  {allSelected ? "Clear all" : "Select all"}
                </button>
              </div>
              <ul className="api-key-features__list">
                {compatibleFeatures.map((feature) => {
                  const meta = API_KEY_FEATURE_META[feature];
                  const checked = allowedFeatures.includes(feature);
                  return (
                    <li key={feature} className="api-key-features__item">
                      <input
                        id={`edit-api-key-feature-${feature}`}
                        type="checkbox"
                        checked={checked}
                        disabled={saving}
                        onChange={() =>
                          setAllowedFeatures((current) =>
                            current.includes(feature)
                              ? current.filter((item) => item !== feature)
                              : [...current, feature],
                          )
                        }
                      />
                      <label
                        className="api-key-features__item-copy"
                        htmlFor={`edit-api-key-feature-${feature}`}
                      >
                        <span className="api-key-features__item-label">{meta.label}</span>
                        <span className="api-key-features__item-sub">{meta.description}</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>

            {unbindingWarnings.length > 0 ? (
              <p className="api-key-banner api-key-banner--warn" role="status">
                Saving will unbind this key from {unbindingWarnings.map((b) => b.label).join(", ")}.
              </p>
            ) : null}

            {error ? (
              <p className="api-key-banner api-key-banner--danger" role="alert">
                {error}
              </p>
            ) : null}

            <div className="api-key-modal__foot">
              <span />
              <div className="api-key-modal__foot-group">
                <button type="button" className="button button--ghost" disabled={saving} onClick={props.onClose}>
                  Cancel
                </button>
                <button type="submit" className="button button--primary" disabled={saving || !name.trim()}>
                  {saving ? "Saving…" : "Save changes"}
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

export function RotateApiKeyDialog(props: {
  entry: DesktopApiKeySnapshotEntry;
  desktopApi?: DesktopApi;
  onRotated: (snapshot: DesktopSettingsSnapshot) => void;
  onClose: () => void;
}) {
  const { entry } = props;
  const providerMeta = API_KEY_PROVIDER_META[entry.provider];
  const valueRef = useRef<HTMLInputElement>(null);

  const [rawValue, setRawValue] = useState("");
  const [reveal, setReveal] = useState(false);
  const [expiresAt, setExpiresAt] = useState("");
  const [expiresAtSource, setExpiresAtSource] = useState<ApiKeyExpiresAtSource | undefined>(
    undefined,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const contentRef = useModalDialog({
    onClose: () => {
      if (!saving) props.onClose();
    },
    initialFocus: valueRef,
  });

  const handleRotate = async () => {
    if (saving) return;
    if (!props.desktopApi?.rotateApiKey) {
      setError("Key rotation is unavailable in this window.");
      return;
    }
    const problem = validateApiKeyRawValue(rawValue);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      const response = await props.desktopApi.rotateApiKey({
        id: entry.id,
        value: rawValue.trim(),
        expiresAt: expiresAt.trim() ? expiresAt.trim() : null,
        ...(expiresAt.trim() ? { expiresAtSource: expiresAtSource ?? "user" } : {}),
      });
      props.onRotated(response.snapshot);
      props.onClose();
    } catch (rotateError) {
      setError(rotateError instanceof Error ? rotateError.message : "Could not rotate API key.");
    } finally {
      setSaving(false);
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="subagent-modal api-key-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rotate-api-key-title"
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
            <p className="decisions-setup__eyebrow">{providerMeta.label}</p>
            <h2 className="subagent-modal__title" id="rotate-api-key-title">Rotate “{entry.name}”</h2>
            <p className="decisions-setup__lede">
              Replaces the stored secret in place ({entry.fingerprint}) without breaking any feature bindings.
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
              void handleRotate();
            }}
          >
            <div className="api-key-form__field">
              <label className="api-key-form__label" htmlFor="rotate-api-key-value">
                New API key
              </label>
              <div className="api-key-form__secret-row">
                <input
                  ref={valueRef}
                  id="rotate-api-key-value"
                  aria-label="New API key"
                  className="settings-input"
                  type={reveal ? "text" : "password"}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={providerMeta.keyPlaceholder}
                  disabled={saving}
                  value={rawValue}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setRawValue(next);
                    setError(undefined);
                    const jwtExpiry = detectJwtExpiresAt(next);
                    if (jwtExpiry) {
                      setExpiresAt(jwtExpiry);
                      setExpiresAtSource("detected");
                    } else if (expiresAtSource === "detected") {
                      setExpiresAt("");
                      setExpiresAtSource(undefined);
                    }
                  }}
                />
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={saving}
                  onClick={() => setReveal((current) => !current)}
                >
                  {reveal ? "Hide" : "Show"}
                </button>
              </div>
            </div>

            <div className="api-key-form__field">
              <div className="api-key-form__label-row">
                <label className="api-key-form__label" htmlFor="rotate-api-key-expiry">
                  New expiration (optional)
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
                      className="api-key-preset-btn"
                      disabled={saving}
                      onClick={() => {
                        const date = computeExpiryPresetDate(preset);
                        setExpiresAt(date ?? "");
                        setExpiresAtSource(date ? "user" : undefined);
                      }}
                    >
                      {PRESET_LABELS[preset]}
                    </button>
                  ))}
                </div>
                <input
                  id="rotate-api-key-expiry"
                  aria-label="New expiration date"
                  className="settings-input api-key-form__date-input"
                  type="date"
                  disabled={saving}
                  value={formatApiKeyDateInput(expiresAt)}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setExpiresAt(next);
                    setExpiresAtSource(next ? "user" : undefined);
                  }}
                />
              </div>
            </div>

            {entry.boundFeatures.length > 0 ? (
              <p className="api-key-form__hint">
                Bound features kept in place: {entry.boundFeatures.map((b) => b.label).join(", ")}.
              </p>
            ) : null}

            {error ? (
              <p className="api-key-banner api-key-banner--danger" role="alert">
                {error}
              </p>
            ) : null}

            <div className="api-key-modal__foot">
              <span />
              <div className="api-key-modal__foot-group">
                <button type="button" className="button button--ghost" disabled={saving} onClick={props.onClose}>
                  Cancel
                </button>
                <button type="submit" className="button button--primary" disabled={saving || !rawValue.trim()}>
                  {saving ? "Rotating…" : "Rotate key"}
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

export function DeleteApiKeyDialog(props: {
  entry: DesktopApiKeySnapshotEntry;
  desktopApi?: DesktopApi;
  onDeleted: (snapshot: DesktopSettingsSnapshot) => void;
  onClose: () => void;
}) {
  const { entry } = props;
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string>();

  const contentRef = useModalDialog({
    onClose: () => {
      if (!deleting) props.onClose();
    },
    initialFocus: cancelRef,
  });

  const handleDelete = async () => {
    if (deleting) return;
    if (!props.desktopApi?.deleteApiKey) {
      setError("API key deletion is unavailable in this window.");
      return;
    }
    setDeleting(true);
    setError(undefined);
    try {
      const response = await props.desktopApi.deleteApiKey({ id: entry.id });
      props.onDeleted(response.snapshot);
      props.onClose();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "Could not delete API key.");
    } finally {
      setDeleting(false);
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="subagent-modal api-key-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-api-key-title"
      onClick={() => {
        if (!deleting) props.onClose();
      }}
    >
      <div
        ref={contentRef}
        className="subagent-modal__content api-key-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="subagent-modal__head">
          <div className="subagent-modal__identity">
            <p className="decisions-setup__eyebrow">Delete API key</p>
            <h2 className="subagent-modal__title" id="delete-api-key-title">Delete “{entry.name}”?</h2>
            <p className="decisions-setup__lede">
              {entry.fingerprint} · The encrypted secret will be permanently removed from this machine.
            </p>
          </div>
          <div className="subagent-modal__actions">
            <button
              type="button"
              className="subagent-modal__close"
              aria-label="Close"
              disabled={deleting}
              onClick={props.onClose}
            >
              <CloseIcon size={18} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="subagent-modal__body">
          <div className="api-key-form">
            {entry.boundFeatures.length > 0 ? (
              <div className="api-key-banner api-key-banner--warn" role="status">
                <strong>Currently bound to {entry.boundFeatures.length} {entry.boundFeatures.length === 1 ? "feature" : "features"}:</strong>
                <ul className="api-key-delete-bindings">
                  {entry.boundFeatures.map((binding) => (
                    <li key={`${binding.feature}:${binding.targetId ?? ""}`}>{binding.label}</li>
                  ))}
                </ul>
                <p className="api-key-form__hint">
                  Deleting this key will immediately unbind these features.
                </p>
              </div>
            ) : (
              <p className="api-key-form__hint">
                No features are currently bound to this key.
              </p>
            )}

            {error ? (
              <p className="api-key-banner api-key-banner--danger" role="alert">
                {error}
              </p>
            ) : null}

            <div className="api-key-modal__foot">
              <span />
              <div className="api-key-modal__foot-group">
                <button
                  ref={cancelRef}
                  type="button"
                  className="button button--ghost"
                  disabled={deleting}
                  onClick={props.onClose}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="button button--danger"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                >
                  {deleting ? "Deleting…" : "Delete key"}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
