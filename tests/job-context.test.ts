import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { resolvePermissions } from "../src/mcp/permissions.js";
import { createServer } from "../src/server.js";
import { getJobContext } from "../src/jobnimbus/job-context.js";
import { SETTINGS } from "./support/settings-fixture.js";

const config = loadConfig({ JOBNIMBUS_API_KEY: "context-test-secret" });
const job = { jnid: "job-1", number: "101", name: "Test roof", status_name: "Job Scheduled", primary: { id: "contact-1", name: "Test Client", type: "contact" }, address_line1: "1 Test St", owners: [{ id: "user-1", name: "Supervisor", email: "private@example.com" }], sales_rep: "user-2", sales_rep_name: "Sales Person", invoice: "hidden" };
const contact = { jnid: "contact-1", number: "202", display_name: "Test Client", company: "Test Company", email: "client@example.com", mobile_phone: "5550000001", home_phone: "", work_phone: "5550000003", secret_field: "hidden" };
const note = { jnid: "note-1", note: "Roof inspected", primary: { id: "job-1" }, record_type_name: "Note", is_active: true, date_created: 123, date_updated: 124, created_by: "user-1", created_by_name: "Supervisor", secret: "hidden" };
const task = { jnid: "task-1", title: "Schedule repair", related: [{ id: "job-1" }], is_completed: false, is_active: true, date_start: 200, date_end: 300, priority: 1, owners: [{ id: "user-1", name: "Supervisor", email: "private@example.com" }], description: "hidden" };
const file = { jnid: "file-1", filename: "contract.pdf", content_type: "application/pdf", size: 1000, date_created: 1, date_updated: 2, record_type: 1, record_type_name: "Document", is_private: false, primary: { id: "job-1" }, related: [], is_active: true };
const photo = { ...file, jnid: "file-p", filename: "img.jpg", record_type: 2, record_type_name: "Photo" };
const opsConfig = loadConfig({ JOBNIMBUS_API_KEY: "context-test-secret", OPS_MCP_PROFILE: "ops" });
function fixture(overrides: Record<string, unknown> = {}) {
  const defaults: Record<string, unknown> = { jobs: job, contacts: contact, activities: { count: 1, activity: [note] }, tasks: { count: 1, results: [task] },
    v2: { count: 0, results: [] }, payments: { count: 0, results: [] }, budgets: { count: 0, results: [] }, files: { count: 1, files: [file] } };
  return vi.fn<typeof fetch>().mockImplementation(async (url) => {
    const resource = new URL(String(url)).pathname.split("/")[2]!;
    let body = Object.hasOwn(overrides, resource) ? overrides[resource] : defaults[resource];
    if (resource === "files" && !Object.hasOwn(overrides, "files")) {
      // Documents are asked with must_not Photo; the photo count with a Photo term.
      const filter = new URL(String(url)).searchParams.get("filter")!;
      body = filter.includes("must_not") ? { count: 1, files: [file] } : { count: 10, files: [photo] };
    }
    if (body instanceof Error) throw body;
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), { status: 200 });
  });
}
const run = (fetchMock: typeof fetch, input = { jnid: "job-1" }) => new JobNimbusClient(config, fetchMock).getJobContext(input);

describe("job context", () => {
  it("combines all four sections using only fixed GET routes and fields", async () => {
    const fetchMock = fixture();
    const result = await run(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(init?.method).toBe("GET"); expect(init?.body).toBeUndefined();
      expect(new URL(String(url)).origin).toBe("https://app.jobnimbus.com");
      expect(new URL(String(url)).searchParams.has("fields")).toBe(true);
    }
    expect(result).toMatchObject({ partial: false, incomplete: false, job: { jnid: "job-1", number: "101", owners: [{ id: "user-1", name: "Supervisor" }], sales_rep: { id: "user-2", name: "Sales Person" } }, client: { status: "ok", data: { jnid: "contact-1", name: "Test Client" } }, notes: { status: "ok", returned: 1, total: 1, results: [{ note: "Roof inspected", author: { id: "user-1", name: "Supervisor" }, date_created: 123 }] }, pending_tasks: { status: "ok", results: [{ title: "Schedule repair", date_start: 200, owners: [{ id: "user-1" }] }] } });
    expect(JSON.stringify(result)).not.toMatch(/hidden|private@example|context-test-secret/);
    const notesUrl = new URL(String(fetchMock.mock.calls.find(([url]) => String(url).includes("/activities?"))![0]));
    expect(notesUrl.searchParams.get("sort_field")).toBe("date_created");
    expect(JSON.parse(notesUrl.searchParams.get("filter")!)).toEqual({ must: [{ term: { record_type_name: "Note" } }, { term: { is_active: true } }], should: [{ term: { "primary.id": "job-1" } }, { term: { "related.id": "job-1" } }], minimum_should_match: 1 });
    const tasksUrl = new URL(String(fetchMock.mock.calls.find(([url]) => String(url).includes("/tasks?"))![0]));
    expect(tasksUrl.searchParams.get("sort_field")).toBe("date_start");
    expect(tasksUrl.searchParams.get("sort_direction")).toBe("asc");
    expect(JSON.parse(tasksUrl.searchParams.get("filter")!).must).toEqual([{ term: { "related.id": "job-1" } }, { term: { is_completed: false } }, { term: { is_active: true } }]);
  });

  it("accepts a note related to the job even if its primary record is the contact", async () => {
    expect(await run(fixture({ activities: { count: 1, activity: [{ ...note, primary: { id: "contact-1" }, related: [{ id: "job-1" }] }] } }))).toMatchObject({ notes: { status: "ok", returned: 1 } });
  });

  it("reports confirmed empty sections", async () => {
    const result = await run(fixture({ activities: { count: 0, activity: [] }, tasks: { count: 0, results: [] } }));
    expect(result).toMatchObject({ incomplete: false, notes: { status: "ok", returned: 0, total: 0, has_more: false, results: [] }, pending_tasks: { status: "ok", returned: 0, total: 0, results: [] } });
  });

  it("respects configured page limits and marks capped sections incomplete", async () => {
    const fetchMock = fixture({ activities: { count: 8, activity: [note] }, tasks: { count: 5, results: [task] } });
    const result = await new JobNimbusClient({ ...config, maxPageSize: 1 }, fetchMock).getJobContext({ jnid: "job-1", notes_limit: 10, tasks_limit: 20 });
    expect(result).toMatchObject({ incomplete: true, partial: false, notes: { limit: 1, has_more: true }, pending_tasks: { limit: 1, has_more: true } });
    for (const [url] of fetchMock.mock.calls.filter(([url]) => /\/(activities|tasks)\?/.test(String(url)))) expect(new URL(String(url)).searchParams.get("size")).toBe("1");
  });

  it("marks missing totals as unknown, including empty lists", async () => {
    expect(await run(fixture({ activities: { activity: [] }, tasks: { results: [task] } }))).toMatchObject({ incomplete: true, notes: { total: null, has_more: null }, pending_tasks: { total: null } });
  });

  it.each([{}, { jnid: "../jobs" }, { jnid: "job 1" }, { jnid: "" }, { jnid: "x".repeat(65) }, { jnid: "job-1", notes_limit: 0 }, { jnid: "job-1", notes_limit: 11 }, { jnid: "job-1", tasks_limit: 21 }, { jnid: "job-1", tasks_limit: 0.5 }, { jnid: "job-1", url: "https://example.com" }, { jnid: "job-1", filter: {} }])("rejects invalid input before any HTTP: %j", async (input) => {
    const fetchMock = fixture();
    await expect(new JobNimbusClient(config, fetchMock).getJobContext(input as never)).rejects.toThrow("Invalid job context input");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 429, 500])("stops all related reads when the job fails with %i", async (status) => {
    const fetchMock = fixture({ jobs: new Response("sensitive details", { status }) });
    await expect(run(fetchMock)).rejects.toMatchObject({ status });
    // 429 and 5xx get the one GET retry; other statuses are not retried.
    expect(fetchMock).toHaveBeenCalledTimes(status === 429 || status >= 500 ? 2 : 1);
  });

  it("rejects a mismatched job before related reads", async () => {
    const fetchMock = fixture({ jobs: { ...job, jnid: "other-job" } });
    await expect(run(fetchMock)).rejects.toThrow("invalid job"); expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["contacts", "activities", "tasks"])("preserves other sections and exposes %s failure", async (resource) => {
    const result = await run(fixture({ [resource]: new Response("sensitive details", { status: 403 }) }));
    const key = resource === "contacts" ? "client" : resource === "activities" ? "notes" : "pending_tasks";
    expect(result).toMatchObject({ job: { jnid: "job-1" }, partial: true, incomplete: true, [key]: { status: "error" } });
    expect(JSON.stringify(result[key])).toContain("403");
    expect(result[key]).not.toHaveProperty("results");
    expect(JSON.stringify(result)).not.toContain("sensitive details");
  });

  it("exposes network failure without raw diagnostics", async () => {
    const result = await run(fixture({ activities: new Error("sensitive diagnostic") }));
    expect(result.notes).toMatchObject({ status: "error" });
    expect(JSON.stringify(result)).not.toContain("sensitive diagnostic");
  });

  it("exposes invalid JSON in a section", async () => {
    expect(await run(fixture({ activities: new Response("not JSON") }))).toMatchObject({ partial: true, notes: { status: "error" } });
  });

  it("keeps oversized section responses as explicit errors", async () => {
    expect(await run(fixture({ activities: new Response("x".repeat(config.maxResponseBytes + 1)) }))).toMatchObject({ partial: true, notes: { status: "error" } });
  });

  it("reports a timed-out task section while preserving the other sections", async () => {
    const base = fixture();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (String(url).includes("/tasks?")) return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
      return base(url, init);
    });
    const result = await new JobNimbusClient({ ...config, requestTimeoutMs: 20 }, fetchMock).getJobContext({ jnid: "job-1" });
    expect(result).toMatchObject({ partial: true, client: { status: "ok" }, notes: { status: "ok" }, pending_tasks: { status: "error" } });
    expect(JSON.stringify(result.pending_tasks)).toContain("timeout");
  });

  it.each([
    { count: 0, results: [] }, { count: 1, activity: [{}] }, { count: "1", activity: [note] },
    { count: 0, activity: [note] }, { count: 4, activity: [] }, { count: 2, activity: [note, note] },
    { count: 1, activity: [{ ...note, primary: { id: "other-job" } }] },
    { count: 1, activity: [{ ...note, record_type_name: "Email" }] },
    { count: 1, activity: [{ ...note, is_active: false }] },
    { count: 1, activity: [{ ...note, note: { secret: "hidden" } }] },
  ])("rejects malformed/unrelated notes without returning false emptiness: %j", async (activities) => {
    const result = await run(fixture({ activities }));
    expect(result).toMatchObject({ partial: true, notes: { status: "error" } });
    expect(result.notes).not.toHaveProperty("results");
  });

  it.each([
    { ...task, related: [{ id: "other-job" }] }, { ...task, is_completed: true }, { ...task, is_active: false },
  ])("rejects tasks outside the pending job scope", async (row) => {
    expect(await run(fixture({ tasks: { count: 1, results: [row] } }))).toMatchObject({ partial: true, pending_tasks: { status: "error" } });
  });

  it("rejects an oversized upstream page", async () => {
    const fetchMock = fixture({ activities: { count: 2, activity: [note, { ...note, jnid: "note-2" }] } });
    expect(await new JobNimbusClient(config, fetchMock).getJobContext({ jnid: "job-1", notes_limit: 1 })).toMatchObject({ notes: { status: "error" } });
  });

  it.each([undefined, { id: "../invalid" }, { id: "job-2", type: "job" }])("handles missing or invalid client references without following them", async (primary) => {
    const fetchMock = fixture({ jobs: { ...job, primary } });
    expect(await run(fetchMock)).toMatchObject({ partial: true, client: { status: "unavailable", data: null }, notes: { status: "ok" }, pending_tasks: { status: "ok" } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not return the wrong contact", async () => {
    expect(await run(fixture({ contacts: { ...contact, jnid: "wrong-contact" } }))).toMatchObject({ partial: true, client: { status: "error" } });
  });

  it("bounds free text and owner lists and marks the truncation", async () => {
    const result = await run(fixture({ activities: { count: 1, activity: [{ ...note, note: "x".repeat(3000) }] }, tasks: { count: 1, results: [{ ...task, title: "x".repeat(600), owners: Array.from({ length: 15 }, (_, i) => ({ id: `user-${i}` })) }] } }));
    expect(result).toMatchObject({ display_text_truncated: true, incomplete: true, notes: { results: [{ text_truncated: true }] } });
    if (result.notes.status === "ok") expect(result.notes.results[0]?.note).toHaveLength(2000);
    if (result.pending_tasks.status === "ok") { expect(result.pending_tasks.results[0]?.title).toHaveLength(512); expect(result.pending_tasks.results[0]?.owners).toHaveLength(10); }
  });
});

describe("job context MCP contract", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  async function connect(fetchMock: typeof fetch, allowedTools = config.allowedTools) {
    const server = createServer({ ...config, allowedTools }, fetchMock);
    const client = new Client({ name: "context-test", version: "1.0.0" });
    closeables.push(client, server);
    const [a,b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b),client.connect(a)]); return client;
  }
  it("advertises read-only annotations and accepts the validated schema", async () => {
    const fetchMock = fixture(); const client = await connect(fetchMock);
    expect((await client.listTools()).tools.find((tool) => tool.name === "jobnimbus_get_job_context")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect((await client.callTool({ name: "jobnimbus_get_job_context", arguments: { jnid: "../bad" } })).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const result = await client.callTool({ name: "jobnimbus_get_job_context", arguments: { jnid: "job-1" } });
    expect(result.isError).not.toBe(true); expect(JSON.stringify(result)).toContain("Roof inspected");
  });
  it("adds readable office-time siblings to note and task dates", async () => {
    const start = Date.UTC(2026, 2, 9, 13, 0) / 1000; // 09:00 EDT, the day after daylight saving starts
    const created = Date.UTC(2026, 10, 2, 15, 15) / 1000; // 10:15 EST, the day after it ends
    const client = await connect(fixture({ activities: { count: 1, activity: [{ ...note, date_created: created }] }, tasks: { count: 1, results: [{ ...task, date_start: start, date_end: 0 }] } }));
    const body = JSON.parse((await client.callTool({ name: "jobnimbus_get_job_context", arguments: { jnid: "job-1" } }) as { content: Array<{ text: string }> }).content[0]!.text);
    expect(body.pending_tasks.results[0]).toMatchObject({ date_start: start, date_start_local: "2026-03-09 09:00 EDT", date_end: 0, date_end_local: null });
    expect(body.notes.results[0]).toMatchObject({ date_created: created, date_created_local: "2026-11-02 10:15 EST" });
  });
  it("returns isError on job failure", async () => {
    const client = await connect(fixture({ jobs: new Response("private", { status: 404 }) }));
    const result = await client.callTool({ name: "jobnimbus_get_job_context", arguments: { jnid: "job-1" } });
    expect(result.isError).toBe(true); expect(JSON.stringify(result)).not.toContain("private");
  });
  it("keeps section errors explicit in an otherwise useful response", async () => {
    const client = await connect(fixture({ activities: new Response("private", { status: 429 }) }));
    const result = await client.callTool({ name: "jobnimbus_get_job_context", arguments: { jnid: "job-1" } });
    expect(result.isError).not.toBe(true); expect(JSON.stringify(result)).toContain("429"); expect(JSON.stringify(result)).toContain('\\"partial\\":true');
  });
  it("honors allowlists without granting writes", async () => {
    expect(resolvePermissions({ OPS_MCP_ALLOWED_TOOLS: "jobnimbus_get_job_context,jobnimbus_create_note" }).allowedTools).toEqual(["jobnimbus_get_job_context"]);
    const client = await connect(fixture(), ["jobnimbus_search_jobs"]);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["jobnimbus_search_jobs"]);
    await expect(client.callTool({ name: "jobnimbus_get_job_context", arguments: { jnid: "job-1" } })).rejects.toMatchObject({ code: -32602 });
  });
});

describe("job context: workflow, dates, description, links and client contact", () => {
  const now = () => Date.UTC(2026, 10, 12, 17, 0); // 2026-11-12 12:00 EST
  const read = (overrides: Record<string, unknown> = {}) => async (path: string) => {
    const resource = path.split(/[/?]/)[0]!;
    if (resource === "jobs") return { ...job, record_type_name: "Retail", date_created: Date.UTC(2026, 9, 1, 3, 30) / 1000, date_status_change: Date.UTC(2026, 10, 2, 14, 0) / 1000, description: "Replace the roof.", ...overrides };
    if (resource === "contacts") return contact;
    if (resource === "activities") return { count: 1, activity: [note] };
    return { count: 1, results: [task] };
  };

  it("adds workflow, created date, time in status, description and JobNimbus links", async () => {
    const paths: string[] = [];
    const result = await getJobContext({ jnid: "job-1" }, 100, async (path) => { paths.push(path); return read()(path); }, {}, now);
    expect(result.job).toMatchObject({ workflow: "Retail", created_date: "2026-09-30", in_status_since: "2026-11-02", days_in_status: 10,
      description: "Replace the roof.", description_truncated: false, app_url: "https://app.jobnimbus.com/job/job-1/overview" });
    const fields = new URLSearchParams(paths.find((p) => p.startsWith("jobs/"))!.split("?")[1]).get("fields")!.split(",");
    expect(fields).toEqual(expect.arrayContaining(["record_type_name", "date_created", "date_status_change", "description"]));
  });

  it("returns client phones, email and the contact link, without other contact fields", async () => {
    const result = await getJobContext({ jnid: "job-1" }, 100, read(), {}, now);
    expect(result.client).toEqual({ status: "ok", data: { jnid: "contact-1", number: "202", name: "Test Client", company: "Test Company",
      phones: { mobile: "5550000001", home: null, work: "5550000003" }, email: "client@example.com", app_url: "https://app.jobnimbus.com/contact/contact-1" } });
    expect(JSON.stringify(result)).not.toContain("hidden");
  });

  it("bounds a long description and marks it", async () => {
    const result = await getJobContext({ jnid: "job-1" }, 100, read({ description: "d".repeat(1500) }), {}, now);
    expect(result.job.description).toHaveLength(1000);
    expect(result).toMatchObject({ job: { description_truncated: true }, display_text_truncated: true, incomplete: true });
  });

  it("returns null, not zero, when dates or description are missing", async () => {
    const result = await getJobContext({ jnid: "job-1" }, 100, read({ record_type_name: undefined, date_created: 0, date_status_change: undefined, description: "  " }), {}, now);
    expect(result.job).toMatchObject({ workflow: null, created_date: null, in_status_since: null, days_in_status: null, description: null, description_truncated: false });
  });

  it("counts whole days in status, never below zero", async () => {
    const result = await getJobContext({ jnid: "job-1" }, 100, read({ date_status_change: Date.UTC(2026, 10, 12, 18, 0) / 1000 }), {}, now);
    expect(result.job).toMatchObject({ in_status_since: "2026-11-12", days_in_status: 0 });
  });
});

describe("job context include: financials and files", () => {
  const runOps = (fetchMock: typeof fetch, input: Record<string, unknown>) => new JobNimbusClient(opsConfig, fetchMock).getJobContext(input as never);

  it("adds the financial summary and file list on the ops profile", async () => {
    const fetchMock = fixture();
    const result = await runOps(fetchMock, { jnid: "job-1", include: ["financials", "files"] });
    expect(result).toMatchObject({ partial: false, financials: { status: "ok", data: { job: { jnid: "job-1" }, summary: { invoiced_total: 0 } } },
      files: { status: "ok", data: { documents_total: 1, photos_count: 10, returned: 1, has_more: false, incomplete: false, results: [{ filename: "contract.pdf", record_type_name: "Document" }], downloads_performed: false } } });
    for (const [, init] of fetchMock.mock.calls) expect(init?.method).toBe("GET");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/v2/invoices"))).toBe(true);
    const fileFilters = fetchMock.mock.calls.filter(([url]) => String(url).includes("/files?")).map(([url]) => new URL(String(url)));
    expect(fileFilters).toHaveLength(2);
    const docs = fileFilters.find((u) => u.searchParams.get("filter")!.includes("must_not"))!;
    expect(docs.searchParams.get("size")).toBe("20");
    expect(JSON.parse(docs.searchParams.get("filter")!).must_not).toEqual([{ term: { record_type_name: "Photo" } }]);
    const photos = fileFilters.find((u) => u !== docs)!;
    expect(photos.searchParams.get("size")).toBe("1");
    expect(JSON.parse(photos.searchParams.get("filter")!).must).toContainEqual({ term: { record_type_name: "Photo" } });
    expect(JSON.stringify(result.files)).not.toContain("img.jpg");
  });

  it("reads no extra sections when include is absent", async () => {
    const fetchMock = fixture();
    const result = await runOps(fetchMock, { jnid: "job-1" });
    expect(result).not.toHaveProperty("financials"); expect(result).not.toHaveProperty("files");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("refuses financials on a profile without finance tools, before any read", async () => {
    const fetchMock = fixture();
    await expect(new JobNimbusClient(config, fetchMock).getJobContext({ jnid: "job-1", include: ["financials"] }))
      .rejects.toThrow(/include "financials" needs the finance tools.*readonly profile/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows files on the readonly profile", async () => {
    const result = await new JobNimbusClient(config, fixture()).getJobContext({ jnid: "job-1", include: ["files"] });
    expect(result).toMatchObject({ files: { status: "ok" } }); expect(result).not.toHaveProperty("financials");
  });

  it("refuses files when the allowlist leaves out jobnimbus_list_job_files", async () => {
    const fetchMock = fixture();
    await expect(new JobNimbusClient({ ...config, allowedTools: ["jobnimbus_get_job_context"] }, fetchMock).getJobContext({ jnid: "job-1", include: ["files"] }))
      .rejects.toThrow(/include "files" needs jobnimbus_list_job_files/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{ include: [] }, { include: ["notes"] }, { include: ["files", "files", "files", "files"] }, { include: "files" }])("rejects invalid include %j before any read", async (extra) => {
    const fetchMock = fixture();
    await expect(runOps(fetchMock, { jnid: "job-1", ...extra })).rejects.toThrow("Invalid job context input");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps a failed files section separate from the rest", async () => {
    const result = await runOps(fixture({ files: new Response("sensitive details", { status: 500 }) }), { jnid: "job-1", include: ["financials", "files"] });
    expect(result).toMatchObject({ partial: true, incomplete: true, client: { status: "ok" }, notes: { status: "ok" }, pending_tasks: { status: "ok" },
      financials: { status: "ok" }, files: { status: "error" } });
    expect(result.incomplete_reasons.some((r: string) => r.startsWith("files:"))).toBe(true);
    expect(JSON.stringify(result)).not.toContain("sensitive details");
  });

  it("keeps a failed financials read separate and flags a partial financial summary", async () => {
    const failed = await runOps(fixture({ v2: new Response("x", { status: 403 }), payments: new Response("x", { status: 403 }), budgets: new Response("x", { status: 403 }) }), { jnid: "job-1", include: ["financials"] });
    expect(failed).toMatchObject({ partial: false, incomplete: true, notes: { status: "ok" }, financials: { status: "ok", data: { partial: true } } });
    expect(failed.incomplete_reasons.some((r: string) => r.startsWith("financials:"))).toBe(true);
    // The context reads the job first; the second job read is the financial summary's own check.
    const base = fixture();
    let jobReads = 0;
    const secondJobReadFails = vi.fn<typeof fetch>().mockImplementation(async (url, init) =>
      String(url).includes("/jobs/") && ++jobReads > 1 ? new Response("x", { status: 500 }) : base(url, init));
    const down = await runOps(secondJobReadFails, { jnid: "job-1", include: ["financials"] });
    expect(down).toMatchObject({ partial: true, incomplete: true, job: { jnid: "job-1" }, financials: { status: "error" } });
  });

  it("refuses financials through MCP on readonly with isError", async () => {
    const server = createServer(config, fixture());
    const client = new Client({ name: "context-include-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const result = await client.callTool({ name: "jobnimbus_get_job_context", arguments: { jnid: "job-1", include: ["financials"] } });
      expect(result.isError).toBe(true); expect(JSON.stringify(result)).toContain("needs the finance tools");
    } finally { await client.close(); await server.close(); }
  });
});

describe("job context files section: documents listed, photos counted", () => {
  const routed = (docs: unknown, photos: unknown) => vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === "/api1/files") {
      const body = u.searchParams.get("filter")!.includes("must_not") ? docs : photos;
      return body instanceof Response ? body : new Response(JSON.stringify(body), { status: 200 });
    }
    return fixture()(url, init);
  });
  const runFiles = (fetchMock: typeof fetch) => new JobNimbusClient(config, fetchMock).getJobContext({ jnid: "job-1", include: ["files"] });

  it("drops a photo the provider lets through and says the counts are not exact", async () => {
    const result = await runFiles(routed({ count: 2, files: [file, photo] }, { count: 3, files: [photo] }));
    expect(result).toMatchObject({ incomplete: true, partial: false, files: { status: "ok", data: { returned: 1, photos_count: 3, incomplete: true } } });
    expect(JSON.stringify(result.files)).toContain("returned photos in the document list");
    expect(JSON.stringify(result.files)).not.toContain("img.jpg");
  });

  it("keeps images filed as documents in the document list", async () => {
    const consent = { ...file, jnid: "file-2", filename: "consent.jpg", content_type: "image/jpeg", record_type: 2, record_type_name: "Document" };
    const result = await runFiles(routed({ count: 2, files: [file, consent] }, { count: 0, files: [] }));
    expect(result).toMatchObject({ incomplete: false, files: { data: { documents_total: 2, photos_count: 0, returned: 2, has_more: false } } });
  });

  it("reports more documents than shown with a warning", async () => {
    const result = await runFiles(routed({ count: 38, files: [file] }, { count: 10, files: [photo] }));
    expect(result).toMatchObject({ incomplete: true, files: { data: { documents_total: 38, has_more: true, incomplete: true } } });
    expect(result.incomplete_reasons.some((r: string) => r.startsWith("files:"))).toBe(true);
    expect(JSON.stringify(result.files)).toContain("jobnimbus_list_job_files lists every file that is not private, photos included.");
    expect(JSON.stringify(result.files)).not.toMatch(/than the \d+ shown/);
  });

  it("gives an unknown photo count, never zero, when the count read fails", async () => {
    const result = await runFiles(routed({ count: 1, files: [file] }, new Response("x", { status: 500 })));
    expect(result).toMatchObject({ partial: false, incomplete: true, files: { status: "ok", data: { photos_count: null, returned: 1 } } });
    expect(JSON.stringify(result.files)).toContain("photos_count is unknown, not zero");
  });

  it("rejects a photo count page whose row is not a photo", async () => {
    const result = await runFiles(routed({ count: 1, files: [file] }, { count: 5, files: [file] }));
    expect(result).toMatchObject({ files: { data: { photos_count: null } } });
  });

  it("turns a failed document read into a files section error", async () => {
    const result = await runFiles(routed(new Response("x", { status: 403 }), { count: 1, files: [photo] }));
    expect(result).toMatchObject({ partial: true, notes: { status: "ok" }, files: { status: "error" } });
  });

  it("leaves private documents out, keeps provider totals, and ignores a private name for truncation", async () => {
    const privateDoc = { ...file, jnid: "file-private", filename: `${"P".repeat(600)}.pdf`, is_private: true };
    const oddPrivate = { ...file, jnid: "file-odd", filename: "Odd private.pdf", is_private: "true" };
    const openDoc = { ...file, jnid: "file-open", filename: "Open permit.pdf", is_private: false };
    const privatePhoto = { ...photo, jnid: "file-priv-photo", filename: "Private photo.jpg", is_private: true };
    const result = await runFiles(routed({ count: 3, files: [privateDoc, oddPrivate, openDoc] }, { count: 4, files: [privatePhoto] }));
    expect(result).toMatchObject({
      incomplete: true,
      files: { status: "ok", data: { documents_total: 3, photos_count: 4, private_left_out: 2, returned: 1, display_text_truncated: false, incomplete: true, results: [{ jnid: "file-open", filename: "Open permit.pdf" }] } },
    });
    expect(result.files).toMatchObject({ data: { how_counted: expect.stringMatching(/include private/i) } });
    expect(JSON.stringify(result.files)).toContain("2 private file(s) were left out.");
    expect(JSON.stringify(result.files)).not.toMatch(/file-private|file-odd|Odd private|Private photo|file-priv-photo/);
    expect(JSON.stringify(result.files)).not.toMatch(/than the \d+ shown/);
  });

  it("counts a private photo in photos_count, not in private_left_out", async () => {
    const privatePhoto = { ...photo, jnid: "file-priv-photo", filename: "Private photo.jpg", is_private: true };
    const result = await runFiles(routed({ count: 1, files: [file] }, { count: 1, files: [privatePhoto] }));
    expect(result).toMatchObject({
      files: { status: "ok", data: { photos_count: 1, private_left_out: 0, returned: 1, results: [{ jnid: "file-1", filename: "contract.pdf" }] } },
    });
    expect(JSON.stringify(result.files)).not.toMatch(/Private photo|file-priv-photo/);
  });
});


describe("job context lead_source", () => {
  const fieldsOf = (fetchMock: ReturnType<typeof fixture>, resource: string) =>
    new URL(String(fetchMock.mock.calls.find(([url]) => new URL(String(url)).pathname.split("/")[2] === resource)![0])).searchParams.get("fields")!.split(",");

  it("uses the job's own source", async () => {
    const fetchMock = fixture({ jobs: { ...job, source: 3, source_name: "Yard Sign" }, contacts: { ...contact, source: 1, source_name: "Website" } });
    const result = await run(fetchMock);
    expect(result.job.lead_source).toEqual({ id: 3, name: "Yard Sign", from: "job" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("falls back to the client read in the same call, with no extra request, and keeps the source out of the client section", async () => {
    const fetchMock = fixture({ contacts: { ...contact, source: 1, source_name: "Website" } });
    const result = await run(fetchMock);
    expect(result.job.lead_source).toEqual({ id: 1, name: "Website", from: "contact" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fieldsOf(fetchMock, "jobs")).toEqual(expect.arrayContaining(["source", "source_name"]));
    expect(fieldsOf(fetchMock, "contacts")).toEqual(expect.arrayContaining(["source", "source_name"]));
    expect(JSON.stringify(result.client)).not.toMatch(/source|Website/);
  });

  it("is unresolved when the client read fails, and none when nobody has a source or there is no client", async () => {
    const failed = fixture({ contacts: new Response("{}", { status: 404 }) });
    const unresolved = await run(failed);
    expect(unresolved.client.status).toBe("error");
    expect(unresolved.job.lead_source).toEqual({ id: null, name: null, from: "unresolved" });
    expect(failed).toHaveBeenCalledTimes(4);
    expect((await run(fixture())).job.lead_source).toEqual({ id: null, name: null, from: "none" });
    const noClient = await run(fixture({ jobs: { ...job, primary: { id: "job-9", type: "job" } } }));
    expect(noClient.client.status).toBe("unavailable");
    expect(noClient.job.lead_source).toEqual({ id: null, name: null, from: "none" });
  });
});

describe("job context include: custom_fields", () => {
  // Invented records carrying custom fields under the label and the cf_ key, as JobNimbus does.
  const fullJob = { ...job, Subdivision: "Invented Hills", cf_string_21: "Invented Hills", "Access Code": "0000", cf_string_22: "0000", "Old Hidden Note": "never shown", cf_string_5: "never shown" };
  const fullContact = { ...contact, "Referral Kind": "Agent", cf_string_6: "Agent", "Roof Year": 0, cf_date_2: 0 };
  type Route = (path: string, fields: string | null) => unknown;
  const routed = (override: Route = () => undefined) => vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    expect(init?.method).toBe("GET");
    const u = new URL(String(url));
    const path = u.pathname.replace("/api1/", "");
    const fields = u.searchParams.get("fields");
    let body = override(path, fields);
    if (body === undefined) {
      if (path === "account/settings") body = SETTINGS;
      else if (path === "jobs/job-1") body = fullJob;
      else if (path === "contacts/contact-1") body = fullContact;
      else if (path === "activities") body = { count: 1, activity: [note] };
      else if (path === "tasks") body = { count: 1, results: [task] };
      else throw new Error(`unexpected ${path}`);
    }
    if (body instanceof Error) throw body;
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const runWith = (fetchMock: typeof fetch, input: Record<string, unknown>) => new JobNimbusClient(config, fetchMock).getJobContext(input as never);
  const calls = (fetchMock: ReturnType<typeof routed>) => fetchMock.mock.calls.map(([url]) => {
    const u = new URL(String(url));
    return `${u.pathname.replace("/api1/", "")}${u.searchParams.has("fields") ? " (fields)" : ""}`;
  });

  it("adds the job's and the client's custom fields from their full records", async () => {
    const fetchMock = routed();
    const result = await runWith(fetchMock, { jnid: "job-1", include: ["custom_fields"] });
    expect(result.custom_fields).toEqual({ status: "ok", data: {
      job: [{ label: "Subdivision", type: "string", value: "Invented Hills" }],
      client: [{ label: "Referral Kind", type: "string", value: "Agent" }],
      incomplete: false, warnings: [],
    } });
    expect(result).toMatchObject({ partial: false, incomplete: false, incomplete_reasons: [] });
    expect(calls(fetchMock).sort()).toEqual(["account/settings", "activities (fields)", "contacts/contact-1", "contacts/contact-1 (fields)", "jobs/job-1", "jobs/job-1 (fields)", "tasks (fields)"]);
    expect(JSON.stringify(result)).not.toContain("never shown");
    // The job and client sections are unchanged by the extra.
    expect(result.job).not.toHaveProperty("custom_fields");
    expect(result.client).not.toHaveProperty("custom_fields");
  });

  it("reads nothing more without include, and the answer is the same", async () => {
    const withFields = routed();
    const plain = routed((path) => path === "jobs/job-1" ? job : path === "contacts/contact-1" ? contact : undefined);
    const a = await runWith(withFields, { jnid: "job-1" });
    const b = await runWith(plain, { jnid: "job-1" });
    expect(a).toEqual(b);
    expect(a).not.toHaveProperty("custom_fields");
    expect(calls(withFields).sort()).toEqual(["activities (fields)", "contacts/contact-1 (fields)", "jobs/job-1 (fields)", "tasks (fields)"]);
  });

  it("keeps the job's custom fields when the client's full record cannot be read, and says the client's are unknown", async () => {
    const fetchMock = routed((path, fields) => path === "contacts/contact-1" && fields === null ? new Response("{}", { status: 404 }) : undefined);
    const result = await runWith(fetchMock, { jnid: "job-1", include: ["custom_fields"] });
    expect(result.custom_fields).toMatchObject({ status: "ok", data: { client: null, incomplete: true,
      warnings: ["The client's record could not be read, so its custom fields are unknown, not empty."] } });
    expect((result.custom_fields as { data: { job: unknown[] } }).data.job).toEqual([{ label: "Subdivision", type: "string", value: "Invented Hills" }]);
    expect(result.client).toMatchObject({ status: "ok" });
    expect(result.incomplete_reasons).toContain("custom_fields: read custom_fields.data.warnings; the client's custom fields could not be read (unknown, not empty).");
  });

  it("refuses a client record that is not the job's contact", async () => {
    const fetchMock = routed((path, fields) => path === "contacts/contact-1" && fields === null ? { ...fullContact, jnid: "contact-2" } : undefined);
    const result = await runWith(fetchMock, { jnid: "job-1", include: ["custom_fields"] });
    expect(result.custom_fields).toMatchObject({ status: "ok", data: { client: null, incomplete: true } });
  });

  it("fails only its own section when settings or the job's full record cannot be read", async () => {
    const noSettings = await runWith(routed((path) => path === "account/settings" ? new Response("{}", { status: 404 }) : undefined), { jnid: "job-1", include: ["custom_fields"] });
    expect(noSettings.custom_fields).toEqual({ status: "error", error: "Custom fields could not be labelled because account settings could not be read; they are unknown, not empty." });
    expect(noSettings).toMatchObject({ partial: true, client: { status: "ok" }, notes: { status: "ok" } });
    const noJob = await runWith(routed((path, fields) => path === "jobs/job-1" && fields === null ? new Response("{}", { status: 404 }) : undefined), { jnid: "job-1", include: ["custom_fields"] });
    expect(noJob.custom_fields).toMatchObject({ status: "error" });
    expect(noJob.job).toMatchObject({ jnid: "job-1" });
    const otherJob = await runWith(routed((path, fields) => path === "jobs/job-1" && fields === null ? { ...fullJob, jnid: "job-2" } : undefined), { jnid: "job-1", include: ["custom_fields"] });
    expect(otherJob.custom_fields).toEqual({ status: "error", error: "JobNimbus returned an invalid job record." });
  });

  it("does not read a client when the job has no contact primary", async () => {
    const noContact = { ...fullJob, primary: { id: "job-9", type: "job" } };
    const fetchMock = routed((path) => path === "jobs/job-1" ? noContact : undefined);
    const result = await runWith(fetchMock, { jnid: "job-1", include: ["custom_fields"] });
    expect(result.custom_fields).toMatchObject({ status: "ok", data: { client: null, incomplete: false,
      warnings: ["The job has no primary contact, so client custom fields do not apply."] } });
    expect(calls(fetchMock).some((c) => c.startsWith("contacts/"))).toBe(false);
  });

  it("is allowed on every profile and combines with files and financials", async () => {
    expect((await runWith(routed(), { jnid: "job-1", include: ["custom_fields"] })).custom_fields).toMatchObject({ status: "ok" });
    const ops = await new JobNimbusClient(opsConfig, fixture({ account: SETTINGS })).getJobContext({ jnid: "job-1", include: ["financials", "files", "custom_fields"] });
    expect(ops).toMatchObject({ financials: { status: "ok" }, files: { status: "ok" }, custom_fields: { status: "ok" } });
  });
});

describe("private notes in job context", () => {
  it("leaves out a private note and a malformed mark, and shows false, null and missing", async () => {
    const hidden = (id: string, extra: Record<string, unknown> = {}) => ({
      ...note, jnid: id, note: `Hidden body ${id}`, created_by: `priv-${id}`, created_by_name: `Hidden Author ${id}`, ...extra,
    });
    const rows = [
      hidden("priv-true", { is_private: true }),
      hidden("priv-mark", { is_private: "false" }),
      { ...note, jnid: "shown-false", note: "Shown false body", is_private: false },
      { ...note, jnid: "shown-null", note: "Shown null body", is_private: null },
      { ...note, jnid: "shown-absent", note: "Shown absent body" },
    ];
    const result = await new JobNimbusClient(config, fixture({ activities: { count: 5, activity: rows } })).getJobContext({ jnid: "job-1", notes_limit: 10 });
    expect(result.notes).toMatchObject({ status: "ok", returned: 3, total: 5, private_left_out: 2, incomplete: true });
    if (result.notes.status === "ok") expect(result.notes.results.map((item) => item.note)).toEqual(["Shown false body", "Shown null body", "Shown absent body"]);
    expect(result.incomplete_reasons.join(" ")).toMatch(/2 private note/);
    expect(result.incomplete_reasons.join(" ")).not.toMatch(/more notes exist or the API omitted the total/);
    expect(result.partial).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/Hidden body|Hidden Author|priv-true|priv-mark/);
  });
});
