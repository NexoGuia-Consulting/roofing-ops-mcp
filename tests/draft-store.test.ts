import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, STORED_DRAFT_ID_PATTERN, d1DraftStore, newDraftId } from "../src/podium/draft-store.js";
import { encryptJson } from "../src/podium/tokens.js";
import { MemoryDraftDb } from "./support/memory-drafts.js";

/**
 * The stored drafts: random id, bound to the
 * coworker's email and the tool, single use, 15-minute expiry, payload
 * encrypted and cleared when used, expired rows deleted on each new draft.
 * Invented data only. The SQL itself runs against D1 in tests/workers/draft-store.test.ts.
 */

const KEY = "unit-test-draft-store-key-0123456789abcdef";
const TOOL = "podium_send_message";
const DRAFT = { location_uid: "11111111-1111-4111-8111-111111111111", channel: { type: "phone", identifier: "+15555550100" }, body: "invented private text" };

function clock(start = "2026-12-10T15:00:00.000Z") {
  let ms = Date.parse(start);
  return { now: () => new Date(ms), advance: (by: number) => { ms += by; } };
}

function storeFor(email = "ops@summit-roofing.example", db = new MemoryDraftDb(), time = clock()) {
  return { db, time, store: d1DraftStore(db, KEY, email, time.now) };
}

describe("draft ids", () => {
  it("are pd_ and 22 base64url characters (128 random bits), never repeated", () => {
    const ids = new Set(Array.from({ length: 2_000 }, () => newDraftId()));
    expect(ids.size).toBe(2_000);
    for (const id of ids) expect(id).toMatch(STORED_DRAFT_ID_PATTERN);
    expect(STORED_DRAFT_ID_PATTERN.test("d12345678")).toBe(false);
  });
});

describe("stored drafts on the D1 draft store", () => {
  it("saves one row with the email, the tool, an encrypted payload and a 15-minute expiry", async () => {
    const { db, store } = storeFor("OPS@Summit-Roofing.example");
    const saved = await store.create(TOOL, DRAFT);
    expect(saved).toEqual({ id: expect.stringMatching(STORED_DRAFT_ID_PATTERN), expires_at: "2026-12-10T15:15:00.000Z" });
    expect(DRAFT_TTL_MS).toBe(15 * 60 * 1000);
    expect([...db.rows.values()]).toEqual([{
      id: saved.id, email: "ops@summit-roofing.example", tool: TOOL, payload: expect.any(String),
      created_at: "2026-12-10T15:00:00.000Z", expires_at: "2026-12-10T15:15:00.000Z", used_at: null,
    }]);
    const payload = db.rows.get(saved.id)!.payload;
    expect(payload).not.toContain("invented private text");
    expect(payload).not.toContain("5555550100");
  });

  it("gives two identical drafts different ids (the id is not derived from the content)", async () => {
    const { store } = storeFor();
    const first = await store.create(TOOL, DRAFT);
    const second = await store.create(TOOL, DRAFT);
    expect(first.id).not.toBe(second.id);
  });

  it("loads the draft for the same email and tool only; another email, another tool or an unknown id is not found", async () => {
    const db = new MemoryDraftDb();
    const time = clock();
    const { store } = storeFor("ops@summit-roofing.example", db, time);
    const saved = await store.create(TOOL, DRAFT);
    expect(await store.load(TOOL, saved.id)).toEqual({ state: "ready", draft: DRAFT, expires_at: saved.expires_at });
    expect(await d1DraftStore(db, KEY, "Ops@Summit-Roofing.Example", time.now).load(TOOL, saved.id)).toMatchObject({ state: "ready" });
    expect(await d1DraftStore(db, KEY, "other@summit-roofing.example", time.now).load(TOOL, saved.id)).toEqual({ state: "not_found" });
    expect(await store.load("podium_update_contact", saved.id)).toEqual({ state: "not_found" });
    expect(await store.load(TOOL, newDraftId())).toEqual({ state: "not_found" });
  });

  it("is expired from its expiry time on, and cannot be used then", async () => {
    const { store, time } = storeFor();
    const saved = await store.create(TOOL, DRAFT);
    time.advance(DRAFT_TTL_MS - 1);
    expect(await store.load(TOOL, saved.id)).toMatchObject({ state: "ready" });
    time.advance(1);
    expect(await store.load(TOOL, saved.id)).toEqual({ state: "expired", expires_at: saved.expires_at });
    expect(await store.consume(TOOL, saved.id)).toBe(false);
  });

  it("is used once: the first consume clears the payload, the next one and other emails get false", async () => {
    const db = new MemoryDraftDb();
    const time = clock();
    const { store } = storeFor("ops@summit-roofing.example", db, time);
    const saved = await store.create(TOOL, DRAFT);
    expect(await d1DraftStore(db, KEY, "other@summit-roofing.example", time.now).consume(TOOL, saved.id)).toBe(false);
    expect(await store.consume("podium_update_contact", saved.id)).toBe(false);
    time.advance(60_000);
    expect(await store.consume(TOOL, saved.id)).toBe(true);
    expect(db.rows.get(saved.id)).toMatchObject({ payload: "", used_at: "2026-12-10T15:01:00.000Z" });
    expect(await store.consume(TOOL, saved.id)).toBe(false);
    expect(await store.load(TOOL, saved.id)).toEqual({ state: "used", used_at: "2026-12-10T15:01:00.000Z" });
  });

  it("lets exactly one of two concurrent consumes through", async () => {
    const { store } = storeFor();
    const saved = await store.create(TOOL, DRAFT);
    const results = await Promise.all([store.consume(TOOL, saved.id), store.consume(TOOL, saved.id)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("deletes expired rows (any coworker's) on each new draft, and keeps unexpired ones, used or not", async () => {
    const db = new MemoryDraftDb();
    const time = clock();
    const ops = d1DraftStore(db, KEY, "ops@summit-roofing.example", time.now);
    const other = d1DraftStore(db, KEY, "other@summit-roofing.example", time.now);
    const old = await other.create(TOOL, DRAFT);
    time.advance(10 * 60_000);
    const used = await ops.create(TOOL, DRAFT);
    await ops.consume(TOOL, used.id);
    const open = await ops.create(TOOL, DRAFT);
    time.advance(5 * 60_000);
    expect(db.rows.has(old.id)).toBe(true);
    const fresh = await ops.create(TOOL, DRAFT);
    expect([...db.rows.keys()].sort()).toEqual([used.id, open.id, fresh.id].sort());
    expect(db.queries.filter((query) => query.startsWith("DELETE"))).toHaveLength(4);
  });

  it("fails closed on an unexpected row, an unexpected update answer or a payload it cannot read", async () => {
    const db = new MemoryDraftDb();
    const time = clock();
    const { store } = storeFor("ops@summit-roofing.example", db, time);
    const saved = await store.create(TOOL, DRAFT);
    const row = db.rows.get(saved.id)!;

    db.updateResult = { success: true, meta: {} };
    await expect(store.consume(TOOL, saved.id)).rejects.toThrow(/Unexpected answer/);
    db.updateResult = { success: true, meta: { changes: 2 } };
    await expect(store.consume(TOOL, saved.id)).rejects.toThrow(/Unexpected answer/);

    const payload = row.payload;
    row.expires_at = "not a date";
    await expect(store.load(TOOL, saved.id)).rejects.toThrow(/Unexpected draft row/);
    row.expires_at = saved.expires_at;

    // A payload sealed for another row (copied from another coworker's draft) is refused.
    row.payload = await encryptJson(KEY, { v: 1, id: newDraftId(), email: "ops@summit-roofing.example", tool: TOOL, draft: DRAFT });
    await expect(store.load(TOOL, saved.id)).rejects.toThrow(/Unexpected draft payload/);
    row.payload = await encryptJson(KEY, { v: 1, id: saved.id, email: "other@summit-roofing.example", tool: TOOL, draft: DRAFT });
    await expect(store.load(TOOL, saved.id)).rejects.toThrow(/Unexpected draft payload/);

    row.payload = payload;
    await expect(d1DraftStore(db, "another-key-another-key-another-key-xx", "ops@summit-roofing.example", time.now).load(TOOL, saved.id)).rejects.toThrow();
    expect(await store.load(TOOL, saved.id)).toMatchObject({ state: "ready" });
  });

  it("throws when D1 fails, so nothing is saved or used", async () => {
    const { db, store } = storeFor();
    db.failOn = "DELETE";
    await expect(store.create(TOOL, DRAFT)).rejects.toThrow();
    expect(db.rows.size).toBe(0);
    db.failOn = "INSERT";
    await expect(store.create(TOOL, DRAFT)).rejects.toThrow();
    db.failOn = undefined;
    const saved = await store.create(TOOL, DRAFT);
    db.failOn = "SELECT";
    await expect(store.load(TOOL, saved.id)).rejects.toThrow();
    db.failOn = "UPDATE";
    await expect(store.consume(TOOL, saved.id)).rejects.toThrow();
    expect(db.rows.get(saved.id)!.used_at).toBeNull();
  });
});
