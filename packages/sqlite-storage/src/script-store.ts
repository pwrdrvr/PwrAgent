import { ScriptObjects } from "./script-services";
import { privatePrefix } from "@pwragent/owner-core/script-selection";
import { scriptRevision, scriptSlug, type ScriptCursorMerge, type ScriptReceipt, type ScriptStorePort } from "@pwragent/owner-core/script-registry";
import type { ScriptManifest, ScriptRunRecord } from "@pwragent/shared/scripts";
import { AutomationSavingsStore } from "./automation-savings-store";
import type { StateDb } from "./state-db";

export const SCRIPT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS script_apis (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, binding TEXT NOT NULL, digest TEXT
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS script_api_scope ON script_apis(scope);
  CREATE INDEX IF NOT EXISTS script_api_live ON script_apis(json_extract(binding, '$.revision')) WHERE digest IS NOT NULL;
  CREATE TABLE IF NOT EXISTS script_objects (
    scope TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL,
    updated_at INTEGER NOT NULL, PRIMARY KEY(scope, key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS script_object_leases (
    scope TEXT NOT NULL, key TEXT NOT NULL, lease TEXT NOT NULL, until INTEGER NOT NULL,
    PRIMARY KEY(scope, key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS script_versions (
    slug TEXT NOT NULL, version INTEGER NOT NULL, manifest TEXT NOT NULL, active INTEGER NOT NULL,
    PRIMARY KEY (slug, version)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS script_active ON script_versions(slug) WHERE active = 1;
  CREATE INDEX IF NOT EXISTS script_revision ON script_versions(slug, json_extract(manifest, '$.revision'));
  CREATE TABLE IF NOT EXISTS script_kv (
    scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope, key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS script_runs (
    seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, metadata TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS script_history ON script_runs(scope, seq);
`;

type VersionRow = { slug: string; version: number; active: number; manifest: string };

function decode(row: VersionRow): ScriptManifest {
  const { revision, ...manifest } = JSON.parse(row.manifest) as ScriptManifest & { revision?: string };
  const publication = manifest.publication;
  const prefix = publication?.scope === "agent" ? privatePrefix(publication.author) : "";
  if (row.slug !== prefix + scriptSlug(manifest.slug) || row.version !== manifest.version
    || ((publication || revision !== undefined) && revision !== scriptRevision(manifest))) {
    throw new Error("Corrupt script manifest");
  }
  return manifest;
}

export class ScriptStore implements ScriptStorePort {
  readonly services: ScriptObjects;
  constructor(private readonly state: StateDb) {
    this.services = new ScriptObjects(state);
  }

  current(slug: string): ScriptManifest | undefined {
    const row = this.state.raw.prepare("SELECT * FROM script_versions WHERE slug = ? AND active = 1")
      .get(slug) as VersionRow | undefined;
    return row && decode(row);
  }

  latest(slug: string): ScriptManifest | undefined {
    const row = this.state.raw.prepare("SELECT * FROM script_versions WHERE slug = ? ORDER BY version DESC LIMIT 1")
      .get(slug) as VersionRow | undefined;
    return row && decode(row);
  }

  hasLegacyProfile(slug: string): boolean {
    // The first publication decides ownership of the old (project, slug)
    // cursor for the lifetime of the slug, including retirement and restore.
    const row = this.state.raw.prepare("SELECT * FROM script_versions WHERE slug = ? ORDER BY version LIMIT 1")
      .get(slug) as VersionRow | undefined;
    return Boolean(row && !decode(row).publication);
  }

  hasState(scope: string): boolean {
    return Boolean(this.state.raw.prepare("SELECT 1 FROM script_runs WHERE scope = ? LIMIT 1").get(scope)
      || this.state.raw.prepare("SELECT 1 FROM script_kv WHERE scope = ? LIMIT 1").get(scope));
  }

  exact(slug: string, pin: { version?: number; revision?: string }): ScriptManifest | undefined {
    const db = this.state.raw;
    const row = (pin.version !== undefined
      ? db.prepare("SELECT * FROM script_versions WHERE slug = ? AND version = ?").get(slug, pin.version)
      : db.prepare("SELECT * FROM script_versions WHERE slug = ? AND json_extract(manifest, '$.revision') = ?")
        .get(slug, pin.revision)) as VersionRow | undefined;
    if (row) return decode(row);
    if (pin.version !== undefined || !pin.revision) return;
    // Older archived rows have no stored digest. Use the revision index to
    // stream only that slug's null entries. Never rewrite on inspection.
    const legacy = db.prepare("SELECT * FROM script_versions WHERE slug = ? AND json_extract(manifest, '$.revision') IS NULL");
    for (const candidate of legacy.iterate(slug)) {
      const manifest = decode(candidate as VersionRow);
      if (scriptRevision(manifest) === pin.revision) return manifest;
    }
  }

  history(slug: string, before: number) {
    const rows = this.state.raw.prepare("SELECT * FROM script_versions WHERE slug = ? AND version < ? ORDER BY version DESC LIMIT 50")
      .all(slug, before) as VersionRow[];
    return rows.map((row) => ({ manifest: decode(row), active: row.active === 1 }));
  }

  list(prefix = "", after = ""): ScriptManifest[] {
    // The private @agent: keys sort before "_". Every slug begins with a
    // lowercase letter. Seek only the selected namespace's active rows.
    const rows = this.state.raw.prepare(`
      SELECT * FROM script_versions WHERE active = 1 AND slug > ? AND slug < ? ORDER BY slug LIMIT 100
    `).all(prefix + (after || "_"), prefix + "{") as VersionRow[];
    return rows.map(decode);
  }

  // Archiving an original flat-file head also indexes its existing digest.
  // The manifest itself remains byte-for-byte equivalent for scheduled pins.
  private retire(slug: string, previous?: ScriptManifest) {
    if (previous?.services) {
      this.state.raw.prepare(`
        UPDATE script_apis SET digest = NULL WHERE digest IS NOT NULL AND json_extract(binding, '$.revision') = ?
      `).run(scriptRevision(previous));
    }
    const archived = previous && !previous.publication
      ? JSON.stringify({ ...previous, revision: scriptRevision(previous) }) : null;
    this.state.raw.prepare(`
      UPDATE script_versions SET active = 0, manifest = COALESCE(?, manifest)
      WHERE slug = ? AND active = 1
    `).run(archived, slug);
  }

  publish(slug: string, build: (version: number, head?: ScriptManifest) => ScriptManifest): ScriptManifest {
    const db = this.state.raw;
    return db.transaction(() => {
      const row = db.prepare("SELECT MAX(version) AS version FROM script_versions WHERE slug = ?")
        .get(slug) as { version: number | null };
      const head = this.current(slug);
      const manifest = build((row.version ?? 0) + 1, head);
      this.retire(slug, head);
      db.prepare("INSERT INTO script_versions (slug, version, manifest, active) VALUES (?, ?, ?, 1)")
        .run(slug, manifest.version, JSON.stringify({ ...manifest, revision: scriptRevision(manifest) }));
      return manifest;
    }).immediate();
  }

  remove(slug: string, beforeRemove: (head: ScriptManifest) => void): void {
    const db = this.state.raw;
    db.transaction(() => {
      const head = this.current(slug);
      if (!head) throw new Error("No writable script");
      beforeRemove(head);
      this.retire(slug, head);
    }).immediate();
  }

  read(scope: string, key: string): string | undefined {
    const row = this.state.raw.prepare("SELECT value FROM script_kv WHERE scope = ? AND key = ?")
      .get(scope, key) as { value: string } | undefined;
    return row?.value;
  }

  finish(scope: string, record: ScriptReceipt, changes: ReadonlyMap<string, string | null>, merge?: ScriptCursorMerge): void {
    const db = this.state.raw;
    // Never store script output, agent answers, error text or log bodies in the profile DB.
    const { runId, slug, version, revision, sourceHash, status, durationMs, toolCallCount, decisionCallCount, agentPromptCount, frontierCostMicros, decisionSpend } = record;
    const metadata = { steps: record.steps, prompts: record.prompts, routes: record.routes, runId, parentRunId: record.parentRunId, slug, version, revision, sourceHash, status, durationMs, toolCallCount, decisionCallCount, agentPromptCount, frontierCostMicros, decisionSpend };
    db.transaction(() => {
      const successful = status === "succeeded" || (status === "no_op" && !record.prompts?.some(p => p.skipped));
      const units = successful && !agentPromptCount && !record.suppressTurnCredit ? 1 : 0;
      // Workflow steps earn credit in their parent. Paid decisions survive even a rolled-back script.
      if (!record.workflow && !record.parentRunId && (decisionSpend || units)) {
        new AutomationSavingsStore(this.state).record("script:" + runId, {
          at: Date.now(), kind: "script", slug, runId, units: record.workflow ? 0 : units,
          measuredMicros: 0, estimatedMicros: 0, ...decisionSpend,
        });
      }
      if (successful) {
        for (const [key, value] of changes) {
          if (value === null) db.prepare("DELETE FROM script_kv WHERE scope = ? AND key = ?").run(scope, key);
          else {
            const committed = merge ? merge(key, value, this.read(scope, key)) : value;
            db.prepare("INSERT OR REPLACE INTO script_kv (scope, key, value) VALUES (?, ?, ?)").run(scope, key, committed);
          }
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

  scriptSavings(runIds: string[]) {
    // Only the already-authorized page. Indexed ID lookups avoid scanning the
    // ledger, and never attribute an identically named script in another scope.
    return this.state.raw.prepare(`SELECT s.at, s.kind, s.slug, s.run_id AS runId, s.units,
      s.measured AS measuredMicros, s.estimated AS estimatedMicros
      FROM json_each(?) AS ids JOIN automation_savings AS s ON s.id = 'script:' || ids.value
      WHERE s.kind = 'script'`).all(JSON.stringify(runIds)) as import("@pwragent/owner-core/automation-savings-ledger").SavingsEvent[];
  }

  runs(scope: string): ScriptRunRecord[] {
    const rows = this.state.raw.prepare("SELECT metadata FROM script_runs WHERE scope = ? ORDER BY seq DESC LIMIT 100")
      .all(scope) as { metadata: string }[];
    return rows.map(({ metadata }) => ({ ...JSON.parse(metadata), logs: [] }));
  }
}
