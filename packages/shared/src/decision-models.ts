import { isValidApiKeyId } from "./api-keys";

/**
 * Decision models answer typed questions (choice, score, yes/no) with a
 * probability for every allowed answer instead of generating text. PwrAgent
 * knows two providers: a local one (Cloudflare's Clef, served on this Mac,
 * for example by PwrSuiteLab's Clef runtime) and TypeSafe's hosted Jev.
 * Both speak TypeSafe's System One API, so they differ only in where requests
 * go, which key they carry, and which model they name.
 */
export type DecisionProviderId = "local" | "jev";
export type DecisionModelChoice = DecisionProviderId | "off";

export const DECISION_PROVIDER_IDS = ["local", "jev"] as const satisfies readonly DecisionProviderId[];

/** Appended to a provider's base URL, as TypeSafe's SDK does. */
export const DECISION_SYSTEM_ONE_PATH = "/v1/systemone";
export const DECISION_LOCAL_DEFAULT_ENDPOINT = "http://127.0.0.1:8787";
/** PwrSuiteLab's Clef runtime accepts this model id and rejects any other. */
export const DECISION_LOCAL_DEFAULT_MODEL = "clef-flash";
export const DECISION_JEV_ENDPOINT = "https://api.typesafe.ai";
export const DECISION_JEV_US_ENDPOINT = "https://api.us.typesafe.ai";
export const DECISION_JEV_DEFAULT_MODEL = "jev-latest";
/** Usage-ledger provider for TypeSafe Jev. Never `openai` or `openai_decisions`. */
export const TYPESAFE_JEV_PROVIDER = "typesafe_jev";
/** Verified against docs.typesafe.ai/api/system-one, docs.typesafe.ai/models and help.typesafe.ai/articles/5187202169-how-much-does-jev-cost. */
export const TYPESAFE_JEV_PRICING_CATALOG_ID = "typesafe-jev";
export const TYPESAFE_JEV_PRICING_CATALOG_VERSION = "2026-12-26";
export const JEV_116_PROMO_EFFECTIVE_FROM = Date.UTC(2026, 11, 16);
export const JEV_116_PROMO_EFFECTIVE_TO = Date.UTC(2027, 0, 1);
export const TYPESAFE_JEV_RATES_MICROS_PER_MILLION = {
  standardGlobal: 42_000,
  standardUs: 46_200,
  promo116Global: 21_000,
  promo116Us: 23_100,
  output: 0,
} as const;

export type DecisionImageMimeType = "image/png" | "image/jpeg";

export const DECISION_IMAGE_MAX_COUNT = 4;
const DECISION_IMAGE_MIME_TYPES: readonly DecisionImageMimeType[] = ["image/png", "image/jpeg"];
// 512 KiB encodes to ~683 KiB, leaving room in the 1 MiB HTTP MCP body for
// the 256 KiB evidence value and the tool envelope on a registered call.
const DECISION_IMAGE_MAX_DECODED_BYTES = 512 * 1024;
const DECISION_IMAGE_LIMITS = {
  mimeTypes: DECISION_IMAGE_MIME_TYPES,
  maxImages: DECISION_IMAGE_MAX_COUNT,
  maxBytesPerImage: DECISION_IMAGE_MAX_DECODED_BYTES,
  maxTotalBytes: DECISION_IMAGE_MAX_DECODED_BYTES,
  minSide: 1,
  maxSide: 4096,
} as const;

/** PwrAgent's accepted subset of provider formats and request sizes. */
export type DecisionImageCapabilities =
  | { supported: false }
  | (Omit<typeof DECISION_IMAGE_LIMITS, "minSide" | "maxSide"> & {
      supported: true;
      experimental: boolean;
      minSide: number;
      maxSide: number;
    });

/** Used by registration, invocation, and provider disclosure. */
export function decisionImageCapabilities(
  provider: "openai" | DecisionProviderId,
  model?: string,
): DecisionImageCapabilities {
  switch (provider) {
    // https://developers.openai.com/api/docs/guides/decisions#evaluate-an-image
    case "openai":
      return { ...DECISION_IMAGE_LIMITS, supported: true, experimental: false };
    // https://huggingface.co/Cloudflare/clef-flash#jev--systemone-api
    // PwrSuiteLab's System One transport also serves the live voice camera.
    case "local":
      return /^(?:cloudflare\/)?clef(?:-flash)?$/i.test(model ?? DECISION_LOCAL_DEFAULT_MODEL)
        ? { ...DECISION_IMAGE_LIMITS, supported: true, experimental: false }
        : { supported: false };
    // https://docs.typesafe.ai/images and https://docs.typesafe.ai/models
    // document Jev 1.13, 1.14, and 1.16 with PNG/JPEG images, 280–1568 px on
    // each side, and aliases jev-latest and jev-preview.
    case "jev":
      return /^jev-(?:latest|preview|1\.(?:13|14|16)(?:\.\d+)?)$/.test(model ?? DECISION_JEV_DEFAULT_MODEL)
        ? { ...DECISION_IMAGE_LIMITS, supported: true, experimental: true, minSide: 280, maxSide: 1568 }
        : { supported: false };
  }
}

export function decisionImageCapabilityLabel(capability: DecisionImageCapabilities): string {
  if (!capability.supported) return "Images unavailable for this model";
  const limits = `up to ${capability.maxImages} PNG or JPEG images`;
  return capability.experimental ? `Experimental image input · ${limits}` : `Image input · ${limits}`;
}

/** A model id a provider accepts, as Settings lists it. */
export type DecisionModelInfo = {
  id: string;
  description?: string;
};

/**
 * The models PwrAgent knows each provider accepts, so Settings can offer a
 * choice before the provider has been asked. Default first.
 * https://docs.typesafe.ai/models lists Jev's aliases and versioned ids;
 * PwrSuiteLab's Clef runtime serves only clef-flash.
 */
export const DECISION_KNOWN_MODELS: Record<DecisionProviderId, readonly DecisionModelInfo[]> = {
  local: [
    { id: DECISION_LOCAL_DEFAULT_MODEL, description: "Cloudflare's Clef, as PwrSuiteLab serves it" },
  ],
  jev: [
    { id: DECISION_JEV_DEFAULT_MODEL, description: "The newest stable Jev" },
    { id: "jev-preview", description: "Jev's preview build, when there is one" },
    { id: "jev-1.16.0", description: "Jev 1.16, LTSafe pinned" },
    { id: "jev-1.14.0", description: "Jev 1.14, pinned" },
    { id: "jev-1.13.0", description: "Jev 1.13, pinned" },
  ],
};

/** What a provider's `GET /v1/models` answered, for the Model picker. */
export type DecisionModelListing =
  | { ok: true; models: DecisionModelInfo[] }
  /** `unreachable`: nothing answered at all, as when no server is running. */
  | { ok: false; detail: string; unreachable?: true };

export type DecisionModelOption = DecisionModelInfo & {
  /** listed: the provider offers it now; known: PwrAgent's catalog; saved: only in Settings. */
  source: "listed" | "known" | "saved";
};

/**
 * The Model picker's choices: what the provider lists, then the known
 * models it did not list, then a saved id neither mentions, so the saved
 * model is always a choice and no id appears twice. The default model
 * leads its group.
 */
export function decisionModelOptions(input: {
  provider: DecisionProviderId;
  saved?: string;
  listed?: readonly DecisionModelInfo[];
}): DecisionModelOption[] {
  const fallback = input.provider === "local" ? DECISION_LOCAL_DEFAULT_MODEL : DECISION_JEV_DEFAULT_MODEL;
  const known = DECISION_KNOWN_MODELS[input.provider];
  const seen = new Set<string>();
  const options: DecisionModelOption[] = [];
  const add = (model: DecisionModelInfo, source: DecisionModelOption["source"]) => {
    const id = model.id.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const description = model.description?.trim()
      || known.find((entry) => entry.id === id)?.description;
    options.push({ id, ...(description ? { description } : {}), source });
  };
  const defaultFirst = (models: readonly DecisionModelInfo[]) =>
    [...models].sort((a, b) => Number(b.id.trim() === fallback) - Number(a.id.trim() === fallback));
  for (const model of defaultFirst(input.listed ?? [])) add(model, "listed");
  for (const model of known) add(model, "known");
  add({ id: input.saved ?? fallback }, "saved");
  return options;
}

/** Where to try each provider, for the Settings rows that suggest them. */
export const DECISION_PROVIDER_LINKS = {
  clefModel: "https://huggingface.co/Cloudflare/clef-flash",
  clefAnnouncement: "https://blog.cloudflare.com/clef-decision-models/",
  jevDocs: "https://docs.typesafe.ai/",
  jevConsole: "https://console.typesafe.ai/",
} as const;

export type DesktopDecisionModelSettings = {
  /** The decision model PwrAgent uses. Absent = off: nothing is set up. */
  model?: DecisionModelChoice;
  /** Live voice sends camera frames to the decision model. Absent = on. */
  cameraCues?: boolean;
  local?: {
    /** Agents may run decisions on it and live voice may use it. Absent = on. */
    enabled?: boolean;
    /** Base URL of the local server. Absent = {@link DECISION_LOCAL_DEFAULT_ENDPOINT}. */
    endpoint?: string;
    /** Absent = {@link DECISION_LOCAL_DEFAULT_MODEL}. */
    model?: string;
    /** Named API key id from `[[api_keys.keys]]`. */
    apiKeyId?: string;
  };
  jev?: {
    /** Agents may run decisions on it. Absent = on. */
    enabled?: boolean;
    /** Absent = {@link DECISION_JEV_DEFAULT_MODEL}. */
    model?: string;
    /** Named API key id from `[[api_keys.keys]]`. */
    apiKeyId?: string;
  };
};

export type DecisionModelResolution = {
  /**
   * The decision model in effect: the saved choice, or "off" while that
   * provider is turned off. Turning it back on restores the choice.
   */
  model: DecisionModelChoice;
  /** The saved choice, whether or not its provider is on. */
  chosenModel: DecisionModelChoice;
  enabled: Record<DecisionProviderId, boolean>;
  localEndpoint: string;
  localModel: string;
  jevModel: string;
  cameraCues: boolean;
};

export function resolveDecisionModelSettings(
  settings: DesktopDecisionModelSettings | undefined,
): DecisionModelResolution {
  const chosenModel = settings?.model ?? "off";
  const enabled = {
    local: settings?.local?.enabled ?? true,
    jev: settings?.jev?.enabled ?? true,
  };
  return {
    model: chosenModel !== "off" && !enabled[chosenModel] ? "off" : chosenModel,
    chosenModel,
    enabled,
    localEndpoint: settings?.local?.endpoint ?? DECISION_LOCAL_DEFAULT_ENDPOINT,
    localModel: settings?.local?.model ?? DECISION_LOCAL_DEFAULT_MODEL,
    jevModel: settings?.jev?.model ?? DECISION_JEV_DEFAULT_MODEL,
    cameraCues: settings?.cameraCues ?? true,
  };
}

type ParsedLocalEndpoint = { scheme: string; host: string; port?: string };

/** Hand-parsed: this package runs without DOM or Node globals, so no `URL`. */
function parseLocalEndpoint(endpoint: string): ParsedLocalEndpoint | string {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)([?#].*)?$/.exec(endpoint.trim());
  if (!match) return "Enter a URL such as http://127.0.0.1:8787.";
  const scheme = match[1]!.toLowerCase();
  if (scheme !== "http" && scheme !== "https") return "Use an http or https URL.";
  const authority = match[2]!;
  if (authority.includes("@")) return "Remove the user name and password from the URL.";
  if ((match[3] && match[3] !== "/") || match[4]) return "Enter only the server address, without a path.";
  const hostPort = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(authority);
  if (!hostPort || (hostPort[2] !== undefined && Number(hostPort[2]) > 65535)) {
    return "Enter a URL such as http://127.0.0.1:8787.";
  }
  return { scheme, host: hostPort[1]!.toLowerCase(), port: hostPort[2] };
}

/**
 * A local endpoint must be an http(s) URL on this Mac with no path, query,
 * credentials or fragment. Camera frames go only to it, so "local" means
 * loopback, not merely the local network. Returns the problem, or undefined.
 */
export function decisionLocalEndpointProblem(endpoint: string): string | undefined {
  const parsed = parseLocalEndpoint(endpoint);
  if (typeof parsed === "string") return parsed;
  const host = parsed.host.replace(/^\[|\]$/g, "");
  const loopback =
    host === "localhost"
    || host.endsWith(".localhost")
    || host === "::1"
    || /^127(?:\.\d{1,3}){3}$/.test(host);
  return loopback ? undefined : "Use an address on this Mac, such as 127.0.0.1 or localhost.";
}

/** The base URL in the one spelling the client builds paths from. */
export function normalizeDecisionLocalEndpoint(endpoint: string): string | undefined {
  if (decisionLocalEndpointProblem(endpoint)) return undefined;
  const parsed = parseLocalEndpoint(endpoint) as ParsedLocalEndpoint;
  return `${parsed.scheme}://${parsed.host}${parsed.port ? `:${parsed.port}` : ""}`;
}

export type DecisionCameraCueAvailability =
  | { available: true; endpoint: string; model: string }
  | { available: false; reason: string };

/** Camera frames never leave this Mac: cues need the local decision model. */
export function decisionCameraCueAvailability(
  settings: DesktopDecisionModelSettings | undefined,
): DecisionCameraCueAvailability {
  const resolved = resolveDecisionModelSettings(settings);
  if (!resolved.enabled.local && resolved.chosenModel === "local") {
    return { available: false, reason: "The local decision model is off in Settings → AI Providers." };
  }
  if (resolved.model === "off") {
    return { available: false, reason: "Choose a decision model in Settings → AI Providers to use camera cues." };
  }
  if (!resolved.cameraCues) {
    return { available: false, reason: "Camera cues are off in Settings → AI Providers." };
  }
  if (resolved.model !== "local") {
    return { available: false, reason: "Camera cues need the local decision model, so frames stay on this Mac." };
  }
  return { available: true, endpoint: resolved.localEndpoint, model: resolved.localModel };
}

/** Result of a Settings "Check" on a decision provider. */
export type DecisionProviderCheck =
  | { ok: true; detail: string }
  | { ok: false; detail: string };

/** A model id: trimmed, non-blank, at most 200 characters. */
function modelId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length <= 200 ? value.trim() || undefined : undefined;
}

/**
 * Drops what this build cannot use: an unknown model choice, a local endpoint
 * that is not on this Mac, a blank model id. A provider that is on drops its
 * `enabled` key, since on is the default. Returns undefined when nothing
 * is left, so an all-default section is not written.
 */
export function normalizeDecisionModelSettings(value: {
  model?: unknown;
  cameraCues?: unknown;
  localEndpoint?: unknown;
  localModel?: unknown;
  jevModel?: unknown;
  localEnabled?: unknown;
  jevEnabled?: unknown;
  localApiKeyId?: unknown;
  jevApiKeyId?: unknown;
}): DesktopDecisionModelSettings | undefined {
  const model = value.model === "local" || value.model === "jev" || value.model === "off" ? value.model : undefined;
  const cameraCues = typeof value.cameraCues === "boolean" ? value.cameraCues : undefined;
  const endpoint = typeof value.localEndpoint === "string" ? normalizeDecisionLocalEndpoint(value.localEndpoint) : undefined;
  const localModel = modelId(value.localModel);
  const jevModel = modelId(value.jevModel);
  const localApiKeyId = isValidApiKeyId(value.localApiKeyId) ? value.localApiKeyId : undefined;
  const jevApiKeyId = isValidApiKeyId(value.jevApiKeyId) ? value.jevApiKeyId : undefined;
  // Only "off" is written: on is the default, so an absent key means on.
  const localOff = value.localEnabled === false;
  const jevOff = value.jevEnabled === false;
  const local = {
    ...(localOff ? { enabled: false } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(localModel ? { model: localModel } : {}),
    ...(localApiKeyId ? { apiKeyId: localApiKeyId } : {}),
  };
  const jev = {
    ...(jevOff ? { enabled: false } : {}),
    ...(jevModel ? { model: jevModel } : {}),
    ...(jevApiKeyId ? { apiKeyId: jevApiKeyId } : {}),
  };
  if (model === undefined && cameraCues === undefined && !Object.keys(local).length && !Object.keys(jev).length) {
    return undefined;
  }
  return {
    ...(model ? { model } : {}),
    ...(cameraCues === undefined ? {} : { cameraCues }),
    ...(Object.keys(local).length ? { local } : {}),
    ...(Object.keys(jev).length ? { jev } : {}),
  };
}

/** Every provider an agent can run a decision on, in the order agents prefer them. */
export type DecisionRunProvider = "openai" | DecisionProviderId;

export type DecisionProviderReadinessInput = {
  decisionModels: DesktopDecisionModelSettings | undefined;
  /** OpenAI Decisions is on in Settings (the default). */
  openaiEnabled: boolean;
  openaiKey: boolean;
  jevKey: boolean;
};

export type DecisionProviderReadiness = {
  provider: DecisionRunProvider;
  enabled: boolean;
  /** Settings hold everything an agent needs to run a decision on it. */
  ready: boolean;
  /**
   * What an enabled provider that is not ready lacks: an API key, or, for
   * the local model, being chosen as the decision model.
   */
  missing?: "key" | "choice";
};

export type DecisionProvidersReadiness = {
  /** OpenAI Decisions, TypeSafe Jev, then the local model. */
  providers: DecisionProviderReadiness[];
  /** The provider a decision that names none runs on. */
  defaultProvider: DecisionRunProvider;
};

/**
 * What the Decisions tab and its setup dialog say about each provider, and
 * which one an agent gets by default. The default follows the owner's
 * pick (`resolveDefaultDecisionProvider`): OpenAI when it is on with a key,
 * else the decision model chosen under Defaults → Decisions, else Jev when
 * it is on with a key, else the first provider that is on. A local model
 * counts as ready only once it is chosen: nothing says a server is running
 * at the default address until the operator says so.
 */
export function decisionProvidersReadiness(input: DecisionProviderReadinessInput): DecisionProvidersReadiness {
  const resolved = resolveDecisionModelSettings(input.decisionModels);
  const enabled: Record<DecisionRunProvider, boolean> = {
    openai: input.openaiEnabled,
    jev: resolved.enabled.jev,
    local: resolved.enabled.local,
  };
  const ready: Record<DecisionRunProvider, boolean> = {
    openai: enabled.openai && input.openaiKey,
    jev: enabled.jev && input.jevKey,
    local: enabled.local && resolved.model === "local",
  };
  const order: DecisionRunProvider[] = ["openai", "jev", "local"];
  const providers = order.map((provider): DecisionProviderReadiness => ({
    provider,
    enabled: enabled[provider],
    ready: ready[provider],
    ...(enabled[provider] && !ready[provider] ? { missing: provider === "local" ? "choice" : "key" } : {}),
  }));
  const chosen = resolved.model;
  const defaultProvider: DecisionRunProvider = ready.openai
    ? "openai"
    : chosen === "jev" || chosen === "local"
      ? chosen
      : ready.jev
        ? "jev"
        : order.find((provider) => enabled[provider]) ?? "openai";
  return { providers, defaultProvider };
}

/** Providers currently enabled and configured to run decisions, in preference order. */
export function readyDecisionProviders(
  readiness: Pick<DecisionProvidersReadiness, "providers"> | undefined,
): DecisionRunProvider[] {
  if (!readiness) return [];
  return readiness.providers.filter((entry) => entry.ready).map((entry) => entry.provider);
}

/** Human-readable provider label for prompts and setup surfaces. */
export function decisionRunProviderName(provider: DecisionRunProvider): string {
  switch (provider) {
    case "openai": return "OpenAI Decisions (gpt-6-luna)";
    case "jev": return "TypeSafe Jev";
    case "local": return "local Clef";
  }
}

// --- System One / TypeSafe Jev usage, pricing, and response model checks ---

export type SystemOneDecisionUsage = {
  inputTokens: number;
  outputTokens: number;
};

export type SystemOneDecisionUsageParse =
  | { status: "ok"; usage: SystemOneDecisionUsage }
  | { status: "missing" }
  | { status: "malformed" };

const JEV_MODEL_ALIASES = new Set(["jev-latest", "jev-preview"]);
const JEV_STANDARD_MODELS = new Set(["jev-1.14.0", "jev-1.13.0"]);
const JEV_VERSIONED_MODEL_PATTERN = /^jev-(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function isSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validates TypeSafe System One response `usage` (`input_tokens` and
 * `output_tokens`). Missing or malformed counts never become zero.
 */
export function readSystemOneDecisionUsage(raw: unknown): SystemOneDecisionUsageParse {
  if (raw === undefined) return { status: "missing" };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { status: "malformed" };
  const usage = raw as Record<string, unknown>;
  const inputTokens = usage.input_tokens;
  const outputTokens = usage.output_tokens;
  if (!isSafeNonNegativeInt(inputTokens) || !isSafeNonNegativeInt(outputTokens)) {
    return { status: "malformed" };
  }
  if (!Number.isSafeInteger(inputTokens + outputTokens)) {
    return { status: "malformed" };
  }
  return { status: "ok", usage: { inputTokens, outputTokens } };
}

export type TypeSafeJevRegion = {
  region: "global" | "us";
  origin: typeof DECISION_JEV_ENDPOINT | typeof DECISION_JEV_US_ENDPOINT;
};

/**
 * Recognizes only TypeSafe's documented hosted origins (`api.typesafe.ai` and
 * `api.us.typesafe.ai` over HTTPS), with either no path or the documented
 * `/v1/systemone` path. Any other host, scheme, port, query, or path fails safe.
 */
export function resolveTypeSafeJevRegion(endpoint: string | undefined): TypeSafeJevRegion | undefined {
  if (typeof endpoint !== "string") return undefined;
  const trimmed = endpoint.trim();
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)([?#].*)?$/.exec(trimmed);
  if (!match) return undefined;
  const scheme = match[1]!.toLowerCase();
  if (scheme !== "https") return undefined;
  const authority = match[2]!;
  if (authority.includes("@")) return undefined;
  const path = match[3] ?? "";
  if (path !== "" && path !== "/" && path !== DECISION_SYSTEM_ONE_PATH && path !== `${DECISION_SYSTEM_ONE_PATH}/`) {
    return undefined;
  }
  if (match[4]) return undefined;
  const hostPort = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(authority);
  if (!hostPort || (hostPort[2] !== undefined && hostPort[2] !== "443")) return undefined;
  const host = hostPort[1]!.toLowerCase();
  if (host === "api.typesafe.ai") return { region: "global", origin: DECISION_JEV_ENDPOINT };
  if (host === "api.us.typesafe.ai") return { region: "us", origin: DECISION_JEV_US_ENDPOINT };
  return undefined;
}

export type SystemOneDecisionPriceUnavailableReason =
  | "local-model"
  | "usage-missing"
  | "usage-malformed"
  | "missing-model"
  | "ambiguous-alias"
  | "unpriced-model"
  | "unpriced-endpoint";

export type SystemOneDecisionPrice =
  | {
      status: "priced";
      provider: "jev";
      model: string;
      region: "global" | "us";
      origin: typeof DECISION_JEV_ENDPOINT | typeof DECISION_JEV_US_ENDPOINT;
      promotional: boolean;
      rateId: string;
      inputMicrosPerMillion: number;
      inputCostPicodollars: bigint;
      estimatedCostUsd: number;
      uncachedInputCostMicros: number;
      outputCostMicros: 0;
      totalCostMicros: number;
      pricingBasisText: string;
    }
  | {
      status: "unpriced";
      reason: SystemOneDecisionPriceUnavailableReason;
      ledgerReason: "missing-model" | "missing-rate" | "insufficient-token-breakdown";
      message: string;
    };

/** Converts exact picodollars (1 USD = 10^12 picodollars) to a JS number without float noise. */
export function picodollarsToUsd(picodollars: bigint): number {
  if (picodollars <= 0n) return 0;
  const whole = picodollars / 1_000_000_000_000n;
  const frac = (picodollars % 1_000_000_000_000n).toString().padStart(12, "0").replace(/0+$/, "");
  return Number(frac ? `${whole}.${frac}` : `${whole}`);
}

/** Converts a finite non-negative USD number to integer picodollars without float overflow or binary64 toFixed noise. */
export function usdToPicodollars(usd: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) return 0n;
  const text = String(usd);
  const [mantissa, expText] = text.split(/[eE]/);
  const [intPart = "0", fracPart = ""] = mantissa!.split(".");
  const digits = `${intPart}${fracPart}`;
  const shift = 12 + (expText ? Number.parseInt(expText, 10) : 0) - fracPart.length;
  if (shift >= 0) {
    return BigInt(digits) * (10n ** BigInt(shift));
  }
  const cut = digits.length + shift;
  if (cut < 0) return 0n;
  const truncated = cut === 0 ? 0n : BigInt(digits.slice(0, cut));
  const roundDigit = digits.charCodeAt(cut) - 48;
  return roundDigit >= 5 ? truncated + 1n : truncated;
}

/**
 * Rounds exact picodollars to integer micros (1 micro = 10^6 picodollars)
 * without rounding any strictly positive billable cost away to zero.
 */
export function picodollarsToNonZeroMicros(picodollars: bigint): number {
  if (picodollars <= 0n) return 0;
  const rounded = Number((picodollars + 500_000n) / 1_000_000n);
  return Math.max(1, rounded);
}

/**
 * Formats a non-negative USD amount as plain decimal currency without
 * scientific notation or rounding small positive values down to `$0.00`.
 */
export function formatExactDecisionUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd < 0) return "Unavailable";
  if (usd === 0) return "$0.00";
  const cents = usd.toFixed(2);
  if (usd >= 0.01 && Number(cents) === usd) return `$${cents}`;
  const decimal = usd.toFixed(12).replace(/\.?0+$/, "");
  if (decimal === "0") return "<$0.000000000001";
  if (!decimal.includes(".")) return `$${decimal}.00`;
  return /\.\d$/.test(decimal) ? `$${decimal}0` : `$${decimal}`;
}

/**
 * Prices one measured System One response. Fails safe as unpriced when the
 * provider is local, usage is missing or malformed, the response model is
 * absent or an unresolved alias (`jev-latest` / `jev-preview`), the endpoint
 * region is unknown, or the model/date has no published TypeSafe rate.
 */
export function priceSystemOneDecisionUsage(params: {
  provider: DecisionProviderId;
  model?: string;
  endpoint?: string;
  usage: SystemOneDecisionUsageParse;
  at: number;
}): SystemOneDecisionPrice {
  if (params.provider === "local") {
    return {
      status: "unpriced",
      reason: "local-model",
      ledgerReason: "missing-rate",
      message: "local decision model has no hosted billing",
    };
  }
  if (params.usage.status === "missing") {
    return {
      status: "unpriced",
      reason: "usage-missing",
      ledgerReason: "insufficient-token-breakdown",
      message: "usage missing",
    };
  }
  if (params.usage.status === "malformed") {
    return {
      status: "unpriced",
      reason: "usage-malformed",
      ledgerReason: "insufficient-token-breakdown",
      message: "malformed usage",
    };
  }
  const model = typeof params.model === "string" ? params.model.trim() : "";
  if (!model) {
    return {
      status: "unpriced",
      reason: "missing-model",
      ledgerReason: "missing-model",
      message: "response model missing",
    };
  }
  if (JEV_MODEL_ALIASES.has(model)) {
    return {
      status: "unpriced",
      reason: "ambiguous-alias",
      ledgerReason: "missing-model",
      message: `ambiguous model alias (${model})`,
    };
  }
  const regional = resolveTypeSafeJevRegion(params.endpoint);
  if (!regional) {
    return {
      status: "unpriced",
      reason: "unpriced-endpoint",
      ledgerReason: "missing-rate",
      message: "unpriced TypeSafe endpoint",
    };
  }
  if (!Number.isFinite(params.at)) {
    return {
      status: "unpriced",
      reason: "unpriced-model",
      ledgerReason: "missing-rate",
      message: "invalid timestamp for pricing",
    };
  }

  let inputMicrosPerMillion: number;
  let promotional = false;
  let rateId: string;
  if (model === "jev-1.16.0") {
    if (params.at < JEV_116_PROMO_EFFECTIVE_FROM) {
      return {
        status: "unpriced",
        reason: "unpriced-model",
        ledgerReason: "missing-rate",
        message: "jev-1.16.0 rate unavailable before launch",
      };
    }
    promotional = params.at < JEV_116_PROMO_EFFECTIVE_TO;
    inputMicrosPerMillion = promotional
      ? regional.region === "us"
        ? TYPESAFE_JEV_RATES_MICROS_PER_MILLION.promo116Us
        : TYPESAFE_JEV_RATES_MICROS_PER_MILLION.promo116Global
      : regional.region === "us"
        ? TYPESAFE_JEV_RATES_MICROS_PER_MILLION.standardUs
        : TYPESAFE_JEV_RATES_MICROS_PER_MILLION.standardGlobal;
    rateId = `jev-1.16.0-${promotional ? "promo" : "standard"}-${regional.region}`;
  } else if (JEV_STANDARD_MODELS.has(model)) {
    inputMicrosPerMillion = regional.region === "us"
      ? TYPESAFE_JEV_RATES_MICROS_PER_MILLION.standardUs
      : TYPESAFE_JEV_RATES_MICROS_PER_MILLION.standardGlobal;
    rateId = `${model}-standard-${regional.region}`;
  } else {
    return {
      status: "unpriced",
      reason: "unpriced-model",
      ledgerReason: "missing-rate",
      message: `unpriced Jev model (${model})`,
    };
  }

  const inputCostPicodollars = BigInt(params.usage.usage.inputTokens) * BigInt(inputMicrosPerMillion);
  const totalCostMicros = picodollarsToNonZeroMicros(inputCostPicodollars);
  const regionText = regional.region === "us" ? "US-only 1.1x endpoint" : "global endpoint";
  const tierText = promotional ? "promotional 50%-off rate through 2026-12-31 UTC" : "standard rate";
  return {
    status: "priced",
    provider: "jev",
    model,
    region: regional.region,
    origin: regional.origin,
    promotional,
    rateId,
    inputMicrosPerMillion,
    inputCostPicodollars,
    estimatedCostUsd: picodollarsToUsd(inputCostPicodollars),
    uncachedInputCostMicros: totalCostMicros,
    outputCostMicros: 0,
    totalCostMicros,
    pricingBasisText: `TypeSafe Jev (${model}, ${regionText}, ${tierText}); output not charged.`,
  };
}

/**
 * Confirms that a response's reported model matches the authorized Factory
 * decision plan without relaxing pinned-model or cross-provider authority.
 *
 * TypeSafe resolves `jev-latest` to a concrete stable versioned release ID
 * (such as `jev-1.14.0` or `jev-1.16.0`) in the response's `model` field.
 * Pinned models (`jev-1.14.0`, `jev-1.16.0`, `gpt-6-luna`) always require an
 * exact match.
 */
export function decisionResponseModelMatchesAuthority(
  provider: "openai" | "jev",
  expectedModel: string,
  responseModel: unknown,
): boolean {
  if (typeof responseModel !== "string" || responseModel.length === 0 || responseModel !== responseModel.trim()) {
    return false;
  }
  if (provider === "openai") return responseModel === expectedModel;
  if (expectedModel === DECISION_JEV_DEFAULT_MODEL) {
    return responseModel === DECISION_JEV_DEFAULT_MODEL || JEV_VERSIONED_MODEL_PATTERN.test(responseModel);
  }
  return responseModel === expectedModel;
}
