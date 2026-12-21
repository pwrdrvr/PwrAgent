import {
  OPENROUTER_ASSUMED_MODEL_RATES,
  OPENROUTER_ASSUMED_PRICING_CATALOG_ID,
  OPENROUTER_ASSUMED_PRICING_VERSION,
} from "./openrouter-assumed-pricing";

export type TokenUsagePricingServiceTier = "standard" | "priority" | "ultrafast";

export type TokenUsagePricingProvider = "anthropic" | "google" | "openai" | "openrouter" | "qwen" | "xai";

export type TokenUsagePricingInputScope = "aggregate" | "request";

export type TokenUsagePriceStatus = "priced" | "unpriced";

export type TokenUsagePriceUnavailableReason =
  | "missing-model"
  | "missing-rate"
  | "unsupported-service-tier"
  | "insufficient-token-breakdown";

export type ThreadUsageTokenBreakdown = {
  // Provider-reported subset of uncached input that populated a prompt cache.
  cacheWriteInputTokens?: number;
  cachedInputTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
  uncachedInputTokens?: number;
};

/** Read-only provider totals, kept separate from the observed usage ledger. */
export type ThreadPricingSnapshot = {
  /** Provider estimate covers the recorded model/speed groups, independently of current settings. */
  pricingSource?: "provider";
  estimatedCostMicros?: number;
  /** Provider-reported cumulative native USD amount for this thread, in millionths of a dollar. */
  nativeUsageUsdMicros?: number;
  /** Current model is declared local in PwrAgent and has zero token cost. */
  localModel?: boolean;
  model?: string;
  modelLabel?: string;
  serviceTier?: string;
  tokens?: ThreadUsageTokenBreakdown;
  /** Recorded model/speed groups, retained when the provider cannot price the whole set. */
  groups?: ThreadPricingSnapshotGroup[];
  /** The owner's explicit provider rates override reference prices. */
  rate?: ThreadPricingSnapshotRate;
};

export type ThreadPricingSnapshotRate = {
  inputPerMillion?: number;
  outputPerMillion?: number;
  cachedInputPerMillion?: number;
};

export type ThreadPricingSnapshotGroup = Pick<ThreadPricingSnapshot, "rate" | "localModel"> & {
  model?: string;
  serviceTier?: string;
  tokens: ThreadUsageTokenBreakdown;
};

export type ThreadUsageSettingsSnapshot = {
  backend: string;
  fastMode?: boolean;
  model?: string;
  observedAt?: number;
  reasoningEffort?: string;
  serviceTier?: string;
  settingsSource?: "event" | "turn-context" | "observed-settings" | "thread-overlay" | "monitor" | "unknown";
  settingsConfidence?: "exact" | "observed" | "fallback" | "unknown";
};

export type ThreadUsageLineScope =
  | "turn"
  | "latest-request"
  | "total"
  | "monitor"
  | "backfill"
  // Context a thread inherited at a fork point. Its cost was already billed on
  // the parent thread, so a fork-baseline line carries the inherited token
  // counts but zero cost — it is shown as a "Fork point" card, never re-charged.
  | "fork-baseline";

export type ThreadUsageLineStatus = "pending" | "finalized" | "superseded";

/** Owner-observed ACP context, committed with this turn's existing usage write. */
export type AcpUsageTurnCompletion = {
  backend: `acp:${string}`;
  threadId: string;
  turnId: string;
  completedAt: number;
  compacted?: true;
  context?: {
    firstContextTokens: number;
    firstObservedAt: number;
    finalContextTokens: number;
    peakContextTokens: number;
    modelContextWindow: number;
  };
};

export type ThreadUsageLineRecord = {
  backend: string;
  /** Opaque account identity captured for this request, independently of limits. */
  accountKey?: string;
  // Cache-write cost is separate from uncachedInputCostMicros; the tokens are
  // still a subset of uncachedInputTokens.
  cacheWriteInputCostMicros?: number;
  cacheWriteInputTokens?: number;
  cachedInputCostMicros: number;
  cachedInputTokens: number;
  /** The provider supplied the count, including an explicit zero. Older lines may lack this evidence. */
  cacheReadsReported?: true;
  completedAt?: number;
  createdAt: number;
  currency: string;
  cumulativeCachedInputTokens?: number;
  cumulativeCacheWriteInputTokens?: number;
  cumulativeInputTokens?: number;
  cumulativeOutputTokens?: number;
  cumulativeReasoningOutputTokens?: number;
  cumulativeTotalCostMicros?: number;
  cumulativeTotalTokens?: number;
  cumulativeUncachedInputTokens?: number;
  fastMode?: boolean;
  inputTokens: number;
  model?: string;
  /** Read-time catalog label; model remains the exact protocol identity. */
  modelLabel?: string;
  // Observed context-replay tallies for a live turn: one replay per model
  // request within the turn (each carries a fresh `last` breakdown from the
  // protocol). A replay is "hot" when its input was predominantly cache-served,
  // else "cold" (cache miss). These are observation-derived — populated only for
  // turns whose token-usage stream was watched live — and are distinct from the
  // cumulative* fields. Absent means "not observed", never "zero".
  observedColdReplayCount?: number;
  observedColdReplayUncachedTokens?: number;
  observedHotReplayCachedTokens?: number;
  observedHotReplayCount?: number;
  /** Latest observed model-request context for this turn. */
  finalContextTokens?: number;
  /** Largest observed model-request context for this turn. */
  peakContextTokens?: number;
  /** Provider-reported context-window ceiling paired with these observations. */
  modelContextWindow?: number;
  outputCostMicros: number;
  outputTokens: number;
  parentThreadId?: string;
  priceStatus: TokenUsagePriceStatus;
  priceUnavailableReason?: TokenUsagePriceUnavailableReason;
  provider: string;
  pricingCatalogId?: string;
  pricingCatalogVersion?: string;
  // "decisions-output-uncharged": one registered OpenAI Decisions request,
  // priced from its own rate band with output at $0 (the route does not
  // charge output). It is already exact for that request; do not re-price it.
  // "configured-provider" also preserves an explicit incomplete rate: the
  // owner's decision must not be replaced by a reference catalog on read.
  pricingBasis?: "aggregate" | "request-components" | "provider-reported" | "decisions-output-uncharged" | "configured-provider";
  pricingRateId?: string;
  /** Rates and paid-credit estimate for the measured requests in this line. */
  requestPricing?: {
    apiRateIds: readonly string[];
    codexCredits?: { rateIds: readonly string[]; totalCreditMicros: number };
  };
  reasoningEffort?: string;
  reasoningOutputTokens: number;
  scope: ThreadUsageLineScope;
  serviceTier?: string;
  settingsConfidence?: ThreadUsageSettingsSnapshot["settingsConfidence"];
  settingsSource?: ThreadUsageSettingsSnapshot["settingsSource"];
  // "openai_decisions": a host-made POST /v1/decisions call billed to an
  // OpenAI API project, attributed to the calling thread for display only.
  source: "live" | "hydration" | "backfill" | "monitor" | "openai_decisions";
  sourceItemId?: string;
  startedAt?: number;
  status: ThreadUsageLineStatus;
  threadId: string;
  totalCostMicros: number;
  totalTokens: number;
  turnId?: string;
  // Whether this row's token totals are a real measurement of THIS turn.
  // Set by the live builder: `true` when usage was attributed to the turn (a
  // per-turn delta or a per-request "last" snapshot), `false` when the builder
  // had to fall back to a whole-thread/undecomposed total and the row is really
  // a summary. `undefined` = not computed (hydration/backfill rows, or rows
  // persisted before this field existed). The renderer treats `false` as a
  // historical summary instead of guessing from raw token counts.
  turnUsageAttributed?: boolean;
  // Cost of regular uncached input after removing cache-write tokens.
  uncachedInputCostMicros: number;
  uncachedInputTokens: number;
  usageLineId: string;
  usageTurnId?: string;
};

export type ThreadPricingSummary = {
  /** Read-time provenance; not a new persisted counter. */
  hasAssumedPricing?: true;
  /**
   * Read-time provenance; not a new persisted counter. Number of native
   * sub-agents recorded on this thread whose provider (Antigravity ACP)
   * omits sub-agent token usage upstream, leaving totals parent-only.
   */
  omittedSubAgentCount?: number;
  backend: string;
  cachedInputTokens: number;
  currency: string;
  inputTokens: number;
  outputTokens: number;
  pricedUsageLineCount: number;
  provider: string;
  reasoningOutputTokens: number;
  threadId: string;
  totalCostMicros: number;
  totalTokens: number;
  uncachedInputTokens: number;
  unpricedUsageLineCount: number;
  updatedAt: number;
  usageLineCount: number;
};

export type ThreadSpendAlert = {
  alertId: string;
  createdAt: number;
  currency: "USD";
  kind: "active-turn-spend" | "thread-spend";
  spendMicros: number;
  threadId: string;
  thresholdMicros: number;
  turnId?: string;
};

export type TokenUsagePricingCatalogRate = {
  cacheWriteInputMicrosPerMillion?: number;
  cacheWriteInputUsdPerMillion?: number;
  cachedInputMicrosPerMillion: number;
  cachedInputUsdPerMillion: number;
  catalogId: string;
  catalogVersion: string;
  currency: "USD";
  displayModel: string;
  displayName: string;
  displayTier: string;
  effectiveFrom: number;
  effectiveTo?: number;
  inputMicrosPerMillion: number;
  inputUsdPerMillion: number;
  model: string;
  outputMicrosPerMillion: number;
  outputUsdPerMillion: number;
  provider: TokenUsagePricingProvider;
  rateId: string;
  serviceTier: TokenUsagePricingServiceTier;
};

export type TokenUsageCostEstimate = {
  cacheWriteInputCostMicros: number;
  cacheWriteInputUsd: number;
  cacheWriteInputUsdPerMillion?: number;
  cachedInputCostMicros: number;
  cachedInputUsd: number;
  cachedInputUsdPerMillion: number;
  catalogId: string;
  catalogVersion: string;
  currency: "USD";
  displayName: string;
  effectiveFrom: number;
  effectiveTo?: number;
  inputUsdPerMillion: number;
  model: string;
  outputTokensIncludeReasoning: boolean;
  outputCostMicros: number;
  outputUsd: number;
  outputUsdPerMillion: number;
  provider: TokenUsagePricingProvider;
  rateId: string;
  serviceTier: TokenUsagePricingServiceTier;
  standardCachedInputRateMultiplier?: number;
  standardInputRateMultiplier?: number;
  standardOutputRateMultiplier?: number;
  totalCostMicros: number;
  totalUsd: number;
  uncachedInputCostMicros: number;
  uncachedInputUsd: number;
};

export type TokenUsageCreditEstimate = {
  cachedInputCreditMicros: number;
  cachedInputCredits: number;
  cachedInputCreditsPerMillion: number;
  catalogId: string;
  catalogVersion: string;
  displayName: string;
  effectiveFrom: number;
  effectiveTo?: number;
  inputCreditsPerMillion: number;
  model: string;
  outputCreditMicros: number;
  outputCredits: number;
  outputCreditsPerMillion: number;
  provider: "openai";
  rateId: string;
  serviceTier: TokenUsagePricingServiceTier;
  totalCreditMicros: number;
  totalCredits: number;
  uncachedInputCreditMicros: number;
  uncachedInputCredits: number;
  unit: "codex_credits";
};

type PricingCatalogEntry = {
  aliases?: readonly string[];
  cacheWriteInputUsdPerMillion?: number;
  cachedInputUsdPerMillion: number;
  catalogId: string;
  catalogVersion: string;
  displayModel: string;
  displayTier: string;
  effectiveFrom: number;
  effectiveTo?: number;
  inputUsdPerMillion: number;
  maximumInputTokens?: number;
  minimumInputTokens?: number;
  model: string;
  outputUsdPerMillion: number;
  outputTokensIncludeReasoning?: boolean;
  provider: TokenUsagePricingProvider;
  rateBandId?: string;
  requiresRequestInputTokens?: boolean;
  serviceTier: TokenUsagePricingServiceTier;
};

type CodexCreditsCatalogEntry = {
  cachedInputCreditsPerMillion: number;
  catalogId: string;
  catalogVersion: string;
  displayModel: string;
  displayTier: string;
  effectiveFrom: number;
  effectiveTo?: number;
  inputCreditsPerMillion: number;
  model: string;
  outputCreditsPerMillion: number;
  provider: "openai";
  serviceTier: TokenUsagePricingServiceTier;
};

type CodexCreditsStandardRates = Pick<
  CodexCreditsCatalogEntry,
  | "cachedInputCreditsPerMillion"
  | "inputCreditsPerMillion"
  | "outputCreditsPerMillion"
>;

type PricingRateInterval = Pick<PricingCatalogEntry, "catalogVersion" | "effectiveFrom" | "effectiveTo"> & {
  multiplier: number;
};

const OPENAI_PRICING_CATALOG_ID = "openai-api";
const OPENAI_PRICING_CATALOG_VERSION = "2026-06-16";
const OPENAI_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 3, 23);
// https://developers.openai.com/api/docs/pricing
const OPENAI_GPT56_PRICING_CATALOG_VERSION = "2026-07-09";
const OPENAI_GPT56_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 6, 9);
// https://openai.com/index/advancing-the-price-performance-frontier-with-gpt-5-6/
const OPENAI_GPT56_REPRICING_CATALOG_VERSION = "2026-07-30";
const OPENAI_GPT56_REPRICING_EFFECTIVE_FROM = Date.UTC(2026, 6, 30);
// https://developers.openai.com/api/docs/changelog (August 7 launch)
// https://developers.openai.com/api/docs/models/gpt-daybreak-blue-latest
const OPENAI_DAYBREAK_BLUE_MODEL = "gpt-daybreak-blue-latest";
const OPENAI_DAYBREAK_BLUE_DISPLAY_MODEL = "Daybreak Blue Latest";
const OPENAI_DAYBREAK_BLUE_PRICING_CATALOG_VERSION = "2026-08-07";
const OPENAI_DAYBREAK_BLUE_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 7, 7);
// https://developers.openai.com/api/docs/models/gpt-5.6-sol
const OPENAI_GPT56_SOL_REPRICING_CATALOG_VERSION = "2026-08-21";
const OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM = Date.UTC(2026, 7, 21);
// https://developers.openai.com/api/docs/models/gpt-6-astra
const OPENAI_GPT6_ASTRA_PRICING_CATALOG_VERSION = "2026-09-04";
const OPENAI_GPT6_ASTRA_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 8, 4);
// https://developers.openai.com/api/docs/pricing
const OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION = "2026-09-22";
const OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 8, 22);
// https://developers.openai.com/api/docs/models/gpt-6.1-sol
const OPENAI_GPT61_SOL_PRICING_CATALOG_VERSION = "2026-09-29";
const OPENAI_GPT61_SOL_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 8, 29);
// https://developers.openai.com/api/docs/changelog (October 26 launch)
// https://developers.openai.com/api/docs/models/gpt-6.1-terra (30-minute cache writes)
const OPENAI_GPT61_TERRA_PRICING_CATALOG_VERSION = "2026-10-26";
const OPENAI_GPT61_TERRA_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 9, 26);
// https://developers.openai.com/api/docs/changelog
const OPENAI_GPT62_PRICING_CATALOG_VERSION = "2026-11-17";
const OPENAI_GPT62_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 10, 17);
// https://developers.openai.com/api/docs/models/gpt-6.3-astra
const OPENAI_GPT63_ASTRA_PRICING_CATALOG_VERSION = "2026-12-11";
const OPENAI_GPT63_ASTRA_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 11, 11);

// These Ultrafast intervals apply to API token rates and Codex purchased credits / PAYG.
// Included Codex allowance uses its own multipliers (6x for 6.2, 8x for 6/6.1).
// https://developers.openai.com/api/docs/pricing#astra
// https://learn.chatgpt.com/docs/pricing#speed-multipliers
const GPT62_ULTRAFAST_PROMOTION_END = Date.UTC(2027, 2, 1, 8); // Midnight Pacific (PST).
const GPT62_ULTRAFAST_RATE_INTERVALS: readonly PricingRateInterval[] = [
  {
    catalogVersion: OPENAI_GPT62_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT62_PRICING_EFFECTIVE_FROM,
    effectiveTo: GPT62_ULTRAFAST_PROMOTION_END,
    multiplier: 3,
  },
  {
    catalogVersion: "2027-03-01",
    effectiveFrom: GPT62_ULTRAFAST_PROMOTION_END,
    multiplier: 6,
  },
];
// API and Codex changelogs record the same release date for each of these tiers.
const GPT6_ASTRA_ULTRAFAST_RATE_INTERVALS: readonly PricingRateInterval[] = [
  { catalogVersion: "2026-09-29", effectiveFrom: Date.UTC(2026, 8, 29), multiplier: 6 },
];
const GPT61_SOL_ULTRAFAST_RATE_INTERVALS: readonly PricingRateInterval[] = [
  { catalogVersion: "2026-10-08", effectiveFrom: Date.UTC(2026, 9, 8), multiplier: 6 },
];

const OPENAI_CODEX_CREDITS_CATALOG_ID = "openai-codex-credits";
const OPENAI_CODEX_CREDITS_CATALOG_VERSION = "2026-06-16";
const OPENAI_GPT56_CODEX_CREDITS_CATALOG_VERSION = "2026-07-27";
// Historical Codex Fast credit multipliers for the GPT-5 family rate cards.
const OPENAI_CODEX_FAST_RATE_MULTIPLIERS = {
  "gpt-5.4": 2,
  "gpt-5.5": 2.5,
  "gpt-5.6": 2.5,
} as const;
const XAI_PRICING_CATALOG_ID = "xai-api";
const XAI_PRICING_CATALOG_VERSION = "2026-07-17";
const XAI_GROK45_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 6, 8);
// https://docs.x.ai/developers/pricing
const XAI_GROK46_PRICING_CATALOG_VERSION = "2026-08-12";
const XAI_GROK46_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 7, 12);
// https://docs.x.ai/developers/models/grok-4.7
// https://x.ai/news/grok-4-7 (Fast costs twice the standard token rates).
const XAI_GROK47_PRICING_CATALOG_VERSION = "2026-09-21";
const XAI_GROK47_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 8, 21);
// ModelStudio Standard, Singapore / International list pricing:
// https://www.alibabacloud.com/help/en/model-studio/model-pricing
// Implicit-cache hits cost 20% of the normal input-token rate:
// https://www.alibabacloud.com/help/en/model-studio/context-cache
const QWEN_PRICING_CATALOG_ID = "qwen-modelstudio-international";
const QWEN_PRICING_CATALOG_VERSION = "2026-07-15";
const QWEN37_PLUS_PRICING_EFFECTIVE_FROM = Date.UTC(2026, 4, 26);
// Google Gemini API Standard Tier list pricing:
// https://ai.google.dev/gemini-api/docs/pricing
// Gemini 4 models share a unified 1M-token context window with 95%-off implicit
// caching and output rates that include thinking tokens.
const GOOGLE_PRICING_CATALOG_ID = "google-gemini-api";
const GOOGLE_GEMINI35_FLASH_LITE_EFFECTIVE_FROM = Date.UTC(2026, 2, 3);
const GOOGLE_GEMINI38_FLASH_EFFECTIVE_FROM = Date.UTC(2026, 8, 2);
const GOOGLE_GEMINI38_FLASH_STANDARD_EFFECTIVE_FROM = Date.UTC(2027, 0, 1);
const GOOGLE_GEMINI4_ARGON_EFFECTIVE_FROM = Date.UTC(2026, 8, 30);
const GOOGLE_GEMINI4_CARBON_EFFECTIVE_FROM = Date.UTC(2026, 9, 28);
const GOOGLE_GEMINI4_INTRO_END = Date.UTC(2026, 11, 1);
const GOOGLE_GEMINI4_HYDROGEN_EFFECTIVE_FROM = Date.UTC(2026, 10, 12);
const GOOGLE_GEMINI4_NEON_EFFECTIVE_FROM = Date.UTC(2026, 10, 18);

function buildOpenAiBandedPricingEntries(params: {
  catalogVersion: string;
  displayModel: string;
  effectiveFrom: number;
  effectiveTo?: number;
  fastRateMultiplier?: number;
  model: string;
  shortRates: {
    inputUsdPerMillion: number;
    cachedInputUsdPerMillion: number;
    cacheWriteInputUsdPerMillion: number;
    outputUsdPerMillion: number;
  };
  ultrafastRates?: readonly PricingRateInterval[];
}): PricingCatalogEntry[] {
  const { catalogVersion, displayModel, effectiveFrom, effectiveTo, model, shortRates } = params;
  const rateFromMultiplier = (rate: number, multiplier: number) =>
    microsToCurrencyUnits(dollarsToMicros(rate * multiplier));

  const standard = { catalogVersion, effectiveFrom, effectiveTo, serviceTier: "standard", label: "Standard", multiplier: 1 } as const;
  const speeds = [
    standard,
    ...(params.fastRateMultiplier === undefined ? [] : [
      { ...standard, serviceTier: "priority", label: "Fast", multiplier: params.fastRateMultiplier } as const,
    ]),
    ...(params.ultrafastRates ?? []).map((rate) => ({ ...rate, serviceTier: "ultrafast", label: "Ultrafast" } as const)),
  ];

  return speeds.flatMap(({ label, multiplier, ...speed }): PricingCatalogEntry[] => [
    {
      ...speed,
      catalogId: OPENAI_PRICING_CATALOG_ID,
      displayModel,
      displayTier: `${label} (<=272K input)`,
      provider: "openai",
      model,
      inputUsdPerMillion: rateFromMultiplier(shortRates.inputUsdPerMillion, multiplier),
      cachedInputUsdPerMillion: rateFromMultiplier(shortRates.cachedInputUsdPerMillion, multiplier),
      cacheWriteInputUsdPerMillion: rateFromMultiplier(shortRates.cacheWriteInputUsdPerMillion, multiplier),
      outputUsdPerMillion: rateFromMultiplier(shortRates.outputUsdPerMillion, multiplier),
      maximumInputTokens: 272_000,
      rateBandId: "input-lte-272k",
    },
    {
      ...speed,
      catalogId: OPENAI_PRICING_CATALOG_ID,
      displayModel,
      displayTier: `${label} (>272K input)`,
      provider: "openai",
      model,
      inputUsdPerMillion: rateFromMultiplier(shortRates.inputUsdPerMillion, 2 * multiplier),
      cachedInputUsdPerMillion: rateFromMultiplier(shortRates.cachedInputUsdPerMillion, 2 * multiplier),
      cacheWriteInputUsdPerMillion: rateFromMultiplier(shortRates.cacheWriteInputUsdPerMillion, 2 * multiplier),
      outputUsdPerMillion: rateFromMultiplier(shortRates.outputUsdPerMillion, 1.5 * multiplier),
      minimumInputTokens: 272_001,
      rateBandId: "input-gt-272k",
      requiresRequestInputTokens: true,
    },
  ]);
}

const OPENAI_PRICING_CATALOG: readonly PricingCatalogEntry[] = [
  // The App Server reports cache writes as a subset of uncached input.
  // These rates represent the published 30-minute cache-write column.
  ...buildOpenAiBandedPricingEntries({
    catalogVersion: OPENAI_GPT63_ASTRA_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT63_ASTRA_PRICING_EFFECTIVE_FROM,
    fastRateMultiplier: 2,
    model: "gpt-6.3-astra",
    displayModel: "GPT-6.3 Astra",
    shortRates: {
      inputUsdPerMillion: 8,
      cachedInputUsdPerMillion: 0.4,
      cacheWriteInputUsdPerMillion: 10,
      outputUsdPerMillion: 40,
    },
  }),
  ...buildOpenAiBandedPricingEntries({
    catalogVersion: OPENAI_GPT62_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT62_PRICING_EFFECTIVE_FROM,
    fastRateMultiplier: 2,
    model: "gpt-6.2-astra",
    displayModel: "GPT-6.2 Astra",
    shortRates: {
      inputUsdPerMillion: 8,
      cachedInputUsdPerMillion: 0.4,
      cacheWriteInputUsdPerMillion: 10,
      outputUsdPerMillion: 40,
    },
    ultrafastRates: GPT62_ULTRAFAST_RATE_INTERVALS,
  }),
  ...buildOpenAiBandedPricingEntries({
    catalogVersion: OPENAI_GPT62_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT62_PRICING_EFFECTIVE_FROM,
    fastRateMultiplier: 2,
    model: "gpt-6.2-sol",
    displayModel: "GPT-6.2 Sol",
    shortRates: {
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.1,
      cacheWriteInputUsdPerMillion: 2.5,
      outputUsdPerMillion: 10,
    },
    ultrafastRates: GPT62_ULTRAFAST_RATE_INTERVALS,
  }),
  ...buildOpenAiBandedPricingEntries({
    catalogVersion: OPENAI_GPT61_SOL_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT61_SOL_PRICING_EFFECTIVE_FROM,
    fastRateMultiplier: 2,
    model: "gpt-6.1-sol",
    displayModel: "GPT-6.1 Sol",
    shortRates: {
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.1,
      cacheWriteInputUsdPerMillion: 2.5,
      outputUsdPerMillion: 10,
    },
    ultrafastRates: GPT61_SOL_ULTRAFAST_RATE_INTERVALS,
  }),
  ...buildOpenAiBandedPricingEntries({
    catalogVersion: OPENAI_GPT61_TERRA_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT61_TERRA_PRICING_EFFECTIVE_FROM,
    fastRateMultiplier: 2,
    model: "gpt-6.1-terra",
    displayModel: "GPT-6.1 Terra",
    shortRates: {
      inputUsdPerMillion: 1,
      cachedInputUsdPerMillion: 0.05,
      cacheWriteInputUsdPerMillion: 1.25,
      outputUsdPerMillion: 5,
    },
  }),
  ...buildOpenAiBandedPricingEntries({
    catalogVersion: OPENAI_GPT6_ASTRA_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT6_ASTRA_PRICING_EFFECTIVE_FROM,
    fastRateMultiplier: 2,
    model: "gpt-6-astra",
    displayModel: "GPT-6 Astra",
    shortRates: {
      inputUsdPerMillion: 10,
      cachedInputUsdPerMillion: 1,
      cacheWriteInputUsdPerMillion: 12.5,
      outputUsdPerMillion: 50,
    },
    ultrafastRates: GPT6_ASTRA_ULTRAFAST_RATE_INTERVALS,
  }),
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION,
    model: "gpt-6-sol",
    displayModel: "GPT-6 Sol",
    displayTier: "Standard (<=272K input)",
    effectiveFrom: OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    cacheWriteInputUsdPerMillion: 2.5,
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.2,
    outputUsdPerMillion: 10,
    maximumInputTokens: 272_000,
    rateBandId: "input-lte-272k",
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION,
    model: "gpt-6-sol",
    displayModel: "GPT-6 Sol",
    displayTier: "Standard (>272K input)",
    effectiveFrom: OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    cacheWriteInputUsdPerMillion: 5,
    inputUsdPerMillion: 4,
    cachedInputUsdPerMillion: 0.4,
    outputUsdPerMillion: 15,
    minimumInputTokens: 272_001,
    rateBandId: "input-gt-272k",
    requiresRequestInputTokens: true,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION,
    model: "gpt-6-sol",
    displayModel: "GPT-6 Sol",
    displayTier: "Fast (<=272K input)",
    effectiveFrom: OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    cacheWriteInputUsdPerMillion: 5,
    inputUsdPerMillion: 4,
    cachedInputUsdPerMillion: 0.4,
    outputUsdPerMillion: 20,
    maximumInputTokens: 272_000,
    rateBandId: "input-lte-272k",
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION,
    model: "gpt-6-sol",
    displayModel: "GPT-6 Sol",
    displayTier: "Fast (>272K input)",
    effectiveFrom: OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    cacheWriteInputUsdPerMillion: 10,
    inputUsdPerMillion: 8,
    cachedInputUsdPerMillion: 0.8,
    outputUsdPerMillion: 30,
    minimumInputTokens: 272_001,
    rateBandId: "input-gt-272k",
    requiresRequestInputTokens: true,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION,
    model: "gpt-6-luna",
    displayModel: "GPT-6 Luna",
    displayTier: "Standard (<=272K input)",
    effectiveFrom: OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    cacheWriteInputUsdPerMillion: 0.125,
    inputUsdPerMillion: 0.1,
    cachedInputUsdPerMillion: 0.01,
    outputUsdPerMillion: 0.5,
    maximumInputTokens: 272_000,
    rateBandId: "input-lte-272k",
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION,
    model: "gpt-6-luna",
    displayModel: "GPT-6 Luna",
    displayTier: "Standard (>272K input)",
    effectiveFrom: OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    cacheWriteInputUsdPerMillion: 0.25,
    inputUsdPerMillion: 0.2,
    cachedInputUsdPerMillion: 0.02,
    outputUsdPerMillion: 0.75,
    minimumInputTokens: 272_001,
    rateBandId: "input-gt-272k",
    requiresRequestInputTokens: true,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION,
    model: "gpt-6-luna",
    displayModel: "GPT-6 Luna",
    displayTier: "Fast (<=272K input)",
    effectiveFrom: OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    cacheWriteInputUsdPerMillion: 0.25,
    inputUsdPerMillion: 0.2,
    cachedInputUsdPerMillion: 0.02,
    outputUsdPerMillion: 1,
    maximumInputTokens: 272_000,
    rateBandId: "input-lte-272k",
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION,
    model: "gpt-6-luna",
    displayModel: "GPT-6 Luna",
    displayTier: "Fast (>272K input)",
    effectiveFrom: OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    cacheWriteInputUsdPerMillion: 0.5,
    inputUsdPerMillion: 0.4,
    cachedInputUsdPerMillion: 0.04,
    outputUsdPerMillion: 1.5,
    minimumInputTokens: 272_001,
    rateBandId: "input-gt-272k",
    requiresRequestInputTokens: true,
  },
  ...buildOpenAiBandedPricingEntries({
    catalogVersion: OPENAI_GPT56_SOL_REPRICING_CATALOG_VERSION,
    model: OPENAI_DAYBREAK_BLUE_MODEL,
    displayModel: OPENAI_DAYBREAK_BLUE_DISPLAY_MODEL,
    effectiveFrom: OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM,
    shortRates: {
      inputUsdPerMillion: 4,
      cachedInputUsdPerMillion: 0.4,
      cacheWriteInputUsdPerMillion: 5,
      outputUsdPerMillion: 20,
    },
  }),
  ...buildOpenAiBandedPricingEntries({
    catalogVersion: OPENAI_DAYBREAK_BLUE_PRICING_CATALOG_VERSION,
    model: OPENAI_DAYBREAK_BLUE_MODEL,
    displayModel: OPENAI_DAYBREAK_BLUE_DISPLAY_MODEL,
    effectiveFrom: OPENAI_DAYBREAK_BLUE_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM,
    shortRates: {
      inputUsdPerMillion: 5,
      cachedInputUsdPerMillion: 0.5,
      cacheWriteInputUsdPerMillion: 6.25,
      outputUsdPerMillion: 30,
    },
  }),
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_SOL_REPRICING_CATALOG_VERSION,
    model: "gpt-5.6-sol",
    displayModel: "GPT-5.6 Sol",
    displayTier: "Standard",
    effectiveFrom: OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    inputUsdPerMillion: 4,
    cachedInputUsdPerMillion: 0.4,
    outputUsdPerMillion: 20,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_SOL_REPRICING_CATALOG_VERSION,
    model: "gpt-5.6-sol",
    displayModel: "GPT-5.6 Sol",
    displayTier: "Fast",
    effectiveFrom: OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    inputUsdPerMillion: 8,
    cachedInputUsdPerMillion: 0.8,
    outputUsdPerMillion: 40,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_REPRICING_CATALOG_VERSION,
    model: "gpt-5.6-terra",
    displayModel: "GPT-5.6 Terra",
    displayTier: "Standard",
    effectiveFrom: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.2,
    outputUsdPerMillion: 12,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_REPRICING_CATALOG_VERSION,
    model: "gpt-5.6-terra",
    displayModel: "GPT-5.6 Terra",
    displayTier: "Fast",
    effectiveFrom: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    inputUsdPerMillion: 4,
    cachedInputUsdPerMillion: 0.4,
    outputUsdPerMillion: 24,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_REPRICING_CATALOG_VERSION,
    model: "gpt-5.6-luna",
    displayModel: "GPT-5.6 Luna",
    displayTier: "Standard",
    effectiveFrom: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    inputUsdPerMillion: 0.2,
    cachedInputUsdPerMillion: 0.02,
    outputUsdPerMillion: 1.2,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_REPRICING_CATALOG_VERSION,
    model: "gpt-5.6-luna",
    displayModel: "GPT-5.6 Luna",
    displayTier: "Fast",
    effectiveFrom: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    inputUsdPerMillion: 0.4,
    cachedInputUsdPerMillion: 0.04,
    outputUsdPerMillion: 2.4,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_PRICING_CATALOG_VERSION,
    model: "gpt-5.6-sol",
    displayModel: "GPT-5.6 Sol",
    displayTier: "Standard",
    effectiveFrom: OPENAI_GPT56_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    inputUsdPerMillion: 5,
    cachedInputUsdPerMillion: 0.5,
    outputUsdPerMillion: 30,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_PRICING_CATALOG_VERSION,
    model: "gpt-5.6-sol",
    displayModel: "GPT-5.6 Sol",
    displayTier: "Fast (Priority)",
    effectiveFrom: OPENAI_GPT56_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    inputUsdPerMillion: 10,
    cachedInputUsdPerMillion: 1,
    outputUsdPerMillion: 60,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_PRICING_CATALOG_VERSION,
    model: "gpt-5.6-terra",
    displayModel: "GPT-5.6 Terra",
    displayTier: "Standard",
    effectiveFrom: OPENAI_GPT56_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    inputUsdPerMillion: 2.5,
    cachedInputUsdPerMillion: 0.25,
    outputUsdPerMillion: 15,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_PRICING_CATALOG_VERSION,
    model: "gpt-5.6-terra",
    displayModel: "GPT-5.6 Terra",
    displayTier: "Fast (Priority)",
    effectiveFrom: OPENAI_GPT56_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    inputUsdPerMillion: 5,
    cachedInputUsdPerMillion: 0.5,
    outputUsdPerMillion: 30,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_PRICING_CATALOG_VERSION,
    model: "gpt-5.6-luna",
    displayModel: "GPT-5.6 Luna",
    displayTier: "Standard",
    effectiveFrom: OPENAI_GPT56_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    inputUsdPerMillion: 1,
    cachedInputUsdPerMillion: 0.1,
    outputUsdPerMillion: 6,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_GPT56_PRICING_CATALOG_VERSION,
    model: "gpt-5.6-luna",
    displayModel: "GPT-5.6 Luna",
    displayTier: "Fast (Priority)",
    effectiveFrom: OPENAI_GPT56_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.2,
    outputUsdPerMillion: 12,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_PRICING_CATALOG_VERSION,
    model: "gpt-5.5",
    displayModel: "GPT-5.5",
    displayTier: "Standard",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    inputUsdPerMillion: 5,
    cachedInputUsdPerMillion: 0.5,
    outputUsdPerMillion: 30,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_PRICING_CATALOG_VERSION,
    model: "gpt-5.5",
    displayModel: "GPT-5.5",
    displayTier: "Fast (Priority)",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    inputUsdPerMillion: 12.5,
    cachedInputUsdPerMillion: 1.25,
    outputUsdPerMillion: 75,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_PRICING_CATALOG_VERSION,
    model: "gpt-5.4",
    displayModel: "GPT-5.4",
    displayTier: "Standard",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    inputUsdPerMillion: 2.5,
    cachedInputUsdPerMillion: 0.25,
    outputUsdPerMillion: 15,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_PRICING_CATALOG_VERSION,
    model: "gpt-5.4",
    displayModel: "GPT-5.4",
    displayTier: "Fast (Priority)",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    inputUsdPerMillion: 5,
    cachedInputUsdPerMillion: 0.5,
    outputUsdPerMillion: 30,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_PRICING_CATALOG_VERSION,
    model: "gpt-5.4-mini",
    displayModel: "GPT-5.4 mini",
    displayTier: "Standard",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    inputUsdPerMillion: 0.75,
    cachedInputUsdPerMillion: 0.075,
    outputUsdPerMillion: 4.5,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_PRICING_CATALOG_VERSION,
    model: "gpt-5.4-mini",
    displayModel: "GPT-5.4 mini",
    displayTier: "Fast (Priority)",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    inputUsdPerMillion: 1.5,
    cachedInputUsdPerMillion: 0.15,
    outputUsdPerMillion: 9,
  },
  // Codex Guardian / auto-approval review runs OpenAI's internal
  // `codex-auto-review` model, which is included at no separate API token cost.
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_PRICING_CATALOG_VERSION,
    model: "codex-auto-review",
    displayModel: "Codex Auto-review",
    displayTier: "Included",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "standard",
    inputUsdPerMillion: 0,
    cachedInputUsdPerMillion: 0,
    outputUsdPerMillion: 0,
  },
  {
    catalogId: OPENAI_PRICING_CATALOG_ID,
    catalogVersion: OPENAI_PRICING_CATALOG_VERSION,
    model: "codex-auto-review",
    displayModel: "Codex Auto-review",
    displayTier: "Fast (Included)",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    provider: "openai",
    serviceTier: "priority",
    inputUsdPerMillion: 0,
    cachedInputUsdPerMillion: 0,
    outputUsdPerMillion: 0,
  },
];

const XAI_PRICING_CATALOG: readonly PricingCatalogEntry[] = [
  // Grok ACP authenticates the signed-in Grok account rather than an API key.
  // Estimate account usage at the standard rate across all context sizes.
  {
    aliases: ["grok-4.7-build"],
    cachedInputUsdPerMillion: 0.5,
    catalogId: XAI_PRICING_CATALOG_ID,
    catalogVersion: XAI_GROK47_PRICING_CATALOG_VERSION,
    displayModel: "Grok 4.7",
    displayTier: "Standard",
    effectiveFrom: XAI_GROK47_PRICING_EFFECTIVE_FROM,
    inputUsdPerMillion: 2,
    model: "grok-4.7",
    outputTokensIncludeReasoning: true,
    outputUsdPerMillion: 6,
    provider: "xai",
    serviceTier: "standard",
  },
  {
    // Grok ACP advertises Fast as a separate model, not a service tier.
    cachedInputUsdPerMillion: 1,
    catalogId: XAI_PRICING_CATALOG_ID,
    catalogVersion: XAI_GROK47_PRICING_CATALOG_VERSION,
    displayModel: "Grok 4.7 Fast",
    displayTier: "Standard",
    effectiveFrom: XAI_GROK47_PRICING_EFFECTIVE_FROM,
    inputUsdPerMillion: 4,
    model: "grok-4.7-build-fast",
    outputTokensIncludeReasoning: true,
    outputUsdPerMillion: 12,
    provider: "xai",
    serviceTier: "standard",
  },
  {
    aliases: ["grok-4.6-build", "grok-4.6-latest"],
    cachedInputUsdPerMillion: 0.5,
    catalogId: XAI_PRICING_CATALOG_ID,
    catalogVersion: XAI_GROK46_PRICING_CATALOG_VERSION,
    displayModel: "Grok 4.6",
    displayTier: "Standard",
    effectiveFrom: XAI_GROK46_PRICING_EFFECTIVE_FROM,
    inputUsdPerMillion: 2,
    model: "grok-4.6",
    outputTokensIncludeReasoning: true,
    outputUsdPerMillion: 6,
    provider: "xai",
    serviceTier: "standard",
  },
  {
    aliases: [
      "grok-4.5-build",
      "grok-4.5-latest",
      "grok-build-latest",
    ],
    catalogId: XAI_PRICING_CATALOG_ID,
    catalogVersion: XAI_PRICING_CATALOG_VERSION,
    model: "grok-4.5",
    displayModel: "Grok 4.5",
    displayTier: "Standard",
    effectiveFrom: XAI_GROK45_PRICING_EFFECTIVE_FROM,
    outputTokensIncludeReasoning: true,
    provider: "xai",
    serviceTier: "standard",
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.3,
    outputUsdPerMillion: 6,
  },
];

const QWEN_PRICING_CATALOG: readonly PricingCatalogEntry[] = [
  {
    aliases: [
      "qwen3.7-plus(openai)",
      "qwen3.7-plus (openai)",
      "qwen3.7-plus-2026-05-26",
      "qwen3.7-plus-2026-05-26(openai)",
      "qwen3.7-plus-2026-05-26 (openai)",
    ],
    cachedInputUsdPerMillion: 0.08,
    catalogId: QWEN_PRICING_CATALOG_ID,
    catalogVersion: QWEN_PRICING_CATALOG_VERSION,
    displayModel: "Qwen 3.7 Plus",
    displayTier: "International (<=256K input)",
    effectiveFrom: QWEN37_PLUS_PRICING_EFFECTIVE_FROM,
    inputUsdPerMillion: 0.4,
    // ModelStudio selects a pricing tier from each request's input count. ACP
    // usage is persisted as a multi-call turn aggregate, so an aggregate at or
    // below this boundary proves every call used the first tier. Larger turns
    // stay unpriced until ACP carries enough per-call detail to price safely.
    maximumInputTokens: 256_000,
    model: "qwen3.7-plus",
    outputTokensIncludeReasoning: true,
    outputUsdPerMillion: 1.6,
    provider: "qwen",
    rateBandId: "input-lte-256k",
    serviceTier: "standard",
  },
];

// https://platform.claude.com/docs/en/models/haiku-5-5/overview
// The prompt length includes cache reads and writes. Cache writes below use
// the default 5-minute TTL; provider-reported costs retain the actual TTL.
const ANTHROPIC_PRICING_CATALOG: readonly PricingCatalogEntry[] = [
  {
    aliases: [
      "claude-opus-5-6-low",
      "claude-opus-5-6-medium",
      "claude-opus-5-6-high",
    ],
    catalogId: "anthropic-api",
    catalogVersion: "2026-12-21",
    model: "claude-opus-5-6",
    displayModel: "Claude Opus 5.6",
    displayTier: "Standard",
    effectiveFrom: Date.UTC(2026, 11, 21),
    provider: "anthropic",
    serviceTier: "standard",
    cacheWriteInputUsdPerMillion: 5,
    inputUsdPerMillion: 4,
    cachedInputUsdPerMillion: 0.2,
    outputUsdPerMillion: 20,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "claude-sonnet-5-6-low",
      "claude-sonnet-5-6-medium",
      "claude-sonnet-5-6-high",
    ],
    catalogId: "anthropic-api",
    catalogVersion: "2026-12-21",
    model: "claude-sonnet-5-6",
    displayModel: "Claude Sonnet 5.6",
    displayTier: "Standard",
    effectiveFrom: Date.UTC(2026, 11, 21),
    provider: "anthropic",
    serviceTier: "standard",
    cacheWriteInputUsdPerMillion: 2.5,
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.1,
    outputUsdPerMillion: 10,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "claude-opus-5-5-low",
      "claude-opus-5-5-medium",
      "claude-opus-5-5-high",
    ],
    catalogId: "anthropic-api",
    catalogVersion: "2026-09-22",
    model: "claude-opus-5-5",
    displayModel: "Claude Opus 5.5",
    displayTier: "Standard",
    effectiveFrom: Date.UTC(2026, 8, 22),
    provider: "anthropic",
    serviceTier: "standard",
    cacheWriteInputUsdPerMillion: 5,
    inputUsdPerMillion: 4,
    cachedInputUsdPerMillion: 0.2,
    outputUsdPerMillion: 20,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "claude-sonnet-5-5-low",
      "claude-sonnet-5-5-medium",
      "claude-sonnet-5-5-high",
    ],
    catalogId: "anthropic-api",
    catalogVersion: "2026-09-28",
    model: "claude-sonnet-5-5",
    displayModel: "Claude Sonnet 5.5",
    displayTier: "Standard",
    effectiveFrom: Date.UTC(2026, 8, 28),
    provider: "anthropic",
    serviceTier: "standard",
    cacheWriteInputUsdPerMillion: 2.5,
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.1,
    outputUsdPerMillion: 10,
    outputTokensIncludeReasoning: true,
  },
  {
    catalogId: "anthropic-api",
    catalogVersion: "2026-10-07",
    model: "claude-haiku-5-5",
    displayModel: "Claude Haiku 5.5",
    displayTier: "Standard (<=100K input)",
    effectiveFrom: Date.UTC(2026, 9, 7),
    provider: "anthropic",
    serviceTier: "standard",
    cacheWriteInputUsdPerMillion: 0.125,
    inputUsdPerMillion: 0.1,
    cachedInputUsdPerMillion: 0.01,
    outputUsdPerMillion: 0.5,
    outputTokensIncludeReasoning: true,
    maximumInputTokens: 100_000,
    rateBandId: "input-lte-100k",
  },
  {
    catalogId: "anthropic-api",
    catalogVersion: "2026-10-07",
    model: "claude-haiku-5-5",
    displayModel: "Claude Haiku 5.5",
    displayTier: "Standard (>100K input)",
    effectiveFrom: Date.UTC(2026, 9, 7),
    provider: "anthropic",
    serviceTier: "standard",
    cacheWriteInputUsdPerMillion: 0.625,
    inputUsdPerMillion: 0.5,
    cachedInputUsdPerMillion: 0.05,
    outputUsdPerMillion: 2.5,
    outputTokensIncludeReasoning: true,
    minimumInputTokens: 100_001,
    rateBandId: "input-gt-100k",
    requiresRequestInputTokens: true,
  },
];

const GOOGLE_PRICING_CATALOG: readonly PricingCatalogEntry[] = ([
  {
    aliases: [
      "gemini-4-neon-low",
      "gemini-4-neon-medium",
      "gemini-4-neon-high",
      "gemini-4-neon-xhigh",
    ],
    catalogId: GOOGLE_PRICING_CATALOG_ID,
    catalogVersion: "2026-11-18",
    model: "gemini-4-neon",
    displayModel: "Gemini 4 Neon",
    displayTier: "Standard",
    effectiveFrom: GOOGLE_GEMINI4_NEON_EFFECTIVE_FROM,
    provider: "google",
    serviceTier: "standard",
    inputUsdPerMillion: 3,
    cachedInputUsdPerMillion: 0.15,
    outputUsdPerMillion: 15,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "gemini-4-carbon-low",
      "gemini-4-carbon-medium",
      "gemini-4-carbon-high",
    ],
    catalogId: GOOGLE_PRICING_CATALOG_ID,
    catalogVersion: "2026-12-01",
    model: "gemini-4-carbon",
    displayModel: "Gemini 4 Carbon",
    displayTier: "Standard",
    effectiveFrom: GOOGLE_GEMINI4_INTRO_END,
    provider: "google",
    serviceTier: "standard",
    inputUsdPerMillion: 4,
    cachedInputUsdPerMillion: 0.2,
    outputUsdPerMillion: 20,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "gemini-4-carbon-low",
      "gemini-4-carbon-medium",
      "gemini-4-carbon-high",
    ],
    catalogId: GOOGLE_PRICING_CATALOG_ID,
    catalogVersion: "2026-10-28",
    model: "gemini-4-carbon",
    displayModel: "Gemini 4 Carbon",
    displayTier: "Standard",
    effectiveFrom: GOOGLE_GEMINI4_CARBON_EFFECTIVE_FROM,
    effectiveTo: GOOGLE_GEMINI4_INTRO_END,
    provider: "google",
    serviceTier: "standard",
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.1,
    outputUsdPerMillion: 10,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "gemini-4-argon-low",
      "gemini-4-argon-medium",
      "gemini-4-argon-high",
    ],
    catalogId: GOOGLE_PRICING_CATALOG_ID,
    catalogVersion: "2026-12-01",
    model: "gemini-4-argon",
    displayModel: "Gemini 4 Argon",
    displayTier: "Standard",
    effectiveFrom: GOOGLE_GEMINI4_INTRO_END,
    provider: "google",
    serviceTier: "standard",
    inputUsdPerMillion: 4,
    cachedInputUsdPerMillion: 0.2,
    outputUsdPerMillion: 20,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "gemini-4-argon-low",
      "gemini-4-argon-medium",
      "gemini-4-argon-high",
    ],
    catalogId: GOOGLE_PRICING_CATALOG_ID,
    catalogVersion: "2026-09-30",
    model: "gemini-4-argon",
    displayModel: "Gemini 4 Argon",
    displayTier: "Standard",
    effectiveFrom: GOOGLE_GEMINI4_ARGON_EFFECTIVE_FROM,
    effectiveTo: GOOGLE_GEMINI4_INTRO_END,
    provider: "google",
    serviceTier: "standard",
    inputUsdPerMillion: 2,
    cachedInputUsdPerMillion: 0.1,
    outputUsdPerMillion: 10,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-tiered",
      "gemini-4-hydrogen-tiered-low",
      "gemini-4-hydrogen-tiered-medium",
      "gemini-4-hydrogen-tiered-high",
      "gemini-4-hydrogen-tiered-xhigh",
    ],
    catalogId: GOOGLE_PRICING_CATALOG_ID,
    catalogVersion: "2026-11-12",
    model: "gemini-4-hydrogen",
    displayModel: "Gemini 4 Hydrogen",
    displayTier: "Standard",
    effectiveFrom: GOOGLE_GEMINI4_HYDROGEN_EFFECTIVE_FROM,
    provider: "google",
    serviceTier: "standard",
    inputUsdPerMillion: 1.5,
    cachedInputUsdPerMillion: 0.075,
    outputUsdPerMillion: 7.5,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "gemini-3.5-flash-lite-minimal",
      "gemini-3.5-flash-lite-low",
      "gemini-3.5-flash-lite-medium",
      "gemini-3.5-flash-lite-high",
    ],
    catalogId: GOOGLE_PRICING_CATALOG_ID,
    catalogVersion: "2026-03-03",
    model: "gemini-3.5-flash-lite",
    displayModel: "Gemini 3.5 Flash-Lite",
    displayTier: "Standard",
    effectiveFrom: GOOGLE_GEMINI35_FLASH_LITE_EFFECTIVE_FROM,
    provider: "google",
    serviceTier: "standard",
    inputUsdPerMillion: 0.3,
    cachedInputUsdPerMillion: 0.03,
    outputUsdPerMillion: 2.5,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "gemini-3.8-flash-low",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-high",
    ],
    catalogId: GOOGLE_PRICING_CATALOG_ID,
    catalogVersion: "2027-01-01",
    model: "gemini-3.8-flash",
    displayModel: "Gemini 3.8 Flash",
    displayTier: "Standard",
    effectiveFrom: GOOGLE_GEMINI38_FLASH_STANDARD_EFFECTIVE_FROM,
    provider: "google",
    serviceTier: "standard",
    inputUsdPerMillion: 1.5,
    cachedInputUsdPerMillion: 0.15,
    outputUsdPerMillion: 7.5,
    outputTokensIncludeReasoning: true,
  },
  {
    aliases: [
      "gemini-3.8-flash-low",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-high",
    ],
    catalogId: GOOGLE_PRICING_CATALOG_ID,
    catalogVersion: "2026-09-02",
    model: "gemini-3.8-flash",
    displayModel: "Gemini 3.8 Flash",
    displayTier: "Standard",
    effectiveFrom: GOOGLE_GEMINI38_FLASH_EFFECTIVE_FROM,
    effectiveTo: GOOGLE_GEMINI38_FLASH_STANDARD_EFFECTIVE_FROM,
    provider: "google",
    serviceTier: "standard",
    inputUsdPerMillion: 0.75,
    cachedInputUsdPerMillion: 0.075,
    outputUsdPerMillion: 3.75,
    outputTokensIncludeReasoning: true,
  },
] satisfies PricingCatalogEntry[]).map((entry) => ({
  ...entry,
  // Gemini implicit caching discounts cache hits. Cache creation is billed at the input rate.
  cacheWriteInputUsdPerMillion: entry.inputUsdPerMillion,
}));

const TOKEN_USAGE_PRICING_CATALOG: readonly PricingCatalogEntry[] = [
  ...ANTHROPIC_PRICING_CATALOG,
  ...GOOGLE_PRICING_CATALOG,
  ...OPENAI_PRICING_CATALOG,
  ...XAI_PRICING_CATALOG,
  ...QWEN_PRICING_CATALOG,
  ...OPENROUTER_ASSUMED_MODEL_RATES.map((rate): PricingCatalogEntry => ({
    ...rate,
    catalogId: OPENROUTER_ASSUMED_PRICING_CATALOG_ID,
    catalogVersion: OPENROUTER_ASSUMED_PRICING_VERSION,
    displayTier: "Assumed OpenRouter reference price",
    // Reference rates are today's proxy, not a claim about historical billing.
    effectiveFrom: 0,
    provider: "openrouter",
    serviceTier: "standard",
  })),
];

function buildCodexCreditsCatalogEntries(params: {
  catalogVersion: string;
  displayModel: string;
  effectiveFrom: number;
  effectiveTo?: number;
  fastRateMultiplier?: number;
  model: string;
  standardRates: CodexCreditsStandardRates;
  ultrafastRates?: readonly PricingRateInterval[];
}): CodexCreditsCatalogEntry[] {
  const standardEntry: CodexCreditsCatalogEntry = {
    catalogId: OPENAI_CODEX_CREDITS_CATALOG_ID,
    catalogVersion: params.catalogVersion,
    model: params.model,
    displayModel: params.displayModel,
    displayTier: "Standard",
    effectiveFrom: params.effectiveFrom,
    ...(params.effectiveTo ? { effectiveTo: params.effectiveTo } : {}),
    provider: "openai",
    serviceTier: "standard",
    ...params.standardRates,
  };
  const entries = [standardEntry];
  if (params.fastRateMultiplier !== undefined) {
    entries.push({
      ...scaleCodexCreditRate(standardEntry, params.fastRateMultiplier),
      displayTier: "Fast",
      serviceTier: "priority",
    });
  }
  for (const { multiplier, catalogVersion, effectiveFrom, effectiveTo } of params.ultrafastRates ?? []) {
    entries.push({
      ...scaleCodexCreditRate(standardEntry, multiplier),
      catalogVersion,
      effectiveFrom,
      effectiveTo,
      displayTier: "Ultrafast",
      serviceTier: "ultrafast",
    });
  }
  return entries;
}

function scaleCodexCreditRate(entry: CodexCreditsCatalogEntry, multiplier: number): CodexCreditsCatalogEntry {
  return {
    ...entry,
    inputCreditsPerMillion: entry.inputCreditsPerMillion * multiplier,
    cachedInputCreditsPerMillion: entry.cachedInputCreditsPerMillion * multiplier,
    outputCreditsPerMillion: entry.outputCreditsPerMillion * multiplier,
  };
}

// Purchased-credit rates. The subscription allowance is tracked by OpenAI and
// cannot be estimated from the paid token rate card.
// https://learn.chatgpt.com/docs/pricing#token-rates
const OPENAI_CODEX_CREDITS_CATALOG: readonly CodexCreditsCatalogEntry[] = [
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT63_ASTRA_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT63_ASTRA_PRICING_EFFECTIVE_FROM,
    model: "gpt-6.3-astra",
    displayModel: "GPT-6.3 Astra",
    fastRateMultiplier: 2,
    standardRates: { inputCreditsPerMillion: 200, cachedInputCreditsPerMillion: 10, outputCreditsPerMillion: 1000 },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT62_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT62_PRICING_EFFECTIVE_FROM,
    model: "gpt-6.2-astra",
    displayModel: "GPT-6.2 Astra",
    fastRateMultiplier: 2,
    standardRates: { inputCreditsPerMillion: 200, cachedInputCreditsPerMillion: 10, outputCreditsPerMillion: 1000 },
    ultrafastRates: GPT62_ULTRAFAST_RATE_INTERVALS,
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT62_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT62_PRICING_EFFECTIVE_FROM,
    model: "gpt-6.2-sol",
    displayModel: "GPT-6.2 Sol",
    fastRateMultiplier: 2,
    standardRates: { inputCreditsPerMillion: 50, cachedInputCreditsPerMillion: 2.5, outputCreditsPerMillion: 250 },
    ultrafastRates: GPT62_ULTRAFAST_RATE_INTERVALS,
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT61_SOL_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT61_SOL_PRICING_EFFECTIVE_FROM,
    model: "gpt-6.1-sol",
    displayModel: "GPT-6.1 Sol",
    fastRateMultiplier: 2,
    standardRates: { inputCreditsPerMillion: 50, cachedInputCreditsPerMillion: 2.5, outputCreditsPerMillion: 250 },
    ultrafastRates: GPT61_SOL_ULTRAFAST_RATE_INTERVALS,
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT61_TERRA_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT61_TERRA_PRICING_EFFECTIVE_FROM,
    model: "gpt-6.1-terra",
    displayModel: "GPT-6.1 Terra",
    fastRateMultiplier: 2,
    standardRates: { inputCreditsPerMillion: 25, cachedInputCreditsPerMillion: 1.25, outputCreditsPerMillion: 125 },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT6_ASTRA_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT6_ASTRA_PRICING_EFFECTIVE_FROM,
    model: "gpt-6-astra",
    displayModel: "GPT-6 Astra",
    fastRateMultiplier: 2,
    standardRates: { inputCreditsPerMillion: 250, cachedInputCreditsPerMillion: 25, outputCreditsPerMillion: 1250 },
    ultrafastRates: GPT6_ASTRA_ULTRAFAST_RATE_INTERVALS,
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM,
    model: "gpt-6-sol",
    displayModel: "GPT-6 Sol",
    fastRateMultiplier: 2,
    standardRates: { inputCreditsPerMillion: 50, cachedInputCreditsPerMillion: 5, outputCreditsPerMillion: 250 },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT6_SOL_LUNA_PRICING_CATALOG_VERSION,
    effectiveFrom: OPENAI_GPT6_SOL_LUNA_PRICING_EFFECTIVE_FROM,
    model: "gpt-6-luna",
    displayModel: "GPT-6 Luna",
    fastRateMultiplier: 2,
    standardRates: { inputCreditsPerMillion: 2.5, cachedInputCreditsPerMillion: 0.25, outputCreditsPerMillion: 12.5 },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT56_SOL_REPRICING_CATALOG_VERSION,
    model: OPENAI_DAYBREAK_BLUE_MODEL,
    displayModel: OPENAI_DAYBREAK_BLUE_DISPLAY_MODEL,
    effectiveFrom: OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM,
    standardRates: { inputCreditsPerMillion: 100, cachedInputCreditsPerMillion: 10, outputCreditsPerMillion: 500 },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_DAYBREAK_BLUE_PRICING_CATALOG_VERSION,
    model: OPENAI_DAYBREAK_BLUE_MODEL,
    displayModel: OPENAI_DAYBREAK_BLUE_DISPLAY_MODEL,
    effectiveFrom: OPENAI_DAYBREAK_BLUE_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM,
    standardRates: { inputCreditsPerMillion: 125, cachedInputCreditsPerMillion: 12.5, outputCreditsPerMillion: 750 },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT56_SOL_REPRICING_CATALOG_VERSION,
    model: "gpt-5.6-sol",
    displayModel: "GPT-5.6 Sol",
    effectiveFrom: OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM,
    fastRateMultiplier: OPENAI_CODEX_FAST_RATE_MULTIPLIERS["gpt-5.6"],
    standardRates: {
      inputCreditsPerMillion: 100,
      cachedInputCreditsPerMillion: 10,
      outputCreditsPerMillion: 500,
    },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT56_CODEX_CREDITS_CATALOG_VERSION,
    model: "gpt-5.6-sol",
    displayModel: "GPT-5.6 Sol",
    effectiveFrom: OPENAI_GPT56_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_SOL_REPRICING_EFFECTIVE_FROM,
    fastRateMultiplier: OPENAI_CODEX_FAST_RATE_MULTIPLIERS["gpt-5.6"],
    standardRates: {
      inputCreditsPerMillion: 125,
      cachedInputCreditsPerMillion: 12.5,
      outputCreditsPerMillion: 750,
    },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT56_REPRICING_CATALOG_VERSION,
    model: "gpt-5.6-terra",
    displayModel: "GPT-5.6 Terra",
    effectiveFrom: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    fastRateMultiplier: OPENAI_CODEX_FAST_RATE_MULTIPLIERS["gpt-5.6"],
    standardRates: {
      inputCreditsPerMillion: 50,
      cachedInputCreditsPerMillion: 5,
      outputCreditsPerMillion: 300,
    },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT56_REPRICING_CATALOG_VERSION,
    model: "gpt-5.6-luna",
    displayModel: "GPT-5.6 Luna",
    effectiveFrom: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    fastRateMultiplier: OPENAI_CODEX_FAST_RATE_MULTIPLIERS["gpt-5.6"],
    standardRates: {
      inputCreditsPerMillion: 5,
      cachedInputCreditsPerMillion: 0.5,
      outputCreditsPerMillion: 30,
    },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT56_CODEX_CREDITS_CATALOG_VERSION,
    model: "gpt-5.6-terra",
    displayModel: "GPT-5.6 Terra",
    effectiveFrom: OPENAI_GPT56_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    fastRateMultiplier: OPENAI_CODEX_FAST_RATE_MULTIPLIERS["gpt-5.6"],
    standardRates: {
      inputCreditsPerMillion: 62.5,
      cachedInputCreditsPerMillion: 6.25,
      outputCreditsPerMillion: 375,
    },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_GPT56_CODEX_CREDITS_CATALOG_VERSION,
    model: "gpt-5.6-luna",
    displayModel: "GPT-5.6 Luna",
    effectiveFrom: OPENAI_GPT56_PRICING_EFFECTIVE_FROM,
    effectiveTo: OPENAI_GPT56_REPRICING_EFFECTIVE_FROM,
    fastRateMultiplier: OPENAI_CODEX_FAST_RATE_MULTIPLIERS["gpt-5.6"],
    standardRates: {
      inputCreditsPerMillion: 25,
      cachedInputCreditsPerMillion: 2.5,
      outputCreditsPerMillion: 150,
    },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_CODEX_CREDITS_CATALOG_VERSION,
    model: "gpt-5.5",
    displayModel: "GPT-5.5",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    fastRateMultiplier: OPENAI_CODEX_FAST_RATE_MULTIPLIERS["gpt-5.5"],
    standardRates: {
      inputCreditsPerMillion: 125,
      cachedInputCreditsPerMillion: 12.5,
      outputCreditsPerMillion: 750,
    },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_CODEX_CREDITS_CATALOG_VERSION,
    model: "gpt-5.4",
    displayModel: "GPT-5.4",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    fastRateMultiplier: OPENAI_CODEX_FAST_RATE_MULTIPLIERS["gpt-5.4"],
    standardRates: {
      inputCreditsPerMillion: 62.5,
      cachedInputCreditsPerMillion: 6.25,
      outputCreditsPerMillion: 375,
    },
  }),
  ...buildCodexCreditsCatalogEntries({
    catalogVersion: OPENAI_CODEX_CREDITS_CATALOG_VERSION,
    model: "gpt-5.4-mini",
    displayModel: "GPT-5.4 mini",
    effectiveFrom: OPENAI_PRICING_EFFECTIVE_FROM,
    standardRates: {
      inputCreditsPerMillion: 18.75,
      cachedInputCreditsPerMillion: 1.875,
      outputCreditsPerMillion: 113,
    },
  }),
];

export function listOpenAiTokenUsagePricingRates(): TokenUsagePricingCatalogRate[] {
  return OPENAI_PRICING_CATALOG.map(toPublicRate);
}

export function listTokenUsagePricingRates(): TokenUsagePricingCatalogRate[] {
  return TOKEN_USAGE_PRICING_CATALOG.map(toPublicRate);
}

export function estimateOpenAiTokenUsageCost(params: {
  cacheWriteInputTokens?: number;
  cachedInputTokens: number;
  at?: number;
  fastMode?: boolean;
  inputTokenScope?: TokenUsagePricingInputScope;
  outputTokensIncludeReasoning?: boolean;
  model?: string;
  outputTokens: number;
  reasoningOutputTokens?: number;
  requestInputTokenCeiling?: number;
  serviceTier?: string;
  uncachedInputTokens: number;
}): TokenUsageCostEstimate | undefined {
  return estimateTokenUsageCostFromCatalog(params, OPENAI_PRICING_CATALOG);
}

export function estimateTokenUsageCost(params: {
  cacheWriteInputTokens?: number;
  cachedInputTokens: number;
  at?: number;
  fastMode?: boolean;
  inputTokenScope?: TokenUsagePricingInputScope;
  outputTokensIncludeReasoning?: boolean;
  model?: string;
  outputTokens: number;
  reasoningOutputTokens?: number;
  // Upper bound on any single request's input tokens, usually the provider's
  // reported context window. Lets a multi-request aggregate select a band whose
  // ceiling every request is known to respect.
  requestInputTokenCeiling?: number;
  serviceTier?: string;
  uncachedInputTokens: number;
}): TokenUsageCostEstimate | undefined {
  return estimateTokenUsageCostFromCatalog(params, TOKEN_USAGE_PRICING_CATALOG);
}

function estimateTokenUsageCostFromCatalog(
  params: {
    cacheWriteInputTokens?: number;
    cachedInputTokens: number;
    at?: number;
    fastMode?: boolean;
    inputTokenScope?: TokenUsagePricingInputScope;
    outputTokensIncludeReasoning?: boolean;
    model?: string;
    outputTokens: number;
    reasoningOutputTokens?: number;
    requestInputTokenCeiling?: number;
    serviceTier?: string;
    uncachedInputTokens: number;
  },
  catalog: readonly PricingCatalogEntry[],
): TokenUsageCostEstimate | undefined {
  const model = params.model?.trim();
  if (!model) {
    return undefined;
  }

  const at = params.at ?? Date.now();
  const matchingEntries = catalog.filter(
    (candidate) =>
      pricingEntryMatchesModel(candidate, model)
      && pricingEntryAppliesAt(candidate, at)
      && pricingEntryMatchesInputTokens(
        candidate,
        params.cachedInputTokens + params.uncachedInputTokens,
        params.inputTokenScope,
        params.requestInputTokenCeiling,
      ),
  );
  const provider = matchingEntries[0]?.provider;
  const serviceTier =
    provider === "xai"
    || provider === "qwen"
    || provider === "anthropic"
    || provider === "google"
    || provider === "openrouter"
      ? resolveStandardOnlyPricingServiceTier(params.serviceTier)
      : resolveOpenAiPricingServiceTier({
          fastMode: params.fastMode,
          serviceTier: params.serviceTier,
        });
  const entry = matchingEntries.find(
    (candidate) =>
      candidate.serviceTier === serviceTier,
  );
  if (!entry) {
    return undefined;
  }

  const cacheWriteInputTokens = Math.max(0, params.cacheWriteInputTokens ?? 0);
  if (
    cacheWriteInputTokens > params.uncachedInputTokens
    || (
      cacheWriteInputTokens > 0
      && entry.cacheWriteInputUsdPerMillion === undefined
    )
  ) {
    return undefined;
  }

  const standardEntry = catalog.find(
    (candidate) =>
      candidate.model === entry.model
      && candidate.provider === entry.provider
      && candidate.serviceTier === "standard"
      && pricingEntryAppliesAt(candidate, at)
      && pricingEntryMatchesInputTokens(
        candidate,
        params.cachedInputTokens + params.uncachedInputTokens,
        params.inputTokenScope,
        params.requestInputTokenCeiling,
      ),
  );
  const cacheWriteInputCostMicros = calculateTokenCostMicros(
    cacheWriteInputTokens,
    entry.cacheWriteInputUsdPerMillion ?? 0,
  );
  // When both buckets share a rate, round their combined cost once.
  const uncachedInputCostMicros = entry.cacheWriteInputUsdPerMillion === entry.inputUsdPerMillion
    ? calculateTokenCostMicros(params.uncachedInputTokens, entry.inputUsdPerMillion) - cacheWriteInputCostMicros
    : calculateTokenCostMicros(params.uncachedInputTokens - cacheWriteInputTokens, entry.inputUsdPerMillion);
  const cachedInputCostMicros = calculateTokenCostMicros(
    params.cachedInputTokens,
    entry.cachedInputUsdPerMillion,
  );
  const outputTokensIncludeReasoning =
    params.outputTokensIncludeReasoning
    ?? entry.outputTokensIncludeReasoning
    ?? false;
  const billedOutputTokens = outputTokensIncludeReasoning
    ? params.outputTokens
    : params.outputTokens + Math.max(0, params.reasoningOutputTokens ?? 0);
  const outputCostMicros = calculateTokenCostMicros(
    billedOutputTokens,
    entry.outputUsdPerMillion,
  );
  const totalCostMicros =
    uncachedInputCostMicros
    + cacheWriteInputCostMicros
    + cachedInputCostMicros
    + outputCostMicros;
  const uncachedInputUsd = microsToCurrencyUnits(uncachedInputCostMicros);
  const cacheWriteInputUsd = microsToCurrencyUnits(cacheWriteInputCostMicros);
  const cachedInputUsd = microsToCurrencyUnits(cachedInputCostMicros);
  const outputUsd = microsToCurrencyUnits(outputCostMicros);

  return {
    cacheWriteInputCostMicros,
    cacheWriteInputUsd,
    ...(entry.cacheWriteInputUsdPerMillion !== undefined
      ? { cacheWriteInputUsdPerMillion: entry.cacheWriteInputUsdPerMillion }
      : {}),
    cachedInputCostMicros,
    cachedInputUsd,
    cachedInputUsdPerMillion: entry.cachedInputUsdPerMillion,
    catalogId: entry.catalogId,
    catalogVersion: entry.catalogVersion,
    currency: "USD",
    displayName: `${entry.displayModel} ${entry.displayTier}`,
    effectiveFrom: entry.effectiveFrom,
    ...(entry.effectiveTo ? { effectiveTo: entry.effectiveTo } : {}),
    inputUsdPerMillion: entry.inputUsdPerMillion,
    model,
    outputTokensIncludeReasoning,
    outputCostMicros,
    outputUsd,
    outputUsdPerMillion: entry.outputUsdPerMillion,
    provider: entry.provider,
    rateId: buildPricingRateId(entry),
    serviceTier: entry.serviceTier,
    standardCachedInputRateMultiplier: tokenUsageRateMultiplier(
      entry.cachedInputUsdPerMillion,
      standardEntry?.cachedInputUsdPerMillion,
    ),
    standardInputRateMultiplier: tokenUsageRateMultiplier(
      entry.inputUsdPerMillion,
      standardEntry?.inputUsdPerMillion,
    ),
    standardOutputRateMultiplier: tokenUsageRateMultiplier(
      entry.outputUsdPerMillion,
      standardEntry?.outputUsdPerMillion,
    ),
    totalCostMicros,
    totalUsd: microsToCurrencyUnits(totalCostMicros),
    uncachedInputCostMicros,
    uncachedInputUsd,
  };
}

/** Estimates purchased credits. Cache-write tokens use the regular uncached input rate. */
export function estimateOpenAiCodexCreditUsage(params: {
  cachedInputTokens: number;
  at?: number;
  fastMode?: boolean;
  outputTokensIncludeReasoning?: boolean;
  model?: string;
  outputTokens: number;
  reasoningOutputTokens?: number;
  serviceTier?: string;
  uncachedInputTokens: number;
}): TokenUsageCreditEstimate | undefined {
  const model = params.model?.trim();
  if (!model) {
    return undefined;
  }

  const at = params.at ?? Date.now();
  const serviceTier = resolveOpenAiPricingServiceTier({
    fastMode: params.fastMode,
    serviceTier: params.serviceTier,
  });
  const entry = OPENAI_CODEX_CREDITS_CATALOG.find(
    (candidate) =>
      candidate.model === model &&
      candidate.serviceTier === serviceTier &&
      pricingEntryAppliesAt(candidate, at),
  );
  if (!entry) {
    return undefined;
  }

  const uncachedInputCreditMicros = calculateTokenCreditMicros(
    params.uncachedInputTokens,
    entry.inputCreditsPerMillion,
  );
  const cachedInputCreditMicros = calculateTokenCreditMicros(
    params.cachedInputTokens,
    entry.cachedInputCreditsPerMillion,
  );
  const billedOutputTokens = params.outputTokensIncludeReasoning
    ? params.outputTokens
    : params.outputTokens + Math.max(0, params.reasoningOutputTokens ?? 0);
  const outputCreditMicros = calculateTokenCreditMicros(
    billedOutputTokens,
    entry.outputCreditsPerMillion,
  );
  const totalCreditMicros =
    uncachedInputCreditMicros + cachedInputCreditMicros + outputCreditMicros;

  return {
    cachedInputCreditMicros,
    cachedInputCredits: microsToCurrencyUnits(cachedInputCreditMicros),
    cachedInputCreditsPerMillion: entry.cachedInputCreditsPerMillion,
    catalogId: entry.catalogId,
    catalogVersion: entry.catalogVersion,
    displayName: `${entry.displayModel} ${entry.displayTier}`,
    effectiveFrom: entry.effectiveFrom,
    ...(entry.effectiveTo ? { effectiveTo: entry.effectiveTo } : {}),
    inputCreditsPerMillion: entry.inputCreditsPerMillion,
    model,
    outputCreditMicros,
    outputCredits: microsToCurrencyUnits(outputCreditMicros),
    outputCreditsPerMillion: entry.outputCreditsPerMillion,
    provider: entry.provider,
    rateId: buildCodexCreditRateId(entry),
    serviceTier: entry.serviceTier,
    totalCreditMicros,
    totalCredits: microsToCurrencyUnits(totalCreditMicros),
    uncachedInputCreditMicros,
    uncachedInputCredits: microsToCurrencyUnits(uncachedInputCreditMicros),
    unit: "codex_credits",
  };
}

export function resolveOpenAiPricingServiceTier(params: {
  fastMode?: boolean;
  serviceTier?: string;
}): TokenUsagePricingServiceTier | undefined {
  // Prefer an explicit tier over the legacy Boolean intent so callers that can
  // observe an effective response tier can override the requested Fast mode.
  const serviceTier = params.serviceTier?.trim().toLowerCase();
  if (serviceTier === "default" || serviceTier === "standard") {
    return "standard";
  }
  if (serviceTier === "fast" || serviceTier === "priority") {
    return "priority";
  }
  if (serviceTier === "ultrafast") {
    return "ultrafast";
  }
  if (serviceTier) {
    return undefined;
  }
  return params.fastMode === true ? "priority" : "standard";
}

export function resolveTokenUsagePriceUnavailableReason(params: {
  at?: number;
  cachedInputTokens: number;
  fastMode?: boolean;
  inputTokenScope?: TokenUsagePricingInputScope;
  model?: string;
  // Accepted so callers can forward the same parameters they priced with. The
  // band lookup below deliberately matches by request-scope count, so the
  // ceiling never changes which entry explains the failure.
  requestInputTokenCeiling?: number;
  serviceTier?: string;
  uncachedInputTokens: number;
}): TokenUsagePriceUnavailableReason {
  const model = params.model?.trim();
  if (!model) {
    return "missing-model";
  }

  const at = params.at ?? Date.now();
  const inputTokens = params.cachedInputTokens + params.uncachedInputTokens;
  const matchingEntries = TOKEN_USAGE_PRICING_CATALOG.filter(
    (candidate) =>
      pricingEntryMatchesModel(candidate, model)
      && pricingEntryAppliesAt(candidate, at)
      // A request scope answers only whether the token count belongs in this
      // entry's numeric band. The caller's actual scope is checked below.
      && pricingEntryMatchesInputTokens(candidate, inputTokens, "request"),
  );
  const provider = matchingEntries[0]?.provider;
  const serviceTier =
    provider === "xai"
    || provider === "qwen"
    || provider === "anthropic"
    || provider === "google"
    || provider === "openrouter"
      ? resolveStandardOnlyPricingServiceTier(params.serviceTier)
      : resolveOpenAiPricingServiceTier({
          fastMode: params.fastMode,
          serviceTier: params.serviceTier,
        });
  if (serviceTier === undefined) {
    return "unsupported-service-tier";
  }

  const entry = matchingEntries.find(
    (candidate) => candidate.serviceTier === serviceTier,
  );
  if (!entry && provider === "openai" && serviceTier === "ultrafast") {
    return "unsupported-service-tier";
  }
  if (
    entry?.requiresRequestInputTokens
    && params.inputTokenScope !== "request"
  ) {
    return "insufficient-token-breakdown";
  }
  return "missing-rate";
}

function resolveStandardOnlyPricingServiceTier(
  serviceTier: string | undefined,
): TokenUsagePricingServiceTier | undefined {
  const normalized = serviceTier?.trim().toLowerCase();
  return !normalized || normalized === "default" || normalized === "standard"
    ? "standard"
    : undefined;
}

// Initialize each default-locale formatter only when its display mode is used.
let usdThreeDigitFormatter: Intl.NumberFormat | undefined;
let usdTwoDigitFormatter: Intl.NumberFormat | undefined;
let usdPerMillionFormatter: Intl.NumberFormat | undefined;
let multiplierFormatter: Intl.NumberFormat | undefined;

export function formatTokenUsageUsd(value: number): string {
  if (value > 0 && value < 0.001) {
    return "<$0.001";
  }
  if (value < 0.1) {
    usdThreeDigitFormatter ??= new Intl.NumberFormat(undefined, {
      currency: "USD",
      maximumFractionDigits: 3,
      minimumFractionDigits: 3,
      style: "currency",
    });
    return usdThreeDigitFormatter.format(roundUpCurrency(value, 3));
  }

  usdTwoDigitFormatter ??= new Intl.NumberFormat(undefined, {
    currency: "USD",
    maximumFractionDigits: 2,
    minimumFractionDigits: 2,
    style: "currency",
  });
  return usdTwoDigitFormatter.format(roundUpCurrency(value, 2));
}

export function formatTokenUsageMicrosAsUsd(value: number): string {
  return formatTokenUsageUsd(microsToCurrencyUnits(value));
}

export function formatTokenUsageUsdPerMillion(value: number): string {
  usdPerMillionFormatter ??= new Intl.NumberFormat(undefined, {
    currency: "USD",
    maximumFractionDigits: 3,
    minimumFractionDigits: 2,
    style: "currency",
  });
  return usdPerMillionFormatter.format(value);
}

export function formatTokenUsagePriceFactor(
  discountedRate: number,
  standardRate: number,
): string {
  if (standardRate <= 0) {
    return "unknown factor";
  }
  return formatTokenUsageMultiplier(discountedRate / standardRate);
}

export function formatTokenUsageStandardRateSuffix(
  multiplier: number | undefined,
  prefix = " ",
): string {
  return multiplier === undefined
    ? ""
    : `${prefix}${formatTokenUsageMultiplier(multiplier)} Standard`;
}

function tokenUsageRateMultiplier(
  rate: number,
  standardRate: number | undefined,
): number | undefined {
  if (!standardRate || standardRate <= 0) {
    return undefined;
  }
  const multiplier = rate / standardRate;
  return Math.abs(multiplier - 1) < 0.001 ? undefined : multiplier;
}

function toPublicRate(entry: PricingCatalogEntry): TokenUsagePricingCatalogRate {
  return {
    ...(entry.cacheWriteInputUsdPerMillion !== undefined
      ? {
          cacheWriteInputMicrosPerMillion: dollarsToMicros(
            entry.cacheWriteInputUsdPerMillion,
          ),
          cacheWriteInputUsdPerMillion: entry.cacheWriteInputUsdPerMillion,
        }
      : {}),
    cachedInputMicrosPerMillion: dollarsToMicros(entry.cachedInputUsdPerMillion),
    cachedInputUsdPerMillion: entry.cachedInputUsdPerMillion,
    catalogId: entry.catalogId,
    catalogVersion: entry.catalogVersion,
    currency: "USD",
    displayModel: entry.displayModel,
    displayName: `${entry.displayModel} ${entry.displayTier}`,
    displayTier: entry.displayTier,
    effectiveFrom: entry.effectiveFrom,
    ...(entry.effectiveTo ? { effectiveTo: entry.effectiveTo } : {}),
    inputMicrosPerMillion: dollarsToMicros(entry.inputUsdPerMillion),
    inputUsdPerMillion: entry.inputUsdPerMillion,
    model: entry.model,
    outputMicrosPerMillion: dollarsToMicros(entry.outputUsdPerMillion),
    outputUsdPerMillion: entry.outputUsdPerMillion,
    provider: entry.provider,
    rateId: buildPricingRateId(entry),
    serviceTier: entry.serviceTier,
  };
}

function pricingEntryAppliesAt(
  entry: Pick<PricingCatalogEntry, "effectiveFrom" | "effectiveTo">,
  at: number,
): boolean {
  return entry.effectiveFrom <= at && (entry.effectiveTo === undefined || entry.effectiveTo > at);
}

function pricingEntryMatchesModel(
  entry: PricingCatalogEntry,
  model: string,
): boolean {
  if (entry.catalogId === OPENROUTER_ASSUMED_PRICING_CATALOG_ID) {
    const reference = model.replace(/^@[^/]+\//, "").toLowerCase();
    return entry.model === reference || entry.aliases?.some((alias) => alias.toLowerCase() === reference) === true;
  }
  return entry.model === model || entry.aliases?.includes(model) === true;
}

function pricingEntryMatchesInputTokens(
  entry: PricingCatalogEntry,
  inputTokens: number,
  inputTokenScope: TokenUsagePricingInputScope | undefined,
  requestInputTokenCeiling?: number,
): boolean {
  if (entry.requiresRequestInputTokens && inputTokenScope !== "request") {
    return false;
  }
  // Aggregates cannot establish that any one request crossed the OpenAI
  // long-context boundary. Estimate them at the cheaper band; only measured
  // request input may select the long-context surcharge.
  if (
    inputTokenScope !== "request"
    && entry.provider === "openai"
    && entry.maximumInputTokens !== undefined
    && entry.minimumInputTokens === undefined
  ) {
    return true;
  }
  if (
    entry.minimumInputTokens !== undefined
    && inputTokens < entry.minimumInputTokens
  ) {
    return false;
  }
  if (
    entry.maximumInputTokens === undefined
    || inputTokens <= entry.maximumInputTokens
  ) {
    return true;
  }
  // A turn-wide sum above the band ceiling still belongs to this band when the
  // provider's context window proves that no single request could exceed it.
  return (
    inputTokenScope !== "request"
    && requestInputTokenCeiling !== undefined
    && requestInputTokenCeiling > 0
    && requestInputTokenCeiling <= entry.maximumInputTokens
  );
}

function buildPricingRateId(entry: PricingCatalogEntry): string {
  return [
    entry.provider,
    entry.catalogVersion,
    entry.model,
    entry.serviceTier,
    entry.rateBandId,
  ].filter(Boolean).join(":");
}

function buildCodexCreditRateId(entry: CodexCreditsCatalogEntry): string {
  return [
    entry.provider,
    entry.catalogVersion,
    "codex-credits",
    entry.model,
    entry.serviceTier,
  ].join(":");
}

function calculateTokenCostMicros(tokens: number, usdPerMillion: number): number {
  if (tokens <= 0 || usdPerMillion <= 0) {
    return 0;
  }
  return Math.round((tokens * dollarsToMicros(usdPerMillion)) / 1_000_000);
}

function calculateTokenCreditMicros(tokens: number, creditsPerMillion: number): number {
  if (tokens <= 0 || creditsPerMillion <= 0) {
    return 0;
  }
  return Math.round((tokens * creditsPerMillion * 1_000_000) / 1_000_000);
}

function dollarsToMicros(value: number): number {
  return Math.round(value * 1_000_000);
}

function microsToCurrencyUnits(value: number): number {
  return value / 1_000_000;
}

function formatTokenUsageMultiplier(multiplier: number): string {
  multiplierFormatter ??= new Intl.NumberFormat(undefined, {
    maximumFractionDigits: 3,
    minimumFractionDigits: 1,
  });
  return `${multiplierFormatter.format(multiplier)}x`;
}

function roundUpCurrency(value: number, fractionDigits: number): number {
  if (value <= 0) {
    return 0;
  }
  const scale = 10 ** fractionDigits;
  return Math.ceil(value * scale - Number.EPSILON * scale) / scale;
}
