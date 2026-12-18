export const STORAGE_RETENTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS thread_storage_retention (
  backend TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  archived_at INTEGER NOT NULL,
  PRIMARY KEY (backend, thread_id)
);
`;

export const THREAD_DEPENDENCY_SCHEMA = `
CREATE TABLE IF NOT EXISTS thread_dependencies (
  dependency_id TEXT PRIMARY KEY,
  backend TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_dependencies_consumer
  ON thread_dependencies(backend, thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_thread_dependencies_active
  ON thread_dependencies(status) WHERE status IN ('waiting', 'ready', 'dispatching');
CREATE INDEX IF NOT EXISTS idx_thread_dependencies_merge_holds
  ON thread_dependencies(backend, thread_id)
  WHERE status IN ('waiting', 'ready') AND json_extract(payload, '$.holdMerge') = 1;
CREATE TABLE IF NOT EXISTS thread_compaction_recovery_guards (
  backend TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (backend, thread_id)
);
`;

/**
 * One row per thread whose agent follow-ups have fired. The payload holds the
 * fired action ids and times in the rolling window, never prompt text. A new
 * table, so an older build that opens the profile ignores it.
 */
export const AGENT_FOLLOW_UP_GUARD_SCHEMA = `
CREATE TABLE IF NOT EXISTS thread_agent_follow_up_guards (
  backend TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  suspended_at INTEGER,
  payload TEXT NOT NULL,
  PRIMARY KEY (backend, thread_id)
);
`;

export const AUTOMATIC_WAKE_GUARD_SCHEMA = `
CREATE TABLE IF NOT EXISTS thread_automatic_wake_guards (
  backend TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  tripped_at INTEGER,
  PRIMARY KEY (backend, thread_id, kind)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS thread_automatic_wake_admissions (
  backend TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  wake_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  admitted_at INTEGER NOT NULL,
  dispatch_owner TEXT,
  PRIMARY KEY (backend, thread_id, kind, wake_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_thread_automatic_wake_window
  ON thread_automatic_wake_admissions (backend, thread_id, kind, generation, admitted_at);
CREATE TABLE IF NOT EXISTS thread_automatic_wake_reviews (
  backend TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  claim_id TEXT,
  claim_until INTEGER NOT NULL DEFAULT 0,
  allowance INTEGER NOT NULL DEFAULT 0,
  allowance_until INTEGER NOT NULL DEFAULT 0,
  retry_after INTEGER NOT NULL DEFAULT 0,
  acknowledged_at INTEGER,
  PRIMARY KEY (backend, thread_id, kind)
) WITHOUT ROWID;
`;

export const PROJECT_HELD_WAKEUP_SCHEMA = `
CREATE TABLE IF NOT EXISTS project_held_wakeups (
  entry_id TEXT PRIMARY KEY,
  owner_instance_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  directory_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
`;

export const RESTART_CONTINUATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS restart_continuations (
  entry_id TEXT PRIMARY KEY,
  owner_instance_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
`;

export const MESSAGING_REQUEST_SCHEMA = `
CREATE TABLE IF NOT EXISTS messaging_request_owner (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1), owner_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messaging_requests (
  request_id TEXT PRIMARY KEY, payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messaging_human_destinations (
  selector TEXT PRIMARY KEY, principal_scope TEXT NOT NULL,
  interacted_at INTEGER NOT NULL, request_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messaging_human_destinations_scope
  ON messaging_human_destinations(principal_scope, interacted_at DESC, selector);
CREATE TABLE IF NOT EXISTS messaging_attachment_operations (
  operation_id TEXT PRIMARY KEY, result TEXT
);
`;

export const THREAD_SANDBOX_SCHEMA = `
CREATE TABLE IF NOT EXISTS thread_sandboxes (
  connection_id TEXT NOT NULL,
  sandbox_id    TEXT NOT NULL,
  backend       TEXT,
  thread_id     TEXT NOT NULL,
  name          TEXT,
  status        TEXT NOT NULL,
  note          TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (connection_id, sandbox_id)
);
CREATE INDEX IF NOT EXISTS idx_thread_sandboxes_pending
  ON thread_sandboxes(thread_id) WHERE status IN ('active', 'stopped');
`;

/**
 * Registered OpenAI Decisions. One row per stored version; OpenAI has no
 * registry, so `decision_id` is a local UUID. Exactly one version of a live
 * decision is `active`; earlier versions are `superseded` and stay invokable
 * by pinned version until the decision is `deleted`. No secret column and no
 * raw HTTP response body.
 *
 * `provider` names the decision model that runs it: openai, jev or local.
 *
 * Active names are unique per scope: per owning thread for `thread`, per
 * profile for `profile` (whatever backend registered it). Written once per
 * register, update or delete tool call; never per turn, event, or timer.
 */
export const OPENAI_DECISION_VERSIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS openai_decision_versions (
  decision_id       TEXT NOT NULL,
  version           INTEGER NOT NULL,
  name              TEXT NOT NULL,
  scope             TEXT NOT NULL CHECK (scope IN ('profile', 'thread', 'research_run')),
  owner_backend     TEXT NOT NULL,
  owner_thread_id   TEXT,
  research_run_id   TEXT,
  status            TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'deleted')),
  provider          TEXT NOT NULL DEFAULT 'openai',
  questions_json    TEXT NOT NULL,
  prefix_text       TEXT,
  input_schema_json TEXT NOT NULL,
  prompt_cache_key  TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (decision_id, version),
  CHECK (
    (scope = 'profile' AND research_run_id IS NULL)
    OR (scope = 'thread' AND owner_thread_id IS NOT NULL AND research_run_id IS NULL)
    OR (scope = 'research_run' AND research_run_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_openai_decision_versions_active_name
  ON openai_decision_versions(
    name,
    scope,
    CASE scope WHEN 'thread' THEN owner_backend ELSE '' END,
    CASE scope WHEN 'thread' THEN owner_thread_id WHEN 'research_run' THEN research_run_id ELSE '' END
  )
  WHERE status = 'active';
`;
export const OPERATOR_ALERT_HISTORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS operator_alert_history (
  sequence INTEGER PRIMARY KEY,
  correlation_key TEXT NOT NULL,
  category TEXT NOT NULL,
  surface TEXT NOT NULL,
  milestones TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_operator_alert_history_correlation
  ON operator_alert_history(correlation_key, sequence DESC);
`;
