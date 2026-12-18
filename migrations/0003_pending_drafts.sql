-- Stored drafts of Podium sends for the remote Roofing Ops MCP.
-- One row per draft: a random id (pd_ + 128 random bits), the signed-in
-- coworker's email, the tool, the exact draft fields encrypted with
-- PODIUM_TOKEN_KEY (AES-GCM), and when it was made, expires (15 minutes) and
-- was used. A confirm sends only an unused, unexpired draft of the same email
-- and tool, once. The payload is cleared when the draft is used, and expired
-- rows are deleted when a new draft is made. Not the audit log: audit_log
-- still holds no message text.
CREATE TABLE IF NOT EXISTS pending_drafts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  tool TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE INDEX IF NOT EXISTS pending_drafts_expires_at ON pending_drafts (expires_at);
