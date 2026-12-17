import { workflowSpend } from "@pwragent/owner-core/automation-savings-ledger";
import type { SavingsRequest } from "@pwragent/shared/automation-savings";
import { WorkflowSetupStore, workflowScope as scope, type WorkflowDelivery } from "./workflow-setup-store";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  StaleWorkflowCheckpoint, workflowSummary, type WorkflowActor, type WorkflowRun, type WorkflowStep, type WorkflowStore, type WorkflowSummary,
} from "@pwragent/owner-core/workflow-graph-engine";
import { validateWorkflowGraph, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { AutomationSavingsStore } from "./automation-savings-store";
import type { StateDb } from "./state-db";

export const WORKFLOW_GRAPH_SCHEMA = `
  CREATE TABLE IF NOT EXISTS workflow_setup_history (
    scope TEXT NOT NULL, slug TEXT NOT NULL, revision INTEGER NOT NULL,
    version INTEGER NOT NULL, at INTEGER NOT NULL, action TEXT NOT NULL, file TEXT NOT NULL,
    PRIMARY KEY (scope, slug, revision)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workflow_bindings (
    scope TEXT NOT NULL, slug TEXT NOT NULL, revision INTEGER NOT NULL,
    next_at INTEGER, turn_id TEXT, delivered INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, slug)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workflow_due ON workflow_bindings(next_at) WHERE next_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS workflow_events ON workflow_bindings(scope, turn_id) WHERE turn_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS workflow_graph_versions (
    slug TEXT NOT NULL, version INTEGER NOT NULL, id TEXT NOT NULL, file TEXT NOT NULL,
    PRIMARY KEY (slug, version), UNIQUE (id, version)
  );
  CREATE TABLE IF NOT EXISTS workflow_graph_runs (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, owner INTEGER NOT NULL,
    revision INTEGER NOT NULL, active INTEGER NOT NULL, summary TEXT NOT NULL, checkpoint TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workflow_graph_history ON workflow_graph_runs(scope, seq);
  CREATE INDEX IF NOT EXISTS workflow_graph_active ON workflow_graph_runs(active) WHERE active = 1;
  CREATE TABLE IF NOT EXISTS workflow_graph_steps (
    run TEXT NOT NULL, seq INTEGER NOT NULL, status TEXT NOT NULL, metadata TEXT NOT NULL,
    PRIMARY KEY (run, seq)
  ) WITHOUT ROWID;
`;

type Checkpoint = { id: string; checkpoint: string; revision: number; scope: string; summary: string };

function references(run: WorkflowRun) {
  return new Set(run.frames.flatMap((frame) => [frame.input, ...Object.values(frame.outputs)]));
}

export class WorkflowGraphStore implements WorkflowStore {
  // Each payload is written for just one run. Track the last committed set
  // separately from the mutable stack, including across a recovery claim.
  private readonly committed = new WeakMap<WorkflowRun, Set<string>>();

  readonly setup: WorkflowSetupStore;

  constructor(
    private readonly state: StateDb,
    private readonly directory: string,
    private readonly builtins: readonly WorkflowGraph[],
  ) {
    this.setup = new WorkflowSetupStore(state, {
      write: value => this.write(value), read: key => this.read(key), remove: key => this.remove(key),
    });
  }

  admitDelivery(row: WorkflowDelivery, nextAt: number | undefined, create: () => WorkflowRun) {
    return this.state.raw.transaction(() => {
      this.setup.advance(row, nextAt);
      return create();
    }).immediate();
  }

  versions(slug: string) {
    const builtin = this.builtins.find(g => g.slug === slug);
    if (builtin) return [builtin.version];
    return (this.state.raw.prepare("SELECT version FROM workflow_graph_versions WHERE slug = ? ORDER BY version DESC")
      .all(slug) as { version: number }[]).map(row => row.version);
  }

  // Install an immutable, opaque file before committing its pointer. Neither a
  // slug nor a tool-supplied path participates in resolving a file name.
  write(value: unknown) {
    const data = JSON.stringify(value);
    if (Buffer.byteLength(data) > 1024 * 1024) throw new Error("Workflow payload too large");
    const key = randomUUID();
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(this.directory).isSymbolicLink()) throw new Error("Invalid workflow directory");
    fs.writeFileSync(path.join(this.directory, key), data, { flag: "wx", mode: 0o600, flush: true });
    return key;
  }

  read(key: string) {
    if (!/^[a-f0-9-]{36}$/.test(key)) throw new Error("Invalid workflow reference");
    const file = path.join(this.directory, key);
    if (fs.lstatSync(this.directory).isSymbolicLink() || !fs.lstatSync(file).isFile()) throw new Error("Invalid workflow file");
    return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  }

  publish(graph: WorkflowGraph) {
    validateWorkflowGraph(graph);
    if (this.builtins.some((b) => b.slug === graph.slug || b.id === graph.id)) throw new Error("Read-only workflow");
    const db = this.state.raw;
    const file = this.write(graph);
    try {
      db.transaction(() => {
        const row = db.prepare("SELECT id, version FROM workflow_graph_versions WHERE slug = ? ORDER BY version DESC LIMIT 1")
          .get(graph.slug) as { id: string; version: number } | undefined;
        if ((row && row.id !== graph.id) || graph.version !== (row?.version ?? 0) + 1) throw new Error("Workflow version conflict");
        db.prepare("INSERT INTO workflow_graph_versions (slug, version, id, file) VALUES (?, ?, ?, ?)")
          .run(graph.slug, graph.version, graph.id, file);
      }).immediate();
    } catch (error) {
      fs.unlinkSync(path.join(this.directory, file));
      throw error;
    }
    return graph;
  }

  list() {
    const rows = this.state.raw.prepare("SELECT slug, id, MAX(version) AS version FROM workflow_graph_versions GROUP BY slug ORDER BY slug")
      .all() as Pick<WorkflowGraph, "slug" | "id" | "version">[];
    return [...this.builtins.map(({ id, slug, version }) => ({ id, slug, version, builtin: true })), ...rows];
  }

  get(slug: string, version?: number) {
    const builtin = this.builtins.find((g) => g.slug === slug && (!version || g.version === version));
    if (builtin) return structuredClone(builtin);
    const row = this.state.raw.prepare(`
      SELECT file FROM workflow_graph_versions WHERE slug = ? AND (? IS NULL OR version = ?) ORDER BY version DESC LIMIT 1
    `).get(slug, version ?? null, version ?? null) as { file: string } | undefined;
    if (!row) throw new Error("Unknown workflow version");
    return validateWorkflowGraph(this.read(row.file));
  }

  readonly savings = () => new AutomationSavingsStore(this.state);

  // Record accepted spend before waiting for the terminal event. Recovery
  // never replays a dispatched step, even if the owner died while waiting.
  admitTurn(run: WorkflowRun, step: WorkflowStep, index: number) {
    this.recordReceipt(run, step, index, true);
  }

  private recordReceipt(run: WorkflowRun, step: WorkflowStep, index: number, admission = false) {
    const receipt = step.accounting![index]!;
    const id = "workflow:" + run.id + ":" + step.seq + ":" + index;
    if (receipt.turn && !admission) return this.savings().creditTurn(id, receipt.units);
    this.savings().record(id, {
      ...receipt, at: Date.now(), runId: run.id, slug: run.frames[0]!.slug, kind: "workflow",
    }, receipt.turn);
  }

  save(run: WorkflowRun, ...steps: WorkflowStep[]) {
    const db = this.state.raw;
    const revision = run.revision + 1;
    const checkpoint = this.write({ ...run, revision });
    const summary = JSON.stringify(workflowSummary(run));
    const active = Number(["waiting", "approval", "running"].includes(run.status));
    let previous: string | undefined;
    try {
      db.transaction(() => {
        if (revision === 1) {
          if (run.frames[0]?.slug === "dreaming") this.savings().claimDreaming(run.id, run.actor);
          db.prepare(`INSERT INTO workflow_graph_runs (id, scope, owner, revision, active, summary, checkpoint)
            VALUES (?, ?, ?, ?, ?, ?, ?)`).run(run.id, scope(run.actor), process.pid, revision, active, summary, checkpoint);
        } else {
          const row = db.prepare("SELECT checkpoint FROM workflow_graph_runs WHERE id = ? AND revision = ? AND active = 1")
            .get(run.id, run.revision) as { checkpoint: string } | undefined;
          if (!row) throw new StaleWorkflowCheckpoint("Stale workflow checkpoint");
          previous = row.checkpoint;
          db.prepare("UPDATE workflow_graph_runs SET owner = ?, revision = ?, active = ?, summary = ?, checkpoint = ? WHERE id = ?")
            .run(process.pid, revision, active, summary, checkpoint, run.id);
        }
        const completed = active || steps.length ? steps : run.frames.flatMap((f) => f.step ?? []);
        for (const step of completed) {
          for (const index of step.accounting?.keys() ?? []) this.recordReceipt(run, step, index);
        }
        if (steps.length) {
          const saveStep = db.prepare(`INSERT OR REPLACE INTO workflow_graph_steps (run, seq, status, metadata) VALUES (?, ?, ?, ?)`);
          for (const step of steps) saveStep.run(run.id, step.seq, step.status, JSON.stringify(step));
        } else if (!active) {
          db.prepare(`UPDATE workflow_graph_steps SET status = ? WHERE run = ? AND status IN ('running', 'approval', 'waiting')`)
            .run(run.status, run.id);
        }
      }).immediate();
    } catch (error) {
      this.remove(checkpoint);
      if (revision === 1) for (const key of references(run)) this.remove(key);
      throw error;
    }
    run.revision = revision;
    const current = references(run);
    const prior = this.committed.get(run);
    this.committed.set(run, current);
    if (previous) this.remove(previous);
    if (prior) for (const key of prior) if (!current.has(key)) this.remove(key);
  }

  private remove(key: string) {
    if (!/^[a-f0-9-]{36}$/.test(key)) return;
    try { fs.unlinkSync(path.join(this.directory, key)); } catch { /* Best effort after commit. */ }
  }

  private checkpoint(row: Checkpoint): WorkflowRun {
    const run = this.read(row.checkpoint) as WorkflowRun;
    const summary = JSON.parse(row.summary) as WorkflowSummary;
    if (run.id !== row.id || scope(run.actor) !== row.scope || !run.actor.turnId
      || !Array.isArray(run.frames) || !run.frames.length || run.frames.length > 8
      || run.frames.some((frame) => !frame.node || !frame.slug || !Array.isArray(frame.trail)
        || !frame.cycles || !frame.outputs || !frame.input)) throw new Error("Invalid checkpoint");
    // A failed disk write can leave only SQLite's terminal metadata current.
    if (summary.error === "persistence_failed") {
      run.status = summary.status;
      run.error = summary.error;
      run.revision = row.revision;
    }
    if (run.revision !== row.revision || run.status !== summary.status || run.count !== summary.count
      || run.micros !== summary.micros || run.frames.at(-1)!.node !== summary.node) throw new Error("Checkpoint mismatch");
    this.committed.set(run, references(run));
    return run;
  }

  load(actor: WorkflowActor, id: string): WorkflowRun {
    const row = this.state.raw.prepare("SELECT id, checkpoint, revision, scope, summary FROM workflow_graph_runs WHERE scope = ? AND id = ?")
      .get(scope(actor), id) as Checkpoint | undefined;
    if (!row) throw new Error("Unknown workflow run");
    return this.checkpoint(row);
  }

  // The checkpoint disk may be unwritable. Fence the last committed revision
  // and close its active steps in SQLite without requiring another file.
  failActive(id: string, revision: number, error: "checkpoint_unavailable" | "persistence_failed") {
    const db = this.state.raw;
    return db.transaction(() => {
      const row = db.prepare("SELECT summary FROM workflow_graph_runs WHERE id = ? AND revision = ? AND active = 1")
        .get(id, revision) as { summary: string } | undefined;
      if (!row) return false;
      const summary = { ...JSON.parse(row.summary), status: "failed", error };
      db.prepare("UPDATE workflow_graph_runs SET revision = revision + 1, active = 0, summary = ? WHERE id = ?")
        .run(JSON.stringify(summary), id);
      db.prepare("UPDATE workflow_graph_steps SET status = 'failed' WHERE run = ? AND status IN ('running', 'approval', 'waiting')")
        .run(id);
      return true;
    }).immediate();
  }

  recover(alive: (pid: number) => boolean, report?: (id: string, revision: number, pending: boolean) => void) {
    const rows = this.state.raw.prepare("SELECT id, owner, revision, checkpoint, scope, summary FROM workflow_graph_runs WHERE active = 1")
      .all() as (Checkpoint & { owner: number })[];
    const runs: WorkflowRun[] = [];
    for (const row of rows) {
      if (alive(row.owner)) continue;
      try {
        runs.push(this.checkpoint(row));
      } catch {
        // A winner may already have advanced and removed this file.
        let pending = false;
        try {
          if (!this.failActive(row.id, row.revision, "checkpoint_unavailable")) continue;
        } catch {
          pending = true;
        }
        report?.(row.id, row.revision, pending);
      }
    }
    return runs;
  }

  runs(actor: WorkflowActor, id?: string, slug?: string, baseline: SavingsRequest["baseline"] = "regular") {
    const db = this.state.raw;
    const rows = db.prepare(`SELECT summary FROM workflow_graph_runs WHERE scope = ?
      AND (? IS NULL OR id = ?) AND (? IS NULL OR json_extract(summary, '$.slug') = ?)
      ORDER BY seq DESC LIMIT 100`).all(scope(actor), id ?? null, id ?? null, slug ?? null, slug ?? null) as { summary: string }[];
    const runs = rows.map(({ summary }) => JSON.parse(summary) as WorkflowSummary);
    if (!id || !runs.length) return { runs };
    const steps = db.prepare("SELECT metadata, status FROM workflow_graph_steps WHERE run = ? ORDER BY seq DESC LIMIT 100")
      .all(id) as { metadata: string; status: string }[];
    const events = this.savings().workflowReceipts(id);
    const costs = new Map(events.map(event => [event.id, event]));
    return {
      runs, spend: events.length ? workflowSpend(events, baseline) : undefined,
      steps: steps.map(({ metadata, status }) => {
        const step = JSON.parse(metadata) as WorkflowStep;
        const accounting = step.accounting?.map((receipt, index) => {
          const event = costs.get("workflow:" + id + ":" + step.seq + ":" + index);
          return event ? { ...receipt, measuredMicros: event.measuredMicros, estimatedMicros: event.estimatedMicros } : receipt;
        });
        return { ...step, status, accounting };
      }),
    };
  }
}
