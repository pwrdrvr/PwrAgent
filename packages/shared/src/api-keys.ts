/**
 * Centralized provider-level named API key vault contracts, compatibility rules,
 * prefix auto-detection, display fingerprinting, JWT expiry extraction, and
 * endpoint origin-pin safety.
 *
 * Security invariants:
 * - Secret values live ONLY in per-key encrypted `state.db` slots (`apiKey:<id>`).
 * - `ApiKeyRecord` (in `config.toml` under `[[api_keys.keys]]`) and
 *   `DesktopApiKeySnapshotEntry` (in renderer snapshots) NEVER carry raw secrets.
 * - `fingerprint` is display-only (`prefix…last4`) and always masks at least 4
 *   characters (or the whole value for short keys).
 * - `valueSha256Prefix` is an 8-hex-character SHA-256 prefix for duplicate
 *   detection and rotation-aware error clearing.
 */

export const API_KEY_PROVIDERS = [
  "openai",
  "typesafe",
  "mathos",
  "openrouter",
  "anthropic",
  "xai",
  "google",
  "custom",
] as const;

export type ApiKeyProvider = (typeof API_KEY_PROVIDERS)[number];

export const API_KEY_FEATURES = [
  "audio_transcription",
  "openai_decisions",
  "embeddings",
  "codex_model_provider",
  "decision_jev",
  "decision_local",
  "research_mathos",
  "claude_turn",
  "research_harness_model",
  "outpost_model_proxy",
  "agent_environment",
] as const;

export type ApiKeyFeatureId = (typeof API_KEY_FEATURES)[number];

export const API_KEY_EXPIRES_AT_SOURCES = ["user", "detected"] as const;
export type ApiKeyExpiresAtSource = (typeof API_KEY_EXPIRES_AT_SOURCES)[number];

export const API_KEY_EXPIRY_PRESETS = ["never", "30d", "90d", "1y"] as const;
export type ApiKeyExpiryPreset = (typeof API_KEY_EXPIRY_PRESETS)[number];

export const API_KEY_SECRET_PREFIX = "apiKey:" as const;
export type ApiKeySecretName = `${typeof API_KEY_SECRET_PREFIX}${string}`;

export const API_KEY_ID_PATTERN = /^ak_[A-Za-z0-9_-]{8,64}$/;
export const API_KEY_SHA256_PREFIX_PATTERN = /^[0-9a-f]{8}$/;
export const API_KEY_MAX_COUNT = 64;
export const API_KEY_NAME_MAX_LENGTH = 80;
export const API_KEY_NOTE_MAX_LENGTH = 500;
export const API_KEY_VALUE_MAX_LENGTH = 4096;
export const API_KEY_OPENAI_ID_MAX_LENGTH = 64;
export const API_KEY_EXPIRING_SOON_DAYS = 14;

export type ApiKeyProviderMeta = {
  id: ApiKeyProvider;
  label: string;
  shortLabel: string;
  keyPlaceholder: string;
  supportsOrgProject: boolean;
  supportsBaseUrl: boolean;
  supportsVerify: boolean;
  consoleUrl?: string;
};

export const API_KEY_PROVIDER_META: Readonly<Record<ApiKeyProvider, ApiKeyProviderMeta>> = {
  openai: {
    id: "openai",
    label: "OpenAI",
    shortLabel: "OpenAI",
    keyPlaceholder: "sk-proj-…",
    supportsOrgProject: true,
    supportsBaseUrl: false,
    supportsVerify: true,
    consoleUrl: "https://platform.openai.com/api-keys",
  },
  typesafe: {
    id: "typesafe",
    label: "TypeSafe",
    shortLabel: "TypeSafe",
    keyPlaceholder: "TypeSafe API key",
    supportsOrgProject: false,
    supportsBaseUrl: false,
    supportsVerify: true,
    consoleUrl: "https://console.typesafe.ai/",
  },
  mathos: {
    id: "mathos",
    label: "MathOS",
    shortLabel: "MathOS",
    keyPlaceholder: "nuc_ak_…",
    supportsOrgProject: false,
    supportsBaseUrl: false,
    supportsVerify: true,
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    shortLabel: "OpenRouter",
    keyPlaceholder: "sk-or-v1-…",
    supportsOrgProject: false,
    supportsBaseUrl: false,
    supportsVerify: true,
    consoleUrl: "https://openrouter.ai/keys",
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    shortLabel: "Anthropic",
    keyPlaceholder: "sk-ant-…",
    supportsOrgProject: false,
    supportsBaseUrl: false,
    supportsVerify: true,
    consoleUrl: "https://console.anthropic.com/settings/keys",
  },
  xai: {
    id: "xai",
    label: "xAI",
    shortLabel: "xAI",
    keyPlaceholder: "xai-…",
    supportsOrgProject: false,
    supportsBaseUrl: false,
    supportsVerify: true,
    consoleUrl: "https://console.x.ai/",
  },
  google: {
    id: "google",
    label: "Google",
    shortLabel: "Google",
    keyPlaceholder: "AIza…",
    supportsOrgProject: false,
    supportsBaseUrl: false,
    supportsVerify: true,
    consoleUrl: "https://aistudio.google.com/apikey",
  },
  custom: {
    id: "custom",
    label: "Custom",
    shortLabel: "Custom",
    keyPlaceholder: "Bearer token or API key",
    supportsOrgProject: false,
    supportsBaseUrl: true,
    supportsVerify: true,
  },
};

export type ApiKeyFeatureMeta = {
  id: ApiKeyFeatureId;
  label: string;
  shortLabel: string;
  description: string;
  defaultProvider: ApiKeyProvider;
  /** Whether a single profile-wide binding exists (vs per-target like Codex providers). */
  singleton: boolean;
};

export const API_KEY_FEATURE_META: Readonly<Record<ApiKeyFeatureId, ApiKeyFeatureMeta>> = {
  audio_transcription: {
    id: "audio_transcription",
    label: "Audio transcription",
    shortLabel: "Audio",
    description: "Composer microphone dictation via OpenAI Realtime API",
    defaultProvider: "openai",
    singleton: true,
  },
  openai_decisions: {
    id: "openai_decisions",
    label: "OpenAI Decisions",
    shortLabel: "OpenAI Decisions",
    description: "Registered decisions on OpenAI gpt-6-luna",
    defaultProvider: "openai",
    singleton: true,
  },
  embeddings: {
    id: "embeddings",
    label: "Embeddings",
    shortLabel: "Embeddings",
    description: "Text embeddings through the configured hosted provider",
    defaultProvider: "openai",
    singleton: true,
  },
  codex_model_provider: {
    id: "codex_model_provider",
    label: "Model providers",
    shortLabel: "Model providers",
    description: "OpenAI-compatible endpoints for Codex and OpenCode",
    defaultProvider: "custom",
    singleton: false,
  },
  decision_jev: {
    id: "decision_jev",
    label: "TypeSafe Jev",
    shortLabel: "TypeSafe Jev",
    description: "Hosted TypeSafe Jev decision model",
    defaultProvider: "typesafe",
    singleton: true,
  },
  decision_local: {
    id: "decision_local",
    label: "Local decision model",
    shortLabel: "Local Clef",
    description: "Optional bearer token for a local System One proxy",
    defaultProvider: "custom",
    singleton: true,
  },
  research_mathos: {
    id: "research_mathos",
    label: "MathOS Platform",
    shortLabel: "MathOS",
    description: "Open Math Harness swarm imports from the MathOS Platform",
    defaultProvider: "mathos",
    singleton: true,
  },
  claude_turn: {
    id: "claude_turn",
    label: "Claude Code turns",
    shortLabel: "Claude turns",
    description: "Allow profile routing rules to select this key for Claude Code turns",
    defaultProvider: "anthropic",
    singleton: false,
  },
  research_harness_model: {
    id: "research_harness_model",
    label: "Research bridge model",
    shortLabel: "Research model",
    description: "Hosted Chat Completions model for a custom Research bridge",
    defaultProvider: "custom",
    singleton: true,
  },
  outpost_model_proxy: {
    id: "outpost_model_proxy",
    label: "Outpost model proxy",
    shortLabel: "Outpost proxy",
    description: "Upstream API key held by host PwrAgent for a contained Outpost",
    defaultProvider: "custom",
    singleton: false,
  },
  agent_environment: {
    id: "agent_environment",
    label: "Agent environment",
    shortLabel: "Agent env",
    description: "Added to Claude Code or an ACP agent's environment when PwrAgent starts it",
    defaultProvider: "custom",
    singleton: false,
  },
};

/**
 * Features a new key gets only when the operator ticks them: each hands the
 * key to a process outside PwrAgent's own request code.
 */
export const API_KEY_OPT_IN_FEATURES: readonly ApiKeyFeatureId[] = ["claude_turn", "agent_environment"];

/** The features a new key starts with: every compatible one except the opt-in ones. */
export function defaultAllowedFeaturesForProvider(provider: ApiKeyProvider): ApiKeyFeatureId[] {
  return PROVIDER_COMPATIBLE_FEATURES[provider].filter((feature) => !API_KEY_OPT_IN_FEATURES.includes(feature));
}

const PROVIDER_COMPATIBLE_FEATURES: Readonly<Record<ApiKeyProvider, readonly ApiKeyFeatureId[]>> = {
  openai: [
    "audio_transcription",
    "openai_decisions",
    "embeddings",
    "codex_model_provider",
    "research_harness_model",
    "outpost_model_proxy",
    "agent_environment",
  ],
  typesafe: ["decision_jev"],
  mathos: [
    "research_mathos",
    "codex_model_provider",
    "research_harness_model",
    "outpost_model_proxy",
    "agent_environment",
  ],
  openrouter: ["embeddings", "codex_model_provider", "research_harness_model", "outpost_model_proxy", "agent_environment"],
  anthropic: ["claude_turn", "codex_model_provider", "research_harness_model", "outpost_model_proxy", "agent_environment"],
  xai: ["codex_model_provider", "research_harness_model", "outpost_model_proxy", "agent_environment"],
  google: ["codex_model_provider", "research_harness_model", "outpost_model_proxy", "agent_environment"],
  custom: [
    "codex_model_provider",
    "decision_local",
    "embeddings",
    "research_harness_model",
    "outpost_model_proxy",
    "agent_environment",
  ],
};

/** Non-secret API key metadata stored in `config.toml` under `[[api_keys.keys]]`. */
export type ApiKeyRecord = {
  id: string;
  provider: ApiKeyProvider;
  name: string;
  note?: string;
  fingerprint: string;
  valueSha256Prefix: string;
  organizationId?: string;
  projectId?: string;
  baseUrl?: string;
  expiresAt?: string;
  expiresAtSource?: ApiKeyExpiresAtSource;
  allowedFeatures: ApiKeyFeatureId[];
  createdAt: string;
  updatedAt: string;
};

/** In-memory auth error observed at runtime; cleared automatically on key rotation. */
export type ApiKeyLastAuthError = {
  message: string;
  at: string;
  feature?: ApiKeyFeatureId;
  statusCode?: number;
};

/** One feature (or custom Codex provider) currently bound to an API key. */
export type ApiKeyFeatureBinding = {
  feature: ApiKeyFeatureId;
  /** For `codex_model_provider`, the Codex model provider id. */
  targetId?: string;
  label: string;
};

/** Renderer-safe snapshot entry for one named key. Never contains the secret. */
export type DesktopApiKeySnapshotEntry = ApiKeyRecord & {
  secretStored: boolean;
  secretError?: string;
  lastAuthError?: ApiKeyLastAuthError;
  boundFeatures: ApiKeyFeatureBinding[];
};

/** Legacy single-purpose secret slots kept for lazy backward-compatible migration. */
export type LegacyApiKeySlotStatus = {
  audioTranscription: boolean;
  openaiDecisions: boolean;
  decisionJev: boolean;
  decisionLocal: boolean;
  researchMathos: boolean;
  /** Codex provider ids that still hold a legacy key in `codexModelProviderKeys`. */
  codexModelProviderIds: string[];
};

/** Renderer-safe summary of the API key vault attached to `DesktopSettingsSnapshot`. */
export type DesktopApiKeysSnapshot = {
  keys: DesktopApiKeySnapshotEntry[];
  legacySlots: LegacyApiKeySlotStatus;
};

export type ApiKeyExpiryClassification = {
  state: "none" | "ok" | "expiring_soon" | "expired";
  expiresAtMs?: number;
  daysRemaining?: number;
};

export type ApiKeyEligibility = {
  compatible: boolean;
  enabled: boolean;
  originMismatch: boolean;
  eligible: boolean;
};

export function isApiKeyProvider(value: unknown): value is ApiKeyProvider {
  return (
    typeof value === "string"
    && (API_KEY_PROVIDERS as readonly string[]).includes(value)
  );
}

export function isApiKeyFeatureId(value: unknown): value is ApiKeyFeatureId {
  return (
    typeof value === "string"
    && (API_KEY_FEATURES as readonly string[]).includes(value)
  );
}

export function isApiKeyExpiresAtSource(value: unknown): value is ApiKeyExpiresAtSource {
  return value === "user" || value === "detected";
}

export function isValidApiKeyId(value: unknown): value is string {
  return typeof value === "string" && API_KEY_ID_PATTERN.test(value);
}

export function apiKeySecretName(id: string): ApiKeySecretName {
  return `${API_KEY_SECRET_PREFIX}${id}`;
}

export function isApiKeySecretName(value: string): value is ApiKeySecretName {
  return (
    value.startsWith(API_KEY_SECRET_PREFIX)
    && isValidApiKeyId(value.slice(API_KEY_SECRET_PREFIX.length))
  );
}

export function apiKeyIdFromSecretName(value: string): string | undefined {
  if (!isApiKeySecretName(value)) return undefined;
  return value.slice(API_KEY_SECRET_PREFIX.length);
}

export function compatibleFeaturesForProvider(
  provider: ApiKeyProvider,
): readonly ApiKeyFeatureId[] {
  return PROVIDER_COMPATIBLE_FEATURES[provider];
}

export function compatibleProvidersForFeature(
  feature: ApiKeyFeatureId,
): ApiKeyProvider[] {
  return API_KEY_PROVIDERS.filter((provider) =>
    PROVIDER_COMPATIBLE_FEATURES[provider].includes(feature),
  );
}

export function isFeatureCompatibleWithProvider(
  provider: ApiKeyProvider,
  feature: ApiKeyFeatureId,
): boolean {
  return PROVIDER_COMPATIBLE_FEATURES[provider].includes(feature);
}

export function filterAllowedFeaturesForProvider(
  provider: ApiKeyProvider,
  features: readonly unknown[],
): ApiKeyFeatureId[] {
  const compatible = PROVIDER_COMPATIBLE_FEATURES[provider];
  const seen = new Set<ApiKeyFeatureId>();
  const result: ApiKeyFeatureId[] = [];
  for (const raw of features) {
    if (isApiKeyFeatureId(raw) && compatible.includes(raw) && !seen.has(raw)) {
      seen.add(raw);
      result.push(raw);
    }
  }
  return result;
}

/**
 * Specific prefixes must come before generic `sk-` so OpenRouter and Anthropic
 * keys are never misclassified as OpenAI.
 */
const PREFIX_PROVIDER_RULES: ReadonlyArray<{ prefix: string; provider: ApiKeyProvider }> = [
  { prefix: "sk-or-v1-", provider: "openrouter" },
  { prefix: "sk-or-", provider: "openrouter" },
  { prefix: "sk-ant-", provider: "anthropic" },
  { prefix: "sk-proj-", provider: "openai" },
  { prefix: "sk-svcacct-", provider: "openai" },
  { prefix: "sk-", provider: "openai" },
  { prefix: "nuc_ak_", provider: "mathos" },
  { prefix: "xai-", provider: "xai" },
  { prefix: "AIza", provider: "google" },
];

/** Ordered longest-first so display fingerprints keep the full known prefix. */
const FINGERPRINT_KNOWN_PREFIXES: readonly string[] = [
  "sk-svcacct-",
  "sk-or-v1-",
  "sk-proj-",
  "sk-ant-",
  "nuc_ak_",
  "sk-or-",
  "AIza",
  "xai-",
  "sk-",
];

/**
 * Infer provider from a pasted key's prefix. Returns undefined when the key
 * uses an unrecognized or opaque prefix (e.g., TypeSafe Jev or custom tokens).
 */
export function detectApiKeyProvider(rawKey: string): ApiKeyProvider | undefined {
  const key = rawKey.trim();
  if (!key) return undefined;
  for (const rule of PREFIX_PROVIDER_RULES) {
    if (key.startsWith(rule.prefix)) {
      return rule.provider;
    }
  }
  return undefined;
}

/**
 * Derive a display-only fingerprint (`sk-proj-…4a9f`) that never reveals the
 * secret. Always hides at least 4 characters (or masks the entire key when
 * length <= 8).
 */
export function deriveApiKeyFingerprint(rawKey: string): string {
  const key = rawKey.trim();
  if (key.length <= 8) {
    return "••••";
  }
  const suffix = key.slice(-4);
  for (const prefix of FINGERPRINT_KNOWN_PREFIXES) {
    if (key.startsWith(prefix) && key.length >= prefix.length + 8) {
      return `${prefix}…${suffix}`;
    }
  }
  if (key.length >= 12) {
    return `${key.slice(0, 4)}…${suffix}`;
  }
  return `…${suffix}`;
}

// Pure-JS Base64URL + UTF-8 decoding (packages/shared has no DOM or Node globals).
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP: ReadonlyMap<string, number> = new Map(
  Array.from(BASE64_ALPHABET, (char, index) => [char, index]),
);

function decodeBase64UrlToBytes(segment: string): Uint8Array | undefined {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return undefined;
  const standard = segment.replace(/-/g, "+").replace(/_/g, "/");
  const mod = standard.length % 4;
  if (mod === 1) return undefined;
  const padded = mod === 0 ? standard : standard + "=".repeat(4 - mod);
  const outLength = (padded.length / 4) * 3 - (padded.endsWith("==") ? 2 : padded.endsWith("=") ? 1 : 0);
  const bytes = new Uint8Array(outLength);
  let outIndex = 0;
  for (let i = 0; i < padded.length; i += 4) {
    const c0 = BASE64_LOOKUP.get(padded[i]!);
    const c1 = BASE64_LOOKUP.get(padded[i + 1]!);
    const c2Char = padded[i + 2]!;
    const c3Char = padded[i + 3]!;
    const c2 = c2Char === "=" ? 0 : BASE64_LOOKUP.get(c2Char);
    const c3 = c3Char === "=" ? 0 : BASE64_LOOKUP.get(c3Char);
    if (c0 === undefined || c1 === undefined || c2 === undefined || c3 === undefined) {
      return undefined;
    }
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIndex < outLength) bytes[outIndex++] = (triple >> 16) & 0xff;
    if (outIndex < outLength) bytes[outIndex++] = (triple >> 8) & 0xff;
    if (outIndex < outLength) bytes[outIndex++] = triple & 0xff;
  }
  return bytes;
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  let result = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      result += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i >= bytes.length) return undefined;
      const b1 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80) return undefined;
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) return undefined;
      result += String.fromCharCode(cp);
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 1 >= bytes.length) return undefined;
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return undefined;
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
      result += String.fromCharCode(cp);
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 2 >= bytes.length) return undefined;
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return undefined;
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) return undefined;
      const offset = cp - 0x10000;
      result += String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
    } else {
      return undefined;
    }
  }
  return result;
}

const MIN_JWT_EXP_SECONDS = 946_684_800; // 2000-01-01T00:00:00Z
const MAX_JWT_EXP_SECONDS = 7_258_118_400; // 2200-01-01T00:00:00Z

/**
 * Locally inspect a JWT-shaped bearer token (`header.payload.signature`) for
 * a numeric `exp` claim. Performs zero network calls and never throws.
 */
export function detectJwtExpiresAt(rawKey: string): string | undefined {
  const trimmed = rawKey.trim();
  const parts = trimmed.split(".");
  if (parts.length !== 3) return undefined;
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart) return undefined;
  if (signaturePart && !/^[A-Za-z0-9_-]+$/.test(signaturePart)) return undefined;
  const headerBytes = decodeBase64UrlToBytes(headerPart);
  const payloadBytes = decodeBase64UrlToBytes(payloadPart);
  if (!headerBytes || !payloadBytes) return undefined;
  const headerText = decodeUtf8(headerBytes);
  const payloadText = decodeUtf8(payloadBytes);
  if (!headerText || !payloadText) return undefined;
  try {
    const header: unknown = JSON.parse(headerText);
    const payload: unknown = JSON.parse(payloadText);
    if (!header || typeof header !== "object" || Array.isArray(header)) return undefined;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const exp = (payload as Record<string, unknown>).exp;
    if (
      typeof exp !== "number"
      || !Number.isFinite(exp)
      || !Number.isInteger(exp)
      || exp < MIN_JWT_EXP_SECONDS
      || exp > MAX_JWT_EXP_SECONDS
    ) {
      return undefined;
    }
    return new Date(exp * 1000).toISOString();
  } catch {
    return undefined;
  }
}

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const RFC3339_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1970 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day
  );
}

/**
 * Parse `YYYY-MM-DD` (end-of-day UTC) or RFC3339 into epoch milliseconds.
 * Rejects impossible calendar dates such as `2026-02-31`.
 */
export function parseApiKeyExpiresAt(value: string | undefined): number | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const dateOnly = DATE_ONLY_PATTERN.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isValidCalendarDate(year, month, day)) return undefined;
    return Date.UTC(year, month - 1, day, 23, 59, 59, 999);
  }
  const rfc = RFC3339_PATTERN.exec(trimmed);
  if (!rfc) return undefined;
  const year = Number(rfc[1]);
  const month = Number(rfc[2]);
  const day = Number(rfc[3]);
  const hour = Number(rfc[4]);
  const minute = Number(rfc[5]);
  const second = Number(rfc[6]);
  if (
    !isValidCalendarDate(year, month, day)
    || hour > 23
    || minute > 59
    || second > 59
  ) {
    return undefined;
  }
  const tz = rfc[8]!;
  if (tz !== "Z") {
    const tzHours = Number(tz.slice(1, 3));
    const tzMinutes = Number(tz.slice(4, 6));
    if (tzHours > 23 || tzMinutes > 59) return undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function normalizeApiKeyExpiresAt(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return parseApiKeyExpiresAt(trimmed) !== undefined ? trimmed : undefined;
}

const MS_PER_DAY = 86_400_000;

export function classifyApiKeyExpiry(
  expiresAt: string | undefined,
  nowMs: number = Date.now(),
): ApiKeyExpiryClassification {
  const expiresAtMs = parseApiKeyExpiresAt(expiresAt);
  if (expiresAtMs === undefined) {
    return { state: "none" };
  }
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) {
    return {
      state: "expired",
      expiresAtMs,
      daysRemaining: Math.floor(remainingMs / MS_PER_DAY),
    };
  }
  const daysRemaining = Math.ceil(remainingMs / MS_PER_DAY);
  if (remainingMs <= API_KEY_EXPIRING_SOON_DAYS * MS_PER_DAY) {
    return {
      state: "expiring_soon",
      expiresAtMs,
      daysRemaining,
    };
  }
  return {
    state: "ok",
    expiresAtMs,
    daysRemaining,
  };
}

export function formatApiKeyDateInput(expiresAt: string | undefined): string {
  if (!expiresAt) return "";
  const dateOnly = DATE_ONLY_PATTERN.exec(expiresAt.trim());
  if (dateOnly) return expiresAt.trim();
  const ms = parseApiKeyExpiresAt(expiresAt);
  if (ms === undefined) return "";
  const date = new Date(ms);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function computeExpiryPresetDate(
  preset: ApiKeyExpiryPreset,
  nowMs: number = Date.now(),
): string | undefined {
  if (preset === "never") return undefined;
  const days = preset === "30d" ? 30 : preset === "90d" ? 90 : 365;
  const target = new Date(nowMs + days * MS_PER_DAY);
  const year = String(target.getUTCFullYear()).padStart(4, "0");
  const month = String(target.getUTCMonth() + 1).padStart(2, "0");
  const day = String(target.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

type ParsedUrlLike = {
  protocol: string;
  hostname: string;
  port: string;
  origin: string;
  username: string;
  password: string;
  search: string;
  hash: string;
  toString(): string;
};
declare const URL: new (input: string) => ParsedUrlLike;

/**
 * Canonical origin (`scheme://host[:port]` with default ports stripped and
 * lowercase host) for endpoint origin-change checks.
 */
export function extractUrlOrigin(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (!parsed.hostname) return undefined;
    if (parsed.origin && parsed.origin !== "null") {
      return parsed.origin.toLowerCase();
    }
    const defaultPort =
      (parsed.protocol === "http:" && parsed.port === "80")
      || (parsed.protocol === "https:" && parsed.port === "443");
    const portSuffix = parsed.port && !defaultPort ? `:${parsed.port}` : "";
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${portSuffix}`;
  } catch {
    return undefined;
  }
}

/**
 * True when two valid endpoint URLs point to different origins (scheme, host,
 * or port), or when an endpoint changes from a valid URL to a different one.
 */
export function didEndpointOriginChange(
  previousUrl: string | undefined,
  nextUrl: string | undefined,
): boolean {
  const prevOrigin = extractUrlOrigin(previousUrl);
  const nextOrigin = extractUrlOrigin(nextUrl);
  if (!prevOrigin && !nextOrigin) return false;
  return prevOrigin !== nextOrigin;
}

export function validateApiKeyBaseUrl(
  value: string | undefined,
): { ok: true; value?: string } | { ok: false; error: string } {
  const trimmed = value?.trim();
  if (!trimmed) return { ok: true, value: undefined };
  let parsed: ParsedUrlLike;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Enter a valid http or https base URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Base URL must use http or https." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Do not include credentials in the base URL." };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: "Base URL cannot include a query string or fragment." };
  }
  const normalized = parsed.toString().replace(/\/+$/, "");
  return { ok: true, value: normalized };
}

export function validateApiKeyRawValue(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return "Paste an API key.";
  if (trimmed.length > API_KEY_VALUE_MAX_LENGTH) {
    return `API keys must be at most ${API_KEY_VALUE_MAX_LENGTH} characters.`;
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return "API keys must be a single line.";
  }
  return undefined;
}

export function validateApiKeyName(
  name: string,
  provider: ApiKeyProvider,
  existing: readonly Pick<ApiKeyRecord, "id" | "provider" | "name">[],
  excludeId?: string,
): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return "Enter a name for this API key.";
  if (trimmed.length > API_KEY_NAME_MAX_LENGTH) {
    return `Name must be at most ${API_KEY_NAME_MAX_LENGTH} characters.`;
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return "Name must be a single line.";
  }
  const normalized = trimmed.toLowerCase();
  const conflict = existing.some(
    (entry) =>
      entry.id !== excludeId
      && entry.provider === provider
      && entry.name.trim().toLowerCase() === normalized,
  );
  if (conflict) {
    return `Another ${API_KEY_PROVIDER_META[provider].label} key is already named "${trimmed}".`;
  }
  return undefined;
}

export function validateApiKeyNote(note: string | undefined): string | undefined {
  if (!note) return undefined;
  const trimmed = note.trim();
  if (trimmed.length > API_KEY_NOTE_MAX_LENGTH) {
    return `Note must be at most ${API_KEY_NOTE_MAX_LENGTH} characters.`;
  }
  if (/\0/.test(trimmed)) {
    return "Note cannot contain null characters.";
  }
  return undefined;
}

export function validateOpenAiDashboardId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > API_KEY_OPENAI_ID_MAX_LENGTH || /\s/.test(trimmed)) {
    return `Use up to ${API_KEY_OPENAI_ID_MAX_LENGTH} characters with no spaces.`;
  }
  return undefined;
}

/** Suggest a unique default name for a provider, such as `"OpenAI"` or `"OpenAI 2"`. */
export function suggestApiKeyName(
  provider: ApiKeyProvider,
  existing: readonly Pick<ApiKeyRecord, "provider" | "name">[],
): string {
  const base = API_KEY_PROVIDER_META[provider].label;
  const taken = new Set(
    existing
      .filter((entry) => entry.provider === provider)
      .map((entry) => entry.name.trim().toLowerCase()),
  );
  if (!taken.has(base.toLowerCase())) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base} ${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * Determine whether a named key can be used for a given feature (and optional
 * target endpoint URL when the key has a `baseUrl` origin pin).
 */
export function evaluateApiKeyEligibility(
  key: Pick<ApiKeyRecord, "provider" | "allowedFeatures" | "baseUrl">,
  feature: ApiKeyFeatureId,
  endpointUrl?: string,
): ApiKeyEligibility {
  const compatible = isFeatureCompatibleWithProvider(key.provider, feature);
  const enabled = compatible && key.allowedFeatures.includes(feature);
  const originMismatch = Boolean(
    key.baseUrl
    && endpointUrl
    && didEndpointOriginChange(key.baseUrl, endpointUrl),
  );
  return {
    compatible,
    enabled,
    originMismatch,
    eligible: enabled && !originMismatch,
  };
}

export function findDuplicateApiKeys<T extends Pick<ApiKeyRecord, "id" | "valueSha256Prefix">>(
  keys: readonly T[],
  valueSha256Prefix: string,
  excludeId?: string,
): T[] {
  const normalized = valueSha256Prefix.trim().toLowerCase();
  if (!API_KEY_SHA256_PREFIX_PATTERN.test(normalized)) return [];
  return keys.filter(
    (entry) =>
      entry.id !== excludeId
      && entry.valueSha256Prefix.toLowerCase() === normalized,
  );
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Pure-JS 8-hex-char SHA-256 prefix of a trimmed key value for duplicate
 * detection and rotation-aware error clearing. Matches Node `crypto.createHash("sha256")`.
 */
export function computeApiKeySha256Prefix(rawKey: string): string {
  const input = encodeUtf8(rawKey.trim());
  const bitLen = input.length * 8;
  const paddedLen = Math.ceil((input.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(input);
  buf[input.length] = 0x80;
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  buf[paddedLen - 8] = (highBits >>> 24) & 0xff;
  buf[paddedLen - 7] = (highBits >>> 16) & 0xff;
  buf[paddedLen - 6] = (highBits >>> 8) & 0xff;
  buf[paddedLen - 5] = highBits & 0xff;
  buf[paddedLen - 4] = (lowBits >>> 24) & 0xff;
  buf[paddedLen - 3] = (lowBits >>> 16) & 0xff;
  buf[paddedLen - 2] = (lowBits >>> 8) & 0xff;
  buf[paddedLen - 1] = lowBits & 0xff;

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Int32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const idx = offset + i * 4;
      w[i] =
        ((buf[idx]! << 24)
          | (buf[idx + 1]! << 16)
          | (buf[idx + 2]! << 8)
          | buf[idx + 3]!)
        | 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  return (h0 >>> 0).toString(16).padStart(8, "0");
}

/**
 * Resiliently parse one `[[api_keys.keys]]` metadata record from config.
 * Invalid entries are skipped individually rather than discarding the vault.
 */
export function normalizeApiKeyRecord(raw: unknown): ApiKeyRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entry = raw as Record<string, unknown>;
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  if (!isValidApiKeyId(id)) return undefined;
  if (!isApiKeyProvider(entry.provider)) return undefined;
  const provider = entry.provider;
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  if (!name || name.length > API_KEY_NAME_MAX_LENGTH || /[\0\r\n]/.test(name)) {
    return undefined;
  }
  const fingerprint = typeof entry.fingerprint === "string" ? entry.fingerprint.trim() : "";
  if (!fingerprint || fingerprint.length > 32) return undefined;
  const shaPrefix = typeof entry.valueSha256Prefix === "string"
    ? entry.valueSha256Prefix.trim().toLowerCase()
    : "";
  if (!API_KEY_SHA256_PREFIX_PATTERN.test(shaPrefix)) return undefined;
  const noteRaw = typeof entry.note === "string" ? entry.note.trim() : undefined;
  const note = noteRaw && noteRaw.length <= API_KEY_NOTE_MAX_LENGTH && !/\0/.test(noteRaw)
    ? noteRaw
    : undefined;
  const orgRaw = provider === "openai" && typeof entry.organizationId === "string"
    ? entry.organizationId.trim()
    : undefined;
  const organizationId = orgRaw && !validateOpenAiDashboardId(orgRaw) ? orgRaw : undefined;
  const projRaw = provider === "openai" && typeof entry.projectId === "string"
    ? entry.projectId.trim()
    : undefined;
  const projectId = projRaw && !validateOpenAiDashboardId(projRaw) ? projRaw : undefined;
  const baseUrlValidated = provider === "custom" && typeof entry.baseUrl === "string"
    ? validateApiKeyBaseUrl(entry.baseUrl)
    : undefined;
  const baseUrl = baseUrlValidated?.ok ? baseUrlValidated.value : undefined;
  const expiresAt = normalizeApiKeyExpiresAt(entry.expiresAt);
  const expiresAtSource = expiresAt && isApiKeyExpiresAtSource(entry.expiresAtSource)
    ? entry.expiresAtSource
    : expiresAt
      ? "user"
      : undefined;
  const allowedFeatures = Array.isArray(entry.allowedFeatures)
    ? filterAllowedFeaturesForProvider(provider, entry.allowedFeatures)
    : [];
  const createdAt = typeof entry.createdAt === "string" && entry.createdAt.trim()
    ? entry.createdAt.trim()
    : new Date(0).toISOString();
  const updatedAt = typeof entry.updatedAt === "string" && entry.updatedAt.trim()
    ? entry.updatedAt.trim()
    : createdAt;
  return {
    id,
    provider,
    name,
    ...(note ? { note } : {}),
    fingerprint,
    valueSha256Prefix: shaPrefix,
    ...(organizationId ? { organizationId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(expiresAt ? { expiresAt, expiresAtSource } : {}),
    allowedFeatures,
    createdAt,
    updatedAt,
  };
}

/**
 * Normalize a list of `ApiKeyRecord` entries, enforcing unique ids and
 * case-insensitively unique names per provider (first valid entry wins).
 */
export function normalizeApiKeyRecords(raw: unknown): ApiKeyRecord[] {
  if (!Array.isArray(raw)) return [];
  const result: ApiKeyRecord[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const item of raw) {
    if (result.length >= API_KEY_MAX_COUNT) break;
    const record = normalizeApiKeyRecord(item);
    if (!record) continue;
    const nameKey = `${record.provider}\u0000${record.name.toLowerCase()}`;
    if (seenIds.has(record.id) || seenNames.has(nameKey)) continue;
    seenIds.add(record.id);
    seenNames.add(nameKey);
    result.push(record);
  }
  return result;
}
