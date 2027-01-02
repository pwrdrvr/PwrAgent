import { isDeepStrictEqual } from "node:util";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { FACTORY_RUN_NOTE_MAX_LENGTH } from "@pwragent/shared/factory-budget";
import type {
  FactoryPublicationHandback,
  FactoryWorkflowCompletedStep,
  FactoryWorkflowLogEntry,
  FactoryWorkflowResumedGate,
  FactoryWorkflowRun,
  FactoryWorkflowRunningStep,
} from "@pwragent/shared/factory-workflow";
import type { StateDb } from "./state-db.js";

const MAX_LOG_ENTRIES = 24;

type WorkflowRunRow = {
  thread_key: string;
  backend: string;
  thread_id: string;
  workflow_id: string;
  turn_ids_json: string;
  done_json: string;
  running_json: string | null;
  failed_json: string | null;
  resumed_json: string;
  held_until: number | null;
  log_json: string | null;
  handback_json: string | null;
  updated_at: number;
};

export function workflowRunThreadKey(backend: AppServerBackendKind, threadId: string): string {
  return `${backend}:${threadId}`;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToRun(row: WorkflowRunRow): FactoryWorkflowRun {
  const running = parseJson<FactoryWorkflowRunningStep | undefined>(row.running_json, undefined);
  const failed = parseJson<FactoryWorkflowRun["failed"]>(row.failed_json, undefined);
  const log = parseJson<FactoryWorkflowLogEntry[] | undefined>(row.log_json, undefined);
  const handback = parseJson<FactoryPublicationHandback | undefined>(row.handback_json, undefined);
  return {
    backend: row.backend as AppServerBackendKind,
    threadId: row.thread_id,
    workflowId: row.workflow_id,
    done: parseJson<FactoryWorkflowCompletedStep[]>(row.done_json, []),
    ...(running ? { running } : {}),
    ...(failed ? { failed } : {}),
    resumedGates: parseJson<FactoryWorkflowResumedGate[]>(row.resumed_json, []),
    ...(row.held_until !== null ? { heldUntil: row.held_until } : {}),
    ...(log && log.length > 0 ? { log } : {}),
    ...(handback ? { handback } : {}),
    updatedAt: row.updated_at,
  };
}

function serializeRunPayload(run: FactoryWorkflowRun) {
  const log = run.log && run.log.length > 0
    ? JSON.stringify(run.log.slice(-MAX_LOG_ENTRIES).map((entry) => ({
      at: entry.at,
      stepId: entry.stepId,
      stepLabel: entry.stepLabel.slice(0, 80),
      event: entry.event,
      ...(entry.headOid ? { headOid: entry.headOid } : {}),
      ...(entry.badge ? { badge: entry.badge.slice(0, 32) } : {}),
      // A hold reason is written to fit this, so its advice survives. See `factoryDailyLimitRefusalReason`.
      ...(entry.detail ? { detail: entry.detail.slice(0, FACTORY_RUN_NOTE_MAX_LENGTH) } : {}),
      ...(entry.attempt ? { attempt: {
        role: entry.attempt.role,
        turnId: entry.attempt.turnId,
        model: entry.attempt.model,
        provider: entry.attempt.provider,
        ...(entry.attempt.unlimitedCoding ? { unlimitedCoding: true } : {}),
        reasoningEffort: entry.attempt.reasoningEffort,
        reservedUsd: entry.attempt.reservedUsd,
      } } : {}),
    })))
    : null;
  return {
    workflowId: run.workflowId,
    doneJson: JSON.stringify(run.done),
    runningJson: run.running ? JSON.stringify(run.running) : null,
    failedJson: run.failed
      ? JSON.stringify({
        stepId: run.failed.stepId,
        ...(run.failed.headOid ? { headOid: run.failed.headOid } : {}),
        ...(run.failed.baseOid ? { baseOid: run.failed.baseOid } : {}),
        ...(run.failed.policyKey ? { policyKey: run.failed.policyKey } : {}),
        reason: run.failed.reason.slice(0, 240),
        at: run.failed.at,
      })
      : null,
    resumedJson: JSON.stringify(run.resumedGates),
    heldUntil: run.heldUntil ?? null,
    logJson: log,
    handbackJson: run.handback ? JSON.stringify(run.handback) : null,
  };
}

/**
 * Durable profile-scoped Factory workflow run metadata per thread.
 *
 * Persistence & write discipline:
 * - Stores transition metadata only (never prompt text or transcripts).
 * - Reads perform ZERO writes.
 * - `upsert()` compares serialized columns and performs 0 commits on no-op, 1 commit on change.
 */
export class SqliteFactoryWorkflowRunStore {
  constructor(private readonly db: StateDb, private readonly changed?: () => void) {}

  get(backend: AppServerBackendKind, threadId: string): FactoryWorkflowRun | undefined {
    const key = workflowRunThreadKey(backend, threadId);
    const row = this.db.raw.prepare(
      `SELECT thread_key, backend, thread_id, workflow_id, done_json, running_json, failed_json,
              resumed_json, held_until, log_json, handback_json, updated_at
         FROM factory_workflow_runs
        WHERE thread_key = ?`,
    ).get(key) as WorkflowRunRow | undefined;
    return row ? rowToRun(row) : undefined;
  }

  list(limit = 500): FactoryWorkflowRun[] {
    const bounded = Math.max(1, Math.min(2000, Math.trunc(limit)));
    const rows = this.db.raw.prepare(
      `SELECT thread_key, backend, thread_id, workflow_id, done_json, running_json, failed_json,
              resumed_json, held_until, log_json, handback_json, updated_at
         FROM factory_workflow_runs
        ORDER BY updated_at DESC
        LIMIT ?`,
    ).all(bounded) as WorkflowRunRow[];
    return rows.map(rowToRun);
  }

  listWithHandback(limit = 500): FactoryWorkflowRun[] {
    const bounded = Math.max(1, Math.min(2000, Math.trunc(limit)));
    const rows = this.db.raw.prepare(
      `SELECT thread_key, backend, thread_id, workflow_id, done_json, running_json, failed_json,
              resumed_json, held_until, log_json, handback_json, updated_at
         FROM factory_workflow_runs
        WHERE handback_json IS NOT NULL
          AND json_extract(handback_json, '$.state') IN ('active', 'publishing')
        ORDER BY updated_at DESC
        LIMIT ?`,
    ).all(bounded) as WorkflowRunRow[];
    return rows.map(rowToRun);
  }

  /** Compare the entire observed row, including holds. Millisecond timestamps can tie. */
  compareAndSet(expected: FactoryWorkflowRun | undefined, next: FactoryWorkflowRun): boolean {
    return this.db.raw.transaction(() => {
      if (!isDeepStrictEqual(this.get(next.backend, next.threadId), expected)) return false;
      return this.upsert(next).changed;
    }).immediate();
  }

  upsert(run: FactoryWorkflowRun): { changed: boolean; run: FactoryWorkflowRun } {
    const key = workflowRunThreadKey(run.backend, run.threadId);
    const serialized = serializeRunPayload(run);
    const existing = this.db.raw.prepare(
      `SELECT workflow_id, turn_ids_json, done_json, running_json, failed_json, resumed_json, held_until, log_json, handback_json
         FROM factory_workflow_runs
        WHERE thread_key = ?`,
    ).get(key) as Omit<WorkflowRunRow, "thread_key" | "backend" | "thread_id" | "updated_at"> | undefined;

    if (
      existing
      && existing.workflow_id === serialized.workflowId
      && existing.done_json === serialized.doneJson
      && existing.running_json === serialized.runningJson
      && existing.failed_json === serialized.failedJson
      && existing.resumed_json === serialized.resumedJson
      && existing.held_until === serialized.heldUntil
      && existing.log_json === serialized.logJson
      && existing.handback_json === serialized.handbackJson
    ) {
      return { changed: false, run };
    }

    // Preserve only the current execution's admitted turn IDs. The thread
    // may later be assigned another workflow, or contain unrelated turns.
    const prior = existing?.workflow_id === serialized.workflowId ? parseJson<unknown>(existing.turn_ids_json, []) : [];
    const turns = new Set<string>(Array.isArray(prior) ? prior : []);
    if (run.running?.turnId) turns.add(run.running.turnId);
    this.db.raw.prepare(
      `INSERT INTO factory_workflow_runs (
         thread_key, backend, thread_id, workflow_id, done_json, running_json, failed_json,
         resumed_json, held_until, log_json, handback_json, updated_at, turn_ids_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(thread_key) DO UPDATE SET
         workflow_id = excluded.workflow_id,
         turn_ids_json = excluded.turn_ids_json,
         done_json = excluded.done_json,
         running_json = excluded.running_json,
         failed_json = excluded.failed_json,
         resumed_json = excluded.resumed_json,
         held_until = excluded.held_until,
         log_json = excluded.log_json,
         handback_json = excluded.handback_json,
         updated_at = excluded.updated_at`,
    ).run(
      key,
      run.backend,
      run.threadId,
      serialized.workflowId,
      serialized.doneJson,
      serialized.runningJson,
      serialized.failedJson,
      serialized.resumedJson,
      serialized.heldUntil,
      serialized.logJson,
      serialized.handbackJson,
      run.updatedAt,
      JSON.stringify([...turns].slice(-MAX_LOG_ENTRIES)),
    );
    this.changed?.();
    return { changed: true, run };
  }

  delete(backend: AppServerBackendKind, threadId: string): boolean {
    const key = workflowRunThreadKey(backend, threadId);
    const result = this.db.raw.prepare(
      `DELETE FROM factory_workflow_runs WHERE thread_key = ?`,
    ).run(key);
    if (result.changes) this.changed?.();
    return result.changes > 0;
  }
}
