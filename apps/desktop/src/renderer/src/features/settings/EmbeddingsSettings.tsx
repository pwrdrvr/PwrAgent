import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  EMBEDDING_LIMITS,
  EMBEDDING_LOCAL_DEFAULT_ENDPOINT,
  EMBEDDING_OPENAI_DEFAULT_MODEL,
  EMBEDDING_OPENAI_ENDPOINT,
  EMBEDDING_OPENAI_MODELS,
  EMBEDDING_OPENROUTER_ENDPOINT,
  EMBEDDING_QWEN_QUERY_PREFIX,
  defaultOpenAIEmbeddingDimensions,
  embeddingKeyMatchesProvider,
  normalizeEmbeddingEndpoint,
  type EmbeddingSettings,
} from "@pwragent/shared/embeddings";
import { didEndpointOriginChange, type ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { ManagedEmbeddingStatus } from "@pwragent/shared/managed-embeddings";
import { Select, type SelectOption } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { ApiKeyPicker } from "./ApiKeyPicker";
import {
  SettingsField,
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionStack,
  ToggleField,
} from "./SettingsLayout";
import { SettingsTestBlock } from "./SettingsTestBlock";
import {
  MANAGED_EMBEDDING_LABEL,
  ManagedEmbeddingPanel,
  formatDownloadSize,
  managedEmbeddingBusy,
  managedEmbeddingTotal,
  useManagedEmbeddings,
} from "./ManagedEmbeddingsSettings";
import { useUnsavedSettingsChanges } from "./UnsavedSettingsChanges";
import { useSettingsDraft } from "./useSettingsDraft";

export type EmbeddingProviderChoice = EmbeddingSettings["provider"];

/** The local model the setup help describes, prefilled when Local is chosen. */
export const EMBEDDING_LOCAL_SUGGESTED_MODEL = "Qwen3-Embedding-0.6B";
export const EMBEDDING_LOCAL_SUGGESTED_DIMENSIONS = 1024;

export const EMBEDDING_SPACE_NOTE =
  "Changing these settings changes which vectors can be compared.";

const PROVIDER_OPTIONS: SelectOption<EmbeddingProviderChoice>[] = [
  { value: "off", label: "Off" },
  { value: "openai", label: "OpenAI" },
  { value: "openrouter", label: "OpenRouter" },
  { value: "custom", label: "Custom hosted" },
  { value: "local", label: "Local" },
];

export function embeddingProviderLabel(provider: EmbeddingProviderChoice): string {
  return PROVIDER_OPTIONS.find((option) => option.value === provider)?.label ?? provider;
}

/**
 * What the Embedding model picker offers: the saved provider record's
 * provider, with the managed model told apart from a manual Local server.
 */
export type EmbeddingChoice = EmbeddingProviderChoice | "managed";

export function embeddingChoiceOf(provider: EmbeddingProviderChoice, managedLocal: boolean | undefined): EmbeddingChoice {
  return provider === "local" && managedLocal === true ? "managed" : provider;
}

const HOSTED_GROUP = "Hosted · text leaves this device";
const LOCAL_GROUP = "On this device";

/** The picker's rows. The managed model is listed only where the owner runs it. */
export function embeddingChoiceOptions(managedDownload: string | undefined, includeManaged: boolean): SelectOption<EmbeddingChoice>[] {
  return [
    { value: "off", label: "Off", description: "Sends no text anywhere." },
    ...(includeManaged
      ? [{
          value: "managed" as const,
          label: MANAGED_EMBEDDING_LABEL,
          group: LOCAL_GROUP,
          description: managedDownload
            ? `Recommended · ${managedDownload} download · no API key`
            : "Recommended · runs privately · no API key",
        }]
      : []),
    {
      value: "local",
      label: "Your own server",
      group: LOCAL_GROUP,
      description: "An OpenAI-compatible server you run at a loopback address.",
    },
    { value: "openai", label: "OpenAI", group: HOSTED_GROUP, description: "api.openai.com · billed per token" },
    { value: "openrouter", label: "OpenRouter", group: HOSTED_GROUP, description: "openrouter.ai · billed per token" },
    { value: "custom", label: "Custom hosted", group: HOSTED_GROUP, description: "Any HTTPS OpenAI-compatible service" },
  ];
}

/**
 * The line under the picker: what is in use now, saved and active, whatever
 * the picker currently shows. A choice in progress never changes it.
 */
export function embeddingStatusLine(
  saved: EmbeddingChoice,
  model: string | undefined,
  managed: ManagedEmbeddingStatus | undefined,
): { tone: "ok" | "warning" | "suspended" | "active"; text: string } {
  if (saved === "off") return { tone: "suspended", text: "Off · No text is sent anywhere." };
  if (saved === "managed") {
    // Only the owner knows whether its server runs; elsewhere this is the choice.
    if (!managed) return { tone: "suspended", text: `Saved · ${MANAGED_EMBEDDING_LABEL}` };
    if (managed.phase === "ready") return { tone: "ok", text: `In use · ${MANAGED_EMBEDDING_LABEL}` };
    if (managedEmbeddingBusy(managed)) return { tone: "active", text: `Starting · ${MANAGED_EMBEDDING_LABEL}` };
    return { tone: "warning", text: `Stopped · ${MANAGED_EMBEDDING_LABEL}` };
  }
  const label = saved === "local" ? "Your own server" : embeddingProviderLabel(saved);
  return { tone: "ok", text: `In use · ${label}${model ? ` · ${model}` : ""}` };
}

type KeyedEmbeddingProvider = "openai" | "openrouter" | "custom";

/** Providers that need an API key from the vault. Local never takes one. */
export function embeddingProviderNeedsKey(provider: EmbeddingProviderChoice): provider is KeyedEmbeddingProvider {
  return provider === "openai" || provider === "openrouter" || provider === "custom";
}

type EmbeddingKeyCandidate = Pick<ApiKeyRecord, "id" | "provider" | "allowedFeatures" | "baseUrl">;

/**
 * `apiKeyId` when that vault key can serve this provider at this address,
 * otherwise "". The picker offers, and Save stores, only keys that pass the
 * same shared rule the owner applies.
 */
export function usableEmbeddingKeyId(
  keys: readonly EmbeddingKeyCandidate[],
  provider: EmbeddingProviderChoice,
  endpoint: string,
  apiKeyId: string,
): string {
  if (!apiKeyId || !embeddingProviderNeedsKey(provider)) return "";
  const key = keys.find((entry) => entry.id === apiKeyId);
  if (!key) return "";
  return embeddingKeyMatchesProvider(key, provider, normalizeEmbeddingEndpoint(provider, endpoint)) ? apiKeyId : "";
}

/** The only providers whose agent tool access can be turned on. */
function mcpAccessFor(provider: EmbeddingProviderChoice): EmbeddingSettings["mcpAccess"] | undefined {
  if (provider === "local") return "local";
  if (provider === "openai") return "openai";
  return undefined;
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/**
 * Where embedded text goes and who bills it, for the provider and address in
 * the draft. Shown before Save, so the operator reads it before anything is
 * stored; nothing is sent until a feature asks for an embedding.
 */
export function embeddingDisclosure(
  provider: EmbeddingProviderChoice,
  endpoint: string,
): { destination: string; destinationSub: string; cost: string; costSub: string } {
  if (provider === "off") {
    return {
      destination: "Nowhere",
      destinationSub: "Embeddings are off. No text is sent anywhere.",
      cost: "None",
      costSub: "Nothing is billed.",
    };
  }
  if (provider === "openai") {
    return {
      destination: hostOf(EMBEDDING_OPENAI_ENDPOINT) ?? EMBEDDING_OPENAI_ENDPOINT,
      destinationSub: "Text you embed is sent to OpenAI. It leaves this computer.",
      cost: "Per input token",
      costSub: "OpenAI bills the API project of the selected key for every token embedded.",
    };
  }
  if (provider === "openrouter") {
    return {
      destination: hostOf(EMBEDDING_OPENROUTER_ENDPOINT) ?? EMBEDDING_OPENROUTER_ENDPOINT,
      destinationSub: "Text you embed is sent to OpenRouter, which passes it to the model’s upstream provider. It leaves this computer.",
      cost: "Per input token",
      costSub: "OpenRouter bills the account of the selected key for every token embedded.",
    };
  }
  const normalized = normalizeEmbeddingEndpoint(provider, endpoint);
  const host = hostOf(normalized) ?? "Enter an address";
  if (provider === "custom") {
    return {
      destination: host,
      destinationSub: "Text you embed is sent to this hosted service. It leaves this computer.",
      cost: "Set by the service",
      costSub: "The service’s own billing and terms apply to every request.",
    };
  }
  return {
    destination: host,
    destinationSub: "PwrAgent sends text only to the server at this loopback address. What that server does with it, including forwarding it, is up to the server.",
    cost: "Set by your server",
    costSub: "PwrAgent pays no provider for local requests. A server that forwards them to a hosted service brings that service’s billing.",
  };
}

/** The draft starting point for a newly chosen provider. MCP access resets to off. */
export function embeddingProviderDefaults(provider: EmbeddingProviderChoice): EmbeddingDraft {
  const base: EmbeddingDraft = {
    provider,
    model: "",
    dimensions: "",
    endpoint: "",
    apiKeyId: "",
    queryPrefix: "",
    documentPrefix: "",
    configVersion: "",
    agentAccess: false,
    managedLocal: false,
  };
  if (provider === "openai") return { ...base, model: EMBEDDING_OPENAI_DEFAULT_MODEL };
  if (provider === "local") {
    return {
      ...base,
      model: EMBEDDING_LOCAL_SUGGESTED_MODEL,
      dimensions: String(EMBEDDING_LOCAL_SUGGESTED_DIMENSIONS),
      endpoint: EMBEDDING_LOCAL_DEFAULT_ENDPOINT,
      queryPrefix: EMBEDDING_QWEN_QUERY_PREFIX,
    };
  }
  return base;
}

export type EmbeddingDraft = {
  provider: EmbeddingProviderChoice;
  model: string;
  dimensions: string;
  endpoint: string;
  apiKeyId: string;
  queryPrefix: string;
  documentPrefix: string;
  configVersion: string;
  agentAccess: boolean;
  managedLocal: boolean;
};

function draftFromSaved(
  saved: EmbeddingSettings | undefined,
  keys: readonly EmbeddingKeyCandidate[],
): EmbeddingDraft {
  const provider = saved?.provider ?? "off";
  return {
    provider,
    model: saved?.model ?? (provider === "openai" ? EMBEDDING_OPENAI_DEFAULT_MODEL : ""),
    dimensions: saved?.dimensions === undefined ? "" : String(saved.dimensions),
    endpoint: saved?.endpoint ?? "",
    // A saved key that no longer fits (its provider, pin or embeddings access
    // changed in the vault) starts unselected, as the picker shows it.
    apiKeyId: usableEmbeddingKeyId(keys, provider, saved?.endpoint ?? "", saved?.apiKeyId ?? ""),
    queryPrefix: saved?.queryPrefix ?? "",
    documentPrefix: saved?.documentPrefix ?? "",
    configVersion: saved?.configVersion ?? "",
    managedLocal: saved?.managedLocal === true,
    agentAccess: saved?.mcpAccess !== undefined && saved.mcpAccess === mcpAccessFor(provider),
  };
}

type FieldError = { field: keyof EmbeddingDraft; message: string };

const utf8 = new TextEncoder();

/**
 * The flat active-provider record to store, or the first field that stops it.
 * Hosted endpoints are fixed and never stored; only Custom and Local keep one.
 */
export function embeddingSettingsFromDraft(
  draft: EmbeddingDraft,
  keys: readonly EmbeddingKeyCandidate[],
): { ok: true; settings: EmbeddingSettings } | { ok: false; error: FieldError } {
  const provider = draft.provider;
  if (provider === "off") return { ok: true, settings: { provider: "off" } };
  if (provider === "local" && draft.managedLocal) {
    return { ok: true, settings: { provider, managedLocal: true, mcpAccess: draft.agentAccess ? "local" : "off" } };
  }

  let endpoint: string | undefined;
  if (provider === "custom" || provider === "local") {
    endpoint = normalizeEmbeddingEndpoint(provider, draft.endpoint);
    if (!endpoint) {
      return {
        ok: false,
        error: {
          field: "endpoint",
          message: provider === "local"
            ? "Enter a loopback address such as http://127.0.0.1:8080/v1. Use 127.0.0.1 or [::1], not localhost."
            : "Enter an HTTPS base URL without a query, fragment or credentials, such as https://example.com/v1.",
        },
      };
    }
  }

  const model = draft.model.trim();
  if (!model) return { ok: false, error: { field: "model", message: "Enter the model name the server expects." } };
  if (provider === "openai" && !(EMBEDDING_OPENAI_MODELS as readonly string[]).includes(model)) {
    return { ok: false, error: { field: "model", message: "Choose an OpenAI embedding model." } };
  }

  let dimensions: number | undefined;
  const dimensionsText = draft.dimensions.trim();
  if (dimensionsText) {
    dimensions = Number(dimensionsText);
    const max = provider === "openai" ? defaultOpenAIEmbeddingDimensions(model) : EMBEDDING_LIMITS.maxDimensions;
    if (!/^[0-9]+$/u.test(dimensionsText) || !Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > max) {
      return { ok: false, error: { field: "dimensions", message: `Enter a whole number from 1 to ${max}.` } };
    }
  } else if (provider !== "openai") {
    return { ok: false, error: { field: "dimensions", message: "Enter the vector size the model returns." } };
  }

  for (const field of ["queryPrefix", "documentPrefix"] as const) {
    if (utf8.encode(draft[field]).length > EMBEDDING_LIMITS.maxPrefixBytes) {
      return { ok: false, error: { field, message: `Keep the prefix under ${EMBEDDING_LIMITS.maxPrefixBytes} bytes.` } };
    }
  }

  const apiKeyId = embeddingProviderNeedsKey(provider) ? draft.apiKeyId : "";
  if (apiKeyId && usableEmbeddingKeyId(keys, provider, draft.endpoint, apiKeyId) !== apiKeyId) {
    return {
      ok: false,
      error: {
        field: "apiKeyId",
        message: provider === "custom"
          ? "The selected key is not a custom key pinned to this address and enabled for embeddings. Choose another key."
          : `The selected key is not an ${embeddingProviderLabel(provider)} key enabled for embeddings. Choose another key.`,
      },
    };
  }
  const configVersion = draft.configVersion.trim();
  const mcpAccess = draft.agentAccess ? mcpAccessFor(provider) : undefined;
  return {
    ok: true,
    settings: {
      provider,
      model,
      ...(dimensions === undefined ? {} : { dimensions }),
      ...(endpoint ? { endpoint } : {}),
      ...(apiKeyId ? { apiKeyId } : {}),
      ...(draft.queryPrefix ? { queryPrefix: draft.queryPrefix } : {}),
      ...(draft.documentPrefix ? { documentPrefix: draft.documentPrefix } : {}),
      ...(configVersion ? { configVersion } : {}),
      mcpAccess: mcpAccess ?? "off",
    },
  };
}

const LOCAL_SERVER_COMMAND = [
  "llama-server -m Qwen3-Embedding-0.6B-Q8_0.gguf \\",
  "  --embeddings --pooling last -ub 8192 \\",
  "  --host 127.0.0.1 --port 8080",
].join("\n");

/**
 * AI Providers › Embeddings. One explicit-save form for the single active
 * provider: nothing is stored until Save, and Save sends no provider request.
 * The connection test probes only what is saved.
 */
export function EmbeddingsScreen(props: {
  snapshot: DesktopSettingsSnapshot;
  desktopApi?: DesktopApi;
  saving: boolean;
  /** Writes `models.embeddings` to config.toml. Sends no provider request. */
  onSave: (settings: EmbeddingSettings, onError?: (message: string) => void) => Promise<boolean>;
  onApplySnapshot?: (snapshot: DesktopSettingsSnapshot) => void;
}) {
  const saved = props.snapshot.models.embeddings;
  const savedProvider = saved?.provider ?? "off";
  const keys = props.snapshot.apiKeys?.keys ?? [];
  const draft = useSettingsDraft<EmbeddingDraft>(draftFromSaved(saved, keys));
  const values = draft.values;
  const provider = values.provider;
  // What the picker shows is what Save stores: a key the vault no longer
  // lets serve this provider and address is neither.
  const apiKeyId = usableEmbeddingKeyId(keys, provider, values.endpoint, values.apiKeyId);
  const savedKeyUnusable = Boolean(saved?.apiKeyId)
    && provider === savedProvider
    && !apiKeyId
    && usableEmbeddingKeyId(keys, savedProvider, saved?.endpoint ?? "", saved?.apiKeyId ?? "") === "";
  const keyEndpoint = embeddingProviderNeedsKey(provider) ? normalizeEmbeddingEndpoint(provider, values.endpoint) : undefined;
  const keyMatches = useCallback(
    (key: Pick<ApiKeyRecord, "provider" | "allowedFeatures" | "baseUrl">) =>
      embeddingKeyMatchesProvider(key, provider, keyEndpoint),
    [keyEndpoint, provider],
  );
  const keyProviders = useMemo(
    () => (embeddingProviderNeedsKey(provider) ? [provider] : undefined),
    [provider],
  );
  const [error, setError] = useState<{ field?: keyof EmbeddingDraft; message: string }>();
  const [writing, setWriting] = useState(false);
  const disabled = props.saving || writing;
  const fieldError = (field: keyof EmbeddingDraft) => (error?.field === field ? error.message : undefined);

  const save = async (): Promise<boolean> => {
    const result = embeddingSettingsFromDraft({ ...values, apiKeyId }, keys);
    if (!result.ok) {
      setError(result.error);
      return false;
    }
    setWriting(true);
    setError(undefined);
    try {
      const ok = await props.onSave(result.settings, (message) => setError({ message }));
      // What is stored can differ from what was typed (a canonical address).
      if (ok) draft.discard();
      return ok;
    } finally {
      setWriting(false);
    }
  };

  const discard = () => {
    draft.discard();
    setError(undefined);
  };

  useUnsavedSettingsChanges(draft.dirty ? { label: "Embeddings", save, discard } : undefined);

  const { desktopApi, onApplySnapshot } = props;
  const managedOwner = useManagedEmbeddings(desktopApi?.managedEmbeddings);
  const managedStatus = managedOwner.status;
  const managedBusy = managedEmbeddingBusy(managedStatus);
  const savedChoice = embeddingChoiceOf(savedProvider, saved?.managedLocal);
  const savedManaged = savedChoice === "managed";
  // Choosing the managed model stores nothing: the owner saves it only once
  // its server answers. Until then the picker holds the choice here, and a
  // setup already running (from this window or another) holds it too.
  const [managedChosen, setManagedChosen] = useState(false);
  const settingUp = managedBusy && managedStatus?.selected === false;
  const draftChoice = embeddingChoiceOf(provider, values.managedLocal);
  const choice: EmbeddingChoice = !savedManaged && (managedChosen || settingUp) ? "managed" : draftChoice;
  const managedPending = choice === "managed" && !savedManaged;
  const pickerRef = useRef<HTMLButtonElement | null>(null);
  const statusId = useId();

  useEffect(() => {
    if (savedManaged) setManagedChosen(false);
    // A setup seen running stays chosen once it stops, so a cancel or a
    // failure lands on its consent or retry instead of leaving the picker.
    else if (settingUp) setManagedChosen(true);
  }, [savedManaged, settingUp]);

  const refreshManagedSelection = useCallback(() => {
    const read = desktopApi?.readSettings?.();
    if (read) void read.then(({ snapshot }) => onApplySnapshot?.(snapshot)).catch(() => {});
  }, [desktopApi, onApplySnapshot]);
  const managedNowSelected = managedStatus?.phase === "ready" && managedStatus.selected;
  useEffect(() => {
    if (managedNowSelected && !savedManaged) refreshManagedSelection();
  }, [managedNowSelected, refreshManagedSelection, savedManaged]);

  const choose = (next: EmbeddingChoice) => {
    if (next === choice) return;
    setError(undefined);
    if (next === "managed" && !savedManaged) {
      // Nothing to save: the consent below downloads and switches.
      draft.discard();
      setManagedChosen(true);
      return;
    }
    setManagedChosen(false);
    if (next === savedChoice) {
      // Back to the saved choice: its saved fields, including its tool access.
      draft.discard();
      return;
    }
    const defaults = embeddingProviderDefaults(next === "managed" ? "local" : next);
    for (const key of Object.keys(defaults) as Array<keyof EmbeddingDraft>) {
      draft.set(key, defaults[key] as never);
    }
  };

  const dismissManaged = () => {
    setManagedChosen(false);
    pickerRef.current?.focus();
  };

  const managedTotal = managedStatus ? formatDownloadSize(managedEmbeddingTotal(managedStatus)) : undefined;
  const choiceOptions = useMemo(
    () => embeddingChoiceOptions(managedTotal, managedStatus !== undefined || savedManaged),
    [managedStatus, managedTotal, savedManaged],
  );
  const inUseLabel = savedProvider === "off"
    ? undefined
    : savedProvider === "local" ? "Your own server" : embeddingProviderLabel(savedProvider);
  const status = embeddingStatusLine(savedChoice, saved?.model, managedStatus);
  const disclosure = embeddingDisclosure(provider, values.endpoint);
  const keyPresent = props.snapshot.models.embeddingsKeyPresent === true;
  const customEndpoint = provider === "custom" ? normalizeEmbeddingEndpoint("custom", values.endpoint) : undefined;
  const openAIDimensions = provider === "openai" ? defaultOpenAIEmbeddingDimensions(values.model) : undefined;
  const fieldsFor = choice === "managed" || choice === "off" ? undefined : provider;

  return (
    <SettingsSectionStack paneId="models-embeddings" aria-label="Embeddings settings">
      <SettingsPanelHead
        eyebrow="AI Providers"
        title="Embeddings"
        help="Turns text into vectors for PwrAgent features that ask for them and, when you allow it, for agents. This returns embeddings only. It does not index or search anything."
      />
      <SettingsSection
        title="Embedding model"
        sectionId="embeddings-provider"
        {...(embeddingProviderNeedsKey(provider) && fieldsFor ? { chip: apiKeyId ? "Key selected" : "No API key", chipKind: apiKeyId ? "ok" as const : "muted" as const } : {})}
      >
        <div className="settings-fields">
          <SettingsField
            layout="trailing"
            label="Embedding model"
            searchKeywords={["provider", "BGE Small", "local model", "on this device", "on this Mac", "download", "OpenAI", "OpenRouter", "own server"]}
            sub={(
              <span className="settings-embeddings__status" id={statusId} data-testid="embeddings-status">
                <span aria-hidden="true" className={`status-dot status-dot--${status.tone}`} />
                <span>{status.text}</span>
              </span>
            )}
            control={
              <Select
                ref={pickerRef}
                aria-label="Embedding model"
                aria-describedby={statusId}
                className="settings-select"
                disabled={disabled || managedBusy}
                value={choice}
                options={choiceOptions}
                onChange={choose}
              />
            }
          />
          {choice === "managed" ? (
            <ManagedEmbeddingPanel
              managed={managedOwner}
              inUseLabel={inUseLabel}
              locked={disabled || draft.dirty}
              lockedReason={draft.dirty ? "Save or discard your Embeddings changes first." : undefined}
              onDismiss={dismissManaged}
            />
          ) : null}
          {fieldsFor ? (
            <>
              <SettingsField
                layout="value"
                label="Destination"
                searchRequires="embeddings-provider"
                sub={disclosure.destinationSub}
                control={<span data-testid="embeddings-destination">{disclosure.destination}</span>}
              />
              <SettingsField
                layout="value"
                label="Cost"
                searchRequires="embeddings-provider"
                sub={disclosure.costSub}
                control={<span data-testid="embeddings-cost">{disclosure.cost}</span>}
              />
            </>
          ) : null}
          {fieldsFor === "custom" || fieldsFor === "local" ? (
            <SettingsField
              layout="stacked"
              label="Base URL"
              searchRequires="embeddings-endpoint"
              sub={provider === "local"
                ? "An OpenAI-compatible server on this computer. Use 127.0.0.1 or [::1]; PwrAgent appends /embeddings."
                : "An HTTPS OpenAI-compatible base URL. PwrAgent appends /embeddings."}
              error={fieldError("endpoint")}
              control={
                <input
                  className="settings-input"
                  aria-label="Embeddings base URL"
                  value={values.endpoint}
                  placeholder={provider === "local" ? EMBEDDING_LOCAL_DEFAULT_ENDPOINT : "https://…/v1"}
                  spellCheck={false}
                  disabled={disabled}
                  onChange={(event) => {
                    const nextEndpoint = event.target.value;
                    // A key is pinned to an origin; a new origin needs its own key.
                    if (apiKeyId && values.endpoint && didEndpointOriginChange(values.endpoint, nextEndpoint)) {
                      draft.set("apiKeyId", "");
                    }
                    draft.set("endpoint", nextEndpoint);
                  }}
                />
              }
            />
          ) : null}
          {fieldsFor && embeddingProviderNeedsKey(fieldsFor) ? (
            <ApiKeyPicker
              deferBind
              label="API key"
              searchRequires="embeddings-key"
              sub={provider === "custom"
                ? "A custom key pinned to this service’s address. Keys pinned elsewhere are not offered."
                : provider === "openrouter"
                  ? "An OpenRouter key from your vault. Selecting one takes effect when you save."
                  : "An OpenAI platform API key from your vault. Selecting one takes effect when you save."}
              feature="embeddings"
              snapshot={props.snapshot}
              desktopApi={props.desktopApi}
              selectedKeyId={apiKeyId || undefined}
              {...(provider === "custom"
                ? { endpointUrl: customEndpoint ?? (values.endpoint || undefined) }
                : { endpointUrl: provider === "openai" ? EMBEDDING_OPENAI_ENDPOINT : EMBEDDING_OPENROUTER_ENDPOINT })}
              preferredProvider={fieldsFor}
              providers={keyProviders}
              keyMatches={keyMatches}
              disabled={disabled || (provider === "custom" && !customEndpoint)}
              notice={provider === "custom" && !customEndpoint
                ? "Enter the base URL first; the key is pinned to its address."
                : fieldError("apiKeyId")
                  ?? (savedKeyUnusable
                    ? "The saved key can no longer be used here: its provider, address pin or embeddings access changed. Choose another key; saving clears it."
                    : undefined)}
              onApplySnapshot={props.onApplySnapshot}
              onSelectKeyId={(nextKeyId) => {
                if (error?.field === "apiKeyId") setError(undefined);
                draft.set("apiKeyId", nextKeyId ?? "");
              }}
            />
          ) : null}
        </div>
      </SettingsSection>
      {fieldsFor ? (
        <SettingsSection
          title="Model"
          sectionId="embeddings-model"
          description={EMBEDDING_SPACE_NOTE}
          searchRequires="embeddings-provider"
        >
          <div className="settings-fields">
            <SettingsField
              layout="trailing"
              label="Model"
              sub={provider === "openai"
                ? "The OpenAI embedding model."
                : provider === "local"
                  ? "The name your server answers to. llama-server accepts any name unless it was started with --alias."
                  : "The model name the service expects."}
              error={fieldError("model")}
              control={provider === "openai" ? (
                <Select
                  aria-label="OpenAI embedding model"
                  className="settings-select"
                  disabled={disabled}
                  value={values.model}
                  options={EMBEDDING_OPENAI_MODELS.map((model) => ({ value: model, label: model }))}
                  onChange={(model) => draft.set("model", model)}
                />
              ) : (
                <input
                  className="settings-input"
                  aria-label="Model name"
                  value={values.model}
                  placeholder={provider === "openrouter" ? "openai/text-embedding-3-small" : undefined}
                  spellCheck={false}
                  disabled={disabled}
                  onChange={(event) => draft.set("model", event.target.value)}
                />
              )}
            />
            <SettingsField
              layout="trailing"
              label="Dimensions"
              sub={openAIDimensions
                ? `Optional. Blank returns the model’s full ${openAIDimensions}; a smaller number shortens every vector.`
                : "The length of each vector the model returns. The connection test checks it."}
              error={fieldError("dimensions")}
              control={
                <input
                  className="settings-input"
                  aria-label="Embedding dimensions"
                  inputMode="numeric"
                  value={values.dimensions}
                  placeholder={openAIDimensions ? String(openAIDimensions) : undefined}
                  spellCheck={false}
                  disabled={disabled}
                  onChange={(event) => draft.set("dimensions", event.target.value)}
                />
              }
            />
            <SettingsField
              layout="stacked"
              label="Query prefix"
              sub="Optional text placed before each query. Instruction-tuned models such as Qwen3-Embedding expect one."
              error={fieldError("queryPrefix")}
              control={
                <textarea
                  className="settings-input settings-input--multiline"
                  aria-label="Query prefix"
                  rows={2}
                  value={values.queryPrefix}
                  spellCheck={false}
                  disabled={disabled}
                  onChange={(event) => draft.set("queryPrefix", event.target.value)}
                />
              }
            />
            <SettingsField
              layout="stacked"
              label="Document prefix"
              sub="Optional text placed before each document. Leave blank to embed documents as written."
              error={fieldError("documentPrefix")}
              control={
                <textarea
                  className="settings-input settings-input--multiline"
                  aria-label="Document prefix"
                  rows={2}
                  value={values.documentPrefix}
                  spellCheck={false}
                  disabled={disabled}
                  onChange={(event) => draft.set("documentPrefix", event.target.value)}
                />
              }
            />
            {provider === "custom" || provider === "local" ? (
              <SettingsField
                layout="trailing"
                label="Configuration version"
                sub="Optional label. Change it when the weights behind the same model name change."
                error={fieldError("configVersion")}
                control={
                  <input
                    className="settings-input"
                    aria-label="Configuration version"
                    value={values.configVersion}
                    spellCheck={false}
                    disabled={disabled}
                    onChange={(event) => draft.set("configVersion", event.target.value)}
                  />
                }
              />
            ) : null}
          </div>
        </SettingsSection>
      ) : null}
      {!managedPending && (provider === "local" || provider === "openai") ? (
        <SettingsSection
          title="Agent access"
          sectionId="embeddings-agent-access"
          searchRequires="embeddings-agent-access"
        >
          <div className="settings-fields">
            <ToggleField
              checked={values.agentAccess}
              disabled={disabled}
              label="Let agents request embeddings"
              switchQualifier="Embeddings agent tool"
              sub={provider === "openai"
                ? "Agents can send text to OpenAI (api.openai.com) through the embeddings tool, only in a Full Access turn. It leaves this computer, and OpenAI bills the selected key’s API project for every token they send."
                : "Agents can send text to the server at the loopback address through the embeddings tool. PwrAgent sends it nowhere else."}
              help="Off unless you turn it on. Choosing another provider turns it off again."
              onChange={async (next) => {
                draft.set("agentAccess", next);
              }}
            />
          </div>
        </SettingsSection>
      ) : null}
      {managedPending ? null : (
        <div className="settings-button-row">
          <button
            type="button"
            className="button button--primary"
            disabled={disabled || !draft.dirty}
            onClick={() => void save()}
          >
            Save
          </button>
          {draft.dirty ? (
            <button type="button" className="button button--ghost" disabled={disabled} onClick={discard}>
              Discard
            </button>
          ) : null}
        </div>
      )}
      {error && !error.field ? <p className="settings-row__error" role="alert">{error.message}</p> : null}
      {savedProvider !== "off" && !saved?.managedLocal ? (
        <SettingsSection
          title="Connection test"
          sectionId="embeddings-test"
          searchRequires="embeddings-provider"
        >
          <SettingsTestBlock
            kind="embeddings"
            icon={<span aria-hidden="true">E</span>}
            defaultName={`${embeddingProviderLabel(savedProvider)} · ${saved?.model ?? ""}`}
            defaultSub={`Sends one short fixed test text${saved?.documentPrefix ? ", with your document prefix," : ""} to the saved settings and checks the vector size. No thread content is sent.${embeddingProviderNeedsKey(savedProvider) ? " The provider bills those tokens." : ""}`}
            prerequisites={[
              { label: "Changes saved", met: !draft.dirty },
              ...(embeddingProviderNeedsKey(savedProvider) ? [{ label: "API key", met: keyPresent }] : []),
            ]}
            desktopApi={props.desktopApi}
            scope={{ configurationId: props.snapshot.models.embeddingsConfigurationId }}
          />
        </SettingsSection>
      ) : null}
      {fieldsFor === "local" ? (
        <SettingsSection
          title="Local setup"
          sectionId="embeddings-local-setup"
          searchRequires="embeddings-local"
          description="Run an OpenAI-compatible embeddings server yourself."
        >
          <div className="settings-fields">
            <SettingsField
              layout="stacked"
              label="llama.cpp"
              sub="Download a Qwen3-Embedding-0.6B GGUF, then start llama-server with last-token pooling, as the model card specifies; -ub 8192 lets it take larger batches. It returns 1024-dimension vectors at http://127.0.0.1:8080/v1. Embed documents as written; only queries take the instruction prefix."
              control={<pre className="settings-embeddings__command" aria-label="llama-server command">{LOCAL_SERVER_COMMAND}</pre>}
            />
            <SettingsField
              layout="value"
              label="Ollama"
              sub="Ollama serves the same /v1/embeddings API. Point the base URL at it and use the model name you pulled."
              control={<span>http://127.0.0.1:11434/v1</span>}
            />
          </div>
        </SettingsSection>
      ) : null}
    </SettingsSectionStack>
  );
}
