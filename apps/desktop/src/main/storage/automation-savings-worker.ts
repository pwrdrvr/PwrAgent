import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { automationSavings, type SavingsEvent } from "@pwragent/owner-core/automation-savings-ledger";
import { savingsPresets, type SavingsRequest } from "@pwragent/shared/automation-savings";
import { savingsWindowSql } from "@pwragent/sqlite-storage/automation-savings-store";

const { dbPath, now, days } = workerData as { dbPath: string; now: number; days: SavingsRequest["days"] };

// Presets differ only in arithmetic. Release the WAL snapshot before doing
// any grouping and send only bounded summaries back to the owner.
let rows: SavingsEvent[] | undefined;
const reader = {
  read(from: number, to: number, limit: number) {
    if (rows) return rows;
    const db = new Database(dbPath, { readonly: true, timeout: 250 });
    try {
      rows = db.prepare(savingsWindowSql).all(from, to, limit) as SavingsEvent[];
      return rows;
    } finally {
      db.close();
    }
  },
};
parentPort!.postMessage(savingsPresets.map(baseline => automationSavings(reader, { days, baseline }, now)));
