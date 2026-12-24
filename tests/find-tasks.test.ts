import { describe, expect, it, vi } from "vitest";
import { findTasks } from "../src/jobnimbus/find-tasks.js";
import { cutPageWarning } from "../src/jobnimbus/paging.js";
import { MAX_SCAN_PAGES } from "../src/jobnimbus/jobs-by-status.js";

const NOW = Date.UTC(2026, 10, 12, 15); // 2026-11-12 10:00 EST
const utc = (m: number, d: number, h = 15, min = 0) => Date.UTC(2026, m - 1, d, h, min) / 1000;

const USERS = {
  users: [
    { id: "u1", first_name: "Jordan", last_name: "Rivera", is_active: true },
    { id: "u2", first_name: "Jordan", last_name: "Blake", is_active: true },
    { id: "u3", first_name: "Riley", last_name: "Chen", is_active: true },
    { id: "u4", first_name: "Old", last_name: "Staff", is_active: false },
  ],
};
const SETTINGS = {
  workflows: [],
  taskTypes: [
    { TaskTypeId: 1, TypeName: "Task", IsActive: true },
    { TaskTypeId: 2, TypeName: "Appointment", IsActive: true },
    { TaskTypeId: 3, TypeName: "Legacy Visit", IsActive: false },
  ],
};

type Task = Record<string, unknown> & { jnid: string };
const task = (jnid: string, start: number, extra: Partial<Task> = {}): Task => ({
  jnid, title: `Title ${jnid}`, record_type_name: "Task", is_active: true, is_completed: false, date_start: start, date_end: 0,
  owners: [{ id: "u3" }], related: [{ id: "job1", type: "job", number: "1001", name: "Job one", email: null }, { id: "con1", type: "contact", name: "Client one", email: "client@example.test" }],
  date_created: start - 86_400, ...extra,
});

type Clause = Record<string, Record<string, unknown>>;
/** Applies the provider filters like JobNimbus does (or ignores them when honour=false). */
function provider(rows: Task[], options: { honour?: boolean; users?: unknown; settings?: unknown; count?: number } = {}) {
  const honour = options.honour ?? true;
  return vi.fn(async (path: string) => {
    if (path === "account/users") { if (options.users instanceof Error) throw options.users; return options.users ?? USERS; }
    if (path === "account/settings") { if (options.settings instanceof Error) throw options.settings; return options.settings ?? SETTINGS; }
    const url = new URL(`https://x/${path}`);
    if (url.pathname !== "/tasks") throw new Error(`unexpected ${path}`);
    const must = (JSON.parse(url.searchParams.get("filter")!) as { must: Clause[] }).must;
    const ok = (r: Task) => must.every((c) => {
      if (c.term && "is_active" in c.term) return r.is_active === c.term.is_active;
      if (c.term && "is_completed" in c.term) return r.is_completed === c.term.is_completed;
      if (c.terms && "owners.id" in c.terms) return (r.owners as { id: string }[]).some((o) => (c.terms!["owners.id"] as string[]).includes(o.id));
      if (c.range) { const g = c.range.date_start as { gte?: number; lte?: number }; const s = r.date_start as number; return (g.gte === undefined || s >= g.gte) && (g.lte === undefined || s <= g.lte); }
      if (c.term && "record_type_name" in c.term) return String(r.record_type_name).toLowerCase() === String(c.term.record_type_name).toLowerCase();
      if (c.term && "related.id" in c.term) return (r.related as { id: string }[]).some((x) => x.id === c.term!["related.id"]);
      throw new Error(`unknown clause ${JSON.stringify(c)}`);
    });
    const matched = honour ? rows.filter(ok) : rows;
    const from = Number(url.searchParams.get("from")); const size = Number(url.searchParams.get("size"));
    return { count: options.count ?? matched.length, results: matched.slice(from, from + size) };
  });
}
const taskFilters = (read: ReturnType<typeof provider>) => read.mock.calls.map(([p]) => p).filter((p) => p.startsWith("tasks?"))
  .map((p) => (JSON.parse(new URL(`https://x/${p}`).searchParams.get("filter")!) as { must: Clause[] }).must);

describe("jobnimbus_find_tasks", () => {
  it("includes every owner a partial name matches and reports them, without guessing one", async () => {
    const read = provider([task("t1", utc(11, 13), { owners: [{ id: "u1" }] }), task("t2", utc(11, 14), { owners: [{ id: "u2" }] }), task("t3", utc(11, 14))]);
    const result = await findTasks({ owner: "jordan" }, 100, read, () => NOW);
    expect(result.owners_matched).toEqual([{ id: "u1", name: "Jordan Rivera", is_active: true }, { id: "u2", name: "Jordan Blake", is_active: true }]);
    expect(result.total_tasks).toBe(2);
    expect(result.by_owner).toEqual([{ id: "u2", name: "Jordan Blake", count: 1 }, { id: "u1", name: "Jordan Rivera", count: 1 }]);
    expect(result.warnings.join(" ")).toMatch(/matched 2 users \(Jordan Rivera, Jordan Blake\).*full name or user ID/);
    expect(taskFilters(read)[0]).toContainEqual({ terms: { "owners.id": ["u1", "u2"] } });
    expect(taskFilters(read)[0]).toContainEqual({ term: { is_completed: false } });
  });

  it("narrows to one owner by full name or user id", async () => {
    const rows = [task("t1", utc(11, 13), { owners: [{ id: "u1" }] }), task("t2", utc(11, 14), { owners: [{ id: "u2" }] })];
    for (const owner of ["Jordan Rivera", "u1"]) {
      const result = await findTasks({ owner }, 100, provider(rows), () => NOW);
      expect(result.owners_matched).toEqual([{ id: "u1", name: "Jordan Rivera", is_active: true }]);
      expect(result.tasks.map((t) => t.jnid)).toEqual(["t1"]);
      expect(result.warnings).toEqual([]);
    }
  });

  it("returns an error listing active users for an unknown owner, and searches nothing", async () => {
    const read = provider([task("t1", utc(11, 13))]);
    await expect(findTasks({ owner: "Quinn" }, 100, read, () => NOW)).rejects.toThrow(/matched no JobNimbus user\. Active users: Jordan Rivera, Jordan Blake, Riley Chen\. Nothing was searched/);
    expect(taskFilters(read)).toHaveLength(0);
  });

  it("does not guess an owner when the user directory cannot be read, but still lists tasks without one", async () => {
    const read = provider([task("t1", utc(11, 13))], { users: new Error("down") });
    for (const owner of ["Jordan", "u3"]) await expect(findTasks({ owner }, 100, read, () => NOW)).rejects.toThrow(/could not be resolved\. Nothing was searched/);
    expect(taskFilters(read)).toHaveLength(0);
    const noOwner = await findTasks({}, 100, provider([task("t1", utc(11, 13))], { users: new Error("down") }), () => NOW);
    expect(noOwner.total_tasks).toBe(1);
    expect(noOwner.tasks[0]!.owners).toEqual([{ id: "u3", name: null }]);
    expect(noOwner.warnings.join(" ")).toMatch(/user directory could not be read/);
  });

  it("reads the date window as whole days in office time, across the UTC day line", async () => {
    const rows = [
      task("before", utc(11, 9, 4, 59)), // 2026-11-08 23:59 EST
      task("first", utc(11, 9, 5, 0)), // 2026-11-09 00:00 EST
      task("last", utc(11, 16, 3, 0)), // 2026-11-15 22:00 EST
      task("after", utc(11, 16, 5, 0)), // 2026-11-16 00:00 EST
    ];
    const read = provider(rows);
    const result = await findTasks({ from_date: "2026-11-09", to_date: "2026-11-15" }, 100, read, () => NOW);
    expect(result.tasks.map((t) => t.jnid)).toEqual(["first", "last"]);
    expect(result.tasks[1]!.start).toBe("2026-11-15 22:00 EST");
    expect(taskFilters(read)[0]).toContainEqual({ range: { date_start: { gte: utc(11, 8, 5, 0), lte: utc(11, 16, 5, 0) - 1 } } });
  });

  it("counts a pending task as overdue only when its start day is before today", async () => {
    const rows = [
      task("today", utc(11, 12, 13)), // today 08:00 EST, earlier than now but not overdue
      task("yesterday", utc(11, 12, 4)), // 2026-11-11 23:00 EST
      task("old", utc(11, 2, 15)),
      task("done", utc(11, 1, 15), { is_completed: true }),
      task("future", utc(11, 20)),
    ];
    const all = await findTasks({ status: "all" }, 100, provider(rows), () => NOW);
    expect(Object.fromEntries(all.tasks.map((t) => [t.jnid, t.days_overdue]))).toEqual({ done: null, old: 10, yesterday: 1, today: null, future: null });
    expect(all.overdue_tasks).toBe(2);
    expect(all.today).toBe("2026-11-12");

    const read = provider(rows);
    const overdue = await findTasks({ overdue_only: true }, 100, read, () => NOW);
    expect(overdue.tasks.map((t) => t.jnid)).toEqual(["old", "yesterday"]);
    expect(taskFilters(read)[0]).toContainEqual({ range: { date_start: { gte: 1, lte: utc(11, 12, 5) - 1 } } });
    expect(taskFilters(read)[0]).toContainEqual({ term: { is_completed: false } });
  });

  it("puts an all-day task on its all-day date, not on the evening before", async () => {
    const allDay = (jnid: string, day: number, last = day) => task(jnid, utc(11, day, 0), { all_day: true, all_day_start_date: `11/${day}/2026`, all_day_end_date: `11/${last}/2026` });
    // The evening task is stored after the all-day task of the next day, and is listed before it.
    const rows = [allDay("yesterday", 11), allDay("today", 12, 13), allDay("tomorrow", 13), task("evening", utc(11, 13, 1), { is_completed: true })];
    expect((await findTasks({ status: "all" }, 100, provider(rows), () => NOW)).tasks.map((t) => t.jnid)).toEqual(["yesterday", "today", "evening", "tomorrow"]);
    const all = await findTasks({}, 100, provider(rows), () => NOW);
    expect(all.tasks.map((t) => [t.jnid, t.start, t.end, t.days_overdue])).toEqual([
      ["yesterday", "2026-11-11", null, 1], ["today", "2026-11-12", "2026-11-13", null], ["tomorrow", "2026-11-13", null, null],
    ]);
    expect((await findTasks({ overdue_only: true }, 100, provider(rows), () => NOW)).tasks.map((t) => t.jnid)).toEqual(["yesterday"]);
    const today = await findTasks({ from_date: "2026-11-12", to_date: "2026-11-12" }, 100, provider(rows), () => NOW);
    expect(today.tasks.map((t) => t.jnid)).toEqual(["today"]);
    expect(today.warnings).toEqual([]);
  });

  it("rejects overdue_only with status=completed and a reversed window", async () => {
    await expect(findTasks({ overdue_only: true, status: "completed" }, 100, provider([]), () => NOW)).rejects.toThrow(/overdue_only/);
    await expect(findTasks({ from_date: "2026-11-10", to_date: "2026-11-01" }, 100, provider([]), () => NOW)).rejects.toThrow(/to_date is before from_date/);
  });

  it("marks the scan incomplete when more tasks match than it reads", async () => {
    const rows = Array.from({ length: 100 * MAX_SCAN_PAGES + 50 }, (_, i) => task(`t${i}`, utc(10, 1) + i));
    const read = provider(rows);
    const result = await findTasks({ limit: 0 }, 100, read, () => NOW);
    expect(result.complete).toBe(false);
    expect(result.total_tasks).toBe(100 * MAX_SCAN_PAGES);
    expect(result.warnings.join(" ")).toMatch(/More than 3000 tasks match/);
    expect(taskFilters(read)).toHaveLength(MAX_SCAN_PAGES);
    expect(result.tasks).toEqual([]);
    expect(result.next_from).toBeNull();
  });

  it("re-checks every row locally when JobNimbus ignores the filters", async () => {
    const rows = [
      task("mine", utc(11, 13), { owners: [{ id: "u1" }] }),
      task("other-owner", utc(11, 13)),
      task("completed", utc(11, 13), { owners: [{ id: "u1" }], is_completed: true }),
      task("inactive", utc(11, 13), { owners: [{ id: "u1" }], is_active: false }),
      task("other-type", utc(11, 13), { owners: [{ id: "u1" }], record_type_name: "Appointment" }),
      task("other-job", utc(11, 13), { owners: [{ id: "u1" }], related: [{ id: "job2", type: "job" }] }),
      task("out-of-window", utc(12, 1), { owners: [{ id: "u1" }] }),
    ];
    const result = await findTasks({ owner: "Jordan Rivera", task_type: "task", job_id: "job1", from_date: "2026-11-12", to_date: "2026-11-14" }, 100, provider(rows, { honour: false }), () => NOW);
    expect(result.tasks.map((t) => t.jnid)).toEqual(["mine"]);
    expect(result.warnings.join(" ")).toMatch(/6 task\(s\) returned by JobNimbus did not match/);
  });

  it("checks the task type against settings, sends the canonical name and accepts inactive types", async () => {
    const read = provider([task("a", utc(11, 13), { record_type_name: "Appointment" }), task("b", utc(11, 13))]);
    const result = await findTasks({ task_type: "appointment" }, 100, read, () => NOW);
    expect(result.filters.task_type).toBe("Appointment");
    expect(result.tasks.map((t) => t.jnid)).toEqual(["a"]);
    expect(taskFilters(read)[0]).toContainEqual({ term: { record_type_name: "Appointment" } });
    expect((await findTasks({ task_type: "legacy visit", status: "all" }, 100, provider([]), () => NOW)).filters.task_type).toBe("Legacy Visit");
    const miss = provider([]);
    await expect(findTasks({ task_type: "Apointment" }, 100, miss, () => NOW)).rejects.toThrow(/not a task type.*Task types: Task, Appointment\. Nothing was searched/);
    expect(taskFilters(miss)).toHaveLength(0);
    await expect(findTasks({ task_type: "Task" }, 100, provider([], { settings: new Error("down") }), () => NOW)).rejects.toThrow(/task type could not be checked/);
  });

  it("returns readable tasks with owners, linked job and contact, and no emails", async () => {
    const read = provider([task("t1", utc(11, 13), { date_end: utc(11, 13, 16), owners: [{ id: "u3" }, { id: "u4" }, { id: "gone" }], all_day: true })]);
    const result = await findTasks({ job_id: "job1" }, 100, read, () => NOW);
    expect(result.tasks[0]).toEqual({
      jnid: "t1", title: "Title t1", type: "Task", start: "2026-11-13 10:00 EST", end: "2026-11-13 11:00 EST", all_day: true,
      completed: false, days_overdue: null,
      owners: [{ id: "u3", name: "Riley Chen" }, { id: "u4", name: "Old Staff" }, { id: "gone", name: null }],
      job: { id: "job1", number: "1001", name: "Job one" }, contact: { id: "con1", name: "Client one" },
    });
    expect(JSON.stringify(result)).not.toContain("example.test");
    expect(taskFilters(read)[0]).toContainEqual({ term: { "related.id": "job1" } });
  });

  it("sorts by scheduled start and pages with next_from; limit 0 gives counts only", async () => {
    const rows = [task("c", utc(11, 15)), task("a", utc(11, 13)), task("b", utc(11, 14), { record_type_name: "Appointment" })];
    const first = await findTasks({ limit: 2 }, 100, provider(rows), () => NOW);
    expect(first.tasks.map((t) => t.jnid)).toEqual(["a", "b"]);
    expect(first.next_from).toBe(2);
    expect(first.complete).toBe(true);
    expect(first.by_type).toEqual([{ type: "Task", count: 2 }, { type: "Appointment", count: 1 }]);
    const second = await findTasks({ limit: 2, from: 2 }, 100, provider(rows), () => NOW);
    expect(second.tasks.map((t) => t.jnid)).toEqual(["c"]);
    expect(second.next_from).toBeNull();
    const counts = await findTasks({ limit: 0 }, 100, provider(rows), () => NOW);
    expect(counts.total_tasks).toBe(3);
    expect(counts.tasks).toEqual([]);
  });

  it("throws instead of returning an empty result when a task page is invalid", async () => {
    const read = vi.fn(async (path: string) => (path === "account/users" ? USERS : { results: [{ title: "no id" }] }));
    await expect(findTasks({}, 100, read, () => NOW)).rejects.toThrow(/invalid task page/);
  });

  function cutScan(kind: "short" | "empty" | "later" | "last" | "empty_last") {
    return vi.fn(async (path: string) => {
      if (path === "account/users") return USERS;
      if (path === "account/settings") return SETTINGS;
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/tasks") throw new Error(`unexpected ${path}`);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      if (kind === "short") return { count: 5, results: [task("c1", utc(11, 13))] };
      if (kind === "empty") return { count: 5, results: [] };
      if (kind === "later") {
        if (from === 0) return { count: 5, results: Array.from({ length: size }, (_, i) => task(`f${i}`, utc(11, 13))) };
        return { count: 5, results: [task("later", utc(11, 13))] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, results: Array.from({ length: size }, (_, i) => task(`f${i}`, utc(11, 13))) };
        return { count: size + 1, results: [task("last", utc(11, 13))] };
      }
      if (from === 0) return { results: Array.from({ length: size }, (_, i) => task(`f${i}`, utc(11, 13))) };
      return { count: size, results: [] };
    });
  }

  it.each(["short", "empty", "later"] as const)("a %s page with a higher count is incomplete and does not say More than", async (kind) => {
    const result = await findTasks({ limit: 0 }, 2, cutScan(kind), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.warnings.join(" ")).toContain(cutPageWarning("tasks"));
  });

  it.each(["last", "empty_last"] as const)("a valid %s page stays complete", async (kind) => {
    const result = await findTasks({ limit: 0 }, 2, cutScan(kind), () => NOW);
    expect(result.complete).toBe(true);
    expect(result.warnings.join(" ")).not.toMatch(/More than|fewer/);
  });
});
