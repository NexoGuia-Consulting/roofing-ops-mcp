import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig, type AppConfig } from "../src/config.js";
import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { createServer } from "../src/server.js";
import { cutPageWarning } from "../src/jobnimbus/paging.js";
import { HOW_COUNTED_BY_LEAD_SOURCE, MAX_ACTIVITY_PAGES, salesReport } from "../src/jobnimbus/sales-report.js";
import { countUpstreamRequest, REQUEST_WARNING_THRESHOLD, withRequestCounter } from "../src/request-count.js";

// October 2026 in America/New_York starts 2026-10-01T04:00Z.
const oct = (d: number, h = 16) => Date.UTC(2026, 9, d, h) / 1000;
const sep = (d: number) => Date.UTC(2026, 8, d, 16) / 1000;
const NOW = Date.UTC(2026, 10, 12, 15);

const SETTINGS = {
  workflows: [
    { object_type: "job", name: "Retail", is_active: true, status: [
      { id: 101, name: "Lead", order: 1 }, { id: 103, name: "Estimate Sent", order: 3 }, { id: 104, name: "Signed Contract", order: 4 },
      { id: 106, name: "Job Scheduled", order: 6 }, { id: 111, name: "Lost - Price", order: 11 }, { id: 112, name: "Lost - No Response", order: 12 },
    ] },
    { object_type: "job", name: "Insurance", is_active: true, status: [
      { id: 201, name: "Lead", order: 1 }, { id: 206, name: "Signed Contract", order: 6 }, { id: 212, name: "Lost - Not Covered", order: 12 },
    ] },
    { object_type: "job", name: "Storm Response", is_active: true, status: [{ id: 602, name: "Closed", order: 2 }] },
    { object_type: "contact", name: "Customer", is_active: true, status: [{ id: 999, name: "Signed Contract", order: 1 }] },
  ],
};
const USERS = { users: [
  { id: "u1", first_name: "Jordan", last_name: "Rivera", is_active: true },
  { id: "u2", first_name: "Riley", last_name: "Chen", is_active: true },
  { id: "u3", first_name: "Jordan", last_name: "Blake", is_active: true },
] };

type R = Record<string, unknown> & { jnid: string };
const job = (jnid: string, workflow: string, rep: string | null, created: number, extra: Partial<R> = {}): R => ({
  jnid, number: `N-${jnid}`, name: `Job ${jnid}`, is_active: true, record_type_name: workflow, status_name: "Job Scheduled",
  date_created: created, sales_rep: rep, sales_rep_name: rep ? `Rep ${rep}` : null, approved_estimate_total: 0, last_estimate: 0, ...extra,
});
let seq = 0;
const move = (jobId: string, status: number, at: number, extra: Partial<R> = {}): R => ({
  jnid: `act${++seq}`, is_status_change: true, is_active: true, date_created: at, record_type_name: "Status Changed",
  primary: { id: jobId, type: "job", name: "x", new_status: status, old_status: 101 }, ...extra,
});

const JOBS = [
  job("a", "Retail", "u1", oct(5), { approved_estimate_total: 10000, last_estimate: 9000 }),
  job("b", "Retail", "u1", sep(1), { last_estimate: 5000 }),
  job("c", "Insurance", "u2", oct(10)),
  job("d", "Retail", null, oct(20)),
  job("e", "Retail", "u2", sep(2), { approved_estimate_total: 8000 }),
];
const MOVES = () => [
  move("e", 103, oct(1)), move("e", 103, oct(2)), move("b", 103, oct(2)), move("e", 104, oct(3)),
  move("a", 103, oct(6)), move("b", 111, oct(9)), move("c", 206, oct(12)), move("a", 104, oct(15)), move("b", 112, oct(20)),
];
const NOISE = () => [
  move("d", 104, sep(30)), // before the period
  move("d", 104, oct(4), { primary: { id: "d", type: "contact", new_status: 104 } }), // not a job
  move("d", 106, oct(4)), // a status that is not counted
  move("d", 104, oct(4), { is_active: false }),
];

type Clause = Record<string, Record<string, unknown>>;
interface Opts { honour?: boolean; activities?: R[]; jobs?: R[]; failHistory?: boolean; failLeads?: boolean; failLookup?: boolean; settings?: unknown; activityCount?: number; fullPages?: boolean; contacts?: R[]; failContacts?: boolean }
function provider(o: Opts = {}) {
  const honour = o.honour ?? true;
  const activities = o.activities ?? MOVES();
  const jobs = o.jobs ?? JOBS;
  return vi.fn(async (path: string) => {
    if (path === "account/settings") { if (o.settings instanceof Error) throw o.settings; return o.settings ?? SETTINGS; }
    if (path === "account/users") return USERS;
    const url = new URL(`https://x/${path}`);
    const from = Number(url.searchParams.get("from")); const size = Number(url.searchParams.get("size"));
    const must = (JSON.parse(url.searchParams.get("filter")!) as { must: Clause[] }).must;
    if (url.pathname === "/activities") {
      if (o.failHistory) throw new Error("boom");
      if (o.fullPages) return { count: o.activityCount ?? 99999, activity: Array.from({ length: size }, () => move("a", 104, oct(15))) };
      const ok = (r: R) => must.every((c) => {
        const p = r.primary as Record<string, unknown>;
        if (c.term && "is_status_change" in c.term) return r.is_status_change === true;
        if (c.term && "primary.type" in c.term) return p.type === c.term["primary.type"];
        if (c.terms) return (c.terms["primary.new_status"] as number[]).includes(p.new_status as number);
        if (c.range) { const g = c.range.date_created as { gte: number; lte: number }; return (r.date_created as number) >= g.gte && (r.date_created as number) <= g.lte; }
        throw new Error(`unknown clause ${JSON.stringify(c)}`);
      });
      const rows = honour ? activities.filter(ok) : activities;
      return { count: o.activityCount ?? rows.length, activity: rows.slice(from, from + size) };
    }
    if (url.pathname === "/contacts") {
      if (o.failContacts) throw new Error("contacts boom");
      const asked = must.find((c) => c.terms)!.terms!.jnid as string[];
      const rows = (o.contacts ?? []).filter((r) => asked.includes(r.jnid));
      return { count: rows.length, results: rows };
    }
    if (url.pathname === "/jobs") {
      const lookup = must.find((c) => c.terms);
      if (lookup && o.failLookup) throw new Error("lookup boom");
      if (!lookup && o.failLeads) throw new Error("leads boom");
      const ok = (r: R) => must.every((c) => {
        if (c.terms) return (c.terms.jnid as string[]).includes(r.jnid);
        if (c.term && "is_active" in c.term) return r.is_active === c.term.is_active;
        if (c.range) { const g = c.range.date_created as { gte: number; lte: number }; return (r.date_created as number) >= g.gte && (r.date_created as number) <= g.lte; }
        throw new Error(`unknown clause ${JSON.stringify(c)}`);
      });
      const rows = honour || lookup ? jobs.filter(ok) : jobs;
      return { count: rows.length, results: rows.slice(from, from + size) };
    }
    throw new Error(`unexpected ${path}`);
  });
}
const paths = (read: ReturnType<typeof provider>) => read.mock.calls.map((c) => String(c[0]).split("?")[0]);
const rep = (report: Awaited<ReturnType<typeof salesReport>>, name: string) => report.by_sales_rep.find((r) => r.sales_rep === name)!;

describe("jobnimbus_sales_report", () => {
  it("counts leads, estimates, contracts, losses, close rate and value per sales rep", async () => {
    const report = await salesReport({ month: "2026-10" }, 100, provider(), () => NOW);
    expect(report.period).toEqual({ from: "2026-10-01", to: "2026-10-31", days: 31, time_zone: "America/New_York" });
    expect(report.totals).toEqual({
      leads: 3, estimates_sent: 3, signed: 3, lost: 1, close_rate_percent: 75,
      contract_value: 18000, value_from_approved_estimate: 2, value_from_last_estimate: 0, signed_without_value: 1,
      loss_reasons: [{ status: "Lost - No Response", count: 1 }],
    });
    expect(report.by_sales_rep.map((r) => r.sales_rep)).toEqual(["Rep u2", "Rep u1", "(no sales rep)"]);
    expect(rep(report, "Rep u1")).toMatchObject({ sales_rep_id: "u1", leads: 1, estimates_sent: 2, signed: 1, lost: 1, close_rate_percent: 50, contract_value: 10000 });
    expect(rep(report, "Rep u2")).toMatchObject({ leads: 1, estimates_sent: 1, signed: 2, lost: 0, close_rate_percent: 100, contract_value: 8000, signed_without_value: 1 });
    expect(rep(report, "(no sales rep)")).toMatchObject({ sales_rep_id: null, leads: 1, signed: 0, close_rate_percent: null });
    expect(report.by_workflow.map((w) => [w.workflow, w.leads, w.signed])).toEqual([["Retail", 2, 2], ["Insurance", 1, 1]]);
    expect(report.sections.jobs_lookup).toMatchObject({ status: "ok", requested: 2, found: 2 });
    expect(report.sections.status_history).toMatchObject({ status: "ok", complete: true, status_changes_read: 9 });
    expect(report.complete).toBe(true);
    expect(report.warnings.join(" ")).toContain("Insurance");
  });

  it("asks the provider only for the counted statuses of job status changes in the period", async () => {
    const read = provider();
    await salesReport({ month: "2026-10" }, 100, read, () => NOW);
    const call = new URL(`https://x/${read.mock.calls.find((c) => String(c[0]).startsWith("activities"))![0]}`);
    const must = (JSON.parse(call.searchParams.get("filter")!) as { must: Clause[] }).must;
    expect(must).toContainEqual({ term: { "primary.type": "job" } });
    expect(must).toContainEqual({ terms: { "primary.new_status": [103, 104, 111, 112, 206, 212] } });
    expect(call.searchParams.get("fields")).not.toContain("total");
  });

  it("re-checks every row locally when the provider ignores the filters", async () => {
    const jobs = [...JOBS, job("old", "Retail", "u1", sep(5)), job("gone", "Retail", "u1", oct(7), { is_active: false })];
    const report = await salesReport({ month: "2026-10" }, 100, provider({ honour: false, activities: [...MOVES(), ...NOISE()], jobs }), () => NOW);
    expect(report.totals).toMatchObject({ leads: 3, estimates_sent: 3, signed: 3, lost: 1, close_rate_percent: 75 });
  });

  it("counts a job that moved on after signing, and each job once per metric", async () => {
    const report = await salesReport({ month: "2026-10", list_jobs: "estimates_sent" }, 100, provider(), () => NOW);
    expect(report.jobs).toMatchObject({ metric: "estimates_sent", total: 3, next_from: null });
    expect((report.jobs!.items as Array<Record<string, unknown>>).map((i) => [i.jnid, i.date])).toEqual([["e", "2026-10-01"], ["b", "2026-10-02"], ["a", "2026-10-06"]]);
  });

  it("lists signed and lost jobs with value, reason and paging", async () => {
    const read = provider();
    const signed = await salesReport({ month: "2026-10", list_jobs: "signed", limit: 2 }, 100, read, () => NOW);
    expect(signed.jobs).toMatchObject({ status: "ok", total: 3, returned: 2, next_from: 2 });
    expect(signed.jobs!.items).toEqual([
      expect.objectContaining({ jnid: "e", date: "2026-10-03", contract_value: 8000, value_source: "approved_estimate", sales_rep: "Rep u2", current_status: "Job Scheduled" }),
      expect.objectContaining({ jnid: "c", contract_value: null, value_source: "none" }),
    ]);
    const lost = await salesReport({ month: "2026-10", list_jobs: "lost" }, 100, read, () => NOW);
    expect(lost.jobs!.items).toEqual([expect.objectContaining({ jnid: "b", date: "2026-10-20", loss_reason: "Lost - No Response" })]);
    const leads = await salesReport({ month: "2026-10", list_jobs: "leads" }, 100, read, () => NOW);
    expect((leads.jobs!.items as Array<Record<string, unknown>>).map((i) => i.jnid)).toEqual(["a", "c", "d"]);
  });

  it("flags the latest estimate as the value source when there is no approved total", async () => {
    const jobs = [job("x", "Retail", "u1", oct(3), { last_estimate: 4321.5 })];
    const report = await salesReport({ month: "2026-10" }, 100, provider({ jobs, activities: [move("x", 104, oct(8))] }), () => NOW);
    expect(report.totals).toMatchObject({ signed: 1, contract_value: 4321.5, value_from_last_estimate: 1, value_from_approved_estimate: 0 });
  });

  it("filters by workflow, and makes estimates unknown where the workflow has no estimate status", async () => {
    const report = await salesReport({ month: "2026-10", workflows: ["insurance"] }, 100, provider(), () => NOW);
    expect(report.filters.workflows).toEqual(["Insurance"]);
    expect(report.totals).toMatchObject({ leads: 1, estimates_sent: null, signed: 1, lost: 0 });
    expect(report.warnings.join(" ")).toContain("estimates sent are unknown");
  });

  it("returns the valid names for an unknown workflow or status, before any scan", async () => {
    const read = provider();
    await expect(salesReport({ month: "2026-10", workflows: ["Retial"] }, 100, read, () => NOW)).rejects.toThrow(/Retail, Insurance, Storm Response/);
    await expect(salesReport({ month: "2026-10", signed_status: "Signed" }, 100, read, () => NOW)).rejects.toThrow(/signed_status "Signed" is not a status/);
    await expect(salesReport({ month: "2026-10", estimate_status: "Estimate" }, 100, read, () => NOW)).rejects.toThrow(/estimate_status/);
    expect(paths(read).every((p) => p === "account/settings")).toBe(true);
  });

  it("makes signed and close rate unknown when no selected workflow has the signed status", async () => {
    const report = await salesReport({ month: "2026-10", workflows: ["Storm Response"] }, 100, provider(), () => NOW);
    expect(report.totals).toMatchObject({ signed: null, close_rate_percent: null, contract_value: null, estimates_sent: null });
    expect(report.sections.status_history).toMatchObject({ status: "ok", status_changes_read: 0 });
  });

  it("filters by sales rep, and refuses an unknown rep before any scan", async () => {
    const report = await salesReport({ month: "2026-10", sales_rep: "riley" }, 100, provider(), () => NOW);
    expect(report.sales_reps_matched).toEqual([{ id: "u2", name: "Riley Chen", is_active: true }]);
    expect(report.by_sales_rep.map((r) => r.sales_rep)).toEqual(["Riley Chen"]);
    expect(report.totals).toMatchObject({ leads: 1, signed: 2, lost: 0 });

    const several = await salesReport({ month: "2026-10", sales_rep: "jordan" }, 100, provider(), () => NOW);
    expect(several.warnings.join(" ")).toContain("matched 2 users");
    expect(several.totals).toMatchObject({ signed: 1, lost: 1 });

    const read = provider();
    await expect(salesReport({ month: "2026-10", sales_rep: "Quinn" }, 100, read, () => NOW)).rejects.toThrow(/Active users: Jordan Rivera, Riley Chen, Jordan Blake/);
    expect(paths(read)).toEqual(["account/settings", "account/users"]);
  });

  it("keeps a failing section per-section, never zero, and fails when both scans fail", async () => {
    const noHistory = await salesReport({ month: "2026-10" }, 100, provider({ failHistory: true }), () => NOW);
    expect(noHistory.totals).toMatchObject({ leads: 3, estimates_sent: null, signed: null, lost: null, close_rate_percent: null, loss_reasons: null });
    expect(noHistory.sections.status_history).toMatchObject({ status: "error" });
    expect(noHistory.complete).toBe(false);

    const noLeads = await salesReport({ month: "2026-10" }, 100, provider({ failLeads: true }), () => NOW);
    expect(noLeads.totals).toMatchObject({ leads: null, signed: 3 });
    expect(noLeads.complete).toBe(false);

    await expect(salesReport({ month: "2026-10" }, 100, provider({ failHistory: true, failLeads: true }), () => NOW)).rejects.toThrow(/could not be read/);
    await expect(salesReport({ month: "2026-10" }, 100, provider({ settings: new Error("x") }), () => NOW)).rejects.toThrow(/Account settings/);
  });

  it("marks an incomplete status history scan as a lower bound", async () => {
    const read = provider({ fullPages: true });
    const report = await salesReport({ month: "2026-10" }, 100, read, () => NOW);
    expect(paths(read).filter((p) => p === "activities")).toHaveLength(MAX_ACTIVITY_PAGES);
    expect(report.sections.status_history).toMatchObject({ status: "ok", complete: false });
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).toContain("lower bounds");
  });

  function cutHistory(kind: "short" | "empty" | "later" | "last" | "empty_last") {
    const base = provider();
    return vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/activities") return base(path);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      const row = (jnid: string) => move("a", 104, oct(15), { jnid });
      if (kind === "short") return { count: 5, activity: [row("h1")] };
      if (kind === "empty") return { count: 5, activity: [] };
      if (kind === "later") {
        if (from === 0) return { count: 5, activity: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: 5, activity: [row("later")] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, activity: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: size + 1, activity: [row("last")] };
      }
      if (from === 0) return { activity: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
      return { count: size, activity: [] };
    });
  }

  function cutLeads(kind: "short" | "empty" | "later" | "last" | "empty_last") {
    const base = provider();
    return vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/jobs") return base(path);
      const must = (JSON.parse(url.searchParams.get("filter")!) as { must: Clause[] }).must;
      if (must.some((c) => c.terms)) return base(path);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      if (kind === "short") return { count: 5, results: [job("c1", "Retail", "u1", oct(5))] };
      if (kind === "empty") return { count: 5, results: [] };
      if (kind === "later") {
        if (from === 0) return { count: 5, results: Array.from({ length: size }, (_, i) => job(`f${i}`, "Retail", "u1", oct(5))) };
        return { count: 5, results: [job("later", "Retail", "u1", oct(5))] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, results: Array.from({ length: size }, (_, i) => job(`f${i}`, "Retail", "u1", oct(5))) };
        return { count: size + 1, results: [job("last", "Retail", "u1", oct(5))] };
      }
      if (from === 0) return { results: Array.from({ length: size }, (_, i) => job(`f${i}`, "Retail", "u1", oct(5))) };
      return { count: size, results: [] };
    });
  }

  it.each(["short", "empty", "later"] as const)("a %s status-history page with a higher count is incomplete and does not say More than", async (kind) => {
    const report = await salesReport({ month: "2026-10" }, 2, cutHistory(kind), () => NOW);
    expect(report.sections.status_history).toMatchObject({ complete: false });
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).not.toMatch(/More than/);
    expect(report.warnings.join(" ")).toContain(cutPageWarning("status changes"));
  });

  it.each(["short", "empty", "later"] as const)("a %s leads page with a higher count is incomplete and does not say More than", async (kind) => {
    const report = await salesReport({ month: "2026-10" }, 2, cutLeads(kind), () => NOW);
    expect(report.sections.leads).toMatchObject({ complete: false });
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).not.toMatch(/More than/);
    expect(report.warnings.join(" ")).toContain(cutPageWarning("jobs"));
  });

  it.each(["last", "empty_last"] as const)("a valid %s status-history page stays complete", async (kind) => {
    const report = await salesReport({ month: "2026-10" }, 2, cutHistory(kind), () => NOW);
    expect(report.sections.status_history).toMatchObject({ status: "ok", complete: true });
    expect(report.complete).toBe(true);
  });

  it.each(["last", "empty_last"] as const)("a valid %s leads page stays complete", async (kind) => {
    const report = await salesReport({ month: "2026-10" }, 2, cutLeads(kind), () => NOW);
    expect(report.sections.leads).toMatchObject({ complete: true });
    expect(report.complete).toBe(true);
    expect(report.warnings.join(" ")).not.toMatch(/fewer/);
  });

  it("treats a cut page of jobs looked up by ID as unread, not as inactive or deleted", async () => {
    const base = provider();
    const read = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/jobs") return base(path);
      const must = (JSON.parse(url.searchParams.get("filter")!) as { must: Clause[] }).must;
      if (!must.some((c) => c.terms)) return base(path);
      return { count: 5, results: [] };
    });
    const report = await salesReport({ month: "2026-10" }, 100, read, () => NOW);
    expect(report.sections.jobs_lookup).toMatchObject({ not_read: 2, inactive_or_not_found: 0 });
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).not.toMatch(/inactive or deleted/);
    expect(report.warnings.join(" ")).toMatch(/could not be read/);
  });

  it("on a cut lookup page keeps returned jobs and marks only the IDs that did not come back", async () => {
    const historyJob = job("f", "Retail", "u2", sep(3), { approved_estimate_total: 7000 });
    const base = provider({
      jobs: [...JOBS, historyJob],
      activities: [...MOVES(), move("f", 104, oct(16))],
    });
    const read = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/jobs") return base(path);
      const must = (JSON.parse(url.searchParams.get("filter")!) as { must: Clause[] }).must;
      if (!must.some((c) => c.terms)) {
        const page = await base(path) as { count: number; results: R[] };
        return { count: page.count, results: page.results.filter((row) => row.jnid !== "f") };
      }
      return {
        count: 5,
        results: [
          job("e", "Retail", "u2", sep(2), { approved_estimate_total: 8000 }),
          { ...job("b", "Retail", "u1", sep(1), { last_estimate: 5000 }), is_active: false },
        ],
      };
    });
    const report = await salesReport({ month: "2026-10" }, 100, read, () => NOW);
    expect(report.sections.jobs_lookup).toMatchObject({ requested: 3, found: 1, inactive_or_not_found: 1, not_read: 1 });
    expect(rep(report, "Rep u2")).toMatchObject({ sales_rep_id: "u2", signed: 2, contract_value: 8000 });
    expect(report.totals).toMatchObject({ signed: 4, contract_value: 18000 });
    expect(report.complete).toBe(false);
    expect(report.warnings.join(" ")).toMatch(/could not be read/);
    expect(report.warnings.join(" ")).toMatch(/inactive or deleted/);
  });

  it("leaves out inactive or missing jobs and counts unreadable ones without a rep", async () => {
    const jobs = JOBS.filter((j) => j.jnid !== "b").map((j) => (j.jnid === "e" ? { ...j, is_active: false } : j));
    const gone = await salesReport({ month: "2026-10" }, 100, provider({ jobs }), () => NOW);
    expect(gone.sections.jobs_lookup).toMatchObject({ requested: 2, found: 0, inactive_or_not_found: 2 });
    expect(gone.totals).toMatchObject({ estimates_sent: 1, signed: 2, lost: 0 });
    expect(gone.complete).toBe(true);

    const unread = await salesReport({ month: "2026-10" }, 100, provider({ failLookup: true }), () => NOW);
    expect(unread.sections.jobs_lookup).toMatchObject({ status: "error", not_read: 2 });
    expect(rep(unread, "(job could not be read)")).toMatchObject({ estimates_sent: 2, signed: 1, lost: 1, signed_without_value: 1 });
    expect(unread.totals.signed).toBe(3);
    expect(unread.complete).toBe(false);
  });

  it("applies the period rules", async () => {
    const read = provider();
    const current = await salesReport({}, 100, read, () => NOW);
    expect(current.period).toMatchObject({ from: "2026-11-01", to: "2026-11-30", days: 30 });
    const range = await salesReport({ from_date: "2026-01-01", to_date: "2026-12-31" }, 100, read, () => NOW);
    expect(range.period.days).toBe(365);
    await expect(salesReport({ from_date: "2025-01-01", to_date: "2026-01-02" }, 100, read, () => NOW)).rejects.toThrow(/at most 366 days/);
    await expect(salesReport({ month: "2026-10", from_date: "2026-10-01", to_date: "2026-10-02" }, 100, read, () => NOW)).rejects.toThrow(/not both/);
    await expect(salesReport({ from_date: "2026-10-01" }, 100, read, () => NOW)).rejects.toThrow(/both from_date and to_date/);
    await expect(salesReport({ month: "2026-13" }, 100, read, () => NOW)).rejects.toThrow(/month/);
    await expect(salesReport({ from_date: "2026-10-05", to_date: "2026-10-01" }, 100, read, () => NOW)).rejects.toThrow(/before from_date/);
  });
});

describe("jobnimbus_sales_report over MCP", () => {
  const config: AppConfig = loadConfig({ JOBNIMBUS_API_KEY: "sales-report-test-secret" });
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  async function connect(profileConfig: AppConfig) {
    const server = createServer(profileConfig, vi.fn() as unknown as typeof fetch);
    const client = new Client({ name: "sales-report-test", version: "1.0.0" });
    closeables.push(client, server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    return client;
  }

  it("is registered on finance connections with a short read-only description, and absent on readonly", async () => {
    const ops = await connect({ ...config, permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS] });
    const tool = (await ops.listTools()).tools.find((t) => t.name === "jobnimbus_sales_report");
    expect(tool).toBeDefined();
    expect(tool!.description!.length).toBeLessThan(600);
    expect(tool!.annotations).toMatchObject({ readOnlyHint: true });
    expect(ops.getInstructions()).toContain("jobnimbus_sales_report");
    const readonly = await connect({ ...config, permissionProfile: "readonly", allowedTools: [...READONLY_TOOLS] });
    expect((await readonly.listTools()).tools.some((t) => t.name === "jobnimbus_sales_report")).toBe(false);
  });
});

// ---- Lead source, invented data ----
const SOURCE_SETTINGS = { ...SETTINGS, sources: [
  { JobSourceId: 1, SourceName: "Website", IsActive: true },
  { JobSourceId: 2, SourceName: "Yard Sign", IsActive: true },
  { JobSourceId: 3, SourceName: "Old Mailer", IsActive: false },
] };
const toContact = (id: string) => ({ id, type: "contact", name: "x" });
// a, d: own source; b, e: no own source, contact k1 (Yard Sign); c: contact k2 (no source).
const SOURCED_JOBS = [
  job("a", "Retail", "u1", oct(5), { approved_estimate_total: 10000, last_estimate: 9000, source: 1, source_name: "Website", primary: toContact("k1") }),
  job("b", "Retail", "u1", sep(1), { last_estimate: 5000, primary: toContact("k1") }),
  job("c", "Insurance", "u2", oct(10), { primary: toContact("k2") }),
  job("d", "Retail", null, oct(20), { source: 1, source_name: "Website" }),
  job("e", "Retail", "u2", sep(2), { approved_estimate_total: 8000, primary: toContact("k1") }),
];
const SOURCE_CONTACTS: R[] = [{ jnid: "k1", source: 2, source_name: "Yard Sign" }, { jnid: "k2", source: null, source_name: null }];
const sourced = (o: Opts = {}) => provider({ settings: SOURCE_SETTINGS, jobs: SOURCED_JOBS, contacts: SOURCE_CONTACTS, ...o });
const source = (report: Awaited<ReturnType<typeof salesReport>>, name: string) => report.by_lead_source.find((r) => r.lead_source === name)!;
/** Runs inside a tool-call counter that has already made `used` upstream requests. */
const afterRequests = <T>(used: number, run: () => Promise<T>) => withRequestCounter(async () => {
  for (let i = 0; i < used; i++) countUpstreamRequest();
  return run();
});

describe("jobnimbus_sales_report by lead source", () => {
  it("groups every metric by the job's own source, else its primary contact's, and the groups add up to the totals", async () => {
    const read = sourced();
    const report = await salesReport({ month: "2026-10" }, 100, read, () => NOW);
    expect(report.how_counted_by_lead_source).toBe(HOW_COUNTED_BY_LEAD_SOURCE);
    expect(report.by_lead_source.map((r) => r.lead_source)).toEqual(["Website", "(none)", "Yard Sign"]);
    expect(source(report, "Website")).toMatchObject({ leads: 2, estimates_sent: 1, signed: 1, lost: 0, close_rate_percent: 100, contract_value: 10000, value_from_approved_estimate: 1 });
    expect(source(report, "Yard Sign")).toMatchObject({ leads: 0, estimates_sent: 2, signed: 1, lost: 1, close_rate_percent: 50, contract_value: 8000, loss_reasons: [{ status: "Lost - No Response", count: 1 }] });
    expect(source(report, "(none)")).toMatchObject({ leads: 1, estimates_sent: 0, signed: 1, lost: 0, close_rate_percent: 100, signed_without_value: 1 });
    for (const metric of ["leads", "estimates_sent", "signed", "lost", "contract_value"] as const) {
      expect(report.by_lead_source.reduce((sum, r) => sum + (r[metric] as number), 0)).toBe(report.totals[metric]);
    }
    expect(report.totals).toMatchObject({ leads: 3, estimates_sent: 3, signed: 3, lost: 1, close_rate_percent: 75 });
    expect(report.filters.lead_source).toBeNull();
    expect(report.complete).toBe(true);
    // One contact lookup for the jobs without their own source (a has its own: its contact is not asked for).
    const contactCalls = read.mock.calls.map((c) => String(c[0])).filter((p) => p.startsWith("contacts"));
    expect(contactCalls).toHaveLength(1);
    const asked = JSON.parse(new URL(`https://x/${contactCalls[0]}`).searchParams.get("filter")!).must[0].terms.jnid;
    expect(asked.sort()).toEqual(["k1", "k2"]);
    // The job lookup and the leads scan read the source fields and the primary contact.
    const jobsCall = new URL(`https://x/${read.mock.calls.find((c) => String(c[0]).startsWith("jobs"))![0]}`);
    expect(jobsCall.searchParams.get("fields")).toContain("primary,source,source_name");
  });

  it("keeps only jobs with the given sources in every section", async () => {
    const report = await salesReport({ month: "2026-10", lead_source: ["yard sign"], list_jobs: "estimates_sent" }, 100, sourced(), () => NOW);
    expect(report.filters.lead_source).toEqual(["Yard Sign"]);
    expect(report.totals).toMatchObject({ leads: 0, estimates_sent: 2, signed: 1, lost: 1, close_rate_percent: 50, contract_value: 8000 });
    expect(report.by_sales_rep.map((r) => [r.sales_rep, r.estimates_sent, r.signed, r.lost])).toEqual([["Rep u2", 1, 1, 0], ["Rep u1", 1, 0, 1]]);
    expect(report.by_workflow.map((w) => w.workflow)).toEqual(["Retail"]);
    expect(report.by_lead_source.map((r) => r.lead_source)).toEqual(["Yard Sign"]);
    expect((report.jobs!.items as Array<Record<string, unknown>>).map((i) => i.jnid)).toEqual(["e", "b"]);
    expect(report.complete).toBe(true);

    const none = await salesReport({ month: "2026-10", lead_source: ["(none)"] }, 100, sourced(), () => NOW);
    expect(none.totals).toMatchObject({ leads: 1, signed: 1, estimates_sent: 0, lost: 0 });
    expect(none.by_sales_rep.map((r) => r.sales_rep)).toEqual(["Rep u2"]);
  });

  it("refuses an unknown lead source after reading only the settings", async () => {
    const read = sourced();
    await expect(salesReport({ month: "2026-10", lead_source: ["Webiste"], sales_rep: "riley" }, 100, read, () => NOW))
      .rejects.toThrow(/Lead source "Webiste" is not a lead source.*Lead sources: Website, Yard Sign\./);
    expect(paths(read)).toEqual(["account/settings"]);
  });

  it("counts jobs whose contact was not read within the request budget as (unresolved), never (none)", async () => {
    const read = sourced();
    const report = await afterRequests(REQUEST_WARNING_THRESHOLD, () => salesReport({ month: "2026-10" }, 100, read, () => NOW));
    expect(paths(read)).not.toContain("contacts");
    expect(report.by_lead_source.map((r) => r.lead_source)).toEqual(["Website", "(unresolved)"]);
    expect(source(report, "(unresolved)")).toMatchObject({ leads: 1, estimates_sent: 2, signed: 2, lost: 1 });
    expect(report.warnings.join(" ")).toContain("3 job(s) have no lead source of their own and their contact could not be read within this call's request budget; by_lead_source counts them as (unresolved)");
    expect(report.totals).toMatchObject({ leads: 3, signed: 3, lost: 1 });

    // With a filter they are left out, and the report is not complete.
    const filtered = await afterRequests(REQUEST_WARNING_THRESHOLD, () => salesReport({ month: "2026-10", lead_source: ["Website"] }, 100, sourced(), () => NOW));
    expect(filtered.totals).toMatchObject({ leads: 2, signed: 1 });
    expect(filtered.complete).toBe(false);
    expect(filtered.warnings.join(" ")).toMatch(/3 job\(s\) have no lead source of their own .*; they are not counted/);
  });

  it("says a failed contact lookup, not the budget, left the sources unresolved", async () => {
    const report = await salesReport({ month: "2026-10" }, 100, sourced({ failContacts: true }), () => NOW);
    expect(source(report, "(unresolved)")).toMatchObject({ signed: 2 });
    expect(report.warnings.join(" ")).toContain("could not be read because a lookup failed");
  });

  it("puts jobs that could not be read under (unresolved), and a filter leaves them out with a warning", async () => {
    const report = await salesReport({ month: "2026-10" }, 100, sourced({ failLookup: true }), () => NOW);
    expect(source(report, "(unresolved)")).toMatchObject({ estimates_sent: 2, signed: 1, lost: 1 });
    expect(report.complete).toBe(false);
    expect(report.warnings).toContain('2 job(s) from the status history could not be read; they are counted under "(job could not be read)" without a sales rep or value, and under "(unresolved)" in by_lead_source.');
    const filtered = await salesReport({ month: "2026-10", lead_source: ["Yard Sign"] }, 100, sourced({ failLookup: true }), () => NOW);
    expect(filtered.totals).toMatchObject({ signed: 0, lost: 0 });
    // Every unreadable job is left out by the filter, and the warning says so (not "some of them").
    expect(filtered.by_sales_rep.map((r) => r.sales_rep)).not.toContain("(job could not be read)");
    expect(filtered.complete).toBe(false);
    expect(filtered.warnings).toContain("2 job(s) from the status history could not be read; none of them is counted, because the lead_source filter cannot be checked without the job.");
    expect(filtered.warnings.join(" ")).not.toMatch(/counted under|may have left some/);
    const byRep = await salesReport({ month: "2026-10", sales_rep: "riley", lead_source: ["Yard Sign"] }, 100, sourced({ failLookup: true }), () => NOW);
    expect(byRep.warnings.join(" ")).toContain("because the sales_rep and lead_source filters cannot be checked without the job.");
  });

  it("keeps totals and by_sales_rep unchanged without a filter, and reads no contact when no job needs one", async () => {
    const read = provider();
    const report = await salesReport({ month: "2026-10" }, 100, read, () => NOW);
    expect(paths(read)).not.toContain("contacts");
    expect(report.totals).toEqual({
      leads: 3, estimates_sent: 3, signed: 3, lost: 1, close_rate_percent: 75,
      contract_value: 18000, value_from_approved_estimate: 2, value_from_last_estimate: 0, signed_without_value: 1,
      loss_reasons: [{ status: "Lost - No Response", count: 1 }],
    });
    expect(report.by_sales_rep.map((r) => [r.sales_rep, r.leads, r.signed, r.lost])).toEqual([["Rep u2", 1, 2, 0], ["Rep u1", 1, 1, 1], ["(no sales rep)", 1, 0, 0]]);
    expect(report.by_lead_source).toEqual([{ lead_source: "(none)", ...report.totals }]);
  });
});
