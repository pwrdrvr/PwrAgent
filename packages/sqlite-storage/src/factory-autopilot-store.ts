import type { FactoryAutopilotStore } from "@pwragent/owner-core/factory-autopilot-engine";
import type { FactoryObserveEntry, FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { StateDb } from "./state-db";

export const FACTORY_AUTOPILOT_SCHEMA = `
CREATE TABLE IF NOT EXISTS factory_autopilot_runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  project_key TEXT NOT NULL,
  source_key TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  pr_number INTEGER,
  head_oid TEXT,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  spend_usd REAL NOT NULL DEFAULT 0,
  run_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_autopilot_runs_source
  ON factory_autopilot_runs(project_key, source_key);
CREATE INDEX IF NOT EXISTS idx_factory_autopilot_runs_project
  ON factory_autopilot_runs(project_key, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_factory_autopilot_runs_repository_pr
  ON factory_autopilot_runs(pr_number, lower(json_extract(run_json, '$.repository')), updated_at DESC, created_at DESC)
  WHERE pr_number IS NOT NULL;
DROP INDEX IF EXISTS idx_factory_autopilot_runs_pr;

CREATE TABLE IF NOT EXISTS factory_autopilot_observe_ledger (
  entry_id TEXT PRIMARY KEY NOT NULL,
  project_key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  agreed INTEGER,
  reverted INTEGER NOT NULL DEFAULT 0,
  entry_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_autopilot_observe_dedup
  ON factory_autopilot_observe_ledger(project_key, run_id, dedup_key);
CREATE INDEX IF NOT EXISTS idx_factory_autopilot_observe_project
  ON factory_autopilot_observe_ledger(project_key, created_at DESC);
`;

export class SqliteFactoryAutopilotStore implements FactoryAutopilotStore {
  constructor(private readonly state: StateDb) {}

  readRun(projectKey: string, runId: string): FactoryRun | undefined {
    const row = this.state.raw.prepare(`
      SELECT run_json FROM factory_autopilot_runs
      WHERE project_key = ? AND run_id = ?
    `).get(projectKey, runId) as { run_json: string } | undefined;
    return row ? JSON.parse(row.run_json) as FactoryRun : undefined;
  }

  readRunBySource(projectKey: string, sourceKey: string): FactoryRun | undefined {
    const row = this.state.raw.prepare(`
      SELECT run_json FROM factory_autopilot_runs
      WHERE project_key = ? AND source_key = ?
    `).get(projectKey, sourceKey) as { run_json: string } | undefined;
    return row ? JSON.parse(row.run_json) as FactoryRun : undefined;
  }

  listRuns(projectKey: string, limit = 100): FactoryRun[] {
    const rows = this.state.raw.prepare(`
      SELECT run_json FROM factory_autopilot_runs
      WHERE project_key = ?
      ORDER BY updated_at DESC, created_at DESC
      LIMIT ?
    `).all(projectKey, limit) as Array<{ run_json: string }>;
    return rows.map((row) => JSON.parse(row.run_json) as FactoryRun);
  }

  listRunsUpdatedSince(projectKey: string, sinceMs: number): FactoryRun[] {
    const rows = this.state.raw.prepare(`
      SELECT run_json FROM factory_autopilot_runs
      WHERE project_key = ? AND updated_at >= ?
      ORDER BY updated_at DESC
    `).all(projectKey, sinceMs) as Array<{ run_json: string }>;
    return rows.map((row) => JSON.parse(row.run_json) as FactoryRun);
  }

  listRunsByPrNumber(prNumber: number, limit = 50, repository?: string): FactoryRun[] {
    if (repository) {
      // Scope before LIMIT. Another repository can have hundreds of newer PRs with the same number.
      const matches = this.state.raw.prepare(`
        SELECT run_json FROM factory_autopilot_runs
        WHERE lower(json_extract(run_json, '$.repository')) = ? AND pr_number = ?
        ORDER BY updated_at DESC, created_at DESC
        LIMIT ?
      `).all(repository.toLowerCase(), prNumber, limit) as Array<{ run_json: string }>;
      return matches.map((row) => JSON.parse(row.run_json) as FactoryRun);
    }
    const rows = this.state.raw.prepare(`
      SELECT run_json FROM factory_autopilot_runs
      WHERE pr_number = ?
      ORDER BY updated_at DESC, created_at DESC
      LIMIT ?
    `).all(prNumber, limit) as Array<{ run_json: string }>;
    return rows.map((row) => JSON.parse(row.run_json) as FactoryRun);
  }

  listActiveConditionalMergeRuns(limit = 100): FactoryRun[] {
    return [...this.iterateActiveConditionalMergeRuns(limit)];
  }

  *iterateActiveConditionalMergeRuns(limit = -1): IterableIterator<FactoryRun> {
    const rows = this.state.raw.prepare(`
      SELECT run_json FROM factory_autopilot_runs
      WHERE json_extract(run_json, '$.conditionalMergeGate.status') IN ('waiting_turn', 'waiting_review_and_ci')
      ORDER BY updated_at DESC, created_at DESC
      LIMIT ?
    `).iterate(limit) as Iterable<{ run_json: string }>;
    for (const row of rows) yield JSON.parse(row.run_json) as FactoryRun;
  }

  saveRunAndObserveEntries(
    previousRevision: number | undefined,
    nextRun: FactoryRun,
    newObserveEntries: readonly FactoryObserveEntry[],
  ): void {
    const db = this.state.raw;
    const write = db.transaction(() => {
      if (previousRevision === undefined) {
        const inserted = db.prepare(`
          INSERT INTO factory_autopilot_runs (
            run_id, project_key, source_key, status, stage, pr_number, head_oid,
            revision, created_at, updated_at, spend_usd, run_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT DO NOTHING
        `).run(
          nextRun.id,
          nextRun.projectKey,
          nextRun.sourceKey,
          nextRun.status,
          nextRun.stage,
          nextRun.prNumber ?? null,
          nextRun.headOid ?? null,
          nextRun.revision,
          nextRun.createdAt,
          nextRun.updatedAt,
          nextRun.spendUsd,
          JSON.stringify(nextRun),
        ).changes;
        if (inserted !== 1) {
          throw new Error("Factory autopilot run already exists. Retry the operation.");
        }
      } else {
        const updated = db.prepare(`
          UPDATE factory_autopilot_runs
          SET status = ?, stage = ?, pr_number = ?, head_oid = ?,
              revision = ?, updated_at = ?, spend_usd = ?, run_json = ?
          WHERE project_key = ? AND run_id = ? AND revision = ?
        `).run(
          nextRun.status,
          nextRun.stage,
          nextRun.prNumber ?? null,
          nextRun.headOid ?? null,
          nextRun.revision,
          nextRun.updatedAt,
          nextRun.spendUsd,
          JSON.stringify(nextRun),
          nextRun.projectKey,
          nextRun.id,
          previousRevision,
        ).changes;
        if (updated !== 1) {
          throw new Error("Factory autopilot run changed concurrently. Retry the operation.");
        }
      }

      if (newObserveEntries.length > 0) {
        const insertObserve = db.prepare(`
          INSERT INTO factory_autopilot_observe_ledger (
            entry_id, project_key, run_id, step, dedup_key,
            created_at, resolved_at, agreed, reverted, entry_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (project_key, run_id, dedup_key) DO NOTHING
        `);
        for (const entry of newObserveEntries) {
          insertObserve.run(
            entry.id,
            entry.projectKey,
            entry.runId,
            entry.step,
            entry.dedupKey,
            entry.createdAt,
            entry.resolvedAt ?? null,
            entry.agreed === undefined ? null : Number(entry.agreed),
            Number(entry.reverted === true),
            JSON.stringify(entry),
          );
        }
      }
    });
    write.immediate();
  }

  deleteRuns(projectKey: string, runIds: readonly string[]): number {
    const unique = [...new Set(runIds.filter((id) => typeof id === "string" && id.length > 0))];
    if (unique.length === 0) return 0;
    const db = this.state.raw;
    const deleteObserve = db.prepare(`
      DELETE FROM factory_autopilot_observe_ledger
      WHERE project_key = ? AND run_id = ?
    `);
    const deleteRun = db.prepare(`
      DELETE FROM factory_autopilot_runs
      WHERE project_key = ? AND run_id = ?
    `);
    const remove = db.transaction(() => {
      let deleted = 0;
      for (const runId of unique) {
        deleteObserve.run(projectKey, runId);
        deleted += deleteRun.run(projectKey, runId).changes;
      }
      return deleted;
    });
    return remove.immediate();
  }

  listObserveEntries(projectKey: string, sinceMs: number, limit = 200): FactoryObserveEntry[] {
    const rows = this.state.raw.prepare(`
      SELECT entry_json FROM factory_autopilot_observe_ledger
      WHERE project_key = ? AND created_at >= ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(projectKey, sinceMs, limit) as Array<{ entry_json: string }>;
    return rows.map((row) => JSON.parse(row.entry_json) as FactoryObserveEntry);
  }

  resolveObserveEntry(
    projectKey: string,
    entryId: string,
    outcome: { personAction: string; agreed: boolean; reverted?: boolean; resolvedAt: number },
  ): FactoryObserveEntry | undefined {
    const db = this.state.raw;
    return db.transaction(() => {
      const existing = db.prepare(`
        SELECT entry_json FROM factory_autopilot_observe_ledger
        WHERE project_key = ? AND entry_id = ?
      `).get(projectKey, entryId) as { entry_json: string } | undefined;
      if (!existing) return undefined;
      const parsed = JSON.parse(existing.entry_json) as FactoryObserveEntry;
      const updated: FactoryObserveEntry = {
        ...parsed,
        personAction: outcome.personAction,
        agreed: outcome.agreed,
        reverted: outcome.reverted ?? parsed.reverted,
        resolvedAt: outcome.resolvedAt,
      };
      db.prepare(`
        UPDATE factory_autopilot_observe_ledger
        SET resolved_at = ?, agreed = ?, reverted = ?, entry_json = ?
        WHERE project_key = ? AND entry_id = ?
      `).run(
        updated.resolvedAt ?? null,
        updated.agreed === undefined ? null : Number(updated.agreed),
        Number(updated.reverted === true),
        JSON.stringify(updated),
        projectKey,
        entryId,
      );
      return updated;
    }).immediate();
  }
}
