import { describe, expect, it, vi } from "vitest";
import { resolvePermissions } from "../src/mcp/permissions.js";
import { cutPageWarning } from "../src/jobnimbus/paging.js";
import { signedContractsReport as reportWithTools } from "../src/jobnimbus/signed-contracts.js";

function signedContractsReport(input: Parameters<typeof reportWithTools>[0], size: number, read: Parameters<typeof reportWithTools>[2]) {
  return reportWithTools(input, size, read, resolvePermissions({ OPS_MCP_PROFILE: "ops" }).allowedTools);
}

// October 2026 in America/New_York: 2026-10-01T04:00Z .. 2026-11-01T04:00Z
const OCT_1 = Date.UTC(2026, 9, 1, 4) / 1000;
const OCT_15 = Date.UTC(2026, 9, 15, 16) / 1000;
const OCT_20 = Date.UTC(2026, 9, 20, 16) / 1000;
const SEP_10 = Date.UTC(2026, 8, 10, 16) / 1000;
const NOV_3 = Date.UTC(2026, 10, 3, 16) / 1000;

const SETTINGS = {
  custom_fields_job: [
    { field: "cf_date_7", title: "Contract Signed Date", type: "date" },
    { field: "cf_date_8", title: "Signed Private", type: "date", visible: false },
    { field: "cf_string_22", title: "Access Code", type: "string" },
  ],
  workflows: [
    { object_type: "job", name: "Retail", status: [{ name: "Estimate Sent", order: 3 }, { id: 104, name: "Signed Contract", order: 4 }, { name: "Job Scheduled", order: 6 }, { name: "Lost - No Response", order: 12 }] },
    { object_type: "job", name: "Insurance", status: [{ id: 206, name: "Signed Contract", order: 6 }, { name: "Job Completed", order: 9 }] },
    { object_type: "job", name: "Service", status: [{ name: "Signed Contract", order: 3 }] },
    { object_type: "contact", name: "Customer", status: [{ name: "Active", order: 1 }] },
  ],
};

const job = (jnid: string, fields: Record<string, unknown>) => ({ jnid, number: jnid.toUpperCase(), name: `${jnid} street`, is_active: true, date_updated: NOV_3, primary: { id: "c", name: "Client" }, ...fields });

const JOBS = [
  job("a", { record_type_name: "Retail", status_name: "Signed Contract", date_status_change: OCT_15, last_estimate: 9000 }),
  job("b", { record_type_name: "Insurance", status_name: "Signed Contract", date_status_change: SEP_10 }), // signed before October
  job("c", { record_type_name: "Retail", status_name: "Job Scheduled", date_status_change: OCT_20, approved_estimate_total: 12000 }), // past signed: review
  job("d", { record_type_name: "Service", status_name: "Lost - Price", date_status_change: OCT_20 }), // lost: ignored
  job("e", { record_type_name: "Insurance", status_name: "Job Completed", date_status_change: NOV_3, "Contract Signed Date": OCT_20, "Signed Private": OCT_15, cf_date_8: OCT_15, "Access Code": OCT_15, approved_estimate_total: 30000 }), // custom field
  job("f", { record_type_name: "Service", status_name: "Estimate Sent", date_status_change: OCT_1 }),
];

function provider(options: { esigned?: unknown[]; estimatesFor?: unknown[]; failEstimates?: boolean; activities?: unknown[] } = {}) {
  return vi.fn(async (path: string) => {
    const url = new URL(`https://x/${path}`);
    const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Record<string, unknown>[] };
    if (path === "account/settings") return SETTINGS;
    if (url.pathname === "/jobs") {
      const ids = filter.must?.find((m) => "terms" in m) as { terms: { jnid: string[] } } | undefined;
      if (ids) return { count: 1, results: [job("g", { record_type_name: "Service", status_name: "Signed Contract", date_status_change: SEP_10, date_updated: SEP_10 })] };
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      return { count: JOBS.length, results: JOBS.slice(from, from + size) };
    }
    if (url.pathname === "/activities") {
      if (!options.activities) throw new Error("no history");
      const from = Number(url.searchParams.get("from"));
      return { count: options.activities.length, activity: options.activities.slice(from, from + 100) };
    }
    if (url.pathname === "/v2/estimates") {
      if (options.failEstimates) throw new Error("down");
      if (filter.must?.some((m) => "range" in m)) return { count: options.esigned?.length ?? 0, results: options.esigned ?? [] };
      return { count: options.estimatesFor?.length ?? 0, results: options.estimatesFor ?? [] };
    }
    throw new Error(`unexpected ${path}`);
  });
}

describe("signed contracts report", () => {
  it("dates contracts from the best evidence and groups by workflow", async () => {
    const read = provider({
      estimatesFor: [{ jnid: "est1", number: "9202", status_name: "Invoiced", total: 10500, is_active: true, date_updated: OCT_15, related: [{ id: "a", type: "job" }] },
        { jnid: "est2", number: "9203", status_name: "Draft", total: 99999, is_active: true, related: [{ id: "a", type: "job" }] }],
    });
    const report = await signedContractsReport({ month: "2026-10" }, 100, read);
    expect(report.period).toEqual({ from: "2026-10-01", to: "2026-10-31", time_zone: "America/New_York" });
    expect(report.contracts.map((c) => [c.jnid, c.signed_date, c.signed_date_source, c.contract_value, c.value_source])).toEqual([
      ["a", "2026-10-15", "status_change_to_signed", 10500, "estimate (Invoiced)"],
      ["e", "2026-10-20", "job_field:Contract Signed Date", 30000, "job.approved_estimate_total"],
    ]);
    expect(report.by_workflow).toEqual(expect.arrayContaining([
      { workflow: "Retail", count: 1, total_contract_value: 10500, missing_value: 0 },
      { workflow: "Insurance", count: 1, total_contract_value: 30000, missing_value: 0 },
    ]));
    expect(report.total).toEqual({ count: 2, total_contract_value: 40500, missing_value: 0 });
    expect(report.needs_review.map((j) => j.jnid)).toEqual(["c"]);
    expect(report.needs_review[0]).toMatchObject({ contract_value: 12000, status_changed: "2026-10-20" });
    expect(report.date_fields_detected).toEqual([{ name: "Contract Signed Date", jobs_with_a_date: 1 }]);
    expect(report.complete).toBe(false);
  });

  it("counts every approved estimate of a job, with the same total as the sales report", async () => {
    const estimate = (jnid: string, number: string, jobId: string, total: number, status_name = "Approved") =>
      ({ jnid, number, status_name, total, is_active: true, date_updated: OCT_15, related: [{ id: jobId, type: "job" }] });
    const read = provider({ estimatesFor: [
      estimate("roof", "9301", "a", 15000), estimate("gutters", "9302", "a", 3000), // no approved total on the job: added up
      estimate("skylight", "9304", "a", 2000, "Pending Approval"), // not accepted yet
      estimate("only-part", "9303", "e", 12000), // the job's own approved total (30000) wins
    ] });
    const report = await signedContractsReport({ month: "2026-10" }, 100, read);
    expect(report.contracts.map((c) => [c.jnid, c.contract_value, c.value_source, c.estimate_number])).toEqual([
      ["a", 18000, "sum of 2 accepted estimates", "9301, 9302"],
      ["e", 30000, "job.approved_estimate_total", "9303"],
    ]);
    expect(report.total.total_contract_value).toBe(48000);
  });

  it("uses the status history, so jobs that moved past Signed Contract are still dated", async () => {
    const OCT_12 = Date.UTC(2026, 9, 12, 16) / 1000;
    const change = (id: string, status: number | string, when: number, type = "job") => ({ jnid: `act-${id}-${when}`, is_status_change: true, is_active: true, date_created: when, primary: { id, type, new_status: status } });
    const read = provider({ activities: [
      change("c", 104, OCT_12), // Retail job now Job Scheduled: signed Oct 12
      change("a", 206, OCT_15), // Insurance signed id (any workflow's signed status counts)
      change("c", 999, OCT_20), // a later move: ignored
      change("x", 104, OCT_12, "contact"), // not a job
    ] });
    const report = await signedContractsReport({ month: "2026-10" }, 100, read);
    expect(report.status_history).toEqual({ status: "ok", status_changes_read: 4, signed_found: 2 });
    expect(report.contracts.map((c) => [c.jnid, c.signed_date, c.signed_date_source])).toEqual([
      ["c", "2026-10-12", "status_history"],
      ["a", "2026-10-15", "status_history"],
      ["e", "2026-10-20", "job_field:Contract Signed Date"],
    ]);
    expect(report.needs_review).toEqual([]);
    expect(report.complete).toBe(true);
    const call = read.mock.calls.map((c) => new URL(`https://x/${c[0]}`)).find((u) => u.pathname === "/activities")!;
    expect(JSON.parse(call.searchParams.get("filter")!)).toEqual({ must: [
      { term: { is_status_change: true } }, { term: { "primary.type": "job" } },
      { range: { date_created: { gte: OCT_1, lt: OCT_1 + 31 * 86_400 } } }, { terms: { "primary.new_status": [104, 206] } },
    ] });
  });

  describe("status history read through the provider filter", () => {
    const OCT_12 = Date.UTC(2026, 9, 12, 16) / 1000;
    const change = (id: string, status: number, when: number) => ({ jnid: `act-${id}-${when}-${status}`, is_status_change: true, is_active: true, date_created: when, primary: { id, type: "job", new_status: status } });
    const others = Array.from({ length: 2000 }, (_, i) => change(`other-${i}`, 999, OCT_1 + 3600 + i));
    const signings = [change("a", 104, OCT_12), change("c", 104, OCT_15), change("e", 206, OCT_20)];

    /** Applies the `primary.new_status` filter like JobNimbus does; the probe gets `probe`. */
    function filtering(rows: unknown[], probe: unknown[] | "fail" = rows) {
      const base = provider();
      const activityCalls: URL[] = [];
      const read = vi.fn(async (path: string) => {
        const url = new URL(`https://x/${path}`);
        if (url.pathname !== "/activities") return base(path);
        activityCalls.push(url);
        const filter = JSON.parse(url.searchParams.get("filter")!) as { must: Record<string, Record<string, unknown>>[] };
        const wanted = filter.must.find((m) => "terms" in m)?.terms?.["primary.new_status"] as number[] | undefined;
        const from = Number(url.searchParams.get("from"));
        const size = Number(url.searchParams.get("size"));
        if (!wanted && probe === "fail") throw new Error("down");
        const source = wanted ? rows.filter((r) => wanted.includes((r as { primary: { new_status: number } }).primary.new_status)) : probe as unknown[];
        return { count: source.length, activity: source.slice(from, from + size) };
      });
      return { read, activityCalls };
    }

    it("reads a long period in full: 2,000 other changes and 3 signings", async () => {
      const { read, activityCalls } = filtering([...others, ...signings]);
      const report = await signedContractsReport({ month: "2026-10" }, 100, read);
      expect(report.status_history).toEqual({ status: "ok", status_changes_read: 3, signed_found: 3 });
      expect(report.contracts.map((c) => [c.jnid, c.signed_date, c.signed_date_source])).toEqual([
        ["a", "2026-10-12", "status_history"],
        ["c", "2026-10-15", "status_history"],
        ["e", "2026-10-20", "status_history"],
      ]);
      expect(report.needs_review).toEqual([]);
      expect(report.complete).toBe(true);
      expect(report.warnings.join(" ")).not.toMatch(/read only in part|no status-change history/);
      expect(activityCalls).toHaveLength(1);
    });

    it("zero signings with history present is complete, without the no-history warning", async () => {
      const { read, activityCalls } = filtering(others);
      const report = await signedContractsReport({ month: "2026-10" }, 100, read);
      expect(report.status_history).toEqual({ status: "ok", status_changes_read: 0, signed_found: 0 });
      expect(report.warnings.join(" ")).not.toContain("no status-change history");
      expect(report.needs_review).toEqual([]);
      expect(report.complete).toBe(true);
      expect(activityCalls).toHaveLength(2);
      const probe = activityCalls[1]!;
      expect(probe.searchParams.get("size")).toBe("1");
      expect(JSON.parse(probe.searchParams.get("filter")!)).toEqual({ must: [
        { term: { is_status_change: true } }, { term: { "primary.type": "job" } },
        { range: { date_created: { gte: OCT_1, lt: OCT_1 + 31 * 86_400 } } },
      ] });
    });

    it("zero rows and an empty probe keep the warning and are not complete", async () => {
      const { read } = filtering([]);
      const report = await signedContractsReport({ month: "2026-10" }, 100, read);
      expect(report.warnings.join(" ")).toContain("no status-change history");
      expect(report.needs_review.map((j) => j.jnid)).toEqual(["c"]);
      expect(report.complete).toBe(false);
    });

    it("a probe row that fails the local re-check does not count as history", async () => {
      const { read } = filtering([], [{ ...change("x", 999, OCT_12), primary: { id: "x", type: "contact", new_status: 999 } }]);
      const report = await signedContractsReport({ month: "2026-10" }, 100, read);
      expect(report.warnings.join(" ")).toContain("no status-change history");
      expect(report.complete).toBe(false);
    });

    it("a failed probe is not complete", async () => {
      const { read } = filtering(others, "fail");
      const report = await signedContractsReport({ month: "2026-10" }, 100, read);
      expect(report.warnings.join(" ")).toContain("no status-change history");
      expect(report.needs_review.map((j) => j.jnid)).toEqual(["c"]);
      expect(report.complete).toBe(false);
    });

    it("the page cap still gives partial", async () => {
      const many = Array.from({ length: 1600 }, (_, i) => change(`signed-${i}`, 104, OCT_1 + 3600 + i));
      const { read, activityCalls } = filtering(many);
      const report = await signedContractsReport({ month: "2026-10" }, 100, read);
      expect(report.status_history).toMatchObject({ status: "partial", status_changes_read: 1500 });
      expect(report.warnings.join(" ")).toContain("read only in part");
      expect(report.complete).toBe(false);
      expect(activityCalls).toHaveLength(15);
    });
  });

  it.each(["Access Code", "cf_string_22", "Signed Private", "cf_date_8", "unlisted"])("rejects %s as an explicit date before reading jobs", async (signed_date_field) => {
    const read = provider();
    await expect(signedContractsReport({ month: "2026-10", signed_date_field }, 100, read)).rejects.toThrow(/visible job date/);
    expect(read.mock.calls).toEqual([["account/settings"]]);
  });

  it("filters dates for a narrowed connection and flags missing definitions", async () => {
    const report = await reportWithTools({ month: "2026-10" }, 100, provider(), ["jobnimbus_signed_contracts_report"]);
    expect(report.date_fields_detected).toEqual([]);
    expect(JSON.stringify(report)).not.toContain("Contract Signed Date");
    const read = provider();
    const partial = await signedContractsReport({ month: "2026-10" }, 100, async (path) =>
      path === "account/settings" ? { workflows: SETTINGS.workflows } : read(path));
    expect(partial.complete).toBe(false);
    expect(partial.warnings).toContain("Job date field definitions could not be read. Contracts dated only by custom fields may be missing.");
    expect(partial.date_fields_detected).toEqual([]);
  });

  it("filters workflows and honours an explicit date field", async () => {
    const report = await signedContractsReport({ month: "2026-10", workflows: ["insurance"], signed_date_field: "Contract Signed Date" }, 100, provider());
    expect(report.contracts.map((c) => c.jnid)).toEqual(["e"]);
    expect(report.needs_review).toEqual([]);
  });

  it("adds jobs with an estimate e-signed in the range even if the job was not updated", async () => {
    const read = provider({ esigned: [{ jnid: "est9", date_signed: OCT_20, is_active: true, total: 5000, related: [{ id: "g", type: "job" }] }],
      estimatesFor: [{ jnid: "est9", number: "9204", date_signed: OCT_20, total: 5000, is_active: true, related: [{ id: "g", type: "job" }] }] });
    const report = await signedContractsReport({ from_date: "2026-10-01", to_date: "2026-10-31", workflows: ["Service"] }, 100, read);
    expect(report.contracts).toEqual([expect.objectContaining({ jnid: "g", signed_date_source: "estimate_esigned", contract_value: 5000, estimate_number: "9204" })]);
  });

  it("reports estimate failures as warnings, never as zero", async () => {
    const report = await signedContractsReport({ month: "2026-10" }, 100, provider({ failEstimates: true }));
    expect(report.esigned_estimates_lookup).toBe("error");
    expect(report.contracts.find((c) => c.jnid === "a")).toMatchObject({ contract_value: 9000, value_source: expect.stringContaining("last_estimate") });
    expect(report.warnings.join(" ")).toContain("could not be read");
    expect(report.complete).toBe(false);
  });

  it("pages through jobs, asking later pages only for the needed and detected fields", async () => {
    const read = provider();
    const report = await signedContractsReport({ month: "2026-10" }, 5, read);
    const jobCalls = read.mock.calls.map((c) => new URL(`https://x/${c[0]}`)).filter((u) => u.pathname === "/jobs");
    expect(jobCalls.map((u) => u.searchParams.get("from"))).toEqual(["0", "5"]);
    expect(jobCalls[0]!.searchParams.has("fields")).toBe(false);
    expect(jobCalls[1]!.searchParams.get("fields")).toContain("Contract Signed Date");
    expect(report.jobs_checked).toBe(6);
  });

  it("validates the period", async () => {
    const read = provider();
    await expect(signedContractsReport({}, 100, read)).rejects.toThrow(/month/);
    await expect(signedContractsReport({ month: "2026-10", from_date: "2026-10-01", to_date: "2026-10-02" }, 100, read)).rejects.toThrow(/not both/);
    await expect(signedContractsReport({ from_date: "2026-10-05", to_date: "2026-10-01" }, 100, read)).rejects.toThrow(/after/);
    await expect(signedContractsReport({ month: "2026-13" }, 100, read)).rejects.toThrow(/month/);
    expect(read).not.toHaveBeenCalled();
  });

  it("asks only for jobs updated since the start of the period", async () => {
    const read = provider();
    await signedContractsReport({ month: "2026-10" }, 100, read);
    const jobsCall = read.mock.calls.map((c) => c[0]).find((p) => p.startsWith("jobs?"))!;
    expect(JSON.parse(new URL(`https://x/${jobsCall}`).searchParams.get("filter")!)).toEqual({ must: [{ range: { date_updated: { gte: OCT_1 } } }, { term: { is_active: true } }] });
  });
});

describe("contract date identity", () => {
  const period = { month: "2026-10" };
  const history = [{ jnid: "act-a", is_status_change: true, is_active: true, date_created: OCT_15, primary: { id: "a", type: "job", new_status: 104 } }];
  // Honor projection so a date first populated on a later page can really disappear.
  function projected(values: Record<string, unknown>, settings: unknown = SETTINGS) {
    const read = provider({ activities: history });
    return async (path: string) => {
      if (path === "account/settings") return settings;
      const page = await read(path);
      if (!path.startsWith("jobs?") || !("results" in page) || !page.results) return page;
      const fields = new URL("https://example.com/" + path).searchParams.get("fields")?.split(",");
      return { ...page, results: page.results.map(row => {
        const record = row as Record<string, unknown>;
        if (record.jnid !== "e") return row;
        const { "Contract Signed Date": _omit, ...rest } = record;
        return Object.fromEntries(Object.entries({ ...rest, ...values }).filter(([name]) => !fields || fields.includes(name)));
      }) };
    };
  }

  it.each([
    [undefined, { cf_date_7: OCT_20 }],
    ["cf_date_7", { "Contract Signed Date": OCT_20 }],
    ["Contract Signed Date", { cf_date_7: OCT_20 }],
  ] as const)("finds the other alias on a later page for %s", async (signed_date_field, values) => {
    const report = await signedContractsReport({ ...period, signed_date_field }, 2, projected(values));
    expect(report.contracts).toContainEqual(expect.objectContaining({ jnid: "e", signed_date: "2026-10-20" }));
    expect(report.date_fields_detected).toEqual([{ name: "Contract Signed Date", jobs_with_a_date: 1 }]);
    expect(report.complete).toBe(true);
  });

  it("flags conflicting date aliases without counting an arbitrary date", async () => {
    const report = await signedContractsReport(period, 100, projected({ cf_date_7: SEP_10, "Contract Signed Date": OCT_20 }));
    expect(report.complete).toBe(false);
    expect(report.contracts.some(c => c.jnid === "e")).toBe(false);
    expect(report.warnings.join(" ")).toMatch(/conflict/i);
  });

  it.each([[], ["jobnimbus_update_job"]])("does not claim complete totals when signing dates are restricted %j", async (...extra) => {
    const report = await reportWithTools(period, 100, provider({ activities: history }), ["jobnimbus_signed_contracts_report", ...extra]);
    expect(report.complete).toBe(false);
    expect(JSON.stringify(report)).not.toMatch(/Contract Signed Date|Signed Private|cf_date/);
  });

  it("marks ambiguous signing definitions incomplete without exposing either alias", async () => {
    const settings = { ...SETTINGS, custom_fields_job: [
      ...SETTINGS.custom_fields_job, { field: "cf_date_7", title: "Other", type: "date" },
    ] };
    const report = await signedContractsReport(period, 100, projected({ cf_date_7: OCT_20 }, settings));
    expect(report.complete).toBe(false);
    expect(JSON.stringify(report)).not.toMatch(/Contract Signed Date|cf_date_7/);
  });

  it("does not allow a hidden label to double as a standard date", async () => {
    const settings = { ...SETTINGS, custom_fields_job: [
      ...SETTINGS.custom_fields_job, { field: "cf_date_19", title: "date_start", type: "date", visible: false },
    ] };
    await expect(signedContractsReport({ ...period, signed_date_field: "date_start" }, 100,
      projected({ date_start: OCT_20 }, settings))).rejects.toThrow(/visible job date/);
  });

  it("rejects a non-date ID relabeled as a date", async () => {
    const settings = { ...SETTINGS, custom_fields_job: [{ field: "cf_string_22", title: "Contract Date", type: "date" }] };
    await expect(signedContractsReport({ ...period, signed_date_field: "cf_string_22" }, 100, projected({}, settings))).rejects.toThrow(/visible job date/);
  });

  it("preserves explicit standard job dates without opening arbitrary properties", async () => {
    const report = await signedContractsReport({ ...period, signed_date_field: "date_status_change" }, 100, provider());
    expect(report.contracts).toContainEqual(expect.objectContaining({ jnid: "c", signed_date_source: "job_field:date_status_change" }));
    await expect(signedContractsReport({ ...period, signed_date_field: "last_estimate" }, 100, provider())).rejects.toThrow(/visible job date/);
  });

  const change = (id: string, status: number, when: number) => ({ jnid: `act-${id}-${when}-${status}`, is_status_change: true, is_active: true, date_created: when, primary: { id, type: "job", new_status: status } });

  function cutHistory(kind: "short" | "empty" | "later" | "last" | "empty_last") {
    const base = provider({ activities: [] });
    return vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/activities") return base(path);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      if (kind === "short") return { count: 5, activity: [change("a", 104, OCT_15)] };
      if (kind === "empty") return { count: 5, activity: [] };
      if (kind === "later") {
        if (from === 0) return { count: size + 5, activity: Array.from({ length: size }, (_, i) => change(`f${i}`, 104, OCT_15)) };
        return { count: size + 5, activity: [change("later", 104, OCT_15)] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, activity: Array.from({ length: size }, (_, i) => change("a", 104, OCT_15 + i)) };
        return { count: size + 1, activity: [change("a", 104, OCT_20)] };
      }
      if (from === 0) return { activity: Array.from({ length: size }, (_, i) => change("a", 104, OCT_15 + i)) };
      return { count: size, activity: [] };
    });
  }

  function cutJobs(kind: "short" | "empty" | "later" | "last" | "empty_last") {
    const base = provider({ activities: [change("a", 104, OCT_15)] });
    return vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/jobs") return base(path);
      const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Record<string, unknown>[] };
      if (filter.must?.some((m) => "terms" in m)) return base(path);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      const row = (id: string) => job(id, { record_type_name: "Retail", status_name: "Signed Contract", date_status_change: OCT_15 });
      if (kind === "short") return { count: 5, results: [row("c1")] };
      if (kind === "empty") return { count: 5, results: [] };
      if (kind === "later") {
        if (from === 0) return { count: 5, results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: 5, results: [row("later")] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: size + 1, results: [row("last")] };
      }
      if (from === 0) return { results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
      return { count: size, results: [] };
    });
  }

  it.each(["short", "empty", "later"] as const)("a %s status-history page with a higher count is incomplete and does not say More than", async (kind) => {
    const report = await signedContractsReport({ month: "2026-10" }, 100, cutHistory(kind));
    expect(report.status_history.status).toBe("partial");
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).not.toMatch(/More than/);
    expect(report.warnings.join(" ")).toContain(cutPageWarning("status changes"));
  });

  it.each(["short", "empty", "later"] as const)("a %s job page with a higher count is incomplete and does not say More than", async (kind) => {
    const report = await signedContractsReport({ month: "2026-10" }, 2, cutJobs(kind));
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).not.toMatch(/More than/);
    expect(report.warnings.join(" ")).toContain(cutPageWarning("jobs"));
  });

  it.each(["last", "empty_last"] as const)("a valid %s job page stays complete", async (kind) => {
    const report = await signedContractsReport({ month: "2026-10" }, 2, cutJobs(kind));
    expect(report.complete).toBe(true);
    expect(report.warnings.join(" ")).not.toMatch(/fewer/);
  });

  it.each(["last", "empty_last"] as const)("a valid %s status-history page stays complete", async (kind) => {
    const report = await signedContractsReport({ month: "2026-10" }, 100, cutHistory(kind));
    expect(report.status_history.status).toBe("ok");
    expect(report.complete).toBe(true);
  });

  it("marks e-signed estimates partial when the count is above the rows returned", async () => {
    const read = provider({ activities: [change("a", 104, OCT_15)], esigned: [{ jnid: "est9", date_signed: OCT_20, is_active: true, total: 5000, related: [{ id: "a", type: "job" }] }] });
    const wrapped = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname === "/v2/estimates") {
        const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Record<string, unknown>[] };
        if (filter.must?.some((m) => "range" in m)) return { count: 5, results: [{ jnid: "est9", date_signed: OCT_20, is_active: true, total: 5000, related: [{ id: "a", type: "job" }] }] };
      }
      return read(path);
    });
    const report = await signedContractsReport({ month: "2026-10" }, 100, wrapped);
    expect(report.esigned_estimates_lookup).toBe("partial");
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).toContain("JobNimbus returned fewer e-signed estimates than its own count");
    expect(report.warnings.join(" ")).not.toMatch(/More e-signed estimates exist than one page/);
  });

  it("keeps the one-page e-signed warning when a full page has a higher count", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ jnid: `est${i}`, date_signed: OCT_20, is_active: true, total: 5000, related: [{ id: "a", type: "job" }] }));
    const read = provider({ activities: [change("a", 104, OCT_15)] });
    const wrapped = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname === "/v2/estimates") {
        const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Record<string, unknown>[] };
        if (filter.must?.some((m) => "range" in m)) return { count: 105, results: rows };
      }
      return read(path);
    });
    const report = await signedContractsReport({ month: "2026-10" }, 100, wrapped);
    expect(report.esigned_estimates_lookup).toBe("partial");
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).toContain("More e-signed estimates exist than one page; some may be missing.");
  });

  it.each(["failed", "too_many", "cut"] as const)("a %s lookup of jobs found only through history or estimates is incomplete", async (kind) => {
    const extraIds = kind === "too_many" ? Array.from({ length: 3 }, (_, i) => `miss${i}`) : kind === "cut" ? ["g", "h", "i"] : ["g"];
    const activities = extraIds.map((id, i) => change(id, 104, OCT_15 + i));
    const base = provider({ activities });
    const read = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/jobs") return base(path);
      const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Record<string, unknown>[] };
      const ids = filter.must?.find((m) => "terms" in m) as { terms: { jnid: string[] } } | undefined;
      if (!ids) return base(path);
      if (kind === "failed") throw new Error("lookup down");
      if (kind === "cut") return { count: 5, results: [job("g", { record_type_name: "Service", status_name: "Signed Contract", date_status_change: OCT_15, date_updated: SEP_10 })] };
      return { count: ids.terms.jnid.length, results: ids.terms.jnid.map((id) => job(id, { record_type_name: "Retail", status_name: "Signed Contract", date_status_change: OCT_15, date_updated: SEP_10 })) };
    });
    const report = await signedContractsReport({ month: "2026-10" }, kind === "too_many" ? 2 : 100, read);
    expect(report.complete).toBe(false);
    if (kind === "failed") expect(report.warnings.join(" ")).toContain("Some signed jobs could not be loaded; totals may be missing them.");
    if (kind === "too_many") expect(report.warnings.join(" ")).toContain("1 signed jobs could not be loaded; use a shorter range.");
    if (kind === "cut") {
      expect(report.warnings.join(" ")).toContain(cutPageWarning("signed jobs"));
      expect(report.contracts.map((c) => c.jnid)).toContain("g");
    }
  });

  it("marks e-signed estimates incomplete when one full page has no count", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ jnid: `est${i}`, date_signed: OCT_20, is_active: true, total: 5000, related: [{ id: "a", type: "job" }] }));
    const read = provider({ activities: [change("a", 104, OCT_15)] });
    const wrapped = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname === "/v2/estimates") {
        const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Record<string, unknown>[] };
        if (filter.must?.some((m) => "range" in m)) return { results: rows };
      }
      return read(path);
    });
    const report = await signedContractsReport({ month: "2026-10" }, 100, wrapped);
    expect(report.esigned_estimates_lookup).toBe("partial");
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).toMatch(/full/);
    expect(report.warnings.join(" ")).toMatch(/no count/);
    expect(report.warnings.join(" ")).toMatch(/some may be missing/);
  });

  it("marks contract values incomplete when one full estimate page has no count", async () => {
    const OCT_12 = Date.UTC(2026, 9, 12, 16) / 1000;
    const rows = Array.from({ length: 100 }, (_, i) => ({ jnid: `est${i}`, number: "9202", status_name: "Invoiced", total: 10500, is_active: true, date_updated: OCT_15, related: [{ id: "a", type: "job" }] }));
    const read = provider({ activities: [change("c", 104, OCT_12), change("a", 206, OCT_15)] });
    const wrapped = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname === "/v2/estimates") {
        const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Record<string, unknown>[] };
        if (filter.must?.some((m) => "terms" in m)) return { results: rows };
      }
      return read(path);
    });
    const report = await signedContractsReport({ month: "2026-10" }, 100, wrapped);
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).toMatch(/full/);
    expect(report.warnings.join(" ")).toMatch(/no count/);
    expect(report.warnings.join(" ")).toMatch(/some may be missing/);
  });

  it("marks contract values incomplete when the estimate page leaves some out", async () => {
    const OCT_12 = Date.UTC(2026, 9, 12, 16) / 1000;
    const read = provider({
      activities: [change("c", 104, OCT_12), change("a", 206, OCT_15)],
      estimatesFor: [{ jnid: "est1", number: "9202", status_name: "Invoiced", total: 10500, is_active: true, date_updated: OCT_15, related: [{ id: "a", type: "job" }] }],
    });
    const wrapped = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname === "/v2/estimates") {
        const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Record<string, unknown>[] };
        if (filter.must?.some((m) => "terms" in m)) {
          return { count: 5, results: [{ jnid: "est1", number: "9202", status_name: "Invoiced", total: 10500, is_active: true, date_updated: OCT_15, related: [{ id: "a", type: "job" }] }] };
        }
      }
      return read(path);
    });
    const report = await signedContractsReport({ month: "2026-10" }, 100, wrapped);
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).toContain("JobNimbus returned fewer estimates than its own count");
  });

  it("marks contract values incomplete when a full estimate page leaves some out", async () => {
    const OCT_12 = Date.UTC(2026, 9, 12, 16) / 1000;
    const rows = Array.from({ length: 100 }, (_, i) => ({ jnid: `est${i}`, number: "9202", status_name: "Invoiced", total: 10500, is_active: true, date_updated: OCT_15, related: [{ id: "a", type: "job" }] }));
    const read = provider({ activities: [change("c", 104, OCT_12), change("a", 206, OCT_15)] });
    const wrapped = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname === "/v2/estimates") {
        const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Record<string, unknown>[] };
        if (filter.must?.some((m) => "terms" in m)) return { count: 105, results: rows };
      }
      return read(path);
    });
    const report = await signedContractsReport({ month: "2026-10" }, 100, wrapped);
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).toContain("Some jobs have more estimates than one page; their contract value may be too low.");
  });

  it("marks contract values incomplete when the estimate lookup fails", async () => {
    const OCT_12 = Date.UTC(2026, 9, 12, 16) / 1000;
    const read = provider({ activities: [change("c", 104, OCT_12), change("a", 206, OCT_15)] });
    const wrapped = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname === "/v2/estimates") {
        const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Record<string, unknown>[] };
        if (filter.must?.some((m) => "terms" in m)) throw new Error("values down");
      }
      return read(path);
    });
    const report = await signedContractsReport({ month: "2026-10" }, 100, wrapped);
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).toContain("Some estimates could not be read; those contract values come from job totals.");
  });
});
