import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { buildDemoDataset } from "../src/demo/dataset/index.js";
import { createDemoFetch } from "../src/demo/fetch.js";
import { DEMO_API_KEY, jobNimbusHandlers } from "../src/demo/jobnimbus-api.js";
import { demoPdf } from "../src/demo/pdf.js";
import { createDemoState, emptyTables, type DemoDataset, type DemoState, type Row } from "../src/demo/state.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { downloadJobFile } from "../src/jobnimbus/job-file.js";
import { taskTypesOf, workflowsOf } from "../src/jobnimbus/settings.js";
import { parseUserDirectory } from "../src/jobnimbus/user-directory.js";
import { SETTINGS } from "./support/settings-fixture.js";

// Wednesday 2026-12-16, 10:30 in the office.
const NOW = Date.UTC(2026, 11, 16, 15, 30);
const NOW_S = NOW / 1000;

function job(overrides: Row = {}): Row {
  return {
    jnid: "job-test-1", number: "4101", name: "1 Test St", type: "job", is_active: true,
    record_type: 1, record_type_name: "Retail", status: 103, status_name: "Estimate Sent",
    date_created: NOW_S - 86_400 * 10, date_updated: NOW_S - 86_400 * 2, date_status_change: NOW_S - 86_400 * 2,
    primary: { id: "contact-test-1", type: "contact", name: "Test Person" },
    ...overrides,
  };
}

function smallDataset(): DemoDataset {
  const tables = emptyTables();
  tables.jobs.push(job(), job({ jnid: "job-test-2", number: "4102", name: "2 Test St" }));
  tables.tasks.push({ jnid: "task-test-1", title: "Call back", record_type_name: "Follow-Up Call", is_active: true, is_completed: false,
    date_start: NOW_S, related: [{ id: "job-test-1", type: "job" }], date_created: NOW_S - 3600 });
  return {
    account: "acct-test",
    apiUser: { id: "user-api", name: "Demo Assistant" },
    settings: SETTINGS,
    users: [{ id: "user-api", first_name: "Demo", last_name: "Assistant", email: "assistant@summit-roofing.example", is_active: true }],
    usersUpdated: NOW_S - 86_400,
    tables,
    files: {},
  };
}

const PERMIT_PDF = demoPdf(["DEMO - fictional document - Summit Roofing Co.", "Building Permit MH-TEST"]);

/** The small dataset plus one record of every other kind the router serves. */
function apiDataset(): DemoDataset {
  const dataset = smallDataset();
  dataset.settings = {
    ...SETTINGS,
    workflows: [...SETTINGS.workflows, { id: 9, object_type: "workorder", name: "Roofing", is_active: true, status: [{ id: 901, name: "New", order: 1, is_active: true }] }],
  };
  dataset.users.push(
    { id: "user-rep", first_name: "Riley", last_name: "Chen", email: "riley@summit-roofing.example", is_active: true },
    { id: "user-old", first_name: "Drew", last_name: "Palmer", email: "drew@summit-roofing.example", is_active: false },
  );
  const { tables } = dataset;
  tables.jobs.push(job({ jnid: "job-test-gone", number: "4099", name: "9 Gone St", is_active: false }));
  tables.contacts.push({ jnid: "contact-test-1", number: "8101", type: "contact", display_name: "Test Person", first_name: "Test", last_name: "Person",
    record_type: 3, record_type_name: "Customer", status: 301, status_name: "Active", is_active: true, date_created: NOW_S - 86_400 * 20 });
  tables.activities.push(
    { jnid: "note-test-1", type: "activity", record_type_name: "Note", note: "Measured the roof.", is_editable: true, is_active: true, is_private: false,
      primary: { id: "job-test-1", type: "job", name: "1 Test St", number: "4101" }, related: [], date_created: NOW_S - 86_400 * 3, created_by: "user-rep", created_by_name: "Riley Chen" },
    { jnid: "email-test-1", type: "activity", record_type_name: "Email", note: "<b>Hello</b>\nThanks.\nEmail received from: Test Person (test.person@example.com)",
      is_editable: false, is_active: true, primary: { id: "job-test-1", type: "job" }, related: [], date_created: NOW_S - 86_400 * 2 },
  );
  tables.files.push({ jnid: "file-test-permit", filename: "Permit MH-TEST.pdf", content_type: "application/pdf", size: PERMIT_PDF.length,
    record_type: 1, record_type_name: "Permit", is_private: false, is_active: true, primary: { id: "job-test-1", type: "job" }, related: [{ id: "job-test-1", type: "job" }],
    date_created: NOW_S - 86_400 * 5, date_updated: NOW_S - 86_400 * 5 });
  dataset.files["file-test-permit"] = PERMIT_PDF;
  tables.estimates.push({ jnid: "estimate-test-1", number: "1001", type: "estimate", status_name: "Sent", is_active: true, total: 1000,
    related: [{ id: "job-test-1", type: "job", number: "4101", name: "1 Test St" }], date_created: NOW_S - 86_400 * 4 });
  tables.payments.push({ jnid: "payment-test-1", type: "payment", total: 500, is_active: true, related: [{ id: "job-test-1", type: "job" }], date_created: NOW_S - 86_400 });
  tables.products.push({ jnid: "product-test-1", name: "Subcontractor Labor", item_type: "labor", is_active: true, uoms: [{ uom: "EA", material: { cost: 0, price: 0 }, labor: { cost: 0, price: 0 } }] });
  return dataset;
}

describe("demo state", () => {
  it("copies the dataset, so writes never change it or a later state", () => {
    const dataset = smallDataset();
    const state = createDemoState(dataset, () => NOW);
    state.tables.jobs.get("job-test-1")!.name = "Changed";
    state.tables.jobs.delete("job-test-2");
    expect(dataset.tables.jobs[0]!.name).toBe("1 Test St");
    const again = createDemoState(dataset, () => NOW);
    expect(again.tables.jobs.get("job-test-1")!.name).toBe("1 Test St");
    expect(again.tables.jobs.size).toBe(2);
  });

  it("gives new ids per table and numbers that continue the dataset's", () => {
    const state = createDemoState(smallDataset(), () => NOW);
    expect([state.newId("jobs"), state.newId("jobs"), state.newId("activities")]).toEqual(["job-new-1", "job-new-2", "activity-new-1"]);
    expect(state.nextNumber("jobs")).toBe("4103");
    expect(state.nextNumber("workorders")).toBe("1");
    expect(state.nowSeconds()).toBe(NOW_S);
  });

  it("finds a job status by workflow name or id, loosely, with its ids", () => {
    const state = createDemoState(smallDataset(), () => NOW);
    expect(state.jobStatus("Retail", "signed contract")).toEqual({ workflow: { id: 1, name: "Retail" }, status: { id: 104, name: "Signed Contract" } });
    expect(state.jobStatus(4, "Lead")).toEqual({ workflow: { id: 4, name: "Service" }, status: { id: 401, name: "Lead" } });
    expect(state.jobStatus("Retail", "Claim Filed")).toBeNull();
    expect(state.jobStatus("Nope", "Lead")).toBeNull();
  });

  it("onJobWrite records a Status Changed activity with the old and new status ids, and tells listeners", () => {
    const state = createDemoState(smallDataset(), () => NOW);
    const heard: string[] = [];
    state.addJobWriteListener((jnid) => heard.push(jnid));
    const before = { ...state.tables.jobs.get("job-test-1")! };
    const after = { ...before, status: 104, status_name: "Signed Contract" };
    state.onJobWrite(before, after);
    const activities = [...state.tables.activities.values()];
    expect(activities).toEqual([{
      jnid: "activity-new-1", type: "activity", record_type_name: "Status Changed", is_status_change: true, is_active: true, is_editable: false, is_private: false,
      note: "Status changed from Estimate Sent to Signed Contract",
      primary: { id: "job-test-1", type: "job", number: "4101", name: "1 Test St", old_status: 103, new_status: 104 },
      related: [{ id: "job-test-1", type: "job", number: "4101", name: "1 Test St" }, { id: "contact-test-1", type: "contact", name: "Test Person" }],
      created_by: "user-api", created_by_name: "Demo Assistant", date_created: NOW_S, date_updated: NOW_S,
    }]);
    expect(heard).toEqual(["job-test-1"]);
  });

  it("onJobWrite records nothing when the status is the same, and still tells listeners", () => {
    const state = createDemoState(smallDataset(), () => NOW);
    const heard: string[] = [];
    const stop = state.addJobWriteListener((jnid) => heard.push(jnid));
    const before = state.tables.jobs.get("job-test-2")!;
    state.onJobWrite(before, { ...before, name: "Renamed" });
    state.onJobWrite(undefined, job({ jnid: "job-new-1" }));
    stop();
    state.onJobWrite(before, { ...before, name: "Again" });
    expect(state.tables.activities.size).toBe(0);
    expect(heard).toEqual(["job-test-2", "job-new-1"]);
  });

  it("onTaskWrite records Task Completed and Task Incompleted when completion changes", () => {
    const state = createDemoState(smallDataset(), () => NOW);
    const task = state.tables.tasks.get("task-test-1")!;
    state.onTaskWrite(task, { ...task, title: "Call back today" });
    state.onTaskWrite(task, { ...task, is_completed: true });
    state.onTaskWrite({ ...task, is_completed: true }, { ...task, is_completed: false });
    const events = [...state.tables.activities.values()].map((a) => [a.record_type_name, a.primary]);
    expect(events).toEqual([
      ["Task Completed", { id: "task-test-1", type: "task", name: "Call back" }],
      ["Task Incompleted", { id: "task-test-1", type: "task", name: "Call back" }],
    ]);
    const completed = [...state.tables.activities.values()][0]!;
    expect(completed).toMatchObject({ is_active: true, is_status_change: false, date_created: NOW_S, related: [{ id: "job-test-1", type: "job" }] });
  });
});

describe("demo PDF", () => {
  const latin1 = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);

  it("is a whole PDF whose cross-reference offsets point at its objects", () => {
    const bytes = demoPdf(["First line", "Second line"]);
    const text = latin1(bytes);
    expect(text.startsWith("%PDF-1.4\n")).toBe(true);
    expect(text.endsWith("%%EOF\n")).toBe(true);
    const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)![1]);
    expect(text.slice(startxref, startxref + 4)).toBe("xref");
    const offsets = [...text.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(offsets).toHaveLength(5);
    offsets.forEach((offset, index) => expect(text.slice(offset, offset + 8)).toBe(`${index + 1} 0 obj\n`));
    const length = Number(/\/Length (\d+) >>\nstream\n/.exec(text)![1]);
    const start = text.indexOf("stream\n") + "stream\n".length;
    expect(text.slice(start + length)).toMatch(/^\nendstream\n/);
  });

  it("carries the text lines, escaped, and no author, producer or dates", () => {
    const text = latin1(demoPdf(["Permit (copy) for 418 Birch Ln", "Path a\\b"]));
    expect(text).toContain("(Permit \\(copy\\) for 418 Birch Ln) Tj");
    expect(text).toContain("(Path a\\\\b) Tj");
    for (const key of ["/Author", "/Producer", "/Creator", "/CreationDate", "/ModDate", "/Info"]) expect(text).not.toContain(key);
  });

  it("is ASCII and the same bytes every time", () => {
    const a = demoPdf(["Same text"]);
    expect(a.every((byte) => byte === 0x0a || (byte >= 0x20 && byte <= 0x7e))).toBe(true);
    expect(demoPdf(["Same text"])).toEqual(a);
  });

  it("refuses text that is not printable ASCII", () => {
    expect(() => demoPdf(["Caf\u00e9"])).toThrow(/ASCII/);
    expect(() => demoPdf(["tab\there"])).toThrow(/ASCII/);
  });

  it("pads to a minimum size and stays a valid PDF", () => {
    const bytes = demoPdf(["Large file"], { minBytes: 50_000 });
    expect(bytes.length).toBeGreaterThanOrEqual(50_000);
    expect(bytes.length).toBeLessThan(50_100);
    const text = latin1(bytes);
    const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)![1]);
    expect(text.slice(startxref, startxref + 4)).toBe("xref");
  });
});

// ---- The /api1 router ----

const BASE = "https://app.jobnimbus.com/api1";
const AUTH = { Authorization: `Bearer ${DEMO_API_KEY}` };

function api(dataset = apiDataset()) {
  const state = createDemoState(dataset, () => NOW);
  const demoFetch = createDemoFetch(jobNimbusHandlers(state));
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = AUTH) => {
    const response = await demoFetch(`${BASE}/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    const text = await response.text();
    return { status: response.status, headers: response.headers, json: text ? JSON.parse(text) as Row : null };
  };
  return { state, demoFetch, call, get: (path: string) => call("GET", path) };
}
const query = (params: Record<string, unknown>) => new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]))).toString();

describe("demo JobNimbus API: access and errors", () => {
  it("answers 401 without the demo bearer, so a real key never works here", async () => {
    const { call } = api();
    expect((await call("GET", "jobs", undefined, {})).status).toBe(401);
    expect((await call("GET", "jobs", undefined, { Authorization: "Bearer real-looking-key" })).status).toBe(401);
    expect((await call("GET", "jobs")).status).toBe(200);
  });

  it("answers 404 for paths it does not serve and 405 for methods it does not accept", async () => {
    const { call, get } = api();
    expect(await get("invoices")).toMatchObject({ status: 404, json: { message: "Not supported by the demo backend" } });
    expect((await get("jobs/job-test-1/notes")).status).toBe(404);
    expect((await get("payments/payment-test-1")).status).toBe(404);
    expect((await call("DELETE", "jobs/job-test-1")).status).toBe(405);
    expect((await call("POST", "payments", {})).status).toBe(405);
    expect((await call("PUT", "v2/estimates/estimate-test-1", {})).status).toBe(405);
  });

  it("answers 404 for an unknown id and returns an inactive record as it is", async () => {
    const { get } = api();
    expect((await get("jobs/job-nope")).status).toBe(404);
    expect((await get("v2/estimates/estimate-nope")).status).toBe(404);
    expect(await get("jobs/job-test-gone")).toMatchObject({ status: 200, json: { jnid: "job-test-gone", is_active: false } });
  });

  it("answers 400 with a message for a bad filter, an unknown parameter or a bad body", async () => {
    const { call, get } = api();
    expect(await get(`jobs?${query({ filter: { must: [{ exists: { field: "zip" } }] } })}`)).toMatchObject({ status: 400, json: { message: "unsupported filter clause \"exists\"" } });
    expect((await get("jobs?page=2")).status).toBe(400);
    expect((await get("jobs/job-test-1?size=2")).status).toBe(400);
    expect((await call("POST", "tasks", [1, 2])).status).toBe(400);
    const raw = await api().demoFetch(`${BASE}/tasks`, { method: "POST", headers: AUTH, body: "{not json" });
    expect(raw.status).toBe(400);
  });
});

describe("demo JobNimbus API: reads", () => {
  it("serves settings and users in the shapes the real parsers accept", async () => {
    const { get } = api();
    const settings = (await get("account/settings")).json;
    expect(workflowsOf(settings, "job").map((w) => w.name)).toEqual(["Retail", "Insurance", "Service", "Service Plan", "Storm Response"]);
    expect(workflowsOf(settings, "workorder").map((w) => w.name)).toEqual(["Roofing"]);
    expect(taskTypesOf(settings).filter((t) => t.is_active).map((t) => t.name)).toContain("Follow-Up Call");
    const users = parseUserDirectory((await get("account/users")).json);
    expect(users.users).toEqual([
      { id: "user-api", name: "Demo Assistant", is_active: true },
      { id: "user-rep", name: "Riley Chen", is_active: true },
      { id: "user-old", name: "Drew Palmer", is_active: false },
    ]);
    expect(users.date_updated).toBe(NOW_S - 86_400);
  });

  it("lists under results, activity or files, with the total in count", async () => {
    const { get } = api();
    const jobs = await get(`jobs?${query({ size: "1", fields: "jnid,number", sort_field: "number", sort_direction: "asc" })}`);
    expect(jobs.json).toEqual({ count: 3, results: [{ jnid: "job-test-gone", number: "4099" }] });
    const notes = await get(`activities?${query({ filter: { must: [{ term: { record_type_name: "note" } }] } })}`);
    expect(notes.json).toMatchObject({ count: 1, activity: [{ jnid: "note-test-1" }] });
    expect(notes.json).not.toHaveProperty("results");
    const files = await get(`files?${query({ filter: { must: [{ term: { is_active: true } }], should: [{ term: { "primary.id": "job-test-1" } }], minimum_should_match: 1 } })}`);
    expect(files.json).toMatchObject({ count: 1, files: [{ jnid: "file-test-permit", record_type_name: "Permit" }] });
  });

  it("serves the finance lists and single records", async () => {
    const { get } = api();
    expect((await get(`v2/estimates?${query({ filter: { must: [{ term: { "related.id": "job-test-1" } }] } })}`)).json).toMatchObject({ count: 1, results: [{ jnid: "estimate-test-1" }] });
    expect((await get("v2/estimates/estimate-test-1?fields=jnid,total")).json).toEqual({ jnid: "estimate-test-1", total: 1000 });
    expect((await get("payments")).json).toMatchObject({ count: 1, results: [{ jnid: "payment-test-1" }] });
    expect((await get("budgets")).json).toEqual({ count: 0, results: [] });
    expect((await get("v2/products?size=100&from=0")).json).toMatchObject({ count: 1, results: [{ name: "Subcontractor Labor" }] });
    for (const path of ["v2/invoices", "v2/materialorders", "v2/workorders"]) expect((await get(path)).json).toEqual({ count: 0, results: [] });
  });

  it("returns copies: changing an answer does not change the account", async () => {
    const { get } = api();
    const first = (await get("jobs/job-test-1")).json!;
    first.name = "Changed by a reader";
    expect((await get("jobs/job-test-1")).json).toMatchObject({ name: "1 Test St" });
  });
});

describe("demo JobNimbus API: file downloads", () => {
  it("redirects a file to the demo file host, which returns the PDF with its exact length", async () => {
    const { get, demoFetch } = api();
    const answer = await get("files/file-test-permit");
    expect(answer.status).toBe(302);
    const location = answer.headers.get("location")!;
    expect(location).toBe("https://files.jobnimbus.com/demo/file-test-permit.pdf");
    const file = await demoFetch(location);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("application/pdf");
    expect(file.headers.get("content-length")).toBe(String(PERMIT_PDF.length));
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect(bytes).toEqual(PERMIT_PDF);
    expect(new TextDecoder("latin1").decode(bytes.subarray(0, 5))).toBe("%PDF-");
  });

  it("works with the real download code", async () => {
    const { demoFetch } = api();
    const bytes = await downloadJobFile("file-test-permit", PERMIT_PDF.length, { baseUrl: BASE, apiKey: DEMO_API_KEY, timeoutMs: 5_000, fetch: demoFetch });
    expect(bytes).toEqual(PERMIT_PDF);
  });

  it("answers 404 for an unknown file on either host", async () => {
    const { get, demoFetch } = api();
    expect((await get("files/file-nope")).status).toBe(404);
    expect((await demoFetch("https://files.jobnimbus.com/demo/file-nope.pdf")).status).toBe(404);
  });
});

describe("demo JobNimbus API: writes and their effects", () => {
  it("a job status change records a Status Changed activity that the activity list returns", async () => {
    const { call, get } = api();
    const saved = await call("PUT", "jobs/job-test-1", { status_name: "Signed Contract" });
    expect(saved.json).toMatchObject({ jnid: "job-test-1", status: 104, status_name: "Signed Contract", date_status_change: NOW_S, date_updated: NOW_S });
    const changes = await get(`activities?${query({ filter: { must: [{ term: { is_status_change: true } }, { term: { "primary.type": "job" } }, { range: { date_created: { gte: NOW_S - 60 } } }] } })}`);
    expect(changes.json).toMatchObject({ count: 1, activity: [{ record_type_name: "Status Changed", primary: { id: "job-test-1", old_status: 103, new_status: 104 } }] });
  });

  it("refuses a status that is not in the job's workflow", async () => {
    const { call } = api();
    expect(await call("PUT", "jobs/job-test-1", { status_name: "Claim Filed" })).toMatchObject({ status: 400 });
  });

  it("a job update keeps custom field keys and labels as sent", async () => {
    const { call, get } = api();
    await call("PUT", "jobs/job-test-1", { cf_string_21: "Stonegate", Subdivision: "Stonegate", sales_rep: "user-rep" });
    expect((await get("jobs/job-test-1")).json).toMatchObject({ cf_string_21: "Stonegate", Subdivision: "Stonegate", sales_rep: "user-rep", sales_rep_name: "Riley Chen" });
  });

  it("creates a job for an existing contact with ids, number, status ids and names filled in", async () => {
    const { call, get } = api();
    const created = await call("POST", "jobs", { name: "5 New Rd", record_type_name: "Service", status_name: "Lead", primary: { id: "contact-test-1" }, address_line1: "5 New Rd", source_name: "Website", sales_rep: "user-rep", owners: [{ id: "user-rep" }] });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({
      jnid: "job-new-1", number: "4103", type: "job", is_active: true, customer: "acct-test",
      record_type: 4, record_type_name: "Service", status: 401, status_name: "Lead",
      primary: { id: "contact-test-1", type: "contact", name: "Test Person", number: "8101" },
      source: 1, source_name: "Website", sales_rep_name: "Riley Chen", date_created: NOW_S, created_by: "user-api",
    });
    expect((await get("jobs/job-new-1")).status).toBe(200);
    expect(await call("POST", "jobs", { name: "x", record_type_name: "Service", status_name: "Lead", primary: { id: "contact-nope" } })).toMatchObject({ status: 400 });
    expect(await call("POST", "jobs", { name: "x", record_type_name: "Gutters", status_name: "Lead", primary: { id: "contact-test-1" } })).toMatchObject({ status: 400 });
  });

  it("creates and renames a contact in a known workflow", async () => {
    const { call } = api();
    const created = await call("POST", "contacts", { first_name: "Nina", last_name: "Vale", record_type_name: "Customer", status_name: "Active", home_phone: "5555550123" });
    expect(created.json).toMatchObject({ jnid: "contact-new-1", number: "8102", display_name: "Nina Vale", record_type: 3, status: 301, is_active: true });
    const renamed = await call("PUT", "contacts/contact-new-1", { last_name: "Vale-Hart", display_name: "Nina Vale-Hart" });
    expect(renamed.json).toMatchObject({ last_name: "Vale-Hart", display_name: "Nina Vale-Hart" });
    expect(await call("POST", "contacts", { first_name: "X", record_type_name: "Supplier", status_name: "Active" })).toMatchObject({ status: 400 });
    expect(await call("POST", "contacts", { record_type_name: "Customer", status_name: "Active" })).toMatchObject({ status: 400 });
  });

  it("completing a task records Task Completed; is_active false deactivates it", async () => {
    const { call, get } = api();
    const created = await call("POST", "tasks", { title: "Inspect gutters", date_start: NOW_S + 3600, record_type_name: "inspection", related: [{ id: "job-test-1" }], owners: [{ id: "user-rep" }] });
    expect(created.json).toMatchObject({ jnid: "task-new-1", record_type_name: "Inspection", record_type: 3, is_completed: false, is_active: true,
      related: [{ id: "job-test-1", type: "job", number: "4101", name: "1 Test St" }], owners: [{ id: "user-rep" }] });
    await call("PUT", "tasks/task-new-1", { is_completed: true });
    const events = await get(`activities?${query({ filter: { must: [{ term: { record_type_name: "Task Completed" } }, { term: { "primary.type": "task" } }] } })}`);
    expect(events.json).toMatchObject({ count: 1, activity: [{ primary: { id: "task-new-1", type: "task" } }] });
    await call("PUT", "tasks/task-new-1", { is_active: false });
    expect((await get("tasks/task-new-1")).json).toMatchObject({ is_active: false, is_completed: true });
    expect(await call("POST", "tasks", { title: "x", date_start: NOW_S, record_type_name: "Legacy Task" })).toMatchObject({ status: 400 });
    expect(await call("POST", "tasks", { title: "x", date_start: NOW_S, record_type_name: "Task", related: [{ id: "job-nope" }] })).toMatchObject({ status: 400 });
  });

  it("creates a note as the API user and changes the text of an editable one only", async () => {
    const { call } = api();
    const note = await call("POST", "activities", { note: "Called the client.", record_type_name: "Note", primary: { id: "job-test-1" }, owners: [{ id: "user-rep" }] });
    expect(note.json).toMatchObject({ jnid: "activity-new-1", record_type_name: "Note", is_editable: true, is_active: true, created_by: "user-api", created_by_name: "Demo Assistant",
      owners: [{ id: "user-api" }], primary: { id: "job-test-1", type: "job", name: "1 Test St", number: "4101" } });
    expect((await call("PUT", "activities/note-test-1", { note: "Measured the roof twice." })).json).toMatchObject({ note: "Measured the roof twice." });
    expect(await call("PUT", "activities/email-test-1", { note: "Edited" })).toMatchObject({ status: 400 });
    expect(await call("PUT", "activities/note-test-1", { is_active: false })).toMatchObject({ status: 400 });
    expect(await call("POST", "activities", { note: "x", record_type_name: "Email", primary: { id: "job-test-1" } })).toMatchObject({ status: 400 });
  });

  it("saves a work order and reads it back with the all-day date as MM/DD/YYYY", async () => {
    const { call, get } = api();
    const created = await call("POST", "v2/workorders", {
      type: "workorder", customer: "acct-test", related: [{ id: "job-test-1", type: "job" }], record_type: 9, record_type_name: "Roofing", status: 901, status_name: "New",
      is_active: true, all_day: true, all_day_start_date: "2026-12-16", all_day_end_date: "2026-12-16", date_start: NOW_S, date_end: NOW_S,
      customer_note: "Note", internal_note: "Note", items: [], template_id: "tpl-summit-wo",
    });
    expect(created.json).toMatchObject({ jnid: "workorder-new-1", number: "1" });
    expect((await get("v2/workorders/workorder-new-1")).json).toMatchObject({ all_day_start_date: "12/16/2026", all_day_end_date: "12/16/2026", template_id: "tpl-summit-wo", attachment_id: expect.any(String) });
    expect(await call("POST", "v2/workorders", { record_type_name: "Roofing", related: [{ id: "job-nope", type: "job" }] })).toMatchObject({ status: 400 });
  });
});

describe("demo JobNimbus API through the real client", () => {
  const config = loadConfig({ JOBNIMBUS_API_KEY: DEMO_API_KEY, OPS_MCP_PROFILE: "ops" });
  const client = (state?: DemoState) => new JobNimbusClient(config, createDemoFetch(jobNimbusHandlers(state ?? createDemoState(apiDataset(), () => NOW))));

  it("moves a job to another status and the change is recorded", async () => {
    const state = createDemoState(apiDataset(), () => NOW);
    const result = await client(state).updateJobStatus({ jnid: "job-test-1", statusName: "signed contract" });
    expect(result).toMatchObject({ status: "updated", previous_status: "Estimate Sent", new_status: "Signed Contract", warnings: [] });
    expect([...state.tables.activities.values()].filter((a) => a.record_type_name === "Status Changed")).toHaveLength(1);
  });

  it("creates a task and completes it with no warnings", async () => {
    const c = client();
    const created = await c.createTask({ title: "Measure", dateStart: "2026-12-17T08:00", recordTypeName: "Site Visit", relatedId: "job-test-1", ownerIds: ["user-rep"], description: "Bring the ladder." });
    expect(created.warnings).toEqual([]);
    const done = await c.updateTask({ jnid: created.jnid as string, isCompleted: true });
    expect(done.warnings).toEqual([]);
  });

  it("returns the permit PDF of a job", async () => {
    const result = await client().getJobFile({ job_jnid: "job-test-1", file_jnid: "file-test-permit" });
    expect(result.info.file).toMatchObject({ record_type_name: "Permit", size_bytes: PERMIT_PDF.length });
    expect(Buffer.from(result.resource.blob, "base64")).toEqual(Buffer.from(PERMIT_PDF));
  });
});

describe("demo JobNimbus API with the demo dataset", () => {
  it("serves the dataset's settings and users in the shapes the real parsers accept", async () => {
    const { get } = api(buildDemoDataset(NOW));
    const settings = (await get("account/settings")).json;
    expect(workflowsOf(settings, "job").filter((w) => w.is_active).map((w) => w.name)).toEqual(["Retail", "Insurance", "Service", "Service Plan"]);
    expect(workflowsOf(settings, "contact").map((w) => w.name)).toEqual(["Customer", "Commercial", "Vendor"]);
    expect(workflowsOf(settings, "workorder").map((w) => w.name)).toEqual(["Roofing", "Gutters", "Siding"]);
    expect(taskTypesOf(settings).filter((t) => t.is_active).map((t) => t.name)).toEqual(["Task", "Appointment", "Inspection", "Follow-Up Call", "Site Visit"]);
    const users = parseUserDirectory((await get("account/users")).json).users;
    expect(users).toHaveLength(11);
    expect(users.filter((user) => !user.is_active).map((user) => user.name)).toEqual(["Drew Palmer"]);
    expect(users.map((user) => user.name)).toContain("Demo Assistant");
  });

  it("lists every record kind of the dataset with its list key", async () => {
    const { get } = api(buildDemoDataset(NOW));
    for (const [path, key] of [["contacts", "results"], ["jobs", "results"], ["tasks", "results"], ["activities", "activity"], ["files", "files"], ["payments", "results"],
      ["budgets", "results"], ["v2/estimates", "results"], ["v2/invoices", "results"], ["v2/materialorders", "results"], ["v2/workorders", "results"], ["v2/products", "results"]] as const) {
      const answer = await get(`${path}?size=1`);
      expect(answer.status, path).toBe(200);
      expect((answer.json![key] as unknown[]).length, path).toBe(1);
      expect(answer.json!.count as number, path).toBeGreaterThan(1);
    }
  });
});
