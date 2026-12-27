import { readFactoryCost } from "@pwragent/owner-core/factory-day-cost";
import type { FactoryDayCost } from "@pwragent/shared/factory-budget";
import type { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import type { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { createFactoryAutopilotStorage, createFactoryLaunchSpendStorage } from "../storage/factory-admission-storage";

type Sources = {
  runs: Pick<SqliteFactoryAutopilotStore, "listRunsUpdatedSince">;
  ledger: Pick<SqliteFactoryLaunchSpendStore, "charges">;
  usage: Pick<ReturnType<typeof getDesktopOverlayStore>, "readThreadsUsageMicrosSince">;
};

export function factoryCostReader({ runs, ledger, usage }: Sources) {
  return (projectKey: string, now: number, days = 1): FactoryDayCost => readFactoryCost({
    listRunsUpdatedSince: (key, sinceMs) => runs.listRunsUpdatedSince(key, sinceMs),
    readLaunchCharges: (key, fromDay, toDay) => ledger.charges(key, fromDay, toDay),
    readThreadUsageMicros: (threads, sinceMs) => usage.readThreadsUsageMicrosSince?.(threads, sinceMs) ?? new Map(),
  }, projectKey, now, days);
}

/** This profile's Factory cost for a project. Caps, setup, fleet reports and views all read it here. */
export function readOwnerFactoryCost(projectKey: string, now = Date.now(), days = 1): FactoryDayCost {
  return factoryCostReader({
    runs: createFactoryAutopilotStorage(), ledger: createFactoryLaunchSpendStorage(),
    // Opened only when Factory started a thread that day.
    usage: { readThreadsUsageMicrosSince: (threads, sinceMs) =>
      getDesktopOverlayStore().readThreadsUsageMicrosSince?.(threads, sinceMs) ?? new Map() },
  })(projectKey, now, days);
}
