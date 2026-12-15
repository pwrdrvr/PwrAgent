import type { SavingsEvent, SavingsReader } from "@pwragent/owner-core/automation-savings-ledger";
import type { StateDb } from "./state-db";
import { sqliteUsageActivityChangeVersion } from "./sqlite-usage-activity-change-version";

export const AUTOMATION_SAVINGS_SCHEMA = `
  CREATE INDEX IF NOT EXISTS automation_dreaming_schedule ON automations(status, updated_at DESC, automation_id)
    WHERE status IN ('enabled', 'paused')
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.scriptSlug') END = 'dreaming';
  CREATE INDEX IF NOT EXISTS automation_runs_completed ON automation_runs(completed_at DESC)
    WHERE status = 'completed';
  CREATE VIEW IF NOT EXISTS automation_savings_usage AS
    SELECT l.rowid AS line_id, l.backend, l.thread_id, l.turn_id, l.scope, l.updated_at, l.total_cost_micros,
      COALESCE(t.completed_at, l.completed_at, CASE WHEN l.scope = 'monitor' THEN l.created_at END) AS ended
    FROM thread_usage_lines l LEFT JOIN thread_usage_turns t ON t.usage_turn_id = l.usage_turn_id
    WHERE l.status != 'superseded' AND l.currency = 'USD' AND l.price_status != 'unpriced'
      AND l.total_cost_micros >= 0 AND COALESCE(l.turn_usage_attributed, 1) = 1
      AND (l.scope = 'turn' OR (l.scope = 'monitor' AND l.status = 'finalized'));
  -- Cluster new ledgers by time for range reads and expiry. Keep a unique
  -- key for idempotent admission. Older indexed rowid tables remain
  -- compatible, without a table rewrite on profile open.
  CREATE TABLE IF NOT EXISTS automation_savings (
    id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, kind TEXT NOT NULL, slug TEXT NOT NULL,
    run_id TEXT NOT NULL, units INTEGER NOT NULL, measured INTEGER NOT NULL,
    estimated INTEGER NOT NULL, tokens INTEGER NOT NULL,
    backend TEXT, thread_id TEXT, turn_id TEXT, PRIMARY KEY(at, id)
  ) WITHOUT ROWID;
`;

export type SavingsTurn = { backend: string; threadId: string; turnId: string };

// Keep the entire oldest UTC day. Limit writer time after a long offline
// period and let subsequent hourly sweeps drain the remaining backlog.
export const expireSavingsSql = `
  DELETE FROM automation_savings WHERE (at, id) IN (
    SELECT at, id FROM automation_savings WHERE at < ? ORDER BY at, id LIMIT 1024
  )
`;

// Late pricing replaces a reservation, even after the workflow owner exits.
// Look up only the completed turn, never a request snapshot or cumulative line.
export const savingsWindowSql = `
  SELECT s.at, s.kind, s.slug, s.run_id AS runId,
    CASE WHEN s.kind = 'routing' AND l.usage_line_id IS NULL THEN 0 ELSE s.units END AS units,
    s.measured + COALESCE(l.total_cost_micros, 0) AS measuredMicros,
    CASE WHEN l.usage_line_id IS NULL THEN s.estimated ELSE 0 END AS estimatedMicros,
    s.tokens + COALESCE(l.total_tokens, 0) AS tokens
  FROM automation_savings s
  LEFT JOIN thread_usage_lines l ON l.rowid = (
    SELECT u.line_id FROM automation_savings_usage u
    WHERE u.backend = s.backend AND u.thread_id = s.thread_id AND u.turn_id = s.turn_id
      AND u.ended IS NOT NULL
    ORDER BY u.scope = 'monitor' DESC, u.updated_at DESC, u.line_id DESC LIMIT 1
  )
  WHERE s.at BETWEEN ? AND ?
  ORDER BY s.at DESC, s.id DESC LIMIT ?
`;

export const savingsSignalsSql = `
  WITH objects AS MATERIALIZED (
    SELECT created_at, json_extract(payload, '$.toolName') AS name,
      json_extract(payload, '$.retrievalRequestUncachedTokens') AS tokens
    FROM token_miser_objects ORDER BY rowid DESC LIMIT 1024
  ), runs AS MATERIALIZED (
    -- The status index sorts by update time and can scan all completed work.
    SELECT automation_id, accounted_cost_micros FROM automation_runs INDEXED BY automation_runs_completed
    WHERE status = 'completed' AND completed_at BETWEEN ?1 AND ?2 ORDER BY completed_at DESC LIMIT 512
  ), factory AS MATERIALIZED (
    SELECT workflow_id, thread_key, thread_id, backend, turn_ids_json
    FROM factory_workflow_runs ORDER BY rowid DESC LIMIT 128
  ), executions AS MATERIALIZED (
    SELECT f.workflow_id, f.thread_key, SUM((
      SELECT u.total_cost_micros FROM automation_savings_usage u
      WHERE u.backend = f.backend AND u.thread_id = f.thread_id AND u.turn_id = turns.value
        AND u.ended BETWEEN ?1 AND ?2
      ORDER BY u.scope = 'monitor' DESC, u.updated_at DESC, u.line_id DESC LIMIT 1
    )) AS spend
    FROM factory f CROSS JOIN json_each(f.turn_ids_json) turns
    GROUP BY f.workflow_id, f.thread_key
  ), window AS MATERIALIZED (
    SELECT kind, slug, run_id, measured, estimated, tokens, backend, thread_id, turn_id
    FROM automation_savings WHERE at BETWEEN ?1 AND ?2 ORDER BY at DESC, id DESC LIMIT 2048
  ), history AS MATERIALIZED (
    SELECT * FROM window WHERE kind = 'workflow' AND slug != 'dreaming' LIMIT 512
  ), signals AS MATERIALIZED (
    SELECT 'token_miser' AS source, name AS slug, COUNT(*) AS runs, SUM(tokens) AS tokens, 0 AS micros
      FROM objects WHERE created_at BETWEEN ?1 AND ?2 AND tokens > 0 GROUP BY name
    UNION ALL SELECT 'automation', automation_id, COUNT(*), 0, SUM(accounted_cost_micros)
      FROM runs WHERE accounted_cost_micros > 0 GROUP BY automation_id
    UNION ALL SELECT 'factory', workflow_id, COUNT(*), 0, SUM(spend)
      FROM executions WHERE spend > 0 GROUP BY workflow_id
    UNION ALL SELECT 'workflow', h.slug, COUNT(DISTINCT h.run_id), SUM(h.tokens),
      SUM(h.measured + COALESCE((SELECT l.total_cost_micros FROM automation_savings_usage l
        WHERE l.backend = h.backend AND l.thread_id = h.thread_id AND l.turn_id = h.turn_id
          AND l.ended IS NOT NULL
        ORDER BY l.scope = 'monitor' DESC, l.updated_at DESC, l.line_id DESC LIMIT 1), h.estimated))
      FROM history h GROUP BY h.slug
  )
  SELECT * FROM signals WHERE runs >= 2 AND (micros >= 500000 OR tokens >= 20000)
    AND length(slug) BETWEEN 1 AND 80 AND slug NOT GLOB '*[^a-zA-Z0-9_.-]*'
  ORDER BY micros DESC, tokens DESC, slug LIMIT 64
`;

export class AutomationSavingsStore implements SavingsReader {
  constructor(private readonly state: StateDb) {}

  record(id: string, e: SavingsEvent, turn?: SavingsTurn) {
    this.state.raw.prepare(`INSERT INTO automation_savings
      (id, at, kind, slug, run_id, units, measured, estimated, tokens, backend, thread_id, turn_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(id, e.at, e.kind, e.slug, e.runId, e.units, e.measuredMicros, e.estimatedMicros,
        e.tokens ?? 0, turn?.backend ?? null, turn?.threadId ?? null, turn?.turnId ?? null);
  }

  // Admission owns the timestamp. A late terminal event may only promote
  // that receipt, never create a new one after the retention window.
  creditTurn(id: string, units: number) {
    if (units > 0) this.state.raw.prepare(`UPDATE automation_savings SET units = ?
      WHERE id = ? AND kind = 'workflow' AND turn_id IS NOT NULL AND units = 0`).run(units, id);
  }

  reportSource(now: number) {
    const db = this.state.raw;
    if (db.inTransaction) throw new Error("Savings reports require a committed snapshot");
    const local = sqliteUsageActivityChangeVersion(db, "savings");
    const remote = db.pragma("data_version", { simple: true });
    // Include the newest visible time in case the system clock moved.
    const latest = db.prepare("SELECT at FROM automation_savings WHERE at <= ? ORDER BY at DESC LIMIT 1")
      .pluck().get(now) as number | undefined;
    return { key: this.state as object, dbPath: db.name, latest, version: [local, remote, latest].join("/") };
  }

  // Bound the working set before grouping, including on old, very large profiles.
  // Metadata only. Never load a transcript, workflow checkpoint or command body.
  signals(now = Date.now()) {
    const since = now - 7 * 86_400_000;
    return this.state.raw.prepare(savingsSignalsSql).all({ 1: since, 2: now });
  }

  read(from: number, to: number, limit: number): SavingsEvent[] {
    return this.state.raw.prepare(savingsWindowSql).all(from, to, limit) as SavingsEvent[];
  }
}
