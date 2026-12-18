import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  FACTORY_CONTINUATION_MAX_HANDLED_PRS,
  type FactoryContinuationHandledPr,
  type FactoryThreadContinuationRecord,
} from "@pwragent/shared/factory-continuation";
import type { StateDb } from "./state-db.js";

type ThreadContinuationRow = {
  thread_key: string;
  backend: string;
  thread_id: string;
  loop_enabled: number;
  paused_until: number | null;
  wave_count: number;
  handled_prs_json: string;
  updated_at: number;
};

export function threadContinuationKey(backend: AppServerBackendKind, threadId: string): string {
  return `${backend}:${threadId}`;
}

function parseHandledPrs(raw: string | null | undefined): FactoryContinuationHandledPr[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const items: FactoryContinuationHandledPr[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.prKey !== "string" || !obj.prKey) continue;
      if (typeof obj.prNumber !== "number" || !Number.isSafeInteger(obj.prNumber) || obj.prNumber <= 0) continue;
      if (obj.status !== "dispatched" && obj.status !== "dismissed" && obj.status !== "failed") continue;
      if (typeof obj.at !== "number" || !Number.isFinite(obj.at)) continue;
      items.push({
        prKey: obj.prKey,
        prNumber: obj.prNumber,
        ...(typeof obj.prUrl === "string" && obj.prUrl ? { prUrl: obj.prUrl } : {}),
        ...(typeof obj.mergeCommitSha === "string" && obj.mergeCommitSha ? { mergeCommitSha: obj.mergeCommitSha } : {}),
        status: obj.status,
        at: obj.at,
        ...(typeof obj.wave === "number" && Number.isSafeInteger(obj.wave) ? { wave: obj.wave } : {}),
        ...(typeof obj.turnId === "string" && obj.turnId ? { turnId: obj.turnId } : {}),
        ...(typeof obj.error === "string" && obj.error ? { error: obj.error } : {}),
      });
    }
    return items.slice(-FACTORY_CONTINUATION_MAX_HANDLED_PRS);
  } catch {
    return [];
  }
}

function rowToRecord(row: ThreadContinuationRow): FactoryThreadContinuationRecord {
  return {
    backend: row.backend as AppServerBackendKind,
    threadId: row.thread_id,
    loopEnabled: row.loop_enabled === 1,
    ...(row.paused_until !== null ? { pausedUntil: row.paused_until } : {}),
    waveCount: Math.max(0, Math.trunc(row.wave_count)),
    handledPrs: parseHandledPrs(row.handled_prs_json),
    updatedAt: row.updated_at,
  };
}

function serializeRecord(record: FactoryThreadContinuationRecord) {
  const handled = record.handledPrs
    .slice(-FACTORY_CONTINUATION_MAX_HANDLED_PRS)
    .map((entry) => ({
      prKey: entry.prKey.slice(0, 200),
      prNumber: Math.trunc(entry.prNumber),
      ...(entry.prUrl ? { prUrl: entry.prUrl.slice(0, 400) } : {}),
      ...(entry.mergeCommitSha ? { mergeCommitSha: entry.mergeCommitSha.slice(0, 64) } : {}),
      status: entry.status,
      at: entry.at,
      ...(entry.wave !== undefined ? { wave: Math.trunc(entry.wave) } : {}),
      ...(entry.turnId ? { turnId: entry.turnId.slice(0, 128) } : {}),
      ...(entry.error ? { error: entry.error.slice(0, 240) } : {}),
    }));
  return {
    loopEnabled: record.loopEnabled ? 1 : 0,
    pausedUntil: record.pausedUntil ?? null,
    waveCount: Math.max(0, Math.trunc(record.waveCount)),
    handledPrsJson: JSON.stringify(handled),
  };
}

/**
 * Durable profile-scoped multi-PR post-merge continuation state per thread.
 *
 * Cleanly separate from `SqliteFactoryWorkflowRunStore` (which is scoped to a
 * single pre-PR branch and cleared on PR open).
 *
 * Persistence & write discipline:
 * - Stores continuation metadata and PR idempotency keys only (never prompt text or transcripts).
 * - Reads perform ZERO writes.
 * - `upsert()` compares serialized columns and performs 0 commits on no-op, 1 commit on change.
 */
export class SqliteFactoryThreadContinuationStore {
  constructor(private readonly db: StateDb) {}

  get(backend: AppServerBackendKind, threadId: string): FactoryThreadContinuationRecord | undefined {
    const key = threadContinuationKey(backend, threadId);
    const row = this.db.raw.prepare(
      `SELECT thread_key, backend, thread_id, loop_enabled, paused_until, wave_count,
              handled_prs_json, updated_at
         FROM factory_thread_continuations
        WHERE thread_key = ?`,
    ).get(key) as ThreadContinuationRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  list(limit = 500): FactoryThreadContinuationRecord[] {
    const bounded = Math.max(1, Math.min(2000, Math.trunc(limit)));
    const rows = this.db.raw.prepare(
      `SELECT thread_key, backend, thread_id, loop_enabled, paused_until, wave_count,
              handled_prs_json, updated_at
         FROM factory_thread_continuations
        ORDER BY updated_at DESC
        LIMIT ?`,
    ).all(bounded) as ThreadContinuationRow[];
    return rows.map(rowToRecord);
  }

  upsert(record: FactoryThreadContinuationRecord): { changed: boolean; record: FactoryThreadContinuationRecord } {
    const key = threadContinuationKey(record.backend, record.threadId);
    const serialized = serializeRecord(record);
    const existing = this.db.raw.prepare(
      `SELECT loop_enabled, paused_until, wave_count, handled_prs_json
         FROM factory_thread_continuations
        WHERE thread_key = ?`,
    ).get(key) as Omit<ThreadContinuationRow, "thread_key" | "backend" | "thread_id" | "updated_at"> | undefined;

    if (
      existing
      && existing.loop_enabled === serialized.loopEnabled
      && existing.paused_until === serialized.pausedUntil
      && existing.wave_count === serialized.waveCount
      && existing.handled_prs_json === serialized.handledPrsJson
    ) {
      return { changed: false, record };
    }

    this.db.raw.prepare(
      `INSERT INTO factory_thread_continuations (
         thread_key, backend, thread_id, loop_enabled, paused_until, wave_count,
         handled_prs_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_key) DO UPDATE SET
         loop_enabled = excluded.loop_enabled,
         paused_until = excluded.paused_until,
         wave_count = excluded.wave_count,
         handled_prs_json = excluded.handled_prs_json,
         updated_at = excluded.updated_at`,
    ).run(
      key,
      record.backend,
      record.threadId,
      serialized.loopEnabled,
      serialized.pausedUntil,
      serialized.waveCount,
      serialized.handledPrsJson,
      record.updatedAt,
    );
    return { changed: true, record };
  }

  delete(backend: AppServerBackendKind, threadId: string): boolean {
    const key = threadContinuationKey(backend, threadId);
    const result = this.db.raw.prepare(
      `DELETE FROM factory_thread_continuations WHERE thread_key = ?`,
    ).run(key);
    return result.changes > 0;
  }
}
