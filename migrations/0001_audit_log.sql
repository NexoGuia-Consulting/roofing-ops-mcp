-- Write audit log for the remote Roofing Ops MCP.
-- One row per attempted write (JobNimbus or Podium) or file download, plus refused,
-- cancelled and connection events. No note text, titles or customer data.
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  email TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'ok', 'failed', 'unconfirmed')),
  detail TEXT
);

CREATE INDEX IF NOT EXISTS audit_log_started_at ON audit_log (started_at);
CREATE INDEX IF NOT EXISTS audit_log_email ON audit_log (email, started_at);
