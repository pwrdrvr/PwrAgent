import type Database from "better-sqlite3";

const tables = {
  ledger: ["thread_usage_lines", "thread_usage_turns"],
  activity: ["thread_search_documents", "thread_usage_titles", "automation_runs", "automations"],
  savings: ["automation_savings"],
} as const;
type Group = keyof typeof tables;
const versions = new WeakMap<Database.Database, Partial<Record<Group, { value: number }>>>();

/**
 * One TEMP trigger per operation and table, shared by Usage and Savings.
 * No persistent rows or WAL writes. Local changes outside the selected
 * tables (overlays, meta, tool invocations, PR status) leave caches intact.
 * External commits still require data_version at the caller. JS counters
 * survive rollback, so never cache a transaction's snapshot.
 */
function changeVersion(db: Database.Database, group: Group): number | undefined {
  const groups = versions.get(db) ?? {};
  let version = groups[group];
  if (!version && db.inTransaction) return undefined;
  if (!version) {
    version = { value: 0 };
    const counter = version;
    const name = "pwragent_usage_" + group + "_revision";
    db.function(name, () => ++counter.value);
    for (const table of tables[group]) {
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        db.exec(`CREATE TEMP TRIGGER pwragent_usage_activity_${table}_${operation.toLowerCase()}
          AFTER ${operation} ON main.${table} BEGIN SELECT ${name}(); END`);
      }
    }
    groups[group] = version;
    versions.set(db, groups);
  }
  return version.value;
}

export function sqliteUsageActivityChangeVersion(db: Database.Database, view: "activity" | "savings" = "activity"): number | undefined {
  const ledger = changeVersion(db, "ledger");
  const specific = changeVersion(db, view);
  return ledger === undefined || specific === undefined ? undefined : ledger + specific;
}
