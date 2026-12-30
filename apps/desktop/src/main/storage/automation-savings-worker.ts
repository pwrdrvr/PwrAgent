import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { automationSavings, type SavingsEvent } from "@pwragent/owner-core/automation-savings-ledger";
import { savingsPresets, type SavingsRequest } from "@pwragent/shared/automation-savings";
import { dreamingSample, savingsRows, savingsWindowSql } from "@pwragent/sqlite-storage/automation-savings-store";

const { dbPath, now, days } = workerData as { dbPath: string; now: number; days: SavingsRequest["days"] };

// Presets differ only in arithmetic. Release the WAL snapshot before doing
// any grouping and send only bounded summaries back to the owner.
let rows: SavingsEvent[] | undefined;
let calibration: { samples: number; medianUsd: number } | undefined;
const reader = {
  read(from: number, to: number, limit: number) {
    if (rows) return rows;
    const db = new Database(dbPath, { readonly: true, timeout: 250 });
    try {
      const snapshot = db.transaction(() => {
        const events = db.prepare(savingsWindowSql).all(from, to, limit);
        // A local reference, separate from the operator-selected scenario.
        // Bound the completed turns before resolving pending live lines.
        const sample = db.prepare(`
          WITH recent AS MATERIALIZED (
            SELECT usage_turn_id FROM thread_usage_turns INDEXED BY idx_thread_usage_turns_activity_completed
            WHERE completed_at BETWEEN ? AND ? ORDER BY completed_at DESC LIMIT 512
          )
          SELECT (SELECT total_cost_micros FROM thread_usage_lines l INDEXED BY idx_thread_usage_lines_completion_turn
            WHERE l.usage_turn_id = r.usage_turn_id AND l.source = 'live' AND l.scope = 'turn'
              AND l.parent_thread_id IS NULL AND l.status != 'superseded' AND l.usage_turn_id IS NOT NULL
              AND l.currency = 'USD' AND l.price_status = 'priced' AND COALESCE(l.turn_usage_attributed, 1) = 1
            ORDER BY l.updated_at DESC LIMIT 1) AS cost FROM recent r
        `).pluck().all(from, to).filter((cost): cost is number => typeof cost === "number" && cost >= 0)
          .sort((a, b) => a - b);
        if (sample.length >= 5) {
          const middle = Math.floor(sample.length / 2);
          calibration = { samples: sample.length,
            medianUsd: (sample[middle]! + sample[Math.floor((sample.length - 1) / 2)]!) / 2e6 };
        }
        return events;
      })();
      rows = savingsRows(snapshot);
      return rows;
    } finally {
      db.close();
    }
  },
};
if (workerData.dreaming) {
  const db = new Database(dbPath, { readonly: true, timeout: 250 });
  try {
    const { studies, preview, adoption, controls } = workerData.dreaming;
    parentPort!.postMessage(dreamingSample(db, now, studies, preview, adoption, controls));
  } finally {
    db.close();
  }
} else {
  parentPort!.postMessage(savingsPresets.map(baseline => ({
    ...automationSavings(reader, { days, baseline }, now),
    ...(calibration ? { calibration } : {}),
  })));
}
