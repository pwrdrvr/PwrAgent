import { TurnRoutingStore } from "@pwragent/sqlite-storage/turn-routing-store";
import { getAppStateDb, isAppStateInitialized } from "../state/app-state";

export function getTurnRoutingStorage() {
  return isAppStateInitialized() ? new TurnRoutingStore(getAppStateDb()) : undefined;
}

export { TurnRoutingStore };
