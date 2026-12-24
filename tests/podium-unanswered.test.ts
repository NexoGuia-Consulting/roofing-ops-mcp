import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config.js";
import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, PODIUM_READ_TOOLS, PODIUM_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { PodiumClient } from "../src/podium/client.js";
import { PODIUM_CONNECTION_KEY, PodiumTokenManager, PodiumTokenStore, type KvLike } from "../src/podium/tokens.js";
import { unansweredConversations, type PodiumGet } from "../src/podium/unanswered.js";
import { createServer } from "../src/server.js";

const NOW = Date.parse("2026-11-13T15:00:00Z");
const now = () => NOW;
const LOCATION = "11111111-1111-4111-8111-111111111111";
const OTHER_LOCATION = "11111111-1111-4111-8111-999999999999";
const USER = "44444444-4444-4444-8444-444444444444";
const uid = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

type Row = Record<string, unknown>;
const conversation = (n: number, overrides: Row = {}): Row => ({
  uid: uid(n), contactName: `Customer ${n}`, channel: { type: "phone", identifier: "+15550000000" }, closed: false,
  assignedUserUid: null, assigneeUids: [], locationUid: LOCATION, lastItemAt: hoursAgo(n), createdAt: hoursAgo(500), updatedAt: hoursAgo(n),
  ...overrides,
});
const message = (source: "inbound" | "outbound", at: string, overrides: Row = {}, item: Row = {}): Row => ({
  uid: `m-${at.replace(/[^a-zA-Z0-9_-]/g, "")}`, createdAt: at, body: source === "inbound" ? "Hello, any update on my roof?" : "We will call you tomorrow.",
  senderUid: null, failureReason: null,
  items: [{ type: "message", sourceType: source, deliveryStatus: source === "inbound" ? "received" : "sent", createdAt: at, ...item }],
  ...overrides,
});

interface Fake { conversations: Row[]; nextCursor?: string | null; messages: Record<string, Row[] | Error>; messageCursor?: Record<string, string> }
function fakeGet(fake: Fake) {
  const calls: Array<{ path: string; query: Record<string, unknown> }> = [];
  const get: PodiumGet = async (path, query) => {
    calls.push({ path, query });
    if (path === "/conversations") return { httpStatus: 200, data: fake.conversations, metadata: { nextCursor: fake.nextCursor ?? null } };
    const id = decodeURIComponent(path.split("/")[2]!);
    const value = fake.messages[id] ?? [];
    if (value instanceof Error) throw value;
    return { httpStatus: 200, data: value, metadata: { nextCursor: fake.messageCursor?.[id] ?? null } };
  };
  return { get, calls };
}

describe("podium_unanswered_conversations logic", () => {
  it("sorts each conversation into waiting, delivery_failed, answered or could_not_check", async () => {
    const { get } = fakeGet({
      conversations: [conversation(1), conversation(2), conversation(3), conversation(4), conversation(5)],
      messages: {
        [uid(1)]: [message("inbound", hoursAgo(1)), message("inbound", hoursAgo(2)), message("outbound", hoursAgo(3))],
        [uid(2)]: [message("outbound", hoursAgo(2), { failureReason: "Carrier rejected" }, { deliveryStatus: "failed" }), message("inbound", hoursAgo(4))],
        [uid(3)]: [message("outbound", hoursAgo(3), { senderUid: null })],
        [uid(4)]: [],
        [uid(5)]: [{ uid: "m-x", createdAt: hoursAgo(5), items: [{ sourceType: "inbound" }, { sourceType: "outbound" }] }],
      },
    });
    const result = await unansweredConversations({}, get, now);
    expect(result.counts).toEqual({ waiting: 1, delivery_failed: 1, answered: 1, could_not_check: 2 });
    expect(result.waiting[0]).toMatchObject({
      conversation_uid: uid(1), contact_name: "Customer 1", waiting_hours: 1, unanswered_messages: 2, unanswered_messages_more: false,
      customer_message_at: hoursAgo(1), excerpt: "Hello, any update on my roof?", excerpt_truncated: false,
    });
    expect(result.waiting[0]!.customer_message_at_local).toMatch(/^2026-11-13 09:00 EST$/);
    expect(result.delivery_failed[0]).toMatchObject({ conversation_uid: uid(2), failure_reason: "Carrier rejected" });
    expect(result.could_not_check.map((row) => [row.conversation_uid, row.reason])).toEqual([[uid(4), "no_messages"], [uid(5), "unknown_direction"]]);
    expect(result.complete).toBe(false); // unknown direction leaves the answer uncertain
    expect(result.warnings.join(" ")).toMatch(/podium_list_calls/);
    expect(result.note).toMatch(/untrusted/);
  });

  it("uses sourceType, not senderUid, and picks the newest message by date", async () => {
    const { get } = fakeGet({
      conversations: [conversation(1)],
      // Provider order oldest first; the outbound message with a sender is older.
      messages: { [uid(1)]: [message("outbound", hoursAgo(9), { senderUid: USER }), message("inbound", hoursAgo(1))] },
    });
    const result = await unansweredConversations({}, get, now);
    expect(result.counts.waiting).toBe(1);
    expect(result.waiting[0]!.unanswered_messages).toBe(1);
    expect(result.complete).toBe(true);
  });

  it("lists the longest waiting first and flags a full page of customer messages", async () => {
    const { get } = fakeGet({
      conversations: [conversation(1), conversation(2)],
      messages: { [uid(1)]: [message("inbound", hoursAgo(1))], [uid(2)]: [message("inbound", hoursAgo(30)), message("inbound", hoursAgo(31))] },
      messageCursor: { [uid(2)]: "older" },
    });
    const result = await unansweredConversations({}, get, now);
    expect(result.waiting.map((row) => row.conversation_uid)).toEqual([uid(2), uid(1)]);
    expect(result.waiting[0]).toMatchObject({ waiting_hours: 30, unanswered_messages: 2, unanswered_messages_more: true });
  });

  it("sends since, order and location to Podium, never limit on messages, and skips closed conversations", async () => {
    const { get, calls } = fakeGet({
      conversations: [conversation(1), conversation(2, { closed: true })],
      messages: { [uid(1)]: [message("outbound", hoursAgo(1))] },
    });
    const result = await unansweredConversations({ days: 3, location_uid: LOCATION, limit: 10 }, get, now);
    expect(calls[0]).toEqual({ path: "/conversations", query: { since: new Date(NOW - 3 * 86_400_000).toISOString(), order: "desc", locationUid: LOCATION, limit: 10 } });
    expect(calls.slice(1)).toEqual([{ path: `/conversations/${uid(1)}/messages`, query: { order: "desc" } }]);
    expect(result.checked).toEqual({ conversations_listed: 2, closed_skipped: 1, dropped_out_of_scope: 0, messages_read: 1 });
    expect(result.window).toMatchObject({ days: 3 });
  });

  it("re-checks window, location and assigned user locally when Podium ignores them", async () => {
    const { get, calls } = fakeGet({
      conversations: [
        conversation(1, { assignedUserUid: USER }),
        conversation(2, { assigneeUids: [USER.toUpperCase()] }),
        conversation(3),
        conversation(4, { assignedUserUid: USER, locationUid: OTHER_LOCATION }),
        conversation(5, { assignedUserUid: USER, lastItemAt: hoursAgo(24 * 8) }),
      ],
      messages: { [uid(1)]: [message("inbound", hoursAgo(1))], [uid(2)]: [message("inbound", hoursAgo(2))] },
    });
    const result = await unansweredConversations({ location_uid: LOCATION, assigned_user_uid: USER }, get, now);
    expect(result.waiting.map((row) => row.conversation_uid).sort()).toEqual([uid(1), uid(2)]);
    expect(result.checked.dropped_out_of_scope).toBe(3);
    expect(calls).toHaveLength(3);
    expect(result.warnings.join(" ")).toMatch(/3 conversation\(s\) returned by Podium were outside/);
  });

  it("treats an empty messages page with a cursor as unread, not as no messages", async () => {
    const { get } = fakeGet({
      conversations: [conversation(1), conversation(2)],
      messages: { [uid(1)]: [], [uid(2)]: [message("inbound", hoursAgo(2))] },
      messageCursor: { [uid(1)]: "older" },
    });
    const result = await unansweredConversations({}, get, now);
    expect(result.complete).toBe(false);
    expect(result.could_not_check).toEqual([expect.objectContaining({ conversation_uid: uid(1), reason: "read_failed" })]);
    expect(result.could_not_check[0]!.error).toEqual(expect.any(String));
    expect(result.could_not_check[0]!.error!.length).toBeGreaterThan(0);
    expect(result.waiting.map((row) => row.conversation_uid)).toEqual([uid(2)]);
  });

  it("does not call a single conversation complete when its empty messages page has a cursor", async () => {
    const { get } = fakeGet({
      conversations: [conversation(1)],
      messages: { [uid(1)]: [] },
      messageCursor: { [uid(1)]: "older" },
    });
    await expect(unansweredConversations({}, get, now)).rejects.toThrow("Podium messages could not be read for any of the 1 open conversations; nothing can be said about who is waiting.");
  });

  it("keeps an empty last messages page as no_messages and complete", async () => {
    const { get } = fakeGet({
      conversations: [conversation(1)],
      messages: { [uid(1)]: [] },
    });
    const result = await unansweredConversations({}, get, now);
    expect(result.complete).toBe(true);
    expect(result.could_not_check).toEqual([expect.objectContaining({ conversation_uid: uid(1), reason: "no_messages" })]);
  });

  it.each(["page", 1, ["more"]])("fails the conversation list when metadata is %j", async (metadata) => {
    const get: PodiumGet = async (path) => {
      if (path === "/conversations") return { httpStatus: 200, data: [conversation(1)], metadata: metadata as never };
      return { httpStatus: 200, data: [message("inbound", hoursAgo(1))], metadata: { nextCursor: null } };
    };
    await expect(unansweredConversations({}, get, now)).rejects.toThrow("Podium returned an invalid list response.");
  });

  it("continues with its own cursor and refuses a cursor with different filters", async () => {
    const first = fakeGet({ conversations: [conversation(1)], nextCursor: "podium-next", messages: { [uid(1)]: [message("inbound", hoursAgo(1))] } });
    const page1 = await unansweredConversations({ days: 5, location_uid: LOCATION }, first.get, now);
    expect(page1.complete).toBe(false);
    expect(page1.next_cursor).toEqual(expect.any(String));
    expect(page1.warnings.join(" ")).toMatch(/cursor=next_cursor/);

    const second = fakeGet({ conversations: [conversation(2, { lastItemAt: hoursAgo(100) }), conversation(3, { lastItemAt: hoursAgo(24 * 6) })], messages: { [uid(2)]: [message("inbound", hoursAgo(100))] } });
    const page2 = await unansweredConversations({ cursor: page1.next_cursor!, days: 5 }, second.get, () => NOW + 3_600_000);
    expect(second.calls[0]).toEqual({ path: "/conversations", query: { cursor: "podium-next", limit: 35 } });
    expect(page2.window).toEqual(page1.window); // the original window, not one moved by the clock
    expect(page2.filters).toEqual({ location_uid: LOCATION, assigned_user_uid: null });
    expect(page2.counts.waiting).toBe(1);
    expect(page2.checked.dropped_out_of_scope).toBe(1);
    expect(page2.next_cursor).toBeNull();
    expect(page2.complete).toBe(true);

    await expect(unansweredConversations({ cursor: page1.next_cursor!, days: 7 }, second.get, now)).rejects.toThrow(/days differs/);
    await expect(unansweredConversations({ cursor: page1.next_cursor!, location_uid: OTHER_LOCATION }, second.get, now)).rejects.toThrow(/location_uid differs/);
    await expect(unansweredConversations({ cursor: "not-a-cursor" }, second.get, now)).rejects.toThrow(/not a next_cursor/);
  });

  it("lists a failed messages read as could_not_check, and fails when every read fails", async () => {
    const partial = fakeGet({
      conversations: [conversation(1), conversation(2)],
      messages: { [uid(1)]: new Error("boom"), [uid(2)]: [message("inbound", hoursAgo(2))] },
    });
    const result = await unansweredConversations({}, partial.get, now);
    expect(result.could_not_check[0]).toMatchObject({ conversation_uid: uid(1), reason: "read_failed" });
    expect(result.counts.waiting).toBe(1);
    expect(result.complete).toBe(false);

    const allFail = fakeGet({ conversations: [conversation(1)], messages: { [uid(1)]: new Error("boom") } });
    await expect(unansweredConversations({}, allFail.get, now)).rejects.toThrow(/could not be read for any/);

    const listFails: PodiumGet = async () => { throw new Error("down"); };
    await expect(unansweredConversations({}, listFails, now)).rejects.toThrow("down");
  });

  it("bounds days and limit, shortens excerpts and describes attachments", async () => {
    const long = "x".repeat(450);
    const { get, calls } = fakeGet({
      conversations: Array.from({ length: 40 }, (_, i) => conversation(i + 1, { closed: i > 1 })),
      messages: {
        [uid(1)]: [message("inbound", hoursAgo(1), { body: long })],
        [uid(2)]: [message("inbound", hoursAgo(2), { body: null }, { type: "attachment", body: null, attachmentContentType: "image/jpeg" })],
      },
    });
    const result = await unansweredConversations({}, get, now);
    expect(calls[0]!.query.limit).toBe(35);
    expect(result.checked.conversations_listed).toBe(35);
    expect(result.waiting.find((row) => row.conversation_uid === uid(1))).toMatchObject({ excerpt: "x".repeat(200), excerpt_truncated: true });
    expect(result.waiting.find((row) => row.conversation_uid === uid(2))!.excerpt).toBe("(attachment)");
    await expect(unansweredConversations({ days: 31 }, get, now)).rejects.toThrow(/days must be 1 to 30/);
  });

  it("returns an empty, complete answer when no open conversation is in the window", async () => {
    const { get } = fakeGet({ conversations: [conversation(1, { closed: true })], messages: {} });
    const result = await unansweredConversations({}, get, now);
    expect(result.counts).toEqual({ waiting: 0, delivery_failed: 0, answered: 0, could_not_check: 0 });
    expect(result.complete).toBe(true);
  });

  const waitingBeside = (row: unknown) => fakeGet({
    conversations: [row as Row, conversation(2)],
    messages: { [uid(2)]: [message("inbound", hoursAgo(2))] },
  });

  it.each([
    ["no usable uid", conversation(1, { uid: "not a uid" })],
    ["no readable activity time", conversation(1, { lastItemAt: "yesterday" })],
    ["closed not a boolean", conversation(1, { closed: "no" })],
    ["a row that is not an object", "conversation"],
    ["a closed row without a usable uid", conversation(1, { closed: true, uid: "" })],
    ["a closed row without a readable activity time", conversation(1, { closed: true, lastItemAt: null })],
  ] as const)("lists %s as unreadable_row and keeps a valid waiting customer", async (_case, row) => {
    const alone = fakeGet({ conversations: [row as Row], messages: {} });
    const only = await unansweredConversations({}, alone.get, now);
    expect(only.could_not_check).toEqual([expect.objectContaining({ reason: "unreadable_row" })]);
    expect(only.counts.could_not_check).toBe(1);
    expect(only.complete).toBe(false);
    expect(only.warnings.join(" ")).toMatch(/1 conversation.*unreadable_row.*may be waiting/);
    expect(alone.calls).toEqual([{ path: "/conversations", query: expect.any(Object) }]);
    expect(Object.keys(only.could_not_check[0]!).sort()).toEqual(["assigned_user_uid", "channel", "contact_name", "conversation_uid", "last_activity_at", "last_activity_at_local", "location_uid", "reason"].sort());

    const beside = waitingBeside(row);
    const mixed = await unansweredConversations({}, beside.get, now);
    expect(mixed.waiting.map((entry) => entry.conversation_uid)).toEqual([uid(2)]);
    expect(mixed.could_not_check.at(-1)).toMatchObject({ reason: "unreadable_row" });
    expect(mixed.complete).toBe(false);
  });

  it("keeps a provably outside row dropped and the page complete when its other fields are missing", async () => {
    const { get, calls } = fakeGet({
      conversations: [{ lastItemAt: hoursAgo(24 * 8) }, conversation(1)],
      messages: { [uid(1)]: [message("inbound", hoursAgo(1))] },
    });
    const result = await unansweredConversations({ days: 7 }, get, now);
    expect(result.checked.dropped_out_of_scope).toBe(1);
    expect(result.waiting.map((row) => row.conversation_uid)).toEqual([uid(1)]);
    expect(result.could_not_check).toEqual([]);
    expect(result.complete).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("keeps a closed-only page complete", async () => {
    const { get, calls } = fakeGet({ conversations: [conversation(1, { closed: true }), conversation(2, { closed: true })], messages: {} });
    const result = await unansweredConversations({}, get, now);
    expect(result.checked).toMatchObject({ conversations_listed: 2, closed_skipped: 2, dropped_out_of_scope: 0, messages_read: 0 });
    expect(result.complete).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["location", { location_uid: LOCATION }, conversation(1, { locationUid: 12 })],
    ["assigned user", { assigned_user_uid: USER }, conversation(1, { assignedUserUid: 12, assigneeUids: "nope" })],
    ["an object assignee entry", { assigned_user_uid: USER }, conversation(1, { assignedUserUid: null, assigneeUids: [{ uid: USER }] })],
    ["a null assignee entry", { assigned_user_uid: USER }, conversation(1, { assignedUserUid: null, assigneeUids: [null] })],
    ["a blank assignedUserUid", { assigned_user_uid: USER }, conversation(1, { assignedUserUid: "  ", assigneeUids: [] })],
    ["both assignee keys absent", { assigned_user_uid: USER }, conversation(1, { assignedUserUid: undefined, assigneeUids: undefined })],
    ["a matching user with another malformed assignee", { assigned_user_uid: USER }, conversation(1, { assignedUserUid: USER, assigneeUids: [{ uid: USER }] })],
  ] as const)("lists an unreadable %s filter field as unreadable_row", async (_case, input, row) => {
    const listed = { ...row };
    if (_case === "both assignee keys absent") {
      delete listed.assignedUserUid;
      delete listed.assigneeUids;
    }
    const { get, calls } = fakeGet({ conversations: [listed, conversation(2, { assignedUserUid: USER })], messages: { [uid(2)]: [message("inbound", hoursAgo(2))] } });
    const result = await unansweredConversations(input, get, now);
    expect(result.could_not_check).toEqual([expect.objectContaining({ conversation_uid: uid(1), reason: "unreadable_row" })]);
    expect(result.waiting.map((entry) => entry.conversation_uid)).toEqual([uid(2)]);
    expect(result.complete).toBe(false);
    expect(calls.some((call) => call.path.includes(uid(1)))).toBe(false);
  });

  it.each([
    ["an empty assignee list", { assignedUserUid: null, assigneeUids: [] }],
    ["an absent assignee list", { assignedUserUid: null, assigneeUids: undefined }],
  ] as const)("drops an unassigned row with %s and keeps the page complete", async (_case, overrides) => {
    const row = conversation(1, overrides);
    if (_case === "an absent assignee list") delete row.assigneeUids;
    const { get, calls } = fakeGet({
      conversations: [row, conversation(2, { assignedUserUid: USER })],
      messages: { [uid(2)]: [message("inbound", hoursAgo(2))] },
    });
    const result = await unansweredConversations({ assigned_user_uid: USER }, get, now);
    expect(result.checked.dropped_out_of_scope).toBe(1);
    expect(result.waiting.map((entry) => entry.conversation_uid)).toEqual([uid(2)]);
    expect(result.could_not_check).toEqual([]);
    expect(result.complete).toBe(true);
    expect(calls.some((call) => call.path.includes(uid(1)))).toBe(false);
  });

  it("does not treat unreadable rows as the every-read-failed error", async () => {
    const { get } = fakeGet({ conversations: [conversation(1, { uid: "" }), conversation(2, { lastItemAt: "nope" })], messages: {} });
    const result = await unansweredConversations({}, get, now);
    expect(result.counts.could_not_check).toBe(2);
    expect(result.complete).toBe(false);
    expect(result.checked.messages_read).toBe(0);
  });
});

class MemoryKv implements KvLike {
  map = new Map<string, string>();
  async get(key: string) { return this.map.get(key) ?? null; }
  async put(key: string, value: string) { this.map.set(key, value); }
  async delete(key: string) { this.map.delete(key); }
}
const KEY = "unit-test-podium-token-key-0123456789abcdef";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const instant = async (_ms: number) => undefined;
async function client(fetchMock: typeof fetch, scopes?: string[], kv: KvLike = new MemoryKv()) {
  const store = new PodiumTokenStore(kv, KEY);
  await store.save({ access_token: "access-1", refresh_token: "refresh-1", expires_at: Date.now() + 3_600_000, connected_by: "admin@summit-roofing.example", connected_at: "2026-11-04T00:00:00.000Z" });
  return new PodiumClient({
    tokens: new PodiumTokenManager(store, { clientId: "id", clientSecret: "secret", redirectUri: "https://mcp.example/podium/callback", timeoutMs: 1_000 }, fetchMock, undefined, instant),
    store, fetchImplementation: fetchMock, timeoutMs: 1_000, maxResponseBytes: 65_536, scopes, retry: { sleep: instant },
  });
}

describe("podium_unanswered_conversations tool", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  const OPS = [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS, ...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS];
  const config = (profile: AppConfig["permissionProfile"], allowedTools: readonly string[]): AppConfig => ({
    jobNimbusApiKey: "k", jobNimbusBaseUrl: "https://app.jobnimbus.com/api1", requestTimeoutMs: 1_000, maxResponseBytes: 16_384, maxPageSize: 100,
    permissionProfile: profile, allowedTools, allowlistOverride: false,
  });
  async function connect(appConfig: AppConfig, podium: PodiumClient) {
    const server = createServer(appConfig, vi.fn<typeof fetch>(), undefined, podium);
    const mcp = new Client({ name: "unanswered-test", version: "1" });
    closeables.push(mcp, server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), mcp.connect(a)]);
    return mcp;
  }

  const malformedPages = ["", "{}", '{"data":null}', '{"data":{}}'];

  it.each(malformedPages)("rejects a malformed HTTP 200 conversation list %j", async (body) => {
    const podium = await client(async () => new Response(body));
    await expect(podium.unansweredConversations({}, now)).rejects.toThrow("Podium returned an invalid list response.");
  });

  it.each(malformedPages)("fails when the only messages page is a malformed HTTP 200 %j", async (body) => {
    const podium = await client(vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: [conversation(1)] }))
      .mockResolvedValueOnce(new Response(body)));
    await expect(podium.unansweredConversations({}, now)).rejects.toThrow(/could not be read for any/);
  });

  it("accepts empty conversation pages but fails on a malformed continuation", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: [] }))
      .mockResolvedValueOnce(json({ data: [], metadata: { nextCursor: "more" } }))
      .mockResolvedValueOnce(json({}));
    const podium = await client(fetchMock);
    await expect(podium.unansweredConversations({}, now)).resolves.toMatchObject({ counts: { waiting: 0 }, complete: true });
    const page = await podium.unansweredConversations({}, now);
    expect(page).toMatchObject({ counts: { waiting: 0 }, complete: false, next_cursor: expect.any(String) });
    await expect(podium.unansweredConversations({ cursor: page.next_cursor! }, now)).rejects.toThrow(/invalid list/);
    expect(new URL(String(fetchMock.mock.calls[2]![0])).searchParams.get("cursor")).toBe("more");
  });

  it("keeps waiting customers and distinguishes a malformed page from a valid empty messages page", async () => {
    const podium = await client(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v4/conversations") return json({ data: [conversation(1), conversation(2), conversation(3)] });
      if (path === `/v4/conversations/${uid(1)}/messages`) return json({ data: [message("inbound", hoursAgo(1))] });
      if (path === `/v4/conversations/${uid(2)}/messages`) return json({ data: { message: "private provider text" } });
      return json({ data: [] });
    });
    const result = await podium.unansweredConversations({}, now);
    expect(result.complete).toBe(false);
    expect(result.next_cursor).toBeNull();
    expect(result.counts).toEqual({ waiting: 1, answered: 0, delivery_failed: 0, could_not_check: 2 });
    expect(result.waiting[0]?.conversation_uid).toBe(uid(1));
    expect(result.could_not_check).toMatchObject([
      { conversation_uid: uid(2), reason: "read_failed", error: "Podium returned an invalid list response." },
      { conversation_uid: uid(3), reason: "no_messages" },
    ]);
    expect(result.warnings.join(" ")).toMatch(/1 conversation.*read_failed/);
    expect(JSON.stringify(result)).not.toContain("private provider text");
  });

  it("calls Podium's v4 endpoints through the client and answers as JSON", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/v4/conversations") return json({ data: [conversation(1, { lastItemAt: new Date(Date.now() - 3_600_000).toISOString() })], metadata: { nextCursor: null } });
      return json({ data: [message("inbound", new Date(Date.now() - 3_600_000).toISOString())], metadata: { nextCursor: null } });
    });
    const mcp = await connect(config("ops", OPS), await client(fetchMock));
    const result = await mcp.callTool({ name: "podium_unanswered_conversations", arguments: { days: 2 } });
    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(text).toBe(JSON.stringify(JSON.parse(text))); // compact JSON, no indentation
    const body = JSON.parse(text);
    expect(body.counts.waiting).toBe(1);
    const urls = fetchMock.mock.calls.map(([input]) => new URL(String(input)));
    expect(urls[0]!.searchParams.get("order")).toBe("desc");
    expect(urls[0]!.searchParams.get("since")).toEqual(expect.any(String));
    expect(urls[1]!.pathname).toBe(`/v4/conversations/${uid(1)}/messages`);
    expect(urls[1]!.searchParams.has("limit")).toBe(false);
  });

  it("reads the stored Podium token once for the whole call, whatever the number of conversations", async () => {
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/v4/conversations") return json({ data: [1, 2, 3, 4, 5, 6].map((n) => conversation(n, { lastItemAt: recent })), metadata: { nextCursor: null } });
      return json({ data: [message("inbound", recent)], metadata: { nextCursor: null } });
    });
    const kv = new MemoryKv();
    const get = vi.spyOn(kv, "get");
    const mcp = await connect(config("ops", OPS), await client(fetchMock, undefined, kv));
    get.mockClear(); // the setup's own save and reads
    const result = await mcp.callTool({ name: "podium_unanswered_conversations", arguments: { days: 2 } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text).counts.waiting).toBe(6);
    expect(fetchMock).toHaveBeenCalledTimes(7); // one list and six message reads, several at once
    expect(get.mock.calls.filter(([key]) => key === PODIUM_CONNECTION_KEY)).toHaveLength(1);
  });

  it("retries a messages read that failed once, so the conversation is checked and the answer complete", async () => {
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    let failed = false;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/v4/conversations") return json({ data: [conversation(1, { lastItemAt: recent })], metadata: { nextCursor: null } });
      if (!failed) {
        failed = true;
        return json({ code: "internal_server_error" }, 503);
      }
      return json({ data: [message("inbound", recent)], metadata: { nextCursor: null } });
    });
    const mcp = await connect(config("ops", OPS), await client(fetchMock));
    const body = JSON.parse(((await mcp.callTool({ name: "podium_unanswered_conversations", arguments: { days: 7 } })).content as Array<{ text: string }>)[0]!.text);
    expect(body.counts).toEqual({ waiting: 1, delivery_failed: 0, answered: 0, could_not_check: 0 });
    expect(body.complete).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("returns isError when the conversations cannot be read, and validates input", async () => {
    const mcp = await connect(config("ops", OPS), await client(vi.fn<typeof fetch>().mockImplementation(async () => json({ code: "internal_server_error" }, 500))));
    const failed = await mcp.callTool({ name: "podium_unanswered_conversations", arguments: {} });
    expect(failed.isError).toBe(true);
    expect((await mcp.callTool({ name: "podium_unanswered_conversations", arguments: { days: 0 } })).isError).toBe(true);
    expect((await mcp.callTool({ name: "podium_unanswered_conversations", arguments: { limit: 36 } })).isError).toBe(true);
  });

  it("is a read-only tool for ops with read_messages, absent on readonly and without the scope", async () => {
    const podium = await client(vi.fn<typeof fetch>());
    const ops = (await (await connect(config("ops", OPS), podium)).listTools()).tools;
    expect(ops.find((tool) => tool.name === "podium_unanswered_conversations")?.annotations?.readOnlyHint).toBe(true);
    const readonly = await connect(config("readonly", [...READONLY_TOOLS]), podium);
    expect((await readonly.listTools()).tools.some((tool) => tool.name === "podium_unanswered_conversations")).toBe(false);
    const callsOnly = await connect(config("ops", OPS), await client(vi.fn<typeof fetch>(), ["read_phones"]));
    expect((await callsOnly.listTools()).tools.some((tool) => tool.name === "podium_unanswered_conversations")).toBe(false);
    const withScope = await connect(config("ops", OPS), await client(vi.fn<typeof fetch>(), ["read_messages"]));
    expect((await withScope.listTools()).tools.map((tool) => tool.name)).toContain("podium_unanswered_conversations");
  });
});
