/**
 * Auto-compaction rules: when PwrAgent compacts a thread for a model.
 *
 * A rule names a provider (a backend id such as `acp:antigravity`, or `*` for
 * every provider) and a model (an exact id, a family such as `gemini-*`, or
 * `*`). It gives a context budget and the percent of that budget where
 * PwrAgent compacts. The effective window is the smaller of the budget and the
 * window the model reports, so a budget never raises a model's own limit.
 *
 * Built-in rules ship enabled. A saved rule with the same provider and model
 * replaces a built-in one, which is how the operator edits or turns off a
 * default. Settings store saved rules only, as `[[models.auto_compaction]]`.
 */

export type AutoCompactionDuringTurn = "steer" | "wait";

/**
 * Prompt-cache TTL tier for providers whose cache expiry depends on billing:
 * Claude subscriptions keep caches warm for 1 hour; API billing keeps them
 * warm for 5 minutes.
 */
export type ClaudePromptCacheTier = "subscription" | "api";

export type IdleAutoCompactionPolicy = {
  /** Prompt-cache TTL window in milliseconds. */
  cacheTtlMs: number;
  /** Compact this many ms before the prompt cache expires while still warm. */
  leadMs: number;
  /** Minimum context fill in tokens required before idle compaction triggers. */
  minTokens: number;
};

export type DesktopAutoCompactionRule = {
  /** A backend id (`codex`, `claude`, `acp:<id>`) or `*` for every provider. */
  provider: string;
  /** An exact model id, a prefix ending in `*` (`gemini-*`), or `*`. */
  model: string;
  /** False keeps PwrAgent from compacting models this rule matches. */
  enabled: boolean;
  /** Effective window budget. Absent uses the window the model reports. */
  contextWindowTokens?: number;
  /** Percent of the effective window where PwrAgent compacts. */
  compactAtPercent?: number;
  /**
   * When the threshold is passed while a turn runs: steer `/compact` into it
   * (on a provider that can), or wait for the turn to end. Absent is steer.
   */
  duringTurn?: AutoCompactionDuringTurn;
  /**
   * Opt-in prompt-cache-aware idle compaction: compact a long-idle thread
   * shortly before its prompt cache expires while the cache is still warm.
   */
  idleBeforeCacheExpiry?: boolean;
  /** Optional prompt-cache TTL override in minutes. Absent infers Claude's tier. */
  idleCacheTtlMinutes?: number;
  /** Optional lead time before cache expiry in minutes. Absent uses 2 minutes. */
  idleLeadMinutes?: number;
  /** Optional minimum context tokens before idle compaction triggers. */
  idleMinTokens?: number;
};

export type AutoCompactionRuleSource = "builtin" | "settings";

export type EffectiveAutoCompactionRule = DesktopAutoCompactionRule & {
  source: AutoCompactionRuleSource;
  /** A saved rule that replaces a built-in one with the same key. */
  overridesBuiltin?: boolean;
};

export const AUTO_COMPACTION_ALL = "*";
export const MIN_AUTO_COMPACTION_WINDOW_TOKENS = 16_384;
export const MAX_AUTO_COMPACTION_WINDOW_TOKENS = 2_000_000;
export const MIN_AUTO_COMPACTION_PERCENT = 50;
export const MAX_AUTO_COMPACTION_PERCENT = 95;
export const DEFAULT_AUTO_COMPACTION_PERCENT = 80;
/**
 * A held thread re-arms once its fill falls below this share of the trigger,
 * so a compaction that leaves the context just under the trigger cannot
 * start another one on the next report.
 */
export const AUTO_COMPACTION_REARM_RATIO = 0.9;
/** Claude subscription (OAuth / Max / Pro) prompt-cache TTL: 1 hour. */
export const CLAUDE_SUBSCRIPTION_CACHE_TTL_MS = 60 * 60_000;
/** Claude API billing prompt-cache TTL: 5 minutes. */
export const CLAUDE_API_CACHE_TTL_MS = 5 * 60_000;
/** Gemini on Antigravity prompt-cache TTL cliff: 5 minutes. */
export const ANTIGRAVITY_GEMINI_CACHE_TTL_MS = 5 * 60_000;
/** Minimum context tokens before Antigravity Gemini idle cache-expiry compaction triggers. */
export const ANTIGRAVITY_GEMINI_IDLE_COMPACTION_MIN_TOKENS = 150_000;
/** OpenAI GPT-6 long-context 2x pricing cliff: 272,000 input tokens. */
export const CODEX_GPT6_LONG_CONTEXT_CLIFF_TOKENS = 272_000;
/** Default minimum context tokens before pre-sleep compaction triggers when registering a wait. */
export const DEFAULT_PRE_SLEEP_COMPACTION_MIN_TOKENS = 150_000;
/** Default warm prompt-cache window (ms) for idle pre-sleep compaction when a provider has no explicit TTL. */
export const DEFAULT_PRE_SLEEP_WARM_CACHE_WINDOW_MS = 5 * 60_000;
/** Maximum share of a rule's threshold trigger used for pre-sleep compaction. */
export const PRE_SLEEP_COMPACTION_TRIGGER_RATIO = 0.7;
/** Default lead time before prompt-cache expiry to compact while warm (2 minutes). */
export const CLAUDE_IDLE_COMPACTION_LEAD_MINUTES = 2;
export const CLAUDE_IDLE_COMPACTION_LEAD_MS = CLAUDE_IDLE_COMPACTION_LEAD_MINUTES * 60_000;
/** Default minimum context tokens before idle cache-expiry compaction triggers. */
export const DEFAULT_IDLE_COMPACTION_MIN_TOKENS = 50_000;
export const MIN_IDLE_CACHE_TTL_MINUTES = 3;
export const MAX_IDLE_CACHE_TTL_MINUTES = 1_440;
export const MIN_IDLE_COMPACTION_LEAD_MINUTES = 1;
export const MAX_IDLE_COMPACTION_LEAD_MINUTES = 30;
export const MIN_IDLE_COMPACTION_MIN_TOKENS = 1_000;

/**
 * Built-in auto-compaction defaults:
 * - Gemini models on Antigravity: 512k budget, compacting at 80% (409,600
 *   tokens), plus idle compaction before the 5-minute Gemini prompt-cache
 *   TTL cliff (3m idle while warm, minimum 150k tokens).
 * - GPT-6 models on Codex (`gpt-6*`): 272k budget, compacting at 80%
 *   (217,600 tokens) so threads compact before crossing the 272,000-token
 *   2x long-context pricing cliff or cold-resuming above it.
 */
export const BUILTIN_AUTO_COMPACTION_RULES: readonly DesktopAutoCompactionRule[] = [
  {
    provider: "acp:antigravity",
    model: "gemini-*",
    enabled: true,
    contextWindowTokens: 512_000,
    compactAtPercent: DEFAULT_AUTO_COMPACTION_PERCENT,
    idleBeforeCacheExpiry: true,
    idleCacheTtlMinutes: 5,
    idleLeadMinutes: CLAUDE_IDLE_COMPACTION_LEAD_MINUTES,
    idleMinTokens: ANTIGRAVITY_GEMINI_IDLE_COMPACTION_MIN_TOKENS,
  },
  {
    provider: "codex",
    model: "gpt-6*",
    enabled: true,
    contextWindowTokens: CODEX_GPT6_LONG_CONTEXT_CLIFF_TOKENS,
    compactAtPercent: DEFAULT_AUTO_COMPACTION_PERCENT,
  },
];

/** Default effective rules when no saved rules are configured. */
export const DEFAULT_EFFECTIVE_AUTO_COMPACTION_RULES: readonly EffectiveAutoCompactionRule[] =
  BUILTIN_AUTO_COMPACTION_RULES.map((rule) => ({ ...rule, source: "builtin" as const }));

export function autoCompactionRuleKey(rule: Pick<DesktopAutoCompactionRule, "provider" | "model">): string {
  return JSON.stringify([rule.provider, rule.model]);
}

/** Structural equality for saved rule lists without allocating or serializing. */
export function sameAutoCompactionRules(
  left: readonly DesktopAutoCompactionRule[] | undefined,
  right: readonly DesktopAutoCompactionRule[] | undefined,
): boolean {
  if (left === right) return true;
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const l = a[i]!;
    const r = b[i]!;
    if (
      l.provider !== r.provider
      || l.model !== r.model
      || l.enabled !== r.enabled
      || l.contextWindowTokens !== r.contextWindowTokens
      || l.compactAtPercent !== r.compactAtPercent
      || l.duringTurn !== r.duringTurn
      || l.idleBeforeCacheExpiry !== r.idleBeforeCacheExpiry
      || l.idleCacheTtlMinutes !== r.idleCacheTtlMinutes
      || l.idleLeadMinutes !== r.idleLeadMinutes
      || l.idleMinTokens !== r.idleMinTokens
    ) {
      return false;
    }
  }
  return true;
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function readWholeNumberInRange(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

/**
 * A saved rule as the config or a patch holds it, or undefined when it names
 * no provider or model. An out-of-range budget or percent is dropped, so the
 * rule falls back to the model's window or the default percent.
 */
export function normalizeAutoCompactionRule(
  value: Partial<Record<keyof DesktopAutoCompactionRule, unknown>> | undefined,
): DesktopAutoCompactionRule | undefined {
  const provider = readTrimmedString(value?.provider);
  const model = readTrimmedString(value?.model);
  if (!provider || !model) return undefined;
  const contextWindowTokens = readWholeNumberInRange(
    value?.contextWindowTokens,
    MIN_AUTO_COMPACTION_WINDOW_TOKENS,
    MAX_AUTO_COMPACTION_WINDOW_TOKENS,
  );
  const compactAtPercent = readWholeNumberInRange(
    value?.compactAtPercent,
    MIN_AUTO_COMPACTION_PERCENT,
    MAX_AUTO_COMPACTION_PERCENT,
  );
  const duringTurn = value?.duringTurn === "wait" || value?.duringTurn === "steer"
    ? value.duringTurn
    : undefined;
  const idleBeforeCacheExpiry = value?.idleBeforeCacheExpiry === true ? true : undefined;
  const idleCacheTtlMinutes = readWholeNumberInRange(
    value?.idleCacheTtlMinutes,
    MIN_IDLE_CACHE_TTL_MINUTES,
    MAX_IDLE_CACHE_TTL_MINUTES,
  );
  const rawIdleLeadMinutes = readWholeNumberInRange(
    value?.idleLeadMinutes,
    MIN_IDLE_COMPACTION_LEAD_MINUTES,
    MAX_IDLE_COMPACTION_LEAD_MINUTES,
  );
  const idleLeadMinutes = rawIdleLeadMinutes !== undefined
    && (idleCacheTtlMinutes === undefined || rawIdleLeadMinutes < idleCacheTtlMinutes)
    ? rawIdleLeadMinutes
    : undefined;
  const idleMinTokens = readWholeNumberInRange(
    value?.idleMinTokens,
    MIN_IDLE_COMPACTION_MIN_TOKENS,
    MAX_AUTO_COMPACTION_WINDOW_TOKENS,
  );
  return {
    provider,
    model,
    enabled: value?.enabled !== false,
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(compactAtPercent !== undefined ? { compactAtPercent } : {}),
    ...(duringTurn ? { duringTurn } : {}),
    ...(idleBeforeCacheExpiry ? { idleBeforeCacheExpiry } : {}),
    ...(idleCacheTtlMinutes !== undefined ? { idleCacheTtlMinutes } : {}),
    ...(idleLeadMinutes !== undefined ? { idleLeadMinutes } : {}),
    ...(idleMinTokens !== undefined ? { idleMinTokens } : {}),
  };
}

/** Saved rules, normalized, with the last of any duplicate key kept. */
export function normalizeAutoCompactionRules(
  values: readonly Partial<Record<keyof DesktopAutoCompactionRule, unknown>>[] | undefined,
): DesktopAutoCompactionRule[] {
  const byKey = new Map<string, DesktopAutoCompactionRule>();
  for (const value of values ?? []) {
    const rule = normalizeAutoCompactionRule(value);
    if (!rule) continue;
    const key = autoCompactionRuleKey(rule);
    byKey.delete(key);
    byKey.set(key, rule);
  }
  return [...byKey.values()];
}

/**
 * Built-in rules followed by saved ones. A saved rule with a built-in rule's
 * key takes that rule's place and is marked as its override.
 */
export function effectiveAutoCompactionRules(
  saved: readonly DesktopAutoCompactionRule[] | undefined,
): EffectiveAutoCompactionRule[] {
  if (!saved || saved.length === 0) {
    return BUILTIN_AUTO_COMPACTION_RULES.map((rule) => ({ ...rule, source: "builtin" }));
  }
  const savedByKey = new Map<string, DesktopAutoCompactionRule>();
  for (const value of saved) {
    const rule = normalizeAutoCompactionRule(value);
    if (!rule) continue;
    const key = autoCompactionRuleKey(rule);
    savedByKey.delete(key);
    savedByKey.set(key, rule);
  }
  const result: EffectiveAutoCompactionRule[] = [];
  for (const builtin of BUILTIN_AUTO_COMPACTION_RULES) {
    const key = autoCompactionRuleKey(builtin);
    const override = savedByKey.get(key);
    if (override) {
      result.push({ ...override, source: "settings", overridesBuiltin: true });
      savedByKey.delete(key);
    } else {
      result.push({ ...builtin, source: "builtin" });
    }
  }
  for (const rule of savedByKey.values()) {
    result.push({ ...rule, source: "settings" });
  }
  return result;
}

/**
 * How closely a pattern matches a value: -1 for no match, otherwise higher is
 * more specific. An exact match beats every prefix, a longer prefix beats a
 * shorter one, and `*` matches everything least specifically.
 */
export function autoCompactionPatternScore(pattern: string, value: string): number {
  const normalizedPattern = pattern.toLowerCase();
  const normalizedValue = value.toLowerCase();
  if (normalizedPattern === AUTO_COMPACTION_ALL) return 0;
  if (normalizedPattern.endsWith("*")) {
    const prefix = normalizedPattern.slice(0, -1);
    return normalizedValue.startsWith(prefix) ? 1 + prefix.length : -1;
  }
  return normalizedPattern === normalizedValue ? Number.MAX_SAFE_INTEGER : -1;
}

/**
 * The rule for one provider's model, or undefined when none matches. A rule
 * naming the provider beats one for every provider; within that, the more
 * specific model pattern wins, then the later rule.
 */
export function matchAutoCompactionRule<T extends DesktopAutoCompactionRule>(
  rules: readonly T[],
  target: { backend: string; model?: string },
): T | undefined {
  const model = target.model?.trim();
  if (!model) return undefined;
  let best: { rule: T; providerScore: number; modelScore: number } | undefined;
  for (const rule of rules) {
    const providerScore = rule.provider === AUTO_COMPACTION_ALL
      ? 0
      : rule.provider === target.backend ? 1 : -1;
    if (providerScore < 0) continue;
    const modelScore = autoCompactionPatternScore(rule.model, model);
    if (modelScore < 0) continue;
    if (
      !best
      || providerScore > best.providerScore
      || (providerScore === best.providerScore && modelScore >= best.modelScore)
    ) {
      best = { rule, providerScore, modelScore };
    }
  }
  return best?.rule;
}

export type AutoCompactionThreshold = {
  /** The smaller of the rule's budget and the reported window. */
  effectiveContextWindow: number;
  /** The window the provider reported. */
  reportedContextWindow: number;
  /** The rule's budget, when it sets one. */
  budgetTokens?: number;
  compactAtPercent: number;
  /** Fill at or above this compacts. */
  triggerTokens: number;
  /** Fill at or above this triggers pre-sleep compaction when going idle on a registered wait. */
  preSleepTriggerTokens: number;
  /** A held thread re-arms below this fill. */
  rearmTokens: number;
  duringTurn: AutoCompactionDuringTurn;
  rule: EffectiveAutoCompactionRule;
};

/**
 * The threshold for one thread's model, or undefined when no enabled rule
 * matches it or the reported window is not a positive number.
 */
export function resolveAutoCompactionThreshold(params: {
  rules: readonly EffectiveAutoCompactionRule[];
  backend: string;
  model?: string;
  reportedContextWindow: number;
}): AutoCompactionThreshold | undefined {
  const reported = params.reportedContextWindow;
  if (!Number.isFinite(reported) || reported <= 0) return undefined;
  const rule = matchAutoCompactionRule(params.rules, params);
  if (!rule?.enabled) return undefined;
  const budgetTokens = rule.contextWindowTokens;
  const effectiveContextWindow = Math.min(budgetTokens ?? reported, reported);
  const compactAtPercent = rule.compactAtPercent ?? DEFAULT_AUTO_COMPACTION_PERCENT;
  const triggerTokens = Math.floor((effectiveContextWindow * compactAtPercent) / 100);
  const preSleepTriggerTokens = rule.idleMinTokens !== undefined
    ? Math.min(rule.idleMinTokens, triggerTokens)
    : Math.min(
        DEFAULT_PRE_SLEEP_COMPACTION_MIN_TOKENS,
        Math.floor(triggerTokens * PRE_SLEEP_COMPACTION_TRIGGER_RATIO),
      );
  return {
    effectiveContextWindow,
    reportedContextWindow: reported,
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    compactAtPercent,
    triggerTokens,
    preSleepTriggerTokens,
    rearmTokens: Math.floor(triggerTokens * AUTO_COMPACTION_REARM_RATIO),
    duringTurn: rule.duringTurn ?? "steer",
    rule,
  };
}

export type ContextWindowBudgetSummary = {
  /** The window the provider reported. */
  reportedContextWindow: number;
  /** The smaller of the rule's budget and the reported window. */
  effectiveContextWindow: number;
  compactAtPercent: number;
  triggerTokens: number;
  /** Tokens left before PwrAgent compacts; 0 once past the trigger. */
  tokensToTrigger: number;
};

export type MeasuredContextWindow = {
  usedTokens: number;
  /** Effective window: the matched rule's budget (capped at reported) or the reported window. */
  effectiveContextWindow: number;
  reportedContextWindow: number;
  usedPercent: number;
  remainingTokens: number;
  remainingPercent: number;
  budget?: ContextWindowBudgetSummary;
};

/**
 * Measures a context-window reading against the thread's effective
 * auto-compaction budget. Every live surface (composer moon, sidebar thread
 * card, messaging status) calls this so percentages, limits, and compaction
 * thresholds stay consistent with `resolveAutoCompactionThreshold`.
 *
 * Threads owned by another instance (`ownedElsewhere`) keep their reported
 * window because the owning instance compacts by its own rules.
 */
export function measureContextWindowBudget(params: {
  usedTokens: number;
  reportedContextWindow: number;
  /** Pre-resolved rules (avoids re-normalizing on hot event paths). */
  effectiveRules?: readonly EffectiveAutoCompactionRule[];
  savedRules?: readonly DesktopAutoCompactionRule[] | undefined;
  backend?: string;
  model?: string;
  ownedElsewhere?: boolean;
}): MeasuredContextWindow {
  const used = Number.isFinite(params.usedTokens) ? Math.max(0, params.usedTokens) : 0;
  const reported = params.reportedContextWindow;
  const threshold = params.backend && !params.ownedElsewhere
    ? resolveAutoCompactionThreshold({
        rules: params.effectiveRules
          ?? (params.savedRules && params.savedRules.length > 0
            ? effectiveAutoCompactionRules(params.savedRules)
            : DEFAULT_EFFECTIVE_AUTO_COMPACTION_RULES),
        backend: params.backend,
        model: params.model,
        reportedContextWindow: reported,
      })
    : undefined;
  const effective = threshold?.effectiveContextWindow ?? reported;
  const remainingTokens = Number.isFinite(effective) ? Math.max(0, effective - used) : 0;
  const usedPercent = Number.isFinite(effective) && effective > 0
    ? Math.max(0, Math.min(100, (used / effective) * 100))
    : 0;
  const remainingPercent = Number.isFinite(effective) && effective > 0
    ? Math.max(0, Math.min(100, (remainingTokens / effective) * 100))
    : 0;
  return {
    usedTokens: used,
    effectiveContextWindow: effective,
    reportedContextWindow: reported,
    usedPercent,
    remainingTokens,
    remainingPercent,
    ...(threshold
      ? {
          budget: {
            reportedContextWindow: threshold.reportedContextWindow,
            effectiveContextWindow: effective,
            compactAtPercent: threshold.compactAtPercent,
            triggerTokens: threshold.triggerTokens,
            tokensToTrigger: Math.max(0, threshold.triggerTokens - used),
          },
        }
      : {}),
  };
}

export function resolveClaudePromptCacheTtlMs(tier: ClaudePromptCacheTier): number {
  return tier === "subscription" ? CLAUDE_SUBSCRIPTION_CACHE_TTL_MS : CLAUDE_API_CACHE_TTL_MS;
}

function isAntigravityGeminiModel(model: string | undefined): boolean {
  return typeof model === "string" && /^gemini-/iu.test(model.trim());
}

function resolveKnownPromptCacheTtlMs(params: {
  rule: DesktopAutoCompactionRule;
  backend: string;
  model?: string;
  promptCacheTier?: ClaudePromptCacheTier;
}): number | undefined {
  const { rule, backend, model, promptCacheTier } = params;
  return rule.idleCacheTtlMinutes !== undefined
    ? rule.idleCacheTtlMinutes * 60_000
    : backend === "claude" && promptCacheTier
      ? resolveClaudePromptCacheTtlMs(promptCacheTier)
      : backend === "acp:antigravity" && isAntigravityGeminiModel(model)
        ? ANTIGRAVITY_GEMINI_CACHE_TTL_MS
        : undefined;
}

/**
 * Resolves the prompt-cache-aware idle compaction policy for one thread, or
 * undefined when the matching rule does not enable it, the cache TTL cannot
 * be determined safely, or the lead window does not fit inside TTL.
 */
export function resolveIdleAutoCompactionPolicy(params: {
  rules: readonly EffectiveAutoCompactionRule[];
  backend: string;
  model?: string;
  promptCacheTier?: ClaudePromptCacheTier;
}): IdleAutoCompactionPolicy | undefined {
  const rule = matchAutoCompactionRule(params.rules, params);
  if (!rule?.enabled || !rule.idleBeforeCacheExpiry) return undefined;
  const cacheTtlMs = resolveKnownPromptCacheTtlMs({
    rule,
    backend: params.backend,
    model: params.model,
    promptCacheTier: params.promptCacheTier,
  });
  if (cacheTtlMs === undefined || !Number.isFinite(cacheTtlMs) || cacheTtlMs <= 0) return undefined;
  const leadMs = (rule.idleLeadMinutes ?? CLAUDE_IDLE_COMPACTION_LEAD_MINUTES) * 60_000;
  if (!Number.isFinite(leadMs) || leadMs <= 0 || leadMs >= cacheTtlMs) return undefined;
  const minTokens = rule.idleMinTokens ?? DEFAULT_IDLE_COMPACTION_MIN_TOKENS;
  return { cacheTtlMs, leadMs, minTokens };
}

/**
 * Resolves the warm prompt-cache window (ms) for idle pre-sleep compaction.
 * Uses the rule's configured TTL or provider cache TTL when known, falling back
 * to `DEFAULT_PRE_SLEEP_WARM_CACHE_WINDOW_MS` so cold idle threads never fire
 * pre-sleep compaction long after their last completed turn.
 */
export function resolvePreSleepWarmWindowMs(params: {
  rules: readonly EffectiveAutoCompactionRule[];
  backend: string;
  model?: string;
  promptCacheTier?: ClaudePromptCacheTier;
}): number | undefined {
  const rule = matchAutoCompactionRule(params.rules, params);
  if (!rule?.enabled) return undefined;
  const knownTtlMs = resolveKnownPromptCacheTtlMs({
    rule,
    backend: params.backend,
    model: params.model,
    promptCacheTier: params.promptCacheTier,
  });
  if (knownTtlMs !== undefined && Number.isFinite(knownTtlMs) && knownTtlMs > 0) {
    return knownTtlMs;
  }
  return DEFAULT_PRE_SLEEP_WARM_CACHE_WINDOW_MS;
}

/** `gemini-*` reads "Gemini models"; `gpt-6*` reads "GPT-6 models"; an exact id reads as itself. */
export function describeAutoCompactionModelPattern(model: string): string {
  if (model === AUTO_COMPACTION_ALL) return "All models";
  if (!model.endsWith("*")) return model;
  const family = model.slice(0, -1).replace(/[-_.\s]+$/u, "");
  if (!family) return "All models";
  if (/^gpt(?:-|$)/iu.test(family)) {
    return `${family.replace(/^gpt/iu, "GPT")} models`;
  }
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} models`;
}
