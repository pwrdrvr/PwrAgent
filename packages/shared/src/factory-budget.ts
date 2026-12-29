/** Which setting supplied a daily limit. The lowest one is enforced. */
export type FactoryDailyLimitSource = "setup" | "repository" | "machine" | "fleet" | "default";

export interface FactoryDailyLimit {
  source: FactoryDailyLimitSource;
  usd: number;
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

const raiseHeldLimit: Record<FactoryDailyLimitSource, string> = {
  setup: "raise the daily limit in Project setup",
  repository: "raise autopilot.daily_spend_usd in .pwragent/FACTORY.md",
  machine: "raise daily_spend_usd in this machine’s config.toml",
  fleet: "raise the project’s budget in Machines",
  default: "set autopilot.daily_spend_usd in .pwragent/FACTORY.md",
};

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** A shortfall never reads as enough: what is needed rounds up and what is left rounds down. */
const cents = (value: number, round: (value: number) => number) => usd(round(Math.round(value * 1_000_000) / 10_000) / 100);

/**
 * Why a request was refused and what admits it, within `FACTORY_RUN_NOTE_MAX_LENGTH`.
 * The amounts come first. Advice that does not fit is left out whole, last part first.
 * `waits` is false when one request exceeds the whole limit, so a new day changes nothing.
 */
export function factoryDailyLimitRefusalReason(refusal: FactoryDailyLimitRefusal, waits: boolean, then = ""): string {
  const { source } = refusal;
  const from = source ? ` (${factoryDailyLimitSources[source]})` : "";
  const need = cents(refusal.needUsd, Math.ceil);
  const limit = cents(refusal.limitUsd, Math.floor);
  const action = source ? raiseHeldLimit[source] : "raise the daily limit";
  const amounts = waits
    ? `Needs ${need}; ${cents(refusal.remainingUsd, Math.floor)} left of ${limit}${from}.`
    : `One turn needs ${need}, over the ${limit} daily limit${from}.`;
  const advice = (suffix: string) => waits
    ? `${amounts} Held until 00:00 UTC, or ${action}${suffix}.`
    : `${amounts} ${sentence(action)}${suffix}.`;
  return [advice(then), advice("")].find((text) => text.length <= FACTORY_RUN_NOTE_MAX_LENGTH)
    ?? (waits ? `${amounts} Held until 00:00 UTC.` : amounts);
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
  /** What the next coding turn reserves. Absent until the per-turn maximum is confirmed. */
  nextReservationUsd?: number;
  /** Whole coding turns that still fit today. Absent with the reservation, and when a turn reserves $0. */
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

export function factoryBudgetOutlook(budget: FactoryDayBudget, turnMaxUsd?: number): FactoryBudgetOutlook {
  const source = effectiveFactoryDailyLimit(budget.limits)?.source;
  const known = turnMaxUsd !== undefined && Number.isFinite(turnMaxUsd) && turnMaxUsd >= 0;
  // A turn with a $0 maximum reserves nothing, so no number of them reaches the limit.
  const reserves = known && turnMaxUsd > 0 ? turnMaxUsd : undefined;
  const left = reserves === undefined ? undefined : fullTurns(budget.remainingUsd, reserves);
  const perDay = reserves === undefined ? undefined : fullTurns(budget.limitUsd, reserves);
  const resetsAt = new Date(Date.parse(budget.day + "T00:00:00Z") + 86_400_000).toISOString();
  const held = budget.heldUsd > 0
    ? `${usd(budget.heldUsd)} held for started turns with no final charge`
    : "nothing held";
  return {
    day: budget.day,
    limitUsd: budget.limitUsd,
    ...(source ? { limitSource: source } : {}),
    chargedUsd: budget.spentUsd,
    heldUsd: budget.heldUsd,
    remainingUsd: budget.remainingUsd,
    ...(reserves === undefined ? known ? { nextReservationUsd: 0 } : {}
      : { nextReservationUsd: reserves, fullTurnsLeft: left, fullTurnsPerDay: perDay }),
    resetsAt,
    summary: `${usd(budget.remainingUsd)} left of ${usd(budget.limitUsd)} today`
      + (source ? `, set by ${factoryDailyLimitSources[source]}` : "")
      + `: ${usd(budget.spentUsd)} charged, ${held}. `
      + (reserves === undefined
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
 * needs in a day. Undefined when it can, or when the turn maximum is unknown.
 */
export function factoryDailyTurnsNote(limitUsd: number, turnMaxUsd: number | undefined, turnsNeeded: number): string | undefined {
  if (turnMaxUsd === undefined || !Number.isFinite(turnMaxUsd) || !(turnMaxUsd > 0) || !(limitUsd > 0)) return undefined;
  const perDay = fullTurns(limitUsd, turnMaxUsd);
  if (perDay >= turnsNeeded) return undefined;
  return `${usd(limitUsd)} a day pays for ${turns(perDay)} of ${usd(turnMaxUsd)}. `
    + (perDay === 0 ? "No coding turn can start until the limit covers one."
      : `One branch needs at least ${turnsNeeded}, so it cannot finish in one day.`);
}

/** Why the amount in Project setup is not the amount enforced. Undefined when it is. */
export function factoryDailyLimitNote(limits: readonly FactoryDailyLimit[]): string | undefined {
  const setup = limits.find((limit) => limit.source === "setup");
  const effective = effectiveFactoryDailyLimit(limits);
  if (!setup || !effective || effective.source === "setup" || effective.usd >= setup.usd) return undefined;
  return `Project setup allows ${usd(setup.usd)}, but ${factoryDailyLimitSources[effective.source]} stops at ${usd(effective.usd)}. `
    + raiseLimit[effective.source];
}
