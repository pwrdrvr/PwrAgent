import { randomUUID } from "node:crypto";
import { lineageNode, taskLineage, type TaskPrice } from "@pwragent/owner-core/assigned-agent-service";
import {
  taskKey, type AgentDefinition, type AssignedAgent, type TaskActor, type TaskEdge, type TaskThread,
} from "@pwragent/shared/assigned-agents";
import type { ReflectionOutcome } from "@pwragent/owner-core/dreaming-reflection";
import { studyWindow } from "@pwragent/owner-core/dreaming-study";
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
  CREATE TABLE IF NOT EXISTS assigned_isolated_starts (
    caller TEXT NOT NULL, target TEXT NOT NULL, pid INTEGER NOT NULL, PRIMARY KEY(caller, target)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS assigned_threads (
    backend TEXT NOT NULL, thread TEXT NOT NULL, tools TEXT NOT NULL, PRIMARY KEY(backend, thread)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS task_edges (
    id TEXT PRIMARY KEY, parent_backend TEXT NOT NULL, parent_thread TEXT NOT NULL,
    backend TEXT NOT NULL, thread TEXT NOT NULL, metadata TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS task_by_thread ON task_edges(backend, thread, json_extract(metadata, '$.startedAt'));
  CREATE INDEX IF NOT EXISTS task_running_owner ON task_edges(json_extract(metadata, '$.ownerPid'))
    WHERE json_extract(metadata, '$.status') = 'running';
  CREATE INDEX IF NOT EXISTS task_parent ON task_edges(parent_backend, parent_thread, json_extract(metadata, '$.parent.turnId'));
  CREATE TABLE IF NOT EXISTS assigned_dispatches (
    request_id TEXT PRIMARY KEY,
    role_id TEXT NOT NULL,
    role_slug TEXT NOT NULL,
    role_name TEXT NOT NULL,
    project_key TEXT,
    origin_backend TEXT,
    origin_thread_id TEXT,
    worker_backend TEXT,
    worker_thread_id TEXT,
    worker_turn_id TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    owner_pid INTEGER NOT NULL,
    result_delivered INTEGER NOT NULL DEFAULT 0,
    delivery_state TEXT NOT NULL DEFAULT 'none',
    delivery_claim TEXT,
    delivery_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assigned_dispatches_role ON assigned_dispatches(role_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS assigned_dispatches_origin ON assigned_dispatches(origin_backend, origin_thread_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS assigned_dispatches_active_owner ON assigned_dispatches(owner_pid)
    WHERE status IN ('queued', 'submitting', 'running');
`;

// An expression index on threads.payload dirties a page even for a seen
// watermark. Project the parent key including its turn so a reused worker
// never scans sibling overlays. Read titles from the overlay at query time.
export const TASK_HANDOFF_SCHEMA = `
  DROP INDEX IF EXISTS task_handoff;
  -- Replace the earlier thread-only projection from authoritative overlays.
  DROP TRIGGER IF EXISTS task_handoff_insert;
  DROP TRIGGER IF EXISTS task_handoff_update;
  DROP TRIGGER IF EXISTS task_handoff_delete;
  DROP VIEW IF EXISTS task_handoff_source;
  DROP TABLE IF EXISTS task_handoffs;
  CREATE TABLE task_handoffs (
    child TEXT PRIMARY KEY, parent_backend TEXT NOT NULL, parent_thread TEXT NOT NULL, parent_turn TEXT
  ) WITHOUT ROWID;
  CREATE INDEX task_handoff_parent ON task_handoffs(parent_backend, parent_thread, parent_turn);
  CREATE VIEW task_handoff_source AS
    SELECT thread_id AS child, json_extract(payload, '$.handoffOrigin.sourceBackend') AS parent_backend,
      json_extract(payload, '$.handoffOrigin.sourceThreadId') AS parent_thread,
      json_extract(payload, '$.handoffOrigin.sourceTurnId') AS parent_turn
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

type DescribeTask = (ref: TaskThread) => {
  status: string; title?: string; model?: string; createdAt?: number; updatedAt?: number;
};

type LineageOptions = { limit?: number; includeContext?: boolean; latest?: boolean };

export type AssignedDispatchStatus = "queued" | "submitting" | "running" | "completed" | "failed" | "interrupted" | "uncertain";
export type AssignedDispatchDeliveryState = "none" | "pending" | "submitting" | "delivered" | "failed" | "uncertain";

export type AssignedDispatchRecord = {
  requestId: string;
  roleId: string;
  roleSlug: string;
  roleName: string;
  projectKey?: string;
  origin?: TaskThread;
  worker?: TaskActor;
  title: string;
  status: AssignedDispatchStatus;
  error?: string;
  ownerPid: number;
  resultDelivered: boolean;
  deliveryState: AssignedDispatchDeliveryState;
  deliveryClaim?: string;
  deliveryError?: string;
  createdAt: number;
  updatedAt: number;
};

type RawDispatchRow = {
  request_id: string;
  role_id: string;
  role_slug: string;
  role_name: string;
  project_key: string | null;
  origin_backend: string | null;
  origin_thread_id: string | null;
  worker_backend: string | null;
  worker_thread_id: string | null;
  worker_turn_id: string | null;
  title: string;
  status: AssignedDispatchStatus;
  error: string | null;
  owner_pid: number;
  result_delivered: number;
  delivery_state: AssignedDispatchDeliveryState | null;
  delivery_claim: string | null;
  delivery_error: string | null;
  created_at: number;
  updated_at: number;
};

function parseDispatchRow(row: RawDispatchRow): AssignedDispatchRecord {
  const deliveryState: AssignedDispatchDeliveryState = row.delivery_state
    ?? (row.result_delivered !== 0 ? "delivered" : "none");
  return {
    requestId: row.request_id,
    roleId: row.role_id,
    roleSlug: row.role_slug,
    roleName: row.role_name,
    ...(row.project_key ? { projectKey: row.project_key } : {}),
    ...(row.origin_backend && row.origin_thread_id
      ? { origin: { backend: row.origin_backend as TaskThread["backend"], threadId: row.origin_thread_id } }
      : {}),
    ...(row.worker_backend && row.worker_thread_id
      ? {
          worker: {
            backend: row.worker_backend as TaskThread["backend"],
            threadId: row.worker_thread_id,
            ...(row.worker_turn_id ? { turnId: row.worker_turn_id } : {}),
          },
        }
      : {}),
    title: row.title,
    status: row.status,
    ...(row.error ? { error: row.error } : {}),
    ownerPid: row.owner_pid,
    resultDelivered: deliveryState === "delivered",
    deliveryState,
    ...(row.delivery_claim ? { deliveryClaim: row.delivery_claim } : {}),
    ...(row.delivery_error ? { deliveryError: row.delivery_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class AssignedAgentStore {
  constructor(private readonly state: StateDb, private readonly alive: (pid: number) => boolean) {}

  /** No recovery, owner liveness checks or transcript fields. Bound both tails
   * before filtering so even an empty project cannot scan profile history.
   * Dispatches can identify legacy profile workers only by their exact turn. */
  reflectionOutcomes(projectKey: string, now: number): ReflectionOutcome[] {
    if (!projectKey.startsWith("directory:") || !Number.isSafeInteger(now)) return [];
    return this.state.raw.prepare(`
      WITH recent AS MATERIALIZED (
        SELECT rowid AS seq FROM task_edges ORDER BY rowid DESC LIMIT 2048
      ), requests AS MATERIALIZED (
        SELECT rowid AS seq FROM assigned_dispatches ORDER BY rowid DESC LIMIT 2048
      ), candidates AS (
        SELECT e.id, json_extract(e.metadata, '$.roleId') AS role,
          NULL AS project_key, NULL AS dispatch
        FROM recent CROSS JOIN task_edges e ON e.rowid = recent.seq
        UNION ALL
        SELECT json_array(d.worker_backend, d.worker_thread_id, d.worker_turn_id),
          d.role_id, d.project_key, d.status
        FROM requests CROSS JOIN assigned_dispatches d ON d.rowid = requests.seq
        WHERE d.worker_turn_id IS NOT NULL AND d.project_key = @project
      ), turns AS (
        SELECT id, role, max(project_key) AS project_key, max(dispatch) AS dispatch
        FROM candidates GROUP BY id, role
      )
      SELECT e.id, e.backend, e.thread AS threadId, json_extract(e.metadata, '$.child.turnId') AS turnId,
        a.id AS roleId, a.slug AS role,
        json_extract(e.metadata, '$.roleTemplate.key') AS template,
        json_extract(e.metadata, '$.roleTemplate.version') AS templateVersion,
        CASE WHEN json_extract(e.metadata, '$.parent.turnId') <> ''
          THEN json_array(e.parent_backend, e.parent_thread, json_extract(e.metadata, '$.parent.turnId')) END AS parent,
        json_extract(e.metadata, '$.workflow.runId') AS run,
        json_extract(e.metadata, '$.workflow.nodeId') AS node,
        json_extract(e.metadata, '$.workflow.itemIndex') AS item,
        j.task AS task, prior.task AS retryTask,
        json_extract(e.metadata, '$.startedAt') AS startedAt,
        json_extract(e.metadata, '$.finishedAt') AS finishedAt,
        json_extract(e.metadata, '$.status') AS status,
        json_extract(e.metadata, '$.failure') AS failure,
        turns.dispatch
      FROM turns CROSS JOIN task_edges e ON e.id = turns.id
      CROSS JOIN assigned_agents a ON a.id = json_extract(e.metadata, '$.roleId')
      LEFT JOIN workflow_action_journal j ON j.task = json_extract(e.metadata, '$.workflow.taskId')
        AND j.run = json_extract(e.metadata, '$.workflow.runId')
        AND j.scope = json_array(e.parent_backend, e.parent_thread)
      LEFT JOIN workflow_graph_runs r ON r.id = j.run AND r.scope = j.scope
      -- The journal identity pins the qualified step, visit, item and attempt.
      -- Change only the run component, then require the same rendered input.
      LEFT JOIN workflow_action_journal prior ON prior.scope = j.scope
        AND prior.identity = json_set(j.identity, '$[0]', json_extract(r.summary, '$.retryOf'))
        AND prior.run = json_extract(r.summary, '$.retryOf')
        AND json_extract(prior.metadata, '$.version') = json_extract(j.metadata, '$.version')
        AND json_extract(prior.metadata, '$.evidence.prompts[0].digest') = json_extract(j.metadata, '$.evidence.prompts[0].digest')
      WHERE a.id = turns.role AND a.project IN ('', @project)
        AND coalesce(json_extract(e.metadata, '$.projectKey'), nullif(a.project, ''), turns.project_key) = @project
        AND startedAt BETWEEN @since AND @now AND finishedAt BETWEEN startedAt AND @now
        AND json_extract(e.metadata, '$.child.turnId') <> ''
      ORDER BY finishedAt DESC, e.id LIMIT 2048
    `).all({ project: projectKey, since: now - studyWindow, now }) as ReflectionOutcome[];
  }

  /** Local operator directory. Read the actual bindings, never join a worker by display name. */
  directory() {
    this.reconcileDispatches();
    const roles = (this.state.raw.prepare("SELECT definition FROM assigned_agents ORDER BY slug, project")
      .pluck().all() as string[]).map(value => JSON.parse(value) as AssignedAgent);
    const agents = this.state.raw.prepare(`SELECT thread_id AS key, json_extract(payload, '$.agent.name') AS name
      FROM threads WHERE json_valid(payload) AND json_type(payload, '$.agent.name') = 'text'`)
      .all() as { key: string; name: string }[];
    // Recent delegation evidence, not a scan of every historical turn.
    const recent = (this.state.raw.prepare("SELECT metadata FROM task_edges ORDER BY rowid DESC LIMIT 200")
      .pluck().all() as string[]).map(value => JSON.parse(value) as TaskEdge);
    const waiterRows = this.state.raw.prepare("SELECT agent, pid FROM assigned_waiters")
      .all() as { agent: string; pid: number }[];
    const liveWaiters = new Map<string, number>();
    for (const row of waiterRows) {
      if (!this.alive(row.pid)) continue;
      liveWaiters.set(row.agent, (liveWaiters.get(row.agent) ?? 0) + 1);
    }
    const dispatches = this.listDispatches({ limit: 100 });
    const queuedDispatches = new Map<string, number>();
    for (const dispatch of dispatches) {
      if (dispatch.status === "queued") {
        queuedDispatches.set(dispatch.roleId, (queuedDispatches.get(dispatch.roleId) ?? 0) + 1);
      }
    }
    const queueDepth: Record<string, number> = {};
    for (const roleId of new Set([...liveWaiters.keys(), ...queuedDispatches.keys()])) {
      const depth = Math.max(
        queuedDispatches.get(roleId) ?? 0,
        Math.max(0, (liveWaiters.get(roleId) ?? 0) - 1),
      );
      if (depth > 0) queueDepth[roleId] = depth;
    }
    return { roles, agents, recent, queueDepth, dispatches };
  }

  /** Compare and change under the same writer lock across all desktop instances. */
  changeRole(input: AgentDefinition, expected?: Pick<AssignedAgent, "id" | "updatedAt">, remove = false) {
    return this.state.raw.transaction(() => {
      const current = this.get(input.slug, input.projectKey, true);
      if (expected ? !current || current.id !== expected.id || current.updatedAt !== expected.updatedAt : !!current) {
        throw new Error("Role changed. Refresh the directory.");
      }
      if (remove && current) this.delete(current);
      else this.writeDefinition(input, current, input.paused ?? current?.paused);
    }).immediate();
  }

  roleIds(): string[] {
    return this.state.raw.prepare("SELECT id FROM assigned_agents").pluck().all() as string[];
  }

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

  getById(id: string): AssignedAgent | undefined {
    const value = this.state.raw.prepare("SELECT definition FROM assigned_agents WHERE id = ?")
      .pluck().get(id);
    return typeof value === "string" ? JSON.parse(value) as AssignedAgent : undefined;
  }

  /** Reconcile abandoned in-flight operator dispatches and delivery claims lazily; zero writes when none are dead/stale. */
  reconcileDispatches(activeDeliveryClaimPrefix?: string): number {
    const dispatchOwners = this.state.raw.prepare(`
      SELECT DISTINCT owner_pid FROM assigned_dispatches
      WHERE status IN ('queued', 'submitting', 'running')
    `).pluck().all() as number[];
    const deadDispatchOwners = dispatchOwners.filter((pid) => !this.alive(pid));

    const submittingDeliveries = this.state.raw.prepare(`
      SELECT request_id, owner_pid, delivery_claim FROM assigned_dispatches
      WHERE delivery_state = 'submitting'
    `).all() as { request_id: string; owner_pid: number; delivery_claim: string | null }[];
    const staleDeliveryIds = submittingDeliveries
      .filter((row) =>
        !this.alive(row.owner_pid)
        || (row.owner_pid === process.pid
          && activeDeliveryClaimPrefix !== undefined
          && (!row.delivery_claim || !row.delivery_claim.startsWith(activeDeliveryClaimPrefix + ":"))),
      )
      .map((row) => row.request_id);

    if (!deadDispatchOwners.length && !staleDeliveryIds.length) return 0;
    const now = Date.now();
    return this.state.raw.transaction(() => {
      let changes = 0;
      if (deadDispatchOwners.length) {
        const deadJson = JSON.stringify(deadDispatchOwners);
        const info = this.state.raw.prepare(`
          UPDATE assigned_dispatches
          SET status = CASE WHEN status = 'submitting' THEN 'uncertain' ELSE 'interrupted' END,
              error = COALESCE(error, CASE WHEN status = 'submitting'
                THEN 'Previous dispatch may have reached the provider before restart. Check the worker before retrying.'
                ELSE 'The task was interrupted before completion.' END),
              updated_at = MAX(?, updated_at, created_at)
          WHERE status IN ('queued', 'submitting', 'running')
            AND owner_pid IN (SELECT value FROM json_each(?))
        `).run(now, deadJson);
        changes += info.changes;
      }
      if (staleDeliveryIds.length) {
        const staleJson = JSON.stringify(staleDeliveryIds);
        const info = this.state.raw.prepare(`
          UPDATE assigned_dispatches
          SET delivery_state = 'uncertain',
              result_delivered = 0,
              delivery_error = COALESCE(delivery_error, 'Result delivery may have reached the conversation before restart. Check the conversation or worker thread.'),
              updated_at = MAX(?, updated_at, created_at)
          WHERE delivery_state = 'submitting'
            AND request_id IN (SELECT value FROM json_each(?))
        `).run(now, staleJson);
        changes += info.changes;
      }
      return changes;
    }).immediate();
  }

  getDispatch(requestId: string): AssignedDispatchRecord | undefined {
    this.reconcileDispatches();
    const row = this.state.raw.prepare("SELECT * FROM assigned_dispatches WHERE request_id = ?")
      .get(requestId) as RawDispatchRow | undefined;
    return row ? parseDispatchRow(row) : undefined;
  }

  listDispatches(filter: { roleId?: string; origin?: TaskThread; limit?: number } = {}): AssignedDispatchRecord[] {
    this.reconcileDispatches();
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    if (filter.roleId && filter.origin) {
      const rows = this.state.raw.prepare(`
        SELECT * FROM assigned_dispatches
        WHERE role_id = ? AND origin_backend = ? AND origin_thread_id = ?
        ORDER BY created_at DESC LIMIT ?
      `).all(filter.roleId, filter.origin.backend, filter.origin.threadId, limit) as RawDispatchRow[];
      return rows.map(parseDispatchRow);
    }
    if (filter.roleId) {
      const rows = this.state.raw.prepare(`
        SELECT * FROM assigned_dispatches WHERE role_id = ? ORDER BY created_at DESC LIMIT ?
      `).all(filter.roleId, limit) as RawDispatchRow[];
      return rows.map(parseDispatchRow);
    }
    if (filter.origin) {
      const rows = this.state.raw.prepare(`
        SELECT * FROM assigned_dispatches WHERE origin_backend = ? AND origin_thread_id = ?
        ORDER BY created_at DESC LIMIT ?
      `).all(filter.origin.backend, filter.origin.threadId, limit) as RawDispatchRow[];
      return rows.map(parseDispatchRow);
    }
    const rows = this.state.raw.prepare(`
      SELECT * FROM assigned_dispatches ORDER BY created_at DESC LIMIT ?
    `).all(limit) as RawDispatchRow[];
    return rows.map(parseDispatchRow);
  }

  beginDispatch(
    record: Omit<
      AssignedDispatchRecord,
      "ownerPid" | "resultDelivered" | "deliveryState" | "deliveryClaim" | "deliveryError" | "createdAt" | "updatedAt"
    > & {
      deliveryState?: AssignedDispatchDeliveryState;
      deliveryError?: string;
    },
  ): {
    dispatch: AssignedDispatchRecord;
    duplicate: boolean;
  } {
    this.reconcileDispatches();
    return this.state.raw.transaction(() => {
      const existing = this.state.raw.prepare("SELECT * FROM assigned_dispatches WHERE request_id = ?")
        .get(record.requestId) as RawDispatchRow | undefined;
      if (existing) {
        return { dispatch: parseDispatchRow(existing), duplicate: true };
      }
      const now = Date.now();
      const deliveryState: AssignedDispatchDeliveryState = record.deliveryState ?? "none";
      const resultDelivered = deliveryState === "delivered" ? 1 : 0;
      this.state.raw.prepare(`
        INSERT INTO assigned_dispatches (
          request_id, role_id, role_slug, role_name, project_key,
          origin_backend, origin_thread_id, worker_backend, worker_thread_id, worker_turn_id,
          title, status, error, owner_pid, result_delivered, delivery_state, delivery_claim, delivery_error,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
      `).run(
        record.requestId, record.roleId, record.roleSlug, record.roleName, record.projectKey ?? null,
        record.origin?.backend ?? null, record.origin?.threadId ?? null,
        record.worker?.backend ?? null, record.worker?.threadId ?? null, record.worker?.turnId ?? null,
        record.title, record.status, record.error ?? null, process.pid, resultDelivered,
        deliveryState, record.deliveryError ?? null, now, now,
      );
      const inserted = this.state.raw.prepare("SELECT * FROM assigned_dispatches WHERE request_id = ?")
        .get(record.requestId) as RawDispatchRow;
      return { dispatch: parseDispatchRow(inserted), duplicate: false };
    }).immediate();
  }

  updateDispatch(
    requestId: string,
    patch: {
      status?: AssignedDispatchStatus;
      worker?: TaskActor;
      error?: string | null;
      deliveryState?: AssignedDispatchDeliveryState;
      deliveryClaim?: string | null;
      deliveryError?: string | null;
    },
  ): AssignedDispatchRecord | undefined {
    return this.state.raw.transaction(() => {
      const existing = this.state.raw.prepare("SELECT * FROM assigned_dispatches WHERE request_id = ?")
        .get(requestId) as RawDispatchRow | undefined;
      if (!existing) return undefined;
      const existingTerminal = existing.status === "completed"
        || existing.status === "failed"
        || existing.status === "interrupted"
        || existing.status === "uncertain";
      // Monotonicity: a terminal worker outcome can never be overwritten to a different status.
      const nextStatus = existingTerminal ? existing.status : (patch.status ?? existing.status);
      const nextError = existingTerminal
        ? existing.error
        : (patch.error === undefined ? existing.error : patch.error);
      const now = Math.max(Date.now(), existing.updated_at, existing.created_at);
      const nextDeliveryState: AssignedDispatchDeliveryState = patch.deliveryState
        ?? existing.delivery_state
        ?? (existing.result_delivered !== 0 ? "delivered" : "none");
      this.state.raw.prepare(`
        UPDATE assigned_dispatches
        SET status = ?,
            worker_backend = ?,
            worker_thread_id = ?,
            worker_turn_id = ?,
            error = ?,
            delivery_state = ?,
            delivery_claim = ?,
            delivery_error = ?,
            result_delivered = ?,
            updated_at = ?
        WHERE request_id = ?
      `).run(
        nextStatus,
        patch.worker ? patch.worker.backend : existing.worker_backend,
        patch.worker ? patch.worker.threadId : existing.worker_thread_id,
        patch.worker?.turnId ?? existing.worker_turn_id,
        nextError,
        nextDeliveryState,
        patch.deliveryClaim === undefined ? existing.delivery_claim : patch.deliveryClaim,
        patch.deliveryError === undefined ? existing.delivery_error : patch.deliveryError,
        nextDeliveryState === "delivered" ? 1 : 0,
        now,
        requestId,
      );
      const updated = this.state.raw.prepare("SELECT * FROM assigned_dispatches WHERE request_id = ?")
        .get(requestId) as RawDispatchRow;
      return parseDispatchRow(updated);
    }).immediate();
  }

  /**
   * Durable at-most-once fence immediately before provider submission for an origin wakeup.
   * Only succeeds once while delivery_state = 'pending' and delivery_claim IS NULL.
   */
  claimDispatchDelivery(
    requestId: string,
    origin: TaskThread,
    claimToken: string,
  ): AssignedDispatchRecord | undefined {
    return this.state.raw.transaction(() => {
      const now = Date.now();
      const info = this.state.raw.prepare(`
        UPDATE assigned_dispatches
        SET delivery_state = 'submitting',
            delivery_claim = ?,
            owner_pid = ?,
            updated_at = MAX(?, updated_at, created_at)
        WHERE request_id = ?
          AND origin_backend = ?
          AND origin_thread_id = ?
          AND status IN ('completed', 'failed')
          AND delivery_state = 'pending'
          AND delivery_claim IS NULL
      `).run(claimToken, process.pid, now, requestId, origin.backend, origin.threadId);
      if (info.changes === 0) return undefined;
      const row = this.state.raw.prepare("SELECT * FROM assigned_dispatches WHERE request_id = ?")
        .get(requestId) as RawDispatchRow;
      return parseDispatchRow(row);
    }).immediate();
  }

  /**
   * Settle a delivery state without ever modifying the worker task's own status or error.
   * - 'delivered' | 'uncertain': transitions only from 'submitting' matching claimToken.
   * - 'failed': transitions only from unclaimed 'pending' (failure strictly before provider submission).
   */
  settleDispatchDelivery(
    requestId: string,
    result: "delivered" | "uncertain" | "failed",
    options?: { claimToken?: string; error?: string | null },
  ): boolean {
    return this.state.raw.transaction(() => {
      const now = Date.now();
      if (result === "failed") {
        const info = this.state.raw.prepare(`
          UPDATE assigned_dispatches
          SET delivery_state = 'failed',
              result_delivered = 0,
              delivery_error = ?,
              updated_at = MAX(?, updated_at, created_at)
          WHERE request_id = ?
            AND delivery_state = 'pending'
            AND delivery_claim IS NULL
        `).run(options?.error ?? null, now, requestId);
        return info.changes > 0;
      }
      const info = options?.claimToken
        ? this.state.raw.prepare(`
            UPDATE assigned_dispatches
            SET delivery_state = ?,
                result_delivered = ?,
                delivery_error = ?,
                updated_at = MAX(?, updated_at, created_at)
            WHERE request_id = ?
              AND delivery_state = 'submitting'
              AND delivery_claim = ?
          `).run(result, result === "delivered" ? 1 : 0, options.error ?? null, now, requestId, options.claimToken)
        : this.state.raw.prepare(`
            UPDATE assigned_dispatches
            SET delivery_state = ?,
                result_delivered = ?,
                delivery_error = ?,
                updated_at = MAX(?, updated_at, created_at)
            WHERE request_id = ?
              AND delivery_state = 'submitting'
          `).run(result, result === "delivered" ? 1 : 0, options?.error ?? null, now, requestId);
      return info.changes > 0;
    }).immediate();
  }

  /** List terminal dispatches whose origin delivery is unclaimed and safe to submit/recover. */
  pendingDeliveries(activeDeliveryClaimPrefix?: string): AssignedDispatchRecord[] {
    this.reconcileDispatches(activeDeliveryClaimPrefix);
    const rows = this.state.raw.prepare(`
      SELECT * FROM assigned_dispatches
      WHERE origin_backend IS NOT NULL
        AND origin_thread_id IS NOT NULL
        AND status IN ('completed', 'failed')
        AND delivery_state = 'pending'
        AND delivery_claim IS NULL
      ORDER BY updated_at ASC
    `).all() as RawDispatchRow[];
    return rows.map(parseDispatchRow);
  }

  /** Legacy helper to mark a seeded/test dispatch delivered without overriding existing delivery claims. */
  markDispatchResultDelivered(requestId: string): boolean {
    const info = this.state.raw.prepare(`
      UPDATE assigned_dispatches
      SET result_delivered = 1, delivery_state = 'delivered', delivery_error = NULL, updated_at = MAX(?, updated_at, created_at)
      WHERE request_id = ? AND result_delivered = 0 AND delivery_state IN ('none', 'pending', 'submitting')
    `).run(Date.now(), requestId);
    return info.changes > 0;
  }

  /** Read-only check for whether a role currently has no live waiters blocking edits. */
  isRoleWritable(roleId: string): boolean {
    const owners = this.state.raw.prepare("SELECT DISTINCT pid FROM assigned_waiters WHERE agent = ?")
      .pluck().all(roleId) as number[];
    return !owners.some((pid) => this.alive(pid));
  }

  private writable(agent: AssignedAgent) {
    // Both callers hold the writer lock. Check all owners before deleting
    // anything so a live ticket never causes speculative queue writes.
    const owners = this.state.raw.prepare("SELECT DISTINCT pid FROM assigned_waiters WHERE agent = ?")
      .pluck().all(agent.id) as number[];
    if (owners.some((pid) => this.alive(pid))) throw new Error("Assigned agent has pending work");
    if (owners.length) this.state.raw.prepare("DELETE FROM assigned_waiters WHERE agent = ?").run(agent.id);
  }

  upsert(input: AgentDefinition) {
    return this.state.raw.transaction(() => {
      const previous = this.get(input.slug, input.projectKey, true);
      // Only the operator's compare-and-change path can pause or resume a role.
      return this.writeDefinition(input, previous, previous?.paused);
    }).immediate();
  }

  private writeDefinition(input: AgentDefinition, previous: AssignedAgent | undefined, paused: boolean | undefined) {
    if (previous) this.writable(previous);
    const now = Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1);
    const sameOrNarrowedTools = previous?.toolAllowlist === undefined
      ? true
      : input.toolAllowlist !== undefined
        && input.toolAllowlist.every(tool => previous.toolAllowlist!.includes(tool));
    const keep = previous?.mode === "singleton" && input.mode === "singleton"
      && previous.defaultBackend === input.defaultBackend
      && sameOrNarrowedTools;
    const agent: AssignedAgent = {
      ...input, paused, id: previous?.id ?? randomUUID(), createdAt: previous?.createdAt ?? now, updatedAt: now,
      activeSingletonThreadRef: keep ? previous.activeSingletonThreadRef : undefined,
    };
    this.state.raw.prepare(`INSERT INTO assigned_agents VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET definition = excluded.definition`)
      .run(agent.id, input.projectKey ?? "", input.slug, JSON.stringify(agent));
    return agent;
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
    // A fan-out can queue many tasks for the same worker and process.
    // The wait graph needs only one such dependency per owner.
    const waiting = this.state.raw.prepare(`
      SELECT w.pid, json_extract(a.definition, '$.activeSingletonThreadRef') AS target
      FROM (SELECT DISTINCT agent, pid FROM assigned_waiters WHERE caller=?) w
      JOIN assigned_agents a ON a.id=w.agent
      UNION ALL
      SELECT pid, target FROM assigned_isolated_starts WHERE caller=?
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
    const owners = new Map<number, boolean>();
    visit(binding);
    for (const [key, ref] of reachable) {
      const rows = waiting.all(key, key, ref.backend, ref.threadId) as { pid: number; target: string | null }[];
      for (const { pid, target } of rows) {
        if (!target || !pid) continue;
        if (!owners.has(pid)) owners.set(pid, this.alive(pid));
        if (owners.get(pid)) visit(target);
      }
    }
  }

  // A newly created isolated worker can call its parent before the start
  // RPC returns a turn ID. Publish that dependency first, then exchange it
  // for the running edge in one transaction.
  beginIsolated(parent: TaskThread, target: TaskThread) {
    const caller = taskKey({ backend: parent.backend, threadId: parent.threadId });
    const child = JSON.stringify({ backend: target.backend, threadId: target.threadId });
    this.state.raw.prepare("INSERT INTO assigned_isolated_starts VALUES (?, ?, ?)").run(caller, child, process.pid);
    return () => {
      this.state.raw.prepare("DELETE FROM assigned_isolated_starts WHERE caller=? AND target=? AND pid=?")
        .run(caller, child, process.pid);
    };
  }

  // A running edge is owned by the process observing its terminal. Only
  // recover dead owners. A concurrent terminal always wins over recovery.
  private reconcileOwners() {
    const owners = this.state.raw.prepare(`
      SELECT DISTINCT json_extract(metadata, '$.ownerPid') FROM task_edges
      WHERE json_extract(metadata, '$.status')='running'
      UNION SELECT pid FROM assigned_isolated_starts`).pluck().all() as (number | null)[];
    const dead = owners.filter((pid) => pid !== null && !this.alive(pid));
    if (!dead.length) return;
    const ownersJson = JSON.stringify(dead);
    this.state.raw.transaction(() => {
      this.state.raw.prepare(`UPDATE task_edges SET metadata=json_set(metadata,
        '$.status', 'interrupted', '$.finishedAt', ?)
        WHERE json_extract(metadata, '$.status')='running'
          AND json_extract(metadata, '$.ownerPid') IN (SELECT value FROM json_each(?))`)
        .run(Date.now(), ownersJson);
      this.state.raw.prepare("DELETE FROM assigned_isolated_starts WHERE pid IN (SELECT value FROM json_each(?))")
        .run(ownersJson);
    }).immediate();
  }

  first(id: string, ticket: number): boolean {
    const query = this.state.raw.prepare("SELECT ticket, pid FROM assigned_waiters WHERE agent = ? ORDER BY ticket LIMIT 1");
    const first = () => {
      const head = query.get(id) as { ticket: number; pid: number } | undefined;
      if (!head || head.ticket > ticket) throw new Error("Lost assigned dispatch ticket");
      return head;
    };
    const head = first();
    if (head.ticket === ticket) return true;
    if (this.alive(head.pid)) return false;

    // Recheck owners under the writer lock. A stale observation must
    // never retire a newly reused rowid or skip another live predecessor.
    return this.state.raw.transaction(() => {
      const owners = this.state.raw.prepare("SELECT DISTINCT pid FROM assigned_waiters WHERE agent=? AND ticket<?")
        .pluck().all(id, ticket) as number[];
      const dead = owners.filter((pid) => !this.alive(pid));
      if (dead.length) {
        this.reconcileOwners();
        this.state.raw.prepare("DELETE FROM assigned_waiters WHERE agent=? AND pid IN (SELECT value FROM json_each(?))")
          .run(id, JSON.stringify(dead));
      }
      return first().ticket === ticket;
    }).immediate();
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

  tools(ref: TaskThread, options?: { liveAssignment: boolean; profileOnly?: boolean }): string[] | undefined {
    if (options?.liveAssignment) {
      const { role, tools } = this.liveAccess(ref);
      return options.profileOnly && role && role.scope !== "profile" ? [] : tools;
    }
    const data = this.state.raw.prepare("SELECT tools FROM assigned_threads WHERE backend = ? AND thread = ?")
      .pluck().get(ref.backend, ref.threadId);
    const saved = typeof data === "string" ? JSON.parse(data) as string[] : undefined;
    return saved;
  }

  /** Resolve identity and its effective ceiling from the same task edge. */
  liveAccess(ref: TaskThread): { role?: AssignedAgent; tools?: string[] } {
    const saved = this.tools(ref);

    // A worker's creation-time ceiling survives role edits. Recheck its current
    // role by immutable id, including workers that started unrestricted.
    const raw = this.state.raw.prepare(`SELECT metadata FROM task_edges
      WHERE backend = ? AND thread = ? AND json_extract(metadata, '$.agentMode') IS NOT NULL
      ORDER BY json_extract(metadata, '$.startedAt') DESC LIMIT 1`).pluck().get(ref.backend, ref.threadId);
    if (typeof raw !== "string") return { tools: saved ? [] : undefined };
    const edge = JSON.parse(raw) as TaskEdge;
    // A legacy singleton can still prove ownership by its active binding.
    // A role name on its own cannot identify an isolated or replaced worker.
    const definition = edge.roleId
      ? this.state.raw.prepare("SELECT definition FROM assigned_agents WHERE id = ?").pluck().get(edge.roleId)
      : this.state.raw.prepare(`SELECT definition FROM assigned_agents WHERE slug = ?
          AND json_extract(definition, '$.activeSingletonThreadRef.backend') = ?
          AND json_extract(definition, '$.activeSingletonThreadRef.threadId') = ?`)
        .pluck().get(edge.roleSlug ?? "", ref.backend, ref.threadId);
    if (typeof definition !== "string") return { tools: [] };
    const role = JSON.parse(definition) as AssignedAgent;
    const bound = role.activeSingletonThreadRef;
    if (role.paused || role.mode !== edge.agentMode || (role.mode === "singleton"
      && (bound?.backend !== ref.backend || bound.threadId !== ref.threadId))) return { tools: [] };
    if (!role.toolAllowlist) return { role, tools: saved };
    if (!saved) return { role, tools: role.toolAllowlist };
    const current = new Set(role.toolAllowlist);
    return { role, tools: saved.filter(name => current.has(name)) };
  }

  start(edge: TaskEdge, onRecorded?: () => void) {
    const record = () => {
      this.state.raw.prepare("INSERT INTO task_edges VALUES (?, ?, ?, ?, ?, ?)")
        .run(taskKey(edge.child), edge.parent.backend, edge.parent.threadId, edge.child.backend, edge.child.threadId,
          JSON.stringify({ ...edge, ownerPid: process.pid }));
      onRecorded?.();
    };
    if (onRecorded) this.state.raw.transaction(record).immediate();
    else record();
  }

  finish(child: TaskActor, status: string, failure?: TaskEdge["failure"]) {
    this.state.raw.prepare(`UPDATE task_edges SET metadata = json_set(metadata, '$.status', ?, '$.finishedAt', ?, '$.failure', ?)
      WHERE id = ?`).run(status, Date.now(), failure ?? null, taskKey(child));
  }

  // A singleton can serve unrelated callers. Follow an exact turn at
  // every hop, falling back only to the thread's own handoff origin.
  private callerPath(root: TaskActor, describe: DescribeTask, now: number) {
    const rows = this.state.raw.prepare(`
      WITH RECURSIVE path(b, t, turn, depth) AS (
        VALUES (?, ?, ?, 0)
        UNION ALL
        SELECT COALESCE(e.parent_backend,h.parent_backend), COALESCE(e.parent_thread,h.parent_thread),
          CASE WHEN e.id IS NOT NULL THEN json_extract(e.metadata, '$.parent.turnId')
            ELSE h.parent_turn END, p.depth+1
        FROM path p
        LEFT JOIN task_edges e ON e.id=json_array(p.b,p.t,p.turn)
        LEFT JOIN task_handoffs h ON e.id IS NULL AND h.child=p.b||':'||p.t
        WHERE p.depth<48 AND (e.id IS NOT NULL OR h.child IS NOT NULL)
      )
      SELECT b AS backend, t AS threadId, turn AS turnId, e.metadata,
        json_extract(o.payload, '$.handoffOrigin.taskTitle') AS title,
        json_extract(o.payload, '$.handoffOrigin.createdAt') AS startedAt,
        json_extract(o.payload, '$.handoffOrigin.sourceTitle') AS startedByLabel
      FROM path p
      LEFT JOIN task_edges e ON e.id=json_array(p.b,p.t,p.turn)
      LEFT JOIN task_handoffs h ON e.id IS NULL AND h.child=p.b||':'||p.t
      LEFT JOIN threads o ON o.thread_id=h.child
      ORDER BY p.depth
    `).all(root.backend, root.threadId, root.turnId ?? null) as (TaskThread & {
      turnId: string | null; metadata: string | null; title: string | null;
      startedAt: number | null; startedByLabel: string | null;
    })[];
    const path: TaskEdge[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const child = { backend: row.backend, threadId: row.threadId, turnId: row.turnId ?? undefined };
      const key = taskKey(child);
      if (seen.has(key)) break;
      seen.add(key);
      if (row.metadata) {
        path.push(JSON.parse(row.metadata) as TaskEdge);
      } else {
        const info = describe(child);
        const startedAt = row.startedAt ?? info.createdAt ?? now;
        path.push({
          child, parent: child, title: row.title || info.title || row.threadId, status: info.status, model: info.model,
          startedByLabel: row.startedByLabel ?? undefined, startedAt,
          finishedAt: info.status === "active" ? undefined : info.updatedAt ?? startedAt,
        });
      }
    }
    return path;
  }

  // An MCP turn read has no caller context. Resolve only the agent's
  // own task so a later thread status cannot replace its actual outcome.
  private ownTurn(root: TaskActor): TaskEdge[] {
    if (!root.turnId) return [];
    const metadata = this.state.raw.prepare("SELECT metadata FROM task_edges WHERE id=?")
      .pluck().get(taskKey(root)) as string | undefined;
    if (!metadata) return [];
    const edge = JSON.parse(metadata) as TaskEdge;
    return [{ ...edge, startedByLabel: undefined }];
  }

  private assignedTurns(ref: TaskThread, limit: number) {
    const rows = this.state.raw.prepare(`
      SELECT metadata FROM task_edges WHERE backend=? AND thread=?
      ORDER BY json_extract(metadata, '$.startedAt') DESC, rowid DESC LIMIT ?
    `).pluck().all(ref.backend, ref.threadId, limit) as string[];
    return rows.map((data) => JSON.parse(data) as TaskEdge).filter((edge) => edge.child.turnId);
  }

  // Count the selected thread's dispatches in one traversal. Keep each
  // branch tied to its originating turn even when a worker is reused.
  private turnCounts(turns: TaskEdge[]) {
    if (!turns.length) return new Map<string, { tasks: number; failed: number }>();
    const rows = this.state.raw.prepare(`
      WITH RECURSIVE work(origin,b,t,turn) AS (
        SELECT value ->> '$.turnId', value ->> '$.backend', value ->> '$.threadId', value ->> '$.turnId'
        FROM json_each(?)
        UNION SELECT w.origin,e.backend,e.thread,json_extract(e.metadata,'$.child.turnId')
          FROM work w JOIN task_edges e ON e.parent_backend=w.b AND e.parent_thread=w.t AND w.turn IS NULL
        UNION SELECT w.origin,e.backend,e.thread,json_extract(e.metadata,'$.child.turnId')
          FROM work w JOIN task_edges e ON e.parent_backend=w.b AND e.parent_thread=w.t
          AND json_extract(e.metadata,'$.parent.turnId')=w.turn
        UNION SELECT w.origin,json_extract(payload,'$.backend'),json_extract(payload,'$.threadId'),NULL
          FROM work w JOIN task_handoffs h ON h.parent_backend=w.b AND h.parent_thread=w.t AND w.turn IS NULL
          JOIN threads ON thread_id=h.child
        UNION SELECT w.origin,json_extract(payload,'$.backend'),json_extract(payload,'$.threadId'),NULL
          FROM work w JOIN task_handoffs h ON h.parent_backend=w.b AND h.parent_thread=w.t AND h.parent_turn=w.turn
          JOIN threads ON thread_id=h.child
      )
      SELECT origin, COUNT(*) AS tasks,
        SUM(CASE WHEN json_extract(e.metadata,'$.status') IN ('failed','error','timeout') THEN 1 ELSE 0 END) AS failed
      FROM work LEFT JOIN task_edges e ON e.id=json_array(b,t,turn) GROUP BY origin
    `).all(JSON.stringify(turns.map(({ child }) => child))) as { origin: string; tasks: number; failed: number }[];
    return new Map(rows.map((row) => [row.origin, { tasks: row.tasks, failed: row.failed }]));
  }

  private attachRuns(edges: TaskEdge[]) {
    const ids = new Set<string>();
    for (const edge of edges) if (edge.workflow) ids.add(edge.workflow.runId);
    if (!ids.size) return;
    const rows = this.state.raw.prepare(`
      SELECT id, json_extract(summary, '$.status') AS status, json_extract(summary, '$.exit') AS exit
      FROM workflow_graph_runs WHERE id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify([...ids])) as { id: string; status: string; exit: string | null }[];
    const runs = new Map(rows.map((row) => [row.id, row]));
    for (const { workflow } of edges) {
      if (!workflow) continue;
      const run = runs.get(workflow.runId);
      if (run) {
        workflow.status = run.status;
        workflow.exit = run.exit ?? undefined;
      }
    }
  }

  lineage(selection: TaskActor, title: string, describe: DescribeTask, options: LineageOptions = {}) {
    this.reconcileOwners();
    // Keep the tree, recent turns, workflow exits and prices on one WAL
    // snapshot. The deferred read transaction never claims a writer lock.
    return this.state.raw.transaction(() => this.readLineage(selection, title, describe, options)).deferred();
  }

  private readLineage(selection: TaskActor, title: string, describe: DescribeTask, options: LineageOptions) {
    const now = Date.now();
    // The desktop and MCP share the same whole-thread accounting. Caller
    // context and the recent-turn picker are only available on the desktop.
    const allTurns = !options.latest && !selection.turnId;
    const turns = allTurns || options.includeContext ? this.assignedTurns(selection, allTurns ? -1 : 32) : [];
    const recent = options.includeContext ? turns.slice(0, 32) : [];
    const root = options.latest && recent[0] ? recent[0].child : selection;
    const path = options.includeContext ? this.callerPath(root, describe, now) : this.ownTurn(root);
    if (options.includeContext && root.turnId && path[0]?.roleSlug && !recent.some((edge) => edge.child.turnId === root.turnId)) {
      recent.push(path[0]);
    }

    // Stop at the boundary of each assigned turn. A reused Lead can
    // have thousands of unrelated descendants from other callers.
    // UNION visits each task once even when a handoff closes a cycle.
    const rows = this.state.raw.prepare(`
      WITH RECURSIVE family(b, t, turn) AS (
        VALUES (?, ?, ?)
        UNION SELECT e.backend, e.thread, json_extract(e.metadata, '$.child.turnId')
          FROM family f JOIN task_edges e ON e.parent_backend=f.b AND e.parent_thread=f.t AND f.turn IS NULL
        UNION SELECT e.backend, e.thread, json_extract(e.metadata, '$.child.turnId')
          FROM family f JOIN task_edges e ON e.parent_backend=f.b AND e.parent_thread=f.t
            AND json_extract(e.metadata, '$.parent.turnId')=f.turn
        UNION SELECT json_extract(payload, '$.backend'), json_extract(payload, '$.threadId'), NULL
          FROM family f JOIN task_handoffs h ON h.parent_backend=f.b AND h.parent_thread=f.t AND f.turn IS NULL
          JOIN threads ON thread_id=h.child
        UNION SELECT json_extract(payload, '$.backend'), json_extract(payload, '$.threadId'), NULL
          FROM family f JOIN task_handoffs h ON h.parent_backend=f.b AND h.parent_thread=f.t AND h.parent_turn=f.turn
          JOIN threads ON thread_id=h.child
      )
      SELECT e.metadata FROM family f JOIN task_edges e ON e.parent_backend=f.b AND e.parent_thread=f.t AND f.turn IS NULL
      UNION ALL
      SELECT e.metadata FROM family f JOIN task_edges e ON e.parent_backend=f.b AND e.parent_thread=f.t
        AND json_extract(e.metadata, '$.parent.turnId')=f.turn
      UNION ALL
      SELECT json_object(
        'parent', json_object('backend', h.parent_backend, 'threadId', h.parent_thread, 'turnId', h.parent_turn),
        'child', json_object('backend', json_extract(payload, '$.backend'), 'threadId', json_extract(payload, '$.threadId')),
        'title', json_extract(payload, '$.handoffOrigin.taskTitle'), 'startedByLabel', json_extract(payload, '$.handoffOrigin.sourceTitle'),
        'startedAt', json_extract(payload, '$.handoffOrigin.createdAt'), 'status', 'handoff', 'model', json_extract(payload, '$.model')
      ) FROM family f JOIN task_handoffs h ON h.child=f.b||':'||f.t
      JOIN threads ON thread_id=h.child
      WHERE f.turn IS NULL AND h.child!=?
    `).pluck().all(root.backend, root.threadId, root.turnId ?? null, root.backend + ":" + root.threadId) as string[];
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
    const info = describe(root);
    const startedAt = info.createdAt ?? now;
    const rootEdge = path[0] ?? {
      child: root, parent: root, title, status: info.status, startedAt, model: info.model,
      finishedAt: info.status === "active" ? undefined : info.updatedAt ?? startedAt,
    };
    const dispatches = allTurns ? turns.reverse() : [];
    if (!options.includeContext) for (const edge of dispatches) delete edge.startedByLabel;
    this.attachRuns([...path, ...edges, ...dispatches]);
    let costs = new Map<string, TaskPrice>();
    const tree = taskLineage(root, title, edges, now, (tasks) => {
      const unique = new Map(tasks.map((task) => [taskKey(task), task]));
      for (const { child } of recent) unique.set(taskKey(child), child);
      costs = this.prices([...unique.values()]);
      return costs;
    }, { rootEdge, limit: options.limit, dispatches });
    if (options.includeContext) {
      const counts = this.turnCounts(recent);
      tree.ancestors = path.slice(1).reverse().map((edge) => lineageNode(edge, now));
      tree.turns = recent.map((edge) => ({
        turnId: edge.child.turnId!, title: edge.title, status: edge.status, startedAt: edge.startedAt,
        finishedAt: edge.finishedAt, startedByLabel: edge.startedByLabel,
        costMicros: costs.get(taskKey(edge.child))?.micros,
        ...counts.get(edge.child.turnId!),
      }));
    }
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
      costs.set(key, { ...direct, micros: (direct?.micros ?? 0) + micros, partial: !direct || !!(direct.partial || partial) });
    }
    for (const task of tasks) {
      if (!task.turnId || !ambiguous.has(taskKey({ backend: task.backend, threadId: task.threadId }))) continue;
      const cost = costs.get(taskKey(task));
      if (cost) cost.partial = true;
    }
    return costs;
  }
}
