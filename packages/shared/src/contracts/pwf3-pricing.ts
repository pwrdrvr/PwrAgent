import type { TaskLineageNode } from "../assigned-agents";
import type { ReadThreadFamilyPricingResponse } from "../thread-family-pricing";
import type { AppServerReadThreadResponse } from "./normalized-app-server";
import { backend } from "./pwf3-navigation-fields";
import type { ReadUsageActivityResponse, AnalyzeUsageActivityResponse, UsageActivityRow } from "./usage-activity";
import { SchemaError, array, bool, enumeration as one, literal, optional as opt, recursive, struct as row, text, u53, type Schema } from "./pwf3-schema";
import { usd } from "./pwf3-selected-detail";

const id = text(1024, 1);
const label = text(4096);
const thread = { backend, threadId: id };
const rate = row({ inputPerMillion: opt(usd), outputPerMillion: opt(usd), cachedInputPerMillion: opt(usd) });
const tokens = row({
  cacheWriteInputTokens: opt(u53), cachedInputTokens: opt(u53), inputTokens: opt(u53), outputTokens: opt(u53),
  reasoningOutputTokens: opt(u53), totalTokens: opt(u53), uncachedInputTokens: opt(u53),
});
const group = { rate: opt(rate), localModel: opt(bool), model: opt(label), serviceTier: opt(label) };
const snapshot = row({
  ...group, pricingSource: opt(literal("provider")), estimatedCostMicros: opt(u53), nativeUsageUsdMicros: opt(u53),
  modelLabel: opt(label), tokens: opt(tokens), groups: opt(array(row({ ...group, tokens }), 200)),
});
const compaction = row({
  ...thread, turnId: opt(id), itemId: opt(id), compactionId: id, observedAt: u53, coldUsageLineId: opt(id),
  coldUncachedTokens: opt(u53), coldCostMicros: opt(u53), updatedAt: u53,
});
const amounts = {
  backend: id, threadId: id, provider: id, currency: id, totalCostMicros: u53, inputTokens: u53,
  outputTokens: u53, cachedInputTokens: u53, uncachedInputTokens: u53, reasoningOutputTokens: u53, totalTokens: u53,
};
const summary = row({
  ...amounts, hasAssumedPricing: opt(literal(true)), omittedSubAgentCount: opt(u53), pricedUsageLineCount: u53,
  unpricedUsageLineCount: u53, updatedAt: u53, usageLineCount: u53,
});
const line = row({
  ...amounts, accountKey: opt(label), cacheWriteInputCostMicros: opt(u53), cacheWriteInputTokens: opt(u53),
  cachedInputCostMicros: u53, cacheReadsReported: opt(literal(true)), completedAt: opt(u53), createdAt: u53,
  cumulativeCachedInputTokens: opt(u53), cumulativeCacheWriteInputTokens: opt(u53), cumulativeInputTokens: opt(u53),
  cumulativeOutputTokens: opt(u53), cumulativeReasoningOutputTokens: opt(u53), cumulativeTotalCostMicros: opt(u53),
  cumulativeTotalTokens: opt(u53), cumulativeUncachedInputTokens: opt(u53), fastMode: opt(bool), model: opt(label),
  modelLabel: opt(label), observedColdReplayCount: opt(u53), observedColdReplayUncachedTokens: opt(u53),
  observedHotReplayCachedTokens: opt(u53), observedHotReplayCount: opt(u53), finalContextTokens: opt(u53),
  peakContextTokens: opt(u53), modelContextWindow: opt(u53), outputCostMicros: u53, parentThreadId: opt(id),
  priceStatus: one("priced", "unpriced"),
  priceUnavailableReason: opt(one("missing-model", "missing-rate", "unsupported-service-tier", "insufficient-token-breakdown")),
  pricingCatalogId: opt(id), pricingCatalogVersion: opt(id),
  pricingBasis: opt(one("aggregate", "request-components", "provider-reported", "decisions-output-uncharged", "configured-provider")),
  pricingRateId: opt(id), requestPricing: opt(row({
    apiRateIds: array(id, 100), codexCredits: opt(row({ rateIds: array(id, 100), totalCreditMicros: u53 })),
  })),
  reasoningEffort: opt(label), scope: one("turn", "latest-request", "total", "monitor", "backfill", "fork-baseline"),
  serviceTier: opt(label), settingsConfidence: opt(one("exact", "observed", "fallback", "unknown")),
  settingsSource: opt(one("event", "turn-context", "observed-settings", "thread-overlay", "monitor", "unknown")),
  source: one("live", "hydration", "backfill", "monitor", "openai_decisions"), sourceItemId: opt(id), startedAt: opt(u53),
  status: one("pending", "finalized", "superseded"), turnId: opt(id), turnUsageAttributed: opt(bool),
  uncachedInputCostMicros: u53, usageLineId: id, usageTurnId: opt(id),
});
export const pricing: Schema<NonNullable<AppServerReadThreadResponse["pricing"]>> = row({
  lines: array(line, 16384), summaries: array(summary, 512), snapshot: opt(snapshot),
  compactions: opt(array(compaction, 4096)), omittedSubAgentCount: opt(u53),
});

export const familyOptions = row({
  includeLineage: opt(bool), lineageOnly: opt(bool), lineageFocus: opt(row({ ...thread, turnId: opt(id) })), lineageLimit: opt(u53),
});
const workflow = row({
  runId: id, slug: id, nodeId: id, version: opt(u53), iteration: opt(u53), itemIndex: opt(u53),
  taskId: opt(id), status: opt(id), exit: opt(label),
});
const node = recursive<TaskLineageNode>("task lineage", self => row({
  nodeId: id, turnId: opt(id), title: label, status: id, navigable: opt(bool), roleSlug: opt(id), roleName: opt(label),
  agentMode: opt(one("singleton", "isolated")), model: opt(label), startedByLabel: opt(label),
  phase: opt(one("queued", "live", "done", "failed", "stopped")), workflow: opt(workflow), error: opt(label),
  startedAt: opt(u53), finishedAt: opt(u53), childCount: opt(u53), costMicros: opt(u53), partial: opt(bool),
  subtreeTasks: opt(u53), subtreeCostMicros: opt(u53), subtreeFailed: opt(u53), subtreeLive: opt(u53),
  subtreePartial: opt(bool), threadRef: row(thread), backend, parentNodeId: opt(id), durationMs: u53, costUsd: usd,
  children: array(self, 512),
}));
const times = { startedAt: u53, finishedAt: opt(u53), status: id };
const lineage = row({
  root: node, focusNodeId: opt(id), ancestors: opt(array(node, 100)),
  turns: opt(array(row({ turnId: id, title: label, ...times, startedByLabel: opt(label),
    costMicros: opt(u53), tasks: opt(u53), failed: opt(u53) }), 512)),
  runs: opt(array(row({ runId: id, slug: id, title: opt(label), ...times, callerNodeId: opt(id),
    tasks: u53, failed: u53, live: u53, costMicros: u53, partial: bool }), 512)),
  truncated: opt(bool), missingPrices: opt(u53), live: opt(u53), failed: opt(u53), tasks: u53, agents: u53,
  totalCostMicros: u53, partial: bool,
});
export const family: Schema<ReadThreadFamilyPricingResponse> = row({
  lineage: opt(lineage), readAt: u53,
  members: array(row({ ...thread, title: label, self: bool, active: bool, totalCostMicros: u53, usageLineCount: u53,
    unpricedUsageLineCount: u53, hasAssumedPricing: opt(literal(true)), omittedSubAgentCount: opt(u53),
    ownerInstanceId: opt(id), instanceLabel: opt(label), unavailable: opt(literal(true)) }), 2048),
  referrals: opt(array(row({ ...thread, ownerInstanceId: id, title: opt(label), instanceLabel: opt(label) }), 2048)),
});

// Limit observations retain fractional units. Use canonical decimal strings
// for values that cannot be represented by the integer-only CBOR profile.
export const quantity: Schema<number> = {
  describe: () => ({ kind: "refine", name: "finite decimal quantity", type: text(32).describe() }),
  parse(input, mode, path) {
    const value = mode === "encode" ? input : typeof input === "string" ? Number(input) : undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || (mode === "decode" && String(value) !== input)) {
      throw new SchemaError("range", path, "finite decimal quantity");
    }
    return { value, wire: String(value) };
  },
};
const modelBackend = one("codex", "acp:grok");
const limitFields = {
  name: label, limitId: opt(id), windowKey: opt(one("primary", "secondary", "individual", "credits")),
  usedPercent: opt(quantity), used: opt(quantity), limit: opt(quantity), resetAt: opt(u53), windowMinutes: opt(quantity),
  hasCredits: opt(bool), unlimited: opt(bool), expires: opt(bool),
};
const observation = row({
  observedAt: u53, provider: opt(id), accountKey: opt(label), planType: opt(label), limits: array(row(limitFields), 512),
});
export const activityWindow = row({ from: u53, to: u53, includeAccountTokenUsage: opt(bool), includeTimeline: opt(literal(true)) });
const activityRow = { line, title: label, updatedAt: u53, accountKey: opt(label),
  rollup: opt(row({ kind: id, count: u53, groupKey: opt(label) })) };
const checkpoint = row({
  previousAt: u53, at: u53, uncachedInputTokens: u53, cachedInputTokens: u53, cacheWriteInputTokens: u53,
  outputTokens: u53, totalCostMicros: u53,
});
const report = (item: Schema<UsageActivityRow>): Schema<ReadUsageActivityResponse> => row({
  rows: array(item, 16384),
  truncated: bool, readAt: u53,
  rateLimits: array(row({ ...limitFields, limitName: opt(label), remaining: opt(quantity), windowSeconds: opt(quantity) }), 512),
  limitObservation: opt(observation), limitHistory: opt(array(observation, 8192)),
  limitObservations: opt(array(observation, 512)), providerLimitHistory: opt(array(observation, 8192)),
  analysisModelBackends: opt(array(modelBackend, 2)),
  accountTokenUsage: opt(array(row({
    provider: id, accountKey: opt(label), planType: opt(label), observedAt: u53,
    status: one("available", "unsupported", "auth_required", "unavailable"),
    dailyUsageBuckets: opt(array(row({ startDate: text(10, 10), tokens: u53 }), 4000)),
    summary: opt(row({ lifetimeTokens: opt(u53), peakDailyTokens: opt(u53), longestRunningTurnSec: opt(quantity),
      currentStreakDays: opt(u53), longestStreakDays: opt(u53) })),
  }), 512)),
});
export const activityReport = report(row(activityRow));
/** THREADS_CORE v23. Only a viewer that asks can read when a turn's usage was reported. */
export const activityTimelineReport = report(row({
  ...activityRow, running: opt(literal(true)), checkpoints: opt(array(checkpoint, 8928)),
}));
export const analysisOptions = row({
  turnId: opt(id), model: id, modelBackend: opt(modelBackend), entryLimit: u53, characterLimit: u53,
});
export const analysisReport: Schema<AnalyzeUsageActivityResponse> = row({
  analysis: text(262144), model: id, entries: u53, characters: u53, hasEarlierHistory: bool, truncated: bool,
  scope: opt(one("turn", "recent")), pagesRead: opt(u53), modelBackend: opt(modelBackend),
});
