import { useMemo, useState, type ReactNode } from "react";
import {
  API_KEY_FEATURE_META,
  API_KEY_PROVIDER_META,
  classifyApiKeyExpiry,
  compatibleProvidersForFeature,
  evaluateApiKeyEligibility,
  formatApiKeyDateInput,
  type ApiKeyFeatureId,
  type ApiKeyProvider,
  type ApiKeyRecord,
  type DesktopApiKeySnapshotEntry,
} from "@pwragent/shared/api-keys";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { Select, type SelectOption } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { AddApiKeyDialog } from "./AddApiKeyDialog";
import { SettingsField, type SettingsSearchProps } from "./SettingsLayout";
import "./api-keys-settings.css";

const VALUE_NONE = "";
const VALUE_LEGACY = "__legacy__";
const VALUE_ADD = "__add__";

function optionDescription(entry: DesktopApiKeySnapshotEntry): string | undefined {
  const parts: string[] = [];
  if (!entry.secretStored) parts.push("Missing secret");
  if (entry.lastAuthError) parts.push("Auth error");
  const expiry = classifyApiKeyExpiry(entry.expiresAt);
  if (expiry.state === "expired") parts.push("Expired");
  else if (expiry.state === "expiring_soon") {
    parts.push(`Expiring in ${expiry.daysRemaining ?? 1}d`);
  }
  if (entry.note) {
    const snippet = entry.note.length > 64 ? `${entry.note.slice(0, 61)}…` : entry.note;
    parts.push(snippet);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export type ApiKeyPickerProps = {
  label: string;
  sub?: ReactNode;
  help?: ReactNode;
  feature: ApiKeyFeatureId;
  snapshot: DesktopSettingsSnapshot;
  desktopApi?: DesktopApi;
  selectedKeyId?: string;
  onSelectKeyId: (apiKeyId: string | undefined) => Promise<unknown> | void;
  onApplySnapshot?: (snapshot: DesktopSettingsSnapshot) => void;
  disabled?: boolean;
  /** Environment variable name when an env override is supported and active. */
  envOverrideName?: string;
  envOverrideActive?: boolean;
  /** Whether an unmigrated legacy single-feature secret exists in `state.db`. */
  legacyConfigured?: boolean;
  legacyLabel?: string;
  onClearLegacy?: () => Promise<boolean>;
  /** Target id for multi-target features such as `codex_model_provider`. */
  targetId?: string;
  targetLabel?: string;
  /** Optional target endpoint URL for origin-pin matching and prefill. */
  endpointUrl?: string;
  /** Preferred provider for `+ Add <Provider> key…`. */
  preferredProvider?: ApiKeyProvider;
  /**
   * Narrows the feature's compatible providers: only keys from these are
   * offered, and only these can be added.
   */
  providers?: readonly ApiKeyProvider[];
  /**
   * A feature's own rule for which keys it can use, on top of feature and
   * origin eligibility. A key failing it is neither offered, nor shown as
   * selected, nor listed to enable, nor selected after it is added.
   */
  keyMatches?: (key: Pick<ApiKeyRecord, "provider" | "allowedFeatures" | "baseUrl">) => boolean;
  /** Render picker controls directly without a surrounding `SettingsField`. */
  inline?: boolean;
  /** Defer binding in `config.toml` until a parent draft form saves (selecting the new key in draft only). */
  deferBind?: boolean;
  /** Optional warning shown under the picker (e.g. origin-change unbind notice). */
  notice?: string;
} & SettingsSearchProps;

/**
 * Feature-side API key picker replacing raw write-only `<SecretField />` inputs.
 * Shows eligible named keys (`Name · fingerprint`), muted sub-group for keys not
 * yet enabled for this feature (`Enable…`), unmigrated legacy key promotion,
 * environment-override notice, `+ Add <Provider> key…`, and `None`.
 */
export function ApiKeyPicker(props: ApiKeyPickerProps) {
  const keys = useMemo(
    () => props.snapshot.apiKeys?.keys ?? [],
    [props.snapshot.apiKeys?.keys],
  );
  const narrowedProviders = props.providers;
  const allowedProviders = useMemo(
    () => compatibleProvidersForFeature(props.feature).filter(
      (provider) => !narrowedProviders || narrowedProviders.includes(provider),
    ),
    [narrowedProviders, props.feature],
  );
  const keyMatches = props.keyMatches;
  const featureDefaultProvider = API_KEY_FEATURE_META[props.feature].defaultProvider;
  const defaultProvider: ApiKeyProvider =
    props.preferredProvider && allowedProviders.includes(props.preferredProvider)
      ? props.preferredProvider
      : allowedProviders.includes(featureDefaultProvider)
        ? featureDefaultProvider
        : allowedProviders[0] ?? featureDefaultProvider;
  const providerLabel = API_KEY_PROVIDER_META[defaultProvider].label;
  const featureMeta = API_KEY_FEATURE_META[props.feature];

  const [addOpen, setAddOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [enablingId, setEnablingId] = useState<string>();
  const [actionError, setActionError] = useState<string>();

  const { eligibleKeys, disabledForFeatureKeys } = useMemo(() => {
    const eligible: DesktopApiKeySnapshotEntry[] = [];
    const disabledForFeature: DesktopApiKeySnapshotEntry[] = [];
    for (const entry of keys) {
      if (!allowedProviders.includes(entry.provider)) continue;
      const check = evaluateApiKeyEligibility(entry, props.feature, props.endpointUrl);
      if (check.eligible) {
        if (!keyMatches || keyMatches(entry)) eligible.push(entry);
      } else if (
        check.compatible
        && !check.enabled
        && !check.originMismatch
        // Listed to enable only when enabling would make it usable here.
        && (!keyMatches || keyMatches({ ...entry, allowedFeatures: [...entry.allowedFeatures, props.feature] }))
      ) {
        disabledForFeature.push(entry);
      }
    }
    return { eligibleKeys: eligible, disabledForFeatureKeys: disabledForFeature };
  }, [allowedProviders, keyMatches, keys, props.endpointUrl, props.feature]);

  const selectedEntry = useMemo(
    () => (props.selectedKeyId ? eligibleKeys.find((entry) => entry.id === props.selectedKeyId) : undefined),
    [eligibleKeys, props.selectedKeyId],
  );

  const usingLegacy = !selectedEntry && Boolean(props.legacyConfigured);
  const legacyDisplayLabel = props.legacyLabel ?? `Legacy ${featureMeta.label} key`;
  const selectValue = selectedEntry ? selectedEntry.id : usingLegacy ? VALUE_LEGACY : VALUE_NONE;
  const storageUnavailable = props.snapshot.secretStorage?.available === false;
  const isDisabled = Boolean(props.disabled || busy);

  const options = useMemo<SelectOption[]>(() => {
    const result: SelectOption[] = [];
    const multiProvider = allowedProviders.length > 1;
    for (const entry of eligibleKeys) {
      result.push({
        value: entry.id,
        label: `${entry.name} · ${entry.fingerprint}`,
        ...(optionDescription(entry) ? { description: optionDescription(entry) } : {}),
        group: multiProvider ? API_KEY_PROVIDER_META[entry.provider].label : "Saved keys",
      });
    }
    if (usingLegacy) {
      result.push({
        value: VALUE_LEGACY,
        label: legacyDisplayLabel,
        description: "Legacy single-feature key · promote to name & reuse",
        group: "Legacy",
      });
    }
    result.push({
      value: VALUE_NONE,
      label: "None",
      group: "Other",
    });
    if (!storageUnavailable && props.desktopApi?.createApiKey) {
      result.push({
        value: VALUE_ADD,
        label: `+ Add ${providerLabel} key…`,
        group: "Other",
      });
    }
    return result;
  }, [
    allowedProviders.length,
    eligibleKeys,
    legacyDisplayLabel,
    providerLabel,
    props.desktopApi?.createApiKey,
    storageUnavailable,
    usingLegacy,
  ]);

  const handleSelectChange = (value: string) => {
    setActionError(undefined);
    if (value === VALUE_ADD) {
      setAddOpen(true);
      return;
    }
    const isThenable = (candidate: unknown): candidate is PromiseLike<unknown> =>
      typeof candidate === "object"
      && candidate !== null
      && "then" in candidate
      && typeof (candidate as { then?: unknown }).then === "function";

    if (value === VALUE_LEGACY) {
      const result = props.onSelectKeyId(undefined);
      if (isThenable(result)) {
        void Promise.resolve(result).catch((error: unknown) => {
          setActionError(error instanceof Error ? error.message : "Could not select legacy API key.");
        });
      }
      return;
    }
    if (value === VALUE_NONE) {
      try {
        const result = props.onSelectKeyId(undefined);
        if (isThenable(result)) {
          setBusy(true);
          void Promise.resolve(result)
            .then(async () => {
              if (usingLegacy && props.onClearLegacy) {
                await props.onClearLegacy();
              }
            })
            .catch((error: unknown) => {
              setActionError(error instanceof Error ? error.message : "Could not clear API key.");
            })
            .finally(() => {
              setBusy(false);
            });
          return;
        }
        if (usingLegacy && props.onClearLegacy) {
          const clearResult = props.onClearLegacy();
          if (isThenable(clearResult)) {
            setBusy(true);
            void Promise.resolve(clearResult)
              .catch((error: unknown) => {
                setActionError(error instanceof Error ? error.message : "Could not clear API key.");
              })
              .finally(() => {
                setBusy(false);
              });
          }
        }
      } catch (error) {
        setActionError(error instanceof Error ? error.message : "Could not clear API key.");
      }
      return;
    }
    try {
      const result = props.onSelectKeyId(value);
      if (isThenable(result)) {
        setBusy(true);
        void Promise.resolve(result)
          .catch((error: unknown) => {
            setActionError(error instanceof Error ? error.message : "Could not select API key.");
          })
          .finally(() => {
            setBusy(false);
          });
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not select API key.");
    }
  };

  const handleEnableAndSelect = async (entry: DesktopApiKeySnapshotEntry) => {
    if (!props.desktopApi?.updateApiKey || busy || enablingId) return;
    setEnablingId(entry.id);
    setActionError(undefined);
    try {
      const nextAllowed = entry.allowedFeatures.includes(props.feature)
        ? entry.allowedFeatures
        : [...entry.allowedFeatures, props.feature];
      const response = await props.desktopApi.updateApiKey({
        id: entry.id,
        allowedFeatures: nextAllowed,
      });
      props.onApplySnapshot?.(response.snapshot);
      await props.onSelectKeyId(entry.id);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not enable key for this feature.");
    } finally {
      setEnablingId(undefined);
    }
  };

  const handlePromoteLegacy = async () => {
    if (!props.desktopApi?.promoteLegacyApiKey || busy) return;
    setBusy(true);
    setActionError(undefined);
    try {
      const response = await props.desktopApi.promoteLegacyApiKey({
        feature: props.feature,
        ...(props.targetId ? { targetId: props.targetId } : {}),
      });
      props.onApplySnapshot?.(response.snapshot);
      if (response.key) {
        await props.onSelectKeyId(response.key.id);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not promote legacy key.");
    } finally {
      setBusy(false);
    }
  };

  const selectedExpiry = selectedEntry ? classifyApiKeyExpiry(selectedEntry.expiresAt) : undefined;

  const pickerBody = (
    <div className="api-key-picker">
      {props.envOverrideActive ? (
        <p className="api-key-banner api-key-banner--warn" role="status">
          Overridden by{" "}
          <code>{props.envOverrideName ?? "environment variable"}</code>{" "}
          in this environment. Saved key selections take effect when that variable is unset.
        </p>
      ) : null}

      <div className="api-key-picker__row">
        <Select
          aria-label={props.label}
          className="settings-input api-key-picker__select"
          disabled={isDisabled}
          value={selectValue}
          options={options}
          onChange={(next) => {
            void handleSelectChange(next);
          }}
        />
        {!storageUnavailable && props.desktopApi?.createApiKey ? (
          <button
            type="button"
            className="button button--ghost"
            disabled={isDisabled}
            onClick={() => setAddOpen(true)}
          >
            + Add key
          </button>
        ) : null}
      </div>

      {props.notice ? (
        <p className="api-key-banner api-key-banner--warn" role="status">
          {props.notice}
        </p>
      ) : null}

      {selectedEntry ? (
        <div className="api-key-picker__meta">
          {!selectedEntry.secretStored ? (
            <span className="api-key-chip api-key-chip--danger">Missing secret</span>
          ) : null}
          {selectedEntry.lastAuthError ? (
            <span
              className="api-key-chip api-key-chip--danger"
              title={selectedEntry.lastAuthError.message}
            >
              Auth error
            </span>
          ) : null}
          {selectedExpiry?.state === "expired" ? (
            <span className="api-key-chip api-key-chip--danger">
              Expired {formatApiKeyDateInput(selectedEntry.expiresAt)}
            </span>
          ) : selectedExpiry?.state === "expiring_soon" ? (
            <span className="api-key-chip api-key-chip--warn">
              Expiring soon ({selectedExpiry.daysRemaining ?? 1}d)
            </span>
          ) : null}
          {selectedEntry.note ? (
            <span className="api-key-picker__note" title={selectedEntry.note}>
              {selectedEntry.note}
            </span>
          ) : null}
        </div>
      ) : null}

      {usingLegacy ? (
        <div className="api-key-picker__row">
          <span className="api-key-chip">Using {legacyDisplayLabel}</span>
          {props.desktopApi?.promoteLegacyApiKey && !storageUnavailable ? (
            <button
              type="button"
              className="button button--secondary"
              disabled={isDisabled}
              onClick={() => void handlePromoteLegacy()}
            >
              Promote to named key
            </button>
          ) : null}
        </div>
      ) : null}

      {disabledForFeatureKeys.length > 0 ? (
        <div className="api-key-picker__disabled-keys">
          <span className="api-key-picker__disabled-title">
            Not enabled for {featureMeta.label}
          </span>
          {disabledForFeatureKeys.map((entry) => (
            <div key={entry.id} className="api-key-picker__disabled-row">
              <span>
                {entry.name} · <code>{entry.fingerprint}</code>
              </span>
              {props.desktopApi?.updateApiKey ? (
                <button
                  type="button"
                  className="button button--ghost"
                  disabled={isDisabled || Boolean(enablingId)}
                  onClick={() => void handleEnableAndSelect(entry)}
                >
                  {enablingId === entry.id ? "Enabling…" : "Enable…"}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {storageUnavailable ? (
        <p className="api-key-banner api-key-banner--danger" role="alert">
          {props.snapshot.secretStorage?.unavailableReason ?? "Encrypted secret storage is unavailable."}
        </p>
      ) : null}

      {actionError ? (
        <p className="api-key-banner api-key-banner--danger" role="alert">
          {actionError}
        </p>
      ) : null}

      {addOpen ? (
        <AddApiKeyDialog
          snapshot={props.snapshot}
          desktopApi={props.desktopApi}
          initialProvider={defaultProvider}
          allowedProviders={allowedProviders}
          initialBaseUrl={props.endpointUrl}
          {...(props.deferBind
            ? { suppressAutoBindFeature: props.feature }
            : {
                bindTarget: {
                  feature: props.feature,
                  ...(props.targetId ? { targetId: props.targetId } : {}),
                  label: props.targetLabel ?? featureMeta.label,
                },
              })}
          onCreated={(createdKey, nextSnapshot) => {
            props.onApplySnapshot?.(nextSnapshot);
            if (
              createdKey
              && allowedProviders.includes(createdKey.provider)
              && evaluateApiKeyEligibility(createdKey, props.feature, props.endpointUrl).eligible
              && (!keyMatches || keyMatches(createdKey))
            ) {
              void props.onSelectKeyId(createdKey.id);
            }
          }}
          onClose={() => setAddOpen(false)}
        />
      ) : null}
    </div>
  );

  if (props.inline) {
    return pickerBody;
  }

  return (
    <SettingsField
      layout="stacked"
      label={props.label}
      sub={props.sub}
      help={props.help}
      control={pickerBody}
    />
  );
}
