import type Database from "better-sqlite3";

export const NAVIGATION_UNREAD_BASELINE_KEY = "navigation-unread-baseline-v2";

/** Index the immutable baseline in its source transaction, including writes
 * from older owners sharing the profile. NULL represents legacy membership. */
export function ensureNavigationUnreadSchema(db: Database.Database): void {
  const installed = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'index_navigation_unread_baseline'");
  if (installed.get()) return;
  db.transaction(() => {
    if (installed.get()) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS navigation_unread_baseline_threads (
        thread_key TEXT PRIMARY KEY,
        seen_updated_at INTEGER
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS navigation_unread_startup_creations (
        thread_key TEXT PRIMARY KEY
      ) WITHOUT ROWID;
      CREATE TRIGGER index_navigation_unread_baseline AFTER INSERT ON meta
        WHEN NEW.key = 'navigation-unread-baseline-v2'
      BEGIN
        INSERT INTO navigation_unread_baseline_threads (thread_key, seen_updated_at)
          SELECT key, value FROM json_each(NEW.value, '$.seenUpdatedAt');
        INSERT OR IGNORE INTO navigation_unread_baseline_threads (thread_key)
          SELECT value FROM json_each(NEW.value, '$.knownThreadKeys');
        DELETE FROM navigation_unread_startup_creations;
      END;
      INSERT INTO navigation_unread_baseline_threads (thread_key, seen_updated_at)
        SELECT entry.key, entry.value FROM meta
        JOIN json_each(meta.value, '$.seenUpdatedAt') AS entry
        WHERE meta.key = 'navigation-unread-baseline-v2';
      INSERT OR IGNORE INTO navigation_unread_baseline_threads (thread_key)
        SELECT entry.value FROM meta
        JOIN json_each(meta.value, '$.knownThreadKeys') AS entry
        WHERE meta.key = 'navigation-unread-baseline-v2';
    `);
  }).immediate();
}
