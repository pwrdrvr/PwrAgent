import type { SavingsEvent, SavingsReader } from "@pwragent/owner-core/automation-savings-ledger";
import type { StateDb } from "./state-db";

export const AUTOMATION_SAVINGS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS automation_savings (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, slug TEXT NOT NULL,
    run_id TEXT NOT NULL, units INTEGER NOT NULL, measured INTEGER NOT NULL,
    estimated INTEGER NOT NULL, tokens INTEGER NOT NULL,
    backend TEXT, thread_id TEXT, turn_id TEXT
  );
  CREATE INDEX IF NOT EXISTS automation_savings_window ON automation_savings(at DESC, id DESC);
`;

export type SavingsTurn = { backend: string; threadId: string; turnId: string };

// Late pricing replaces a reservation, even after the workflow owner exits.
// Look up only the finalized turn, never a request snapshot or cumulative line.
export const savingsWindowSql = `
  SELECT s.at, s.kind, s.slug, s.run_id AS runId,
    CASE WHEN s.kind = 'routing' AND l.usage_line_id IS NULL THEN 0 ELSE s.units END AS units,
    s.measured + COALESCE(l.total_cost_micros, 0) AS measuredMicros,
    CASE WHEN l.usage_line_id IS NULL THEN s.estimated ELSE 0 END AS estimatedMicros,
    s.tokens + COALESCE(l.total_tokens, 0) AS tokens
  FROM automation_savings s
  LEFT JOIN thread_usage_lines l ON l.rowid = (
    SELECT u.rowid FROM thread_usage_lines u
    WHERE u.backend = s.backend AND u.thread_id = s.thread_id AND u.turn_id = s.turn_id
      AND u.scope = 'turn' AND u.status = 'finalized' AND u.currency = 'USD'
      AND u.price_status != 'unpriced' AND COALESCE(u.turn_usage_attributed, 1) = 1
      AND u.total_cost_micros >= 0
    ORDER BY u.updated_at DESC, u.usage_line_id DESC LIMIT 1
  )
  WHERE s.at BETWEEN ? AND ?
  ORDER BY s.at DESC, s.id DESC LIMIT ?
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

  // Bound the working set before grouping, including on old, very large profiles.
  // Metadata only. Never load a transcript, workflow checkpoint or command body.
  signals(now = Date.now()) {
    const since = now - 7 * 86_400_000;
    return this.state.raw.prepare(`
      WITH objects AS MATERIALIZED (
        SELECT created_at, json_extract(payload, '$.toolName') AS name,
          json_extract(payload, '$.retrievalRequestUncachedTokens') AS tokens
        FROM token_miser_objects ORDER BY rowid DESC LIMIT 1024
      ), runs AS MATERIALIZED (
        SELECT updated_at, automation_id, accounted_cost_micros FROM automation_runs
        WHERE status = 'completed' AND updated_at BETWEEN ?1 AND ?2 ORDER BY updated_at DESC LIMIT 512
      ), factory AS MATERIALIZED (
        SELECT workflow_id, thread_id, backend FROM factory_workflow_runs ORDER BY rowid DESC LIMIT 128
      ), recent AS MATERIALIZED (
        SELECT backend, thread_id, total_cost_micros, status, scope, currency, price_status, completed_at
        FROM thread_usage_lines ORDER BY rowid DESC LIMIT 2048
      ), usage AS MATERIALIZED (
        SELECT backend, thread_id, total_cost_micros FROM recent
        WHERE status = 'finalized' AND scope = 'turn' AND completed_at BETWEEN ?1 AND ?2
          AND currency = 'USD' AND price_status != 'unpriced'
      ), window AS MATERIALIZED (
        SELECT kind, slug, run_id, measured, estimated, tokens, backend, thread_id, turn_id
        FROM automation_savings WHERE at BETWEEN ?1 AND ?2 ORDER BY at DESC, id DESC LIMIT 2048
      ), history AS MATERIALIZED (
        SELECT * FROM window WHERE kind = 'workflow' AND slug != 'dreaming' LIMIT 512
      )
      SELECT * FROM (
      SELECT 'token_miser' AS source, name AS slug, COUNT(*) AS runs, SUM(tokens) AS tokens, 0 AS micros
        FROM objects WHERE created_at BETWEEN ?1 AND ?2 AND tokens > 0 GROUP BY name
      UNION ALL SELECT 'automation', automation_id, COUNT(*), 0, SUM(accounted_cost_micros)
        FROM runs WHERE accounted_cost_micros > 0 GROUP BY automation_id
      UNION ALL SELECT 'factory', workflow_id, COUNT(*), 0, SUM(total_cost_micros)
        FROM factory JOIN usage USING (backend, thread_id) GROUP BY workflow_id
      UNION ALL SELECT 'workflow', h.slug, COUNT(DISTINCT h.run_id), SUM(h.tokens),
        SUM(h.measured + COALESCE((SELECT l.total_cost_micros FROM thread_usage_lines l
          WHERE l.backend = h.backend AND l.thread_id = h.thread_id AND l.turn_id = h.turn_id
            AND l.scope = 'turn' AND l.status = 'finalized' AND l.price_status != 'unpriced'
            AND l.currency = 'USD' ORDER BY l.updated_at DESC LIMIT 1), h.estimated))
        FROM history h GROUP BY h.slug
      ) WHERE runs >= 2 AND (micros >= 500000 OR tokens >= 20000)
        AND length(slug) BETWEEN 1 AND 80 AND slug NOT GLOB '*[^a-zA-Z0-9_.-]*'
      ORDER BY micros DESC, tokens DESC, slug LIMIT 64
    `).all({ 1: since, 2: now });
  }

  read(from: number, to: number, limit: number): SavingsEvent[] {
    return this.state.raw.prepare(savingsWindowSql).all(from, to, limit) as SavingsEvent[];
  }
}
