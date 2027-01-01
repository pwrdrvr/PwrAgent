import type { BackendSummary } from "./contracts/backend";

/** Which setting supplied a daily limit. The lowest one is enforced. */
export type FactoryDailyLimitSource = "setup" | "repository" | "machine" | "fleet" | "default";

/**
 * How Factory limits coding turns (investigation, review, repair, eligible fallback) for a project.
 * `"capped"` (default) reserves `turnMaxUsd` against the daily dollar budget.
 * `"unlimited"` is an explicit, reversible, operator-approved option that disables the Factory
 * dollar budget for verified subscription-covered coding turns only.
 */
export const FACTORY_CODING_BUDGET_MODES = ["capped", "unlimited"] as const;
export type FactoryCodingBudgetMode = (typeof FACTORY_CODING_BUDGET_MODES)[number];

export function resolveFactoryCodingBudgetMode(
  automation?: { codingBudgetMode?: FactoryCodingBudgetMode },
): FactoryCodingBudgetMode {
  return automation?.codingBudgetMode === "unlimited" ? "unlimited" : "capped";
}

export interface FactoryDailyLimit {
  source: FactoryDailyLimitSource;
  usd: number;
}

/**
 * Explicit daily dollar limit configured above Project setup (repository policy, machine config,
 * or fleet share). PwrAgent's built-in default is not an explicit higher-level constraint.
 */
export function explicitHigherLevelDailyLimit(
  limits: readonly FactoryDailyLimit[],
): FactoryDailyLimit | undefined {
  return effectiveFactoryDailyLimit(limits.filter((limit) => limit.source !== "setup" && limit.source !== "default"));
}

export type FactorySubscriptionEligibility =
  | { eligible: true; plan: string; disclosure?: string }
  | { eligible: false; reason: string; quotaOnly?: true };

/** Paid extra-usage (overage) state observed from Claude's usage control probe. */
export interface FactoryClaudeExtraUsage {
  enabled: boolean;
  usedCredits?: number | null;
  usedPercent?: number | null;
}

const METERED_OR_UNKNOWN_PLAN = /(?:^|[^a-z0-9])(api|api[_ -]?key|api[_ -]?billing|payg|pay[_ -]?as[_ -]?you[_ -]?go|metered|overage|extra[_ -]?usage|credit|credits|usage[_ -]?based|vertex|bedrock|foundry|gcp|cloud[_ -]?billing|unknown)(?:$|[^a-z0-9])/i;
const CODEX_SUBSCRIPTION_PLAN = /^(plus|pro|team|business|edu|enterprise|go)$/i;
const CLAUDE_SUBSCRIPTION_PLAN = /^(pro|max(?:[_ -]?\d+x)?|team|enterprise)$/i;
const ACP_SUBSCRIPTION_PLAN = /^(pro|max(?:[_ -]?\d+x)?|ultra|plus|team|business|enterprise|supergrok|heavy|ai[_ -]?pro|ai[_ -]?ultra|google[_ -]?ai[_ -]?pro|google[_ -]?ai[_ -]?ultra|workspace[_ -]?team|gemini[_ -]?enterprise|standard|subscription|coding[_ -]?plan)$/i;

type SubscriptionBackend = Pick<BackendSummary, "kind" | "available" | "discoveryPending" | "account" | "rateLimits" | "claude"> & {
  codexOpenAiProviderEnabled?: boolean;
  claudeExtraUsage?: FactoryClaudeExtraUsage;
};

function subscriptionPlan(backend: SubscriptionBackend): FactorySubscriptionEligibility {
  if (!backend.available || backend.discoveryPending || backend.codexOpenAiProviderEnabled === false) {
    return { eligible: false, reason: "Provider is unavailable or still discovering models." };
  }
  if (backend.kind === "acp:opencode") {
    return { eligible: false, reason: "OpenCode uses configured API keys or local endpoints, not a verified coding subscription." };
  }
  const account = backend.account;
  const accountId = account?.accountId?.trim();
  const planType = account?.planType?.trim();
  if (!account || !accountId || !planType) {
    return { eligible: false, reason: "Account identity and subscription plan are unverified." };
  }
  // Codex reports the provider's auth requirement even after ChatGPT sign-in.
  // Only a typed ChatGPT account with a workspace and recognized plan qualifies.
  if (account.type === "apiKey" || (account.requiresOpenaiAuth === true
    && !(backend.kind === "codex" && account.type === "chatgpt"))) {
    return { eligible: false, reason: "API-key accounts are metered and cannot disable the coding dollar limit." };
  }
  if (backend.kind === "codex" && account.type !== "chatgpt") {
    return { eligible: false, reason: "Codex unlimited coding requires a verified ChatGPT subscription account." };
  }
  if (backend.kind === "claude" && backend.claude
    && (backend.claude.authMethod !== "claude-account" || backend.claude.authStatus !== "signed-in")) {
    return { eligible: false, reason: "Claude unlimited coding requires a signed-in first-party Claude subscription." };
  }
  if (METERED_OR_UNKNOWN_PLAN.test(planType)) {
    return { eligible: false, reason: `Plan “${planType}” is metered or not a fixed coding subscription.` };
  }
  const recognized = backend.kind === "codex" ? CODEX_SUBSCRIPTION_PLAN.test(planType)
    : backend.kind === "claude" ? CLAUDE_SUBSCRIPTION_PLAN.test(planType)
      : backend.kind.startsWith("acp:") && ACP_SUBSCRIPTION_PLAN.test(planType);
  if (!recognized) {
    return { eligible: false, reason: `Plan “${planType}” is not a verified fixed-tier coding subscription.` };
  }
  return { eligible: true, plan: planType };
}

function quotaScope(kind: BackendSummary["kind"], id: string, label?: string): string | undefined {
  // Claude normalizes both the streamed and named Fable allowance to this ID.
  if (kind === "claude" && id === "seven_day_overage_included") return "fable";
  if (id.startsWith("model_scoped:")) return id.slice("model_scoped:".length).trim() || undefined;
  if (kind === "claude") return /^seven_day_(opus|sonnet|haiku|fable)$/.exec(id)?.[1];
  if (kind === "codex") {
    // The protocol can pair an opaque bucket ID with a public model slug.
    const slug = id.startsWith("codex_") ? label?.trim().toLowerCase() : id;
    if (slug && /^(?:gpt-|o[134](?:-|$))/.test(slug)) return slug;
  }
  // Unknown limits, including shared app limits, must not be ignored.
  return undefined;
}

/** Index a single owner observation once, even when checking every alternative. */
export function factorySubscriptionClassifier(backend: SubscriptionBackend): (model?: string) => FactorySubscriptionEligibility {
  const plan = subscriptionPlan(backend);
  if (!plan.eligible) return () => plan;
  const extra = backend.kind === "claude" ? backend.claudeExtraUsage : undefined;
  if (backend.kind === "claude" && !extra) {
    return () => ({ eligible: false, reason: "Claude extra usage is unverified. Wait for an updated usage reading or use capped coding." });
  }
  const readings = extra?.enabled ? [extra.usedCredits, extra.usedPercent].filter(value => value != null) : [];
  let overage = extra?.enabled === true;
  let paidOrUnknown = overage && (!readings.length || readings.some(value => value !== 0));
  let credits = false;
  // Each scope must have remaining quota in every reported window.
  const remaining = new Map<string, boolean>();
  for (const row of backend.rateLimits ?? []) {
    const id = row.limitId?.trim().toLowerCase() ?? "";
    const key = row.windowKey?.trim().toLowerCase();
    const name = row.name.trim().toLowerCase();
    if (name === "overage" || name === "extra usage" || id === "overage" || id === "extra_usage"
      || key === "overage" || key === "extra_usage") {
      overage = true;
      paidOrUnknown ||= row.usedPercent !== 0;
    } else if (key === "credits" || id === "credits" || name === "credits") {
      credits ||= row.hasCredits === true && row.unlimited !== true;
    } else if (!row.expires) {
      const scope = quotaScope(backend.kind, id, row.limitName) ?? "";
      const used = row.usedPercent;
      remaining.set(scope, remaining.get(scope) !== false && used !== undefined && used >= 0 && used < 100 && Number.isFinite(used));
    }
  }
  return model => {
    const selected = model?.trim().toLowerCase().replace(/\[[^\]]+\]$/, "");
    let available = remaining.get("");
    if (selected) {
      // Consult the exact model and its family without scanning all buckets
      // for every candidate in a large catalog.
      const family = backend.kind === "claude" ? /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-|$)/.exec(selected)?.[1] : undefined;
      for (const scope of [selected, family]) {
        if (scope && remaining.has(scope)) available = available !== false && remaining.get(scope);
      }
    } else {
      // Without a selection only shared windows can establish coverage.
      for (const hasQuota of remaining.values()) if (!hasQuota) available = false;
    }
    if (paidOrUnknown) {
      return { eligible: false, reason: "Paid extra usage or overage may be billed; unlimited coding covers only included subscription quota." };
    }
    if (!available && (overage || credits || backend.kind === "codex" || backend.kind === "claude")) {
      return { eligible: false, quotaOnly: true,
        reason: "Included subscription quota is exhausted or unverified. Wait for an updated usage reading or use capped coding." };
    }
    if (!overage && !credits) return plan;
    const source = overage ? "Extra usage is" : "Paid credits are";
    return { ...plan, disclosure: source + " available. Factory holds new turns when included quota runs out. A running turn can still use paid credits." };
  };
}

export function classifyFactoryCodingSubscription(backend: SubscriptionBackend, model?: string): FactorySubscriptionEligibility {
  return factorySubscriptionClassifier(backend)(model);
}

/**
 * What Factory has committed for one project in one UTC day. Work that Factory
 * did not start, such as an operator's thread linked to a PR, is never here.
 */
export interface FactoryDayCost {
  /** UTC date, `YYYY-MM-DD`. */
  day: string;
  /** Confirmed launch charges plus list-price estimates of Autopilot work. */
  spentUsd: number;
  /** Launch reservations with no confirmed charge yet. They count in full. */
  heldUsd: number;
  /** Everything a cap compares: `spentUsd + heldUsd`. */
  usedUsd: number;
}

export interface FactoryDayBudget extends FactoryDayCost {
  limitUsd: number;
  remainingUsd: number;
  limits: FactoryDailyLimit[];
}

export const factoryDailyLimitSources: Record<FactoryDailyLimitSource, string> = {
  setup: "Project setup",
  repository: "repository policy",
  machine: "this machine",
  fleet: "the fleet share",
  default: "PwrAgent’s default",
};

const raiseLimit: Record<Exclude<FactoryDailyLimitSource, "setup">, string> = {
  repository: "Change autopilot.daily_spend_usd in .pwragent/FACTORY.md to raise it.",
  machine: "Change this project’s daily_spend_usd in this machine’s config.toml to raise it.",
  fleet: "Change the project’s budget in Machines to raise it.",
  default: "Set autopilot.daily_spend_usd in .pwragent/FACTORY.md to raise it.",
};

const usd = (value: number) => "$" + value.toFixed(2);

/** The limit in force. Later entries win a tie only when they are lower. */
export function effectiveFactoryDailyLimit(limits: readonly FactoryDailyLimit[]): FactoryDailyLimit | undefined {
  return limits.reduce<FactoryDailyLimit | undefined>(
    (lowest, limit) => !lowest || limit.usd < lowest.usd
      || (limit.usd === lowest.usd && lowest.source === "setup" && limit.source !== "setup")
      ? limit : lowest,
    undefined,
  );
}

/**
 * The longest note a workflow run keeps. A hold reason is written to fit, so
 * its advice is never cut off.
 */
export const FACTORY_RUN_NOTE_MAX_LENGTH = 160;

/** The amounts the ledger compared when it refused a request. Nothing was reserved or sent. */
export interface FactoryDailyLimitRefusal {
  /** What the request would have reserved. */
  needUsd: number;
  /** What was left of the limit, after every charge and every reservation still held. */
  remainingUsd: number;
  limitUsd: number;
  /** The setting that supplied the limit. Absent when it is not known to be the one compared. */
  source?: FactoryDailyLimitSource;
}

/** What raises each limit, as the end of a sentence. */
export const raiseHeldLimit: Record<FactoryDailyLimitSource, string> = {
  setup: "raise the daily limit in Project setup",
  repository: "raise autopilot.daily_spend_usd in .pwragent/FACTORY.md",
  machine: "raise daily_spend_usd in this machine’s config.toml",
  fleet: "raise the project’s budget in Machines",
  default: "set autopilot.daily_spend_usd in .pwragent/FACTORY.md",
};

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** A shortfall never reads as enough: what is needed rounds up and what is left rounds down. */
export const factoryBudgetCents = (value: number, round: (value: number) => number) => usd(round(Math.round(value * 1_000_000) / 10_000) / 100);

/**
 * Why a request was refused and what admits it, within `FACTORY_RUN_NOTE_MAX_LENGTH`.
 * The amounts come first. Advice that does not fit is left out whole, last part first.
 * `waits` is false when one request exceeds the whole limit, so a new day changes nothing.
 */
export function factoryDailyLimitRefusalReason(refusal: FactoryDailyLimitRefusal, waits: boolean, then = ""): string {
  const { source } = refusal;
  const from = source ? ` (${factoryDailyLimitSources[source]})` : "";
  const need = factoryBudgetCents(refusal.needUsd, Math.ceil);
  const limit = factoryBudgetCents(refusal.limitUsd, Math.floor);
  const action = source ? raiseHeldLimit[source] : "raise the daily limit";
  const amounts = waits
    ? `Needs ${need}; ${factoryBudgetCents(refusal.remainingUsd, Math.floor)} left of ${limit}${from}.`
    : `One turn needs ${need}, over the ${limit} daily limit${from}.`;
  const advice = (suffix: string) => waits
    ? `${amounts} Held until 00:00 UTC, or ${action}${suffix}.`
    : `${amounts} ${sentence(action)}${suffix}.`;
  return [advice(then), advice("")].find((text) => text.length <= FACTORY_RUN_NOTE_MAX_LENGTH)
    ?? (waits ? `${amounts} Held until 00:00 UTC.` : amounts);
}

/** What a stored refusal compared, read back from the note that `factoryDailyLimitRefusalReason` wrote. */
export interface FactoryRecordedRefusal {
  needUsd?: number;
  /** The comparison alone, in the past tense. The advice in the note belonged to that moment and is left out. */
  text: string;
}

/** A note is free text, so only a limit's own name is read back from it. */
const recordedSource = (from = "") => Object.values(factoryDailyLimitSources).some((name) => from === ` (${name})`) ? from : "";
const refusedWaiting = /^Needs \$(\d+\.\d\d); \$(\d+\.\d\d) left of \$(\d+\.\d\d)( \([^)]*\))?\./u;
const refusedTurn = /^One turn needs \$(\d+\.\d\d), over the \$(\d+\.\d\d) daily limit( \([^)]*\))?\./u;

/**
 * Undefined for a note that is not a dollar refusal, such as an operator's pause
 * or a daily count limit. A run keeps only this text, so holds from before this
 * reading existed are recognized too.
 */
export function readFactoryDailyLimitRefusal(note: string | undefined): FactoryRecordedRefusal | undefined {
  if (!note) return undefined;
  const waiting = refusedWaiting.exec(note);
  if (waiting) {
    const [, need, left, limit, from] = waiting;
    return { needUsd: Number(need), text: `needed $${need} with $${left} left of $${limit}${recordedSource(from)}` };
  }
  const turn = refusedTurn.exec(note);
  if (turn) {
    const [, need, limit, from] = turn;
    return { needUsd: Number(need), text: `one turn needed $${need}, over the $${limit} daily limit${recordedSource(from)}` };
  }
  // Refusals without amounts, as earlier versions wrote all of them.
  return note.startsWith("Factory daily budget exceeded") ? { text: "the daily budget was exceeded" } : undefined;
}

/** How the limit in force divides into coding turns, for setup and queue readback. */
export interface FactoryBudgetOutlook {
  /** UTC date, `YYYY-MM-DD`. */
  day: string;
  limitUsd: number;
  /** The setting that supplied `limitUsd`. */
  limitSource?: FactoryDailyLimitSource;
  /** Confirmed charges and list-price estimates. These are final for the day. */
  chargedUsd: number;
  /** Reservations with no confirmed charge. They count in full until one is confirmed. */
  heldUsd: number;
  remainingUsd: number;
  /** Saved coding budget mode for this project (`"capped"` default or `"unlimited"` opt-in). */
  codingBudgetMode?: FactoryCodingBudgetMode;
  /** True only when subscription unlimited mode is actively disabling the coding dollar cap. */
  codingDollarLimitDisabled?: boolean;
  /** Explains disabled coding dollar limits, holds on unlimited mode, and remaining non-dollar safeguards. */
  codingBudgetNote?: string;
  /** What the next coding turn reserves. Absent until the per-turn maximum is confirmed, or while coding dollar limits are disabled. */
  nextReservationUsd?: number;
  /** Whole coding turns that still fit today. Absent with the reservation, when a turn reserves $0, or when coding dollar limits are disabled. */
  fullTurnsLeft?: number;
  /** Whole coding turns that fit in a day with nothing used. */
  fullTurnsPerDay?: number;
  /** When the next UTC day starts and the budget is whole again. */
  resetsAt: string;
  summary: string;
}

/** Whole turns of `turnUsd` within `budgetUsd`, compared in micros as the ledger does. */
function fullTurns(budgetUsd: number, turnUsd: number): number {
  return Math.floor(Math.round(budgetUsd * 1_000_000) / Math.round(turnUsd * 1_000_000));
}

const turns = (count: number) => `${count} full ${count === 1 ? "turn" : "turns"}`;

export function factoryBudgetOutlook(
  budget: FactoryDayBudget,
  turnMaxUsd?: number,
  options?: { codingBudgetMode?: FactoryCodingBudgetMode; codingBudgetHoldReason?: string },
): FactoryBudgetOutlook {
  const source = effectiveFactoryDailyLimit(budget.limits)?.source;
  const mode = options?.codingBudgetMode;
  const holdReason = options?.codingBudgetHoldReason
    ?? (mode === "unlimited" && !(budget.limitUsd > 0)
      ? "Daily limit is $0. Set a positive daily budget for metered calls or resume spending."
      : undefined);
  const unlimitedActive = mode === "unlimited" && !holdReason;
  const known = !unlimitedActive && turnMaxUsd !== undefined && Number.isFinite(turnMaxUsd) && turnMaxUsd >= 0;
  // A turn with a $0 maximum reserves nothing, so no number of them reaches the limit.
  const reserves = known && turnMaxUsd > 0 ? turnMaxUsd : undefined;
  const left = reserves === undefined ? undefined : fullTurns(budget.remainingUsd, reserves);
  const perDay = reserves === undefined ? undefined : fullTurns(budget.limitUsd, reserves);
  const resetsAt = new Date(Date.parse(budget.day + "T00:00:00Z") + 86_400_000).toISOString();
  const held = budget.heldUsd > 0
    ? `${usd(budget.heldUsd)} held for started turns with no final charge`
    : "nothing held";
  const codingBudgetNote = unlimitedActive
    ? "Factory dollar limit is disabled for eligible subscription coding turns. Metered calls (Jev, OpenAI Decisions) still use the daily limit; non-dollar ceilings (24 threads/day, 8 coding turns/thread/day, 8 decisions/thread/day) and provider account limits still apply."
    : mode === "unlimited" && holdReason
      ? `Subscription unlimited coding is held: ${holdReason}`
      : undefined;
  return {
    day: budget.day,
    limitUsd: budget.limitUsd,
    ...(source ? { limitSource: source } : {}),
    chargedUsd: budget.spentUsd,
    heldUsd: budget.heldUsd,
    remainingUsd: budget.remainingUsd,
    ...(mode ? { codingBudgetMode: mode, codingDollarLimitDisabled: unlimitedActive } : {}),
    ...(codingBudgetNote ? { codingBudgetNote } : {}),
    ...(unlimitedActive ? {} : reserves === undefined ? known ? { nextReservationUsd: 0 } : {}
      : { nextReservationUsd: reserves, fullTurnsLeft: left, fullTurnsPerDay: perDay }),
    resetsAt,
    summary: unlimitedActive
      ? `Subscription coding dollar limit is disabled (non-dollar ceilings and provider limits still apply). Metered calls: ${usd(budget.remainingUsd)} left of ${usd(budget.limitUsd)} today`
        + (source ? `, set by ${factoryDailyLimitSources[source]}` : "")
        + `: ${usd(budget.spentUsd)} charged, ${held}. Resets at 00:00 UTC.`
      : `${usd(budget.remainingUsd)} left of ${usd(budget.limitUsd)} today`
        + (source ? `, set by ${factoryDailyLimitSources[source]}` : "")
        + `: ${usd(budget.spentUsd)} charged, ${held}. `
        + (codingBudgetNote
          ? `${codingBudgetNote} `
          : reserves === undefined
            ? known
              ? budget.limitUsd > 0
                ? "A coding turn reserves $0.00, so the limit holds none back. "
                : "The $0.00 daily limit stops coding turns until it is raised. "
              : "No coding turn is reserved until Project setup has a daily limit and a confirmed per-turn maximum. "
            : `Each coding turn reserves ${usd(reserves)}: ${turns(left!)} left today, ${turns(perDay!)} in a whole day. `)
        + "Resets at 00:00 UTC.",
  };
}

/**
 * Says when the limit in force cannot pay for the coding turns one branch
 * needs in a day. Undefined when it can, when coding dollar limits are disabled,
 * or when the turn maximum is unknown.
 */
export function factoryDailyTurnsNote(
  limitUsd: number,
  turnMaxUsd: number | undefined,
  turnsNeeded: number,
  codingBudgetMode?: FactoryCodingBudgetMode,
): string | undefined {
  if (codingBudgetMode === "unlimited") return undefined;
  if (turnMaxUsd === undefined || !Number.isFinite(turnMaxUsd) || !(turnMaxUsd > 0) || !(limitUsd > 0)) return undefined;
  const perDay = fullTurns(limitUsd, turnMaxUsd);
  if (perDay >= turnsNeeded) return undefined;
  return `${usd(limitUsd)} a day pays for ${turns(perDay)} of ${usd(turnMaxUsd)}. `
    + (perDay === 0 ? "No coding turn can start until the limit covers one."
      : `One branch needs at least ${turnsNeeded}, so it cannot finish in one day.`);
}

/** Why the amount in Project setup is not the amount enforced. Undefined when it is. */
export function factoryDailyLimitNote(
  limits: readonly FactoryDailyLimit[],
  codingBudgetMode?: FactoryCodingBudgetMode,
): string | undefined {
  const setup = limits.find((limit) => limit.source === "setup");
  const effective = effectiveFactoryDailyLimit(limits);
  if (!setup || !effective || effective.source === "setup" || effective.usd >= setup.usd) return undefined;
  if (codingBudgetMode === "unlimited" && effective.source === "default") {
    return `Project setup allows ${usd(setup.usd)} for metered calls, and ${factoryDailyLimitSources[effective.source]} caps metered calls at ${usd(effective.usd)}. Eligible subscription coding turns are not limited by this dollar cap.`;
  }
  return `Project setup allows ${usd(setup.usd)}, but ${factoryDailyLimitSources[effective.source]} stops at ${usd(effective.usd)}. `
    + raiseLimit[effective.source];
}
