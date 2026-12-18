-- Tool usage log for the remote Roofing Ops MCP.
-- One row per MCP tool call: tool name, user email, start time, duration and
-- outcome. No arguments, no record text, no customer data.
-- Writes are not affected if this table is missing or unavailable; the write
-- audit (audit_log) stays fail-closed.
CREATE TABLE IF NOT EXISTS tool_usage (
  id TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  email TEXT NOT NULL,
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'error'))
);

CREATE INDEX IF NOT EXISTS tool_usage_started_at ON tool_usage (started_at);
CREATE INDEX IF NOT EXISTS tool_usage_email ON tool_usage (email, started_at);
CREATE INDEX IF NOT EXISTS tool_usage_tool ON tool_usage (tool, started_at);
