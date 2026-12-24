import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { createServer } from "../src/server.js";
import { jobValue, jobsByStatus } from "../src/jobnimbus/jobs-by-status.js";
import { cutPageWarning } from "../src/jobnimbus/paging.js";
import { countUpstreamRequest, withRequestCounter } from "../src/request-count.js";

const NOW = Date.UTC(2026, 10, 9, 15); // 2026-11-09 10:00 New York
const at = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 16) / 1000;

const status = (id: number, name: string, order: number) => ({ id, name, order, is_active: true });
const SETTINGS = {
  workflows: [
    { id: 1, object_type: "contact", name: "Customer", status: [status(1, "Active", 1)] },
    {
      id: 10, object_type: "job", name: "Service Plan", status: [
        status(501, "Signed Contract", 1), status(502, "1st Visit Complete", 2), status(503, "2nd Visit Complete", 3),
        status(504, "3rd Visit Complete", 4), status(505, "4th Visit Complete", 5), status(506, "Plan Renewed", 6),
      ],
    },
    { id: 11, object_type: "job", name: "Retail", status: [status(101, "Lead", 1), status(104, "Signed Contract", 4)] },
  ],
  sources: [
    { JobSourceId: 1, SourceName: "Website", IsActive: true },
    { JobSourceId: 2, SourceName: "Website Ads", IsActive: true },
    { JobSourceId: 3, SourceName: "Yard Sign", IsActive: true },
    { JobSourceId: 4, SourceName: "Old Mailer", IsActive: false },
  ],
};

type Job = Record<string, unknown> & { jnid: string; status_name: string; date_created: number };
const job = (jnid: string, workflow: string, statusName: string, changed = at(2026, 9, 1), created = at(2026, 8, 1), rep = "Jordan Rivera"): Job => ({
  jnid, number: jnid.toUpperCase(), name: `${jnid} street`, is_active: true, record_type_name: workflow, status_name: statusName,
  date_status_change: changed, date_created: created, primary: { id: "c", name: "Client" }, sales_rep: rep === "Riley Chen" ? "k7q2" : "z9w4", sales_rep_name: rep, address_line1: "1 Main St", city: "Town",
});
const JOBS = [
  job("m1", "Service Plan", "Signed Contract", at(2026, 9, 2)),
  job("m2", "Service Plan", "3rd Visit Complete", at(2026, 11, 1), at(2026, 10, 15), "Riley Chen"),
  job("m3", "Service Plan", "1st Visit Complete"),
  job("m4", "Service Plan", "4th Visit Complete"), // outside the range
  job("m5", "Service Plan", "Plan Renewed"), // outside the range
  job("m6", "Service Plan", "Signed Contract", at(2026, 9, 1)),
  job("r1", "Retail", "Signed Contract", at(2026, 10, 30), at(2026, 10, 20)), // same status name, other workflow
];

type Must = Record<string, Record<string, unknown>>[];
type Contact = { jnid: string; source: number | null; source_name: string | null };
function provider(rows: Job[] = JOBS, contacts: Contact[] = []) {
  return vi.fn(async (path: string) => {
    if (path === "account/settings") return SETTINGS;
    const url = new URL(`https://x/${path}`);
    if (url.pathname === "/contacts") {
      const asked = JSON.parse(url.searchParams.get("filter")!).must[0].terms.jnid as string[];
      const found = contacts.filter((c) => asked.includes(c.jnid));
      return { count: found.length, results: found };
    }
    if (url.pathname !== "/jobs") throw new Error(`unexpected ${path}`);
    const must = (JSON.parse(url.searchParams.get("filter")!) as { must: Must }).must;
    const names = must.find((m) => m.terms && "status_name" in m.terms)?.terms?.status_name as string[] | undefined;
    const range = must.find((m) => m.range)?.range?.date_created as { gte?: number; lte?: number } | undefined;
    const matched = rows.filter((r) => (!names || names.includes(r.status_name)) &&
      (!range || ((range.gte === undefined || r.date_created >= range.gte) && (range.lte === undefined || r.date_created <= range.lte))));
    const from = Number(url.searchParams.get("from")); const size = Number(url.searchParams.get("size"));
    return { count: matched.length, results: matched.slice(from, from + size) };
  });
}

describe("jobs by workflow and status", () => {
  it("counts a workflow's jobs in an inclusive status range by workflow order", async () => {
    const read = provider();
    const result = await jobsByStatus({ workflow: "service plan", from_status: "signed contract", to_status: "3rd Visit. Complete" }, 100, read, () => NOW);
    expect(result.filters.workflow).toBe("Service Plan");
    expect(result.filters.selected_statuses).toEqual(["Signed Contract", "1st Visit Complete", "2nd Visit Complete", "3rd Visit Complete"]);
    expect(result.total_jobs).toBe(4);
    expect(result.by_status).toEqual([
      { status: "Signed Contract", count: 2 }, { status: "1st Visit Complete", count: 1 },
      { status: "3rd Visit Complete", count: 1 },
    ]);
    expect(result.statuses_in_workflow_order).toContain("2nd Visit Complete");
    expect(result.jobs.map((j) => j.jnid)).toEqual(["m6", "m1", "m3", "m2"]);
    expect(result.skipped_jobs_in_other_workflows).toBe(1);
    expect(result.complete).toBe(true);
    const filter = JSON.parse(new URL(`https://x/${read.mock.calls[1]![0]}`).searchParams.get("filter")!);
    expect(filter.must).toContainEqual({ terms: { status_name: ["Signed Contract", "1st Visit Complete", "2nd Visit Complete", "3rd Visit Complete"] } });
  });

  it("supports an exact status list, counts only and paging", async () => {
    const counts = await jobsByStatus({ workflow: "Service Plan", statuses: ["Plan Renewed", "4th Visit Complete"], limit: 0 }, 100, provider(), () => NOW);
    expect(counts.total_jobs).toBe(2);
    expect(counts.jobs).toEqual([]);
    expect(counts.next_from).toBeNull();
    const paged = await jobsByStatus({ workflow: "Service Plan", limit: 2, from: 2 }, 2, provider(), () => NOW);
    expect(paged.total_jobs).toBe(6);
    expect(paged.returned).toBe(2);
    expect(paged.next_from).toBe(4);
    // The whole workflow is selected: no selected_statuses, and by_status lists only statuses with jobs.
    expect(paged.filters).not.toHaveProperty("selected_statuses");
    expect(paged.by_status!.every((row) => row.count > 0)).toBe(true);
    expect(paged.statuses_in_workflow_order!.length).toBeGreaterThan(paged.by_status!.length);
  });

  it("filters by creation dates across all workflows and by sales rep", async () => {
    const read = provider();
    const october = await jobsByStatus({ created_from: "2026-10-01", created_to: "2026-10-31" }, 100, read, () => NOW);
    expect(october.jobs.map((j) => j.jnid)).toEqual(["r1", "m2"]);
    expect(october.by_workflow).toEqual([{ name: "Retail", count: 1 }, { name: "Service Plan", count: 1 }]);
    const range = JSON.parse(new URL(`https://x/${read.mock.calls[0]![0]}`).searchParams.get("filter")!).must[1].range.date_created;
    expect(range).toEqual({ gte: Date.UTC(2026, 9, 1, 4) / 1000, lte: Date.UTC(2026, 10, 1, 4) / 1000 - 1 });
    const riley = await jobsByStatus({ workflow: "Service Plan", sales_rep: "riley" }, 100, provider(), () => NOW);
    expect(riley.jobs.map((j) => j.jnid)).toEqual(["m2"]);
    expect(riley.sales_reps_matched).toEqual(["Riley Chen"]);
    const byId = await jobsByStatus({ workflow: "Service Plan", sales_rep: "k7q2" }, 100, provider(), () => NOW);
    expect(byId.total_jobs).toBe(1);
  });

  it("finds jobs stuck in their status, longest first", async () => {
    const result = await jobsByStatus({ workflow: "Service Plan", min_days_in_status: 30, sort: "days_in_status" }, 100, provider(), () => NOW);
    expect(result.jobs.map((j) => [j.jnid, j.days_in_status])).toEqual([["m3", 68], ["m4", 68], ["m5", 68], ["m6", 68], ["m1", 67]]);
    const recent = await jobsByStatus({ workflow: "Service Plan", max_days_in_status: 10 }, 100, provider(), () => NOW);
    expect(recent.jobs.map((j) => j.jnid)).toEqual(["m2"]);
  });

  it("rejects unknown names and inconsistent filters with clear messages", async () => {
    await expect(jobsByStatus({ workflow: "Servce" }, 100, provider())).rejects.toThrow(/Job workflows: Service Plan, Retail/);
    await expect(jobsByStatus({ workflow: "Service Plan", to_status: "Done" }, 100, provider())).rejects.toThrow(/Signed Contract, 1st Visit Complete/);
    await expect(jobsByStatus({ workflow: "Service Plan", from_status: "3rd Visit Complete", to_status: "Signed Contract" }, 100, provider())).rejects.toThrow(/comes after/);
    await expect(jobsByStatus({ workflow: "Service Plan", statuses: ["Signed Contract"], from_status: "Signed Contract" }, 100, provider())).rejects.toThrow(/either statuses/);
    await expect(jobsByStatus({ sales_rep: "Jordan" }, 100, provider())).rejects.toThrow(/creation date range/);
    await expect(jobsByStatus({ statuses: ["Lead"], created_from: "2026-01-01" }, 100, provider())).rejects.toThrow(/need a workflow/);
    await expect(jobsByStatus({ created_from: "2026-02-30" }, 100, provider())).rejects.toThrow(/does not exist/);
  });

  it("warns when there are more jobs than the page cap", async () => {
    const many = Array.from({ length: 3001 }, (_, i) => job(`j${i}`, "Service Plan", "1st Visit Complete"));
    const result = await jobsByStatus({ workflow: "Service Plan", statuses: ["1st Visit Complete"], limit: 0 }, 100, provider(many), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.total_jobs).toBe(3000);
    expect(result.warnings[0]).toMatch(/More than 3000/);
  });

  const cutJob = (jnid: string) => job(jnid, "Service Plan", "1st Visit Complete");
  function cutScan(kind: "short" | "empty" | "later" | "last" | "empty_last", pageSize: number) {
    return vi.fn(async (path: string) => {
      if (path === "account/settings") return SETTINGS;
      const url = new URL(`https://x/${path}`);
      if (url.pathname === "/contacts") return { count: 0, results: [] };
      if (url.pathname !== "/jobs") throw new Error(`unexpected ${path}`);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      if (kind === "short") return { count: 5, results: [cutJob("c1")] };
      if (kind === "empty") return { count: 5, results: [] };
      if (kind === "later") {
        if (from === 0) return { count: 5, results: Array.from({ length: size }, (_, i) => cutJob(`f${i}`)) };
        return { count: 5, results: [cutJob("later")] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, results: Array.from({ length: size }, (_, i) => cutJob(`f${i}`)) };
        return { count: size + 1, results: [cutJob("last")] };
      }
      if (from === 0) return { results: Array.from({ length: size }, (_, i) => cutJob(`f${i}`)) };
      return { count: size, results: [] };
    });
  }

  it.each(["short", "empty", "later"] as const)("a %s page with a higher count is incomplete and does not say More than", async (kind) => {
    const result = await jobsByStatus({ workflow: "Service Plan", statuses: ["1st Visit Complete"], limit: 0 }, 2, cutScan(kind, 2), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.warnings.join(" ")).toContain(cutPageWarning("jobs"));
  });

  it.each(["last", "empty_last"] as const)("a valid %s page stays complete", async (kind) => {
    const result = await jobsByStatus({ workflow: "Service Plan", statuses: ["1st Visit Complete"], limit: 0 }, 2, cutScan(kind, 2), () => NOW);
    expect(result.complete).toBe(true);
    expect(result.warnings.join(" ")).not.toMatch(/More than|fewer/);
  });
});

describe("pipeline value (include_value)", () => {
  const FINANCE = { allowed: true, profile: "ops" };
  const valued = (jnid: string, workflow: string, statusName: string, approved: unknown, last: unknown, rep = "Jordan Rivera") =>
    ({ ...job(jnid, workflow, statusName, at(2026, 9, 1), at(2026, 8, 1), rep), approved_estimate_total: approved, last_estimate: last });
  const ROWS = [
    valued("v1", "Service Plan", "Signed Contract", 1000.105, 900), // approved wins over last
    valued("v2", "Service Plan", "Signed Contract", 0, 2500.5), // last estimate only
    valued("v3", "Service Plan", "1st Visit Complete", 0, 0, "Riley Chen"), // no value: counted, not zeroed
    valued("v4", "Service Plan", "1st Visit Complete", null, undefined, "Riley Chen"), // missing fields
    valued("v5", "Service Plan", "1st Visit Complete", -50, "300", "Riley Chen"), // negative and text are not amounts
    valued("v6", "Retail", "Signed Contract", 7000, 7000), // other workflow
  ];

  it("picks the value source per job: approved estimate, else latest estimate, else none", () => {
    expect(jobValue({ approved_estimate_total: 1200, last_estimate: 900 })).toEqual({ value: 1200, value_source: "approved_estimate" });
    expect(jobValue({ approved_estimate_total: 0, last_estimate: 900.456 })).toEqual({ value: 900.46, value_source: "last_estimate" });
    expect(jobValue({ approved_estimate_total: 0, last_estimate: 0 })).toEqual({ value: null, value_source: "none" });
    expect(jobValue({})).toEqual({ value: null, value_source: "none" });
    expect(jobValue({ approved_estimate_total: Number.NaN, last_estimate: -1 })).toEqual({ value: null, value_source: "none" });
  });

  it("adds value per job and sums by status, workflow and sales rep, counting jobs without value", async () => {
    const read = provider(ROWS as Job[]);
    const result = await jobsByStatus({ workflow: "Service Plan", include_value: true }, 100, read, () => NOW, FINANCE);
    const fields = new URL(`https://x/${read.mock.calls[1]![0]}`).searchParams.get("fields")!;
    expect(fields).toContain("approved_estimate_total"); expect(fields).toContain("last_estimate");
    const byId = Object.fromEntries(result.jobs.map((j) => [j.jnid, [j.value, j.value_source]]));
    expect(byId).toEqual({ v1: [1000.11, "approved_estimate"], v2: [2500.5, "last_estimate"], v3: [null, "none"], v4: [null, "none"], v5: [null, "none"] });
    const value = result.value as Record<string, unknown>;
    expect(value).toMatchObject({
      total_value: 3500.61, approved_estimate_total: 1000.11, last_estimate_total: 2500.5,
      jobs_with_approved_estimate: 1, jobs_with_last_estimate_only: 1, jobs_without_value: 3,
    });
    expect(value.how_valued).toMatch(/not signed or approved/);
    expect(value.how_valued).toMatch(/never as \$0/);
    // Workflow order, only statuses with jobs.
    expect(value.value_by_status).toEqual([
      { name: "Signed Contract", jobs: 2, value: 3500.61, approved_estimate: 1000.11, last_estimate: 2500.5, jobs_without_value: 0 },
      { name: "1st Visit Complete", jobs: 3, value: 0, approved_estimate: 0, last_estimate: 0, jobs_without_value: 3 },
    ]);
    expect(value.value_by_workflow).toEqual([{ name: "Service Plan", jobs: 5, value: 3500.61, approved_estimate: 1000.11, last_estimate: 2500.5, jobs_without_value: 3 }]);
    expect(value.value_by_sales_rep).toEqual([
      { name: "Jordan Rivera", jobs: 2, value: 3500.61, approved_estimate: 1000.11, last_estimate: 2500.5, jobs_without_value: 0 },
      { name: "Riley Chen", jobs: 3, value: 0, approved_estimate: 0, last_estimate: 0, jobs_without_value: 3 },
    ]);
  });

  it("sums by workflow across all workflows, and keeps value counts with limit=0", async () => {
    const result = await jobsByStatus({ created_from: "2026-01-01", include_value: true, limit: 0 }, 100, provider(ROWS as Job[]), () => NOW, FINANCE);
    expect(result.jobs).toEqual([]);
    const value = result.value as { value_by_workflow: { name: string; value: number }[]; total_value: number; jobs_without_value: number };
    expect(value.value_by_workflow.map((row) => [row.name, row.value])).toEqual([["Retail", 7000], ["Service Plan", 3500.61]]);
    expect(value.total_value).toBe(10500.61);
    expect(value.jobs_without_value).toBe(3);
  });

  it("is absent without include_value and does not request money fields", async () => {
    const read = provider(ROWS as Job[]);
    const result = await jobsByStatus({ workflow: "Service Plan" }, 100, read, () => NOW, FINANCE);
    expect(result).not.toHaveProperty("value");
    expect(result.jobs[0]).not.toHaveProperty("value_source");
    expect(new URL(`https://x/${read.mock.calls[1]![0]}`).searchParams.get("fields")).not.toContain("estimate");
  });

  it("warns that totals are partial when the scan is incomplete", async () => {
    const many = Array.from({ length: 3001 }, (_, i) => valued(`j${i}`, "Service Plan", "1st Visit Complete", 0, 10));
    const result = await jobsByStatus({ workflow: "Service Plan", statuses: ["1st Visit Complete"], limit: 0, include_value: true }, 100, provider(many as Job[]), () => NOW, FINANCE);
    expect(result.complete).toBe(false);
    expect(result.warnings).toContain("Value totals cover only the jobs that were read; they are not the full pipeline.");
  });

  it("refuses include_value without finance access before any read", async () => {
    const read = provider(ROWS as Job[]);
    await expect(jobsByStatus({ workflow: "Service Plan", include_value: true }, 100, read, () => NOW, { allowed: false, profile: "readonly" }))
      .rejects.toThrow(/include_value needs the finance tools.*readonly profile.*nothing was read/);
    await expect(jobsByStatus({ workflow: "Service Plan", include_value: true }, 100, read, () => NOW)).rejects.toThrow(/finance tools/);
    expect(read).not.toHaveBeenCalled();
  });

  it("is refused on the readonly profile through the client and MCP, and allowed on ops", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const u = new URL(String(url));
      if (u.pathname === "/api1/account/settings") return new Response(JSON.stringify(SETTINGS), { status: 200 });
      if (u.pathname === "/api1/jobs") return new Response(JSON.stringify({ count: ROWS.length, results: ROWS }), { status: 200 });
      throw new Error(`unexpected ${u.pathname}`);
    });
    const readonly = loadConfig({ JOBNIMBUS_API_KEY: "value-test-secret" });
    await expect(new JobNimbusClient(readonly, fetchMock).jobsByStatus({ workflow: "Service Plan", include_value: true }))
      .rejects.toThrow(/readonly profile/);
    expect(fetchMock).not.toHaveBeenCalled();
    const server = createServer(readonly, fetchMock);
    const client = new Client({ name: "value-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const result = await client.callTool({ name: "jobnimbus_jobs_by_status", arguments: { workflow: "Service Plan", include_value: true } });
      expect(result.isError).toBe(true); expect(JSON.stringify(result)).toContain("needs the finance tools");
    } finally { await client.close(); await server.close(); }
    expect(fetchMock).not.toHaveBeenCalled();
    const ops = loadConfig({ JOBNIMBUS_API_KEY: "value-test-secret", OPS_MCP_PROFILE: "ops" });
    const result = await new JobNimbusClient(ops, fetchMock).jobsByStatus({ workflow: "Service Plan", include_value: true });
    expect((result.value as { total_value: number }).total_value).toBe(3500.61);
  });
});

describe("jobs not updated since a date and sorting by last update", () => {
  const rows = [
    { ...job("u1", "Service Plan", "Signed Contract"), date_updated: at(2026, 9, 10) },
    { ...job("u2", "Service Plan", "Signed Contract"), date_updated: at(2026, 10, 20) },
    { ...job("u3", "Service Plan", "1st Visit Complete"), date_updated: at(2026, 8, 5) },
    { ...job("u4", "Retail", "Lead"), date_updated: at(2026, 9, 30) },
    job("u5", "Service Plan", "1st Visit Complete"), // no update date
  ];

  it("keeps only jobs whose record was last updated before the date, even when JobNimbus ignores the filter", async () => {
    const read = provider(rows);
    const result = await jobsByStatus({ workflow: "Service Plan", not_updated_since: "2026-10-01", sort: "least_recently_updated" }, 100, read, () => NOW);
    expect(result.jobs.map((j) => j.jnid)).toEqual(["u3", "u1"]);
    expect(result.jobs.map((j) => j.last_updated)).toEqual(["2026-08-05", "2026-09-10"]);
    expect(result.filters.not_updated_since).toBe("2026-10-01");
    expect(result.total_jobs).toBe(2);
    expect(result.warnings.join(" ")).toContain("1 job(s) have no update date");
    const path = read.mock.calls.map(([p]) => p).find((p) => p.startsWith("jobs?"))!;
    const must = JSON.parse(new URL(`https://x/${path}`).searchParams.get("filter")!).must as Must;
    const range = must.find((m) => m.range && "date_updated" in m.range)!.range!.date_updated as { gte: number; lte: number };
    expect(range.gte).toBe(1);
    expect(range.lte).toBe(Date.UTC(2026, 9, 1, 4) / 1000 - 1); // start of 2026-10-01 in New York
  });

  it("searches all workflows with not_updated_since alone and sorts by most recent update", async () => {
    const all = await jobsByStatus({ not_updated_since: "2026-10-01" }, 100, provider(rows), () => NOW);
    expect(all.jobs.map((j) => j.jnid).sort()).toEqual(["u1", "u3", "u4"]);
    const recent = await jobsByStatus({ workflow: "Service Plan", sort: "updated" }, 100, provider(rows), () => NOW);
    expect(recent.jobs.map((j) => j.jnid)).toEqual(["u2", "u1", "u3", "u5"]);
    expect(recent.jobs[3]!.last_updated).toBeNull();
    expect(recent.warnings.join(" ")).not.toContain("no update date");
  });

  it("still refuses a search with no workflow, creation range or not_updated_since, and a bad date", async () => {
    const read = provider(rows);
    await expect(jobsByStatus({}, 100, read, () => NOW)).rejects.toThrow();
    await expect(jobsByStatus({ not_updated_since: "10/01/2026" }, 100, read, () => NOW)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});

describe("lead source (job's own, else its primary contact's)", () => {
  const src = (id: number, name: string) => ({ source: id, source_name: name });
  const lead = (jnid: string, contact: string | null, own: { source: number; source_name: string } | null, statusName = "Lead", workflow = "Retail", created = at(2026, 10, 10)): Job => ({
    ...job(jnid, workflow, statusName, at(2026, 10, 12), created),
    primary: contact ? { id: contact, name: "Client", type: "contact" } : null,
    source: own?.source ?? null, source_name: own?.source_name ?? null,
  });
  const ROWS = [
    lead("s1", "c1", src(1, "Website")),
    lead("s2", "c2", src(2, "Website Ads"), "Signed Contract"),
    lead("s3", "c3", null), // the contact has Website
    lead("s4", "c4", src(3, "Yard Sign")),
    lead("s5", "c5", null), // the contact has none
    lead("s6", null, null, "1st Visit Complete", "Service Plan"), // no contact at all
  ];
  const CONTACTS: Contact[] = [
    { jnid: "c3", source: 1, source_name: "Website" },
    { jnid: "c5", source: null, source_name: null },
  ];
  const contactReads = (read: ReturnType<typeof provider>) => read.mock.calls.map(([p]) => p).filter((p) => p.startsWith("contacts?"))
    .map((p) => JSON.parse(new URL(`https://x/${p}`).searchParams.get("filter")!).must[0].terms.jnid as string[]);

  it("filters by two names, matching one job through its contact, with from on each row", async () => {
    const read = provider(ROWS, CONTACTS);
    const result = await jobsByStatus({ created_from: "2026-10-01", lead_source: ["web-site", "Website-ADS"] }, 100, read, () => NOW);
    expect(result.filters.lead_source).toEqual(["Website", "Website Ads"]);
    expect(result.jobs.map((j) => [j.jnid, j.lead_source])).toEqual([
      ["s1", { id: 1, name: "Website", from: "job" }],
      ["s2", { id: 2, name: "Website Ads", from: "job" }],
      ["s3", { id: 1, name: "Website", from: "contact" }],
    ]);
    expect(result.total_jobs).toBe(3);
    expect(result.by_lead_source).toEqual([{ name: "Website", count: 2 }, { name: "Website Ads", count: 1 }]);
    expect(result.complete).toBe(true);
    expect(result.lead_source_note).toMatch(/from says whether/);
    // One lookup, only for the rows with no source of their own.
    expect(contactReads(read)).toEqual([["c3", "c5"]]);
    // Settings are read before the jobs.
    expect(read.mock.calls[0]![0]).toBe("account/settings");
  });

  it("selects jobs with no source after the fallback with (none)", async () => {
    const result = await jobsByStatus({ created_from: "2026-10-01", lead_source: ["(none)"] }, 100, provider(ROWS, CONTACTS), () => NOW);
    expect(result.jobs.map((j) => [j.jnid, j.lead_source.from])).toEqual([["s5", "none"], ["s6", "none"]]);
    expect(result.filters.lead_source).toEqual(["(none)"]);
  });

  it("refuses an unknown name with the valid ones and reads no jobs", async () => {
    const read = provider(ROWS, CONTACTS);
    await expect(jobsByStatus({ created_from: "2026-10-01", lead_source: ["Billboard"] }, 100, read, () => NOW))
      .rejects.toThrow(/Lead source "Billboard" is not a lead source.*Lead sources: Website, Website Ads, Yard Sign\. Inactive names are also accepted/);
    expect(read.mock.calls.map(([p]) => p)).toEqual(["account/settings"]);
  });

  it("with a filter, jobs whose contact was not read within the budget make the answer incomplete", async () => {
    const read = provider(ROWS, CONTACTS);
    const result = await withRequestCounter(async () => {
      for (let i = 0; i < 40; i++) countUpstreamRequest();
      return jobsByStatus({ created_from: "2026-10-01", lead_source: ["Website"] }, 100, read, () => NOW);
    });
    expect(contactReads(read)).toEqual([]);
    expect(result.jobs.map((j) => j.jnid)).toEqual(["s1"]);
    expect(result.complete).toBe(false);
    expect(result.warnings).toContain("2 job(s) have no lead source of their own and their contact could not be read within this call's request budget; they are not counted. Narrow the dates or workflow.");
  });

  it("without a filter, those jobs are counted as (unresolved) and complete is unchanged", async () => {
    const result = await withRequestCounter(async () => {
      for (let i = 0; i < 40; i++) countUpstreamRequest();
      return jobsByStatus({ created_from: "2026-10-01" }, 100, provider(ROWS, CONTACTS), () => NOW);
    });
    expect(result.complete).toBe(true);
    expect(result.total_jobs).toBe(6);
    expect(result.by_lead_source).toEqual([
      { name: "(unresolved)", count: 2 }, { name: "(none)", count: 1 }, { name: "Website", count: 1 }, { name: "Website Ads", count: 1 }, { name: "Yard Sign", count: 1 },
    ]);
    expect(result.jobs.find((j) => j.jnid === "s3")!.lead_source).toEqual({ id: null, name: null, from: "unresolved" });
    expect(result.warnings.join(" ")).toMatch(/counts them as \(unresolved\), not as no source/);
  });

  it("reads contacts only for jobs that passed the other filters", async () => {
    const read = provider([...ROWS, { ...lead("s7", "c7", null), sales_rep_name: "Riley Chen", sales_rep: "k7q2" }], CONTACTS);
    await jobsByStatus({ created_from: "2026-10-01", sales_rep: "Jordan" }, 100, read, () => NOW);
    expect(contactReads(read)).toEqual([["c3", "c5"]]);
  });

  it("counts by status category and by workflow and status, the latter only without a workflow", async () => {
    const rows = [
      lead("k1", "c1", src(1, "Website"), "Lead"),
      lead("k2", "c1", src(1, "Website"), "Lost - Price"),
      lead("k3", "c1", src(1, "Website"), "Paid in Full"),
      lead("k4", "c1", src(1, "Website"), "Archived"),
      lead("k5", "c1", src(1, "Website"), "Signed Contract", "Service Plan"),
      lead("k6", "c1", src(1, "Website"), "Lead"),
    ];
    const all = await jobsByStatus({ created_from: "2026-10-01", limit: 0 }, 100, provider(rows), () => NOW);
    expect(all.by_status_category).toEqual({ open: 3, closed_won: 1, closed: 1, lost: 1 });
    expect(all.by_workflow_status).toEqual([
      { workflow: "Retail", status: "Lead", count: 2 },
      { workflow: "Retail", status: "Archived", count: 1 },
      { workflow: "Retail", status: "Lost - Price", count: 1 },
      { workflow: "Retail", status: "Paid in Full", count: 1 },
      { workflow: "Service Plan", status: "Signed Contract", count: 1 },
    ]);
    expect(all).not.toHaveProperty("lead_source_note"); // no jobs listed
    const one = await jobsByStatus({ workflow: "Retail" }, 100, provider(rows), () => NOW);
    expect(one).not.toHaveProperty("by_workflow_status");
    expect(one.by_status_category).toEqual({ open: 2, closed_won: 0, closed: 0, lost: 0 });
  });

  it("lists the 50 largest workflow and status pairs and warns when cut", async () => {
    const rows = Array.from({ length: 52 }, (_, i) => lead(`w${i}`, "c1", src(1, "Website"), `Stage ${String(i).padStart(2, "0")}`));
    const result = await jobsByStatus({ created_from: "2026-10-01", limit: 0 }, 100, provider(rows), () => NOW);
    expect(result.by_workflow_status).toHaveLength(50);
    expect(result.total_jobs).toBe(52);
    expect(result.warnings).toContain("by_workflow_status lists the 50 largest of 52 workflow and status pairs; total_jobs includes all of them.");
  });

  it("keeps every other key and value, and reads no contact when every job has its own source", async () => {
    const rows = [lead("b1", "c1", src(1, "Website"), "Lead", "Retail", at(2026, 10, 3)), lead("b2", "c2", src(3, "Yard Sign"), "Signed Contract", "Service Plan", at(2026, 10, 4))];
    const read = provider(rows);
    const result = await jobsByStatus({ created_from: "2026-10-01" }, 100, read, () => NOW);
    expect(read.mock.calls.map(([p]) => p.split("?")[0])).toEqual(["jobs"]);
    const { lead_source: filterSource, ...otherFilters } = result.filters;
    expect(filterSource).toBeNull();
    expect(otherFilters).toEqual({ workflow: "all", created_from: "2026-10-01", created_to: null, sales_rep: null, min_days_in_status: null, max_days_in_status: null, not_updated_since: null });
    expect(result.total_jobs).toBe(2);
    expect(result).not.toHaveProperty("by_status");
    expect(result.by_workflow).toEqual([{ name: "Retail", count: 1 }, { name: "Service Plan", count: 1 }]);
    expect(result.by_sales_rep).toEqual([{ name: "Jordan Rivera", count: 2 }]);
    expect(result.jobs.map(({ lead_source: _s, ...rest }) => rest)).toEqual([
      { jnid: "b2", number: "B2", name: "b2 street", workflow: "Service Plan", status: "Signed Contract", in_status_since: "2026-10-12", days_in_status: 27, created_date: "2026-10-04", last_updated: null, client: "Client", sales_rep: "Jordan Rivera", address: "1 Main St, Town" },
      { jnid: "b1", number: "B1", name: "b1 street", workflow: "Retail", status: "Lead", in_status_since: "2026-10-12", days_in_status: 27, created_date: "2026-10-03", last_updated: null, client: "Client", sales_rep: "Jordan Rivera", address: "1 Main St, Town" },
    ]);
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(Object.keys(result)).toEqual(expect.arrayContaining(["filters", "today", "how_counted", "total_jobs", "by_workflow", "by_sales_rep", "complete", "sort", "returned", "from", "next_from", "jobs", "warnings"]));
  });

  it("checks lead source names with a workflow too, reading settings once", async () => {
    const read = provider(ROWS, CONTACTS);
    const result = await jobsByStatus({ workflow: "Retail", lead_source: ["Yard Sign"] }, 100, read, () => NOW);
    expect(result.jobs.map((j) => j.jnid)).toEqual(["s4"]);
    expect(read.mock.calls.filter(([p]) => p === "account/settings")).toHaveLength(1);
  });

  it("accepts an inactive source name", async () => {
    const result = await jobsByStatus({ created_from: "2026-10-01", lead_source: ["old mailer"] }, 100, provider([lead("o1", "c1", src(4, "Old Mailer"))]), () => NOW);
    expect(result.jobs.map((j) => j.lead_source)).toEqual([{ id: 4, name: "Old Mailer", from: "job" }]);
  });
});
