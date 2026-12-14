// Generates a secret-free OpenCode configuration file (`opencode.json`) and
// companion environment variables from PwrAgent's configured third-party
// OpenAI-compatible providers and API key vault entries.
//
// Security & protocol invariants:
// - Every configured third-party provider uses `@ai-sdk/openai-compatible`
//   (`POST {baseURL}/chat/completions`) with per-model
//   `interleaved: { field: "reasoning_content" }` so reasoning models preserve
//   `reasoning_content` across tool-call turns.
// - Raw API keys are NEVER written into `opencode.json`, workspace files,
//   `launchDescriptor.env` (which persists to SQLite `acp_agents`), process
//   argv, or transcripts. The staged config references keys exclusively via
//   OpenCode's `{env:PWRAGENT_OPENCODE_PROVIDER_<ID>_API_KEY}` placeholder,
//   and the actual secret values are injected only into the child process's
//   ephemeral launch environment.
// - The staged `opencode.json` lives in an OS temp directory (`0o700`) owned
//   by the ACP transport and removed when the transport closes.

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  apiKeySecretName,
  evaluateApiKeyEligibility,
  type ApiKeyRecord,
} from "@pwragent/shared/api-keys";
import {
  isValidCodexModelProviderId,
  validateCodexBaseUrl,
  type CodexModelProviderSettings,
  type CodexProviderCatalogModel,
} from "@pwragent/shared/codex-model-providers";

export const OPENCODE_CONFIG_SCHEMA_URL = "https://opencode.ai/config.json";
export const OPENCODE_OPENAI_COMPATIBLE_NPM = "@ai-sdk/openai-compatible";
export const OPENCODE_MATHOS_DEFAULT_BASE_URL = "https://os.openmathmodel.org/v1";
export const OPENCODE_OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

export type OpenCodeModelConfig = {
  name: string;
  tool_call: true;
  reasoning: true;
  interleaved: {
    field: "reasoning_content";
  };
  modalities?: {
    input: Array<"text" | "image" | "audio">;
    output: ["text"];
  };
  limit?: {
    context: number;
    output: number;
  };
};

export type OpenCodeProviderEntryConfig = {
  name: string;
  npm: typeof OPENCODE_OPENAI_COMPATIBLE_NPM;
  options: {
    baseURL: string;
    apiKey?: string;
  };
  models: Record<string, OpenCodeModelConfig>;
};

export type OpenCodeConfigDocument = {
  $schema: typeof OPENCODE_CONFIG_SCHEMA_URL;
  provider: Record<string, OpenCodeProviderEntryConfig>;
};

export type OpenCodeRuntimeConfig = {
  /** Secret-free JSON document referencing keys only via `{env:...}`. */
  config: OpenCodeConfigDocument;
  /** Secret environment variables injected only into the OpenCode process. */
  env: Record<string, string>;
  /** Number of providers emitted into `config.provider`. */
  providerCount: number;
};

export type StagedOpenCodeRuntimeConfig = {
  directory: string;
  configPath: string;
  env: Record<string, string>;
};

export type OpenCodeVaultProviderInput = {
  record: ApiKeyRecord;
  secret: string;
};

export type BuildOpenCodeProviderConfigInput = {
  providers: readonly CodexModelProviderSettings[];
  providerKeys: Readonly<Record<string, string | undefined>>;
  vaultEntries?: readonly OpenCodeVaultProviderInput[];
};

/**
 * Environment variable name carrying one third-party provider's API key into
 * OpenCode. Referenced inside the staged `opencode.json` as `{env:<name>}`.
 */
export function opencodeProviderApiKeyEnv(providerId: string): string {
  return `PWRAGENT_OPENCODE_PROVIDER_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function readOwnString(
  record: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function allocateUniqueEnvVar(
  providerId: string,
  usedEnvVars: Set<string>,
  nextSuffixByBase: Map<string, number>,
): string {
  const baseEnvVar = opencodeProviderApiKeyEnv(providerId);
  if (!usedEnvVars.has(baseEnvVar)) {
    usedEnvVars.add(baseEnvVar);
    return baseEnvVar;
  }
  const stem = baseEnvVar.slice(0, -"_API_KEY".length);
  let suffix = nextSuffixByBase.get(stem) ?? 2;
  while (true) {
    const candidate = `${stem}_${suffix}_API_KEY`;
    suffix += 1;
    if (!usedEnvVars.has(candidate)) {
      nextSuffixByBase.set(stem, suffix);
      usedEnvVars.add(candidate);
      return candidate;
    }
  }
}

function normalizeProviderStem(base: string): string {
  return base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^[^a-z]+/u, "")
    .replace(/-+$/u, "")
    .slice(0, 32)
    .replace(/-+$/u, "") || "provider";
}

/**
 * Allocate a valid, unique provider id in O(1) amortized time even when many
 * vault entries share the same `base` name.
 */
function allocateProviderId(
  base: string,
  takenIds: Set<string>,
  nextSuffixByStem: Map<string, number>,
): string {
  const stem = normalizeProviderStem(base);
  const free = (id: string) => isValidCodexModelProviderId(id) && !takenIds.has(id);
  if (!nextSuffixByStem.has(stem) && free(stem)) {
    nextSuffixByStem.set(stem, 2);
    takenIds.add(stem);
    return stem;
  }
  let suffix = nextSuffixByStem.get(stem) ?? 2;
  while (true) {
    const tail = `-${suffix}`;
    const id = `${stem.slice(0, 32 - tail.length).replace(/-+$/u, "")}${tail}`;
    suffix += 1;
    if (free(id)) {
      nextSuffixByStem.set(stem, suffix);
      takenIds.add(id);
      return id;
    }
  }
}

function normalizeBaseUrl(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  try {
    return validateCodexBaseUrl(raw);
  } catch {
    return undefined;
  }
}

function endpointKey(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return baseUrl.toLowerCase().replace(/\/+$/, "");
  }
}

function computeModelLimit(
  meta: CodexProviderCatalogModel | undefined,
  contextWindowCap: number | undefined,
): { context: number; output: number } | undefined {
  const candidates = [meta?.contextWindow, contextWindowCap].filter(
    (value): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1024,
  );
  if (candidates.length === 0) return undefined;
  const context = Math.min(...candidates);
  const output = Math.min(32_768, Math.max(4_096, Math.floor(context / 4)));
  return { context, output: Math.min(output, context) };
}

function buildModelEntry(
  modelId: string,
  meta: CodexProviderCatalogModel | undefined,
  contextWindowCap: number | undefined,
): OpenCodeModelConfig {
  const limit = computeModelLimit(meta, contextWindowCap);
  const hasModalities = meta?.supportsImage !== undefined || meta?.supportsAudio !== undefined;
  const inputModalities: Array<"text" | "image" | "audio"> = ["text"];
  if (meta?.supportsImage) inputModalities.push("image");
  if (meta?.supportsAudio) inputModalities.push("audio");

  return {
    name: meta?.label ?? modelId,
    tool_call: true,
    reasoning: true,
    interleaved: {
      field: "reasoning_content",
    },
    ...(hasModalities
      ? {
          modalities: {
            input: inputModalities,
            output: ["text"] as ["text"],
          },
        }
      : {}),
    ...(limit ? { limit } : {}),
  };
}

function buildProviderModels(
  provider: CodexModelProviderSettings,
): Record<string, OpenCodeModelConfig> {
  const metaById = new Map<string, CodexProviderCatalogModel>();
  for (const meta of provider.modelMetadata ?? []) {
    if (meta.id && !metaById.has(meta.id)) {
      metaById.set(meta.id, meta);
    }
  }
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of provider.models ?? []) {
    const trimmed = id.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      orderedIds.push(trimmed);
    }
  }
  for (const meta of provider.modelMetadata ?? []) {
    if (meta.id && !seen.has(meta.id)) {
      seen.add(meta.id);
      orderedIds.push(meta.id);
    }
  }
  const models: Record<string, OpenCodeModelConfig> = {};
  for (const modelId of orderedIds) {
    setOwnProperty(models, modelId, buildModelEntry(modelId, metaById.get(modelId), provider.contextWindowCap));
  }
  return models;
}

function standaloneVaultBaseUrl(record: ApiKeyRecord): { baseUrl: string; defaultName: string; idSeed: string } | undefined {
  if (record.provider === "mathos") {
    return {
      baseUrl: OPENCODE_MATHOS_DEFAULT_BASE_URL,
      defaultName: "MathOS",
      idSeed: "mathos",
    };
  }
  if (record.provider === "openrouter") {
    return {
      baseUrl: OPENCODE_OPENROUTER_DEFAULT_BASE_URL,
      defaultName: "OpenRouter",
      idSeed: "openrouter",
    };
  }
  if (record.provider === "custom") {
    const baseUrl = normalizeBaseUrl(record.baseUrl);
    if (!baseUrl) return undefined;
    let hostSeed = "custom";
    try {
      const host = new URL(baseUrl).hostname.toLowerCase().replace(/^api\./, "");
      hostSeed = host.split(".")[0] || "custom";
    } catch {
      hostSeed = "custom";
    }
    return {
      baseUrl,
      defaultName: record.name.trim() || hostSeed,
      idSeed: record.name.trim() || hostSeed,
    };
  }
  return undefined;
}

export function isOpenCodeStandaloneVaultRecord(record: ApiKeyRecord): boolean {
  const target = standaloneVaultBaseUrl(record);
  if (!target) return false;
  return evaluateApiKeyEligibility(record, "codex_model_provider", target.baseUrl).eligible;
}

/**
 * Pure builder converting PwrAgent's configured third-party OpenAI-compatible
 * providers and eligible standalone API key vault entries into a secret-free
 * OpenCode configuration document plus companion secret env vars.
 *
 * Returns `undefined` when no third-party providers or eligible standalone
 * vault endpoints are configured.
 */
export function buildOpenCodeProviderConfig(
  input: BuildOpenCodeProviderConfigInput,
): OpenCodeRuntimeConfig | undefined {
  const providerMap: Record<string, OpenCodeProviderEntryConfig> = {};
  const env: Record<string, string> = {};
  const takenIds = new Set<string>();
  const usedEnvVars = new Set<string>();
  const nextEnvSuffixByBase = new Map<string, number>();
  const nextIdSuffixByStem = new Map<string, number>();
  const coveredEndpoints = new Set<string>();

  for (const provider of input.providers) {
    const baseUrl = normalizeBaseUrl(provider.baseUrl);
    if (!baseUrl) continue;
    const id = provider.id.trim();
    if (!id || takenIds.has(id)) continue;

    takenIds.add(id);
    coveredEndpoints.add(endpointKey(baseUrl));

    const secret = readOwnString(input.providerKeys, id)?.trim();
    let apiKeyPlaceholder: string | undefined;
    if (secret) {
      const envVar = allocateUniqueEnvVar(id, usedEnvVars, nextEnvSuffixByBase);
      setOwnProperty(env, envVar, secret);
      apiKeyPlaceholder = `{env:${envVar}}`;
    }

    setOwnProperty(providerMap, id, {
      name: provider.name.trim() || id,
      npm: OPENCODE_OPENAI_COMPATIBLE_NPM,
      options: {
        baseURL: baseUrl,
        ...(apiKeyPlaceholder ? { apiKey: apiKeyPlaceholder } : {}),
      },
      models: buildProviderModels(provider),
    });
  }

  for (const entry of input.vaultEntries ?? []) {
    const secret = entry.secret.trim();
    if (!secret) continue;
    const target = standaloneVaultBaseUrl(entry.record);
    if (!target) continue;
    if (!evaluateApiKeyEligibility(entry.record, "codex_model_provider", target.baseUrl).eligible) {
      continue;
    }
    const key = endpointKey(target.baseUrl);
    if (coveredEndpoints.has(key)) continue;

    const id = allocateProviderId(target.idSeed, takenIds, nextIdSuffixByStem);
    coveredEndpoints.add(key);

    const envVar = allocateUniqueEnvVar(id, usedEnvVars, nextEnvSuffixByBase);
    setOwnProperty(env, envVar, secret);

    setOwnProperty(providerMap, id, {
      name: entry.record.name.trim() || target.defaultName,
      npm: OPENCODE_OPENAI_COMPATIBLE_NPM,
      options: {
        baseURL: target.baseUrl,
        apiKey: `{env:${envVar}}`,
      },
      models: {},
    });
  }

  const providerCount = Object.keys(providerMap).length;
  if (providerCount === 0) {
    return undefined;
  }

  return {
    config: {
      $schema: OPENCODE_CONFIG_SCHEMA_URL,
      provider: providerMap,
    },
    env,
    providerCount,
  };
}

/**
 * Write the secret-free OpenCode config JSON to a private temp directory
 * (`0o700`) with file mode `0o600`. The caller owns cleanup of `directory`.
 */
export async function stageOpenCodeRuntimeConfig(
  runtimeConfig: OpenCodeRuntimeConfig,
  options?: { tempRoot?: string },
): Promise<StagedOpenCodeRuntimeConfig> {
  const baseTemp = options?.tempRoot ?? os.tmpdir();
  const directory = await mkdtemp(path.join(baseTemp, "pwragent-opencode-cfg-"));
  const configPath = path.join(directory, "opencode.json");
  try {
    if (process.platform !== "win32") {
      await chmod(directory, 0o700).catch(() => undefined);
    }
    await writeFile(
      configPath,
      `${JSON.stringify(runtimeConfig.config, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return {
    directory,
    configPath,
    env: {
      ...runtimeConfig.env,
      OPENCODE_CONFIG: configPath,
    },
  };
}

export type OpenCodeSettingsProviderSource = {
  resolveCodexModelProviders(): CodexModelProviderSettings[];
  resolveCodexModelProviderKeys(): Promise<Record<string, string>>;
  resolveEligibleOpenCodeVaultEntries?(
    coveredBaseUrls?: readonly string[],
  ): Promise<OpenCodeVaultProviderInput[]>;
};

/**
 * Read PwrAgent's configured third-party OpenAI-compatible providers and
 * eligible API key vault entries from settings and build an OpenCode runtime
 * configuration (or `undefined` when none are configured).
 */
export async function resolveOpenCodeRuntimeConfigFromSettings(
  source: OpenCodeSettingsProviderSource,
): Promise<OpenCodeRuntimeConfig | undefined> {
  const providers = source.resolveCodexModelProviders();
  const coveredBaseUrls = providers.map((provider) => provider.baseUrl);
  const [providerKeys, vaultEntries] = await Promise.all([
    source.resolveCodexModelProviderKeys().catch(() => ({})),
    source.resolveEligibleOpenCodeVaultEntries?.(coveredBaseUrls).catch(() => []) ?? Promise.resolve([]),
  ]);
  return buildOpenCodeProviderConfig({
    providers,
    providerKeys,
    vaultEntries,
  });
}

/**
 * Resolve standalone eligible API key vault entries from a raw record list +
 * secret reader, keeping vault secret lookups bounded to unique uncovered
 * OpenAI-compatible vault endpoints (`mathos`, `openrouter`, `custom` with baseUrl).
 */
export async function readEligibleOpenCodeVaultEntries(params: {
  records: readonly ApiKeyRecord[];
  getSecret: (secretName: ReturnType<typeof apiKeySecretName>) => Promise<string | undefined>;
  coveredBaseUrls?: readonly string[];
}): Promise<OpenCodeVaultProviderInput[]> {
  const coveredEndpoints = new Set<string>();
  for (const rawUrl of params.coveredBaseUrls ?? []) {
    const normalized = normalizeBaseUrl(rawUrl);
    if (normalized) {
      coveredEndpoints.add(endpointKey(normalized));
    }
  }
  const results: OpenCodeVaultProviderInput[] = [];
  for (const record of params.records) {
    const target = standaloneVaultBaseUrl(record);
    if (!target) continue;
    if (!evaluateApiKeyEligibility(record, "codex_model_provider", target.baseUrl).eligible) {
      continue;
    }
    const key = endpointKey(target.baseUrl);
    if (coveredEndpoints.has(key)) continue;
    const secret = await params.getSecret(apiKeySecretName(record.id)).catch(() => undefined);
    if (secret?.trim()) {
      coveredEndpoints.add(key);
      results.push({ record, secret: secret.trim() });
    }
  }
  return results;
}
