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
    (lowest, limit) => !lowest || limit.usd < lowest.usd ? limit : lowest, undefined);
}

/** Why the amount in Project setup is not the amount enforced. Undefined when it is. */
export function factoryDailyLimitNote(limits: readonly FactoryDailyLimit[]): string | undefined {
  const setup = limits.find((limit) => limit.source === "setup");
  const effective = effectiveFactoryDailyLimit(limits);
  if (!setup || !effective || effective.source === "setup" || effective.usd >= setup.usd) return undefined;
  return `Project setup allows ${usd(setup.usd)}, but ${factoryDailyLimitSources[effective.source]} stops at ${usd(effective.usd)}. `
    + raiseLimit[effective.source];
}
