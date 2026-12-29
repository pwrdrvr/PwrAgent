import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { setTimeout as pause } from "node:timers/promises";

import { antigravityRolloutsCompactionDue, STORAGE_INTERVAL_MS } from "@pwragent/owner-core/storage-maintenance-storage";
import type { StartupStorageMaintenanceWork, StorageMaintenanceRecord, StorageThreadIdentity } from "@pwragent/owner-core/storage-maintenance-storage";
import { SQLITE_AUTO_VACUUM_INCREMENTAL, SQLITE_AUTO_VACUUM_NONE } from "./state-db.js";

export { STORAGE_HISTORY_DEFAULT, STORAGE_MIN_BYTES, STORAGE_INTERVAL_MS, storageHistoryPolicy, storageMaintenanceDue } from "@pwragent/owner-core/storage-maintenance-storage";
export type { StorageMaintenanceRecord, StorageThreadIdentity } from "@pwragent/owner-core/storage-maintenance-storage";

export const STORAGE_GRACE_MS = 7 * STORAGE_INTERVAL_MS;
export const STORAGE_MAINTENANCE_KEY = "storage_maintenance_v1";
export { STORAGE_RETENTION_SCHEMA } from "@pwragent/sqlite-storage/state-schema";

export function readStorageMaintenance(db: Database.Database): StorageMaintenanceRecord {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(STORAGE_MAINTENANCE_KEY) as { value: string } | undefined;
  try {
    const value = row ? JSON.parse(row.value) : {};
    if (!value || typeof value !== "object") return {};
    return {
      historyEnabled: typeof value.historyEnabled === "boolean" ? value.historyEnabled : undefined,
      attemptedAt: Number.isFinite(value.attemptedAt) ? value.attemptedAt : undefined,
      completedAt: Number.isFinite(value.completedAt) ? value.completedAt : undefined,
      ownerPid: Number.isSafeInteger(value.ownerPid) ? value.ownerPid : undefined,
      antigravityRolloutsCompactionAttemptedAt: Number.isFinite(value.antigravityRolloutsCompactionAttemptedAt)
        ? value.antigravityRolloutsCompactionAttemptedAt : undefined,
      antigravityRolloutsCompacted: value.antigravityRolloutsCompacted === true ? true : undefined,
      legacyToolHistoryRetired: value.legacyToolHistoryRetired === true ? true : undefined,
    };
  } catch { return {}; }
}

export function writeStorageMaintenance(db: Database.Database, state: StorageMaintenanceRecord): void {
  db.prepare("INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(STORAGE_MAINTENANCE_KEY, JSON.stringify(state));
}

export function setStorageHistoryPreference(db: Database.Database, historyEnabled: boolean): void {
  const record = readStorageMaintenance(db);
  if (record.historyEnabled !== historyEnabled) writeStorageMaintenance(db, { ...record, historyEnabled });
}

export function storageProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function claimStorageMaintenance(
  db: Database.Database,
  now = Date.now(),
  requested: StartupStorageMaintenanceWork = { database: true, antigravityRollouts: false },
): StartupStorageMaintenanceWork | undefined {
  return db.transaction(() => {
    const record = readStorageMaintenance(db);
    if (record.ownerPid && storageProcessAlive(record.ownerPid)) return undefined;
    const database = requested.database && (record.attemptedAt === undefined || now - record.attemptedAt >= STORAGE_INTERVAL_MS);
    const antigravityRollouts = requested.antigravityRollouts && antigravityRolloutsCompactionDue(record, now);
    if (!database && !antigravityRollouts) return undefined;
    writeStorageMaintenance(db, {
      ...record, ownerPid: process.pid,
      ...(database ? { attemptedAt: now } : {}),
      ...(antigravityRollouts ? { antigravityRolloutsCompactionAttemptedAt: now } : {}),
    });
    return { database, antigravityRollouts };
  }).immediate();
}

const MIB = 1024 * 1024;
const DAILY_RECLAIM_BYTES = 32 * MIB;
const RECLAIM_SLICE_BYTES = MIB;
// Relocating a page can also dirty its parent, pointer maps, and freelist
// pages. Keep room for those frames before starting each 1 MiB slice.
const RECLAIM_SLICE_WAL_HEADROOM_BYTES = 8 * MIB;
const LEGACY_REBUILD_MIN_FREE_BYTES = 64 * MIB;

type StorageCompaction = "skip" | "checkpoint" | "incremental" | "legacy-rebuild";

export class StorageCompactionLowDiskError extends Error {
  constructor() {
    super("Not enough free disk space for the next incremental reclamation slice");
  }
}

function hasUncheckpointedShrink(db: Database.Database): boolean {
  if (db.memory) return false;
  const physicalBytes = fs.statSync(db.name, { throwIfNoEntry: false })?.size ?? 0;
  const pageCount = db.pragma("page_count", { simple: true }) as number;
  const pageSize = db.pragma("page_size", { simple: true }) as number;
  return physicalBytes > pageCount * pageSize;
}

function truncateStorageWal(db: Database.Database): void {
  const [checkpoint] = db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
  if (checkpoint.busy !== 0) throw new Error("Storage compaction is waiting for another database reader");
}

export function planStorageCompaction(db: Database.Database): StorageCompaction {
  const freePages = db.pragma("freelist_count", { simple: true }) as number;
  if (freePages === 0) {
    // A blocked checkpoint can leave a committed shrink in the WAL even
    // after incremental vacuum used the last free page.
    return hasUncheckpointedShrink(db) ? "checkpoint" : "skip";
  }
  const mode = db.pragma("auto_vacuum", { simple: true });
  if (mode === SQLITE_AUTO_VACUUM_INCREMENTAL) return "incremental";
  if (mode !== SQLITE_AUTO_VACUUM_NONE) return "skip";

  // A legacy profile needs one full rewrite to install pointer-map pages.
  // Require enough whole free pages to justify rewriting the live database.
  const pageSize = db.pragma("page_size", { simple: true }) as number;
  const pageCount = db.pragma("page_count", { simple: true }) as number;
  return freePages * pageSize >= LEGACY_REBUILD_MIN_FREE_BYTES && freePages * 10 >= pageCount
    ? "legacy-rebuild" : "skip";
}

export async function compactStorage(
  db: Database.Database,
  strategy = planStorageCompaction(db),
): Promise<number> {
  const pageSize = db.pragma("page_size", { simple: true }) as number;
  if (strategy === "legacy-rebuild") {
    db.pragma("auto_vacuum=INCREMENTAL");
    db.exec("VACUUM");
  } else if (strategy === "incremental") {
    const slicePages = Math.floor(RECLAIM_SLICE_BYTES / pageSize);
    const dailyPages = Math.floor(DAILY_RECLAIM_BYTES / pageSize);
    let remaining = dailyPages;
    while (remaining > 0) {
      const freePages = db.pragma("freelist_count", { simple: true }) as number;
      if (freePages === 0) break;
      if (!db.memory) {
        const { bavail, bsize } = fs.statfsSync(db.name);
        if (bavail * bsize < RECLAIM_SLICE_WAL_HEADROOM_BYTES) {
          if (remaining < dailyPages || hasUncheckpointedShrink(db)) truncateStorageWal(db);
          throw new StorageCompactionLowDiskError();
        }
      }
      const pages = Math.min(freePages, slicePages, remaining);
      // This static PRAGMA cannot use parameters. The only input is a
      // bounded page count from SQLite's own freelist.
      db.pragma("incremental_vacuum(" + pages + ")");
      remaining -= pages;
      if (remaining > 0 && freePages > pages) await pause(5);
    }
  }
  if (strategy !== "skip") truncateStorageWal(db);
  return (db.pragma("page_count", { simple: true }) as number) * pageSize;
}

export function fenceStorageRetention(db: Database.Database, identity: StorageThreadIdentity): void {
  if (identity.backend !== "codex") return;
  db.prepare(`INSERT INTO token_miser_retention(thread_key,generation,archived) VALUES (?,?,1)
    ON CONFLICT(thread_key) DO UPDATE SET generation=excluded.generation,archived=1
    WHERE token_miser_retention.archived=0`)
    .run(createHash("sha256").update(identity.threadId).digest("hex"), randomUUID());
}

/** Only lifecycle events or positive provider observations may call this. */
export function observeStorageArchive(db: Database.Database, backend: string, threadId: string, archived: boolean, now = Date.now(), verifiedArchiveTime = false): void {
  if (archived) {
    if (verifiedArchiveTime) {
      db.prepare(`INSERT INTO thread_storage_retention(backend,thread_id,archived_at) VALUES (?,?,?)
        ON CONFLICT(backend,thread_id) DO UPDATE SET archived_at=excluded.archived_at
        WHERE excluded.archived_at > thread_storage_retention.archived_at`).run(backend, threadId, now);
    } else {
      db.prepare("INSERT OR IGNORE INTO thread_storage_retention(backend,thread_id,archived_at) VALUES (?,?,?)").run(backend, threadId, now);
    }
  } else {
    db.prepare("DELETE FROM thread_storage_retention WHERE backend=? AND thread_id=?").run(backend, threadId);
  }
}

// Metadata predating backend attribution belongs to Codex. A peer can update
// the payload without replacing the original indexed thread_id. Require both
// identities to agree and never settle a charge against another provider.
const REMOVABLE_GATE = `(
  CASE WHEN json_valid(gate.payload) THEN
    COALESCE(json_extract(gate.payload, '$.backend'), json_extract(gate.payload, '$.captureBackend'), 'codex') = @backend
    AND COALESCE(json_extract(gate.payload, '$.threadId'), gate.thread_id) = gate.thread_id
    AND (
      json_type(gate.payload, '$.helperUsage.tokenUsage') IS NOT 'object'
      OR EXISTS (SELECT 1 FROM thread_usage_lines AS line
        WHERE line.backend=@backend AND line.thread_id=gate.thread_id AND line.status!='superseded'
          AND line.source_item_id='system:token-miser:' || gate.object_id)
      OR EXISTS (SELECT 1 FROM thread_usage_lines AS line
        WHERE line.backend=@backend AND line.parent_thread_id=gate.thread_id AND line.status!='superseded'
          AND line.source_item_id='system:token-miser:' || gate.object_id)
    )
  ELSE @backend='codex' END
)`;

export function eligibleStorageThreads(db: Database.Database, archived: StorageThreadIdentity[], now: number): StorageThreadIdentity[] {
  // Archive receipts preserve the grace period, not a permanent cleanup queue.
  // Probe the detail indexes without loading payloads; completed archives drop
  // out naturally, and interrupted cleanup or late writes remain discoverable.
  // Keep the gate predicate in sync with the deletion query. A preserved
  // helper charge alone does not make a thread eligible for cleanup.
  const lookup = db.prepare(`SELECT 1 FROM thread_storage_retention
    WHERE backend=@backend AND thread_id=@threadId AND archived_at<=@cutoff
      AND (
        EXISTS (SELECT 1 FROM thread_tool_invocation_alerts WHERE backend=@backend AND thread_id=@threadId)
        OR EXISTS (SELECT 1 FROM thread_tool_invocations WHERE backend=@backend AND thread_id=@threadId)
        OR EXISTS (SELECT 1 FROM thread_tool_turn_summaries WHERE backend=@backend AND thread_id=@threadId)
        OR EXISTS (SELECT 1 FROM thread_tool_analysis WHERE backend=@backend AND thread_id=@threadId)
        OR (@backend='codex' AND EXISTS (SELECT 1 FROM token_miser_observations WHERE thread_id=@threadId))
        OR EXISTS (SELECT 1 FROM token_miser_objects AS gate WHERE gate.thread_id=@threadId AND ` + REMOVABLE_GATE + `)
      )`);
  return archived.filter((identity) => lookup.get({ backend: identity.backend, threadId: identity.threadId, cutoff: now - STORAGE_GRACE_MS }) !== undefined);
}

export function createStorageArchiveGraceReader(db: Database.Database, identity: StorageThreadIdentity): (now: number) => boolean {
  const receipt = db.prepare("SELECT 1 FROM thread_storage_retention WHERE backend=? AND thread_id=? AND archived_at<=?");
  return (now) => receipt.get(identity.backend, identity.threadId, now - STORAGE_GRACE_MS) !== undefined;
}

type StorageDetailSlice = {
  run(limit?: number): { changes: number; more: boolean };
};

export function createTokenMiserGateSlice(db: Database.Database, threadId: string, backend = "codex"): StorageDetailSlice {
  type Candidate = { rowid: number; created_at: number };
  const first = db.prepare(`SELECT rowid, created_at FROM token_miser_objects
    WHERE thread_id=? ORDER BY created_at, rowid LIMIT ?`);
  // The time index orders equal timestamps by rowid. Seek both explicitly
  // so even a large group of tied timestamps fits the candidate bound.
  const tied = db.prepare(`SELECT rowid, created_at FROM token_miser_objects
    WHERE thread_id=? AND created_at=? AND rowid>? ORDER BY rowid LIMIT ?`);
  const later = db.prepare(`SELECT rowid, created_at FROM token_miser_objects
    WHERE thread_id=? AND created_at>? ORDER BY created_at, rowid LIMIT ?`);
  const inspect = db.prepare(`SELECT gate.rowid, 192
      + length(CAST(gate.object_id AS BLOB))
      + length(CAST(gate.thread_id AS BLOB))
      + length(CAST(gate.payload AS BLOB)) AS bytes,
    ` + REMOVABLE_GATE + ` AS removable
    FROM json_each(@requested) AS requested
    CROSS JOIN token_miser_objects AS gate ON gate.rowid=requested.value`);
  const remove = db.prepare("DELETE FROM token_miser_objects WHERE rowid IN (SELECT value FROM json_each(?))");
  let after: Candidate | undefined;
  return {
    run(limit = 128) {
      const candidates = (after
        ? tied.all(threadId, after.created_at, after.rowid, limit)
        : first.all(threadId, limit)) as Candidate[];
      if (after && candidates.length < limit) {
        candidates.push(...later.all(threadId, after.created_at, limit - candidates.length) as Candidate[]);
      }
      const rows = inspect.all({ backend, requested: JSON.stringify(candidates.map((row) => row.rowid)) }) as Array<{
        rowid: number; removable: number; bytes: number;
      }>;
      const byId = new Map(rows.map((row) => [row.rowid, row]));
      const deletions: number[] = [];
      const maxBytes = 262144;
      let bytes = 0;
      let more = candidates.length === limit;
      for (const candidate of candidates) {
        const row = byId.get(candidate.rowid)!;
        if (row.removable && row.bytes <= maxBytes) {
          if (bytes + row.bytes > maxBytes) {
            more = true;
            break;
          }
          bytes += row.bytes;
          deletions.push(candidate.rowid);
        }
        // Protected and oversized gates count against this slice and don't
        // prevent the next slice from reaching later candidates.
        after = candidate;
      }
      const changes = deletions.length ? remove.run(JSON.stringify(deletions)).changes : 0;
      return { changes, more };
    },
  };
}

// Slice indexed candidates by rows and bytes. Keep oversized records intact.
// These explicit column lists must track schema changes; metadata is never deleted.
export function storageDetailSlices(db: Database.Database, identity: StorageThreadIdentity): StorageDetailSlice[] {
  const operations = [
    {
      codexOnly: false,
      sql: `DELETE FROM thread_tool_invocation_alerts WHERE rowid IN (
        SELECT rowid FROM (
          SELECT rowid, SUM(bytes) OVER (ORDER BY rowid) AS total_bytes FROM (
            SELECT rowid, 192
              + COALESCE(length(CAST(alert_id AS BLOB)),0)
              + COALESCE(length(CAST(backend AS BLOB)),0)
              + COALESCE(length(CAST(thread_id AS BLOB)),0)
              + COALESCE(length(CAST(turn_id AS BLOB)),0)
              + COALESCE(length(CAST(kind AS BLOB)),0)
              + COALESCE(length(CAST(severity AS BLOB)),0)
              + COALESCE(length(CAST(tool_name AS BLOB)),0)
              + COALESCE(length(CAST(session_id AS BLOB)),0)
              + COALESCE(length(CAST(process_id AS BLOB)),0)
              + COALESCE(length(CAST(invocation_ids AS BLOB)),0)
              + COALESCE(length(CAST(worst_invocation_id AS BLOB)),0)
              + COALESCE(length(CAST(message AS BLOB)),0)
              + COALESCE(length(CAST(suggested_prompt AS BLOB)),0) AS bytes
            FROM thread_tool_invocation_alerts WHERE backend=? AND thread_id=? LIMIT ?
          ) WHERE bytes <= 262144
        ) WHERE total_bytes <= 262144
      )`,
    },
    {
      codexOnly: false,
      sql: `DELETE FROM thread_tool_invocations WHERE rowid IN (
        SELECT rowid FROM (
          SELECT rowid, SUM(bytes) OVER (ORDER BY rowid) AS total_bytes FROM (
            SELECT rowid, 192
              + COALESCE(length(CAST(invocation_id AS BLOB)),0)
              + COALESCE(length(CAST(finding_id AS BLOB)),0)
              + COALESCE(length(CAST(backend AS BLOB)),0)
              + COALESCE(length(CAST(thread_id AS BLOB)),0)
              + COALESCE(length(CAST(turn_id AS BLOB)),0)
              + COALESCE(length(CAST(item_id AS BLOB)),0)
              + COALESCE(length(CAST(tool_name AS BLOB)),0)
              + COALESCE(length(CAST(normalized_command AS BLOB)),0)
              + COALESCE(length(CAST(category AS BLOB)),0)
              + COALESCE(length(CAST(status AS BLOB)),0)
              + COALESCE(length(CAST(session_id AS BLOB)),0)
              + COALESCE(length(CAST(process_id AS BLOB)),0)
              + COALESCE(length(CAST(output_state AS BLOB)),0)
              + COALESCE(length(CAST(source AS BLOB)),0)
              + COALESCE(length(CAST(noisy_reason AS BLOB)),0)
              + COALESCE(length(CAST(suggested_prompt AS BLOB)),0) AS bytes
            FROM thread_tool_invocations WHERE backend=? AND thread_id=? LIMIT ?
          ) WHERE bytes <= 262144
        ) WHERE total_bytes <= 262144
      )`,
    },
    {
      codexOnly: false,
      sql: `DELETE FROM thread_tool_turn_summaries WHERE rowid IN (
        SELECT rowid FROM (
          SELECT rowid, SUM(bytes) OVER (ORDER BY rowid) AS total_bytes FROM (
            SELECT rowid, 192 + length(CAST(backend AS BLOB)) + length(CAST(thread_id AS BLOB))
              + length(CAST(turn_id AS BLOB)) + length(CAST(replays AS BLOB)) + length(CAST(procedures AS BLOB)) AS bytes
            FROM thread_tool_turn_summaries WHERE backend=? AND thread_id=? LIMIT ?
          ) WHERE bytes <= 262144
        ) WHERE total_bytes <= 262144
      )`,
    },
    {
      codexOnly: false,
      sql: `DELETE FROM thread_tool_analysis WHERE rowid IN (
        SELECT rowid FROM (
          SELECT rowid, SUM(bytes) OVER (ORDER BY rowid) AS total_bytes FROM (
            SELECT rowid, 192
              + COALESCE(length(CAST(backend AS BLOB)),0)
              + COALESCE(length(CAST(thread_id AS BLOB)),0)
              + COALESCE(length(CAST(analyzer_version AS BLOB)),0)
              + COALESCE(length(CAST(completeness AS BLOB)),0)
              + COALESCE(length(CAST(scanned_through AS BLOB)),0)
              + COALESCE(length(CAST(explanation AS BLOB)),0) AS bytes
            FROM thread_tool_analysis WHERE backend=? AND thread_id=? LIMIT ?
          ) WHERE bytes <= 262144
        ) WHERE total_bytes <= 262144
      )`,
    },
    {
      codexOnly: true,
      sql: `DELETE FROM token_miser_observations WHERE rowid IN (
        SELECT rowid FROM (
          SELECT rowid, SUM(bytes) OVER (ORDER BY rowid) AS total_bytes FROM (
            SELECT rowid, 192
              + COALESCE(length(CAST(observation_id AS BLOB)),0)
              + COALESCE(length(CAST(thread_id AS BLOB)),0)
              + COALESCE(length(CAST(payload AS BLOB)),0) AS bytes
            FROM token_miser_observations WHERE thread_id=? LIMIT ?
          ) WHERE bytes <= 262144
        ) WHERE total_bytes <= 262144
      )`,
    },
  ];
  const slices: StorageDetailSlice[] = operations.filter((operation) => !operation.codexOnly || identity.backend === "codex").map((operation) => {
    const statement = db.prepare(operation.sql);
    const keys = operation.codexOnly ? [identity.threadId] : [identity.backend, identity.threadId];
    return { run(limit = 128) {
      const { changes } = statement.run(...keys, limit);
      return { changes, more: changes > 0 };
    } };
  });
  slices.push(createTokenMiserGateSlice(db, identity.threadId, identity.backend));
  return slices;
}
