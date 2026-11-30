import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  effectiveAutoCompactionRules,
  normalizeAutoCompactionRule,
  resolveAutoCompactionThreshold,
  type DesktopAutoCompactionRule,
} from "@pwragent/shared/auto-compaction";
import { formatMessagingContextWindowLabel } from "../messaging/core/messaging-controller";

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
});
