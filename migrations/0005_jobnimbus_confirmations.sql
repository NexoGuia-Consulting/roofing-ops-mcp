-- Pending JobNimbus approvals. The key binds a random draft id, action and
-- validated content. No provider payload or reusable draft id is stored.
CREATE TABLE jobnimbus_confirmations (
  draft_key TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX jobnimbus_confirmations_expiry ON jobnimbus_confirmations (expires_at);
