import { MemoryConfirmations } from "./support/memory-confirmations.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig, type AppConfig } from "../src/config.js";
import { HIDDEN_CUSTOM_FIELDS } from "../src/jobnimbus/custom-fields.js";
import { draftHash } from "../src/draft-id.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { clearSharedSettingsCaches } from "../src/jobnimbus/settings.js";
import {
  CUSTOM_DATE_OFFICE_TIME, WRITABLE_JOB_CUSTOM_FIELDS, customDateToUnix, parseUpdateJob, prepareJobUpdate,
  unconfirmedFields, writableCustomField,
} from "../src/jobnimbus/job-update.js";
import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { handleMcpRequest, type McpHandlerEnv } from "../src/remote/mcp-handler.js";
import { createServer } from "../src/server.js";

// Invented data only: the six labels come from the business profile; the
// cf_ keys, the Project Manager options and every value are invented.
const config: AppConfig = loadConfig({ JOBNIMBUS_API_KEY: "custom-field-update-test-secret" });

const DEFINITIONS = [
  { field: "cf_string_21", title: "Subdivision", type: "string", visible: true, is_currency: false, options: [], is_ddn: false, is_required: true, is_searchable: true },
  { field: "cf_string_22", title: "Access Code", type: "string", visible: true, is_currency: false, options: [], is_ddn: false, is_required: true, is_searchable: false },
  { field: "cf_string_23", title: "Lead Channel", type: "string", visible: true, is_currency: false, options: ["Inbound", "Outbound", "Partner"], is_ddn: true, is_required: true, is_searchable: false },
  { field: "cf_date_4", title: "Install Date", type: "date", visible: true, is_currency: false, options: [], is_ddn: false, is_required: false, is_searchable: false },
  { field: "cf_string_24", title: "Shingle Color", type: "string", visible: true, is_currency: false, options: [], is_ddn: false, is_required: false, is_searchable: false },
  { field: "cf_string_25", title: "Project Manager", type: "string", visible: true, is_currency: false, options: ["Taylor Brooks", "Avery Stone"], is_ddn: true, is_required: false, is_searchable: false },
  { field: "cf_string_27", title: "Financing", type: "string", visible: true, is_currency: false, options: ["Cash", "Financed"], is_ddn: true, is_required: false, is_searchable: false },
];
type Row = Record<string, unknown>;
const settingsWith = (definitions: unknown) => ({
  workflows: [],
  sources: [{ JobSourceId: 1, SourceName: "Website", IsActive: true }, { JobSourceId: 2, SourceName: "Door Knocking", IsActive: true }],
  custom_fields_job: definitions,
  custom_fields_contact: [],
});

// Noon office time: 2026-03-02 is EST (UTC-5), 2026-06-15 is EDT (UTC-4).
const MARCH_2_NOON = Date.UTC(2026, 2, 2, 17) / 1000;
const JUNE_15_NOON = Date.UTC(2026, 5, 15, 16) / 1000;

const baseJob: Row = {
  jnid: "job-1", number: "1001", name: "12 Test Lane", record_type_name: "Retail", status_name: "Lead", is_active: true,
  sales_rep: "rep-old", sales_rep_name: "Olga Old", source: 1, source_name: "Website", description: "Old text",
  owners: [{ id: "rep-old" }],
  cf_string_21: "Oak Hollow", Subdivision: "Oak Hollow",
  cf_string_22: "1111", "Access Code": "1111",
  cf_string_23: "Inbound", "Lead Channel": "Inbound",
  cf_date_4: MARCH_2_NOON, "Install Date": MARCH_2_NOON,
  cf_string_24: "Weathered Wood", "Shingle Color": "Weathered Wood",
  cf_string_25: "Taylor Brooks", "Project Manager": "Taylor Brooks",
};

type Call = { method: string; path: string; search: string; body: Row | undefined };
type Options = {
  job?: Row;
  definitions?: unknown;
  settings?: unknown;
  settingsStatus?: number;
  jobAfterPut?: (saved: Row) => unknown;
};

function provider(options: Options = {}) {
  clearSharedSettingsCaches();
  const calls: Call[] = [];
  let job: Row = { ...(options.job ?? baseJob) };
  let putDone = false;
  const settings = options.settings ?? settingsWith(options.definitions ?? DEFINITIONS);
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api1/", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Row : undefined;
    calls.push({ method, path, search: u.search, body });
    if (method === "GET" && path === "account/settings") return new Response(JSON.stringify(settings), { status: options.settingsStatus ?? 200 });
    if (method === "GET" && path === "jobs/job-1") {
      const shown = putDone && options.jobAfterPut ? options.jobAfterPut(job) : job;
      return new Response(JSON.stringify(shown));
    }
    if (method === "PUT" && path === "jobs/job-1") {
      putDone = true;
      job = { ...job, ...body };
      return new Response(JSON.stringify(job));
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });
  return {
    fetchMock, calls,
    writes: () => calls.filter((c) => c.method !== "GET"),
    settingsReads: () => calls.filter((c) => c.path === "account/settings").length,
    setJob: (next: Row) => { job = next; },
  };
}

beforeEach(() => clearSharedSettingsCaches());

const client = (p: ReturnType<typeof provider>) => new JobNimbusClient(config, p.fetchMock);
type Draft = { status: string; draft_id: string; changes: Row[]; warnings: string[] };
const draftOf = (p: ReturnType<typeof provider>, custom_fields: Row, extra: Row = {}) =>
  client(p).updateJob({ jnid: "job-1", custom_fields, ...extra } as never) as unknown as Promise<Draft>;
async function draftAndConfirm(p: ReturnType<typeof provider>, custom_fields: Row, extra: Row = {}) {
  const c = client(p);
  const draft = await c.updateJob({ jnid: "job-1", custom_fields, ...extra } as never) as unknown as Draft;
  return c.updateJob({ jnid: "job-1", custom_fields, ...extra, confirm: true, draft_id: draft.draft_id } as never) as unknown as Promise<Row>;
}

describe("custom field draft", () => {
  it.each([
    ["subdivision", "Pine Ridge", "Subdivision", "Oak Hollow"],
    ["access_code", "2468#", "Access Code", "1111"],
    ["lead_channel", "Outbound", "Lead Channel", "Inbound"],
    ["shingle_color", "Charcoal", "Shingle Color", "Weathered Wood"],
    ["project_manager", "Avery Stone", "Project Manager", "Taylor Brooks"],
  ])("%s alone shows from and to and sends nothing", async (name, value, label, from) => {
    const p = provider();
    const draft = await draftOf(p, { [name]: value });
    expect(draft.status).toBe("draft_not_sent");
    expect(draft.changes).toEqual([{ field: "custom_field", label, from, to: value }]);
    expect(draft.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    expect(p.writes()).toHaveLength(0);
  });

  it("install_date alone shows the days with Unix seconds beside them", async () => {
    const p = provider();
    const draft = await draftOf(p, { install_date: "2026-06-15" });
    expect(draft.changes).toEqual([{ field: "custom_field", label: "Install Date", from: "2026-03-02", to: "2026-06-15", from_unix: MARCH_2_NOON, to_unix: JUNE_15_NOON }]);
    expect(p.writes()).toHaveLength(0);
  });

  it("all six together, read with one full job read and one settings read", async () => {
    const p = provider();
    const draft = await draftOf(p, { subdivision: "Pine Ridge", access_code: "2468#", lead_channel: "outbound", install_date: "2026-06-15", shingle_color: "Charcoal", project_manager: "avery stone" });
    expect(draft.changes.map((c) => [c.label, c.to])).toEqual([
      ["Subdivision", "Pine Ridge"], ["Access Code", "2468#"], ["Lead Channel", "Outbound"], ["Install Date", "2026-06-15"], ["Shingle Color", "Charcoal"], ["Project Manager", "Avery Stone"],
    ]);
    expect(p.writes()).toHaveLength(0);
    expect(p.settingsReads()).toBe(1);
    const jobReads = p.calls.filter((c) => c.path === "jobs/job-1");
    expect(jobReads).toHaveLength(1);
    expect(jobReads[0]!.search).toBe("");
  });

  it("reads settings once with a lead source change in the same draft", async () => {
    const p = provider();
    const draft = await draftOf(p, { shingle_color: "Charcoal" }, { source_name: "door knocking" });
    expect(draft.changes.map((c) => c.field)).toEqual(["source", "custom_field"]);
    expect(p.settingsReads()).toBe(1);
    // Also without the client's settings cache: prepareJobUpdate itself reads settings once.
    const readSettings = vi.fn(async () => settingsWith(DEFINITIONS));
    const read = vi.fn(async () => baseJob);
    await prepareJobUpdate(parseUpdateJob({ jnid: "job-1", source_name: "Door Knocking", custom_fields: { shingle_color: "Charcoal", project_manager: "Avery Stone" } }), read, readSettings);
    expect(readSettings).toHaveBeenCalledTimes(1);
  });

  it("matches a drop-down ignoring case and punctuation and writes the option's own spelling", async () => {
    const p = provider();
    const done = await draftAndConfirm(p, { lead_channel: " OUT-bound ", project_manager: "avery_stone" });
    expect(done).toMatchObject({ status: "updated", verified: true });
    expect(p.writes()[0]!.body).toEqual({ cf_string_23: "Outbound", "Lead Channel": "Outbound", cf_string_25: "Avery Stone", "Project Manager": "Avery Stone" });
  });

  it("gives a warning and no change for a value already set, and no PUT when nothing else changes", async () => {
    const p = provider();
    const c = client(p);
    const result = await c.updateJob({ jnid: "job-1", custom_fields: { shingle_color: "Weathered Wood", lead_channel: "inbound", install_date: "2026-03-02" } }) as unknown as Draft;
    expect(result.status).toBe("unchanged");
    expect(result.changes).toEqual([]);
    expect(result.warnings).toEqual([
      "\"Lead Channel\" is already \"Inbound\"; it is left as it is.",
      "\"Install Date\" is already 2026-03-02; it is left as it is.",
      "\"Shingle Color\" is already \"Weathered Wood\"; it is left as it is.",
    ]);
    const confirmed = await c.updateJob({ jnid: "job-1", custom_fields: { shingle_color: "Weathered Wood" }, confirm: true, draft_id: result.draft_id }) as unknown as Draft;
    expect(confirmed.status).toBe("unchanged");
    expect(p.writes()).toHaveLength(0);
  });

  it("treats a stored date on the same office day at another time as the same value", async () => {
    const p = provider({ job: { ...baseJob, cf_date_4: Date.UTC(2026, 2, 2, 5) / 1000 } });
    const result = await draftOf(p, { install_date: "2026-03-02" });
    expect(result.status).toBe("unchanged");
  });

  it("reads the current value from the cf_ key first, else the label", async () => {
    const both = await draftOf(provider({ job: { ...baseJob, cf_string_24: "Slate", "Shingle Color": "Stale" } }), { shingle_color: "Charcoal" });
    expect(both.changes[0]).toMatchObject({ from: "Slate" });
    expect(both.warnings).toContainEqual(expect.stringMatching(/disagree/));
    const { cf_string_24: _drop, ...labelOnly } = baseJob;
    const fromLabel = await draftOf(provider({ job: { ...labelOnly, "Shingle Color": "Slate" } }), { shingle_color: "Charcoal" });
    expect(fromLabel.changes[0]).toMatchObject({ from: "Slate" });
    const { cf_string_24: _a, "Shingle Color": _b, ...none } = baseJob;
    const empty = await draftOf(provider({ job: none }), { shingle_color: "Charcoal" });
    expect(empty.changes[0]).toMatchObject({ from: null, to: "Charcoal" });
  });
});

describe("custom field refusals send nothing", () => {
  async function refused(options: Options, custom_fields: Row, message: RegExp | string) {
    const p = provider(options);
    await expect(draftOf(p, custom_fields)).rejects.toThrow(message);
    await expect(client(p).updateJob({ jnid: "job-1", custom_fields, confirm: true, draft_id: "d00000000" } as never)).rejects.toThrow(/No write was sent/);
    expect(p.writes()).toHaveLength(0);
    return p;
  }

  it("refuses an unknown key in custom_fields before any request", async () => {
    const p = await refused({}, { financing: "Cash" }, /custom_fields: .*No write was sent/);
    expect(p.calls).toHaveLength(0);
  });

  it("refuses empty custom_fields as nothing to change", async () => {
    const p = await refused({}, {}, "Give at least one of name, sales_rep_id, source_name, description or a custom_fields key for a job, or first_name, last_name or company to rename a contact. No write was sent.");
    expect(p.calls).toHaveLength(0);
  });

  it("refuses a name outside the allow-list on the code path", () => {
    for (const name of ["financing", "__proto__", "toString", "Financing"]) {
      expect(() => writableCustomField(name, DEFINITIONS)).toThrow(/is not a job custom field this server writes.*No write was sent/);
    }
    expect(Object.keys(WRITABLE_JOB_CUSTOM_FIELDS)).toEqual(["subdivision", "access_code", "lead_channel", "install_date", "shingle_color", "project_manager"]);
  });

  it("rejects remapped and shared keys before preview or confirmation", async () => {
    const fields = { shingle_color: "Slate" };
    const remapped = DEFINITIONS.filter((d) => d.title !== "Access Code")
      .map((d) => d.title === "Shingle Color" ? { ...d, field: "cf_string_22" } : d);
    await refused({ definitions: remapped }, fields, /identity could not be verified/);
    await refused({ definitions: [...DEFINITIONS, { field: "cf_string_24", title: "Private", visible: false }] }, fields, /identity could not be verified/);
  });

  it("blocks a newly hidden system key even with a valid draft", async () => {
    const p = provider();
    const c = client(p);
    const input = { jnid: "job-1", custom_fields: { access_code: "New" } };
    const draft = await c.updateJob(input);
    expect(draft.status).toBe("draft_not_sent");
    if (!("draft_id" in draft)) throw new Error("Expected a draft");
    HIDDEN_CUSTOM_FIELDS.push("cf_string_22");
    try {
      await expect(c.updateJob(input)).rejects.toThrow(/hidden/);
      await expect(c.updateJob({ ...input, confirm: true, draft_id: draft.draft_id })).rejects.toThrow(/hidden/);
      expect(p.writes()).toEqual([]);
    } finally { HIDDEN_CUSTOM_FIELDS.pop(); }
  });

  it("refuses a definition that is missing from settings", async () => {
    await refused({ definitions: DEFINITIONS.filter((d) => d.title !== "Shingle Color") }, { shingle_color: "Charcoal" }, /"Shingle Color" was not found in JobNimbus settings.*No write was sent/);
  });

  it("refuses a definition hidden in JobNimbus", async () => {
    await refused({ definitions: DEFINITIONS.map((d) => d.title === "Shingle Color" ? { ...d, visible: false } : d) }, { shingle_color: "Charcoal" }, /"Shingle Color" is hidden in JobNimbus settings.*No write was sent/);
  });

  it("refuses a definition whose type changed", async () => {
    await refused({ definitions: DEFINITIONS.map((d) => d.title === "Install Date" ? { ...d, type: "string" } : d) }, { install_date: "2026-06-15" }, /"Install Date" is no longer of type date.*No write was sent/);
    await refused({ definitions: DEFINITIONS.map((d) => d.title === "Access Code" ? { ...d, type: "double" } : d) }, { access_code: "1234" }, /"Access Code" is no longer of type string/);
  });

  it("refuses two definitions with the same label, one without a cf_ key, or a drop-down without options", async () => {
    await refused({ definitions: [...DEFINITIONS, { ...DEFINITIONS[4], field: "cf_string_40", title: "shingle color" }] }, { shingle_color: "Charcoal" }, /2 job custom fields named like "Shingle Color"/);
    await refused({ definitions: DEFINITIONS.map((d) => d.title === "Shingle Color" ? { ...d, field: "Shingle Color" } : d) }, { shingle_color: "Charcoal" }, /"Shingle Color" has no system key/);
    await refused({ definitions: DEFINITIONS.map((d) => d.title === "Project Manager" ? { ...d, options: [] } : d) }, { project_manager: "Avery Stone" }, /"Project Manager" is a drop-down with no options/);
  });

  it("refuses when settings cannot be read or have no job definitions", async () => {
    await refused({ settingsStatus: 500 }, { shingle_color: "Charcoal" }, /account settings could not be read, so the custom fields were not checked\. No write was sent/);
    await refused({ settings: { workflows: [], sources: [] } }, { shingle_color: "Charcoal" }, /did not include the job custom field definitions.*No write was sent/);
  });

  it("refuses a drop-down value that is not an option and lists the options", async () => {
    await refused({}, { lead_channel: "Referral" }, "\"Referral\" is not an option of Lead Channel. Options: Inbound, Outbound, Partner. No write was sent; retry with one of them.");
    await refused({}, { project_manager: "Someone Else" }, /Options: Taylor Brooks, Avery Stone\. No write was sent/);
  });

  it("refuses clearing a field JobNimbus marks required", async () => {
    for (const [name, label] of [["subdivision", "Subdivision"], ["access_code", "Access Code"], ["lead_channel", "Lead Channel"]] as const) {
      await refused({}, { [name]: null }, `"${label}" is required in JobNimbus and cannot be cleared. No write was sent.`);
    }
    // Required comes from settings: a date marked required cannot be cleared either.
    await refused({ definitions: DEFINITIONS.map((d) => d.title === "Install Date" ? { ...d, is_required: true } : d) }, { install_date: null }, /"Install Date" is required/);
  });

  it.each([["2026-02-30"], ["2026-13-01"], ["12/10/2026"], ["1765400000"], ["2026-06-15T12:00"], [1765400000]])("refuses the date %s before any request", async (value) => {
    const p = await refused({}, { install_date: value }, /install_date.*No write was sent/);
    expect(p.calls).toHaveLength(0);
  });

  it("refuses control characters, line breaks, empty text and text over 128 characters before any request", async () => {
    for (const value of ["Bad\u0001", "Two\nlines", "Tab\there", "Next\u0085line", "C1\u009fhere", "Line\u2028sep", "Block\u2029sep", "", "   ", "x".repeat(129)]) {
      const p = await refused({}, { shingle_color: value }, /custom_fields\.shingle_color.*No write was sent/);
      expect(p.calls).toHaveLength(0);
    }
    const ok = await draftOf(provider(), { shingle_color: "x".repeat(128) });
    expect(ok.status).toBe("draft_not_sent");
  });
});

describe("custom field dates", () => {
  it("writes YYYY-MM-DD as noon office time on both sides of the daylight saving changes", () => {
    expect(CUSTOM_DATE_OFFICE_TIME).toBe("12:00");
    // 2026: daylight time starts March 8 and ends November 1.
    expect(customDateToUnix("2026-03-07", "install_date")).toBe(Date.UTC(2026, 2, 7, 17) / 1000);
    expect(customDateToUnix("2026-03-09", "install_date")).toBe(Date.UTC(2026, 2, 9, 16) / 1000);
    expect(customDateToUnix("2026-10-31", "install_date")).toBe(Date.UTC(2026, 9, 31, 16) / 1000);
    expect(customDateToUnix("2026-11-02", "install_date")).toBe(Date.UTC(2026, 10, 2, 17) / 1000);
    expect(customDateToUnix("2028-02-29", "install_date")).toBe(Date.UTC(2028, 1, 29, 17) / 1000);
    expect(() => customDateToUnix("2027-02-29", "install_date")).toThrow(/not a real calendar day/);
    // A real day before 1970 is out of range, not "not a real calendar day".
    expect(() => customDateToUnix("1969-07-20", "install_date")).toThrow("Invalid custom_fields.install_date: 1969-07-20 is before 1970-01-01, the earliest date this server writes. No write was sent.");
    expect(customDateToUnix("1970-01-01", "install_date")).toBe(17 * 3600);
  });

  it("sends the Unix seconds under both keys and verifies the day on the read-back", async () => {
    for (const [day, unix] of [["2026-03-09", Date.UTC(2026, 2, 9, 16) / 1000], ["2026-11-02", Date.UTC(2026, 10, 2, 17) / 1000]] as const) {
      clearSharedSettingsCaches();
      const p = provider();
      const done = await draftAndConfirm(p, { install_date: day });
      expect(done).toMatchObject({ status: "updated", verified: true });
      expect(p.writes()[0]!.body).toEqual({ cf_date_4: unix, "Install Date": unix });
    }
  });

  it("clears the date with null: 0 under both keys", async () => {
    const p = provider();
    const draft = await draftOf(p, { install_date: null });
    expect(draft.changes).toEqual([{ field: "custom_field", label: "Install Date", from: "2026-03-02", to: null, from_unix: MARCH_2_NOON, to_unix: null }]);
    const done = await draftAndConfirm(provider(), { install_date: null });
    expect(done).toMatchObject({ status: "updated", verified: true });
    const { cf_date_4: _a, "Install Date": _b, ...noDate } = baseJob;
    const already = await draftOf(provider({ job: { ...noDate, cf_date_4: 0 } }), { install_date: null });
    expect(already.status).toBe("unchanged");
    expect(already.warnings).toEqual(["\"Install Date\" is already empty; it is left as it is."]);
  });
});

describe("custom field confirm", () => {
  it("sends one PUT with only the changed custom fields under the cf_ key and the label", async () => {
    const p = provider();
    const done = await draftAndConfirm(p, { shingle_color: "Charcoal", lead_channel: "Inbound", project_manager: null });
    expect(done).toMatchObject({ status: "updated", verified: true, warnings: ["\"Lead Channel\" is already \"Inbound\"; it is left as it is."] });
    expect(p.writes()).toHaveLength(1);
    expect(p.writes()[0]!.body).toEqual({ cf_string_24: "Charcoal", "Shingle Color": "Charcoal", cf_string_25: "", "Project Manager": "" });
    // The read-back reads the whole job too.
    const reads = p.calls.filter((c) => c.method === "GET" && c.path === "jobs/job-1");
    expect(reads.every((c) => c.search === "")).toBe(true);
  });

  it("sends custom fields with a description change in the same PUT", async () => {
    const p = provider();
    await draftAndConfirm(p, { access_code: "2468#" }, { description: "New text" });
    expect(p.writes()[0]!.body).toEqual({ description: "New text", cf_string_22: "2468#", "Access Code": "2468#" });
  });

  it("refuses a draft_id made for other values, with no PUT", async () => {
    const p = provider();
    const c = client(p);
    const draft = await c.updateJob({ jnid: "job-1", custom_fields: { shingle_color: "Charcoal" } }) as unknown as Draft;
    const other = await c.updateJob({ jnid: "job-1", custom_fields: { shingle_color: "Slate" }, confirm: true, draft_id: draft.draft_id }) as unknown as Draft;
    expect(other.status).toBe("blocked_changed_since_draft");
    expect(other.draft_id).not.toBe(draft.draft_id);
    const date = await c.updateJob({ jnid: "job-1", custom_fields: { install_date: "2026-06-16" }, confirm: true, draft_id: (await c.updateJob({ jnid: "job-1", custom_fields: { install_date: "2026-06-15" } }) as unknown as Draft).draft_id }) as unknown as Draft;
    expect(date.status).toBe("blocked_changed_since_draft");
    expect(p.writes()).toHaveLength(0);
  });

  it("refuses when the job changed between draft and confirm, rebuilt from a fresh read", async () => {
    const p = provider();
    const c = client(p);
    const draft = await c.updateJob({ jnid: "job-1", custom_fields: { shingle_color: "Charcoal" } }) as unknown as Draft;
    p.setJob({ ...baseJob, cf_string_24: "Slate", "Shingle Color": "Slate" });
    const blocked = await c.updateJob({ jnid: "job-1", custom_fields: { shingle_color: "Charcoal" }, confirm: true, draft_id: draft.draft_id }) as unknown as Draft;
    expect(blocked.status).toBe("blocked_changed_since_draft");
    expect(blocked.changes[0]).toMatchObject({ from: "Slate", to: "Charcoal" });
    expect(p.writes()).toHaveLength(0);
    // A change to a requested field that is already at the value also invalidates the draft.
    const q = provider();
    const qc = client(q);
    const same = await qc.updateJob({ jnid: "job-1", custom_fields: { shingle_color: "Charcoal", project_manager: "Taylor Brooks" } }) as unknown as Draft;
    q.setJob({ ...baseJob, cf_string_25: "Avery Stone", "Project Manager": "Avery Stone" });
    expect((await qc.updateJob({ jnid: "job-1", custom_fields: { shingle_color: "Charcoal", project_manager: "Taylor Brooks" }, confirm: true, draft_id: same.draft_id }) as unknown as Draft).status).toBe("blocked_changed_since_draft");
    expect(q.writes()).toHaveLength(0);
  });
});

describe("custom field read-back", () => {
  it("names a field JobNimbus ignored as unconfirmed, without retrying", async () => {
    const p = provider({ jobAfterPut: () => baseJob });
    const done = await draftAndConfirm(p, { shingle_color: "Charcoal", access_code: "2468#" });
    expect(done).toMatchObject({ status: "updated", verified: false });
    expect(done.warnings).toEqual([
      "The update was sent, but the saved job does not show the new Access Code. Check it in JobNimbus; do not repeat the update.",
      "The update was sent, but the saved job does not show the new Shingle Color. Check it in JobNimbus; do not repeat the update.",
    ]);
    expect(p.writes()).toHaveLength(1);
  });

  it("checks both keys: a label left stale beside a saved cf_ key is unconfirmed", async () => {
    const p = provider({ jobAfterPut: (saved) => ({ ...saved, "Shingle Color": "Weathered Wood" }) });
    const done = await draftAndConfirm(p, { shingle_color: "Charcoal" });
    expect(done).toMatchObject({ verified: false });
    const q = provider({ jobAfterPut: (saved) => { const { "Shingle Color": _drop, ...rest } = saved; return rest; } });
    expect(await draftAndConfirm(q, { shingle_color: "Charcoal" })).toMatchObject({ verified: true });
  });

  it("counts a cleared field returned absent, blank, null or (dates) 0 as cleared", () => {
    const roof = { label: "Shingle Color", key: "cf_string_24", type: "string" as const, value: "" };
    const date = { label: "Install Date", key: "cf_date_4", type: "date" as const, value: 0 };
    const body = { cf_string_24: "", "Shingle Color": "", cf_date_4: 0, "Install Date": 0 };
    for (const saved of [{}, { cf_string_24: "", "Shingle Color": " " }, { cf_string_24: null, "Shingle Color": null, cf_date_4: null }, { cf_date_4: 0, "Install Date": 0 }]) {
      expect(unconfirmedFields(body, saved, [roof, date])).toEqual([]);
    }
    expect(unconfirmedFields(body, { cf_string_24: "Charcoal" }, [roof, date])).toEqual(["Shingle Color"]);
    expect(unconfirmedFields(body, { "Install Date": MARCH_2_NOON }, [roof, date])).toEqual(["Install Date"]);
    expect(unconfirmedFields(body, undefined, [roof, date])).toEqual(["Shingle Color", "Install Date"]);
    // A set field missing from both keys is not confirmed.
    expect(unconfirmedFields({ cf_string_24: "Charcoal" }, {}, [{ ...roof, value: "Charcoal" }])).toEqual(["Shingle Color"]);
  });
});

describe("an update without custom fields", () => {
  it("reads the job with fields, reads no settings for a description, and leaves custom fields out of its draft_id", async () => {
    const p = provider();
    const draft = await client(p).updateJob({ jnid: "job-1", description: "New text" }) as unknown as Draft;
    expect(p.settingsReads()).toBe(0);
    expect(p.calls.map((c) => [c.method, c.path, c.search.startsWith("?fields=")])).toEqual([["GET", "jobs/job-1", true]]);
    // The draft_id of an update without custom fields does not mention them.
    const current = { sales_rep: "rep-old", owners: ["rep-old"], source: 1, source_name: "Website", description: "Old text" };
    expect(draft.draft_id.slice(0, 9)).toBe(draftHash(["job-1", current, { description: "New text" }]));
  });

  it("custom_fields with every key undefined counts as nothing to change", () => {
    expect(() => parseUpdateJob({ jnid: "job-1", custom_fields: { shingle_color: undefined } })).toThrow(/Give at least one of/);
  });
});

describe("audit and usage logs", () => {
  type Bound = { query: string; values: unknown[] };
  class CaptureDb {
    private confirmations = new MemoryConfirmations();
    bound: Bound[] = [];
    audit: Row[] = [];
    prepare(query: string) {
      return {
        bind: (...values: unknown[]) => ({
          first: async () => null,
          run: async () => {
            this.bound.push({ query, values });
            if (query.includes("jobnimbus_confirmations")) return this.confirmations.run(query, values);
            if (query.startsWith("INSERT INTO audit_log")) this.audit.push({ id: values[0], action: values[3], target_id: values[4], outcome: "pending" });
            else if (query.startsWith("UPDATE audit_log")) Object.assign(this.audit.find((row) => row.id === values[3]) ?? {}, { outcome: values[1] });
            return { success: true, meta: { changes: 1 } };
          },
        }),
      };
    }
  }
  const env = (db: CaptureDb): McpHandlerEnv => ({ JOBNIMBUS_API_KEY: "test-key-never-returned", USER_ROLES: JSON.stringify({ "ops@summit-roofing.example": "ops" }), AUDIT_DB: db as never });
  const call = (args: Row) => new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "jobnimbus_update_job", arguments: args } }),
  });
  const text = async (response: Response) => JSON.parse(((await response.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text) as Row;

  it("audits the write as update_job with the job id only; no custom value reaches audit_log or tool_usage", async () => {
    const db = new CaptureDb();
    const p = provider();
    const custom_fields = { access_code: "SECRET-4321", shingle_color: "Mauve Unique", install_date: "2026-06-15" };
    const draft = await text(await handleMcpRequest(call({ jnid: "job-1", custom_fields }), env(db), "ops@summit-roofing.example", p.fetchMock));
    expect(draft.status).toBe("draft_not_sent");
    const done = await text(await handleMcpRequest(call({ jnid: "job-1", custom_fields, confirm: true, draft_id: draft.draft_id }), env(db), "ops@summit-roofing.example", p.fetchMock));
    expect(done).toMatchObject({ status: "updated", verified: true });
    expect(db.audit).toEqual([{ id: expect.any(String), action: "update_job", target_id: "job-1", outcome: "ok" }]);
    expect(db.bound.some((b) => b.query.includes("tool_usage"))).toBe(true);
    const everything = JSON.stringify(db.bound);
    for (const secret of ["SECRET-4321", "Mauve Unique", "Access Code", "2026-06-15", String(JUNE_15_NOON)]) expect(everything).not.toContain(secret);
  });
});

describe("over MCP", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  async function connect(profileConfig: AppConfig) {
    const server = createServer(profileConfig, provider().fetchMock);
    const mcp = new Client({ name: "custom-field-test", version: "1.0.0" });
    closeables.push(mcp, server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), mcp.connect(a)]);
    return mcp;
  }

  it("ops advertises custom_fields with the six keys; readonly has no jobnimbus_update_job", async () => {
    const ops = await connect({ ...config, permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS] });
    const tool = (await ops.listTools()).tools.find((t) => t.name === "jobnimbus_update_job")!;
    expect(tool.title).toBe("Update JobNimbus job, or rename a contact");
    const custom = (tool.inputSchema.properties as Record<string, { properties: Row; additionalProperties: unknown }>).custom_fields!;
    expect(Object.keys(custom.properties)).toEqual(["subdivision", "access_code", "lead_channel", "install_date", "shingle_color", "project_manager"]);
    expect(custom.additionalProperties).toBe(false);
    expect(ops.getInstructions()).toContain("six custom fields");
    const readonly = await connect({ ...config, permissionProfile: "readonly", allowedTools: [...READONLY_TOOLS] });
    expect((await readonly.listTools()).tools.some((t) => t.name === "jobnimbus_update_job")).toBe(false);
  });
});

it.each([{ visible: false }, { is_active: "false" }, { is_currency: "true" }, { title: "Shingle-Color" }])("rechecks upstream privacy before another preview or confirm %j", async change => {
  const definitions = structuredClone(DEFINITIONS);
  const p = provider({ definitions });
  const c = client(p);
  const args = { jnid: "job-1", custom_fields: { shingle_color: "Slate" } };
  const draft = await c.updateJob(args);
  if (!("draft_id" in draft)) throw new Error("Expected a draft");
  expect(draft.status).toBe("draft_not_sent");
  Object.assign(definitions[4]!, change);
  await expect(c.updateJob({ ...args, confirm: true, draft_id: draft.draft_id })).rejects.toThrow(/No write was sent/);
  await expect(c.updateJob(args)).rejects.toThrow(/No write was sent/);
  expect(p.writes()).toEqual([]);
});

it("does not overwrite a conflicting label after the preview", async () => {
  const p = provider();
  const c = client(p);
  const args = { jnid: "job-1", custom_fields: { shingle_color: "Slate" } };
  const draft = await c.updateJob(args);
  if (!("draft_id" in draft)) throw new Error("Expected a draft");
  p.setJob({ ...baseJob, "Shingle Color": "Different" });
  await expect(c.updateJob({ ...args, confirm: true, draft_id: draft.draft_id })).rejects.toThrow(/conflict.*No write was sent/);
  expect(p.writes()).toEqual([]);
});
