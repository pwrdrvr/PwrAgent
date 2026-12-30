import { listTokenUsagePricingRates } from "@pwragent/shared/token-usage-pricing";
import { normalizeThreadReview, type ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { THREAD_TODO_MAX_OPEN_PER_THREAD } from "@pwragent/shared/contracts/thread-todos";
import type { CorrectionOutcome } from "@pwragent/shared/dreaming-corrections";
import { repeatKey } from "@pwragent/owner-core/dreaming-corrections";
import { dreamingOverhead, type SavingsEvent, type SavingsReader } from "@pwragent/owner-core/automation-savings-ledger";
import {
  dreamingCooldown, evaluateStudies, recurringSpend, startStudy, studyWindow, type Study,
} from "@pwragent/owner-core/dreaming-study";
import { dreamingScopeFields, type DreamingActor, type DreamingResult, type DreamingScope } from "@pwragent/shared/automation-savings";
import { ThreadTodoStore } from "./thread-todo-store";
import { readDreamingReviewSources, readDreamingScans } from "./dreaming-scans";
import { toolControls } from "./tool-turn-evidence";
import type { StateDb } from "./state-db";
import { sqliteUsageActivityChangeVersion } from "./sqlite-usage-activity-change-version";

export const AUTOMATION_SAVINGS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS thread_tool_turn_summaries (
    backend TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT NOT NULL,
    replays TEXT NOT NULL, procedures TEXT NOT NULL,
    PRIMARY KEY (backend, thread_id, turn_id)
  );
  CREATE INDEX IF NOT EXISTS dreaming_corrections ON thread_todos(todo_key, updated_at DESC)
    WHERE todo_key GLOB 'correction-*';
  CREATE INDEX IF NOT EXISTS dreaming_builds ON thread_todos(todo_key, updated_at DESC)
    WHERE todo_key GLOB 'dream-build-*';
  CREATE INDEX IF NOT EXISTS dreaming_guidance ON thread_todos(todo_key)
    WHERE todo_key GLOB 'reflection-*';
  CREATE INDEX IF NOT EXISTS dreaming_open_reviews ON thread_todos(
    json_extract(dreaming_review_json, '$.scope'), created_at DESC, todo_id
  ) WHERE status = 'open' AND dreaming_review_json IS NOT NULL;
  CREATE INDEX IF NOT EXISTS dreaming_reviews ON thread_reviews(updated_at DESC, review_id);
  CREATE INDEX IF NOT EXISTS automation_dreaming_schedule ON automations(status, updated_at DESC, automation_id)
    WHERE status IN ('enabled', 'paused')
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.scriptSlug') END = 'dreaming';
  CREATE INDEX IF NOT EXISTS automation_runs_completed ON automation_runs(completed_at DESC)
    WHERE status = 'completed';
  CREATE VIEW IF NOT EXISTS automation_savings_usage AS
    SELECT l.rowid AS line_id, l.backend, l.thread_id, l.turn_id, l.scope, l.updated_at, l.total_cost_micros,
      COALESCE(t.completed_at, l.completed_at, CASE WHEN l.scope = 'monitor' THEN l.created_at END) AS ended
    FROM thread_usage_lines l LEFT JOIN thread_usage_turns t ON t.usage_turn_id = l.usage_turn_id
    WHERE l.status != 'superseded' AND l.currency = 'USD' AND l.price_status != 'unpriced'
      AND l.total_cost_micros >= 0 AND COALESCE(l.turn_usage_attributed, 1) = 1
      AND (l.scope = 'turn' OR (l.scope = 'monitor' AND l.status = 'finalized'));
  -- Cluster new ledgers by time for range reads and expiry. Keep a unique
  -- key for idempotent admission. Older indexed rowid tables remain
  -- compatible, without a table rewrite on profile open.
  CREATE TABLE IF NOT EXISTS automation_savings (
    id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, kind TEXT NOT NULL, slug TEXT NOT NULL,
    run_id TEXT NOT NULL, units INTEGER NOT NULL, measured INTEGER NOT NULL,
    estimated INTEGER NOT NULL, tokens INTEGER NOT NULL, cache_saved INTEGER,
    backend TEXT, thread_id TEXT, turn_id TEXT, PRIMARY KEY(at, id)
  ) WITHOUT ROWID;
`;

export type SavingsTurn = { backend: string; threadId: string; turnId: string };
type WorkflowReceipt = SavingsEvent & {
  id: string;
  tokens: number;
  backend: AppServerBackendKind | null;
  threadId: string | null;
  turnId: string | null;
};

// Keep the entire oldest UTC day. Limit writer time after a long offline
// period and let subsequent hourly sweeps drain the remaining backlog.
export const expireSavingsSql = `
  DELETE FROM automation_savings WHERE (at, id) IN (
    SELECT at, id FROM automation_savings WHERE at < ? ORDER BY at, id LIMIT 1024
  )
`;

// Late pricing replaces a reservation, even after the workflow owner exits.
// Look up only the completed turn, never a request snapshot or cumulative line.
const savingsFields = `
  SELECT s.id, s.at, s.kind, s.slug, s.run_id AS runId,
    CASE WHEN s.kind = 'routing' AND l.usage_line_id IS NULL THEN 0 ELSE s.units END AS units,
    s.measured + COALESCE(l.total_cost_micros, 0) AS measuredMicros,
    CASE WHEN l.usage_line_id IS NULL THEN s.estimated ELSE 0 END AS estimatedMicros,
    s.tokens + COALESCE(l.total_tokens, 0) AS tokens,
    s.cache_saved AS recordedCache,
    CASE WHEN l.cache_reads_reported = 1 OR l.cached_input_tokens > 0 THEN l.cached_input_tokens END AS cacheReads,
    l.cached_input_cost_micros AS cacheCost, l.pricing_rate_id AS rateId,
    l.pricing_catalog_id AS catalogId, l.pricing_catalog_version AS catalogVersion
`;
const savingsSource = `
  FROM automation_savings s
  LEFT JOIN thread_usage_lines l ON l.rowid = (
    SELECT u.line_id FROM automation_savings_usage u
    WHERE u.backend = s.backend AND u.thread_id = s.thread_id AND u.turn_id = s.turn_id
      AND u.ended IS NOT NULL
    ORDER BY u.scope = 'monitor' DESC, u.updated_at DESC, u.line_id DESC LIMIT 1
  )
`;
export const savingsWindowSql = `${savingsFields} ${savingsSource}
  WHERE s.at BETWEEN ? AND ?
  ORDER BY s.at DESC, s.id DESC LIMIT ?
`;

// Use the exact rate that priced the completed line. Never reprice an
// unknown or mixed-rate turn at today's default. No extra per-row queries.
const rates = new Map(listTokenUsagePricingRates().map(rate => [rate.rateId, rate]));
type CacheFields = {
  recordedCache: number | null; cacheReads: number | null; cacheCost: number | null;
  rateId: string | null; catalogId: string | null; catalogVersion: string | null;
};

export function savingsRows(rows: unknown[]): SavingsEvent[] {
  return (rows as (SavingsEvent & CacheFields)[]).map(row => {
    const { recordedCache, cacheReads, cacheCost, rateId, catalogId, catalogVersion, ...event } = row;
    let discount = recordedCache;
    const rate = rateId && rates.get(rateId);
    if (rate && rate.catalogId === catalogId && rate.catalogVersion === catalogVersion
      && cacheReads !== null && cacheReads >= 0 && cacheCost !== null && cacheCost >= 0) {
      const full = Math.round(cacheReads * rate.inputMicrosPerMillion / 1e6);
      discount = (discount ?? 0) + Math.max(0, full - cacheCost);
    }
    if (discount !== null) event.promptCacheSavedMicros = discount;
    return event;
  });
}

export const savingsSignalsSql = `
  WITH objects AS MATERIALIZED (
    SELECT rowid AS seq, created_at, thread_id, json_extract(payload, '$.turnId') AS turn,
      json_extract(payload, '$.toolName') AS name,
      json_extract(payload, '$.retrievalRequestUncachedTokens') AS tokens
    FROM token_miser_objects ORDER BY rowid DESC LIMIT 1024
  ), pairs AS (
    -- Only adjacent, distinct tool names within the same turn. A busy shell
    -- alone is not evidence of a procedure. Count each pair once per turn.
    SELECT *, lag(name) OVER (PARTITION BY thread_id, turn ORDER BY seq) AS prior
    FROM objects WHERE created_at BETWEEN ?1 AND ?2 AND length(turn) > 0
  ), tools AS MATERIALIZED (
    -- Never project command text or paths out of SQLite. Preserve unknown
    -- actions as boundaries so filtering cannot manufacture adjacency.
    SELECT rowid AS seq, backend, thread_id, turn_id, observed_at,
      CASE WHEN normalized_command GLOB 'rg *' AND exit_code = 1 AND error_lines = 0 AND status = 'failed'
        THEN 'completed' ELSE status END AS status, estimated_output_tokens, incident_only, error_lines,
      CASE WHEN length(normalized_command) BETWEEN 1 AND 512 THEN normalized_command END AS command,
      CASE
        WHEN normalized_command GLOB 'git diff *' OR normalized_command = 'git diff' THEN 'git-diff'
        WHEN normalized_command GLOB 'git status*' THEN 'git-status'
        WHEN normalized_command GLOB 'git log*' THEN 'git-log'
        WHEN normalized_command GLOB 'rg *' THEN 'rg'
        WHEN normalized_command GLOB 'sed *' THEN 'sed'
        WHEN normalized_command GLOB 'cat *' THEN 'cat'
        WHEN normalized_command GLOB 'pnpm test*' THEN 'pnpm-test'
        WHEN normalized_command GLOB 'pnpm lint*' THEN 'pnpm-lint'
        WHEN normalized_command GLOB 'pnpm typecheck*' THEN 'pnpm-typecheck'
        WHEN category IN ('file-io', 'search', 'build-test', 'git') THEN category
      END AS family
    FROM thread_tool_invocations ORDER BY rowid DESC LIMIT 2048
  ), settled AS MATERIALIZED (
    SELECT backend, thread_id, procedures FROM thread_tool_turn_summaries ORDER BY rowid DESC LIMIT 2048
  ), ordered AS (
    SELECT *, lag(CASE WHEN incident_only = 0 THEN family END) OVER turn_order AS prior,
      lag(CASE WHEN incident_only = 0 THEN status END) OVER turn_order AS prior_status,
      lag(command) OVER turn_order AS prior_command
    -- Live incident rows are sparse even before the summary lands. Never
    -- infer adjacency across omitted commands or an interrupted session.
    FROM tools WHERE observed_at BETWEEN ?1 AND ?2 AND length(turn_id) > 0
      AND NOT EXISTS (
        SELECT 1 FROM thread_tool_turn_summaries s
        WHERE s.backend = tools.backend AND s.thread_id = tools.thread_id AND s.turn_id = tools.turn_id
      )
    WINDOW turn_order AS (PARTITION BY backend, thread_id, turn_id ORDER BY observed_at, seq)
  ), procedures AS (
    SELECT * FROM ordered WHERE incident_only = 0
  ), roles AS MATERIALIZED (
    SELECT parent_backend, parent_thread, backend, thread, json_extract(metadata, '$.projectKey') AS project_key,
      json_extract(metadata, '$.finishedAt') AS at,
      json_extract(metadata, '$.status') AS status, json_extract(metadata, '$.roleSlug') AS role, json_extract(metadata, '$.failure') AS failure
    FROM task_edges ORDER BY rowid DESC LIMIT 512
  ), runs AS MATERIALIZED (
    SELECT automation_id, accounted_cost_micros, completed_at FROM automation_runs INDEXED BY automation_runs_completed
    WHERE status = 'completed' AND completed_at BETWEEN ?1 AND ?2 ORDER BY completed_at DESC LIMIT 512
  ), failures AS MATERIALIZED (
    SELECT automation_id, completed_at FROM automation_runs INDEXED BY idx_automation_runs_status
    WHERE status = 'failed' ORDER BY updated_at DESC LIMIT 512
  ), factory AS MATERIALIZED (
    SELECT workflow_id, thread_key, thread_id, backend, turn_ids_json, failed_json, updated_at
    FROM factory_workflow_runs ORDER BY rowid DESC LIMIT 128
  ), executions AS MATERIALIZED (
    SELECT f.workflow_id, f.thread_key, f.failed_json, f.backend, f.thread_id, MAX(COALESCE(t.completed_at, l.completed_at, l.created_at)) AS at,
      SUM(l.total_cost_micros) AS spend, SUM(l.total_tokens) AS tokens
    FROM factory f CROSS JOIN json_each(f.turn_ids_json) turns
    LEFT JOIN thread_usage_lines l ON l.rowid = (
      SELECT a.line_id FROM automation_savings_usage a
      WHERE a.backend = f.backend AND a.thread_id = f.thread_id AND a.turn_id = turns.value
        AND a.ended BETWEEN ?1 AND ?2
      ORDER BY a.scope = 'monitor' DESC, a.updated_at DESC, a.line_id DESC LIMIT 1
    )
    LEFT JOIN thread_usage_turns t ON t.usage_turn_id = l.usage_turn_id
    GROUP BY f.workflow_id, f.thread_key
  ), window AS MATERIALIZED (
    SELECT at, kind, slug, run_id, measured, estimated, tokens, backend, thread_id, turn_id
    FROM automation_savings WHERE at BETWEEN ?1 AND ?2 ORDER BY at DESC, id DESC LIMIT 2048
  ), history AS MATERIALIZED (
    SELECT * FROM window WHERE kind = 'workflow' AND slug != 'dreaming' LIMIT 512
  ), observations AS (
    SELECT 'token_miser' AS source, prior || '_then_' || name AS slug, MAX(created_at) AS at,
      SUM(COALESCE(tokens, 0)) AS tokens, 0 AS micros, NULL AS success, NULL AS backend, NULL AS threadId, 0 AS retries, 0 AS errors, NULL AS projectKey
      FROM pairs WHERE prior != name AND prior NOT GLOB '*[^a-zA-Z0-9_.-]*'
        AND name NOT GLOB '*[^a-zA-Z0-9_.-]*' GROUP BY thread_id, turn, prior, name
    UNION ALL SELECT 'procedure', prior || '_then_' || family, MAX(observed_at),
        SUM(estimated_output_tokens), 0, MIN(prior_status = 'completed' AND status = 'completed'), backend, thread_id, 0, 0, NULL
      FROM procedures WHERE prior != family AND prior_status IN ('completed', 'failed') AND status IN ('completed', 'failed')
      GROUP BY backend, thread_id, turn_id, prior, family
    -- Older summaries contain untagged procedures only.
    UNION ALL SELECT CASE WHEN json_extract(p.value, '$.source') = 'tool' THEN 'tool' ELSE 'procedure' END,
        json_extract(p.value, '$.slug'), json_extract(p.value, '$.at'),
        json_extract(p.value, '$.tokens'), 0, json_extract(p.value, '$.success'), settled.backend, settled.thread_id,
        COALESCE(json_extract(p.value, '$.retries'), 0), COALESCE(json_extract(p.value, '$.errors'), 0), NULL
      FROM settled CROSS JOIN json_each(settled.procedures) p
      WHERE json_extract(p.value, '$.at') BETWEEN ?1 AND ?2
    UNION ALL SELECT 'tool', family, MAX(observed_at), SUM(estimated_output_tokens), 0,
        MIN(status = 'completed'), backend, thread_id,
        MAX(CASE WHEN prior_status = 'failed' AND command = prior_command THEN 1 ELSE 0 END), MAX(error_lines > 0), NULL
      FROM procedures WHERE family IS NOT NULL AND status IN ('completed', 'failed')
      GROUP BY backend, thread_id, turn_id, family
    -- Keep successful controls even when all prior failures have aged out.
    UNION ALL SELECT 'role', role || '.' || reason.value, at, 0, 0, status = 'completed',
        CASE WHEN project_key IS NULL THEN parent_backend ELSE backend END,
        CASE WHEN project_key IS NULL THEN parent_thread ELSE thread END, 0, 0, project_key
      FROM roles CROSS JOIN json_each('["rateLimit","context","provider","blocked","timeout"]') reason
      WHERE at BETWEEN ?1 AND ?2 AND (status = 'completed' OR (status = 'failed' AND failure = reason.value))
    UNION ALL SELECT 'automation', automation_id, completed_at, 0, accounted_cost_micros, 1, NULL, NULL, 0, 0, NULL
      FROM runs
    UNION ALL SELECT 'automation', automation_id, completed_at, 0, NULL, 0, NULL, NULL, 0, 0, NULL
      FROM failures WHERE completed_at BETWEEN ?1 AND ?2
    UNION ALL SELECT 'factory', workflow_id, at, tokens, spend, failed_json IS NULL, backend, thread_id, 0, 0, NULL
      FROM executions WHERE spend IS NOT NULL
    UNION ALL SELECT 'workflow', h.slug, MAX(h.at), SUM(h.tokens + COALESCE(l.total_tokens, 0)),
      SUM(h.measured + COALESCE(l.total_cost_micros, h.estimated)),
      json_extract(g.summary, '$.status') = 'succeeded',
      CASE WHEN MIN(h.backend) = MAX(h.backend) THEN h.backend END,
      CASE WHEN MIN(h.thread_id) = MAX(h.thread_id) THEN h.thread_id END, 0, 0, NULL
      FROM history h LEFT JOIN workflow_graph_runs g ON g.id = h.run_id
      LEFT JOIN thread_usage_lines l ON l.rowid = (
        SELECT u.line_id FROM automation_savings_usage u
        WHERE u.backend = h.backend AND u.thread_id = h.thread_id AND u.turn_id = h.turn_id
          AND u.ended IS NOT NULL
        ORDER BY u.scope = 'monitor' DESC, u.updated_at DESC, u.line_id DESC LIMIT 1
      )
      WHERE g.active IS NOT 1 GROUP BY h.slug, h.run_id
  )
  SELECT * FROM observations WHERE length(slug) BETWEEN 1 AND 80 AND slug NOT GLOB '*[^a-zA-Z0-9_.-]*'
  UNION ALL SELECT 'coverage', '', ?2, 0, 0,
    (SELECT COUNT(*) FROM settled) = 2048 OR (SELECT COUNT(*) FROM tools) = 2048 OR (SELECT COUNT(*) FROM objects) = 1024 OR (SELECT COUNT(*) FROM runs) = 512
    OR (SELECT COUNT(*) FROM failures) = 512 OR (SELECT COUNT(*) FROM factory) = 128
    OR (SELECT COUNT(*) FROM window) = 2048 OR (SELECT COUNT(*) FROM history) = 512 OR (SELECT COUNT(*) FROM roles) = 512, NULL, NULL, 0, 0, NULL
`;

// Read clean controls and durable observations in the same snapshot. The
// indexed turn identity suppresses replays against summaries or dense history.
// Sparse incident rows alone cannot establish a denominator or adjacency.
const savingsSignalsWithControlsSql = savingsSignalsSql + `
  UNION ALL SELECT 'tool', json_extract(c.value, '$.slug'), json_extract(c.value, '$.at'),
    json_extract(c.value, '$.tokens'), 0, 1, json_extract(c.value, '$.backend'), json_extract(c.value, '$.threadId'), 0, 0, NULL
  FROM json_each(?3) c WHERE json_extract(c.value, '$.at') BETWEEN ?1 AND ?2
    AND NOT EXISTS (SELECT 1 FROM thread_tool_turn_summaries s
      WHERE s.backend = json_extract(c.value, '$.backend') AND s.thread_id = json_extract(c.value, '$.threadId')
        AND s.turn_id = json_extract(c.value, '$.turnId'))
    AND NOT EXISTS (SELECT 1 FROM thread_tool_invocations t
      WHERE t.backend = json_extract(c.value, '$.backend') AND t.thread_id = json_extract(c.value, '$.threadId')
        AND t.turn_id = json_extract(c.value, '$.turnId') AND t.incident_only = 0)
`;

export class AutomationSavingsStore implements SavingsReader {
  constructor(private readonly state: StateDb) {}

  record(id: string, e: SavingsEvent, turn?: SavingsTurn) {
    if (dreamingOverhead(e.kind, e.slug)) {
      if (!e.measuredMicros && !e.estimatedMicros && !e.tokens) return;
      e = { ...e, units: 0 };
    }
    this.state.raw.prepare(`INSERT INTO automation_savings
      (id, at, kind, slug, run_id, units, measured, estimated, tokens, backend, thread_id, turn_id, cache_saved)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(id, e.at, e.kind, e.slug, e.runId, e.units, e.measuredMicros, e.estimatedMicros,
        e.tokens ?? 0, turn?.backend ?? null, turn?.threadId ?? null, turn?.turnId ?? null, e.promptCacheSavedMicros ?? null);
  }

  // Admission owns the timestamp. A late terminal event may only promote
  // that receipt, never create a new one after the retention window.
  creditTurn(id: string, units: number) {
    if (units > 0) this.state.raw.prepare(`UPDATE automation_savings SET units = ?
      WHERE id = ? AND kind = 'workflow' AND turn_id IS NOT NULL AND units = 0`).run(units, id);
  }

  // The unique receipt key bounds this lookup to a single run, including
  // nested steps, and uses the same late pricing as the profile report.
  workflowReceipts(runId: string) {
    return savingsRows(this.state.raw.prepare(`${savingsFields}, s.backend, s.thread_id AS threadId, s.turn_id AS turnId
      ${savingsSource}
      WHERE s.id >= ? AND s.id < ? ORDER BY s.id LIMIT 10000`)
      .all("workflow:" + runId + ":", "workflow:" + runId + ";")) as WorkflowReceipt[];
  }

  scanSource() {
    const db = this.state.raw;
    if (db.inTransaction) throw new Error("Savings reports require a committed snapshot");
    return { key: this.state as object, dbPath: db.name };
  }

  toolControls() {
    return toolControls(this.state.raw);
  }

  reportSource(now: number) {
    const source = this.scanSource();
    const db = this.state.raw;
    const local = sqliteUsageActivityChangeVersion(db, "savings");
    const remote = db.pragma("data_version", { simple: true });
    // Include the newest visible time in case the system clock moved.
    const latest = db.prepare("SELECT at FROM automation_savings WHERE at <= ? ORDER BY at DESC LIMIT 1")
      .pluck().get(now) as number | undefined;
    return { ...source, latest, version: [local, remote, latest].join("/") };
  }

  signals(now = Date.now()) {
    return dreamingSample(this.state.raw, now, [], true).preview!.candidates;
  }

  correctionSources(now: number) {
    const from = now - studyWindow;
    const threads = this.state.raw.prepare(`SELECT backend, thread_id AS threadId FROM thread_usage_turns
      WHERE completed_at BETWEEN ? AND ? ORDER BY completed_at DESC, usage_turn_id LIMIT 513`)
      .all(from, now) as { backend: string; threadId: string }[];
    let truncated = threads.length > 512;
    if (truncated) threads.pop();
    const reviews: ThreadReview[] = [];
    const rows = this.state.raw.prepare(`SELECT CASE WHEN length(CAST(payload AS BLOB)) <= 65536 THEN payload END
      FROM thread_reviews WHERE updated_at BETWEEN ? AND ? ORDER BY updated_at DESC, review_id LIMIT 65`)
      .pluck();
    let read = 0;
    for (const payload of rows.iterate(from, now)) {
      if (++read > 64 || typeof payload !== "string") {
        truncated = true;
        continue;
      }
      try {
        const review = JSON.parse(payload) as ThreadReview;
        if (!review.federationTarget && Array.isArray(review.items)) reviews.push(normalizeThreadReview(review));
      } catch { truncated = true; }
    }
    const hasAdoptions = !!this.state.raw.prepare(`SELECT 1 FROM thread_todos
      WHERE todo_key GLOB 'correction-*' AND status = 'done' AND action_json IS NULL LIMIT 1`).get();
    return { threads, reviews, truncated, hasAdoptions };
  }

  // The To-do is the lifecycle record. Resolve it in place, including after
  // restart or a change of owner Agent, without a second ledger write.
  builderOutcomes(keys: string[]) {
    return new ThreadTodoStore(this.state).verifiedBuilders(keys).map(({ todo }) => ({
      key: todo.key!, todoId: todo.id, status: todo.status, backend: todo.backend, threadId: todo.threadId,
      launched: !!todo.startedThread,
    }));
  }

  guidanceOutcomes(keys: string[]): ReadonlySet<string> {
    if (!keys.length) return new Set();
    const rows = this.state.raw.prepare(`SELECT DISTINCT todo_key AS key FROM thread_todos
      WHERE todo_key GLOB 'reflection-*' AND todo_key IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(keys)) as { key: string }[];
    return new Set(rows.map(row => row.key));
  }

  correctionOutcomes(keys: string[]): CorrectionOutcome[] {
    if (!keys.length) return [];
    // Follow the latest generation in one indexed join, even after many
    // adoptions. A terminal card's resolution time is its adoption boundary.
    const rows = this.state.raw.prepare(`SELECT k.value AS key, t.todo_id AS todoId,
      COALESCE(t.resolved_at, t.updated_at) AS at,
      CASE t.status WHEN 'done' THEN 'adopted' WHEN 'dismissed' THEN 'dismissed' ELSE 'drafted' END AS status,
      json_extract(m.value, '$.at') AS previousAt,
      CASE WHEN t.status = 'dismissed' AND json_valid(t.result_json)
        THEN json_extract(t.result_json, '$.dreamingArchived') END AS archived,
      p.todo_id AS parentId, json_extract(m.value, '$.previousAt') AS parentPreviousAt
      FROM json_each(?) k LEFT JOIN meta m ON m.key = 'dreaming.repeat.' || k.value
      CROSS JOIN thread_todos t
      LEFT JOIN thread_todos p ON p.todo_id = json_extract(m.value, '$.parentId')
        AND p.status = 'done' AND p.resolved_at = json_extract(m.value, '$.at') AND p.action_json IS NULL
      WHERE t.todo_key = COALESCE(json_extract(m.value, '$.key'), k.value)
        AND (m.value IS NULL OR t.todo_id = json_extract(m.value, '$.id'))
        AND t.todo_key GLOB 'correction-*' AND t.action_json IS NULL`)
      .all(JSON.stringify(keys)) as (Omit<CorrectionOutcome, "previousAt"> & {
        previousAt: number | null; archived: number | null; parentId: string | null; parentPreviousAt: number | null;
      })[];
    return rows.flatMap<CorrectionOutcome>(({ previousAt, archived, parentId, parentPreviousAt, ...row }) => {
      // Archiving an Agent is not a decision on the rule. Restore the
      // verified parent generation so another Agent can take the review.
      if (archived) return parentId && previousAt !== null ? [{
        key: row.key, todoId: parentId, status: "adopted", at: previousAt, previousAt: parentPreviousAt ?? undefined,
      }] : [];
      return [{ ...row, previousAt: previousAt ?? undefined }];
    });
  }

  canOfferRepeat(actor: DreamingActor) {
    return new ThreadTodoStore(this.state).countOpen(actor) < THREAD_TODO_MAX_OPEN_PER_THREAD;
  }

  repeatAvailable(key: string, root: string, todoId: string, at: number) {
    if (!/^correction-[a-f0-9]{64}$/.test(root) || key !== repeatKey(root, todoId, at)) return;
    const outcomes = this.correctionOutcomes([root, key]);
    const [history] = outcomes;
    if (outcomes.length === 1 && history?.key === root && history.status === "adopted"
      && history.todoId === todoId && history.at === at) return history;
  }

  // Called under the native add_todo IMMEDIATE transaction. Rollback covers
  // both the card and the generation pointer, including across owner races.
  claimRepeat(key: string, root: string, todoId: string, at: number, id: string) {
    const parent = this.repeatAvailable(key, root, todoId, at);
    if (!this.state.raw.inTransaction || !parent) throw new Error("The Dreaming correction changed. Scan again.");
    this.state.setMeta("dreaming.repeat." + root, JSON.stringify({
      key, id, parentId: todoId, at, previousAt: parent.previousAt,
    }));
  }

  // Pin one latest run. The graph checkpoint remains the authority for
  // terminal state, including cancellation and interrupted-run recovery.
  private latest() {
    const pointer = this.state.getMeta("dreaming.latest");
    if (!pointer) return;
    const { id, at, actor, scope } = JSON.parse(pointer) as { id: string; at: number; actor: DreamingActor; scope?: unknown };
    const row = this.state.raw.prepare("SELECT active, summary FROM workflow_graph_runs WHERE id = ?")
      .get(id) as { active: number; summary: string } | undefined;
    if (!row) return;
    const { status, exit, micros } = JSON.parse(row.summary);
    const day = 86_400_000;
    // At most one paid batch per UTC date, even across process restarts.
    const nextAllowedAt = micros ? Math.max(at + dreamingCooldown, (Math.floor(at / day) + 1) * day) : undefined;
    return { active: row.active, last: { status, exit, at, actor, ...dreamingScopeFields(scope) }, nextAllowedAt };
  }

  // Called inside the same immediate transaction as the first checkpoint.
  claimDreaming(id: string, { backend, threadId }: DreamingActor, at = Date.now(), scope: DreamingScope = {}) {
    const previous = this.latest();
    if (previous?.active) throw new Error("Dreaming is already running.");
    if (previous?.nextAllowedAt && at < previous.nextAllowedAt) throw new Error("Dreaming is cooling down. Preview is still available.");
    this.state.setMeta("dreaming.latest", JSON.stringify({ id, at, actor: { backend, threadId }, scope }));
  }

  studies(): Study[] {
    return JSON.parse(this.state.getMeta("dreaming.studies") ?? "[]") as Study[];
  }

  // Keep navigation out of persisted measurements and phone feeds. Resolve
  // all eight studies in one card query, including completed comparisons.
  linkTrackedRepairs(rows: DreamingResult["evaluations"]) {
    const studies = new Map(this.studies().filter(study => study.builderKey).map(study => [study.id, study]));
    const cards = new ThreadTodoStore(this.state).verifiedBuilders([...studies.values()].map(study => study.builderKey!));
    const threads = new Map<string, DreamingActor & { instanceId?: string }>();
    for (const { todo, receipt } of cards) {
      const study = studies.get(todo.id);
      const child = todo.startedThread;
      if (!study || study.builderKey !== todo.key || !receipt.tracked || !receipt.claimed
        || todo.status !== "done" || !child || child.setupFailure || study.projectKey !== receipt.projectKey) continue;
      threads.set(todo.id, { backend: child.backend, threadId: child.threadId,
        ...(child.instanceId ? { instanceId: child.instanceId } : {}) });
    }
    return rows.map(row => {
      const startedThread = threads.get(row.id);
      return startedThread && studies.get(row.id)?.startedAt === row.startedAt ? { ...row, startedThread } : row;
    });
  }

  builderAdoption(todo: import("@pwragent/shared/contracts/thread-todos").ThreadTodo, actor: DreamingActor): Adoption {
    const receipt = new ThreadTodoStore(this.state).builderReceipt(todo);
    if (!receipt?.claimed || todo.status !== "done" || !todo.startedThread || todo.startedThread.setupFailure
      || todo.backend !== actor.backend || todo.threadId !== actor.threadId) {
      throw new Error("Track a launched Dreaming repair from the original Agent only after it is live.");
    }
    if (receipt.tracked && !this.studies().some(study => study.id === todo.id)) {
      throw new Error("This repair has already been tracked.");
    }
    const { source, slug, projectKey } = receipt;
    const targetProjectKey = projectKey === null ? (todo.targetProject ?? todo.sourceProject)?.key : undefined;
    return { id: todo.id, builderKey: todo.key, source, slug, projectKey, targetProjectKey, baseline: receipt.baseline };
  }

  track(study: Study) {
    this.state.raw.transaction(() => {
      const prior = this.studies();
      if (prior.some(item => item.id === study.id)) return;
      if (study.builderKey) {
        const cards = new ThreadTodoStore(this.state);
        const todo = cards.get(study.id);
        const receipt = todo && cards.builderReceipt(todo);
        if (!todo?.startedThread || todo.status !== "done" || !receipt?.claimed || receipt.tracked
          || todo.key !== study.builderKey || receipt.projectKey !== study.projectKey
          || receipt.source !== study.source || receipt.slug !== study.slug) {
          throw new Error("Dreaming repair changed or already tracked.");
        }
        this.state.setMeta(study.builderKey, JSON.stringify({ ...receipt, tracked: true }));
      }
      this.state.setMeta("dreaming.studies", JSON.stringify(withStudy(prior, study)));
    }).immediate();
  }

  // Only a real workflow scan seals an elapsed comparison. A dashboard
  // refresh or dry run must never flush state or advance the window.
  finishStudies(results: DreamingResult["evaluations"], now: number) {
    if (!results.some(result => result.startedAt + studyWindow <= now)
      || this.studies().every(study => study.final || study.startedAt + studyWindow > now)) return;
    this.state.raw.transaction(() => {
      const studies = this.studies();
      let changed = false;
      for (const study of studies) {
        if (study.final || study.startedAt + studyWindow > now) continue;
        const final = results.find(result => result.id === study.id && result.startedAt === study.startedAt);
        if (final && final.status !== "collecting") {
          study.final = final;
          changed = true;
        }
      }
      if (changed) this.state.setMeta("dreaming.studies", JSON.stringify(studies));
    }).immediate();
  }

  reviewSources(scans: NonNullable<DreamingResult["scans"]>) {
    return readDreamingReviewSources(this.state, scans);
  }

  dreamingStatus(): Pick<DreamingResult, "last" | "nextAllowedAt" | "startedFixes" | "scans"> {
    const latest = this.latest();
    const pending = new ThreadTodoStore(this.state).verifiedBuilders();
    return { last: latest?.last, nextAllowedAt: latest?.nextAllowedAt, scans: readDreamingScans(this.state),
      startedFixes: pending.flatMap(({ todo, receipt }) => {
        const child = todo.startedThread;
        const destination = todo.targetProject ?? todo.sourceProject;
        if (!child || !destination || child.setupFailure || !receipt.claimed || receipt.tracked) return [];
        return [{
          todoId: todo.id, title: todo.title, actor: { backend: todo.backend, threadId: todo.threadId },
          ...(receipt.projectKey ? { projectKey: receipt.projectKey } : { targetProjectKey: destination.key }),
          startedThread: { backend: child.backend, threadId: child.threadId,
            ...(child.instanceId ? { instanceId: child.instanceId } : {}) },
        }];
      }) };
  }

  read(from: number, to: number, limit: number): SavingsEvent[] {
    return savingsRows(this.state.raw.prepare(savingsWindowSql).all(from, to, limit));
  }
}

export type Adoption = Pick<Study, "id" | "source" | "slug" | "projectKey" | "targetProjectKey" | "builderKey">
  & { baseline?: Pick<Study, "metric" | "before" | "beforeRuns" | "beforeSuccessPct"> };

function withStudy(prior: Study[], study: Study) {
  if (prior.length < 8) return [study, ...prior];
  const index = prior.findLastIndex(item => item.final);
  if (index === -1) throw new Error("Eight Dreaming studies are still collecting. Finish one before tracking another.");
  return [study, ...prior.filter((_, i) => i !== index)];
}

// Shared by the read-only worker and the SQLite storage contract tests.
// One bounded sample covers all tracked proposals, independent of their count.
export function dreamingSample(db: StateDb["raw"], now: number, studies: Study[], preview: boolean, adoption?: Adoption,
  controls = toolControls(db)) {
  const since = Math.min(now - studyWindow, ...studies.filter(item => !item.final).map(item => item.startedAt));
  const rows = db.prepare(savingsSignalsWithControlsSql).all({ 1: since, 2: now, 3: JSON.stringify(controls) }) as
    import("@pwragent/owner-core/dreaming-proposals").DreamingObservation[];
  // Successful single-call controls are local to the observing owner session.
  const sampled = rows.some(r => r.source === "tool" || (r.source === "coverage" && r.success === 1))
    || studies.some(s => !s.final && s.source === "tool");
  const recent = rows.filter(r => r.source !== "coverage" && r.at >= now - studyWindow);
  // Give an adopted change its comparison window before asking the
  // classifier to recommend a second intervention for that same target.
  const pending = new Set(studies.filter(item => !item.builderKey && item.startedAt + studyWindow > now)
    .map(item => item.source + ":" + item.slug));
  const evidence = preview ? recent.filter(r => !pending.has(r.source + ":" + r.slug)) : [];
  const candidates = recurringSpend(evidence.filter(r => r.source !== "tool" && r.source !== "role"));
  const study = adoption && !adoption.builderKey ? startStudy(recent, adoption.source, adoption.slug, adoption.id, now) : undefined;
  return {
    ...(preview ? { evidence, preview: { candidates, sampled, estimatedUsd: candidates.length / 1000 } } : {}),
    ...(study ? { study } : {}),
    ...(adoption?.builderKey || studies.some(s => s.builderKey && !s.final) ? { studyRows: rows, sampled } : {}),
    evaluations: evaluateStudies((study ? withStudy(studies, study) : studies).filter(s => !s.builderKey || s.final), rows, now),
  };
}
