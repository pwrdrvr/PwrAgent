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
    ticket INTEGER PRIMARY KEY, agent TEXT NOT NULL, pid INTEGER NOT NULL, caller TEXT
  );
  CREATE INDEX IF NOT EXISTS assigned_fifo ON assigned_waiters(agent, ticket);
  CREATE TABLE IF NOT EXISTS assigned_threads (
    backend TEXT NOT NULL, thread TEXT NOT NULL, tools TEXT NOT NULL, PRIMARY KEY(backend, thread)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS task_edges (
    id TEXT PRIMARY KEY, parent_backend TEXT NOT NULL, parent_thread TEXT NOT NULL,
    backend TEXT NOT NULL, thread TEXT NOT NULL, metadata TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS task_running_owner ON task_edges(json_extract(metadata, '$.ownerPid'))
    WHERE json_extract(metadata, '$.status') = 'running';
  CREATE INDEX IF NOT EXISTS task_parent ON task_edges(parent_backend, parent_thread, json_extract(metadata, '$.parent.turnId'));
`;

// An expression index on threads.payload dirties a page even for a seen
// watermark. Project only the parent key when it changes. Read titles and
// other task metadata from the authoritative overlay at query time.
export const TASK_HANDOFF_SCHEMA = `
  DROP INDEX IF EXISTS task_handoff;
  CREATE TABLE task_handoffs (
    child TEXT PRIMARY KEY, parent_backend TEXT NOT NULL, parent_thread TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX task_handoff_parent ON task_handoffs(parent_backend, parent_thread);
  CREATE VIEW task_handoff_source AS
    SELECT thread_id AS child, json_extract(payload, '$.handoffOrigin.sourceBackend') AS parent_backend,
      json_extract(payload, '$.handoffOrigin.sourceThreadId') AS parent_thread
    FROM threads WHERE json_valid(payload) AND parent_backend IS NOT NULL AND parent_thread IS NOT NULL;
  INSERT INTO task_handoffs SELECT * FROM task_handoff_source;
  CREATE TRIGGER task_handoff_insert AFTER INSERT ON threads BEGIN
    -- REPLACE can skip the old row's delete trigger.
    DELETE FROM task_handoffs WHERE child=NEW.thread_id;
    INSERT INTO task_handoffs SELECT * FROM task_handoff_source WHERE child=NEW.thread_id;
  END;
  CREATE TRIGGER task_handoff_update AFTER UPDATE OF payload, thread_id ON threads
    WHEN OLD.thread_id IS NOT NEW.thread_id
      OR (CASE WHEN json_valid(OLD.payload) THEN json_extract(OLD.payload, '$.handoffOrigin') END)
        IS NOT (CASE WHEN json_valid(NEW.payload) THEN json_extract(NEW.payload, '$.handoffOrigin') END)
  BEGIN
    DELETE FROM task_handoffs WHERE child=OLD.thread_id;
    INSERT INTO task_handoffs SELECT * FROM task_handoff_source WHERE child=NEW.thread_id;
  END;
  CREATE TRIGGER task_handoff_delete AFTER DELETE ON threads BEGIN
    DELETE FROM task_handoffs WHERE child=OLD.thread_id;
  END;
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

  // Claim and check in a single writer transaction. Queued calls count
  // too: two already running singletons can await each other before either
  // nested turn has started. Follow only reachable waits and isolated tasks.
  enqueue(id: string, caller?: TaskThread) {
    return this.state.raw.transaction(() => {
      const key = caller && taskKey({ backend: caller.backend, threadId: caller.threadId });
      if (key) this.checkCycle(id, key);
      return Number(this.state.raw.prepare("INSERT INTO assigned_waiters(agent, pid, caller) VALUES (?, ?, ?)")
        .run(id, process.pid, key ?? null).lastInsertRowid);
    }).immediate();
  }

  private checkCycle(id: string, caller: string) {
    const binding = this.state.raw.prepare("SELECT json_extract(definition, '$.activeSingletonThreadRef') FROM assigned_agents WHERE id = ?")
      .pluck().get(id);
    if (typeof binding !== "string") return;
    const waiting = this.state.raw.prepare(`
      SELECT w.pid, json_extract(a.definition, '$.activeSingletonThreadRef') AS target
      FROM assigned_waiters w JOIN assigned_agents a ON a.id=w.agent WHERE w.caller=?
      UNION ALL
      SELECT json_extract(metadata, '$.ownerPid'), json_extract(metadata, '$.child')
      FROM task_edges WHERE parent_backend=? AND parent_thread=? AND json_extract(metadata, '$.status')='running'
        AND json_extract(metadata, '$.agentMode')='isolated'`);
    const reachable = new Map<string, TaskThread>();
    const visit = (json: string) => {
      const { backend, threadId } = JSON.parse(json) as TaskThread;
      const key = taskKey({ backend, threadId });
      if (key === caller) throw new Error("Assigned agent dispatch cycle");
      reachable.set(key, { backend, threadId });
    };
    visit(binding);
    for (const [key, ref] of reachable) {
      const rows = waiting.all(key, ref.backend, ref.threadId) as { pid: number; target: string | null }[];
      for (const row of rows) if (row.target && row.pid && this.alive(row.pid)) visit(row.target);
    }
  }

  // A running edge is owned by the process observing its terminal. Only
  // recover dead owners. A concurrent terminal always wins over recovery.
  private reconcileOwners() {
    const owners = this.state.raw.prepare(`
      SELECT DISTINCT json_extract(metadata, '$.ownerPid') FROM task_edges
      WHERE json_extract(metadata, '$.status')='running'`).pluck().all() as (number | null)[];
    const dead = owners.filter((pid) => pid !== null && !this.alive(pid));
    if (!dead.length) return;
    this.state.raw.prepare(`UPDATE task_edges SET metadata=json_set(metadata,
      '$.status', 'interrupted', '$.finishedAt', ?)
      WHERE json_extract(metadata, '$.status')='running'
        AND json_extract(metadata, '$.ownerPid') IN (SELECT value FROM json_each(?))`)
      .run(Date.now(), JSON.stringify(dead));
  }

  first(id: string, ticket: number): boolean {
    const head = this.state.raw.prepare("SELECT ticket, pid FROM assigned_waiters WHERE agent = ? ORDER BY ticket LIMIT 1")
      .get(id) as { ticket: number; pid: number } | undefined;
    if (!head || head.ticket > ticket) throw new Error("Lost assigned dispatch ticket");
    if (head.ticket === ticket) return true;
    if (!this.alive(head.pid)) {
      this.reconcileOwners();
      // Rowids can be reused once the queue drains. A second observer
      // must never delete the replacement owner's ticket.
      this.state.raw.prepare("DELETE FROM assigned_waiters WHERE ticket=? AND agent=? AND pid=?")
        .run(head.ticket, id, head.pid);
    }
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
      .run(taskKey(edge.child), edge.parent.backend, edge.parent.threadId, edge.child.backend, edge.child.threadId, JSON.stringify({ ...edge, ownerPid: process.pid }));
  }

  finish(child: TaskActor, status: string) {
    this.state.raw.prepare(`UPDATE task_edges SET metadata = json_set(metadata, '$.status', ?, '$.finishedAt', ?)
      WHERE id = ?`).run(status, Date.now(), taskKey(child));
  }

  lineage(root: TaskThread, title: string, describe: (ref: TaskThread) => { status: string; title?: string; model?: string; createdAt?: number; updatedAt?: number }) {
    this.reconcileOwners();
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
          FROM family f JOIN task_handoffs h ON h.parent_backend=f.b AND h.parent_thread=f.t
          JOIN threads ON thread_id=h.child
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
      ) FROM family f JOIN task_handoffs h ON h.parent_backend=f.b AND h.parent_thread=f.t
      JOIN threads ON thread_id=h.child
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
    const costs = new Map<string, TaskPrice>(rows.map((row) => [taskKey(tasks[row.i]!), row]));
    if (!tasks.some((task) => task.turnId)) return costs;

    // Read rolled-up charges once per worker, even for many singleton turns.
    // A native child can have its own turn ID. Prefer its monitor's parent,
    // then an unambiguous child mapping, then a verified worker turn ID.
    const helpers = this.state.raw.prepare(`
      WITH workers AS (
        SELECT DISTINCT value ->> '$.backend' AS b, value ->> '$.threadId' AS t
        FROM json_each(?) WHERE value ->> '$.turnId' IS NOT NULL
      ), charges AS (
        SELECT b, t, l.price_status, l.total_cost_micros,
          COALESCE(json_extract(s.card, '$.parentTurnId'),
            (SELECT CASE WHEN COUNT(DISTINCT json_extract(m.card, '$.parentTurnId'))=1
               THEN MAX(json_extract(m.card, '$.parentTurnId')) END
             FROM thread_sub_agents m WHERE m.thread_id=b||':'||t AND m.monitor_thread_id=l.thread_id),
            CASE WHEN EXISTS (SELECT 1 FROM task_edges WHERE id=json_array(b,t,l.turn_id))
              OR EXISTS (SELECT 1 FROM thread_usage_lines d
                WHERE d.backend=b AND d.thread_id=t AND d.turn_id=l.turn_id AND d.status!='superseded')
              THEN l.turn_id END) AS parentTurn
        FROM workers CROSS JOIN thread_usage_lines l ON l.backend=b AND l.parent_thread_id=t
        LEFT JOIN thread_sub_agents s ON s.thread_id=b||':'||t AND s.monitor_id=l.source_item_id
        WHERE l.thread_id!=t AND l.status!='superseded' AND l.currency='USD'
      )
      SELECT b AS backend, t AS threadId, parentTurn, MAX(price_status!='priced') AS partial,
        SUM(CASE WHEN price_status='priced' THEN total_cost_micros ELSE 0 END) AS micros
      FROM charges GROUP BY b,t,parentTurn
    `).all(JSON.stringify(tasks)) as (TaskThread & TaskPrice & { parentTurn: string | null })[];
    const ambiguous = new Set<string>();
    for (const { backend, threadId, parentTurn, micros, partial } of helpers) {
      if (!parentTurn) {
        ambiguous.add(taskKey({ backend, threadId }));
        continue;
      }
      const key = taskKey({ backend, threadId, turnId: parentTurn });
      const direct = costs.get(key);
      costs.set(key, { ...direct, micros: (direct?.micros ?? 0) + micros, partial: !!(direct?.partial || partial) });
    }
    for (const task of tasks) {
      if (!task.turnId || !ambiguous.has(taskKey({ backend: task.backend, threadId: task.threadId }))) continue;
      const cost = costs.get(taskKey(task));
      if (cost) cost.partial = true;
    }
    return costs;
  }
}
