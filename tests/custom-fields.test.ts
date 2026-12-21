import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import { sanitizeContact, sanitizeJob } from "../src/jobnimbus/sanitize.js";
import {
  CUSTOM_FIELDS_UNREAD_WARNING, HIDDEN_CUSTOM_FIELDS, customFieldDefinitions, labelCustomFields, readCustomFields, type CustomFieldDefinition,
} from "../src/jobnimbus/custom-fields.js";
import { clearSharedSettingsCaches } from "../src/jobnimbus/settings.js";
import { SETTINGS } from "./support/settings-fixture.js";

// Invented data only.
type Row = Record<string, unknown>;
const def = (label: string, type = "string", extra: Partial<CustomFieldDefinition> = {}): CustomFieldDefinition =>
  ({ label, type, is_currency: false, visible: true, ...extra });
// 2026-03-15 03:30 UTC is still 2026-03-14 in office time (EDT).
const LATE_EVENING = Date.UTC(2026, 2, 15, 3, 30) / 1000;

describe("custom field definitions from account settings", () => {
  it("reads label, cf_ key, type and currency flag; skips rows JobNimbus hides", () => {
    const jobs = customFieldDefinitions(SETTINGS, "job");
    expect(jobs.map((d) => d.label)).toEqual(["Subdivision", "Access Code", "Lead Channel", "Attic Vent?", "Install Date", "Claim Amount", "Squares", "Trim Colors", "Shingle Color", "Project Manager", "Insurance Carrier", "Financing"]);
    expect(jobs[0]).toEqual({ label: "Subdivision", key: "cf_string_21", type: "string", is_currency: false, visible: true });
    expect(jobs.find((d) => d.label === "Claim Amount")).toMatchObject({ key: "cf_double_1", type: "double", is_currency: true });
    expect(jobs.some((d) => d.label === "Old Hidden Note")).toBe(false);
    expect(customFieldDefinitions(SETTINGS, "contact").map((d) => d.label)).toEqual(["Neighborhood", "Referral Kind", "Roof Year"]);
  });

  it("skips inactive and nameless rows, bounds labels and drops malformed keys", () => {
    const settings = { custom_fields_job: [
      { field: "cf_string_1", title: "Inactive", type: "string", is_active: false },
      { field: "cf_string_7", title: "   ", type: "string" },
      { field: "cf_string_8", type: "string" },
      "not a row",
      { field: "../secret", title: "x".repeat(200), type: "string" },
      { field: "cf_date_9", title: "No Type" },
    ] };
    const defs = customFieldDefinitions(settings, "job");
    expect(defs).toHaveLength(2);
    expect(defs[0]!.label).toHaveLength(128);
    expect(defs[0]).not.toHaveProperty("key");
    expect(defs[1]).toEqual({ label: "No Type", key: "cf_date_9", type: "unknown", is_currency: false, visible: true });
  });

  it("marks labels in the hidden list as not visible (loose match)", () => {
    const defs = customFieldDefinitions(SETTINGS, "job", ["access-code"]);
    expect(defs.find((d) => d.label === "Access Code")!.visible).toBe(false);
    expect(defs.filter((d) => d.visible)).toHaveLength(11);
    expect(HIDDEN_CUSTOM_FIELDS).toEqual([]);
  });

  it("throws when the list is missing", () => {
    expect(() => customFieldDefinitions({ workflows: [] }, "job")).toThrow("JobNimbus account settings did not include job custom field definitions.");
    expect(() => customFieldDefinitions({ custom_fields_job: [] }, "contact")).toThrow(/contact custom field definitions/);
    expect(() => customFieldDefinitions(null, "job")).toThrow();
    expect(customFieldDefinitions({ custom_fields_contact: [] }, "contact")).toEqual([]);
  });
});

describe("custom field values", () => {
  const defs = customFieldDefinitions(SETTINGS, "job");

  it("shows each type as JobNimbus stores it, dates in office time", () => {
    const record = {
      Subdivision: " Invented Hills ", "Access Code": "0000", "Lead Channel": "Inbound", "Attic Vent?": false,
      "Install Date": LATE_EVENING, "Claim Amount": 1234.5, Squares: 32, "Trim Colors": "Black, Gray",
    };
    expect(readCustomFields(record, defs)).toEqual({ custom_fields: [
      { label: "Subdivision", type: "string", value: "Invented Hills" },
      { label: "Access Code", type: "string", value: "0000" },
      { label: "Lead Channel", type: "string", value: "Inbound" },
      { label: "Attic Vent?", type: "boolean", value: false },
      { label: "Install Date", type: "date", value: "2026-03-14", unix: LATE_EVENING },
      { label: "Claim Amount", type: "double", value: 1234.5, is_currency: true },
      { label: "Squares", type: "long", value: 32 },
      { label: "Trim Colors", type: "string", value: "Black, Gray" },
    ] });
  });

  it("truncates long text at 500 characters and says so", () => {
    const [field] = readCustomFields({ Subdivision: "y".repeat(800) }, defs).custom_fields;
    expect(field).toEqual({ label: "Subdivision", type: "string", value: "y".repeat(500), value_truncated: true });
  });

  it("skips empty values: null, blank text, a 0 date, objects and arrays", () => {
    const record = { Subdivision: "", "Access Code": "   ", "Lead Channel": null, "Install Date": 0, "Claim Amount": Number.NaN, Squares: { n: 1 }, "Trim Colors": ["Black"] };
    expect(readCustomFields(record, defs)).toEqual({ custom_fields: [] });
  });

  it("never copies a key that has no definition, and never a hidden one", () => {
    const record = { Subdivision: "Invented Hills", "Old Hidden Note": "secret", cf_string_5: "secret", "Unknown Label": "x", cf_string_99: "x", description: "x" };
    expect(readCustomFields(record, defs).custom_fields).toEqual([{ label: "Subdivision", type: "string", value: "Invented Hills" }]);
    const hidden = customFieldDefinitions(SETTINGS, "job", ["Subdivision"]);
    expect(readCustomFields(record, hidden).custom_fields).toEqual([]);
  });

  it("matches the cf_ key, prefers it over the label, and falls back to the label", () => {
    expect(readCustomFields({ cf_string_22: "1111" }, defs).custom_fields).toEqual([{ label: "Access Code", type: "string", value: "1111" }]);
    expect(readCustomFields({ cf_string_22: "1111", "Access Code": "2222" }, defs).custom_fields[0]!.value).toBe("1111");
    expect(readCustomFields({ "Access Code": "2222" }, defs).custom_fields[0]!.value).toBe("2222");
    // A definition without a cf_ key is read by its label only.
    expect(readCustomFields({ Plain: "z", cf_string_1: "other" }, [def("Plain")]).custom_fields).toEqual([{ label: "Plain", type: "string", value: "z" }]);
  });

  it("shows a date that is not Unix seconds as stored, and strings in a date field as text", () => {
    const dateDef = [def("When", "date", { key: "cf_date_3" })];
    expect(readCustomFields({ cf_date_3: 1_700_000_000_000_000 }, dateDef).custom_fields).toEqual([{ label: "When", type: "date", value: 1_700_000_000_000_000 }]);
    expect(readCustomFields({ cf_date_3: "2026-01-02" }, dateDef).custom_fields).toEqual([{ label: "When", type: "date", value: "2026-01-02" }]);
  });

  it("returns at most 50 fields and flags the cut", () => {
    const many = Array.from({ length: 60 }, (_, i) => def(`Field ${i}`));
    const record = Object.fromEntries(many.map((d) => [d.label, "v"]));
    const result = readCustomFields(record, many);
    expect(result.custom_fields).toHaveLength(50);
    expect(result.custom_fields_truncated).toBe(true);
    expect(readCustomFields(Object.fromEntries(many.slice(0, 50).map((d) => [d.label, "v"])), many)).not.toHaveProperty("custom_fields_truncated");
  });

  it("gives null and the warning when settings cannot be read or have no list", async () => {
    for (const readSettings of [async () => { throw new Error("HTTP 500"); }, async () => ({ workflows: [] })]) {
      expect(await labelCustomFields({ Subdivision: "x" }, "job", readSettings)).toEqual({ custom_fields: null, warning: CUSTOM_FIELDS_UNREAD_WARNING });
    }
    expect(CUSTOM_FIELDS_UNREAD_WARNING).toBe("Custom fields could not be labelled because account settings could not be read; they are unknown, not empty.");
  });
});

// ---- Tools through the MCP server ----

const JOB = {
  jnid: "job-1", number: "1001", name: "Invented roof", status_name: "Lead", record_type_name: "Retail", is_active: true,
  date_created: Date.UTC(2026, 9, 5, 16) / 1000, primary: { id: "contact-1", name: "Invented Client", type: "contact" },
  owners: [{ id: "user-1", name: "Invented Owner" }], sales_rep: "user-2", sales_rep_name: "Invented Rep", source: 3, source_name: "Yard Sign",
  address_line1: "1 Invented St", city: "Invented City", zip: "00000", description: "Invented description",
  Subdivision: "Invented Hills", cf_string_21: "Invented Hills", "Access Code": "0000", cf_string_22: "0000",
  "Claim Amount": 5000, cf_double_1: 5000, "Old Hidden Note": "never shown", cf_string_5: "never shown", "Unknown Key": "never shown",
};
const CONTACT = {
  jnid: "contact-1", number: "2001", display_name: "Invented Client", first_name: "Invented", last_name: "Client", source: 1, source_name: "Website",
  is_active: true, email: "invented@example.com", mobile_phone: "5555550100", record_type_name: "Customer", status_name: "Active",
  Neighborhood: "Invented Hills", cf_string_1: "Invented Hills", "Roof Year": 0, cf_date_2: 0, "Referral Kind": "Friend", cf_string_6: "Friend",
};
const READER_JOB_FIELDS = [{ label: "Subdivision", type: "string", value: "Invented Hills" }];
const EXPECTED_JOB_FIELDS = [
  { label: "Subdivision", type: "string", value: "Invented Hills" },
  { label: "Access Code", type: "string", value: "0000" },
  { label: "Claim Amount", type: "double", value: 5000, is_currency: true },
];
const EXPECTED_CONTACT_FIELDS = [
  { label: "Neighborhood", type: "string", value: "Invented Hills" },
  { label: "Referral Kind", type: "string", value: "Friend" },
];

function apiMock(options: { settings?: Row | (() => Response); job?: Row; contact?: Row | Response } = {}) {
  return vi.fn<typeof fetch>().mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname.replace("/api1/", "");
    const reply = (value: Row | Response) => value instanceof Response ? value : new Response(JSON.stringify(value), { status: 200 });
    if (path === "account/settings") return typeof options.settings === "function" ? options.settings() : reply(options.settings ?? SETTINGS);
    if (path === "jobs/job-1") return reply(options.job ?? JOB);
    if (path === "contacts/contact-1") return reply(options.contact ?? CONTACT);
    throw new Error(`unexpected ${path}`);
  });
}

async function callTool(profile: "readonly" | "ops" | "admin", fetchMock: typeof fetch, name: string, args: Row, calls = 1, allowed?: string) {
  const config = loadConfig({ JOBNIMBUS_API_KEY: "custom-fields-test-secret", OPS_MCP_PROFILE: profile, OPS_MCP_ALLOWED_TOOLS: allowed });
  const server = createServer(config, fetchMock);
  const client = new Client({ name: "custom-fields-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    const bodies: Row[] = [];
    for (let i = 0; i < calls; i++) {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { type: string; text: string }[])[0]!.text;
      bodies.push((result.isError ? { error_text: text } : JSON.parse(text)) as Row);
    }
    return bodies[0]!;
  } finally { await client.close(); await server.close(); }
}
const paths = (fetchMock: ReturnType<typeof apiMock>) => fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname.replace("/api1/", ""));

describe("jobnimbus_get_job and jobnimbus_get_contact custom_fields", () => {
  afterEach(() => { (HIDDEN_CUSTOM_FIELDS as string[]).length = 0; });

  it("adds the job's labelled custom fields from the record already read, and keeps every other key", async () => {
    const fetchMock = apiMock();
    const body = await callTool("readonly", fetchMock, "jobnimbus_get_job", { jnid: "job-1" });
    expect(body.custom_fields).toEqual(READER_JOB_FIELDS);
    expect(paths(fetchMock)).toEqual(["jobs/job-1", "account/settings"]);
    const { custom_fields: _c, lead_source, ...rest } = body;
    expect(lead_source).toEqual({ id: 3, name: "Yard Sign", from: "job" });
    const old = sanitizeJob(JOB);
    for (const [k, v] of Object.entries(old)) expect(rest[k]).toEqual(v);
    expect(Object.keys(rest).filter((k) => !(k in old) && !k.endsWith("_local"))).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("never shown");
    expect(body).not.toHaveProperty("warnings");
  });

  it("adds the contact's labelled custom fields, skipping its 0 date, and keeps every other key", async () => {
    const fetchMock = apiMock();
    const body = await callTool("readonly", fetchMock, "jobnimbus_get_contact", { jnid: "contact-1" });
    expect(body.custom_fields).toEqual(EXPECTED_CONTACT_FIELDS);
    expect(paths(fetchMock)).toEqual(["contacts/contact-1", "account/settings"]);
    const { custom_fields: _c, lead_source, ...rest } = body;
    expect(lead_source).toEqual({ id: 1, name: "Website", from: "contact" });
    const old = sanitizeContact(CONTACT) as Row;
    for (const [k, v] of Object.entries(old)) expect(rest[k]).toEqual(v);
    expect(Object.keys(rest).filter((k) => !(k in old) && !k.endsWith("_local"))).toEqual([]);
  });

  it("reads settings once while they are cached", async () => {
    const fetchMock = apiMock();
    await callTool("readonly", fetchMock, "jobnimbus_get_job", { jnid: "job-1" }, 3);
    expect(paths(fetchMock).filter((p) => p === "account/settings")).toHaveLength(1);
    expect(paths(fetchMock).filter((p) => p === "jobs/job-1")).toHaveLength(3);
  });

  it("gives custom_fields null and the warning when settings cannot be read; the other keys are unchanged", async () => {
    const good = await callTool("readonly", apiMock(), "jobnimbus_get_job", { jnid: "job-1" });
    for (const settings of [() => new Response("{}", { status: 500 }), { workflows: [] }]) {
      clearSharedSettingsCaches();
      const body = await callTool("readonly", apiMock({ settings }), "jobnimbus_get_job", { jnid: "job-1" });
      expect(body.custom_fields).toBeNull();
      expect(body.warnings).toEqual([CUSTOM_FIELDS_UNREAD_WARNING]);
      const { custom_fields: _a, warnings: _w, ...rest } = body;
      const { custom_fields: _b, ...before } = good;
      expect(rest).toEqual(before);
      const contact = await callTool("readonly", apiMock({ settings }), "jobnimbus_get_contact", { jnid: "contact-1" });
      expect(contact.custom_fields).toBeNull();
      expect(contact.warnings).toEqual([CUSTOM_FIELDS_UNREAD_WARNING]);
      expect(contact.lead_source).toEqual({ id: 1, name: "Website", from: "contact" });
    }
  });

  it("keeps the lead source warning next to the custom fields warning", async () => {
    const job = { ...JOB, source: null, source_name: null };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname.replace("/api1/", "");
      if (path === "jobs/job-1") return new Response(JSON.stringify(job), { status: 200 });
      return new Response("{}", { status: 500 });
    });
    const body = await callTool("readonly", fetchMock, "jobnimbus_get_job", { jnid: "job-1" });
    expect(body.lead_source).toEqual({ id: null, name: null, from: "unresolved" });
    expect(body.warnings).toEqual(["The primary contact could not be read, so the lead source is unknown, not empty.", CUSTOM_FIELDS_UNREAD_WARNING]);
  });

  it("requires a reviewed pair and ignores renamed, unkeyed, conflicting and monetary definitions", async () => {
    const settings = { ...SETTINGS, custom_fields_job: [
      { title: "Gate", field: "cf_string_22" },
      { title: "Subdivision", field: "cf_string_99" },
      { title: "Lead Channel" },
      { title: "Shingle Color", field: "cf_string_24", is_currency: true },
      { title: "Squares", field: "cf_long_1" },
      { title: "Access-Code", field: "cf_long_1", visible: false },
      { title: "Different name", field: "cf_string_25" },
      { title: "Trim Colors", field: "cf_string_28", type: "string" },
    ] };
    const record = { ...JOB, cf_string_25: "Private", "Lead Channel": "Private", "Shingle Color": 100, cf_long_1: 123, "Trim Colors": "Gray" };
    expect(await labelCustomFields(record, "job", async () => settings)).toEqual({
      custom_fields: [{ label: "Trim Colors", type: "string", value: "Gray" }],
    });
  });

  it("requires finance access even when updates are available", async () => {
    const result = await labelCustomFields(JOB, "job", async () => SETTINGS, ["jobnimbus_update_job"]);
    expect(result.custom_fields).toEqual([EXPECTED_JOB_FIELDS[0], EXPECTED_JOB_FIELDS[1]]);
  });

  it("filters contact aliases in the standalone and context answers", async () => {
    const settings = { ...SETTINGS, custom_fields_contact: [
      ...SETTINGS.custom_fields_contact,
      { title: "Gate code", field: "cf_string_22", type: "string" },
      { title: "ACCESS-CODE", field: "cf_string_45", type: "string" },
    ] };
    const mock = apiMock({ settings, contact: { ...CONTACT, cf_string_22: "Private gate", "ACCESS-CODE": "Private lock" } });
    const contact = await callTool("readonly", mock, "jobnimbus_get_contact", { jnid: "contact-1" });
    const context = await callTool("readonly", mock, "jobnimbus_get_job_context", { jnid: "job-1", include: ["custom_fields"] });
    expect(contact.custom_fields).toEqual(EXPECTED_CONTACT_FIELDS);
    expect(context.custom_fields).toMatchObject({ status: "ok", data: { client: EXPECTED_CONTACT_FIELDS } });
    expect(JSON.stringify([contact, context])).not.toMatch(/Private gate|Private lock/);
  });

  it("never interprets a system key as a fallback label", async () => {
    const settings = { ...SETTINGS, custom_fields_job: [{ field: "cf_string_99", title: "cf_string_22", type: "string" }] };
    const job = await callTool("ops", apiMock({ settings }), "jobnimbus_get_job", { jnid: "job-1" });
    expect(job.custom_fields).toEqual([]);
  });

  it("honors a hidden system key after a rename on full connections", async () => {
    HIDDEN_CUSTOM_FIELDS.push("cf_string_22");
    const settings = { ...SETTINGS, custom_fields_job: SETTINGS.custom_fields_job.map((row) =>
      row.field === "cf_string_22" ? { ...row, title: "Gate" } : row) };
    const job = await callTool("admin", apiMock({ settings }), "jobnimbus_get_job", { jnid: "job-1" });
    expect(job.custom_fields).toEqual([EXPECTED_JOB_FIELDS[0], EXPECTED_JOB_FIELDS[2]]);
  });

  for (const profile of ["readonly", "ops", "admin"] as const) {
    const expected = profile === "readonly" ? READER_JOB_FIELDS : EXPECTED_JOB_FIELDS;
    it(`applies the ${profile} field policy to standalone reads and context`, async () => {
      expect((await callTool(profile, apiMock(), "jobnimbus_get_job", { jnid: "job-1" })).custom_fields).toEqual(expected);
      expect((await callTool(profile, apiMock(), "jobnimbus_get_contact", { jnid: "contact-1" })).custom_fields).toEqual(EXPECTED_CONTACT_FIELDS);
      const context = await callTool(profile, apiMock(), "jobnimbus_get_job_context", { jnid: "job-1", include: ["custom_fields"] });
      expect(context.custom_fields).toEqual({ status: "ok", data: { job: expected, client: EXPECTED_CONTACT_FIELDS, incomplete: false, warnings: [] } });
    });

    it(`hides a label put in HIDDEN_CUSTOM_FIELDS on ${profile}`, async () => {
      (HIDDEN_CUSTOM_FIELDS as string[]).push("Access Code", "Referral Kind");
      const job = await callTool(profile, apiMock(), "jobnimbus_get_job", { jnid: "job-1" });
      expect((job.custom_fields as Row[]).map((f) => f.label)).toEqual(profile === "readonly" ? ["Subdivision"] : ["Subdivision", "Claim Amount"]);
      expect(JSON.stringify(job)).not.toContain("Access Code");
      const contact = await callTool(profile, apiMock(), "jobnimbus_get_contact", { jnid: "contact-1" });
      expect((contact.custom_fields as Row[]).map((f) => f.label)).toEqual(["Neighborhood"]);
      const context = await callTool(profile, apiMock(), "jobnimbus_get_job_context", { jnid: "job-1", include: ["custom_fields"] });
      expect(JSON.stringify(context)).not.toContain("Access Code");
      expect(JSON.stringify(context)).not.toContain("Referral Kind");
    });
  }
});

it.each(["ops", "admin"] as const)("limits a partial %s job editor to reviewed and writable fields", async profile => {
  const settings = { ...SETTINGS, custom_fields_contact: [
    ...SETTINGS.custom_fields_contact, { title: "Private gate", field: "cf_string_22", type: "string" },
  ] };
  const mock = apiMock({ settings, job: { ...JOB, Financing: "Private loan" }, contact: { ...CONTACT, cf_string_22: "Private gate" } });
  for (const finance of ["", ",jobnimbus_get_job_financials"]) {
    const allowed = "jobnimbus_get_job,jobnimbus_get_job_context,jobnimbus_get_contact,jobnimbus_update_job" + finance;
    const contact = await callTool(profile, mock, "jobnimbus_get_contact", { jnid: "contact-1" }, 1, allowed);
    const context = await callTool(profile, mock, "jobnimbus_get_job_context", { jnid: "job-1", include: ["custom_fields"] }, 1, allowed);
    const job = await callTool(profile, mock, "jobnimbus_get_job", { jnid: "job-1" }, 1, allowed);
    expect(JSON.stringify([contact, context, job])).not.toMatch(/Private gate|Private loan|Claim Amount/);
    expect(contact.custom_fields).toEqual(EXPECTED_CONTACT_FIELDS);
    expect(job.custom_fields).toEqual(EXPECTED_JOB_FIELDS.slice(0, 2));
  }
  const full = await callTool(profile, mock, "jobnimbus_get_contact", { jnid: "contact-1" });
  expect(JSON.stringify(full)).toContain("Private gate");
});

it.each([{ visible: "false" }, { is_active: 0 }, { is_currency: "true" }, { type: "double" }])("denies malformed reviewed definitions %j", async bad => {
  const settings = { custom_fields_job: [{ field: "cf_string_21", title: "Subdivision", type: "string", ...bad }] };
  expect((await labelCustomFields(JOB, "job", async () => settings)).custom_fields).toEqual([]);
});
