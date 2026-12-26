import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { CodexAsyncQuestion } from "@pwragent/shared/codex-async-questions";
import type {
  OperatorAsyncQuestion,
  ListOperatorRequestsRequest,
} from "@pwragent/shared/contracts/operator-requests";
import { normalizeCodexAsyncQuestions } from "@pwragent/shared/codex-async-questions";
import type { AsyncQuestionStatus, OperatorRequestStorage } from "@pwragent/owner-core/operator-request-storage";
import type { StateDb } from "./state-db.js";

type AsyncQuestionRow = {
  backend: AppServerBackendKind;
  thread_id: string;
  message_id: string;
  questions_json: string;
  created_at: number;
};

/** Resolved questions and seen marks older than this are pruned at start. */
export const OPERATOR_REQUEST_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const OPERATOR_DEPENDENCY_REQUEST_SEEN_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * An open question is a pending operator request, the same class of record as
 * a pending approval, so its text is kept while it is open. Closing it blanks
 * the text: a closed row keeps only the identity and times, never history.
 *
 * Each mutation is one implicit transaction, except a batch of seen marks,
 * which is one explicit transaction: one commit per question that arrives,
 * per reply or dismissal, and per batch of items that came on screen.
 */
export class OperatorRequestStore implements OperatorRequestStorage {
  constructor(private readonly stateDb: StateDb) {}

  /** Records an open question. A message already recorded keeps its row. */
  insertQuestion(record: {
    backend: AppServerBackendKind;
    threadId: string;
    messageId: string;
    questions: CodexAsyncQuestion[];
    now: number;
  }): boolean {
    const result = this.stateDb.raw
      .prepare(
        `INSERT OR IGNORE INTO operator_async_questions (
          backend, thread_id, message_id, questions_json, status, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, 'open', ?, NULL)`,
      )
      .run(
        record.backend,
        record.threadId,
        record.messageId,
        JSON.stringify(record.questions),
        record.now,
      );
    return result.changes > 0;
  }

  /** Closes open questions on one thread; true when a row changed. */
  resolveQuestions(params: {
    backend: AppServerBackendKind;
    threadId: string;
    messageIds: readonly string[];
    status: Exclude<AsyncQuestionStatus, "open">;
    now: number;
  }): boolean {
    if (params.messageIds.length === 0) return false;
    const placeholders = params.messageIds.map(() => "?").join(", ");
    const result = this.stateDb.raw
      .prepare(
        `UPDATE operator_async_questions
          SET status = ?, resolved_at = ?, questions_json = '[]'
          WHERE backend = ? AND thread_id = ? AND status = 'open'
            AND message_id IN (` + placeholders + ")",
      )
      .run(params.status, params.now, params.backend, params.threadId, ...params.messageIds);
    return result.changes > 0;
  }

  /** Closes every open question on a thread, as when it is archived. */
  dismissQuestionsForThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
    now: number;
  }): boolean {
    const result = this.stateDb.raw
      .prepare(
        `UPDATE operator_async_questions
          SET status = 'dismissed', resolved_at = ?, questions_json = '[]'
          WHERE backend = ? AND thread_id = ? AND status = 'open'`,
      )
      .run(params.now, params.backend, params.threadId);
    return result.changes > 0;
  }

  dismissQuestion(params: { backend: AppServerBackendKind; threadId: string; messageId: string; now: number }): boolean {
    const open = this.stateDb.raw.prepare(
      `SELECT 1 FROM operator_async_questions
        WHERE backend = ? AND thread_id = ? AND message_id = ? AND status = 'open'`,
    ).get(params.backend, params.threadId, params.messageId);
    // Duplicate RPCs and clicks avoid even a zero-row write transaction.
    if (!open) return false;
    return this.resolveQuestions({ ...params, messageIds: [params.messageId], status: "dismissed" });
  }

  listOpenQuestions(filter: ListOperatorRequestsRequest = {}): OperatorAsyncQuestion[] {
    const scope = threadScopePredicates(filter);
    // Without statistics, SQLite can prefer walking the entire creation-order
    // index over sorting the questions from a single thread.
    const index = filter.threadId == null ? "" : " INDEXED BY idx_operator_open_questions_thread";
    const rows = this.stateDb.raw
      .prepare(
        `SELECT backend, thread_id, message_id, questions_json, created_at
          FROM operator_async_questions` + index + " WHERE status = 'open'"
          + scope + " ORDER BY created_at DESC, rowid DESC",
      )
      .all(filter) as AsyncQuestionRow[];
    return rows.flatMap((row) => {
      const questions = parseQuestions(row.questions_json);
      return questions
        ? [{
            backend: row.backend,
            threadId: row.thread_id,
            messageId: row.message_id,
            questions,
            createdAt: row.created_at,
          }]
        : [];
    });
  }

  listDismissedQuestionMessageIds(params: { backend: AppServerBackendKind; threadId: string }): string[] {
    return (this.stateDb.raw.prepare(
      `SELECT message_id FROM operator_async_questions
        WHERE backend = ? AND thread_id = ? AND status = 'dismissed'`,
    ).all(params.backend, params.threadId) as Array<{ message_id: string }>)
      .map((row) => row.message_id);
  }

  listSeenKeys(keys?: readonly string[]): string[] {
    if (keys === undefined) {
      return this.stateDb.raw.prepare("SELECT item_key FROM operator_seen_items").pluck().all() as string[];
    }
    if (keys.length === 0) return [];
    // One parameter also covers a backend with more cards than SQLite's variable limit.
    return this.stateDb.raw.prepare(`SELECT item_key FROM operator_seen_items
      WHERE item_key IN (SELECT value FROM json_each(?))
      ORDER BY item_key`).pluck().all(JSON.stringify(keys)) as string[];
  }

  /** Item keys for owner-local to-dos and reviews, including completed cards. */
  listTodoItemKeys(filter: ListOperatorRequestsRequest): string[] {
    const scope = threadScopePredicates(filter);
    return this.stateDb.raw.prepare(
      "SELECT 'todo:' || todo_id FROM thread_todos WHERE 1" + scope
      + " UNION ALL SELECT 'todo:review:' || review_id FROM thread_reviews WHERE 1" + scope,
    ).pluck().all(filter) as string[];
  }

  /** Marks items seen in one commit; returns how many were new. */
  markSeen(keys: readonly string[], now: number): number {
    if (keys.length === 0) return 0;
    const exists = this.stateDb.raw.prepare("SELECT 1 FROM operator_seen_items WHERE item_key = ?");
    const fresh = [...new Set(keys)].filter((key) => !exists.get(key));
    // Several viewers can mark the same item. Avoid even an empty write
    // transaction on retries; INSERT OR IGNORE still handles concurrent writers.
    if (fresh.length === 0) return 0;
    const insert = this.stateDb.raw.prepare(
      "INSERT OR IGNORE INTO operator_seen_items (item_key, seen_at) VALUES (?, ?)",
    );
    return this.stateDb.raw.transaction(() => {
      let added = 0;
      for (const key of fresh) {
        added += insert.run(key, now).changes;
      }
      return added;
    })();
  }

  /**
   * Drops resolved questions and seen marks past retention. A seen mark
   * outlives its item by design: the item list never names closed items, so
   * an old mark for a closed one is harmless until it ages out. A mark for an
   * item still open is kept however old, or a month-old card would read as
   * new. Server requests do not outlive the process, so theirs always go.
   */
  prune(now: number): void {
    const cutoff = now - OPERATOR_REQUEST_RETENTION_MS;
    // Nothing here says whether a Continue After request still stands: its
    // wait can live on a peer. Its mark (operatorDependencyRequestItemKey)
    // is kept long past any wait instead.
    const requestCutoff = now - OPERATOR_DEPENDENCY_REQUEST_SEEN_RETENTION_MS;
    // The keys built here are operatorQuestionItemKey and operatorTodoItemKey,
    // including the review:<id> cards projected by threadReviewTodo.
    const staleSeen = `FROM operator_seen_items
      WHERE seen_at < ?
        AND (item_key NOT LIKE 'dependency-request:%' OR seen_at < ?)
        AND item_key NOT IN (
          SELECT 'question:' || backend || ':' || thread_id || ':' || message_id
            FROM operator_async_questions WHERE status = 'open'
        )
        AND item_key NOT IN (
          SELECT 'todo:' || todo_id FROM thread_todos WHERE status = 'open'
        )
        AND item_key NOT IN (
          SELECT 'todo:review:' || review_id FROM thread_reviews WHERE status = 'open'
        )`;
    const stale = this.stateDb.raw
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM operator_async_questions
            WHERE status != 'open' AND resolved_at < ?) AS questions,
          (SELECT COUNT(*) ` + staleSeen + ") AS seen",
      )
      .get(cutoff, cutoff, requestCutoff) as { questions: number; seen: number };
    // A clean start writes nothing.
    if (stale.questions === 0 && stale.seen === 0) return;
    this.stateDb.raw.transaction(() => {
      this.stateDb.raw
        .prepare(
          "DELETE FROM operator_async_questions WHERE status != 'open' AND resolved_at < ?",
        )
        .run(cutoff);
      this.stateDb.raw
        .prepare("DELETE " + staleSeen)
        .run(cutoff, requestCutoff);
    })();
  }
}

function threadScopePredicates(filter: ListOperatorRequestsRequest): string {
  return (filter.backend == null ? "" : " AND backend = @backend")
    + (filter.threadId == null ? "" : " AND thread_id = @threadId");
}

function parseQuestions(json: string): CodexAsyncQuestion[] | undefined {
  try {
    return normalizeCodexAsyncQuestions(JSON.parse(json));
  } catch {
    return undefined;
  }
}
