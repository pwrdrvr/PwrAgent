import type { WorkflowActor } from "@pwragent/owner-core/workflow-graph-engine";
import type { WorkflowSetup } from "@pwragent/shared/workflow-setup";
import type { StateDb } from "./state-db";

export type WorkflowDelivery = {
  scope: string;
  slug: string;
  revision: number;
  next_at: number | null;
  turn_id: string | null;
};

export function workflowScope({ backend, threadId }: WorkflowActor) {
  return JSON.stringify([backend, threadId]);
}

// Scope never includes the mutable Agent name. One live binding per Agent/slug,
// even when prior revisions used another event source or definition.
export class WorkflowSetupStore {
  constructor(
    private readonly state: StateDb,
    private readonly files: { write(value: unknown): string; read(key: string): unknown; remove(key: string): void },
  ) {}

  activeVersion(actor: WorkflowActor, slug: string) {
    const row = this.state.raw.prepare("SELECT version FROM workflow_setup_history WHERE scope = ? AND slug = ? ORDER BY revision DESC LIMIT 1")
      .get(workflowScope(actor), slug) as { version: number };
    return row.version;
  }

  read(actor: WorkflowActor, slug: string, version: number) {
    return this.state.raw.transaction(() => this.snapshot(actor, slug, version)).deferred();
  }

  private snapshot(actor: WorkflowActor, slug: string, version: number) {
    const scope = workflowScope(actor);
    const db = this.state.raw;
    const history = db.prepare(`SELECT revision, version, at, action FROM workflow_setup_history
      WHERE scope = ? AND slug = ? ORDER BY revision DESC LIMIT 100`)
      .all(scope, slug) as { revision: number; version: number; at: number; action: string }[];
    const row = db.prepare(`SELECT h.file, b.next_at, b.delivered, b.revision FROM workflow_setup_history h
      LEFT JOIN workflow_bindings b ON b.scope = h.scope AND b.slug = h.slug AND b.revision = h.revision
      WHERE h.scope = ? AND h.slug = ? AND h.version = ? ORDER BY h.revision DESC LIMIT 1`)
      .get(scope, slug, version) as { file: string; next_at: number | null; delivered: number; revision: number | null } | undefined;
    const activeVersion = history[0]?.version;
    const active = activeVersion && activeVersion !== version
      ? db.prepare(`SELECT next_at, turn_id FROM workflow_bindings WHERE scope = ? AND slug = ?`)
        .get(scope, slug) as { next_at: number | null; turn_id: string | null } : undefined;
    const saved = row ? this.files.read(row.file) as WorkflowSetup : undefined;
    return {
      history, activeVersion, priorBinding: !!active && (active.next_at !== null || active.turn_id !== null),
      version, revision: history[0]?.revision ?? 0,
      values: saved?.values ?? {}, binding: row?.revision ? saved?.binding : undefined,
      nextAt: row?.next_at ?? undefined, delivered: !!row?.delivered,
    };
  }

  commit(actor: WorkflowActor, slug: string, setup: WorkflowSetup, action: string, now: number) {
    const scope = workflowScope(actor);
    const { revision, version, binding } = setup;
    const file = this.files.write({ values: setup.values, binding });
    const db = this.state.raw;
    try {
      db.transaction(() => {
        const latest = db.prepare("SELECT MAX(version) AS version FROM workflow_graph_versions WHERE slug = ?")
          .get(slug) as { version: number | null };
        const current = db.prepare("SELECT revision, next_at, turn_id, delivered FROM workflow_bindings WHERE scope = ? AND slug = ?")
          .get(scope, slug) as { revision: number; next_at: number | null; turn_id: string | null; delivered: number } | undefined;
        // A trigger can fire after a draft was read without changing the setup
        // revision. A parameter edit must never re-arm the consumed event.
        const keep = action === "patch" && current && this.activeVersion(actor, slug) === version;
        const nextAt = keep ? current.next_at : setup.nextAt ?? null;
        const delivered = keep ? !!current.delivered : !!setup.delivered;
        if ((current?.revision ?? 0) !== revision || (latest.version && latest.version !== version && action !== "pause")) {
          throw new Error("Workflow setup conflict. Refresh before saving.");
        }
        db.prepare(`INSERT INTO workflow_setup_history (scope, slug, revision, version, at, action, file)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(scope, slug, revision + 1, version, now, action, file);
        db.prepare(`INSERT OR REPLACE INTO workflow_bindings (scope, slug, revision, next_at, turn_id, delivered)
          VALUES (?, ?, ?, ?, ?, ?)`).run(scope, slug, revision + 1, nextAt,
          binding?.enabled && binding.kind === "turn_completed" && !delivered ? binding.turnId : null,
          Number(delivered));
      }).immediate();
    } catch (error) {
      this.files.remove(file);
      throw error;
    }
  }

  next() {
    const row = this.state.raw.prepare("SELECT MIN(next_at) AS due FROM workflow_bindings WHERE next_at IS NOT NULL")
      .get() as { due: number | null };
    return row.due ?? undefined;
  }

  // Advance past denied Agents too. Otherwise a page of overdue, revoked
  // bindings can starve every authorized schedule on the same profile.
  private cursor?: WorkflowDelivery;

  due(now: number) {
    const after = this.cursor;
    const rows = this.state.raw.prepare(`SELECT * FROM workflow_bindings
      WHERE next_at <= ? AND (next_at, scope, slug) > (?, ?, ?)
      ORDER BY next_at, scope, slug LIMIT 32`)
      .all(now, after?.next_at ?? -1, after?.scope ?? "", after?.slug ?? "") as WorkflowDelivery[];
    this.cursor = rows.length === 32 ? rows.at(-1) : undefined;
    return rows;
  }

  event(actor: WorkflowActor, turnId: string) {
    return this.state.raw.prepare("SELECT * FROM workflow_bindings WHERE scope = ? AND turn_id = ?")
      .all(workflowScope(actor), turnId) as WorkflowDelivery[];
  }

  // Called inside the initial checkpoint transaction. Two observers cannot
  // admit the same window or one-shot event, even across profile instances.
  advance(row: WorkflowDelivery, nextAt?: number) {
    const changed = this.state.raw.prepare(`UPDATE workflow_bindings SET next_at = ?, turn_id = NULL, delivered = ?
      WHERE scope = ? AND slug = ? AND revision = ? AND next_at IS ? AND turn_id IS ?`)
      .run(nextAt ?? null, Number(row.turn_id !== null), row.scope, row.slug, row.revision, row.next_at, row.turn_id);
    if (!changed.changes) throw new Error("Workflow trigger changed or already consumed");
  }
}
