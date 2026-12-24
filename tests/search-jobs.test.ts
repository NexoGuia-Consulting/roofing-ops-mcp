import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { resolvePermissions } from "../src/mcp/permissions.js";
import { createServer } from "../src/server.js";
import { MAX_SCAN_PAGES, SCAN_PAGE, scanAll } from "../src/jobnimbus/jobs-by-status.js";
import { cutPageWarning } from "../src/jobnimbus/paging.js";
import { JobIndexCache, searchJobs, searchJobsSchema } from "../src/jobnimbus/search-jobs.js";
import { SETTINGS } from "./support/settings-fixture.js";

const config = loadConfig({ JOBNIMBUS_API_KEY: "search-test-secret" });
const job = {
  jnid: "job-1", number: "9101", name: "12 W Larch Cir", address_line1: "12 W Larch Cir",
  city: "Maple Hollow", state_text: "OH", zip: "00110", status_name: "Lead",
  primary: { id: "contact-1", name: "Test Customer", email: "private@example.com", nested: { secret: "hidden" } },
  customer: "account-user-not-customer", secret: "hidden", description: "private notes",
};
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const mockPage = (results: unknown[], count: number = results.length) => reply({ count, results });
const filterOf = (mock: ReturnType<typeof vi.fn<typeof fetch>>, index = 0) =>
  JSON.parse(new URL(String(mock.mock.calls[index]![0])).searchParams.get("filter")!);

describe("direct /api1 job search", () => {
  it("accepts exact single-digit job numbers", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(mockPage([]));
    await new JobNimbusClient(config, fetchMock).searchJobs({ query: "1", field: "number" });
    expect(filterOf(fetchMock).should).toEqual([{ term: { number: "1" } }]);
  });
  it.each(["address", "name", "number"] as const)("finds by %s using one bounded GET", async (field) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(mockPage([job]));
    const result = await new JobNimbusClient(config, fetchMock).searchJobs({ query: field === "number" ? "9101" : "Larch", field });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.origin + parsed.pathname).toBe("https://app.jobnimbus.com/api1/jobs");
    expect(parsed.searchParams.get("size")).toBe("5");
    expect(parsed.searchParams.get("fields")).not.toContain("email");
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(result).toMatchObject({ returned: 1, total_matches: 1, incomplete: false, has_more: false, next_from: null });
    expect(result.results[0]).toMatchObject({ jnid: "job-1", number: "9101", client: { id: "contact-1", name: "Test Customer" }, status: "Lead" });
    expect(JSON.stringify(result)).not.toMatch(/hidden|private@|account-user-not-customer|private notes/);
    expect(filterOf(fetchMock).minimum_should_match).toBe(1);
    expect(filterOf(fetchMock).should).toContainEqual(field === "number" ? { term: { number: "9101" } } : { match_phrase: { [field === "name" ? "name" : "address_line1"]: "Larch" } });
  });

  it("finds clients first and filters jobs by primary.id, without scanning pages", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(mockPage([{ jnid: "contact-1" }, { jnid: "contact-2" }]))
      .mockResolvedValueOnce(mockPage([job]));
    const result = await new JobNimbusClient(config, fetchMock).searchJobs({ query: "Test Customer", field: "client" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetchMock.mock.calls[0]![0])).pathname).toBe("/api1/contacts");
    expect(filterOf(fetchMock)).toEqual({ should: [{ match_phrase: { display_name: "Test Customer" } }, { match_phrase: { company: "Test Customer" } }], minimum_should_match: 1 });
    expect(filterOf(fetchMock, 1)).toEqual({ should: [{ terms: { "primary.id": ["contact-1", "contact-2"] } }], minimum_should_match: 1 });
    expect(result).toMatchObject({ incomplete: false, total_matches: 1, matching_clients: { returned: 2, total_matches: 2, incomplete: false } });
  });

  it("combines all search modes with OR and keeps input literal", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(mockPage([{ jnid: "contact-1" }])).mockResolvedValueOnce(mockPage([job]));
    const query = 'O’Neil "Roof" & ?filter={"must":[]}';
    await new JobNimbusClient(config, fetchMock).searchJobs({ query: `  ${query}  ` });
    const filter = filterOf(fetchMock, 1);
    expect(filter.should).toHaveLength(7);
    expect(filter.should).toContainEqual({ match_phrase: { name: query } });
    expect(filter.should).toContainEqual({ terms: { "primary.id": ["contact-1"] } });
    expect(new URL(String(fetchMock.mock.calls[1]![0])).searchParams.getAll("filter")).toHaveLength(1);
  });

  it("returns a confirmed empty result for no job matches, after a partial-word scan", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => mockPage([]));
    expect(await new JobNimbusClient(config, fetchMock).searchJobs({ query: "Missing", field: "name" })).toMatchObject({ results: [], total_matches: 0, incomplete: false, match_mode: "partial_words" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("skips the jobs phrase query when a complete client lookup has no matches", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => mockPage([]));
    expect(await new JobNimbusClient(config, fetchMock).searchJobs({ query: "Missing", field: "client" })).toMatchObject({ results: [], total_matches: 0, incomplete: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(new URL(String(fetchMock.mock.calls[1]![0])).searchParams.get("filter")!)).toEqual({ must: [{ term: { is_active: true } }] });
  });

  it("searches one-word client names by first and last name too", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(mockPage([{ jnid: "contact-1" }])).mockResolvedValueOnce(mockPage([job]));
    await new JobNimbusClient(config, fetchMock).searchJobs({ query: "quillfeather", field: "client" });
    expect(filterOf(fetchMock).should).toContainEqual({ terms: { last_name: ["quillfeather", "Quillfeather", "QUILLFEATHER"] } });
    expect(filterOf(fetchMock).should).toContainEqual({ terms: { first_name: ["quillfeather", "Quillfeather", "QUILLFEATHER"] } });
  });

  it("finds partial addresses and names by scanning active jobs when nothing matches exactly", async () => {
    const granite = { ...job, jnid: "job-b", number: "9102", name: "27 Granite Point Rd", address_line1: "27 Granite Point Rd", city: "Cedar Ridge", date_updated: 200,
      primary: { id: "contact-9", name: "Meg Quillfeather" } };
    const other = { ...job, jnid: "job-o", number: "9103", name: "275 Granite Point Road", address_line1: "275 Granite Point Road", date_updated: 300 };
    const old = { ...job, jnid: "job-x", name: "27 Granite Point Rd (old)", address_line1: "27 Granite Point Rd", date_updated: 100 };
    const run = async (query: string, field: "any" | "address" | "name" | "client" = "any") => {
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
        const path = new URL(String(url));
        const filter = JSON.parse(path.searchParams.get("filter")!);
        if (path.pathname.endsWith("/contacts")) return mockPage([]);
        if (filter.must) return mockPage([granite, other, old]);
        return mockPage([]);
      });
      return new JobNimbusClient(config, fetchMock).searchJobs({ query, field });
    };
    const address = await run("27 Granite Point");
    expect(address).toMatchObject({ match_mode: "partial_words", total_matches: 2, incomplete: false });
    expect(address.results.map((r) => r.jnid)).toEqual(["job-b", "job-x"]);
    expect((address as { match_note?: string }).match_note).toContain("Confirm");
    expect((await run("granite pt", "address")).results.map((r) => r.jnid)).toEqual(["job-o", "job-b", "job-x"]);
    expect((await run("27 Granite Point Road", "address")).results.map((r) => r.jnid)).toEqual(["job-b", "job-x"]);
    expect((await run("Quillfeather", "client")).results.map((r) => r.jnid)).toEqual(["job-b"]);
    expect((await run("Quillfeather", "address")).results).toEqual([]);
  });

  it("does not scan for exact job numbers", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => mockPage([]));
    expect(await new JobNimbusClient(config, fetchMock).searchJobs({ query: "9999", field: "number" })).toMatchObject({ match_mode: "exact_phrase", total_matches: 0 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("reports a limited client lookup as incomplete even with no matching jobs", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => mockPage([]))
      .mockResolvedValueOnce(mockPage([{ jnid: "contact-1" }], 40)).mockResolvedValueOnce(mockPage([]));
    const result = await new JobNimbusClient(config, fetchMock).searchJobs({ query: "Smith", field: "client" });
    expect(result).toMatchObject({ results: [], total_matches: null, incomplete: true, matching_clients: { incomplete: true } });
    expect(result.incomplete_reasons.join(" ")).toContain("refine the client name");
  });

  it("supports bounded result pagination and configured page sizes", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(mockPage([job], 6));
    const result = await new JobNimbusClient({ ...config, maxPageSize: 1 }, fetchMock).searchJobs({ query: "Larch", field: "address", limit: 20, from: 2 });
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.searchParams.get("size")).toBe("1");
    expect(url.searchParams.get("from")).toBe("2");
    expect(result).toMatchObject({ limit: 1, returned: 1, total_matches: 6, incomplete: true, next_from: 3, has_more: true });
    expect(result.incomplete_reasons.join(" ")).toContain("Earlier");
  });

  it("caps the first client page to the configured maximum", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => mockPage([]));
    await new JobNimbusClient({ ...config, maxPageSize: 1 }, fetchMock).searchJobs({ query: "Name", field: "client" });
    expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get("size")).toBe("1");
  });

  it("does not offer a next page beyond the API 10k window", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ ...job, jnid: `job-${i}` }));
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(mockPage(rows, 11000));
    expect(await new JobNimbusClient(config, fetchMock).searchJobs({ query: "Larch", field: "name", limit: 20, from: 9980 })).toMatchObject({ incomplete: true, next_from: null, has_more: true });
  });

  it.each([
    {}, { query: "" }, { query: "   " }, { query: "x" }, { query: "x".repeat(161) },
    { query: "roof\nname" }, { query: "roof", field: "email" }, { query: "roof", limit: 0 },
    { query: "roof", limit: 21 }, { query: "roof", limit: 1.5 }, { query: "roof", limit: NaN },
    { query: "roof", from: -1 }, { query: "roof", from: 9981 }, { query: "roof", from: 0.5 },
    { query: "roof", filter: { must: [] } }, { query: "roof", url: "https://example.com" },
  ])("rejects invalid input before HTTP: %j", async (input) => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(new JobNimbusClient(config, fetchMock).searchJobs(input as never)).rejects.toThrow("Invalid job search input");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{}, { results: null }, { results: [{}], count: 1 }, { results: [job], count: 0 }, { results: [job], count: "1" }, { results: [job, job], count: 2 }, { results: [], count: -1 }, { results: [], count: 1 }])("rejects malformed API pages: %j", async (body) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(reply(body));
    await expect(new JobNimbusClient(config, fetchMock).searchJobs({ query: "Larch", field: "name" })).rejects.toThrow(/search/);
  });

  it("rejects an oversized upstream result instead of silently dropping matches", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(mockPage([job, { ...job, jnid: "job-2" }]));
    await expect(new JobNimbusClient(config, fetchMock).searchJobs({ query: "Larch", field: "name", limit: 1 })).rejects.toThrow("invalid search page");
  });

  it("makes unknown totals explicit", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(reply({ results: [] }));
    expect(await new JobNimbusClient(config, fetchMock).searchJobs({ query: "Missing", field: "name" })).toMatchObject({ total_matches: null, incomplete: true, has_more: null });
  });

  it("keeps unknown client totals incomplete", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(reply({ results: [] }));
    expect(await new JobNimbusClient(config, fetchMock).searchJobs({ query: "Missing", field: "client" })).toMatchObject({ total_matches: null, incomplete: true });
  });

  it("bounds text and reports missing client information honestly", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(mockPage([{ ...job, name: "x".repeat(600), primary: undefined }]));
    const result = await new JobNimbusClient(config, fetchMock).searchJobs({ query: "Larch", field: "name" });
    expect(result.results[0]?.name).toHaveLength(512);
    expect(result.results[0]?.client).toEqual({ id: null, name: null });
    expect(result.incomplete_reasons.join(" ")).toContain("shortened");
  });

  it.each([401, 403, 429, 500])("propagates HTTP %i as failure", async (status) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("sensitive server body", { status }));
    await expect(new JobNimbusClient(config, fetchMock).searchJobs({ query: "Larch", field: "name" })).rejects.toMatchObject({ status });
  });

  it("fails the whole search if contact lookup fails instead of omitting client results", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("private", { status: 403 }));
    await expect(new JobNimbusClient(config, fetchMock).searchJobs({ query: "Larch" })).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("fails if the jobs query fails after a successful client lookup", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(mockPage([{ jnid: "contact-1" }])).mockImplementation(async () => new Response("private", { status: 500 }));
    await expect(new JobNimbusClient(config, fetchMock).searchJobs({ query: "Customer", field: "client" })).rejects.toMatchObject({ status: 500 });
    expect(fetchMock).toHaveBeenCalledTimes(3); // contacts, jobs, one jobs retry
  });

  it.each(["network", "invalid-json", "oversize", "timeout"])("preserves existing %s safeguards", async (kind) => {
    const fetchMock = vi.fn<typeof fetch>();
    if (kind === "network") fetchMock.mockRejectedValue(new Error("secret diagnostics"));
    if (kind === "invalid-json") fetchMock.mockResolvedValue(new Response("not json"));
    if (kind === "oversize") fetchMock.mockResolvedValue(new Response("x".repeat(config.maxResponseBytes + 1)));
    if (kind === "timeout") fetchMock.mockImplementation(async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }));
    await expect(new JobNimbusClient({ ...config, requestTimeoutMs: 20 }, fetchMock).searchJobs({ query: "Larch", field: "name" })).rejects.toThrow();
  });
});

describe("search MCP contract", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  async function connect(fetchMock: typeof fetch, allowedTools = config.allowedTools) {
    const server = createServer({ ...config, allowedTools }, fetchMock);
    const client = new Client({ name: "search-test", version: "1.0.0" });
    closeables.push(client, server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    return client;
  }

  it("advertises read-only annotations, validates arguments, and returns compact matches", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(mockPage([job]));
    const client = await connect(fetchMock);
    const tool = (await client.listTools()).tools.find((tool) => tool.name === "jobnimbus_search_jobs");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const bad = await client.callTool({ name: "jobnimbus_search_jobs", arguments: { query: " " } });
    expect(bad.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const good = await client.callTool({ name: "jobnimbus_search_jobs", arguments: { query: "Larch", field: "address" } });
    expect(good.isError).not.toBe(true);
    expect(JSON.stringify(good)).toContain("job-1");
    expect(JSON.stringify(good)).not.toContain(config.jobNimbusApiKey);
  });

  it("returns isError for API failures, never a successful empty page", async () => {
    const client = await connect(async () => new Response("private body", { status: 429 }));
    const result = await client.callTool({ name: "jobnimbus_search_jobs", arguments: { query: "Larch", field: "name" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("429");
    expect(JSON.stringify(result)).not.toMatch(/private body|results/);
  });

  it("honors existing allowlists without expanding write permissions", async () => {
    const permissions = resolvePermissions({ OPS_MCP_ALLOWED_TOOLS: "jobnimbus_search_jobs,jobnimbus_create_note" });
    expect(permissions.allowedTools).toEqual(["jobnimbus_search_jobs"]);
    const client = await connect(async () => mockPage([]), ["jobnimbus_get_job"]);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["jobnimbus_get_job"]);
    await expect(client.callTool({ name: "jobnimbus_search_jobs", arguments: { query: "Larch" } })).rejects.toMatchObject({ code: -32602 });
  });
});

describe("search results carry workflow and sales rep", () => {
  it("returns workflow and sales rep for each job, and asks only for those fields", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(mockPage([
      { ...job, record_type_name: "Retail", sales_rep: "user-9", sales_rep_name: "Test Rep" },
      { ...job, jnid: "job-2", record_type_name: "Insurance", sales_rep: { id: "user-8" }, sales_rep_name: "Other Rep" },
      { ...job, jnid: "job-3", sales_rep: "../bad" },
    ]));
    const result = await new JobNimbusClient(config, fetchMock).searchJobs({ query: "Larch", field: "address" });
    expect(result.results.map((r) => ({ workflow: r.workflow, sales_rep: r.sales_rep }))).toEqual([
      { workflow: "Retail", sales_rep: { id: "user-9", name: "Test Rep" } },
      { workflow: "Insurance", sales_rep: { id: "user-8", name: "Other Rep" } },
      { workflow: null, sales_rep: { id: null, name: null } },
    ]);
    const fields = new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get("fields")!.split(",");
    expect(fields).toEqual(expect.arrayContaining(["record_type_name", "sales_rep", "sales_rep_name"]));
    expect(fields).not.toContain("description");
    expect(JSON.stringify(result)).not.toMatch(/hidden|private@|private notes/);
  });
});


describe("partial-word scan covers the newest jobs first", () => {
  // 3,500 invented active jobs, more than the scan cap (MAX_SCAN_PAGES pages of SCAN_PAGE).
  const total = MAX_SCAN_PAGES * SCAN_PAGE + 500;
  const jobs = Array.from({ length: total }, (_, i) => ({
    jnid: `job-${i}`, number: String(10_000 + i), name: `Job ${i}`, is_active: true, date_created: 1_700_000_000 + i, date_updated: 1_700_000_000 + i,
    address_line1: i === total - 1 ? "1 Newest Heron Way" : i === 0 ? "1 Oldest Egret Way" : `${i} Plain St`,
  }));
  const scanReader = () => {
    const directions: string[] = [];
    const scanRead = vi.fn(async (path: string) => {
      const query = new URL(`https://x/${path}`).searchParams;
      const direction = query.get("sort_direction")!;
      directions.push(direction);
      const ordered = direction === "desc" ? [...jobs].reverse() : jobs;
      const from = Number(query.get("from")); const size = Number(query.get("size"));
      return { count: total, results: ordered.slice(from, from + size) };
    });
    return { scanRead, directions };
  };
  const exactRead = async () => ({ count: 0, results: [] });

  it("with the scan cap reached, the newest jobs are the ones scanned", async () => {
    const { scanRead, directions } = scanReader();
    const newest = await searchJobs({ query: "Newest Heron", field: "address" }, 100, exactRead, scanRead);
    expect(newest).toMatchObject({ match_mode: "partial_words", total_matches: 1, incomplete: true });
    expect(newest.results.map((r) => r.jnid)).toEqual([`job-${total - 1}`]);
    expect(newest.incomplete_reasons.join(" ")).toContain(`Only the ${MAX_SCAN_PAGES * SCAN_PAGE} most recently created active jobs were scanned for partial matches; older jobs were not checked.`);
    expect(scanRead).toHaveBeenCalledTimes(MAX_SCAN_PAGES);
    expect(new Set(directions)).toEqual(new Set(["desc"]));

    const oldest = await searchJobs({ query: "Oldest Egret", field: "address" }, 100, exactRead, scanReader().scanRead);
    expect(oldest).toMatchObject({ total_matches: 0, incomplete: true });
  });

  it("scanAll keeps oldest first by default", async () => {
    const { scanRead, directions } = scanReader();
    const scan = await scanAll("jobs", "jnid", [{ term: { is_active: true } }], 100, scanRead, "job");
    expect(scan.complete).toBe(false);
    expect(scan.rows[0]?.jnid).toBe("job-0");
    expect(new Set(directions)).toEqual(new Set(["asc"]));
  });

  it("the other scanAll callers still send asc", async () => {
    const directions: string[] = [];
    const jobFilters: string[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/account/settings")) return reply(SETTINGS);
      if (u.searchParams.has("sort_direction")) directions.push(`${u.pathname.replace("/api1/", "")}:${u.searchParams.get("sort_direction")}`);
      if (u.pathname.endsWith("/api1/jobs")) jobFilters.push(`${u.searchParams.get("sort_direction")} ${u.searchParams.get("filter")}`);
      return mockPage([]);
    });
    const client = new JobNimbusClient(config, fetchMock);
    await client.findTasks({});
    await client.findContacts({ zip: "00110" });
    await client.schedule({});
    await client.jobsByStatus({ workflow: "Retail" });
    const beforeSales = jobFilters.length;
    const sales = await client.salesReport({ month: "2026-10", signed_status: "Job Scheduled" }) as { complete?: boolean };
    expect(sales.complete).toBe(true);
    expect(directions).toEqual(expect.arrayContaining(["tasks:asc", "contacts:asc", "v2/workorders:asc", "jobs:asc"]));
    expect(directions.every((d) => d.endsWith(":asc"))).toBe(true);
    // jobnimbus_sales_report scans the jobs created in its period oldest first.
    const salesJobReads = jobFilters.slice(beforeSales);
    expect(salesJobReads.length).toBeGreaterThan(0);
    expect(salesJobReads.every((read) => read.startsWith("asc "))).toBe(true);
    expect(salesJobReads.some((read) => /"range":\{"date_created":\{"gte":\d+,"lte":\d+\}\}/.test(read))).toBe(true);
  });
});

describe("approximate street match", () => {
  // Invented streets and people.
  const home = (jnid: string, line1: string | null, fields: Record<string, unknown> = {}) => ({
    jnid, number: `9${jnid.replace(/\D/g, "")}`, name: line1 ?? "No address", is_active: true, date_created: 1_700_000_000, date_updated: 100,
    address_line1: line1, city: "Egretville", zip: "00199", primary: { id: `c-${jnid}`, name: "Pat Example" }, ...fields,
  });
  type Field = "any" | "address" | "name" | "client" | "number";
  async function run(query: string, rows: unknown[], options: { field?: Field; limit?: number; from?: number; count?: number; index?: JobIndexCache } = {}) {
    const read = vi.fn(async () => ({ count: 0, results: [] }));
    const scanRead = vi.fn(async () => ({ count: options.count ?? rows.length, results: rows }));
    const { field, limit, from, index } = options;
    const result = await searchJobs({ query, ...(field ? { field } : {}), ...(limit ? { limit } : {}), ...(from ? { from } : {}) }, 100, read, scanRead, index);
    return { result, ids: result.results.map((r) => r.jnid), words: (result as { approximate_words?: unknown }).approximate_words, note: (result as { match_note?: string }).match_note, read, scanRead };
  }
  const NOTE = "No job has these words as written. These jobs are on streets spelled alike, so they may not be the one meant: tell the user the address found and get a yes before using it.";

  it("finds a street with one wrong letter and says that it is approximate", async () => {
    const { result, ids, words, note } = await run("27 Stamford Rd", [home("j1", "27 Stanford Rd"), home("j2", "31 Stanford Rd"), home("j3", "27 Heron Rd")]);
    expect(ids).toEqual(["j1"]);
    expect(result).toMatchObject({ match_mode: "approximate", total_matches: 1, incomplete: false, next_from: null });
    expect(note).toBe(NOTE);
    expect(words).toEqual([{ searched: "stamford", found: ["stanford"] }]);
  });

  it.each([
    ["three wrong letters", "27 Stomfard", "27 Stanford Rd", false],
    ["two wrong letters in six", "27 Plevor", "27 Plover Ln", true],
    ["swapped letters count as one edit", "27 Hreon", "27 Heron Ln", true],
    ["a missing letter", "27 Egrt", "27 Egret Way", true],
    ["an added letter", "27 Egreet", "27 Egret Way", true],
    ["two letters wrong in eight", "27 Stamfort", "27 Stanford Rd", true],
  ])("handles %s", async (_name, query, address, found) => {
    expect((await run(query, [home("j1", address)])).ids).toEqual(found ? ["j1"] : []);
  });

  // Both sides of every limit: letters in the searched word, with and without a house number.
  it.each([
    ["tam", "tem", 0, 0], ["tern", "torn", 1, 0], ["tern", "toro", 1, 0], ["heron", "haron", 1, 1], ["heron", "harom", 1, 1],
    ["plover", "plavor", 2, 1], ["plover", "plaver", 2, 1], ["plover", "plavar", 2, 1], ["pelican", "pelacen", 2, 1], ["pelican", "palacen", 2, 1],
    ["stanford", "stemford", 2, 2], ["stanford", "stemfard", 2, 2], ["sandpiper", "sondpipar", 2, 2], ["sandpiper", "sondpupar", 2, 2],
  ])("compares %s with %s by the limits: %i edits with a house number, %i without", async (searched, street, withNumber, alone) => {
    let edits = 0;
    for (let i = 0; i < searched.length; i++) if (searched[i] !== street[i]) edits++;
    const rows = [home("j1", `27 ${street} Ln`)];
    expect((await run(`27 ${searched}`, rows)).ids).toEqual(edits <= withNumber ? ["j1"] : []);
    expect((await run(searched, rows)).ids).toEqual(edits <= alone ? ["j1"] : []);
  });

  it("finds split and joined street names", async () => {
    const split = await run("27 Stam Ford", [home("j1", "27 Stanford Rd")]);
    expect(split.ids).toEqual(["j1"]);
    expect(split.words).toEqual([{ searched: "stam ford", found: ["stanford"] }]);
    const joined = await run("27 Stonewren", [home("j1", "27 Stone Wren Rd")]);
    expect(joined.ids).toEqual(["j1"]);
    expect(joined.words).toEqual([{ searched: "stonewren", found: ["stone wren"] }]);
    expect((await run("Stonewern", [home("j1", "27 Stone Wren Rd")])).ids).toEqual(["j1"]);
  });

  it("joins a street type only when the result is exactly the same word", async () => {
    expect((await run("27 Oakpoint", [home("j1", "27 Oak Point Rd")])).ids).toEqual(["j1"]);
    expect((await run("27 Bayberry", [home("j1", "27 Bay Rd")])).ids).toEqual([]);
    expect((await run("27 Way Land", [home("j1", "27 Wayland Dr")])).ids).toEqual(["j1"]);
  });

  it("does not join words across a number, another field or the end of the street", async () => {
    expect((await run("Stam 27 Ford", [home("j1", "27 Stanford Rd")])).ids).toEqual([]);
    expect((await run("27 Stonewren", [home("j1", "27 Stone", { address_line2: "Wren" })])).ids).toEqual([]);
  });

  it("compares joined words only when no street matches word by word", async () => {
    const { ids } = await run("27 Stonewren", [home("j1", "27 Stone Wren Rd"), home("j2", "27 Stonewran Rd")]);
    expect(ids).toEqual(["j2"]);
  });

  it("keeps house numbers exact", async () => {
    const rows = [home("j1", "27 Stanford Rd"), home("j2", "127 Stanford Rd"), home("j3", "27A Stanford Rd")];
    expect((await run("72 Stamford", rows)).ids).toEqual([]);
    expect((await run("27 Stamford", rows)).ids).toEqual(["j1"]);
    expect((await run("27a Stamford", rows)).ids).toEqual(["j3"]);
    expect((await run("27b Stamford", rows)).ids).toEqual([]);
    expect((await run("15th Stamford", [home("j1", "16th Stanford Rd")])).ids).toEqual([]);
  });

  it("does not take a job number or a job name's number for the house number", async () => {
    const rows = [home("j1", "99 Stanford Rd", { number: "27", name: "Permit 27" })];
    expect((await run("27 Stamford", rows)).ids).toEqual([]);
  });

  it("accepts a ZIP and city after the street, and a ZIP alone does not loosen the limits", async () => {
    const rows = [home("j1", "27 Stanford Rd"), home("j2", "27 Plover Ln")];
    expect((await run("27 Stamford Rd Egretville 00199", rows)).ids).toEqual(["j1"]);
    expect((await run("27 Stamford Rd 00198", rows)).ids).toEqual([]);
    expect((await run("Plavor 00199", rows)).ids).toEqual([]);
    expect((await run("27 Plavor 00199", rows)).ids).toEqual(["j2"]);
  });

  it("ignores street types, and says which one was not found", async () => {
    const { ids, words } = await run("27 Stamford Court", [home("j1", "27 Stanford Rd", { date_updated: 900 }), home("j2", "27 Stanford Ct"), home("j3", "27 Stanford")]);
    expect(ids).toEqual(["j2", "j1", "j3"]);
    expect(words).toEqual([{ searched: "stamford", found: ["stanford"] }]);
    const typeOnly = await run("27 Stanford Court", [home("j1", "27 Stanford Rd")]);
    expect(typeOnly.result.match_mode).toBe("approximate");
    expect(typeOnly.words).toEqual([{ searched: "court", found: [] }]);
  });

  it("does not run with nothing but numbers and street types", async () => {
    const { result, ids } = await run("27 Point Rd", [home("j1", "27 Stanford Ct")]);
    expect(ids).toEqual([]);
    expect(result.match_mode).toBe("partial_words");
  });

  it("needs the street itself to match, not only the client or the city", async () => {
    const rows = [home("j1", "5 Heron Ln", { primary: { id: "c", name: "Sam Plover" } })];
    expect((await run("Plover Road", rows)).ids).toEqual([]);
    expect((await run("Egretville Road", rows)).ids).toEqual([]);
    expect((await run("Plover Haron", rows)).ids).toEqual(["j1"]);
  });

  it("finds the close street even when the misspelled word is in the job name, the client or the city", async () => {
    expect((await run("27 Stamford Court", [home("j1", "27 Stanford Rd", { name: "27 Stamford Rd" })])).ids).toEqual(["j1"]);
    expect((await run("27 Plover Court", [home("j1", "27 Plaver Rd", { primary: { id: "c", name: "Sam Plover" } })])).ids).toEqual(["j1"]);
    expect((await run("27 Egretville Court", [home("j1", "27 Egretvale Rd")], { field: "address" })).ids).toEqual(["j1"]);
    // With the street matched by another word, the client's name stays as written.
    expect((await run("27 Stamford Plover", [home("j1", "27 Stanford Plaver Rd", { primary: { id: "c", name: "Sam Plover" } })])).words).toEqual([{ searched: "stamford", found: ["stanford"] }]);
  });

  it("does not compare a text of more than 12 words, which is a sentence and not an address", async () => {
    const people = "ann bob cam dee eve fay gus hal ivy jay".split(" ");
    const rows = [home("j1", "27 Stanford Rd", { primary: { id: "c", name: people.join(" ") } })];
    expect((await run(`27 Stamford ${people.join(" ")}`, rows)).ids).toEqual(["j1"]);
    const { result } = await run(`27 Stamford Rd ${people.join(" ")}`, rows);
    expect(result).toMatchObject({ match_mode: "partial_words", total_matches: 0 });
  });

  it("tolerates a misspelled street type, however the record writes it, but never takes it for the street", async () => {
    for (const [query, address] of [["27 Stanford Raod", "27 Stanford Road"], ["27 Stanford Raod", "27 Stanford Rd"], ["27 Stanford Stret", "27 Stanford St"], ["27 Oak Piont Rd", "27 Oak Point Rd"]] as const) {
      expect((await run(query, [home("j1", address)])).ids).toEqual(["j1"]);
    }
    expect((await run("27 Stanford Raod", [home("j1", "27 Stanford Rd")])).words).toEqual([{ searched: "raod", found: ["rd"] }]);
    expect((await run("27 Raod", [home("j1", "27 Stanford Road")])).ids).toEqual([]);
    expect((await run("Example Raod", [home("j1", "27 Stanford Road")])).ids).toEqual([]);
  });

  it("joins a street type written short or in full", async () => {
    for (const query of ["27 Oakpoint", "27 Oakpt"]) {
      const { ids, words } = await run(query, [home("j1", "27 Oak Pt Rd", { date_updated: 2 }), home("j2", "27 Oak Point Rd", { date_updated: 1 })]);
      expect(ids).toEqual(["j1", "j2"]);
      expect(words).toEqual([{ searched: query.slice(3).toLowerCase(), found: ["oak pt", "oak point"] }]);
    }
  });

  it("does not take a unit number for the house number", async () => {
    const units = [home("j1", "100 Stanford Rd", { address_line2: "Unit 27" }), home("j2", "100 Stanford Rd Unit 27"), home("j3", "100 Stanford Rd #27")];
    expect((await run("27 Stamford", units)).ids).toEqual([]);
    expect((await run("100 Stamford Unit 27", units)).ids).toEqual(["j1", "j2", "j3"]);
    expect((await run("27 Stamford", [home("j1", "25-27 Stanford Rd")])).ids).toEqual(["j1"]);
    // A unit number alone does not loosen the limits either: plavor is 2 edits from plover.
    expect((await run("Plavor Unit 27", [home("j1", "100 Plover Ln Unit 27")])).ids).toEqual([]);
  });

  it("orders by closeness, then by last update, and pages with limit and from", async () => {
    const rows = [
      home("j1", "27 Stemford Rd", { date_updated: 900 }), home("j2", "27 Stanford Rd", { date_updated: 100 }), home("j3", "27 Stanford Rd", { date_updated: 300 }),
      home("j4", "27 Stanford Rd", { is_active: false, date_updated: 999 }),
    ];
    const all = await run("27 Stanfird", rows);
    expect(all.ids).toEqual(["j3", "j2"]);
    const ranked = await run("27 Stamfurd", [home("j1", "27 Stamford Rd", { date_updated: 1 }), home("j2", "27 Stanford Rd", { date_updated: 900 }), home("j3", "27 Stanfurd Rd", { date_updated: 500 })]);
    expect(ranked.ids).toEqual(["j3", "j1", "j2"]);
    expect(ranked.words).toEqual([{ searched: "stamfurd", found: ["stanfurd", "stamford", "stanford"] }]);
    const first = await run("27 Stanfird", rows, { limit: 1 });
    expect(first.result).toMatchObject({ returned: 1, total_matches: 2, has_more: true, next_from: 1, incomplete: true });
    const second = await run("27 Stanfird", rows, { limit: 1, from: 1 });
    expect(second.ids).toEqual(["j2"]);
    expect(second.result).toMatchObject({ match_mode: "approximate", total_matches: 2, has_more: false, next_from: null });
  });

  it("never runs when the exact or partial step finds something", async () => {
    const rows = [home("j1", "27 Stanford Rd"), home("j2", "27 Stamford Rd")];
    const partial = await run("27 Stamford", rows);
    expect(partial.ids).toEqual(["j2"]);
    expect(partial.result.match_mode).toBe("partial_words");
    expect(partial.result).not.toHaveProperty("approximate_words");
    const scanRead = vi.fn();
    const exact = await searchJobs({ query: "27 Stamford Rd", field: "address" }, 100, async () => ({ count: 1, results: [rows[1]] }), scanRead);
    expect(exact.match_mode).toBe("exact_phrase");
    expect(scanRead).not.toHaveBeenCalled();
    // A partial match beyond the requested offset is still a partial match.
    expect((await run("27 Stamford", rows, { from: 5 })).result).toMatchObject({ match_mode: "partial_words", total_matches: 1 });
  });

  it.each(["name", "client", "number"] as const)("is never used with field=%s", async (field) => {
    const { result, ids } = await run("Stamford", [home("j1", "27 Stanford Rd", { primary: { id: "c", name: "Ann Stanford" } })], { field });
    expect(ids).toEqual([]);
    expect(result.match_mode).not.toBe("approximate");
  });

  it("works with field=address and without a house number", async () => {
    expect((await run("Stamford", [home("j1", "27 Stanford Rd")], { field: "address" })).ids).toEqual(["j1"]);
    expect((await run("Pat Stamford", [home("j1", "27 Stanford Rd")], { field: "address" })).ids).toEqual([]);
  });

  it("gives the plain empty answer when nothing is close", async () => {
    const { result, note } = await run("27 Sandpiper", [home("j1", "27 Stanford Rd"), home("j2", null)]);
    expect(result).toMatchObject({ match_mode: "partial_words", total_matches: 0, results: [], incomplete: false });
    expect(note).toMatch(/^No exact match, so active jobs were scanned/);
    expect(result).not.toHaveProperty("approximate_words");
  });

  it("makes no request beyond the ones of the partial step", async () => {
    const close = await run("27 Stamford", [home("j1", "27 Stanford Rd")], { field: "address" });
    const none = await run("27 Sandpiper", [home("j1", "27 Stanford Rd")], { field: "address" });
    expect([close.read, close.scanRead, none.read, none.scanRead].map((f) => f.mock.calls.length)).toEqual([1, 1, 1, 1]);
  });

  it.each(["short", "empty", "later"] as const)("a %s scan page with a higher count is incomplete and is not cached", async (kind) => {
    const index = new JobIndexCache();
    const homeRow = (jnid: string) => home(jnid, "27 Stanford Rd");
    let loads = 0;
    const scanRead = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      loads += 1;
      if (kind === "short") return { count: 5, results: [homeRow("j1")] };
      if (kind === "empty") return { count: 5, results: [] };
      if (from === 0) return { count: 5, results: Array.from({ length: size }, (_, i) => homeRow(`f${i}`)) };
      return { count: 5, results: [homeRow("later")] };
    });
    const first = await searchJobs({ query: "27 Stamford", field: "address" }, 2, async () => ({ count: 0, results: [] }), scanRead, index);
    expect(first.incomplete).toBe(true);
    expect(first.incomplete_reasons.join(" ")).not.toMatch(/Only the|More than/);
    expect(first.incomplete_reasons.join(" ")).toContain(cutPageWarning("active jobs"));
    const afterFirst = scanRead.mock.calls.length;
    const second = await searchJobs({ query: "27 Stamford", field: "address" }, 2, async () => ({ count: 0, results: [] }), scanRead, index);
    expect(scanRead.mock.calls.length).toBeGreaterThan(afterFirst);
    expect(second.incomplete).toBe(true);
    expect(loads).toBeGreaterThan(1);
  });

  it("reads again after a cut page and can become complete", async () => {
    const index = new JobIndexCache();
    let cut = true;
    const scanRead = vi.fn(async () => cut
      ? { count: 5, results: [home("j1", "27 Stanford Rd")] }
      : { count: 1, results: [home("j1", "27 Stanford Rd")] });
    const first = await searchJobs({ query: "27 Stamford", field: "address" }, 100, async () => ({ count: 0, results: [] }), scanRead, index);
    expect(first.incomplete).toBe(true);
    cut = false;
    const second = await searchJobs({ query: "27 Stamford", field: "address" }, 100, async () => ({ count: 0, results: [] }), scanRead, index);
    expect(second).toMatchObject({ match_mode: "approximate", incomplete: false, total_matches: 1 });
  });

  it("still reuses a page-limit scan from the cache", async () => {
    const index = new JobIndexCache();
    const full = Array.from({ length: 100 }, (_, i) => home(`j${i}`, `${i} Stanford Rd`));
    const scanRead = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      const from = Number(url.searchParams.get("from"));
      return { count: 99_999, results: full.slice(0, Number(url.searchParams.get("size"))) };
    });
    const first = await searchJobs({ query: "27 Stamford", field: "address" }, 100, async () => ({ count: 0, results: [] }), scanRead, index);
    expect(first.incomplete_reasons.join(" ")).toContain(`Only the ${MAX_SCAN_PAGES * SCAN_PAGE} most recently created active jobs were scanned`);
    const calls = scanRead.mock.calls.length;
    const second = await searchJobs({ query: "27 Stamford", field: "address" }, 100, async () => ({ count: 0, results: [] }), scanRead, index);
    expect(scanRead.mock.calls.length).toBe(calls);
    expect(second.incomplete).toBe(true);
  });

  it("shares one in-flight cut-page read between concurrent searches", async () => {
    const index = new JobIndexCache();
    let started = 0;
    const scanRead = vi.fn(async () => {
      started += 1;
      await Promise.resolve();
      return { count: 5, results: [home("j1", "27 Stanford Rd")] };
    });
    const read = async () => ({ count: 0, results: [] });
    const [a, b] = await Promise.all([
      searchJobs({ query: "27 Stamford", field: "address" }, 100, read, scanRead, index),
      searchJobs({ query: "27 Stamford", field: "address" }, 100, read, scanRead, index),
    ]);
    expect(started).toBe(1);
    expect(a.incomplete).toBe(true);
    expect(b.incomplete).toBe(true);
  });

  it.each(["last", "empty_last"] as const)("a valid %s scan page stays complete", async (kind) => {
    const scanRead = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      if (kind === "last") {
        if (from === 0) return { count: size + 1, results: Array.from({ length: size }, (_, i) => home(`f${i}`, `${i} Stanford Rd`)) };
        return { count: size + 1, results: [home("j1", "27 Stanford Rd")] };
      }
      if (from === 0) return { results: Array.from({ length: size }, (_, i) => home(`f${i}`, `${i} Stanford Rd`)) };
      return { count: size, results: [] };
    });
    const result = await searchJobs({ query: "27 Stamford", field: "address" }, 2, async () => ({ count: 0, results: [] }), scanRead);
    expect(result.incomplete).toBe(false);
    expect(result.incomplete_reasons.join(" ")).not.toMatch(/Only the|fewer/);
  });

  it("keeps the warning of an incomplete job list and the age of a reused one", async () => {
    const full = Array.from({ length: 100 }, (_, i) => home(`j${i}`, `${i} Stanford Rd`));
    const { result } = await run("27 Stamford", full, { count: 99_999 });
    expect(result).toMatchObject({ match_mode: "approximate", incomplete: true });
    expect(result.incomplete_reasons.join(" ")).toContain(`Only the ${MAX_SCAN_PAGES * SCAN_PAGE} most recently created active jobs were scanned`);
    const index = new JobIndexCache();
    const rows = [home("j1", "27 Stanford Rd")];
    await run("27 Stamford", rows, { index });
    const again = await run("27 Stamford", rows, { index });
    expect(again.scanRead).not.toHaveBeenCalled();
    expect(again.note).toContain(NOTE);
    expect(again.note).toContain("reused from less than a minute ago");
  });

  it("keeps the total unknown when the client lookup was incomplete", async () => {
    const read = async (resource: string) => (resource === "contacts" ? { count: 40, results: [{ jnid: "c-1" }] } : { count: 0, results: [] });
    const result = await searchJobs({ query: "27 Stamford" }, 100, read, async () => ({ count: 1, results: [home("j1", "27 Stanford Rd")] }));
    expect(result).toMatchObject({ match_mode: "approximate", total_matches: null, incomplete: true, returned: 1 });
  });
});

describe("the job search does not publish the control-character pattern", () => {
  it("publishes the length limits and no pattern", () => {
    const { properties } = z.toJSONSchema(searchJobsSchema, { io: "input" }) as { properties: Record<string, Record<string, unknown>> };
    expect(properties.query).toEqual({ type: "string", minLength: 1, maxLength: 160, description: expect.any(String) });
  });

  it.each(["roof\nname", "roof\u0000name", "roof\u001fname", "roof\u007fname"])("still refuses %j before any request", async (query) => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(new JobNimbusClient(config, fetchMock).searchJobs({ query })).rejects.toThrow("Invalid job search input");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("house numbers and streets in the job name", () => {
  // Invented streets and people.
  const home = (jnid: string, line1: string | null, fields: Record<string, unknown> = {}) => ({
    jnid, number: `9${jnid.replace(/\D/g, "")}`, name: line1 ?? "No address", is_active: true, date_created: 1_700_000_000, date_updated: 100,
    address_line1: line1, city: "Egretville", zip: "00199", primary: { id: `c-${jnid}`, name: "Pat Example" }, ...fields,
  });
  type Field = "any" | "address" | "name" | "client";
  async function run(query: string, rows: unknown[], field?: Field, exact: unknown[] = []) {
    const read = vi.fn(async (resource: string) => (resource === "jobs" ? { count: exact.length, results: exact } : { count: 0, results: [] }));
    const scanRead = vi.fn(async () => ({ count: rows.length, results: rows }));
    const result = await searchJobs({ query, ...(field ? { field } : {}) }, 100, read, scanRead);
    return { result, ids: result.results.map((r) => r.jnid), note: (result as { match_note?: string }).match_note ?? "" };
  }
  const UNITS = [
    home("j1", "100 Stanford Rd", { address_line2: "Unit 27" }), home("j2", "100 Stanford Rd Apt 27"), home("j3", "100 Stanford Rd #27"),
  ];

  it("the partial step does not take a unit number for the house number", async () => {
    for (const field of [undefined, "address", "name"] as const) {
      const none = await run("27 Stanford", UNITS, field);
      expect(none.ids).toEqual([]);
      expect(none.result).toMatchObject({ match_mode: "partial_words", total_matches: 0 });
      expect((await run("100 Stanford", UNITS, field)).ids).toEqual(["j1", "j2", "j3"]);
      expect((await run("#100 Stanford", UNITS, field)).ids).toEqual(["j1", "j2", "j3"]);
    }
    const right = await run("27 Stanford", [...UNITS, home("j4", "27 Stanford Rd")]);
    expect(right.ids).toEqual(["j4"]);
    expect(right.result.match_mode).toBe("partial_words");
    expect((await run("100 Stanford Unit 27", UNITS)).ids).toEqual(["j1"]);
  });

  it("the approximate step still refuses a unit number, and the exact step is unchanged", async () => {
    expect((await run("27 Stamford", UNITS)).ids).toEqual([]);
    expect((await run("100 Stamford", UNITS)).result.match_mode).toBe("approximate");
    const exact = await run("100 Stanford Rd Apt 27", UNITS, "address", [UNITS[1]]);
    expect(exact.result).toMatchObject({ match_mode: "exact_phrase", total_matches: 1 });
    expect(exact.ids).toEqual(["j2"]);
  });

  it("accepts the house number of the ZIP, of a range and with a letter", async () => {
    expect((await run("00199 Stanford", UNITS)).ids).toEqual(["j1", "j2", "j3"]);
    expect((await run("27 Stanford", [home("j5", "25-27 Stanford Rd")])).ids).toEqual(["j5"]);
    expect((await run("12b Stanford", [home("j6", "12b Stanford Rd"), home("j7", "12 Stanford Rd Apt 12b")])).ids).toEqual(["j6"]);
  });

  it("takes the house number from the job name when the name is searched", async () => {
    const named = [home("j8", null, { name: "27 Heron Ln", address_line2: null })];
    expect((await run("27 Heron", named)).ids).toEqual(["j8"]);
    expect((await run("27 Heron", named, "name")).ids).toEqual(["j8"]);
    // field=address: the partial step does not read the name; the approximate step compares it as the street and says so.
    const byAddress = await run("27 Heron", named, "address");
    expect(byAddress.ids).toEqual(["j8"]);
    expect(byAddress.result.match_mode).toBe("approximate");
    expect(byAddress.note).toContain("matched by the street in its job name");
  });

  it("does not apply the house number rule to a client search", async () => {
    const owned = [home("j10", "5 Egret Way", { primary: { id: "c-10", name: "4 Pines Holdings" } })];
    expect((await run("4 Pines", owned, "client")).ids).toEqual(["j10"]);
  });

  it("with field=any, still finds a client whose name starts with the number", async () => {
    const owned = [home("j10", "5 Egret Way", { name: "Reroof", primary: { id: "c-10", name: "4 Pines Holdings" } }), home("j11", "5 Egret Way", { name: "Reroof", address_line2: "Unit 4", primary: { id: "c-11", name: "Pines Inc" } })];
    expect((await run("4 Pines", owned)).ids).toEqual(["j10"]);
  });

  it("with field=any, still finds a job by its number at the start of the query", async () => {
    const rows = [home("j12", "45 Oak St", { number: "1234", name: "Smith Reroof", primary: { id: "c-12", name: "Pat Smith" } }), home("j13", "45 Oak St Apt 1234", { number: "5678", primary: { id: "c-13", name: "Pat Smith" } })];
    expect((await run("#1234", rows)).ids).toEqual(["j12"]);
    expect((await run("1234 Smith", rows)).ids).toEqual(["j12"]);
    // A job number is not a house number when only the address is searched.
    expect((await run("1234 Oak", rows, "address")).ids).toEqual([]);
  });

  it("compares the job name as the street when both address lines are empty, and says so", async () => {
    for (const empty of [{ address_line1: null, address_line2: null }, { address_line1: "", address_line2: "  " }, { address_line1: undefined }]) {
      const rows = [home("j1", null, { ...empty, name: "27 Stanford Rd" })];
      for (const field of [undefined, "address"] as const) {
        const { result, ids, note } = await run("27 Stamford", rows, field);
        expect(ids).toEqual(["j1"]);
        expect(result.match_mode).toBe("approximate");
        expect(note).toContain("A listed job with no address in JobNimbus was matched by the street in its job name.");
      }
    }
  });

  it("does not use the name as the street of a job that has an address, nor say so", async () => {
    expect((await run("27 Stamford", [home("j1", "27 Heron Ln", { name: "27 Stanford Rd" })])).ids).toEqual([]);
    const withAddress = await run("27 Stamford", [home("j2", "27 Stanford Rd"), home("j3", null, { name: "Roof for Pat" })]);
    expect(withAddress.ids).toEqual(["j2"]);
    expect(withAddress.note).not.toContain("job name");
    // A job with neither an address nor a name is never compared.
    expect((await run("27 Stamford", [home("j4", null, { name: null })])).ids).toEqual([]);
  });
});

describe("full address search", () => {
  // Invented streets and people.
  const home = (jnid: string, line1: string | null, fields: Record<string, unknown> = {}) => ({
    jnid, number: `9${jnid.replace(/\D/g, "") || "0"}`, name: line1 ?? "No address", is_active: true, date_created: 1_700_000_000, date_updated: 100,
    address_line1: line1, city: "Sampleville", state_text: "OH", zip: "00100", primary: { id: `c-${jnid}`, name: "Pat Example" }, ...fields,
  });
  type Field = "any" | "address" | "name" | "client";
  async function run(query: string, rows: unknown[], field?: Field, index?: JobIndexCache) {
    const read = vi.fn(async () => ({ count: 0, results: [] }));
    const scanRead = vi.fn(async () => ({ count: rows.length, results: rows }));
    const result = await searchJobs({ query, ...(field ? { field } : {}) }, 100, read, scanRead, index);
    return { result, ids: result.results.map((r) => r.jnid), words: (result as { approximate_words?: unknown }).approximate_words, note: (result as { match_note?: string }).match_note ?? "", read, scanRead };
  }
  const NOTE = "No job has these words as written. These jobs are on streets spelled alike, so they may not be the one meant: tell the user the address found and get a yes before using it.";
  const HERON = home("heron", "5 Heron Point Road");
  const FIELDS = ["any", "address"] as const;
  const FULL = [
    "5 Heron Point Road, Sampleville, OH",
    "5 Heron Point Road, Sampleville, OH 00100",
    "5 Heron Point Road, Sampleville, Ohio 00100",
    "5 Heron Point Road, Sampleville, OH 00100-1234",
    "5 Heron Point Road, Sampleville, OH 00100, USA",
    "5 Heron Point Road, Sampleville OH 00100",
    "5 Heron Point Road, Sampleville 00100-1234",
    "5 Heron Point Road, Sampleville 00100, USA",
  ];

  it.each(FIELDS)("finds a job from a full address with field=%s", async (field) => {
    for (const query of FULL) {
      const found = await run(query, [HERON], field);
      expect(found.ids, query).toEqual(["heron"]);
      expect(found.result.match_mode, query).toBe("partial_words");
    }
    for (const query of FULL) {
      const close = await run(query.replace("Heron", "Herron"), [HERON], field);
      expect(close.ids, query).toEqual(["heron"]);
      expect(close.result.match_mode, query).toBe("approximate");
      expect(close.note, query).toBe(NOTE);
      expect(close.words, query).toEqual([{ searched: "herron", found: ["heron"] }]);
    }
  });

  it.each(FIELDS)("does not return a job that differs by state, city, ZIP or house number with field=%s", async (field) => {
    const rows = [
      HERON,
      home("il", "5 Heron Point Road", { state_text: "IL" }),
      home("city", "5 Heron Point Road", { city: "Otherville" }),
      home("zip", "5 Heron Point Road", { zip: "00101" }),
      home("num", "6 Heron Point Road"),
      home("main-il", "5 Main St", { state_text: "IL", primary: { id: "c-main", name: "Pat Example" } }),
      home("ohara", "5 Heron Point Road", { state_text: "IL", primary: { id: "c-ohara", name: "Riley O'Hara" } }),
    ];
    const miss = [
      ["5 Heron Point Road, Sampleville, IL", ["il", "ohara"]],
      ["5 Heron Point Road, Otherville, OH", ["city"]],
      ["5 Heron Point Road, Sampleville, OH 00101", ["zip"]],
      ["6 Heron Point Road, Sampleville, OH", ["num"]],
      ["5 Heron Point Road, Sampleville, OH", ["heron", "zip"]],
    ] as const;
    for (const [query, ids] of miss) {
      expect((await run(query, rows, field)).ids, query).toEqual([...ids]);
      const close = await run(query.replace("Heron", "Herron"), rows, field);
      expect(close.ids, query).toEqual([...ids]);
      expect(close.result.match_mode, query).toBe("approximate");
    }
    expect((await run("5 Main St, Sampleville, MA", rows, field)).ids).toEqual([]);
    expect((await run("5 Maim St, Sampleville, MA", rows, field)).ids).toEqual([]);
  });

  it.each(FIELDS)("never matches a job by its state alone with field=%s", async (field) => {
    const rows = [
      HERON,
      home("daniel", "9 Egret Way", { city: "Otherville", primary: { id: "c-daniel", name: "Daniel Oh" } }),
      home("other", "8 Finch Ln", { primary: { id: "c-other", name: "Daniel West" } }),
    ];
    expect((await run("OH", rows, field)).ids).toEqual(field === "any" ? ["daniel"] : []);
    expect((await run("Ohio", rows, field)).ids).toEqual([]);
    expect((await run("Sampleville, OH", rows, field)).ids).toEqual([]);
    expect((await run("Daniel Oh", rows, field)).ids).toEqual(field === "any" ? ["daniel"] : []);
    expect((await run("Daniel E, Oh", [home("west", "8 Egret Way", { primary: { id: "c-west", name: "Daniel West" } })], field)).ids).toEqual([]);
  });

  it.each(FIELDS)("requires the city written before the state with field=%s", async (field) => {
    const dayton = home("dayton", "12 Dayton St", { city: "Dayton" });
    const columbus = home("columbus", "12 Dayton St", { city: "Columbus" });
    const unit = home("unit", "5 Heron Point Road", { address_line2: "Unit 2" });
    const blankCity = home("line2", "5 Heron Point Road", { city: "", address_line2: "Sampleville" });
    expect((await run("12 Dayton St, Dayton, OH", [dayton, columbus], field)).ids).toEqual(["dayton"]);
    const close = await run("12 Daytin St, Dayton, OH", [dayton, columbus], field);
    expect(close.ids).toEqual(["dayton"]);
    expect(close.result.match_mode).toBe("approximate");
    expect((await run("5 Heron Point Road, Unit 2, OH", [unit], field)).ids).toEqual(["unit"]);
    expect((await run("5 Heron Point Road, Sampleville, OH", [blankCity], field)).ids).toEqual(["line2"]);
  });

  it.each(FIELDS)("keeps a state name that belongs to the street or the city with field=%s", async (field) => {
    const rows = [
      home("ohio-st", "12 Ohio Street"),
      home("va-ave", "8 Virginia Ave", { state_text: "MD" }),
      home("ohio-full", "12 Ohio Street"),
      home("lake", "12 Lake Washington Blvd", { state_text: "OH" }),
      home("wash-city", "5 Main St", { city: "Washington", state_text: "PA", zip: "00150" }),
      HERON,
    ];
    expect((await run("12 Ohio Street", rows, field)).ids).toEqual(["ohio-st", "ohio-full"]);
    expect((await run("8 Virginia Ave", rows, field)).ids).toEqual(["va-ave"]);
    expect((await run("12 Ohio Street, Sampleville, OH", rows, field)).ids).toEqual(["ohio-st", "ohio-full"]);
    expect((await run("12 Lake Washington", rows, field)).ids).toEqual(["lake"]);
    expect((await run("5 Main St, Washington", rows, field)).ids).toEqual(["wash-city"]);
  });

  it.each(FIELDS)("accepts a blank state, a state name, two-word states and the extra street cases with field=%s", async (field) => {
    const rows = [
      home("blank", "5 Heron Point Road", { state_text: "" }),
      home("ohio", "5 Heron Point Road", { state_text: "Ohio" }),
      home("ny", "5 Heron Point Road", { state_text: "NY" }),
      home("wv", "5 Oak St", { state_text: "WV", city: "Sampleville" }),
      home("va", "5 Oak St W", { state_text: "VA", city: "Sampleville" }),
      home("ct", "5 Heron Rd", { state_text: "CT", zip: "00100" }),
      home("job5", "99 Heron Point Road", { number: "5" }),
      home("unit", "5 Heron Point Road", { address_line2: "Unit 2" }),
      home("nth", "5 15th St"),
      home("court", "5 Court St"),
    ];
    expect((await run("5 Heron Point Road, Sampleville, OH", [rows[0]!], field)).ids).toEqual(["blank"]);
    expect((await run("5 Heron Point Road, Sampleville, OH", [rows[1]!], field)).ids).toEqual(["ohio"]);
    expect((await run("5 Heron Point Road, Sampleville, New York", [rows[2]!], field)).ids).toEqual(["ny"]);
    expect((await run("5 Heron Point Road, Sampleville, NY 00100", [rows[2]!], field)).ids).toEqual(["ny"]);
    expect((await run("5 Oak St, Sampleville, West Virginia", rows, field)).ids).toEqual(["wv"]);
    expect((await run("5 Oak St W, Sampleville, Virginia", rows, field)).ids).toEqual(["va"]);
    const courtZip = await run("5 Heron Ct 00100", rows, field);
    expect(courtZip.result.match_mode).toBe("approximate");
    expect(courtZip.ids).toEqual(["blank", "ohio", "ny", "ct", "unit"]);
    expect((await run("5 Heron Point Road, Sampleville, OH", rows, field)).ids).not.toContain("job5");
    expect((await run("5 Heron Point Road Unit 2, Sampleville, OH", rows, field)).ids).toEqual(["unit"]);
    expect((await run("5 15th St, Sampleville, OH", rows, field)).ids).toEqual(["nth"]);
    expect((await run("5 Court St, Sampleville, OH", rows, field)).ids).toEqual(["court"]);
  });

  it.each(["name", "client"] as const)("leaves field=%s as it was", async (field) => {
    const rows = [HERON, home("daniel", "9 Egret Way", { name: "Daniel Oh", primary: { id: "c-daniel", name: "Daniel Oh" } })];
    expect((await run("5 Heron Point Road, Sampleville, OH", rows, field)).ids).toEqual([]);
    expect((await run("Daniel Oh", rows, field)).ids).toEqual(["daniel"]);
    expect((await run("5 Heron Point Road", rows, field)).ids).toEqual(field === "name" ? ["heron"] : []);
  });

  it("keeps the request count and URLs, and reuses the cache", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const path = new URL(String(url));
      const filter = JSON.parse(path.searchParams.get("filter")!);
      if (path.pathname.endsWith("/contacts")) return mockPage([]);
      if (filter.must) return mockPage([HERON]);
      return mockPage([]);
    });
    const client = new JobNimbusClient(config, fetchMock);
    const first = await client.searchJobs({ query: "5 Heron Point Road, Sampleville, OH 00100", field: "address" });
    expect(first).toMatchObject({ match_mode: "partial_words", total_matches: 1 });
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toHaveLength(2);
    expect(new URL(urls[0]!).pathname).toBe("/api1/jobs");
    expect(new URL(urls[1]!).searchParams.get("fields")).toContain("state_text");
    const second = await client.searchJobs({ query: "5 Heron Point Road, Sampleville, OH", field: "address" });
    expect(second.results.map((r) => r.jnid)).toEqual(["heron"]);
    expect(fetchMock.mock.calls.length).toBe(3);
    expect((second as { match_note?: string }).match_note).toContain("reused from less than a minute ago");
  });

  it.each(FIELDS)("compares each part of the address with its own field with field=%s", async (field) => {
    const heron = home("heron", "5 Heron Point Road", { state_text: "PA", city: "Chester", zip: "00110" });
    const west = home("west", "5 Heron Point Road", { state_text: "PA", city: "West Chester", zip: "00110" });
    const heights = home("heights", "5 Heron Point Road", { city: "Sampleville Heights" });
    const sample = home("sample", "5 Heron Point Road");
    const dayton = home("dayton", "12 Dayton St", { city: "Dayton" });
    const main = home("main", "12 Main St", { city: "Dayton" });
    const pine = home("pine", "5 Pine Point Road", { primary: { id: "c-pine", name: "Pat Herron" } });
    const louis = home("louis", "5 Heron St", { city: "St. Louis", state_text: "MO", zip: "00120" });
    const westHeron = home("west-heron", "5 West Heron Road", { city: "West Chester", state_text: "PA", zip: "00110", primary: { id: "c-wh", name: "Riley West" } });
    const cases: [string, unknown[], string[], "partial_words" | "approximate"][] = [
      ["5 Heron Point Road, Chester, PA", [heron, west], ["heron"], "partial_words"],
      ["5 Herron Point Road, Chester, PA", [heron, west], ["heron"], "approximate"],
      ["5 Heron Point Road, West Chester, PA", [heron, west], ["west"], "partial_words"],
      ["5 Herron Point Road, West Chester, PA", [heron, west], ["west"], "approximate"],
      ["5 Heron Point Road, Sampleville, OH", [sample, heights], ["sample"], "partial_words"],
      ["5 Herron Point Road, Sampleville, OH", [sample, heights], ["sample"], "approximate"],
      ["12 Dayton St, Dayton, OH", [dayton, main], ["dayton"], "partial_words"],
      ["12 Daytin St, Dayton, OH", [dayton, main], ["dayton"], "approximate"],
      ["5 Herron Point Road, Sampleville, OH", [HERON, pine], ["heron"], "approximate"],
      ["St. Louis, MO", [louis], [], "partial_words"],
      ["West Chester, PA", [westHeron], [], "partial_words"],
    ];
    for (const [query, rows, ids, mode] of cases) {
      const found = await run(query, rows, field);
      expect(found.ids, query).toEqual(ids);
      expect(found.result.match_mode, query).toBe(ids.length ? mode : "partial_words");
    }
  });

  it.each(FIELDS)("reads the city, abbreviations, Washington, ZIP and people with field=%s", async (field) => {
    const sample = home("sample", "5 Heron Point Road");
    const west = home("west", "5 Heron Point Road", { city: "West Chester", state_text: "PA", zip: "00110" });
    const worth = home("worth", "5 Heron Point Road", { city: "Fort Worth", state_text: "TX", zip: "00130" });
    const louis = home("louis-st", "5 Main St", { city: "Saint Louis", state_text: "MO", zip: "00120" });
    const wash = home("wash", "5 Main St", { city: "Washington", state_text: "PA", zip: "00150" });
    const washSt = home("wash-st", "5 Washington St", { city: "Washington", state_text: "PA", zip: "00150" });
    const ne = home("ne", "5 Heron Point Road NE", { city: "Sampleville", state_text: "OH" });
    const zipJob = home("zipjob", "9 Egret Way", { number: "00100", zip: "00199" });
    const houseZip = home("housezip", "00100 Heron Point Road", { zip: "00199" });
    const johnson = home("johnson", "8 Finch Ln", { number: "1234", primary: { id: "c-j", name: "Albert Johnson" } });
    const both = async (query: string, rows: unknown[], ids: string[], mode: "partial_words" | "approximate" = "partial_words") => {
      const found = await run(query, rows, field);
      expect(found.ids, query).toEqual(ids);
      expect(found.result.match_mode, query).toBe(ids.length ? mode : "partial_words");
    };
    await both("5 Heron Point Road, Sampleville, OH", [sample], ["sample"]);
    await both("5 Heron Point Road Sampleville, OH", [sample], ["sample"]);
    await both("5 Herron Point Road Sampleville, OH", [sample], ["sample"], "approximate");
    await both("5 Heron Point Road, West Chester, PA", [west], ["west"]);
    await both("5 Heron Point Road West Chester, PA", [west], ["west"]);
    await both("5 Heron Point Road, Ft. Worth, TX", [worth], ["worth"]);
    await both("5 Heron Point Road, Fort Worth, TX", [worth], ["worth"]);
    await both("5 Main St, St. Louis, MO", [louis], ["louis-st"]);
    await both("5 Main St, Saint Louis, MO", [louis], ["louis-st"]);
    await both("5 Main St, Washington", [wash], ["wash"]);
    await both("5 Washington St, Washington", [washSt], ["wash-st"]);
    await both("5 Heron Point Road NE, Sampleville, NE", [ne], []);
    await both("5 Herron Point Road NE, Sampleville, NE", [ne], []);
    await both("5 Heron Point Road, Sampleville, OH 00100", [HERON, zipJob], ["heron"]);
    await both("00100 Heron Point Road, Sampleville, OH 00100", [houseZip], ["housezip"]);
    await both("Pat Example, 5 Heron Point Road, Sampleville, OH 00100", [HERON], field === "any" ? ["heron"] : []);
    await both("1234 Johnson, Al", [johnson], field === "any" ? ["johnson"] : []);
  });

  it("does not let a state code match a client when the city word is last", async () => {
    const west = home("west", "5 Heron Point Road", { city: "West Chester", state_text: "PA", zip: "00110" });
    const chester = home("chester", "5 Heron Point Road", { city: "Chester", state_text: "PA", zip: "00110" });
    const heights = home("heights", "5 Heron Point Road", { city: "Sampleville Heights", primary: { id: "c-ohara", name: "Riley O'Hara" } });
    const sample = home("sample", "5 Heron Point Road");
    const pa = await run("5 Heron Point Road Chester PA", [chester, west], "any");
    expect(pa.ids).toEqual(["chester"]);
    expect(pa.result.match_mode).toBe("partial_words");
    const closePa = await run("5 Herron Point Road Chester PA", [chester, west], "any");
    expect(closePa.ids).toEqual(["chester"]);
    expect(closePa.result.match_mode).toBe("approximate");
    const oh = await run("5 Heron Point Road Sampleville OH", [sample, heights], "any");
    expect(oh.ids).toEqual(["sample"]);
    expect(oh.result.match_mode).toBe("partial_words");
    const closeOh = await run("5 Herron Point Road Sampleville OH", [sample, heights], "any");
    expect(closeOh.ids).toEqual(["sample"]);
    expect(closeOh.result.match_mode).toBe("approximate");
  });

  it.each(FIELDS)("keeps a city that ends in a state name, a court street and city abbreviations with field=%s", async (field) => {
    const port = home("port", "5 Main St", { city: "Port Washington", state_text: "NY", zip: "00140" });
    const fort = home("fort", "5 Main St", { city: "Fort Washington", state_text: "MD", zip: "00141" });
    const westNy = home("west-ny", "5 Main St", { city: "West New York", state_text: "NJ", zip: "00142" });
    const savannah = home("savannah", "5 Old Savannah Court", { city: "Savannah", state_text: "GA", zip: "00143" });
    const lower = home("lower", "5 Lower Savannah Court", { city: "Savannah", state_text: "GA", zip: "00143" });
    const maple = home("maple", "5 Maple Hollow Court", { city: "Maple Hollow", state_text: "OH", zip: "00100" });
    const louisCt = home("louis-ct", "5 Saint Louis Court", { city: "Saint Louis", state_text: "MO", zip: "00120" });
    const dana = home("dana", "5 Camden Dr", { city: "Dana Point", state_text: "CA", zip: "00144" });
    const hilton = home("hilton", "5 School Rd", { city: "Hilton Head Island", state_text: "SC", zip: "00145" });
    const heronCt = home("heron-ct", "5 Heron Point Court", { city: "Sampleville", state_text: "OH" });
    const both = async (query: string, rows: unknown[], ids: string[], mode: "partial_words" | "approximate" = "partial_words") => {
      const found = await run(query, rows, field);
      expect(found.ids, query).toEqual(ids);
      expect(found.result.match_mode, query).toBe(ids.length ? mode : "partial_words");
    };
    await both("5 Main St, Port Washington", [port], ["port"]);
    await both("5 Main St Port Washington", [port], ["port"]);
    await both("5 Main St, Fort Washington", [fort], ["fort"]);
    await both("5 Main St, Ft Washington", [fort], ["fort"]);
    await both("5 Main St, West New York", [westNy], ["west-ny"]);
    await both("5 Main St, Port Washington 00140", [port], ["port"]);
    await both("5 Main St, Port Washington, NY", [port], ["port"]);
    await both("5 Main St, Port Washington, OH", [port], []);
    await both("5 Old Savannah Ct", [savannah], ["savannah"]);
    await both("5 Maple Hollow Ct", [maple], ["maple"]);
    await both("5 St Louis Ct", [louisCt], ["louis-ct"]);
    await both("5 Lowre Savannah Ct", [lower], ["lower"], "approximate");
    await both("5 Heron Point Sampleville CT", [heronCt], []);
    await both("5 Savannah Ct Savannah CT", [savannah], []);
    await both("5 Camden Dr, Dana Pt, CA", [dana], ["dana"]);
    await both("5 School Rd, Hilton Head Is, SC", [hilton], ["hilton"]);
  });
});
