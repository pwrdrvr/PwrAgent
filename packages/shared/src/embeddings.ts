import { evaluateApiKeyEligibility, type ApiKeyRecord } from "./api-keys";

/** Byte limits apply to the exact UTF-8 input after adding the purpose prefix. */
export const EMBEDDING_LIMITS = {
  maxInputs: 16,
  maxInputBytes: 4_096,
  maxBatchBytes: 32_768,
  maxDimensions: 4_096,
  maxPrefixBytes: 512,
} as const;

export const EMBEDDING_OPENAI_ENDPOINT = "https://api.openai.com/v1";
export const EMBEDDING_OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1";
export const EMBEDDING_LOCAL_DEFAULT_ENDPOINT = "http://127.0.0.1:8080/v1";
export const EMBEDDING_OPENAI_MODELS = ["text-embedding-3-small", "text-embedding-3-large"] as const;
export const EMBEDDING_OPENAI_DEFAULT_MODEL = EMBEDDING_OPENAI_MODELS[0];
export const EMBEDDING_QWEN_QUERY_PREFIX = "Instruct: Given a query about a software project, retrieve relevant code or project notes.\nQuery:";

export type EmbeddingProviderId = "openai" | "openrouter" | "custom" | "local";
export const EMBEDDINGS_EMBED_TOOL = "embeddings_embed";

export type EmbeddingPurpose = "query" | "document";

export type EmbeddingSettings = {
  provider: "off" | EmbeddingProviderId;
  model?: string;
  dimensions?: number;
  endpoint?: string;
  apiKeyId?: string;
  queryPrefix?: string;
  documentPrefix?: string;
  configVersion?: string;
  /** The owner supplies the endpoint and pinned model for this local selection. */
  managedLocal?: boolean;
  /** Owner-controlled profile setting for the agent tool only. */
  mcpAccess?: "off" | "local" | "openai";
};

export type EmbeddingSpace = Readonly<{
  id: string;
  provider: EmbeddingProviderId;
  model: string;
  dimensions: number;
  queryPrefix: string;
  documentPrefix: string;
  configVersion: string;
  locality: "local" | "external";
}>;

export type EmbeddingRequest = {
  purpose: EmbeddingPurpose;
  inputs: readonly string[];
  expectedSpaceId: string;
  /** Authorization from the owning feature. Never map a tool argument to this field. */
  allowExternal?: boolean;
};

export type EmbeddingResult = Pick<EmbeddingSpace, "provider" | "model" | "dimensions"> & {
  space: EmbeddingSpace;
  vectors: readonly (readonly number[])[];
  usage?: { inputTokens: number };
};

export function defaultOpenAIEmbeddingDimensions(model: string): number {
  return model === "text-embedding-3-large" ? 3072 : 1536;
}

export function embeddingKeyMatchesProvider(
  key: Pick<ApiKeyRecord, "provider" | "allowedFeatures" | "baseUrl">,
  provider: EmbeddingSettings["provider"],
  endpoint?: string,
): boolean {
  return key.provider === provider
    && (provider !== "custom" || Boolean(key.baseUrl && endpoint))
    && evaluateApiKeyEligibility(key, "embeddings", endpoint).eligible;
}

type EmbeddingUrl = {
  protocol: string;
  origin: string;
  pathname: string;
  port: string;
  username: string;
  password: string;
};
declare const URL: new (input: string) => EmbeddingUrl;

/** The configured base URL excludes the /embeddings method. */
export function normalizeEmbeddingEndpoint(
  provider: EmbeddingSettings["provider"],
  endpoint?: string,
): string | undefined {
  if (provider === "off") return undefined;
  if (provider === "openai") return EMBEDDING_OPENAI_ENDPOINT;
  if (provider === "openrouter") return EMBEDDING_OPENROUTER_ENDPOINT;
  const raw = endpoint?.trim();
  if (!raw || raw.length > 512 || /[\\?#\s]/u.test(raw)) return undefined;
  let url: EmbeddingUrl;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username || url.password || raw.includes("@")) return undefined;
  const path = url.pathname.replace(/\/+$/u, "");
  if (provider === "local") {
    // Comparing the original authority rejects shortened, hex and integer
    // IPv4 spellings that URL would silently canonicalize to loopback.
    const authority = /^https?:\/\/([^/]+)/u.exec(raw)?.[1];
    if (!authority || !/^(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/u.test(authority)) return undefined;
    if (path !== "" && path !== "/v1") return undefined;
    if (url.port === "0") return undefined;
    return `${url.origin}/v1`;
  }
  if (url.protocol !== "https:" || !/^https:\/\/[^/]+/u.test(raw)) return undefined;
  return `${url.origin}${path}`;
}
