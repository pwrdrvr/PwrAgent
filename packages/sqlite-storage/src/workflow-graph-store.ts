import { workflowSpend } from "@pwragent/owner-core/automation-savings-ledger";
import type { ScriptRunRecord } from "@pwragent/shared/scripts";
import { dreamingScopeFields, type SavingsRequest } from "@pwragent/shared/automation-savings";
import { WorkflowSetupStore, workflowScope as scope } from "./workflow-setup-store";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  StaleWorkflowCheckpoint, workflowStepId, workflowSummary, type WorkflowActor, type WorkflowRun, type WorkflowStep, type WorkflowStore, type WorkflowSummary,
} from "@pwragent/owner-core/workflow-graph-engine";
import { validateWorkflowGraph, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { AutomationSavingsStore } from "./automation-savings-store";
import { completedDreamingScan, deliveryCitations, saveDreamingScan } from "./dreaming-scans";
import type { WorkflowTaskDetail, WorkflowTaskStatus } from "@pwragent/shared/workflow-setup";
import type { WorkflowAccounting } from "@pwragent/owner-core/workflow-graph-engine";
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
  CREATE TABLE IF NOT EXISTS workflow_event_rules (
    selector TEXT NOT NULL, scope TEXT NOT NULL, slug TEXT NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY (selector, scope, slug)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workflow_event_owner ON workflow_event_rules(scope, slug);
  CREATE TABLE IF NOT EXISTS workflow_event_claims (
    scope TEXT NOT NULL, slug TEXT NOT NULL, source TEXT NOT NULL, fingerprint TEXT NOT NULL, rule_key BLOB, at INTEGER NOT NULL,
    PRIMARY KEY (scope, slug, source, fingerprint)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workflow_forge_bindings (
    scope TEXT NOT NULL, slug TEXT NOT NULL, revision INTEGER NOT NULL,
    event TEXT NOT NULL, filter TEXT NOT NULL, projects TEXT NOT NULL,
    PRIMARY KEY (scope, slug)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workflow_forge_events ON workflow_forge_bindings(event);
  CREATE TABLE IF NOT EXISTS workflow_forge_admissions (
    fingerprint TEXT PRIMARY KEY, run TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workflow_graph_versions (
    slug TEXT NOT NULL, version INTEGER NOT NULL, id TEXT NOT NULL, file TEXT NOT NULL,
    PRIMARY KEY (slug, version), UNIQUE (id, version)
  );
  CREATE TABLE IF NOT EXISTS workflow_graph_runs (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, owner INTEGER NOT NULL,
    revision INTEGER NOT NULL, active INTEGER NOT NULL, summary TEXT NOT NULL, checkpoint TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workflow_graph_history ON workflow_graph_runs(scope, seq);
  CREATE INDEX IF NOT EXISTS workflow_graph_slug_history ON workflow_graph_runs(scope, json_extract(summary, '$.slug'), seq);
  CREATE INDEX IF NOT EXISTS workflow_retries ON workflow_graph_runs(scope, json_extract(summary, '$.retryOf'), seq)
    WHERE json_extract(summary, '$.retryOf') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS workflow_pr_runs ON workflow_graph_runs(json_extract(summary, '$.prKey'), seq)
    WHERE json_extract(summary, '$.prKey') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS workflow_graph_active ON workflow_graph_runs(active) WHERE active = 1;
  CREATE TABLE IF NOT EXISTS workflow_action_journal (
    task TEXT PRIMARY KEY, scope TEXT NOT NULL, identity TEXT NOT NULL,
    run TEXT NOT NULL, owner INTEGER NOT NULL, state TEXT NOT NULL, metadata TEXT NOT NULL,
    UNIQUE(scope, identity)
  );
  CREATE INDEX IF NOT EXISTS workflow_action_step ON workflow_action_journal(run, json_extract(metadata, '$.seq'));
  CREATE INDEX IF NOT EXISTS workflow_script_parent ON workflow_action_journal(json_extract(metadata, '$.scriptParent'))
    WHERE json_extract(metadata, '$.scriptParent') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS workflow_action_pending ON workflow_action_journal(owner)
    WHERE state IN ('dispatching', 'running');
  CREATE TABLE IF NOT EXISTS workflow_graph_steps (
    run TEXT NOT NULL, seq INTEGER NOT NULL, status TEXT NOT NULL, metadata TEXT NOT NULL,
    PRIMARY KEY (run, seq)
  ) WITHOUT ROWID;
`;

type ScriptInference = Pick<ScriptRunRecord, "agentPromptCount" | "decisionCallCount" | "decisionSpend" | "prompts" | "routes">;

export type WorkflowEntry = WorkflowTaskDetail & {
  actor: WorkflowActor;
  kind: "child" | "action" | "handoff";
  attempt?: number;
  readFailedAt?: number;
  detached: boolean;
  assigned?: true;
  seq: number;
  result?: string;
  receipt?: WorkflowAccounting;
  evidence?: Pick<WorkflowStep, "prompts" | "routes">;
  fingerprint?: string;
  // Only pinned guests that have used exclusively journaled operations
  // may be reconstructed. These digests never contain guest payloads.
  script?: { invocation: string; paid?: string; admission?: ScriptInference };
  scriptParent?: string;
  scriptTask?: true;
  scriptLabel?: string;
  scriptProgress?: {
    nestedRemaining: number;
    tools: number;
    inference?: ScriptInference;
    taskStatus?: WorkflowTaskStatus;
  };
  project?: string;
};

// Preserve the identity of every pre-policy action and first admission.
function journalKey(run: string, step: string, iteration: number | undefined, item: number, attempt = 1) {
  return JSON.stringify(attempt === 1 ? [run, step, iteration, item] : [run, step, iteration, item, attempt]);
}

type Checkpoint = { id: string; checkpoint: string; revision: number; scope: string; summary: string };

function references(run: WorkflowRun) {
  return new Set(run.frames.flatMap(frame => [
    frame.input, ...Object.values(frame.outputs), ...(frame.returned ? [frame.returned] : []),
  ]));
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

  journalComplete(run: WorkflowRun, step: WorkflowStep, count: number) {
    const get = this.state.raw.prepare(`SELECT 1 FROM workflow_action_journal WHERE scope = ? AND identity = ?
      AND (state NOT IN ('dispatching', 'running') OR (state = 'running' AND json_extract(metadata, '$.detached') = 1))`);
    const stepId = workflowStepId(step, run.frames[0]!.slug);
    for (let i = 0; i < count; i++) {
      if (!get.get(scope(run.actor), journalKey(run.id, stepId, step.iteration, i, step.attempt))) return false;
    }
    return count > 0;
  }

  // The external call must happen strictly after this claim commits. A missing
  // acknowledgement is not permission to try again, even after owner death.
  claimTask(entry: WorkflowEntry) {
    const db = this.state.raw;
    const { actor, runId, stepId, iteration, itemIndex, taskId } = entry;
    const key = journalKey(runId, stepId, iteration, itemIndex, entry.attempt);
    return db.transaction(() => {
      const row = db.prepare("SELECT metadata FROM workflow_action_journal WHERE scope = ? AND identity = ?")
        .get(scope(actor), key) as { metadata: string } | undefined;
      if (row) return JSON.parse(row.metadata) as WorkflowEntry;
      db.prepare(`INSERT INTO workflow_action_journal (task, scope, identity, run, owner, state, metadata)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(taskId, scope(actor), key, runId, process.pid, entry.status, JSON.stringify(entry));
      return entry;
    }).immediate();
  }

  // One indexed read per reconstructed guest. Do not scan sibling items
  // in the same graph step when replaying a large foreach.
  scriptClaims(parent: WorkflowEntry): WorkflowEntry[] {
    const rows = this.state.raw.prepare(`SELECT metadata FROM workflow_action_journal
      WHERE json_extract(metadata, '$.scriptParent') = ? AND scope = ?`)
      .all(parent.taskId, scope(parent.actor)) as { metadata: string }[];
    return rows.map(row => JSON.parse(row.metadata));
  }

  canResumeScript(entry: WorkflowEntry) {
    return !!this.state.raw.prepare(`SELECT 1 FROM workflow_action_journal j
      JOIN workflow_graph_runs g ON g.id = j.run AND g.active = 1
      WHERE j.task = ? AND j.scope = ? AND j.run = ? AND j.state = 'running'
        AND json_type(j.metadata, '$.script') = 'object'`)
      .get(entry.scriptParent ?? entry.taskId, scope(entry.actor), entry.runId);
  }

  scriptHandoff(actor: WorkflowActor, id: string): WorkflowEntry | undefined {
    const label = this.task(actor, id);
    const key = JSON.stringify([label.runId, "s-" + id, label.iteration, label.itemIndex]);
    const row = this.state.raw.prepare("SELECT metadata FROM workflow_action_journal WHERE scope = ? AND identity = ?")
      .get(scope(actor), key) as { metadata: string } | undefined;
    return row && JSON.parse(row.metadata);
  }

  task(actor: WorkflowActor, taskId: string): WorkflowEntry {
    const row = this.state.raw.prepare("SELECT metadata FROM workflow_action_journal WHERE scope = ? AND task = ?")
      .get(scope(actor), taskId) as { metadata: string } | undefined;
    if (!row) throw new Error("Unknown workflow task");
    return JSON.parse(row.metadata);
  }

  // Commit the admission callback (lineage/spend) and task ID together.
  transitionTask(entry: WorkflowEntry, status: WorkflowTaskStatus, patch: Partial<WorkflowEntry>, admitted?: () => void) {
    const db = this.state.raw;
    return db.transaction(() => {
      const next = { ...entry, ...patch, status };
      // A recovered worker can complete after its graph has closed. Check
      // ownership in this transaction so either retirement sees the result
      // or the watcher discards its unpublished file.
      if (next.scriptLabel && next.result && !db.prepare(`SELECT 1 FROM workflow_action_journal
        WHERE task = ? AND run = ? AND state = 'dispatching'`).get(next.scriptLabel, next.runId)) {
        delete next.result;
      }
      const changed = db.prepare(`UPDATE workflow_action_journal SET state = ?, metadata = ?
        WHERE task = ? AND state = ? AND state IN ('dispatching', 'running')`)
        .run(status, JSON.stringify(next), entry.taskId, entry.status).changes;
      if (!changed) return this.task(entry.actor, entry.taskId);
      admitted?.();
      if (status === "completed" && next.kind === "child" && next.detached && next.turn) {
        this.savings().creditTurn("workflow:" + next.runId + ":" + next.seq + ":" + next.itemIndex, 1);
      }
      return next;
    }).immediate();
  }

  // Cancellation can win while the provider is accepting a request. Bind
  // the exact turn for interruption and pricing without reopening the task.
  lateAdmission(entry: WorkflowEntry, turn: WorkflowActor, admitted: () => void) {
    const db = this.state.raw;
    db.transaction(() => {
      const changed = db.prepare(`UPDATE workflow_action_journal SET metadata = json_set(metadata, '$.turn', json(?))
        WHERE task = ? AND state IN ('cancelled', 'timeout') AND json_extract(metadata, '$.turn') IS NULL`)
        .run(JSON.stringify(turn), entry.taskId).changes;
      if (changed) admitted();
    }).immediate();
  }

  pendingTasks(alive: (pid: number) => boolean) {
    const db = this.state.raw;
    const rows = db.prepare(`SELECT DISTINCT owner FROM workflow_action_journal
      WHERE state IN ('dispatching', 'running')`).all() as { owner: number }[];
    const dead = rows.filter(row => !alive(row.owner));
    if (!dead.length) return [];
    // Only the winner may install a watcher. Compare the old PID under
    // the write lock and return the current state, including late admissions.
    return db.transaction(() => {
      const claim = db.prepare(`UPDATE workflow_action_journal SET owner = ?
        WHERE owner = ? AND state IN ('dispatching', 'running') RETURNING metadata`);
      return dead.flatMap(row => (claim.all(process.pid, row.owner) as { metadata: string }[])
        .map(item => JSON.parse(item.metadata) as WorkflowEntry));
    }).immediate();
  }

  // The fingerprint belongs to the incident, not the current binding. Changing
  // the selected Agent, version or setup must never replay an observed event.
  forgeRun(fingerprint: string) {
    const row = this.state.raw.prepare("SELECT run FROM workflow_forge_admissions WHERE fingerprint = ?")
      .get(fingerprint) as { run: string } | undefined;
    return row?.run;
  }

  admitForge(fingerprint: string, eligible: () => boolean, create: () => WorkflowRun) {
    const db = this.state.raw;
    return db.transaction(() => {
      if (this.forgeRun(fingerprint) || !eligible()) return;
      // engine.create saves its first checkpoint in this same transaction.
      const run = create();
      db.prepare("INSERT INTO workflow_forge_admissions (fingerprint, run) VALUES (?, ?)").run(fingerprint, run.id);
      return run;
    }).immediate();
  }

  versions(slug: string) {
    const versions = this.builtins.filter(g => g.slug === slug).map(g => g.version);
    if (versions.length) return versions;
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
    // Built-in versions are registered newest first, matching get().
    const seen = new Set<string>();
    const latest = this.builtins.filter(g => !seen.has(g.slug) && seen.add(g.slug));
    return [...latest.map(({ id, slug, version }) => ({ id, slug, version, builtin: true })), ...rows];
  }

  get(slug: string, version?: number) {
    const builtin = this.builtins.find((g) => g.slug === slug && (!version || g.version === version));
    if (builtin) return structuredClone(builtin);
    const db = this.state.raw;
    const row = (version === undefined
      ? db.prepare("SELECT file FROM workflow_graph_versions WHERE slug = ? ORDER BY version DESC LIMIT 1").get(slug)
      : db.prepare("SELECT file FROM workflow_graph_versions WHERE slug = ? AND version = ?").get(slug, version)
    ) as { file: string } | undefined;
    if (!row) throw new Error("Unknown workflow version");
    return validateWorkflowGraph(this.read(row.file));
  }

  dreamingReviewCitations(actor: WorkflowActor, runId: string, key: string) {
    const frame = this.load(actor, runId).frames[0];
    if (frame?.slug !== "dreaming" || !frame.outputs.scan) throw new Error("Missing Dreaming scan");
    return deliveryCitations(this.read(frame.outputs.scan), key);
  }

  readonly savings = () => new AutomationSavingsStore(this.state);

  // Record accepted spend before waiting for the terminal event. Recovery
  // never replays a dispatched step, even if the owner died while waiting.
  admitTurn(run: WorkflowRun, step: WorkflowStep, index: number) {
    this.recordReceipt(run, step, index, true);
  }

  private recordReceipt(run: WorkflowRun, step: WorkflowStep, index: number, admission = false) {
    // Admission and spend belong exclusively to the original attempt.
    if (step.replayedFrom || !step.accounting?.[index]) return;
    const receipt = step.accounting![index]!;
    if (receipt.taskId && !receipt.turn) return;
    if (step.journaled && !receipt.turn && !receipt.units && !receipt.measuredMicros
      && !receipt.estimatedMicros && !receipt.tokens) return;
    const id = "workflow:" + run.id + ":" + step.seq + ":" + (receipt.itemIndex ?? index);
    if (receipt.turn && !admission) return this.savings().creditTurn(id, receipt.units);
    this.savings().record(id, {
      ...receipt, at: Date.now(), runId: run.id, slug: run.frames[0]!.slug, kind: "workflow",
    }, receipt.turn);
  }

  private copyPayloads(run: WorkflowRun) {
    // A later child pop or output replacement must never unlink the source
    // checkpoint's files, even when a second owner loses the retry race.
    const copied: string[] = [];
    const copy = (key: string) => {
      const file = this.write(this.read(key));
      copied.push(file);
      return file;
    };
    try {
      for (const f of run.frames) {
        f.input = copy(f.input);
        if (f.returned) f.returned = copy(f.returned);
        for (const [name, key] of Object.entries(f.outputs)) f.outputs[name] = copy(key);
      }
    } catch (error) {
      for (const file of copied) this.remove(file);
      throw error;
    }
  }

  // Retire only the duplicate journal payload, never the run's frame
  // outputs or a standalone handoff answer. Unlink only after COMMIT.
  private retireResults(id: string, files: string[], seq?: number) {
    const db = this.state.raw;
    const rows = seq === undefined
      ? db.prepare(`SELECT task, json_extract(metadata, '$.result') AS file FROM workflow_action_journal
          WHERE run = ? AND (json_type(metadata, '$.result') = 'text'
            OR (state IN ('dispatching', 'running') AND json_extract(metadata, '$.scriptParent') IS NOT NULL))`).all(id)
      : db.prepare(`SELECT task, json_extract(metadata, '$.result') AS file FROM workflow_action_journal
          WHERE run = ? AND json_extract(metadata, '$.seq') = ?
            AND (json_type(metadata, '$.result') = 'text'
              OR (state IN ('dispatching', 'running') AND json_extract(metadata, '$.scriptParent') IS NOT NULL))`).all(id, seq);
    if (!rows.length) return;
    const clear = db.prepare("UPDATE workflow_action_journal SET metadata = json_remove(metadata, '$.result') WHERE task = ?");
    for (const row of rows as { task: string; file: string | null }[]) {
      if (!row.file) {
        // A cancelled or failed guest cannot settle an outstanding call.
        // Retire the claim with its occurrence, without inventing an outcome.
        db.prepare(`UPDATE workflow_action_journal SET state = 'unknown',
          metadata = json_set(metadata, '$.status', 'unknown') WHERE task = ?`).run(row.task);
        continue;
      }
      clear.run(row.task);
      files.push(row.file);
    }
  }

  consumedEvent(run: WorkflowRun, digest: string) {
    return !!this.state.raw.prepare(`SELECT 1 FROM workflow_event_claims
      WHERE scope = ? AND slug = ? AND source = 'wait' AND fingerprint = ?`)
      .get(scope(run.actor), run.id, digest);
  }

  save(run: WorkflowRun, ...steps: WorkflowStep[]) {
    const db = this.state.raw;
    const revision = run.revision + 1;
    const fork = revision === 1 && run.retryFrom === "failed_step";
    if (fork) this.copyPayloads(run);
    const summary = JSON.stringify(workflowSummary(run));
    const active = Number(["waiting", "approval", "running"].includes(run.status));
    const prior = this.committed.get(run);
    const retired: string[] = [];
    let previous: string | undefined;
    let checkpoint: string | undefined;
    try {
      const first = run.frames[0];
      const dreaming = revision === 1 && first?.slug === "dreaming";
      const runScope = dreaming ? dreamingScopeFields((this.read(first.input) as { scope?: unknown }).scope) : undefined;
      if (dreaming && !runScope) throw new Error("Invalid Dreaming run scope.");
      const scan = completedDreamingScan(run, key => this.read(key));
      checkpoint = this.write({ ...run, revision });
      db.transaction(() => {
        if (revision === 1) {
          if (fork) {
            // Consume the one retry opportunity atomically with its successor.
            const claim = db.prepare(`UPDATE workflow_graph_runs SET summary = json_set(summary, '$.failedStepRetry', json('false'))
              WHERE id = ? AND scope = ? AND active = 0 AND json_extract(summary, '$.failedStepRetry') = 1`)
              .run(run.retryOf, scope(run.actor));
            if (!claim.changes) throw new StaleWorkflowCheckpoint("Workflow step already retried");
            // Keep the original admission across any number of attempts.
            // json_insert leaves an existing origin unchanged.
            db.prepare(`INSERT INTO workflow_graph_steps (run, seq, status, metadata)
              SELECT ?, seq, status, json_insert(metadata, '$.replayedFrom', run) FROM workflow_graph_steps
              WHERE run = ? AND status = 'succeeded'`)
              .run(run.id, run.retryOf);
            // A failed-step fork inherits the prefix, including every delivery
            // already consumed by that prefix. Entry retries start fresh.
            const owner = scope(run.actor);
            if (db.prepare(`SELECT 1 FROM workflow_event_claims
              WHERE scope = ? AND slug = ? AND source = 'wait' LIMIT 1`).get(owner, run.retryOf)) {
              db.prepare(`INSERT INTO workflow_event_claims(scope, slug, source, fingerprint, at)
                SELECT scope, ?, source, fingerprint, at FROM workflow_event_claims
                WHERE scope = ? AND slug = ? AND source = 'wait'`).run(run.id, owner, run.retryOf);
            }
          }
          if (runScope) this.savings().claimDreaming(run.id, run.actor, Date.now(), runScope);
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
        if (scan) saveDreamingScan(this.state, run.id, scan);
        const completed = active || steps.length ? steps : run.frames.flatMap((f) => f.step ?? []);
        for (const step of completed) {
          // The checkpoint CAS and dedup claim must commit or roll back together.
          if (step.eventDigest && step.status === "succeeded") {
            db.prepare(`INSERT INTO workflow_event_claims(scope, slug, source, fingerprint, at)
              VALUES (?, ?, 'wait', ?, ?)`).run(scope(run.actor), run.id, step.eventDigest, Date.now());
          }
          if (step.journaled && (!active || step.status === "succeeded")) this.retireResults(run.id, retired, step.seq);
          for (const index of step.accounting?.keys() ?? []) this.recordReceipt(run, step, index);
        }
        // Failed and cancelled frames still own their in-flight steps. Their
        // original dispatch checkpoints predate admission of any child turns.
        if (completed.length) {
          const saveStep = db.prepare(`INSERT OR REPLACE INTO workflow_graph_steps (run, seq, status, metadata) VALUES (?, ?, ?, ?)`);
          for (const step of completed) {
            saveStep.run(run.id, step.seq, steps.length || step.retryAt !== undefined ? step.status : run.status, JSON.stringify(step));
          }
        } else if (!active) {
          db.prepare(`UPDATE workflow_graph_steps SET status = ? WHERE run = ? AND status IN ('running', 'approval', 'waiting')`)
            .run(run.status, run.id);
        }
      }).immediate();
    } catch (error) {
      if (checkpoint) this.remove(checkpoint);
      // An unwind rolls back its stack, so discard only the files it staged.
      // A failed reservation still needs its new frame for the failure save.
      if (revision === 1 || (prior && (!active || steps.some(step => step.status === "succeeded")))) {
        for (const key of references(run)) if (!prior?.has(key)) this.remove(key);
      }
      throw error;
    }
    for (const file of retired) this.remove(file);
    run.revision = revision;
    const current = references(run);
    this.committed.set(run, current);
    if (previous) this.remove(previous);
    if (prior) for (const key of prior) if (!current.has(key)) this.remove(key);
  }

  discardTaskResult(key: string) {
    this.remove(key);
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
    run.failedStepRetry = summary.failedStepRetry;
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
    const retired: string[] = [];
    const failed = db.transaction(() => {
      const row = db.prepare("SELECT summary FROM workflow_graph_runs WHERE id = ? AND revision = ? AND active = 1")
        .get(id, revision) as { summary: string } | undefined;
      if (!row) return false;
      const summary = { ...JSON.parse(row.summary), status: "failed", error };
      // Only a running replay step proves that its result was already
      // committed with the attempt. Inherited history alone proves nothing.
      if (error === "persistence_failed" && summary.retryFrom === "failed_step"
        && db.prepare(`SELECT 1 FROM workflow_graph_steps WHERE run = ? AND seq = ? AND status = 'running'
          AND json_type(metadata, '$.replayedFrom') = 'text'`).get(id, summary.count)) {
        summary.failedStepRetry = true;
      }
      db.prepare("UPDATE workflow_graph_runs SET revision = revision + 1, active = 0, summary = ? WHERE id = ?")
        .run(JSON.stringify(summary), id);
      db.prepare("UPDATE workflow_graph_steps SET status = 'failed' WHERE run = ? AND status IN ('running', 'approval', 'waiting')")
        .run(id);
      this.retireResults(id, retired);
      return true;
    }).immediate();
    for (const file of retired) this.remove(file);
    return failed;
  }

  recover(alive: (pid: number) => boolean, report?: (id: string, revision: number, pending: boolean) => void) {
    const rows = this.state.raw.prepare("SELECT id, owner, revision, checkpoint, scope, summary FROM workflow_graph_runs WHERE active = 1")
      .all() as (Checkpoint & { owner: number })[];
    const runs: WorkflowRun[] = [];
    for (const row of rows) {
      if (alive(row.owner)) continue;
      // A peer may already own the replacement observer and be about to
      // advance this run. Never race that observer for its awaited turn.
      if (this.state.raw.prepare(`SELECT 1 FROM workflow_action_journal WHERE run = ?
        AND state = 'running' AND owner <> ? AND json_extract(metadata, '$.detached') = 0 LIMIT 1`)
        .get(row.id, process.pid)) continue;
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

  previousMigrationCheck(prKey: string, actor: Pick<WorkflowActor, "backend" | "threadId">, slug: string) {
    // Bound the history scan to the same indexed window as the PR rail.
    const row = this.state.raw.prepare(`SELECT json_extract(summary, '$.migrationCheck') AS evidence FROM (
        SELECT scope, summary FROM workflow_graph_runs WHERE json_extract(summary, '$.prKey') = ?
        ORDER BY seq DESC LIMIT 100
      ) WHERE scope = ? AND json_extract(summary, '$.slug') = ?
        AND json_extract(summary, '$.migrationCheck') IS NOT NULL LIMIT 1`)
      .get(prKey, scope(actor), slug) as { evidence: string } | undefined;
    if (row) return JSON.parse(row.evidence) as WorkflowSummary["migrationCheck"];
  }

  hasRun(actor: WorkflowActor, id: string) {
    return !!this.state.raw.prepare("SELECT 1 FROM workflow_graph_runs WHERE id = ? AND scope = ?").get(id, scope(actor));
  }

  prRuns(prKey: string) {
    const rows = this.state.raw.prepare(`SELECT scope, summary FROM workflow_graph_runs
      WHERE json_extract(summary, '$.prKey') = ? ORDER BY seq DESC LIMIT 100`).all(prKey) as {
        scope: string; summary: string;
      }[];
    return rows.map(row => {
      const [backend, threadId] = JSON.parse(row.scope) as [WorkflowActor["backend"], string];
      const { id, slug, version, status, headSha } = JSON.parse(row.summary) as WorkflowSummary;
      return { actor: { backend, threadId }, id, slug, version, status, headSha };
    });
  }

  runs(actor: WorkflowActor, id?: string, slug?: string, baseline: SavingsRequest["baseline"] = "regular", beforeSeq = 10001): {
    beforeSeq?: number;
    retries?: { id: string; status: string }[];
    runs: WorkflowSummary[]; steps?: WorkflowStep[]; spend?: ReturnType<typeof workflowSpend>;
  } {
    const db = this.state.raw;
    if (id === undefined) {
      const rows = (slug === undefined
        ? db.prepare("SELECT summary FROM workflow_graph_runs WHERE scope = ? ORDER BY seq DESC LIMIT 100").all(scope(actor))
        : db.prepare(`SELECT summary FROM workflow_graph_runs WHERE scope = ?
          AND json_extract(summary, '$.slug') = ? ORDER BY seq DESC LIMIT 100`).all(scope(actor), slug)
      ) as { summary: string }[];
      return { runs: rows.map(row => JSON.parse(row.summary) as WorkflowSummary) };
    }
    // Another owner can finish the run between the summary and its receipts.
    return db.transaction(() => this.runDetail(scope(actor), id, slug, baseline, beforeSeq)).deferred();
  }

  private runDetail(owner: string, id: string, slug: string | undefined, baseline: SavingsRequest["baseline"], beforeSeq: number) {
    const db = this.state.raw;
    const row = db.prepare("SELECT summary FROM workflow_graph_runs WHERE id = ? AND scope = ?")
      .get(id, owner) as { summary: string } | undefined;
    if (!row) return { runs: [] };
    const summary = JSON.parse(row.summary) as WorkflowSummary;
    if (slug !== undefined && summary.slug !== slug) return { runs: [] };
    const rows = db.prepare("SELECT metadata, status FROM workflow_graph_steps WHERE run = ? AND seq < ? ORDER BY seq DESC LIMIT 101")
      .all(id, beforeSeq) as { metadata: string; status: WorkflowStep["status"] }[];
    const steps = rows.slice(0, 100).map(({ metadata, status }) => ({ ...(JSON.parse(metadata) as WorkflowStep), status }));
    const bySequence = new Map(steps.map(step => [step.seq, step]));
    const tasks = db.prepare(`SELECT metadata FROM workflow_action_journal WHERE run = ?
      AND json_extract(metadata, '$.kind') = 'child' AND json_extract(metadata, '$.seq') >= ? AND json_extract(metadata, '$.seq') < ?`)
      .all(id, steps.at(-1)?.seq ?? beforeSeq, beforeSeq) as { metadata: string }[];
    for (const row of tasks) {
      const child = JSON.parse(row.metadata) as WorkflowEntry;
      const step = bySequence.get(child.seq);
      if (!step) continue;
      const accounting = step.accounting ??= [];
      const i = child.itemIndex;
      const current = accounting[i] ?? child.receipt ?? { units: 0, measuredMicros: 0, estimatedMicros: 0, tokens: 0 };
      accounting[i] = { ...current, turn: child.turn, itemIndex: i, taskId: child.taskId, taskStatus: child.status };
    }
    const savings = this.savings();
    const events = savings.workflowReceipts(id);
    // Resolve late prices once per distinct admission owner in the visible
    // history. Spend below counts only this attempt's own ledger entries.
    const origins = new Set(steps.flatMap(step => step.replayedFrom && step.accounting?.some(item => item?.turn)
      ? [step.replayedFrom] : []));
    const inherited = [...origins].flatMap(origin => savings.workflowReceipts(origin));
    // A turn can be admitted after the dispatch checkpoint, even if the
    // owner never writes a terminal step. Merge by numeric fan-out position.
    const bySeq = new Map(steps.map(step => [step.seq, step]));
    for (const event of [...events, ...inherited]) {
      const prefix = "workflow:" + event.runId + ":";
      const [seq, index] = event.id.slice(prefix.length).split(":").map(Number);
      const step = bySeq.get(seq);
      if (!step || (step.replayedFrom ?? id) !== event.runId
        || !Number.isSafeInteger(index) || index < 0 || index >= 256) continue;
      const { backend, threadId, turnId, units, measuredMicros, estimatedMicros, tokens } = event;
      const accounting = step.accounting ??= [];
      const turn = backend && threadId && turnId ? { backend, threadId, turnId } : accounting[index]?.turn;
      accounting[index] = {
        ...accounting[index], units, measuredMicros, estimatedMicros, tokens, turn,
        promptCacheSavedMicros: event.promptCacheSavedMicros,
      };
    }
    // Some sibling receipts may not have arrived or may have expired.
    for (const step of steps) if (step.accounting) step.accounting = step.accounting.filter(Boolean);
    const retries = db.prepare(`SELECT id, json_extract(summary, '$.status') AS status FROM workflow_graph_runs
      WHERE scope = ? AND json_extract(summary, '$.retryOf') = ? ORDER BY seq DESC LIMIT 100`)
      .all(owner, id) as { id: string; status: string }[];
    return { runs: [summary], ...(retries.length && { retries }), steps, beforeSeq: rows.length > 100 ? steps.at(-1)?.seq : undefined, spend: events.length ? workflowSpend(events, baseline) : undefined };
  }
}
