import type BetterSqlite3 from "better-sqlite3";
import {
  buildThreadIdentityKey,
  parseThreadIdentityKey,
  type ThreadIdentityKeyParts,
  type ThreadSubAgentSummary,
} from "@pwragent/shared/contracts/navigation";
import { type FailedSubAgentAttempt } from "@pwragent/shared/contracts/agent";
import { type SubAgentLens } from "@pwragent/shared/subagent-kind";
import { type TokenMiserGateAccountingTotals } from "@pwragent/shared/token-miser-savings-summary";
import { LegacyPayloadArrayMove } from "./legacy-payload-array-move";
import { prepareSqliteRead } from "./sqlite-prepared-read";

/**
 * Durable sub-agent and Token Miser gate cards, one row per card.
 *
 * Cards used to live in the parent's `threads.payload.subAgents` array, which
 * grew without bound (thousands of gate cards on busy threads) and made every
 * overlay read parse, and every overlay write rewrite, all of them. Here a
 * card write touches its own row and an overlay read touches none.
 *
 * `thread_id` is the parent's `threads.thread_id` storage key. The card body
 * stays JSON because its shape keeps changing; only fields a query filters or
 * orders on are columns.
 *
 * Older PwrAgent builds that share the profile still write the whole payload,
 * including any `subAgents` array they hold. The capture triggers move such an
 * array into this table inside the writer's own transaction, so an older
 * build can add or update cards but never erase them. They cannot delete
 * cards either; only this build's code removes card rows.
 */
const TABLES = `
CREATE TABLE IF NOT EXISTS thread_sub_agents (
  thread_id TEXT NOT NULL,
  monitor_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  status TEXT NOT NULL,
  backend TEXT,
  monitor_thread_id TEXT,
  card TEXT NOT NULL,
  PRIMARY KEY (thread_id, monitor_id)
);
CREATE INDEX IF NOT EXISTS thread_sub_agents_by_created
  ON thread_sub_agents(thread_id, created_at DESC, monitor_id);
CREATE INDEX IF NOT EXISTS thread_sub_agents_child
  ON thread_sub_agents(monitor_thread_id, thread_id, backend)
  WHERE monitor_thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS thread_sub_agents_attention
  ON thread_sub_agents(thread_id)
  WHERE completed_at IS NULL OR status IN ('failed', 'failure');
CREATE INDEX IF NOT EXISTS thread_sub_agents_ended_monitors
  ON thread_sub_agents(thread_id, completed_at DESC, monitor_id)
  WHERE monitor_id >= 'monitor-' AND monitor_id < 'monitor.' AND completed_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS thread_sub_agent_revisions (
  thread_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  card_count INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS thread_sub_agent_revisions_insert
AFTER INSERT ON thread_sub_agents BEGIN
  INSERT INTO thread_sub_agent_revisions(thread_id, revision, card_count) VALUES (NEW.thread_id, 1, 1)
    ON CONFLICT(thread_id) DO UPDATE SET revision = revision + 1, card_count = card_count + 1;
END;
CREATE TRIGGER IF NOT EXISTS thread_sub_agent_revisions_update
AFTER UPDATE ON thread_sub_agents BEGIN
  UPDATE thread_sub_agent_revisions SET revision = revision + 1,
    card_count = card_count - (OLD.thread_id IS NOT NEW.thread_id)
    WHERE thread_id = OLD.thread_id;
  -- A rekeyed card moves its count to the new parent.
  INSERT INTO thread_sub_agent_revisions(thread_id, revision, card_count)
    SELECT NEW.thread_id, 1, 1 WHERE OLD.thread_id IS NOT NEW.thread_id
    ON CONFLICT(thread_id) DO UPDATE SET revision = revision + 1, card_count = card_count + 1;
END;
CREATE TRIGGER IF NOT EXISTS thread_sub_agent_revisions_delete
AFTER DELETE ON thread_sub_agents BEGIN
  UPDATE thread_sub_agent_revisions SET revision = revision + 1, card_count = card_count - 1
    WHERE thread_id = OLD.thread_id;
END;
`;

/** One statement shared by both capture triggers; NEW is the `threads` row. */
const CAPTURE_BODY = `
  INSERT INTO thread_sub_agents(thread_id, monitor_id, created_at, updated_at, completed_at, status, backend, monitor_thread_id, card)
  SELECT NEW.thread_id, json_extract(value, '$.monitorId'),
    coalesce(json_extract(value, '$.createdAt'), 0), coalesce(json_extract(value, '$.updatedAt'), 0),
    json_extract(value, '$.completedAt'), coalesce(json_extract(value, '$.status'), ''),
    json_extract(value, '$.backend'),
    CASE WHEN json_type(value, '$.monitorThreadId') = 'text' THEN json_extract(value, '$.monitorThreadId') END, value
  FROM json_each(NEW.payload, '$.subAgents')
  WHERE type = 'object' AND json_type(value, '$.monitorId') = 'text'
  ON CONFLICT(thread_id, monitor_id) DO UPDATE SET
    created_at = excluded.created_at, updated_at = excluded.updated_at, completed_at = excluded.completed_at,
    status = excluded.status, backend = excluded.backend, monitor_thread_id = excluded.monitor_thread_id, card = excluded.card
  WHERE excluded.updated_at >= thread_sub_agents.updated_at AND thread_sub_agents.card IS NOT excluded.card;
  UPDATE threads SET payload = json_remove(payload, '$.subAgents') WHERE thread_id = NEW.thread_id;
`;

const HAS_CARD_ARRAY = `CASE WHEN json_valid(NEW.payload) THEN json_type(NEW.payload, '$.subAgents') = 'array' ELSE 0 END`;

const CAPTURE_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS thread_sub_agents_capture_insert
AFTER INSERT ON threads WHEN ${HAS_CARD_ARRAY} BEGIN ${CAPTURE_BODY} END;
CREATE TRIGGER IF NOT EXISTS thread_sub_agents_capture_update
AFTER UPDATE OF payload ON threads WHEN ${HAS_CARD_ARRAY} BEGIN ${CAPTURE_BODY} END;
`;

/**
 * Managed-child membership is cached by the navigation relationship
 * generation. Card rows now carry that membership, so they bump it too.
 */
const GENERATION_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS thread_sub_agents_generation_insert
AFTER INSERT ON thread_sub_agents WHEN NEW.monitor_thread_id IS NOT NULL BEGIN
  UPDATE thread_navigation_relationship_generation SET generation = generation + 1 WHERE singleton = 1;
END;
CREATE TRIGGER IF NOT EXISTS thread_sub_agents_generation_update
AFTER UPDATE ON thread_sub_agents
WHEN OLD.monitor_thread_id IS NOT NEW.monitor_thread_id
  OR OLD.backend IS NOT NEW.backend
  OR OLD.thread_id IS NOT NEW.thread_id BEGIN
  UPDATE thread_navigation_relationship_generation SET generation = generation + 1 WHERE singleton = 1;
END;
CREATE TRIGGER IF NOT EXISTS thread_sub_agents_generation_delete
AFTER DELETE ON thread_sub_agents WHEN OLD.monitor_thread_id IS NOT NULL BEGIN
  UPDATE thread_navigation_relationship_generation SET generation = generation + 1 WHERE singleton = 1;
END;
`;

/**
 * The sub-agents panel's lens, from the monitor id alone. This is
 * `subAgentLens` in `@pwragent/shared` (subagent-kind.ts) restated in SQL.
 * The lens index stores it at write time, whichever build writes the card,
 * and a query that repeats this exact expression reads it from the index.
 * (A generated column would not: SQLite reads one from the table row, so
 * counting a lens would visit every row in it.)
 */
export const THREAD_SUB_AGENT_LENS_SQL = `(CASE
  WHEN substr(monitor_id, 1, 19) = 'system:token-miser:' THEN 'token-miser'
  WHEN substr(monitor_id, 1, 13) = 'codex-native:' THEN 'harness'
  WHEN substr(monitor_id, 1, 14) = 'claude-native:' THEN 'harness'
  WHEN substr(monitor_id, 1, 11) = 'acp-native:' THEN 'harness'
  ELSE 'pwragent' END)`;
/**
 * `_v3` added ACP native sub-agents to the harness lens. Earlier indexes
 * (`_v1`, `_v2`) stay: older builds sharing the profile name them with
 * INDEXED BY, which fails outright when an index is missing.
 */
const LENS_INDEX = `CREATE INDEX IF NOT EXISTS thread_sub_agents_by_lens_v3
  ON thread_sub_agents(thread_id, ${THREAD_SUB_AGENT_LENS_SQL}, created_at DESC, monitor_id)`;

// Keep composer decisions outside the card table so its history revision
// changes only when a card changes. One row is enough for each monitor.
const FAILURE_DISMISSALS = `CREATE TABLE IF NOT EXISTS thread_sub_agent_failure_dismissals (
  thread_id TEXT NOT NULL,
  monitor_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  PRIMARY KEY (thread_id, monitor_id),
  FOREIGN KEY (thread_id, monitor_id) REFERENCES thread_sub_agents(thread_id, monitor_id)
    ON UPDATE CASCADE ON DELETE CASCADE
) WITHOUT ROWID`;

/**
 * Per-thread sums over the Token Miser gate cards, for the Pricing savings
 * fallback (`TokenMiserGateAccountingTotals` in `@pwragent/shared`), so it
 * never reads the cards. One gate's share of each sum is defined once, in this
 * view, and `totalTokenMiserGateAccountings` is the same reduction in
 * TypeScript; the two must agree. A card that is not valid JSON has no share,
 * as it has no card when read.
 */
const GATE_SHARES_VIEW = `CREATE VIEW IF NOT EXISTS thread_sub_agent_gate_shares AS
SELECT thread_id, monitor_id,
  1 AS gate_count,
  priced AS gate_priced,
  CASE WHEN priced AND json_type(accounting, '$.disposition') IS NOT NULL THEN 1 ELSE 0 END AS gate_disposition,
  CASE WHEN priced AND json_extract(accounting, '$.disposition') IS 'passed_through' THEN 1 ELSE 0 END AS gate_passed_through,
  CASE WHEN priced AND json_extract(accounting, '$.disposition') IS 'summarized' THEN 1 ELSE 0 END AS gate_summarized,
  CASE WHEN priced AND json_type(accounting, '$.decisionSource') IS NOT NULL THEN 1 ELSE 0 END AS gate_decision_source,
  CASE WHEN priced AND json_extract(accounting, '$.decisionSource') IS 'helper' THEN 1 ELSE 0 END AS gate_helper,
  CASE WHEN priced THEN coalesce(json_extract(accounting, '$.baselineParentCostMicros'), 0)
    + coalesce(json_extract(accounting, '$.cachedBaselineCostMicros'), 0) ELSE 0 END AS gate_without_micros,
  CASE WHEN priced THEN coalesce(json_extract(accounting, '$.gateCostMicros'), 0) ELSE 0 END AS gate_cost_micros,
  CASE WHEN priced THEN coalesce(json_extract(accounting, '$.revealedParentCostMicros'), 0)
    + coalesce(json_extract(accounting, '$.cachedRevealedCostMicros'), 0) ELSE 0 END AS gate_revealed_micros,
  CASE WHEN priced THEN coalesce(json_extract(accounting, '$.savingsMicros'), 0) ELSE 0 END AS gate_savings_micros,
  CASE WHEN priced THEN coalesce(json_extract(accounting, '$.baselineParentTokens'), 0)
    - coalesce(json_extract(accounting, '$.revealedParentTokens'), 0) ELSE 0 END AS gate_avoided_tokens
FROM (
  SELECT thread_id, monitor_id, json_extract(card, '$.tokenMiserAccounting') AS accounting,
    coalesce(json_type(card, '$.tokenMiserAccounting') = 'object', 0) AS priced
  FROM thread_sub_agents
  WHERE monitor_id >= 'system:token-miser:' AND monitor_id < 'system:token-miser;' AND json_valid(card)
)`;

/**
 * The sums live on the revision row, which every card write already
 * rewrites, so keeping them adds no page to a write. A changed or removed
 * card takes its old share out before the write, and a new one adds its share
 * after it.
 */
const GATE_TOTAL_COLUMNS = `ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_priced INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_disposition INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_passed_through INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_summarized INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_decision_source INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_helper INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_without_micros INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_cost_micros INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_revealed_micros INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_savings_micros INTEGER NOT NULL DEFAULT 0;
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_avoided_tokens INTEGER NOT NULL DEFAULT 0;
-- Rows that exist now are summed on first read; rows added later start exact.
ALTER TABLE thread_sub_agent_revisions ADD COLUMN gate_totals_ready INTEGER NOT NULL DEFAULT 1;
UPDATE thread_sub_agent_revisions SET gate_totals_ready = 0;`;

const GATE_TOTAL_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS thread_sub_agent_gate_totals_insert
AFTER INSERT ON thread_sub_agents WHEN NEW.monitor_id >= 'system:token-miser:' AND NEW.monitor_id < 'system:token-miser;' BEGIN
  INSERT INTO thread_sub_agent_revisions(thread_id, revision, card_count,
    gate_count, gate_priced, gate_disposition, gate_passed_through, gate_summarized,
    gate_decision_source, gate_helper, gate_without_micros, gate_cost_micros,
    gate_revealed_micros, gate_savings_micros, gate_avoided_tokens)
  SELECT thread_id, 0, 0,
    gate_count, gate_priced, gate_disposition, gate_passed_through, gate_summarized,
    gate_decision_source, gate_helper, gate_without_micros, gate_cost_micros,
    gate_revealed_micros, gate_savings_micros, gate_avoided_tokens
  FROM thread_sub_agent_gate_shares WHERE thread_id = NEW.thread_id AND monitor_id = NEW.monitor_id
  ON CONFLICT(thread_id) DO UPDATE SET
    gate_count = gate_count + excluded.gate_count,
    gate_priced = gate_priced + excluded.gate_priced,
    gate_disposition = gate_disposition + excluded.gate_disposition,
    gate_passed_through = gate_passed_through + excluded.gate_passed_through,
    gate_summarized = gate_summarized + excluded.gate_summarized,
    gate_decision_source = gate_decision_source + excluded.gate_decision_source,
    gate_helper = gate_helper + excluded.gate_helper,
    gate_without_micros = gate_without_micros + excluded.gate_without_micros,
    gate_cost_micros = gate_cost_micros + excluded.gate_cost_micros,
    gate_revealed_micros = gate_revealed_micros + excluded.gate_revealed_micros,
    gate_savings_micros = gate_savings_micros + excluded.gate_savings_micros,
    gate_avoided_tokens = gate_avoided_tokens + excluded.gate_avoided_tokens;
END;
CREATE TRIGGER IF NOT EXISTS thread_sub_agent_gate_totals_update_old
BEFORE UPDATE ON thread_sub_agents WHEN OLD.monitor_id >= 'system:token-miser:' AND OLD.monitor_id < 'system:token-miser;' BEGIN
  UPDATE thread_sub_agent_revisions SET (
    gate_count, gate_priced, gate_disposition, gate_passed_through, gate_summarized,
    gate_decision_source, gate_helper, gate_without_micros, gate_cost_micros,
    gate_revealed_micros, gate_savings_micros, gate_avoided_tokens
  ) = (SELECT
    thread_sub_agent_revisions.gate_count - coalesce(sum(s.gate_count), 0),
    thread_sub_agent_revisions.gate_priced - coalesce(sum(s.gate_priced), 0),
    thread_sub_agent_revisions.gate_disposition - coalesce(sum(s.gate_disposition), 0),
    thread_sub_agent_revisions.gate_passed_through - coalesce(sum(s.gate_passed_through), 0),
    thread_sub_agent_revisions.gate_summarized - coalesce(sum(s.gate_summarized), 0),
    thread_sub_agent_revisions.gate_decision_source - coalesce(sum(s.gate_decision_source), 0),
    thread_sub_agent_revisions.gate_helper - coalesce(sum(s.gate_helper), 0),
    thread_sub_agent_revisions.gate_without_micros - coalesce(sum(s.gate_without_micros), 0),
    thread_sub_agent_revisions.gate_cost_micros - coalesce(sum(s.gate_cost_micros), 0),
    thread_sub_agent_revisions.gate_revealed_micros - coalesce(sum(s.gate_revealed_micros), 0),
    thread_sub_agent_revisions.gate_savings_micros - coalesce(sum(s.gate_savings_micros), 0),
    thread_sub_agent_revisions.gate_avoided_tokens - coalesce(sum(s.gate_avoided_tokens), 0)
    FROM thread_sub_agent_gate_shares AS s WHERE s.thread_id = OLD.thread_id AND s.monitor_id = OLD.monitor_id)
  WHERE thread_id = OLD.thread_id;
END;
CREATE TRIGGER IF NOT EXISTS thread_sub_agent_gate_totals_update_new
AFTER UPDATE ON thread_sub_agents WHEN NEW.monitor_id >= 'system:token-miser:' AND NEW.monitor_id < 'system:token-miser;' BEGIN
  INSERT INTO thread_sub_agent_revisions(thread_id, revision, card_count,
    gate_count, gate_priced, gate_disposition, gate_passed_through, gate_summarized,
    gate_decision_source, gate_helper, gate_without_micros, gate_cost_micros,
    gate_revealed_micros, gate_savings_micros, gate_avoided_tokens)
  SELECT thread_id, 0, 0,
    gate_count, gate_priced, gate_disposition, gate_passed_through, gate_summarized,
    gate_decision_source, gate_helper, gate_without_micros, gate_cost_micros,
    gate_revealed_micros, gate_savings_micros, gate_avoided_tokens
  FROM thread_sub_agent_gate_shares WHERE thread_id = NEW.thread_id AND monitor_id = NEW.monitor_id
  ON CONFLICT(thread_id) DO UPDATE SET
    gate_count = gate_count + excluded.gate_count,
    gate_priced = gate_priced + excluded.gate_priced,
    gate_disposition = gate_disposition + excluded.gate_disposition,
    gate_passed_through = gate_passed_through + excluded.gate_passed_through,
    gate_summarized = gate_summarized + excluded.gate_summarized,
    gate_decision_source = gate_decision_source + excluded.gate_decision_source,
    gate_helper = gate_helper + excluded.gate_helper,
    gate_without_micros = gate_without_micros + excluded.gate_without_micros,
    gate_cost_micros = gate_cost_micros + excluded.gate_cost_micros,
    gate_revealed_micros = gate_revealed_micros + excluded.gate_revealed_micros,
    gate_savings_micros = gate_savings_micros + excluded.gate_savings_micros,
    gate_avoided_tokens = gate_avoided_tokens + excluded.gate_avoided_tokens;
END;
CREATE TRIGGER IF NOT EXISTS thread_sub_agent_gate_totals_delete
BEFORE DELETE ON thread_sub_agents WHEN OLD.monitor_id >= 'system:token-miser:' AND OLD.monitor_id < 'system:token-miser;' BEGIN
  UPDATE thread_sub_agent_revisions SET (
    gate_count, gate_priced, gate_disposition, gate_passed_through, gate_summarized,
    gate_decision_source, gate_helper, gate_without_micros, gate_cost_micros,
    gate_revealed_micros, gate_savings_micros, gate_avoided_tokens
  ) = (SELECT
    thread_sub_agent_revisions.gate_count - coalesce(sum(s.gate_count), 0),
    thread_sub_agent_revisions.gate_priced - coalesce(sum(s.gate_priced), 0),
    thread_sub_agent_revisions.gate_disposition - coalesce(sum(s.gate_disposition), 0),
    thread_sub_agent_revisions.gate_passed_through - coalesce(sum(s.gate_passed_through), 0),
    thread_sub_agent_revisions.gate_summarized - coalesce(sum(s.gate_summarized), 0),
    thread_sub_agent_revisions.gate_decision_source - coalesce(sum(s.gate_decision_source), 0),
    thread_sub_agent_revisions.gate_helper - coalesce(sum(s.gate_helper), 0),
    thread_sub_agent_revisions.gate_without_micros - coalesce(sum(s.gate_without_micros), 0),
    thread_sub_agent_revisions.gate_cost_micros - coalesce(sum(s.gate_cost_micros), 0),
    thread_sub_agent_revisions.gate_revealed_micros - coalesce(sum(s.gate_revealed_micros), 0),
    thread_sub_agent_revisions.gate_savings_micros - coalesce(sum(s.gate_savings_micros), 0),
    thread_sub_agent_revisions.gate_avoided_tokens - coalesce(sum(s.gate_avoided_tokens), 0)
    FROM thread_sub_agent_gate_shares AS s WHERE s.thread_id = OLD.thread_id AND s.monitor_id = OLD.monitor_id)
  WHERE thread_id = OLD.thread_id;
END;
`;

const RECOMPUTE_GATE_TOTALS = `UPDATE thread_sub_agent_revisions SET (
    gate_count, gate_priced, gate_disposition, gate_passed_through, gate_summarized,
    gate_decision_source, gate_helper, gate_without_micros, gate_cost_micros,
    gate_revealed_micros, gate_savings_micros, gate_avoided_tokens, gate_totals_ready
  ) = (SELECT count(*),
    coalesce(sum(s.gate_priced), 0), coalesce(sum(s.gate_disposition), 0),
    coalesce(sum(s.gate_passed_through), 0), coalesce(sum(s.gate_summarized), 0),
    coalesce(sum(s.gate_decision_source), 0), coalesce(sum(s.gate_helper), 0),
    coalesce(sum(s.gate_without_micros), 0), coalesce(sum(s.gate_cost_micros), 0),
    coalesce(sum(s.gate_revealed_micros), 0), coalesce(sum(s.gate_savings_micros), 0),
    coalesce(sum(s.gate_avoided_tokens), 0), 1
    FROM thread_sub_agent_gate_shares AS s WHERE s.thread_id = thread_sub_agent_revisions.thread_id)
  WHERE thread_id = ? AND gate_totals_ready = 0`;

const READ_GATE_TOTALS = `SELECT
    gate_count, gate_priced, gate_disposition, gate_passed_through, gate_summarized,
    gate_decision_source, gate_helper, gate_without_micros, gate_cost_micros,
    gate_revealed_micros, gate_savings_micros, gate_avoided_tokens, gate_totals_ready
  FROM thread_sub_agent_revisions WHERE thread_id = ?`;

type GateTotalsRow = {
  gate_count: number; gate_priced: number; gate_disposition: number; gate_passed_through: number;
  gate_summarized: number; gate_decision_source: number; gate_helper: number; gate_without_micros: number;
  gate_cost_micros: number; gate_revealed_micros: number; gate_savings_micros: number;
  gate_avoided_tokens: number; gate_totals_ready: number;
};

function columnNames(db: BetterSqlite3.Database, table: string): Set<string> {
  return new Set((db.prepare("SELECT name FROM pragma_table_xinfo(?)").all(table) as Array<{ name: string }>)
    .map((row) => row.name));
}

/**
 * The lens index, gate totals, and composer dismissal table are added once.
 * Later opens read the schema and write nothing. The index is built from the
 * card rows' leading columns, which never touches a card body. Adding the
 * totals marks every existing thread's stale. `ThreadSubAgentTable.gateTotals` sums one thread's on its
 * first read. Rows created afterwards start fresh, and the triggers keep them
 * current whichever build writes the card.
 */
export function ensureThreadSubAgentPanelSchema(db: BetterSqlite3.Database): void {
  if (!tableExists(db, "thread_sub_agents") || !tableExists(db, "thread_sub_agent_revisions")) return;
  const isCurrent = () =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'thread_sub_agents_by_lens_v3'").get() !== undefined
    && columnNames(db, "thread_sub_agent_revisions").has("gate_totals_ready")
    && tableExists(db, "thread_sub_agent_failure_dismissals");
  if (isCurrent()) return;
  db.transaction(() => {
    // Another opener may have added them while this connection waited.
    if (isCurrent()) return;
    db.exec(LENS_INDEX);
    db.exec(FAILURE_DISMISSALS);
    if (columnNames(db, "thread_sub_agent_revisions").has("gate_totals_ready")) return;
    db.exec(GATE_TOTAL_COLUMNS);
    db.exec(GATE_SHARES_VIEW);
    db.exec(GATE_TOTAL_TRIGGERS);
  }).immediate();
}

/** Set once every legacy payload array has been moved; later opens skip all scanning. */
export const THREAD_SUB_AGENTS_MOVED_META_KEY = "thread_sub_agents_moved_v1";

function tableExists(db: BetterSqlite3.Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * Idempotent. Runs from the versioned step and again after the ladder, so a
 * profile that another branch stamped with the same `user_version` converges.
 * Creates no rows and moves no data.
 */
export function ensureThreadSubAgentSchema(db: BetterSqlite3.Database): void {
  if (!tableExists(db, "threads")) return;
  db.exec(TABLES);
  db.exec(CAPTURE_TRIGGERS);
  if (tableExists(db, "thread_navigation_relationship_generation")) db.exec(GENERATION_TRIGGERS);
}

type CardRow = { card: string };

function parseCard(row: CardRow | undefined): ThreadSubAgentSummary | undefined {
  if (!row) return undefined;
  try {
    return JSON.parse(row.card) as ThreadSubAgentSummary;
  } catch {
    return undefined;
  }
}

function parseCards(rows: CardRow[]): ThreadSubAgentSummary[] {
  return rows.flatMap((row) => {
    const card = parseCard(row);
    return card ? [card] : [];
  });
}

/**
 * The child thread key a card names, with the legacy projection's rules: the
 * card's backend falls back to the parent's, ids are trimmed, and a card
 * naming its own parent is ignored. `parentStorageKey` is the card's `thread_id`.
 */
export function managedChildKeyFromCard(
  parentStorageKey: string,
  backend: string | null,
  monitorThreadId: unknown,
): string | undefined {
  return managedChildKeyFromParent(parseThreadIdentityKey(parentStorageKey), backend, monitorThreadId);
}

export function managedChildKeyFromParent(
  parent: ThreadIdentityKeyParts | undefined,
  backend: string | null,
  monitorThreadId: unknown,
): string | undefined {
  const childId = typeof monitorThreadId === "string" ? monitorThreadId.trim() : "";
  if (!parent || !childId) return undefined;
  const childBackend = (backend ?? parent.backend) as typeof parent.backend;
  if (childBackend === parent.backend && childId === parent.threadId) return undefined;
  return buildThreadIdentityKey(childBackend, childId);
}

/** The exclusive upper bound of the ids that start with `prefix`, for a primary-key range. */
function monitorIdPrefixEnd(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

/** The range of monitor ids reserved for Token Miser gate cards. */
export const TOKEN_MISER_MONITOR_ID_PREFIX = "system:token-miser:";
const TOKEN_MISER_MONITOR_ID_END = monitorIdPrefixEnd(TOKEN_MISER_MONITOR_ID_PREFIX);

export class ThreadSubAgentTable {
  private readonly move: LegacyPayloadArrayMove;

  constructor(
    private readonly db: BetterSqlite3.Database,
    meta: { get(key: string): string | undefined; set(key: string, value: string): void },
  ) {
    this.move = new LegacyPayloadArrayMove(db, meta, "subAgents", THREAD_SUB_AGENTS_MOVED_META_KEY);
  }

  /** True once no legacy payload array can remain, apart from an older writer's (which the triggers capture). */
  isMoveComplete(): boolean {
    return this.move.isComplete();
  }

  /** Move one thread's legacy array, if it still has one. */
  moveLegacyCards(storageKey: string): void {
    this.move.moveRow(storageKey);
  }

  /** One bounded slice of the one-time move; see `LegacyPayloadArrayMove.moveSlice`. */
  moveLegacyCardsSlice(afterRowid: number, byteBudget: number): number | undefined {
    return this.move.moveSlice(afterRowid, byteBudget);
  }

  /** Per-card upsert. An unchanged card writes nothing; the parent row is never touched. */
  upsert(storageKey: string, cards: readonly ThreadSubAgentSummary[]): void {
    if (cards.length === 0) return;
    const statement = this.db.prepare(`INSERT INTO thread_sub_agents(thread_id, monitor_id, created_at, updated_at,
        completed_at, status, backend, monitor_thread_id, card)
      VALUES (@threadId, @monitorId, @createdAt, @updatedAt, @completedAt, @status, @backend, @monitorThreadId, @card)
      ON CONFLICT(thread_id, monitor_id) DO UPDATE SET
        created_at = excluded.created_at, updated_at = excluded.updated_at, completed_at = excluded.completed_at,
        status = excluded.status, backend = excluded.backend, monitor_thread_id = excluded.monitor_thread_id,
        card = excluded.card
      WHERE thread_sub_agents.card IS NOT excluded.card`);
    const write = () => {
      for (const card of cards) {
        statement.run({
          threadId: storageKey,
          monitorId: card.monitorId,
          createdAt: card.createdAt ?? 0,
          updatedAt: card.updatedAt ?? 0,
          completedAt: card.completedAt ?? null,
          status: card.status ?? "",
          backend: card.backend ?? null,
          monitorThreadId: typeof card.monitorThreadId === "string" ? card.monitorThreadId : null,
          card: JSON.stringify(card),
        });
      }
    };
    if (cards.length === 1 || this.db.inTransaction) write();
    else this.db.transaction(write)();
  }

  get(storageKey: string, monitorId: string): ThreadSubAgentSummary | undefined {
    return parseCard(this.db.prepare(
      "SELECT card FROM thread_sub_agents WHERE thread_id = ? AND monitor_id = ?",
    ).get(storageKey, monitorId) as CardRow | undefined);
  }

  /** Every card, newest first. Reserve for consumers that genuinely need the whole set. */
  list(storageKey: string, options?: { excludeTokenMiser?: boolean }): ThreadSubAgentSummary[] {
    const rows = options?.excludeTokenMiser
      ? this.db.prepare(`SELECT card FROM thread_sub_agents WHERE thread_id = ?
          AND NOT (monitor_id >= ? AND monitor_id < ?)
          ORDER BY created_at DESC, monitor_id`).all(storageKey, TOKEN_MISER_MONITOR_ID_PREFIX, TOKEN_MISER_MONITOR_ID_END)
      : this.db.prepare(`SELECT card FROM thread_sub_agents WHERE thread_id = ?
          ORDER BY created_at DESC, monitor_id`).all(storageKey);
    return parseCards(rows as CardRow[]);
  }

  /** The named cards that exist, in no particular order. */
  getMany(storageKey: string, monitorIds: readonly string[]): ThreadSubAgentSummary[] {
    if (monitorIds.length === 0) return [];
    return parseCards(prepareSqliteRead(this.db, `SELECT card FROM thread_sub_agents
      WHERE thread_id = ? AND monitor_id IN (SELECT value FROM json_each(?))`)
      .all(storageKey, JSON.stringify([...new Set(monitorIds)])) as CardRow[]);
  }

  /**
   * Cards per panel lens, as `isThreadSubAgentVisibleInPanel` filters them at
   * `visibleSince` (the oldest activity a finished native worker may have).
   * The other two lenses count from the lens index alone; only harness rows
   * are read, to test their age.
   */
  lensCounts(storageKey: string, visibleSince: number, excludeMonitorIds: readonly string[] = []): Record<SubAgentLens, number> {
    const excluded = JSON.stringify([...new Set(excludeMonitorIds)]);
    // Each query repeats the index's lens expression exactly, which is what
    // lets SQLite read the lens from the index; the plan test pins it.
    // `isThreadSubAgentVisibleInPanel` hides the cards an earlier build wrote
    // for decision batches (`DECISION_BATCH_SUBAGENT_MONITOR_ID_PREFIX`),
    // whatever their status. They fall in the pwragent lens.
    const count = this.db.prepare(`SELECT count(*) AS count FROM thread_sub_agents INDEXED BY thread_sub_agents_by_lens_v3
      WHERE thread_id = ? AND (CASE
          WHEN substr(monitor_id, 1, 19) = 'system:token-miser:' THEN 'token-miser'
          WHEN substr(monitor_id, 1, 13) = 'codex-native:' THEN 'harness'
          WHEN substr(monitor_id, 1, 14) = 'claude-native:' THEN 'harness'
          WHEN substr(monitor_id, 1, 11) = 'acp-native:' THEN 'harness'
          ELSE 'pwragent' END) = ?
        AND monitor_id NOT IN (SELECT value FROM json_each(?))
        AND substr(monitor_id, 1, 22) <> 'system:decision-batch:'`);
    // `isThreadSubAgentVisibleInPanel` (subagent-visibility.ts) in SQL: a
    // finished native worker leaves the panel a day after it last moved. A
    // card that is not JSON is skipped, as `parseCards` skips it, rather than
    // failing the read.
    const harness = this.db.prepare(`SELECT count(*) AS count FROM thread_sub_agents INDEXED BY thread_sub_agents_by_lens_v3
      WHERE thread_id = ? AND (CASE
          WHEN substr(monitor_id, 1, 19) = 'system:token-miser:' THEN 'token-miser'
          WHEN substr(monitor_id, 1, 13) = 'codex-native:' THEN 'harness'
          WHEN substr(monitor_id, 1, 14) = 'claude-native:' THEN 'harness'
          WHEN substr(monitor_id, 1, 11) = 'acp-native:' THEN 'harness'
          ELSE 'pwragent' END) = 'harness'
        AND monitor_id NOT IN (SELECT value FROM json_each(?))
        AND json_valid(card) AND NOT (
          (status IN ('success', 'failure', 'cancelled')
            OR json_type(card, '$.completedAt') IS NOT NULL
            OR json_type(card, '$.outcome') IS NOT NULL
            OR json_type(card, '$.completionSource') IS NOT NULL)
          AND coalesce(completed_at, updated_at) < ?)`);
    return {
      harness: (harness.get(storageKey, excluded, visibleSince) as { count: number }).count,
      pwragent: (count.get(storageKey, "pwragent", excluded) as { count: number }).count,
      "token-miser": (count.get(storageKey, "token-miser", excluded) as { count: number }).count,
    };
  }

  /** One page of a lens, newest first, read from the lens index; only the page's cards are parsed. */
  lensPage(params: {
    storageKey: string;
    lens: SubAgentLens;
    visibleSince: number;
    excludeMonitorIds?: readonly string[];
    offset: number;
    limit: number;
  }): ThreadSubAgentSummary[] {
    const excluded = JSON.stringify([...new Set(params.excludeMonitorIds ?? [])]);
    const rows = params.lens === "harness"
      ? this.db.prepare(`SELECT card FROM thread_sub_agents INDEXED BY thread_sub_agents_by_lens_v3
          WHERE thread_id = ? AND (CASE
          WHEN substr(monitor_id, 1, 19) = 'system:token-miser:' THEN 'token-miser'
          WHEN substr(monitor_id, 1, 13) = 'codex-native:' THEN 'harness'
          WHEN substr(monitor_id, 1, 14) = 'claude-native:' THEN 'harness'
          WHEN substr(monitor_id, 1, 11) = 'acp-native:' THEN 'harness'
          ELSE 'pwragent' END) = 'harness'
            AND monitor_id NOT IN (SELECT value FROM json_each(?))
            AND json_valid(card) AND NOT (
          (status IN ('success', 'failure', 'cancelled')
            OR json_type(card, '$.completedAt') IS NOT NULL
            OR json_type(card, '$.outcome') IS NOT NULL
            OR json_type(card, '$.completionSource') IS NOT NULL)
          AND coalesce(completed_at, updated_at) < ?)
          ORDER BY created_at DESC, monitor_id LIMIT ? OFFSET ?`)
        .all(params.storageKey, excluded, params.visibleSince, params.limit, params.offset)
      : this.db.prepare(`SELECT card FROM thread_sub_agents INDEXED BY thread_sub_agents_by_lens_v3
          WHERE thread_id = ? AND (CASE
          WHEN substr(monitor_id, 1, 19) = 'system:token-miser:' THEN 'token-miser'
          WHEN substr(monitor_id, 1, 13) = 'codex-native:' THEN 'harness'
          WHEN substr(monitor_id, 1, 14) = 'claude-native:' THEN 'harness'
          WHEN substr(monitor_id, 1, 11) = 'acp-native:' THEN 'harness'
          ELSE 'pwragent' END) = ?
            AND monitor_id NOT IN (SELECT value FROM json_each(?))
            AND substr(monitor_id, 1, 22) <> 'system:decision-batch:'
          ORDER BY created_at DESC, monitor_id LIMIT ? OFFSET ?`)
        .all(params.storageKey, params.lens, excluded, params.limit, params.offset);
    return parseCards(rows as CardRow[]);
  }

  /** One page of every card, newest first, read from the created index; only the page's cards are parsed. */
  page(params: {
    storageKey: string;
    excludeMonitorIds?: readonly string[];
    offset: number;
    limit: number;
  }): ThreadSubAgentSummary[] {
    const excluded = JSON.stringify([...new Set(params.excludeMonitorIds ?? [])]);
    return parseCards(this.db.prepare(`SELECT card FROM thread_sub_agents INDEXED BY thread_sub_agents_by_created
      WHERE thread_id = ? AND monitor_id NOT IN (SELECT value FROM json_each(?))
      ORDER BY created_at DESC, monitor_id LIMIT ? OFFSET ?`)
      .all(params.storageKey, excluded, params.limit, params.offset) as CardRow[]);
  }

  endedMonitors(storageKey: string, limit: number, includeReviewEvidence?: boolean): ThreadSubAgentSummary[] {
    if (includeReviewEvidence) {
      return parseCards(this.db.prepare(`SELECT card FROM thread_sub_agents INDEXED BY thread_sub_agents_by_created WHERE thread_id = ?
        AND monitor_id >= 'monitor-' AND monitor_id < 'monitor.' AND completed_at IS NOT NULL
        ORDER BY created_at DESC, monitor_id LIMIT ?`).all(storageKey, limit) as CardRow[]);
    }
    return this.db.prepare(`SELECT monitor_id AS monitorId, substr(json_extract(card, '$.task'), 1, 600) AS task,
      status, created_at AS createdAt, updated_at AS updatedAt, completed_at AS completedAt,
      json_extract(card, '$.outcome') AS outcome
      FROM thread_sub_agents WHERE thread_id = ?
        AND monitor_id >= 'monitor-' AND monitor_id < 'monitor.' AND completed_at IS NOT NULL
      ORDER BY completed_at DESC, monitor_id LIMIT ?`).all(storageKey, limit) as ThreadSubAgentSummary[];
  }

  /**
   * The requested thread keys that are PwrAgent monitor workers whose every
   * card has ended. A key also named by an unfinished card, or by any other
   * kind of card (a provider-native sub-agent is the provider's own thread),
   * is not returned.
   */
  finishedMonitorWorkerThreadKeys(threadKeys: readonly string[]): Set<string> {
    const wanted = new Set(threadKeys);
    const ids = [...new Set(threadKeys.flatMap((key) => {
      const threadId = parseThreadIdentityKey(key)?.threadId;
      return threadId ? [threadId] : [];
    }))];
    if (ids.length === 0) return new Set();
    const rows = this.db.prepare(`SELECT thread_id, monitor_id, backend, monitor_thread_id, completed_at
      FROM thread_sub_agents
      WHERE monitor_thread_id IS NOT NULL AND monitor_thread_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as Array<{
        thread_id: string;
        monitor_id: string;
        backend: string | null;
        monitor_thread_id: string;
        completed_at: number | null;
      }>;
    const finished = new Set<string>();
    const unfinished = new Set<string>();
    for (const row of rows) {
      const key = managedChildKeyFromCard(row.thread_id, row.backend, row.monitor_thread_id);
      if (!key || !wanted.has(key)) continue;
      const monitorWorker = row.monitor_id.startsWith("monitor-");
      if (monitorWorker && row.completed_at !== null) finished.add(key);
      else unfinished.add(key);
    }
    for (const key of unfinished) finished.delete(key);
    return finished;
  }

  /**
   * The thread's stored gate totals. A thread that predates the columns has
   * its totals summed from its gate cards once, on this first read.
   */
  initializeGateTotals(storageKey: string): void {
    const pending = this.db.prepare("SELECT 1 FROM thread_sub_agent_revisions WHERE thread_id = ? AND gate_totals_ready = 0").get(storageKey);
    if (pending) this.db.transaction(() => this.db.prepare(RECOMPUTE_GATE_TOTALS).run(storageKey)).immediate();
  }

  gateTotals(storageKey: string): TokenMiserGateAccountingTotals {
    const row = this.db.prepare(READ_GATE_TOTALS).get(storageKey) as GateTotalsRow | undefined;
    return {
      gateCount: row?.gate_count ?? 0,
      pricedCount: row?.gate_priced ?? 0,
      dispositionCount: row?.gate_disposition ?? 0,
      passedThroughCount: row?.gate_passed_through ?? 0,
      summarizedCount: row?.gate_summarized ?? 0,
      decisionSourceCount: row?.gate_decision_source ?? 0,
      helperCount: row?.gate_helper ?? 0,
      terms: {
        withoutGateCostMicros: row?.gate_without_micros ?? 0,
        gateCostMicros: row?.gate_cost_micros ?? 0,
        revealedCostMicros: row?.gate_revealed_micros ?? 0,
        savingsMicros: row?.gate_savings_micros ?? 0,
      },
      avoidedParentTokens: row?.gate_avoided_tokens ?? 0,
    };
  }

  /**
   * Visible harness-native sub-agent rows for navigation disclosure, read
   * directly from the lens index in one batched query. Skips Token Miser and
   * PwrAgent monitor cards completely and never parses full card JSON.
   */
  listVisibleHarnessNavigationWorkers(
    storageKeys: readonly string[],
    visibleSince: number,
  ): Array<{
    threadId: string;
    monitorId: string;
    monitorThreadId: string | null;
    terminal: boolean;
    activityAt: number | null;
  }> {
    const uniqueKeys = [...new Set(storageKeys)];
    if (uniqueKeys.length === 0) return [];
    const rows = prepareSqliteRead(this.db, `SELECT
        cards.thread_id AS thread_id,
        cards.monitor_id AS monitor_id,
        cards.monitor_thread_id AS monitor_thread_id,
        (cards.status IN ('success', 'failure', 'cancelled')) AS terminal,
        coalesce(json_extract(cards.card, '$.updatedAt'), json_extract(cards.card, '$.createdAt')) AS activity_at
      FROM json_each(?) AS requested
      JOIN thread_sub_agents AS cards INDEXED BY thread_sub_agents_by_lens_v3
        ON cards.thread_id = requested.value
        AND (CASE
          WHEN substr(cards.monitor_id, 1, 19) = 'system:token-miser:' THEN 'token-miser'
          WHEN substr(cards.monitor_id, 1, 13) = 'codex-native:' THEN 'harness'
          WHEN substr(cards.monitor_id, 1, 14) = 'claude-native:' THEN 'harness'
          WHEN substr(cards.monitor_id, 1, 11) = 'acp-native:' THEN 'harness'
          ELSE 'pwragent' END) = 'harness'
      WHERE json_valid(cards.card)
        AND (
          cards.status NOT IN ('success', 'failure', 'cancelled')
          OR coalesce(json_extract(cards.card, '$.updatedAt'), json_extract(cards.card, '$.createdAt')) IS NULL
          OR coalesce(json_extract(cards.card, '$.updatedAt'), json_extract(cards.card, '$.createdAt')) >= ?
        )`)
      .all(JSON.stringify(uniqueKeys), visibleSince) as Array<{
        thread_id: string;
        monitor_id: string;
        monitor_thread_id: string | null;
        terminal: number;
        activity_at: number | null;
      }>;
    return rows.map((row) => ({
      threadId: row.thread_id,
      monitorId: row.monitor_id,
      monitorThreadId: row.monitor_thread_id,
      terminal: row.terminal === 1,
      activityAt: typeof row.activity_at === "number" && Number.isFinite(row.activity_at) ? row.activity_at : null,
    }));
  }

  /**
   * Cards whose `monitorId` starts with `prefix`, per thread, from the
   * primary-key range in a single batched query. When `visibleSince` is set,
   * terminal cards whose latest activity predates `visibleSince` are filtered
   * in SQL so navigation refreshes never deserialize expired history.
   */
  listByMonitorIdPrefix(
    storageKeys: readonly string[],
    prefix: string,
    options?: { visibleSince?: number },
  ): Map<string, ThreadSubAgentSummary[]> {
    const uniqueKeys = [...new Set(storageKeys)];
    if (uniqueKeys.length === 0) return new Map();
    const end = monitorIdPrefixEnd(prefix);
    const rows = options?.visibleSince !== undefined
      ? prepareSqliteRead(this.db, `SELECT thread_id, card FROM thread_sub_agents
          WHERE thread_id IN (SELECT value FROM json_each(?))
            AND monitor_id >= ? AND monitor_id < ?
            AND (
              status NOT IN ('success', 'failure', 'cancelled')
              OR updated_at >= ?
              OR (updated_at = 0 AND created_at >= ?)
              OR (updated_at = 0 AND created_at = 0)
            )
          ORDER BY created_at DESC, monitor_id`)
        .all(JSON.stringify(uniqueKeys), prefix, end, options.visibleSince, options.visibleSince) as Array<{ thread_id: string; card: string }>
      : prepareSqliteRead(this.db, `SELECT thread_id, card FROM thread_sub_agents
          WHERE thread_id IN (SELECT value FROM json_each(?))
            AND monitor_id >= ? AND monitor_id < ?
          ORDER BY created_at DESC, monitor_id`)
        .all(JSON.stringify(uniqueKeys), prefix, end) as Array<{ thread_id: string; card: string }>;
    const result = new Map<string, ThreadSubAgentSummary[]>();
    for (const row of rows) {
      const card = parseCard(row);
      if (!card) continue;
      const existing = result.get(row.thread_id);
      if (existing) existing.push(card);
      else result.set(row.thread_id, [card]);
    }
    return result;
  }

  /** Match the attempt UUID, or the original start time for historical cards. */
  dismissFailures(storageKey: string, attempts: readonly FailedSubAgentAttempt[]): number {
    return this.db.prepare(`INSERT INTO thread_sub_agent_failure_dismissals(thread_id, monitor_id, attempt_id)
      SELECT cards.thread_id, cards.monitor_id, json_extract(requested.value, '$.attemptId')
      FROM json_each(?) AS requested
      JOIN thread_sub_agents AS cards
        ON cards.thread_id = ? AND cards.monitor_id = json_extract(requested.value, '$.monitorId')
      WHERE cards.status IN ('failed', 'failure')
        AND coalesce(json_extract(cards.card, '$.attemptId'), CAST(cards.created_at AS TEXT))
          = json_extract(requested.value, '$.attemptId')
      ON CONFLICT(thread_id, monitor_id) DO UPDATE SET attempt_id = excluded.attempt_id
      WHERE thread_sub_agent_failure_dismissals.attempt_id <> excluded.attempt_id`)
      .run(JSON.stringify(attempts), storageKey).changes;
  }

  /** Unfinished cards and undismissed failures for the composer strip. */
  listAttention(storageKey: string): ThreadSubAgentSummary[] {
    return parseCards(this.db.prepare(`SELECT card FROM thread_sub_agents AS cards INDEXED BY thread_sub_agents_attention
      WHERE cards.thread_id = ? AND (completed_at IS NULL OR status IN ('failed', 'failure'))
        AND (status NOT IN ('failed', 'failure') OR NOT EXISTS (
          SELECT 1 FROM thread_sub_agent_failure_dismissals AS dismissed
          WHERE dismissed.thread_id = cards.thread_id AND dismissed.monitor_id = cards.monitor_id
            AND dismissed.attempt_id = coalesce(json_extract(cards.card, '$.attemptId'), CAST(cards.created_at AS TEXT))
        ))
      ORDER BY created_at DESC, monitor_id`).all(storageKey) as CardRow[]);
  }

  /** Same attention membership, projected to parent identities. No card JSON
   * or card history crosses the SQLite boundary. The caller owns statuses. */
  listAttentionThreadKeys(storageKeys: readonly string[], statuses: readonly string[]): string[] {
    if (storageKeys.length === 0) return [];
    const rows = this.db.prepare(`SELECT requested.value AS storage_key FROM json_each(?) AS requested
      WHERE EXISTS (SELECT 1 FROM thread_sub_agents INDEXED BY thread_sub_agents_attention
        WHERE thread_id = requested.value AND (completed_at IS NULL OR status IN ('failed', 'failure'))
          AND status IN (SELECT value FROM json_each(?)))`).all(JSON.stringify(storageKeys), JSON.stringify(statuses)) as Array<{ storage_key: string }>;
    const found = new Set(rows.map((row) => row.storage_key));
    // Before the existing background migration finishes, legacy cards must
    // still protect their parents. Observe them without triggering lazy
    // per-thread migration writes from a read-only housekeeping pass.
    if (!this.move.isComplete()) {
      const legacy = this.db.prepare(`SELECT threads.thread_id AS storage_key
        FROM json_each(?) AS requested JOIN threads ON threads.thread_id = requested.value
        WHERE instr(threads.payload, '"subAgents"') > 0 AND EXISTS (
          SELECT 1 FROM json_each(threads.payload, '$.subAgents') AS card
          WHERE json_type(card.value, '$.monitorId') = 'text'
            AND json_extract(card.value, '$.completedAt') IS NULL
            AND json_extract(card.value, '$.status') IN (SELECT value FROM json_each(?)))`
      ).all(JSON.stringify(storageKeys), JSON.stringify(statuses)) as Array<{ storage_key: string }>;
      for (const row of legacy) found.add(row.storage_key);
    }
    return [...found];
  }

  /** Unfinished cards across every thread, for startup orphan repair. */
  listIncomplete(): Array<{ storageKey: string; card: ThreadSubAgentSummary }> {
    const rows = this.db.prepare(`SELECT thread_id, card FROM thread_sub_agents INDEXED BY thread_sub_agents_attention
      WHERE completed_at IS NULL`).all() as Array<{ thread_id: string; card: string }>;
    return rows.flatMap((row) => {
      const card = parseCard(row);
      return card ? [{ storageKey: row.thread_id, card }] : [];
    });
  }

  revision(storageKey: string): { revision: number; count: number } {
    const row = this.db.prepare(
      "SELECT revision, card_count FROM thread_sub_agent_revisions WHERE thread_id = ?",
    ).get(storageKey) as { revision: number; card_count: number } | undefined;
    return { revision: row?.revision ?? 0, count: row?.card_count ?? 0 };
  }

  /** One statement per table for the whole batch, however many threads it names. */
  deleteForThreads(storageKeys: readonly string[]): void {
    if (storageKeys.length === 0) return;
    const keys = JSON.stringify(storageKeys);
    this.db.prepare("DELETE FROM thread_sub_agents WHERE thread_id IN (SELECT value FROM json_each(?))").run(keys);
    this.db.prepare("DELETE FROM thread_sub_agent_revisions WHERE thread_id IN (SELECT value FROM json_each(?))").run(keys);
  }
}
