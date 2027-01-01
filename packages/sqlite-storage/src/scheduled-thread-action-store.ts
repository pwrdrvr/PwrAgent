import path from "node:path";
import { createHash } from "node:crypto";
import {
  AGENT_FOLLOW_UP_FIRED_WINDOW_MS,
  AGENT_FOLLOW_UP_MAX_FIRED_PER_WINDOW,
  AGENT_NOTIFICATION_WINDOW_MS,
} from "@pwragent/shared/contracts/scheduled-thread-actions";
import type {
  AgentFollowUpProtection,
  AgentNotificationLimits,
  ListScheduledThreadActionsRequest,
  ListScheduledThreadActionsResponse,
  ScheduledThreadAction,
  ScheduledThreadActionKind,
  ScheduledThreadActionHoldCause,
  ScheduledThreadActionOrigin,
  ScheduledThreadActionStatus,
} from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { PendingWakeScheduledActions } from "@pwragent/shared/contracts/thread-pending-wakes";
import type {
  AgentNotificationRefusal,
  AgentNotificationUsage,
  CancelledArchivedThreadAction,
  CreateScheduledThreadActionRecord,
  ScheduledThreadActionClaim as ClaimParams,
  ScheduledThreadActionHold,
  ScheduledThreadActionStorage,
  UpdateScheduledThreadActionRecord,
} from "@pwragent/owner-core/scheduled-thread-action-storage";
import { scheduledTurnQueueEntryId } from "@pwragent/owner-core/scheduled-thread-action-storage";
import {
  ACTIVE_SCHEDULED_ACTION,
  CLAIMED_SCHEDULED_ACTION,
  NOTICE_DISPATCHING,
  NOTICE_SCHEDULED,
  PENDING_SCHEDULED_ACTION,
  SCHEDULED_PROJECTION_COLUMNS,
  TERMINAL_SCHEDULED_ACTION,
  scheduledProjectionAdmissionBytes,
} from "./scheduled-thread-action-projection-schema.js";
import type { StateDb } from "./state-db.js";
import {
  FileScheduledThreadActionPayloadStore,
  MemoryScheduledThreadActionPayloadStore,
  type ScheduledThreadActionPayload,
  type ScheduledThreadActionPayloadStore,
} from "./scheduled-thread-action-payload-store.js";

type StoredActionStatus = ScheduledThreadActionStatus | typeof NOTICE_SCHEDULED | typeof NOTICE_DISPATCHING;
type DueActionRow = { action_id: string; scheduled_for: number };
type PayloadReplacement = { previous?: string; next: string };

type ScheduledThreadActionRow = {
  action_id: string;
  backend: ScheduledThreadAction["backend"];
  thread_id: string;
  kind: ScheduledThreadActionKind;
  origin: ScheduledThreadActionOrigin;
  status: StoredActionStatus;
  scheduled_for: number;
  queue_entry_id: string | null;
  turn_id: string | null;
  error_message: string | null;
  payload_ref: string | null;
  claim_owner: string | null;
  claim_expires_at: number | null;
  created_at: number;
  updated_at: number;
};

const PROJECTION_INDEX_BUDGET = 8 * 1024 * 1024;
const PROJECTION_PAGE_BUDGET = 248 * 1024;

type ProjectionSelection = { source: string; values: unknown[]; ownerHistory: boolean };
type OwnerProjectionState = { generation: string; admission_bytes: number; json_bytes_upper_bound: number };

/**
 * The fired agent follow-ups a thread's rolling window still counts. A
 * reservation is keyed by action id, so claiming the same follow-up again
 * after a hold reuses its slot.
 */
type AgentFollowUpGuard = {
  fired: Array<{ id: string; at: number }>;
  /** Never moves back, so a clock rollback cannot age reservations out early. */
  lastFiredAt?: number;
  suspendedAt?: number;
  /** The stored payload could not be read, so the allowance cannot be counted. */
  unreadable?: true;
};

/**
 * An agent follow-up: a turn an agent scheduled. An agent's notice
 * (`notification`) starts no turn, so the follow-up guard never counts or
 * suspends it.
 */
const AGENT_FOLLOW_UP = "(origin = 'agent' AND kind <> 'notification')";

/** An agent follow-up on a thread whose loop guard has tripped. */
const SUSPENDED_AGENT_FOLLOW_UP = `(
  ` + AGENT_FOLLOW_UP + ` AND EXISTS (
    SELECT 1 FROM thread_agent_follow_up_guards AS guard
    WHERE guard.backend = scheduled_thread_actions.backend
      AND guard.thread_id = scheduled_thread_actions.thread_id
      AND guard.suspended_at IS NOT NULL
  )
)`;

const ROW_COLUMNS = `
  action_id, backend, thread_id, kind, origin, status, scheduled_for,
  queue_entry_id, turn_id, error_message, payload_ref, claim_owner,
  claim_expires_at, created_at, updated_at
`;

function publicStatus(status: StoredActionStatus): ScheduledThreadActionStatus {
  if (status === NOTICE_SCHEDULED) return "scheduled";
  if (status === NOTICE_DISPATCHING) return "dispatching";
  return status;
}

function storedStatus(kind: ScheduledThreadActionKind, status: ScheduledThreadActionStatus): StoredActionStatus {
  if (kind === "notification") {
    if (status === "scheduled") return NOTICE_SCHEDULED;
    if (status === "dispatching") return NOTICE_DISPATCHING;
  }
  return status;
}

export class ScheduledThreadActionStore implements ScheduledThreadActionStorage {
  private readonly payloadStore: ScheduledThreadActionPayloadStore;
  private readonly hasLegacyPayloadColumn: boolean;
  // Payload refs are immutable. Retain only compact text, never execution inputs.
  private readonly wakePreviewCache = new Map<string, string>();
  private readonly noticePayloadCache = new Map<string, ScheduledThreadActionPayload>();
  private suspendedAgentFollowUpThreads: Array<{ backend: ScheduledThreadAction["backend"]; threadId: string }> = [];

  constructor(
    private readonly stateDb: StateDb,
    payloadStore?: ScheduledThreadActionPayloadStore,
  ) {
    const dbName = stateDb.raw.name;
    this.payloadStore = payloadStore ?? (
      !dbName || dbName === ":memory:"
        ? new MemoryScheduledThreadActionPayloadStore()
        : new FileScheduledThreadActionPayloadStore(
            path.join(path.dirname(dbName), "scheduled-actions"),
          )
    );
    this.hasLegacyPayloadColumn = (
      stateDb.raw.prepare("PRAGMA table_info(scheduled_thread_actions)").all() as Array<{
        name: string;
      }>
    ).some((column) => column.name === "payload");
    this.migrateLegacyPayloads();
  }

  create(input: CreateScheduledThreadActionRecord): ScheduledThreadAction {
    const action: ScheduledThreadAction = {
      id: input.id,
      backend: input.backend,
      threadId: input.threadId,
      kind: input.kind,
      origin: input.origin,
      status: input.manualReleaseRequired ? "held" : "scheduled",
      scheduledFor: input.scheduledFor,
      displayText: input.displayText,
      imageAttachments: input.imageAttachments,
      fileAttachments: input.fileAttachments,
      manualReleaseRequired: input.manualReleaseRequired,
      turn: input.turn,
      review: input.review,
      notification: input.notification,
      createdAt: input.now,
      updatedAt: input.now,
    };
    this.write(action);
    return action;
  }

  createMessagingReviewTodo(
    input: CreateScheduledThreadActionRecord,
    todoId: string,
    validateTodo: () => void,
  ): ScheduledThreadAction {
    // Scope an indexed ID range to the source card. Keep distinct attempt IDs
    // so late queue outcomes cannot update a retry of a failed action.
    const prefix = `scheduled-action:review-todo:${createHash("sha256").update(todoId).digest("hex")}:`;
    const latestAttempt = this.stateDb.raw.prepare(`
      SELECT action_id, status FROM scheduled_thread_actions
      WHERE action_id >= ? AND action_id < ?
      ORDER BY action_id DESC
      LIMIT 1
    `);
    return this.stateDb.raw.transaction(() => {
      validateTodo();
      const last = latestAttempt.get(prefix, `${prefix}~`) as Pick<ScheduledThreadActionRow, "action_id" | "status"> | undefined;
      if (last && last.status !== "failed" && last.status !== "cancelled" && last.status !== "started") {
        throw new Error("A review is already admitted for this to-do.");
      }
      const attempt = last ? Number(last.action_id.slice(prefix.length).split(":", 1)[0]) + 1 : 1;
      const sequence = String(attempt).padStart(12, "0");
      return this.create({ ...input, id: `${prefix}${sequence}:${input.id.replace(/^scheduled-action:/, "")}` });
    }).immediate();
  }

  createAgentFollowUp(
    input: CreateScheduledThreadActionRecord,
    maxActive: number,
  ): { action: ScheduledThreadAction } | { refused: "active_limit"; active: number } {
    return this.stateDb.raw.transaction(() => {
      const active = this.countActiveAgentFollowUps(input);
      if (active >= maxActive) return { refused: "active_limit" as const, active };
      return { action: this.create({ ...input, origin: "agent" }) };
    }).immediate();
  }

  countActiveAgentFollowUps(thread: { backend: string; threadId: string }): number {
    return (this.stateDb.raw.prepare(
      `SELECT COUNT(*) AS active FROM scheduled_thread_actions
       WHERE backend = ? AND thread_id = ? AND ` + AGENT_FOLLOW_UP + `
         AND status IN ('held', 'scheduled', 'dispatching', 'queued')`,
    ).get(thread.backend, thread.threadId) as { active: number }).active;
  }

  /**
   * Stores an agent's notice unless an operator bound refuses it. The counts
   * and the insert are one immediate transaction, so two owners on the
   * profile cannot both spend the last slot.
   */
  createAgentNotification(
    input: CreateScheduledThreadActionRecord,
    limits: AgentNotificationLimits,
  ): { action: ScheduledThreadAction } | { refused: AgentNotificationRefusal; count: number } {
    return this.stateDb.raw.transaction(() => {
      const usage = this.agentNotificationUsage(input, input.now);
      if (limits.maxScheduledPerThread > 0 && input.scheduledFor > input.now
        && usage.scheduledOnThread >= limits.maxScheduledPerThread) {
        return { refused: "scheduled_limit" as const, count: usage.scheduledOnThread };
      }
      if (limits.maxPerThreadPerDay > 0 && usage.threadInWindow >= limits.maxPerThreadPerDay) {
        return { refused: "thread_limit" as const, count: usage.threadInWindow };
      }
      if (limits.maxPerProfilePerDay > 0 && usage.profileInWindow >= limits.maxPerProfilePerDay) {
        return { refused: "profile_limit" as const, count: usage.profileInWindow };
      }
      return { action: this.create({ ...input, kind: "notification", origin: "agent" }) };
    }).immediate();
  }

  /**
   * What the notice bounds count. A window counts every notice an agent
   * created in it, cancelled ones too, so cancelling and re-creating cannot
   * spend more than the bound.
   */
  agentNotificationUsage(
    thread: { backend: string; threadId: string },
    now: number,
  ): AgentNotificationUsage {
    const since = now - AGENT_NOTIFICATION_WINDOW_MS;
    const row = this.stateDb.raw.prepare(
      `SELECT
         COUNT(*) AS profile_in_window,
         COALESCE(SUM(CASE WHEN backend = ? AND thread_id = ? THEN 1 ELSE 0 END), 0) AS thread_in_window
       FROM scheduled_thread_actions
       WHERE kind = 'notification' AND origin = 'agent' AND created_at > ?`,
    ).get(thread.backend, thread.threadId, since) as { profile_in_window: number; thread_in_window: number };
    const scheduled = this.stateDb.raw.prepare(
      `SELECT COUNT(*) AS scheduled FROM scheduled_thread_actions
       WHERE backend = ? AND thread_id = ? AND kind = 'notification'
         AND ` + ACTIVE_SCHEDULED_ACTION,
    ).get(thread.backend, thread.threadId) as { scheduled: number };
    return {
      threadInWindow: row.thread_in_window,
      profileInWindow: row.profile_in_window,
      scheduledOnThread: scheduled.scheduled,
    };
  }

  /**
   * Notices waiting, then notices delivered at or after `deliveredSince`,
   * each newest first, at most `limit`, so delivered ones never crowd out
   * the waiting ones the operator may cancel. `thread` narrows to one
   * thread.
   */
  listAgentNotifications(request: {
    deliveredSince: number;
    limit: number;
    thread?: { backend: string; threadId: string };
  }): ScheduledThreadAction[] {
    const rows = this.stateDb.raw.prepare(
      `SELECT ` + ROW_COLUMNS + ` FROM scheduled_thread_actions
       WHERE kind = 'notification'
         AND (? IS NULL OR (backend = ? AND thread_id = ?))
         AND (` + ACTIVE_SCHEDULED_ACTION + `
           OR (status = 'started' AND updated_at >= ?))
       ORDER BY CASE WHEN status = 'started' THEN 1 ELSE 0 END, updated_at DESC, action_id DESC
       LIMIT ?`,
    ).all(
      request.thread?.backend ?? null,
      request.thread?.backend ?? null,
      request.thread?.threadId ?? null,
      request.deliveredSince,
      Math.max(0, Math.floor(request.limit)),
    ) as ScheduledThreadActionRow[];
    return rows.flatMap((row) => {
      try {
        // Payload refs are immutable, so a notice's text is read from disk
        // once, not on every snapshot each window asks for.
        const ref = row.payload_ref;
        let payload = ref ? this.noticePayloadCache.get(ref) : undefined;
        if (ref && !payload) {
          payload = this.payloadStore.read(ref, 64 * 1024);
          if (this.noticePayloadCache.size >= 256) this.noticePayloadCache.delete(this.noticePayloadCache.keys().next().value!);
          this.noticePayloadCache.set(ref, payload);
        }
        return [this.actionFromRow(row, 64 * 1024, payload)];
      } catch {
        // An unreadable payload drops one notice, not the list.
        return [];
      }
    });
  }

  agentFollowUpProtection(
    thread: { backend: string; threadId: string },
    now: number,
  ): AgentFollowUpProtection {
    const guard = this.readAgentFollowUpGuard(thread);
    const effectiveNow = Math.max(now, guard.lastFiredAt ?? now);
    return {
      firedInWindow: guard.fired.filter((entry) =>
        entry.at > effectiveNow - AGENT_FOLLOW_UP_FIRED_WINDOW_MS).length,
      ...(guard.suspendedAt !== undefined ? { suspendedAt: guard.suspendedAt } : {}),
    };
  }

  rearmAgentFollowUps(thread: { backend: string; threadId: string }): void {
    this.stateDb.raw.prepare(
      "DELETE FROM thread_agent_follow_up_guards WHERE backend = ? AND thread_id = ?",
    ).run(thread.backend, thread.threadId);
  }

  takeSuspendedAgentFollowUpThreads(): Array<{ backend: ScheduledThreadAction["backend"]; threadId: string }> {
    const threads = this.suspendedAgentFollowUpThreads;
    this.suspendedAgentFollowUpThreads = [];
    return threads;
  }

  private readAgentFollowUpGuard(thread: { backend: string; threadId: string }): AgentFollowUpGuard {
    const row = this.stateDb.raw.prepare(
      "SELECT suspended_at, payload FROM thread_agent_follow_up_guards WHERE backend = ? AND thread_id = ?",
    ).get(thread.backend, thread.threadId) as { suspended_at: number | null; payload: string } | undefined;
    if (!row) return { fired: [] };
    // The column is the authority: the due queries read it without the payload.
    const suspended = row.suspended_at !== null ? { suspendedAt: row.suspended_at } : {};
    let payload: Partial<AgentFollowUpGuard>;
    try {
      payload = JSON.parse(row.payload) as Partial<AgentFollowUpGuard>;
      if (!payload || typeof payload !== "object") throw new Error("Not a guard payload");
    } catch {
      return { fired: [], unreadable: true, ...suspended };
    }
    return {
      fired: Array.isArray(payload.fired) ? payload.fired : [],
      ...(typeof payload.lastFiredAt === "number" ? { lastFiredAt: payload.lastFiredAt } : {}),
      ...suspended,
    };
  }

  private writeAgentFollowUpGuard(
    thread: { backend: string; threadId: string },
    guard: AgentFollowUpGuard,
  ): void {
    this.stateDb.raw.prepare(
      `INSERT INTO thread_agent_follow_up_guards(backend, thread_id, suspended_at, payload)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(backend, thread_id) DO UPDATE SET
         suspended_at = excluded.suspended_at, payload = excluded.payload`,
    ).run(
      thread.backend,
      thread.threadId,
      guard.suspendedAt ?? null,
      JSON.stringify({ fired: guard.fired, lastFiredAt: guard.lastFiredAt }),
    );
  }

  /**
   * The guard's answer for one dispatch claim, read inside the claim's own
   * immediate transaction. An admitted claim returns the guard to store with
   * it; a refused one has already recorded the suspension.
   */
  private reserveAgentFollowUp(
    thread: { backend: ScheduledThreadAction["backend"]; threadId: string },
    actionId: string,
    now: number,
  ): AgentFollowUpGuard | "unchanged" | undefined {
    const guard = this.readAgentFollowUpGuard(thread);
    if (guard.suspendedAt !== undefined) return undefined;
    if (guard.unreadable) {
      // Suspended rather than thrown: a throw here would stop every thread's
      // scheduled actions, and a fresh allowance would defeat the guard.
      this.writeAgentFollowUpGuard(thread, { fired: [], suspendedAt: now });
      this.suspendedAgentFollowUpThreads.push({ backend: thread.backend, threadId: thread.threadId });
      return undefined;
    }
    const effectiveNow = Math.max(now, guard.lastFiredAt ?? now);
    const fired = guard.fired.filter((entry) =>
      entry.at > effectiveNow - AGENT_FOLLOW_UP_FIRED_WINDOW_MS);
    // A held or re-admitted follow-up already spent its slot.
    if (fired.some((entry) => entry.id === actionId)) return "unchanged";
    if (fired.length >= AGENT_FOLLOW_UP_MAX_FIRED_PER_WINDOW) {
      this.writeAgentFollowUpGuard(thread, { ...guard, fired, suspendedAt: effectiveNow });
      this.suspendedAgentFollowUpThreads.push({ backend: thread.backend, threadId: thread.threadId });
      return undefined;
    }
    return { fired: [...fired, { id: actionId, at: effectiveNow }], lastFiredAt: effectiveNow };
  }

  get(id: string): ScheduledThreadAction | undefined {
    const row = this.stateDb.raw
      .prepare(
        `SELECT ` + ROW_COLUMNS + `
         FROM scheduled_thread_actions WHERE action_id = ?`,
      )
      .get(id) as ScheduledThreadActionRow | undefined;
    return row ? this.actionFromRow(row) : undefined;
  }

  getByQueueEntryId(queueEntryId: string): ScheduledThreadAction | undefined {
    const row = this.stateDb.raw
      .prepare(
        `SELECT ` + ROW_COLUMNS + `
         FROM scheduled_thread_actions WHERE queue_entry_id = ?`,
      )
      .get(queueEntryId) as ScheduledThreadActionRow | undefined;
    return row ? this.actionFromRow(row) : undefined;
  }

  list(request: ListScheduledThreadActionsRequest = {}): ScheduledThreadAction[] {
    const { source, values } = this.projectionSelection(request);
    const rows = this.stateDb.raw
      .prepare(
        `SELECT ` + ROW_COLUMNS + ` FROM ` + source + `
         ORDER BY scheduled_for ASC, created_at ASC`,
      )
      .all(...values) as ScheduledThreadActionRow[];
    return rows.map((row) => this.actionFromRow(row));
  }

  ownsPendingWake(thread: { backend: string; threadId: string }, id: string): boolean {
    return Boolean(this.stateDb.raw.prepare(
      "SELECT 1 FROM scheduled_thread_actions WHERE action_id = ? AND backend = ? AND thread_id = ? AND " + PENDING_SCHEDULED_ACTION,
    ).get(id, thread.backend, thread.threadId));
  }

  cancelAllForArchivedThread(
    thread: { backend: string; threadId: string },
    now: number,
  ): CancelledArchivedThreadAction[] {
    const existing = this.stateDb.raw
      .prepare(
        `SELECT 1
         FROM scheduled_thread_actions
         WHERE backend = ? AND thread_id = ?
           AND status IN ('scheduled', 'held', 'queued')
           AND kind <> 'notification'
         LIMIT 1`,
      )
      .get(thread.backend, thread.threadId);
    if (!existing) return [];
    const cancelledRows = this.stateDb.raw.transaction(() => {
      const rows = this.stateDb.raw
        .prepare(
          `SELECT ` + ROW_COLUMNS + `
           FROM scheduled_thread_actions
           WHERE backend = ? AND thread_id = ?
             AND status IN ('scheduled', 'held', 'queued')
             AND kind <> 'notification'
           ORDER BY scheduled_for ASC, created_at ASC, action_id ASC`,
        )
        .all(thread.backend, thread.threadId) as ScheduledThreadActionRow[];
      if (rows.length === 0) return [];
      this.stateDb.raw
        .prepare(
          `UPDATE scheduled_thread_actions
           SET status = 'cancelled',
               claim_owner = NULL,
               claim_expires_at = NULL,
               updated_at = ?
           WHERE backend = ? AND thread_id = ?
             AND status IN ('scheduled', 'held', 'queued')
             AND kind <> 'notification'`,
        )
        .run(now, thread.backend, thread.threadId);
      return rows;
    }).immediate();
    return cancelledRows.map((row) => ({
      previousStatus: publicStatus(row.status) as "scheduled" | "held" | "queued",
      action: this.actionFromRow({
        ...row,
        status: "cancelled",
        claim_owner: null,
        claim_expires_at: null,
        updated_at: now,
      }),
    }));
  }

  /** Bounded metadata for Waiting for. History is admitted only on panel demand. */
  listPendingWakes(thread: { backend: string; threadId: string; endedLimit: number }): PendingWakeScheduledActions {
    // The guard is read in this statement, so a suspension costs the Waiting
    // for projection no extra query. The guard side always yields one row, so
    // a suspension with no waiting follow-up still reaches the panel: the
    // operator may have cancelled it, which does not rearm the thread.
    const joined = this.stateDb.raw.prepare(
      `SELECT ` + ROW_COLUMNS + `,
         guard.suspended AS follow_ups_suspended,
         (` + AGENT_FOLLOW_UP + ` AND guard.suspended) AS follow_up_suspended
       FROM (
         SELECT EXISTS (
           SELECT 1 FROM thread_agent_follow_up_guards
           WHERE backend = ? AND thread_id = ? AND suspended_at IS NOT NULL
         ) AS suspended
       ) AS guard
       LEFT JOIN scheduled_thread_actions
         ON scheduled_thread_actions.backend = ?
           AND scheduled_thread_actions.thread_id = ?
           AND ` + PENDING_SCHEDULED_ACTION + `
       ORDER BY CASE WHEN status = 'held' THEN 1 ELSE 0 END, scheduled_for, created_at, action_id LIMIT 101`,
    ).all(thread.backend, thread.threadId, thread.backend, thread.threadId) as Array<
      Omit<ScheduledThreadActionRow, "action_id"> & { action_id: string | null; follow_ups_suspended: number; follow_up_suspended?: number }>;
    // The guard column is the same on every row, and there is always one.
    const followUpsSuspended = joined[0]?.follow_ups_suspended === 1;
    const active = joined.filter((row): row is ScheduledThreadActionRow & { follow_ups_suspended: number; follow_up_suspended?: number } =>
      row.action_id !== null);
    const ended = thread.endedLimit === 0 ? [] : this.stateDb.raw.prepare(
      `SELECT ` + ROW_COLUMNS + ` FROM scheduled_thread_actions
       WHERE backend = ? AND thread_id = ? AND status IN ('started', 'cancelled', 'failed')
       ORDER BY updated_at DESC, action_id DESC LIMIT ?`,
    ).all(thread.backend, thread.threadId, thread.endedLimit) as ScheduledThreadActionRow[];
    let incomplete = active.length > 100;
    const actions = [...active.slice(0, 100), ...ended].map((row: ScheduledThreadActionRow & { follow_up_suspended?: number }) => {
      let displayText = "";
      try {
        if (!row.payload_ref) throw new Error("Missing scheduled payload");
        const cached = this.wakePreviewCache.get(row.payload_ref);
        displayText = cached ?? this.payloadStore.read(row.payload_ref, 256 * 1024).displayText.trim().replace(/\s+/g, " ").slice(0, 600);
        if (cached === undefined) {
          if (this.wakePreviewCache.size >= 128) this.wakePreviewCache.delete(this.wakePreviewCache.keys().next().value!);
          this.wakePreviewCache.set(row.payload_ref, displayText);
        }
      } catch {
        // Keep the cancellable wake visible even when its optional text is unreadable.
        incomplete = true;
      }
      return { id: row.action_id, kind: row.kind, origin: row.origin, status: publicStatus(row.status),
        scheduledFor: row.scheduled_for, queueEntryId: row.queue_entry_id ?? undefined, displayText, createdAt: row.created_at, updatedAt: row.updated_at,
        ...(row.follow_up_suspended ? { followUpSuspended: true as const } : {}) };
    });
    return {
      actions,
      ...(followUpsSuspended ? { followUpsSuspended: true as const } : {}),
      ...(incomplete ? { incomplete: true as const } : {}),
    };
  }

  listProjectionPage(request: ListScheduledThreadActionsRequest): ListScheduledThreadActionsResponse {
    const selection = this.projectionSelection(request);
    const cursor = request.cursor
      ? /^([a-f0-9]{64}):([0-9]{1,6})$/.exec(request.cursor)
      : null;
    if (request.cursor && !cursor) throw new Error("Invalid scheduled action cursor.");
    const offset = cursor ? Number(cursor[2]) : 0;
    const db = this.stateDb.raw;
    // The revision and ordered rows must describe one SQLite snapshot. Payload
    // files are immutable but may be removed after a writer replaces a ref.
    const before = this.projectionConnectionVersion();
    const { currentRevision, rows } = db.transaction(() => {
      const currentRevision = this.readProjectionRevision(selection);
      if (cursor && cursor[1] !== currentRevision) throw new Error("[navigation_cursor_expired] Scheduled actions changed while paging.");
      const rows = db.prepare(
        `SELECT ` + ROW_COLUMNS + ` FROM ` + selection.source + `
         ORDER BY scheduled_for ASC, created_at ASC, action_id ASC LIMIT ? OFFSET ?`,
      ).all(...selection.values, 101, offset) as ScheduledThreadActionRow[];
      return { currentRevision, rows };
    })();
    // Recheck the actual selection only if a local write or external commit
    // could have raced payload hydration. Unrelated commits keep it current.
    const assertCurrent = (cause?: unknown): void => {
      if (this.projectionConnectionVersion() !== before
        && db.transaction(() => this.readProjectionRevision(selection))() !== currentRevision) {
        throw new Error("[navigation_cursor_expired] Scheduled actions changed while paging.", { cause });
      }
    };
    const actions: ScheduledThreadAction[] = [];
    let bytes = 0;
    try {
      for (const row of rows.slice(0, 100)) {
        const action = this.actionFromRow(row, PROJECTION_PAGE_BUDGET);
        const actionBytes = Buffer.byteLength(JSON.stringify(action));
        if (actionBytes > PROJECTION_PAGE_BUDGET) throw new Error("Scheduled action exceeds the bounded projection budget.");
        if (bytes + actionBytes > PROJECTION_PAGE_BUDGET) break;
        actions.push(action);
        bytes += actionBytes;
      }
    } catch (error) {
      assertCurrent(error);
      throw error;
    }
    assertCurrent();
    const complete = actions.length === rows.length;
    return { actions, projectionProtocol: 2, revision: currentRevision, complete,
      ...(!complete ? { nextCursor: `${currentRevision}:${offset + actions.length}` } : {}),
    };
  }

  private projectionConnectionVersion(): string {
    const db = this.stateDb.raw;
    const version = db.pragma("data_version", { simple: true }) as number;
    const { changes } = db.prepare("SELECT total_changes() AS changes").get() as { changes: number };
    return `${version}:${changes}`;
  }

  private externalDataVersion?: number;
  private externalProjectionRevision?: string;

  observeExternalProjectionChange(): boolean {
    const db = this.stateDb.raw;
    const version = db.pragma("data_version", { simple: true }) as number;
    if (version === this.externalDataVersion) return false;
    const revision = db.transaction(() => this.readOwnerProjectionStamp(this.readOwnerProjectionState().generation))();
    const changed = this.externalProjectionRevision !== undefined && this.externalProjectionRevision !== revision;
    this.externalDataVersion = version;
    this.externalProjectionRevision = revision;
    return changed;
  }

  private readOwnerProjectionState(): OwnerProjectionState {
    return this.stateDb.raw.prepare(
      `SELECT hex(generation) AS generation, admission_bytes, json_bytes_upper_bound
       FROM scheduled_action_projection_state WHERE singleton = 1`,
    ).get() as OwnerProjectionState;
  }

  private readOwnerProjectionStamp(generation: string): string {
    const hash = createHash("sha256").update("owner-history:" + generation);
    // Lease renewal changes updatedAt, which is visible in projections. Read
    // just those active claims so the 10-second lease write dirties no new page.
    for (const row of this.stateDb.raw.prepare(
      `SELECT action_id, updated_at FROM scheduled_thread_actions
       INDEXED BY idx_scheduled_thread_actions_due WHERE ` + CLAIMED_SCHEDULED_ACTION + `
       ORDER BY status, scheduled_for, created_at, rowid`,
    ).iterate()) {
      hash.update(JSON.stringify(row));
    }
    return hash.digest("hex");
  }

  private readProjectionRevision(selection: ProjectionSelection): string {
    const { source, values, ownerHistory } = selection;
    if (ownerHistory) {
      const state = this.readOwnerProjectionState();
      if (state.admission_bytes > PROJECTION_INDEX_BUDGET) throw new Error("Scheduled action index exceeds its byte budget.");
      if (state.json_bytes_upper_bound > PROJECTION_INDEX_BUDGET) this.readProjectionRows(selection);
      return this.readOwnerProjectionStamp(state.generation);
    }
    const admission = this.stateDb.raw.prepare(
      "SELECT COALESCE(SUM(" + scheduledProjectionAdmissionBytes() + "), 0) AS bytes FROM " + source,
    ).get(...values) as { bytes: number };
    if (admission.bytes > PROJECTION_INDEX_BUDGET) throw new Error("Scheduled action index exceeds its byte budget.");
    const hash = createHash("sha256").update(JSON.stringify([source, values]));
    this.readProjectionRows(selection, hash);
    return hash.digest("hex");
  }

  private readProjectionRows(selection: ProjectionSelection, hash?: ReturnType<typeof createHash>): void {
    let bytes = 0;
    for (const row of this.stateDb.raw.prepare(
      "SELECT " + SCHEDULED_PROJECTION_COLUMNS.join(", ") + " FROM " + selection.source + " ORDER BY action_id",
    ).iterate(...selection.values)) {
      const json = JSON.stringify(row);
      bytes += Buffer.byteLength(json);
      if (bytes > PROJECTION_INDEX_BUDGET) throw new Error("Scheduled action index exceeds its byte budget.");
      hash?.update(json);
    }
  }

  private projectionSelection(request: ListScheduledThreadActionsRequest): ProjectionSelection {
    const where: string[] = [];
    const values: unknown[] = [];
    if (request.backend) {
      where.push("backend = ?");
      values.push(request.backend);
    }
    if (request.threadId) {
      where.push("thread_id = ?");
      values.push(request.threadId);
    }
    if (request.kind) {
      where.push("kind = ?");
      values.push(request.kind);
    }
    if (typeof request.terminalUpdatedAfter === "number") {
      const scope = where.length ? " WHERE " + where.join(" AND ") + " AND " : " WHERE ";
      if (request.backend && request.threadId) {
        // The existing thread index narrows all three projection reads before
        // testing the window. The owner-wide time index can be much broader.
        return {
          source: "scheduled_thread_actions INDEXED BY idx_scheduled_thread_actions_thread"
            + scope + "(" + ACTIVE_SCHEDULED_ACTION + " OR updated_at >= ?)",
          values: [...values, request.terminalUpdatedAfter],
          ownerHistory: false,
        };
      }
      // Disjoint branches let SQLite seek both active statuses and the
      // terminal time range, even when the consumer orders by another key.
      const select = "SELECT " + ROW_COLUMNS + " FROM scheduled_thread_actions";
      return {
        source: "(" + select + scope + ACTIVE_SCHEDULED_ACTION + " UNION ALL "
          + select + " INDEXED BY idx_scheduled_thread_actions_terminal_updated"
          + scope + TERMINAL_SCHEDULED_ACTION + " AND updated_at >= ?)",
        values: [...values, ...values, request.terminalUpdatedAfter],
        ownerHistory: false,
      };
    }
    if (!request.includeTerminal) {
      where.push(request.includeFailed ? "(" + ACTIVE_SCHEDULED_ACTION + " OR status = 'failed')" : ACTIVE_SCHEDULED_ACTION);
    }
    const clause = where.length ? " WHERE " + where.join(" AND ") : "";
    return { source: "scheduled_thread_actions" + clause, values, ownerHistory: !clause };
  }

  nextScheduledAt(): number | undefined {
    return this.nextScheduledRow()?.scheduled_for;
  }

  private nextScheduledRow(now?: number): DueActionRow | undefined {
    // Seek the first candidate for each status in the due index. Sorting
    // an IN query by time would walk and sort the eligible rows each claim.
    const due = now === undefined ? "" : " AND scheduled_for <= @now";
    const first = `SELECT action_id, scheduled_for, created_at, rowid AS arrival
       FROM scheduled_thread_actions WHERE status = `;
    const order = " ORDER BY scheduled_for, created_at, rowid LIMIT 1";
    const query = this.stateDb.raw.prepare(
      "SELECT * FROM (" + first + "'scheduled'" + due + " AND NOT "
      + SUSPENDED_AGENT_FOLLOW_UP + order + ") UNION ALL SELECT * FROM ("
      + first + "'" + NOTICE_SCHEDULED + "'" + due + order
      + ") ORDER BY scheduled_for, created_at, arrival LIMIT 1",
    );
    return (now === undefined ? query.get() : query.get({ now })) as DueActionRow | undefined;
  }

  update(
    id: string,
    patch: UpdateScheduledThreadActionRecord,
  ): ScheduledThreadAction | undefined {
    const current = this.get(id);
    if (!current || current.status !== "scheduled") return undefined;
    const updated: ScheduledThreadAction = {
      ...current,
      scheduledFor: patch.scheduledFor ?? current.scheduledFor,
      displayText: patch.displayText ?? current.displayText,
      imageAttachments: patch.imageAttachments ?? current.imageAttachments,
      fileAttachments: patch.fileAttachments ?? current.fileAttachments,
      turn: patch.turn ?? current.turn,
      review: patch.review ?? current.review,
      updatedAt: patch.now,
    };
    const previousRef = this.readPayloadRef(id);
    const nextRef = this.payloadStore.write(id, payloadFromAction(updated));
    try {
      const result = this.stateDb.raw.prepare(
        `UPDATE scheduled_thread_actions
         SET scheduled_for = ?, updated_at = ?, payload_ref = ?
         WHERE action_id = ? AND status IN ('scheduled', ?) AND payload_ref = ?`,
      ).run(updated.scheduledFor, updated.updatedAt, nextRef, id, storedStatus(current.kind, "scheduled"), previousRef);
      if (result.changes !== 1) {
        this.payloadStore.delete(nextRef);
        return undefined;
      }
      this.payloadStore.delete(previousRef);
      return updated;
    } catch (error) {
      this.payloadStore.delete(nextRef);
      throw error;
    }
  }

  markTurnReviewFix(id: string, now: number): ScheduledThreadAction | undefined {
    const current = this.get(id);
    if (
      !current
      || current.kind !== "turn"
      || !current.turn
      || current.turn.reviewFix
      || (current.status !== "scheduled"
        && current.status !== "dispatching"
        && current.status !== "queued"
        && current.status !== "held")
    ) {
      return undefined;
    }
    const updated: ScheduledThreadAction = {
      ...current,
      turn: { ...current.turn, reviewFix: true },
      updatedAt: now,
    };
    const previousRef = this.readPayloadRef(id);
    const nextRef = this.payloadStore.write(id, payloadFromAction(updated));
    try {
      const result = this.stateDb.raw.prepare(
        `UPDATE scheduled_thread_actions
         SET updated_at = ?, payload_ref = ?
         WHERE action_id = ?
           AND status IN ('scheduled', 'dispatching', 'queued', 'held')
           AND payload_ref = ?`,
      ).run(updated.updatedAt, nextRef, id, previousRef);
      if (result.changes !== 1) {
        this.payloadStore.delete(nextRef);
        return undefined;
      }
      this.payloadStore.delete(previousRef);
      return updated;
    } catch (error) {
      this.payloadStore.delete(nextRef);
      throw error;
    }
  }

  cancel(id: string, now: number, recoverReviewStep?: true): ScheduledThreadAction | undefined {
    return this.transition(id, ["held", "scheduled"], { status: "cancelled" }, now, { recoverReviewStep });
  }

  /**
   * The operator has dealt with a failed action: deleted it, edited it back
   * into the composer, or sent it again. Without this the failure stays
   * projectable for the whole history retention, and every fresh projection
   * puts its row back in the queue.
   */
  dismissFailed(id: string, now: number, recoverReviewStep?: true): ScheduledThreadAction | undefined {
    return this.transition(id, ["failed"], { status: "cancelled" }, now, { recoverReviewStep });
  }

  /**
   * An agent follow-up reserves its slot in the thread's loop guard in this
   * same immediate transaction, so two owners cannot spend one allowance and
   * a crash cannot keep a claim without its reservation.
   */
  claim(id: string, params: ClaimParams): ScheduledThreadAction | undefined {
    return this.claimWith(id, params, {});
  }

  /**
   * Claims a held action only while `holderId` still holds it, so two owners
   * that both found its holder dead cannot both take it. The dead holder's
   * queue entry is gone, so the claim forgets it. `readmit` also drops the
   * manual release: the action is dispatched again as when it came due.
   */
  claimHeld(
    id: string,
    holderId: string | undefined,
    params: ClaimParams,
    options: { readmit: boolean },
  ): ScheduledThreadAction | undefined {
    return this.stateDb.raw.transaction(() => {
      const held = this.stateDb.raw.prepare(
        "SELECT backend, thread_id, queue_entry_id FROM scheduled_thread_actions WHERE action_id = ? AND status = 'held' AND claim_owner IS ?",
      ).get(id, holderId ?? null) as Pick<ScheduledThreadActionRow, "backend" | "thread_id" | "queue_entry_id"> | undefined;
      if (!held) return undefined;
      const queueEntryId = held.queue_entry_id ?? scheduledTurnQueueEntryId(id);
      const receipt = this.readQueuedRestartReceipt(queueEntryId, held);
      // A real operator pause belongs to the checkpoint, including when
      // the old scheduler's PID can no longer be confirmed.
      if (receipt?.ownsScheduledTurn === 1) return undefined;
      const claimed = this.claimWith(id, params, {
        queueEntryId: undefined,
        ...(options.readmit ? { manualReleaseRequired: false, holdCause: undefined } : {}),
      });
      if (claimed && options.readmit && receipt) {
        // Discard a legacy quiet-restart copy with the claim, even if its
        // old PID has been reused and the restart store cannot claim it.
        this.stateDb.raw.prepare("DELETE FROM restart_continuations WHERE entry_id = ?").run(queueEntryId);
      }
      return claimed;
    }).immediate();
  }

  listHeldHolds(id?: string): ScheduledThreadActionHold[] {
    // A suspended thread's follow-ups cannot be claimed, so listing them
    // would only make every scheduler pass try and fail.
    const rows = this.stateDb.raw.prepare(
      `SELECT action_id, claim_owner, error_message, updated_at FROM scheduled_thread_actions
       WHERE status = 'held' AND (? IS NULL OR action_id = ?)
         AND NOT ` + SUSPENDED_AGENT_FOLLOW_UP + `
       ORDER BY scheduled_for ASC, created_at ASC`,
    ).all(id ?? null, id ?? null) as Array<{
      action_id: string;
      claim_owner: string | null;
      error_message: string | null;
      updated_at: number;
    }>;
    return rows.map((row) => ({
      id: row.action_id,
      updatedAt: row.updated_at,
      ...(row.claim_owner ? { holderId: row.claim_owner } : {}),
      ...(row.error_message ? { errorMessage: row.error_message } : {}),
    }));
  }

  private claimWith(
    id: string,
    params: ClaimParams,
    patch: Pick<Partial<ScheduledThreadAction>, "holdCause" | "manualReleaseRequired" | "queueEntryId">,
  ): ScheduledThreadAction | undefined {
    return this.stateDb.raw.transaction(() => {
      const row = this.stateDb.raw.prepare(
        `SELECT backend, thread_id, kind, origin FROM scheduled_thread_actions
         WHERE action_id = ? AND ` + PENDING_SCHEDULED_ACTION,
      ).get(id) as {
        backend: ScheduledThreadAction["backend"];
        thread_id: string;
        kind: ScheduledThreadAction["kind"];
        origin: ScheduledThreadActionOrigin;
      } | undefined;
      if (!row) return undefined;
      const thread = { backend: row.backend, threadId: row.thread_id };
      // A notice is bounded when it is created, not by the follow-up guard.
      const reservation = row.origin === "agent" && row.kind !== "notification"
        ? this.reserveAgentFollowUp(thread, id, params.now)
        : "unchanged";
      if (reservation === undefined) return undefined;
      const claimed = this.transition(
        id,
        ["held", "scheduled"],
        { ...patch, status: "dispatching" },
        params.now,
        {
          claimOwner: params.ownerId,
          claimExpiresAt: params.leaseExpiresAt,
        },
      );
      if (claimed && reservation !== "unchanged") this.writeAgentFollowUpGuard(thread, reservation);
      return claimed;
    }).immediate();
  }

  claimNextDue(params: ClaimParams): ScheduledThreadAction | undefined {
    return this.stateDb.raw.transaction(() => {
      // A claim the guard refuses suspends its thread, which takes that
      // thread's follow-ups out of the next read. Other due work goes on.
      for (let attempt = 0; attempt < 64; attempt += 1) {
        const row = this.nextScheduledRow(params.now);
        if (!row) return undefined;
        const claimed = this.claim(row.action_id, params);
        if (claimed) return claimed;
      }
      return undefined;
    }).immediate();
  }

  markQueued(
    id: string,
    queueEntryId: string,
    now: number,
    ownerId?: string,
  ): ScheduledThreadAction | undefined {
    return this.transition(
      id,
      ["dispatching"],
      { status: "queued", queueEntryId },
      now,
      { expectedOwner: ownerId },
    );
  }

  markStarted(
    id: string,
    turnId: string | undefined,
    now: number,
    ownerId?: string,
    completeSource?: () => void,
  ): ScheduledThreadAction | undefined {
    const transition = () => this.transition(
      id,
      ["dispatching", "queued"],
      { status: "started", turnId, errorMessage: undefined },
      now,
      { clearClaim: true, expectedOwner: ownerId },
    );
    if (!completeSource) return transition();
    return this.stateDb.raw.transaction(() => {
      const started = transition();
      if (started) completeSource();
      return started;
    }).immediate();
  }

  markHeld(
    id: string,
    queueEntryId: string,
    errorMessage: string,
    now: number,
    ownerId?: string,
    hold?: { holderId?: string; cause?: ScheduledThreadActionHoldCause },
  ): ScheduledThreadAction | undefined {
    return this.transition(
      id,
      ["dispatching", "queued"],
      {
        status: "held",
        queueEntryId,
        errorMessage,
        manualReleaseRequired: true,
        holdCause: hold?.cause,
      },
      now,
      // The holder's in-memory queue keeps the entry. Holding is no lease:
      // nothing renews it, and only the holder's death ends it.
      { clearClaim: true, expectedOwner: ownerId, holder: hold?.holderId },
    );
  }

  markHeldQueued(
    id: string,
    queueEntryId: string,
    params: ClaimParams,
  ): ScheduledThreadAction | undefined {
    return this.stateDb.raw.transaction(() => {
      const row = this.stateDb.raw.prepare(
        "SELECT queue_entry_id FROM scheduled_thread_actions WHERE action_id = ? AND status = 'held'",
      ).get(id) as { queue_entry_id: string | null } | undefined;
      if (row?.queue_entry_id !== queueEntryId) return undefined;
      return this.transition(
        id,
        ["held"],
        { status: "queued", errorMessage: undefined },
        params.now,
        { claimOwner: params.ownerId, claimExpiresAt: params.leaseExpiresAt },
      );
    }).immediate();
  }

  markHeldStarted(
    id: string,
    queueEntryId: string,
    turnId: string | undefined,
    now: number,
  ): ScheduledThreadAction | undefined {
    return this.stateDb.raw.transaction(() => {
      const row = this.stateDb.raw.prepare(
        "SELECT queue_entry_id FROM scheduled_thread_actions WHERE action_id = ? AND status = 'held'",
      ).get(id) as { queue_entry_id: string | null } | undefined;
      if (row?.queue_entry_id !== queueEntryId) return undefined;
      return this.transition(
        id,
        ["held"],
        { status: "started", turnId, errorMessage: undefined },
        now,
        { clearClaim: true },
      );
    }).immediate();
  }

  markFailed(
    id: string,
    errorMessage: string,
    now: number,
    ownerId?: string,
  ): ScheduledThreadAction | undefined {
    return this.transition(
      id,
      ["dispatching", "queued"],
      { status: "failed", errorMessage },
      now,
      { clearClaim: true, expectedOwner: ownerId },
    );
  }

  markCancelled(
    id: string,
    now: number,
    ownerId?: string,
    recoverReviewStep?: true,
  ): ScheduledThreadAction | undefined {
    return this.transition(
      id,
      ["held", "dispatching", "queued"],
      { status: "cancelled" },
      now,
      { clearClaim: true, expectedOwner: ownerId, recoverReviewStep },
    );
  }

  renewClaims(ownerId: string, now: number, leaseExpiresAt: number): void {
    this.stateDb.raw.prepare(
      `UPDATE scheduled_thread_actions
       SET claim_expires_at = ?, updated_at = ?
       WHERE claim_owner = ? AND ` + CLAIMED_SCHEDULED_ACTION,
    ).run(leaseExpiresAt, now, ownerId);
  }

  private readQueuedRestartReceipt(
    entryId: string,
    action: Pick<ScheduledThreadActionRow, "backend" | "thread_id">,
  ): { ownsScheduledTurn: number | null } | undefined {
    return this.stateDb.raw.prepare(
      `SELECT json_extract(payload, '$.ownsScheduledTurn') AS ownsScheduledTurn
       FROM restart_continuations WHERE entry_id = ?
         AND CASE WHEN json_valid(payload) THEN
           json_extract(payload, '$.kind') = 'queued' AND json_extract(payload, '$.id') = entry_id
           AND json_extract(payload, '$.backend') = ? AND json_extract(payload, '$.threadId') = ?
           AND json_type(payload, '$.input') = 'array'
         END`,
    ).get(entryId, action.backend, action.thread_id) as { ownsScheduledTurn: number | null } | undefined;
  }

  expiredClaimOwnerIds(now: number): string[] {
    const rows = this.stateDb.raw.prepare(
      `SELECT DISTINCT claim_owner
       FROM scheduled_thread_actions
       WHERE ` + CLAIMED_SCHEDULED_ACTION + `
         AND claim_owner IS NOT NULL
         AND (claim_expires_at IS NULL OR claim_expires_at <= ?)`,
    ).all(now) as Array<{ claim_owner: string }>;
    return rows.map((row) => row.claim_owner);
  }

  recoverExpiredClaims(
    now: number,
    protectedOwnerIds: ReadonlySet<string> = new Set(),
  ): ScheduledThreadAction[] {
    const payloadReplacements: PayloadReplacement[] = [];
    const expiredClaim = { clearClaim: true, requireExpiredAt: now, payloadReplacements };
    const recover = this.stateDb.raw.transaction(() => {
      const rows = this.stateDb.raw.prepare(
        `SELECT action_id, claim_owner, status, backend, thread_id, queue_entry_id
         FROM scheduled_thread_actions
         WHERE ` + CLAIMED_SCHEDULED_ACTION + `
           AND (claim_owner IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= ?)`,
      ).all(now) as Array<{
        action_id: string;
        claim_owner: string | null;
        status: "dispatching" | "queued" | typeof NOTICE_DISPATCHING;
      } & Pick<ScheduledThreadActionRow, "backend" | "thread_id" | "queue_entry_id">>;
      return rows.flatMap((row) => {
        if (
          row.claim_owner
          && protectedOwnerIds.has(row.claim_owner)
        ) return [];
        // Quiet restart checkpointed this entry before it started. The
        // restart queue now owns it, including after the old lease expires.
        if (row.status === "queued" && row.queue_entry_id && this.readQueuedRestartReceipt(row.queue_entry_id, row)) {
          return [];
        }
        const current = this.get(row.action_id);
        const updated = current?.manualReleaseRequired && row.status === "queued"
          // A queued release is announced just before the queue starts it,
          // so the turn may have begun. Sending it again could run it twice.
          ? this.transition(
              row.action_id,
              ["queued"],
              {
                status: "failed",
                queueEntryId: undefined,
                errorMessage:
                  "PwrAgent stopped while this held action was being released. It was not sent again, because it may already have started. Check the thread before scheduling it again.",
              },
              now,
              expiredClaim,
            )
          : current?.manualReleaseRequired
          ? this.transition(
              row.action_id,
              ["dispatching", "queued"],
              { status: "held", queueEntryId: undefined },
              now,
              expiredClaim,
            )
          : current?.origin === "agent" && row.status === "queued"
            // The in-memory queue may have started this follow-up just before
            // the owner died. An agent's own wake is never admitted twice.
            ? this.transition(
                row.action_id,
                ["queued"],
                {
                  status: "failed",
                  queueEntryId: undefined,
                  errorMessage:
                    "PwrAgent stopped while this follow-up waited behind another turn. It was not sent again, because it may already have started. Check the thread before scheduling it again.",
                },
                now,
                expiredClaim,
              )
          : row.status !== "queued"
            ? this.transition(
                row.action_id,
                ["dispatching"],
                {
                  status: "failed",
                  errorMessage:
                    "The scheduler lease expired while this action was being dispatched. Check the thread before scheduling it again.",
                },
                now,
                expiredClaim,
              )
            : this.transition(
                row.action_id,
                ["queued"],
                { status: "scheduled", queueEntryId: undefined },
                now,
                expiredClaim,
              );
        return updated ? [updated] : [];
      });
    });
    let recovered: ScheduledThreadAction[];
    try {
      recovered = recover();
    } catch (error) {
      for (const { next } of payloadReplacements) this.payloadStore.delete(next);
      throw error;
    }
    for (const { previous } of payloadReplacements) {
      if (previous) this.payloadStore.delete(previous);
    }
    return recovered;
  }

  cleanupTerminalBefore(cutoff: number): void {
    const rows = this.stateDb.raw.prepare(
      `SELECT action_id, payload_ref
       FROM scheduled_thread_actions
       WHERE ` + TERMINAL_SCHEDULED_ACTION + ` AND updated_at < ?`,
    ).all(cutoff) as Array<{
      action_id: string;
      payload_ref: string | null;
    }>;
    const remove = this.stateDb.raw.prepare(
      `DELETE FROM scheduled_thread_actions
       WHERE action_id = ? AND payload_ref = ?
         AND ` + TERMINAL_SCHEDULED_ACTION,
    );
    for (const row of rows) {
      if (!row.payload_ref) continue;
      const result = remove.run(row.action_id, row.payload_ref);
      if (result.changes === 1) this.payloadStore.delete(row.payload_ref);
    }
  }

  private transition(
    id: string,
    expectedStatuses: readonly ScheduledThreadActionStatus[],
    patch: Partial<Pick<
      ScheduledThreadAction,
      | "errorMessage"
      | "holdCause"
      | "manualReleaseRequired"
      | "queueEntryId"
      | "status"
      | "turnId"
    >>,
    now: number,
    claim?: {
      claimOwner?: string;
      claimExpiresAt?: number;
      clearClaim?: boolean;
      /** With `clearClaim`: the owner whose queue holds a held action. */
      holder?: string;
      expectedOwner?: string;
      requireExpiredAt?: number;
      recoverReviewStep?: true;
      /** The caller deletes superseded files after its enclosing transaction commits. */
      payloadReplacements?: PayloadReplacement[];
    },
  ): ScheduledThreadAction | undefined {
    const current = this.get(id);
    if (!current || !expectedStatuses.includes(current.status)) return undefined;
    const updated: ScheduledThreadAction = { ...current, ...patch, updatedAt: now };
    const expectedStoredStatuses = new Set(
      expectedStatuses.flatMap((status) => [status, storedStatus(current.kind, status)]),
    );
    // Legacy cleanup checks age only when it scans, then deletes by id
    // and payload ref. Invalidate any ref it read while this notice was
    // still protected by the active-notice delete trigger.
    const endsNotice = current.kind === "notification"
      && (current.status === "scheduled" || current.status === "dispatching")
      && (updated.status === "started" || updated.status === "cancelled" || updated.status === "failed");
    // Persist the reason in the same transition. A repeated cancellation
    // cannot turn a deliberate discard into recovery after a restart.
    const recover = claim?.recoverReviewStep && updated.status === "cancelled" && updated.review?.continuation;
    if (recover && updated.review) updated.review = { ...updated.review, recoverOnCancel: true };
    const updatesPayload = patch.manualReleaseRequired !== undefined || endsNotice || recover;
    const previousPayloadRef = updatesPayload ? this.readPayloadRef(id) : undefined;
    const nextPayloadRef = updatesPayload
      ? this.payloadStore.write(id, payloadFromAction(updated))
      : undefined;
    const ownerClause = claim?.expectedOwner ? " AND claim_owner = ?" : "";
    const expiredClause = claim?.requireExpiredAt !== undefined
      ? " AND (claim_owner IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= ?)"
      : "";
    try {
      const result = this.stateDb.raw.prepare(
        `UPDATE scheduled_thread_actions
         SET status = ?, queue_entry_id = ?, turn_id = ?, error_message = ?,
             payload_ref = COALESCE(?, payload_ref), claim_owner = ?,
             claim_expires_at = ?, updated_at = ?
         WHERE action_id = ?
           AND status IN (` + [...expectedStoredStatuses].map(() => "?").join(", ") + `)
           ` + ownerClause + `` + expiredClause + ``,
      ).run(
        storedStatus(updated.kind, updated.status),
        updated.queueEntryId ?? null,
        updated.turnId ?? null,
        updated.errorMessage ?? null,
        nextPayloadRef ?? null,
        claim?.clearClaim
          ? claim.holder ?? null
          : claim?.claimOwner ?? this.readClaimOwner(id),
        claim?.clearClaim
          ? null
          : claim?.claimExpiresAt ?? this.readClaimExpiresAt(id),
        updated.updatedAt,
        id,
        ...expectedStoredStatuses,
        ...(claim?.expectedOwner ? [claim.expectedOwner] : []),
        ...(claim?.requireExpiredAt !== undefined ? [claim.requireExpiredAt] : []),
      );
      if (result.changes !== 1) {
        if (nextPayloadRef) this.payloadStore.delete(nextPayloadRef);
        return undefined;
      }
    } catch (error) {
      if (nextPayloadRef) this.payloadStore.delete(nextPayloadRef);
      throw error;
    }
    if (nextPayloadRef && claim?.payloadReplacements) {
      claim.payloadReplacements.push({ previous: previousPayloadRef, next: nextPayloadRef });
    } else if (previousPayloadRef) {
      this.payloadStore.delete(previousPayloadRef);
    }
    return updated;
  }

  private write(action: ScheduledThreadAction): void {
    const payloadRef = this.payloadStore.write(action.id, payloadFromAction(action));
    const columns = this.hasLegacyPayloadColumn
      ? `${ROW_COLUMNS}, payload`
      : ROW_COLUMNS;
    const placeholders = this.hasLegacyPayloadColumn
      ? "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?"
      : "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?";
    try {
      this.stateDb.raw.prepare(
        `INSERT INTO scheduled_thread_actions(` + columns + `) VALUES (` + placeholders + `)`,
      ).run(
        action.id,
        action.backend,
        action.threadId,
        action.kind,
        action.origin,
        storedStatus(action.kind, action.status),
        action.scheduledFor,
        action.queueEntryId ?? null,
        action.turnId ?? null,
        action.errorMessage ?? null,
        payloadRef,
        null,
        null,
        action.createdAt,
        action.updatedAt,
        ...(this.hasLegacyPayloadColumn ? ["{}"] : []),
      );
    } catch (error) {
      this.payloadStore.delete(payloadRef);
      throw error;
    }
  }

  private actionFromRow(
    row: ScheduledThreadActionRow,
    maxBytes?: number,
    payload?: ScheduledThreadActionPayload,
  ): ScheduledThreadAction {
    if (!row.payload_ref) {
      throw new Error(`Scheduled action ${row.action_id} has no payload reference.`);
    }
    return {
      ...(payload ?? this.payloadStore.read(row.payload_ref, maxBytes)),
      id: row.action_id,
      backend: row.backend,
      threadId: row.thread_id,
      kind: row.kind,
      origin: row.origin,
      status: publicStatus(row.status),
      scheduledFor: row.scheduled_for,
      queueEntryId: row.queue_entry_id ?? undefined,
      turnId: row.turn_id ?? undefined,
      errorMessage: row.error_message ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private readPayloadRef(id: string): string {
    const row = this.stateDb.raw.prepare(
      "SELECT payload_ref FROM scheduled_thread_actions WHERE action_id = ?",
    ).get(id) as { payload_ref: string | null } | undefined;
    if (!row?.payload_ref) throw new Error("Scheduled action payload not found.");
    return row.payload_ref;
  }

  private readClaimOwner(id: string): string | null {
    return (this.stateDb.raw.prepare(
      "SELECT claim_owner FROM scheduled_thread_actions WHERE action_id = ?",
    ).get(id) as { claim_owner: string | null } | undefined)?.claim_owner ?? null;
  }

  private readClaimExpiresAt(id: string): number | null {
    return (this.stateDb.raw.prepare(
      "SELECT claim_expires_at FROM scheduled_thread_actions WHERE action_id = ?",
    ).get(id) as { claim_expires_at: number | null } | undefined)
      ?.claim_expires_at ?? null;
  }

  private migrateLegacyPayloads(): void {
    if (!this.hasLegacyPayloadColumn) return;
    const rows = this.stateDb.raw.prepare(
      `SELECT action_id, payload_ref, payload
       FROM scheduled_thread_actions`,
    ).all() as Array<{
      action_id: string;
      payload_ref: string | null;
      payload: string;
    }>;
    for (const row of rows) {
      if (row.payload_ref) {
        if (row.payload !== "{}") {
          this.stateDb.raw.prepare(
            "UPDATE scheduled_thread_actions SET payload = '{}' WHERE action_id = ?",
          ).run(row.action_id);
        }
        continue;
      }
      const legacy = JSON.parse(row.payload) as ScheduledThreadAction;
      const payloadRef = this.payloadStore.write(
        row.action_id,
        payloadFromAction(legacy),
      );
      try {
        const migrated = this.stateDb.raw.prepare(
          `UPDATE scheduled_thread_actions
           SET payload_ref = ?, turn_id = ?, error_message = ?, payload = '{}'
           WHERE action_id = ? AND payload_ref IS NULL`,
        ).run(
          payloadRef,
          legacy.turnId ?? null,
          legacy.errorMessage ?? null,
          row.action_id,
        );
        if (migrated.changes !== 1) this.payloadStore.delete(payloadRef);
      } catch (error) {
        this.payloadStore.delete(payloadRef);
        throw error;
      }
    }
  }
}

function payloadFromAction(
  action: ScheduledThreadAction,
): ScheduledThreadActionPayload {
  return {
    displayText: action.displayText,
    imageAttachments: action.imageAttachments,
    fileAttachments: action.fileAttachments,
    manualReleaseRequired: action.manualReleaseRequired,
    holdCause: action.holdCause,
    turn: action.turn,
    review: action.review,
    notification: action.notification,
  };
}
