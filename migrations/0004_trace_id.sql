-- Trace id for the remote Roofing Ops MCP.
-- One random id per MCP tool call, written on its tool_usage row and on every
-- audit_log row written during that call, so the rows of one call can be
-- joined. Audit rows written outside a tool call (connecting Podium) have a null
-- trace_id. Not shown in tool answers. The write audit fails closed, so every
-- write needs this column: apply all migrations before a deploy.
ALTER TABLE audit_log ADD COLUMN trace_id TEXT;
ALTER TABLE tool_usage ADD COLUMN trace_id TEXT;

CREATE INDEX IF NOT EXISTS audit_log_trace_id ON audit_log (trace_id);
CREATE INDEX IF NOT EXISTS tool_usage_trace_id ON tool_usage (trace_id);
