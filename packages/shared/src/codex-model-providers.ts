/**
 * Model providers that Codex runs threads on besides its default provider.
 *
 * A provider is an OpenAI Responses-compatible endpoint (Refuseless, a second
 * OpenAI API key, a local llama.cpp server). PwrAgent gives it to a
 * Codex App Server as a `model_providers.<id>` table and pins a thread to it
 * with `thread/start.modelProvider`. Codex then reports `Thread.modelProvider`
 * on every read.
 * Configured providers use independent clients/processes so their model
 * catalogs and context budgets stay off the default provider.
 *
 * Every PwrAgent surface names one of these models with a qualified id,
 * `@<provider>/<model>`. Codex model ids never start with `@`, so the prefix
 * cannot collide with an id Codex reports itself. The Codex adapter strips the
 * prefix before a request and adds it back to what Codex reports.
 */

import type { ThreadPricingSnapshot, ThreadUsageLineRecord } from "./token-usage-pricing";
import { estimateTokenUsageCost } from "./token-usage-pricing";
import { OPENROUTER_ASSUMED_PRICING_CATALOG_ID } from "./openrouter-assumed-pricing";
import { isValidApiKeyId } from "./api-keys";
import { findOfferedModelOption } from "./model-context-variant";
import { formatOpenCodeProviderLabel, openCodeProviderIdOfModel } from "./opencode-providers";
import {
  CODEX_PROVIDER_AUTHORIZATION_CLASH_MESSAGE,
  codexProviderEnvHttpHeaders,
  codexProviderHeaderEnvNames,
  findCodexProviderAuthorizationHeader,
  isCodexProviderAuthorizationHeader,
  tomlInlineStringTable,
  validateCodexProviderHeaders,
  validateCodexProviderQueryParams,
  type CodexProviderHeader,
  type CodexProviderQueryParam,
} from "./codex-provider-gateway";

// This package compiles without DOM or Node types. Every runtime it ships to
// (Electron main, renderer, Node tests) has the WHATWG URL global.
type ParsedUrl = {
  protocol: string;
  hostname: string;
  username: string;
  password: string;
  search: string;
  hash: string;
  toString(): string;
};
declare const URL: new (input: string) => ParsedUrl;

export type CodexModelProviderRate = {
  /** Exact upstream model id, without the `@provider/` prefix. */
  model: string;
  /** USD per 1M uncached input tokens. */
  inputPerMillion?: number;
  /** USD per 1M output tokens, reasoning included. */
  outputPerMillion?: number;
  /** USD per 1M cached input tokens. Falls back to the input rate. */
  cachedInputPerMillion?: number;
};

export const MODEL_PROVIDER_HARNESSES = ["codex", "opencode"] as const;
export type ModelProviderHarness = (typeof MODEL_PROVIDER_HARNESSES)[number];
export const DEFAULT_MODEL_PROVIDER_HARNESSES: readonly ModelProviderHarness[] = [
  "codex",
  "opencode",
];

export type CodexModelProviderSettings = {
  /** Codex `model_providers` key and model-id prefix. */
  id: string;
  /** Display name, such as `Refuseless`. */
  name: string;
  /** Responses API base URL, such as `https://api.example.com/v1`. */
  baseUrl: string;
  managedByGateway?: string;
  /** Model ids served by the endpoint. Merged with discovered ones. */
  models?: string[];
  /** Read `GET {baseUrl}/models` for more model ids. Defaults to true. */
  discoverModels?: boolean;
  /** Declared to cost nothing, as for a local server. Overrides rates. */
  local?: boolean;
  rates?: CodexModelProviderRate[];
  /** A dedicated Codex process with the local Bonsai Responses bridge and limits. */
  compatibility?: "bonsai";
  /** Optional user-authored catalog template; never a Codex session or database. */
  catalogPath?: string;
  /** Provider-scoped execution metadata saved by the explicit connection test. */
  modelMetadata?: CodexProviderCatalogModel[];
  /** Explicit ordinary-function transport for Codex-owned nested discovery. */
  toolDiscovery?: "portable";
  /** Optional provider-wide execution budget; never increases a discovered serving limit. */
  contextWindowCap?: number;
  /** Optional named API key id from `[[api_keys.keys]]`. */
  apiKeyId?: string;
  /**
   * Optional list of harnesses that expose and run this provider. Omitted
   * defaults to `["codex", "opencode"]` for backwards compatibility.
   */
  harnesses?: ModelProviderHarness[];
  /**
   * Gateway headers Codex sends with every request to this provider. Values
   * reach Codex through the App Server's environment, never its arguments.
   */
  headers?: CodexProviderHeader[];
  /** Gateway query parameters Codex adds to every request URL. Not secret. */
  queryParams?: CodexProviderQueryParam[];
};

export function isModelProviderHarness(value: unknown): value is ModelProviderHarness {
  return value === "codex" || value === "opencode";
}

/**
 * Effective harnesses for a configured model provider. Omitted `harnesses`
 * defaults to `["codex", "opencode"]` so configs saved before Phase 2 keep
 * exposing every provider on both harnesses.
 */
export function resolveModelProviderHarnesses(
  provider: Pick<CodexModelProviderSettings, "harnesses">,
): ModelProviderHarness[] {
  if (!provider.harnesses || provider.harnesses.length === 0) {
    return [...DEFAULT_MODEL_PROVIDER_HARNESSES];
  }
  const selected = new Set(provider.harnesses.filter(isModelProviderHarness));
  if (selected.size === 0) {
    return [...DEFAULT_MODEL_PROVIDER_HARNESSES];
  }
  return MODEL_PROVIDER_HARNESSES.filter((harness) => selected.has(harness));
}

export function providerRunsOnHarness(
  provider: Pick<CodexModelProviderSettings, "harnesses">,
  harness: ModelProviderHarness,
): boolean {
  return resolveModelProviderHarnesses(provider).includes(harness);
}

export function filterProvidersForHarness<T extends Pick<CodexModelProviderSettings, "harnesses">>(
  providers: readonly T[],
  harness: ModelProviderHarness,
): T[] {
  return providers.filter((provider) => providerRunsOnHarness(provider, harness));
}

/** Settings snapshot form: whether a key is stored, never the key. */
export type DesktopCodexModelProvider = CodexModelProviderSettings & {
  hasApiKey: boolean;
};

/** One model a provider's `GET /models` listed. */
export type CodexProviderCatalogModel = {
  /** The upstream id, without the `@provider/` prefix. */
  id: string;
  label?: string;
  /**
   * The effort levels the endpoint names for this model, lowest first. A
   * thinking switch (`on`/`off`) is not an effort level and is left out.
   */
  reasoningEfforts?: string[];
  /** Set only when it is one of `reasoningEfforts`. */
  defaultReasoningEffort?: string;
  /** From `input_modalities`; absent when the endpoint did not say. */
  supportsImage?: boolean;
  supportsAudio?: boolean;
  /** Active serving limit declared by the endpoint; absent when unknown. Never training capacity. */
  contextWindow?: number;
  /** Enabled only by a complete discovery test or explicit configuration. */
  supportsSearchTool?: boolean;
  /** Verified portable transport, independently of native Responses search. */
  supportsPortableDiscovery?: boolean;
};

/** What Settings shows after Test connection. */
export type CodexModelProviderTestResult = {
  /** `GET /models`, every page of it. */
  models: {
    ok: boolean;
    count: number;
    /** Pages read when the endpoint paginates. */
    pages?: number;
    /** The endpoint lists more models than PwrAgent loads. */
    truncated?: boolean;
    error?: string;
    /** The models the read found, for the provider form's model table. */
    items?: CodexProviderCatalogModel[];
  };
  /** A completed text response to a short request with instructions and namespaced tools. */
  responses: { ok: boolean; model?: string; skipped?: boolean; error?: string };
  /** One non-streamed `POST /chat/completions` probe with a trivial tool (used by OpenCode). */
  chatCompletions?: {
    ok: boolean;
    model?: string;
    reasoningContent?: boolean;
    latencyMs?: number;
    skipped?: boolean;
    error?: string;
  };
  discovery?: { ok: boolean; model: string; requests: number; error?: string };
  portableDiscovery?: { ok: boolean; model: string; requests: number; error?: string; initialToolBytes?: number; initialRequestBytes?: number };
  latencyMs?: number;
};

export type CodexModelProviderHarnessVerdictKind =
  | "both"
  | "opencode-only"
  | "codex-only"
  | "neither"
  | "skipped";

export type CodexModelProviderHarnessVerdict = {
  kind: CodexModelProviderHarnessVerdictKind;
  tone: "ok" | "warning" | "error";
  /** Chip label when at least one harness passed (`Codex + OpenCode`, `OpenCode only`, `Codex only`). */
  chipLabel?: string;
  /** One-sentence verdict shown under the connection test lines. */
  text: string;
};

/**
 * Pure oracle mapping a connection test's `/responses` and `/chat/completions`
 * results to the harness compatibility verdict shown in Settings.
 */
export function evaluateCodexModelProviderTestVerdict(
  result: Pick<CodexModelProviderTestResult, "responses" | "chatCompletions">,
  providerName?: string,
): CodexModelProviderHarnessVerdict {
  const responses = result.responses;
  const chat = result.chatCompletions;
  if (responses.skipped && (!chat || chat.skipped)) {
    return {
      kind: "skipped",
      tone: "warning",
      text: "No model to test yet. List one, or let the endpoint list its models.",
    };
  }
  const responsesOk = responses.ok === true;
  const chatOk = chat?.ok === true;
  if (responsesOk && chatOk) {
    return {
      kind: "both",
      tone: "ok",
      chipLabel: "Codex + OpenCode",
      text: "Works on Codex and OpenCode.",
    };
  }
  if (!responsesOk && chatOk) {
    const trimmed = providerName?.trim();
    const ocName = trimmed ? formatOpenCodeProviderLabel(trimmed) : undefined;
    return {
      kind: "opencode-only",
      tone: "ok",
      chipLabel: "OpenCode only",
      text: ocName
        ? `Works on OpenCode as ${ocName}. Codex can use it once the endpoint serves /responses.`
        : "Works on OpenCode. Codex can use it once the endpoint serves /responses.",
    };
  }
  if (responsesOk && !chatOk) {
    return {
      kind: "codex-only",
      tone: "ok",
      chipLabel: "Codex only",
      text: chat
        ? "Works on Codex. OpenCode needs /chat/completions."
        : "Works on Codex.",
    };
  }
  const reason = (responses.error ?? chat?.error ?? "Check the base URL and API key.").replace(/\s+$/u, "");
  return {
    kind: "neither",
    tone: "error",
    text: `Neither harness can use it: ${reason}`,
  };
}

/**
 * Suggested `harnesses` pre-fill from a connection test verdict, or `undefined`
 * when the test was skipped or neither harness succeeded.
 */
export function suggestedHarnessesFromTestVerdict(
  verdict: Pick<CodexModelProviderHarnessVerdict, "kind">,
): ModelProviderHarness[] | undefined {
  if (verdict.kind === "both") return ["codex", "opencode"];
  if (verdict.kind === "codex-only") return ["codex"];
  if (verdict.kind === "opencode-only") return ["opencode"];
  return undefined;
}

/**
 * Map raw HTTP / network failures from provider connection checks to clear,
 * actionable user wording while preserving `HTTP <code>` prefixes for
 * structured status checks.
 */
export function formatProviderConnectionError(rawError: string, baseUrl: string): string {
  const trimmed = rawError.trim();
  if (!trimmed) return "Connection check failed.";
  const statusMatch = /^HTTP\s+(\d{3})(?::\s*(.*))?$/iu.exec(trimmed);
  if (statusMatch) {
    const code = Number(statusMatch[1]);
    const detail = statusMatch[2]?.trim();
    if (code === 401 || code === 403) {
      return detail
        ? `HTTP ${code}: rejected the API key (${detail})`
        : `HTTP ${code}: rejected the API key.`;
    }
    if (code === 429) {
      return detail
        ? `HTTP 429: is rate-limiting requests (${detail})`
        : "HTTP 429: is rate-limiting requests.";
    }
    return trimmed;
  }
  if (/redirect/iu.test(trimmed)) {
    return "The endpoint tried to redirect. PwrAgent refuses redirects so your API key is never sent to another host.";
  }
  if (
    /^fetch failed\b|\bdid not answer\b|\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT)\b/iu.test(trimmed)
  ) {
    let host = baseUrl;
    try {
      host = new URL(baseUrl).hostname || baseUrl;
    } catch {
      host = baseUrl;
    }
    return `Couldn't reach ${host}. Check the base URL and your connection.`;
  }
  return trimmed;
}

/** A Codex `config.toml` that an import candidate or skip came from. */
export type CodexModelProviderImportSource = {
  /** The Codex auth profile's display name, or `Codex home`. */
  label: string;
  configPath: string;
};

/**
 * A `model_providers` table in a Codex config file that Settings can turn
 * into a provider. It carries no key material: a file's key, token, and any
 * header or query value that looks like a credential are never read into it.
 */
export type CodexModelProviderImportCandidate = {
  /** The table's key in `model_providers`, such as `bonsai`. */
  sourceId: string;
  name: string;
  baseUrl: string;
  /** The `model` a profile sets for this provider, when any does. */
  models: string[];
  /** The base URL is loopback, so the server runs on this machine. */
  local: boolean;
  /** The file sends a key, so the form asks for one. */
  needsApiKey: boolean;
  /** The `env_key` variable the file names. A name, never its value. */
  apiKeyEnv?: string;
  /** What the import changed or left behind, such as a header value it did not copy. */
  notes: string[];
  sources: CodexModelProviderImportSource[];
  compatibility?: "bonsai";
  catalogPath?: string;
  /**
   * Gateway headers. An `env_http_headers` entry comes across exactly; an
   * `http_headers` value is copied only when it does not look like a
   * credential, and otherwise comes across by name as an `apiKey` header
   * with no key chosen.
   */
  headers?: CodexProviderHeader[];
  /** Query parameters whose name and value do not look like a credential. */
  queryParams?: CodexProviderQueryParam[];
};

/** A provider, or a whole file, that cannot be imported, and why. */
export type CodexModelProviderImportSkip = {
  /** Absent when the whole file could not be read. */
  sourceId?: string;
  name?: string;
  /** Normalized endpoint when omitted compatibility settings block import. */
  baseUrl?: string;
  reason: string;
  sources: CodexModelProviderImportSource[];
};

export type CodexModelProviderImportScan = {
  candidates: CodexModelProviderImportCandidate[];
  skipped: CodexModelProviderImportSkip[];
};

export const CODEX_MODEL_PROVIDER_LIMIT = 16;
export const CODEX_MODEL_PROVIDER_MODEL_LIMIT = 64;

/** Coordinated llama.cpp launcher alias; protocol identity stays exact. */
export const BONSAI_2_27B_MODEL_ID = "bonsai2-27b";
export const BONSAI_2_27B_DISPLAY_NAME = "PrismML Bonsai 2 27B";

/** Ledger provider ids and Codex built-in provider ids a provider cannot take. */
export const RESERVED_CODEX_MODEL_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "openai",
  "anthropic",
  "amazon-bedrock",
  "azure",
  "codex",
  "default",
  "google",
  "local",
  "lmstudio",
  "ollama",
  "oss",
  "qwen",
  "xai",
]);

const PROVIDER_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const QUALIFIED_MODEL_ID = /^@([a-z][a-z0-9_-]{0,31})\/(.+)$/s;
const MAX_MODEL_ID_LENGTH = 256;
const MAX_RATE_PER_MILLION = 10_000;

export function isValidCodexModelProviderId(value: string): boolean {
  return PROVIDER_ID.test(value) && !RESERVED_CODEX_MODEL_PROVIDER_IDS.has(value);
}

/**
 * A valid provider id built from `base`, such as a Codex `model_providers`
 * key, that is not reserved and not in `taken`. A clash gets a `-2`, `-3`, …
 * suffix. Returns `provider` when `base` has no usable letters.
 */
export function suggestCodexModelProviderId(base: string, taken: ReadonlySet<string>): string {
  const stem = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^[^a-z]+/u, "")
    .replace(/-+$/u, "")
    .slice(0, 32)
    .replace(/-+$/u, "") || "provider";
  const free = (id: string) => isValidCodexModelProviderId(id) && !taken.has(id);
  if (free(stem)) return stem;
  for (let suffix = 2; ; suffix += 1) {
    const tail = `-${suffix}`;
    const id = `${stem.slice(0, 32 - tail.length).replace(/-+$/u, "")}${tail}`;
    if (free(id)) return id;
  }
}

/**
 * Whether a base URL names this machine: `localhost`, a `*.localhost` name,
 * `127.0.0.0/8` or `::1`. Such a server costs nothing per token.
 */
export function isLoopbackCodexBaseUrl(baseUrl: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  const host = hostname.replace(/^\[(.*)\]$/u, "$1");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  // `::1`, and `::ffff:127.x.y.z`, which URL writes as `::ffff:7fxx:yyyy`.
  if (host === "::1" || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/u.test(host)) return true;
  const ipv4 = /^(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.exec(host);
  return ipv4?.[1] === "127";
}

export function formatCodexProviderModelId(providerId: string, model: string): string {
  return `@${providerId}/${model}`;
}

/**
 * Split a model id PwrAgent surfaces carry. An unqualified id belongs to
 * Codex's default provider and comes back as `{ model }`.
 */
export function parseCodexProviderModelId(value: string): {
  providerId?: string;
  model: string;
} {
  const match = QUALIFIED_MODEL_ID.exec(value);
  return match ? { providerId: match[1], model: match[2] } : { model: value };
}

export function codexProviderIdOfModel(value: string | undefined): string | undefined {
  return value ? parseCodexProviderModelId(value).providerId : undefined;
}

/**
 * The environment variable that carries a provider's API key into Codex.
 * Codex reads it for its own requests. Its shell environment policy passes
 * `*KEY*` variables to commands by default, so
 * `buildCodexModelProviderShellEnvOverrides` blanks it for them.
 */
export function codexModelProviderApiKeyEnv(providerId: string): string {
  return `PWRAGENT_CODEX_PROVIDER_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

/** A trimmed upstream model id a provider may list. */
export function isValidCodexProviderModelId(model: string): boolean {
  return Boolean(model)
    && model.length <= MAX_MODEL_ID_LENGTH
    && !/[\0\r\n]/.test(model)
    && !model.startsWith("@");
}

function validateModelId(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string.`);
  const model = value.trim();
  if (!isValidCodexProviderModelId(model)) {
    throw new Error(`${field} must be a nonempty model id that does not start with @.`);
  }
  return model;
}

function validateRate(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_RATE_PER_MILLION) {
    throw new Error(`${field} must be a number from 0 to ${MAX_RATE_PER_MILLION}.`);
  }
  return value;
}

/** Throws on anything Codex or the ledger could misread. */
export function validateCodexBaseUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("A model provider needs a base URL.");
  }
  let url: ParsedUrl;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("The base URL is not a valid URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("The base URL must use http or https.");
  }
  if (url.username || url.password) {
    throw new Error("Put the API key in the key field, not in the base URL.");
  }
  if (url.search || url.hash) {
    throw new Error("The base URL cannot have a query string or fragment.");
  }
  return url.toString().replace(/\/+$/, "");
}

export function validateCodexModelProviders(value: unknown): CodexModelProviderSettings[] {
  if (!Array.isArray(value) || value.length > CODEX_MODEL_PROVIDER_LIMIT) {
    throw new Error(`models.codex.providers must be a list of at most ${CODEX_MODEL_PROVIDER_LIMIT} providers.`);
  }
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const entry = raw && typeof raw === "object" ? raw as Record<string, unknown> : undefined;
    const label = `models.codex.providers[${index}]`;
    if (!entry) throw new Error(`${label} must be a table.`);
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!isValidCodexModelProviderId(id)) {
      throw new Error(`${label}.id must be lowercase letters, digits, _ or -, start with a letter, and not be a reserved provider id.`);
    }
    if (seen.has(id)) throw new Error(`${label}.id "${id}" is used twice.`);
    seen.add(id);
    const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim().slice(0, 60) : id;
    const baseUrl = validateCodexBaseUrl(entry.baseUrl);
    const models = entry.models === undefined
      ? undefined
      : Array.isArray(entry.models) && entry.models.length <= CODEX_MODEL_PROVIDER_MODEL_LIMIT
        ? [...new Set(entry.models.map((model, modelIndex) =>
            validateModelId(model, `${label}.models[${modelIndex}]`)))]
        : (() => {
            throw new Error(`${label}.models must be a list of at most ${CODEX_MODEL_PROVIDER_MODEL_LIMIT} ids.`);
          })();
    const rates = entry.rates === undefined
      ? undefined
      : Array.isArray(entry.rates) && entry.rates.length <= CODEX_MODEL_PROVIDER_MODEL_LIMIT
        ? entry.rates.map((rawRate, rateIndex): CodexModelProviderRate => {
            const rate = rawRate && typeof rawRate === "object" ? rawRate as Record<string, unknown> : {};
            const field = `${label}.rates[${rateIndex}]`;
            const inputPerMillion = validateRate(rate.inputPerMillion, `${field}.input`);
            const outputPerMillion = validateRate(rate.outputPerMillion, `${field}.output`);
            const cachedInputPerMillion = validateRate(rate.cachedInputPerMillion, `${field}.cached_input`);
            return {
              model: validateModelId(rate.model, `${field}.model`),
              ...(inputPerMillion === undefined ? {} : { inputPerMillion }),
              ...(outputPerMillion === undefined ? {} : { outputPerMillion }),
              ...(cachedInputPerMillion === undefined ? {} : { cachedInputPerMillion }),
            };
          })
        : (() => {
            throw new Error(`${label}.rates must be a list of at most ${CODEX_MODEL_PROVIDER_MODEL_LIMIT} rates.`);
          })();
    if (entry.compatibility !== undefined && entry.compatibility !== "bonsai") {
      throw new Error(`${label}.compatibility must be bonsai.`);
    }
    if (entry.toolDiscovery !== undefined && entry.toolDiscovery !== "portable") {
      throw new Error(`${label}.toolDiscovery must be portable.`);
    }
    // Recognize the launcher alias and earlier GGUF imports without changing IDs.
    const compatibility = entry.compatibility ?? (
      isLoopbackCodexBaseUrl(baseUrl) && models?.length === 1
        && (models[0] === BONSAI_2_27B_MODEL_ID || /bonsai.*\.gguf$/iu.test(models[0]))
        ? "bonsai" : undefined
    );
    if (compatibility && (!isLoopbackCodexBaseUrl(baseUrl) || models?.length !== 1)) {
      throw new Error(`${label}: Bonsai compatibility needs a loopback endpoint and exactly one model.`);
    }
    if (entry.catalogPath !== undefined && (!compatibility || typeof entry.catalogPath !== "string"
      || !entry.catalogPath.trim().endsWith(".json") || entry.catalogPath.length > 4096 || /[\0\r\n]/u.test(entry.catalogPath))) {
      throw new Error(`${label}.catalogPath needs Bonsai compatibility and a valid catalog path.`);
    }
    if (entry.contextWindowCap !== undefined && !isValidProviderContextWindow(entry.contextWindowCap)) {
      throw new Error(`${label}.contextWindowCap must be a whole number from 1024 to 2000000 tokens.`);
    }
    const apiKeyId = typeof entry.apiKeyId === "string" ? entry.apiKeyId.trim() : undefined;
    if (apiKeyId !== undefined && apiKeyId !== "" && !isValidApiKeyId(apiKeyId)) {
      throw new Error(`${label}.apiKeyId must be a valid API key id.`);
    }
    let harnesses: ModelProviderHarness[] | undefined;
    if (entry.harnesses !== undefined) {
      if (!Array.isArray(entry.harnesses) || entry.harnesses.length === 0) {
        throw new Error(`${label}.harnesses must include at least one of "codex" or "opencode".`);
      }
      const selected = new Set<ModelProviderHarness>();
      for (const item of entry.harnesses) {
        if (!isModelProviderHarness(item)) {
          throw new Error(`${label}.harnesses entries must be "codex" or "opencode".`);
        }
        selected.add(item);
      }
      harnesses = MODEL_PROVIDER_HARNESSES.filter((harness) => selected.has(harness));
    }
    const headers = entry.headers === undefined ? undefined : validateCodexProviderHeaders(entry.headers, label);
    if (apiKeyId && findCodexProviderAuthorizationHeader(headers)) {
      throw new Error(`${label} ${CODEX_PROVIDER_AUTHORIZATION_CLASH_MESSAGE}`);
    }
    const queryParams = entry.queryParams === undefined
      ? undefined
      : validateCodexProviderQueryParams(entry.queryParams, label);
    return {
      id,
      name,
      baseUrl,
      ...(typeof entry.managedByGateway === "string" ? { managedByGateway: entry.managedByGateway } : {}),
      ...(models ? { models } : {}),
      ...(typeof entry.discoverModels === "boolean" ? { discoverModels: entry.discoverModels } : {}),
      ...(entry.local === true ? { local: true } : {}),
      ...(rates?.length ? { rates } : {}),
      ...(compatibility ? { compatibility: "bonsai" as const } : {}),
      ...(typeof entry.catalogPath === "string" ? { catalogPath: entry.catalogPath.trim() } : {}),
      ...(entry.modelMetadata === undefined ? {} : { modelMetadata: validateProviderModelMetadata(entry.modelMetadata, label) }),
      ...(entry.toolDiscovery === "portable" ? { toolDiscovery: "portable" as const } : {}),
      ...(entry.contextWindowCap === undefined ? {} : { contextWindowCap: entry.contextWindowCap as number }),
      ...(apiKeyId ? { apiKeyId } : {}),
      ...(harnesses ? { harnesses } : {}),
      ...(headers?.length ? { headers } : {}),
      ...(queryParams?.length ? { queryParams } : {}),
    };
  });
}

function validateProviderModelMetadata(value: unknown, label: string): CodexProviderCatalogModel[] {
  if (!Array.isArray(value) || value.length > 2000) throw new Error(`${label}.modelMetadata must contain at most 2000 models.`);
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${label}.modelMetadata needs model objects.`);
    const model = entry as Record<string, unknown>;
    const parsed = parseCodexProviderCatalogModel({
      id: model.id, display_name: model.label,
      input_modalities: model.supportsImage === undefined ? undefined : model.supportsImage ? ["text", "image"] : ["text"],
      context_window: model.contextWindow, supported_reasoning_efforts: model.reasoningEfforts, default_reasoning_effort: model.defaultReasoningEffort,
    });
    if (!parsed || seen.has(parsed.id)) throw new Error(`${label}.modelMetadata needs distinct valid model ids.`);
    if (model.contextWindow !== undefined && parsed.contextWindow === undefined) throw new Error(`${label}.modelMetadata has an invalid context window.`);
    if (model.supportsSearchTool !== undefined && typeof model.supportsSearchTool !== "boolean") throw new Error(`${label}.modelMetadata search support must be a boolean.`);
    if (model.supportsPortableDiscovery !== undefined && typeof model.supportsPortableDiscovery !== "boolean") throw new Error(`${label}.modelMetadata portable discovery support must be a boolean.`);
    if (model.supportsImage !== undefined && typeof model.supportsImage !== "boolean") throw new Error(`${label}.modelMetadata image support must be a boolean.`);
    if (model.supportsAudio !== undefined && typeof model.supportsAudio !== "boolean") throw new Error(`${label}.modelMetadata audio support must be a boolean.`);
    seen.add(parsed.id);
    return { ...parsed, ...(model.supportsSearchTool === undefined ? {} : { supportsSearchTool: model.supportsSearchTool as boolean }),
      ...(model.supportsAudio === undefined ? {} : { supportsAudio: model.supportsAudio }),
      ...(model.supportsPortableDiscovery === undefined ? {} : { supportsPortableDiscovery: model.supportsPortableDiscovery as boolean }) };
  });
}

/**
 * Codex's `stream_idle_timeout_ms` for a provider on this machine. Codex's
 * 300000 ms default ends the stream while llama-server silently processes a
 * long uncached prompt. The value stays finite so a hung server still fails.
 */
export const LOCAL_CODEX_PROVIDER_STREAM_IDLE_TIMEOUT_MS = 15 * 60_000;

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Process-level `-c` overrides that define each provider for Codex. Keys and
 * gateway header values are passed by environment variable, never as an
 * argument, because process arguments are visible to every local user.
 * `hasEnv` says whether a variable is in this spawn's environment; a header
 * PwrAgent supplies is named only when its variable is there.
 */
export function buildCodexModelProviderConfigOverrides(
  providers: readonly CodexModelProviderSettings[],
  providerIdsWithKeys: ReadonlySet<string>,
  hasEnv: (name: string) => boolean = () => false,
): string[] {
  return filterProvidersForHarness(providers, "codex").flatMap((provider) => {
    const prefix = `model_providers.${provider.id}`;
    return [
      `${prefix}.name=${tomlString(provider.name)}`,
      `${prefix}.base_url=${tomlString(provider.baseUrl)}`,
      `${prefix}.wire_api="responses"`,
      `${prefix}.requires_openai_auth=false`,
      ...(isLoopbackCodexBaseUrl(provider.baseUrl)
        ? [`${prefix}.stream_idle_timeout_ms=${LOCAL_CODEX_PROVIDER_STREAM_IDLE_TIMEOUT_MS}`]
        : []),
      ...(providerIdsWithKeys.has(provider.id)
        ? [`${prefix}.env_key=${tomlString(codexModelProviderApiKeyEnv(provider.id))}`]
        : []),
      ...codexModelProviderGatewayOverrides(provider, hasEnv, providerIdsWithKeys.has(provider.id)),
    ];
  });
}

function codexModelProviderGatewayOverrides(
  provider: CodexModelProviderSettings,
  hasEnv: (name: string) => boolean,
  hasOwnKey: boolean,
): string[] {
  const prefix = `model_providers.${provider.id}`;
  // The provider's own key goes out as Authorization. Settings refuses both
  // together, but a key saved before named keys is invisible to it, so the
  // header is left out here too rather than sent twice.
  const envHeaders = codexProviderEnvHttpHeaders(provider.id, provider.headers ?? [], hasEnv)
    .filter(([name]) => !hasOwnKey || !isCodexProviderAuthorizationHeader({ name }));
  const queryParams = (provider.queryParams ?? []).map(({ name, value }) => [name, value] as const);
  return [
    ...(envHeaders.length ? [`${prefix}.env_http_headers=${tomlInlineStringTable(envHeaders)}`] : []),
    ...(queryParams.length ? [`${prefix}.query_params=${tomlInlineStringTable(queryParams)}`] : []),
  ];
}

/**
 * The private variables that carry provider keys and gateway header values
 * into the App Server. Commands the model runs must never inherit them.
 */
export function codexModelProviderPrivateEnvNames(
  providers: readonly CodexModelProviderSettings[],
  providerIdsWithKeys: Iterable<string>,
  hasEnv: (name: string) => boolean,
): string[] {
  const names = [...providerIdsWithKeys].map((id) => codexModelProviderApiKeyEnv(id));
  for (const provider of filterProvidersForHarness(providers, "codex")) {
    for (const env of codexProviderHeaderEnvNames(provider.id, provider.headers ?? []).values()) {
      if (hasEnv(env)) names.push(env);
    }
  }
  return names;
}

/**
 * Overrides that blank each provider key for the commands a model runs.
 * Codex passes `*KEY*` variables to them by default
 * (`ignore_default_excludes = true`). A dotted `set` entry leaves the
 * operator's own `set` table as it is. Pass these after the operator's
 * overrides, so none of those can restore a key.
 */
export function buildCodexModelProviderShellEnvOverrides(
  providerIdsWithKeys: Iterable<string>,
  privateEnvNames: Iterable<string> = [],
): string[] {
  const names = new Set([
    ...[...providerIdsWithKeys].map((id) => codexModelProviderApiKeyEnv(id)),
    ...privateEnvNames,
  ]);
  return [...names].map((name) => `shell_environment_policy.set.${name}=""`);
}

export function findCodexModelProviderRate(
  provider: CodexModelProviderSettings,
  model: string,
): CodexModelProviderRate | undefined {
  return provider.rates?.find((rate) => rate.model === model);
}

export const CODEX_MODEL_PROVIDER_PRICING_CATALOG = "codex-model-provider";

/** Attach only the owning instance's explicit rates, including for historical groups. */
export function withCodexProviderSnapshotRates(
  snapshot: ThreadPricingSnapshot,
  providers: readonly CodexModelProviderSettings[],
): ThreadPricingSnapshot {
  const settings = (model: string | undefined) => {
    if (!model) return {};
    const parsed = parseCodexProviderModelId(model);
    const provider = providers.find((entry) => entry.id === parsed.providerId);
    if (!provider) return {};
    if (provider.local) return { localModel: true };
    const rate = findCodexModelProviderRate(provider, parsed.model);
    return rate ? { rate } : {};
  };
  return {
    ...snapshot,
    ...settings(snapshot.model),
    ...(snapshot.groups ? { groups: snapshot.groups.map((group) => ({ ...group, ...settings(group.model) })) } : {}),
  };
}

/**
 * Re-attribute one Codex usage line to the provider its thread ran on.
 *
 * The Codex adapter writes every line as OpenAI's and prices it from the
 * OpenAI catalog by model id. A provider's line must instead carry the
 * provider, its own account and its own rates. Selected models without direct
 * rates use labeled OpenRouter reference prices; other models stay unpriced.
 * Never borrow an OpenAI rate that happens to share the model id.
 */
export function attributeCodexProviderUsageLine<T extends ThreadUsageLineRecord>(
  line: T,
  provider: CodexModelProviderSettings,
  accountKey: string | undefined,
): T {
  const upstreamModel = line.model ? parseCodexProviderModelId(line.model).model : undefined;
  const directRate = upstreamModel ? findCodexModelProviderRate(provider, upstreamModel) : undefined;
  const { priceUnavailableReason: _previousReason, accountKey: _previousAccount, pricingBasis: previousBasis, requestPricing, ...rest } = line;
  const base = {
    ...rest,
    pricingBasis: directRate ? "configured-provider" as const
      : previousBasis === "configured-provider" ? undefined : previousBasis,
    provider: provider.id,
    ...(accountKey ? { accountKey } : {}),
    ...(upstreamModel ? { model: formatCodexProviderModelId(provider.id, upstreamModel) } : {}),
    currency: "USD",
    pricingCatalogId: CODEX_MODEL_PROVIDER_PRICING_CATALOG,
    pricingCatalogVersion: "1",
  };
  // Inherited context was billed on the parent, independently of any rates.
  if (line.scope === "fork-baseline") {
    const {
      pricingCatalogId: _catalog, pricingCatalogVersion: _version, pricingRateId: _rate,
      pricingBasis: _basis, cumulativeTotalCostMicros: _cumulative, ...baseline
    } = base;
    return {
      ...baseline, priceStatus: "priced", cacheWriteInputCostMicros: 0, cachedInputCostMicros: 0,
      uncachedInputCostMicros: 0, outputCostMicros: 0, totalCostMicros: 0,
    } as T;
  }
  const reference = !provider.local && !directRate ? estimateTokenUsageCost({
    model: upstreamModel,
    uncachedInputTokens: line.uncachedInputTokens, cachedInputTokens: line.cachedInputTokens,
    outputTokens: line.outputTokens, reasoningOutputTokens: line.reasoningOutputTokens,
    serviceTier: line.serviceTier, inputTokenScope: "aggregate",
  }) : undefined;
  const assumed = reference?.catalogId === OPENROUTER_ASSUMED_PRICING_CATALOG_ID ? reference : undefined;
  const rate = directRate ?? (assumed ? {
    model: upstreamModel!, inputPerMillion: assumed.inputUsdPerMillion,
    outputPerMillion: assumed.outputUsdPerMillion, cachedInputPerMillion: assumed.cachedInputUsdPerMillion,
  } : undefined);
  // Only OpenAI's own API is billed at OpenAI catalog rates, so only there
  // can the adapter's catalog price stand when no rate was entered.
  if (!provider.local && !rate && isOpenAiApiBaseUrl(provider.baseUrl) && line.priceStatus === "priced") {
    return {
      ...base,
      pricingCatalogId: line.pricingCatalogId,
      pricingCatalogVersion: line.pricingCatalogVersion,
      ...(requestPricing ? { requestPricing } : {}),
      currency: line.currency,
    } as T;
  }
  const uncachedRate = provider.local ? 0 : rate?.inputPerMillion;
  const outputRate = provider.local ? 0 : rate?.outputPerMillion;
  const cachedRate = provider.local ? 0 : rate?.cachedInputPerMillion ?? rate?.inputPerMillion;
  if (uncachedRate === undefined || outputRate === undefined || cachedRate === undefined) {
    const { cumulativeTotalCostMicros: _cumulative, ...unpriced } = base;
    return {
      ...unpriced,
      priceStatus: "unpriced",
      priceUnavailableReason: upstreamModel ? "missing-rate" : "missing-model",
      cacheWriteInputCostMicros: 0,
      cachedInputCostMicros: 0,
      uncachedInputCostMicros: 0,
      outputCostMicros: 0,
      totalCostMicros: 0,
      ...(upstreamModel ? { pricingRateId: `${provider.id}:${upstreamModel}` } : {}),
    } as T;
  }
  // USD per 1M tokens is exactly micro-USD per token.
  // Reference rates use the catalog's fixed-point rounding, including halves.
  const tokenCost = (tokens: number, value: number): number => assumed
    ? Math.round(tokens * Math.round(value * 1_000_000) / 1_000_000)
    : Math.round(tokens * value);
  const cost = (uncached: number, cached: number, output: number): number =>
    tokenCost(uncached, uncachedRate) + tokenCost(cached, cachedRate) + tokenCost(output, outputRate);
  const uncachedInputCostMicros = tokenCost(line.uncachedInputTokens, uncachedRate);
  const cachedInputCostMicros = tokenCost(line.cachedInputTokens, cachedRate);
  const outputCostMicros = tokenCost(line.outputTokens + line.reasoningOutputTokens, outputRate);
  const totalCostMicros = uncachedInputCostMicros + cachedInputCostMicros + outputCostMicros;
  const { cumulativeTotalCostMicros: _cumulative, ...priced } = base;
  const cumulativeTotalCostMicros =
    line.cumulativeUncachedInputTokens !== undefined
    && line.cumulativeCachedInputTokens !== undefined
    && line.cumulativeOutputTokens !== undefined
      ? cost(
          line.cumulativeUncachedInputTokens,
          line.cumulativeCachedInputTokens,
          line.cumulativeOutputTokens + (line.cumulativeReasoningOutputTokens ?? 0),
        )
      : undefined;
  return {
    ...priced,
    priceStatus: "priced",
    ...(assumed ? { pricingCatalogId: assumed.catalogId, pricingCatalogVersion: assumed.catalogVersion } : {}),
    pricingRateId: assumed?.rateId ?? (provider.local ? `${provider.id}:local` : `${provider.id}:${upstreamModel}`),
    cacheWriteInputCostMicros: 0,
    cachedInputCostMicros,
    uncachedInputCostMicros,
    outputCostMicros,
    totalCostMicros,
    ...(cumulativeTotalCostMicros === undefined ? {} : { cumulativeTotalCostMicros }),
  } as T;
}

/** `api.openai.com` itself, the one endpoint OpenAI catalog prices describe. */
export function isOpenAiApiBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

function normalizeModelReference(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function modelReferenceTokens(value: string): string[] {
  return value.toLowerCase().match(/[a-z]+|\d+(?:[.-]\d+)*/g) ?? [];
}

function optionMatchesReferenceTokens(
  option: {
    id: string;
    label?: string;
    providerId?: string;
    providerLabel?: string;
  },
  queryTokens: readonly string[],
): boolean {
  const upstream = parseCodexProviderModelId(option.id).model;
  const rawSources = [
    option.id,
    upstream,
    option.label,
    option.providerId,
    option.providerLabel,
  ].filter((name): name is string => Boolean(name));
  const tokenSet = new Set(
    rawSources.flatMap(modelReferenceTokens).map((token) => token.replace(/-/g, ".")),
  );
  return queryTokens.every((token) => tokenSet.has(token.replace(/-/g, ".")));
}

/**
 * Resolve a model an Agent or person named to one option id. The exact id
 * always wins, and a bare Claude id stays itself when it names a 200k / 1M
 * pair. Otherwise a name such as `Refuseless / GLM-5.3 abliterated`
 * matches when it equals one option's provider plus model, or its model
 * alone, compared without case, spaces or punctuation. If no exact normalized
 * form matches, an unambiguous token-subset match (such as `Astra 6.2` ->
 * `gpt-6.2-astra`) resolves when it fits exactly one option. A name that fits
 * several options matches none.
 */
export function resolveModelOptionReference<T extends {
  id: string;
  label?: string;
  providerId?: string;
  providerLabel?: string;
}>(options: readonly T[], reference: string): { id?: string; candidates: T[] } {
  const exact = options.find((option) => option.id === reference);
  if (exact) return { id: exact.id, candidates: [exact] };
  // A bare Claude id names its 200k / 1M pair and runs the Default window.
  const offered = findOfferedModelOption(options, reference);
  if (offered) return { id: reference, candidates: [offered] };
  const wanted = normalizeModelReference(reference);
  if (!wanted) return { candidates: [] };
  const matches = options.filter((option) => {
    const upstream = parseCodexProviderModelId(option.id).model;
    const names = [option.label, upstream].filter((name): name is string => Boolean(name));
    const providers = [option.providerLabel, option.providerId].filter((name): name is string => Boolean(name));
    // A bare model name counts too, so "glm-5.3-abliterated" finds the one
    // provider that serves it; two providers serving it make it ambiguous.
    const forms = [...names, ...providers.flatMap((provider) => names.map((name) => `${provider}${name}`))];
    return forms.some((form) => normalizeModelReference(form) === wanted);
  });
  if (matches.length === 1) return { id: matches[0].id, candidates: matches };
  if (matches.length > 1) return { candidates: matches };
  const queryTokens = [...new Set(modelReferenceTokens(reference))];
  const tokenMatches = options.filter((option) => optionMatchesReferenceTokens(option, queryTokens));
  return tokenMatches.length === 1
    ? { id: tokenMatches[0].id, candidates: tokenMatches }
    : { candidates: tokenMatches };
}

/** A model's name with its provider when it is not Codex's default one. */
export function formatModelOptionLabel(option: {
  id: string;
  label?: string;
  providerLabel?: string;
}): string {
  const name = option.label ?? parseCodexProviderModelId(option.id).model;
  return option.providerLabel ? `${option.providerLabel} · ${name}` : name;
}

/**
 * The models an existing thread may switch to. Codex fixes a thread's model
 * provider when it starts, so only that provider's models qualify.
 */
export function modelOptionsForThreadProvider<T extends { id: string }>(
  options: readonly T[],
  threadModel: string | undefined,
): T[] {
  const provider = codexProviderIdOfModel(threadModel);
  return options.filter((option) => codexProviderIdOfModel(option.id) === provider);
}

/** At most this many effort levels per model; real catalogs list a handful. */
const MAX_PROVIDER_REASONING_EFFORTS = 16;
/** An effort travels to the provider as `reasoning.effort`, so it stays a plain word. */
const PROVIDER_REASONING_EFFORT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/u;
/** A thinking switch, which Codex has no field to send. */
const PROVIDER_THINKING_SWITCHES = new Set(["on", "off"]);

/**
 * One entry of a provider's `GET /models`, or undefined when its id is not
 * one a provider model can have.
 *
 * Beyond the OpenAI fields, an endpoint may name each model's effort levels.
 * Open Math OS documents `supported_reasoning_efforts` (lowest first) and
 * `default_reasoning_effort`, and an `effort_tiers` copy under
 * `capabilities`. `on` and `off` there are a thinking switch, not an effort
 * level, so they are left out. A level the endpoint invents (`ultramath`) is
 * kept: Codex sends any level as `reasoning.effort`, unchanged.
 */
export function parseCodexProviderCatalogModel(entry: unknown): CodexProviderCatalogModel | undefined {
  const item = entry && typeof entry === "object" && !Array.isArray(entry)
    ? entry as Record<string, unknown>
    : undefined;
  const id = typeof item?.id === "string" ? item.id.trim() : "";
  if (!item || !isValidCodexProviderModelId(id)) return undefined;
  const label = [item.display_name, item.name]
    .map((value) => typeof value === "string" ? value.trim().slice(0, 120) : "")
    .find(Boolean);
  const capabilities = item.capabilities && typeof item.capabilities === "object"
    ? item.capabilities as Record<string, unknown>
    : undefined;
  const listed = Array.isArray(item.supported_reasoning_efforts)
    ? item.supported_reasoning_efforts
    : Array.isArray(capabilities?.effort_tiers) ? capabilities.effort_tiers : [];
  const efforts: string[] = [];
  for (const value of listed) {
    if (typeof value !== "string") continue;
    const effort = value.trim();
    if (!PROVIDER_REASONING_EFFORT.test(effort)) continue;
    if (PROVIDER_THINKING_SWITCHES.has(effort.toLowerCase()) || efforts.includes(effort)) continue;
    efforts.push(effort);
    if (efforts.length === MAX_PROVIDER_REASONING_EFFORTS) break;
  }
  const defaultEffort = typeof item.default_reasoning_effort === "string"
    ? item.default_reasoning_effort.trim()
    : undefined;
  const modalities = Array.isArray(item.input_modalities) ? item.input_modalities : undefined;
  const meta = item.meta && typeof item.meta === "object" && !Array.isArray(item.meta)
    ? item.meta as Record<string, unknown> : undefined;
  // llama-server's active slot context supersedes generic model capacity.
  // n_ctx_train describes training, not the configured serving limit.
  const contextWindow = [meta?.n_ctx, item.context_window, item.context_length].find(isValidProviderContextWindow);
  return {
    id,
    ...(label && label !== id ? { label } : {}),
    ...(efforts.length ? { reasoningEfforts: efforts } : {}),
    ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultReasoningEffort: defaultEffort } : {}),
    ...(modalities ? { supportsImage: modalities.includes("image") } : {}),
    ...(modalities?.includes("audio") ? { supportsAudio: true } : {}),
    ...(contextWindow === undefined ? {} : { contextWindow }),
  };
}

function isValidProviderContextWindow(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1024 && value <= 2_000_000;
}

/** Local inference defaults to a bounded working set, independently of training capacity. */
export const LOCAL_CODEX_PROVIDER_CONTEXT_WINDOW = 65_536;

/**
 * Whether a provider runs on hardware the operator owns: declared `local`, a
 * Bonsai bridge, or a loopback URL. Such a server usually serves one request
 * at a time from one prompt cache, so a second request evicts the thread's
 * cache and waits behind its turn. Helper work never runs on it.
 */
export function isLocalCodexModelProvider(
  provider: Pick<CodexModelProviderSettings, "local" | "compatibility" | "baseUrl" | "managedByGateway">,
): boolean {
  if (provider.local === true || provider.compatibility === "bonsai") return true;
  // A gateway-managed Outpost proxy is often reached through a loopback TCP
  // relay (`http://127.0.0.1:47830/ph_.../v1`). Do not treat that relay as a
  // local Ollama/llama.cpp server unless the host explicitly marked it local.
  if (provider.managedByGateway?.trim()) return false;
  return isLoopbackCodexBaseUrl(provider.baseUrl);
}

/**
 * A standalone API-key vault entry OpenCode runs as its own provider, under
 * the id `classifyOpenCodeVaultRecords` gave it, at its target base URL.
 */
export type OpenCodeVaultProviderEndpoint = {
  id: string;
  baseUrl: string;
};

/**
 * Whether a vault entry's server is local. A vault entry cannot be declared
 * `local` or Bonsai, so only a loopback URL makes it one.
 */
export function isLocalOpenCodeVaultProvider(entry: Pick<OpenCodeVaultProviderEndpoint, "baseUrl">): boolean {
  return isLoopbackCodexBaseUrl(entry.baseUrl);
}

type AcpLocalProviderSources<Provider> = {
  providers: readonly Provider[];
  /** OpenCode's standalone vault providers; their ids never repeat a configured provider's. */
  vaultProviders: readonly OpenCodeVaultProviderEndpoint[];
};

/**
 * Whether an ACP thread's model is served by a local provider. Only OpenCode
 * runs PwrAgent's configured providers and standalone vault entries, as
 * `<providerId>/<modelId>`; every other ACP agent calls its own service.
 */
export function acpModelRunsOnLocalProvider(params: AcpLocalProviderSources<
  Pick<CodexModelProviderSettings, "id" | "local" | "compatibility" | "baseUrl" | "managedByGateway">
> & {
  backend: string;
  model: string | undefined;
}): boolean {
  if (params.backend !== "acp:opencode") return false;
  const providerId = openCodeProviderIdOfModel(params.model);
  if (!providerId) return false;
  const provider = params.providers.find((entry) => entry.id.trim() === providerId);
  if (provider) return isLocalCodexModelProvider(provider);
  const vaultProvider = params.vaultProviders.find((entry) => entry.id.trim() === providerId);
  return vaultProvider !== undefined && isLocalOpenCodeVaultProvider(vaultProvider);
}

/**
 * Whether helper work on an ACP model could land on a local server. A model
 * PwrAgent cannot name yet (before the agent reports one) counts when
 * OpenCode runs any local provider, since the agent then picks its default.
 */
export function acpModelMayRunOnLocalProvider(params: AcpLocalProviderSources<
  Pick<CodexModelProviderSettings, "id" | "local" | "compatibility" | "baseUrl" | "harnesses" | "managedByGateway">
> & {
  backend: string;
  model: string | undefined;
}): boolean {
  if (params.backend !== "acp:opencode") return false;
  if (params.model?.trim()) return acpModelRunsOnLocalProvider(params);
  return params.providers.some((provider) =>
    providerRunsOnHarness(provider, "opencode") && isLocalCodexModelProvider(provider))
    || params.vaultProviders.some(isLocalOpenCodeVaultProvider);
}

export function codexProviderContextWindow(provider: CodexModelProviderSettings, model: CodexProviderCatalogModel): number {
  const local = isLocalCodexModelProvider(provider);
  const cap = provider.contextWindowCap ?? (local ? LOCAL_CODEX_PROVIDER_CONTEXT_WINDOW : undefined);
  // Remote endpoints without discovery retain the former unknown-model fallback.
  return Math.min(model.contextWindow ?? cap ?? 272_000, cap ?? Infinity);
}

/**
 * Whether a custom Codex provider runtime must route through the portable
 * Code Mode discovery transport so third-party MCP schemas stay deferred.
 *
 * Explicit `toolDiscovery: "portable"` always uses it. Bonsai keeps its own
 * compatibility bridge (which already sets `supports_search_tool: true`) unless
 * portable is explicitly selected. Every other custom provider defaults to
 * portable discovery unless native Responses `tool_search` has been verified
 * (`supportsSearchTool === true`) for every known model.
 */
export function usesPortableCodexToolDiscovery(
  provider: Pick<CodexModelProviderSettings, "toolDiscovery" | "compatibility" | "models" | "modelMetadata">,
): boolean {
  if (provider.toolDiscovery === "portable") return true;
  if (provider.compatibility === "bonsai") return false;
  const knownIds = [...new Set([
    ...(provider.models ?? []),
    ...(provider.modelMetadata ?? []).map((model) => model.id),
  ])];
  if (knownIds.length === 0) return true;
  const byId = new Map((provider.modelMetadata ?? []).map((model) => [model.id, model]));
  return !knownIds.every((id) => byId.get(id)?.supportsSearchTool === true);
}
