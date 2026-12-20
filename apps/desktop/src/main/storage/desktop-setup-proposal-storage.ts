import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { getAppStateDb } from "../state/app-state";

export function setupProposalStorage() {
  return new SetupProposalStore(getAppStateDb());
}
