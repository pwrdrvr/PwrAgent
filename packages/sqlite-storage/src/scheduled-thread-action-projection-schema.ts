import type Database from "better-sqlite3";

export const NOTICE_SCHEDULED = "notice_scheduled";
export const NOTICE_DISPATCHING = "notice_dispatching";
const NOTICE_ACTIVE_STATUSES = "'" + NOTICE_SCHEDULED + "', '" + NOTICE_DISPATCHING + "'";
const LEGACY_ACTIVE_STATUSES = "'held', 'scheduled', 'dispatching', 'queued'";
export const PENDING_SCHEDULED_ACTION = "status IN ('held', 'scheduled', '" + NOTICE_SCHEDULED + "')";
export const ACTIVE_SCHEDULED_ACTION = "status IN (" + LEGACY_ACTIVE_STATUSES + ", " + NOTICE_ACTIVE_STATUSES + ")";
// Older builds force this partial index by name, so keep its original predicate.
const LEGACY_TERMINAL_SCHEDULED_ACTION = "status NOT IN (" + LEGACY_ACTIVE_STATUSES + ")";
export const TERMINAL_SCHEDULED_ACTION = LEGACY_TERMINAL_SCHEDULED_ACTION
  + " AND status NOT IN (" + NOTICE_ACTIVE_STATUSES + ")";
const CLAIMED_STATUSES = "'dispatching', 'queued', '" + NOTICE_DISPATCHING + "'";
export const CLAIMED_SCHEDULED_ACTION = "status IN (" + CLAIMED_STATUSES + ")";

export const SCHEDULED_PROJECTION_COLUMNS = [
  "action_id", "backend", "thread_id", "kind", "origin", "status", "scheduled_for",
  "queue_entry_id", "turn_id", "error_message", "payload_ref", "created_at", "updated_at",
] as const;

export function scheduledProjectionAdmissionBytes(prefix = ""): string {
  const required = ["action_id", "thread_id"].map(column => "length(CAST(" + prefix + column + " AS BLOB))");
  const optional = ["error_message", "payload_ref", "queue_entry_id", "turn_id"]
    .map(column => "COALESCE(length(CAST(" + prefix + column + " AS BLOB)), 0)");
  return "COALESCE(" + [...required, ...optional].join(" + ") + " + 512, 0)";
}

function jsonBytesUpperBound(prefix: string): string {
  // Keys and object punctuation fit in 256 bytes. A text byte needs at
  // most six JSON bytes, and the common short strings can be sized directly.
  // Leave room for JS number formatting and for legacy dynamically typed values.
  return "256 + " + SCHEDULED_PROJECTION_COLUMNS.map((column) => {
    const field = prefix + column;
    const bytes = "length(CAST(" + field + " AS BLOB))";
    return `CASE typeof(${field})
      WHEN 'text' THEN CASE WHEN ${bytes} <= 512 THEN length(CAST(json_quote(${field}) AS BLOB))
        ELSE 2 + 6 * ${bytes} END
      WHEN 'blob' THEN 32 + 4 * ${bytes}
      WHEN 'null' THEN 4
      ELSE 32 END`;
  }).join(" + ");
}

const projectionChangedExceptUpdatedAt = SCHEDULED_PROJECTION_COLUMNS
  .filter(column => column !== "updated_at")
  .map(column => "OLD." + column + " IS NOT NEW." + column)
  .join(" OR\n  ");

const PROJECTION_UPDATE_TRIGGER = `
CREATE TRIGGER IF NOT EXISTS scheduled_action_projection_update
AFTER UPDATE OF ` + SCHEDULED_PROJECTION_COLUMNS.join(", ") + ` ON scheduled_thread_actions
WHEN ` + projectionChangedExceptUpdatedAt + `
  OR (OLD.updated_at IS NOT NEW.updated_at AND (
    NEW.status NOT IN (` + CLAIMED_STATUSES + `)
    OR typeof(OLD.updated_at) NOT IN ('integer', 'real')
    OR typeof(NEW.updated_at) NOT IN ('integer', 'real')
  ))
BEGIN
  UPDATE scheduled_action_projection_state
  SET generation = randomblob(16),
    admission_bytes = admission_bytes + (` + scheduledProjectionAdmissionBytes("NEW.") + `) - (` + scheduledProjectionAdmissionBytes("OLD.") + `),
    json_bytes_upper_bound = json_bytes_upper_bound + (` + jsonBytesUpperBound("NEW.") + `) - (` + jsonBytesUpperBound("OLD.") + `)
  WHERE singleton = 1;
END;
`;

// Pre-notice builds regard unfamiliar statuses as terminal. Ignoring their
// delete leaves changes = 0, so they leave the payload file alone too.
export const PROTECT_ACTIVE_NOTICES_SCHEMA = `
CREATE TRIGGER IF NOT EXISTS scheduled_action_protect_active_notices
BEFORE DELETE ON scheduled_thread_actions
WHEN OLD.status IN (` + NOTICE_ACTIVE_STATUSES + `)
BEGIN
  SELECT RAISE(IGNORE);
END;

DROP TRIGGER IF EXISTS scheduled_action_projection_update;
` + PROJECTION_UPDATE_TRIGGER;

// The singleton tracks owner-wide admission and content changes in the writer's
// transaction. Renewed claims are read separately because their timestamp alone
// would otherwise dirty another page every heartbeat.
export const SCHEDULED_ACTION_PROJECTION_SCHEMA = `
CREATE INDEX IF NOT EXISTS idx_scheduled_thread_actions_projection_order
  ON scheduled_thread_actions(scheduled_for, created_at, action_id);
CREATE INDEX IF NOT EXISTS idx_scheduled_thread_actions_terminal_updated
  ON scheduled_thread_actions(updated_at)
  WHERE ` + LEGACY_TERMINAL_SCHEDULED_ACTION + `;

CREATE TABLE IF NOT EXISTS scheduled_action_projection_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  generation BLOB NOT NULL,
  admission_bytes INTEGER NOT NULL,
  json_bytes_upper_bound INTEGER NOT NULL
);
INSERT OR REPLACE INTO scheduled_action_projection_state
  SELECT 1, randomblob(16), COALESCE(SUM(` + scheduledProjectionAdmissionBytes() + `), 0), COALESCE(SUM(` + jsonBytesUpperBound("") + `), 0)
  FROM scheduled_thread_actions;

CREATE TRIGGER IF NOT EXISTS scheduled_action_projection_insert AFTER INSERT ON scheduled_thread_actions BEGIN
  UPDATE scheduled_action_projection_state
  SET generation = randomblob(16),
    admission_bytes = admission_bytes + (` + scheduledProjectionAdmissionBytes("NEW.") + `),
    json_bytes_upper_bound = json_bytes_upper_bound + (` + jsonBytesUpperBound("NEW.") + `)
  WHERE singleton = 1;
END;

` + PROJECTION_UPDATE_TRIGGER + `

CREATE TRIGGER IF NOT EXISTS scheduled_action_projection_delete AFTER DELETE ON scheduled_thread_actions BEGIN
  UPDATE scheduled_action_projection_state
  SET generation = randomblob(16),
    admission_bytes = admission_bytes - (` + scheduledProjectionAdmissionBytes("OLD.") + `),
    json_bytes_upper_bound = json_bytes_upper_bound - (` + jsonBytesUpperBound("OLD.") + `)
  WHERE singleton = 1;
END;
`;

/** Read only the schema catalog and singleton on a healthy profile. */
export function hasScheduledActionProjectionSchema(db: Database.Database): boolean {
  const { objects } = db.prepare(
    `SELECT COUNT(*) AS objects FROM sqlite_schema WHERE name IN (
      'scheduled_action_projection_state',
      'idx_scheduled_thread_actions_projection_order',
      'idx_scheduled_thread_actions_terminal_updated',
      'scheduled_action_projection_insert',
      'scheduled_action_projection_update',
      'scheduled_action_projection_delete'
    )`,
  ).get() as { objects: number };
  return objects === 6 && db.prepare("SELECT 1 FROM scheduled_action_projection_state WHERE singleton = 1").get() !== undefined;
}

export function hasActiveNoticeProtection(db: Database.Database): boolean {
  return db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = 'scheduled_action_protect_active_notices'",
  ).get() !== undefined;
}
