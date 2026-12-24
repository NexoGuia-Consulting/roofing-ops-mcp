import { describe, expect, it, vi } from "vitest";
import { PodiumClient } from "../src/podium/client.js";
import { d1DraftStore } from "../src/podium/draft-store.js";
import { MissingResourceError, PodiumApiError, safePodiumErrorMessage } from "../src/podium/errors.js";
import { PodiumTokenManager, PodiumTokenStore, type KvLike } from "../src/podium/tokens.js";
import { MemoryDraftDb } from "./support/memory-drafts.js";

const KEY = "unit-test-podium-token-key-0123456789abcdef";
const LOCATION = "11111111-1111-4111-8111-111111111111";
const CONVERSATION = "22222222-2222-4222-8222-222222222222";
const OTHER = "99999999-9999-4999-8999-999999999999";
const OTHER_CONVERSATION = "33333333-3333-4333-8333-333333333333";
const CALL = "call-1";
const CONTACT = "c1";
const USER = "user-1";
const MESSAGE = "m1";
const VOICEMAIL = "vm-1";
const PHONE = "+15555550100";
const SECRET = "private provider text";

class MemoryKv implements KvLike {
  map = new Map<string, string>();
  async get(key: string) { return this.map.get(key) ?? null; }
  async put(key: string, value: string) { this.map.set(key, value); }
  async delete(key: string) { this.map.delete(key); }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const missing = () => json({ code: "resource_not_found" }, 404);
const instant = async (_ms: number) => undefined;

async function client(fetchMock: typeof fetch, drafts?: ReturnType<typeof d1DraftStore>) {
  const store = new PodiumTokenStore(new MemoryKv(), KEY);
  await store.save({ access_token: "access-1", refresh_token: "refresh-1", expires_at: Date.now() + 3_600_000, connected_by: "admin@summit-roofing.example", connected_at: "2026-11-04T00:00:00.000Z" });
  return new PodiumClient({
    tokens: new PodiumTokenManager(store, { clientId: "id", clientSecret: "secret", redirectUri: "https://mcp.example/podium/callback", timeoutMs: 1_000 }, fetchMock, undefined, instant),
    store, fetchImplementation: fetchMock, timeoutMs: 1_000, maxResponseBytes: 65_536, retry: { sleep: instant }, drafts,
    actorEmail: "ops@summit-roofing.example",
  });
}

const location = { uid: LOCATION, name: "Summit office", archived: false };
const user = { uid: USER, firstName: "Ana", lastName: "B", role: "Office", archived: false };
const contact = { uid: CONTACT, name: "Ana B", channels: [{ type: "phone", identifier: PHONE }] };
const recent = new Date(Date.now() - 3_600_000).toISOString();
const conversation = { uid: CONVERSATION, contactName: "Ana B", channel: { type: "phone", identifier: PHONE }, closed: false, locationUid: LOCATION, lastItemAt: recent, assignedUserUid: null, assigneeUids: [] };
const message = { uid: MESSAGE, body: "Hello", createdAt: recent, items: [{ type: "message", sourceType: "inbound" }] };
const call = { uid: CALL, status: "missed_call", direction: "inbound", hasVoicemail: true, customerPhoneNumber: PHONE };
const voicemail = { uid: VOICEMAIL, durationSeconds: 20, transcript: "Please call me back" };

const listBody = (row: Record<string, unknown>, metadata: Record<string, unknown> = { nextCursor: null }) => ({ data: [{ ...row, secretField: SECRET }], metadata });
const recordBody = (row: Record<string, unknown>) => ({ data: { ...row, secretField: SECRET }, metadata: {} });

type Kind = "list" | "record" | "messages" | "voicemail" | "unanswered-list" | "unanswered-messages" | "recipient" | "only-location";

interface ReadCase {
  name: string;
  kind: Kind;
  valid: () => Record<string, unknown>;
  row: Record<string, unknown>;
  run: (podium: PodiumClient) => Promise<unknown>;
  fetchFor: (answer: Response) => ReturnType<typeof vi.fn<typeof fetch>>;
}

const pathOf = (input: string | URL | Request) => new URL(String(input)).pathname;

function fetchAlways(answer: () => Response) {
  return vi.fn<typeof fetch>().mockImplementation(async () => answer());
}

function fetchByPath(routes: Record<string, () => Response>, fallback?: () => Response) {
  return vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const path = pathOf(input);
    if (routes[path]) return routes[path]!();
    const prefix = Object.keys(routes).find((key) => key.endsWith("/") && path.startsWith(key));
    if (prefix) return routes[prefix]!();
    if (fallback) return fallback();
    throw new Error(`unexpected path ${path}`);
  });
}

const READS: ReadCase[] = [
  {
    name: "listLocations", kind: "list", row: location, valid: () => listBody(location),
    run: (podium) => podium.listLocations({}),
    fetchFor: (answer) => fetchAlways(() => answer),
  },
  {
    name: "listUsers", kind: "list", row: user, valid: () => listBody(user),
    run: (podium) => podium.listUsers({}),
    fetchFor: (answer) => fetchAlways(() => answer),
  },
  {
    name: "listContacts", kind: "list", row: contact, valid: () => listBody(contact),
    run: (podium) => podium.listContacts({}),
    fetchFor: (answer) => fetchAlways(() => answer),
  },
  {
    name: "listConversations", kind: "list", row: conversation, valid: () => listBody(conversation),
    run: (podium) => podium.listConversations({}),
    fetchFor: (answer) => fetchAlways(() => answer),
  },
  {
    name: "listCalls", kind: "list", row: call, valid: () => listBody(call),
    run: (podium) => podium.listCalls({}),
    fetchFor: (answer) => fetchAlways(() => answer),
  },
  {
    name: "getContact", kind: "record", row: contact, valid: () => recordBody(contact),
    run: (podium) => podium.getContact(PHONE),
    fetchFor: (answer) => fetchAlways(() => answer),
  },
  {
    name: "getConversation", kind: "record", row: conversation, valid: () => recordBody(conversation),
    run: (podium) => podium.getConversation({ uid: CONVERSATION }),
    fetchFor: (answer) => fetchByPath({
      [`/v4/conversations/${CONVERSATION}/messages`]: () => json({ data: [message], metadata: { nextCursor: null } }),
      [`/v4/conversations/${CONVERSATION}`]: () => answer,
    }),
  },
  {
    name: "getConversation messages", kind: "messages", row: message, valid: () => listBody(message),
    run: (podium) => podium.getConversation({ uid: CONVERSATION }),
    fetchFor: (answer) => fetchByPath({
      [`/v4/conversations/${CONVERSATION}/messages`]: () => answer,
      [`/v4/conversations/${CONVERSATION}`]: () => json(recordBody(conversation)),
    }),
  },
  {
    name: "send draft conversation recipient", kind: "recipient", row: conversation, valid: () => recordBody(conversation),
    run: async (podium) => podium.sendMessage({ conversation_uid: CONVERSATION, body: "Hello" }),
    fetchFor: (answer) => fetchByPath({
      [`/v4/conversations/${CONVERSATION}`]: () => answer,
      [`/v4/contacts/${encodeURIComponent(PHONE)}`]: () => missing(),
    }),
  },
  {
    name: "getCall", kind: "record", row: { ...call, hasVoicemail: false }, valid: () => recordBody({ ...call, hasVoicemail: false }),
    run: (podium) => podium.getCall(CALL),
    fetchFor: (answer) => fetchAlways(() => answer),
  },
  {
    name: "getCall voicemail", kind: "voicemail", row: voicemail, valid: () => recordBody(voicemail),
    run: (podium) => podium.getCall(CALL),
    fetchFor: (answer) => fetchByPath({
      [`/v4/calls/${CALL}/voicemail`]: () => answer,
      [`/v4/calls/${CALL}`]: () => json(recordBody(call)),
    }),
  },
  {
    name: "onlyLocation", kind: "only-location", row: location, valid: () => listBody(location),
    run: async (podium) => podium.sendMessage({ channel_type: "phone", to: PHONE, body: "Hello" }),
    fetchFor: (answer) => fetchByPath({
      "/v4/locations": () => answer,
      [`/v4/contacts/${encodeURIComponent(PHONE)}`]: () => json(recordBody(contact)),
    }),
  },
  {
    name: "unanswered conversation list", kind: "unanswered-list", row: conversation, valid: () => listBody(conversation),
    run: (podium) => podium.unansweredConversations({}),
    fetchFor: (answer) => fetchByPath({
      "/v4/conversations": () => answer,
    }, () => json({ data: [message], metadata: { nextCursor: null } })),
  },
  {
    name: "unanswered messages", kind: "unanswered-messages", row: message, valid: () => listBody(message),
    run: (podium) => podium.unansweredConversations({}),
    fetchFor: (answer) => fetchByPath({
      [`/v4/conversations/${CONVERSATION}/messages`]: () => answer,
      [`/v4/conversations/${OTHER_CONVERSATION}/messages`]: () => json({ data: [message], metadata: { nextCursor: null } }),
      "/v4/conversations": () => json({ data: [conversation, { ...conversation, uid: OTHER_CONVERSATION }], metadata: { nextCursor: null } }),
    }),
  },
];

type BadAnswer = { name: string; listsOnly?: boolean; unansweredListRow?: boolean; response: (valid: Record<string, unknown>, row: Record<string, unknown>, kind: Kind) => Response };

const BAD: BadAnswer[] = [
  { name: "HTTP 206 with otherwise valid data", response: (valid) => json(valid, 206) },
  { name: "HTTP 204 with no body", response: () => new Response(null, { status: 204 }) },
  { name: "HTTP 200 with an empty body", response: () => new Response("", { status: 200 }) },
  { name: "null data", response: (valid) => json({ ...valid, data: null }) },
  {
    name: "a malformed body of the wrong type",
    response: (_valid, row, kind) => json({ data: kind === "list" || kind === "messages" || kind === "unanswered-list" || kind === "unanswered-messages" || kind === "only-location" ? { ...row } : [{ ...row }], metadata: { nextCursor: null } }),
  },
  {
    name: "a row or record without a uid",
    unansweredListRow: true,
    response: (valid, _row, kind) => {
      const data = valid.data;
      if (Array.isArray(data)) {
        const copy = data.map((item) => {
          const row = { ...(item as Record<string, unknown>) };
          delete row.uid;
          return row;
        });
        return json({ ...valid, data: copy });
      }
      const row = { ...(data as Record<string, unknown>) };
      delete row.uid;
      return json({ ...valid, data: row });
    },
  },
  { name: "a malformed cursor", listsOnly: true, response: (valid) => json({ ...valid, metadata: { nextCursor: 12 } }) },
];

function answersFor(read: ReadCase) {
  return BAD.filter((answer) => !answer.listsOnly || ["list", "messages", "unanswered-list", "unanswered-messages", "only-location"].includes(read.kind));
}

function withoutSecret(value: unknown) {
  expect(JSON.stringify(value)).not.toContain(SECRET);
}

async function outcome(read: ReadCase, response: Response) {
  const db = new MemoryDraftDb();
  const drafts = d1DraftStore(db, KEY, "ops@summit-roofing.example");
  const fetchMock = read.fetchFor(response);
  const podium = await client(fetchMock, drafts);
  const result = await read.run(podium).catch((caught) => caught);
  return { result, fetchMock, db };
}

describe("incomplete Podium reads", () => {
  it.each(READS.flatMap((read) => answersFor(read).map((answer) => [read.name, answer.name, read, answer] as const)))(
    "%s rejects or reports a section error for %s",
    async (_readName, _answerName, read, answer) => {
      const { result, fetchMock, db } = await outcome(read, answer.response(read.valid(), read.row, read.kind));
      withoutSecret(result instanceof Error ? safePodiumErrorMessage(result) : result);

      if (read.kind === "messages") {
        expect(result).toMatchObject({ conversation: { uid: CONVERSATION }, messages: { status: "error" } });
        return;
      }
      if (read.kind === "voicemail") {
        expect(result).toMatchObject({ call: { uid: CALL }, voicemail: { status: "error", error: "Voicemail could not be read." } });
        return;
      }
      if (read.kind === "unanswered-messages") {
        expect(result).toMatchObject({
          complete: false,
          waiting: [expect.objectContaining({ conversation_uid: OTHER_CONVERSATION })],
          could_not_check: [expect.objectContaining({ conversation_uid: CONVERSATION, reason: "read_failed" })],
        });
        expect(JSON.stringify(result)).not.toMatch(/nobody/i);
        return;
      }
      if (read.kind === "unanswered-list" && answer.unansweredListRow) {
        expect(result).toMatchObject({ complete: false, could_not_check: [expect.objectContaining({ reason: "unreadable_row" })] });
        return;
      }

      expect(result).toBeInstanceOf(PodiumApiError);
      expect(result).not.toBeInstanceOf(MissingResourceError);
      const text = safePodiumErrorMessage(result);
      expect(text).not.toMatch(/not found|nobody is waiting/i);
      if (read.kind === "recipient") {
        if (answer.name === "a row or record without a uid") {
          expect(text).toMatch(/Nothing was saved or sent\./);
        } else {
          expect(text).toMatch(/^The Podium conversation could not be read, so the recipient could not be checked\. Nothing was saved or sent\./);
        }
        expect(db.rows.size).toBe(0);
        expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit | undefined)?.method !== "POST")).toBe(true);
      }
      if (read.kind === "only-location") {
        expect(text).toMatch(/^The Podium locations could not be read, so the sending location is not known\. Nothing was saved or sent\./);
        expect(db.rows.size).toBe(0);
      }
      if (read.kind === "unanswered-list") {
        expect(JSON.stringify(result)).not.toMatch(/nobody/i);
      }
      if (read.name === "getConversation") {
        expect(fetchMock.mock.calls.map(([url]) => pathOf(url as string)).some((path) => path.endsWith("/messages"))).toBe(false);
      }
      expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(read.kind === "record" && read.name === "getConversation" ? 1 : 4);
    },
  );

  it.each(["getConversation", "getCall"] as const)("%s refuses a record for another uid", async (name) => {
    const read = READS.find((entry) => entry.name === name)!;
    const other = name === "getConversation" ? { ...conversation, uid: OTHER } : { ...call, uid: OTHER, hasVoicemail: false };
    const { result, fetchMock } = await outcome(read, json(recordBody(other)));
    expect(result).toBeInstanceOf(PodiumApiError);
    expect(safePodiumErrorMessage(result)).not.toContain(OTHER);
    if (name === "getConversation") {
      expect(fetchMock.mock.calls.map(([url]) => pathOf(url as string)).some((path) => path.endsWith("/messages"))).toBe(false);
    }
  });

  it("saves no draft and sends no POST when the conversation recipient read is incomplete", async () => {
    const read = READS.find((entry) => entry.kind === "recipient")!;
    const { result, fetchMock, db } = await outcome(read, json(read.valid(), 206));
    expect(result).toBeInstanceOf(PodiumApiError);
    expect(safePodiumErrorMessage(result)).toMatch(/could not be read, so the recipient could not be checked\. Nothing was saved or sent\./);
    expect(db.rows.size).toBe(0);
    expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit | undefined)?.method !== "POST")).toBe(true);
  });

  it("rejects a 206 empty unanswered conversation list and never says that nobody is waiting", async () => {
    const fetchMock = fetchAlways(() => json({ data: [], metadata: { nextCursor: null } }, 206));
    const error = await (await client(fetchMock)).unansweredConversations({}).catch((caught) => caught);
    expect(error).toBeInstanceOf(PodiumApiError);
    expect(safePodiumErrorMessage(error)).not.toMatch(/nobody/i);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("marks a 206 unanswered messages page as read_failed and incomplete", async () => {
    const fetchMock = fetchByPath({
      [`/v4/conversations/${CONVERSATION}/messages`]: () => json({ data: [message], metadata: { nextCursor: null } }, 206),
      [`/v4/conversations/${OTHER_CONVERSATION}/messages`]: () => json({ data: [message], metadata: { nextCursor: null } }),
      "/v4/conversations": () => json({ data: [conversation, { ...conversation, uid: OTHER_CONVERSATION }], metadata: { nextCursor: null } }),
    });
    const result = await (await client(fetchMock)).unansweredConversations({});
    expect(result.complete).toBe(false);
    expect(result.could_not_check).toEqual([expect.objectContaining({ conversation_uid: CONVERSATION, reason: "read_failed" })]);
    expect(result.waiting).toEqual([expect.objectContaining({ conversation_uid: OTHER_CONVERSATION })]);
  });

  it.each([
    ["listLocations", (podium: PodiumClient) => podium.listLocations({})],
    ["listUsers", (podium: PodiumClient) => podium.listUsers({})],
    ["listContacts", (podium: PodiumClient) => podium.listContacts({})],
    ["listConversations", (podium: PodiumClient) => podium.listConversations({})],
    ["listCalls", (podium: PodiumClient) => podium.listCalls({})],
  ] as const)("%s keeps a valid empty last page complete", async (_name, run) => {
    const result = await run(await client(fetchAlways(() => json({ data: [], metadata: { nextCursor: null } }))));
    expect(result).toMatchObject({ count: 0, incomplete: false, next_cursor: null, results: [] });
  });

  it.each([
    ["listLocations", (podium: PodiumClient) => podium.listLocations({})],
    ["listUsers", (podium: PodiumClient) => podium.listUsers({})],
    ["listContacts", (podium: PodiumClient) => podium.listContacts({})],
    ["listConversations", (podium: PodiumClient) => podium.listConversations({})],
    ["listCalls", (podium: PodiumClient) => podium.listCalls({})],
  ] as const)("%s keeps a cursor on an empty page", async (_name, run) => {
    const result = await run(await client(fetchAlways(() => json({ data: [], metadata: { nextCursor: "more" } }))));
    expect(result).toMatchObject({ count: 0, incomplete: true, next_cursor: "more", results: [] });
  });

  it.each(["page", 1, ["more"]])("fails conversation messages whose metadata is %j", async (metadata) => {
    const podium = await client(fetchByPath({
      [`/v4/conversations/${CONVERSATION}/messages`]: () => json({ data: [message], metadata }),
      [`/v4/conversations/${CONVERSATION}`]: () => json(recordBody(conversation)),
    }));
    const result = await podium.getConversation({ uid: CONVERSATION });
    expect(result.messages).toMatchObject({ status: "error", error: "Podium returned an invalid list response." });
  });

  it("reads a valid record of each kind", async () => {
    const locations = await (await client(fetchAlways(() => json(listBody(location))))).listLocations({});
    expect(locations).toMatchObject({ count: 1, results: [{ uid: LOCATION }] });
    const users = await (await client(fetchAlways(() => json(listBody(user))))).listUsers({});
    expect(users).toMatchObject({ count: 1, results: [{ uid: USER }] });
    const contacts = await (await client(fetchAlways(() => json(listBody(contact))))).listContacts({});
    expect(contacts).toMatchObject({ count: 1, results: [{ uid: CONTACT }] });
    const conversations = await (await client(fetchAlways(() => json(listBody(conversation))))).listConversations({});
    expect(conversations).toMatchObject({ count: 1, results: [{ uid: CONVERSATION }] });
    const calls = await (await client(fetchAlways(() => json(listBody(call))))).listCalls({});
    expect(calls).toMatchObject({ count: 1, results: [{ uid: CALL }] });
    const oneContact = await (await client(fetchAlways(() => json(recordBody(contact))))).getContact(PHONE);
    expect(oneContact.contact.uid).toBe(CONTACT);
    const oneConversation = await (await client(fetchByPath({
      [`/v4/conversations/${CONVERSATION}/messages`]: () => json({ data: [message], metadata: { nextCursor: null } }),
      [`/v4/conversations/${CONVERSATION}`]: () => json(recordBody(conversation)),
    }))).getConversation({ uid: CONVERSATION.toUpperCase() });
    expect(oneConversation.conversation.uid).toBe(CONVERSATION);
    expect(oneConversation.messages).toMatchObject({ count: 1, results: [{ uid: MESSAGE }] });
    const oneCall = await (await client(fetchByPath({
      [`/v4/calls/${CALL}/voicemail`]: () => json(recordBody({ ...voicemail, transcript: null })),
      [`/v4/calls/${CALL}`]: () => json(recordBody(call)),
    }))).getCall(CALL);
    expect(oneCall.call.uid).toBe(CALL);
    expect(oneCall.voicemail).toMatchObject({ uid: VOICEMAIL, transcript: null });
  });

  it.each([
    ["getContact", async (podium: PodiumClient) => podium.getContact(PHONE), fetchAlways(missing)],
    ["getConversation", async (podium: PodiumClient) => podium.getConversation({ uid: CONVERSATION }), fetchAlways(missing)],
    ["getCall", async (podium: PodiumClient) => podium.getCall(CALL), fetchAlways(missing)],
  ] as const)("%s keeps resource_not_found as a missing record", async (_name, run, fetchMock) => {
    const error = await run(await client(fetchMock)).catch((caught) => caught);
    expect(error).toBeInstanceOf(MissingResourceError);
  });

  it("keeps a missing voicemail as null", async () => {
    const result = await (await client(fetchByPath({
      [`/v4/calls/${CALL}/voicemail`]: missing,
      [`/v4/calls/${CALL}`]: () => json(recordBody(call)),
    }))).getCall(CALL);
    expect(result.voicemail).toBeNull();
  });

  it("keeps a missing conversation as not found on a send draft", async () => {
    const db = new MemoryDraftDb();
    const drafts = d1DraftStore(db, KEY, "ops@summit-roofing.example");
    const error = await (await client(fetchAlways(missing), drafts)).sendMessage({ conversation_uid: CONVERSATION, body: "Hello" }).catch((caught) => caught);
    expect(safePodiumErrorMessage(error)).toBe("No Podium conversation with this conversation_uid was found. Nothing was saved or sent.");
    expect(db.rows.size).toBe(0);
  });

  it("does not retry HTTP 206 or 204", async () => {
    for (const answer of [() => json(listBody(location), 206), () => new Response(null, { status: 204 })]) {
      const fetchMock = fetchAlways(answer);
      await expect((await client(fetchMock)).listLocations({})).rejects.toBeInstanceOf(PodiumApiError);
      expect(fetchMock).toHaveBeenCalledOnce();
    }
  });
});
