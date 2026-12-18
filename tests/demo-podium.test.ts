import { beforeEach, describe, expect, it } from "vitest";
import { buildDemoDataset } from "../src/demo/dataset/index.js";
import { buildPodiumDataset } from "../src/demo/dataset/podium.js";
import { createDemoFetch } from "../src/demo/fetch.js";
import { createPodiumState, DEMO_PODIUM_TOKEN, podiumHandler, type PodiumDataset, type PodiumState } from "../src/demo/podium.js";
import type { Row } from "../src/demo/state.js";
import { PodiumClient } from "../src/podium/client.js";

/**
 * The demo's Podium: the /v4 endpoints the real client calls, answered from
 * memory. Wednesday 2026-12-16, 10:30 in the office.
 */

const START = Date.UTC(2026, 11, 16, 15, 30);
const BASE = "https://api.podium.com/v4";
const unused = async () => { throw new Error("only Podium is called here"); };

let dataset: PodiumDataset;
let state: PodiumState;
let clock: number;
let send: typeof fetch;

beforeEach(() => {
  clock = START;
  dataset = buildPodiumDataset(START, buildDemoDataset(START));
  state = createPodiumState(dataset, () => clock);
  send = createDemoFetch({ jobnimbus: unused, files: unused, podium: podiumHandler(state) });
});

interface Answer { status: number; body: { data: unknown; metadata: Row; code?: string; message?: string } }

async function call(method: string, path: string, options: { body?: unknown; token?: string | null } = {}): Promise<Answer> {
  const token = options.token === undefined ? DEMO_PODIUM_TOKEN : options.token;
  const response = await send(`${BASE}${path}`, {
    method,
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    body: options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body),
  });
  return { status: response.status, body: await response.json() as Answer["body"] };
}
const get = (path: string) => call("GET", path);
const list = async (path: string) => {
  const { status, body } = await get(path);
  expect(status, path).toBe(200);
  return { rows: body.data as Row[], next: body.metadata.nextCursor as string | null };
};

const office = () => dataset.locations.find((row) => row.archived === false)!.uid as string;
const archived = () => dataset.locations.find((row) => row.archived === true)!.uid as string;
const contactNamed = (name: string) => dataset.contacts.find((row) => row.name === name)!;
const conversationOf = (name: string) => dataset.conversations.find((row) => row.contactName === name)!;

describe("demo Podium: access and errors", () => {
  it("answers 401 without the demo token, so a real token never works here", async () => {
    for (const token of [null, "", "real-token", "demo-mode-no-credential"]) {
      const { status, body } = await call("GET", "/locations", { token });
      expect(status, String(token)).toBe(401);
      expect(body.code).toBe("unauthenticated");
    }
  });

  it.each([
    ["GET", "/reviews"], ["GET", "/"], ["GET", "/invoices"], ["GET", "/locations/abc"], ["GET", "/conversations/x/items"], ["GET", "/calls/x/recording"],
  ])("answers 404 for a path the client does not call: %s %s", async (method, path) => {
    expect((await call(method, path)).status).toBe(404);
  });

  it.each([["DELETE", "/contacts/+15555550110"], ["POST", "/locations"], ["PUT", "/messages"], ["GET", "/messages"], ["GET", "/appointments"], ["POST", "/calls"]])(
    "answers 405 for a method it does not use: %s %s", async (method, path) => {
      expect((await call(method, path)).status).toBe(405);
    });

  it.each([
    ["an unknown parameter", "/locations?color=red"],
    ["a limit that is not a number", "/contacts?limit=ten"],
    ["an order that is neither asc nor desc", "/conversations?order=newest"],
    ["a since that is not a date", "/conversations?since=yesterday"],
    ["an includeAgents that is not true or false", "/users?includeAgents=1"],
    ["a cursor that is not one", "/contacts?cursor=abc"],
  ])("answers 400 for %s", async (_label, path) => {
    const { status, body } = await get(path);
    expect(status).toBe(400);
    expect(body.message).toEqual(expect.any(String));
  });

  it("answers 404 for an unknown contact, conversation, message list, call or voicemail", async () => {
    const none = "99999999-0000-4000-8000-000000000001";
    for (const path of ["/contacts/+15555550199", "/contacts/nobody@example.com", `/contacts/${none}`, `/conversations/${none}`, `/conversations/${none}/messages`, `/calls/${none}`, `/calls/${none}/voicemail`]) {
      const { status, body } = await get(path);
      expect(status, path).toBe(404);
      expect(body.code).toBe("resource_not_found");
    }
  });
});

describe("demo Podium: lists", () => {
  it("wraps every answer as { data, metadata }, with nextCursor null on the last page", async () => {
    for (const path of ["/locations", "/users", "/contacts?limit=100", "/conversations?limit=100", "/calls?limit=100"]) {
      const { body } = await get(path);
      expect(Object.keys(body).sort(), path).toEqual(["data", "metadata"]);
      expect(Array.isArray(body.data), path).toBe(true);
      expect(body.metadata, path).toEqual({ nextCursor: null });
    }
    const single = await get(`/conversations/${conversationOf("Ellen Hartley").uid}`);
    expect(single.body).toMatchObject({ data: { contactName: "Ellen Hartley" }, metadata: {} });
  });

  it("searches locations and users by name, and hides agents unless asked", async () => {
    expect((await list("/locations?search=storm")).rows.map((row) => row.name)).toEqual(["Summit Roofing - Storm Line"]);
    expect((await list("/users?search=riley%20chen")).rows.map((row) => row.firstName)).toEqual(["Riley"]);
    const people = (await list("/users?includeAgents=false&limit=100")).rows;
    const all = (await list("/users?includeAgents=true&limit=100")).rows;
    expect(all.length).toBe(people.length + 1);
  });

  it("follows a cursor over several pages, keeping the filters and the order of the first", async () => {
    const since = new Date(START - 20 * 86_400_000).toISOString();
    const path = `/conversations?order=desc&since=${since}&locationUid=${office()}`;
    const whole = (await list(`${path}&limit=100`)).rows.map((row) => row.uid);
    expect(whole.length).toBeGreaterThan(8);
    const paged: unknown[] = [];
    let page = await list(`${path}&limit=3`);
    let pages = 1;
    paged.push(...page.rows.map((row) => row.uid));
    while (page.next) {
      // The client sends only the cursor and the limit on later pages.
      page = await list(`/conversations?cursor=${encodeURIComponent(page.next)}&limit=3`);
      pages += 1;
      paged.push(...page.rows.map((row) => row.uid));
    }
    expect(paged).toEqual(whole);
    expect(pages).toBe(Math.ceil(whole.length / 3));
  });

  it("refuses a cursor of another list, or one sent with filters", async () => {
    const { next } = await list("/conversations?order=desc&limit=2");
    expect((await get(`/calls?cursor=${next}`)).status).toBe(400);
    expect((await get(`/conversations?cursor=${next}&order=desc`)).status).toBe(400);
  });

  it("keeps the page size between 1 and 100, 10 by default", async () => {
    expect((await list("/contacts")).rows).toHaveLength(10);
    expect((await list("/contacts?limit=0")).rows).toHaveLength(1);
    expect((await list("/contacts?limit=500")).rows).toHaveLength(dataset.contacts.length);
  });

  it("orders conversations by last activity, oldest first unless order=desc, and filters by since and location", async () => {
    const times = (rows: Row[]) => rows.map((row) => Date.parse(row.lastItemAt as string));
    const oldest = times((await list("/conversations?limit=100")).rows);
    const newest = times((await list("/conversations?limit=100&order=desc")).rows);
    expect(oldest).toEqual([...oldest].sort((a, b) => a - b));
    expect(newest).toEqual([...oldest].reverse());
    const since = START - 3 * 86_400_000;
    const recent = times((await list(`/conversations?limit=100&since=${new Date(since).toISOString()}`)).rows);
    expect(recent).toEqual(oldest.filter((at) => at >= since));
    expect((await list(`/conversations?locationUid=${archived()}`)).rows).toEqual([]);
  });

  it("filters contacts by last update and calls by last update and location", async () => {
    const since = new Date(START - 2 * 86_400_000).toISOString();
    const contacts = (await list(`/contacts?limit=100&updated_at=${since}`)).rows;
    expect(contacts.length).toBeGreaterThan(0);
    expect(contacts.length).toBeLessThan(dataset.contacts.length);
    expect(contacts.every((row) => Date.parse(row.updatedAt as string) >= Date.parse(since))).toBe(true);
    const calls = (await list(`/calls?limit=100&order=desc&since=${since}&locationUid=${office()}`)).rows;
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThan(dataset.calls.length);
  });

  it("returns copies: changing an answer does not change the account", async () => {
    const { rows } = await list("/locations");
    rows[0]!.name = "changed";
    expect((await list("/locations")).rows[0]!.name).not.toBe("changed");
    expect(dataset.locations[0]!.name).not.toBe("changed");
  });
});

describe("demo Podium: contacts and messages", () => {
  it("finds one contact by phone, email, its uid or the uid of its conversation", async () => {
    const expected = contactNamed("Ellen Hartley");
    for (const identifier of ["+15555550110", "ellen.hartley@example.com", "ELLEN.HARTLEY@example.com", expected.uid as string, conversationOf("Ellen Hartley").uid as string]) {
      const { status, body } = await get(`/contacts/${encodeURIComponent(identifier)}`);
      expect(status, identifier).toBe(200);
      expect(body.data, identifier).toMatchObject({
        uid: expected.uid, name: "Ellen Hartley", attributes: [{ label: "JNID", value: "contact-hartley" }],
        conversations: [{ uid: conversationOf("Ellen Hartley").uid }],
      });
    }
  });

  it("serves messages in pages of 50 and refuses limit, as Podium does", async () => {
    const path = `/conversations/${conversationOf("Ellen Hartley").uid}/messages`;
    const refused = await get(`${path}?order=desc&limit=5`);
    expect(refused).toMatchObject({ status: 400, body: { code: "invalid_request_values" } });
    const first = await list(`${path}?order=desc`);
    expect(first.rows).toHaveLength(50);
    const second = await list(`${path}?cursor=${first.next}`);
    expect(second.next).toBeNull();
    const times = [...first.rows, ...second.rows].map((row) => Date.parse(row.createdAt as string));
    expect(times.length).toBeGreaterThan(60);
    expect(times).toEqual([...times].sort((a, b) => b - a));
    const other = `/conversations/${conversationOf("Marcus Webb").uid}/messages`;
    expect((await get(`${other}?cursor=${first.next}`)).status).toBe(400);
  });

  it("returns a voicemail with its transcript, null while Podium transcribes it, and 404 when there is none", async () => {
    const withMail = dataset.calls.filter((row) => row.hasVoicemail === true);
    const transcripts = await Promise.all(withMail.map(async (row) => ((await get(`/calls/${row.uid}/voicemail`)).body.data as Row).transcript));
    expect(transcripts.filter((text) => typeof text === "string").length).toBeGreaterThanOrEqual(3);
    expect(transcripts.filter((text) => text === null)).toHaveLength(1);
    const without = dataset.calls.find((row) => row.hasVoicemail === false)!;
    expect((await get(`/calls/${without.uid}`)).status).toBe(200);
    expect((await get(`/calls/${without.uid}/voicemail`)).status).toBe(404);
  });
});

describe("demo Podium: writes stay in memory", () => {
  const message = (overrides: Row = {}) => ({ body: "The crew arrives at 8.", channel: { type: "phone", identifier: "+15555550111" }, locationUid: office(), senderName: "Jordan Rivera", setOpenInbox: false, ...overrides });

  it("adds a sent message to the customer's conversation as outbound and delivered", async () => {
    const conversation = conversationOf("Marcus Webb");
    clock = START + 60_000;
    const { status, body } = await call("POST", "/messages", { body: message() });
    expect(status).toBe(200);
    const uid = (body.data as Row).uid;
    expect(uid).toMatch(/^[0-9a-f-]{36}$/);
    const newest = (await list(`/conversations/${conversation.uid}/messages?order=desc`)).rows[0]!;
    const at = new Date(START + 60_000).toISOString();
    expect(newest).toMatchObject({ uid, body: "The crew arrives at 8.", createdAt: at, items: [{ sourceType: "outbound", deliveryStatus: "delivered" }] });
    const rep = dataset.users.find((row) => row.firstName === "Jordan" && row.lastName === "Rivera")!;
    expect(newest.senderUid).toBe(rep.uid);
    const after = (await get(`/conversations/${conversation.uid}`)).body.data;
    expect(after).toMatchObject({ lastItemAt: at, updatedAt: at, closed: false });
    expect((await list("/conversations?order=desc&limit=1")).rows[0]!.uid).toBe(conversation.uid);
    // The dataset the state was made from is untouched: a restart gives it back.
    expect(dataset.messages[conversation.uid as string]!.some((row) => row.uid === uid)).toBe(false);
  });

  it("creates the contact and a closed conversation for a new recipient, open when asked", async () => {
    await call("POST", "/messages", { body: message({ channel: { type: "phone", identifier: "+15555550190" }, contactName: "New Person" }) });
    const contact = (await get("/contacts/%2B15555550190")).body.data as Row;
    expect(contact).toMatchObject({ name: "New Person", channels: [{ type: "phone", identifier: "+15555550190" }], attributes: [] });
    const [{ uid }] = contact.conversations as [{ uid: string }];
    expect((await get(`/conversations/${uid}`)).body.data).toMatchObject({ closed: true, contactName: "New Person", locationUid: office() });
    await call("POST", "/messages", { body: message({ channel: { type: "email", identifier: "new@example.com" }, setOpenInbox: true }) });
    const other = (await get("/contacts/new@example.com")).body.data as Row;
    expect((await get(`/conversations/${(other.conversations as Row[])[0]!.uid}`)).body.data).toMatchObject({ closed: false });
  });

  it.each([
    ["no text", { body: "" }],
    ["no channel", { channel: undefined }],
    ["a channel type it does not send on", { channel: { type: "fax", identifier: "+15555550111" } }],
    ["a phone that is not E.164", { channel: { type: "phone", identifier: "555-0111" } }],
    ["an unknown location", { locationUid: "99999999-0000-4000-8000-000000000001" }],
  ])("refuses a message with %s and stores nothing", async (_label, overrides) => {
    const { status } = await call("POST", "/messages", { body: message(overrides) });
    expect(status).toBe(400);
    expect((await list(`/conversations/${conversationOf("Marcus Webb").uid}/messages?order=desc`)).rows).toHaveLength(dataset.messages[conversationOf("Marcus Webb").uid as string]!.length);
  });

  it("refuses to send from the archived location", async () => {
    expect((await call("POST", "/messages", { body: message({ locationUid: archived() }) })).status).toBe(400);
  });

  it("refuses a body that is not a JSON object", async () => {
    for (const body of ["{", "[]", "\"text\"", undefined]) expect((await call("POST", "/messages", { body })).status).toBe(400);
  });

  it("keeps an internal note apart from the messages", async () => {
    const conversation = conversationOf("Marcus Webb");
    const { status, body } = await call("POST", `/conversations/${conversation.uid}/notes`, { body: { body: "Call him tomorrow.", senderName: "Morgan Lee" } });
    expect(status).toBe(200);
    expect((body.data as Row).uid).toMatch(/^[0-9a-f-]{36}$/);
    expect([...state.notes.values()]).toMatchObject([{ conversationUid: conversation.uid, body: "Call him tomorrow.", senderName: "Morgan Lee" }]);
    expect((await list(`/conversations/${conversation.uid}/messages?order=desc`)).rows).toHaveLength(dataset.messages[conversation.uid as string]!.length);
    expect((await call("POST", "/conversations/99999999-0000-4000-8000-000000000001/notes", { body: { body: "x" } })).status).toBe(404);
  });

  it("creates a contact with 202, or updates the one with the same phone or email", async () => {
    const created = await call("POST", "/contacts", { body: { name: "New Person", locations: [office()], phoneNumber: "+15555550191", email: "new.person@example.com", address: { city: "Maple Hollow" } } });
    expect(created.status).toBe(202);
    const before = state.contacts.size;
    expect((await get("/contacts/new.person@example.com")).body.data).toMatchObject({ name: "New Person", address: { city: "Maple Hollow" }, locations: [{ uid: office() }] });
    expect((await call("POST", "/contacts", { body: { name: "Renamed Person", locations: [office()], phoneNumber: "+15555550191" } })).status).toBe(202);
    expect(state.contacts.size).toBe(before);
    expect((await get("/contacts/+15555550191")).body.data).toMatchObject({ name: "Renamed Person" });
    expect((await call("POST", "/contacts", { body: { name: "No Channel", locations: [office()] } })).status).toBe(400);
  });

  it("updates only the fields given; a new phone is added ahead of the old one, which keeps its conversation", async () => {
    const before = (await get("/contacts/+15555550111")).body.data as Row;
    const { status } = await call("PATCH", "/contacts/%2B15555550111", { body: { phoneNumber: "+15555550192" } });
    expect(status).toBe(202);
    const after = (await get("/contacts/+15555550192")).body.data as Row;
    expect(after).toMatchObject({ uid: before.uid, name: before.name, address: before.address, conversations: before.conversations });
    expect((after.channels as Row[]).filter((row) => row.type === "phone").map((row) => row.identifier)).toEqual(["+15555550192", "+15555550111"]);
    expect((await call("PATCH", "/contacts/%2B15555550111", { body: { phoneNumber: "+15555550110" } })).status).toBe(400);
    expect((await call("PATCH", "/contacts/+15555550199", { body: { name: "x" } })).status).toBe(404);
  });

  it("accepts an appointment", async () => {
    const { status, body } = await call("POST", "/appointments", { body: { contactName: "Marcus Webb", contactPhoneNumber: "+15555550111", datetime: "2026-12-18T15:00:00.000Z", locationUid: office() } });
    expect(status).toBe(200);
    expect((body.data as Row).uid).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("demo Podium through the real client", () => {
  const client = () => new PodiumClient({
    tokens: { accessToken: async () => DEMO_PODIUM_TOKEN }, store: { load: async () => null },
    fetchImplementation: send, timeoutMs: 1_000, maxResponseBytes: 262_144,
  });

  it("lists who is waiting, longest first, and the failed delivery apart", async () => {
    const result = await client().unansweredConversations({}, () => clock);
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.waiting.map((row) => row.contact_name)).toEqual(["Raymond Kessler", "Tessa Marlow", "Marcus Webb", "Graham Pruitt", "Simone Laurent"]);
    expect(result.delivery_failed.map((row) => row.contact_name)).toEqual(["Theresa Vaughn"]);
    expect(result.delivery_failed[0]!.failure_reason).toEqual(expect.any(String));
    const wider = await client().unansweredConversations({ days: 14 }, () => clock);
    expect(wider.waiting.map((row) => row.contact_name)).toEqual(["Dorothy Hale", ...result.waiting.map((row) => row.contact_name)]);
  });

  it("pages lists and messages with the cursors it returns", async () => {
    const first = await client().listContacts({ limit: 20 });
    expect(first).toMatchObject({ count: 20, incomplete: true });
    const second = await client().listContacts({ limit: 20, cursor: first.next_cursor! });
    expect(first.count + second.count).toBe(dataset.contacts.length);
    const conversation = await client().getConversation({ uid: conversationOf("Ellen Hartley").uid as string, message_limit: 50 });
    const messages = conversation.messages as { next_cursor: string | null; results: unknown[] };
    expect(messages.results).toHaveLength(50);
    const older = await client().getConversation({ uid: conversationOf("Ellen Hartley").uid as string, message_limit: 50, messages_cursor: messages.next_cursor! });
    expect(older.messages).toMatchObject({ incomplete: false });
  });

  it("finds today's voicemails", async () => {
    const calls = await client().listCalls({ updated_since: "2026-12-16T05:00:00Z", limit: 50 });
    const today = calls.results.filter((row) => row.has_voicemail);
    expect(today).toHaveLength(2);
    const details = await Promise.all(today.map((row) => client().getCall(row.uid!)));
    expect(details.filter((row) => typeof (row.voicemail as Row).transcript === "string")).toHaveLength(1);
  });
});
