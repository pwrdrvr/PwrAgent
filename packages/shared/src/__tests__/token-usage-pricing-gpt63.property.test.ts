import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  estimateOpenAiCodexCreditUsage,
  estimateOpenAiTokenUsageCost,
  resolveTokenUsagePriceUnavailableReason,
} from "../token-usage-pricing";

const model = "gpt-6.3-astra";
const releasedAt = Date.UTC(2026, 11, 11);
const usage = {
  at: releasedAt,
  model,
  inputTokenScope: "request" as const,
  uncachedInputTokens: 270_000,
  cachedInputTokens: 2_000,
  cacheWriteInputTokens: 100,
  outputTokens: 1_000,
  reasoningOutputTokens: 600,
  outputTokensIncludeReasoning: true,
};

describe("GPT-6.3 Astra pricing", () => {
  it("uses the short rate through 272,000 total input tokens and the long rate above it", () => {
    expect(estimateOpenAiTokenUsageCost(usage)).toMatchObject({
      catalogVersion: "2026-12-11",
      totalCostMicros: 2_201_000,
    });
    expect(estimateOpenAiTokenUsageCost({ ...usage, cachedInputTokens: 2_001 })).toMatchObject({
      catalogVersion: "2026-12-11",
      totalCostMicros: 4_382_001,
    });
  });

  // Independent published rate cards, per million tokens. A write replaces an
  // ordinary input charge in the API and stays ordinary input in Codex.
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  // https://learn.chatgpt.com/docs/pricing#token-rates
  it("prices cache writes and reasoning once at either band and speed", () => {
    fc.assert(fc.property(
      fc.constantFrom(272_000, 272_001, 922_000),
      fc.boolean(),
      fc.integer({ min: 1, max: 250_000 }),
      fc.integer({ min: 0, max: 20_000 }),
      fc.integer({ min: 0, max: 64_000 }),
      fc.integer({ min: 1, max: 64_000 }),
      (input, fast, netInputShare, writeShare, visibleOutput, reasoning) => {
        const uncached = Math.min(input, netInputShare);
        const cached = input - uncached;
        const writes = Math.min(uncached, writeShare);
        const output = visibleOutput + reasoning;
        const speed = fast ? 2 : 1;
        const [inputRate, cachedRate, writeRate, outputRate] = input <= 272_000
          ? [8, 0.4, 10, 40]
          : [16, 0.8, 20, 60];
        const request = {
          ...usage,
          serviceTier: fast ? "fast" : "standard",
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheWriteInputTokens: writes,
          outputTokens: output,
          reasoningOutputTokens: reasoning,
        };
        expect(estimateOpenAiTokenUsageCost(request)?.totalCostMicros).toBe(
          Math.round((uncached - writes) * inputRate * speed)
          + Math.round(cached * cachedRate * speed)
          + Math.round(writes * writeRate * speed)
          + Math.round(output * outputRate * speed),
        );
        expect(estimateOpenAiCodexCreditUsage(request)?.totalCreditMicros)
          .toBe((uncached * 200 + cached * 10 + output * 1_000) * speed);
      },
    ));
  });

  it("keeps existing catalog versions and leaves unknown or unsupported usage unpriced", () => {
    for (const request of [
      { ...usage, at: releasedAt - 1 },
      { ...usage, serviceTier: "ultrafast" },
      { ...usage, serviceTier: "flex" },
      ...["gpt-6.3-sol", "gpt-6.3-astra-healthcare", "gpt-6.3-astra-2026-12-11", "@custom/gpt-6.3-astra"]
        .map((unknown) => ({ ...usage, model: unknown })),
    ]) {
      expect(estimateOpenAiTokenUsageCost(request)).toBeUndefined();
      expect(estimateOpenAiCodexCreditUsage(request)).toBeUndefined();
    }
    expect(resolveTokenUsagePriceUnavailableReason({ ...usage, serviceTier: "ultrafast" }))
      .toBe("unsupported-service-tier");
    expect(estimateOpenAiTokenUsageCost({ ...usage, model: "gpt-6.2-astra" })?.catalogVersion)
      .toBe("2026-11-17");
    expect(estimateOpenAiCodexCreditUsage({ ...usage, model: "gpt-6.2-astra" })?.catalogVersion)
      .toBe("2026-11-17");
  });
});
