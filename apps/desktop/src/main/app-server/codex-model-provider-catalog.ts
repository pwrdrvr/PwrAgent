import {
  codexProviderHeaderAuthScheme,
  isCodexProviderAuthorizationHeader,
  looksLikeCredential,
  withCodexProviderQueryParams,
  type CodexProviderGatewayRequest,
} from "@pwragent/shared/codex-provider-gateway";
import { createHash } from "node:crypto";
import {
  BONSAI_2_27B_DISPLAY_NAME,
  BONSAI_2_27B_MODEL_ID,
  evaluateCodexModelProviderTestVerdict,
  filterProvidersForHarness,
  formatCodexProviderModelId,
  formatProviderConnectionError,
  parseCodexProviderCatalogModel,
  providerRunsOnHarness,
  type CodexModelProviderSettings,
  type CodexModelProviderTestResult,
  type CodexProviderCatalogModel,
} from "@pwragent/shared/codex-model-providers";
import {
  type BackendModelOption,
  type CodexModelProviderCatalogState,
} from "@pwragent/shared/contracts/backend";
import { prepareBonsaiRuntime } from "../codex-app-server/bonsai-runtime";
import { verifyProviderToolDiscovery } from "./provider-tool-discovery-probe";

const DISCOVERY_TTL_MS = 10 * 60_000;
const DISCOVERY_FAILURE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
/**
 * A `/models` page carries per-model metadata (descriptions, pricing,
 * architecture), so a few hundred models from an aggregator can exceed 1 MiB.
 */
const MAX_MODELS_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_DISCOVERED_MODELS = 2_000;
const MAX_MODEL_PAGES = 20;
const MAX_ERROR_LENGTH = 200;
const MAX_TEST_OBSERVATIONS = 128;

function normalizeStandaloneEndpointKey(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/u, "");
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return trimmed.replace(/\/+$/u, "").toLowerCase();
  }
}

function hashApiKeyFingerprint(apiKey: string | undefined): string {
  if (!apiKey) return "";
  return createHash("sha256").update(apiKey).digest("hex");
}

function providerModelOptions(
  provider: CodexModelProviderSettings,
  discovered: readonly CodexProviderCatalogModel[],
): BackendModelOption[] {
  const byId = new Map(discovered.map((model) => [model.id, model]));
  for (const metadata of provider.modelMetadata ?? []) {
    const current = byId.get(metadata.id);
    byId.set(metadata.id, { ...current, ...metadata,
      ...(current?.contextWindow === undefined ? {} : { contextWindow: current.contextWindow }),
    });
  }
  const ids = [...new Set([...(provider.models ?? []), ...discovered.map((model) => model.id)])];
  return ids.map((model): BackendModelOption => {
    const found = byId.get(model);
    // A custom /models effort string is not native Codex model/list support.
    const efforts = found?.reasoningEfforts?.filter((effort) => effort !== "persistent") ?? [];
    return {
      id: formatCodexProviderModelId(provider.id, model),
      label: found?.label || (provider.compatibility === "bonsai" && model === BONSAI_2_27B_MODEL_ID
        ? BONSAI_2_27B_DISPLAY_NAME : model),
      providerId: provider.id,
      providerLabel: provider.name,
      ...(found?.contextWindow === undefined ? {} : { contextWindow: found.contextWindow }),
      // Codex sends any effort as `reasoning.effort`, for any model, so a
      // provider model offers the levels its endpoint declares. A model
      // the endpoint names none for (or only listed in Settings) takes
      // the endpoint's default.
      supportsReasoning: efforts.length > 0,
      ...(efforts.length ? { reasoningEfforts: [...efforts] } : {}),
      ...(found?.defaultReasoningEffort && efforts.includes(found.defaultReasoningEffort) ? { defaultReasoningEffort: found.defaultReasoningEffort } : {}),
      ...(found?.supportsAudio ? { supportsAudio: true } : {}),
      ...(found?.supportsImage === undefined ? {} : { supportsImage: found.supportsImage }),
      supportsFast: false,
    };
  });
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type Discovery = {
  models: CodexProviderCatalogModel[];
  /** The endpoint had more models than `MAX_DISCOVERED_MODELS`. */
  truncated: boolean;
  /** Pages read, for Test connection. */
  pages: number;
};

type DiscoveryState = {
  fingerprint: string;
  expiresAt: number;
  /** The last read, when it succeeded. */
  discovery?: Discovery;
  /** Why the last read failed, already redacted. */
  error?: string;
  /** When the last successful read finished. */
  readAt?: number;
  promise?: Promise<void>;
};

/**
 * Model ids for each Codex model provider, as model options for the `codex`
 * backend. Every surface that lists Codex models (the composer, federation
 * peers, messaging pickers and the Agent tools) reads them from there.
 *
 * Discovery reads the provider's OpenAI-compatible `GET /models` with that
 * provider's own base URL and key. It follows OpenAI list pagination
 * (`has_more` plus `after=<last id>`) and is bounded: one read per provider
 * per ten minutes (one minute after a failure), an eight-second timeout per
 * page, 8 MiB per page, 20 pages, 2,000 models, no redirects. A failed read
 * falls back to the ids the operator listed, so a provider that is down still
 * shows its known models, and `catalogStates` says why the rest are missing.
 */
type ProviderTestObservation = {
  baseUrl: string;
  harnessSupport: "both" | "codex-only" | "opencode-only";
  harnessSupportNote?: string;
};

export class CodexModelProviderCatalog {
  private readonly discovery = new Map<string, DiscoveryState>();
  private readonly standaloneDiscovery = new Map<string, DiscoveryState>();
  private readonly testObservations = new Map<string, ProviderTestObservation>();
  private discoveryGeneration = 0;

  constructor(private readonly options: {
    resolveProviders: () => CodexModelProviderSettings[];
    resolveKeys: () => Promise<Record<string, string>>;
    /** Gateway headers (values resolved) and query parameters for a provider's own requests. */
    resolveGateway?: (provider: CodexModelProviderSettings) => Promise<CodexProviderGatewayRequest | undefined>;
    fetch?: FetchLike;
    now?: () => number;
    prepareCompatibility?: typeof prepareBonsaiRuntime;
    verifyPortable?: (provider: CodexModelProviderSettings, apiKey: string | undefined) => Promise<{ requests: number; initialToolBytes?: number; initialRequestBytes?: number }>;
  }) {}

  invalidate(): void {
    this.discoveryGeneration += 1;
    this.discovery.clear();
    this.standaloneDiscovery.clear();
    const configuredIds = new Set(this.options.resolveProviders().map((provider) => provider.id));
    for (const id of this.testObservations.keys()) {
      if (!configuredIds.has(id)) {
        this.testObservations.delete(id);
      }
    }
  }

  /** Read the cached catalog state for a standalone vault endpoint without performing network I/O. */
  standaloneCatalogState(
    baseUrl: string,
  ): Pick<CodexModelProviderCatalogState, "status" | "discoveredCount" | "truncated" | "error" | "readAt"> {
    const state = this.standaloneDiscovery.get(normalizeStandaloneEndpointKey(baseUrl));
    if (!state) return { status: "pending" };
    if (state.error !== undefined) return { status: "unavailable", error: state.error };
    if (!state.discovery) return { status: "pending" };
    return {
      status: "ready",
      discoveredCount: state.discovery.models.length,
      ...(state.discovery.truncated ? { truncated: true } : {}),
      ...(state.readAt === undefined ? {} : { readAt: state.readAt }),
    };
  }

  /** Forget cached standalone vault discovery entries so the next refresh re-reads them. */
  invalidateStandaloneDiscovery(baseUrl?: string): void {
    if (baseUrl) {
      this.standaloneDiscovery.delete(normalizeStandaloneEndpointKey(baseUrl));
      return;
    }
    this.standaloneDiscovery.clear();
  }

  /**
   * Bounded, cached `GET {baseUrl}/models` discovery for a standalone API key
   * vault endpoint (such as MathOS or a custom OpenAI-compatible base URL)
   * consumed by OpenCode ACP when no Codex provider entry covers that URL.
   */
  async discoverStandaloneEndpointModels(
    baseUrl: string,
    apiKey: string | undefined,
  ): Promise<CodexProviderCatalogModel[]> {
    const normalizedBase = baseUrl.replace(/\/+$/u, "");
    const cacheKey = normalizeStandaloneEndpointKey(normalizedBase);
    const generation = this.discoveryGeneration;
    const now = this.options.now?.() ?? Date.now();
    const fingerprint = `${cacheKey}\0${hashApiKeyFingerprint(apiKey)}`;
    const current = this.standaloneDiscovery.get(cacheKey);
    if (current && current.fingerprint === fingerprint && (current.promise || current.expiresAt > now)) {
      if (current.promise) await current.promise;
      return this.standaloneDiscovery.get(cacheKey) === current
        ? [...(current.discovery?.models ?? [])]
        : [];
    }
    const state: DiscoveryState = { fingerprint, expiresAt: 0 };
    state.promise = (async () => {
      try {
        const discovery = await this.fetchModels(normalizedBase, apiKey);
        const finishedAt = this.options.now?.() ?? Date.now();
        state.discovery = discovery;
        state.readAt = finishedAt;
        state.expiresAt = finishedAt + DISCOVERY_TTL_MS;
      } catch (error) {
        state.error = redactSecret(errorMessage(error), apiKey);
        state.expiresAt = (this.options.now?.() ?? Date.now()) + DISCOVERY_FAILURE_TTL_MS;
      } finally {
        state.promise = undefined;
      }
    })();
    if (generation === this.discoveryGeneration) {
      this.standaloneDiscovery.set(cacheKey, state);
    }
    await state.promise;
    return this.standaloneDiscovery.get(cacheKey) === state
      ? [...(state.discovery?.models ?? [])]
      : [];
  }

  /** Forget one provider's last read, so the next list reads it again. */
  invalidateProvider(providerId: string): void {
    this.discovery.delete(providerId);
  }

  /** Runtime discovery uses the same bounded, authenticated read as the picker. */
  async resolveRuntimeProvider(
    provider: CodexModelProviderSettings,
    prefetchedKeys?: Readonly<Record<string, string>>,
  ): Promise<CodexModelProviderSettings> {
    let discovery: Discovery | undefined;
    let keysForAttempt = prefetchedKeys;
    while (provider.discoverModels !== false) {
      const generation = this.discoveryGeneration;
      const keys = keysForAttempt ?? await this.options.resolveKeys().catch((): Record<string, string> => ({}));
      keysForAttempt = undefined;
      const state = await this.discover(provider, keys[provider.id], generation);
      if (state && this.discovery.get(provider.id) === state) {
        discovery = state.discovery;
        break;
      }
      // A save or refresh invalidated this read. Join the current discovery
      // while the runtime's endpoint still belongs to the configured provider.
      const current = this.options.resolveProviders().find(({ id }) => id === provider.id);
      if (!current || current.baseUrl !== provider.baseUrl || current.discoverModels === false) break;
    }
    const metadata = new Map((provider.modelMetadata ?? []).map((model) => [model.id, { ...model }]));
    for (const model of discovery?.models ?? []) {
      // Fresh serving limits supersede saved observations. Discovery cannot
      // assert verified search support, so that capability remains separate.
      metadata.set(model.id, { ...model, ...metadata.get(model.id),
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      });
    }
    return { ...provider, modelMetadata: [...metadata.values()] };
  }

  /**
   * Populate cached discovery states for an explicit provider subset using a
   * single `resolveKeys()` read, avoiding per-provider secret-store fanout.
   */
  async discoverProviders(providers: readonly CodexModelProviderSettings[]): Promise<void> {
    const discoverable = providers.filter((provider) => provider.discoverModels !== false);
    if (discoverable.length === 0) return;
    const generation = this.discoveryGeneration;
    const keys = await this.options.resolveKeys().catch((): Record<string, string> => ({}));
    await Promise.all(
      discoverable.map((provider) =>
        this.discover(provider, keys[provider.id], generation).catch(() => undefined)),
    );
  }

  async listModelOptions(): Promise<BackendModelOption[]> {
    const generation = this.discoveryGeneration;
    const providers = filterProvidersForHarness(this.options.resolveProviders(), "codex");
    if (providers.length === 0) return [];
    const keys = await this.options.resolveKeys().catch((): Record<string, string> => ({}));
    const perProvider = await Promise.all(providers.map(async (provider) => {
      const discovered = provider.discoverModels === false
        ? []
        : (await this.discover(provider, keys[provider.id], generation))?.discovery?.models ?? [];
      return providerModelOptions(provider, discovered);
    }));
    return perProvider.flat();
  }

  /**
   * Each Codex-enabled provider's listed models plus those its last successful
   * read of its current base URL found, with each provider's catalog state,
   * from one read of the provider list and without reading any endpoint. A
   * summary published without a Codex model read (before discovery, after a
   * provider change replaced the runtime, or after that read failed) offers
   * these.
   */
  knownCatalog(): { models: BackendModelOption[]; states: CodexModelProviderCatalogState[] } {
    const providers = filterProvidersForHarness(this.options.resolveProviders(), "codex");
    return {
      models: providers.flatMap((provider) =>
        providerModelOptions(provider, this.currentRead(provider)?.discovery?.models ?? [])),
      states: providers.map((provider) => this.catalogState(provider)),
    };
  }

  /**
   * What each Codex-enabled provider's last catalog read found, in configured
   * order. It never reads an endpoint itself; `listModelOptions` does.
   */
  catalogStates(): CodexModelProviderCatalogState[] {
    return filterProvidersForHarness(this.options.resolveProviders(), "codex")
      .map((provider) => this.catalogState(provider));
  }

  /** A synced Outpost may have no ACP probe yet. Project only current
   * declarations and their matching reads, never gateway URLs or keys. */
  openCodeOutpostModels(providers: readonly CodexModelProviderSettings[]): BackendModelOption[] {
    return providers.flatMap((provider) => {
      if (!provider.managedByGateway || !providerRunsOnHarness(provider, "opencode")) return [];
      const discovered = this.currentRead(provider)?.discovery?.models ?? [];
      const ids = new Set([...(provider.models ?? []), ...discovered.map((model) => model.id)]);
      return [...ids].map((id) => ({
        id: provider.id + "/" + id,
        label: id,
        providerId: provider.id,
        providerLabel: provider.name,
      }));
    });
  }

  /**
   * Cached catalog states for an explicit provider list without filtering to
   * Codex-only providers, so OpenCode's summary can read discovery and test
   * observations for OpenCode-only providers too.
   */
  catalogStatesForProviders(
    providers: readonly CodexModelProviderSettings[],
  ): CodexModelProviderCatalogState[] {
    return providers.map((provider) => this.catalogState(provider));
  }

  /**
   * The provider's last read, when it read the provider's current base URL.
   * A read of a base URL the provider no longer has says nothing about it.
   */
  private currentRead(provider: CodexModelProviderSettings): DiscoveryState | undefined {
    if (provider.discoverModels === false) return undefined;
    const state = this.discovery.get(provider.id);
    return state?.fingerprint.startsWith(`${provider.baseUrl}\u0000`) ? state : undefined;
  }

  private catalogState(provider: CodexModelProviderSettings): CodexModelProviderCatalogState {
    const observed = this.testObservations.get(provider.id);
    const harnessFields = observed && observed.baseUrl === provider.baseUrl
      ? {
          harnessSupport: observed.harnessSupport,
          ...(observed.harnessSupportNote ? { harnessSupportNote: observed.harnessSupportNote } : {}),
        }
      : {};
    const base = {
      id: provider.id,
      name: provider.name,
      listedCount: provider.models?.length ?? 0,
      ...harnessFields,
    };
    if (provider.discoverModels === false) return { ...base, status: "off" };
    const state = this.currentRead(provider);
    if (!state) return { ...base, status: "pending" };
    if (state.error !== undefined) return { ...base, status: "unavailable", error: state.error };
    if (!state.discovery) return { ...base, status: "pending" };
    return {
      ...base,
      status: "ready",
      discoveredCount: state.discovery.models.length,
      ...(state.discovery.truncated ? { truncated: true } : {}),
      ...(state.readAt === undefined ? {} : { readAt: state.readAt }),
    };
  }

  private async discover(
    provider: CodexModelProviderSettings,
    apiKey: string | undefined,
    generation: number,
  ): Promise<DiscoveryState | undefined> {
    // Settings can save again while a read waits for its provider keys.
    if (generation !== this.discoveryGeneration) return undefined;
    const now = this.options.now?.() ?? Date.now();
    const gateway = await this.resolveGatewayFor(provider);
    if (generation !== this.discoveryGeneration) return undefined;
    const fingerprint = `${provider.baseUrl}\u0000${apiKey ? "key" : ""}\u0000${gatewayFingerprint(gateway)}`;
    const cached = this.discovery.get(provider.id);
    if (cached?.fingerprint === fingerprint && (cached.promise || cached.expiresAt > now)) {
      if (cached.promise) await cached.promise;
      return this.discovery.get(provider.id) === cached ? cached : undefined;
    }
    const state: DiscoveryState = { fingerprint, expiresAt: 0 };
    state.promise = this.fetchModels(provider.baseUrl, apiKey, gateway)
      .then((discovery) => {
        state.discovery = discovery;
        state.readAt = this.options.now?.() ?? Date.now();
        state.expiresAt = now + DISCOVERY_TTL_MS;
      }, (error: unknown) => {
        // A failed read offers only the listed models, as the picker says.
        state.error = redactSecret(errorMessage(error), apiKey);
        state.expiresAt = now + DISCOVERY_FAILURE_TTL_MS;
      })
      .finally(() => {
        state.promise = undefined;
      });
    this.discovery.set(provider.id, state);
    await state.promise;
    return this.discovery.get(provider.id) === state ? state : undefined;
  }

  private async resolveGatewayFor(
    provider: CodexModelProviderSettings,
  ): Promise<CodexProviderGatewayRequest | undefined> {
    if (!provider.headers?.length && !provider.queryParams?.length) return undefined;
    try {
      return await this.options.resolveGateway?.(provider);
    } catch {
      // A key that cannot be read leaves its header out, as Codex would.
      return undefined;
    }
  }

  private async fetchModels(
    baseUrl: string,
    apiKey: string | undefined,
    gateway?: CodexProviderGatewayRequest,
  ): Promise<Discovery> {
    const models: CodexProviderCatalogModel[] = [];
    const seen = new Set<string>();
    let after: string | undefined;
    let pages = 0;
    for (;;) {
      pages += 1;
      const url = after ? `${baseUrl}/models?after=${encodeURIComponent(after)}` : `${baseUrl}/models`;
      const body = await this.requestJson(url, { method: "GET" }, apiKey, MAX_MODELS_RESPONSE_BYTES, gateway);
      const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
      const data = Array.isArray(record?.data) ? record.data : Array.isArray(body) ? body : [];
      let added = 0;
      let lastId: string | undefined;
      for (const entry of data) {
        const item = entry && typeof entry === "object" ? entry as Record<string, unknown> : undefined;
        const id = typeof item?.id === "string" ? item.id.trim() : "";
        if (id) lastId = id;
        const model = parseCodexProviderCatalogModel(entry);
        if (!model || seen.has(model.id)) continue;
        if (models.length >= MAX_DISCOVERED_MODELS) return { models, truncated: true, pages };
        seen.add(model.id);
        models.push(model);
        added += 1;
      }
      const hasMore = record?.has_more === true;
      const next = typeof record?.last_id === "string" && record.last_id ? record.last_id : lastId;
      // A page that adds nothing new, or names the cursor it was asked for,
      // would loop. Stop there and keep what was read.
      if (!hasMore || !next || added === 0 || next === after) return { models, truncated: false, pages };
      if (models.length >= MAX_DISCOVERED_MODELS || pages >= MAX_MODEL_PAGES) {
        return { models, truncated: true, pages };
      }
      after = next;
    }
  }

  /**
   * Check a provider before Codex reconnects to it. Sends one `GET /models`
   * and, when a model is known, one short `POST /responses`, which the
   * provider may bill.
   */
  async test(
    provider: CodexModelProviderSettings,
    apiKey: string | undefined,
  ): Promise<CodexModelProviderTestResult> {
    const startedAt = this.options.now?.() ?? Date.now();
    const gateway = await this.resolveGatewayFor(provider);
    let models: CodexProviderCatalogModel[] = [];
    let modelPages: Pick<Discovery, "pages" | "truncated"> | undefined;
    let modelsError: string | undefined;
    try {
      const discovery = await this.fetchModels(provider.baseUrl, apiKey, gateway);
      models = discovery.models;
      modelPages = { pages: discovery.pages, truncated: discovery.truncated };
    } catch (error) {
      modelsError = redactSecret(formatProviderConnectionError(errorMessage(error), provider.baseUrl), apiKey);
    }
    const reachedAfterMs = (this.options.now?.() ?? Date.now()) - startedAt;
    const probeModel = provider.models?.[0] ?? models[0]?.id;
    if (!probeModel) {
      const skippedMessage = "No model to try. List one, or let the endpoint list its models.";
      return {
        models: modelsTestResult(models, modelPages, modelsError),
        responses: { ok: false, skipped: true, error: skippedMessage },
        chatCompletions: { ok: false, skipped: true, error: skippedMessage },
        latencyMs: reachedAfterMs,
      };
    }
    let responsesError: string | undefined;
    let discovery: CodexModelProviderTestResult["discovery"];
    let portableDiscovery: CodexModelProviderTestResult["portableDiscovery"];
    const effort = models.find((model) => model.id === probeModel)?.reasoningEfforts?.[0]
      ?? provider.modelMetadata?.find((model) => model.id === probeModel)?.reasoningEfforts?.[0];
    let runtime: Awaited<ReturnType<typeof prepareBonsaiRuntime>> | undefined;
    try {
      if (provider.compatibility === "bonsai") {
        runtime = await (this.options.prepareCompatibility ?? prepareBonsaiRuntime)(provider, apiKey);
      }
      const response = await this.requestJson(`${runtime?.baseUrl ?? provider.baseUrl}/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: probeModel,
          ...(effort ? { reasoning: { effort } } : {}),
          instructions: "You are checking compatibility with a coding assistant. Reply with OK.",
          input: [
            { role: "developer", content: "Do not call tools for this check." },
            { role: "user", content: "Reply with OK." },
          ],
          tools: [{
            type: "namespace",
            name: "compatibility_check",
            description: "Tools exposed by the coding assistant.",
            tools: [{
              type: "function",
              name: "check",
              description: "A compatibility check; do not call it.",
              parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
              strict: true,
            }],
          }],
          max_output_tokens: 256,
          store: false,
        }),
      }, apiKey, MAX_RESPONSE_BYTES, runtime ? undefined : gateway);
      if (!hasCompletedTextResponse(response)) {
        throw new Error("The endpoint did not return a completed text response. Compatibility with Codex was not confirmed.");
      }
      let requests = 0;
      try {
        await verifyProviderToolDiscovery(probeModel, async (body) => {
          requests += 1;
          return await this.requestJson(`${runtime?.baseUrl ?? provider.baseUrl}/responses`, {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
          }, apiKey, MAX_RESPONSE_BYTES, runtime ? undefined : gateway);
        }, effort);
        discovery = { ok: true, model: probeModel, requests };
      } catch (error) {
        discovery = { ok: false, model: probeModel, requests, error: redactSecret(errorMessage(error), apiKey) };
      }
    } catch (error) {
      responsesError = redactSecret(formatProviderConnectionError(errorMessage(error), provider.baseUrl), apiKey);
    } finally {
      await runtime?.close();
    }
    const chatStartedAt = this.options.now?.() ?? Date.now();
    let chatCompletions: CodexModelProviderTestResult["chatCompletions"];
    try {
      const chatResponse = await this.requestJson(`${provider.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: probeModel,
          messages: [
            { role: "system", content: "Do not call tools for this check. Reply with OK." },
            { role: "user", content: "Reply with OK." },
          ],
          tools: [{
            type: "function",
            function: {
              name: "compatibility_check",
              description: "A compatibility check; do not call it.",
              parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
            },
          }],
          max_tokens: 16,
          stream: false,
        }),
      }, apiKey, MAX_RESPONSE_BYTES, gateway);
      const chatParsed = parseChatCompletionsProbeResponse(chatResponse);
      if (!chatParsed.ok) {
        throw new Error("The endpoint did not return a chat completions choice.");
      }
      const chatLatencyMs = Math.max(0, (this.options.now?.() ?? Date.now()) - chatStartedAt);
      chatCompletions = {
        ok: true,
        model: probeModel,
        ...(chatParsed.reasoningContent ? { reasoningContent: true } : {}),
        latencyMs: chatLatencyMs,
      };
    } catch (error) {
      const chatLatencyMs = Math.max(0, (this.options.now?.() ?? Date.now()) - chatStartedAt);
      chatCompletions = {
        ok: false,
        model: probeModel,
        latencyMs: chatLatencyMs,
        error: redactSecret(formatProviderConnectionError(errorMessage(error), provider.baseUrl), apiKey),
      };
    }
    const runsOnCodex = providerRunsOnHarness(provider, "codex");
    const autoVerifyPortable = runsOnCodex
      && !responsesError
      && discovery?.ok !== true
      && provider.compatibility !== "bonsai"
      && Boolean(this.options.verifyPortable);
    if (runsOnCodex && (provider.toolDiscovery === "portable" || autoVerifyPortable)) {
      try {
        if (!this.options.verifyPortable) throw new Error("Portable discovery testing is unavailable on this instance.");
        const discoveredModel = models.find((model) => model.id === probeModel);
        const savedModel = provider.modelMetadata?.find((model) => model.id === probeModel);
        const checked = await this.options.verifyPortable({
          ...provider,
          models: [probeModel],
          modelMetadata: [{
            ...discoveredModel,
            ...savedModel,
            ...(discoveredModel?.contextWindow === undefined ? {} : { contextWindow: discoveredModel.contextWindow }),
            id: probeModel,
          }],
        }, apiKey);
        portableDiscovery = { ok: true, model: probeModel, ...checked };
      } catch (error) {
        portableDiscovery = { ok: false, model: probeModel, requests: 0, error: redactSecret(errorMessage(error), apiKey) };
      }
    }
    const result: CodexModelProviderTestResult = {
      models: modelsTestResult(models, modelPages, modelsError),
      responses: { ok: !responsesError, model: probeModel, ...(responsesError ? { error: responsesError } : {}) },
      chatCompletions,
      ...(discovery ? { discovery } : {}),
      ...(portableDiscovery ? { portableDiscovery } : {}),
      latencyMs: reachedAfterMs,
    };
    const verdict = evaluateCodexModelProviderTestVerdict(result, provider.name);
    if (verdict.kind === "both" || verdict.kind === "codex-only" || verdict.kind === "opencode-only") {
      const note = verdict.kind === "opencode-only" && responsesError
        ? `/responses answered ${responsesError} at the last test`
        : verdict.kind === "codex-only" && chatCompletions?.error
          ? `/chat/completions answered ${chatCompletions.error} at the last test`
          : undefined;
      this.testObservations.delete(provider.id);
      this.testObservations.set(provider.id, {
        baseUrl: provider.baseUrl,
        harnessSupport: verdict.kind,
        ...(note ? { harnessSupportNote: note } : {}),
      });
      while (this.testObservations.size > MAX_TEST_OBSERVATIONS) {
        const oldest = this.testObservations.keys().next().value;
        if (oldest === undefined) break;
        this.testObservations.delete(oldest);
      }
    } else {
      this.testObservations.delete(provider.id);
    }
    return result;
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    apiKey: string | undefined,
    maxBytes = MAX_RESPONSE_BYTES,
    gateway?: CodexProviderGatewayRequest,
  ): Promise<unknown> {
    const fetchImpl = this.options.fetch ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(withCodexProviderQueryParams(url, gateway?.query ?? []), {
        ...init,
        redirect: "error",
        signal: controller.signal,
        headers: {
          accept: "application/json",
          // With its own key, the provider's Authorization is that key; a
          // gateway Authorization would be merged into the same header.
          ...Object.fromEntries(Object.entries(gateway?.headers ?? {})
            .filter(([name]) => !apiKey || !isCodexProviderAuthorizationHeader({ name }))),
          ...(init.headers as Record<string, string> | undefined),
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
      });
      const text = await readBoundedText(response, maxBytes);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}${describeErrorBody(text)}`);
      }
      return text ? JSON.parse(text) as unknown : undefined;
    } catch (error) {
      // A gateway can echo a request header into its error body.
      throw redactGatewayValues(error, gateway);
    } finally {
      clearTimeout(timer);
    }
  }
}

function modelsTestResult(
  models: CodexProviderCatalogModel[],
  pages: Pick<Discovery, "pages" | "truncated"> | undefined,
  error: string | undefined,
): CodexModelProviderTestResult["models"] {
  return {
    ok: !error,
    count: models.length,
    ...(pages && pages.pages > 1 ? { pages: pages.pages } : {}),
    ...(pages?.truncated ? { truncated: true } : {}),
    ...(error ? { error } : { items: models }),
  };
}

function parseChatCompletionsProbeResponse(value: unknown): {
  ok: boolean;
  reasoningContent: boolean;
} {
  if (!value || typeof value !== "object") return { ok: false, reasoningContent: false };
  const record = value as { choices?: unknown };
  if (!Array.isArray(record.choices) || record.choices.length === 0) {
    return { ok: false, reasoningContent: false };
  }
  const first = record.choices[0];
  if (!first || typeof first !== "object") return { ok: false, reasoningContent: false };
  const message = (first as { message?: unknown }).message;
  if (!message || typeof message !== "object") return { ok: false, reasoningContent: false };
  const msg = message as { role?: unknown; content?: unknown; reasoning_content?: unknown; tool_calls?: unknown };
  const hasContent = typeof msg.content === "string" && msg.content.trim().length > 0;
  const hasReasoning = typeof msg.reasoning_content === "string" && msg.reasoning_content.trim().length > 0;
  const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
  // A reasoning model can spend the probe's 16 tokens on hidden reasoning and
  // stop at `finish_reason: "length"` with `content: null`. That is still a
  // chat completion OpenCode can run, so an assistant message counts.
  const isAssistantMessage = msg.role === "assistant" || msg.content === null || msg.content === "";
  return {
    ok: hasContent || hasReasoning || hasToolCalls || isAssistantMessage,
    reasoningContent: hasReasoning,
  };
}

function hasCompletedTextResponse(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const response = value as { status?: unknown; output?: unknown };
  if (response.status !== "completed" || !Array.isArray(response.output)) return false;
  return response.output.some((item: unknown) => {
    if (!item || typeof item !== "object") return false;
    const message = item as { type?: unknown; content?: unknown };
    return message.type === "message" && Array.isArray(message.content)
      && message.content.some((part: unknown) => {
        if (!part || typeof part !== "object") return false;
        const text = part as { type?: unknown; text?: unknown };
        return text.type === "output_text" && typeof text.text === "string" && Boolean(text.text.trim());
      });
  });
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const tooLarge = `The response was larger than ${maxBytes / (1024 * 1024)} MiB.`;
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > maxBytes) throw new Error(tooLarge);
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(tooLarge);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function describeErrorBody(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const message = typeof body.error === "string"
      ? body.error
      : typeof body.error?.message === "string" ? body.error.message
      : typeof body.message === "string" ? body.message : undefined;
    return message ? `: ${message.slice(0, 200)}` : "";
  } catch {
    return "";
  }
}

/** A word of error text, masking characters and ellipses included. */
const ERROR_TEXT_TOKEN = /[\p{L}\p{N}_*.\u2026-]+/gu;

/** Names only: a header value never enters the cache key or a log. */
function gatewayFingerprint(gateway: CodexProviderGatewayRequest | undefined): string {
  if (!gateway) return "";
  return [
    ...Object.keys(gateway.headers).sort().map((name) => `h:${name}`),
    ...gateway.query.map(([name, value]) => `q:${name}=${value}`),
  ].join("\u0001");
}

/**
 * A gateway can echo a request header into its error body. Every header
 * value is removed whole; a credential header's credential, without its auth
 * scheme, is also removed in every form `redactSecret` catches for a key.
 */
function redactGatewayValues(error: unknown, gateway: CodexProviderGatewayRequest | undefined): unknown {
  if (!gateway || !(error instanceof Error)) return error;
  let message = error.message;
  for (const [name, value] of Object.entries(gateway.headers)) {
    if (value.length >= 4) message = message.split(value).join("[redacted]");
    if (looksLikeCredential(name, value)) {
      const credential = value.slice(codexProviderHeaderAuthScheme(value)?.length ?? 0).trim();
      message = redactKeyRuns(message, credential, "[redacted]");
    }
  }
  return message === error.message ? error : new Error(message);
}

/** Every word of `text` that holds any 4-character run of `key` becomes `mark`. */
function redactKeyRuns(text: string, key: string, mark: string): string {
  if (key.length < 4) return text;
  const runs = new Set(Array.from({ length: key.length - 3 }, (_, index) => key.slice(index, index + 4)));
  return text.split(key).join(mark).replace(ERROR_TEXT_TOKEN, (word) => {
    for (let index = 0; index + 4 <= word.length; index += 1) {
      if (runs.has(word.slice(index, index + 4))) return mark;
    }
    return word;
  });
}

/**
 * An endpoint's error text can quote the key it was sent: whole, cut short,
 * or masked (`abcd****wxyz`, `...wxyz9`). Before the text reaches a window,
 * a peer or a log, every word that holds any 4-character run of the key
 * becomes `[key]`, as does any word shaped like an API key.
 */
function redactSecret(text: string, apiKey: string | undefined): string {
  let redacted = apiKey ? redactKeyRuns(text, apiKey, "[key]") : text;
  redacted = redacted.replace(/\b(?:sk|pk|rk|key)-[A-Za-z0-9_*.-]{6,}/gu, "[key]");
  return redacted.slice(0, MAX_ERROR_LENGTH);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.name === "AbortError") return "The endpoint did not answer within 8 seconds.";
  return error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
}
