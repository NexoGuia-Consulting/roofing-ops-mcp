import { describe, expect, it, vi } from "vitest";
import { estimateFollowups } from "../src/jobnimbus/estimate-followups.js";
import { cutPageWarning } from "../src/jobnimbus/paging.js";

const NOW = Date.UTC(2026, 10, 9, 15) * 1; // 2026-11-09 10:00 New York
const at = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 16) / 1000;

const job = (jnid: string, fields: Record<string, unknown>) => ({ jnid, number: jnid.toUpperCase(), name: `${jnid} street`, is_active: true, primary: { id: "c", name: "Client" }, sales_rep_name: "Rep", ...fields });

const IN_STATUS = [
  job("a", { record_type_name: "Retail", status_name: "Estimate Sent", date_status_change: at(2026, 10, 20) }), // presented in person
  job("b", { record_type_name: "Insurance", status_name: "Estimate Sent", date_status_change: at(2026, 10, 1) }),
  job("r", { record_type_name: "Service", status_name: "Estimate Sent", date_status_change: at(2026, 11, 8) }),
];
const ELSEWHERE = [
  job("l", { record_type_name: "Retail", status_name: "Lead", date_status_change: at(2026, 9, 1) }), // estimate sent digitally while still a lead
  job("x", { record_type_name: "Retail", status_name: "Lost - No Response", date_status_change: at(2026, 9, 1) }), // old Sent estimate, job lost
  job("s", { record_type_name: "Retail", status_name: "Materials Ordered", date_status_change: at(2026, 10, 2) }), // past the estimate stage by workflow order
];
const SETTINGS = { workflows: [{ object_type: "job", name: "Retail", status: [{ name: "Lead", order: 1 }, { name: "Estimate Sent", order: 3 }, { name: "Signed Contract", order: 4 }, { name: "Materials Ordered", order: 5 }] }] };

const est = (jnid: string, jobId: string, status: string, changed: number, total = 1000) => ({ jnid, number: jnid, status_name: status, is_active: true, total, date_status_change: changed, related: [{ id: jobId, type: "job" }, { id: "c", type: "contact" }] });
const ESTIMATES = [
  est("e1", "b", "Sent", at(2026, 10, 25), 18000), // b: moved Oct 1, sent Oct 25 → waiting from Oct 25
  est("e2", "a", "Draft", at(2026, 10, 19)),
  est("e3", "l", "Sent", at(2026, 10, 30), 900),
  est("e4", "x", "Sent", at(2026, 8, 1)),
  est("e5", "s", "Sent", at(2026, 9, 20)),
];

function provider(failEstimates = false) {
  return vi.fn(async (path: string) => {
    const url = new URL(`https://x/${path}`);
    const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must: Record<string, Record<string, unknown>>[] };
    if (path === "account/settings") return SETTINGS;
    if (url.pathname === "/jobs") {
      const ids = filter.must.find((m) => m.terms && "jnid" in m.terms)?.terms?.jnid as string[] | undefined;
      if (ids) { const rows = ELSEWHERE.filter((j) => ids.includes(j.jnid)); return { count: rows.length, results: rows }; }
      return { count: IN_STATUS.length, results: IN_STATUS };
    }
    if (url.pathname === "/v2/estimates") {
      if (failEstimates) throw new Error("down");
      const status = filter.must.find((m) => m.terms && "status_name" in m.terms);
      if (status) { const rows = ESTIMATES.filter((e) => e.status_name === "Sent"); return { count: rows.length, results: rows }; }
      const ids = filter.must.find((m) => m.terms && "related.id" in m.terms)!.terms!["related.id"] as string[];
      const rows = ESTIMATES.filter((e) => e.related.some((r) => ids.includes(r.id)));
      return { count: rows.length, results: rows };
    }
    throw new Error(`unexpected ${path}`);
  });
}

describe("estimate follow-ups", () => {
  it("lists jobs with the date moved to Estimate Sent and the digital sent date, oldest first", async () => {
    const result = await estimateFollowups({}, 100, provider(), () => NOW);
    expect(result.today).toBe("2026-11-09");
    expect(result.results.map((r) => [r.jnid, r.job_status, r.moved_to_status_date, r.last_sent_digitally_date, r.days_waiting])).toEqual([
      ["a", "Estimate Sent", "2026-10-20", null, 19],
      ["b", "Estimate Sent", "2026-10-01", "2026-10-25", 14],
      ["l", "Lead", null, "2026-10-30", 9],
      ["r", "Estimate Sent", "2026-11-08", null, 0],
    ]);
    expect(result.results[1]!.estimates_sent_digitally).toEqual([{ number: "e1", total: 18000, sent_date: "2026-10-25" }]);
    expect(result.results[0]!.other_estimates).toEqual([{ number: "e2", status: "Draft", total: 1000 }]);
    expect(result.skipped_jobs_past_estimate_stage).toBe(2);
    expect(result.complete).toBe(true);
  });

  it("filters by workflow and days waiting, and pages", async () => {
    const result = await estimateFollowups({ workflows: ["retail", "Insurance"], min_days_waiting: 10, limit: 1 }, 100, provider(), () => NOW);
    expect(result.results.map((r) => r.jnid)).toEqual(["a"]);
    expect(result.total_matches).toBe(2);
    expect(result.next_from).toBe(1);
  });

  it("leaves out stale estimates with max_days_waiting", async () => {
    const result = await estimateFollowups({ min_days_waiting: 5, max_days_waiting: 15 }, 100, provider(), () => NOW);
    expect(result.results.map((r) => r.jnid)).toEqual(["b", "l"]);
  });

  it("looks for sent estimates on earlier-status jobs only within the waiting window", async () => {
    const read = provider();
    const result = await estimateFollowups({ max_days_waiting: 60 }, 100, read, () => NOW);
    const sentCall = read.mock.calls.map((c) => new URL(`https://x/${c[0]}`)).find((u) => u.pathname === "/v2/estimates" && u.searchParams.get("filter")!.includes("status_name"))!;
    const since = Math.floor(NOW / 1000) - 61 * 86_400;
    expect(JSON.parse(sentCall.searchParams.get("filter")!).must).toContainEqual({ range: { date_updated: { gte: since } } });
    expect(result.earlier_status_jobs_scan_since).toBe("2026-09-09");
  });

  it("keeps the longest-waiting jobs when the status holds more than it reads", async () => {
    const DAY = 86_400;
    const many = Array.from({ length: 350 }, (_, i) => job(`m${i}`, {
      record_type_name: i % 35 === 0 ? "Insurance" : "Retail", status_name: "Estimate Sent",
      date_status_change: Math.floor(NOW / 1000) - i * DAY, date_updated: Math.floor(NOW / 1000) - i * DAY,
    }));
    const settings = { workflows: ["Retail", "Insurance"].map((name) => ({ ...SETTINGS.workflows[0]!, name })) };
    const base = provider();
    const read = async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (path === "account/settings") return settings;
      if (url.pathname !== "/jobs" || !url.searchParams.has("sort_field")) return base(path);
      const { must } = JSON.parse(url.searchParams.get("filter")!) as { must: { terms?: Record<string, string[]> }[] };
      const workflows = must.find((m) => m.terms?.record_type_name)?.terms!.record_type_name;
      const field = url.searchParams.get("sort_field") as "date_status_change";
      const sign = url.searchParams.get("sort_direction") === "asc" ? 1 : -1;
      const rows = many.filter((j) => !workflows || workflows.includes(String((j as Record<string, unknown>).record_type_name)))
        .sort((a, b) => sign * (Number((a as Record<string, unknown>)[field]) - Number((b as Record<string, unknown>)[field])));
      const from = Number(url.searchParams.get("from"));
      return { count: rows.length, results: rows.slice(from, from + Number(url.searchParams.get("size"))) };
    };
    const oldest = await estimateFollowups({}, 100, read, () => NOW);
    expect(oldest.results[0]!.days_waiting).toBe(349);
    expect(oldest.complete).toBe(false);
    expect(oldest.warnings.join(" ")).toMatch(/only the 300 that moved to it longest ago were checked\. Filter by workflow\./);
    expect((await estimateFollowups({ min_days_waiting: 320 }, 100, read, () => NOW)).total_matches).toBe(30);
    expect((await estimateFollowups({ max_days_waiting: 10 }, 100, read, () => NOW)).total_matches).toBe(12); // 11 jobs and the lead "l"
    // m340 moved to the status 340 days ago, past the capped scan, but its estimate was sent again yesterday.
    const resent = est("e9", "m340", "Sent", at(2026, 11, 8));
    const withResent = async (path: string) => {
      const url = new URL(`https://x/${path}`);
      const filter = url.searchParams.get("filter") ?? "";
      if (url.pathname === "/v2/estimates" && (filter.includes('"Sent"') || filter.includes('"m340"'))) return { count: 1, results: [resent] };
      if (url.pathname === "/jobs" && !url.searchParams.has("sort_field")) return { count: 1, results: [many[340]] };
      return read(path);
    };
    const recent = await estimateFollowups({ max_days_waiting: 5 }, 100, withResent, () => NOW);
    expect(recent.results.find((r) => r.jnid === "m340")).toMatchObject({ job_status: "Estimate Sent", days_waiting: 0 });
    expect(recent.skipped_jobs_past_estimate_stage).toBe(0);
    const insurance = await estimateFollowups({ workflows: ["insurance"] }, 100, read, () => NOW);
    expect(insurance.total_matches).toBe(10);
    expect(insurance.complete).toBe(true);
  });

  it("warns instead of guessing when estimates cannot be read", async () => {
    const result = await estimateFollowups({}, 100, provider(true), () => NOW);
    expect(result.results.map((r) => r.jnid)).toEqual(["b", "a", "r"]);
    expect(result.results.find((r) => r.jnid === "b")!.last_sent_digitally_date).toBeNull();
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).toContain("could not be read");
  });

  it("validates input before any request", async () => {
    const read = provider();
    await expect(estimateFollowups({ min_days_waiting: -1 }, 100, read)).rejects.toThrow(/min_days_waiting/);
    expect(read).not.toHaveBeenCalled();
  });

  function cutJobs(kind: "short" | "empty" | "later" | "last" | "empty_last") {
    const base = provider();
    return vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/jobs") return base(path);
      const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must: Record<string, Record<string, unknown>>[] };
      if (filter.must.find((m) => m.terms && "jnid" in m.terms)) return base(path);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      const row = (id: string) => job(id, { record_type_name: "Retail", status_name: "Estimate Sent", date_status_change: at(2026, 10, 20) });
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

  function cutSent(kind: "short" | "empty" | "later" | "last" | "empty_last") {
    const base = provider();
    return vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/v2/estimates") return base(path);
      const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must: Record<string, Record<string, unknown>>[] };
      if (!filter.must.find((m) => m.terms && "status_name" in m.terms)) return base(path);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      const row = (id: string) => est(id, "l", "Sent", at(2026, 10, 30));
      if (kind === "short") return { count: 5, results: [row("e-cut")] };
      if (kind === "empty") return { count: 5, results: [] };
      if (kind === "later") {
        if (from === 0) return { count: size + 5, results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: size + 5, results: [row("later")] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: size + 1, results: [row("last")] };
      }
      if (from === 0) return { results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
      return { count: size, results: [] };
    });
  }

  function cutPerJob(kind: "short" | "empty" | "later" | "last" | "empty_last") {
    const base = provider();
    return vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/v2/estimates") return base(path);
      const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must: Record<string, Record<string, unknown>>[] };
      if (filter.must.find((m) => m.terms && "status_name" in m.terms)) return base(path);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      const row = (id: string) => est(id, "a", "Sent", at(2026, 10, 25));
      if (kind === "short") return { count: 5, results: [row("e-cut")] };
      if (kind === "empty") return { count: 5, results: [] };
      if (kind === "later") {
        if (from === 0) return { count: size + 5, results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: size + 5, results: [row("later")] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: size + 1, results: [row("last")] };
      }
      if (from === 0) return { results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
      return { count: size, results: [] };
    });
  }

  it.each(["short", "empty", "later"] as const)("a %s job page with a higher count is incomplete and does not say More than", async (kind) => {
    const result = await estimateFollowups({}, 2, cutJobs(kind), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.warnings.join(" ")).toContain(cutPageWarning("jobs"));
  });

  it.each(["short", "empty", "later"] as const)("a %s sent-estimate page with a higher count is incomplete and does not say More than", async (kind) => {
    const result = await estimateFollowups({}, 100, cutSent(kind), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.warnings.join(" ")).toContain("JobNimbus returned fewer estimates than its own count");
    expect(result.warnings.join(" ")).not.toMatch(/fewer jobs than its own count/);
    expect(result.results.map((r) => r.jnid)).toEqual(expect.arrayContaining(["a", "b", "r"]));
  });

  it.each(["short", "empty", "later"] as const)("a %s estimates-per-job page with a higher count is partial and does not say More than", async (kind) => {
    const result = await estimateFollowups({}, 100, cutPerJob(kind), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.warnings.join(" ")).toContain("JobNimbus returned fewer estimates than its own count");
  });

  it.each(["last", "empty_last"] as const)("a valid %s job page stays complete", async (kind) => {
    const result = await estimateFollowups({}, 2, cutJobs(kind), () => NOW);
    expect(result.complete).toBe(true);
    expect(result.warnings.join(" ")).not.toMatch(/fewer/);
  });

  it.each(["last", "empty_last"] as const)("a valid %s sent-estimate page stays complete", async (kind) => {
    const result = await estimateFollowups({}, 100, cutSent(kind), () => NOW);
    expect(result.complete).toBe(true);
    expect(result.warnings.join(" ")).not.toMatch(/fewer/);
  });

  it.each(["last", "empty_last"] as const)("a valid %s estimates-per-job page stays complete", async (kind) => {
    const result = await estimateFollowups({}, 100, cutPerJob(kind), () => NOW);
    expect(result.complete).toBe(true);
    expect(result.warnings.join(" ")).not.toMatch(/fewer/);
  });

  it("a cut page of extra jobs by ID leaves the sent scan incomplete", async () => {
    const base = provider();
    const read = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/jobs") return base(path);
      const filter = JSON.parse(url.searchParams.get("filter") ?? "{}") as { must: Record<string, Record<string, unknown>>[] };
      if (!filter.must.find((m) => m.terms && "jnid" in m.terms)) return base(path);
      return { count: 5, results: [] };
    });
    const result = await estimateFollowups({}, 100, read, () => NOW);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.warnings.join(" ")).toContain("JobNimbus returned fewer jobs than its own count");
    expect(result.warnings.join(" ")).not.toMatch(/fewer estimates than its own count/);
    expect(result.results.map((r) => r.jnid)).toEqual(expect.arrayContaining(["a", "b", "r"]));
  });
});
