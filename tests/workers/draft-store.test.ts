import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, d1DraftStore } from "../../src/podium/draft-store.js";

/**
 * The stored drafts of podium_send_message against the real D1
 * SQL of the Workers runtime, on a local copy of pending_drafts with the
 * migrations applied: the single-use update (exactly one of two concurrent
 * consumes wins), the email and tool binding, expiry and the purge of expired
 * rows. Invented data and an invented key only.
 */

const KEY = "workers-test-draft-key-0123456789abcdef";
const TOOL = "podium_send_message";
const DRAFT = { location_uid: "11111111-1111-4111-8111-111111111111", channel: { type: "phone", identifier: "+15555550100" }, body: "invented text" };

function clock(start = "2026-12-10T15:00:00.000Z") {
  let ms = Date.parse(start);
  return { now: () => new Date(ms), advance: (by: number) => { ms += by; } };
}

const rows = async () =>
  (await env.AUDIT_DB.prepare("SELECT id, email, tool, payload, created_at, expires_at, used_at FROM pending_drafts ORDER BY created_at, id").all()).results as Array<Record<string, unknown>>;

describe("stored drafts on D1", () => {
  beforeEach(async () => {
    await applyD1Migrations(env.AUDIT_DB, env.TEST_MIGRATIONS);
    await env.AUDIT_DB.prepare("DELETE FROM pending_drafts").run();
  });

  it("creates the table and its expiry index", async () => {
    const index = await env.AUDIT_DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pending_drafts'").all();
    expect((index.results as Array<{ name: string }>).map((row) => row.name)).toContain("pending_drafts_expires_at");
  });

  it("stores, loads and uses a draft exactly once; the payload is encrypted and cleared when used", async () => {
    const time = clock();
    const store = d1DraftStore(env.AUDIT_DB, KEY, "Ops@Summit-Roofing.example", time.now);
    const saved = await store.create(TOOL, DRAFT);
    const [row] = await rows();
    expect(row).toMatchObject({ id: saved.id, email: "ops@summit-roofing.example", tool: TOOL, created_at: "2026-12-10T15:00:00.000Z", expires_at: "2026-12-10T15:15:00.000Z", used_at: null });
    expect(String(row!.payload)).not.toContain("invented text");
    expect(await store.load(TOOL, saved.id)).toEqual({ state: "ready", draft: DRAFT, expires_at: saved.expires_at });
    time.advance(60_000);
    expect(await store.consume(TOOL, saved.id)).toBe(true);
    expect(await store.consume(TOOL, saved.id)).toBe(false);
    expect((await rows())[0]).toMatchObject({ payload: "", used_at: "2026-12-10T15:01:00.000Z" });
    expect(await store.load(TOOL, saved.id)).toEqual({ state: "used", used_at: "2026-12-10T15:01:00.000Z" });
  });

  it("tells where a draft stands without its payload, and another coworker's or tool's apart from a missing one", async () => {
    const time = clock();
    const store = d1DraftStore(env.AUDIT_DB, KEY, "ops@summit-roofing.example", time.now);
    const saved = await store.create(TOOL, DRAFT);
    expect(await store.peek(TOOL, saved.id)).toEqual({ state: "ready", expires_at: saved.expires_at });
    expect(await store.peek("podium_update_contact", saved.id)).toEqual({ state: "other" });
    expect(await d1DraftStore(env.AUDIT_DB, KEY, "admin@summit-roofing.example", time.now).peek(TOOL, saved.id)).toEqual({ state: "other" });
    expect(await store.peek(TOOL, "pd_missing")).toEqual({ state: "not_found" });
    const used = await store.create(TOOL, DRAFT);
    await store.consume(TOOL, used.id);
    time.advance(DRAFT_TTL_MS);
    expect(await store.peek(TOOL, saved.id)).toEqual({ state: "expired", expires_at: saved.expires_at });
    expect(await store.peek(TOOL, used.id)).toEqual({ state: "used", used_at: "2026-12-10T15:00:00.000Z" });
  });

  it("lets exactly one of two concurrent consumes change the row", async () => {
    const store = d1DraftStore(env.AUDIT_DB, KEY, "ops@summit-roofing.example", clock().now);
    const saved = await store.create(TOOL, DRAFT);
    const results = await Promise.all([store.consume(TOOL, saved.id), store.consume(TOOL, saved.id), store.consume(TOOL, saved.id)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("finds and uses a draft only for its own email and tool", async () => {
    const time = clock();
    const saved = await d1DraftStore(env.AUDIT_DB, KEY, "ops@summit-roofing.example", time.now).create(TOOL, DRAFT);
    const other = d1DraftStore(env.AUDIT_DB, KEY, "other@summit-roofing.example", time.now);
    expect(await other.load(TOOL, saved.id)).toEqual({ state: "not_found" });
    expect(await other.consume(TOOL, saved.id)).toBe(false);
    const owner = d1DraftStore(env.AUDIT_DB, KEY, "ops@summit-roofing.example", time.now);
    expect(await owner.load("podium_update_contact", saved.id)).toEqual({ state: "not_found" });
    expect(await owner.consume("podium_update_contact", saved.id)).toBe(false);
    expect((await rows())[0]!.used_at).toBeNull();
  });

  it("does not use an expired draft", async () => {
    const time = clock();
    const store = d1DraftStore(env.AUDIT_DB, KEY, "ops@summit-roofing.example", time.now);
    const saved = await store.create(TOOL, DRAFT);
    time.advance(DRAFT_TTL_MS);
    expect(await store.load(TOOL, saved.id)).toEqual({ state: "expired", expires_at: saved.expires_at });
    expect(await store.consume(TOOL, saved.id)).toBe(false);
  });

  it("deletes expired rows on each new draft and keeps the others", async () => {
    const time = clock();
    const store = d1DraftStore(env.AUDIT_DB, KEY, "ops@summit-roofing.example", time.now);
    const old = await store.create(TOOL, DRAFT);
    time.advance(DRAFT_TTL_MS - 60_000);
    const recent = await store.create(TOOL, DRAFT);
    time.advance(60_000);
    const fresh = await store.create(TOOL, DRAFT);
    expect((await rows()).map((row) => row.id)).toEqual([recent.id, fresh.id]);
    expect((await rows()).map((row) => row.id)).not.toContain(old.id);
  });
});
