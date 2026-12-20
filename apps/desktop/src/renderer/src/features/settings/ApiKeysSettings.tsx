import { useMemo, useState } from "react";
import {
  API_KEY_FEATURE_META,
  API_KEY_PROVIDER_META,
  API_KEY_PROVIDERS,
  classifyApiKeyExpiry,
  formatApiKeyDateInput,
  type ApiKeyFeatureId,
  type ApiKeyProvider,
  type DesktopApiKeySnapshotEntry,
} from "@pwragent/shared/api-keys";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  DesktopSettingsSnapshot,
  TestApiKeyResponse,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import { AddApiKeyDialog } from "./AddApiKeyDialog";
import {
  DeleteApiKeyDialog,
  EditApiKeyDialog,
  RotateApiKeyDialog,
} from "./ApiKeyDialogs";
import {
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionStack,
} from "./SettingsLayout";
import { API_KEYS_FOCUS } from "./settings-nav";
import "./api-keys-settings.css";

export { API_KEYS_FOCUS };

export type LegacySlotEntry = {
  feature: ApiKeyFeatureId;
  targetId?: string;
  label: string;
};

export function collectLegacySlotEntries(snapshot: DesktopSettingsSnapshot): LegacySlotEntry[] {
  const slots = snapshot.apiKeys?.legacySlots;
  if (!slots) return [];
  const entries: LegacySlotEntry[] = [];
  if (slots.audioTranscription) {
    entries.push({ feature: "audio_transcription", label: "Legacy Audio transcription key" });
  }
  if (slots.openaiDecisions) {
    entries.push({ feature: "openai_decisions", label: "Legacy OpenAI Decisions key" });
  }
  if (slots.decisionJev) {
    entries.push({ feature: "decision_jev", label: "Legacy TypeSafe Jev key" });
  }
  if (slots.decisionLocal) {
    entries.push({ feature: "decision_local", label: "Legacy Local decision model key" });
  }
  if (slots.researchMathos) {
    entries.push({ feature: "research_mathos", label: "Legacy MathOS Platform key" });
  }
  for (const providerId of slots.codexModelProviderIds) {
    const provider = snapshot.models.codex.providers?.find((entry) => entry.id === providerId);
    entries.push({
      feature: "codex_model_provider",
      targetId: providerId,
      label: `Legacy Codex · ${provider?.name ?? providerId} key`,
    });
  }
  return entries;
}

/** Compact summary for the Settings → AI Providers nav row and hub index row. */
export function apiKeysNavSummary(snapshot: DesktopSettingsSnapshot): {
  count: number;
  hasWarning: boolean;
  chip?: string;
  dot: "ok" | "off" | "bad";
} {
  const keys = snapshot.apiKeys?.keys ?? [];
  const legacyCount = collectLegacySlotEntries(snapshot).length;
  const now = Date.now();
  let expiredOrError = 0;
  let expiringSoon = 0;
  for (const key of keys) {
    if (key.lastAuthError || !key.secretStored) {
      expiredOrError += 1;
      continue;
    }
    const expiry = classifyApiKeyExpiry(key.expiresAt, now);
    if (expiry.state === "expired") expiredOrError += 1;
    else if (expiry.state === "expiring_soon") expiringSoon += 1;
  }
  if (expiredOrError > 0) {
    return {
      count: keys.length,
      hasWarning: true,
      chip: `${expiredOrError} issue${expiredOrError === 1 ? "" : "s"}`,
      dot: "bad",
    };
  }
  if (expiringSoon > 0) {
    return {
      count: keys.length,
      hasWarning: true,
      chip: "expiring",
      dot: "ok",
    };
  }
  if (keys.length > 0) {
    return {
      count: keys.length,
      hasWarning: false,
      chip: String(keys.length),
      dot: "ok",
    };
  }
  if (legacyCount > 0) {
    return {
      count: 0,
      hasWarning: false,
      chip: `${legacyCount} legacy`,
      dot: "ok",
    };
  }
  return { count: 0, hasWarning: false, dot: "off" };
}

function expiryBadge(entry: DesktopApiKeySnapshotEntry): { label: string; kind: "danger" | "warn" } | undefined {
  const result = classifyApiKeyExpiry(entry.expiresAt);
  if (result.state === "expired") {
    return {
      label: entry.expiresAt ? `Expired ${formatApiKeyDateInput(entry.expiresAt)}` : "Expired",
      kind: "danger",
    };
  }
  if (result.state === "expiring_soon") {
    const days = result.daysRemaining ?? 1;
    return {
      label: `Expiring soon (${days}d)`,
      kind: "warn",
    };
  }
  return undefined;
}

/**
 * Vault providers OpenCode runs on their own as `OC <name>`
 * (`standaloneVaultBaseUrl` in the main process); other keys need a provider.
 */
export const OPENCODE_STANDALONE_KEY_PROVIDERS: readonly ApiKeyProvider[] = ["mathos", "openrouter", "custom"];

/**
 * Settings → AI Providers → API Keys.
 * Provider-grouped named API key vault with Edit, Rotate, Delete, opt-in Verify,
 * and one-click promotion for unmigrated legacy single-purpose keys.
 */
export function ApiKeysScreen(props: {
  snapshot: DesktopSettingsSnapshot;
  backends?: readonly BackendSummary[];
  onAddProvider?: (id: string) => void;
  desktopApi?: DesktopApi;
  saving: boolean;
  onApplySnapshot: (snapshot: DesktopSettingsSnapshot) => void;
}) {
  const keys = useMemo(
    () => props.snapshot.apiKeys?.keys ?? [],
    [props.snapshot.apiKeys?.keys],
  );
  const standaloneOpenCodeLabelByKeyId = useMemo(() => {
    const map = new Map<string, string>();
    const opencode = props.backends?.find((backend) => backend.kind === "acp:opencode");
    for (const provider of opencode?.openCodeModelProviders ?? []) {
      if (provider.source === "vault" && provider.apiKeyId) {
        map.set(provider.apiKeyId, provider.label);
      }
    }
    return map;
  }, [props.backends]);
  const legacyEntries = useMemo(
    () => collectLegacySlotEntries(props.snapshot),
    [props.snapshot],
  );
  const grouped = useMemo(() => {
    return API_KEY_PROVIDERS.map((provider) => ({
      provider,
      meta: API_KEY_PROVIDER_META[provider],
      entries: keys.filter((entry) => entry.provider === provider),
    })).filter((group) => group.entries.length > 0);
  }, [keys]);

  const [addOpen, setAddOpen] = useState(false);
  const [addProvider, setAddProvider] = useState<ApiKeyProvider | undefined>(undefined);
  const [editing, setEditing] = useState<DesktopApiKeySnapshotEntry | undefined>();
  const [rotating, setRotating] = useState<DesktopApiKeySnapshotEntry | undefined>();
  const [deleting, setDeleting] = useState<DesktopApiKeySnapshotEntry | undefined>();
  const [testingId, setTestingId] = useState<string | undefined>();
  const [testResults, setTestResults] = useState<Record<string, TestApiKeyResponse>>({});
  const [promotingKey, setPromotingKey] = useState<string | undefined>();
  const [promoteError, setPromoteError] = useState<string | undefined>();

  const storageUnavailable = props.snapshot.secretStorage?.available === false;

  const handleTest = async (entry: DesktopApiKeySnapshotEntry) => {
    if (!props.desktopApi?.testApiKey || testingId) return;
    setTestingId(entry.id);
    try {
      const response = await props.desktopApi.testApiKey({
        id: entry.id,
        provider: entry.provider,
      });
      setTestResults((current) => ({ ...current, [entry.id]: response }));
      // Re-read settings if verify updated detected expiry or auth error status.
      if (props.desktopApi.readSettings) {
        const refreshed = await props.desktopApi.readSettings({});
        props.onApplySnapshot(refreshed.snapshot);
      }
    } catch (error) {
      setTestResults((current) => ({
        ...current,
        [entry.id]: {
          ok: false,
          summary: error instanceof Error ? error.message : "Verification failed.",
        },
      }));
    } finally {
      setTestingId(undefined);
    }
  };

  const handlePromote = async (item: LegacySlotEntry) => {
    if (!props.desktopApi?.promoteLegacyApiKey || promotingKey) return;
    const key = `${item.feature}:${item.targetId ?? ""}`;
    setPromotingKey(key);
    setPromoteError(undefined);
    try {
      const response = await props.desktopApi.promoteLegacyApiKey({
        feature: item.feature,
        ...(item.targetId ? { targetId: item.targetId } : {}),
      });
      props.onApplySnapshot(response.snapshot);
    } catch (error) {
      setPromoteError(error instanceof Error ? error.message : "Could not promote legacy key.");
    } finally {
      setPromotingKey(undefined);
    }
  };

  return (
    <SettingsSectionStack paneId="models-api-keys" aria-label="API Keys settings">
      <SettingsPanelHead
        eyebrow="AI Providers"
        title="API Keys"
        help="Store named API keys once in this profile’s encrypted secret store and choose which PwrAgent features can use each key. MCP connection credentials stay separate under Plugins & MCPs."
        action={
          <div className="api-keys-head-actions">
            <button
              type="button"
              className="button button--primary"
              disabled={props.saving || storageUnavailable}
              onClick={() => {
                setAddProvider(undefined);
                setAddOpen(true);
              }}
            >
              + Add key
            </button>
          </div>
        }
      />

      {storageUnavailable ? (
        <p className="api-key-banner api-key-banner--danger" role="alert">
          {props.snapshot.secretStorage?.unavailableReason
            ?? "Encrypted secret storage is unavailable on this machine, so API keys cannot be added or rotated."}
        </p>
      ) : null}

      {legacyEntries.length > 0 ? (
        <SettingsSection
          eyebrow="Migration"
          title="Legacy single-feature keys"
          sectionId="api-keys-legacy"
          description="These keys were saved before named API keys existed. They continue working until you promote or replace them."
          chip={String(legacyEntries.length)}
        >
          <div className="api-keys-list">
            {legacyEntries.map((item) => {
              const idKey = `${item.feature}:${item.targetId ?? ""}`;
              const busy = promotingKey === idKey;
              return (
                <div key={idKey} className="api-keys-legacy-row">
                  <div className="api-keys-legacy-row__info">
                    <span className="api-keys-legacy-row__title">{item.label}</span>
                    <span className="api-keys-legacy-row__sub">
                      Move into the named vault to add a name, note, expiry date, and reuse across features.
                    </span>
                  </div>
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={props.saving || storageUnavailable || Boolean(promotingKey)}
                    onClick={() => void handlePromote(item)}
                  >
                    {busy ? "Promoting…" : "Promote to named key"}
                  </button>
                </div>
              );
            })}
            {promoteError ? (
              <p className="api-key-banner api-key-banner--danger" role="alert">
                {promoteError}
              </p>
            ) : null}
          </div>
        </SettingsSection>
      ) : null}

      {grouped.length === 0 ? (
        <div className="api-keys-empty">
          <h3 className="api-keys-empty__title">No named API keys yet</h3>
          <p className="api-keys-empty__desc">
            Add an OpenAI, TypeSafe, MathOS, OpenRouter, Anthropic, xAI, Google, or custom key once,
            enable it for compatible features, and rotate it in place without breaking bindings.
          </p>
          <button
            type="button"
            className="button button--primary"
            disabled={props.saving || storageUnavailable}
            onClick={() => {
              setAddProvider(undefined);
              setAddOpen(true);
            }}
          >
            + Add key
          </button>
        </div>
      ) : (
        grouped.map(({ provider, meta, entries }) => (
          <SettingsSection
            key={provider}
            eyebrow="Provider"
            title={meta.label}
            sectionId={`api-keys-provider-${provider}`}
            chip={String(entries.length)}
            searchKeywords={OPENCODE_STANDALONE_KEY_PROVIDERS.includes(provider)
              ? ["opencode", "OC", "chat completions", "model providers"]
              : undefined}
          >
            <div className="api-keys-list">
              {entries.map((entry) => {
                const expiry = expiryBadge(entry);
                const test = testResults[entry.id];
                const boundFeatureIds = new Set(entry.boundFeatures.map((b) => b.feature));
                return (
                  <article key={entry.id} className="api-key-card" aria-label={`${entry.name} API key`}>
                    <div className="api-key-card__head">
                      <div className="api-key-card__identity">
                        <div className="api-key-card__title-row">
                          <span className="api-key-card__name">{entry.name}</span>
                          <span className="api-key-card__fingerprint">{entry.fingerprint}</span>
                          {props.snapshot.models.codex.providers?.filter((item) => item.apiKeyId === entry.id).map((item) => (
                            <span key={item.id} className="api-key-chip">Used by {item.name}</span>
                          ))}
                          {standaloneOpenCodeLabelByKeyId.has(entry.id) && props.onAddProvider ? (
                            <button type="button" className="button button--secondary" onClick={() => props.onAddProvider?.(entry.id)}>
                              Add as provider…
                            </button>
                          ) : null}
                          {!entry.secretStored ? (
                            <span
                              className="api-key-chip api-key-chip--danger"
                              title={entry.secretError ?? "Secret missing from encrypted store"}
                            >
                              Missing secret
                            </span>
                          ) : null}
                          {entry.lastAuthError ? (
                            <span
                              className="api-key-chip api-key-chip--danger"
                              title={entry.lastAuthError.message}
                            >
                              Auth error
                            </span>
                          ) : null}
                          {expiry ? (
                            <span
                              className={`api-key-chip ${expiry.kind === "danger" ? "api-key-chip--danger" : "api-key-chip--warn"}`}
                            >
                              {expiry.label}
                            </span>
                          ) : entry.expiresAt ? (
                            <span className="api-key-chip">
                              Expires {formatApiKeyDateInput(entry.expiresAt)}
                              {entry.expiresAtSource === "detected" ? " · detected" : ""}
                            </span>
                          ) : null}
                        </div>

                        {entry.note ? (
                          <p className="api-key-card__note" title={entry.note}>
                            {entry.note}
                          </p>
                        ) : null}

                        {entry.organizationId || entry.projectId || entry.baseUrl ? (
                          <div className="api-key-card__meta">
                            {entry.organizationId ? <span>org: {entry.organizationId}</span> : null}
                            {entry.projectId ? <span>project: {entry.projectId}</span> : null}
                            {entry.baseUrl ? <span>origin: {entry.baseUrl}</span> : null}
                          </div>
                        ) : null}
                      </div>

                      <div className="api-key-card__actions">
                        {props.desktopApi?.testApiKey && entry.secretStored ? (
                          <button
                            type="button"
                            className="button button--ghost"
                            disabled={props.saving || Boolean(testingId)}
                            onClick={() => void handleTest(entry)}
                          >
                            {testingId === entry.id ? "Testing…" : "Test"}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="button button--ghost"
                          disabled={props.saving}
                          onClick={() => setEditing(entry)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="button button--ghost"
                          disabled={props.saving || storageUnavailable}
                          onClick={() => setRotating(entry)}
                        >
                          Rotate
                        </button>
                        <button
                          type="button"
                          className="button button--ghost"
                          disabled={props.saving}
                          onClick={() => setDeleting(entry)}
                        >
                          Delete
                        </button>
                      </div>
                    </div>

                    <div className="api-key-card__chips" aria-label="Enabled features">
                      {entry.allowedFeatures.length === 0 ? (
                        <span className="api-key-chip">No features enabled</span>
                      ) : (
                        entry.allowedFeatures.map((feature) => {
                          const bound = boundFeatureIds.has(feature);
                          return (
                            <span
                              key={feature}
                              className={`api-key-chip${bound ? " api-key-chip--bound" : ""}`}
                            >
                              {API_KEY_FEATURE_META[feature].shortLabel}
                              {bound ? " · in use" : ""}
                            </span>
                          );
                        })
                      )}
                      {standaloneOpenCodeLabelByKeyId.has(entry.id) ? (
                        <span
                          className="api-key-chip"
                          title="OpenCode runs this key as this provider. Add it as a model provider to set rates or use it on Codex."
                        >
                          {standaloneOpenCodeLabelByKeyId.get(entry.id)}
                        </span>
                      ) : null}
                    </div>

                    {entry.lastAuthError ? (
                      <p className="api-key-card__status api-key-card__status--error" role="status">
                        {entry.lastAuthError.message} Rotate the key to replace it.
                      </p>
                    ) : null}

                    {test ? (
                      <p
                        className={`api-key-card__status ${test.ok ? "api-key-card__status--ok" : "api-key-card__status--error"}`}
                        role="status"
                      >
                        {test.summary}
                        {test.accountLabel ? ` (${test.accountLabel})` : ""}
                        {test.detail ? ` — ${test.detail}` : ""}
                      </p>
                    ) : null}
                  </article>
                );
              })}
            </div>
          </SettingsSection>
        ))
      )}

      {addOpen ? (
        <AddApiKeyDialog
          snapshot={props.snapshot}
          desktopApi={props.desktopApi}
          initialProvider={addProvider}
          onCreated={(_key, nextSnapshot) => props.onApplySnapshot(nextSnapshot)}
          onClose={() => setAddOpen(false)}
        />
      ) : null}

      {editing ? (
        <EditApiKeyDialog
          entry={editing}
          existingKeys={keys}
          desktopApi={props.desktopApi}
          onUpdated={(nextSnapshot) => props.onApplySnapshot(nextSnapshot)}
          onClose={() => setEditing(undefined)}
        />
      ) : null}

      {rotating ? (
        <RotateApiKeyDialog
          entry={rotating}
          desktopApi={props.desktopApi}
          onRotated={(nextSnapshot) => {
            setTestResults((current) => {
              const next = { ...current };
              delete next[rotating.id];
              return next;
            });
            props.onApplySnapshot(nextSnapshot);
          }}
          onClose={() => setRotating(undefined)}
        />
      ) : null}

      {deleting ? (
        <DeleteApiKeyDialog
          entry={deleting}
          desktopApi={props.desktopApi}
          onDeleted={(nextSnapshot) => props.onApplySnapshot(nextSnapshot)}
          onClose={() => setDeleting(undefined)}
        />
      ) : null}
    </SettingsSectionStack>
  );
}
