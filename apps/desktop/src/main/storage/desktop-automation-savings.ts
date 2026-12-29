import { AutomationStore } from "@pwragent/sqlite-storage/automation-store";
import { AutomationSavingsStore } from "@pwragent/sqlite-storage/automation-savings-store";
import { getAppStateDb } from "../state/app-state";

export function readDreamingSchedule() {
  return new AutomationStore(getAppStateDb()).dreamingSchedule();
}

export function readDreamingSchedules() {
  return new AutomationStore(getAppStateDb()).dreamingSchedules();
}

export function automationSavingsStorage() {
  return new AutomationSavingsStore(getAppStateDb());
}
