import { canonicalJson } from "@pwragent/shared/openai-decisions";
import { createHash } from "node:crypto";
import type { WorkflowActor, WorkflowRun } from "@pwragent/owner-core/workflow-graph-engine";
import type {
  WorkflowBinding, WorkflowForgeBinding, WorkflowForgeEvent, WorkflowForgeMatch, WorkflowSetup,
} from "@pwragent/shared/workflow-setup";
import type { WorkflowCatalogRule } from "@pwragent/shared/workflow-event-catalog";
import { workflowEventKey, type WorkflowEventRule } from "@pwragent/shared/workflow-setup";
import type { StateDb } from "./state-db";

function filterKey(rule: WorkflowCatalogRule) {
  // Both spellings constrain the same delivery. A scalar AND a
  // matching list narrows to the scalar. Preserve exact arrays in where.
  function conditions(exact: Record<string, unknown> | undefined,
    alternatives: Record<string, unknown> | undefined, foldCase: boolean) {
    const result: Record<string, string[]> = Object.create(null);
    const name = (key: string) => foldCase ? key.toLowerCase() : key;
    for (const [key, value] of Object.entries(exact ?? {})) {
      result[name(key)] = [canonicalJson(value)];
    }
    for (const [key, value] of Object.entries(alternatives ?? {})) {
      const field = name(key);
      const values = Array.isArray(value) ? value : [value];
      const accepted = [...new Set(values.map(canonicalJson))].sort();
      result[field] = result[field]?.filter(item => accepted.includes(item)) ?? accepted;
    }
    return result;
  }
  const { where, ...match } = rule.match ?? {};
  for (const key of ["repo", "status", "assignee", "project", "label"] as const) {
    if (match[key]) match[key] = match[key].trim().toLowerCase();
  }
  return canonicalJson({
    ...match, changed: match.changed && [...new Set(match.changed)].sort(), schema: rule.schema ?? {},
    headers: conditions(rule.headers, rule.filter?.headers, true),
    body: conditions(where, rule.filter?.body, false),
  });
}

export type WorkflowDelivery = {
  scope: string;
  slug: string;
  revision: number;
  next_at: number | null;
  turn_id: string | null;
};

export function workflowScope({ backend, threadId }: Pick<WorkflowActor, "backend" | "threadId">) {
  return JSON.stringify([backend, threadId]);
}

// Only permanent retention cleanup retires a claim. Archiving or temporarily
// losing Agent permissions cannot hand the project to another workflow.
export function forgetWorkflowForgeBindings(state: StateDb, owners: WorkflowForgeMatch["actor"][]) {
  const keys = JSON.stringify(owners.map(workflowScope));
  if (state.raw.prepare("SELECT 1 FROM workflow_event_rules LIMIT 1").get()) {
    state.raw.prepare("DELETE FROM workflow_event_rules WHERE scope IN (SELECT value FROM json_each(?))").run(keys);
  }
  if (!state.raw.prepare("SELECT 1 FROM workflow_forge_bindings LIMIT 1").get()) return;
  state.raw.prepare("DELETE FROM workflow_forge_bindings WHERE scope IN (SELECT value FROM json_each(?))")
    .run(JSON.stringify(owners.map(workflowScope)));
}

// A pre-Forge writer can advance the setup revision without advancing the
// index. Treat an unindexed payload as paused until the Agent explicitly binds.
function liveBinding(binding: WorkflowForgeBinding, event: string | null | undefined): WorkflowForgeBinding {
  return binding.event === event ? binding : { ...binding, enabled: false };
}

type StoredSetup = Pick<WorkflowSetup, "binding" | "values"> & { activatedAt?: number };

type ForgeRow = {
  event: WorkflowForgeEvent;
  scope: string;
  slug: string;
  revision: number;
  version: number;
  since: number;
  file: string;
  filter: WorkflowForgeBinding["scope"];
  projects: string;
};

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

  read(actor: WorkflowActor, slug: string, version: number, options?: { priorTriggers: boolean }) {
    return this.state.raw.transaction(() => this.snapshot(actor, slug, version, options?.priorTriggers)).deferred();
  }

  eventCandidates(selector: string, actor?: WorkflowActor) {
    const sql = `SELECT r.scope, r.slug, r.revision, h.version, h.file FROM workflow_event_rules r
      JOIN workflow_bindings b USING (scope, slug, revision)
      JOIN workflow_setup_history h USING (scope, slug, revision)
      WHERE r.selector = ?`;
    return (actor ? this.state.raw.prepare(sql + " AND r.scope = ?").all(selector, workflowScope(actor))
      : this.state.raw.prepare(sql).all(selector)) as {
        scope: string; slug: string; version: number; revision: number; file: string;
      }[];
  }

  // The last synchronous permission check, current revision, cooldown, event
  // identity and first checkpoint share one writer lock across all owners.
  admitEvent(row: { scope: string; slug: string; revision: number }, selector: string, rule: WorkflowEventRule,
    fingerprint: string, now: number, create: () => WorkflowRun | undefined) {
    const db = this.state.raw;
    const { scope, slug, revision } = row;
    return db.transaction(() => {
      if (!db.prepare(`SELECT 1 FROM workflow_event_rules JOIN workflow_bindings USING (scope, slug, revision)
        WHERE selector = ? AND scope = ? AND slug = ? AND revision = ?`).get(selector, scope, slug, revision)) return;
      if (db.prepare(`SELECT 1 FROM workflow_event_claims
        WHERE scope = ? AND slug = ? AND source = ? AND fingerprint = ?`).get(scope, slug, rule.kind, fingerprint)) return;
      // Reordering or editing inputs must not reset a filter's cooldown.
      // Keep source fingerprints workflow-wide even across overlapping filters.
      const prefix = rule.kind === "event" ? filterKey(rule)
        : rule.kind === "inbound_message" ? rule.prefix ?? "" : "";
      const ruleKey = createHash("sha256").update(JSON.stringify([selector, prefix])).digest();
      if (rule.cooldownMs && db.prepare(`SELECT 1 FROM workflow_event_claims
        WHERE scope = ? AND slug = ? AND rule_key = ? AND at > ? LIMIT 1`).get(scope, slug, ruleKey, now - rule.cooldownMs)) return;
      const run = create();
      if (run) db.prepare(`INSERT INTO workflow_event_claims(scope, slug, source, fingerprint, rule_key, at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(scope, slug, rule.kind, fingerprint, ruleKey, now);
      return run;
    }).immediate();
  }

  private snapshot(actor: WorkflowActor, slug: string, version: number, includePriorTriggers = false) {
    const scope = workflowScope(actor);
    const db = this.state.raw;
    const history = db.prepare(`SELECT revision, version, at, action FROM workflow_setup_history
      WHERE scope = ? AND slug = ? ORDER BY revision DESC LIMIT 100`)
      .all(scope, slug) as { revision: number; version: number; at: number; action: string }[];
    const row = db.prepare(`SELECT h.file, b.next_at, b.delivered, b.revision, f.event FROM workflow_setup_history h
      LEFT JOIN workflow_bindings b ON b.scope = h.scope AND b.slug = h.slug AND b.revision = h.revision
      LEFT JOIN workflow_forge_bindings f ON f.scope = b.scope AND f.slug = b.slug AND f.revision = b.revision
      WHERE h.scope = ? AND h.slug = ? AND h.version = ? ORDER BY h.revision DESC LIMIT 1`)
      .get(scope, slug, version) as {
        file: string; next_at: number | null; delivered: number; revision: number | null; event: string | null;
      } | undefined;
    const activeVersion = history[0]?.version;
    const active = activeVersion && activeVersion !== version
      ? db.prepare(`SELECT b.next_at, b.turn_id, b.delivered, h.file, f.event,
            EXISTS (SELECT 1 FROM workflow_event_rules r WHERE r.scope = b.scope AND r.slug = b.slug
              AND r.revision = b.revision) AS has_events FROM workflow_bindings b
          JOIN workflow_setup_history h USING (scope, slug, revision)
          LEFT JOIN workflow_forge_bindings f USING (scope, slug, revision)
          WHERE b.scope = ? AND b.slug = ?`)
        .get(scope, slug) as {
          next_at: number | null; turn_id: string | null; delivered: number; file: string; event: string | null; has_events: number;
        } : undefined;
    // Old schedule and completion payloads are unnecessary for replacing them.
    // A paused Forge rule has no live claim, but can still seed an upgrade.
    let prior: WorkflowSetup | undefined;
    if (active && active.next_at === null && active.turn_id === null && !active.delivered) {
      try {
        prior = this.files.read(active.file) as WorkflowSetup;
      } catch {
        // The live trigger is fenced by the database even if its old file is
        // unavailable. Allow explicit reset or replacement on a healthy version.
      }
    }
    const priorForge = prior?.binding?.kind === "forge" ? liveBinding(prior.binding, active?.event) : undefined;
    // An explicit upgrade can still copy a paused set after the new version
    // saved its required setup. Never arm historical rules on a read.
    const previous = includePriorTriggers && version > 1 ? db.prepare(`SELECT file, version FROM workflow_setup_history
      WHERE scope = ? AND slug = ? AND version < ? ORDER BY revision DESC LIMIT 1`)
      .get(scope, slug, version) as { file: string; version: number } | undefined : undefined;
    let priorTriggers: WorkflowEventRule[] | undefined;
    if (previous) {
      try {
        const older = previous.file === active?.file && prior ? prior : this.files.read(previous.file) as WorkflowSetup;
        priorTriggers = older.triggers?.map(rule => ({ ...rule, enabled: false }));
      } catch {
        // Missing history cannot prevent reading the current version.
      }
    }
    const saved = row ? this.files.read(row.file) as WorkflowSetup : undefined;
    const binding = saved?.binding?.kind === "forge" ? liveBinding(saved.binding, row?.event) : saved?.binding;
    return {
      ...(priorTriggers?.length && { priorTriggers, priorTriggersVersion: previous?.version }),
      history, activeVersion, ...(priorForge && { priorForge, priorForgeValues: prior?.values }),
      priorBinding: !!active && (!!active.has_events || active.next_at !== null || active.turn_id !== null || !!active.event),
      version, revision: history[0]?.revision ?? 0,
      ...(row?.revision && saved?.triggers && { triggers: saved.triggers }),
      values: saved?.values ?? {}, binding: row?.revision ? binding : undefined,
      nextAt: row?.next_at ?? undefined, delivered: !!row?.delivered,
    };
  }

  // A single snapshot of live revisions, including when called inside the
  // admission transaction. A stale index from an older writer has no authority.
  private forgeRows(event?: WorkflowForgeEvent) {
    const sql = `SELECT f.event, f.scope, f.slug, f.revision, f.filter, f.projects, h.version, h.file, h.at AS since
      FROM workflow_forge_bindings f JOIN workflow_bindings b USING (scope, slug, revision)
      JOIN workflow_setup_history h USING (scope, slug, revision)`;
    const db = this.state.raw;
    return (event ? db.prepare(sql + " WHERE f.event = ?").all(event) : db.prepare(sql).all()) as ForgeRow[];
  }

  checkForge(actor: WorkflowActor, slug: string, binding: WorkflowForgeBinding) {
    if (!binding.enabled) return;
    const scope = workflowScope(actor);
    const projects = new Set(binding.projects);
    for (const row of this.forgeRows(binding.event)) {
      if (row.scope === scope && row.slug === slug) continue;
      // Two finite exclusions always overlap somewhere, including future projects.
      if ((row.filter === "only") !== (binding.scope === "only")) continue;
      if (row.filter === "only" && !(JSON.parse(row.projects) as string[]).some(key => projects.has(key))) continue;
      throw new Error("Forge binding conflict for " + binding.event + " with workflow " + row.slug
        + (row.filter === "only" ? ". Remove overlapping projects." : ". Use only for a project override."));
    }
  }

  matchForge(event: WorkflowForgeEvent, project: string): WorkflowForgeMatch | undefined {
    if (project) return this.forgeSelection(event)(event, project).match;
  }

  /** The same election for admission and desktop reads. Build the index once
   * even if a PR has several candidate projects. Open only winning revisions. */
  forgeSelection(filter?: WorkflowForgeEvent) {
    const byEvent = new Map<WorkflowForgeEvent, {
      defaults: ForgeRow[];
      except: Set<string>;
      only: Map<string, ForgeRow | null>;
    }>();
    for (const row of this.forgeRows(filter)) {
      let index = byEvent.get(row.event);
      if (!index) {
        index = { defaults: [], except: new Set(), only: new Map() };
        byEvent.set(row.event, index);
      }
      const projects = JSON.parse(row.projects) as string[];
      if (row.filter === "only") {
        for (const path of projects) index.only.set(path, index.only.has(path) ? null : row);
      } else {
        index.defaults.push(row);
        for (const path of projects) index.except.add(path);
      }
    }
    // Several candidate threads or projects can share a single default.
    // Each immutable winning file is read at most once in this election.
    const matches = new Map<ForgeRow, WorkflowForgeMatch | null>();
    return (event: WorkflowForgeEvent, project: string) => {
      const index = byEvent.get(event);
      const only = index?.only.get(project);
      if (only === null || (index && index.defaults.length > 1)) throw new Error("Ambiguous Forge binding");
      const excluded = index?.except.has(project) ?? false;
      const fallback = excluded ? undefined : index?.defaults[0];
      const winner = only ?? fallback;
      if (winner && !matches.has(winner)) {
        matches.set(winner, null);
        matches.set(winner, this.readForge(event, winner));
      }
      const match = winner && matches.get(winner);
      if (match === null) throw new Error("Unreadable Forge binding");
      return { match, excluded, overridesDefault: !!only && !!fallback };
    };
  }

  private readForge(event: WorkflowForgeEvent, winner: ForgeRow): WorkflowForgeMatch {
    const { scope, slug, version, revision, file, since } = winner;
    const { binding, values, activatedAt } = this.files.read(file) as StoredSetup;
    if (binding?.kind !== "forge" || !binding.enabled || binding.event !== event
      || binding.scope !== winner.filter || JSON.stringify(binding.projects) !== winner.projects) {
      throw new Error("Forge binding does not match its saved revision");
    }
    const [backend, threadId] = JSON.parse(scope) as [WorkflowActor["backend"], string];
    return { actor: { backend, threadId }, slug, version, revision, since: activatedAt ?? since, values, binding };
  }

  commit(actor: WorkflowActor, slug: string, setup: WorkflowSetup, action: string, now: number) {
    const scope = workflowScope(actor);
    const { revision, version, binding } = setup;
    // Desktop updates resubmit the binding, while MCP may patch only values.
    // Carry the cutoff forward in the immutable payload in both cases. The
    // revision check below fences this read against concurrent replacements.
    let activatedAt: number | undefined;
    if (revision && binding?.kind === "forge" && binding.enabled) {
      const previous = this.forgeRows(binding.event).find(row =>
        row.scope === scope && row.slug === slug && row.revision === revision && row.version === version
        && row.filter === binding.scope && row.projects === JSON.stringify(binding.projects));
      if (previous) activatedAt = (this.files.read(previous.file) as StoredSetup).activatedAt ?? previous.since;
    }
    const file = this.files.write({ values: setup.values, binding, activatedAt, triggers: setup.triggers });
    const db = this.state.raw;
    try {
      db.transaction(() => {
        const latest = db.prepare("SELECT MAX(version) AS version FROM workflow_graph_versions WHERE slug = ?")
          .get(slug) as { version: number | null };
        const current = db.prepare(`SELECT b.revision, b.next_at, b.turn_id, b.delivered, f.revision AS forgeRevision FROM workflow_bindings b
          LEFT JOIN workflow_forge_bindings f USING (scope, slug)
          WHERE b.scope = ? AND b.slug = ?`)
          .get(scope, slug) as (Pick<WorkflowDelivery, "revision" | "next_at"> & { delivered: number; forgeRevision: number | null }) | undefined;
        // A trigger can fire after a draft was read without changing the setup
        // revision. A parameter edit must never re-arm the consumed event.
        const keep = action === "patch" && current && this.activeVersion(actor, slug) === version;
        const nextAt = keep ? current.next_at : setup.nextAt ?? null;
        const delivered = keep ? !!current.delivered : !!setup.delivered;
        if ((current?.revision ?? 0) !== revision || (latest.version && latest.version !== version && action !== "pause")) {
          throw new Error("Workflow setup conflict. Refresh before saving.");
        }
        if (binding?.kind === "forge" && binding.enabled) {
          if (action !== "bind" && current?.forgeRevision !== revision) {
            throw new Error("Forge binding conflict. Refresh and bind explicitly.");
          }
          this.checkForge(actor, slug, binding);
          db.prepare(`INSERT OR REPLACE INTO workflow_forge_bindings (scope, slug, revision, event, filter, projects)
            VALUES (?, ?, ?, ?, ?, ?)`).run(scope, slug, revision + 1, binding.event, binding.scope, JSON.stringify(binding.projects));
        } else if (current?.forgeRevision) {
          db.prepare("DELETE FROM workflow_forge_bindings WHERE scope = ? AND slug = ?").run(scope, slug);
        }
        if (db.prepare("SELECT 1 FROM workflow_event_rules WHERE scope = ? AND slug = ?").get(scope, slug)) {
          db.prepare("DELETE FROM workflow_event_rules WHERE scope = ? AND slug = ?").run(scope, slug);
        }
        const selectors = new Set(setup.triggers?.filter(rule => rule.enabled).map(workflowEventKey));
        for (const selector of selectors) {
          db.prepare("INSERT INTO workflow_event_rules(selector, scope, slug, revision) VALUES (?, ?, ?, ?)")
            .run(selector, scope, slug, revision + 1);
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

  // Backoff belongs to this owner and this specific overdue revision. Never
  // rewrite the durable cadence or delay an edited or unrelated binding.
  private readonly retries = new Map<string, number>();

  private retryKey(row: WorkflowDelivery) {
    return JSON.stringify([row.scope, row.slug, row.revision, row.next_at]);
  }

  retryAfter(row: WorkflowDelivery, at: number) {
    this.retries.set(this.retryKey(row), at);
  }

  next() {
    const rows = this.state.raw.prepare(`SELECT * FROM workflow_bindings
      WHERE next_at IS NOT NULL ORDER BY next_at`).iterate() as Iterable<WorkflowDelivery>;
    let earliest = Infinity;
    for (const row of rows) {
      if (row.next_at! >= earliest) break;
      const retry = this.retries.get(this.retryKey(row));
      if (retry === undefined) return row.next_at!;
      earliest = Math.min(earliest, retry);
    }
    return Number.isFinite(earliest) ? earliest : undefined;
  }

  due(now: number) {
    for (const [key, until] of this.retries) if (until <= now) this.retries.delete(key);
    const rows = this.state.raw.prepare(`SELECT * FROM workflow_bindings
      WHERE next_at <= ? ORDER BY next_at`).iterate(now) as Iterable<WorkflowDelivery>;
    const batch: WorkflowDelivery[] = [];
    for (const row of rows) {
      if (!this.retries.has(this.retryKey(row))) batch.push(row);
      if (batch.length === 32) break;
    }
    return batch;
  }

  event(actor: WorkflowActor, turnId: string) {
    return this.state.raw.prepare("SELECT * FROM workflow_bindings WHERE scope = ? AND turn_id = ?")
      .all(workflowScope(actor), turnId) as WorkflowDelivery[];
  }

  // Re-read and claim under the same writer lock as the initial checkpoint.
  // A parameter patch keeps an armed completion. Even a replacement targeting
  // the same turn starts a new binding, so an earlier event cannot consume it.
  admitDelivery(
    actor: WorkflowActor, row: WorkflowDelivery,
    nextAt: (binding: Extract<WorkflowBinding, { kind: "schedule" }>) => number,
    create: (setup: WorkflowSetup, binding: Exclude<WorkflowBinding, { kind: "forge" }>) => WorkflowRun,
  ) {
    return this.state.raw.transaction(() => {
      const saved = this.snapshot(actor, row.slug, this.activeVersion(actor, row.slug));
      const { binding } = saved;
      if (!binding?.enabled || binding.kind === "forge" || saved.delivered) return;
      if (binding.kind === "turn_completed") {
        if (row.turn_id !== binding.turnId) return;
        if (saved.revision !== row.revision && this.state.raw.prepare(`SELECT 1 FROM workflow_setup_history
          WHERE scope = ? AND slug = ? AND revision > ? AND action <> 'patch' LIMIT 1`)
          .get(row.scope, row.slug, row.revision)) return;
      } else if (saved.revision !== row.revision || saved.nextAt !== row.next_at) return;
      this.advance({ ...row, revision: saved.revision }, binding.kind === "schedule" ? nextAt(binding) : undefined);
      return create(saved, binding);
    }).immediate();
  }

  private advance(row: WorkflowDelivery, nextAt?: number) {
    const changed = this.state.raw.prepare(`UPDATE workflow_bindings SET next_at = ?, turn_id = NULL, delivered = ?
      WHERE scope = ? AND slug = ? AND revision = ? AND next_at IS ? AND turn_id IS ?`)
      .run(nextAt ?? null, Number(row.turn_id !== null), row.scope, row.slug, row.revision, row.next_at, row.turn_id);
    if (!changed.changes) throw new Error("Workflow trigger changed or already consumed");
  }
}
