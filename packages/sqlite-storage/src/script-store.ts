import type { ScriptStorePort } from "@pwragent/owner-core/script-registry";
import type { ScriptManifest, ScriptRunRecord } from "@pwragent/shared/scripts";
import { AutomationSavingsStore } from "./automation-savings-store";
import type { StateDb } from "./state-db";

export const SCRIPT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS script_versions (
    slug TEXT NOT NULL, version INTEGER NOT NULL, manifest TEXT NOT NULL, active INTEGER NOT NULL,
    PRIMARY KEY (slug, version)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS script_active ON script_versions(slug) WHERE active = 1;
  CREATE TABLE IF NOT EXISTS script_kv (
    scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope, key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS script_runs (
    seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, metadata TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS script_history ON script_runs(scope, seq);
`;

export class ScriptStore implements ScriptStorePort {
  constructor(private readonly state: StateDb) {}

  current(slug: string): ScriptManifest | undefined {
    const row = this.state.raw.prepare("SELECT manifest FROM script_versions WHERE slug = ? AND active = 1")
      .get(slug) as { manifest: string } | undefined;
    return row && JSON.parse(row.manifest);
  }

  list(): ScriptManifest[] {
    const rows = this.state.raw.prepare("SELECT manifest FROM script_versions WHERE active = 1 ORDER BY slug")
      .all() as { manifest: string }[];
    return rows.map(({ manifest }) => JSON.parse(manifest));
  }

  publish(slug: string, build: (version: number) => ScriptManifest): ScriptManifest {
    const db = this.state.raw;
    return db.transaction(() => {
      const row = db.prepare("SELECT MAX(version) AS version FROM script_versions WHERE slug = ?")
        .get(slug) as { version: number | null };
      const manifest = build((row.version ?? 0) + 1);
      db.prepare("UPDATE script_versions SET active = 0 WHERE slug = ? AND active = 1").run(slug);
      db.prepare("INSERT INTO script_versions (slug, version, manifest, active) VALUES (?, ?, ?, 1)")
        .run(slug, manifest.version, JSON.stringify(manifest));
      return manifest;
    }).immediate();
  }

  remove(slug: string, unlink: () => void): void {
    const db = this.state.raw;
    db.transaction(() => {
      if (!this.current(slug)) throw new Error("No writable script");
      unlink();
      db.prepare("UPDATE script_versions SET active = 0 WHERE slug = ? AND active = 1").run(slug);
    }).immediate();
  }

  read(scope: string, key: string): string | undefined {
    const row = this.state.raw.prepare("SELECT value FROM script_kv WHERE scope = ? AND key = ?")
      .get(scope, key) as { value: string } | undefined;
    return row?.value;
  }

  finish(scope: string, record: ScriptRunRecord, changes: ReadonlyMap<string, string | null>): void {
    const db = this.state.raw;
    // Never store script output, agent answers, error text or log bodies in the profile DB.
    const { runId, slug, version, status, durationMs, toolCallCount, decisionCallCount, agentPromptCount, frontierCostMicros, decisionSpend } = record;
    const metadata = { runId, slug, version, status, durationMs, toolCallCount, decisionCallCount, agentPromptCount, frontierCostMicros, decisionSpend };
    db.transaction(() => {
      const successful = status === "succeeded" || status === "no_op";
      const units = successful && !agentPromptCount ? 1 : 0;
      // Workflow steps earn credit in their parent. Paid decisions survive even a rolled-back script.
      if (decisionSpend || (units && !record.workflow)) {
        new AutomationSavingsStore(this.state).record("script:" + runId, {
          at: Date.now(), kind: "script", slug, runId, units: record.workflow ? 0 : units,
          measuredMicros: 0, estimatedMicros: 0, ...decisionSpend,
        });
      }
      if (successful) {
        for (const [key, value] of changes) {
          if (value === null) db.prepare("DELETE FROM script_kv WHERE scope = ? AND key = ?").run(scope, key);
          else db.prepare("INSERT OR REPLACE INTO script_kv (scope, key, value) VALUES (?, ?, ?)").run(scope, key, value);
        }
      }
      db.prepare("INSERT INTO script_runs (scope, metadata) VALUES (?, ?)").run(scope, JSON.stringify(metadata));
      db.prepare(`
        DELETE FROM script_runs WHERE scope = ? AND seq < (
          SELECT seq FROM script_runs WHERE scope = ? ORDER BY seq DESC LIMIT 1 OFFSET 99
        )
      `).run(scope, scope);
    }).immediate();
  }

  runs(scope: string): ScriptRunRecord[] {
    const rows = this.state.raw.prepare("SELECT metadata FROM script_runs WHERE scope = ? ORDER BY seq DESC LIMIT 100")
      .all(scope) as { metadata: string }[];
    return rows.map(({ metadata }) => ({ ...JSON.parse(metadata), logs: [] }));
  }
}
