export const FACTORY_REVIEW_HUNK_CATEGORIES = [
  "tests",
  "database",
  "API",
  "auth",
  "deps/CI",
  "UI",
  "logic",
  "docs",
] as const;

export type FactoryReviewHunkCategory = (typeof FACTORY_REVIEW_HUNK_CATEGORIES)[number];

export const FACTORY_REVIEW_MAX_HUNKS_PER_UNIT_SPLIT = 60;
export const FACTORY_REVIEW_MAX_FILES_PER_BATCH = 100;
export const FACTORY_REVIEW_DEFAULT_MAX_AGENT_BATCHES = 2;
export const FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT = 8;
export const FACTORY_REVIEW_MAX_FINDINGS_PER_BATCH = 3;
export const FACTORY_REVIEW_DEFAULT_THRESHOLD = 0.5;
export const FACTORY_REVIEW_DEFAULT_CONCERN_THRESHOLD = 0.6;
export const FACTORY_REVIEW_DEFAULT_DRIFT_THRESHOLD = 0.6;
export const FACTORY_REVIEW_COMMIT_LEDGER_LIMIT = 20;

export type FactoryReviewTriageScope = "first_review" | "delta" | "full_fallback";

export type FactoryReviewBatchRoute = "agent" | "clear" | "human" | "skip";

export type FactoryReviewTriageProvider =
  | "local_clef"
  | "typesafe_jev"
  | "openai_decisions"
  | "heuristic";

export type FactoryReviewTier1ProviderPreference =
  | "auto"
  | "local_clef"
  | "typesafe_jev"
  | "openai_decisions";

export type FactoryReviewTriageVerdict =
  | "clean"
  | "flags_cleared_by_agent"
  | "comment"
  | "request_changes"
  | "running"
  | "waiting_ci"
  | "offline"
  | "human_required"
  | "superseded";

export type FactoryReviewPolicyConfig = {
  maxRounds: number;
  laterRounds: "new_diff" | "full_diff";
  twoTierEnabled: boolean;
  maxAgentBatches: number;
  threshold: number;
  concernThreshold: number;
  driftThreshold: number;
  tier1Provider: FactoryReviewTier1ProviderPreference;
};

export interface FactoryReviewClaims {
  intent: string;
  statedRisk: string;
  touchedAreas: string[];
  breakingChanges?: string;
}

export interface FactoryReviewTriageBatch {
  category: FactoryReviewHunkCategory;
  hunks: number;
  files: string[];
  /** Null when the batch was untouched in a delta re-review (`route === "skip"`). */
  score: number | null;
  concernScore?: number;
  driftScore?: number;
  riskScore?: number;
  note: string;
  route: FactoryReviewBatchRoute;
  /** Matched protected (`alwaysHuman`) paths inside this batch. */
  alwaysHumanMatches: string[];
}

export interface FactoryReviewTriageFinding {
  id: string;
  batchCategory: FactoryReviewHunkCategory;
  severity: "block" | "comment";
  title: string;
  /** File path and optional line number, e.g. `webhooks/retry-policy.ts:58`. */
  location: string;
  body: string;
  suggestedPatch?: string;
  status: "final" | "running";
  hostLabel?: string;
  remote?: boolean;
}

export interface FactoryReviewCommitLedgerEntry {
  oid: string;
  message: string;
  scope: "full" | "delta";
  /** Estimated Tier-1 USD cost from provider usage. */
  tier1Usd: number;
  /** Estimated Tier-2 USD cost from provider usage. */
  tier2Usd: number;
  verdict: string;
  isHead: boolean;
  superseded: boolean;
  reviewedAt: number;
}

export interface FactoryReviewTriageSnapshot {
  /** Exact commit SHA this verdict binds to. Never applies to a newer head. */
  headOid: string;
  baseOid?: string;
  lastReviewedHeadOid?: string;
  scope: FactoryReviewTriageScope;
  commitCount: number;
  unitMode: "hunks" | "files";
  totalUnits: number;
  threshold: number;
  /** All protected (`alwaysHuman`) paths matched in this PR. */
  protectedPaths: string[];
  /** True only when no protected path matched, no batch was flagged, and Tier 2 was skipped. */
  tier2SkippedClean: boolean;
  claims: FactoryReviewClaims;
  tier1: {
    provider: FactoryReviewTriageProvider;
    modelLabel: string;
    calls: number;
    /** Estimated USD cost from provider usage. */
    estimatedUsd: number;
    durationMs: number;
  };
  tier2: {
    batchesDispatched: number;
    maxAgentBatches: number;
    /** Estimated USD cost from provider usage. */
    estimatedUsd: number;
    statusLabel: string;
    runningOnPeer?: { hostLabel: string; remote: boolean };
  };
  batches: FactoryReviewTriageBatch[];
  findings: FactoryReviewTriageFinding[];
  verdict: FactoryReviewTriageVerdict;
  commitsTable: FactoryReviewCommitLedgerEntry[];
  triagedAt: number;
}

/**
 * Resolves effective `[review]` settings with safe defaults and bounds.
 */
export function resolveEffectiveReviewPolicy(input?: {
  maxRounds?: number;
  laterRounds?: "new_diff" | "full_diff";
  twoTierEnabled?: boolean;
  maxAgentBatches?: number;
  threshold?: number;
  concernThreshold?: number;
  driftThreshold?: number;
  tier1Provider?: FactoryReviewTier1ProviderPreference;
}): FactoryReviewPolicyConfig {
  const maxRounds = typeof input?.maxRounds === "number" && Number.isInteger(input.maxRounds)
    ? Math.max(1, Math.min(3, input.maxRounds))
    : 3;
  const laterRounds = input?.laterRounds === "full_diff" ? "full_diff" : "new_diff";
  const twoTierEnabled = input?.twoTierEnabled !== false;
  const maxAgentBatches = typeof input?.maxAgentBatches === "number" && Number.isInteger(input.maxAgentBatches)
    ? Math.max(1, Math.min(FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT, input.maxAgentBatches))
    : FACTORY_REVIEW_DEFAULT_MAX_AGENT_BATCHES;
  const threshold = clampUnitNumber(input?.threshold, FACTORY_REVIEW_DEFAULT_THRESHOLD);
  const concernThreshold = clampUnitNumber(input?.concernThreshold, FACTORY_REVIEW_DEFAULT_CONCERN_THRESHOLD);
  const driftThreshold = clampUnitNumber(input?.driftThreshold, FACTORY_REVIEW_DEFAULT_DRIFT_THRESHOLD);
  const tier1Provider: FactoryReviewTier1ProviderPreference =
    input?.tier1Provider === "local_clef"
    || input?.tier1Provider === "typesafe_jev"
    || input?.tier1Provider === "openai_decisions"
      ? input.tier1Provider
      : "auto";

  return {
    maxRounds,
    laterRounds,
    twoTierEnabled,
    maxAgentBatches,
    threshold,
    concernThreshold,
    driftThreshold,
    tier1Provider,
  };
}

/** Formats USD provider-usage estimates consistently to 3 decimal places. */
export function formatReviewTriageUsd(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? value : 0;
  return `$${safe.toFixed(3)}`;
}

/** Formats a `review:` YAML frontmatter block for `.pwragent/FACTORY.md`. */
export function formatFactoryReviewPolicyYaml(policy: FactoryReviewPolicyConfig): string {
  const resolved = resolveEffectiveReviewPolicy(policy);
  return [
    "review:",
    `  max_rounds: ${resolved.maxRounds}`,
    `  later_rounds: ${resolved.laterRounds}`,
    `  two_tier_enabled: ${resolved.twoTierEnabled}`,
    `  max_agent_batches: ${resolved.maxAgentBatches}`,
    `  threshold: ${resolved.threshold.toFixed(2)}`,
    `  concern_threshold: ${resolved.concernThreshold.toFixed(2)}`,
    `  drift_threshold: ${resolved.driftThreshold.toFixed(2)}`,
    `  tier1_provider: ${resolved.tier1Provider}`,
  ].join("\n");
}

function clampUnitNumber(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(Math.max(0, Math.min(1, value)) * 100) / 100;
}
