import type { SetupRecord, SetupStore } from "@pwragent/owner-core/setup-proposal-service";
import { parseThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { SetupProposal, SetupThread } from "@pwragent/shared/setup-proposal";
import type { StateDb } from "./state-db";

type Owner = { machineId: string; instanceId: string };
/** `turnId` is the turn whose agent asked for the setup. */
type Report = Pick<SetupProposal, "id" | "version" | "status" | "origin"> & { turnId?: string };
type PendingReport = Report & { operation: string; dispatch: string | null };

export const SETUP_PROPOSAL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS setup_result_history (
    id TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(id, version)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS setup_reports (
    operation TEXT PRIMARY KEY, machine TEXT NOT NULL, instance TEXT NOT NULL,
    payload TEXT NOT NULL, dispatch TEXT
  );
  CREATE INDEX IF NOT EXISTS setup_reports_owner ON setup_reports(machine, instance);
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

  historical(id: string, version: number) {
    const payload = this.db.raw.prepare("SELECT payload FROM setup_result_history WHERE id = ? AND version = ?")
      .pluck().get(id, version);
    return typeof payload === "string" ? JSON.parse(payload) as SetupProposal : undefined;
  }

  history(id: string, from: number, before: number) {
    return (this.db.raw.prepare(`SELECT payload FROM setup_result_history
      WHERE id = ? AND version >= ? AND version < ? ORDER BY version`).pluck().all(id, from, before) as string[]).map(payload => JSON.parse(payload) as SetupProposal);
  }

  latest(origin: SetupThread, project: string, turnId?: string) {
    return decode(this.db.raw.prepare(`SELECT payload FROM setup_proposals WHERE origin = ? AND project = ?
      AND (turn IS ? OR status IN ('pending','blocked','applying')) ORDER BY created DESC, rowid DESC LIMIT 1`)
      .pluck().get(key(origin), project, turnId ?? null));
  }

  list() {
    // An OR with the time window scans closed history. Collect just the
    // open ids and the newest ids, then read their payloads by primary key.
    const rows = this.db.raw.prepare(`SELECT payload FROM setup_proposals WHERE rowid IN (
        SELECT rowid FROM setup_proposals INDEXED BY setup_open WHERE status IN ('pending','blocked','applying')
        UNION ALL
        SELECT rowid FROM (SELECT rowid FROM setup_proposals ORDER BY created DESC, rowid DESC LIMIT 100)
      ) ORDER BY created DESC, rowid DESC`).pluck().all() as string[];
    return rows.map(row => JSON.parse(row) as SetupRecord);
  }

  write(record: SetupRecord, enqueueReport = false): boolean {
    // Refresh, retry and dismissal can replace a result while its origin is
    // still busy. Archive the previous version in the winning transaction.
    if (!enqueueReport) {
      const p = record.proposal;
      if (p.version === 1 && !p.dismissedFrom) return this.save(record);
      return this.db.raw.transaction(() => {
        const previous = this.get(p.id)?.proposal;
        if (!this.save(record)) return false;
        if (previous && (previous.version !== p.version || p.dismissedFrom && !previous.dismissedFrom)
          && previous.status !== "blocked") {
          this.db.raw.prepare("INSERT INTO setup_result_history(id, version, payload) VALUES (?, ?, ?)")
            .run(previous.id, previous.version, JSON.stringify(previous));
        }
        return true;
      }).immediate();
    }
    const { id, version, origin, plan, status } = record.proposal;
    return this.db.raw.transaction(() => {
      if (!this.save(record)) return false;
      this.db.raw.prepare("INSERT INTO setup_reports(operation, machine, instance, payload) VALUES (?, ?, ?, ?)")
        .run("setup:" + id + ":" + version, record.machineId, plan.instanceId,
          JSON.stringify({ id, version, origin, status, turnId: record.turnId } satisfies Report));
      return true;
    }).immediate();
  }

  // Separate from the recent-card projection. A pending wake survives refresh,
  // dismissal and eviction from the most recent 100 results.
  reports(owner: Owner, operation?: string): PendingReport[] {
    const rows = (operation === undefined
      ? this.db.raw.prepare(`SELECT operation, payload, dispatch FROM setup_reports
          WHERE machine = ? AND instance = ? ORDER BY rowid`).all(owner.machineId, owner.instanceId)
      : this.db.raw.prepare(`SELECT operation, payload, dispatch FROM setup_reports
          WHERE operation = ? AND machine = ? AND instance = ?`).all(operation, owner.machineId, owner.instanceId)
    ) as { operation: string; payload: string; dispatch: string | null }[];
    return rows.map(({ operation, payload, dispatch }) => ({ operation, dispatch, ...JSON.parse(payload) as Report }));
  }

  // An in-memory queue receipt is not a dispatch. Fence only the final handoff
  // to the backend. Missing rows include already acknowledged operations.
  claimReport(owner: Owner, operation: string, dispatch: string) {
    if (this.db.raw.inTransaction) throw new Error("Report dispatch requires a durable claim.");
    return this.db.raw.prepare(`UPDATE setup_reports SET dispatch = ?
      WHERE operation = ? AND machine = ? AND instance = ? AND dispatch IS NULL`)
      .run(dispatch, operation, owner.machineId, owner.instanceId).changes === 1;
  }

  settleReport(owner: Owner, report: PendingReport, result: "accepted" | "uncertain" | "failed") {
    const db = this.db.raw;
    return db.transaction(() => {
      const deleted = db.prepare(`DELETE FROM setup_reports
        WHERE operation = ? AND machine = ? AND instance = ? AND dispatch IS ?`)
        .run(report.operation, owner.machineId, owner.instanceId, report.dispatch);
      if (!deleted.changes || result === "accepted") return false;
      const row = this.get(report.id);
      if (!row || row.proposal.version !== report.version) return false;
      if (result === "uncertain") row.proposal.deliveryUncertain = true;
      else row.proposal.deliveryFailed = true;
      row.sequence++;
      if (!this.save(row)) throw new Error("Unable to persist setup report status.");
      return true;
    }).immediate();
  }

  private save(record: SetupRecord) {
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
