import type Database from "better-sqlite3";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { isThreadLockRefusal } from "@pwragent/shared/thread-lock";
import { isPwrAgentUpdateVersion } from "@pwragent/shared/contracts/app-tools";
import {
  type AppServerBackendKind,
  type AppServerThreadMessageOrigin,
  type AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import { QUOTA_HOLD_REASON, type ThreadTurnQueueEntry } from "@pwragent/owner-core/thread-turn-queue";
import { scheduledActionIdFromTurnQueueEntry } from "@pwragent/owner-core/scheduled-thread-action-storage";
import { storageProcessAlive } from "./storage-maintenance";

/**
 * What a quiet restart carries to the next launch: a continuation for each
 * turn it stopped, and each message that was waiting in a thread's queue.
 * A row is written before the quit interrupts anything and deleted when its
 * entry starts or is discarded, so a second restart before then brings it
 * back again rather than losing it.
 */
export { RESTART_CONTINUATION_SCHEMA } from "@pwragent/sqlite-storage/state-schema";

/** Queue settings a saved queued message keeps across the restart. */
export type StoredRestartQueuedFields = Partial<Pick<ThreadTurnQueueEntry,
  | "origin" | "turnInputSource" | "delivery" | "operatorEdited" | "verifiedAttachments" | "agentMessages" | "agentMessageOrigins" | "executionMode"
  | "approvalPolicy" | "sandbox" | "model" | "collaborationMode" | "serviceTier"
  | "reasoningEffort" | "fastMode" | "reviewFix" | "automationRunId" | "automationName" | "title"
>> & {
  /** Paused, or held for the operator: it comes back paused, never sent. */
  paused?: true;
  /**
   * Its place among the queued messages saved together. Restore follows
   * it, so messages queued in the same millisecond, or reordered by the
   * operator, come back in the order they waited.
   */
  position?: number;
};

export type StoredRestartContinuation = {
  id: string;
  backend: AppServerBackendKind;
  threadId: string;
  messageOrigin?: AppServerThreadMessageOrigin;
  input: AppServerTurnInputItem[];
  createdAt: number;
  /** The turn the restart interrupts. Its contact is read when the continuation starts. */
  continuesTurnId?: string;
  /** Absent: the thread's continuation. `queued`: a message from its queue. */
  kind?: "queued";
  /** This checkpoint owns a released scheduled turn or an explicit pause. */
  ownsScheduledTurn?: true;
  queued?: StoredRestartQueuedFields;
  upgradeVerification?: { operationId: string; expectedVersion: string; previousRuntimeId: string; cancelled?: true };
};

type Row = {
  entry_id: string;
  owner_instance_id: string;
  owner_pid: number;
  payload: string;
};

function parseContinuation(row: Row): StoredRestartContinuation | undefined {
  try {
    const value = JSON.parse(row.payload) as Partial<StoredRestartContinuation>;
    if (
      value.id !== row.entry_id
      || typeof value.backend !== "string" || !isAppServerBackendKind(value.backend)
      || typeof value.threadId !== "string" || !value.threadId
      || !Array.isArray(value.input)
      || typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)
      || (value.continuesTurnId !== undefined && typeof value.continuesTurnId !== "string")
      || (value.kind !== undefined && value.kind !== "queued")
      || (value.queued !== undefined && (typeof value.queued !== "object" || value.queued === null))
    ) {
      return undefined;
    }
    const verification = value.upgradeVerification;
    if (verification !== undefined && (typeof verification !== "object" || verification === null
      || typeof verification.operationId !== "string" || !verification.operationId || verification.operationId.length > 128
      || !isPwrAgentUpdateVersion(verification.expectedVersion)
      || typeof verification.previousRuntimeId !== "string" || !verification.previousRuntimeId || verification.previousRuntimeId.length > 128
      || (verification.cancelled !== undefined && verification.cancelled !== true))) {
      // Invalid optional metadata must never discard accepted input.
      delete value.upgradeVerification;
    }
    return value as StoredRestartContinuation;
  } catch {
    return undefined;
  }
}

/**
 * One commit for each quiet restart, one per continuation that starts or is
 * discarded, and one startup claim. Nothing runs on a timer or per turn.
 */
export class RestartContinuationStore {
  constructor(private readonly db: Database.Database, private readonly options: {
    processId?: number;
    processAlive?: (pid: number) => boolean;
  } = {}) {}

  /**
   * Records what one quiet restart carries, in one commit. A thread that
   * already has a stored continuation keeps it and gets no second one. A
   * queued message replaces its earlier copy when it changed, so the latest
   * edit wins and an unchanged one costs no write.
   * Returns the continuations written.
   */
  saveAll(
    instanceId: string,
    continuations: readonly StoredRestartContinuation[],
  ): StoredRestartContinuation[] {
    if (continuations.length === 0) return [];
    return this.db.transaction(() => {
      const rows = this.db.prepare(
        "SELECT entry_id, payload FROM restart_continuations",
      ).all() as Array<{ entry_id: string; payload: string }>;
      const payloads = new Map(rows.map((row) => [row.entry_id, row.payload]));
      const existing = new Set(rows.flatMap((row) => {
        try {
          const value = JSON.parse(row.payload) as Partial<StoredRestartContinuation>;
          return value.kind === undefined
            && typeof value.backend === "string" && typeof value.threadId === "string"
            ? [`${value.backend}:${value.threadId}`] : [];
        } catch {
          return [];
        }
      }));
      const insert = this.db.prepare(
        "INSERT INTO restart_continuations(entry_id, owner_instance_id, owner_pid, created_at, payload) VALUES (?, ?, ?, ?, ?) ON CONFLICT(entry_id) DO NOTHING",
      );
      const upsert = this.db.prepare(
        "INSERT INTO restart_continuations(entry_id, owner_instance_id, owner_pid, created_at, payload) VALUES (?, ?, ?, ?, ?) ON CONFLICT(entry_id) DO UPDATE SET payload = excluded.payload",
      );
      const saved: StoredRestartContinuation[] = [];
      for (const continuation of continuations) {
        if (continuation.kind === "queued") {
          const payload = JSON.stringify(continuation);
          // A message saved unchanged by an earlier pass costs no write.
          if (payloads.get(continuation.id) === payload) continue;
          upsert.run(
            continuation.id,
            instanceId,
            this.options.processId ?? process.pid,
            continuation.createdAt,
            payload,
          );
          continue;
        }
        const thread = `${continuation.backend}:${continuation.threadId}`;
        if (existing.has(thread)) continue;
        existing.add(thread);
        insert.run(
          continuation.id,
          instanceId,
          this.options.processId ?? process.pid,
          continuation.createdAt,
          JSON.stringify(continuation),
        );
        saved.push(continuation);
      }
      return saved;
    }).immediate();
  }

  // Read all profile owners without claiming or modifying their queue.
  *inboxInputs(): Iterable<{ input: AppServerTurnInputItem[] }> {
    const rows = this.db.prepare(
      "SELECT entry_id, owner_instance_id, owner_pid, payload FROM restart_continuations WHERE instr(payload, 'thread-inbox') > 0",
    );
    for (const row of rows.iterate()) {
      const entry = parseContinuation(row as Row);
      if (entry) yield entry;
    }
  }

  /** A replacement of a restored message inherits its saved FIFO slot. */
  replaceQueued(instanceId: string, oldId: string, replacement: StoredRestartContinuation): void {
    const result = this.db.prepare(
      "UPDATE restart_continuations SET entry_id = ?, created_at = ?, payload = ? WHERE entry_id = ? AND owner_instance_id = ?",
    ).run(replacement.id, replacement.createdAt, JSON.stringify(replacement), oldId, instanceId);
    if (result.changes !== 1) throw new Error("The queued message no longer belongs to this owner.");
  }

  /** Retire a recipient selection together, before removing any live member. */
  removeQueued(instanceId: string, ids: readonly string[]): void {
    const remove = this.db.prepare("DELETE FROM restart_continuations WHERE entry_id = ? AND owner_instance_id = ?");
    this.db.transaction(() => {
      for (const id of ids) {
        if (remove.run(id, instanceId).changes !== 1) throw new Error("The queued message no longer belongs to this owner.");
      }
    })();
  }

  remove(entryId: string): void {
    this.db.prepare("DELETE FROM restart_continuations WHERE entry_id = ?").run(entryId);
  }

  /**
   * Takes over the rows of instances that have exited, oldest first. Rows of
   * a live sibling instance on the same profile stay with it, so a
   * continuation is never sent twice. A row that no longer parses is dropped.
   */
  claimOrphaned(instanceId: string, liveOwners: () => readonly string[]): StoredRestartContinuation[] {
    const candidates = () => {
      const live = new Set([...liveOwners(), instanceId]);
      const alive = this.options.processAlive ?? storageProcessAlive;
      return (this.db.prepare(
        "SELECT entry_id, owner_instance_id, owner_pid, payload FROM restart_continuations ORDER BY created_at, entry_id",
      ).all() as Row[])
        .filter((row) => !live.has(row.owner_instance_id) && !alive(row.owner_pid));
    };
    if (candidates().length === 0) return [];
    return this.db.transaction(() => {
      const claimed: StoredRestartContinuation[] = [];
      const claim = this.db.prepare(
        "UPDATE restart_continuations SET owner_instance_id = ?, owner_pid = ? WHERE entry_id = ?",
      );
      const drop = this.db.prepare("DELETE FROM restart_continuations WHERE entry_id = ?");
      for (const row of candidates()) {
        const continuation = parseContinuation(row);
        if (!continuation || this.isObsoleteScheduledReceipt(continuation)) {
          drop.run(row.entry_id);
          continue;
        }
        claim.run(instanceId, this.options.processId ?? process.pid, row.entry_id);
        claimed.push(continuation);
      }
      return claimed;
    }).immediate();
  }

  private isObsoleteScheduledReceipt(continuation: StoredRestartContinuation): boolean {
    if (continuation.kind !== "queued") return false;
    const id = scheduledActionIdFromTurnQueueEntry(continuation.id);
    if (!id) return false;
    // Read only SQLite metadata. A damaged scheduled payload should not
    // stop another thread's continuation from being claimed.
    const action = this.db.prepare(
      "SELECT status, error_message FROM scheduled_thread_actions WHERE action_id = ? AND backend = ? AND thread_id = ? AND kind = 'turn'",
    ).get(id, continuation.backend, continuation.threadId) as { status: string; error_message: string | null } | undefined;
    if (action?.status === "queued") return false;
    if (action?.status !== "held") return true;
    // Older checkpoints represented a held action as a paused queue row.
    // The scheduler still owns that hold when Retry admits it again.
    return continuation.ownsScheduledTurn !== true
      && action.error_message !== null
      && (action.error_message === QUOTA_HOLD_REASON || isThreadLockRefusal(action.error_message));
  }
}
