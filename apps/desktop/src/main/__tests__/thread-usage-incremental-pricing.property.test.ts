import fc from "fast-check";
import { expect, it, vi } from "vitest";
import * as tokenUsagePricing from "@pwragent/shared/token-usage-pricing";
import type { LiveThreadRequestUsage } from "../app-server/backend-registry-types";
import { buildLiveThreadUsageLine, foldLiveThreadRequestUsage } from "../app-server/thread-usage-math";

const cutover = Date.parse("2027-03-01T00:00:00-08:00");

it("prices incremental requestUsage identically to full requestTokenUsages across appends, redeliveries, corrections, and model switches", () => {
  fc.assert(fc.property(
    fc.array(
      fc.record({
        kind: fc.constantFrom("append", "duplicate", "emptyLast", "correctLast"),
        afterCutover: fc.boolean(),
        inputTokens: fc.integer({ min: 1, max: 350_000 }),
        cachedInputTokens: fc.integer({ min: 0, max: 50_000 }),
        outputTokens: fc.integer({ min: 1, max: 20_000 }),
        model: fc.constantFrom("gpt-6.2-sol", "gpt-5.5", "unknown-model-x"),
        serviceTier: fc.constantFrom(undefined, "ultrafast"),
      }),
      { minLength: 1, maxLength: 12 },
    ),
    (steps) => {
      let current: LiveThreadRequestUsage | undefined;
      let cumulativeInput = 0;
      let cumulativeCached = 0;
      let cumulativeOutput = 0;
      let lastReq = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };

      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i]!;
        const observedAt = step.afterCutover ? cutover + i * 1000 : cutover - (steps.length - i) * 1000;
        const cached = Math.min(step.cachedInputTokens, step.inputTokens);
        let latest: { inputTokens: number; cachedInputTokens: number; outputTokens: number };

        if (!current || step.kind === "append") {
          latest = { inputTokens: step.inputTokens, cachedInputTokens: cached, outputTokens: step.outputTokens };
          cumulativeInput += latest.inputTokens;
          cumulativeCached += latest.cachedInputTokens;
          cumulativeOutput += latest.outputTokens;
          lastReq = latest;
        } else if (step.kind === "duplicate") {
          latest = lastReq;
        } else if (step.kind === "emptyLast") {
          latest = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
        } else {
          // Correct last request while keeping cumulativeInput unchanged.
          const correctedCached = Math.min(step.cachedInputTokens, lastReq.inputTokens);
          latest = { inputTokens: lastReq.inputTokens, cachedInputTokens: correctedCached, outputTokens: step.outputTokens };
          cumulativeCached = cumulativeCached - lastReq.cachedInputTokens + latest.cachedInputTokens;
          cumulativeOutput = cumulativeOutput - lastReq.outputTokens + latest.outputTokens;
          lastReq = latest;
        }

        current = foldLiveThreadRequestUsage({
          current,
          observedAt,
          tokenUsage: {
            last: latest,
            total: { inputTokens: cumulativeInput, cachedInputTokens: cumulativeCached, outputTokens: cumulativeOutput },
          },
        });

        const turnTokenUsage = {
          inputTokens: cumulativeInput,
          cachedInputTokens: cumulativeCached,
          outputTokens: cumulativeOutput,
        };
        const incremental = buildLiveThreadUsageLine({
          backend: "codex",
          createdAt: observedAt,
          model: step.model,
          requestUsage: current,
          serviceTier: step.serviceTier,
          threadId: "thread",
          turnId: "turn",
          tokenUsage: turnTokenUsage,
        });
        const oracle = buildLiveThreadUsageLine({
          backend: "codex",
          createdAt: observedAt,
          model: step.model,
          requestTokenUsages: current?.requests,
          serviceTier: step.serviceTier,
          threadId: "thread",
          turnId: "turn",
          tokenUsage: turnTokenUsage,
        });
        expect(incremental).toEqual(oracle);
      }
    },
  ));
});

it("prices newly added requests incrementally in O(R) instead of O(R^2) over a turn", () => {
  const estimateSpy = vi.spyOn(tokenUsagePricing, "estimateTokenUsageCost");
  try {
    const requestCount = 50;
    let current: LiveThreadRequestUsage | undefined;
    let cumulativeInput = 0;
    let cumulativeOutput = 0;

    for (let i = 0; i < requestCount; i += 1) {
      const inputTokens = 1_000 + i;
      const outputTokens = 200;
      cumulativeInput += inputTokens;
      cumulativeOutput += outputTokens;
      const observedAt = cutover + i * 1_000;
      current = foldLiveThreadRequestUsage({
        current,
        observedAt,
        tokenUsage: {
          last: { inputTokens, outputTokens },
          total: { inputTokens: cumulativeInput, outputTokens: cumulativeOutput },
        },
      });
      const line = buildLiveThreadUsageLine({
        backend: "codex",
        createdAt: observedAt,
        model: "gpt-6.2-sol",
        requestUsage: current,
        serviceTier: "ultrafast",
        threadId: "thread-linear",
        turnId: "turn-linear",
        tokenUsage: { inputTokens: cumulativeInput, outputTokens: cumulativeOutput },
      });
      expect(line?.pricingBasis).toBe("request-components");
    }

    // Incremental pricing calls estimateTokenUsageCost once per new request (50),
    // not R*(R+1)/2 (1,275).
    expect(estimateSpy).toHaveBeenCalledTimes(requestCount);
  } finally {
    estimateSpy.mockRestore();
  }
});
