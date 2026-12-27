import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import { factoryDailyLimitNote } from "@pwragent/shared/factory-budget";
import { formatSpendUsd as usd } from "@pwragent/shared/setup-proposal";

type Snapshot = Pick<FactoryAutopilotProjectSnapshot, "budget" | "todaySpendUsd" | "dailySpendCapUsd">;

/** Lifetime list price of operators' own threads. Several PRs can link one thread, which counts once. */
function linkedThreadsEstimateUsd(runs: FactoryAutopilotProjectSnapshot["runs"]): number {
  const threads = new Map(runs.flatMap((run) => run.linkedThread && run.linkedThreadEstimateUsd
    ? [[run.linkedThread.threadRef, run.linkedThreadEstimateUsd] as const] : []));
  return [...threads.values()].reduce((sum, value) => sum + value, 0);
}

const limit = (value: number) => Number.isInteger(value) ? `$${value}` : usd(value);

/** An older owner reports one total, which can include reservations. */
export function factoryTitlebarSpend({ budget, todaySpendUsd, dailySpendCapUsd }: Snapshot): string {
  if (!budget) return `Today $${todaySpendUsd.toFixed(2)} of ${limit(dailySpendCapUsd)}`;
  const held = budget.heldUsd > 0 ? ` + $${budget.heldUsd.toFixed(2)} held` : "";
  return `Today $${budget.spentUsd.toFixed(2)}${held} of ${limit(budget.limitUsd)}`;
}

export function FactoryBudgetSummary({ snapshot }: { snapshot: Snapshot & Pick<FactoryAutopilotProjectSnapshot, "runs"> }) {
  const { budget } = snapshot;
  if (!budget) return <div className="factory-ap-help factory-num">{factoryTitlebarSpend(snapshot)}</div>;
  const note = factoryDailyLimitNote(budget.limits);
  const linkedUsd = linkedThreadsEstimateUsd(snapshot.runs);
  return (
    <div data-testid="factory-budget-summary">
      <div className="factory-ap-help factory-num">
        {usd(budget.limitUsd)} per day · ${budget.spentUsd.toFixed(2)} spent · ${budget.heldUsd.toFixed(2)} held · ${budget.remainingUsd.toFixed(2)} left
      </div>
      <div className="factory-ap-help">
        Counts work Factory started since 00:00 UTC. Held amounts are the most a started turn can cost.
      </div>
      {note ? <div className="factory-ap-help">{note}</div> : null}
      {linkedUsd > 0 ? (
        <div className="factory-ap-help factory-num">
          Linked threads · ${linkedUsd.toFixed(2)} at list price, all time. Not part of this budget.
        </div>
      ) : null}
    </div>
  );
}
