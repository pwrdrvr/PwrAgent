import type Database from "better-sqlite3";

const versions = new WeakMap<Database.Database, { value: number }>();

/** Tables `materializeUsageActivity` reads on this connection. */
const USAGE_ACTIVITY_TABLES = [
  "thread_usage_lines",
  "thread_usage_turns",
  "thread_search_documents",
  "thread_usage_titles",
  "automation_runs",
  "automations",
] as const;

/**
 * Connection-local Usage Activity invalidation without persistent rows or WAL
 * writes. TEMP triggers watch only the tables `materializeUsageActivity` reads,
 * so unrelated writes (thread overlays, meta, tool invocations, PR status,
 * Factory state) do not thrash the Usage Activity cache. External commits are
 * still caught by `data_version` at the caller; callers must not cache
 * transaction reads because JS counters survive rollback.
 */
export function sqliteUsageActivityChangeVersion(db: Database.Database): number | undefined {
  let version = versions.get(db);
  if (!version && db.inTransaction) return undefined;
  if (!version) {
    version = { value: 0 };
    const counter = version;
    db.function("pwragent_usage_activity_changed", () => ++counter.value);
    for (const table of USAGE_ACTIVITY_TABLES) {
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        db.exec(`CREATE TEMP TRIGGER pwragent_usage_activity_${table}_${operation.toLowerCase()}
          AFTER ${operation} ON main.${table} BEGIN SELECT pwragent_usage_activity_changed(); END`);
      }
    }
    versions.set(db, version);
  }
  return version.value;
}
