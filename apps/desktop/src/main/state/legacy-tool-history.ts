import fs from "node:fs";
import type Database from "better-sqlite3";
import { TOOL_OUTPUT_WARNING_PERCENT, toolOutputWarningChars } from "@pwragent/shared/contracts/tool-output-incidents";
import { SQLITE_AUTO_VACUUM_INCREMENTAL } from "./state-db.js";
import {
  readStorageMaintenance, STORAGE_GRACE_MS, storageProcessAlive, writeStorageMaintenance,
} from "./storage-maintenance.js";

type Options = { now: number; hostPid: number; warningPercent?: number };

/**
 * Run once inside the startup worker. Keep candidate rowids, replay evidence,
 * deletion, reclamation and the receipt in one snapshot and one commit.
 * Killing the worker before commit leaves the entire operation retryable.
 */
export function retireLegacyToolHistory(db: Database.Database, options: Options): number | "busy" | "low-disk" {
  if (readStorageMaintenance(db).legacyToolHistoryRetired) return 0;
  return db.transaction(() => {
    const record = readStorageMaintenance(db);
    if (record.legacyToolHistoryRetired) return 0;
    const owners = db.prepare("SELECT process_id FROM app_runtime_instances WHERE exited_at IS NULL AND process_id != ?")
      .pluck().all(options.hostPid) as number[];
    if (owners.some(storageProcessAlive)) return "busy" as const;
    const freeBefore = db.pragma("freelist_count", { simple: true }) as number;
    let removed = 0;
    if (db.prepare("SELECT 1 FROM thread_tool_invocations LIMIT 1").get()) {
      if (!db.memory) {
        const disk = fs.statfsSync(db.name);
        const pages = db.pragma("page_count", { simple: true }) as number;
        const size = db.pragma("page_size", { simple: true }) as number;
        if (disk.bavail * disk.bsize < 3 * pages * size) return "low-disk" as const;
      }
      // Respect lower operator thresholds and keep anything that would have
      // been an incident under the original default.
      const percent = Math.min(TOOL_OUTPUT_WARNING_PERCENT, options.warningPercent ?? TOOL_OUTPUT_WARNING_PERCENT);
      removed = retireRows(db, options.now - STORAGE_GRACE_MS, toolOutputWarningChars(percent));
    }
    writeStorageMaintenance(db, { ...record, legacyToolHistoryRetired: true });
    if (removed && db.pragma("auto_vacuum", { simple: true }) === SQLITE_AUTO_VACUUM_INCREMENTAL) {
      // Coalesce page movement with the delete. Leave pre-existing free pages
      // to the normal daily budget. SQLite interprets a zero limit as unlimited.
      const released = (db.pragma("freelist_count", { simple: true }) as number) - freeBefore;
      if (released > 0) db.pragma("incremental_vacuum(" + released + ")");
    }
    return removed;
  }).immediate();
}

function retireRows(db: Database.Database, cutoff: number, threshold: number): number {
  // Materialize alert membership once, including old alerts without a turn.
  // Pre-v2 gates still count invocations. Preserve their turns even if the
  // backend is absent from the old payload.
  db.exec(`
    CREATE TEMP TABLE legacy_uncertain_threads(t TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT OR IGNORE INTO legacy_uncertain_threads
      SELECT thread_id FROM thread_tool_invocation_alerts
      WHERE invocation_ids IS NOT NULL AND CASE WHEN json_valid(invocation_ids)
        THEN json_type(invocation_ids) != 'array' ELSE 1 END;
    INSERT OR IGNORE INTO legacy_uncertain_threads
      SELECT thread_id FROM token_miser_objects WHERE CASE WHEN json_valid(payload)
        THEN json_extract(payload,'$.replayTrackingVersion') IS NOT 2
          AND COALESCE(length(json_extract(payload,'$.turnId')),0)=0
        ELSE 1 END;
    CREATE TEMP TABLE legacy_alert_ids(id TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT OR IGNORE INTO legacy_alert_ids
      SELECT value FROM thread_tool_invocation_alerts,
        json_each(CASE WHEN json_valid(invocation_ids) THEN invocation_ids END);
    INSERT OR IGNORE INTO legacy_alert_ids SELECT worst_invocation_id FROM thread_tool_invocation_alerts;
    CREATE TEMP TABLE legacy_protected(b TEXT, t TEXT, u TEXT, PRIMARY KEY(b,t,u)) WITHOUT ROWID;
    INSERT OR IGNORE INTO legacy_protected SELECT backend, thread_id, turn_id FROM thread_tool_invocation_alerts;
    INSERT OR IGNORE INTO legacy_protected
      SELECT backend, thread_id, turn_id FROM legacy_alert_ids a
      CROSS JOIN thread_tool_invocations i WHERE i.invocation_id=a.id;
    CREATE TEMP TABLE legacy_gate_turns(t TEXT, u TEXT, PRIMARY KEY(t,u)) WITHOUT ROWID;
    INSERT OR IGNORE INTO legacy_gate_turns
      WITH gates AS MATERIALIZED (
        SELECT thread_id, json_extract(payload,'$.threadId') AS owner, json_extract(payload,'$.turnId') AS turn
        FROM token_miser_objects
        WHERE CASE WHEN json_valid(payload) THEN json_extract(payload,'$.replayTrackingVersion') IS NOT 2 END
      )
      SELECT thread_id, turn FROM gates UNION ALL SELECT owner, turn FROM gates;
    CREATE TEMP TABLE legacy_candidates(id INTEGER PRIMARY KEY, retire INTEGER NOT NULL);
  `);
  db.prepare(`
    INSERT INTO legacy_candidates
    SELECT i.rowid, i.noisy=0 AND i.noisy_reason IS NULL AND i.output_chars < ? AND i.output_truncated=0
      AND i.finding_id IS NULL AND i.status IN ('completed','failed')
    FROM (
      SELECT backend, thread_id, turn_id FROM thread_tool_invocations h
      WHERE length(turn_id)>0
      GROUP BY backend, thread_id, turn_id
      HAVING MAX(MAX(observed_at,updated_at)) < ?
        AND MIN(source='live' AND incident_only=0 AND status IN ('completed','failed','cancelled'))=1
        AND COUNT(DISTINCT item_id)=COUNT(*)
        AND NOT EXISTS (SELECT 1 FROM legacy_gate_turns WHERE t=h.thread_id AND u=h.turn_id)
        AND thread_id NOT IN legacy_uncertain_threads
        AND NOT EXISTS (SELECT 1 FROM legacy_protected WHERE b=h.backend AND t=h.thread_id AND u=h.turn_id)
        AND NOT EXISTS (SELECT 1 FROM thread_tool_analysis a WHERE a.backend=h.backend AND a.thread_id=h.thread_id)
        AND NOT EXISTS (SELECT 1 FROM thread_tool_turn_summaries s
          WHERE s.backend=h.backend AND s.thread_id=h.thread_id AND s.turn_id=h.turn_id)
    ) eligible JOIN thread_tool_invocations i USING (backend,thread_id,turn_id)
  `).run(threshold, cutoff);

  // Read accounting orders ties by descending invocation ID. Walking that
  // order backwards counts later trips before we discard the small calls.
  // Prepend historical summaries so Dreaming's recent window keeps live pairs.
  db.exec(`
    INSERT INTO thread_tool_turn_summaries(rowid,backend,thread_id,turn_id,replays,procedures)
    SELECT MIN(1,COALESCE((SELECT MIN(rowid) FROM thread_tool_turn_summaries),1)) - ROW_NUMBER() OVER (),
      backend,thread_id,turn_id,json_group_array(json_array(item_id,later)), '[]'
    FROM (
      SELECT backend,thread_id,turn_id,item_id,retire,
        ROW_NUMBER() OVER (turn_order ORDER BY observed_at DESC,invocation_id ASC)-1 AS later,
        MAX(retire) OVER turn_order AS changed
      FROM legacy_candidates c CROSS JOIN thread_tool_invocations i WHERE i.rowid=c.id
      WINDOW turn_order AS (PARTITION BY backend,thread_id,turn_id)
    ) WHERE changed AND NOT retire GROUP BY backend,thread_id,turn_id;
  `);
  const { changes } = db.prepare(`
    DELETE FROM thread_tool_invocations WHERE rowid IN (SELECT id FROM legacy_candidates WHERE retire)
  `).run();
  db.exec(`
    DROP TABLE legacy_candidates;
    DROP TABLE legacy_gate_turns;
    DROP TABLE legacy_protected;
    DROP TABLE legacy_alert_ids;
    DROP TABLE legacy_uncertain_threads;
  `);
  return changes;
}
