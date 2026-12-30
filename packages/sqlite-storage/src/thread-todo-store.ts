import { repeatKey } from "@pwragent/owner-core/dreaming-corrections";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { dreamingScopeFields, isDreamingBuilderKey, type DreamingActor } from "@pwragent/shared/automation-savings";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DIRECTOR_TODO_OWNER_PREFIX } from "@pwragent/shared/contracts/thread-todos";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ThreadTodo,
  ThreadTodoAction,
  ThreadTodoItem,
  ThreadTodoKind,
  ThreadTodoMergeMethod,
  ThreadTodoModelSettings,
  ThreadTodoProject,
  ThreadTodoStatus,
} from "@pwragent/shared/contracts/thread-todos";
import {
  isThreadTodoMergeMethod,
  isThreadTodoStatus,
  sameThreadTodoModelSettings,
} from "@pwragent/shared/contracts/thread-todos";
import { recordModelSettingsRecent } from "./model-settings-recents-store";
import type {
  InsertThreadTodoRecord,
  ReplaceThreadTodoContentRecord,
  ThreadTodoResult,
  ThreadTodoStorage,
} from "@pwragent/owner-core/thread-todo-storage";
import type { StateDb } from "./state-db.js";

type BuilderReceipt = {
  digest: string;
  source: string;
  slug: string;
  projectKey: string | null;
  baseline?: Pick<import("@pwragent/shared/automation-savings").DreamingEvaluation,
    "metric" | "before" | "beforeRuns" | "beforeSuccessPct">;
  claimed?: boolean;
  tracked?: boolean;
};

// The to-do owns the displayed text. Keep only an integrity check and
// measurement identity. Status, result and timestamps change on dispatch.
function builderDigest(todo: ThreadTodo) {
  const { id, key, backend, threadId, title, detail, action, items, cwd, sourceProject, targetProject } = todo;
  return createHash("sha256").update(JSON.stringify([
    id, key, backend, threadId, title, detail, action, items, cwd, sourceProject, targetProject,
  ])).digest("hex");
}

type ThreadTodoRow = {
  todo_id: string;
  backend: AppServerBackendKind;
  thread_id: string;
  todo_key: string | null;
  kind: ThreadTodoKind;
  status: string;
  title: string;
  detail: string | null;
  action_json: string | null;
  cwd: string | null;
  result_json: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
  source_project_json: string | null;
  target_project_json: string | null;
  items_json: string | null;
  dependency_id: string | null;
};

/**
 * Each mutation is a single statement in its own implicit transaction: one
 * commit per tool call or operator click. Nothing here runs per turn, per
 * streamed event or on a timer. A read-modify-write, such as ticking one
 * step of a checklist, runs inside `transaction`, which is still one commit.
 */
export class ThreadTodoStore implements ThreadTodoStorage {
  constructor(private readonly stateDb: StateDb) {}

  /**
   * Runs `work` in one IMMEDIATE transaction: the write lock is taken before
   * the read, so another window or instance sharing the profile cannot tick
   * a step between this read and this write. One commit.
   */
  transaction<T>(work: () => T): T {
    return this.stateDb.raw.transaction(work).immediate();
  }

  registerBuilder(actor: { backend: AppServerBackendKind; threadId: string }, card: Record<string, unknown>, input: unknown) {
    return this.transaction(() => {
      const key = String(card.key);
      const todo = this.findOpenByKey({ backend: actor.backend, threadId: actor.threadId, key });
      const { source, slug, projectKey, baseline } = input as BuilderReceipt;
      if (!todo || todo.title !== card.title || todo.detail !== card.detail || todo.items?.length
        || !isDeepStrictEqual(todo.action, card.action) || (todo.targetProject ?? todo.sourceProject)?.key !== card.project
        || projectKey !== null && projectKey !== card.project
        || typeof source !== "string" || typeof slug !== "string" || !isDreamingBuilderKey(key)) {
        throw new Error("Dreaming destination or proposal changed");
      }
      const receipt: BuilderReceipt = { digest: builderDigest(todo), source, slug, projectKey, baseline };
      const existing = this.stateDb.getMeta(key);
      if (!existing) this.stateDb.setMeta(key, JSON.stringify(receipt));
      else if (existing !== JSON.stringify(receipt)) throw new Error("Dreaming proposal already registered");
    });
  }

  builderReceipt(todo: ThreadTodo): BuilderReceipt | undefined {
    if (!isDreamingBuilderKey(todo.key)) return;
    const stored = this.stateDb.getMeta(todo.key);
    if (!stored) return;
    return verifiedReceipt(todo, stored);
  }

  // Read the card and its receipt in one snapshot. Project only the verified
  // public fields in the caller, without a lookup per proposal or start.
  verifiedBuilders(keys?: string[]) {
    if (keys && !keys.length) return [];
    const rows = (keys
      ? this.stateDb.raw.prepare(`SELECT t.todo_id, t.backend, t.thread_id, t.todo_key, t.kind, t.status, t.title, t.detail,
          t.action_json, t.cwd, t.result_json, NULL AS error, t.created_at, t.updated_at, t.resolved_at,
          t.source_project_json, t.target_project_json, t.items_json, t.dependency_id, m.value AS receipt
          FROM thread_todos t JOIN meta m ON m.key = t.todo_key
          WHERE t.todo_key GLOB 'dream-build-*' AND t.todo_key IN (SELECT value FROM json_each(?))
          ORDER BY t.updated_at ASC`).all(JSON.stringify(keys))
      : this.stateDb.raw.prepare(`SELECT t.todo_id, t.backend, t.thread_id, t.todo_key, t.kind, t.status, t.title, t.detail,
          t.action_json, t.cwd, t.result_json, NULL AS error, t.created_at, t.updated_at, t.resolved_at,
          t.source_project_json, t.target_project_json, t.items_json, t.dependency_id, m.value AS receipt
          FROM thread_todos t JOIN meta m ON m.key = t.todo_key
          WHERE t.todo_key GLOB 'dream-build-*' AND t.status = 'done'
          AND json_valid(t.result_json) AND json_valid(m.value)
          AND json_type(t.result_json, '$.startedThread') = 'object'
          AND json_extract(t.result_json, '$.startedThread.setupFailure') IS NULL
          AND json_extract(m.value, '$.claimed') = 1 AND json_extract(m.value, '$.tracked') IS NULL
          ORDER BY t.updated_at DESC LIMIT 32`).all()) as (ThreadTodoRow & { receipt: string })[];
    return rows.flatMap(row => {
      const todo = rowToThreadTodo(row);
      const receipt = verifiedReceipt(todo, row.receipt);
      if (!receipt) return [];
      return [{ todo, receipt }];
    });
  }

  claimDreamingBuilder(todo: ThreadTodo) {
    return this.transaction(() => {
      const current = this.get(todo.id);
      const receipt = this.builderReceipt(todo);
      if (!current || current.status !== "open" || !receipt || receipt.claimed
        || current.updatedAt !== todo.updatedAt || receipt.digest !== builderDigest(current)) return false;
      // A lost launch acknowledgement must never permit a second start.
      this.stateDb.setMeta(todo.key!, JSON.stringify({ ...receipt, claimed: true }));
      return true;
    });
  }

  // Each generation points at the same root. Never let an older decision
  // change out from under its successor, even after a second adoption.
  hasDreamingSuccessor(todo: ThreadTodo) {
    if (!todo.key || todo.resolvedAt === undefined) return false;
    const row = this.stateDb.raw.prepare(`SELECT json_extract(dreaming_review_json, '$.root') AS root
      FROM thread_todos WHERE todo_id = ?`).get(todo.id) as { root?: string };
    const root = row.root ?? todo.key;
    const key = repeatKey(root, todo.id, todo.resolvedAt);
    // A matching user-supplied key alone cannot lock an adoption. Older
    // deliveries without a receipt still have the generation pointer.
    return !!this.stateDb.raw.prepare(`SELECT 1 FROM thread_todos
      WHERE todo_key GLOB 'correction-*' AND todo_key = ? AND action_json IS NULL
        AND (json_extract(dreaming_review_json, '$.root') = ?
          OR todo_id = (SELECT json_extract(value, '$.id') FROM meta WHERE key = ?))
      LIMIT 1`).get(key, root, "dreaming.repeat." + root);
  }

  private reviewReceipt(record: InsertThreadTodoRecord) {
    const delivery = record.dreamingReview;
    if (!delivery) return null;
    const latest = JSON.parse(this.stateDb.getMeta("dreaming.latest") ?? "null") as {
      id: string; actor: DreamingActor; scope?: unknown;
    } | null;
    const scope = dreamingScopeFields(latest?.scope);
    if (!latest || latest.id !== delivery.runId || !scope || scope.targetProjectKey || record.action
      || latest.actor.backend !== record.backend || latest.actor.threadId !== record.threadId) {
      throw new Error("Dreaming review owner or scope changed.");
    }
    return JSON.stringify({
      scope: scope.projectKey ?? "", projectKey: delivery.projectKey ?? scope.projectKey,
      backend: record.backend, threadId: record.threadId, key: record.key,
      root: delivery.root, citations: delivery.citations,
    });
  }

  insert(record: InsertThreadTodoRecord): ThreadTodo {
    this.stateDb.raw
      .prepare(
        `INSERT INTO thread_todos (
          todo_id, backend, thread_id, todo_key, kind, status, title, detail,
          action_json, cwd, result_json, error, created_at, updated_at, resolved_at,
          source_project_json, target_project_json, items_json, dependency_id, dreaming_review_json
        ) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.backend,
        record.threadId,
        record.key ?? null,
        record.kind,
        record.title,
        record.detail ?? null,
        record.action ? JSON.stringify(record.action) : null,
        record.cwd ?? null,
        record.now,
        record.now,
        projectJson(record.sourceProject),
        projectJson(record.targetProject),
        itemsJson(record.items),
        record.dependencyId ?? null,
        this.reviewReceipt(record),
      );
    return this.require(record.id);
  }

  // `updated_at` is the card's revision: a caller sends back the one it saw.
  // Every change moves it forward, even within a millisecond of the last one
  // or after the clock steps back, so an older revision never matches again.

  /**
   * A re-raised key: new content, same card, previous error cleared. The
   * target is replaced, since the thread may have retargeted the card; the
   * source keeps its first value when this call could not resolve one.
   */
  replaceContent(record: ReplaceThreadTodoContentRecord): ThreadTodo {
    this.stateDb.raw
      .prepare(
        `UPDATE thread_todos
            SET kind = ?, title = ?, detail = ?, items_json = ?, action_json = ?,
                cwd = COALESCE(?, cwd),
                source_project_json = COALESCE(?, source_project_json),
                target_project_json = ?,
                error = NULL, updated_at = MAX(?, updated_at + 1)
          WHERE todo_id = ?`,
      )
      .run(
        record.kind,
        record.title,
        record.detail ?? null,
        itemsJson(record.items),
        record.action ? JSON.stringify(record.action) : null,
        record.cwd ?? null,
        projectJson(record.sourceProject),
        projectJson(record.targetProject),
        record.now,
        record.id,
      );
    return this.require(record.id);
  }

  setStatus(params: {
    id: string;
    status: ThreadTodoStatus;
    now: number;
    result?: ThreadTodoResult;
  }): ThreadTodo {
    const resolvedAt = params.status === "open" ? null : params.now;
    this.stateDb.raw
      .prepare(
        `UPDATE thread_todos
            SET status = ?, resolved_at = ?, updated_at = MAX(?, updated_at + 1),
                result_json = CASE WHEN ? = 'open' THEN NULL
                                   ELSE COALESCE(?, result_json) END,
                error = CASE WHEN ? = 'open' THEN error ELSE NULL END
          WHERE todo_id = ?`,
      )
      .run(
        params.status,
        resolvedAt,
        params.now,
        params.status,
        params.result ? JSON.stringify(params.result) : null,
        params.status,
        params.id,
      );
    return this.require(params.id);
  }

  /** A tick or untick: the list is rewritten, nothing else on the card. */
  setItems(params: { id: string; items: ThreadTodoItem[]; now: number }): ThreadTodo {
    this.stateDb.raw
      .prepare(
        `UPDATE thread_todos SET items_json = ?, updated_at = MAX(?, updated_at + 1) WHERE todo_id = ?`,
      )
      .run(itemsJson(params.items), params.now, params.id);
    return this.require(params.id);
  }

  setError(params: { id: string; error: string; now: number }): ThreadTodo {
    this.stateDb.raw
      .prepare(
        `UPDATE thread_todos SET error = ?, updated_at = MAX(?, updated_at + 1) WHERE todo_id = ?`,
      )
      .run(params.error, params.now, params.id);
    return this.require(params.id);
  }

  get(id: string): ThreadTodo | undefined {
    const row = this.stateDb.raw
      .prepare(`SELECT 
  todo_id, backend, thread_id, todo_key, kind, status, title, detail,
  action_json, cwd, result_json, error, created_at, updated_at, resolved_at,
  source_project_json, target_project_json, items_json, dependency_id
 FROM thread_todos WHERE todo_id = ?`)
      .get(id) as ThreadTodoRow | undefined;
    return row ? rowToThreadTodo(row) : undefined;
  }

  /** The card a dependency raised, in any status. */
  findByDependency(dependencyId: string): ThreadTodo | undefined {
    const row = this.stateDb.raw
      .prepare(`SELECT 
  todo_id, backend, thread_id, todo_key, kind, status, title, detail,
  action_json, cwd, result_json, error, created_at, updated_at, resolved_at,
  source_project_json, target_project_json, items_json, dependency_id
 FROM thread_todos WHERE dependency_id = ?`)
      .get(dependencyId) as ThreadTodoRow | undefined;
    return row ? rowToThreadTodo(row) : undefined;
  }

  findOpenByKey(params: {
    backend: AppServerBackendKind;
    threadId: string;
    key: string;
  }): ThreadTodo | undefined {
    const row = this.stateDb.raw
      .prepare(
        `SELECT 
  todo_id, backend, thread_id, todo_key, kind, status, title, detail,
  action_json, cwd, result_json, error, created_at, updated_at, resolved_at,
  source_project_json, target_project_json, items_json, dependency_id
 FROM thread_todos
          WHERE backend = ? AND thread_id = ? AND todo_key = ? AND status = 'open'`,
      )
      .get(params.backend, params.threadId, params.key) as ThreadTodoRow | undefined;
    return row ? rowToThreadTodo(row) : undefined;
  }

  countOpen(params: { backend: AppServerBackendKind; threadId: string }): number {
    const row = this.stateDb.raw
      .prepare(
        `SELECT COUNT(*) AS count FROM thread_todos
          WHERE status = 'open' AND backend = ? AND thread_id = ?`,
      )
      .get(params.backend, params.threadId) as { count: number };
    return row.count;
  }

  list(params: {
    status?: ThreadTodoStatus | "all";
    backend?: AppServerBackendKind;
    threadId?: string;
    limit?: number;
  }): ThreadTodo[] {
    const status = params.status ?? "open";
    const thread = params.backend && params.threadId
      ? { backend: params.backend, threadId: params.threadId }
      : undefined;
    const limit = params.limit ?? 500;
    const rows = (thread
      ? status === "all"
        ? this.stateDb.raw
          .prepare(
            `SELECT 
  todo_id, backend, thread_id, todo_key, kind, status, title, detail,
  action_json, cwd, result_json, error, created_at, updated_at, resolved_at,
  source_project_json, target_project_json, items_json, dependency_id
 FROM thread_todos
              WHERE backend = ? AND thread_id = ?
              ORDER BY created_at DESC, todo_id DESC LIMIT ?`,
          )
          .all(thread.backend, thread.threadId, limit)
        : this.stateDb.raw
          .prepare(
            `SELECT 
  todo_id, backend, thread_id, todo_key, kind, status, title, detail,
  action_json, cwd, result_json, error, created_at, updated_at, resolved_at,
  source_project_json, target_project_json, items_json, dependency_id
 FROM thread_todos
              WHERE status = ? AND backend = ? AND thread_id = ?
              ORDER BY created_at DESC, todo_id DESC LIMIT ?`,
          )
          .all(status, thread.backend, thread.threadId, limit)
      : status === "all"
        ? this.stateDb.raw
          .prepare(
            `SELECT 
  todo_id, backend, thread_id, todo_key, kind, status, title, detail,
  action_json, cwd, result_json, error, created_at, updated_at, resolved_at,
  source_project_json, target_project_json, items_json, dependency_id
 FROM thread_todos
              ORDER BY created_at DESC, todo_id DESC LIMIT ?`,
          )
          .all(limit)
        : this.stateDb.raw
          .prepare(
            `SELECT 
  todo_id, backend, thread_id, todo_key, kind, status, title, detail,
  action_json, cwd, result_json, error, created_at, updated_at, resolved_at,
  source_project_json, target_project_json, items_json, dependency_id
 FROM thread_todos
              WHERE status = ?
              ORDER BY created_at DESC, todo_id DESC LIMIT ?`,
          )
          .all(status, limit)) as ThreadTodoRow[];
    return rows.map(rowToThreadTodo);
  }

  /** Every open merge card and PR review/merge offer card, unbounded by list limits. */
  listOpenPullRequestCards(): ThreadTodo[] {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT 
  todo_id, backend, thread_id, todo_key, kind, status, title, detail,
  action_json, cwd, result_json, error, created_at, updated_at, resolved_at,
  source_project_json, target_project_json, items_json, dependency_id
 FROM thread_todos
          WHERE status = 'open'
            AND (kind = 'merge' OR dependency_id LIKE 'pr-offer:%')
          ORDER BY created_at DESC, todo_id DESC`,
      )
      .all() as ThreadTodoRow[];
    return rows.map(rowToThreadTodo);
  }

  /** Archiving a thread dismisses its open cards, in one commit. */
  dismissOpenForThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
    now: number;
  }): number {
    return this.stateDb.raw
      .prepare(
        `UPDATE thread_todos
            SET status = 'dismissed', resolved_at = ?, updated_at = MAX(?, updated_at + 1),
                result_json = CASE WHEN todo_key GLOB 'correction-*' AND action_json IS NULL
                  THEN '{"dreamingArchived":true}' ELSE result_json END
          WHERE status = 'open' AND backend = ? AND thread_id = ?`,
      )
      .run(params.now, params.now, params.backend, params.threadId).changes;
  }

  getThreadModelSettings(backend: AppServerBackendKind, threadId: string): ThreadTodoModelSettings | undefined {
    const row = this.stateDb.raw.prepare(
      "SELECT model_settings_json FROM thread_todo_thread_prefs WHERE backend = ? AND thread_id = ?",
    ).get(backend, threadId) as { model_settings_json: string } | undefined;
    return parseJson<ThreadTodoModelSettings>(row?.model_settings_json ?? null);
  }

  /** At most one commit per changed dispatch, none for an identical value. */
  setThreadModelSettings(backend: AppServerBackendKind, threadId: string, settings: ThreadTodoModelSettings): void {
    const previous = this.getThreadModelSettings(backend, threadId);
    if (previous && sameThreadTodoModelSettings(previous, settings)) return;
    this.stateDb.raw.prepare(`
      INSERT INTO thread_todo_thread_prefs (backend, thread_id, model_settings_json)
      VALUES (?, ?, ?)
      ON CONFLICT(backend, thread_id) DO UPDATE SET model_settings_json = excluded.model_settings_json
    `).run(backend, threadId, JSON.stringify(settings));
  }

  rememberDispatch(backend: AppServerBackendKind, threadId: string, settings: ThreadTodoModelSettings, source: ThreadTodoModelSettings): void {
    const differs = !sameThreadTodoModelSettings(settings, source);
    const previous = this.getThreadModelSettings(backend, threadId);
    // An untouched thread-default dispatch does not create a preference.
    if (!differs && !previous) return;
    this.transaction(() => {
      this.setThreadModelSettings(backend, threadId, settings);
      if (differs) recordModelSettingsRecent(this.stateDb, "todo-dispatch", settings);
    });
  }

  /** Per-project merge-method picks, for the cards' button labels. */
  listProjectMergeMethods(): Record<string, ThreadTodoMergeMethod> {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT directory_key, merge_method FROM thread_todo_project_prefs`,
      )
      .all() as Array<{ directory_key: string; merge_method: string }>;
    const methods: Record<string, ThreadTodoMergeMethod> = {};
    for (const row of rows) {
      if (isThreadTodoMergeMethod(row.merge_method)) {
        methods[row.directory_key] = row.merge_method;
      }
    }
    return methods;
  }

  getProjectMergeMethod(directoryKey: string): ThreadTodoMergeMethod | undefined {
    const row = this.stateDb.raw
      .prepare(
        `SELECT merge_method FROM thread_todo_project_prefs WHERE directory_key = ?`,
      )
      .get(directoryKey) as { merge_method: string } | undefined;
    return isThreadTodoMergeMethod(row?.merge_method) ? row.merge_method : undefined;
  }

  /**
   * One commit, and none when the pick is already the remembered one.
   * Returns whether the remembered pick changed.
   */
  setProjectMergeMethod(params: {
    directoryKey: string;
    method: ThreadTodoMergeMethod;
    now: number;
  }): boolean {
    if (this.getProjectMergeMethod(params.directoryKey) === params.method) {
      return false;
    }
    this.stateDb.raw
      .prepare(
        `INSERT INTO thread_todo_project_prefs (directory_key, merge_method, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(directory_key) DO UPDATE
           SET merge_method = excluded.merge_method, updated_at = excluded.updated_at`,
      )
      .run(params.directoryKey, params.method, params.now);
    return true;
  }

  private require(id: string): ThreadTodo {
    const todo = this.get(id);
    if (!todo) {
      throw new Error(`Thread to-do ${id} does not exist.`);
    }
    return todo;
  }
}

function verifiedReceipt(todo: ThreadTodo, stored: string) {
  const receipt = parseJson<BuilderReceipt>(stored);
  if (!isDreamingBuilderKey(todo.key) || receipt?.digest !== builderDigest(todo)) return;
  const child = todo.startedThread;
  if (child && (!receipt.claimed || !isAppServerBackendKind(child.backend)
    || typeof child.threadId !== "string" || !child.threadId.trim())) return;
  return receipt;
}

function rowToThreadTodo(row: ThreadTodoRow): ThreadTodo {
  const result = parseJson<ThreadTodoResult>(row.result_json);
  const action = parseJson<ThreadTodoAction>(row.action_json);
  const sourceProject = parseProject(row.source_project_json);
  const targetProject = parseProject(row.target_project_json);
  const items = parseItems(row.items_json);
  return {
    id: row.todo_id,
    backend: row.backend,
    threadId: row.thread_id,
    ...(row.todo_key ? { key: row.todo_key } : {}),
    ...(row.dependency_id ? { dependencyId: row.dependency_id } : {}),
    ...((row.dependency_id?.startsWith("factory-notice:") && row.thread_id === sourceProject?.key && !action)
      || (row.thread_id.startsWith(DIRECTOR_TODO_OWNER_PREFIX) && action?.type === "start_thread" && action.directorDestination)
      ? { ownerKind: "project" as const } : {}),
    kind: row.kind,
    status: isThreadTodoStatus(row.status) ? row.status : "open",
    title: row.title,
    ...(row.detail ? { detail: row.detail } : {}),
    ...(items.length > 0 ? { items } : {}),
    ...(action ? { action } : {}),
    ...(row.cwd ? { cwd: row.cwd } : {}),
    ...(sourceProject ? { sourceProject } : {}),
    ...(targetProject ? { targetProject } : {}),
    ...(result?.result ? { result: result.result } : {}),
    ...(result?.startedThread ? { startedThread: result.startedThread } : {}),
    ...(row.error ? { error: row.error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
  };
}

function normalizedRepositoryKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizedRepositoryKeys(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  for (const entry of value) {
    const normalized = normalizedRepositoryKey(entry);
    if (normalized) seen.add(normalized);
  }
  return seen.size > 0 ? [...seen] : undefined;
}

function projectJson(project: ThreadTodoProject | undefined): string | null {
  if (!project) return null;
  const repositoryKey = normalizedRepositoryKey(project.repositoryKey);
  const repositoryKeys = normalizedRepositoryKeys(project.repositoryKeys);
  return JSON.stringify({
    key: project.key,
    label: project.label,
    path: project.path,
    ...(repositoryKey ? { repositoryKey } : {}),
    ...(repositoryKeys ? { repositoryKeys } : {}),
  });
}

function itemsJson(items: ThreadTodoItem[] | undefined): string | null {
  return items && items.length > 0
    ? JSON.stringify(items.map(({ id, text, checked, prerequisite }) => ({
        id,
        text,
        checked,
        ...(prerequisite ? { prerequisite: true } : {}),
      })))
    : null;
}

function parseItems(value: string | null): ThreadTodoItem[] {
  const items = parseJson<unknown>(value);
  if (!Array.isArray(items)) return [];
  return items.flatMap((item: Partial<ThreadTodoItem> | null) =>
    item
      && typeof item.id === "string"
      && typeof item.text === "string"
      && typeof item.checked === "boolean"
      ? [{
          id: item.id,
          text: item.text,
          checked: item.checked,
          ...(item.prerequisite === true ? { prerequisite: true as const } : {}),
        }]
      : []);
}

function parseProject(value: string | null): ThreadTodoProject | undefined {
  const project = parseJson<Partial<ThreadTodoProject>>(value);
  if (
    !project
    || typeof project.key !== "string"
    || typeof project.label !== "string"
    || typeof project.path !== "string"
  ) {
    return undefined;
  }
  const repositoryKey = normalizedRepositoryKey(project.repositoryKey);
  const repositoryKeys = normalizedRepositoryKeys(project.repositoryKeys);
  return {
    key: project.key,
    label: project.label,
    path: project.path,
    ...(repositoryKey ? { repositoryKey } : {}),
    ...(repositoryKeys ? { repositoryKeys } : {}),
  };
}

function parseJson<T>(value: string | null): T | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}
