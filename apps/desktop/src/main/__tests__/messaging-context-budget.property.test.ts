import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  effectiveAutoCompactionRules,
  normalizeAutoCompactionRule,
  resolveAutoCompactionThreshold,
  type DesktopAutoCompactionRule,
} from "@pwragent/shared/auto-compaction";
import {
  formatMessagingContextWindowLabel,
  MAX_CONTEXT_USAGE_SUMMARY_THREADS,
  MessagingController,
} from "../messaging/core/messaging-controller";

const ruleArb: fc.Arbitrary<DesktopAutoCompactionRule> = fc.record({
  provider: fc.constantFrom("*", "acp:antigravity", "codex", "claude", "acp:gemini"),
  model: fc.constantFrom("*", "gemini-*", "gemini-4-*", "gemini-4-neon", "gpt-*"),
  enabled: fc.boolean(),
  contextWindowTokens: fc.option(fc.integer({ min: 16_384, max: 2_000_000 }), { nil: undefined }),
  compactAtPercent: fc.option(fc.integer({ min: 50, max: 95 }), { nil: undefined }),
}).map((rule) => normalizeAutoCompactionRule(rule)!);

describe("messaging context window budget reporting", () => {
  it("reports 217,300 / 512,000 (42%) for local Antigravity Gemini 4 Neon and 1,048,576 (21%) when owned elsewhere", () => {
    expect(formatMessagingContextWindowLabel({
      usedTokens: 217_300,
      reportedContextWindow: 1_048_576,
      savedRules: [],
      backend: "acp:antigravity",
      model: "gemini-4-neon",
      ownedElsewhere: false,
    })).toBe("Context: 217,300 / 512,000 (42%)");

    expect(formatMessagingContextWindowLabel({
      usedTokens: 217_300,
      reportedContextWindow: 1_048_576,
      savedRules: [],
      backend: "acp:antigravity",
      model: "gemini-4-neon",
      ownedElsewhere: true,
    })).toBe("Context: 217,300 / 1,048,576 (21%)");
  });

  it("matches the effective window and rounded percent of resolveAutoCompactionThreshold", () => {
    fc.assert(fc.property(
      fc.array(ruleArb, { maxLength: 6, size: "max" }),
      fc.constantFrom("acp:antigravity", "codex", "claude", "acp:gemini"),
      fc.option(fc.constantFrom("gemini-4-neon", "gemini-3-pro", "gpt-5.4", "claude-sonnet-5-5"), { nil: undefined }),
      fc.integer({ min: 0, max: 1_200_000 }),
      fc.integer({ min: 1_000, max: 2_000_000 }),
      fc.boolean(),
      (savedRules, backend, model, usedTokens, reportedContextWindow, ownedElsewhere) => {
        const label = formatMessagingContextWindowLabel({
          usedTokens,
          reportedContextWindow,
          savedRules,
          backend,
          model,
          ownedElsewhere,
        });
        expect(label).toBeDefined();
        const threshold = ownedElsewhere
          ? undefined
          : resolveAutoCompactionThreshold({
              rules: effectiveAutoCompactionRules(savedRules),
              backend,
              model,
              reportedContextWindow,
            });
        const effectiveWindow = threshold?.effectiveContextWindow ?? reportedContextWindow;
        const expectedPercent = Math.round(
          Math.max(0, Math.min(100, (usedTokens / effectiveWindow) * 100)),
        );
        expect(label).toContain(`(${expectedPercent}%)`);
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 50) });
  });

  it("bounds contextUsageSummariesByThreadKey with LRU recency and caches effective rules across refreshes", () => {
    const makeSavedRules = (): DesktopAutoCompactionRule[] =>
      Array.from({ length: 15 }, (_, i) => ({
        provider: "codex",
        model: `gpt-${i}-*`,
        enabled: true,
        contextWindowTokens: 256_000,
        compactAtPercent: 80,
      }));
    const controller = new MessagingController({
      adapter: {
        channel: "slack",
        deliverIntent: async () => ({ status: "delivered", messageId: "m1" }),
      } as never,
      authorizedActorIds: [],
      backend: {} as never,
      channel: "slack",
      resolveAutoCompactionRules: () => makeSavedRules(),
      store: {} as never,
    });
    const internal = controller as unknown as {
      contextUsageSummariesByThreadKey: Map<string, unknown>;
      rememberContextUsageSummary: (event: unknown) => void;
      contextUsageSummaryForBinding: (binding: unknown, model?: string) => string | undefined;
    };

    // Seed an active bound thread first, then stream > MAX_CONTEXT_USAGE_SUMMARY_THREADS
    // unrelated threads while touching the active thread near the end.
    internal.rememberContextUsageSummary({
      backend: "acp:antigravity",
      notification: {
        method: "thread/contextWindow/updated",
        params: { threadId: "hot-thread", usedTokens: 217_300, modelContextWindow: 1_048_576 },
      },
    });
    for (let i = 0; i < MAX_CONTEXT_USAGE_SUMMARY_THREADS + 200; i += 1) {
      if (i === MAX_CONTEXT_USAGE_SUMMARY_THREADS - 10) {
        internal.rememberContextUsageSummary({
          backend: "acp:antigravity",
          notification: {
            method: "thread/contextWindow/updated",
            params: { threadId: "hot-thread", usedTokens: 217_300, modelContextWindow: 1_048_576 },
          },
        });
      }
      internal.rememberContextUsageSummary({
        backend: "codex",
        notification: {
          method: "thread/contextWindow/updated",
          params: { threadId: `other-${i}`, usedTokens: 10_000, modelContextWindow: 200_000 },
        },
      });
    }

    expect(internal.contextUsageSummariesByThreadKey.size).toBe(MAX_CONTEXT_USAGE_SUMMARY_THREADS);

    const binding = { backend: "acp:antigravity", threadId: "hot-thread" };
    // Prime rule cache once, then assert repeated /status reads with cloned identical rule arrays
    // do zero JSON.stringify re-normalizations.
    expect(internal.contextUsageSummaryForBinding(binding, "gemini-4-neon"))
      .toBe("Context: 217,300 / 512,000 (42%)");
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      for (let i = 0; i < 40; i += 1) {
        expect(internal.contextUsageSummaryForBinding(binding, "gemini-4-neon"))
          .toBe("Context: 217,300 / 512,000 (42%)");
      }
      expect(stringifySpy).toHaveBeenCalledTimes(0);
    } finally {
      stringifySpy.mockRestore();
    }
  });
});
