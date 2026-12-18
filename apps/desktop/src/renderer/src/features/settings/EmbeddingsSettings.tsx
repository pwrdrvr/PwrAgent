import { useCallback, useMemo, useState } from "react";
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
import { ManagedEmbeddingsSettings } from "./ManagedEmbeddingsSettings";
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

  const chooseProvider = (next: EmbeddingProviderChoice) => {
    if (next === provider) return;
    setError(undefined);
    if (next === savedProvider) {
      // Back to the saved provider: its saved fields, including its tool access.
      draft.discard();
      return;
    }
    const defaults = embeddingProviderDefaults(next);
    for (const key of Object.keys(defaults) as Array<keyof EmbeddingDraft>) {
      draft.set(key, defaults[key] as never);
    }
  };

  const managed = provider === "local" && values.managedLocal;
  const switchToManual = () => {
    const defaults = embeddingProviderDefaults("local");
    for (const key of Object.keys(defaults) as Array<keyof EmbeddingDraft>) draft.set(key, defaults[key] as never);
  };
  const { desktopApi, onApplySnapshot } = props;
  const refreshManagedSelection = useCallback(() => {
    const read = desktopApi?.readSettings?.();
    if (read) void read.then(({ snapshot }) => onApplySnapshot?.(snapshot)).catch(() => {});
  }, [desktopApi, onApplySnapshot]);
  const disclosure = managed
    ? { destination: "Private server on this Mac", destinationSub: "PwrAgent runs this model locally.", cost: "No API charges", costSub: "" }
    : embeddingDisclosure(provider, values.endpoint);
  const keyPresent = props.snapshot.models.embeddingsKeyPresent === true;
  const sectionChip = provider === "off"
    ? "Off"
    : !embeddingProviderNeedsKey(provider)
      ? "No key needed"
      : apiKeyId ? "Key selected" : "No API key";
  const customEndpoint = provider === "custom" ? normalizeEmbeddingEndpoint("custom", values.endpoint) : undefined;
  const openAIDimensions = provider === "openai" ? defaultOpenAIEmbeddingDimensions(values.model) : undefined;

  return (
    <SettingsSectionStack paneId="models-embeddings" aria-label="Embeddings settings">
      <SettingsPanelHead
        eyebrow="AI Providers"
        title="Embeddings"
        help="Turns text into vectors for PwrAgent features that ask for them and, when you allow it, for agents. This returns embeddings only. It does not index or search anything."
      />
      <ManagedEmbeddingsSettings desktopApi={desktopApi} selected={saved?.managedLocal === true}
        inUseLabel={savedProvider === "off"
          ? undefined
          : savedProvider === "local" ? "Your local server" : embeddingProviderLabel(savedProvider)}
        locked={disabled || draft.dirty}
        lockedReason={draft.dirty ? "Save or discard your Embeddings changes first." : undefined}
        onEnabled={refreshManagedSelection} onManual={switchToManual} />
      <SettingsSection
        title="Provider"
        sectionId="embeddings-provider"
        chip={sectionChip}
        chipKind={provider === "off" || (embeddingProviderNeedsKey(provider) && !apiKeyId) ? "muted" : "ok"}
      >
        <div className="settings-fields">
          <SettingsField
            layout="trailing"
            label="Provider"
            sub="Off sends nothing. Choosing a provider changes nothing until you save."
            control={
              <Select
                aria-label="Embedding provider"
                className="settings-select"
                disabled={disabled}
                value={provider}
                options={PROVIDER_OPTIONS}
                onChange={chooseProvider}
              />
            }
          />
          <SettingsField
            layout="value"
            label="Destination"
            sub={disclosure.destinationSub}
            control={<span data-testid="embeddings-destination">{disclosure.destination}</span>}
          />
          <SettingsField
            layout="value"
            label="Cost"
            sub={disclosure.costSub}
            control={<span data-testid="embeddings-cost">{disclosure.cost}</span>}
          />
          {!managed && (provider === "custom" || provider === "local") ? (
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
          {embeddingProviderNeedsKey(provider) ? (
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
              preferredProvider={provider}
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
      {provider !== "off" && !managed ? (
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
                  aria-label="Embedding model"
                  className="settings-select"
                  disabled={disabled}
                  value={values.model}
                  options={EMBEDDING_OPENAI_MODELS.map((model) => ({ value: model, label: model }))}
                  onChange={(model) => draft.set("model", model)}
                />
              ) : (
                <input
                  className="settings-input"
                  aria-label="Embedding model"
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
      {provider === "local" || provider === "openai" ? (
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
      {provider === "local" && !managed ? (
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
