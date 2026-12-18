import type { ScriptEndpoint, ScriptObjectsPort, StoredEndpoint } from "@pwragent/owner-core/script-services";
import type { ScriptObjectState } from "@pwragent/owner-core/script-actions";
import type { ScriptObjectSummary } from "@pwragent/shared/script-services";
import type { StateDb } from "./state-db";

export const SCRIPT_SERVICE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS script_apis (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, binding TEXT NOT NULL, digest TEXT
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS script_api_scope ON script_apis(scope);
  CREATE INDEX IF NOT EXISTS script_api_live ON script_apis(id) WHERE digest IS NOT NULL;
  CREATE TABLE IF NOT EXISTS script_objects (
    scope TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL,
    updated_at INTEGER NOT NULL, PRIMARY KEY(scope, key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS script_object_leases (
    scope TEXT NOT NULL, key TEXT NOT NULL, lease TEXT NOT NULL, until INTEGER NOT NULL,
    PRIMARY KEY(scope, key)
  ) WITHOUT ROWID;
`;

type ApiRow = { binding: string; digest: string | null };

function decode(row: ApiRow): StoredEndpoint {
  return { ...JSON.parse(row.binding), digest: row.digest };
}

export class ScriptObjects implements ScriptObjectsPort {
  constructor(private readonly state: StateDb) {}

  transaction<T>(fn: () => T) {
    return this.state.raw.transaction(fn).immediate();
  }

  port() {
    const row = this.state.raw.prepare("SELECT binding, digest FROM script_apis WHERE digest IS NOT NULL LIMIT 1")
      .get() as ApiRow | undefined;
    return row && decode(row).port;
  }

  endpoints(scope: string) {
    const rows = this.state.raw.prepare("SELECT binding, digest FROM script_apis WHERE scope = ? ORDER BY id LIMIT 64")
      .all(scope) as ApiRow[];
    return rows.map(decode);
  }

  endpoint(id: string) {
    const row = this.state.raw.prepare("SELECT binding, digest FROM script_apis WHERE id = ?").get(id) as ApiRow | undefined;
    return row && decode(row);
  }

  insert(scope: string, entry: ScriptEndpoint, digest: string) {
    this.state.raw.prepare("INSERT INTO script_apis (id, scope, binding, digest) VALUES (?, ?, ?, ?)")
      .run(entry.id, scope, JSON.stringify(entry), digest);
  }

  update(id: string, digest: string | null) {
    this.state.raw.prepare("UPDATE script_apis SET digest = ? WHERE id = ?").run(digest, id);
  }

  remove(id: string) {
    this.state.raw.prepare("DELETE FROM script_apis WHERE id = ?").run(id);
  }

  list(scope: string, after: string) {
    return this.state.raw.prepare(`
      SELECT key, version, updated_at AS updatedAt, length(CAST(state AS BLOB)) AS bytes
      FROM script_objects WHERE scope = ? AND key > ? ORDER BY key LIMIT 51
    `).all(scope, after) as ScriptObjectSummary[];
  }

  read(scope: string, key: string) {
    const row = this.state.raw.prepare(`
      SELECT key, version, updated_at AS updatedAt, state FROM script_objects WHERE scope = ? AND key = ?
    `).get(scope, key) as { key: string; version: number; updatedAt: number; state: string } | undefined;
    return row && { ...row, bytes: Buffer.byteLength(row.state), state: JSON.parse(row.state) };
  }

  claim(scope: string, key: string, lease: string, now: number, until: number) {
    const claimed = this.state.raw.prepare(`
      INSERT INTO script_object_leases (scope, key, lease, until) VALUES (?, ?, ?, ?)
      ON CONFLICT(scope, key) DO UPDATE SET lease = excluded.lease, until = excluded.until
      WHERE script_object_leases.until <= ?
    `).run(scope, key, lease, until, now);
    if (!claimed.changes) throw new Error("Script object busy on another owner");
  }

  release(scope: string, key: string, lease: string) {
    this.state.raw.prepare("DELETE FROM script_object_leases WHERE scope = ? AND key = ? AND lease = ?")
      .run(scope, key, lease);
  }

  // The caller checks authorization, fences the lease and installs state in one immediate transaction.
  commit(scope: string, key: string, lease: string, next: ScriptObjectState, now: number) {
    const released = this.state.raw.prepare(`
      DELETE FROM script_object_leases WHERE scope = ? AND key = ? AND lease = ? AND until > ?
    `).run(scope, key, lease, now);
    if (!released.changes) throw new Error("Script object lease lost");
    this.state.raw.prepare(`
      INSERT OR REPLACE INTO script_objects (scope, key, version, state, updated_at) VALUES (?, ?, ?, ?, ?)
    `).run(scope, key, next.version, JSON.stringify(next.state), now);
  }

  destroy(scope: string, key: string, now: number) {
    const db = this.state.raw;
    if (db.prepare("SELECT 1 FROM script_object_leases WHERE scope = ? AND key = ? AND until > ?").get(scope, key, now)) {
      throw new Error("Script object busy");
    }
    db.prepare("DELETE FROM script_object_leases WHERE scope = ? AND key = ?").run(scope, key);
    db.prepare("DELETE FROM script_objects WHERE scope = ? AND key = ?").run(scope, key);
  }
}
