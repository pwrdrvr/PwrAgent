import { GuidedSetupFrame } from "./guided-setup/GuidedSetupFrame";
import "./guided-setup/guided-setup.css";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  BONSAI_2_27B_MODEL_ID,
  CODEX_MODEL_PROVIDER_LIMIT,
  RESERVED_CODEX_MODEL_PROVIDER_IDS,
  evaluateCodexModelProviderTestVerdict,
  isValidCodexModelProviderId,
  parseCodexProviderModelId,
  providerRunsOnHarness,
  isLoopbackCodexBaseUrl,
  resolveModelProviderHarnesses,
  suggestCodexModelProviderId,
  suggestedHarnessesFromTestVerdict,
  usesPortableCodexToolDiscovery,
  validateCodexBaseUrl,
  validateCodexModelProviders,
  type CodexModelProviderImportCandidate,
  type CodexModelProviderImportScan,
  type CodexModelProviderRate,
  type CodexModelProviderSettings,
  type CodexModelProviderTestResult,
  type CodexProviderCatalogModel,
  type DesktopCodexModelProvider,
  type ModelProviderHarness,
} from "@pwragent/shared/codex-model-providers";
import {
  didEndpointOriginChange,
  type ApiKeyProvider,
  type DesktopApiKeySnapshotEntry,
} from "@pwragent/shared/api-keys";
import {
  type BackendSummary,
  type CodexModelProviderCatalogState,
  type OpenCodeModelProviderCatalogState,
  type OpenCodeSkippedVaultKey,
} from "@pwragent/shared/contracts/backend";
import {
  formatOpenCodeProviderLabel,
  openCodeProviderIdOfModel,
} from "@pwragent/shared/opencode-providers";
import {
  CODEX_PROVIDER_AUTHORIZATION_CLASH_MESSAGE,
  findCodexProviderAuthorizationHeader,
} from "@pwragent/shared/codex-provider-gateway";
import { codexModelProviderOffline } from "@pwragent/shared/provider-picker";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import { cleanComposerErrorMessage } from "../composer/composer-error-message";
import { formatRelativeTime } from "../navigation/thread-time";
import { ApiKeyPicker } from "./ApiKeyPicker";
import {
  ProviderGatewayFields,
  headerDraftsFromSettings,
  headersFromDrafts,
  queryParamDraftsFromSettings,
  queryParamsFromDrafts,
  type GatewayHeaderDraft,
  type GatewayQueryParamDraft,
} from "./CodexProviderGatewayFields";
import {
  isOutpostDiagnosticPeer,
  MIN_OUTPOST_MODEL_SYNC_VERSION,
  validateOutpostModelProxies,
  type OutpostModelProxyConfig,
  type OutpostModelProxyStatusEntry,
} from "@pwragent/shared/outpost-model-proxy";
import { formatFederationPeerDisplayLabel, type FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import { readSharing, updateSharing, type OutpostSharing } from "./codex-outpost-sharing";
import { SegmentedControl, SettingsField, SettingsSection } from "./SettingsLayout";
import { SettingsPathRow, type SettingsPathRowChip } from "./SettingsPathRow";
import { SettingsSwitch } from "./SettingsSwitch";
import { useUnsavedSettingsChanges } from "./UnsavedSettingsChanges";
import { Select } from "../../components/Select";

type RateDraft = { input: string; output: string; cached: string };

type ProviderDraft = {
  sharing?: OutpostSharing;
  /** The id of the provider being edited; absent while adding one. */
  existingId?: string;
  name: string;
  id: string;
  /** False until the operator types an id; until then it follows the name. */
  idEdited: boolean;
  baseUrl: string;
  apiKeyId?: string;
  originUnboundNotice?: string;
  removeKey: boolean;
  /** Model ids the operator added, beyond what the endpoint lists. */
  listed: string[];
  discoverModels: boolean;
  local: boolean;
  contextWindowCap: string;
  rates: Record<string, RateDraft>;
  /** The Codex config provider this draft was prefilled from. */
  imported?: CodexModelProviderImportCandidate;
  /** The vault key "Add as provider…" prefilled this draft from. */
  fromApiKeyName?: string;
  compatibility?: "bonsai";
  toolDiscovery?: "portable";
  catalogPath?: string;
  modelMetadata?: CodexProviderCatalogModel[];
  testModel?: string;
  harnesses: ModelProviderHarness[];
  headers: GatewayHeaderDraft[];
  queryParams: GatewayQueryParamDraft[];
};

const EMPTY_RATE: RateDraft = { input: "", output: "", cached: "" };

type ProviderTest = {
  running: boolean;
  result?: CodexModelProviderTestResult;
  error?: string;
  /** The base URL the test read, so a later URL edit does not show its models. */
  baseUrl?: string;
};

/** A saved provider's models as the owner last read them, with that read's state. */
type ProviderCatalog = {
  /** The saved base URL the owner read. */
  baseUrl: string;
  state?: CodexModelProviderCatalogState;
  models: CodexProviderCatalogModel[];
};

export type ModelProvidersHarness = "codex" | "opencode" | "all";

export type ModelProvidersSettingsProps = {
  harness?: ModelProvidersHarness;
  initialAction?: string;
  onAllProviders?: () => void;
  /**
   * DOM id on the provider list, so Setup's "Add provider" and the Providers
   * step's Change can `revealSettingsField` it. A `SettingsSection` renders no
   * id of its own, and its search slug must stay the literal title.
   */
  anchorId?: string;
  /** Incrementing signal from Setup's "Add provider" button to open an empty draft. */
  openNewDraftSignal?: number;
  desktopApi?: DesktopApi;
  snapshot?: DesktopSettingsSnapshot;
  providers: DesktopCodexModelProvider[];
  /** Changes when the Codex homes change, so the import list is read again. */
  codexHomesKey?: string;
  saving: boolean;
  /** The owner's backend summaries, which carry each provider's last model read. */
  backends?: readonly BackendSummary[];
  onApplySnapshot?: (snapshot: DesktopSettingsSnapshot) => void;
  onSave: (providers: CodexModelProviderSettings[], proxies?: OutpostModelProxyConfig[]) => Promise<boolean>;
  onRefresh: () => Promise<void>;
  /** Read one saved provider's model list again, then the summaries. */
  onRefreshCatalogs?: (providerId: string) => Promise<void>;
  /** Open Settings → AI Providers → API Keys. */
  onManageApiKeys?: () => void;
  /** Open the key rotation dialog for a vault-derived OpenCode entry. */
  onReplaceVaultKey?: (apiKeyId: string) => void;
};

/**
 * Shared Settings → Codex / OpenCode → Model providers section.
 *
 * Each provider is an OpenAI-compatible endpoint shared between Codex
 * (`/responses`) and OpenCode (`/chat/completions`). On OpenCode, standalone
 * eligible vault keys (MathOS, OpenRouter, custom endpoints) also appear with
 * provenance and a one-click "Add as provider…" promotion flow.
 */
export function ModelProvidersSettings(props: ModelProvidersSettingsProps) {
  const harness: ModelProvidersHarness = props.harness ?? "codex";
  const isOpenCode = harness === "opencode";
  const showVault = harness !== "codex";
  const [draft, setDraft] = useState<ProviderDraft>();
  const testGeneration = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [test, setTest] = useState<ProviderTest>();
  const [localVerdicts, setLocalVerdicts] = useState<
    Record<string, { baseUrl: string; support: "both" | "codex-only" | "opencode-only"; note?: string }>
  >({});
  const [refresh, setRefresh] = useState<{ running: boolean; error?: string }>();
  const [imports, setImports] = useState<CodexModelProviderImportScan>();
  const scanImports = isOpenCode ? undefined : props.desktopApi?.scanCodexModelProviderImports;
  useEffect(() => {
    if (!scanImports) return;
    let current = true;
    scanImports().then(
      (scan) => {
        if (current) setImports(scan);
      },
      () => {
        // Importing is an offer. Without the list, the form still works.
        if (current) setImports(undefined);
      },
    );
    return () => {
      current = false;
    };
  }, [scanImports, props.codexHomesKey]);
  const atLimit = props.providers.length >= CODEX_MODEL_PROVIDER_LIMIT;
  const lastNewDraftSignal = useRef(props.openNewDraftSignal ?? 0);
  const listRef = useRef<HTMLDivElement>(null);
  const revealNewDraft = useRef(false);
  useEffect(() => {
    const nextSignal = props.openNewDraftSignal ?? 0;
    if (nextSignal > lastNewDraftSignal.current) {
      lastNewDraftSignal.current = nextSignal;
      if (atLimit) return;
      testGeneration.current += 1;
      revealNewDraft.current = true;
      setDraft(newProvider(harness));
      setError(undefined);
      setTest(undefined);
    }
  }, [props.openNewDraftSignal, harness, atLimit]);
  // Setup's "Add provider" sits above this section: bring the new form into
  // view once it has rendered, with the Name field focused.
  useEffect(() => {
    if (!draft || !revealNewDraft.current) return;
    revealNewDraft.current = false;
    const name = listRef.current?.querySelector<HTMLInputElement>("input[aria-label='Provider name']");
    name?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    name?.focus({ preventScroll: true });
  }, [draft]);
  const editing = draft
    ? props.providers.find((provider) => provider.id === draft.existingId)
    : undefined;
  const proxies = props.snapshot?.federation?.outpostModelProxies ?? [];
  const linked = proxies.find((proxy) => proxy.codexProviderId && proxy.codexProviderId === editing?.id);
  const dirty = draft ? Boolean(draft.sharing) || isDraftDirty(draft, editing) : false;
  // Rebuilt when the owner's summaries change, not on every keystroke.
  const editingCatalog = useMemo(
    () => editing ? savedProviderCatalog(props.backends, editing) : undefined,
    [editing, props.backends],
  );

  const close = () => {
    testGeneration.current += 1;
    setDraft(undefined);
    setError(undefined);
    setTest(undefined);
    setRefresh(undefined);
  };

  const save = async (): Promise<boolean> => {
    if (!draft) return true;
    if (!draft.harnesses.length) {
      setError("Choose where this provider runs.");
      return false;
    }
    let next: CodexModelProviderSettings[];
    let sharing: OutpostModelProxyConfig[] | undefined;
    try {
      const provider = providerFromDraft(draft, providerModelSource(draft, editingCatalog, test).models);
      if (providerRunsOnHarness(provider, "codex") && provider.toolDiscovery === "portable" && !provider.modelMetadata?.some(model => model.supportsPortableDiscovery)) {
        throw new Error("Choose a model and run Test connection to verify portable discovery before saving.");
      }
      // A key saved before named keys is not in the provider's settings, so
      // the shared validator cannot see it.
      if (editing?.hasApiKey && !draft.removeKey && !provider.apiKeyId
        && findCodexProviderAuthorizationHeader(provider.headers)) {
        throw new Error(`This provider ${CODEX_PROVIDER_AUTHORIZATION_CLASH_MESSAGE}`);
      }
      const others = props.providers
        .filter((entry) => entry.id !== draft.existingId)
        .map(stripKeyState);
      next = validateCodexModelProviders(
        draft.existingId
          ? props.providers.map((entry) => entry.id === draft.existingId ? provider : stripKeyState(entry))
          : [...others, provider],
      );
      const effectiveSharing = draft.sharing ?? readSharing(linked);
      if (effectiveSharing.mode !== "off" && provider.apiKeyId
        && (draft.sharing || provider.apiKeyId !== editing?.apiKeyId)
        && !apiKeyById.get(provider.apiKeyId)?.allowedFeatures.includes("outpost_model_proxy")) {
        throw new Error("Allow Outpost model proxies on this key in API Keys before sharing.");
      }
      if (draft.sharing) {
        sharing = validateOutpostModelProxies(updateSharing(proxies, provider, draft.sharing));
      }
    } catch (problem) {
      setError(describeError(problem));
      return false;
    }
    setBusy(true);
    setError(undefined);
    try {
      const id = draft.id.trim();
      // If removing a legacy key, clear it before saving config so reconnect sees the change.
      if (draft.removeKey && editing?.hasApiKey && props.desktopApi?.setCodexModelProviderApiKey) {
        await props.desktopApi.setCodexModelProviderApiKey({ providerId: id });
      }
      const saved = sharing ? await props.onSave(next, sharing) : await props.onSave(next);
      if (!saved) {
        setError("Could not save the provider.");
        return false;
      }
      await props.onRefresh();
      close();
      return true;
    } catch (problem) {
      setError(describeError(problem));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (!draft?.existingId) return;
    const id = draft.existingId;
    setBusy(true);
    setError(undefined);
    try {
      const remaining = props.providers.filter((entry) => entry.id !== id).map(stripKeyState);
      const saved = linked
        ? await props.onSave(remaining, proxies.filter((proxy) => proxy.codexProviderId !== id))
        : await props.onSave(remaining);
      if (!saved) {
        setError("Could not remove the provider.");
        return;
      }
      if (editing?.hasApiKey) {
        await props.desktopApi?.setCodexModelProviderApiKey?.({ providerId: id });
      }
      await props.onRefresh();
      close();
    } catch (problem) {
      setError(describeError(problem));
    } finally {
      setBusy(false);
    }
  };

  const runTest = async (): Promise<void> => {
    if (!draft || !props.desktopApi?.testCodexModelProvider) return;
    let provider: CodexModelProviderSettings;
    try {
      [provider] = validateCodexModelProviders([
        providerFromDraft(draft, providerModelSource(draft, editingCatalog, test).models),
      ]);
      const offered = providerModelRows(providerModelSource(draft, editingCatalog, test).models, draft.listed);
      if (draft.testModel && offered.some((model) => model.id === draft.testModel)) {
        provider = { ...provider, models: [draft.testModel] };
      }
      if (!providerRunsOnHarness(provider, "codex") && provider.toolDiscovery) {
        const { toolDiscovery: _omitted, ...rest } = provider;
        provider = rest;
      }
    } catch (problem) {
      setTest({ running: false, error: describeError(problem) });
      return;
    }
    // The URL as the form holds it, so the table can tell when it changes.
    const testedUrl = draft.baseUrl.trim();
    const generation = testGeneration.current;
    setTest({ running: true, baseUrl: testedUrl });
    try {
      const clearedNamedKey = !draft.apiKeyId && Boolean(editing?.apiKeyId);
      const result = await props.desktopApi.testCodexModelProvider({
        provider,
        ...(draft.apiKeyId ? { apiKeyId: draft.apiKeyId } : {}),
        ...(draft.removeKey || clearedNamedKey ? { useStoredApiKey: false } : {}),
      });
      if (generation !== testGeneration.current) return;
      setTest({ running: false, result, baseUrl: testedUrl });
      const verdict = evaluateCodexModelProviderTestVerdict(result, draft.name.trim() || draft.id.trim());
      const suggestedHarnesses = suggestedHarnessesFromTestVerdict(verdict);
      const targetId = draft.existingId ?? draft.id.trim();
      if (targetId && (verdict.kind === "both" || verdict.kind === "codex-only" || verdict.kind === "opencode-only")) {
        const support = verdict.kind;
        const note = support === "opencode-only" && result.responses.error
          ? `/responses answered ${result.responses.error} at the last test`
          : support === "codex-only" && result.chatCompletions?.error
            ? `/chat/completions answered ${result.chatCompletions.error} at the last test`
            : undefined;
        setLocalVerdicts((current) => ({
          ...current,
          [targetId]: { baseUrl: testedUrl, support, ...(note ? { note } : {}) },
        }));
      }
      if ((result.models.ok && result.models.items) || result.discovery || result.portableDiscovery || suggestedHarnesses) {
        setDraft((current) => {
          if (!current || current.id !== draft.id || !sameBaseUrl(current.baseUrl, testedUrl)
            || current.apiKeyId !== draft.apiKeyId || current.removeKey !== draft.removeKey
            || current.toolDiscovery !== draft.toolDiscovery) return current;
          let nextModelMetadata = current.modelMetadata;
          if ((result.models.ok && result.models.items) || result.discovery || result.portableDiscovery) {
            const previous = new Map((current.modelMetadata ?? []).map((model) => [model.id, model]));
            for (const model of result.models.ok ? result.models.items ?? [] : []) previous.set(model.id, {
              ...model, ...(previous.get(model.id)?.supportsSearchTool === undefined ? {} : {
                supportsSearchTool: previous.get(model.id)!.supportsSearchTool,
              }),
              ...(previous.get(model.id)?.supportsPortableDiscovery === undefined ? {} : {
                supportsPortableDiscovery: previous.get(model.id)!.supportsPortableDiscovery,
              }),
            });
            if (result.discovery) previous.set(result.discovery.model, {
              ...(previous.get(result.discovery.model) ?? { id: result.discovery.model }), supportsSearchTool: result.discovery.ok,
            });
            if (result.portableDiscovery) previous.set(result.portableDiscovery.model, {
              ...(previous.get(result.portableDiscovery.model) ?? { id: result.portableDiscovery.model }),
              supportsPortableDiscovery: result.portableDiscovery.ok,
            });
            nextModelMetadata = [...previous.values()];
          }
          return {
            ...current,
            ...(nextModelMetadata !== undefined ? { modelMetadata: nextModelMetadata } : {}),
          };
        });
      }
    } catch (problem) {
      if (generation !== testGeneration.current) return;
      setTest({ running: false, error: describeError(problem), baseUrl: testedUrl });
    }
  };

  const refreshCatalogs = async (): Promise<void> => {
    if (!props.onRefreshCatalogs || !editing) return;
    setRefresh({ running: true });
    try {
      await props.onRefreshCatalogs(editing.id);
      // A refresh is newer than the last test, so the table follows it.
      setTest((current) => current?.result ? { ...current, result: undefined } : current);
      setRefresh({ running: false });
    } catch (problem) {
      setRefresh({ running: false, error: describeError(problem) });
    }
  };

  useUnsavedSettingsChanges(
    draft && dirty
      ? { label: "Model providers", save, discard: close }
      : undefined,
  );

  const openCodeBackend = props.backends?.find((backend) => backend.kind === "acp:opencode");
  const openCodeCatalogEntries = openCodeBackend?.openCodeModelProviders ?? [];
  const vaultOpenCodeEntries = openCodeCatalogEntries.filter((entry) => entry.source === "vault");
  const skippedOpenCodeKeys: readonly OpenCodeSkippedVaultKey[] = openCodeBackend?.openCodeSkippedKeys ?? [];
  const apiKeyById = useMemo(
    () => new Map((props.snapshot?.apiKeys?.keys ?? []).map((record) => [record.id, record])),
    [props.snapshot?.apiKeys?.keys],
  );
  const existingProviderIds = useMemo(
    () => new Set(props.providers.map((provider) => provider.id)),
    [props.providers],
  );
  const shares = new Map(proxies.map((proxy) => [proxy.codexProviderId, readSharing(proxy)]));
  const visibleProviders = props.providers.filter((provider) =>
    harness === "all" || providerRunsOnHarness(provider, harness));
  const totalSectionCount = visibleProviders.length + (showVault ? vaultOpenCodeEntries.length : 0);
  const opened = useRef<string | undefined>(undefined);
  useEffect(() => {
    const action = props.initialAction;
    if (!action || action === opened.current || draft) return;
    if (atLimit && (action === "add" || action.startsWith("key/"))) {
      opened.current = action;
      return;
    }
    if (action === "add") {
      setDraft(newProvider(harness));
    } else if (action.startsWith("key/")) {
      const id = action.slice(4);
      const entry = vaultOpenCodeEntries.find((item) => item.apiKeyId === id);
      if (!entry) return;
      setDraft(draftFromVaultKey(entry, apiKeyById.get(id), existingProviderIds));
    } else if (action.startsWith("sharing/")) {
      const provider = props.providers.find((item) => item.id === action.slice(8));
      if (!provider || provider.managedByGateway) return;
      setDraft(draftFromProvider(provider));
      requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>('[aria-label="Share with Outposts"]')
        ?.scrollIntoView?.({ block: "center" }));
    }
    opened.current = action;
  }, [atLimit, harness, props.initialAction, props.providers, draft, vaultOpenCodeEntries, apiKeyById, existingProviderIds]);

  const disabled = props.saving || busy;
  // An endpoint that is already a provider has nothing left to import.
  const importable = isOpenCode
    ? []
    : imports?.candidates.filter((candidate) =>
        !props.providers.some((provider) => provider.baseUrl === candidate.baseUrl)) ?? [];
  const skipped = isOpenCode ? [] : imports?.skipped ?? [];
  // `editing` is the saved provider the draft edits, so it is found only
  // while that provider is still in the list.
  const editingListed = visibleProviders.some((item) => item.id === editing?.id);
  const editor = draft ? (
    <ProviderEditor
      key={draft.existingId ?? props.openNewDraftSignal ?? "new"}
      linked={linked}
      draft={draft}
      editing={editing}
      catalog={editingCatalog}
      desktopApi={props.desktopApi}
      snapshot={props.snapshot}
      onApplySnapshot={props.onApplySnapshot}
      disabled={disabled}
      canTest={Boolean(props.desktopApi?.testCodexModelProvider)}
      test={test}
      refresh={refresh}
      error={error}
      onChange={(patch) => {
        if (patch.baseUrl !== undefined || "apiKeyId" in patch || patch.removeKey !== undefined || "toolDiscovery" in patch) {
          testGeneration.current += 1;
          setTest(undefined);
        }
        setDraft((current) => current ? applyPatch(current, patch, existingProviderIds) : current);
      }}
      onSave={() => void save()}
      onCancel={close}
      onRemove={draft.existingId ? () => void remove() : undefined}
      onTest={() => void runTest()}
      onRefresh={props.onRefreshCatalogs ? () => void refreshCatalogs() : undefined}
    />
  ) : null;

  return (
    <SettingsSection
      eyebrow={harness === "all" ? "Third-party models" : isOpenCode ? "OpenCode" : "Codex"}
      title="Model providers"
      description={harness === "all"
        ? "Connect an OpenAI-compatible endpoint, choose where its models run and share access with Outposts."
        : isOpenCode
          ? "Providers available to OpenCode over Chat Completions. Edit a provider to change where it runs or share it with Outposts."
          : "Providers available to Codex over Responses. Edit a provider to change where it runs or share it with Outposts."}
      chip={harness === "all" ? String(visibleProviders.length) : totalSectionCount ? String(totalSectionCount) : undefined}
      searchKeywords={isOpenCode
        ? ["opencode", "OC", "chat completions", "model providers", "vault key"]
        : ["codex", "model providers", "responses", "chat completions"]}
    >
      <div
        className="settings-paths"
        aria-label={harness === "all" ? "Model providers" : isOpenCode ? "OpenCode model providers" : "Codex model providers"}
        id={props.anchorId}
        ref={listRef}
        role="group"
      >
        {atLimit && !draft ? (
          <p className="settings-field__help" role="status">
            You’ve reached the limit of {CODEX_MODEL_PROVIDER_LIMIT} model providers. Remove a provider before adding another.
          </p>
        ) : null}
        {totalSectionCount === 0 && !draft ? (
          <p className="settings-empty">
            {isOpenCode
              ? "No model providers. OpenCode offers its built-in models."
              : "No model providers. Add an endpoint to get started."}
          </p>
        ) : null}
        {harness === "all" && visibleProviders.length ? <p className="codex-provider-editor__group">Providers</p> : null}
        {visibleProviders.map((provider) => {
          const sharing = shares.get(provider.id) ?? readSharing();
          const catalog = isOpenCode
            ? openCodeCatalogState(props.backends, provider.id) ?? codexCatalogState(props.backends, provider.id)
            : codexCatalogState(props.backends, provider.id) ?? openCodeCatalogState(props.backends, provider.id);
          const localVerdict = localVerdicts[provider.id];
          const observedVerdict = localVerdict && sameBaseUrl(localVerdict.baseUrl, provider.baseUrl)
            ? localVerdict
            : catalog?.harnessSupport
              ? { support: catalog.harnessSupport, note: catalog.harnessSupportNote }
              : undefined;
          const rowTitle = isOpenCode ? formatOpenCodeProviderLabel(provider.name) : provider.name;
          const row = (
            <SettingsPathRow
              title={rowTitle}
              meta={provider.id}
              path={provider.managedByGateway ? "Managed by the Federation gateway" : provider.baseUrl}
              chips={[
                ...providerChips(provider, catalog, harness, observedVerdict),
                { key: "sharing", label: sharingLabel(sharing), tone: "muted" },
              ]}
              selected={false}
              useLabel="Edit"
              disabled={disabled || Boolean(draft)}
              onUse={provider.managedByGateway || draft?.existingId === provider.id ? undefined : () => {
                setDraft(draftFromProvider(provider));
                setError(undefined);
                setTest(undefined);
              }}
            />
          );
          // The form opens inside the card of the row whose Edit was pressed,
          // as a Plugins connection drawer and an Environments action do. Under
          // the whole list, the top row's form landed below every other row.
          return (
            <Fragment key={provider.id}>
              {draft?.existingId === provider.id ? (
                <div className="codex-provider-card">
                  {row}
                  {editor}
                </div>
              ) : row}
            </Fragment>
          );
        })}
        {showVault && vaultOpenCodeEntries.length ? <p className="codex-provider-editor__group">From your API keys</p> : null}
        {showVault ? vaultOpenCodeEntries.map((entry) => {
          const isKeyRejected = entry.status === "unavailable"
            && entry.error !== undefined
            && /^HTTP (401|403)\b/u.test(entry.error);
          const record = entry.apiKeyId ? apiKeyById.get(entry.apiKeyId) : undefined;
          return (
            <SettingsPathRow
              key={`vault:${entry.id}`}
              title={isOpenCode ? entry.label : entry.name || entry.label}
              meta={entry.id}
              path={entry.baseUrl ?? ""}
              chips={vaultOpenCodeChips(entry)}
              selected={false}
              extraAction={
                isKeyRejected && entry.apiKeyId && props.onReplaceVaultKey ? (
                  <button
                    className="button button--secondary"
                    disabled={disabled || Boolean(draft)}
                    type="button"
                    onClick={() => props.onReplaceVaultKey?.(entry.apiKeyId!)}
                  >
                    Replace key…
                  </button>
                ) : (
                  <button
                    className="button button--secondary"
                    disabled={disabled || Boolean(draft) || atLimit}
                    type="button"
                    onClick={() => {
                      setDraft(draftFromVaultKey(entry, record, existingProviderIds));
                      setError(undefined);
                      setTest(undefined);
                    }}
                  >
                    Add as provider…
                  </button>
                )
              }
            />
          );
        }) : null}
        {/* A new provider's form, or one whose provider has left the list (a
            removal whose key cleanup failed, or another window's edit): it
            still needs a place, or the open draft disables every Edit and
            hides Add with no form on screen. */}
        {draft && !editingListed ? (
          <div className="codex-provider-card">
            <SettingsPathRow
              title={draft.existingId
                ? (isOpenCode ? formatOpenCodeProviderLabel(draft.name.trim() || draft.existingId) : (draft.name.trim() || draft.existingId))
                : draft.imported
                  ? `Import ${draft.imported.name}`
                  : draft.fromApiKeyName ? `New provider from “${draft.fromApiKeyName}”` : "New provider"}
              selected={false}
            />
            {editor}
          </div>
        ) : null}
        {!showVault && vaultOpenCodeEntries.length > 0 && !draft ? (
          <p className="settings-field__help">
            {vaultOpenCodeEntries.length} API {vaultOpenCodeEntries.length === 1 ? "key runs" : "keys run"} only on OpenCode:{" "}
            {vaultOpenCodeEntries.map((entry) => entry.label).join(", ")}. Use Add as provider… on the OpenCode screen to run one on Codex too.
          </p>
        ) : null}
        {!draft ? (
          <div className="settings-inline-actions">
            <button
              className="button button--secondary"
              disabled={disabled || atLimit}
              type="button"
              onClick={() => {
                setDraft(newProvider(harness));
                setError(undefined);
                setTest(undefined);
              }}
            >
              Add provider
            </button>
            {showVault && props.onManageApiKeys ? (
              <button
                className="button button--ghost"
                disabled={disabled}
                type="button"
                onClick={props.onManageApiKeys}
              >
                Manage API keys
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {props.onAllProviders && !draft ? (
        <button type="button" className="button button--ghost" onClick={props.onAllProviders}>All model providers →</button>
      ) : null}
      {!draft && (importable.length || skipped.length) ? (
        <div
          aria-label="Providers in Codex config files"
          className="settings-paths codex-provider-imports"
          role="group"
        >
          <p className="codex-provider-imports__title">In Codex config files</p>
          {importable.map((candidate) => (
            <SettingsPathRow
              key={candidate.baseUrl}
              title={candidate.name}
              meta={candidate.sources.map((source) => source.label).join(", ")}
              path={candidate.baseUrl}
              chips={importChips(candidate)}
              selected={false}
              extraAction={
                <button
                  aria-label={`Import ${candidate.name}`}
                  className="button button--secondary"
                  disabled={disabled || atLimit}
                  title={candidate.sources.map((source) => source.configPath).join("\n")}
                  type="button"
                  onClick={() => {
                    setDraft(draftFromImport(candidate, existingProviderIds));
                    setError(undefined);
                    setTest(undefined);
                  }}
                >
                  Import
                </button>
              }
            />
          ))}
          {skipped.length ? (
            <ul aria-label="Not importable" className="codex-provider-imports__skipped">
              {skipped.map((skip) => (
                <li key={`${skip.sourceId ?? ""}\n${skip.reason}`}>
                  <strong>{skip.name ?? skip.sourceId ?? skip.sources[0]?.configPath}</strong>
                  {" · "}
                  {skip.sources.map((source) => source.label).join(", ")}
                  {": "}
                  {skip.reason}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {showVault && !draft && skippedOpenCodeKeys.length > 0 ? (
        <details
          aria-label="API keys OpenCode does not use"
          className="settings-paths codex-provider-imports"
        >
          <summary className="codex-provider-imports__title">Keys not used</summary>
          <ul className="codex-provider-imports__skipped">
            {skippedOpenCodeKeys.map((skip) => (
              <li key={`${skip.apiKeyName}\n${skip.reason}\n${skip.coveredBy ?? ""}`}>
                <strong>{skip.apiKeyName}</strong>
                {" · "}
                {skip.reason === "covered"
                  ? `same endpoint as ${skip.coveredBy ?? "another provider"}, whose key comes first`
                  : skip.reason === "no-base-url"
                    ? "no base URL. Edit the key and add one."
                    : skip.reason === "origin-mismatch"
                      ? "pinned to another endpoint. Add a provider for that endpoint to use it."
                      : "not an OpenAI-compatible endpoint"}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {!draft ? (
        <div className="settings-field settings-field--stacked">
          <div className="settings-field__label">
            <span className="settings-field__title">Codex or OpenCode?</span>
            <span className="settings-field__sub">
              Codex calls <code>{"{base}/responses"}</code>, and you get its tools, skill profiles and Fast mode. OpenCode calls <code>{"{base}/chat/completions"}</code> and keeps <code>reasoning_content</code> across tool calls. That covers most open-weight hosts, OpenRouter, MathOS, LM Studio and Ollama. Test connection checks both and tells you which harness can use the endpoint.
            </span>
          </div>
        </div>
      ) : null}
    </SettingsSection>
  );
}

/** Backwards-compatible alias for the Codex harness view of `ModelProvidersSettings`. */
export function CodexModelProvidersSettings(props: Omit<ModelProvidersSettingsProps, "harness">) {
  return <ModelProvidersSettings {...props} harness="codex" />;
}

function inferCodexProviderKeyKind(baseUrl: string): ApiKeyProvider {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "api.openai.com" || host.endsWith(".openai.com")) return "openai";
    if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) return "openrouter";
    if (host === "api.anthropic.com" || host.endsWith(".anthropic.com")) return "anthropic";
    if (host === "api.x.ai" || host.endsWith(".x.ai")) return "xai";
    if (host.includes("googleapis.com")) return "google";
    if (host.includes("openmathmodel.org")) return "mathos";
  } catch {
    // Fall back to custom when URL is incomplete.
  }
  return "custom";
}

const FALLBACK_KEY_SNAPSHOT = {
  secretStorage: { available: true, backend: "memory" as const, encrypted: false },
  apiKeys: {
    keys: [],
    legacySlots: {
      audioTranscription: false,
      openaiDecisions: false,
      decisionJev: false,
      decisionLocal: false,
      researchMathos: false,
      codexModelProviderIds: [],
    },
  },
  models: {},
} as unknown as DesktopSettingsSnapshot;

/** A grant's sync state in words, for the help line under its Outpost. */
const OUTPOST_SHARING_STATES: Record<NonNullable<OutpostModelProxyStatusEntry["provisioning"]>, string> = {
  offline: "Waiting · syncs when it reconnects",
  manual: "Manual setup · automatic sync is unavailable",
  pending: "Syncing…",
  synced: "Synced",
  failed: "Sync failed",
  conflict: "ID conflict · a manual provider entry on the Outpost uses this ID",
};

function ProviderOutposts(props: {
  api: DesktopApi;
  disabled: boolean;
  federationMode?: "disabled" | "client" | "gateway" | "dual";
  proxy?: OutpostModelProxyConfig;
  sharing: OutpostSharing;
  sharingBlocked: boolean;
  hasKey: boolean;
  onChange: (sharing: OutpostSharing) => void;
}) {
  const [health, setHealth] = useState<FederationHealthStatus>();
  const api = props.api;
  useEffect(() => {
    let active = true;
    void api.readFederationHealth?.({}).then((response) => {
      if (active) setHealth(response.health);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [api]);
  const { mode, ids } = props.sharing;
  const gatewayId = health?.clientEnrollment?.gatewayInstanceId;
  let gatewayLabel = "your gateway";
  const peers = new Map<string, NonNullable<FederationHealthStatus["peers"]>[number]>();
  const unavailable: NonNullable<FederationHealthStatus["peers"]>[number][] = [];
  for (const peer of health?.peers ?? []) {
    if ((gatewayId && peer.id === gatewayId) || peer.role === "gateway") {
      gatewayLabel = peer.label;
      continue;
    }
    if (peer.status === "revoked" || peer.revokedAt) continue;
    if (peer.canRevoke && peer.host?.outpost?.kind === "outpost") {
      peers.set(peer.id, peer);
    } else if (isOutpostDiagnosticPeer(peer)) {
      unavailable.push(peer);
    }
  }
  const grants = new Map(health?.outpostModelProxies
    ?.filter((grant) => grant.id === props.proxy?.id)
    .map((grant) => [grant.authorizedPeerId, grant]));
  const selected = new Set(mode === "selected" ? ids : []);
  const listed = [...new Set([...peers.keys(), ...selected])];
  const isClientMode = props.federationMode === "client" || (props.federationMode === undefined && health?.role === "client");
  return (
    <>
      <p className="codex-provider-editor__group">Outposts</p>
      <SettingsField layout="trailing" label="Share with Outposts"
        searchKeywords={["Outpost model proxies", "host keeps the key"]}
        help={(
          <>
            {props.hasKey ? (
              <span className="api-key-chip">{props.sharingBlocked ? "Sharing disabled in API Keys" : "Key allows sharing"}</span>
            ) : null}
            {props.sharingBlocked ? " Allow Outpost model proxies on the key in API Keys." : " The host keeps the key."}
            {" All enrolled includes future Outposts."}
          </>
        )}
        control={(
          <SegmentedControl label="Share with Outposts" value={mode}
            disabled={props.disabled || (props.sharingBlocked && mode === "off")}
            options={[{ value: "off", label: "Off" }, { value: "selected", label: "Selected" }, { value: "all", label: "All enrolled" }]}
            onChange={(value) => props.onChange({ mode: value, ids })} />
        )}
      />
      {isClientMode && mode !== "off" ? (
        <p className="settings-field__help">
          This machine is a Federation client, so its Outposts enroll on {gatewayLabel}
          {mode === "all" ? " and \"All enrolled\" matches none here" : ""}. Share this provider
          from {gatewayLabel}, or switch this machine to Dual mode under Federation.
        </p>
      ) : null}
      {mode === "selected" && !listed.length && !unavailable.length && !isClientMode ? (
        <p className="settings-field__help">Enroll an Outpost in Federation first.</p>
      ) : null}
      {mode !== "off" && listed.map((id) => {
        const peer = peers.get(id);
        const label = peer ? formatFederationPeerDisplayLabel(peer) : id;
        const grant = grants.get(id);
        const status = grant?.provisioningError
          ?? (grant?.state === "degraded"
            ? grant.actionableMessage
            : grant?.provisioning
              ? OUTPOST_SHARING_STATES[grant.provisioning]
              : peer
                ? peer.status === "connected" ? "Connected" : "Offline"
                : "No longer enrolled · turn off to remove");
        return (
          <SettingsField key={id} layout="trailing" label={label}
            help={status}
            control={(
              <SettingsSwitch label={label}
                disabled={props.disabled || mode === "all" || (props.sharingBlocked && !selected.has(id))}
                checked={mode === "all" || selected.has(id)}
                onChange={(checked) => props.onChange({ mode, ids: checked ? [...ids, id] : ids.filter((value) => value !== id) })} />
            )}
          />
        );
      })}
      {/* Outposts this machine can see but not configure: listed so the
          operator knows why they are missing, with no switch to try. */}
      {mode !== "off" && unavailable.map((peer) => {
        const label = formatFederationPeerDisplayLabel(peer);
        const reason = !peer.canRevoke
          ? `Enrolled on ${gatewayLabel}. Share from there.`
          : !(peer.capabilities ?? []).includes("outpost_model_sync_v1")
            ? `Update it to PwrAgent ${MIN_OUTPOST_MODEL_SYNC_VERSION}+ to share with it.`
            : "Not available here.";
        return (
          <SettingsField key={peer.id} layout="trailing" label={label}
            help={reason}
            control={<span className="settings-pathrow__chip">Unavailable</span>}
          />
        );
      })}
    </>
  );
}

function sharingLabel(sharing: OutpostSharing): string {
  if (sharing.mode === "off") return "Not shared";
  return sharing.mode === "all" ? "Shared · All enrolled" : "Shared · " + sharing.ids.join(", ");
}

const endpointPresets = [
  ["OpenRouter", "https://openrouter.ai/api/v1"],
  ["Ollama", "http://localhost:11434/v1"],
  ["LM Studio", "http://localhost:1234/v1"],
  ["Custom", ""],
] as const;

const providerSteps = ["Endpoint", "Key & test", "Where it runs", "Outposts", "Review"].map((label) => ({ label }));

function ProviderEditor(props: {
  linked?: OutpostModelProxyConfig;
  draft: ProviderDraft;
  editing?: DesktopCodexModelProvider;
  /** What the owner's last read of this provider found, for a saved provider. */
  catalog?: ProviderCatalog;
  desktopApi?: DesktopApi;
  snapshot?: DesktopSettingsSnapshot;
  onApplySnapshot?: (snapshot: DesktopSettingsSnapshot) => void;
  disabled: boolean;
  canTest: boolean;
  test?: ProviderTest;
  refresh?: { running: boolean; error?: string };
  error?: string;
  onChange: (patch: Partial<ProviderDraft>) => void;
  onSave: () => void;
  onCancel: () => void;
  onRemove?: () => void;
  onTest: () => void;
  onRefresh?: () => void;
}) {
  const draft = props.draft;
  const [step, setStep] = useState(draft.existingId || draft.imported ? -1 : draft.fromApiKeyName ? 2 : 0);
  const testModels = providerModelRows(providerModelSource(draft, props.catalog, props.test).models, draft.listed);
  const idProblem = draft.id && !isValidCodexModelProviderId(draft.id)
    ? RESERVED_CODEX_MODEL_PROVIDER_IDS.has(draft.id)
      ? `"${draft.id}" is reserved. Choose another id.`
      : "Lowercase letters, digits, - or _, starting with a letter."
    : undefined;
  const keyHelp = !props.editing?.hasApiKey && draft.imported?.needsApiKey
    ? `Codex ${draft.imported.apiKeyEnv ? `read it from $${draft.imported.apiKeyEnv}` : "sent a key"}. Keys are not copied from files, so choose or add one here.`
    : "From the vault. Change the base URL and the key is cleared, so it never goes to a new host.";
  const pickerSnapshot = props.snapshot ?? FALLBACK_KEY_SNAPSHOT;
  const runsOnCodex = resolveModelProviderHarnesses(draft).includes("codex");
  const portableDiscoveryActive = runsOnCodex && draft.toolDiscovery === "portable";
  const runsOnConflict = runsOnTestConflict(draft.harnesses, props.test?.result, draft.name.trim() || draft.id.trim() || undefined);
  const legacyCodexIds = pickerSnapshot.apiKeys?.legacySlots.codexModelProviderIds ?? [];
  const legacyConfigured = Boolean(
    props.editing
    && !draft.removeKey
    && (legacyCodexIds.includes(props.editing.id)
      || (props.editing.hasApiKey && !props.editing.apiKeyId)),
  );

  const key = pickerSnapshot.apiKeys?.keys.find((item) => item.id === draft.apiKeyId);
  const sharing = draft.sharing ?? readSharing(props.linked);
  const recommendation = props.test?.result && suggestedHarnessesFromTestVerdict(
    evaluateCodexModelProviderTestVerdict(props.test.result, draft.name),
  );
  const endpoint = (
    <>
      <p className="codex-provider-editor__group">Connection</p>
      <SettingsField
        layout="trailing"
        label="Name"
        sub="Shown in the Provider picker, on thread chips and in model pickers. OpenCode adds “OC ”."
        control={
          <input
            aria-label="Provider name"
            // The Edit button that opened the form is gone, so focus starts
            // here rather than falling to the page.
            autoFocus
            className="settings-input"
            disabled={props.disabled}
            maxLength={60}
            placeholder="Refuseless"
            value={draft.name}
            onChange={(event) => props.onChange({ name: event.currentTarget.value })}
          />
        }
      />
      <SettingsField
        layout="trailing"
        label="ID"
        sub={draft.existingId
          ? "Threads and usage refer to this id, so it cannot change. Remove the provider to use another."
          : "Prefixes this provider's model ids, as in @refuseless/glm-5.3."}
        error={idProblem}
        control={
          <input
            aria-label="Provider ID"
            className={`settings-input${idProblem ? " settings-input--invalid" : ""}`}
            disabled={props.disabled}
            maxLength={32}
            placeholder="refuseless"
            readOnly={Boolean(draft.existingId)}
            spellCheck={false}
            value={draft.id}
            onChange={(event) => props.onChange({ id: event.currentTarget.value.toLowerCase(), idEdited: true })}
          />
        }
      />
      <SettingsField
        layout="stacked"
        label="Base URL"
        sub="The endpoint’s OpenAI API root. Codex calls {base}/responses, OpenCode calls {base}/chat/completions, and models come from {base}/models."
        control={
          <input
            aria-label="Base URL"
            className="settings-input"
            disabled={props.disabled}
            placeholder="https://api.example.com/v1"
            spellCheck={false}
            value={draft.baseUrl}
            onChange={(event) => {
              const baseUrl = event.currentTarget.value;
              props.onChange(step >= 0 ? { baseUrl, local: isLoopbackCodexBaseUrl(baseUrl) } : { baseUrl });
            }}
          />
        }
      />
    </>
  );
  const credentials = (
    <>
      <SettingsField
        layout="stacked"
        label="API key"
        sub={keyHelp}
        control={
          <>
            <ApiKeyPicker
              inline
              deferBind
              label="API key"
              feature="codex_model_provider"
              snapshot={pickerSnapshot}
              desktopApi={props.desktopApi}
              selectedKeyId={draft.apiKeyId}
              targetId={draft.existingId ?? (draft.id.trim() || undefined)}
              targetLabel={draft.name.trim() || draft.id.trim() || "Codex provider"}
              endpointUrl={draft.baseUrl.trim() || undefined}
              preferredProvider={inferCodexProviderKeyKind(draft.baseUrl)}
              legacyConfigured={legacyConfigured}
              legacyLabel={`Legacy ${draft.name.trim() || draft.id.trim() || "provider"} key`}
              notice={draft.originUnboundNotice}
              disabled={props.disabled}
              onApplySnapshot={props.onApplySnapshot}
              onSelectKeyId={(apiKeyId) => {
                props.onChange({
                  apiKeyId,
                  originUnboundNotice: undefined,
                  removeKey: apiKeyId === undefined && legacyConfigured,
                });
              }}
            />
            {props.canTest && testModels.length ? (
              <Select
                aria-label="Model to test"
                className="settings-input"
                disabled={props.disabled || props.test?.running}
                value={draft.testModel ?? ""}
                onChange={(value) => props.onChange({ testModel: value || undefined })}
                options={[{ value: "", label: "First available model" }, ...testModels.map((model) => ({
                  value: model.id, label: model.label ?? model.id,
                }))]}
              />
            ) : null}
            {props.canTest ? (
              <div className="settings-inline-actions">
                <button
                  className="button button--secondary"
                  disabled={props.disabled || props.test?.running}
                  type="button"
                  onClick={props.onTest}
                >
                  {props.test?.running ? "Testing…" : "Test connection"}
                </button>
              </div>
            ) : null}
            {step === 1 && recommendation ? (
              <p className="settings-field__help">Suggested by test · {recommendation.map((id) => HARNESS_LABELS[id]).join(" + ")}</p>
            ) : null}
            {props.test && !props.test.running ? (
              <ProviderTestResult
                test={props.test}
                providerName={draft.name.trim() || draft.id.trim() || undefined}
              />
            ) : null}
            {props.canTest ? (
              <p className="settings-field__help">
                {runsOnCodex && (draft.toolDiscovery === "portable" || draft.compatibility !== "bonsai")
                  ? "The test reads /models and sends up to ten short /responses requests and one /chat/completions request, which the provider may bill."
                    + " It checks /responses and /chat/completions compatibility."
                    + (portableDiscoveryActive
                      ? " It also runs a read-only fixture through Codex to check portable discovery and execution."
                      : " When native tool discovery is unsupported, it also runs a read-only fixture through Codex to check portable discovery and execution.")
                  : "The test reads /models and sends up to five short requests, which the provider may bill."
                    + " It checks /responses and /chat/completions compatibility."}
                {" "}Save to apply the model metadata.
                {!portableDiscoveryActive ? " A passing check does not validate a full PwrAgent turn." : null}
              </p>
            ) : null}
          </>
        }
      />
    </>
  );
  const selection = (
    <>
      <SettingsField
        layout="trailing"
        label="Runs on"
        sub="Choose which model pickers list this provider."
        help={draft.fromApiKeyName || recommendation || runsOnConflict ? (
          <>
            {draft.fromApiKeyName ? <span>Runs here now · OpenCode</span> : null}
            {recommendation ? <span> Suggested by test · {recommendation.map((id) => HARNESS_LABELS[id]).join(" + ")}</span> : null}
            {runsOnConflict ? <span> {runsOnConflict}</span> : null}
          </>
        ) : undefined}
        searchKeywords={["harness", "harnesses", "codex only", "opencode only", "both"]}
        control={(
          <SegmentedControl
            label="Runs on"
            disabled={props.disabled}
            rovingFocus={draft.harnesses.length > 0}
            value={draft.harnesses.length ? harnessesToSegmentValue(draft.harnesses) : ""}
            options={[
              { value: "both", label: "Both" },
              { value: "codex", label: "Codex" },
              { value: "opencode", label: "OpenCode" },
            ]}
            onChange={(value) => props.onChange({
              harnesses: segmentValueToHarnesses(value as RunsOnSegmentValue),
            })}
          />
        )}
      />
    </>
  );
  const outposts = (
    <>
      {props.desktopApi?.readFederationHealth && props.snapshot?.federation?.memberRole?.value === "full" ? (
        <ProviderOutposts
          api={props.desktopApi}
          disabled={props.disabled}
          federationMode={props.snapshot?.federation?.mode?.value}
          proxy={props.linked}
          sharing={sharing}
          hasKey={Boolean(draft.apiKeyId)}
          sharingBlocked={Boolean(draft.apiKeyId && !key?.allowedFeatures.includes("outpost_model_proxy"))}
          onChange={(sharing) => props.onChange({ sharing })}
        />
      ) : step === 3 ? <p className="settings-field__help">Outpost sharing requires a full Federation member.</p> : null}
    </>
  );

  if (step >= 0) {
    const selectedPreset = endpointPresets.find(([, url]) => url === draft.baseUrl.trim())?.[1] ?? "";
    const values = [
      [draft.name, draft.baseUrl].join(" · "),
      key?.name ?? draft.apiKeyId ?? "No API key",
      draft.harnesses.map((id) => HARNESS_LABELS[id]).join(" + "),
      sharingLabel(sharing),
    ];
    const incomplete = step === 0 && (Boolean(idProblem) || !draft.id || !draft.name.trim() || !draft.baseUrl.trim())
      || step === 2 && !draft.harnesses.length
      || step === 3 && sharing.mode === "selected" && !sharing.ids.length;
    return (
      <GuidedSetupFrame
        title="Add provider"
        stableHeight
        crumb={draft.name ? `Add provider · ${draft.name}` : "Add provider"}
        steps={providerSteps}
        currentIndex={step}
        stepKey={String(step)}
        busy={props.disabled}
        onClose={props.onCancel}
        footer={(
          <>
            <button className="button button--ghost" type="button" disabled={props.disabled}
              onClick={() => step ? setStep(step - 1) : props.onCancel()}>
              {step ? "Back" : "Cancel"}
            </button>
            <span className="guided-setup__spacer" />
            <button type="button" className="button button--secondary" disabled={props.disabled} onClick={() => setStep(-1)}>
              Full editor
            </button>
            <button type="button" className="button button--primary" disabled={props.disabled || incomplete || props.test?.running}
              onClick={() => step === 4 ? props.onSave() : setStep(step + 1)}>
              {step === 4 ? "Add and reconnect" : "Next"}
            </button>
          </>
        )}
      >
        <div className="settings-fields" data-flow="model-provider">
          {step === 0 ? (
            <div className="settings-inline-actions">
              {endpointPresets.map(([label, baseUrl]) => (
                <button key={label} type="button"
                  aria-pressed={selectedPreset === baseUrl}
                  className={selectedPreset === baseUrl ? "button button--primary" : "button button--secondary"}
                  onClick={() => props.onChange({ name: baseUrl ? label : "", baseUrl, local: isLoopbackCodexBaseUrl(baseUrl) })}>
                  {label}
                </button>
              ))}
            </div>
          ) : null}
          {[endpoint, credentials, selection, outposts][step]}
          {step === 4 ? values.map((value, index) => (
            <div key={index} className="settings-field settings-field--trailing">
              <div className="settings-field__label">
                <span className="settings-field__title">{providerSteps[index].label}</span>
                <span className="settings-field__sub">{value}</span>
              </div>
              <button type="button" className="button button--secondary" disabled={props.disabled}
                aria-label={"Change " + providerSteps[index].label} onClick={() => setStep(index)}>Change</button>
            </div>
          )) : null}
          {props.error ? <p className="settings-error" role="alert">{props.error}</p> : null}
        </div>
      </GuidedSetupFrame>
    );
  }

  return (
    <div
      aria-label={draft.existingId ? `Edit ${props.editing?.name ?? draft.existingId}` : "Add model provider"}
      className="settings-fields codex-provider-editor"
      role="group"
    >
      {draft.imported ? (
        <p className="settings-field__help">
          {[
            `Imported from ${draft.imported.sources.map((source) => source.configPath).join(", ")}.`,
            ...draft.imported.notes,
          ].join(" ")}
        </p>
      ) : null}
      {endpoint}
      {credentials}
      <p className="codex-provider-editor__group">Where it runs</p>
      {selection}
      {outposts}
      <p className="codex-provider-editor__group">Models</p>
      <ProviderModels
        catalog={props.catalog}
        disabled={props.disabled}
        draft={draft}
        refresh={props.refresh}
        test={props.test}
        onChange={props.onChange}
        onRefresh={props.onRefresh}
      />
      <SettingsField
        layout="trailing"
        label="Runs locally"
        sub="Records this provider's usage at no cost, as for a server on this machine, and hides the rate columns."
        control={
          <SettingsSwitch
            checked={draft.local}
            disabled={props.disabled}
            label="Runs locally"
            onChange={(local) => props.onChange({ local })}
          />
        }
      />
      <SettingsField
        layout="trailing"
        label="Context cap (tokens)"
        sub="Optional budget for this provider. Local servers default to 65,536 tokens; remote models use their advertised limits (272,000 if unknown). A cap never increases a discovered limit. Automatic compaction starts at 75% of this provider's smallest model budget."
        control={
          <input
            aria-label="Context cap (tokens)"
            className="settings-input"
            disabled={props.disabled}
            inputMode="numeric"
            placeholder="Automatic"
            value={draft.contextWindowCap}
            onChange={(event) => props.onChange({ contextWindowCap: event.currentTarget.value })}
          />
        }
      />
      <details>
        <summary className="codex-provider-editor__group">Advanced</summary>
        {runsOnCodex ? <SettingsField
          layout="trailing"
          label="Tool discovery"
          sub="Portable loads tool definitions as needed through ordinary function calls. Test each model before using it. Start a new thread when changing discovery mode."
          control={<Select
            aria-label="Tool discovery"
            className="settings-input"
            disabled={props.disabled || props.test?.running}
            value={draft.toolDiscovery ?? "default"}
            options={[{ value: "default", label: "Provider default" }, { value: "portable", label: "Portable" }]}
            onChange={(value) => props.onChange({ toolDiscovery: value === "portable" ? "portable" : undefined })}
          />}
        /> : null}
        <p className="codex-provider-editor__group">Gateway</p>
        <ProviderGatewayFields
          baseUrl={draft.baseUrl}
          disabled={props.disabled}
          headers={draft.headers}
          queryParams={draft.queryParams}
          snapshot={pickerSnapshot}
          onChange={props.onChange}
        />
      </details>
      {/* Sticky to the pane's bottom edge while the card is on screen, so
          Save and Cancel stay in reach from the top of a long form. */}
      <div className="codex-provider-editor__footer">
        {props.error ? (
          <p className="settings-error" role="alert">{props.error}</p>
        ) : null}
        <div className="settings-inline-actions">
          <button
            className="button button--primary"
            disabled={props.disabled || Boolean(idProblem) || !draft.harnesses.length}
            type="button"
            onClick={props.onSave}
          >
            {draft.existingId ? "Save and reconnect" : "Add and reconnect"}
          </button>
          <button
            className="button button--secondary"
            disabled={props.disabled}
            type="button"
            onClick={props.onCancel}
          >
            Cancel
          </button>
          {props.onRemove ? (
            <button
              className="button button--ghost"
              disabled={props.disabled}
              type="button"
              onClick={props.onRemove}
            >
              Remove provider
            </button>
          ) : null}
        </div>
      </div>
      <p className="settings-field__help">
        Codex reconnects when no turn is running, and new OpenCode sessions use the change. Threads already on this provider keep it.
      </p>
    </div>
  );
}

/** Rows the model table shows at once; the filter narrows a longer list. */
export const PROVIDER_MODEL_TABLE_ROWS = 50;
/** The filter appears past this many rows, as the composer's Model menu would scroll. */
export const PROVIDER_MODEL_FILTER_MIN_ROWS = 10;

/**
 * Every model the provider offers: the ones its `GET /models` listed, with
 * the effort levels it named, and the ones added here. Each takes a rate.
 */
function ProviderModels(props: {
  draft: ProviderDraft;
  catalog?: ProviderCatalog;
  test?: ProviderTest;
  refresh?: { running: boolean; error?: string };
  disabled: boolean;
  onChange: (patch: Partial<ProviderDraft>) => void;
  onRefresh?: () => void;
}) {
  const draft = props.draft;
  const [query, setQuery] = useState("");
  const [newModel, setNewModel] = useState("");
  const source = useMemo(
    () => providerModelSource(draft, props.catalog, props.test),
    [draft, props.catalog, props.test],
  );
  const rows = useMemo(() => providerModelRows(source.models, draft.listed), [source.models, draft.listed]);
  // The query applies only while its field is shown, so a list that shrinks
  // below the field's threshold never stays filtered by a hidden query.
  const filtering = rows.length > PROVIDER_MODEL_FILTER_MIN_ROWS;
  const visible = useMemo(
    () => filtering ? filterProviderModelRows(rows, query) : rows,
    [filtering, query, rows],
  );
  const shown = visible.slice(0, PROVIDER_MODEL_TABLE_ROWS);
  // The runtime routes the whole provider through portable discovery unless
  // every known model has verified native tool_search, so the row label
  // follows that provider-wide decision rather than each row's own flag. It
  // reads only what saving writes: the added models and the model metadata,
  // never models the endpoint lists without saved metadata.
  const portableDiscovery = useMemo(() => usesPortableCodexToolDiscovery({
    toolDiscovery: draft.toolDiscovery,
    compatibility: draft.compatibility,
    models: draft.listed.map((model) => model.trim()).filter(Boolean),
    modelMetadata: draft.modelMetadata,
  }), [draft.toolDiscovery, draft.compatibility, draft.listed, draft.modelMetadata]);
  const addModel = (): void => {
    const model = newModel.trim();
    if (!model || draft.listed.includes(model)) {
      setNewModel("");
      return;
    }
    props.onChange({ listed: [...draft.listed, model] });
    setNewModel("");
  };

  return (
    <div className="codex-provider-models">
      <div className="codex-provider-catalog-head">
        <span role="status">{source.line}</span>
        <span className="codex-provider-catalog-head__spacer" />
        <SettingsSwitch
          checked={draft.discoverModels}
          disabled={props.disabled}
          label="List the endpoint's models"
          onChange={(discoverModels) => props.onChange({ discoverModels })}
        />
        {source.refreshable && props.onRefresh ? (
          <button
            className="button button--secondary"
            disabled={props.disabled || props.refresh?.running}
            type="button"
            onClick={props.onRefresh}
          >
            {props.refresh?.running ? "Refreshing…" : "Refresh"}
          </button>
        ) : null}
      </div>
      {props.refresh?.error ? <p className="settings-error" role="alert">{props.refresh.error}</p> : null}
      {filtering ? (
        <input
          aria-label="Find a model"
          className="settings-input"
          placeholder="Find a model"
          spellCheck={false}
          type="text"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      ) : null}
      {shown.length ? (
        <div className="codex-provider-models__scroll">
          <table aria-label="Provider models" className="codex-provider-rates codex-provider-models__table">
            <thead>
              <tr>
                <th scope="col">Model</th>
                <th scope="col">Effort</th>
                {draft.local ? null : (
                  <>
                    <th scope="col">Input</th>
                    <th scope="col">Output</th>
                    <th scope="col">Cached input</th>
                  </>
                )}
                <th aria-label="Remove" scope="col" />
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => {
                const rate = draft.rates[row.id] ?? EMPTY_RATE;
                const savedMetadata = draft.modelMetadata?.find((model) => model.id === row.id);
                const metadata = { ...savedMetadata, ...row };
                const setRate = (patch: Partial<RateDraft>) =>
                  props.onChange({ rates: { ...draft.rates, [row.id]: { ...rate, ...patch } } });
                return (
                  <tr key={row.id}>
                    <th scope="row" title={row.id}>
                      <span className="codex-provider-models__name">
                        <span>
                          {row.label ?? row.id}
                          {row.added ? <span className="codex-provider-models__tag">Added</span> : null}
                        </span>
                        {row.label ? <code>{row.id}</code> : null}
                        <span className="codex-provider-models__muted">
                          {metadata.contextWindow ? `${metadata.contextWindow.toLocaleString("en-US")} tokens advertised` : "Context unknown"}
                          {draft.harnesses.includes("codex") ? (
                            <>
                              {" · "}
                              {providerModelDiscoveryLabel(draft, portableDiscovery, metadata.supportsPortableDiscovery)}
                            </>
                          ) : null}
                        </span>
                      </span>
                    </th>
                    <td>
                      {row.reasoningEfforts?.length ? (
                        <span className="codex-provider-levels" aria-label={`Effort levels: ${row.reasoningEfforts.join(", ")}${
                          row.defaultReasoningEffort ? `; default ${row.defaultReasoningEffort}` : ""
                        }`}>
                          {row.reasoningEfforts.map((effort) => (
                            <span
                              aria-hidden="true"
                              className={`codex-provider-level${effort === row.defaultReasoningEffort ? " codex-provider-level--default" : ""}`}
                              key={effort}
                            >
                              {effort}
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span className="codex-provider-models__muted">{row.discovered ? "None listed" : "Unknown"}</span>
                      )}
                    </td>
                    {draft.local ? null : (
                      <>
                        <td>
                          <RateInput
                            label={`${row.id} input rate`}
                            disabled={props.disabled}
                            value={rate.input}
                            onChange={(input) => setRate({ input })}
                          />
                        </td>
                        <td>
                          <RateInput
                            label={`${row.id} output rate`}
                            disabled={props.disabled}
                            value={rate.output}
                            onChange={(output) => setRate({ output })}
                          />
                        </td>
                        <td>
                          <RateInput
                            label={`${row.id} cached input rate`}
                            disabled={props.disabled}
                            placeholder={rate.input || undefined}
                            value={rate.cached}
                            onChange={(cached) => setRate({ cached })}
                          />
                        </td>
                      </>
                    )}
                    <td>
                      {row.added ? (
                        <button
                          aria-label={`Remove ${row.id}`}
                          className="button button--ghost"
                          disabled={props.disabled}
                          type="button"
                          onClick={() => {
                            // A model the endpoint does not list leaves the table, so
                            // its rate goes with it rather than staying out of sight.
                            const { [row.id]: _removed, ...rates } = draft.rates;
                            props.onChange({
                              listed: draft.listed.filter((model) => model !== row.id),
                              ...(row.discovered ? {} : { rates }),
                            });
                          }}
                        >
                          Remove
                        </button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : rows.length ? (
        <p className="settings-empty">No models match “{query.trim()}”.</p>
      ) : null}
      <p className="settings-field__help">
        {visible.length > shown.length
          ? `Showing ${shown.length.toLocaleString("en-US")} of ${visible.length.toLocaleString("en-US")}. Type to narrow the list. `
          : ""}
        {draft.local
          ? "This provider is recorded at no cost."
          : "Rates are USD per 1M tokens, from the provider's price list. A model without one is recorded as unpriced."}
      </p>
      <div className="settings-inline-actions">
        <input
          aria-label="Model id to add"
          className="settings-input codex-provider-models__add"
          disabled={props.disabled}
          placeholder="A model id the list leaves out"
          spellCheck={false}
          value={newModel}
          onChange={(event) => setNewModel(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              addModel();
            }
          }}
        />
        <button
          className="button button--secondary"
          disabled={props.disabled || !newModel.trim()}
          type="button"
          onClick={addModel}
        >
          Add model
        </button>
      </div>
    </div>
  );
}

function RateInput(props: {
  label: string;
  disabled: boolean;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <input
      aria-label={props.label}
      className="settings-input settings-input--inline"
      disabled={props.disabled}
      inputMode="decimal"
      placeholder={props.placeholder ?? "—"}
      value={props.value}
      onChange={(event) => props.onChange(event.currentTarget.value)}
    />
  );
}

function ProviderTestResult(props: {
  test: { result?: CodexModelProviderTestResult; error?: string };
  providerName?: string;
}) {
  if (props.test.error) {
    return <p className="settings-error" role="status">{props.test.error}</p>;
  }
  const result = props.test.result;
  if (!result) return null;
  const responses = result.responses;
  const chat = result.chatCompletions;
  const verdict = evaluateCodexModelProviderTestVerdict(result, props.providerName);
  // One live region for the lines and the verdict. A `status` role on the
  // `<ul>` itself replaced its list role and orphaned every `<li>` (axe).
  return (
    <div role="status">
      <ul className="codex-provider-test">
        <li className={result.models.ok ? "is-ok" : "is-err"}>
          <strong>/models</strong>{" "}
          {result.models.ok
            ? `${result.models.count.toLocaleString("en-US")} model${result.models.count === 1 ? "" : "s"}${
              result.models.pages ? ` over ${result.models.pages} pages` : ""
            }${result.models.truncated ? " (more not loaded)" : ""}${
              result.latencyMs !== undefined ? ` · ${result.latencyMs} ms` : ""
            }`
            : result.models.error ?? "Failed"}
        </li>
        {result.discovery ? (
          <li className={result.discovery.ok ? "is-ok" : "is-err"}>
            <strong>Provider discovery</strong>{" "}
            {result.discovery.ok ? `Verified for ${result.discovery.model}` : result.discovery.error ?? "Not verified"}
          </li>
        ) : null}
        {result.portableDiscovery ? (
          <li className={result.portableDiscovery.ok ? "is-ok" : "is-err"}>
            <strong>Portable discovery</strong>{" "}
            {result.portableDiscovery.ok ? `Verified through Codex for ${result.portableDiscovery.model}` : result.portableDiscovery.error ?? "Not verified"}
            {result.portableDiscovery.ok ? ` · ${result.portableDiscovery.requests} requests` : null}
            {result.portableDiscovery.initialToolBytes === undefined ? null : ` · ${(result.portableDiscovery.initialToolBytes / 1024).toFixed(1)} KiB initial tool definitions`}
            {result.portableDiscovery.initialRequestBytes === undefined ? null : ` · ${(result.portableDiscovery.initialRequestBytes / 1024).toFixed(1)} KiB initial request`}
          </li>
        ) : null}
        <li className={responses.ok ? "is-ok" : responses.skipped ? "is-skip" : "is-err"}>
          <strong>/responses</strong>{" "}
          {responses.ok
            ? `Answered with ${responses.model}`
            : responses.error ?? "Failed"}
          {!responses.ok && !responses.skipped
            ? " Codex needs Responses API compatibility for instructions and namespaced function tools."
            : null}
        </li>
        {chat ? (
          <li className={chat.ok ? "is-ok" : chat.skipped ? "is-skip" : "is-err"}>
            <strong>/chat/completions</strong>{" "}
            {chat.ok
              ? `Answered with ${chat.model}${chat.latencyMs !== undefined ? ` · ${chat.latencyMs} ms` : ""}${chat.reasoningContent ? " · reasoning_content streamed" : ""}`
              : chat.error ?? "Failed"}
          </li>
        ) : null}
      </ul>
      <p className="codex-provider-test-verdict">
        <span className={`status-dot status-dot--${verdict.tone}`} aria-hidden="true" />
        <span>{verdict.text}</span>
      </p>
    </div>
  );
}

function codexCatalogState(
  backends: readonly BackendSummary[] | undefined,
  providerId: string,
): CodexModelProviderCatalogState | undefined {
  return backends
    ?.find((backend) => backend.kind === "codex")
    ?.codexModelProviders
    ?.find((state) => state.id === providerId);
}

function openCodeCatalogState(
  backends: readonly BackendSummary[] | undefined,
  providerId: string,
): OpenCodeModelProviderCatalogState | undefined {
  return backends
    ?.find((backend) => backend.kind === "acp:opencode")
    ?.openCodeModelProviders
    ?.find((state) => state.id === providerId);
}

function providerChips(
  provider: DesktopCodexModelProvider,
  catalog: CodexModelProviderCatalogState | undefined,
  harness: ModelProvidersHarness,
  verdict?: { support: "both" | "codex-only" | "opencode-only"; note?: string },
): SettingsPathRowChip[] {
  const modelCount = provider.models?.length ?? 0;
  const chips: SettingsPathRowChip[] = [
    {
      key: "key",
      label: provider.hasApiKey ? "key" : "no key",
      tone: provider.hasApiKey || provider.local ? "muted" : "warn",
    },
  ];
  if (provider.compatibility) chips.push({ key: "runtime", label: "isolated runtime", tone: "muted" });
  const offline = codexModelProviderOffline(catalog);
  const keyRejected = catalog?.status === "unavailable"
    && catalog.error !== undefined
    && /^HTTP (401|403)\b/u.test(catalog.error);
  // What the owner's last read found, when the endpoint's list is on.
  if (provider.discoverModels !== false && offline) {
    chips.push({
      key: "models",
      label: "offline",
      tone: "warn",
      title: `${catalog?.error ?? "Endpoint did not answer"}. Its listed models are still offered.`,
    });
  } else if (provider.discoverModels !== false && keyRejected) {
    chips.push({
      key: "models",
      label: "key rejected",
      tone: "warn",
      title: catalog?.error,
    });
  } else if (provider.discoverModels !== false && catalog?.status === "ready") {
    const count = catalog.discoveredCount ?? 0;
    chips.push({
      key: "models",
      label: `${count.toLocaleString("en-US")}${catalog.truncated ? "+" : ""} model${count === 1 ? "" : "s"}`,
      tone: "muted",
      title: "Models the endpoint's GET /models listed in its last read",
    });
  } else if (provider.discoverModels !== false && catalog?.status === "unavailable") {
    chips.push({
      key: "models",
      label: "list unavailable",
      tone: "warn",
      title: catalog.error ?? "The last read of the endpoint's model list failed",
    });
  } else if (modelCount > 0 || provider.discoverModels !== false) {
    chips.push({
      key: "models",
      label: provider.discoverModels === false
        ? `${modelCount} model${modelCount === 1 ? "" : "s"}`
        : modelCount ? `${modelCount} + listed` : "listed",
      tone: "muted",
      title: provider.discoverModels === false
        ? undefined
        : "Also lists the models the endpoint reports",
    });
  }
  const runsOnCodex = providerRunsOnHarness(provider, "codex");
  const runsOnOpenCode = providerRunsOnHarness(provider, "opencode");
  if (runsOnOpenCode && !runsOnCodex) {
    // Pinned to OpenCode, but the last test found only Codex could use it.
    chips.push(verdict?.support === "codex-only"
      ? { key: "harness", label: "OpenCode only", tone: "warn", title: verdict.note ?? "Runs on OpenCode only, but /chat/completions failed at the last test" }
      : harness === "opencode"
        ? { key: "harness", label: "OpenCode only", tone: "muted", title: verdict?.note }
        : { key: "harness", label: "OpenCode only", tone: "muted", title: "Runs on OpenCode only. Edit to enable on Codex." });
  } else if (runsOnCodex && !runsOnOpenCode) {
    chips.push(verdict?.support === "opencode-only"
      ? { key: "harness", label: "Codex only", tone: "warn", title: verdict.note ?? "Runs on Codex only, but /responses failed at the last test" }
      : harness === "codex"
        ? { key: "harness", label: "Codex only", tone: "muted", title: verdict?.note }
        : { key: "harness", label: "Codex only", tone: "muted", title: "Runs on Codex only. Edit to enable on OpenCode." });
  } else {
    const support = verdict?.support ?? "both";
    if (harness === "opencode") {
      chips.push(
        support === "opencode-only"
          ? { key: "harness", label: "OpenCode only", tone: "muted", title: verdict?.note }
          : support === "codex-only"
            ? { key: "harness", label: "Codex only", tone: "warn", title: verdict?.note ?? "/chat/completions failed at the last test" }
            : { key: "harness", label: "also on Codex", tone: "muted" },
      );
    } else {
      chips.push(
        support === "opencode-only"
          ? { key: "harness", label: "OpenCode only", tone: "warn", title: verdict?.note ?? "/responses failed at the last test" }
          : support === "codex-only"
            ? { key: "harness", label: "Codex only", tone: "muted", title: verdict?.note }
            : { key: "harness", label: "Codex + OpenCode", tone: "muted" },
      );
    }
  }
  chips.push(provider.local
    ? { key: "price", label: "local · free", tone: "muted" }
    : provider.rates?.length
      ? { key: "price", label: `${provider.rates.length} rate${provider.rates.length === 1 ? "" : "s"}`, tone: "muted" }
      : { key: "price", label: "unpriced", tone: "warn", title: "Usage is recorded without a cost until rates are entered" });
  return chips;
}

function vaultOpenCodeChips(entry: OpenCodeModelProviderCatalogState): SettingsPathRowChip[] {
  const chips: SettingsPathRowChip[] = [
    {
      key: "vault",
      label: "vault key",
      tone: "muted",
      title: entry.apiKeyName ? `API key “${entry.apiKeyName}”` : "API key from vault",
    },
  ];
  const offline = codexModelProviderOffline(entry);
  const keyRejected = entry.status === "unavailable"
    && entry.error !== undefined
    && /^HTTP (401|403)\b/u.test(entry.error);
  if (keyRejected) {
    chips.push({
      key: "models",
      label: "key rejected",
      tone: "warn",
      title: entry.error,
    });
  } else if (offline) {
    chips.push({
      key: "models",
      label: "offline",
      tone: "warn",
      title: entry.error,
    });
  } else if (entry.status === "ready") {
    const count = entry.discoveredCount ?? 0;
    chips.push({
      key: "models",
      label: `${count.toLocaleString("en-US")}${entry.truncated ? "+" : ""} model${count === 1 ? "" : "s"}`,
      tone: "muted",
      title: "Models the endpoint's GET /models listed in its last read",
    });
  } else if (entry.status === "unavailable") {
    chips.push({
      key: "models",
      label: "list unavailable",
      tone: "warn",
      title: entry.error,
    });
  } else {
    chips.push({
      key: "models",
      label: "not checked",
      tone: "muted",
    });
  }
  chips.push({ key: "harness", label: "OpenCode only", tone: "muted" });
  chips.push({
    key: "price",
    label: "unpriced",
    tone: "warn",
    title: "Usage is recorded without a cost until rates are entered",
  });
  return chips;
}

function draftFromVaultKey(
  entry: OpenCodeModelProviderCatalogState,
  record: DesktopApiKeySnapshotEntry | undefined,
  takenIds: ReadonlySet<string>,
): ProviderDraft {
  const name = entry.name || record?.name || entry.id;
  return {
    ...emptyDraft(),
    name,
    harnesses: ["opencode"],
    id: suggestCodexModelProviderId(entry.id || name, takenIds),
    idEdited: true,
    baseUrl: entry.baseUrl ?? record?.baseUrl ?? "",
    apiKeyId: entry.apiKeyId ?? record?.id,
    discoverModels: true,
    toolDiscovery: undefined,
    ...(entry.apiKeyName ?? record?.name ? { fromApiKeyName: entry.apiKeyName ?? record?.name } : {}),
  };
}

function importChips(candidate: CodexModelProviderImportCandidate): SettingsPathRowChip[] {
  const chips: SettingsPathRowChip[] = [];
  if (candidate.models.length) {
    chips.push({
      key: "models",
      label: candidate.models.length === 1 ? "1 model" : `${candidate.models.length} models`,
      tone: "muted",
      title: candidate.models.join("\n"),
    });
  }
  if (candidate.local) chips.push({ key: "local", label: "local", tone: "muted" });
  if (candidate.headers?.length) {
    chips.push({
      key: "headers",
      label: candidate.headers.length === 1 ? "1 header" : `${candidate.headers.length} headers`,
      tone: "muted",
      title: candidate.headers.map((header) => header.name).join("\n"),
    });
  }
  if (candidate.queryParams?.length) {
    chips.push({
      key: "query",
      label: candidate.queryParams.length === 1 ? "1 query parameter" : `${candidate.queryParams.length} query parameters`,
      tone: "muted",
      title: candidate.queryParams.map((param) => param.name).join("\n"),
    });
  }
  const keyedHeaders = candidate.headers?.filter((header) => header.source === "apiKey") ?? [];
  if (candidate.needsApiKey || keyedHeaders.length) {
    chips.push({
      key: "key",
      label: "needs key",
      tone: "warn",
      title: keyedHeaders.length
        ? `Keys are not copied from files. Choose one for: ${keyedHeaders.map((header) => header.name).join(", ")}.`
        : "Keys are not copied from files. Paste it in the form.",
    });
  }
  return chips;
}

function draftFromImport(
  candidate: CodexModelProviderImportCandidate,
  takenIds: ReadonlySet<string>,
): ProviderDraft {
  return {
    ...emptyDraft(),
    name: candidate.name,
    // The Codex key, such as `bonsai`, reads better than a slug of the name.
    id: suggestCodexModelProviderId(candidate.sourceId, takenIds),
    idEdited: true,
    baseUrl: candidate.baseUrl,
    listed: [...candidate.models],
    local: candidate.local,
    imported: candidate,
    compatibility: candidate.compatibility,
    catalogPath: candidate.catalogPath,
    headers: headerDraftsFromSettings(candidate.headers),
    queryParams: queryParamDraftsFromSettings(candidate.queryParams),
  };
}

type RunsOnSegmentValue = "both" | "codex" | "opencode";

const HARNESS_LABELS: Record<ModelProviderHarness, string> = { codex: "Codex", opencode: "OpenCode" };

/**
 * A warning when the operator's Runs on choice includes a harness the last
 * connection test found cannot use the endpoint.
 */
function runsOnTestConflict(
  harnesses: readonly ModelProviderHarness[],
  result: CodexModelProviderTestResult | undefined,
  providerName: string | undefined,
): string | undefined {
  if (!result) return undefined;
  const suggested = suggestedHarnessesFromTestVerdict(evaluateCodexModelProviderTestVerdict(result, providerName));
  if (!suggested) return undefined;
  const failing = harnesses.filter((harness) => !suggested.includes(harness));
  if (!failing.length) return undefined;
  return `The last test found ${failing.map((harness) => HARNESS_LABELS[harness]).join(" and ")} can't use this endpoint. Its models may fail there.`;
}

function harnessesToSegmentValue(harnesses: readonly ModelProviderHarness[]): RunsOnSegmentValue {
  const hasCodex = harnesses.includes("codex");
  const hasOpenCode = harnesses.includes("opencode");
  if (hasCodex && !hasOpenCode) return "codex";
  if (!hasCodex && hasOpenCode) return "opencode";
  return "both";
}

function segmentValueToHarnesses(value: RunsOnSegmentValue): ModelProviderHarness[] {
  if (value === "codex") return ["codex"];
  if (value === "opencode") return ["opencode"];
  return ["codex", "opencode"];
}

function newProvider(harness: ModelProvidersHarness): ProviderDraft {
  return { ...emptyDraft(), harnesses: harness === "all" ? [] : [harness] };
}

function emptyDraft(): ProviderDraft {
  return {
    name: "",
    id: "",
    idEdited: false,
    baseUrl: "",
    apiKeyId: undefined,
    removeKey: false,
    listed: [],
    discoverModels: true,
    local: false,
    contextWindowCap: "",
    rates: {},
    harnesses: ["codex", "opencode"],
    headers: [],
    queryParams: [],
  };
}

function draftFromProvider(provider: DesktopCodexModelProvider): ProviderDraft {
  const rates: Record<string, RateDraft> = {};
  for (const rate of provider.rates ?? []) {
    rates[rate.model] = {
      input: formatRate(rate.inputPerMillion),
      output: formatRate(rate.outputPerMillion),
      cached: formatRate(rate.cachedInputPerMillion),
    };
  }
  return {
    existingId: provider.id,
    name: provider.name,
    id: provider.id,
    idEdited: true,
    baseUrl: provider.baseUrl,
    apiKeyId: provider.apiKeyId,
    removeKey: false,
    listed: [...(provider.models ?? [])],
    discoverModels: provider.discoverModels !== false,
    local: provider.local === true,
    contextWindowCap: provider.contextWindowCap?.toString() ?? "",
    rates,
    compatibility: provider.compatibility,
    toolDiscovery: provider.toolDiscovery,
    catalogPath: provider.catalogPath,
    modelMetadata: provider.modelMetadata,
    harnesses: resolveModelProviderHarnesses(provider),
    headers: headerDraftsFromSettings(provider.headers),
    queryParams: queryParamDraftsFromSettings(provider.queryParams),
  };
}

function applyPatch(
  draft: ProviderDraft,
  patch: Partial<ProviderDraft>,
  takenIds: ReadonlySet<string>,
): ProviderDraft {
  const next = { ...draft, ...patch };
  if (
    patch.baseUrl !== undefined
    && patch.baseUrl !== draft.baseUrl
    && next.apiKeyId
    && didEndpointOriginChange(draft.baseUrl, patch.baseUrl)
  ) {
    next.apiKeyId = undefined;
    next.originUnboundNotice =
      "Endpoint origin changed — the previous API key was unbound so it is never sent to a different host.";
  }
  if (
    patch.baseUrl !== undefined
    && patch.baseUrl !== draft.baseUrl
    && next.headers.some((header) => header.source === "apiKey" && header.apiKeyId)
    && didEndpointOriginChange(draft.baseUrl, patch.baseUrl)
  ) {
    // Gateway header keys follow the same rule as the provider's own key.
    next.headers = next.headers.map((header) =>
      header.source === "apiKey" ? { ...header, apiKeyId: undefined } : header);
    next.originUnboundNotice =
      "Endpoint origin changed — API keys were unbound so they are never sent to a different host.";
  }
  if ((patch.baseUrl !== undefined && patch.baseUrl !== draft.baseUrl)
    || ("apiKeyId" in patch && patch.apiKeyId !== draft.apiKeyId)
    || (patch.removeKey !== undefined && patch.removeKey !== draft.removeKey)) {
    next.modelMetadata = undefined;
  }
  if (patch.baseUrl !== undefined && patch.baseUrl !== draft.baseUrl) {
    next.testModel = undefined;
  }
  if (patch.name !== undefined && !next.idEdited && !next.existingId) {
    const slug = slugifyProviderId(patch.name);
    next.id = slug ? suggestCodexModelProviderId(slug, takenIds) : "";
  }
  return next;
}

function providerFromDraft(draft: ProviderDraft, discovered: readonly CodexProviderCatalogModel[] = []): CodexModelProviderSettings {
  const models = [...new Set(draft.listed.map((model) => model.trim()).filter(Boolean))];
  // An existing Bonsai runtime needs one explicit model even when its choice
  // came from discovery. A generic endpoint advertising the alias does not
  // establish Bonsai compatibility or opt the provider into its bridge.
  if (!models.length && draft.compatibility === "bonsai") {
    const alias = discovered.find((model) => model.id === BONSAI_2_27B_MODEL_ID);
    if (alias) models.push(alias.id);
    else if (discovered.length === 1) models.push(discovered[0].id);
  }
  const rates: CodexModelProviderRate[] = [];
  const contextWindowCap = draft.contextWindowCap.trim() ? Number(draft.contextWindowCap) : undefined;
  if (contextWindowCap !== undefined && (!/^\d+$/u.test(draft.contextWindowCap.trim())
    || !Number.isInteger(contextWindowCap) || contextWindowCap < 1024 || contextWindowCap > 2_000_000)) {
    throw new Error("Context cap must be a whole number from 1,024 to 2,000,000 tokens.");
  }
  if (!draft.local) {
    // A rate is kept for any model, listed by the endpoint or added here.
    for (const [model, rate] of Object.entries(draft.rates)) {
      const inputPerMillion = parseRate(rate.input, `${model} input`);
      const outputPerMillion = parseRate(rate.output, `${model} output`);
      const cachedInputPerMillion = parseRate(rate.cached, `${model} cached input`);
      if (inputPerMillion === undefined && outputPerMillion === undefined && cachedInputPerMillion === undefined) continue;
      rates.push({
        model,
        ...(inputPerMillion === undefined ? {} : { inputPerMillion }),
        ...(outputPerMillion === undefined ? {} : { outputPerMillion }),
        ...(cachedInputPerMillion === undefined ? {} : { cachedInputPerMillion }),
      });
    }
  }
  const resolvedHarnesses = resolveModelProviderHarnesses({ harnesses: draft.harnesses });
  const harnesses = resolvedHarnesses.length < 2 ? resolvedHarnesses : undefined;
  const headers = headersFromDrafts(draft.headers);
  const queryParams = queryParamsFromDrafts(draft.queryParams);
  return {
    id: draft.id.trim(),
    name: draft.name.trim() || draft.id.trim(),
    baseUrl: draft.baseUrl.trim(),
    ...(models.length ? { models } : {}),
    ...(draft.discoverModels ? {} : { discoverModels: false }),
    ...(draft.local ? { local: true } : {}),
    ...(rates.length ? { rates } : {}),
    ...(draft.compatibility ? { compatibility: draft.compatibility } : {}),
    ...(draft.toolDiscovery ? { toolDiscovery: draft.toolDiscovery } : {}),
    ...(draft.catalogPath ? { catalogPath: draft.catalogPath } : {}),
    ...(draft.modelMetadata?.length ? { modelMetadata: draft.modelMetadata } : {}),
    ...(contextWindowCap === undefined ? {} : { contextWindowCap }),
    ...(draft.apiKeyId ? { apiKeyId: draft.apiKeyId } : {}),
    ...(harnesses ? { harnesses } : {}),
    ...(headers.length ? { headers } : {}),
    ...(queryParams.length ? { queryParams } : {}),
  };
}

function normalizeProviderForDirtyCheck(provider: CodexModelProviderSettings): CodexModelProviderSettings {
  const resolved = resolveModelProviderHarnesses(provider);
  const { harnesses: _harnesses, ...rest } = provider;
  return resolved.length < 2 ? { ...rest, harnesses: resolved } : rest;
}

function isDraftDirty(draft: ProviderDraft, saved: DesktopCodexModelProvider | undefined): boolean {
  if (draft.removeKey) return true;
  if (!saved) {
    return Boolean(
      draft.name.trim()
      || draft.id.trim()
      || draft.baseUrl.trim()
      || draft.listed.length
      || draft.apiKeyId
      || draft.headers.length
      || draft.queryParams.length
      || resolveModelProviderHarnesses({ harnesses: draft.harnesses }).length < 2,
    );
  }
  try {
    return JSON.stringify(normalizeProviderForDirtyCheck(providerFromDraft(draft)))
      !== JSON.stringify(normalizeProviderForDirtyCheck(stripKeyState(saved)));
  } catch {
    // A rate that does not parse is an edit.
    return true;
  }
}

function stripKeyState(provider: DesktopCodexModelProvider): CodexModelProviderSettings {
  const { hasApiKey: _hasApiKey, ...settings } = provider;
  return settings;
}

/** A saved provider's models from the owner's Codex or OpenCode summary. */
function savedProviderCatalog(
  backends: readonly BackendSummary[] | undefined,
  provider: Pick<DesktopCodexModelProvider, "id" | "baseUrl">,
): ProviderCatalog {
  const providerId = provider.id;
  const codex = backends?.find((backend) => backend.kind === "codex");
  const opencode = backends?.find((backend) => backend.kind === "acp:opencode");
  const codexState = codex?.codexModelProviders?.find((state) => state.id === providerId);
  const openCodeState = opencode?.openCodeModelProviders?.find(
    (state) => state.source === "provider" && state.id === providerId,
  );
  const codexModels = (codex?.launchpadOptions?.models ?? []).flatMap((model): CodexProviderCatalogModel[] => {
    const parsed = parseCodexProviderModelId(model.id);
    if (parsed.providerId !== providerId) return [];
    return [{
      id: parsed.model,
      ...(model.label && model.label !== parsed.model ? { label: model.label } : {}),
      ...(model.reasoningEfforts?.length ? { reasoningEfforts: [...model.reasoningEfforts] } : {}),
      ...(model.defaultReasoningEffort ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}),
      ...(model.supportsImage === undefined ? {} : { supportsImage: model.supportsImage }),
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    }];
  });
  const openCodeModels = codexModels.length > 0
    ? []
    : (opencode?.launchpadOptions?.models ?? []).flatMap((model): CodexProviderCatalogModel[] => {
        if ((model.providerId ?? openCodeProviderIdOfModel(model.id)) !== providerId) return [];
        const slash = model.id.indexOf("/");
        const upstreamId = slash > 0 ? model.id.slice(slash + 1) : model.id;
        return [{
          id: upstreamId,
          ...(model.label && model.label !== upstreamId ? { label: model.label } : {}),
          ...(model.reasoningEfforts?.length ? { reasoningEfforts: [...model.reasoningEfforts] } : {}),
          ...(model.defaultReasoningEffort ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}),
          ...(model.supportsImage === undefined ? {} : { supportsImage: model.supportsImage }),
          ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        }];
      });
  return {
    baseUrl: provider.baseUrl,
    state: codexState ?? openCodeState,
    models: codexModels.length > 0 ? codexModels : openCodeModels,
  };
}

/**
 * Where the model table's models come from, and the line above it. A test
 * of the URL in the form is the newest read; otherwise a saved provider
 * shows the owner's last read of its saved URL.
 */
export function providerModelSource(
  draft: Pick<ProviderDraft, "existingId" | "baseUrl" | "discoverModels">,
  catalog: ProviderCatalog | undefined,
  test: ProviderTest | undefined,
): { models: CodexProviderCatalogModel[]; line: string; refreshable: boolean } {
  if (!draft.discoverModels) {
    return { models: [], line: "Only the models added here are offered.", refreshable: false };
  }
  const tested = test?.result?.models;
  if (tested?.ok && tested.items && sameBaseUrl(test?.baseUrl, draft.baseUrl)) {
    return {
      models: tested.items,
      line: `${countModels(tested.items.length)} from GET /models · from this test${tested.truncated ? " (more not loaded)" : ""}`,
      refreshable: false,
    };
  }
  // The owner's read is of the saved URL; an edited URL is another endpoint.
  const saved = Boolean(draft.existingId && catalog && sameBaseUrl(catalog.baseUrl, draft.baseUrl));
  const state = catalog?.state;
  if (!saved || !state) {
    return {
      models: [],
      line: "Test the connection to read the endpoint's models.",
      refreshable: false,
    };
  }
  if (state.status === "off") {
    // Saved with the list off, so the owner has not read it.
    return { models: [], line: "Save, or test the connection, to read the endpoint's models.", refreshable: false };
  }
  if (state.status === "unavailable") {
    return {
      models: [],
      line: `Couldn't read the model list${state.error ? `: ${state.error}` : "."}`,
      refreshable: true,
    };
  }
  if (state.status === "pending") {
    return { models: catalog?.models ?? [], line: "Reading the endpoint's models…", refreshable: true };
  }
  const discovered = state.discoveredCount ?? 0;
  const age = state.readAt === undefined ? undefined : formatRelativeTime(state.readAt);
  // `formatRelativeTime` prints "now", "42m", "8h", "6d", then a date.
  const read = age === undefined
    ? ""
    : age === "now" ? " · read just now" : /^\d+[mhd]$/u.test(age) ? ` · read ${age} ago` : ` · read ${age}`;
  return {
    models: catalog?.models ?? [],
    line: `${countModels(discovered)} from GET /models${state.truncated ? " (more not loaded)" : ""}${read}`,
    refreshable: true,
  };
}

/** One model's tool discovery status, given the provider-wide routing decision. */
function providerModelDiscoveryLabel(
  draft: Pick<ProviderDraft, "toolDiscovery">,
  portable: boolean,
  portableVerified: boolean | undefined,
): string {
  if (!portable) return "Tool discovery enabled";
  if (draft.toolDiscovery === "portable") {
    return portableVerified ? "Portable discovery verified" : "Portable discovery not verified";
  }
  return portableVerified ? "Portable discovery verified (default)" : "Portable discovery (default, not verified)";
}

type ProviderModelRow = CodexProviderCatalogModel & {
  /** The endpoint listed it. */
  discovered: boolean;
  /** The operator added it. */
  added: boolean;
};

/** The endpoint's models in its order, then the added ones it does not list. */
export function providerModelRows(
  catalog: readonly CodexProviderCatalogModel[],
  listed: readonly string[],
): ProviderModelRow[] {
  const added = new Set(listed);
  const rows: ProviderModelRow[] = catalog.map((model) => ({ ...model, discovered: true, added: added.has(model.id) }));
  const seen = new Set(rows.map((row) => row.id));
  for (const model of listed) {
    if (!seen.has(model)) {
      seen.add(model);
      rows.push({ id: model, discovered: false, added: true });
    }
  }
  return rows;
}

/** Every word must appear in the model's name or id, in any order, ignoring case. */
export function filterProviderModelRows<T extends { id: string; label?: string }>(
  rows: readonly T[],
  query: string,
): T[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return [...rows];
  return rows.filter((row) => {
    const text = `${row.label ?? ""} ${row.id}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

function countModels(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "model" : "models"}`;
}

/** Two base URLs name one endpoint when they validate to the same URL. */
function sameBaseUrl(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  const normalize = (value: string): string => {
    try {
      return validateCodexBaseUrl(value);
    } catch {
      return value.trim();
    }
  };
  return normalize(left) === normalize(right);
}

function parseRate(value: string, label: string): number | undefined {
  const trimmed = value.trim().replace(/^\$/u, "");
  if (!trimmed) return undefined;
  const rate = Number(trimmed);
  if (!Number.isFinite(rate) || rate < 0) {
    throw new Error(`The ${label} rate must be a number of dollars, such as 2 or 0.35.`);
  }
  return rate;
}

function formatRate(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

/** `Refuseless AI` → `refuseless-ai`, kept to the id rules. */
export function slugifyProviderId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^[^a-z]+/u, "")
    .replace(/-+$/u, "")
    .slice(0, 32)
    .replace(/-+$/u, "");
  return slug;
}

function describeError(error: unknown): string {
  return cleanComposerErrorMessage(error instanceof Error ? error.message : String(error));
}

