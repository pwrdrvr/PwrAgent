import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildPricingSpendByModel } from "../pricing-spend-by-model";
import {
  estimateOpenAiTokenUsageCost,
  estimateTokenUsageCost,
  listOpenAiTokenUsagePricingRates,
  listTokenUsagePricingRates,
  type ThreadUsageLineRecord,
} from "../token-usage-pricing";

describe("codex-auto-review pricing catalog invariants", () => {
  it("exposes codex-auto-review in OpenAI and combined pricing catalogs", () => {
    const openAiRates = listOpenAiTokenUsagePricingRates().filter(
      (rate) => rate.model === "codex-auto-review",
    );
    const allRates = listTokenUsagePricingRates().filter(
      (rate) => rate.model === "codex-auto-review",
    );

    expect(openAiRates.map((rate) => rate.serviceTier).sort()).toEqual([
      "priority",
      "standard",
    ]);
    expect(allRates).toHaveLength(openAiRates.length);
    for (const rate of openAiRates) {
      expect(rate.provider).toBe("openai");
      expect(rate.inputUsdPerMillion).toBe(0);
      expect(rate.cachedInputUsdPerMillion).toBe(0);
      expect(rate.outputUsdPerMillion).toBe(0);
    }
  });

  it("prices M4 Mini guardian_review counterexample (1.10M input, 69% cached) as priced at $0", () => {
    const cachedInputTokens = 759_000;
    const uncachedInputTokens = 341_000;
    const outputTokens = 18_500;

    const estimate = estimateOpenAiTokenUsageCost({
      model: "codex-auto-review",
      cachedInputTokens,
      uncachedInputTokens,
      outputTokens,
    });

    expect(estimate).toBeDefined();
    expect(estimate?.model).toBe("codex-auto-review");
    expect(estimate?.totalCostMicros).toBe(0);
    expect(estimate?.cachedInputCostMicros).toBe(0);
    expect(estimate?.uncachedInputCostMicros).toBe(0);
    expect(estimate?.outputCostMicros).toBe(0);
  });

  it("property: any non-negative token breakdown for codex-auto-review is priced at $0 across standard and priority tiers", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5_000_000 }),
        fc.integer({ min: 0, max: 5_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.constantFrom("standard", "priority", undefined),
        fc.boolean(),
        (cachedInputTokens, uncachedInputTokens, outputTokens, serviceTier, fastMode) => {
          const estimate = estimateTokenUsageCost({
            model: "codex-auto-review",
            cachedInputTokens,
            uncachedInputTokens,
            outputTokens,
            serviceTier,
            fastMode,
          });
          expect(estimate).toBeDefined();
          expect(estimate?.provider).toBe("openai");
          expect(estimate?.model).toBe("codex-auto-review");
          expect(estimate?.totalCostMicros).toBe(0);
          expect(estimate?.cachedInputCostMicros).toBe(0);
          expect(estimate?.uncachedInputCostMicros).toBe(0);
          expect(estimate?.outputCostMicros).toBe(0);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("attributes system:codex-guardian usage lines to system helpers rather than operator sub-agents", () => {
    const now = 1_760_000_000_000;
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      cachedInputCostMicros: 0,
      cachedInputTokens: 759_000,
      cacheWriteInputCostMicros: 0,
      cacheWriteInputTokens: 0,
      currency: "USD",
      inputTokens: 1_100_000,
      createdAt: now,
      model: "codex-auto-review",
      outputCostMicros: 0,
      outputTokens: 18_500,
      priceStatus: "priced",
      provider: "openai",
      reasoningEffort: "low",
      reasoningOutputTokens: 4_000,
      scope: "monitor",
      source: "monitor",
      sourceItemId: "system:codex-guardian:guardian-thread-1",
      status: "finalized",
      threadId: "parent-thread-1",
      totalCostMicros: 0,
      totalTokens: 1_118_500,
      uncachedInputCostMicros: 0,
      uncachedInputTokens: 341_000,
      usageLineId: "codex:parent-thread-1:monitor:system:codex-guardian:guardian-thread-1",
    };

    const groups = buildPricingSpendByModel({ lines: [line] });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.models).toHaveLength(1);
    const bucket = groups[0]!.models[0]!;
    expect(bucket.model).toBe("codex-auto-review");
    expect(bucket.systemHelperCount).toBe(1);
    expect(bucket.subAgentCount).toBe(0);
    expect(bucket.summary.totalTokens).toBe(1_118_500);
    expect(bucket.summary.cachedInputTokens).toBe(759_000);
    expect(bucket.summary.pricedUsageLineCount).toBe(1);
    expect(bucket.summary.unpricedUsageLineCount).toBe(0);
    expect(bucket.summary.totalCostMicros).toBe(0);
  });
});
