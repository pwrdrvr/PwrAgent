import { AutomationSavingsStore } from "@pwragent/sqlite-storage/automation-savings-store";
import { getAppStateDb } from "../state/app-state";

export function automationSavingsStorage() {
  return new AutomationSavingsStore(getAppStateDb());
}
