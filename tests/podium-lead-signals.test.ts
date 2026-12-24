import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { PodiumClient } from "../src/podium/client.js";
import { jobnimbusJnidFromAttributes, LEAD_SIGNALS_NOTE, NOT_LINKED_NOTE, leadSignals } from "../src/podium/lead-signals.js";
import { PodiumTokenManager, PodiumTokenStore, type KvLike } from "../src/podium/tokens.js";
import { upstreamRequestCount, withRequestCounter } from "../src/request-count.js";

// Invented ids and data only.
const KEY = "lead-signals-test-key-0123456789abcdef";
const CONVERSATION = "44444444-4444-4444-8444-444444444444";
const JNID = "abc123def456ghi789jkl0m";
const PHONE = "+15555550142";
const EMAIL = "pat@example.com";
const NAME = "Pat Example";

class MemoryKv implements KvLike {
  map = new Map<string, string>();
  async get(key: string) { return this.map.get(key) ?? null; }
  async put(key: string, value: string) { this.map.set(key, value); }
  async delete(key: string) { this.map.delete(key); }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const config: AppConfig = {
  jobNimbusApiKey: "jn-key", jobNimbusBaseUrl: "https://app.jobnimbus.com/api1", requestTimeoutMs: 1_000, maxResponseBytes: 65_536, maxPageSize: 100,
  permissionProfile: "ops", allowedTools: [], allowlistOverride: false,
};

const instant = async () => undefined;

async function podiumClient(podiumFetch: typeof fetch) {
  const store = new PodiumTokenStore(new MemoryKv(), KEY);
  await store.save({ access_token: "a", refresh_token: "r", expires_at: Date.now() + 3600_000, connected_by: "x", connected_at: "y" });
  return new PodiumClient({
    tokens: new PodiumTokenManager(store, { clientId: "c", clientSecret: "s", redirectUri: "https://x/podium/callback", timeoutMs: 1_000 }, podiumFetch),
    store, fetchImplementation: podiumFetch, timeoutMs: 1_000, maxResponseBytes: 65_536, retry: { sleep: instant },
  });
}

const jobnimbusClient = (jnFetch: typeof fetch) => new JobNimbusClient(config, jnFetch, { sleep: instant });

const CONVERSATION_BODY = { data: { uid: CONVERSATION, contactName: NAME, channel: { type: "phone", identifier: PHONE }, createdAt: "2026-11-03T15:30:00Z" }, metadata: {} };
const MESSAGES_BODY = { data: [{ uid: "m1", body: "Can you look at my roof?", sourceType: "inbound" }], metadata: {} };
const podiumContact = (attributes: unknown[]) => ({ data: { uid: "pc1", name: NAME, channels: [{ type: "PHONE", identifier: PHONE }, { type: "EMAIL", identifier: EMAIL }], conversations: [{ uid: CONVERSATION }], attributes }, metadata: {} });

/** Podium answers by path: conversation, messages, contact (or the given contact response). */
function podiumFetchWith(contact: () => Response | Promise<Response>) {
  return vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === `/v4/conversations/${CONVERSATION}`) return json(CONVERSATION_BODY);
    if (path === `/v4/conversations/${CONVERSATION}/messages`) return json(MESSAGES_BODY);
    if (path === `/v4/contacts/${CONVERSATION}`) return contact();
    throw new Error(`unexpected Podium path ${path}`);
  });
}

async function baseline() {
  const podium = await podiumClient(podiumFetchWith(() => json(podiumContact([]))));
  return podium.getConversation({ uid: CONVERSATION, message_limit: 5 });
}

async function run(contact: () => Response | Promise<Response>, jn?: ReturnType<typeof vi.fn<typeof fetch>>) {
  const podiumFetch = podiumFetchWith(contact);
  const podium = await podiumClient(podiumFetch);
  const jobnimbus = jn ? jobnimbusClient(jn) : undefined;
  let requests = 0;
  const result = await withRequestCounter(async () => {
    const value = await podium.getConversation({ uid: CONVERSATION, message_limit: 5 }, { leadSignals: { jobnimbus } });
    requests = upstreamRequestCount();
    return value;
  });
  return { result, podiumFetch, requests };
}

/** conversation, messages and note are identical to the output without lead signals. */
async function sameAsBaseline(result: { conversation: unknown; messages: unknown; note: string }) {
  const before = await baseline();
  expect(result.conversation).toEqual(before.conversation);
  expect(result.messages).toEqual(before.messages);
  expect(result.note).toBe(before.note);
}

const noPersonalData = (section: unknown) => {
  const text = JSON.stringify(section);
  expect(text).not.toContain(PHONE);
  expect(text).not.toContain("5555550142");
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain(NAME);
};

describe("jobnimbusJnidFromAttributes", () => {
  it("reads the JNID attribute with an exact or loose label", () => {
    expect(jobnimbusJnidFromAttributes([{ label: "JNID", value: JNID }])).toBe(JNID);
    expect(jobnimbusJnidFromAttributes([{ label: "jnid", value: JNID }])).toBe(JNID);
    expect(jobnimbusJnidFromAttributes([{ label: " JNID ", value: JNID }])).toBe(JNID);
    expect(jobnimbusJnidFromAttributes([{ label: "J.N.I.D", value: ` ${JNID} ` }])).toBe(JNID);
    // Short and long shapes: 6 and 32 characters.
    expect(jobnimbusJnidFromAttributes([{ label: "JNID", value: "2abcde" }])).toBe("2abcde");
    expect(jobnimbusJnidFromAttributes([{ label: "JNID", value: "0123456789abcdef0123456789abcdef" }])).toBe("0123456789abcdef0123456789abcdef");
  });

  it("returns null for a missing attribute or a value of the wrong shape", () => {
    expect(jobnimbusJnidFromAttributes([])).toBeNull();
    expect(jobnimbusJnidFromAttributes(undefined)).toBeNull();
    expect(jobnimbusJnidFromAttributes([{ label: "Customer ID", value: JNID }])).toBeNull();
    expect(jobnimbusJnidFromAttributes([{ label: "JNID", value: "abc" }])).toBeNull();
    expect(jobnimbusJnidFromAttributes([{ label: "JNID", value: "has space inside" }])).toBeNull();
    expect(jobnimbusJnidFromAttributes([{ label: "JNID", value: "x".repeat(65) }])).toBeNull();
    expect(jobnimbusJnidFromAttributes([{ label: "JNID", value: 123456789 }])).toBeNull();
    expect(jobnimbusJnidFromAttributes([{ label: "JNID", value: null }])).toBeNull();
  });

  it("uses the first JNID attribute among several", () => {
    expect(jobnimbusJnidFromAttributes([{ label: "Tag", value: "other-value" }, { label: "JNID", value: JNID }, { label: "jnid", value: "second123" }])).toBe(JNID);
    expect(jobnimbusJnidFromAttributes([{ label: "JNID", value: "bad" }, { label: "jnid", value: "second123" }])).toBeNull();
  });
});

describe("podium_get_conversation lead_signals", () => {
  it("links the JobNimbus contact and its lead source, keeping conversation and messages unchanged", async () => {
    const jn = vi.fn<typeof fetch>(async () => json({ jnid: JNID, is_active: true, source: 1, source_name: "Website", display_name: NAME, mobile_phone: "5555550142" }));
    const { result, requests } = await run(() => json(podiumContact([{ label: "JNID", value: JNID }])), jn);
    const before = await baseline();
    expect(result.conversation).toEqual(before.conversation);
    expect(result.messages).toEqual(before.messages);
    expect(result.note).toBe(before.note);
    expect(before).not.toHaveProperty("lead_signals");

    const url = new URL(String(jn.mock.calls[0]![0]));
    expect(url.pathname).toBe(`/api1/contacts/${JNID}`);
    expect(url.searchParams.get("fields")).toBe("jnid,is_active,source,source_name");
    expect(result.lead_signals).toEqual({
      status: "ok",
      channel: "phone",
      first_contact_at: "2026-11-03T15:30:00Z",
      first_contact_at_local: "2026-11-03 10:30 EST",
      jobnimbus_contact: { status: "linked", jnid: JNID, app_url: `https://app.jobnimbus.com/contact/${JNID}`, lead_source: { id: 1, name: "Website", from: "contact" } },
      note: LEAD_SIGNALS_NOTE,
    });
    noPersonalData(result.lead_signals);
    expect(requests).toBe(4); // conversation, messages, then at most 2 more
  });

  it("says from none when the linked contact has no source", async () => {
    const jn = vi.fn<typeof fetch>(async () => json({ jnid: JNID, is_active: true, source: null }));
    const { result } = await run(() => json(podiumContact([{ label: "JNID", value: JNID }])), jn);
    await sameAsBaseline(result);
    expect(result.lead_signals).toMatchObject({ status: "ok", jobnimbus_contact: { status: "linked", lead_source: { id: null, name: null, from: "none" } } });
  });

  it("is not_linked without a JNID attribute and makes no JobNimbus request", async () => {
    const jn = vi.fn<typeof fetch>();
    const { result, requests } = await run(() => json(podiumContact([{ label: "Other", value: "x" }])), jn);
    await sameAsBaseline(result);
    expect(jn).not.toHaveBeenCalled();
    expect(requests).toBe(3);
    expect(result.lead_signals).toMatchObject({ status: "ok", jobnimbus_contact: { status: "not_linked", jnid: null, app_url: null, lead_source: null } });
    expect(result.lead_signals!.note).toBe(`${LEAD_SIGNALS_NOTE} ${NOT_LINKED_NOTE}`);
    noPersonalData(result.lead_signals);
  });

  it("is not_found only when JobNimbus answers 404 or the contact is inactive", async () => {
    for (const response of [() => json({ error: "not found" }, 404), () => json({ jnid: JNID, is_active: false })]) {
      const jn = vi.fn<typeof fetch>(async () => response());
      const { result } = await run(() => json(podiumContact([{ label: "JNID", value: JNID }])), jn);
      await sameAsBaseline(result);
      expect(jn).toHaveBeenCalledTimes(1);
      expect(result.lead_signals).toMatchObject({ status: "ok", jobnimbus_contact: { status: "not_found", jnid: JNID, app_url: null, lead_source: null } });
    }
  });

  it("is an error, not not_found, when JobNimbus returns another record or none", async () => {
    for (const body of [{ jnid: "someone-else", is_active: true }, { is_active: true }, {}]) {
      const jn = vi.fn<typeof fetch>(async () => json(body));
      const { result } = await run(() => json(podiumContact([{ label: "JNID", value: JNID }])), jn);
      await sameAsBaseline(result);
      expect(result.lead_signals).toMatchObject({ status: "partial", jobnimbus_contact: { status: "error", jnid: JNID, lead_source: null, error: "JobNimbus returned an invalid contact record." } });
      expect(result.lead_signals!.note).toMatch(/unknown, not no/);
    }
  });

  it("reports an incomplete Podium contact read as an error, not as no attributes", async () => {
    const jn = vi.fn<typeof fetch>();
    const { result } = await run(() => json(podiumContact([{ label: "JNID", value: JNID }]), 206), jn);
    await sameAsBaseline(result);
    expect(jn).not.toHaveBeenCalled();
    expect(result.lead_signals).toMatchObject({ status: "error", jobnimbus_contact: { status: "error", jnid: null } });
    expect(result.lead_signals!.jobnimbus_contact.status).not.toBe("not_linked");
  });

  it("keeps the conversation when the Podium contact read fails", async () => {
    const jn = vi.fn<typeof fetch>();
    const { result, requests } = await run(() => json({ code: "internal_server_error" }, 500), jn);
    const before = await baseline();
    expect(result.conversation).toEqual(before.conversation);
    expect(result.messages).toEqual(before.messages);
    expect(jn).not.toHaveBeenCalled();
    expect(result.lead_signals).toMatchObject({ status: "error", channel: "phone", first_contact_at: "2026-11-03T15:30:00Z", jobnimbus_contact: { status: "error", jnid: null } });
    expect(result.lead_signals!.error).toMatch(/500/);
    expect(requests).toBe(4); // the contact read and its one retry
  });

  it("is partial with the jnid when the JobNimbus read fails, never not_linked", async () => {
    const jn = vi.fn<typeof fetch>(async () => json({ error: "boom" }, 500));
    const { result } = await run(() => json(podiumContact([{ label: "JNID", value: JNID }])), jn);
    const before = await baseline();
    expect(result.conversation).toEqual(before.conversation);
    expect(result.messages).toEqual(before.messages);
    expect(result.lead_signals).toMatchObject({ status: "partial", jobnimbus_contact: { status: "error", jnid: JNID, lead_source: null } });
    expect(result.lead_signals!.jobnimbus_contact.error).toMatch(/HTTP 500/);
    expect(result.lead_signals!.note).toMatch(/unknown, not no/);
  });

  it("says JobNimbus is not connected when the server has no JobNimbus client", async () => {
    const { result, requests } = await run(() => json(podiumContact([{ label: "JNID", value: JNID }])));
    await sameAsBaseline(result);
    expect(requests).toBe(3);
    expect(result.lead_signals).toMatchObject({ status: "partial", jobnimbus_contact: { status: "error", jnid: JNID, error: "JobNimbus is not connected on this server" } });
  });

  it("builds the section with null dates when the conversation has none", () => {
    const section = leadSignals({ channel: { type: null }, created_at: null }, { ok: true, attributes: [] }, null);
    expect(section).toMatchObject({ status: "ok", channel: null, first_contact_at: null, first_contact_at_local: null });
  });

  it("reports an error, never not_linked, when contact attributes are not an array of records", async () => {
    const jn = vi.fn<typeof fetch>();
    const { result } = await run(() => json({ data: { uid: "pc1", name: NAME, attributes: "JNID" }, metadata: {} }), jn);
    expect(jn).not.toHaveBeenCalled();
    expect(result.lead_signals).toMatchObject({ status: "error", jobnimbus_contact: { status: "error", jnid: null } });
    expect(result.lead_signals!.jobnimbus_contact.status).not.toBe("not_linked");
  });

  it("finds the JobNimbus link past the 20 attributes the contact view keeps", async () => {
    const attributes = [...Array.from({ length: 20 }, (_, i) => ({ label: `Tag ${i}`, value: `v${i}` })), { label: "JNID", value: JNID }];
    const jn = vi.fn<typeof fetch>(async () => json({ jnid: JNID, is_active: true, source: 1, source_name: "Website" }));
    const { result } = await run(() => json(podiumContact(attributes)), jn);
    expect(result.lead_signals).toMatchObject({ status: "ok", jobnimbus_contact: { status: "linked", jnid: JNID } });
    expect((await (await podiumClient(podiumFetchWith(() => json(podiumContact(attributes))))).getContact(CONVERSATION)).contact.attributes).toHaveLength(20);
  });
});
