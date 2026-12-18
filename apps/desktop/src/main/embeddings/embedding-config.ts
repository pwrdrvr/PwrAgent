import { createHash } from "node:crypto";
import { createEmbeddingSpace } from "@pwragent/owner-core/embeddings";
import {
  EMBEDDING_LIMITS,
  EMBEDDING_OPENAI_DEFAULT_MODEL,
  EMBEDDING_OPENAI_MODELS,
  defaultOpenAIEmbeddingDimensions,
  embeddingKeyMatchesProvider,
  normalizeEmbeddingEndpoint,
  type EmbeddingSettings,
} from "@pwragent/shared/embeddings";
import { isValidApiKeyId, type ApiKeyRecord } from "@pwragent/shared/api-keys";
import { MANAGED_EMBEDDING_MODEL, MANAGED_EMBEDDING_REVISION } from "./managed-embedding-manifest";

export type ActiveEmbeddingSettings = EmbeddingSettings & {
  provider: Exclude<EmbeddingSettings["provider"], "off">;
  model: string;
  dimensions: number;
  endpoint: string;
  configVersion: string;
};

export function resolveEmbeddingSettings(settings?: EmbeddingSettings): ActiveEmbeddingSettings | null {
  if (!settings || settings.provider === "off") return null;
  const { provider, queryPrefix, documentPrefix } = settings;
  if (provider === "local" && settings.managedLocal === true) {
    const model = MANAGED_EMBEDDING_MODEL;
    return {
      provider, managedLocal: true, model: model.id, dimensions: model.dimensions,
      // Used only as a normalized configuration placeholder. Dispatch
      // requires the owner process and substitutes its authenticated address.
      endpoint: "http://127.0.0.1:1/v1", configVersion: MANAGED_EMBEDDING_REVISION,
      queryPrefix: model.queryPrefix, mcpAccess: settings.mcpAccess === "local" ? "local" : "off",
    };
  }
  if (provider !== "openai" && provider !== "openrouter" && provider !== "custom" && provider !== "local") {
    return null;
  }
  if ([settings.model, settings.configVersion, settings.endpoint, queryPrefix, documentPrefix]
    .some((value) => value !== undefined && typeof value !== "string")) return null;
  const model = settings.model?.trim() || (provider === "openai" ? EMBEDDING_OPENAI_DEFAULT_MODEL : "");
  if (!model || model.length > 200 || /[\u0000-\u001F\u007F]/u.test(model)) return null;
  if (provider === "openai" && !EMBEDDING_OPENAI_MODELS.some((candidate) => candidate === model)) return null;
  const maxDimensions = provider === "openai" ? defaultOpenAIEmbeddingDimensions(model) : EMBEDDING_LIMITS.maxDimensions;
  const dimensions = settings.dimensions ?? (provider === "openai" ? maxDimensions : undefined);
  if (dimensions === undefined || !Number.isInteger(dimensions) || dimensions < 1 || dimensions > maxDimensions) return null;
  const endpoint = normalizeEmbeddingEndpoint(provider, settings.endpoint);
  if (!endpoint) return null;
  const configVersion = settings.configVersion?.trim() || "1";
  if (configVersion.length > 80 || !/^[a-zA-Z0-9._:-]+$/u.test(configVersion)) return null;
  for (const prefix of [queryPrefix, documentPrefix]) {
    if (prefix !== undefined && Buffer.byteLength(prefix, "utf8") > EMBEDDING_LIMITS.maxPrefixBytes) return null;
  }
  const apiKeyId = provider !== "local" && isValidApiKeyId(settings.apiKeyId) ? settings.apiKeyId : undefined;
  return {
    provider, model, dimensions, endpoint, configVersion, queryPrefix, documentPrefix, apiKeyId,
    mcpAccess: settings.mcpAccess === provider ? settings.mcpAccess : "off",
  };
}

export function eligibleEmbeddingKey(
  settings: ActiveEmbeddingSettings,
  records: readonly ApiKeyRecord[],
): ApiKeyRecord | undefined {
  if (settings.provider === "local") return undefined;
  return records.find((record) => record.id === settings.apiKeyId
    && embeddingKeyMatchesProvider(record, settings.provider, settings.endpoint));
}

export function embeddingSpaceForSettings(settings: ActiveEmbeddingSettings) {
  const { provider, model, dimensions, endpoint, configVersion } = settings;
  return createEmbeddingSpace({
    provider, model, dimensions, configVersion,
    queryPrefix: settings.queryPrefix ?? "",
    documentPrefix: settings.documentPrefix ?? "",
    locality: provider === "local" ? "local" : "external",
  }, settings.managedLocal ? "managed-local" : endpoint);
}

export function embeddingConfigurationId(
  settings: ActiveEmbeddingSettings,
  key: ApiKeyRecord | undefined,
  keyPresent: boolean,
): string {
  const identity = JSON.stringify([
    embeddingSpaceForSettings(settings).id, settings.apiKeyId, key?.valueSha256Prefix,
    key?.organizationId, key?.projectId, keyPresent,
  ]);
  return createHash("sha256").update(identity).digest("hex");
}
