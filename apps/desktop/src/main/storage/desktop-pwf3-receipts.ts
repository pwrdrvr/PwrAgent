import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { getAppStateDb } from "../state/app-state";

export function createPwf3ReceiptStore(db = getAppStateDb()) {
  return new SqliteCommandReceiptStore(db);
}
