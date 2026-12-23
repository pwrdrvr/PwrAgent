import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import type {
  FactoryDeliveryLoopConfig,
  FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import type { StateDb } from "./state-db";

export const FACTORY_DELIVERY_LOOP_SCHEMA = `
CREATE TABLE IF NOT EXISTS factory_delivery_loop_projects (
  project_key TEXT PRIMARY KEY NOT NULL,
  enrolled INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'dry_run',
  updated_at INTEGER NOT NULL,
  config_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS factory_delivery_loop_issues (
  project_key TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  issue_key TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  issue_json TEXT NOT NULL,
  PRIMARY KEY (project_key, issue_id)
);
CREATE INDEX IF NOT EXISTS idx_factory_delivery_loop_issues_project
  ON factory_delivery_loop_issues(project_key, updated_at DESC);
`;

function canonicalConfigWithoutTimestamp(config: FactoryDeliveryLoopConfig): string {
  const { updatedAt: _ignored, ...semantic } = config;
  return JSON.stringify(semantic);
}

export class SqliteFactoryDeliveryLoopStore implements FactoryDeliveryLoopStore {
  constructor(private readonly state: StateDb) {}

  readConfig(projectKey: string): FactoryDeliveryLoopConfig | undefined {
    const row = this.state.raw.prepare(`
      SELECT config_json FROM factory_delivery_loop_projects
      WHERE project_key = ?
    `).get(projectKey) as { config_json: string } | undefined;
    return row ? JSON.parse(row.config_json) as FactoryDeliveryLoopConfig : undefined;
  }

  listEnrolledConfigs(): FactoryDeliveryLoopConfig[] {
    const rows = this.state.raw.prepare(`
      SELECT config_json FROM factory_delivery_loop_projects
      WHERE enrolled = 1
      ORDER BY project_key ASC
    `).all() as Array<{ config_json: string }>;
    return rows.map((row) => JSON.parse(row.config_json) as FactoryDeliveryLoopConfig);
  }

  saveConfig(config: FactoryDeliveryLoopConfig): boolean {
    const existing = this.readConfig(config.projectKey);
    if (existing && canonicalConfigWithoutTimestamp(existing) === canonicalConfigWithoutTimestamp(config)) {
      return false;
    }
    this.state.raw.transaction(() => this.writeConfig(config)).immediate();
    return true;
  }

  updateConfig(
    projectKey: string,
    update: (current: FactoryDeliveryLoopConfig | undefined) => FactoryDeliveryLoopConfig,
  ): { config: FactoryDeliveryLoopConfig; changed: boolean } {
    return this.state.raw.transaction(() => {
      const current = this.readConfig(projectKey);
      const config = update(current);
      if (config === current) return { config, changed: false };
      this.writeConfig(config);
      return { config, changed: true };
    }).immediate();
  }

  private writeConfig(config: FactoryDeliveryLoopConfig): void {
    this.state.raw.prepare(`
      INSERT INTO factory_delivery_loop_projects (
        project_key, enrolled, mode, updated_at, config_json
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (project_key) DO UPDATE SET
        enrolled = excluded.enrolled,
        mode = excluded.mode,
        updated_at = excluded.updated_at,
        config_json = excluded.config_json
    `).run(
      config.projectKey,
      Number(config.enrolled),
      config.mode,
      config.updatedAt,
      JSON.stringify(config),
    );
  }

  listIssues(projectKey: string): FactoryDeliveryLoopIssueInput[] {
    const rows = this.state.raw.prepare(`
      SELECT issue_json FROM factory_delivery_loop_issues
      WHERE project_key = ?
      ORDER BY issue_key ASC
    `).all(projectKey) as Array<{ issue_json: string }>;
    return rows.map((row) => JSON.parse(row.issue_json) as FactoryDeliveryLoopIssueInput);
  }

  readIssue(projectKey: string, issueId: string): FactoryDeliveryLoopIssueInput | undefined {
    const row = this.state.raw.prepare(`
      SELECT issue_json FROM factory_delivery_loop_issues WHERE project_key = ? AND issue_id = ?
    `).get(projectKey, issueId) as { issue_json: string } | undefined;
    return row ? JSON.parse(row.issue_json) as FactoryDeliveryLoopIssueInput : undefined;
  }

  saveIssuesBatch(projectKey: string, issues: readonly FactoryDeliveryLoopIssueInput[]): number {
    if (issues.length === 0) return 0;

    const issueIdsJson = JSON.stringify(issues.map((issue) => issue.id));
    const existingRows = this.state.raw.prepare(`
      SELECT issue_id, issue_json FROM factory_delivery_loop_issues
      WHERE project_key = ? AND issue_id IN (SELECT value FROM json_each(?))
    `).all(projectKey, issueIdsJson) as Array<{ issue_id: string; issue_json: string }>;
    const existingById = new Map<string, string>();
    for (const row of existingRows) {
      existingById.set(row.issue_id, row.issue_json);
    }

    const toWrite: Array<{ issue: FactoryDeliveryLoopIssueInput; json: string }> = [];
    for (const issue of issues) {
      const json = JSON.stringify(issue);
      if (existingById.get(issue.id) !== json) {
        toWrite.push({ issue, json });
      }
    }

    if (toWrite.length === 0) {
      return 0;
    }

    const db = this.state.raw;
    const write = db.transaction(() => {
      const stmt = db.prepare(`
        INSERT INTO factory_delivery_loop_issues (
          project_key, issue_id, issue_key, state, updated_at, issue_json
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (project_key, issue_id) DO UPDATE SET
          issue_key = excluded.issue_key,
          state = excluded.state,
          updated_at = excluded.updated_at,
          issue_json = excluded.issue_json
      `);
      for (const entry of toWrite) {
        stmt.run(
          projectKey,
          entry.issue.id,
          entry.issue.key,
          entry.issue.state,
          entry.issue.updatedAt,
          entry.json,
        );
      }
    });
    write.immediate();
    return toWrite.length;
  }

  pruneIssuesNotIn(projectKey: string, keepIssueIds: readonly string[]): number {
    const keepSet = new Set(keepIssueIds);
    const existingRows = this.state.raw.prepare(`
      SELECT issue_id FROM factory_delivery_loop_issues
      WHERE project_key = ?
    `).all(projectKey) as Array<{ issue_id: string }>;
    const toDelete = existingRows
      .map((row) => row.issue_id)
      .filter((issueId) => !keepSet.has(issueId));
    if (toDelete.length === 0) return 0;

    const deleteIdsJson = JSON.stringify(toDelete);
    const db = this.state.raw;
    const write = db.transaction(() => {
      db.prepare(`
        DELETE FROM factory_delivery_loop_issues
        WHERE project_key = ? AND issue_id IN (SELECT value FROM json_each(?))
      `).run(projectKey, deleteIdsJson);
    });
    write.immediate();
    return toDelete.length;
  }
}
