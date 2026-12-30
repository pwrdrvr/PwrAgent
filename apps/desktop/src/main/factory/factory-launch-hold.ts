import { explicitHigherLevelDailyLimit } from "@pwragent/shared/factory-budget";
import type { FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";

/** No provider effect was attempted. Never infer a retry from a diagnostic string. */
export class FactoryLaunchHeld extends Error {
  constructor(message: string, readonly quotaOnly = false) {
    super(message);
  }

  static quota() {
    return new FactoryLaunchHeld("Waiting for verified subscription quota. Factory will retry when included quota returns.", true);
  }
}

/** Check only the subscription constraint. Callers must still verify the live grant and pinned plan. */
export function quotaOnlyHold({ automation, codingBudget, plan, dailyLimits }: FactoryProjectSetupSnapshot) {
  return automation.codingBudgetMode === "unlimited" && codingBudget?.mode === "unlimited"
    && !codingBudget.effectiveUnlimited && plan.subscriptionCoding?.eligible === false
    && plan.subscriptionCoding.quotaOnly === true && !explicitHigherLevelDailyLimit(dailyLimits ?? []);
}
