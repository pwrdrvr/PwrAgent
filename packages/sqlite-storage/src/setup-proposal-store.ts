import type { SetupRecord, SetupStore } from "@pwragent/owner-core/setup-proposal-service";
import { parseThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { SetupThread } from "@pwragent/shared/setup-proposal";
import type { StateDb } from "./state-db";

export const SETUP_PROPOSAL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS setup_proposals (
    id TEXT PRIMARY KEY, origin TEXT NOT NULL, project TEXT NOT NULL,
    turn TEXT, created INTEGER NOT NULL, sequence INTEGER NOT NULL,
    status TEXT NOT NULL, payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS setup_by_caller ON setup_proposals(origin, project, created DESC);
  CREATE INDEX IF NOT EXISTS setup_by_time ON setup_proposals(created DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS setup_open ON setup_proposals(origin, project)
    WHERE status IN ('pending','blocked','applying');
  CREATE UNIQUE INDEX IF NOT EXISTS setup_applying ON setup_proposals(project) WHERE status = 'applying';
`;

function decode(data: unknown) {
  return typeof data === "string" ? JSON.parse(data) as SetupRecord : undefined;
}

function key(thread: SetupThread) {
  return JSON.stringify([thread.backend, thread.threadId]);
}

export class SetupProposalStore implements SetupStore {
  constructor(private readonly db: StateDb) {}

  get(id: string) {
    return decode(this.db.raw.prepare("SELECT payload FROM setup_proposals WHERE id = ?").pluck().get(id));
  }

  latest(origin: SetupThread, project: string, turnId?: string) {
    return decode(this.db.raw.prepare(`SELECT payload FROM setup_proposals WHERE origin = ? AND project = ?
      AND (turn IS ? OR status IN ('pending','blocked','applying')) ORDER BY created DESC, rowid DESC LIMIT 1`)
      .pluck().get(key(origin), project, turnId ?? null));
  }

  list() {
    const rows = this.db.raw.prepare(`SELECT payload FROM setup_proposals
      WHERE status IN ('pending','blocked','applying') OR rowid IN
        (SELECT rowid FROM setup_proposals ORDER BY created DESC LIMIT 100)
      ORDER BY created DESC, rowid DESC`).pluck().all() as string[];
    return rows.map(row => JSON.parse(row) as SetupRecord);
  }

  write(record: SetupRecord) {
    const { proposal: p, sequence } = record;
    const data = JSON.stringify(record);
    if (sequence === 1) {
      return this.db.raw.prepare(`INSERT OR IGNORE INTO setup_proposals
        (id, origin, project, turn, created, sequence, status, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(p.id, key(p.origin), p.plan.projectKey, record.turnId ?? null, p.createdAt, sequence, p.status, data).changes === 1;
    }
    return this.db.raw.prepare(`UPDATE OR IGNORE setup_proposals SET status = ?, created = ?, sequence = ?, payload = ?
      WHERE id = ? AND sequence = ?`).run(p.status, p.createdAt, sequence, data, p.id, sequence - 1).changes === 1;
  }

  // Use the existing thread inventory. Never copy instructions into proposal metadata.
  agents(): SetupThread[] {
    const keys = this.db.raw.prepare(`SELECT thread_id FROM threads
      WHERE json_valid(payload) AND json_type(payload, '$.agent') = 'object'
      ORDER BY thread_id`).pluck().all() as string[];
    return keys.flatMap(key => parseThreadIdentityKey(key) ?? []);
  }

  isolated(thread: SetupThread) {
    return this.db.raw.prepare(`SELECT json_extract(metadata, '$.roleSlug') FROM task_edges
      WHERE backend = ? AND thread = ? AND json_extract(metadata, '$.agentMode') = 'isolated'
      ORDER BY json_extract(metadata, '$.startedAt') DESC LIMIT 1`)
      .pluck().get(thread.backend, thread.threadId) as string | null | undefined;
  }
}
