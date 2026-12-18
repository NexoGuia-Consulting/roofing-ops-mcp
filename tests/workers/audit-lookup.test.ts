import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { draftLog, podiumAuditor, recentWriteLookup } from "../../src/remote/audit.js";

/**
 * The recent-send lookup of podium_send_message against the real
 * D1 SQL of the Workers runtime, on a local copy of the audit_log table with
 * the migrations applied. Invented targets only.
 */

const NOW = new Date("2026-12-07T15:00:00.000Z");
const WINDOW = 15 * 60 * 1000;
const TARGET = "11111111-1111-4111-8111-111111111111:***0100:d12345678";

async function row(id: string, minutesAgo: number, outcome: string, target = TARGET, action = "podium_send_message") {
  await env.AUDIT_DB
    .prepare("INSERT INTO audit_log (id, started_at, email, action, target_id, outcome) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(), "ops@summit-roofing.example", action, target, outcome)
    .run();
}

const lookup = () => recentWriteLookup(env.AUDIT_DB, () => NOW)("podium_send_message", TARGET, WINDOW);

describe("recent write lookup on D1", () => {
  beforeEach(async () => {
    await applyD1Migrations(env.AUDIT_DB, env.TEST_MIGRATIONS);
    await env.AUDIT_DB.prepare("DELETE FROM audit_log").run();
  });

  it("finds nothing in an empty log", async () => {
    expect(await lookup()).toBeNull();
  });

  it.each(["pending", "ok", "unconfirmed"])("finds a %s row inside the window", async (outcome) => {
    await row("a", 14, outcome);
    expect(await lookup()).toEqual({ started_at: "2026-12-07T14:46:00.000Z", outcome });
  });

  it("ignores failed rows, rows older than the window, other targets and other actions", async () => {
    await row("failed", 1, "failed");
    await row("old", 16, "ok");
    await row("other-target", 1, "ok", "11111111-1111-4111-8111-111111111111:***0100:d87654321");
    await row("other-action", 1, "ok", TARGET, "podium_create_contact");
    expect(await lookup()).toBeNull();
  });

  it("no longer finds a row at the blocked_until time podium_send_message gives (the window end rounded up to the minute)", async () => {
    await env.AUDIT_DB
      .prepare("INSERT INTO audit_log (id, started_at, email, action, target_id, outcome) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("seconds", "2026-12-07T14:45:50.000Z", "ops@summit-roofing.example", "podium_send_message", TARGET, "ok")
      .run();
    expect(await recentWriteLookup(env.AUDIT_DB, () => new Date("2026-12-07T15:00:49.999Z"))("podium_send_message", TARGET, WINDOW)).not.toBeNull();
    expect(await recentWriteLookup(env.AUDIT_DB, () => new Date("2026-12-07T15:01:00.000Z"))("podium_send_message", TARGET, WINDOW)).toBeNull();
  });

  it("returns the latest blocking row", async () => {
    await row("older", 10, "unconfirmed");
    await row("newer", 2, "ok");
    await row("newest-failed", 1, "failed");
    expect(await lookup()).toEqual({ started_at: "2026-12-07T14:58:00.000Z", outcome: "ok" });
  });
});

describe("message draft rows on D1", () => {
  const ID = `pd_${"a".repeat(22)}`;
  const log = (email = "ops@summit-roofing.example") => draftLog(env.AUDIT_DB, email, () => NOW);
  beforeEach(async () => {
    await applyD1Migrations(env.AUDIT_DB, env.TEST_MIGRATIONS);
    await env.AUDIT_DB.prepare("DELETE FROM audit_log").run();
  });

  it("finds a send by its draft, only for its own coworker, and refuses a second row for the same draft before it writes", async () => {
    const audit = podiumAuditor(env.AUDIT_DB, "ops@summit-roofing.example", () => NOW);
    expect(await log().find(ID)).toBeNull();
    await audit("podium_send_message", TARGET, async () => undefined, undefined, ID);
    expect(await log("Ops@Summit-Roofing.example").find(ID)).toEqual({ kind: "send", outcome: "ok", started_at: NOW.toISOString(), at: NOW.toISOString() });
    await expect(log("admin@summit-roofing.example").find(ID)).rejects.toThrow();
    let sent = false;
    await expect(audit("podium_send_message", TARGET, async () => { sent = true; }, undefined, ID)).rejects.toThrow(/was not sent/);
    expect(sent).toBe(false);
  });

  it("records a cancel as one finished row that the repeat block does not count", async () => {
    await log().recordCancel(ID);
    expect(await log().find(ID)).toEqual({ kind: "cancel", at: NOW.toISOString() });
    expect((await env.AUDIT_DB.prepare("SELECT * FROM audit_log").all()).results).toEqual([
      { id: ID, started_at: NOW.toISOString(), finished_at: NOW.toISOString(), email: "ops@summit-roofing.example", action: "podium_cancel_message_draft", target_id: null, outcome: "ok", detail: null, trace_id: null },
    ]);
    expect(await lookup()).toBeNull();
    await expect(log().recordCancel(ID)).rejects.toThrow();
  });
});
