import {
  DEFAULT_FACTORY_QUEUE_SNOOZE_MS,
  normalizeFactoryQueueSnoozeRepositoryKey,
  type FactoryQueueSnoozeRecord,
} from "@pwragent/shared/factory-proof";
import type { StateDb } from "./state-db.js";

type SnoozeRow = {
  repository_key: string;
  pr_number: number;
  head_oid: string;
  snoozed_until: number;
  snoozed_at: number;
};

function rowToRecord(row: SnoozeRow): FactoryQueueSnoozeRecord {
  return {
    repositoryKey: row.repository_key,
    prNumber: row.pr_number,
    headOid: row.head_oid,
    snoozedUntil: row.snoozed_until,
    snoozedAt: row.snoozed_at,
  };
}

/**
 * Durable profile-scoped Factory Queue snoozes.
 *
 * SQLite write discipline:
 * - `list()` and `get()` perform ZERO writes (expired snoozes are filtered at read time).
 * - `snooze()` performs 0 writes when an identical `(headOid, snoozedUntil)` is already stored,
 *   and 1 commit otherwise.
 * - `unsnooze()` performs 0 writes when no row exists, and 1 commit when removing an entry.
 */
export class SqliteFactoryQueueSnoozeStore {
  constructor(private readonly db: StateDb) {}

  list(now: number = Date.now()): FactoryQueueSnoozeRecord[] {
    const rows = this.db.raw.prepare(
      `SELECT repository_key, pr_number, head_oid, snoozed_until, snoozed_at
         FROM factory_queue_snoozes
        WHERE snoozed_until > ?
        ORDER BY snoozed_at DESC, repository_key ASC, pr_number ASC`,
    ).all(now) as SnoozeRow[];
    return rows.map(rowToRecord);
  }

  get(repositoryKey: string, prNumber: number): FactoryQueueSnoozeRecord | undefined {
    const repo = normalizeFactoryQueueSnoozeRepositoryKey(repositoryKey);
    if (!repo || !Number.isInteger(prNumber) || prNumber <= 0) return undefined;
    const row = this.db.raw.prepare(
      `SELECT repository_key, pr_number, head_oid, snoozed_until, snoozed_at
         FROM factory_queue_snoozes
        WHERE repository_key = ? AND pr_number = ?`,
    ).get(repo, prNumber) as SnoozeRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  snooze(params: {
    repositoryKey: string;
    prNumber: number;
    headOid: string;
    snoozedUntil?: number;
    now?: number;
  }): FactoryQueueSnoozeRecord {
    const repo = normalizeFactoryQueueSnoozeRepositoryKey(params.repositoryKey);
    if (!repo) throw new Error("Repository key is required to snooze a pull request.");
    if (!Number.isInteger(params.prNumber) || params.prNumber <= 0) {
      throw new Error("A positive pull request number is required.");
    }
    const headOid = params.headOid.trim().toLowerCase();
    if (!headOid) throw new Error("Pull request head OID is required to snooze.");

    const now = params.now ?? Date.now();
    const snoozedUntil = params.snoozedUntil !== undefined && Number.isFinite(params.snoozedUntil)
      ? Math.max(now + 1, Math.trunc(params.snoozedUntil))
      : now + DEFAULT_FACTORY_QUEUE_SNOOZE_MS;

    const existing = this.get(repo, params.prNumber);
    if (existing && existing.headOid === headOid && existing.snoozedUntil === snoozedUntil) {
      return existing;
    }

    this.db.raw.prepare(
      `INSERT INTO factory_queue_snoozes (repository_key, pr_number, head_oid, snoozed_until, snoozed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(repository_key, pr_number) DO UPDATE SET
         head_oid = excluded.head_oid,
         snoozed_until = excluded.snoozed_until,
         snoozed_at = excluded.snoozed_at`,
    ).run(repo, params.prNumber, headOid, snoozedUntil, now);

    return {
      repositoryKey: repo,
      prNumber: params.prNumber,
      headOid,
      snoozedUntil,
      snoozedAt: now,
    };
  }

  unsnooze(params: { repositoryKey: string; prNumber: number }): boolean {
    const repo = normalizeFactoryQueueSnoozeRepositoryKey(params.repositoryKey);
    if (!repo || !Number.isInteger(params.prNumber) || params.prNumber <= 0) return false;
    const existing = this.get(repo, params.prNumber);
    if (!existing) return false;
    const result = this.db.raw.prepare(
      `DELETE FROM factory_queue_snoozes WHERE repository_key = ? AND pr_number = ?`,
    ).run(repo, params.prNumber);
    return result.changes > 0;
  }
}
