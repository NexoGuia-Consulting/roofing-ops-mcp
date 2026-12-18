import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import { sanitizeContact, sanitizeJob } from "../src/jobnimbus/sanitize.js";
import { countUpstreamRequest, withRequestCounter } from "../src/request-count.js";
import {
  effectiveJobSource, leadSourceLabel, leadSourceMatches, matchLeadSourceNames, ownLeadSource, primaryContactId,
  resolveContactSources, settingsSources, type LeadSource,
} from "../src/jobnimbus/lead-source.js";
import { SETTINGS } from "./support/settings-fixture.js";

// Invented data only.
type Row = Record<string, unknown>;
const contactRow = (jnid: string, name: string | null, id: number | null = name ? 7 : null) => ({ jnid, source: id, source_name: name });

/** A /contacts list provider honouring terms on jnid (or ignoring it), recording each asked chunk. */
function contactsProvider(rows: Row[], options: { ignoreFilter?: boolean; failChunk?: number; count?: (asked: string[]) => number } = {}) {
  const chunks: string[][] = [];
  const read = vi.fn(async (path: string) => {
    const url = new URL(`https://x/${path}`);
    if (url.pathname !== "/contacts") throw new Error(`unexpected ${path}`);
    expect(url.searchParams.get("fields")).toBe("jnid,source,source_name");
    const asked = JSON.parse(url.searchParams.get("filter")!).must[0].terms.jnid as string[];
    chunks.push(asked);
    if (options.failChunk === chunks.length) throw new Error("HTTP 500");
    const results = options.ignoreFilter ? rows : rows.filter((row) => asked.includes(row.jnid as string));
    return { count: options.count ? options.count(asked) : results.length, results };
  });
  return { read, chunks };
}

describe("lead source: a record's own source", () => {
  it("reads source and source_name, trimmed and bounded, with the record type as from", () => {
    expect(ownLeadSource({ source: 3, source_name: "  Yard Sign " }, "job")).toEqual({ id: 3, name: "Yard Sign", from: "job" });
    expect(ownLeadSource({ source: 3, source_name: "x".repeat(200) }, "contact").name).toHaveLength(128);
    expect(ownLeadSource({ source: 5, source_name: null }, "job")).toEqual({ id: 5, name: null, from: "job" });
    expect(ownLeadSource({ source: null, source_name: "  " }, "job")).toEqual({ id: null, name: null, from: null });
    expect(ownLeadSource({ source: Number.NaN, source_name: 12 }, "job")).toEqual({ id: null, name: null, from: null });
    expect(ownLeadSource(null, "job")).toEqual({ id: null, name: null, from: null });
  });

  it("finds the primary contact only when the primary is a contact or has no type", () => {
    expect(primaryContactId({ primary: { id: "c-1", type: "contact" } })).toBe("c-1");
    expect(primaryContactId({ primary: { id: "c-1" } })).toBe("c-1");
    expect(primaryContactId({ primary: { id: "j-1", type: "job" } })).toBeNull();
    expect(primaryContactId({ primary: { id: "bad id/../" } })).toBeNull();
    expect(primaryContactId({})).toBeNull();
  });

  it("uses the job's own source, else the contact's, else unresolved when unread, else none", () => {
    const contacts = new Map<string, LeadSource>([["c-1", { id: 1, name: "Website", from: "contact" }], ["c-2", { id: null, name: null, from: "none" }]]);
    const unresolved = new Set(["c-3"]);
    expect(effectiveJobSource({ source: 3, source_name: "Yard Sign", primary: { id: "c-1" } }, contacts, unresolved)).toEqual({ id: 3, name: "Yard Sign", from: "job" });
    expect(effectiveJobSource({ primary: { id: "c-1" } }, contacts, unresolved)).toEqual({ id: 1, name: "Website", from: "contact" });
    expect(effectiveJobSource({ primary: { id: "c-2" } }, contacts, unresolved)).toEqual({ id: null, name: null, from: "none" });
    expect(effectiveJobSource({ primary: { id: "c-3" } }, contacts, unresolved)).toEqual({ id: null, name: null, from: "unresolved" });
    expect(effectiveJobSource({ primary: { id: "j-9", type: "job" } }, contacts, unresolved)).toEqual({ id: null, name: null, from: "none" });
    // A contact missing from a complete answer has no record to read: none, not unresolved.
    expect(effectiveJobSource({ primary: { id: "c-gone" } }, contacts, unresolved)).toEqual({ id: null, name: null, from: "none" });
  });

  it("labels count buckets", () => {
    expect(leadSourceLabel({ id: 1, name: "Website", from: "contact" })).toBe("Website");
    expect(leadSourceLabel({ id: null, name: null, from: "none" })).toBe("(none)");
    expect(leadSourceLabel({ id: null, name: null, from: "unresolved" })).toBe("(unresolved)");
    expect(leadSourceLabel({ id: 9, name: null, from: "job" })).toBe("(source id 9)");
  });
});

describe("lead source: contact lookups", () => {
  it("reads contacts in chunks of 100 and keeps only the asked jnids", async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `c-${i}`);
    const rows = ids.map((id, i) => contactRow(id, i % 2 ? "Website" : null));
    const { read, chunks } = contactsProvider(rows);
    const result = await resolveContactSources([...ids, ...ids.slice(0, 5), "bad id/"], read, 100);
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 50]);
    expect(result.sources.size).toBe(250);
    expect(result.unresolved.size).toBe(0);
    expect(result.sources.get("c-1")).toEqual({ id: 7, name: "Website", from: "contact" });
    expect(result.sources.get("c-0")).toEqual({ id: null, name: null, from: "none" });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("drops rows outside the asked jnids when the provider ignores the filter", async () => {
    const { read } = contactsProvider([contactRow("c-1", "Website"), contactRow("c-other", "Yard Sign")], { ignoreFilter: true });
    const result = await resolveContactSources(["c-1"], read, 100);
    expect([...result.sources.keys()]).toEqual(["c-1"]);
  });

  it("marks a failed chunk unresolved without retrying it, and still reads the others", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `c-${i}`);
    const { read } = contactsProvider(ids.map((id) => contactRow(id, "Yard Sign")), { failChunk: 1 });
    const result = await resolveContactSources(ids, read, 100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.unresolved.size).toBe(100);
    expect(result.sources.size).toBe(50);
    expect(result.failed_lookups).toBe(1);
  });

  it("treats contacts left out of a truncated answer as unresolved", async () => {
    const { read } = contactsProvider([contactRow("c-1", "Yard Sign")], { count: () => 5 });
    const result = await resolveContactSources(["c-1", "c-2"], read, 100);
    expect(result.sources.has("c-1")).toBe(true);
    expect([...result.unresolved]).toEqual(["c-2"]);
  });

  it("stops before a chunk once the call has made 40 upstream requests", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `c-${i}`);
    const { read } = contactsProvider(ids.map((id) => contactRow(id, "Yard Sign")));
    const stopped = await withRequestCounter(async () => {
      for (let i = 0; i < 40; i++) countUpstreamRequest();
      return resolveContactSources(ids, read, 100);
    });
    expect(read).not.toHaveBeenCalled();
    expect(stopped.unresolved.size).toBe(150);
    expect(stopped.budget_stopped).toBe(true);
    // At 39 the first chunk is read (its request makes 40) and the second is not.
    const counting = vi.fn(async (path: string) => { countUpstreamRequest(); return read(path); });
    const partial = await withRequestCounter(async () => {
      for (let i = 0; i < 39; i++) countUpstreamRequest();
      return resolveContactSources(ids, counting, 100);
    });
    expect(counting).toHaveBeenCalledTimes(1);
    expect(partial.sources.size).toBe(100);
    expect(partial.unresolved.size).toBe(50);
  });

  it("uses smaller chunks when the page size is smaller", async () => {
    const { read, chunks } = contactsProvider([]);
    await resolveContactSources(["a", "b", "c"], read, 2);
    expect(chunks).toEqual([["a", "b"], ["c"]]);
  });
});

describe("lead source: names from settings", () => {
  it("lists every named source, active and inactive", () => {
    expect(settingsSources(SETTINGS).map((s) => [s.name, s.active])).toEqual([["Website", true], ["Online Ads", true], ["Referral", true], ["Yard Sign", true], ["Door Knocking", true], ["Repeat Customer", true], ["Home Show", true], ["Old Mailer", false]]);
    expect(() => settingsSources({ workflows: [] })).toThrow(/did not include lead sources/);
  });

  it("matches loosely, accepts inactive names and (none), and keeps canonical names", () => {
    const filter = matchLeadSourceNames(SETTINGS, ["online-ADS", "old mailer", "(None)", "none", "Online Ads"]);
    expect(filter.names).toEqual(["Online Ads", "Old Mailer", "(none)"]);
    expect(filter.none).toBe(true);
    expect(leadSourceMatches({ id: 2, name: "Online Ads", from: "job" }, filter)).toBe(true);
    expect(leadSourceMatches({ id: 1, name: "Website", from: "job" }, filter)).toBe(false);
    expect(leadSourceMatches({ id: null, name: null, from: "none" }, filter)).toBe(true);
    expect(leadSourceMatches({ id: null, name: null, from: "unresolved" }, filter)).toBe(false);
  });

  it("matches whole names only: a name that starts another name is a different source", () => {
    const settings = { ...SETTINGS, sources: [...SETTINGS.sources, { JobSourceId: 9, SourceName: "Website Ads", IsActive: true }] };
    const ads = matchLeadSourceNames(settings, ["website-ADS"]);
    expect(ads.names).toEqual(["Website Ads"]);
    expect(leadSourceMatches({ id: 9, name: "Website Ads", from: "job" }, ads)).toBe(true);
    expect(leadSourceMatches({ id: 1, name: "Website", from: "job" }, ads)).toBe(false);
    const site = matchLeadSourceNames(settings, ["Website"]);
    expect(leadSourceMatches({ id: 9, name: "Website Ads", from: "contact" }, site)).toBe(false);
  });

  it("refuses an unknown name and lists the active names", () => {
    expect(() => matchLeadSourceNames(SETTINGS, ["Website", "Billboard"])).toThrow(
      'Lead source "Billboard" is not a lead source of this JobNimbus account. Lead sources: Website, Online Ads, Referral, Yard Sign, Door Knocking, Repeat Customer, Home Show. Inactive names are also accepted. Nothing was searched; retry with exact names.',
    );
    expect(() => matchLeadSourceNames(SETTINGS, ["Billboard", "Radio"])).toThrow(/Lead sources "Billboard", "Radio" are not lead sources/);
    expect(() => matchLeadSourceNames({ workflows: [] }, ["Website"])).toThrow(/did not include lead sources/);
  });
});

// ---- Tools through the MCP server (jobnimbus_get_job, job context, jobs by status) ----

const JOB = {
  jnid: "job-1", number: "1001", name: "Invented roof", status_name: "Lead", record_type_name: "Retail", is_active: true,
  date_created: Date.UTC(2026, 9, 5, 16) / 1000, primary: { id: "contact-1", name: "Invented Client", type: "contact" },
  owners: [{ id: "user-1", name: "Invented Owner" }], sales_rep: "user-2", sales_rep_name: "Invented Rep",
};
const CONTACT = { jnid: "contact-1", display_name: "Invented Client", source: 1, source_name: "Website" };

function apiMock(options: { job?: Row; contact?: Row | Response; contacts?: Row[] } = {}) {
  const job = options.job ?? JOB;
  return vi.fn<typeof fetch>().mockImplementation(async (url) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api1/", "");
    if (path === "account/settings") return new Response(JSON.stringify(SETTINGS), { status: 200 });
    if (path === `jobs/${job.jnid as string}`) return new Response(JSON.stringify(job), { status: 200 });
    if (path === "jobs") return new Response(JSON.stringify({ count: 1, results: [job] }), { status: 200 });
    if (path === "contacts/contact-1") {
      const contact = options.contact ?? CONTACT;
      return contact instanceof Response ? contact : new Response(JSON.stringify(contact), { status: 200 });
    }
    if (path === "contacts") return new Response(JSON.stringify({ count: 1, results: options.contacts ?? [CONTACT] }), { status: 200 });
    if (path === "activities") return new Response(JSON.stringify({ count: 0, activity: [] }), { status: 200 });
    if (path === "tasks") return new Response(JSON.stringify({ count: 0, results: [] }), { status: 200 });
    throw new Error(`unexpected ${path}`);
  });
}

async function callTool(profile: "readonly" | "ops", fetchMock: typeof fetch, name: string, args: Row) {
  const config = loadConfig({ JOBNIMBUS_API_KEY: "lead-source-test-secret", OPS_MCP_PROFILE: profile });
  const server = createServer(config, fetchMock);
  const client = new Client({ name: "lead-source-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    const body = (result.isError ? { error_text: text } : JSON.parse(text)) as Row;
    return { tools, isError: result.isError === true, body };
  } finally { await client.close(); await server.close(); }
}

const paths = (fetchMock: ReturnType<typeof apiMock>) => fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname.replace("/api1/", ""));

describe("jobnimbus_get_job lead_source", () => {
  it("uses the job's own source with no contact read, and keeps every other key", async () => {
    const job = { ...JOB, source: 3, source_name: "Yard Sign" };
    const fetchMock = apiMock({ job });
    const { body } = await callTool("readonly", fetchMock, "jobnimbus_get_job", { jnid: "job-1" });
    expect(body.lead_source).toEqual({ id: 3, name: "Yard Sign", from: "job" });
    // One settings read (cached afterwards) labels the custom fields.
    expect(paths(fetchMock)).toEqual(["jobs/job-1", "account/settings"]);
    const { lead_source: _ignored, custom_fields: _custom, ...rest } = body;
    // withLocalDates adds *_local siblings to every tool answer.
    const old = sanitizeJob(job);
    for (const [k, v] of Object.entries(old)) expect(rest[k]).toEqual(v);
    expect(Object.keys(rest).filter((k) => !(k in old) && !k.endsWith("_local"))).toEqual([]);
    expect(body).not.toHaveProperty("source");
    expect(body).not.toHaveProperty("source_name");
    expect(body).not.toHaveProperty("warnings");
  });

  it("falls back to the primary contact with one read of its source fields", async () => {
    const fetchMock = apiMock();
    const { body } = await callTool("readonly", fetchMock, "jobnimbus_get_job", { jnid: "job-1" });
    expect(body.lead_source).toEqual({ id: 1, name: "Website", from: "contact" });
    expect([...paths(fetchMock)].sort()).toEqual(["account/settings", "contacts/contact-1", "jobs/job-1"]);
    const contactUrl = new URL(String(fetchMock.mock.calls.find(([url]) => String(url).includes("/contacts/"))![0]));
    expect(contactUrl.searchParams.get("fields")).toBe("jnid,source,source_name");
  });

  it("says none when neither the job nor its contact has a source", async () => {
    const { body } = await callTool("readonly", apiMock({ contact: { jnid: "contact-1", source: null, source_name: null } }), "jobnimbus_get_job", { jnid: "job-1" });
    expect(body.lead_source).toEqual({ id: null, name: null, from: "none" });
    expect(body).not.toHaveProperty("warnings");
  });

  it("reports unresolved with a warning when the contact read fails or returns another record", async () => {
    for (const contact of [new Response("{}", { status: 404 }), { jnid: "contact-2", source: 1, source_name: "Website" }]) {
      const { isError, body } = await callTool("readonly", apiMock({ contact }), "jobnimbus_get_job", { jnid: "job-1" });
      expect(isError).toBe(false);
      expect(body.lead_source).toEqual({ id: null, name: null, from: "unresolved" });
      expect(body.warnings).toEqual(["The primary contact could not be read, so the lead source is unknown, not empty."]);
      expect(body.jnid).toBe("job-1");
    }
  });
});

describe("lead source on every profile (not finance data)", () => {
  for (const [profile, count] of [["readonly", 16], ["ops", 34]] as const) {
    it(`returns lead_source from the three tools on ${profile}, which lists ${count} tools`, async () => {
      const get = await callTool(profile, apiMock(), "jobnimbus_get_job", { jnid: "job-1" });
      expect(get.tools).toHaveLength(count);
      expect(get.body.lead_source).toMatchObject({ from: "contact", name: "Website" });
      const context = await callTool(profile, apiMock(), "jobnimbus_get_job_context", { jnid: "job-1" });
      expect((context.body.job as Row).lead_source).toMatchObject({ from: "contact", name: "Website" });
      const list = await callTool(profile, apiMock(), "jobnimbus_jobs_by_status", { created_from: "2026-10-01", lead_source: ["website"] });
      expect(list.isError).toBe(false);
      expect(list.body.total_jobs).toBe(1);
      expect((list.body.jobs as Row[])[0]!.lead_source).toEqual({ id: 1, name: "Website", from: "contact" });
      expect((list.body.filters as Row).lead_source).toEqual(["Website"]);
    });
  }
});

// ---- jobnimbus_get_contact and jobnimbus_find_contacts ----

describe("jobnimbus_get_contact lead_source", () => {
  const FULL_CONTACT = {
    ...CONTACT, number: "2001", first_name: "Invented", last_name: "Client", record_type_name: "Customer", status_name: "Active",
    is_active: true, date_created: Date.UTC(2026, 9, 5, 16) / 1000, email: "invented@example.com", mobile_phone: "5555550100",
  };

  it("adds the contact's own lead_source from the record already read, and keeps every other key", async () => {
    const fetchMock = apiMock({ contact: FULL_CONTACT });
    const { body } = await callTool("readonly", fetchMock, "jobnimbus_get_contact", { jnid: "contact-1" });
    expect(body.lead_source).toEqual({ id: 1, name: "Website", from: "contact" });
    expect(paths(fetchMock)).toEqual(["contacts/contact-1", "account/settings"]);
    const { lead_source: _ignored, custom_fields: _custom, ...rest } = body;
    const old = sanitizeContact(FULL_CONTACT) as Row;
    for (const [k, v] of Object.entries(old)) expect(rest[k]).toEqual(v);
    expect(Object.keys(rest).filter((k) => !(k in old) && !k.endsWith("_local"))).toEqual([]);
    expect(body).not.toHaveProperty("source");
    expect(body).not.toHaveProperty("source_name");
  });

  it("says none when the contact has no source", async () => {
    const { body } = await callTool("readonly", apiMock({ contact: { ...FULL_CONTACT, source: null, source_name: null } }), "jobnimbus_get_contact", { jnid: "contact-1" });
    expect(body.lead_source).toEqual({ id: null, name: null, from: "none" });
  });
});

describe("contact lead source on every profile (not finance data)", () => {
  const listed = { ...CONTACT, is_active: true, date_created: Date.UTC(2026, 9, 5, 16) / 1000, status_name: "Active", record_type_name: "Customer" };
  for (const [profile, count] of [["readonly", 16], ["ops", 34]] as const) {
    it(`returns lead_source from jobnimbus_get_contact and jobnimbus_find_contacts on ${profile} (${count} tools)`, async () => {
      const get = await callTool(profile, apiMock(), "jobnimbus_get_contact", { jnid: "contact-1" });
      expect(get.tools).toHaveLength(count);
      expect(get.body.lead_source).toEqual({ id: 1, name: "Website", from: "contact" });
      const find = await callTool(profile, apiMock({ contacts: [listed] }), "jobnimbus_find_contacts", { created_from: "2026-10-01", lead_source: ["website"] });
      expect(find.isError).toBe(false);
      expect(find.body.total_contacts).toBe(1);
      expect((find.body.contacts as Row[])[0]!.lead_source).toEqual({ id: 1, name: "Website", from: "contact" });
      expect(find.body.by_lead_source).toEqual([{ name: "Website", count: 1 }]);
      // The sales report (and its by_lead_source) stays a finance tool: absent on readonly, present on ops.
      expect(get.tools.includes("jobnimbus_sales_report")).toBe(profile === "ops");
    });
  }
});
