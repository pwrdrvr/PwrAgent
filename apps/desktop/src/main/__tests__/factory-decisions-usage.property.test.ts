import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { resolveDecisionModelSettings } from "@pwragent/shared/decision-models";
import {
  OPENAI_DECISIONS_MODEL,
  OPENAI_DECISIONS_RATES_MICROS_PER_MILLION,
  priceOpenAIDecisionsUsage,
  readOpenAIDecisionsUsage,
} from "@pwragent/shared/openai-decisions";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { resolveReviewCoverageDecisionPort } from "../factory/factory-review-coverage-runtime";
import { createOpenAIDecisionsReviewPort } from "../factory/factory-review-triage-runtime";
import type { DecisionSettingsReader } from "../openai-decisions/decision-provider-targets";
import {
  OpenAIDecisionsService,
  type OpenAIDecisionsAttemptsUsage,
} from "../openai-decisions/openai-decisions-service";
import type { OpenAIDecisionRegistryStorage } from "../storage/openai-decision-store";

const OPENAI_KEY = "sk-test-factory-decisions-property-key";

function makeOpenAISettings(): DecisionSettingsReader {
  const base = resolveDecisionModelSettings({
    model: "off",
    jev: { enabled: false },
    local: { enabled: false },
  });
  return {
    resolveDecisionModelSettings: () => ({
      model: base.model,
      local: { enabled: base.enabled.local, endpoint: base.localEndpoint, model: base.localModel },
      jev: { enabled: base.enabled.jev, model: base.jevModel },
    }),
    resolveOpenAIDecisionsSettings: () => ({ enabled: true }),
    resolveOpenAIDecisionsApiKey: async () => OPENAI_KEY,
    resolveDecisionApiKey: async () => undefined,
    hasOpenAIDecisionsApiKey: async () => true,
    hasDecisionApiKey: async () => false,
  };
}

describe("Factory internal Decision Model usage properties", () => {
  // Rule: every billed OpenAI Decisions attempt from Factory coverage or triage is
  // preserved identically through the shared batcher with output cost always $0.
  it("preserves exact summed tokens and priced micros across arbitrary Factory coverage and triage sequences", async () => {
    const stepArb = fc.record({
      kind: fc.constantFrom<"coverage" | "triage">("coverage", "triage"),
      ok: fc.boolean(),
      billed: fc.boolean(),
      input: fc.integer({ min: 0, max: 350_000 }),
      cached: fc.integer({ min: 0, max: 150_000 }),
      writes: fc.integer({ min: 0, max: 50_000 }),
      output: fc.integer({ min: 0, max: 100 }),
    });

    await fc.assert(fc.asyncProperty(
      fc.array(stepArb, { minLength: 1, maxLength: 20 }),
      async (steps) => {
        const written: ThreadUsageLineRecord[] = [];
        const service = new OpenAIDecisionsService({
          store: {} as OpenAIDecisionRegistryStorage,
          readApiKey: async () => OPENAI_KEY,
          readAccountSettings: () => ({}),
          profileId: () => "test-profile",
          recordUsageLines: async (lines) => { written.push(...lines); },
          usageFlushCount: 7,
          usageFlushMs: 60_000,
          now: () => 1_790_000_000_000,
        });
        const recordUsage = (entry: OpenAIDecisionsAttemptsUsage) => service.recordAttemptsUsage(entry);

        let expectedInput = 0;
        let expectedCached = 0;
        let expectedWrites = 0;
        let expectedOutput = 0;
        let expectedTotalPicodollars = 0n;
        let expectedBilledCalls = 0;

        for (const [index, step] of steps.entries()) {
          const usagePayload = step.billed ? {
            input_tokens: step.input,
            input_tokens_details: { cached_tokens: step.cached, cache_write_tokens: step.writes },
            output_tokens: step.output,
          } : undefined;
          const fetchImpl: typeof globalThis.fetch = async () => new Response(JSON.stringify({
            model: OPENAI_DECISIONS_MODEL,
            answers: step.kind === "coverage"
              ? [{ type: "choice", name: "coverage", choice: "covered" }]
              : [{ type: "choice", name: "category", choice: "logic" }],
            ...(usagePayload ? { usage: usagePayload } : {}),
            ...(!step.ok ? { error: { message: "err" } } : {}),
          }), {
            status: step.ok ? 200 : 500,
            headers: { "content-type": "application/json", "x-request-id": `req_${index}` },
          });

          if (step.kind === "coverage") {
            const port = await resolveReviewCoverageDecisionPort({
              settings: makeOpenAISettings(),
              fetchImpl,
              recordUsage,
            });
            if (step.ok) {
              await port!.ask({ index }, AbortSignal.timeout(5_000));
            } else {
              await expect(port!.ask({ index }, AbortSignal.timeout(5_000))).rejects.toThrow();
            }
          } else {
            const port = createOpenAIDecisionsReviewPort({
              apiKey: OPENAI_KEY,
              fetchImpl,
              recordUsage,
            });
            const unit = {
              id: `u${index}`,
              path: "src/app.ts",
              header: "@@ -1,1 +1,2 @@",
              diff: "+const x = 1;",
              additions: 1,
              deletions: 0,
              kind: "hunk" as const,
            };
            if (step.ok) {
              await port.tagUnit(unit);
            } else {
              await expect(port.tagUnit(unit)).rejects.toThrow();
            }
          }

          if (usagePayload) {
            expectedBilledCalls += 1;
            const parsed = readOpenAIDecisionsUsage(usagePayload);
            const priced = priceOpenAIDecisionsUsage(parsed);
            expectedInput += parsed?.inputTokens ?? 0;
            expectedCached += parsed?.cachedTokens ?? 0;
            expectedWrites += parsed?.cacheWriteTokens ?? 0;
            expectedOutput += parsed?.outputTokens ?? 0;
            if (priced.status === "priced") expectedTotalPicodollars += priced.totalCostPicodollars;
          }
        }

        await service.flushUsage();

        expect(written.reduce((sum, line) => sum + line.inputTokens, 0)).toBe(expectedInput);
        expect(written.reduce((sum, line) => sum + line.cachedInputTokens, 0)).toBe(expectedCached);
        expect(written.reduce((sum, line) => sum + (line.cacheWriteInputTokens ?? 0), 0)).toBe(expectedWrites);
        expect(written.reduce((sum, line) => sum + line.outputTokens, 0)).toBe(expectedOutput);
        expect(written.reduce((sum, line) => sum + Number(line.sourceItemId!.split(":").at(-1)), 0)).toBe(expectedBilledCalls);
        const roundPico = (pico: bigint) => pico <= 0n ? 0 : Number((pico + 500_000n) / 1_000_000n);
        let writtenPicodollars = 0n;
        for (const line of written) {
          expect(line.backend).toBe("system");
          expect(line.threadId).toBe("Factory");
          expect(line.provider).toBe("openai_decisions");
          expect(line.outputCostMicros).toBe(0);
          expect(line.pricingBasis).toBe("decisions-output-uncharged");
          if (line.priceStatus === "priced") {
            const mult = BigInt(line.pricingRateId?.includes("gt-272k") ? 2 : 1);
            const regularUncached = line.uncachedInputTokens - (line.cacheWriteInputTokens ?? 0);
            const uncachedPico = BigInt(regularUncached) * BigInt(OPENAI_DECISIONS_RATES_MICROS_PER_MILLION.uncachedInput) * mult;
            const cachedPico = BigInt(line.cachedInputTokens) * BigInt(OPENAI_DECISIONS_RATES_MICROS_PER_MILLION.cachedInput) * mult;
            const writePico = BigInt(line.cacheWriteInputTokens ?? 0) * BigInt(OPENAI_DECISIONS_RATES_MICROS_PER_MILLION.cacheWriteInput) * mult;
            const linePico = uncachedPico + cachedPico + writePico;
            writtenPicodollars += linePico;
            const expectedLineMicros = roundPico(uncachedPico) + roundPico(cachedPico) + roundPico(writePico);
            expect(line.totalCostMicros).toBe(linePico > 0n && expectedLineMicros === 0 ? 1 : expectedLineMicros);
          }
        }
        expect(writtenPicodollars).toBe(expectedTotalPicodollars);
      },
    ), { numRuns: 30 });
  });
});
