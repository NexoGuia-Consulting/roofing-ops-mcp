import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { findJobNimbusCustomer, usDigits } from "../src/jobnimbus/customer-lookup.js";
import { PodiumClient } from "../src/podium/client.js";
import { customer360 } from "../src/podium/customer-360.js";
import { PodiumTokenManager, PodiumTokenStore, type KvLike } from "../src/podium/tokens.js";

const KEY = "customer-360-test-key-0123456789abcdef";
const CONVERSATION = "22222222-2222-4222-8222-222222222222";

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

async function clients(jnFetch: typeof fetch, podiumFetch: typeof fetch) {
  const store = new PodiumTokenStore(new MemoryKv(), KEY);
  await store.save({ access_token: "a", refresh_token: "r", expires_at: Date.now() + 3600_000, connected_by: "x", connected_at: "y" });
  const podium = new PodiumClient({
    tokens: new PodiumTokenManager(store, { clientId: "c", clientSecret: "s", redirectUri: "https://x/podium/callback", timeoutMs: 1_000 }, podiumFetch),
    store, fetchImplementation: podiumFetch, timeoutMs: 1_000, maxResponseBytes: 65_536,
  });
  return { jobnimbus: new JobNimbusClient(config, jnFetch), podium };
}

const filterOf = (fetchMock: ReturnType<typeof vi.fn>, index: number) => {
  const url = new URL(String((fetchMock.mock.calls[index] as [URL | string])[0]));
  return { url, filter: JSON.parse(url.searchParams.get("filter") ?? "{}") };
};

describe("ops_customer_360", () => {
  it("normalizes US numbers to 10 digits", () => {
    expect(usDigits("+1 (555) 555-0146")).toBe("5555550146");
    expect(usDigits("555.555.0146")).toBe("5555550146");
    expect(usDigits("0146")).toBeNull();
    expect(usDigits("")).toBeNull();
  });

  it("joins exact JobNimbus contacts and jobs with the Podium contact and its latest messages", async () => {
    const jnFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ count: 2, results: [
        { jnid: "c1", display_name: "Nora Lindqvist", mobile_phone: "5555550146", email: "nora@example.com", status_name: "Active" },
        { jnid: "c2", display_name: "Other", home_phone: "5555550140" },
      ] }))
      .mockResolvedValueOnce(json({ count: 1, results: [{ jnid: "j1", number: "9104", name: "Lindqvist Roof", status_name: "Job Scheduled", primary: { id: "c1" }, date_updated: 1793700000 }] }));
    const podiumFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: "p1", name: "Nora", channels: [{ type: "phone", identifier: "+15555550146" }], conversations: [{ uid: CONVERSATION }] }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION, contactName: "Nora" }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: [{ uid: "m1", body: "When do you install?" }], metadata: {} }));
    const { jobnimbus, podium } = await clients(jnFetch, podiumFetch);

    const result = await customer360({ phone: "(555) 555-0146" }, jobnimbus, podium);

    const contactQuery = filterOf(jnFetch, 0);
    expect(contactQuery.url.pathname).toBe("/api1/contacts");
    expect(JSON.stringify(contactQuery.filter)).toContain("5555550146");
    expect(JSON.stringify(contactQuery.filter)).toContain("mobile_phone");
    expect(JSON.stringify(filterOf(jnFetch, 1).filter)).toContain("\"primary.id\":[\"c1\"]");
    expect(result.jobnimbus).toMatchObject({ status: "ok", dropped_non_exact: 1, contacts: [{ jnid: "c1", matched_on: ["phone"] }], jobs: { status: "ok", results: [{ jnid: "j1", number: "9104", status: "Job Scheduled" }] } });
    // Job dates in office time, like every other tool; no UTC ISO date.
    const job = (result.jobnimbus as { jobs: { results: Record<string, unknown>[] } }).jobs.results[0]!;
    expect(job.date_updated_local).toBe("2026-11-03 05:00 EST");
    expect(job).not.toHaveProperty("date_updated");
    expect(JSON.stringify(result.jobnimbus)).not.toContain("2026-11-03T10:00:00");
    expect(String((podiumFetch.mock.calls[0] as [string])[0])).toContain("/v4/contacts/%2B15555550146");
    expect(result.podium.contact).toMatchObject({ status: "ok", data: { uid: "p1" } });
    expect(result.podium.latest_conversation).toMatchObject({ status: "ok", data: { messages: { results: [{ body: "When do you install?" }] } } });
  });

  it("says how many messages of the page were left out instead of returning a cursor that skips them", async () => {
    const jnFetch = vi.fn<typeof fetch>().mockResolvedValue(json({ count: 0, results: [] }));
    const eight = Array.from({ length: 8 }, (_, index) => ({ uid: `m${index + 1}`, body: `message ${index + 1}` }));
    const podiumFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: "p1", name: "Nora", channels: [], conversations: [{ uid: CONVERSATION }] }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: eight, metadata: { nextCursor: "older-1" } }));
    const { jobnimbus, podium } = await clients(jnFetch, podiumFetch);

    const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);

    const messagesUrl = new URL(String((podiumFetch.mock.calls[2] as [string])[0]));
    expect(messagesUrl.searchParams.has("limit")).toBe(false);
    expect(podiumFetch).toHaveBeenCalledTimes(3);
    expect(result.podium.latest_conversation).toMatchObject({
      status: "ok",
      data: { messages: { count: 5, hidden_in_page: 3, next_cursor: null, incomplete: true, next_step: expect.stringMatching(/podium_get_conversation with message_limit=50/) } },
    });
  });

  it("reports not_found and errors per section instead of failing the whole lookup", async () => {
    const jnFetch = vi.fn<typeof fetch>().mockResolvedValue(json({ count: 0, results: [] }));
    const podiumFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ code: "resource_not_found" }, 404))
      .mockResolvedValueOnce(json({ code: "internal_server_error" }, 500));
    const { jobnimbus, podium } = await clients(jnFetch, podiumFetch);
    const result = await customer360({ phone: "5555550146", email: "Nora@Example.com" }, jobnimbus, podium);
    expect(result.jobnimbus).toMatchObject({ status: "not_found" });
    expect(result.podium.contact).toMatchObject({ status: "error" });
    expect(String((podiumFetch.mock.calls[1] as [string])[0])).toContain("nora%40example.com");
    expect(result.podium.latest_conversation).toMatchObject({ status: "skipped" });

    const failingJn = vi.fn<typeof fetch>().mockResolvedValue(json({}, 403));
    const both = await clients(failingJn, vi.fn<typeof fetch>().mockResolvedValue(json({ code: "resource_not_found" }, 404)));
    const partial = await customer360({ email: "nora@example.com" }, both.jobnimbus, both.podium);
    expect(partial.jobnimbus).toMatchObject({ status: "error" });
    expect(partial.podium.contact).toMatchObject({ status: "not_found" });
  });

  it.each([
    ["route_not_found", () => json({ code: "route_not_found" }, 404)],
    ["a non-JSON body", () => new Response("not json", { status: 404 })],
    ["resource_not_found with record data", () => json({ code: "resource_not_found", data: { uid: "p1" } }, 404)],
  ] as const)("reports an ambiguous Podium 404 (%s) as a section error, not not_found", async (_case, answer) => {
    const jnFetch = vi.fn<typeof fetch>().mockResolvedValue(json({ count: 0, results: [] }));
    const { jobnimbus, podium } = await clients(jnFetch, vi.fn<typeof fetch>().mockImplementation(async () => answer()));
    const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);
    expect(result.podium.contact).toMatchObject({ status: "error" });
    expect(JSON.stringify(result.podium.contact)).not.toMatch(/did not find|does not exist/i);
  });

  it("reports an error when the phone lookup is ambiguous and the email is missing", async () => {
    const jnFetch = vi.fn<typeof fetch>().mockResolvedValue(json({ count: 0, results: [] }));
    const podiumFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ code: "route_not_found" }, 404))
      .mockResolvedValueOnce(json({ code: "resource_not_found" }, 404));
    const { jobnimbus, podium } = await clients(jnFetch, podiumFetch);
    const result = await customer360({ phone: "5555550146", email: "nora@example.com" }, jobnimbus, podium);
    expect(result.podium.contact).toMatchObject({ status: "error" });
  });

  it("reports not_found when both the phone and the email are missing", async () => {
    const jnFetch = vi.fn<typeof fetch>().mockResolvedValue(json({ count: 0, results: [] }));
    const { jobnimbus, podium } = await clients(jnFetch, vi.fn<typeof fetch>().mockImplementation(async () => json({ code: "resource_not_found" }, 404)));
    const result = await customer360({ phone: "5555550146", email: "nora@example.com" }, jobnimbus, podium);
    expect(result.podium.contact).toEqual({ status: "not_found" });
  });

  it("reports a token renewal 404 as a section error, not not_found", async () => {
    const store = new PodiumTokenStore(new MemoryKv(), KEY);
    await store.save({ access_token: "a", refresh_token: "r", expires_at: Date.now() - 1, connected_by: "x", connected_at: "y" });
    const podiumFetch = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).includes("/oauth/token")
      ? json({ code: "resource_not_found" }, 404)
      : json({ data: { uid: "p1" }, metadata: {} }));
    const podium = new PodiumClient({
      tokens: new PodiumTokenManager(store, { clientId: "c", clientSecret: "s", redirectUri: "https://x/podium/callback", timeoutMs: 1_000 }, podiumFetch),
      store, fetchImplementation: podiumFetch, timeoutMs: 1_000, maxResponseBytes: 65_536,
    });
    const jobnimbus = new JobNimbusClient(config, vi.fn<typeof fetch>().mockResolvedValue(json({ count: 0, results: [] })));
    const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);
    expect(result.podium.contact).toMatchObject({ status: "error" });
    expect(JSON.stringify(result.podium.contact)).not.toMatch(/did not find|does not exist/i);
  });

  it("reports a 200 without a contact record as a section error", async () => {
    const jnFetch = vi.fn<typeof fetch>().mockResolvedValue(json({ count: 0, results: [] }));
    const { jobnimbus, podium } = await clients(jnFetch, vi.fn<typeof fetch>().mockResolvedValue(json({ data: { name: "Nora", channels: [] }, metadata: {} })));
    const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);
    expect(result.podium.contact).toMatchObject({ status: "error", error: expect.stringMatching(/no contact record/) });
  });

  it("reports an incomplete Podium contact read as a section error, not not_found", async () => {
    const jnFetch = vi.fn<typeof fetch>().mockResolvedValue(json({ count: 0, results: [] }));
    const podiumFetch = vi.fn<typeof fetch>().mockResolvedValue(json({ data: { uid: "p1", name: "Nora", channels: [{ type: "phone", identifier: "+15555550146" }], conversations: [{ uid: CONVERSATION }] }, metadata: {} }, 206));
    const { jobnimbus, podium } = await clients(jnFetch, podiumFetch);
    const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);
    expect(result.podium.contact).toMatchObject({ status: "error" });
    expect(result.podium.contact).not.toMatchObject({ status: "not_found" });
    expect(result.podium.latest_conversation).toMatchObject({ status: "skipped" });
  });

  it("reports an incomplete Podium conversation read as a section error", async () => {
    const jnFetch = vi.fn<typeof fetch>().mockResolvedValue(json({ count: 0, results: [] }));
    const podiumFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: "p1", name: "Nora", channels: [{ type: "phone", identifier: "+15555550146" }], conversations: [{ uid: CONVERSATION }] }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION, contactName: "Nora" }, metadata: {} }, 206));
    const { jobnimbus, podium } = await clients(jnFetch, podiumFetch);
    const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);
    expect(result.podium.contact).toMatchObject({ status: "ok" });
    expect(result.podium.latest_conversation).toMatchObject({ status: "error" });
    expect(result.podium.latest_conversation).not.toMatchObject({ status: "not_found" });
  });

  it("requires a phone or email", async () => {
    const { jobnimbus, podium } = await clients(vi.fn<typeof fetch>(), vi.fn<typeof fetch>());
    await expect(customer360({}, jobnimbus, podium)).rejects.toThrow(/phone or email/);
  });
});

describe("ops_customer_360 lead source", () => {
  // Invented records: two contacts share the phone (e.g. a property manager).
  const CONTACTS = { count: 2, results: [
    { jnid: "c1", display_name: "Nora Lindqvist", mobile_phone: "5555550146", source: 1, source_name: "Website" },
    { jnid: "c2", display_name: "Manager", work_phone: "5555550146", source: null, source_name: null },
  ] };
  const JOBS = { count: 5, results: [
    { jnid: "j1", name: "Own", primary: { id: "c2", type: "contact" }, source: 3, source_name: "Yard Sign" },
    { jnid: "j2", name: "From contact", primary: { id: "c1", type: "contact" } },
    { jnid: "j3", name: "Contact without source", primary: { id: "c2", type: "contact" } },
    { jnid: "j4", name: "Contact not in the answer", primary: { id: "c9", type: "contact" }, related: [{ id: "c1" }] },
    { jnid: "j5", name: "No contact primary", related: [{ id: "c1" }] },
  ] };
  const podiumMocks = () => vi.fn<typeof fetch>()
    .mockResolvedValueOnce(json({ data: { uid: "p1", name: "Nora", channels: [], conversations: [{ uid: CONVERSATION }] }, metadata: {} }))
    .mockResolvedValueOnce(json({ data: { uid: CONVERSATION, contactName: "Nora" }, metadata: {} }))
    .mockResolvedValueOnce(json({ data: [{ uid: "m1", body: "Hello" }], metadata: {} }));

  it("shows each contact's source and each job's own, else its matched contact's, with no extra request", async () => {
    const jnFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(json(CONTACTS)).mockResolvedValueOnce(json(JOBS));
    const podiumFetch = podiumMocks();
    const { jobnimbus, podium } = await clients(jnFetch, podiumFetch);
    const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);

    expect(jnFetch).toHaveBeenCalledTimes(2);
    expect(filterOf(jnFetch, 0).url.searchParams.get("fields")).toContain("source,source_name");
    expect(filterOf(jnFetch, 1).url.searchParams.get("fields")).toContain("source,source_name");
    const jn = result.jobnimbus as { contacts: Record<string, unknown>[]; jobs: { results: Record<string, unknown>[] } };
    expect(jn.contacts.map((c) => [c.jnid, c.lead_source])).toEqual([
      ["c1", { id: 1, name: "Website", from: "contact" }],
      ["c2", { id: null, name: null, from: "none" }],
    ]);
    expect(jn.contacts[0]).not.toHaveProperty("source");
    expect(jn.contacts[0]).not.toHaveProperty("source_name");
    expect(Object.fromEntries(jn.jobs.results.map((j) => [j.jnid, j.lead_source]))).toEqual({
      j1: { id: 3, name: "Yard Sign", from: "job" },
      j2: { id: 1, name: "Website", from: "contact" },
      j3: { id: null, name: null, from: "none" },
      // Its primary contact was not read here: unknown, never "none".
      j4: { id: null, name: null, from: "unresolved" },
      j5: { id: null, name: null, from: "none" },
    });
    // Podium sections are unchanged.
    expect(podiumFetch).toHaveBeenCalledTimes(3);
    expect(result.podium.contact).toMatchObject({ status: "ok", data: { uid: "p1" } });
    expect(result.podium.latest_conversation).toMatchObject({ status: "ok", data: { messages: { results: [{ body: "Hello" }] } } });
    expect(JSON.stringify(result.podium)).not.toContain("lead_source");
  });

  it("adds no lead_source when the caller does not ask for it (the duplicate check of jobnimbus_create_contact)", async () => {
    const read = vi.fn(async (path: string) => (path.startsWith("contacts") ? CONTACTS : JOBS));
    const plain = await findJobNimbusCustomer({ phone: "5555550146" }, 100, read);
    expect(JSON.stringify(plain)).not.toContain("lead_source");
    const withSource = await findJobNimbusCustomer({ phone: "5555550146" }, 100, read, { withLeadSource: true });
    expect(withSource.contacts[0]).toMatchObject({ lead_source: { from: "contact", name: "Website" } });
  });

  describe("podium.jobnimbus_link", () => {
    const contactsWith = (jnid: string) => ({ count: 1, results: [{ jnid, display_name: "Nora Lindqvist", mobile_phone: "5555550146", source: 1, source_name: "Website" }] });
    const noJobs = { count: 0, results: [] };
    const podiumWith = (attributes: unknown[]) => vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: "p1", name: "Nora", channels: [], conversations: [{ uid: CONVERSATION }], attributes }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION, contactName: "Nora" }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: [{ uid: "m1", body: "Hello" }], metadata: {} }));

    it("points to a contact already in the answer with no extra request", async () => {
      const jnFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(json(contactsWith("c1abcd"))).mockResolvedValueOnce(json(noJobs));
      const podiumFetch = podiumWith([{ label: "JNID", value: "c1abcd" }]);
      const { jobnimbus, podium } = await clients(jnFetch, podiumFetch);
      const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);
      expect(jnFetch).toHaveBeenCalledTimes(2);
      // getConversation from customer360 adds no lead signal reads: contact, conversation, messages.
      expect(podiumFetch).toHaveBeenCalledTimes(3);
      expect(result.podium.jobnimbus_link).toEqual({ jnid: "c1abcd", in_this_answer: true });
      expect(result.podium.latest_conversation).not.toMatchObject({ data: { lead_signals: expect.anything() } });
      expect(JSON.stringify(result.podium.latest_conversation)).not.toContain("lead_signals");
    });

    it("reads a linked contact outside the answer once and adds its lead source and a note", async () => {
      const jnFetch = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(json(contactsWith("c1abcd")))
        .mockResolvedValueOnce(json(noJobs))
        .mockResolvedValueOnce(json({ jnid: "c9wxyz", is_active: true, source: 4, source_name: "Referral" }));
      const { jobnimbus, podium } = await clients(jnFetch, podiumWith([{ label: "JNID", value: "c9wxyz" }]));
      const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);
      expect(jnFetch).toHaveBeenCalledTimes(3);
      const url = new URL(String(jnFetch.mock.calls[2]![0]));
      expect(url.pathname).toBe("/api1/contacts/c9wxyz");
      expect(url.searchParams.get("fields")).toBe("jnid,is_active,source,source_name");
      expect(result.podium.jobnimbus_link).toEqual({
        jnid: "c9wxyz",
        in_this_answer: false,
        status: "linked",
        lead_source: { id: 4, name: "Referral", from: "contact" },
        app_url: "https://app.jobnimbus.com/contact/c9wxyz",
        note: "Podium links this customer to a JobNimbus contact that the phone or email search did not find; check the contact's phone and email in JobNimbus.",
      });
    });

    it("does not say the search missed the linked contact when the search was cut short", async () => {
      const cut = { count: 12, results: [{ jnid: "c1abcd", display_name: "Nora Lindqvist", mobile_phone: "5555550146" }] };
      const jnFetch = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(json(cut))
        .mockResolvedValueOnce(json(noJobs))
        .mockResolvedValueOnce(json({ jnid: "c9wxyz", is_active: true, source: 4, source_name: "Referral" }));
      const { jobnimbus, podium } = await clients(jnFetch, podiumWith([{ label: "JNID", value: "c9wxyz" }]));
      const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);
      expect(result.jobnimbus).toMatchObject({ contacts_incomplete: true });
      expect(result.podium.jobnimbus_link).toMatchObject({ jnid: "c9wxyz", in_this_answer: false, status: "linked", lead_source: { name: "Referral" } });
      expect(result.podium.jobnimbus_link!.note).not.toMatch(/did not find/);
      expect(result.podium.jobnimbus_link!.note).toMatch(/cut short/);
    });

    it("says the link is out of date when the linked contact is gone, and unknown when it cannot be read", async () => {
      const gone = vi.fn<typeof fetch>().mockResolvedValueOnce(json(contactsWith("c1abcd"))).mockResolvedValueOnce(json(noJobs)).mockResolvedValueOnce(json({ error: "missing" }, 404));
      const goneClients = await clients(gone, podiumWith([{ label: "JNID", value: "c9wxyz" }]));
      const goneResult = await customer360({ phone: "5555550146" }, goneClients.jobnimbus, goneClients.podium);
      expect(goneResult.podium.jobnimbus_link).toMatchObject({ jnid: "c9wxyz", in_this_answer: false, status: "not_found", lead_source: null, app_url: null });
      expect(goneResult.podium.jobnimbus_link!.note).toMatch(/does not exist or is inactive/);

      const failing = vi.fn<typeof fetch>().mockResolvedValueOnce(json(contactsWith("c1abcd"))).mockResolvedValueOnce(json(noJobs)).mockResolvedValue(json({ error: "down" }, 500));
      const failingClients = await clients(failing, podiumWith([{ label: "JNID", value: "c9wxyz" }]));
      const failingResult = await customer360({ phone: "5555550146" }, failingClients.jobnimbus, failingClients.podium);
      expect(failingResult.podium.jobnimbus_link).toMatchObject({ jnid: "c9wxyz", in_this_answer: false, status: "error", lead_source: null });
      expect(failingResult.podium.jobnimbus_link!.note).toMatch(/unknown, not none/);
    });

    it("finds a JNID past the 20 attributes the contact view keeps, and never returns the uncut attributes", async () => {
      const attributes = [...Array.from({ length: 20 }, (_, i) => ({ label: `Tag ${i}`, value: `v${i}` })), { label: "JNID", value: "c9wxyz" }];
      const jnFetch = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(json(contactsWith("c1abcd")))
        .mockResolvedValueOnce(json(noJobs))
        .mockResolvedValueOnce(json({ jnid: "c9wxyz", is_active: true, source: 4, source_name: "Referral" }));
      const { jobnimbus, podium } = await clients(jnFetch, podiumWith(attributes));
      const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);
      expect(result.podium.contact).toMatchObject({ status: "ok" });
      expect(result.podium.contact.status === "ok" ? result.podium.contact.data.attributes : []).toHaveLength(20);
      expect(result.podium.jobnimbus_link).toMatchObject({ jnid: "c9wxyz", in_this_answer: false, status: "linked" });
      expect(JSON.stringify(result)).not.toContain("linkAttributes");
      expect(JSON.stringify(result.podium.contact)).not.toContain("c9wxyz");
    });

    it("is null without a JNID attribute or without a Podium contact", async () => {
      const jnFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(json(contactsWith("c1abcd"))).mockResolvedValueOnce(json(noJobs));
      const { jobnimbus, podium } = await clients(jnFetch, podiumWith([{ label: "Customer type", value: "Retail" }]));
      const result = await customer360({ phone: "5555550146" }, jobnimbus, podium);
      expect(jnFetch).toHaveBeenCalledTimes(2);
      expect(result.podium.jobnimbus_link).toBeNull();

      const noContact = vi.fn<typeof fetch>().mockResolvedValue(json({ code: "resource_not_found" }, 404));
      const jn2 = vi.fn<typeof fetch>().mockResolvedValueOnce(json(contactsWith("c1abcd"))).mockResolvedValueOnce(json(noJobs));
      const second = await clients(jn2, noContact);
      const missing = await customer360({ phone: "5555550146" }, second.jobnimbus, second.podium);
      expect(missing.podium.contact).toEqual({ status: "not_found" });
      expect(missing.podium.jobnimbus_link).toBeNull();
      expect(jn2).toHaveBeenCalledTimes(2);
    });
  });
});
