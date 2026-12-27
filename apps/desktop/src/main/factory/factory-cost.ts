import { readFactoryCost } from "@pwragent/owner-core/factory-day-cost";
import { factoryFleetSpendLimit } from "@pwragent/owner-core/factory-fleet";
import type { FactoryDayCost } from "@pwragent/shared/factory-budget";
import type { FactorySetupConfig } from "../settings/factory-project-automation";
import type { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import type { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { createFactoryAutopilotStorage, createFactoryLaunchSpendStorage } from "../storage/factory-admission-storage";

type Sources = {
  runs: Pick<SqliteFactoryAutopilotStore, "listRunsUpdatedSince">;
  ledger: Pick<SqliteFactoryLaunchSpendStore, "charges">;
  usage: Pick<ReturnType<typeof getDesktopOverlayStore>, "readThreadsUsageSince">;
};

export function factoryCostReader({ runs, ledger, usage }: Sources) {
  return (projectKey: string, now: number, days = 1): FactoryDayCost => readFactoryCost({
    listRunsUpdatedSince: (key, sinceMs) => runs.listRunsUpdatedSince(key, sinceMs),
    readLaunchCharges: (key, fromDay, toDay) => ledger.charges(key, fromDay, toDay),
    readThreadUsage: (threads, sinceMs) => usage.readThreadsUsageSince?.(threads, sinceMs) ?? new Map(),
  }, projectKey, now, days);
}

/** This profile's Factory cost for a project. Caps, setup, fleet reports and views all read it here. */
export function readOwnerFactoryCost(projectKey: string, now = Date.now(), days = 1): FactoryDayCost {
  return factoryCostReader({
    runs: createFactoryAutopilotStorage(), ledger: createFactoryLaunchSpendStorage(),
    // Opened only when Factory started a thread that day.
    usage: { readThreadsUsageSince: (threads, sinceMs) =>
      getDesktopOverlayStore().readThreadsUsageSince?.(threads, sinceMs) ?? new Map() },
  })(projectKey, now, days);
}

/** The daily limits in this machine's settings as they are now. The repository's own limit is in its policy file. */
export function factorySettingsLimits(
  config: FactorySetupConfig, projectKey: string, localInstanceId: string, repositoryKey?: string,
): { setupUsd?: number; machineUsd?: number; fleetUsd?: number } {
  return {
    setupUsd: config.workflowLibrary?.assignments[projectKey]?.automation?.spendUsd,
    machineUsd: config.projectPolicies?.[projectKey]?.dailySpendUsd,
    fleetUsd: factoryFleetSpendLimit(config, { projectKey, repositoryKey }, localInstanceId),
  };
}
