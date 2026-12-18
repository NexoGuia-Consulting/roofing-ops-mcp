import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { podiumAuditor, recordEvent, toolUsageRecorder } from "../../src/remote/audit.js";
import { withToolUsage } from "../../src/tool-usage.js";
import { currentTraceId, withTraceId } from "../../src/trace-id.js";

/**
 * The D1 migrations on a database of their own (MIGRATION_TEST_DB), in the
 * Workers runtime: on an empty database, and migration 0004 (trace_id) on a
 * database that already holds rows written before it, then 0005 on an existing installation.
 * Invented data only.
 */

const db = () => env.MIGRATION_TEST_DB;
const CONFIRMATIONS = "0005_jobnimbus_confirmations.sql";
const TRACE_MIGRATION = "0004_trace_id.sql";

async function emptyDatabase() {
  for (const table of ["audit_log", "tool_usage", "pending_drafts", "jobnimbus_confirmations", "d1_migrations"]) {
    await db().prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
}

async function columns(table: string): Promise<string[]> {
  const { results } = await db().prepare(`SELECT name FROM pragma_table_info('${table}')`).all();
  return results.map((row) => String(row.name));
}

async function indexes(table: string): Promise<string[]> {
  const { results } = await db().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").bind(table).all();
  return results.map((row) => String(row.name));
}

describe("D1 migrations", () => {
  beforeEach(emptyDatabase);

  it("adds JobNimbus confirmations after trace ids", () => {
    expect(env.TEST_MIGRATIONS.map((migration) => migration.name).slice(-2)).toEqual([TRACE_MIGRATION, CONFIRMATIONS]);
  });

  it("apply on an empty database: both logs have a nullable trace_id column and an index on it", async () => {
    await applyD1Migrations(db(), env.TEST_MIGRATIONS);
    expect(await columns("audit_log")).toEqual(["id", "started_at", "finished_at", "email", "action", "target_id", "outcome", "detail", "trace_id"]);
    expect(await columns("tool_usage")).toEqual(["id", "tool", "email", "started_at", "duration_ms", "outcome", "trace_id"]);
    expect(await indexes("audit_log")).toContain("audit_log_trace_id");
    expect(await indexes("tool_usage")).toContain("tool_usage_trace_id");
    // Applying again changes nothing (each migration runs once).
    await applyD1Migrations(db(), env.TEST_MIGRATIONS);
    expect(await columns("audit_log")).toContain("trace_id");
  });

  it("0005 preserves existing logs and Podium drafts on upgrade from 0004", async () => {
    await applyD1Migrations(db(), env.TEST_MIGRATIONS.slice(0, -1));
    await db().prepare("INSERT INTO pending_drafts (id, email, tool, payload, created_at, expires_at) VALUES ('old', 'ops@summit-roofing.example', 'podium_send_message', 'sealed', '2026-12-01T12:00:00Z', '2026-12-01T12:15:00Z')").run();
    await recordEvent(db(), "ops@summit-roofing.example", "podium_connect");
    await applyD1Migrations(db(), env.TEST_MIGRATIONS);
    expect(await columns("jobnimbus_confirmations")).toEqual(["draft_key", "email", "expires_at"]);
    expect(await indexes("jobnimbus_confirmations")).toEqual(["jobnimbus_confirmations_expiry"]);
    expect(await db().prepare("SELECT payload FROM pending_drafts WHERE id = 'old'").first()).toEqual({ payload: "sealed" });
    expect(await db().prepare("SELECT action, outcome FROM audit_log").first()).toEqual({ action: "podium_connect", outcome: "ok" });
  });

  it("0004 applies on a database with old rows: they keep their values and a null trace_id, and new rows of one call share one", async () => {
    const before = env.TEST_MIGRATIONS.filter((migration) => migration.name < TRACE_MIGRATION);
    expect(before).toHaveLength(env.TEST_MIGRATIONS.length - 2);
    await applyD1Migrations(db(), before);
    expect(await columns("audit_log")).not.toContain("trace_id");
    await db().prepare("INSERT INTO audit_log (id, started_at, finished_at, email, action, target_id, outcome) VALUES ('old-audit', '2026-12-01T12:00:00.000Z', '2026-12-01T12:00:01.000Z', 'ops@summit-roofing.example', 'create_note', 'job-invented-1', 'ok')").run();
    await db().prepare("INSERT INTO tool_usage (id, tool, email, started_at, duration_ms, outcome) VALUES ('old-usage', 'jobnimbus_create_note', 'ops@summit-roofing.example', '2026-12-01T12:00:00.000Z', 900, 'ok')").run();

    await applyD1Migrations(db(), env.TEST_MIGRATIONS);
    expect(await db().prepare("SELECT action, target_id, outcome, trace_id FROM audit_log WHERE id = 'old-audit'").first()).toEqual({ action: "create_note", target_id: "job-invented-1", outcome: "ok", trace_id: null });
    expect(await db().prepare("SELECT tool, duration_ms, outcome, trace_id FROM tool_usage WHERE id = 'old-usage'").first()).toEqual({ tool: "jobnimbus_create_note", duration_ms: 900, outcome: "ok", trace_id: null });

    // The inserts of src/remote/audit.ts on the migrated table: one call, one trace id on both logs.
    const now = () => new Date("2026-12-15T12:00:00.000Z");
    const trace = await withTraceId(() => withToolUsage("podium_create_conversation_note", toolUsageRecorder(db(), "ops@summit-roofing.example"), async () => {
      await podiumAuditor(db(), "ops@summit-roofing.example", now)("podium_create_conversation_note", "conv-invented-1", async () => undefined);
      return currentTraceId();
    }));
    expect(trace).toMatch(/^[0-9a-f-]{36}$/);
    expect((await db().prepare("SELECT action, outcome FROM audit_log WHERE trace_id = ?").bind(trace).all()).results).toEqual([{ action: "podium_create_conversation_note", outcome: "ok" }]);
    expect((await db().prepare("SELECT tool, outcome FROM tool_usage WHERE trace_id = ?").bind(trace).all()).results).toEqual([{ tool: "podium_create_conversation_note", outcome: "ok" }]);
    // A row written outside a tool call (connecting Podium) has none.
    await recordEvent(db(), "admin@summit-roofing.example", "podium_connect", now);
    expect(await db().prepare("SELECT trace_id FROM audit_log WHERE action = 'podium_connect'").first()).toEqual({ trace_id: null });
  });
});
