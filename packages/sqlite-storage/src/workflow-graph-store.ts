import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  workflowSummary, type WorkflowActor, type WorkflowRun, type WorkflowStep, type WorkflowStore, type WorkflowSummary,
} from "@pwragent/owner-core/workflow-graph-engine";
import { validateWorkflowGraph, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { StateDb } from "./state-db";

export const WORKFLOW_GRAPH_SCHEMA = `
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

function scope({ backend, threadId }: WorkflowActor) {
  return JSON.stringify([backend, threadId]);
}

export class WorkflowGraphStore implements WorkflowStore {
  constructor(
    private readonly state: StateDb,
    private readonly directory: string,
    private readonly builtins: readonly WorkflowGraph[],
  ) {}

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

  save(run: WorkflowRun, step?: WorkflowStep) {
    const db = this.state.raw;
    const revision = run.revision + 1;
    const checkpoint = this.write({ ...run, revision });
    const summary = JSON.stringify(workflowSummary(run));
    const active = Number(["waiting", "approval", "running"].includes(run.status));
    let previous: string | undefined;
    try {
      db.transaction(() => {
        if (revision === 1) {
          db.prepare(`INSERT INTO workflow_graph_runs (id, scope, owner, revision, active, summary, checkpoint)
            VALUES (?, ?, ?, ?, ?, ?, ?)`).run(run.id, scope(run.actor), process.pid, revision, active, summary, checkpoint);
        } else {
          const row = db.prepare("SELECT checkpoint FROM workflow_graph_runs WHERE id = ? AND revision = ? AND active = 1")
            .get(run.id, run.revision) as { checkpoint: string } | undefined;
          if (!row) throw new Error("Stale workflow checkpoint");
          previous = row.checkpoint;
          db.prepare("UPDATE workflow_graph_runs SET owner = ?, revision = ?, active = ?, summary = ?, checkpoint = ? WHERE id = ?")
            .run(process.pid, revision, active, summary, checkpoint, run.id);
        }
        if (step) {
          db.prepare(`INSERT OR REPLACE INTO workflow_graph_steps (run, seq, status, metadata) VALUES (?, ?, ?, ?)`)
            .run(run.id, step.seq, step.status, JSON.stringify(step));
        } else if (!active) {
          db.prepare(`UPDATE workflow_graph_steps SET status = ? WHERE run = ? AND status IN ('running', 'approval', 'waiting')`)
            .run(run.status, run.id);
        }
      }).immediate();
    } catch (error) {
      fs.unlinkSync(path.join(this.directory, checkpoint));
      throw error;
    }
    run.revision = revision;
    if (previous && /^[a-f0-9-]{36}$/.test(previous)) {
      try { fs.unlinkSync(path.join(this.directory, previous)); } catch { /* Already superseded. */ }
    }
  }

  load(actor: WorkflowActor, id: string): WorkflowRun {
    const row = this.state.raw.prepare("SELECT checkpoint FROM workflow_graph_runs WHERE scope = ? AND id = ?")
      .get(scope(actor), id) as { checkpoint: string } | undefined;
    if (!row) throw new Error("Unknown workflow run");
    return this.read(row.checkpoint) as WorkflowRun;
  }

  recover(alive: (pid: number) => boolean) {
    const rows = this.state.raw.prepare("SELECT owner, checkpoint FROM workflow_graph_runs WHERE active = 1")
      .all() as { owner: number; checkpoint: string }[];
    return rows.filter(({ owner }) => !alive(owner)).map(({ checkpoint }) => this.read(checkpoint) as WorkflowRun);
  }

  runs(actor: WorkflowActor, id?: string) {
    const db = this.state.raw;
    const rows = db.prepare(`SELECT summary FROM workflow_graph_runs WHERE scope = ?
      AND (? IS NULL OR id = ?) ORDER BY seq DESC LIMIT 100`).all(scope(actor), id ?? null, id ?? null) as { summary: string }[];
    const runs = rows.map(({ summary }) => JSON.parse(summary) as WorkflowSummary);
    if (!id || !runs.length) return { runs };
    const steps = db.prepare("SELECT metadata, status FROM workflow_graph_steps WHERE run = ? ORDER BY seq DESC LIMIT 100")
      .all(id) as { metadata: string; status: string }[];
    return { runs, steps: steps.map(({ metadata, status }) => ({ ...JSON.parse(metadata), status })) };
  }
}
