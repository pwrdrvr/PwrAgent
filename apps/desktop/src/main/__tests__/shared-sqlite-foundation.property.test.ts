import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CURRENT_STATE_DB_USER_VERSION as SHARED_STATE_DB_USER_VERSION, StateDb as SharedStateDb } from "@pwragent/sqlite-storage/state-db";
import { StateDb as DesktopStateDb } from "../storage/state-db";
import { StateDb, CURRENT_STATE_DB_USER_VERSION } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { createTempStateDb, openFreshStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const oraclePath = path.join(import.meta.dirname, "fixtures/shared-sqlite-schema-oracle.json");
const hosts = [DesktopStateDb, SharedStateDb, StateDb];

it("replaces both legacy spend indexes atomically while a previous owner keeps its prepared reads", async () => {
  const fixture = createTempStateDb("spend-index-upgrade-");
  const old = StateDb.open(fixture.dbPath);
  const fresh = StateDb.open(":memory:");
  try {
    const legacyPredicate = "status != 'superseded' AND model IS NOT NULL AND scope != 'monitor' AND cumulative_output_tokens IS NOT NULL";
    const definitions = [["thread", "thread_id", legacyPredicate], ["parent", "parent_thread_id", "parent_thread_id IS NOT NULL AND " + legacyPredicate]];
    // Recreate main's schema, then keep its INDEXED BY statements alive across convergence.
    old.raw.exec("DROP INDEX IF EXISTS idx_thread_usage_gap_ceiling_thread; DROP INDEX IF EXISTS idx_thread_usage_gap_ceiling_parent;");
    const previous = definitions.map(([suffix, column, predicate]) => {
      const name = "idx_thread_usage_lines_spend_" + suffix;
      old.raw.exec("DROP INDEX IF EXISTS " + name);
      old.raw.exec("CREATE INDEX " + name + " ON thread_usage_lines(backend, " + column + ") WHERE " + predicate);
      return old.raw.prepare("SELECT 1 FROM thread_usage_lines INDEXED BY " + name + " WHERE backend=? AND " + column + "=? AND " + predicate + " LIMIT 1");
    });
    await new SqliteOverlayStore(old).upsertThreadUsageLine({ line: {
      usageLineId: "shared", backend: "codex", threadId: "child", parentThreadId: "parent",
      source: "live", scope: "turn", status: "finalized", createdAt: 10, model: "gpt-5.5",
      inputTokens: 10, cachedInputTokens: 0, uncachedInputTokens: 10, outputTokens: 1,
      reasoningOutputTokens: 0, totalTokens: 11, cumulativeOutputTokens: 1, provider: "openai",
      currency: "USD", priceStatus: "priced", totalCostMicros: 1, outputCostMicros: 0,
      uncachedInputCostMicros: 1, cachedInputCostMicros: 0,
    } });
    const checkLegacyReads = () => {
      expect(previous[0]!.pluck().get("codex", "child")).toBe(1);
      expect(previous[1]!.pluck().get("codex", "parent")).toBe(1);
    };
    // A usage write must maintain the same number of index entries before
    // and after upgrading. The fixtures contain one row in each spend index.
    const indexInserts = (db: StateDb) => (db.raw.prepare(
      "EXPLAIN UPDATE thread_usage_lines SET cumulative_output_tokens = 2 WHERE usage_line_id = 'shared'",
    ).all() as { opcode: string }[]).filter(row => row.opcode === "IdxInsert").length;
    const originalIndexInserts = indexInserts(old);
    old.raw.exec("BEGIN");
    checkLegacyReads();
    const upgraded = StateDb.open(fixture.dbPath);
    try {
      const indexes = (db: StateDb) => db.raw.prepare("SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name='thread_usage_lines' ORDER BY name").all();
      expect(indexes(upgraded)).toEqual(indexes(fresh));
      expect(indexInserts(upgraded)).toBe(originalIndexInserts);
      checkLegacyReads();
      old.raw.exec("COMMIT");
      checkLegacyReads();
    } finally { upgraded.close(); }
  } finally { fresh.close(); old.close(); removeTempStateDbDir(fixture.tempDir); }
});

function schemaAtV80(db: StateDb): { sha256: string; objects: number; userVersion: number } {
  const rows = db.raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all() as Array<{ name: string; tbl_name: string; sql: string | null }>;
  // Keep the extraction oracle frozen at v80, excluding only the explicitly
  // additive owner-job, search-key, Decisions and script registries, compaction
  // recovery and automatic wake guards, research, request-pricing, sub-agent dismissal,
  // operator-request scope, pricing summary, gate pricing, usage completion,
  // automation turn, and PR watch indexes, plus pricing summary deltas and scheduled
  // action projections, app update notices, targeted managed membership,
  // subthread lookup indexes, pin mount tokens, lifetime automation cost,
  // transcript accounting indexes, pending ACP compaction storage, Factory
  // workflow tables (including review coverage, launch spend and shared project
  // dispatch), script service tables, the active merge-hold lookup, active notice protection,
  // Factory owner device name, turn routing,
  // setup proposals, worker reservations, result history and reports,
  // workflow setup, bindings, event rules and action journal, cache-read
  // reporting, automation savings, Dreaming correction indexes, tool turn
  // summaries and the incident-only marker,
  // the callback handle lookup index, the PWF3 command log, the
  // Dreaming review receipt and its open-card lookup, usage checkpoints,
  // and Codex completion recovery artifact cursors.
  // Restore the v80 SQL for the indexes replaced by v83 and v84.
  const compared = rows.filter(row =>
    row.tbl_name !== "owner_jobs"
    && row.tbl_name !== "codex_artifact_cursors"
    && row.tbl_name !== "pwf3_command_events"
    && row.tbl_name !== "thread_usage_checkpoints"
    && row.name !== "idx_callback_handles_handle_expiry"
    && row.tbl_name !== "automation_savings"
    && row.tbl_name !== "automation_savings_usage"
    && row.tbl_name !== "thread_tool_turn_summaries"
    && row.name !== "automation_runs_completed"
    && row.name !== "automation_dreaming_schedule"
    && row.name !== "dreaming_corrections"
    && row.name !== "dreaming_reviews"
    && row.name !== "dreaming_builds"
    && row.name !== "dreaming_guidance"
    && row.name !== "dreaming_open_reviews"
    && row.tbl_name !== "factory_portfolios"
    && row.tbl_name !== "factory_portfolio_efforts"
    && row.tbl_name !== "turn_routing_rules"
    && row.tbl_name !== "turn_routing_receipts"
    && row.tbl_name !== "factory_admission"
    && row.tbl_name !== "factory_branch_reviews"
    && row.tbl_name !== "factory_private_pr_reviews"
    && row.tbl_name !== "factory_publications"
    && row.tbl_name !== "factory_landings"
    && row.tbl_name !== "factory_review_coverage_verdicts"
    && row.tbl_name !== "factory_queue_snoozes"
    && row.tbl_name !== "factory_workflow_runs"
    && row.tbl_name !== "factory_launch_days"
    && row.tbl_name !== "factory_launch_threads"
    && row.tbl_name !== "factory_launch_spend"
    && row.tbl_name !== "factory_thread_continuations"
    && row.tbl_name !== "factory_standing_grants"
    && row.tbl_name !== "factory_standing_jobs"
    && row.tbl_name !== "factory_autopilot_runs"
    && row.tbl_name !== "factory_autopilot_observe_ledger"
    && row.tbl_name !== "factory_delivery_loop_projects"
    && row.tbl_name !== "factory_delivery_loop_issues"
    && row.tbl_name !== "factory_worktree_pool"
    && row.tbl_name !== "factory_work_item_dag_nodes"
    && row.tbl_name !== "factory_work_item_dag_edges"
    && row.tbl_name !== "factory_dispatch_receipts"
    && row.tbl_name !== "factory_dispatch_intents"
    && row.tbl_name !== "factory_work_holders"
    && row.tbl_name !== "setup_proposals"
    && row.tbl_name !== "setup_bootstrap"
    && row.tbl_name !== "setup_reports"
    && row.tbl_name !== "setup_result_history"
    && row.name !== "idx_thread_dependencies_merge_holds"
    && row.tbl_name !== "openai_decision_versions"
    && row.tbl_name !== "assigned_agents"
    && row.tbl_name !== "assigned_dispatches"
    && row.tbl_name !== "assigned_waiters"
    && row.tbl_name !== "assigned_isolated_starts"
    && row.tbl_name !== "assigned_threads"
    && row.tbl_name !== "task_edges"
    && row.tbl_name !== "task_handoffs"
    && row.name !== "task_handoff_source"
    && row.name !== "task_handoff_insert"
    && row.name !== "task_handoff_update"
    && row.name !== "task_handoff_delete"
    && row.tbl_name !== "workflow_graph_versions"
    && row.tbl_name !== "workflow_graph_runs"
    && row.tbl_name !== "workflow_graph_steps"
    && row.tbl_name !== "workflow_action_journal"
    && row.tbl_name !== "workflow_event_rules"
    && row.tbl_name !== "workflow_event_claims"
    && row.tbl_name !== "workflow_setup_history"
    && row.tbl_name !== "workflow_bindings"
    && row.tbl_name !== "workflow_forge_bindings"
    && row.tbl_name !== "workflow_forge_admissions"
    && row.tbl_name !== "script_versions"
    && row.tbl_name !== "script_kv"
    && row.tbl_name !== "script_runs"
    && row.tbl_name !== "script_apis"
    && row.tbl_name !== "script_objects"
    && row.tbl_name !== "script_object_leases"
    && row.tbl_name !== "thread_compaction_recovery_guards"
    && row.tbl_name !== "thread_automatic_wake_guards"
    && row.tbl_name !== "thread_automatic_wake_admissions"
    && row.tbl_name !== "thread_automatic_wake_reviews"
    && row.tbl_name !== "thread_search_fts_rows"
    && row.tbl_name !== "research_runs"
    && row.tbl_name !== "research_events"
    && row.tbl_name !== "research_workers"
    && row.tbl_name !== "research_items"
    && row.tbl_name !== "research_deliveries"
    && row.tbl_name !== "thread_sub_agent_failure_dismissals"
    && row.name !== "app_update_notice_agents"
    && row.name !== "app_update_notice_deliveries"
    && row.name !== "app_update_notice_eligible_agents"
    && row.name !== "app_update_notice_remove_ineligible_agent"
    && row.name !== "idx_thread_usage_lines_activity_completed"
    && row.name !== "idx_thread_usage_lines_activity_open"
    && row.name !== "idx_thread_usage_turns_activity_completed"
    && row.name !== "idx_operator_open_questions_backend"
    && row.name !== "idx_operator_open_questions_thread"
    && row.name !== "idx_thread_todos_backend"
    && row.name !== "idx_thread_todos_thread_backend"
    && row.name !== "idx_thread_reviews_backend"
    && row.name !== "idx_thread_reviews_thread_backend"
    && row.name !== "idx_thread_pricing_summaries_thread"
    && row.name !== "idx_thread_usage_lines_assumed_thread"
    && row.name !== "idx_thread_usage_lines_assumed_parent"
    && row.name !== "idx_thread_usage_lines_gate_child_source"
    && row.name !== "idx_thread_usage_lines_gate_usage_turn"
    && row.name !== "idx_thread_usage_lines_completion_turn"
    && row.name !== "idx_thread_usage_lines_child_turn"
    && row.name !== "idx_thread_usage_lines_unpriced_thread"
    && row.name !== "idx_thread_usage_lines_unpriced_parent"
    && row.name !== "idx_token_miser_open_replay"
    && row.name !== "idx_thread_usage_lines_spend_thread"
    && row.name !== "idx_thread_usage_lines_spend_parent"
    && row.name !== "idx_thread_usage_turns_pending_acp_compaction"
    && row.name !== "idx_thread_usage_turns_acp_context"
    && row.name !== "idx_thread_usage_turns_navigation_context"
    && row.name !== "idx_automation_runs_backend_turn"
    && row.tbl_name !== "automation_pruned_run_costs"
    && row.name !== "idx_pr_status_watches_retry"
    && row.name !== "idx_pr_status_watches_history"
    && row.name !== "thread_pricing_summary_delta_insert"
    && row.name !== "thread_pricing_summary_delta_update"
    && row.name !== "thread_pricing_summary_delta_delete"
    && !row.name.startsWith("scheduled_action_projection_")
    && row.name !== "scheduled_action_protect_active_notices"
    && !row.name.startsWith("thread_managed_legacy_")
    && row.name !== "thread_sub_agents_padded_child"
    && row.name !== "idx_scheduled_thread_actions_projection_order"
    && row.name !== "idx_scheduled_thread_actions_terminal_updated"
    && row.name !== "idx_threads_subthread_noncanonical_id"
    && row.name !== "idx_threads_subthread_parent"
    && row.name !== "remote_thread_pin_mount_insert"
    && row.name !== "remote_thread_pin_mount_update"
    && row.name !== "navigation_unread_baseline_threads"
    && row.name !== "navigation_unread_startup_creations"
    && row.name !== "index_navigation_unread_baseline"
  ).map(row => {
    switch (row.name) {
      case "thread_todos":
        return { ...row, sql: row.sql?.replace(", dreaming_review_json TEXT", "") };
      case "app_runtime_instances":
        return { ...row, sql: row.sql?.replace("  device_name                 TEXT,\n", "") };
      case "remote_thread_pins":
        return { ...row, sql: row.sql?.replace(", mount_token BLOB NOT NULL DEFAULT X''", "") };
      case "thread_tool_invocations":
        return { ...row, sql: row.sql?.replace(/^ {2}incident_only +INTEGER NOT NULL DEFAULT 0,\n/m, "") };
      case "thread_usage_lines":
        return {
          ...row,
          sql: row.sql?.replace(/^ {2}request_pricing +TEXT,\n/m, "")
            .replace(/^ {2}cache_reads_reported +INTEGER,\n/m, ""),
        };
      case "thread_usage_turns":
        return { ...row, sql: row.sql?.replace(/^ {2}acp_compaction_before_tokens INTEGER,\n/m, "") };
      case "thread_pricing_summaries":
        return { ...row, sql: row.sql?.replace(", ledger_delta_ready INTEGER NOT NULL DEFAULT 0", "") };
      case "automations":
        return { ...row, sql: row.sql?.replace(", cost_since INTEGER, total_cost_micros INTEGER", "") };
      case "automation_runs":
        return { ...row, sql: row.sql?.replace(", accounted_cost_micros INTEGER", "") };
      case "idx_thread_usage_lines_turn":
        return {
          ...row,
          sql: row.sql?.replace(
            "ON thread_usage_lines(backend, thread_id, turn_id, provider)",
            "ON thread_usage_lines(provider, backend, thread_id, turn_id)",
          ),
        };
      case "idx_thread_usage_lines_source":
        return {
          ...row,
          sql: row.sql?.replace(
            "ON thread_usage_lines(backend, thread_id, source_item_id)\n"
              + "  WHERE status != 'superseded' AND source_item_id IS NOT NULL",
            "ON thread_usage_lines(provider, backend, thread_id, source, source_item_id)",
          ),
        };
      case "idx_thread_usage_turns_turn":
        return {
          ...row,
          sql: row.sql?.replace(
            "(backend, thread_id, turn_id)\n  WHERE turn_id IS NOT NULL",
            "(provider, backend, thread_id, turn_id)",
          ),
        };
      case "idx_thread_usage_lines_parent":
        return { ...row, sql: row.sql?.replace("\n  WHERE parent_thread_id IS NOT NULL", "") };
      case "idx_thread_usage_lines_summary_parent":
        return { ...row, sql: row.sql?.replace("parent_thread_id IS NOT NULL AND ", "") };
      case "idx_thread_usage_lines_read_parent":
        return { ...row, sql: row.sql?.replace("parent_thread_id IS NOT NULL AND ", "") };
      case "thread_sub_agents_by_lens_v3":
        return {
          ...row,
          name: "thread_sub_agents_by_lens_v2",
          sql: row.sql
            ?.replace("thread_sub_agents_by_lens_v3", "thread_sub_agents_by_lens_v2")
            .replace("\n  WHEN substr(monitor_id, 1, 11) = 'acp-native:' THEN 'harness'", ""),
        };
      default:
        return row;
    }
  });
  return {
    sha256: createHash("sha256").update(JSON.stringify(compared)).digest("hex"),
    objects: compared.length,
    userVersion: 80,
  };
}

function schemaDefinition(db: StateDb): unknown {
  const objects = db.raw.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
    .all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>;
  return {
    // ALTER TABLE may append a missing column in a different physical order.
    // Column names, types, defaults and constraints must still agree, as must
    // every index, trigger and view. Fresh creation separately pins exact SQL.
    objects: objects.map(row => ({ ...row, sql: row.type === "table" ? null : row.sql })),
    tables: objects.filter(row => row.type === "table").map(row => ({
      name: row.name,
      columns: db.raw.prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY name').all(row.name),
    })),
    userVersion: db.raw.pragma("user_version", { simple: true }),
  };
}

afterEach(() => vi.unstubAllEnvs());

it("retains the exact pre-extraction SQLite schema beneath later migrations", () => {
  const db = openFreshStateDb(":memory:");
  try {
    const actual = schemaAtV80(db);
    expect(db.raw.pragma("user_version", { simple: true })).toBe(CURRENT_STATE_DB_USER_VERSION);
    if (process.env.UPDATE_SHARED_SQLITE_SCHEMA_ORACLE === "1") {
      writeFileSync(oraclePath, JSON.stringify(actual, null, 2) + "\n");
    }
    expect(actual).toEqual(JSON.parse(readFileSync(oraclePath, "utf8")));
  } finally { db.close(); }
});

it("binds desktop adapters and state compatibility exports to one portable implementation", () => {
  expect(DesktopStateDb).toBe(SharedStateDb);
  expect(StateDb).toBe(SharedStateDb);
  expect(CURRENT_STATE_DB_USER_VERSION).toBe(SHARED_STATE_DB_USER_VERSION);
});

// These are old profile shapes already supported by the versioned ladder.
// SQLite's schema, rather than a list of expected columns, is the oracle.
const upgrades = [
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP TABLE codex_artifact_cursors" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP TABLE pwf3_command_events" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP TABLE factory_dispatch_receipts; DROP TABLE factory_dispatch_intents; DROP TABLE factory_work_holders" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP TABLE assigned_agents; DROP TABLE assigned_dispatches; DROP TABLE assigned_waiters; DROP TABLE assigned_isolated_starts; DROP TABLE assigned_threads; DROP TABLE task_edges; DROP TRIGGER task_handoff_insert; DROP TRIGGER task_handoff_update; DROP TRIGGER task_handoff_delete; DROP VIEW task_handoff_source; DROP TABLE task_handoffs" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP TABLE automation_savings; DROP VIEW automation_savings_usage; DROP INDEX automation_runs_completed; DROP INDEX automation_dreaming_schedule; ALTER TABLE factory_workflow_runs DROP COLUMN turn_ids_json" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP INDEX dreaming_corrections; DROP INDEX dreaming_reviews" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP INDEX dreaming_builds; DROP INDEX dreaming_guidance; DROP TABLE factory_portfolio_efforts; DROP TABLE factory_portfolios" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP INDEX dreaming_open_reviews; ALTER TABLE thread_todos DROP COLUMN dreaming_review_json" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP TABLE thread_tool_turn_summaries; ALTER TABLE thread_tool_invocations DROP COLUMN incident_only" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP TABLE workflow_graph_versions; DROP TABLE workflow_graph_runs; DROP TABLE workflow_graph_steps" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP TABLE workflow_forge_admissions; DROP TABLE workflow_forge_bindings; DROP TABLE workflow_setup_history; DROP TABLE workflow_bindings" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP TABLE script_versions; DROP TABLE script_kv; DROP TABLE script_runs" },
  { version: 70, sql: "ALTER TABLE thread_usage_lines DROP COLUMN account_key" },
  { version: 72, sql: "ALTER TABLE thread_todos DROP COLUMN items_json" },
  { version: 73, sql: "DROP TABLE durable_turn_requests" },
  { version: 74, sql: "DROP TABLE thread_reviews" },
  { version: 76, sql: "DROP TABLE thread_dependencies" },
  { version: 77, sql: "DROP INDEX idx_thread_todos_dependency; ALTER TABLE thread_todos DROP COLUMN dependency_id" },
  { version: 80, sql: "DROP TABLE durable_turn_requests; DROP TABLE thread_reviews; DROP TABLE owner_jobs" },
  { version: 82, sql: "ALTER TABLE thread_usage_lines DROP COLUMN request_pricing; DROP TABLE thread_automatic_wake_guards; DROP TABLE thread_automatic_wake_admissions; DROP TABLE thread_automatic_wake_reviews" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP INDEX idx_pr_status_watches_retry; DROP INDEX idx_pr_status_watches_history" },
  { version: CURRENT_STATE_DB_USER_VERSION, sql: "DROP INDEX idx_thread_usage_turns_pending_acp_compaction; DROP INDEX idx_thread_usage_turns_acp_context; ALTER TABLE thread_usage_turns DROP COLUMN acp_compaction_before_tokens" },
  {
    version: 89,
    sql: [
      "CREATE INDEX idx_thread_usage_lines_identity ON thread_usage_lines(backend, thread_id)",
      "DROP INDEX idx_thread_usage_lines_parent",
      "CREATE INDEX idx_thread_usage_lines_parent ON thread_usage_lines(provider, backend, parent_thread_id, created_at DESC)",
      "DROP INDEX idx_thread_usage_lines_summary_parent",
      "CREATE INDEX idx_thread_usage_lines_summary_parent ON thread_usage_lines(provider, backend, currency, parent_thread_id) WHERE status != 'superseded'",
      "DROP INDEX idx_thread_usage_lines_activity_completed",
      "DROP INDEX idx_thread_usage_lines_activity_open",
      "DROP INDEX idx_thread_usage_turns_activity_completed",
      "DROP TRIGGER thread_pricing_summary_delta_update",
      "CREATE TRIGGER thread_pricing_summary_delta_update AFTER UPDATE OF total_cost_micros, updated_at ON thread_usage_lines BEGIN SELECT 1; END",
    ].join("; "),
  },
] as const;

it.each(upgrades)("upgrades v$version ($sql) and reopens without losing metadata or adding writes", async ({ version, sql }) => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("shared-sqlite-upgrade-");
  const metadata = [
    { id: "empty-thread", seenAt: 0, title: "", pinnedRank: "", parent: { backend: "codex", threadId: "" } },
    { id: "fixture-thread", seenAt: 2_147_483_648, title: "親スレッド's\0 title", pinnedRank: "a1",
      parent: { backend: "claude", threadId: "thread-😀" } },
  ].map(({ id, seenAt, ...payload }) => ({ id, seenAt, payload: JSON.stringify(payload), secret: Buffer.from(payload.title) }));
  let db: StateDb | undefined;
  try {
    db = StateDb.open(dbPath, { profileName: "fixture" });
    const initialSchema = schemaDefinition(db);
    const insert = db.raw.prepare("INSERT INTO threads(thread_id, last_seen_at, payload) VALUES (?, ?, ?)");
    for (const { id, seenAt, payload, secret } of metadata) {
      insert.run(id, seenAt, payload);
      db.setSecret(id, secret);
    }
    db.raw.exec(sql);
    db.raw.pragma(`user_version = ${version}`);
    db.close();
    db = undefined;
    // All three imports are the same class, as asserted above. Open each
    // migrated shape through every public binding and check steady-state writes.
    for (const [index, host] of hosts.entries()) {
      const reopened = await measureSqliteWrites(() => host.open(dbPath));
      db = reopened.result;
      if (index > 0) expect(reopened.writes.commits).toBe(0);
      const reads = await measureSqliteWrites(() => {
        expect(schemaDefinition(db!)).toEqual(initialSchema);
        expect(db!.getMeta("profile_name")).toBe("fixture");
        const read = db!.raw.prepare("SELECT payload, last_seen_at FROM threads WHERE thread_id = ?");
        for (const { id, seenAt, payload, secret } of metadata) {
          expect(db!.getSecret(id)).toEqual(secret);
          expect(read.get(id)).toEqual({ payload, last_seen_at: seenAt });
        }
      });
      expect(reads.writes.commits).toBe(0);
      db.close();
      db = undefined;
    }
  } finally {
    db?.close();
    removeTempStateDbDir(tempDir);
  }
});

it.each([
  { variant: "default", value: "" },
  { variant: "deferred", value: "owner's metadata" },
  { variant: "immediate", value: "候補😀" },
  { variant: "exclusive", value: "x".repeat(4096) },
] as const)("makes $variant commits visible to every binding and rolls back refusals", async ({ variant, value }) => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("shared-sqlite-transactions-");
  const connections: StateDb[] = [];
  try {
    for (const host of hosts) connections.push(host.open(dbPath));
    let previous: string | undefined;
    for (const [index, writer] of connections.entries()) {
      const next = index === 0 ? value : `${value}:${index}`;
      const refuse = writer.raw.transaction(() => {
        writer.setMeta("fixture-value", next);
        throw new Error("fixture rollback");
      });
      const rolledBack = await measureSqliteWrites(() =>
        expect(() => refuse[variant]()).toThrow("fixture rollback"));
      expect(rolledBack.writes.commits).toBe(0);
      for (const reader of connections) expect(reader.getMeta("fixture-value")).toBe(previous);

      const commit = writer.raw.transaction(() => writer.setMeta("fixture-value", next));
      const committed = await measureSqliteWrites(() => commit[variant]());
      expect(committed.writes.commits).toBe(1);
      for (const reader of connections) expect(reader.getMeta("fixture-value")).toBe(next);
      previous = next;
    }
  } finally {
    for (const db of connections) db.close();
    removeTempStateDbDir(tempDir);
  }
});
