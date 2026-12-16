import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { isProcessAlive } from "../profile";
import { getAppStateDb } from "../state/app-state";

export function assignedAgentStorage() {
  return new AssignedAgentStore(getAppStateDb(), isProcessAlive);
}
