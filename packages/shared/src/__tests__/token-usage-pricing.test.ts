import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  estimateOpenAiCodexCreditUsage,
  estimateOpenAiTokenUsageCost,
  estimateTokenUsageCost,
  listOpenAiTokenUsagePricingRates,
  listTokenUsagePricingRates,
  resolveOpenAiPricingServiceTier,
  resolveTokenUsagePriceUnavailableReason,
} from "../token-usage-pricing";

describe("token usage pricing", () => {
  it.each([
    { inputTokens: 100_000, inputRate: 0.1, cachedRate: 0.01, writeRate: 0.125, outputRate: 0.5, band: "input-lte-100k" },
    { inputTokens: 100_001, inputRate: 0.5, cachedRate: 0.05, writeRate: 0.625, outputRate: 2.5, band: "input-gt-100k" },
  ])("prices Haiku 5.5 at the $inputTokens-token request boundary", ({ inputTokens, inputRate, cachedRate, writeRate, outputRate, band }) => {
    const cost = estimateTokenUsageCost({
      cacheWriteInputTokens: 1_000,
      cachedInputTokens: inputTokens - 2_000,
      inputTokenScope: "request",
      model: "claude-haiku-5-5",
      outputTokens: 1_000,
      reasoningOutputTokens: 500,
      uncachedInputTokens: 2_000,
    });
    expect(cost).toMatchObject({
      provider: "anthropic",
      rateId: `anthropic:2026-10-07:claude-haiku-5-5:standard:${band}`,
      uncachedInputCostMicros: 1_000 * inputRate,
      cacheWriteInputCostMicros: 1_000 * writeRate,
      cachedInputCostMicros: Math.round((inputTokens - 2_000) * cachedRate),
      // Claude's output count already includes thinking tokens.
      outputCostMicros: 1_000 * outputRate,
    });
    expect(cost?.totalCostMicros).toBe(
      1_000 * (inputRate + writeRate + outputRate) + Math.round((inputTokens - 2_000) * cachedRate),
    );
  });

  it("does not infer a Haiku long-context band from a multi-request aggregate", () => {
    const params = {
      cachedInputTokens: 120_220,
      model: "claude-haiku-5-5",
      outputTokens: 238,
      uncachedInputTokens: 834,
    };
    expect(estimateTokenUsageCost(params)).toBeUndefined();
    expect(resolveTokenUsagePriceUnavailableReason(params)).toBe("insufficient-token-breakdown");
    expect(estimateTokenUsageCost({ ...params, inputTokenScope: "request" })?.totalCostMicros).toBe(7_023);
    expect(estimateTokenUsageCost({ ...params, requestInputTokenCeiling: 100_000 })?.inputUsdPerMillion).toBe(0.1);
    expect(estimateTokenUsageCost({ ...params, cachedInputTokens: 90_000 })?.inputUsdPerMillion).toBe(0.1);
  });

  it("keeps Haiku rates separate from unknown models, dates, tiers, and OpenAI pricing", () => {
    const params = { cachedInputTokens: 0, model: "claude-haiku-5-5", outputTokens: 1_000, uncachedInputTokens: 1_000 };
    expect(estimateTokenUsageCost({ ...params, at: Date.UTC(2026, 9, 6) })).toBeUndefined();
    expect(estimateTokenUsageCost({ ...params, at: Date.UTC(2026, 9, 7) })?.totalCostMicros).toBe(600);
    expect(estimateTokenUsageCost({ ...params, model: "claude-haiku-5-6" })).toBeUndefined();
    expect(estimateTokenUsageCost({ ...params, serviceTier: "priority" })).toBeUndefined();
    expect(resolveTokenUsagePriceUnavailableReason({ ...params, serviceTier: "priority" })).toBe("unsupported-service-tier");
    expect(estimateOpenAiTokenUsageCost(params)).toBeUndefined();
    expect(listTokenUsagePricingRates().filter((rate) => rate.model === "claude-haiku-5-5")).toHaveLength(2);
    expect(listTokenUsagePricingRates().filter((rate) => rate.provider === "anthropic")).toHaveLength(6);
  });

  // Anthropic lists Opus 5.6 and Sonnet 5.6 at the 5.5 rates.
  it.each([
    ["claude-opus-5-6", "claude-opus-5-5"],
    ["claude-sonnet-5-6", "claude-sonnet-5-5"],
  ])("prices %s at the %s rates from its release", (model, previous) => {
    const at = Date.UTC(2026, 11, 21);
    fc.assert(fc.property(
      // Cache writes are part of the uncached input.
      fc.nat({ max: 2_000_000 }).chain((uncached) => fc.tuple(fc.constant(uncached), fc.nat({ max: uncached }))),
      fc.nat({ max: 2_000_000 }), fc.nat({ max: 200_000 }), fc.constantFrom("", "-low", "-medium", "-high"),
      ([uncachedInputTokens, cacheWriteInputTokens], cachedInputTokens, outputTokens, effort) => {
        const params = { at, cacheWriteInputTokens, cachedInputTokens, outputTokens, uncachedInputTokens };
        const cost = estimateTokenUsageCost({ ...params, model: `${model}${effort}` });
        const reference = estimateTokenUsageCost({ ...params, model: previous });
        expect(cost).toMatchObject({ provider: "anthropic", rateId: `anthropic:2026-12-21:${model}:standard` });
        expect(cost?.totalCostMicros).toBe(reference?.totalCostMicros);
      },
    ), { numRuns: 50 });
    const params = { model, cachedInputTokens: 0, outputTokens: 1_000, uncachedInputTokens: 1_000 };
    expect(estimateTokenUsageCost({ ...params, at: at - 1 })).toBeUndefined();
  });

  it("prices standard usage with persisted micro-unit cost components", () => {
    const cost = estimateOpenAiTokenUsageCost({
      cachedInputTokens: 1_000,
      model: "gpt-5.5",
      outputTokens: 2_000,
      uncachedInputTokens: 3_000,
    });

    expect(cost).toMatchObject({
      catalogId: "openai-api",
      catalogVersion: "2026-06-16",
      currency: "USD",
      provider: "openai",
      rateId: "openai:2026-06-16:gpt-5.5:standard",
      serviceTier: "standard",
      uncachedInputCostMicros: 15_000,
      cachedInputCostMicros: 500,
      outputCostMicros: 60_000,
      totalCostMicros: 75_500,
      totalUsd: 0.0755,
    });
  });

  it("prices fast mode as priority processing", () => {
    const cost = estimateOpenAiTokenUsageCost({
      cachedInputTokens: 1_000,
      fastMode: true,
      model: "gpt-5.4",
      outputTokens: 2_000,
      uncachedInputTokens: 3_000,
    });

    expect(cost).toMatchObject({
      rateId: "openai:2026-06-16:gpt-5.4:priority",
      serviceTier: "priority",
      standardInputRateMultiplier: 2,
      totalCostMicros: 75_500,
    });
  });

  it("uses the observed service tier ahead of configured fast-mode intent", () => {
    expect(
      resolveOpenAiPricingServiceTier({
        fastMode: true,
        serviceTier: "default",
      }),
    ).toBe("standard");
    expect(
      resolveOpenAiPricingServiceTier({
        fastMode: false,
        serviceTier: "priority",
      }),
    ).toBe("priority");
  });

  it("bills separately reported reasoning tokens at the output rate", () => {
    const cost = estimateOpenAiTokenUsageCost({
      cachedInputTokens: 0,
      model: "gpt-5.5",
      outputTokens: 2_000,
      reasoningOutputTokens: 500,
      uncachedInputTokens: 0,
    });

    expect(cost).toMatchObject({
      outputCostMicros: 75_000,
      totalCostMicros: 75_000,
      totalUsd: 0.075,
    });
  });

  it("does not double count reasoning tokens when output already includes them", () => {
    const cost = estimateOpenAiTokenUsageCost({
      cachedInputTokens: 0,
      model: "gpt-5.5",
      outputTokens: 2_500,
      outputTokensIncludeReasoning: true,
      reasoningOutputTokens: 500,
      uncachedInputTokens: 0,
    });

    expect(cost).toMatchObject({
      outputCostMicros: 75_000,
      totalCostMicros: 75_000,
      totalUsd: 0.075,
    });
  });

  it("returns undefined when the effective date does not match a local catalog row", () => {
    expect(
      estimateOpenAiTokenUsageCost({
        at: Date.UTC(2026, 0, 1),
        cachedInputTokens: 0,
        model: "gpt-5.5",
        outputTokens: 100,
        uncachedInputTokens: 100,
      }),
    ).toBeUndefined();
  });

  it("prices GPT-5.5 usage from its April 23 release date", () => {
    const cost = estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 3, 23, 18, 0, 0),
      cachedInputTokens: 1_000,
      model: "gpt-5.5",
      outputTokens: 2_000,
      uncachedInputTokens: 3_000,
    });

    expect(cost).toMatchObject({
      catalogVersion: "2026-06-16",
      rateId: "openai:2026-06-16:gpt-5.5:standard",
      serviceTier: "standard",
      totalCostMicros: 75_500,
    });
  });

  it("prices GPT-5.5 usage from June 15 even though the local catalog was captured June 16", () => {
    const cost = estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 5, 15, 18, 40, 23),
      cachedInputTokens: 38_272,
      model: "gpt-5.5",
      outputTokens: 58,
      uncachedInputTokens: 42_079,
    });

    expect(cost).toMatchObject({
      catalogVersion: "2026-06-16",
      rateId: "openai:2026-06-16:gpt-5.5:standard",
      serviceTier: "standard",
      totalCostMicros: 231_271,
    });
  });

  it("prices GPT-5.6 Terra usage from the July 9 catalog", () => {
    const cost = estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 6, 12, 22, 50, 30),
      cachedInputTokens: 0,
      model: "gpt-5.6-terra",
      outputTokens: 15,
      uncachedInputTokens: 26_291,
    });

    expect(cost).toMatchObject({
      catalogVersion: "2026-07-09",
      displayName: "GPT-5.6 Terra Standard",
      inputUsdPerMillion: 2.5,
      cachedInputUsdPerMillion: 0.25,
      outputUsdPerMillion: 15,
      rateId: "openai:2026-07-09:gpt-5.6-terra:standard",
      serviceTier: "standard",
      uncachedInputCostMicros: 65_728,
      cachedInputCostMicros: 0,
      outputCostMicros: 225,
      totalCostMicros: 65_953,
      totalUsd: 0.065953,
    });
  });

  it("prices GPT-5.6 Sol, Terra, and Luna standard and priority usage", () => {
    const cases = [
      ["gpt-5.6-sol", false, 35_500_000, 5, 0.5, 30],
      ["gpt-5.6-sol", true, 71_000_000, 10, 1, 60],
      ["gpt-5.6-terra", false, 17_750_000, 2.5, 0.25, 15],
      ["gpt-5.6-terra", true, 35_500_000, 5, 0.5, 30],
      ["gpt-5.6-luna", false, 7_100_000, 1, 0.1, 6],
      ["gpt-5.6-luna", true, 14_200_000, 2, 0.2, 12],
    ] as const;

    for (const [
      model,
      fastMode,
      totalCostMicros,
      inputUsdPerMillion,
      cachedInputUsdPerMillion,
      outputUsdPerMillion,
    ] of cases) {
      const cost = estimateOpenAiTokenUsageCost({
        at: Date.UTC(2026, 6, 12),
        cachedInputTokens: 1_000_000,
        fastMode,
        model,
        outputTokens: 1_000_000,
        uncachedInputTokens: 1_000_000,
      });

      expect(cost).toMatchObject({
        catalogVersion: "2026-07-09",
        cachedInputUsdPerMillion,
        inputUsdPerMillion,
        outputUsdPerMillion,
        rateId: `openai:2026-07-09:${model}:${fastMode ? "priority" : "standard"}`,
        serviceTier: fastMode ? "priority" : "standard",
        totalCostMicros,
      });
    }
  });

  it("prices GPT-5.6 Terra and Luna at the reduced July 30 rates", () => {
    const cases = [
      ["gpt-5.6-terra", false, 14_200_000, 2, 0.2, 12],
      ["gpt-5.6-terra", true, 28_400_000, 4, 0.4, 24],
      ["gpt-5.6-luna", false, 1_420_000, 0.2, 0.02, 1.2],
      ["gpt-5.6-luna", true, 2_840_000, 0.4, 0.04, 2.4],
    ] as const;

    for (const [
      model,
      fastMode,
      totalCostMicros,
      inputUsdPerMillion,
      cachedInputUsdPerMillion,
      outputUsdPerMillion,
    ] of cases) {
      const cost = estimateOpenAiTokenUsageCost({
        at: Date.UTC(2026, 6, 30),
        cachedInputTokens: 1_000_000,
        fastMode,
        model,
        outputTokens: 1_000_000,
        uncachedInputTokens: 1_000_000,
      });

      expect(cost).toMatchObject({
        catalogVersion: "2026-07-30",
        cachedInputUsdPerMillion,
        inputUsdPerMillion,
        outputUsdPerMillion,
        rateId: `openai:2026-07-30:${model}:${fastMode ? "priority" : "standard"}`,
        serviceTier: fastMode ? "priority" : "standard",
        totalCostMicros,
      });
    }
  });

  it("prices GPT-5.6 Sol at the reduced August 21 rates", () => {
    const cases = [
      ["gpt-5.6-sol", false, 24_400_000, 4, 0.4, 20],
      ["gpt-5.6-sol", true, 48_800_000, 8, 0.8, 40],
    ] as const;

    for (const [
      model,
      fastMode,
      totalCostMicros,
      inputUsdPerMillion,
      cachedInputUsdPerMillion,
      outputUsdPerMillion,
    ] of cases) {
      const cost = estimateOpenAiTokenUsageCost({
        at: Date.UTC(2026, 7, 21),
        cachedInputTokens: 1_000_000,
        fastMode,
        model,
        outputTokens: 1_000_000,
        uncachedInputTokens: 1_000_000,
      });

      expect(cost).toMatchObject({
        catalogVersion: "2026-08-21",
        cachedInputUsdPerMillion,
        inputUsdPerMillion,
        outputUsdPerMillion,
        rateId: `openai:2026-08-21:${model}:${fastMode ? "priority" : "standard"}`,
        serviceTier: fastMode ? "priority" : "standard",
        totalCostMicros,
      });
    }
  });

  it("keeps GPT-5.6 Sol on the July 9 rates until August 21", () => {
    const cost = estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 7, 20, 23, 59, 59),
      cachedInputTokens: 1_000_000,
      model: "gpt-5.6-sol",
      outputTokens: 1_000_000,
      uncachedInputTokens: 1_000_000,
    });

    expect(cost).toMatchObject({
      catalogVersion: "2026-07-09",
      inputUsdPerMillion: 5,
      cachedInputUsdPerMillion: 0.5,
      outputUsdPerMillion: 30,
      rateId: "openai:2026-07-09:gpt-5.6-sol:standard",
      totalCostMicros: 35_500_000,
    });
  });

  it("prices current GPT-5.6 Sol, Terra, and Luna at the published list rates", () => {
    const cases = [
      ["gpt-5.6-sol", false, "2026-08-21", 24_400_000, 4, 0.4, 20],
      ["gpt-5.6-sol", true, "2026-08-21", 48_800_000, 8, 0.8, 40],
      ["gpt-5.6-terra", false, "2026-07-30", 14_200_000, 2, 0.2, 12],
      ["gpt-5.6-terra", true, "2026-07-30", 28_400_000, 4, 0.4, 24],
      ["gpt-5.6-luna", false, "2026-07-30", 1_420_000, 0.2, 0.02, 1.2],
      ["gpt-5.6-luna", true, "2026-07-30", 2_840_000, 0.4, 0.04, 2.4],
    ] as const;

    for (const [
      model,
      fastMode,
      catalogVersion,
      totalCostMicros,
      inputUsdPerMillion,
      cachedInputUsdPerMillion,
      outputUsdPerMillion,
    ] of cases) {
      const cost = estimateOpenAiTokenUsageCost({
        cachedInputTokens: 1_000_000,
        fastMode,
        model,
        outputTokens: 1_000_000,
        uncachedInputTokens: 1_000_000,
      });

      expect(cost).toMatchObject({
        catalogVersion,
        cachedInputUsdPerMillion,
        inputUsdPerMillion,
        outputUsdPerMillion,
        rateId: `openai:${catalogVersion}:${model}:${fastMode ? "priority" : "standard"}`,
        serviceTier: fastMode ? "priority" : "standard",
        totalCostMicros,
      });
    }
  });

  it.each([
    ["gpt-6.1-sol", false, 272_000, 2, 0.1, 2.5, 10],
    ["gpt-6.1-sol", false, 272_001, 4, 0.2, 5, 15],
    ["gpt-6.1-sol", true, 272_000, 4, 0.2, 5, 20],
    ["gpt-6.1-sol", true, 272_001, 8, 0.4, 10, 30],
    ["gpt-6-sol", false, 272_000, 2, 0.2, 2.5, 10],
    ["gpt-6-sol", false, 272_001, 4, 0.4, 5, 15],
    ["gpt-6-sol", true, 272_000, 4, 0.4, 5, 20],
    ["gpt-6-sol", true, 272_001, 8, 0.8, 10, 30],
    ["gpt-6-luna", false, 272_000, 0.1, 0.01, 0.125, 0.5],
    ["gpt-6-luna", false, 272_001, 0.2, 0.02, 0.25, 0.75],
    ["gpt-6-luna", true, 272_000, 0.2, 0.02, 0.25, 1],
    ["gpt-6-luna", true, 272_001, 0.4, 0.04, 0.5, 1.5],
  ] as const)("prices %s fast=%s with %s input tokens", (
    model, fastMode, inputTokens, inputRate, cachedRate, writeRate, outputRate,
  ) => {
    const isGpt61Sol = model === "gpt-6.1-sol";
    const effectiveFrom = Date.UTC(2026, 8, isGpt61Sol ? 29 : 22);
    const params = {
      at: effectiveFrom,
      model,
      fastMode,
      inputTokenScope: "request" as const,
      uncachedInputTokens: 200_000,
      cacheWriteInputTokens: 20_000,
      cachedInputTokens: inputTokens - 200_000,
      outputTokens: 10_000,
    };
    const cost = estimateOpenAiTokenUsageCost(params);
    expect(cost).toMatchObject({
      catalogVersion: isGpt61Sol ? "2026-09-29" : "2026-09-22",
      inputUsdPerMillion: inputRate,
      cachedInputUsdPerMillion: cachedRate,
      cacheWriteInputUsdPerMillion: writeRate,
      outputUsdPerMillion: outputRate,
      uncachedInputCostMicros: 180_000 * inputRate,
      cacheWriteInputCostMicros: 20_000 * writeRate,
      outputCostMicros: 10_000 * outputRate,
    });
    expect(listOpenAiTokenUsagePricingRates().find((rate) => rate.rateId === cost?.rateId))
      .toMatchObject({ model, cacheWriteInputUsdPerMillion: writeRate });
    expect(estimateOpenAiTokenUsageCost({ ...params, at: effectiveFrom - 1 }))
      .toBeUndefined();
    if (inputTokens > 272_000) {
      expect(estimateOpenAiTokenUsageCost({ ...params, inputTokenScope: "aggregate" }))
        .toMatchObject({
          inputUsdPerMillion: inputRate / 2,
          cachedInputUsdPerMillion: cachedRate / 2,
          cacheWriteInputUsdPerMillion: writeRate / 2,
          outputUsdPerMillion: outputRate / 1.5,
        });
    }
  });

  it("prices GPT-6 Astra at the short-context boundary", () => {
    const cost = estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 8, 4),
      cachedInputTokens: 72_000,
      model: "gpt-6-astra",
      outputTokens: 100_000,
      uncachedInputTokens: 200_000,
    });

    expect(cost).toMatchObject({
      catalogVersion: "2026-09-04",
      displayName: "GPT-6 Astra Standard (<=272K input)",
      inputUsdPerMillion: 10,
      cachedInputUsdPerMillion: 1,
      outputUsdPerMillion: 50,
      rateId: "openai:2026-09-04:gpt-6-astra:standard:input-lte-272k",
      serviceTier: "standard",
      uncachedInputCostMicros: 2_000_000,
      cachedInputCostMicros: 72_000,
      outputCostMicros: 5_000_000,
      totalCostMicros: 7_072_000,
    });
  });

  it("prices GPT-6 Astra above 272K input at the long-context rates", () => {
    const cost = estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 8, 4),
      cachedInputTokens: 72_001,
      inputTokenScope: "request",
      model: "gpt-6-astra",
      outputTokens: 100_000,
      uncachedInputTokens: 200_000,
    });

    expect(cost).toMatchObject({
      catalogVersion: "2026-09-04",
      displayName: "GPT-6 Astra Standard (>272K input)",
      inputUsdPerMillion: 20,
      cachedInputUsdPerMillion: 2,
      outputUsdPerMillion: 75,
      rateId: "openai:2026-09-04:gpt-6-astra:standard:input-gt-272k",
      serviceTier: "standard",
      uncachedInputCostMicros: 4_000_000,
      cachedInputCostMicros: 144_002,
      outputCostMicros: 7_500_000,
      totalCostMicros: 11_644_002,
    });
  });

  it("prices and lists GPT-6 Astra cache writes", () => {
    const cost = estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 8, 4),
      cacheWriteInputTokens: 20_000,
      cachedInputTokens: 72_001,
      inputTokenScope: "request",
      model: "gpt-6-astra",
      outputTokens: 100_000,
      uncachedInputTokens: 200_000,
    });
    const cacheWriteRates = listOpenAiTokenUsagePricingRates()
      .filter((rate) => rate.model === "gpt-6-astra")
      .map((rate) => [rate.serviceTier, rate.cacheWriteInputUsdPerMillion]);

    expect(cost).toMatchObject({
      cacheWriteInputCostMicros: 500_000,
      cacheWriteInputUsd: 0.5,
      cacheWriteInputUsdPerMillion: 25,
      totalCostMicros: 11_744_002,
      uncachedInputCostMicros: 3_600_000,
    });
    expect(cacheWriteRates).toEqual([
      ["standard", 12.5],
      ["standard", 25],
      ["priority", 25],
      ["priority", 50],
      ["ultrafast", 75],
      ["ultrafast", 150],
    ]);
    expect(
      listOpenAiTokenUsagePricingRates().find(
        (rate) => rate.model === "gpt-6-astra"
          && rate.rateId.endsWith(":standard:input-gt-272k"),
      )?.cacheWriteInputMicrosPerMillion,
    ).toBe(25_000_000);
  });

  it("prices GPT-6 Astra Fast usage in both context bands", () => {
    const shortContext = estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 8, 4),
      cachedInputTokens: 72_000,
      fastMode: true,
      model: "gpt-6-astra",
      outputTokens: 100_000,
      uncachedInputTokens: 200_000,
    });
    const longContext = estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 8, 4),
      cachedInputTokens: 72_001,
      inputTokenScope: "request",
      model: "gpt-6-astra",
      outputTokens: 100_000,
      serviceTier: "priority",
      uncachedInputTokens: 200_000,
    });

    expect(shortContext).toMatchObject({
      displayName: "GPT-6 Astra Fast (<=272K input)",
      inputUsdPerMillion: 20,
      cachedInputUsdPerMillion: 2,
      outputUsdPerMillion: 100,
      rateId: "openai:2026-09-04:gpt-6-astra:priority:input-lte-272k",
      serviceTier: "priority",
      totalCostMicros: 14_144_000,
    });
    expect(longContext).toMatchObject({
      displayName: "GPT-6 Astra Fast (>272K input)",
      inputUsdPerMillion: 40,
      cachedInputUsdPerMillion: 4,
      outputUsdPerMillion: 150,
      rateId: "openai:2026-09-04:gpt-6-astra:priority:input-gt-272k",
      serviceTier: "priority",
      totalCostMicros: 23_288_004,
    });
  });

  it("estimates ambiguous multi-request Astra aggregates at the cheaper rate", () => {
    expect(estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 8, 4),
      cachedInputTokens: 72_001,
      model: "gpt-6-astra",
      outputTokens: 100_000,
      uncachedInputTokens: 200_000,
    })).toMatchObject({
      inputUsdPerMillion: 10,
      cachedInputUsdPerMillion: 1,
      outputUsdPerMillion: 50,
      totalCostMicros: 7_072_001,
    });
  });

  it("prices the reported cumulative Luna monitor usage at the cheaper rate", () => {
    expect(estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 8, 23),
      model: "gpt-6-luna",
      cachedInputTokens: 2_348_800,
      uncachedInputTokens: 90_296,
      outputTokens: 11_003,
      reasoningOutputTokens: 1_317,
    })).toMatchObject({
      inputUsdPerMillion: 0.1,
      cachedInputUsdPerMillion: 0.01,
      outputUsdPerMillion: 0.5,
      totalCostMicros: 38_678,
    });
  });

  it("prices a multi-request Astra aggregate when the context window caps every request under 272K", () => {
    // Codex reports a 258,400-token window for GPT-6 Astra (272K at its 95%
    // effective width). No single request can enter the >272K band, so the
    // turn-wide sum is priceable at the short-context rate even without the
    // per-request breakdown.
    const cost = estimateOpenAiTokenUsageCost({
      at: Date.UTC(2026, 8, 5),
      cachedInputTokens: 1_527_808,
      inputTokenScope: "aggregate",
      model: "gpt-6-astra",
      outputTokens: 9_663,
      reasoningOutputTokens: 1_131,
      requestInputTokenCeiling: 258_400,
      serviceTier: "standard",
      uncachedInputTokens: 120_203,
    });

    expect(cost).toMatchObject({
      displayName: "GPT-6 Astra Standard (<=272K input)",
      rateId: "openai:2026-09-04:gpt-6-astra:standard:input-lte-272k",
      uncachedInputCostMicros: 1_202_030,
      cachedInputCostMicros: 1_527_808,
      outputCostMicros: 539_700,
      totalCostMicros: 3_269_538,
    });
  });

  it("uses the cheaper aggregate rate even when the context window admits larger requests", () => {
    const usage = {
      at: Date.UTC(2026, 8, 5),
      cachedInputTokens: 72_001,
      inputTokenScope: "aggregate" as const,
      model: "gpt-6-astra",
      outputTokens: 100_000,
      requestInputTokenCeiling: 400_000,
      uncachedInputTokens: 200_000,
    };

    expect(estimateOpenAiTokenUsageCost(usage)).toMatchObject({
      inputUsdPerMillion: 10,
      outputUsdPerMillion: 50,
      totalCostMicros: 7_072_001,
    });
  });

  it("keeps unsupported GPT-6 Astra billing modes unpriced", () => {
    const usage = {
      cachedInputTokens: 1_000,
      model: "gpt-6-astra",
      outputTokens: 1_000,
      uncachedInputTokens: 1_000,
    };

    expect(
      estimateOpenAiTokenUsageCost({ ...usage, serviceTier: "flex" }),
    ).toBeUndefined();
    expect(estimateOpenAiCodexCreditUsage({ ...usage, serviceTier: "flex" })).toBeUndefined();
  });

  it("does not price GPT-5.6 usage before its catalog effective date", () => {
    expect(
      estimateOpenAiTokenUsageCost({
        at: Date.UTC(2026, 6, 8, 23, 59, 59),
        cachedInputTokens: 0,
        model: "gpt-5.6-terra",
        outputTokens: 100,
        uncachedInputTokens: 100,
      }),
    ).toBeUndefined();
  });

  it("prices the Grok ACP build model alias with the Grok 4.5 rate", () => {
    const cost = estimateTokenUsageCost({
      at: Date.UTC(2026, 6, 26),
      cachedInputTokens: 11_136,
      model: "grok-4.5-build",
      outputTokens: 45,
      reasoningOutputTokens: 28,
      uncachedInputTokens: 10_072,
    });

    expect(cost).toMatchObject({
      cachedInputCostMicros: 3_341,
      catalogId: "xai-api",
      catalogVersion: "2026-07-17",
      displayName: "Grok 4.5 Standard",
      inputUsdPerMillion: 2,
      cachedInputUsdPerMillion: 0.3,
      model: "grok-4.5-build",
      outputCostMicros: 270,
      outputTokensIncludeReasoning: true,
      outputUsdPerMillion: 6,
      provider: "xai",
      rateId: "xai:2026-07-17:grok-4.5:standard",
      serviceTier: "standard",
      totalCostMicros: 23_755,
      totalUsd: 0.023755,
      uncachedInputCostMicros: 20_144,
    });
  });

  it("prices Grok 4.6 usage with the xAI list rate", () => {
    const cost = estimateTokenUsageCost({
      at: Date.UTC(2026, 7, 15),
      cachedInputTokens: 128,
      model: "grok-4.6",
      outputTokens: 266,
      reasoningOutputTokens: 130,
      uncachedInputTokens: 255_331,
    });

    expect(cost).toMatchObject({
      cachedInputCostMicros: 64,
      cachedInputUsdPerMillion: 0.5,
      catalogId: "xai-api",
      catalogVersion: "2026-08-12",
      displayName: "Grok 4.6 Standard",
      inputUsdPerMillion: 2,
      model: "grok-4.6",
      outputCostMicros: 1_596,
      outputTokensIncludeReasoning: true,
      outputUsdPerMillion: 6,
      provider: "xai",
      rateId: "xai:2026-08-12:grok-4.6:standard",
      serviceTier: "standard",
      totalCostMicros: 512_322,
      totalUsd: 0.512322,
      uncachedInputCostMicros: 510_662,
    });
  });

  it("prices the Grok 4.6 latest alias", () => {
    expect(
      estimateTokenUsageCost({
        at: Date.UTC(2026, 7, 15),
        cachedInputTokens: 50_000,
        model: "grok-4.6-latest",
        outputTokens: 100_000,
        uncachedInputTokens: 50_000,
      }),
    ).toMatchObject({
      cachedInputUsdPerMillion: 0.5,
      inputUsdPerMillion: 2,
      outputUsdPerMillion: 6,
      rateId: "xai:2026-08-12:grok-4.6:standard",
      totalCostMicros: 725_000,
    });
  });

  it("prices the Grok 4.6 ACP build alias above 200K at the account usage rate", () => {
    expect(
      estimateTokenUsageCost({
        at: Date.UTC(2026, 7, 15),
        cachedInputTokens: 315_776,
        model: "grok-4.6-build",
        outputTokens: 121,
        reasoningOutputTokens: 50,
        uncachedInputTokens: 446,
      }),
    ).toMatchObject({
      cachedInputCostMicros: 157_888,
      cachedInputUsdPerMillion: 0.5,
      inputUsdPerMillion: 2,
      model: "grok-4.6-build",
      outputCostMicros: 726,
      outputTokensIncludeReasoning: true,
      outputUsdPerMillion: 6,
      rateId: "xai:2026-08-12:grok-4.6:standard",
      totalCostMicros: 159_506,
      uncachedInputCostMicros: 892,
    });
  });

  it("does not price Grok 4.6 usage before its launch date", () => {
    expect(
      estimateTokenUsageCost({
        at: Date.UTC(2026, 7, 11, 23, 59, 59),
        cachedInputTokens: 0,
        model: "grok-4.6",
        outputTokens: 100,
        uncachedInputTokens: 100,
      }),
    ).toBeUndefined();
  });

  it("prices the Grok 4.7 naming helper build alias at the standard rate", () => {
    const usage = {
      at: Date.UTC(2026, 9, 1),
      cachedInputTokens: 1_200,
      outputTokens: 338,
      reasoningOutputTokens: 327,
      uncachedInputTokens: 1_700,
    };
    const cost = estimateTokenUsageCost({ ...usage, model: "grok-4.7-build" });

    expect(cost).toEqual({
      ...estimateTokenUsageCost({ ...usage, model: "grok-4.7" }),
      model: "grok-4.7-build",
    });
    expect(cost).toMatchObject({
      provider: "xai",
      rateId: "xai:2026-09-21:grok-4.7:standard",
      totalCostMicros: 6_028,
    });
    expect(estimateTokenUsageCost({
      ...usage,
      at: Date.UTC(2026, 8, 20, 23, 59, 59),
      model: "grok-4.7-build",
    })).toBeUndefined();
  });

  it.each([
    { model: "grok-4.7", displayModel: "Grok 4.7", multiplier: 1 },
    { model: "grok-4.7-build-fast", displayModel: "Grok 4.7 Fast", multiplier: 2 },
  ])("prices $model ACP usage at its account rate", ({ model, displayModel, multiplier }) => {
    // The reported stalled research turn: aggregate input exceeds 200K.
    // Reasoning is already included in output and must not be charged twice.
    const cost = estimateTokenUsageCost({
      at: Date.UTC(2026, 8, 22),
      cachedInputTokens: 460_416,
      inputTokenScope: "aggregate",
      model,
      outputTokens: 9_513,
      reasoningOutputTokens: 7_702,
      uncachedInputTokens: 318_097,
    });

    expect(cost).toMatchObject({
      cachedInputCostMicros: 230_208 * multiplier,
      cachedInputUsdPerMillion: 0.5 * multiplier,
      catalogVersion: "2026-09-21",
      displayName: `${displayModel} Standard`,
      inputUsdPerMillion: 2 * multiplier,
      model,
      outputCostMicros: 57_078 * multiplier,
      outputTokensIncludeReasoning: true,
      outputUsdPerMillion: 6 * multiplier,
      rateId: `xai:2026-09-21:${model}:standard`,
      totalCostMicros: 923_480 * multiplier,
      uncachedInputCostMicros: 636_194 * multiplier,
    });
    expect(listTokenUsagePricingRates()).toContainEqual(
      expect.objectContaining({
        model,
        displayName: `${displayModel} Standard`,
        inputUsdPerMillion: 2 * multiplier,
        cachedInputUsdPerMillion: 0.5 * multiplier,
        outputUsdPerMillion: 6 * multiplier,
      }),
    );
    expect(estimateTokenUsageCost({
      at: Date.UTC(2026, 8, 20, 23, 59, 59),
      cachedInputTokens: 0,
      model,
      outputTokens: 100,
      uncachedInputTokens: 100,
    })).toBeUndefined();
  });

  it("prices Qwen ACP ModelStudio usage with the International list rate", () => {
    const cost = estimateTokenUsageCost({
      at: Date.UTC(2026, 6, 28),
      cachedInputTokens: 0,
      model: "qwen3.7-plus(openai)",
      outputTokens: 90,
      reasoningOutputTokens: 49,
      uncachedInputTokens: 39_286,
    });

    expect(cost).toMatchObject({
      cachedInputCostMicros: 0,
      cachedInputUsdPerMillion: 0.08,
      catalogId: "qwen-modelstudio-international",
      catalogVersion: "2026-07-15",
      displayName: "Qwen 3.7 Plus International (<=256K input)",
      inputUsdPerMillion: 0.4,
      model: "qwen3.7-plus(openai)",
      outputCostMicros: 144,
      outputTokensIncludeReasoning: true,
      outputUsdPerMillion: 1.6,
      provider: "qwen",
      rateId:
        "qwen:2026-07-15:qwen3.7-plus:standard:input-lte-256k",
      serviceTier: "standard",
      totalCostMicros: 15_858,
      totalUsd: 0.015858,
      uncachedInputCostMicros: 15_714,
    });
  });

  it("uses Qwen's 20% implicit-cache rate without double billing reasoning", () => {
    const cost = estimateTokenUsageCost({
      at: Date.UTC(2026, 6, 28),
      cachedInputTokens: 20_000,
      model: "qwen3.7-plus-2026-05-26",
      outputTokens: 322,
      reasoningOutputTokens: 49,
      uncachedInputTokens: 28_851,
    });

    expect(cost).toMatchObject({
      cachedInputCostMicros: 1_600,
      outputCostMicros: 515,
      totalCostMicros: 13_655,
      uncachedInputCostMicros: 11_540,
    });
  });

  it("leaves Qwen turns above the safely attributable input tier unpriced", () => {
    expect(
      estimateTokenUsageCost({
        at: Date.UTC(2026, 6, 28),
        cachedInputTokens: 0,
        model: "qwen3.7-plus(openai)",
        outputTokens: 100,
        uncachedInputTokens: 256_001,
      }),
    ).toBeUndefined();
  });

  it("returns undefined for unsupported models or service tiers", () => {
    expect(
      estimateOpenAiTokenUsageCost({
        cachedInputTokens: 0,
        model: "unknown-model",
        outputTokens: 100,
        uncachedInputTokens: 100,
      }),
    ).toBeUndefined();
    expect(resolveOpenAiPricingServiceTier({ serviceTier: "flex" })).toBeUndefined();
    expect(estimateOpenAiTokenUsageCost({
      model: "gpt-6-astra", serviceTier: "flex", fastMode: true,
      cachedInputTokens: 0, uncachedInputTokens: 100, outputTokens: 100,
    })).toBeUndefined();
  });

  it("exposes catalog rates with currency-specific metadata", () => {
    expect(listOpenAiTokenUsagePricingRates()).toContainEqual(
      expect.objectContaining({
        catalogId: "openai-api",
        catalogVersion: "2026-06-16",
        currency: "USD",
        displayName: "GPT-5.5 Standard",
        inputMicrosPerMillion: 5_000_000,
        model: "gpt-5.5",
        provider: "openai",
        rateId: "openai:2026-06-16:gpt-5.5:standard",
        serviceTier: "standard",
      }),
    );
    expect(listOpenAiTokenUsagePricingRates()).toContainEqual(
      expect.objectContaining({
        catalogId: "openai-api",
        catalogVersion: "2026-07-09",
        currency: "USD",
        displayName: "GPT-5.6 Luna Fast (Priority)",
        inputMicrosPerMillion: 2_000_000,
        cachedInputMicrosPerMillion: 200_000,
        outputMicrosPerMillion: 12_000_000,
        model: "gpt-5.6-luna",
        provider: "openai",
        rateId: "openai:2026-07-09:gpt-5.6-luna:priority",
        serviceTier: "priority",
      }),
    );
    expect(listOpenAiTokenUsagePricingRates()).toContainEqual(
      expect.objectContaining({
        catalogId: "openai-api",
        catalogVersion: "2026-07-30",
        currency: "USD",
        displayName: "GPT-5.6 Luna Fast",
        inputMicrosPerMillion: 400_000,
        cachedInputMicrosPerMillion: 40_000,
        outputMicrosPerMillion: 2_400_000,
        model: "gpt-5.6-luna",
        provider: "openai",
        rateId: "openai:2026-07-30:gpt-5.6-luna:priority",
        serviceTier: "priority",
      }),
    );
    expect(listOpenAiTokenUsagePricingRates()).toContainEqual(
      expect.objectContaining({
        catalogId: "openai-api",
        catalogVersion: "2026-07-30",
        currency: "USD",
        displayName: "GPT-5.6 Terra Standard",
        inputMicrosPerMillion: 2_000_000,
        cachedInputMicrosPerMillion: 200_000,
        outputMicrosPerMillion: 12_000_000,
        model: "gpt-5.6-terra",
        provider: "openai",
        rateId: "openai:2026-07-30:gpt-5.6-terra:standard",
        serviceTier: "standard",
      }),
    );
    expect(listOpenAiTokenUsagePricingRates()).toContainEqual(
      expect.objectContaining({
        catalogId: "openai-api",
        catalogVersion: "2026-08-21",
        currency: "USD",
        displayName: "GPT-5.6 Sol Standard",
        inputMicrosPerMillion: 4_000_000,
        cachedInputMicrosPerMillion: 400_000,
        outputMicrosPerMillion: 20_000_000,
        model: "gpt-5.6-sol",
        provider: "openai",
        rateId: "openai:2026-08-21:gpt-5.6-sol:standard",
        serviceTier: "standard",
      }),
    );
    expect(listTokenUsagePricingRates()).toContainEqual(
      expect.objectContaining({
        cachedInputUsdPerMillion: 0.5,
        catalogId: "xai-api",
        catalogVersion: "2026-08-12",
        displayName: "Grok 4.6 Standard",
        inputUsdPerMillion: 2,
        model: "grok-4.6",
        outputUsdPerMillion: 6,
        provider: "xai",
        rateId: "xai:2026-08-12:grok-4.6:standard",
      }),
    );
    expect(
      listTokenUsagePricingRates().filter((rate) => rate.model === "grok-4.6"),
    ).toHaveLength(1);
    expect(listTokenUsagePricingRates()).toContainEqual(
      expect.objectContaining({
        cachedInputUsdPerMillion: 0.3,
        catalogId: "xai-api",
        catalogVersion: "2026-07-17",
        displayName: "Grok 4.5 Standard",
        inputUsdPerMillion: 2,
        model: "grok-4.5",
        outputUsdPerMillion: 6,
        provider: "xai",
        rateId: "xai:2026-07-17:grok-4.5:standard",
      }),
    );
    expect(listTokenUsagePricingRates()).toContainEqual(
      expect.objectContaining({
        cachedInputUsdPerMillion: 0.08,
        catalogId: "qwen-modelstudio-international",
        catalogVersion: "2026-07-15",
        displayName: "Qwen 3.7 Plus International (<=256K input)",
        inputUsdPerMillion: 0.4,
        model: "qwen3.7-plus",
        outputUsdPerMillion: 1.6,
        provider: "qwen",
        rateId:
          "qwen:2026-07-15:qwen3.7-plus:standard:input-lte-256k",
      }),
    );
  });

  it("estimates Codex Credits from the Codex token rate card", () => {
    const credits = estimateOpenAiCodexCreditUsage({
      cachedInputTokens: 1_000,
      model: "gpt-5.5",
      outputTokens: 2_000,
      uncachedInputTokens: 3_000,
    });

    expect(credits).toMatchObject({
      catalogId: "openai-codex-credits",
      catalogVersion: "2026-06-16",
      provider: "openai",
      rateId: "openai:2026-06-16:codex-credits:gpt-5.5:standard",
      serviceTier: "standard",
      unit: "codex_credits",
      uncachedInputCreditMicros: 375_000,
      cachedInputCreditMicros: 12_500,
      outputCreditMicros: 1_500_000,
      totalCreditMicros: 1_887_500,
      totalCredits: 1.8875,
    });
  });

  it("estimates Fast Codex Credits with model-specific speed multipliers", () => {
    const gpt54Credits = estimateOpenAiCodexCreditUsage({
      cachedInputTokens: 1_000,
      fastMode: true,
      model: "gpt-5.4",
      outputTokens: 2_000,
      uncachedInputTokens: 3_000,
    });

    expect(gpt54Credits).toMatchObject({
      rateId: "openai:2026-06-16:codex-credits:gpt-5.4:priority",
      serviceTier: "priority",
      totalCreditMicros: 1_887_500,
    });

    const gpt55Credits = estimateOpenAiCodexCreditUsage({
      cachedInputTokens: 1_000,
      fastMode: true,
      model: "gpt-5.5",
      outputTokens: 2_000,
      uncachedInputTokens: 3_000,
    });

    expect(gpt55Credits).toMatchObject({
      rateId: "openai:2026-06-16:codex-credits:gpt-5.5:priority",
      serviceTier: "priority",
      totalCreditMicros: 4_718_750,
    });
  });

  it("estimates GPT-5.6 Fast Codex Credits at 2.5x Standard", () => {
    const cases = [
      ["gpt-5.6-sol", "GPT-5.6 Sol Fast", 312.5, 31.25, 1875, 2_218_750_000],
      ["gpt-5.6-terra", "GPT-5.6 Terra Fast", 156.25, 15.625, 937.5, 1_109_375_000],
      ["gpt-5.6-luna", "GPT-5.6 Luna Fast", 62.5, 6.25, 375, 443_750_000],
    ] as const;

    for (const [
      model,
      displayName,
      inputCreditsPerMillion,
      cachedInputCreditsPerMillion,
      outputCreditsPerMillion,
      totalCreditMicros,
    ] of cases) {
      const credits = estimateOpenAiCodexCreditUsage({
        at: Date.UTC(2026, 6, 27),
        cachedInputTokens: 1_000_000,
        model,
        outputTokens: 1_000_000,
        serviceTier: "priority",
        uncachedInputTokens: 1_000_000,
      });

      expect(credits).toMatchObject({
        catalogId: "openai-codex-credits",
        catalogVersion: "2026-07-27",
        displayName,
        inputCreditsPerMillion,
        cachedInputCreditsPerMillion,
        outputCreditsPerMillion,
        provider: "openai",
        rateId: `openai:2026-07-27:codex-credits:${model}:priority`,
        serviceTier: "priority",
        totalCreditMicros,
        totalCredits: totalCreditMicros / 1_000_000,
      });
    }
  });

  it("estimates reduced GPT-5.6 Terra and Luna Codex Credits from July 30", () => {
    const cases = [
      ["gpt-5.6-terra", "GPT-5.6 Terra Fast", 125, 12.5, 750, 887_500_000],
      ["gpt-5.6-luna", "GPT-5.6 Luna Fast", 12.5, 1.25, 75, 88_750_000],
    ] as const;

    for (const [
      model,
      displayName,
      inputCreditsPerMillion,
      cachedInputCreditsPerMillion,
      outputCreditsPerMillion,
      totalCreditMicros,
    ] of cases) {
      const credits = estimateOpenAiCodexCreditUsage({
        at: Date.UTC(2026, 6, 30),
        cachedInputTokens: 1_000_000,
        model,
        outputTokens: 1_000_000,
        serviceTier: "priority",
        uncachedInputTokens: 1_000_000,
      });

      expect(credits).toMatchObject({
        catalogId: "openai-codex-credits",
        catalogVersion: "2026-07-30",
        displayName,
        inputCreditsPerMillion,
        cachedInputCreditsPerMillion,
        outputCreditsPerMillion,
        provider: "openai",
        rateId: `openai:2026-07-30:codex-credits:${model}:priority`,
        serviceTier: "priority",
        totalCreditMicros,
        totalCredits: totalCreditMicros / 1_000_000,
      });
    }
  });

  it("estimates reduced GPT-5.6 Sol Codex Credits from August 21", () => {
    const cases = [
      ["gpt-5.6-sol", false, "GPT-5.6 Sol Standard", 100, 10, 500, 610_000_000],
      ["gpt-5.6-sol", true, "GPT-5.6 Sol Fast", 250, 25, 1250, 1_525_000_000],
    ] as const;

    for (const [
      model,
      fastMode,
      displayName,
      inputCreditsPerMillion,
      cachedInputCreditsPerMillion,
      outputCreditsPerMillion,
      totalCreditMicros,
    ] of cases) {
      const credits = estimateOpenAiCodexCreditUsage({
        at: Date.UTC(2026, 7, 21),
        cachedInputTokens: 1_000_000,
        fastMode,
        model,
        outputTokens: 1_000_000,
        uncachedInputTokens: 1_000_000,
      });

      expect(credits).toMatchObject({
        catalogId: "openai-codex-credits",
        catalogVersion: "2026-08-21",
        displayName,
        inputCreditsPerMillion,
        cachedInputCreditsPerMillion,
        outputCreditsPerMillion,
        provider: "openai",
        rateId: `openai:2026-08-21:codex-credits:${model}:${fastMode ? "priority" : "standard"}`,
        serviceTier: fastMode ? "priority" : "standard",
        totalCreditMicros,
        totalCredits: totalCreditMicros / 1_000_000,
      });
    }
  });

  it("estimates current GPT-5.6 Codex Credits at the published list rates", () => {
    const cases = [
      ["gpt-5.6-sol", false, "2026-08-21", "GPT-5.6 Sol Standard", 100, 10, 500, 610_000_000],
      ["gpt-5.6-sol", true, "2026-08-21", "GPT-5.6 Sol Fast", 250, 25, 1250, 1_525_000_000],
      ["gpt-5.6-terra", false, "2026-07-30", "GPT-5.6 Terra Standard", 50, 5, 300, 355_000_000],
      ["gpt-5.6-terra", true, "2026-07-30", "GPT-5.6 Terra Fast", 125, 12.5, 750, 887_500_000],
      ["gpt-5.6-luna", false, "2026-07-30", "GPT-5.6 Luna Standard", 5, 0.5, 30, 35_500_000],
      ["gpt-5.6-luna", true, "2026-07-30", "GPT-5.6 Luna Fast", 12.5, 1.25, 75, 88_750_000],
    ] as const;

    for (const [
      model,
      fastMode,
      catalogVersion,
      displayName,
      inputCreditsPerMillion,
      cachedInputCreditsPerMillion,
      outputCreditsPerMillion,
      totalCreditMicros,
    ] of cases) {
      const credits = estimateOpenAiCodexCreditUsage({
        cachedInputTokens: 1_000_000,
        fastMode,
        model,
        outputTokens: 1_000_000,
        uncachedInputTokens: 1_000_000,
      });

      expect(credits).toMatchObject({
        catalogId: "openai-codex-credits",
        catalogVersion,
        displayName,
        inputCreditsPerMillion,
        cachedInputCreditsPerMillion,
        outputCreditsPerMillion,
        provider: "openai",
        rateId: `openai:${catalogVersion}:codex-credits:${model}:${fastMode ? "priority" : "standard"}`,
        serviceTier: fastMode ? "priority" : "standard",
        totalCreditMicros,
        totalCredits: totalCreditMicros / 1_000_000,
      });
    }
  });

  it("does not invent Codex Credit rates for unsupported Fast models", () => {
    expect(
      estimateOpenAiCodexCreditUsage({
        cachedInputTokens: 1_000,
        fastMode: true,
        model: "gpt-5.4-mini",
        outputTokens: 2_000,
        uncachedInputTokens: 3_000,
      }),
    ).toBeUndefined();
  });
});
