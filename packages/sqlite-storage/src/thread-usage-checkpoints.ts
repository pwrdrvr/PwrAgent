import type BetterSqlite3 from "better-sqlite3";
import type { UsageCheckpoint } from "@pwragent/shared/contracts/usage-activity";

/**
 * A usage line's totals just before a report in a later 5-minute step replaced
 * them. `previous_at` is when those totals were last reported and `at` is when
 * the next report arrived. A line reported within one step has no rows here.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS thread_usage_checkpoints (
  usage_line_id            TEXT NOT NULL REFERENCES thread_usage_lines(usage_line_id) ON DELETE CASCADE,
  at                       INTEGER NOT NULL,
  previous_at              INTEGER NOT NULL,
  uncached_input_tokens    INTEGER NOT NULL,
  cached_input_tokens      INTEGER NOT NULL,
  cache_write_input_tokens INTEGER NOT NULL,
  output_tokens            INTEGER NOT NULL,
  total_cost_micros        INTEGER NOT NULL,
  PRIMARY KEY (usage_line_id, at)
) WITHOUT ROWID;
`;

export const INSERT_USAGE_CHECKPOINT_SQL = `
INSERT OR IGNORE INTO thread_usage_checkpoints
  (usage_line_id, at, previous_at, uncached_input_tokens, cached_input_tokens,
   cache_write_input_tokens, output_tokens, total_cost_micros)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

export function ensureThreadUsageCheckpointSchema(db: BetterSqlite3.Database): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_usage_lines'").get()) return;
  db.exec(SCHEMA);
}

/** Each line's checkpoints, oldest first. */
export function readUsageCheckpoints(db: BetterSqlite3.Database, usageLineIds: readonly string[]): Map<string, UsageCheckpoint[]> {
  const checkpoints = new Map<string, UsageCheckpoint[]>();
  if (!usageLineIds.length) return checkpoints;
  const rows = db.prepare(`
    SELECT c.usage_line_id AS usageLineId, c.at, c.previous_at AS previousAt,
      c.uncached_input_tokens AS uncachedInputTokens, c.cached_input_tokens AS cachedInputTokens,
      c.cache_write_input_tokens AS cacheWriteInputTokens, c.output_tokens AS outputTokens,
      c.total_cost_micros AS totalCostMicros
    FROM json_each(?) ids
    CROSS JOIN thread_usage_checkpoints c ON c.usage_line_id = ids.value
    ORDER BY c.usage_line_id, c.at
  `).all(JSON.stringify(usageLineIds)) as Array<UsageCheckpoint & { usageLineId: string }>;
  for (const { usageLineId, ...checkpoint } of rows) {
    const line = checkpoints.get(usageLineId);
    if (line) line.push(checkpoint);
    else checkpoints.set(usageLineId, [checkpoint]);
  }
  return checkpoints;
}
