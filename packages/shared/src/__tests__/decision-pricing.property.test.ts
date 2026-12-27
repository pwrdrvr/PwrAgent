import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DECISION_JEV_ENDPOINT,
  DECISION_JEV_US_ENDPOINT,
  JEV_116_PROMO_EFFECTIVE_FROM,
  JEV_116_PROMO_EFFECTIVE_TO,
  decisionResponseModelMatchesAuthority,
  formatExactDecisionUsd,
  priceSystemOneDecisionUsage,
  readSystemOneDecisionUsage,
  resolveTypeSafeJevRegion,
  usdToPicodollars,
} from "../decision-models";
import { OPENAI_FACTORY_DECISION_MAX_USD } from "../factory-landing-risk";
import { formatReviewTriageUsd } from "../factory-review-triage";
import {
  OPENAI_DECISION_BOUNDS,
  OPENAI_DECISIONS_MODEL,
  priceOpenAIDecisionsUsage,
} from "../openai-decisions";
import { formatSpendUsd } from "../setup-proposal";
import { estimateTokenUsageCost } from "../token-usage-pricing";

describe("System One / TypeSafe Jev usage parser", () => {
  it("validates documented input_tokens and output_tokens and fails safe on missing or malformed counts", () => {
    expect(readSystemOneDecisionUsage({ input_tokens: 120, output_tokens: 12 })).toEqual({
      status: "ok",
      usage: { inputTokens: 120, outputTokens: 12 },
    });
    expect(readSystemOneDecisionUsage({ input_tokens: 0, output_tokens: 0 })).toEqual({
      status: "ok",
      usage: { inputTokens: 0, outputTokens: 0 },
    });
    expect(readSystemOneDecisionUsage(undefined)).toEqual({ status: "missing" });
    for (const malformed of [
      null,
      [],
      "120",
      42,
      {},
      { input_tokens: 120 },
      { output_tokens: 12 },
      { input_tokens: -1, output_tokens: 12 },
      { input_tokens: 120, output_tokens: -1 },
      { input_tokens: 12.5, output_tokens: 12 },
      { input_tokens: Number.NaN, output_tokens: 0 },
      { input_tokens: Number.POSITIVE_INFINITY, output_tokens: 0 },
      { input_tokens: "120", output_tokens: 12 },
      { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 },
    ]) {
      expect(readSystemOneDecisionUsage(malformed)).toEqual({ status: "malformed" });
    }
  });
});

describe("TypeSafe Jev model, promotion date, and regional rate pricing", () => {
  const usage120 = readSystemOneDecisionUsage({ input_tokens: 120, output_tokens: 12 });
  const usage10 = readSystemOneDecisionUsage({ input_tokens: 10, output_tokens: 5 });

  it("prices jev-1.16.0 promo vs standard across exact UTC boundaries and global vs US-only 1.1x endpoints", () => {
    // Before launch: fail safe as unpriced.
    expect(priceSystemOneDecisionUsage({
      provider: "jev",
      model: "jev-1.16.0",
      endpoint: DECISION_JEV_ENDPOINT,
      usage: usage120,
      at: JEV_116_PROMO_EFFECTIVE_FROM - 1,
    })).toMatchObject({ status: "unpriced", reason: "unpriced-model" });

    // Promo window start & end on global endpoint: $0.021 / 1M input, $0 output.
    for (const at of [JEV_116_PROMO_EFFECTIVE_FROM, Date.UTC(2026, 11, 26, 12, 0), JEV_116_PROMO_EFFECTIVE_TO - 1]) {
      expect(priceSystemOneDecisionUsage({
        provider: "jev",
        model: "jev-1.16.0",
        endpoint: DECISION_JEV_ENDPOINT,
        usage: usage120,
        at,
      })).toMatchObject({
        status: "priced",
        model: "jev-1.16.0",
        region: "global",
        promotional: true,
        rateId: "jev-1.16.0-promo-global",
        inputMicrosPerMillion: 21_000,
        inputCostPicodollars: 2_520_000n,
        estimatedCostUsd: 0.00000252,
        outputCostMicros: 0,
        totalCostMicros: 3,
      });
    }

    // Promo window on US-only endpoint: 1.1x => $0.0231 / 1M input.
    expect(priceSystemOneDecisionUsage({
      provider: "jev",
      model: "jev-1.16.0",
      endpoint: DECISION_JEV_US_ENDPOINT,
      usage: usage120,
      at: Date.UTC(2026, 11, 26, 12, 0),
    })).toMatchObject({
      status: "priced",
      region: "us",
      promotional: true,
      rateId: "jev-1.16.0-promo-us",
      inputMicrosPerMillion: 23_100,
      inputCostPicodollars: 2_772_000n,
      estimatedCostUsd: 0.000002772,
      outputCostMicros: 0,
      totalCostMicros: 3,
    });

    // Standard rate from 2027-01-01T00:00:00Z onward: $0.042 global / $0.0462 US-only.
    expect(priceSystemOneDecisionUsage({
      provider: "jev",
      model: "jev-1.16.0",
      endpoint: DECISION_JEV_ENDPOINT,
      usage: usage120,
      at: JEV_116_PROMO_EFFECTIVE_TO,
    })).toMatchObject({
      status: "priced",
      region: "global",
      promotional: false,
      rateId: "jev-1.16.0-standard-global",
      inputMicrosPerMillion: 42_000,
      inputCostPicodollars: 5_040_000n,
      estimatedCostUsd: 0.00000504,
      outputCostMicros: 0,
      totalCostMicros: 5,
    });
    expect(priceSystemOneDecisionUsage({
      provider: "jev",
      model: "jev-1.16.0",
      endpoint: DECISION_JEV_US_ENDPOINT,
      usage: usage120,
      at: JEV_116_PROMO_EFFECTIVE_TO,
    })).toMatchObject({
      status: "priced",
      region: "us",
      promotional: false,
      rateId: "jev-1.16.0-standard-us",
      inputMicrosPerMillion: 46_200,
      inputCostPicodollars: 5_544_000n,
      estimatedCostUsd: 0.000005544,
      outputCostMicros: 0,
      totalCostMicros: 6,
    });
  });

  it("prices jev-1.14.0 and jev-1.13.0 at standard $0.042/M (and 1.1x US) even during the jev-1.16.0 promo window", () => {
    for (const model of ["jev-1.14.0", "jev-1.13.0"]) {
      expect(priceSystemOneDecisionUsage({
        provider: "jev",
        model,
        endpoint: DECISION_JEV_ENDPOINT,
        usage: usage120,
        at: Date.UTC(2026, 11, 26),
      })).toMatchObject({
        status: "priced",
        promotional: false,
        rateId: `${model}-standard-global`,
        inputMicrosPerMillion: 42_000,
        estimatedCostUsd: 0.00000504,
        outputCostMicros: 0,
      });
      expect(priceSystemOneDecisionUsage({
        provider: "jev",
        model,
        endpoint: DECISION_JEV_US_ENDPOINT,
        usage: usage120,
        at: Date.UTC(2026, 11, 26),
      })).toMatchObject({
        status: "priced",
        promotional: false,
        rateId: `${model}-standard-us`,
        inputMicrosPerMillion: 46_200,
        estimatedCostUsd: 0.000005544,
        outputCostMicros: 0,
      });
    }
  });

  it("never rounds tiny positive billable costs away to zero while zero billable input stays zero", () => {
    const tiny = priceSystemOneDecisionUsage({
      provider: "jev",
      model: "jev-1.16.0",
      endpoint: DECISION_JEV_ENDPOINT,
      usage: usage10,
      at: Date.UTC(2026, 11, 26),
    });
    expect(tiny).toMatchObject({
      status: "priced",
      inputCostPicodollars: 210_000n,
      estimatedCostUsd: 0.00000021,
      totalCostMicros: 1,
      outputCostMicros: 0,
    });
    const zero = priceSystemOneDecisionUsage({
      provider: "jev",
      model: "jev-1.16.0",
      endpoint: DECISION_JEV_ENDPOINT,
      usage: readSystemOneDecisionUsage({ input_tokens: 0, output_tokens: 50 }),
      at: Date.UTC(2026, 11, 26),
    });
    expect(zero).toMatchObject({
      status: "priced",
      inputCostPicodollars: 0n,
      estimatedCostUsd: 0,
      totalCostMicros: 0,
      outputCostMicros: 0,
    });
  });

  it("fails safe as unpriced for local, missing, malformed, ambiguous alias, unpriced model, and unrecognized endpoint", () => {
    const base = { provider: "jev" as const, model: "jev-1.16.0", endpoint: DECISION_JEV_ENDPOINT, usage: usage120, at: Date.UTC(2026, 11, 26) };
    expect(priceSystemOneDecisionUsage({ ...base, provider: "local", model: "clef-flash", endpoint: "http://127.0.0.1:8787" }))
      .toMatchObject({ status: "unpriced", reason: "local-model" });
    expect(priceSystemOneDecisionUsage({ ...base, usage: { status: "missing" } }))
      .toMatchObject({ status: "unpriced", reason: "usage-missing" });
    expect(priceSystemOneDecisionUsage({ ...base, usage: { status: "malformed" } }))
      .toMatchObject({ status: "unpriced", reason: "usage-malformed" });
    expect(priceSystemOneDecisionUsage({ ...base, model: undefined }))
      .toMatchObject({ status: "unpriced", reason: "missing-model" });
    expect(priceSystemOneDecisionUsage({ ...base, model: "jev-latest" }))
      .toMatchObject({ status: "unpriced", reason: "ambiguous-alias" });
    expect(priceSystemOneDecisionUsage({ ...base, model: "jev-preview" }))
      .toMatchObject({ status: "unpriced", reason: "ambiguous-alias" });
    expect(priceSystemOneDecisionUsage({ ...base, model: "jev-1.14" }))
      .toMatchObject({ status: "unpriced", reason: "unpriced-model" });
    expect(priceSystemOneDecisionUsage({ ...base, model: "jev-2.0.0" }))
      .toMatchObject({ status: "unpriced", reason: "unpriced-model" });
    for (const badEndpoint of [
      "https://api.eu.typesafe.ai",
      "http://api.typesafe.ai",
      "http://127.0.0.1:8787",
      "https://api.typesafe.ai/v1",
      "https://user:pass@api.typesafe.ai",
    ]) {
      expect(resolveTypeSafeJevRegion(badEndpoint)).toBeUndefined();
      expect(priceSystemOneDecisionUsage({ ...base, endpoint: badEndpoint }))
        .toMatchObject({ status: "unpriced", reason: "unpriced-endpoint" });
    }
  });

  it("matches exact picodollar oracle across arbitrary valid Jev inputs, models, regions, and dates", () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 500_000 }),
      fc.integer({ min: 0, max: 50_000 }),
      fc.constantFrom("jev-1.16.0", "jev-1.14.0", "jev-1.13.0"),
      fc.constantFrom(DECISION_JEV_ENDPOINT, DECISION_JEV_US_ENDPOINT),
      fc.constantFrom(Date.UTC(2026, 11, 20), Date.UTC(2027, 0, 2)),
      (inputTokens, outputTokens, model, endpoint, at) => {
        const price = priceSystemOneDecisionUsage({
          provider: "jev",
          model,
          endpoint,
          usage: { status: "ok", usage: { inputTokens, outputTokens } },
          at,
        });
        expect(price.status).toBe("priced");
        if (price.status !== "priced") return;
        const baseRate = model === "jev-1.16.0" && at < JEV_116_PROMO_EFFECTIVE_TO ? 21_000 : 42_000;
        const rate = endpoint === DECISION_JEV_US_ENDPOINT ? (baseRate * 11) / 10 : baseRate;
        const expectedPico = BigInt(inputTokens) * BigInt(rate);
        expect(price.inputCostPicodollars).toBe(expectedPico);
        expect(price.outputCostMicros).toBe(0);
        if (inputTokens > 0) {
          expect(price.estimatedCostUsd).toBeGreaterThan(0);
          expect(price.totalCostMicros).toBeGreaterThanOrEqual(1);
        } else {
          expect(price.estimatedCostUsd).toBe(0);
          expect(price.totalCostMicros).toBe(0);
        }
      },
    ));
  });
});

describe("response version authority checks", () => {
  it("accepts concrete stable versioned Jev models for jev-latest without relaxing pinned or OpenAI authority", () => {
    for (const ok of ["jev-latest", "jev-1.13.0", "jev-1.14.0", "jev-1.16.0", "jev-2.0.0"]) {
      expect(decisionResponseModelMatchesAuthority("jev", "jev-latest", ok)).toBe(true);
    }
    for (const rejected of ["jev-preview", "jev-1.16.0-beta", "jev-1.14", "jev-01.16.0", "gpt-6-luna", "clef-flash", "", " jev-1.16.0", undefined, null]) {
      expect(decisionResponseModelMatchesAuthority("jev", "jev-latest", rejected)).toBe(false);
    }
    // Pinned Jev version stays strict.
    expect(decisionResponseModelMatchesAuthority("jev", "jev-1.14.0", "jev-1.14.0")).toBe(true);
    expect(decisionResponseModelMatchesAuthority("jev", "jev-1.14.0", "jev-1.16.0")).toBe(false);
    expect(decisionResponseModelMatchesAuthority("jev", "jev-1.14.0", "jev-latest")).toBe(false);
    // OpenAI Decisions stays strict.
    expect(decisionResponseModelMatchesAuthority("openai", OPENAI_DECISIONS_MODEL, OPENAI_DECISIONS_MODEL)).toBe(true);
    expect(decisionResponseModelMatchesAuthority("openai", OPENAI_DECISIONS_MODEL, "gpt-6-luna-2026-11-14")).toBe(false);
    expect(decisionResponseModelMatchesAuthority("openai", OPENAI_DECISIONS_MODEL, "jev-1.16.0")).toBe(false);
  });
});

describe("OpenAI Decisions gpt-6-luna separate cache-aware pricing vs ordinary model rates and $0.08 reservation", () => {
  it("charges $0 output on OpenAI Decisions while ordinary gpt-6-luna charges output in both context bands", () => {
    const at = Date.UTC(2026, 11, 26);
    for (const inputTokens of [10_000, 300_000]) {
      const decisions = priceOpenAIDecisionsUsage({
        inputTokens,
        cachedTokens: 4_000,
        cacheWriteTokens: 1_000,
        outputTokens: 2_000,
        reasoningTokens: 500,
      });
      const ordinary = estimateTokenUsageCost({
        model: OPENAI_DECISIONS_MODEL,
        uncachedInputTokens: inputTokens - 4_000,
        cachedInputTokens: 4_000,
        cacheWriteInputTokens: 1_000,
        outputTokens: 2_000,
        reasoningOutputTokens: 500,
        inputTokenScope: "request",
        at,
      });
      expect(decisions.status).toBe("priced");
      expect(ordinary).toBeDefined();
      if (decisions.status !== "priced" || !ordinary) throw new Error("expected priced");
      expect(decisions.outputCostMicros).toBe(0);
      expect(ordinary.outputCostMicros).toBeGreaterThan(0);
      expect(decisions.totalCostMicros).toBeLessThan(ordinary.totalCostMicros);
    }
  });

  it("verifies worst-case Factory preset payload fits strictly under the $0.08 reservation ceiling", () => {
    // 256 KiB JSON input + 32 KiB preset/prefix overhead at worst-case 1 token/byte,
    // all billed at the highest doubled 30m cache-write rate ($0.25/1M >272K input).
    const maxTokens = OPENAI_DECISION_BOUNDS.inputJsonMaxBytes + OPENAI_DECISION_BOUNDS.prefixMaxLength;
    const worstCase = priceOpenAIDecisionsUsage({
      inputTokens: maxTokens,
      cachedTokens: 0,
      cacheWriteTokens: maxTokens,
      outputTokens: 10_000,
      reasoningTokens: 5_000,
    });
    expect(worstCase.status).toBe("priced");
    if (worstCase.status !== "priced") throw new Error("expected priced");
    expect(worstCase.longContext).toBe(true);
    expect(worstCase.outputCostMicros).toBe(0);
    expect(worstCase.estimatedCostUsd).toBeLessThan(OPENAI_FACTORY_DECISION_MAX_USD);
    expect(OPENAI_FACTORY_DECISION_MAX_USD).toBe(0.08);
  });
});

describe("small USD formatting", () => {
  it("never prints scientific notation or rounds small positive costs away to zero", () => {
    expect(formatExactDecisionUsd(0)).toBe("$0.00");
    expect(formatExactDecisionUsd(0.08)).toBe("$0.08");
    expect(formatExactDecisionUsd(0.1 + 0.2)).toBe("$0.30");
    expect(formatExactDecisionUsd(0.1 + 0.2 + 0.3)).toBe("$0.60");
    expect(formatExactDecisionUsd(2)).toBe("$2.00");
    expect(formatExactDecisionUsd(0.00000252)).toBe("$0.00000252");
    expect(formatExactDecisionUsd(0.00000021)).toBe("$0.00000021");
    expect(formatExactDecisionUsd(1e-13)).toBe("<$0.000000000001");
    expect(formatSpendUsd(0.00000021)).toBe("$0.00000021");
    expect(formatSpendUsd(1e-13)).toBe("<$0.000000000001");
    expect(usdToPicodollars(4.99e-13)).toBe(0n);
    expect(usdToPicodollars(5e-13)).toBe(1n);
    expect(usdToPicodollars(9.99e-13)).toBe(1n);
    expect(usdToPicodollars(0.00000021)).toBe(210_000n);
    expect(usdToPicodollars(10_000.021)).toBe(10_000_021_000_000_000n);
    expect(formatReviewTriageUsd(0)).toBe("$0.000");
    expect(formatReviewTriageUsd(0.00005)).toBe("<$0.001");
    expect(formatReviewTriageUsd(0.001)).toBe("$0.001");
  });
});
