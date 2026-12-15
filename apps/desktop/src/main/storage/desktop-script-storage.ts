import type { ScriptStorePort } from "@pwragent/owner-core/script-registry";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { getAppStateDb } from "../state/app-state";

export function getScriptStorage(): ScriptStorePort {
  return new ScriptStore(getAppStateDb());
}
