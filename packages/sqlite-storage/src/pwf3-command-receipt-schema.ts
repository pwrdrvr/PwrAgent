// Each state transition is both a replay event and a complete snapshot.
// Legacy transitions have no native work ID. Their authority stays in
// durable_turn_requests, including distinct start and steer ID spaces.
export const PWF3_COMMAND_RECEIPT_SCHEMA = `
CREATE TABLE IF NOT EXISTS pwf3_command_events (
  command_key TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  epoch TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  work_id TEXT,
  required_grants TEXT,
  queued INTEGER NOT NULL,
  receipt_json TEXT NOT NULL,
  PRIMARY KEY (command_key, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_pwf3_command_expiry ON pwf3_command_events(expires_at);
`;
