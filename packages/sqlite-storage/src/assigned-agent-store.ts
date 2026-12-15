import { randomUUID } from "node:crypto";
import { taskLineage, type TaskPrice } from "@pwragent/owner-core/assigned-agent-service";
import {
  taskKey, type AgentDefinition, type AssignedAgent, type TaskActor, type TaskEdge, type TaskThread,
} from "@pwragent/shared/assigned-agents";
import type { StateDb } from "./state-db";

export const ASSIGNED_AGENT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS assigned_agents (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, slug TEXT NOT NULL, definition TEXT NOT NULL,
    UNIQUE(project, slug)
  );
  CREATE TABLE IF NOT EXISTS assigned_waiters (
    ticket INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, pid INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assigned_fifo ON assigned_waiters(agent, ticket);
  CREATE TABLE IF NOT EXISTS assigned_threads (
    backend TEXT NOT NULL, thread TEXT NOT NULL, tools TEXT NOT NULL, PRIMARY KEY(backend, thread)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS task_edges (
    id TEXT PRIMARY KEY, parent_backend TEXT NOT NULL, parent_thread TEXT NOT NULL,
    backend TEXT NOT NULL, thread TEXT NOT NULL, metadata TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS task_parent ON task_edges(parent_backend, parent_thread, json_extract(metadata, '$.parent.turnId'));
  CREATE INDEX IF NOT EXISTS task_handoff ON threads(
    json_extract(payload, '$.handoffOrigin.sourceBackend'), json_extract(payload, '$.handoffOrigin.sourceThreadId')
  ) WHERE json_valid(payload) AND json_extract(payload, '$.handoffOrigin.sourceThreadId') IS NOT NULL;
`;

export class AssignedAgentStore {
  constructor(private readonly state: StateDb, private readonly alive: (pid: number) => boolean) {}

  list(projectKey?: string): AssignedAgent[] {
    return (this.state.raw.prepare("SELECT definition FROM assigned_agents WHERE project IN ('', ?) ORDER BY slug, project")
      .pluck().all(projectKey ?? "") as string[]).map((data) => JSON.parse(data) as AssignedAgent);
  }

  get(slug: string, projectKey?: string, exact = false): AssignedAgent | undefined {
    const value = this.state.raw.prepare(`SELECT definition FROM assigned_agents
      WHERE slug = ? AND project IN (?, ?) ORDER BY project DESC LIMIT 1`)
      .pluck().get(slug, projectKey ?? "", exact ? projectKey ?? "" : "");
    return typeof value === "string" ? JSON.parse(value) as AssignedAgent : undefined;
  }

  private writable(agent: AssignedAgent) {
    const waiters = this.state.raw.prepare("SELECT ticket, pid FROM assigned_waiters WHERE agent = ?")
      .all(agent.id) as { ticket: number; pid: number }[];
    for (const waiter of waiters) {
      if (this.alive(waiter.pid)) throw new Error("Assigned agent has pending work");
      this.release(waiter.ticket);
    }
  }

  upsert(input: AgentDefinition) {
    return this.state.raw.transaction(() => {
      const previous = this.get(input.slug, input.projectKey, true);
      if (previous) this.writable(previous);
      const now = Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1);
      const keep = previous?.mode === "singleton" && input.mode === "singleton"
        && previous.defaultBackend === input.defaultBackend
        && JSON.stringify(previous.toolAllowlist) === JSON.stringify(input.toolAllowlist);
      const agent: AssignedAgent = {
        ...input, id: previous?.id ?? randomUUID(), createdAt: previous?.createdAt ?? now, updatedAt: now,
        activeSingletonThreadRef: keep ? previous.activeSingletonThreadRef : undefined,
      };
      this.state.raw.prepare(`INSERT INTO assigned_agents VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET definition = excluded.definition`)
        .run(agent.id, input.projectKey ?? "", input.slug, JSON.stringify(agent));
      return agent;
    }).immediate();
  }

  delete(agent: AssignedAgent) {
    return this.state.raw.transaction(() => {
      this.writable(agent);
      return this.state.raw.prepare("DELETE FROM assigned_agents WHERE id = ?").run(agent.id).changes > 0;
    }).immediate();
  }

  enqueue(id: string) {
    return Number(this.state.raw.prepare("INSERT INTO assigned_waiters(agent, pid) VALUES (?, ?)").run(id, process.pid).lastInsertRowid);
  }

  first(id: string, ticket: number): boolean {
    const head = this.state.raw.prepare("SELECT ticket, pid FROM assigned_waiters WHERE agent = ? ORDER BY ticket LIMIT 1")
      .get(id) as { ticket: number; pid: number } | undefined;
    if (!head || head.ticket > ticket) throw new Error("Lost assigned dispatch ticket");
    if (head.ticket === ticket) return true;
    if (!this.alive(head.pid)) this.release(head.ticket);
    return false;
  }

  release(ticket: number) {
    this.state.raw.prepare("DELETE FROM assigned_waiters WHERE ticket = ?").run(ticket);
  }

  bind(agent: AssignedAgent, ref: TaskThread) {
    this.state.raw.prepare("UPDATE assigned_agents SET definition = ? WHERE id = ?")
      .run(JSON.stringify({ ...agent, activeSingletonThreadRef: ref }), agent.id);
  }

  restrict(ref: TaskThread, tools: string[]) {
    this.state.raw.prepare("INSERT INTO assigned_threads VALUES (?, ?, ?)").run(ref.backend, ref.threadId, JSON.stringify(tools));
  }

  tools(ref: TaskThread): string[] | undefined {
    const data = this.state.raw.prepare("SELECT tools FROM assigned_threads WHERE backend = ? AND thread = ?")
      .pluck().get(ref.backend, ref.threadId);
    return typeof data === "string" ? JSON.parse(data) as string[] : undefined;
  }

  start(edge: TaskEdge) {
    this.state.raw.prepare("INSERT INTO task_edges VALUES (?, ?, ?, ?, ?, ?)")
      .run(taskKey(edge.child), edge.parent.backend, edge.parent.threadId, edge.child.backend, edge.child.threadId, JSON.stringify(edge));
  }

  finish(child: TaskActor, status: string) {
    this.state.raw.prepare(`UPDATE task_edges SET metadata = json_set(metadata, '$.status', ?, '$.finishedAt', ?)
      WHERE id = ?`).run(status, Date.now(), taskKey(child));
  }

  lineage(root: TaskThread, title: string, describe: (ref: TaskThread) => { status: string; title?: string; model?: string; createdAt?: number; updatedAt?: number }) {
    // Stop at the boundary of each assigned turn. A reused Lead can
    // have thousands of unrelated descendants from other callers.
    // UNION visits each task once even when a handoff closes a cycle.
    const rows = this.state.raw.prepare(`
      WITH RECURSIVE family(b, t, turn) AS (
        VALUES (?, ?, NULL)
        UNION SELECT e.backend, e.thread, json_extract(e.metadata, '$.child.turnId')
          FROM family f JOIN task_edges e ON e.parent_backend=f.b AND e.parent_thread=f.t AND f.turn IS NULL
        UNION SELECT e.backend, e.thread, json_extract(e.metadata, '$.child.turnId')
          FROM family f JOIN task_edges e ON e.parent_backend=f.b AND e.parent_thread=f.t
            AND json_extract(e.metadata, '$.parent.turnId')=f.turn
        UNION SELECT json_extract(payload, '$.backend'), json_extract(payload, '$.threadId'), NULL
          FROM family f JOIN threads ON json_valid(payload) AND json_extract(payload, '$.handoffOrigin.sourceThreadId') IS NOT NULL
            AND json_extract(payload, '$.handoffOrigin.sourceBackend')=f.b AND json_extract(payload, '$.handoffOrigin.sourceThreadId')=f.t
            AND (f.turn IS NULL OR json_extract(payload, '$.handoffOrigin.sourceTurnId')=f.turn)
      )
      SELECT e.metadata FROM family f JOIN task_edges e ON e.parent_backend=f.b AND e.parent_thread=f.t AND f.turn IS NULL
      UNION ALL
      SELECT e.metadata FROM family f JOIN task_edges e ON e.parent_backend=f.b AND e.parent_thread=f.t
        AND json_extract(e.metadata, '$.parent.turnId')=f.turn
      UNION ALL
      SELECT json_object(
        'parent', json_object('backend', f.b, 'threadId', f.t, 'turnId', json_extract(payload, '$.handoffOrigin.sourceTurnId')),
        'child', json_object('backend', json_extract(payload, '$.backend'), 'threadId', json_extract(payload, '$.threadId')),
        'title', json_extract(payload, '$.handoffOrigin.taskTitle'), 'startedByLabel', json_extract(payload, '$.handoffOrigin.sourceTitle'),
        'startedAt', json_extract(payload, '$.handoffOrigin.createdAt'), 'status', 'handoff', 'model', json_extract(payload, '$.model')
      ) FROM family f JOIN threads ON json_valid(payload) AND json_extract(payload, '$.handoffOrigin.sourceThreadId') IS NOT NULL
        AND json_extract(payload, '$.handoffOrigin.sourceBackend')=f.b AND json_extract(payload, '$.handoffOrigin.sourceThreadId')=f.t
            AND (f.turn IS NULL OR json_extract(payload, '$.handoffOrigin.sourceTurnId')=f.turn)
    `).pluck().all(root.backend, root.threadId) as string[];
    const edges = rows.map((data) => {
      const edge = JSON.parse(data) as TaskEdge;
      if (edge.status === "handoff") {
        const info = describe(edge.child);
        edge.title ||= info.title || edge.child.threadId;
        edge.status = info.status;
        edge.model ??= info.model;
        if (info.status !== "active") edge.finishedAt = info.updatedAt ?? edge.startedAt;
      }
      return edge;
    });
    const tree = taskLineage(root, title, edges, Date.now(), (tasks) => this.prices(tasks));
    const info = describe(root);
    tree.root.status = info.status;
    if (info.createdAt) tree.root.durationMs = Math.max(0,
      (info.status === "active" ? Date.now() : info.updatedAt ?? info.createdAt) - info.createdAt);
    tree.root.model ??= info.model;
    return tree;
  }

  private prices(tasks: TaskActor[]) {
    // Read the same materialized totals as family pricing for whole threads.
    // Turn-scoped dispatches use only their current, non-superseded lines.
    const rows = this.state.raw.prepare(`
      WITH requested AS (
        SELECT key AS i, value ->> '$.backend' AS b, value ->> '$.threadId' AS t, value ->> '$.turnId' AS turn
        FROM json_each(?)
      )
      SELECT i, SUM(total_cost_micros) AS micros, MAX(unpriced_usage_line_count) AS partial, NULL AS model, NULL AS durationMs
      FROM requested CROSS JOIN thread_pricing_summaries ON backend=b AND thread_id=t
      WHERE turn IS NULL AND currency='USD' GROUP BY i
      UNION ALL
      SELECT i, SUM(CASE WHEN price_status='priced' THEN total_cost_micros ELSE 0 END),
        MAX(price_status!='priced'), MAX(model), NULL
      FROM requested CROSS JOIN thread_usage_lines ON backend=b AND thread_id=t AND turn_id=turn
      WHERE turn IS NOT NULL AND status!='superseded' AND currency='USD' GROUP BY i
    `).all(JSON.stringify(tasks)) as (TaskPrice & { i: number })[];
    return new Map(rows.map((row) => [taskKey(tasks[row.i]!), row]));
  }
}
