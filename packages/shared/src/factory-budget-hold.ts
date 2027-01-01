import {
  effectiveFactoryDailyLimit, factoryBudgetCents, factoryDailyLimitSources, raiseHeldLimit, readFactoryDailyLimitRefusal,
  type FactoryCodingBudgetMode, type FactoryDailyLimitSource, type FactoryDayBudget,
} from "./factory-budget";

/** A hold in force on a thread. `stepLabel` is the step Factory refused, absent for an operator's own pause. */
export interface FactoryLocalHold {
  until: number;
  /** When Factory wrote `reason`. The reason describes that moment, not now. */
  at?: number;
  stepId?: string;
  stepLabel?: string;
  reason?: string;
}

/** The owner's live settings and cost. Leave out whatever is not known. Nothing here is ever read from the hold. */
export interface FactoryBudgetHoldContext {
  budget?: FactoryDayBudget;
  /** When `budget` was read. Defaults to now. A reading from before the refusal cannot say what changed since. */
  budgetReadAt?: number;
  /** The project's saved PR Late setup. */
  assignment?: {
    attestedPlanDigest?: string;
    automation?: {
      mode: "observe" | "live"; paused: boolean; excludedThreadRefs: readonly string[]; spendUsd: number;
      turnMaxUsd?: number; codingBudgetMode?: FactoryCodingBudgetMode;
    };
  };
  threadRef?: string;
  /** Why the branch has no more work for Factory, such as a merged pull request. */
  finished?: string;
  /** Whether verified subscription coding skips the dollar limit now. Only the owner can tell. */
  unlimitedCoding?: boolean;
  /** Where the reader finds the Resume action, when it is not on this screen. */
  resumeAt?: string;
}

/**
 * - `room`: the budget covers the step now.
 * - `short`: it does not, and a new UTC day can help.
 * - `over_limit`: one turn exceeds the whole limit, so a new day does not help.
 * - `no_effect`: something other than the budget stops this thread.
 * - `unknown`: there is no current reading to compare.
 */
export type FactoryBudgetHoldState = "room" | "short" | "over_limit" | "no_effect" | "unknown";

/** A budget hold as it stands now, apart from the refusal that started it. It admits and releases nothing. */
export interface FactoryBudgetHold {
  state: FactoryBudgetHoldState;
  until: number;
  /** The same in a few words for a row that is cut short, so it leads with what differs between held branches. */
  headline: string;
  /** What is true now, when the hold ends, and what Resume for this thread would do. */
  summary: string;
  /** The refusal as evidence of its own moment. */
  recorded: { at?: number; text: string };
  /** The reading behind `state`, when there is one. */
  now?: { limitUsd: number; limitSource?: FactoryDailyLimitSource; remainingUsd: number; needUsd?: number };
}

const utc = (at: number) => new Date(at).toISOString();
const micros = (value: number) => Math.round(value * 1_000_000);

function stopped({ assignment, threadRef, finished }: FactoryBudgetHoldContext): string | undefined {
  if (finished) return finished;
  const automation = assignment?.automation;
  if (!automation) return undefined;
  if (threadRef && automation.excludedThreadRefs.includes(threadRef)) return "This thread is excluded in Project setup";
  if (automation.paused) return "Factory is paused in Project setup";
  if (automation.mode !== "live") return "Project setup only observes this project";
  if (!(automation.spendUsd > 0)) return "Project setup allows no spending";
  if (!assignment.attestedPlanDigest) return "Project setup needs its costs confirmed";
  return undefined;
}

/** Undefined when `hold` is not a daily dollar refusal. An operator's pause keeps its own words. */
export function factoryBudgetHold(
  hold: FactoryLocalHold | undefined, context: FactoryBudgetHoldContext, now: number,
): FactoryBudgetHold | undefined {
  // An operator's pause has no refused step, even when it replaced a budget hold.
  const refusal = hold?.stepId ? readFactoryDailyLimitRefusal(hold.reason) : undefined;
  if (!hold || !refusal || hold.until <= now) return undefined;
  const text = `Refused${hold.at === undefined ? "" : ` ${utc(hold.at).slice(0, 16).replace("T", " ")} UTC`}: ${refusal.text}.`;
  const end = `${utc(hold.until).slice(11, 16)} UTC`;
  const resume = `Resume for this thread${context.resumeAt ? ` ${context.resumeAt}` : ""}`;
  const result = (state: FactoryBudgetHoldState, headline: string, summary: string, reading?: FactoryBudgetHold["now"]): FactoryBudgetHold => ({
    state, until: hold.until, headline, summary: `Held until ${end}. ${summary}`, recorded: { ...(hold.at === undefined ? {} : { at: hold.at }), text },
    ...(reading ? { now: reading } : {}),
  });

  const unknown = `Held by the daily budget until ${end}`;
  const why = stopped(context);
  if (why) return result("no_effect", why, `${why}, so resuming would not start it.`);
  const { budget, assignment } = context;
  if (context.unlimitedCoding) {
    return result("room", `No daily dollar limit now · resume or wait until ${end}`, `Coding turns no longer use the daily dollar limit. ${resume} to have Factory check it again now.`);
  }
  if (assignment?.automation?.codingBudgetMode === "unlimited" || !budget || budget.day !== utc(now).slice(0, 10)
    || (context.budgetReadAt ?? now) < (hold.at ?? 0)) return result("unknown", unknown, "The current budget is not known here.");

  const source = effectiveFactoryDailyLimit(budget.limits)?.source;
  const needUsd = assignment?.automation?.turnMaxUsd ?? refusal.needUsd;
  const reading = {
    limitUsd: budget.limitUsd, remainingUsd: budget.remainingUsd, ...(source ? { limitSource: source } : {}),
    ...(needUsd === undefined ? {} : { needUsd }),
  };
  const limit = `${factoryBudgetCents(budget.limitUsd, Math.floor)}${source ? ` (${factoryDailyLimitSources[source]})` : ""}`;
  const remaining = factoryBudgetCents(budget.remainingUsd, Math.floor);
  const left = `The budget now has ${remaining} left of ${limit}`;
  const amounts = `${remaining} left of ${factoryBudgetCents(budget.limitUsd, Math.floor)}`;
  if (needUsd === undefined) return result("unknown", unknown, `${left}.`, reading);
  const need = factoryBudgetCents(needUsd, Math.ceil);
  // The setting that stops it now, which can differ from the one that stopped it then.
  const action = source ? raiseHeldLimit[source] : "raise the daily limit";
  // Compared in micros, as the ledger does.
  if (micros(needUsd) > micros(budget.limitUsd)) {
    return result("over_limit", `One turn exceeds the ${factoryBudgetCents(budget.limitUsd, Math.floor)} daily limit · raise it, then resume`,
      `One turn needs ${need}, over the current ${limit} daily limit, so a new day does not help. `
      + `To continue, ${action}, then resume.`, reading);
  }
  return micros(needUsd) <= micros(budget.remainingUsd)
    ? result("room", `Budget has room now: ${amounts} · resume or wait until ${end}`,
      `${left}, enough for the ${need} this step needs. ${resume} to have Factory check it again now.`, reading)
    : result("short", `Budget too low now: ${amounts} · held until ${end}`,
      `${left}, less than the ${need} this step needs. Resuming now would hold it again. To continue sooner, ${action}, then resume.`, reading);
}
