import { describe, expect, it, vi } from "vitest";
import { allDayDate } from "../src/jobnimbus/office-time.js";
import { MAX_JOB_REP_READS, schedule } from "../src/jobnimbus/schedule.js";
import { cutPageWarning } from "../src/jobnimbus/paging.js";
import { MAX_SCAN_PAGES } from "../src/jobnimbus/jobs-by-status.js";

const NOW = Date.UTC(2026, 10, 12, 15); // Thursday 2026-11-12 10:00 EST
const utc = (m: number, d: number, h = 15) => Date.UTC(2026, m - 1, d, h) / 1000;

const USERS = {
  users: [
    { id: "u1", first_name: "Jordan", last_name: "Rivera", is_active: true },
    { id: "u2", first_name: "Jordan", last_name: "Blake", is_active: true },
    { id: "u3", first_name: "Riley", last_name: "Chen", is_active: true },
    { id: "u9", first_name: "Rep", last_name: "Nine", is_active: true },
  ],
};
const SETTINGS = { workflows: [], taskTypes: [{ TaskTypeId: 1, TypeName: "Task", IsActive: true }, { TaskTypeId: 2, TypeName: "Appointment", IsActive: true }] };

type R = Record<string, unknown> & { jnid: string };
const job = (id = "job1") => ({ id, type: "job", number: "1001", name: "Job one", email: null });
const workOrder = (jnid: string, day: string, extra: Partial<R> = {}): R => {
  const [y, m, d] = day.split("-");
  return {
    jnid, number: `WO-${jnid}`, record_type_name: "Roofing", status_name: "Scheduled", is_active: true,
    all_day: true, all_day_start_date: `${m}/${d}/${y}`, all_day_end_date: `${m}/${d}/${y}`,
    date_start: Date.UTC(Number(y), Number(m) - 1, Number(d)) / 1000, date_end: 0,
    owners: [], sales_rep: "u9", related: [job()], date_created: 1_700_000_000,
    total_line_item_price: 12345, total_line_item_cost: 999, ...extra,
  };
};
const task = (jnid: string, start: number, extra: Partial<R> = {}): R => ({
  jnid, title: `Title ${jnid}`, record_type_name: "Appointment", is_active: true, is_completed: false, all_day: false,
  date_start: start, date_end: 0, owners: [{ id: "u3" }], related: [job(), { id: "con1", type: "contact", name: "Client one" }],
  date_created: 1_700_000_000, ...extra,
});

type Clause = Record<string, Record<string, unknown>>;
interface Opts { honour?: boolean; users?: unknown; settings?: unknown; jobs?: Record<string, unknown>; failWorkOrders?: boolean; failTasks?: boolean; count?: number }
function provider(workOrders: R[], tasks: R[], o: Opts = {}) {
  const honour = o.honour ?? true;
  return vi.fn(async (path: string) => {
    if (path === "account/users") { if (o.users instanceof Error) throw o.users; return o.users ?? USERS; }
    if (path === "account/settings") { if (o.settings instanceof Error) throw o.settings; return o.settings ?? SETTINGS; }
    const url = new URL(`https://x/${path}`);
    if (url.pathname.startsWith("/jobs/")) {
      const id = decodeURIComponent(url.pathname.slice(6));
      const value = o.jobs?.[id];
      if (value instanceof Error || value === undefined) throw value ?? new Error("job not found");
      return value;
    }
    const isWo = url.pathname === "/v2/workorders";
    if (!isWo && url.pathname !== "/tasks") throw new Error(`unexpected ${path}`);
    if (isWo && o.failWorkOrders) throw new Error("boom");
    if (!isWo && o.failTasks) throw new Error("boom");
    const must = (JSON.parse(url.searchParams.get("filter")!) as { must: Clause[] }).must;
    const ok = (r: R) => must.every((c) => {
      if (c.term && "is_active" in c.term) return r.is_active === c.term.is_active;
      if (c.term && "is_completed" in c.term) return r.is_completed === c.term.is_completed;
      if (c.term && "record_type_name" in c.term) return String(r.record_type_name).toLowerCase() === String(c.term.record_type_name).toLowerCase();
      if (c.range) { const g = c.range.date_start as { gte: number; lte: number }; const s = r.date_start as number; return s >= g.gte && s <= g.lte; }
      throw new Error(`unknown clause ${JSON.stringify(c)}`);
    });
    const rows = isWo ? workOrders : tasks;
    const matched = honour ? rows.filter(ok) : rows;
    const from = Number(url.searchParams.get("from")); const size = Number(url.searchParams.get("size"));
    return { count: o.count ?? matched.length, results: matched.slice(from, from + size) };
  });
}
const flat = (result: Awaited<ReturnType<typeof schedule>>) => result.days.flatMap((d) => d.items) as Record<string, any>[];

describe("jobnimbus_schedule", () => {
  it("lists work orders and tasks by day for the next 7 days by default, without amounts", async () => {
    const read = provider([workOrder("w1", "2026-11-13"), workOrder("w2", "2026-11-25")], [task("t1", utc(11, 12, 20)), task("t2", utc(11, 18))]);
    const result = await schedule({}, 100, read, () => NOW);
    expect(result.range).toEqual({ from_date: "2026-11-12", to_date: "2026-11-18", days: 7 });
    expect(result.total_items).toBe(3);
    expect(result.by_day[0]).toEqual({ date: "2026-11-12", weekday: "Thursday", work_orders: 0, tasks: 1 });
    expect(result.by_day[1]).toEqual({ date: "2026-11-13", weekday: "Friday", work_orders: 1, tasks: 0 });
    expect(result.days.map((d) => d.date)).toEqual(["2026-11-12", "2026-11-13", "2026-11-18"]);
    expect(result.sections.work_orders).toMatchObject({ status: "ok", total: 1 });
    expect(result.complete).toBe(true);
    const text = JSON.stringify(result);
    expect(text).not.toMatch(/total_line_item|12345|price|cost/);
    const woPath = read.mock.calls.map(([p]) => p).find((p) => p.startsWith("v2/workorders?"))!;
    expect(new URL(`https://x/${woPath}`).searchParams.get("fields")).not.toMatch(/total|price|cost/);
  });

  it("places an all-day work order on its all-day date even when its unix start is the evening before in office time", async () => {
    // Midnight UTC on 11-14 is 19:00 on 11-13 in New York; the all-day date says 11-14.
    const read = provider([workOrder("w1", "2026-11-14")], []);
    const result = await schedule({ from_date: "2026-11-14", to_date: "2026-11-14" }, 100, read, () => NOW);
    expect(result.total_items).toBe(1);
    expect(flat(result)[0]).toMatchObject({ kind: "work_order", all_day: true, number: "WO-w1", status: "Scheduled" });
    expect(flat(result)[0]!.last_day).toBeUndefined();
  });

  it("shows the last day of a multi-day all-day work order", async () => {
    const read = provider([workOrder("w1", "2026-11-13", { all_day_end_date: "11/15/2026" })], []);
    const result = await schedule({}, 100, read, () => NOW);
    expect(flat(result)[0]).toMatchObject({ last_day: "2026-11-15" });
  });

  it("lists work that started before the range and is still under way", async () => {
    const read = provider([
      workOrder("install", "2026-11-09", { all_day_end_date: "11/13/2026" }), // Monday to Friday
      workOrder("finished", "2026-11-09", { all_day_end_date: "11/11/2026" }),
      workOrder("timed", "2026-11-11", { all_day: false, date_start: utc(11, 11, 13), date_end: utc(11, 12, 21) }),
      workOrder("until-midnight", "2026-11-11", { all_day: false, date_start: utc(11, 11, 13), date_end: utc(11, 12, 5) }),
    ], []);
    const day = await schedule({ from_date: "2026-11-12", to_date: "2026-11-12" }, 100, read, () => NOW);
    expect(flat(day).map((i) => [i.jnid, i.first_day, i.last_day])).toEqual([["install", "2026-11-09", "2026-11-13"], ["timed", "2026-11-11", undefined]]);
    expect(day.days.map((d) => d.date)).toEqual(["2026-11-12"]);

    const longest = provider([workOrder("long", "2026-10-12", { all_day_end_date: "11/13/2026" })], []); // 31 days before
    expect((await schedule({ from_date: "2026-11-12", to_date: "2026-11-12" }, 100, longest, () => NOW)).total_items).toBe(1);

    const week = await schedule({ from_date: "2026-11-09", to_date: "2026-11-15", crew: "Rep Nine" }, 100, read, () => NOW);
    expect(week.total_items).toBe(4);
    expect(week.by_day.map((d) => d.work_orders)).toEqual([2, 2, 4, 2, 1, 0, 0]);
    expect(flat(week).every((i) => i.first_day === undefined)).toBe(true);
  });

  it("applies the crew rule: owners, else own sales rep, else the job's sales rep, else unassigned", async () => {
    const read = provider([
      workOrder("w-own", "2026-11-13", { owners: [{ id: "u1" }] }),
      workOrder("w-rep", "2026-11-13"),
      workOrder("w-job", "2026-11-13", { sales_rep: null, related: [job("job2")] }),
      workOrder("w-none", "2026-11-13", { sales_rep: null, related: [job("job3")] }),
      workOrder("w-nojob", "2026-11-13", { sales_rep: null, related: [] }),
    ], [], { jobs: { job2: { jnid: "job2", sales_rep: "u2" }, job3: { jnid: "job3", sales_rep: null } } });
    const result = await schedule({}, 100, read, () => NOW);
    const crew = Object.fromEntries(flat(result).map((i) => [i.jnid, i.crew]));
    expect(crew["w-own"]).toEqual({ source: "owners", members: [{ id: "u1", name: "Jordan Rivera" }] });
    expect(crew["w-rep"]).toEqual({ source: "sales_rep", members: [{ id: "u9", name: "Rep Nine" }] });
    expect(crew["w-job"]).toEqual({ source: "job_sales_rep", members: [{ id: "u2", name: "Jordan Blake" }] });
    expect(crew["w-none"]).toEqual({ source: "unassigned", members: [] });
    expect(crew["w-nojob"]).toEqual({ source: "unassigned", members: [] });
    const jobReads = read.mock.calls.map(([p]) => p).filter((p) => p.startsWith("jobs/"));
    expect(jobReads.map((p) => p.split("?")[0]).sort()).toEqual(["jobs/job2", "jobs/job3"]);
    expect(result.complete).toBe(true);
    expect(result.by_crew.find((g) => g.source === "unassigned")).toMatchObject({ work_orders: 2, tasks: 0 });
  });

  it("marks crews unknown when a job read fails or the job cap is exceeded", async () => {
    const many = Array.from({ length: MAX_JOB_REP_READS + 2 }, (_, i) => workOrder(`w${i}`, "2026-11-13", { sales_rep: null, related: [job(`j${i}`)] }));
    const jobs = Object.fromEntries(many.map((_, i) => [`j${i}`, i === 0 ? new Error("down") : { jnid: `j${i}`, sales_rep: "u2" }]));
    const read = provider(many, [], { jobs });
    const result = await schedule({}, 100, read, () => NOW);
    expect(read.mock.calls.filter(([p]) => p.startsWith("jobs/"))).toHaveLength(MAX_JOB_REP_READS);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/2 job\(s\) beyond the first 20/);
    expect(result.warnings.join(" ")).toMatch(/1 linked job\(s\) could not be read/);
  });

  it("filters by crew, including items whose crew is the sales rep", async () => {
    const read = provider([workOrder("w1", "2026-11-13"), workOrder("w2", "2026-11-13", { owners: [{ id: "u1" }] })], [task("t1", utc(11, 13), { owners: [{ id: "u9" }] })]);
    const result = await schedule({ crew: "Rep Nine" }, 100, read, () => NOW);
    expect(result.crew_matched).toEqual([{ id: "u9", name: "Rep Nine", is_active: true }]);
    expect(flat(result).map((i) => i.jnid).sort()).toEqual(["t1", "w1"]);
  });

  it("refuses an unknown crew or an unreadable directory before any schedule read", async () => {
    const read = provider([workOrder("w1", "2026-11-13")], []);
    await expect(schedule({ crew: "Nobody" }, 100, read, () => NOW)).rejects.toThrow(/matched no JobNimbus user\. Active users: Jordan Rivera/);
    const failing = provider([], [], { users: new Error("down") });
    await expect(schedule({ crew: "Riley" }, 100, failing, () => NOW)).rejects.toThrow(/user directory could not be read/);
    for (const r of [read, failing]) expect(r.mock.calls.some(([p]) => p.startsWith("v2/") || p.startsWith("tasks"))).toBe(false);
  });

  it("warns when a partial crew name matches several users", async () => {
    const read = provider([], [task("t1", utc(11, 13), { owners: [{ id: "u1" }] }), task("t2", utc(11, 13), { owners: [{ id: "u2" }] })]);
    const result = await schedule({ crew: "jordan" }, 100, read, () => NOW);
    expect(result.total_items).toBe(2);
    expect(result.warnings.join(" ")).toMatch(/matched 2 users/);
  });

  it("enforces the window rules", async () => {
    const read = provider([], []);
    await expect(schedule({ from_date: "2026-11-01", to_date: "2026-12-02" }, 100, read, () => NOW)).rejects.toThrow(/32 days; at most 31/);
    await expect(schedule({ from_date: "2026-11-10", to_date: "2026-11-01" }, 100, read, () => NOW)).rejects.toThrow(/to_date is before from_date/);
    await expect(schedule({ to_date: "2026-11-01" }, 100, read, () => NOW)).rejects.toThrow(/to_date is before from_date/);
    await expect(schedule({ from_date: "2026-02-30" }, 100, read, () => NOW)).rejects.toThrow(/not a real calendar date/);
    const ok = await schedule({ from_date: "2026-11-01", to_date: "2026-12-01" }, 100, read, () => NOW);
    expect(ok.range.days).toBe(31);
    expect(ok.by_day).toHaveLength(31);
  });

  it("re-checks every row locally when the provider ignores filters", async () => {
    const read = provider(
      [workOrder("w1", "2026-11-13"), workOrder("w-old", "2026-10-01"), workOrder("w-off", "2026-11-13", { is_active: false })],
      [task("t1", utc(11, 13)), task("t-done", utc(11, 13), { is_completed: true }), task("t-type", utc(11, 13), { record_type_name: "Task" }), task("t-late", utc(12, 20))],
      { honour: false },
    );
    const result = await schedule({ include_completed: false, task_type: "appointment" }, 100, read, () => NOW);
    expect(flat(result).map((i) => i.jnid).sort()).toEqual(["t1", "w1"]);
    expect(result.filters.task_type).toBe("Appointment");
  });

  it("keeps a failing section per-section and fails when every requested section fails", async () => {
    const partial = await schedule({}, 100, provider([], [task("t1", utc(11, 13))], { failWorkOrders: true }), () => NOW);
    expect(partial.sections.work_orders).toMatchObject({ status: "error", total: null, complete: false });
    expect(partial.sections.tasks).toMatchObject({ status: "ok", total: 1 });
    expect(partial.complete).toBe(false);
    expect(partial.warnings.join(" ")).toMatch(/work order section could not be read/);
    await expect(schedule({}, 100, provider([], [], { failWorkOrders: true, failTasks: true }), () => NOW)).rejects.toThrow(/schedule could not be read/);
    await expect(schedule({ include: ["tasks"] }, 100, provider([], [], { failTasks: true }), () => NOW)).rejects.toThrow(/schedule could not be read/);
  });

  it("reads only the requested sections", async () => {
    const read = provider([workOrder("w1", "2026-11-13")], [task("t1", utc(11, 13))]);
    const result = await schedule({ include: ["work_orders"], task_type: "Appointment" }, 100, read, () => NOW);
    expect(result.sections.tasks).toEqual({ status: "not_requested", complete: true, total: null });
    expect(read.mock.calls.some(([p]) => p.startsWith("tasks") || p === "account/settings")).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/task_type applies to tasks only/);
  });

  it("rejects an unknown task type with the valid names", async () => {
    await expect(schedule({ task_type: "Visit" }, 100, provider([], []), () => NOW)).rejects.toThrow(/Task types: Task, Appointment/);
  });

  it("reports an incomplete scan", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => task(`t${i}`, utc(11, 13)));
    const read = provider([], rows, { count: 100 * MAX_SCAN_PAGES + 5 });
    const big = vi.fn(async (path: string) => {
      if (path.startsWith("tasks?")) return { count: 100 * MAX_SCAN_PAGES + 5, results: rows.map((r) => ({ ...r, jnid: `${r.jnid}-${Math.random().toString(36).slice(2, 8)}` })) };
      return read(path);
    });
    const result = await schedule({}, 100, big, () => NOW);
    expect(result.complete).toBe(false);
    expect(result.sections.tasks).toMatchObject({ status: "ok", complete: false });
    expect(result.warnings.join(" ")).toMatch(/More than 3000 tasks/);
  });

  function cutScan(section: "work_orders" | "tasks", kind: "short" | "empty" | "later" | "last" | "empty_last") {
    const pathName = section === "work_orders" ? "/v2/workorders" : "/tasks";
    const row = (jnid: string) => section === "work_orders" ? workOrder(jnid, "2026-11-13") : task(jnid, utc(11, 13));
    return vi.fn(async (path: string) => {
      if (path === "account/users") return USERS;
      if (path === "account/settings") return SETTINGS;
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== pathName && (section === "work_orders" ? url.pathname !== "/tasks" : url.pathname !== "/v2/workorders")) {
        throw new Error(`unexpected ${path}`);
      }
      if (url.pathname !== pathName) return { count: 0, results: [] };
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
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

  it.each([
    ["work_orders", "short"], ["work_orders", "empty"], ["work_orders", "later"],
    ["tasks", "short"], ["tasks", "empty"], ["tasks", "later"],
  ] as const)("a %s %s page with a higher count is incomplete and does not say More than", async (section, kind) => {
    const result = await schedule({ include: [section], limit: 0 }, 2, cutScan(section, kind), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.sections[section]).toMatchObject({ status: "ok", complete: false });
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.warnings.join(" ")).toContain(cutPageWarning(section === "work_orders" ? "work orders" : "tasks"));
  });

  it.each([
    ["work_orders", "last"], ["work_orders", "empty_last"],
    ["tasks", "last"], ["tasks", "empty_last"],
  ] as const)("a valid %s %s page stays complete", async (section, kind) => {
    const result = await schedule({ include: [section], limit: 0 }, 2, cutScan(section, kind), () => NOW);
    expect(result.sections[section]).toMatchObject({ status: "ok", complete: true });
    expect(result.warnings.join(" ")).not.toMatch(/More than|fewer/);
  });

  it("pages items in day and time order", async () => {
    const read = provider([workOrder("w1", "2026-11-13")], [task("t1", utc(11, 13, 18)), task("t2", utc(11, 13, 14)), task("t3", utc(11, 14))]);
    const first = await schedule({ limit: 2 }, 100, read, () => NOW);
    expect(flat(first).map((i) => i.jnid)).toEqual(["w1", "t2"]);
    expect(first.next_from).toBe(2);
    const second = await schedule({ limit: 2, from: 2 }, 100, read, () => NOW);
    expect(flat(second).map((i) => i.jnid)).toEqual(["t1", "t3"]);
    expect(second.next_from).toBeNull();
    const counts = await schedule({ limit: 0 }, 100, read, () => NOW);
    expect(counts.days).toEqual([]);
    expect(counts.total_items).toBe(4);
  });

  it("shows task times in office time with the job and contact", async () => {
    const result = await schedule({}, 100, provider([], [task("t1", utc(11, 13, 15), { date_end: utc(11, 13, 16) })]), () => NOW);
    expect(flat(result)[0]).toMatchObject({
      kind: "task", title: "Title t1", type: "Appointment", completed: false,
      start: "2026-11-13 10:00 EST", end: "2026-11-13 11:00 EST",
      job: { id: "job1", number: "1001", name: "Job one" }, contact: { id: "con1", name: "Client one" },
      crew: { source: "owners", members: [{ id: "u3", name: "Riley Chen" }] },
    });
  });

  it("parses all-day dates strictly", () => {
    expect(allDayDate("11/05/2026")).toBe("2026-11-05");
    expect(allDayDate("1/5/2026")).toBe("2026-01-05");
    expect(allDayDate("02/30/2026")).toBeNull();
    expect(allDayDate("2026-11-05")).toBeNull();
    expect(allDayDate(null)).toBeNull();
  });
});
