import { usageActivityCoverage } from "@pwragent/shared/contracts/usage-activity";
import { usageIncurredIn } from "@pwragent/shared/usage-timeline";
import type { OwnedUsageRow } from "./usage-activity-summary";

/** Whole cost of some turns, and how much of it was used in the period. */
export type UsageTally = { turns: number; cost: number; used: number; estimated: number };

/**
 * A period's list-price cost, told two ways. `completed` is whole turns that
 * began and ended in it, the page's total. `used` is everything reported in
 * it, whichever turn it belongs to, and is exactly the sum of what each group
 * of turns used here.
 */
export type UsageAttribution = {
  used: { cost: number; estimated: number };
  completed: UsageTally;
  /** Turns that began before the period and ended in it. */
  carryIn: UsageTally;
  /** Turns their owner is running now, at their cost so far. */
  running: UsageTally;
  /** Turns with no recorded end that no owner reports as running. */
  open: UsageTally;
  /** Turns that ended after a past period. */
  later: UsageTally;
};

/** A row's cost between consecutive `cuts` that fall within its life, oldest first; one piece when none do. */
export function usageBetween(row: OwnedUsageRow, cuts: readonly number[]): Array<{ from: number; to: number; cost: number; estimated: number }> {
  const start = row.line.startedAt ?? row.line.createdAt;
  const end = row.line.completedAt ?? row.updatedAt;
  const inside = [...new Set(cuts)].filter((cut) => cut > start && cut < end).sort((a, b) => a - b);
  return [...inside, Infinity].map((to, index) => {
    const from = index ? inside[index - 1] : -Infinity;
    const { costMicros, estimatedMicros } = usageIncurredIn(row, from, to);
    return { from, to, cost: costMicros, estimated: estimatedMicros };
  });
}

/** `rows` are deduplicated. Rows never tied to a turn have no time to place. */
export function attributeUsage(rows: readonly OwnedUsageRow[], from: number, to: number): UsageAttribution {
  const tally = (): UsageTally => ({ turns: 0, cost: 0, used: 0, estimated: 0 });
  const result: UsageAttribution = {
    used: { cost: 0, estimated: 0 }, completed: tally(), carryIn: tally(), running: tally(), open: tally(), later: tally(),
  };
  for (const row of rows) {
    const coverage = usageActivityCoverage(row, from, to);
    if (coverage === "unattributed") continue;
    const used = usageIncurredIn(row, from, to);
    const { completedAt } = row.line;
    const group = coverage === "contained" ? result.completed
      : completedAt === undefined ? row.running ? result.running : result.open
      : completedAt >= to ? result.later : result.carryIn;
    group.turns += 1;
    group.cost += row.line.priceStatus === "priced" && row.line.currency === "USD" ? row.line.totalCostMicros : 0;
    group.used += used.costMicros;
    group.estimated += used.estimatedMicros;
    result.used.cost += used.costMicros;
    result.used.estimated += used.estimatedMicros;
  }
  return result;
}
