import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_GEMINI_CACHE_TTL_MS,
  BUILTIN_AUTO_COMPACTION_RULES,
  CLAUDE_API_CACHE_TTL_MS,
  CLAUDE_IDLE_COMPACTION_LEAD_MS,
  CLAUDE_SUBSCRIPTION_CACHE_TTL_MS,
  DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
  DEFAULT_PRE_SLEEP_WARM_CACHE_WINDOW_MS,
  describeAutoCompactionModelPattern,
  effectiveAutoCompactionRules,
  matchAutoCompactionRule,
  measureContextWindowBudget,
  normalizeAutoCompactionRule,
  resolveAutoCompactionThreshold,
  resolveIdleAutoCompactionPolicy,
  resolvePreSleepWarmWindowMs,
  type ClaudePromptCacheTier,
  type DesktopAutoCompactionRule,
} from "../auto-compaction";

describe("auto-compaction rules", () => {
  it("gives Gemini 4 Neon on Antigravity a 409,600 trigger with no early compaction", () => {
    const rules = effectiveAutoCompactionRules(undefined);
    const threshold = resolveAutoCompactionThreshold({
      rules,
      backend: "acp:antigravity",
      model: "gemini-4-neon-high",
      reportedContextWindow: 1_048_576,
    });
    expect(threshold).toMatchObject({
      effectiveContextWindow: 512_000,
      reportedContextWindow: 1_048_576,
      compactAtPercent: 80,
      triggerTokens: 409_600,
      duringTurn: "steer",
    });
    expect(threshold?.preSleepTriggerTokens).toBeUndefined();
    expect(resolveIdleAutoCompactionPolicy({
      rules,
      backend: "acp:antigravity",
      model: "gemini-4-neon-high",
    })).toBeUndefined();
  });

  it("uses the reported Codex window without a built-in budget or trigger", () => {
    const rules = effectiveAutoCompactionRules(undefined);
    for (const model of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.4"]) {
      const params = { backend: "codex", model, reportedContextWindow: 1_000_000 };
      expect(resolveAutoCompactionThreshold({ rules, ...params })).toBeUndefined();
      const measured = measureContextWindowBudget({ ...params, usedTokens: 450_000 });
      expect(measured.effectiveContextWindow).toBe(params.reportedContextWindow);
      expect(measured.budget).toBeUndefined();
    }
  });

  it("leaves models no rule names alone", () => {
    expect(resolveAutoCompactionThreshold({
      rules: effectiveAutoCompactionRules(undefined),
      backend: "acp:antigravity",
      model: "claude-sonnet-5-5",
      reportedContextWindow: 1_000_000,
    })).toBeUndefined();
  });

  it("does not apply the Antigravity built-in default to other providers", () => {
    for (const backend of ["codex", "claude", "acp:gemini"]) {
      expect(resolveAutoCompactionThreshold({
        rules: effectiveAutoCompactionRules(undefined),
        backend,
        model: "gemini-4-neon-high",
        reportedContextWindow: 1_048_576,
      })).toBeUndefined();
    }
  });

  it("lets a saved rule with the default's key turn the default off", () => {
    const rules = effectiveAutoCompactionRules([{ provider: "acp:antigravity", model: "gemini-*", enabled: false }]);
    expect(rules).toHaveLength(BUILTIN_AUTO_COMPACTION_RULES.length);
    const gemini = rules.find((rule) => rule.provider === "acp:antigravity" && rule.model === "gemini-*");
    expect(gemini).toMatchObject({ source: "settings", overridesBuiltin: true, enabled: false });
    expect(resolveAutoCompactionThreshold({
      rules, backend: "acp:antigravity", model: "gemini-3-pro", reportedContextWindow: 1_000_000,
    })).toBeUndefined();
  });

  it("prefers a rule for this provider over one for every provider", () => {
    const rules = effectiveAutoCompactionRules([
      { provider: "*", model: "gpt-*", enabled: true, contextWindowTokens: 512_000 },
      { provider: "codex", model: "gpt-*", enabled: true, contextWindowTokens: 300_000 },
    ]);
    expect(resolveAutoCompactionThreshold({
      rules, backend: "codex", model: "gpt-5.4", reportedContextWindow: 1_048_576,
    })?.effectiveContextWindow).toBe(300_000);
    expect(resolveAutoCompactionThreshold({
      rules, backend: "acp:opencode", model: "gpt-5.4", reportedContextWindow: 1_048_576,
    })?.effectiveContextWindow).toBe(512_000);
  });

  it("drops out-of-range numbers instead of keeping a rule that cannot work", () => {
    expect(normalizeAutoCompactionRule({
      provider: "codex", model: "gpt-5", enabled: true, contextWindowTokens: 12, compactAtPercent: 99,
    })).toEqual({ provider: "codex", model: "gpt-5", enabled: true });
    expect(normalizeAutoCompactionRule({ provider: " ", model: "gpt-5" })).toBeUndefined();
  });

  it.each([
    ["gemini-*", "Gemini models"],
    ["gpt-6*", "GPT-6 models"],
    ["gpt-*", "GPT models"],
    ["claude-sonnet-5-5", "claude-sonnet-5-5"],
    ["*", "All models"],
  ])("names %s as %s", (pattern, label) => {
    expect(describeAutoCompactionModelPattern(pattern)).toBe(label);
  });

  const ruleArb: fc.Arbitrary<DesktopAutoCompactionRule> = fc.record({
    provider: fc.constantFrom("*", "codex", "claude", "acp:antigravity", "acp:gemini"),
    model: fc.constantFrom("*", "gemini-*", "gemini-4-*", "gemini-4-neon", "gpt-*", "gpt-5"),
    enabled: fc.boolean(),
    contextWindowTokens: fc.option(fc.integer({ min: 16_384, max: 2_000_000 }), { nil: undefined }),
    compactAtPercent: fc.option(fc.integer({ min: 50, max: 95 }), { nil: undefined }),
  }).map((rule) => normalizeAutoCompactionRule(rule)!);

  it("never raises a model's own window, and compacts inside the effective window", () => {
    fc.assert(fc.property(
      fc.array(ruleArb, { maxLength: 8 }),
      fc.constantFrom("codex", "claude", "acp:antigravity", "acp:gemini"),
      fc.constantFrom("gemini-4-neon", "gemini-3-pro", "gpt-5", "claude-sonnet-5-5"),
      fc.integer({ min: 1, max: 4_000_000 }),
      (saved, backend, model, reportedContextWindow) => {
        const threshold = resolveAutoCompactionThreshold({
          rules: effectiveAutoCompactionRules(saved), backend, model, reportedContextWindow,
        });
        if (!threshold) return;
        expect(threshold.effectiveContextWindow).toBeLessThanOrEqual(reportedContextWindow);
        expect(threshold.triggerTokens).toBeLessThanOrEqual(threshold.effectiveContextWindow);
        expect(threshold.preSleepTriggerTokens).toBeUndefined();
        expect(resolveIdleAutoCompactionPolicy({ rules: effectiveAutoCompactionRules(saved), backend, model })).toBeUndefined();
        expect(threshold.rearmTokens).toBeLessThanOrEqual(threshold.triggerTokens);
      },
    ));
  });

  it("matches the same rule whatever order the saved rules come in, when their keys differ", () => {
    fc.assert(fc.property(
      fc.uniqueArray(ruleArb, { maxLength: 8, selector: (rule) => `${rule.provider}|${rule.model}` }),
      fc.constantFrom("codex", "acp:antigravity", "acp:gemini"),
      fc.constantFrom("gemini-4-neon", "gpt-5"),
      (saved, backend, model) => {
        const forward = matchAutoCompactionRule(effectiveAutoCompactionRules(saved), { backend, model });
        const backward = matchAutoCompactionRule(effectiveAutoCompactionRules([...saved].reverse()), { backend, model });
        expect(backward && { provider: backward.provider, model: backward.model })
          .toEqual(forward && { provider: forward.provider, model: forward.model });
      },
    ));
  });

  it("never leaks built-in defaults onto providers they do not target regardless of saved rules", () => {
    const builtinProviders = new Set(BUILTIN_AUTO_COMPACTION_RULES.map((rule) => rule.provider));
    fc.assert(fc.property(
      fc.array(ruleArb, { maxLength: 8 }),
      fc.constantFrom("claude", "acp:gemini", "acp:opencode"),
      fc.constantFrom("gemini-4-neon", "gemini-3-pro", "gpt-6.2-sol", "gpt-5", "claude-sonnet-5-5"),
      (saved, backend, model) => {
        expect(builtinProviders.has(backend)).toBe(false);
        const matched = matchAutoCompactionRule(effectiveAutoCompactionRules(saved), { backend, model });
        if (!matched) return;
        expect(matched.source).not.toBe("builtin");
        expect(matched.overridesBuiltin).not.toBe(true);
      },
    ));
  });

  it("keeps the idle timer and wait trigger independent across providers", () => {
    const rule = { provider: "*", model: "*", enabled: true, idleMinTokens: 50_000 };
    const params = { backend: "acp:other", model: "test", reportedContextWindow: 200_000 };
    const timer = effectiveAutoCompactionRules([{ ...rule, idleBeforeCacheExpiry: true, idleCacheTtlMinutes: 5 }]);
    expect(resolveAutoCompactionThreshold({ ...params, rules: timer })?.preSleepTriggerTokens).toBeUndefined();
    expect(resolveIdleAutoCompactionPolicy({ ...params, rules: timer })?.minTokens).toBe(50_000);

    const wait = effectiveAutoCompactionRules([{ ...rule, preSleepMinTokens: 110_000 }]);
    expect(resolveAutoCompactionThreshold({ ...params, rules: wait })?.preSleepTriggerTokens).toBe(110_000);
    expect(resolveIdleAutoCompactionPolicy({ ...params, rules: wait })).toBeUndefined();
  });

  it("resolves opt-in Claude prompt-cache idle compaction to 1h for subscription and 5m for API, with 2m lead", () => {
    const rules = effectiveAutoCompactionRules([
      { provider: "claude", model: "*", enabled: true, idleBeforeCacheExpiry: true },
    ]);
    expect(resolveIdleAutoCompactionPolicy({
      rules,
      backend: "claude",
      model: "claude-sonnet-5-5",
      promptCacheTier: "subscription",
    })).toEqual({
      cacheTtlMs: CLAUDE_SUBSCRIPTION_CACHE_TTL_MS,
      leadMs: CLAUDE_IDLE_COMPACTION_LEAD_MS,
      minTokens: DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
      rule: rules.find((rule) => rule.provider === "claude"),
    });
    expect(resolveIdleAutoCompactionPolicy({
      rules,
      backend: "claude",
      model: "claude-sonnet-5-5",
      promptCacheTier: "api",
    })).toEqual({
      cacheTtlMs: CLAUDE_API_CACHE_TTL_MS,
      leadMs: CLAUDE_IDLE_COMPACTION_LEAD_MS,
      minTokens: DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
      rule: rules.find((rule) => rule.provider === "claude"),
    });
    // Without knowing the auth tier and with no explicit TTL override, do not guess.
    expect(resolveIdleAutoCompactionPolicy({
      rules,
      backend: "claude",
      model: "claude-sonnet-5-5",
    })).toBeUndefined();
  });

  it("resolves pre-sleep warm cache windows from known provider/rule TTLs and falls back to the conservative 5m default", () => {
    const defaultRules = effectiveAutoCompactionRules([]);
    expect(resolvePreSleepWarmWindowMs({
      rules: defaultRules,
      backend: "acp:antigravity",
      model: "gemini-4-neon-high",
    })).toBe(ANTIGRAVITY_GEMINI_CACHE_TTL_MS);
    expect(resolvePreSleepWarmWindowMs({
      rules: defaultRules,
      backend: "codex",
      model: "gpt-6.2-sol",
    })).toBeUndefined();
    expect(resolvePreSleepWarmWindowMs({
      rules: defaultRules,
      backend: "claude",
      model: "claude-sonnet-5-5",
    })).toBeUndefined();

    const claudeRules = effectiveAutoCompactionRules([
      { provider: "claude", model: "*", enabled: true },
    ]);
    expect(resolvePreSleepWarmWindowMs({
      rules: claudeRules,
      backend: "claude",
      model: "claude-sonnet-5-5",
      promptCacheTier: "subscription",
    })).toBe(CLAUDE_SUBSCRIPTION_CACHE_TTL_MS);
    expect(resolvePreSleepWarmWindowMs({
      rules: claudeRules,
      backend: "claude",
      model: "claude-sonnet-5-5",
      promptCacheTier: "api",
    })).toBe(CLAUDE_API_CACHE_TTL_MS);
    expect(resolvePreSleepWarmWindowMs({
      rules: claudeRules,
      backend: "claude",
      model: "claude-sonnet-5-5",
    })).toBe(DEFAULT_PRE_SLEEP_WARM_CACHE_WINDOW_MS);
  });

  it("keeps idle compaction opt-in and guarantees resolved leadMs is strictly inside cacheTtlMs", () => {
    const idleRuleArb: fc.Arbitrary<DesktopAutoCompactionRule> = fc.record({
      provider: fc.constantFrom("*", "claude", "codex"),
      model: fc.constantFrom("*", "claude-*", "claude-sonnet-5-5"),
      enabled: fc.boolean(),
      idleBeforeCacheExpiry: fc.boolean(),
      idleCacheTtlMinutes: fc.option(fc.integer({ min: 1, max: 180 }), { nil: undefined }),
      idleLeadMinutes: fc.option(fc.integer({ min: 1, max: 40 }), { nil: undefined }),
      idleMinTokens: fc.option(fc.integer({ min: 0, max: 200_000 }), { nil: undefined }),
    }).map((rule) => normalizeAutoCompactionRule(rule)!);

    fc.assert(fc.property(
      fc.array(idleRuleArb, { maxLength: 6 }),
      fc.constantFrom("claude", "codex"),
      fc.constantFrom("claude-sonnet-5-5", "gpt-5"),
      fc.option(fc.constantFrom<ClaudePromptCacheTier>("subscription", "api"), { nil: undefined }),
      (saved, backend, model, promptCacheTier) => {
        const rules = effectiveAutoCompactionRules(saved);
        const policy = resolveIdleAutoCompactionPolicy({ rules, backend, model, promptCacheTier });
        if (!policy) return;
        expect(policy.leadMs).toBeGreaterThan(0);
        expect(policy.leadMs).toBeLessThan(policy.cacheTtlMs);
        expect(policy.minTokens).toBeGreaterThanOrEqual(1_000);
        const matched = matchAutoCompactionRule(rules, { backend, model });
        expect(matched?.enabled).toBe(true);
        expect(matched?.idleBeforeCacheExpiry).toBe(true);
        expect(policy.rule).toBe(matched);
      },
    ));
  });

  it("measures effective window, percent, and budget consistently with resolveAutoCompactionThreshold", () => {
    fc.assert(fc.property(
      fc.array(ruleArb, { maxLength: 8, size: "max" }),
      fc.constantFrom("codex", "claude", "acp:antigravity", "acp:gemini"),
      fc.option(fc.constantFrom("gemini-4-neon", "gemini-4-neon-high", "gemini-3-pro", "gpt-5", "claude-sonnet-5-5"), { nil: undefined }),
      fc.integer({ min: 0, max: 2_000_000 }),
      fc.integer({ min: 1, max: 4_000_000 }),
      fc.boolean(),
      (saved, backend, model, usedTokens, reportedContextWindow, ownedElsewhere) => {
        const measured = measureContextWindowBudget({
          usedTokens,
          reportedContextWindow,
          savedRules: saved,
          backend,
          model,
          ownedElsewhere,
        });
        const expectedThreshold = ownedElsewhere
          ? undefined
          : resolveAutoCompactionThreshold({
              rules: effectiveAutoCompactionRules(saved),
              backend,
              model,
              reportedContextWindow,
            });
        expect(measured.reportedContextWindow).toBe(reportedContextWindow);
        expect(measured.effectiveContextWindow).toBe(
          expectedThreshold?.effectiveContextWindow ?? reportedContextWindow,
        );
        expect(measured.usedPercent).toBeGreaterThanOrEqual(0);
        expect(measured.usedPercent).toBeLessThanOrEqual(100);
        expect(measured.remainingPercent).toBeGreaterThanOrEqual(0);
        expect(measured.remainingPercent).toBeLessThanOrEqual(100);
        expect(measured.remainingTokens).toBe(
          Math.max(0, measured.effectiveContextWindow - usedTokens),
        );
        if (expectedThreshold) {
          expect(measured.budget).toEqual({
            reportedContextWindow,
            effectiveContextWindow: expectedThreshold.effectiveContextWindow,
            compactAtPercent: expectedThreshold.compactAtPercent,
            triggerTokens: expectedThreshold.triggerTokens,
            tokensToTrigger: Math.max(0, expectedThreshold.triggerTokens - usedTokens),
          });
        } else {
          expect(measured.budget).toBeUndefined();
        }
      },
    ));
  });
});
