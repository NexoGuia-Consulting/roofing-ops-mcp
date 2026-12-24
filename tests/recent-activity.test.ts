import { describe, expect, it, vi } from "vitest";
import { cutPageWarning } from "../src/jobnimbus/paging.js";
import { JobNimbusApiError, safeJobNimbusErrorMessage } from "../src/jobnimbus/errors.js";
import { recentActivity, type RecentActivityInput } from "../src/jobnimbus/recent-activity.js";

const NOW = Date.UTC(2026, 10, 12, 15); // 2026-11-12 10:00 EST
const NOW_S = NOW / 1000;
const H = 3600;

type Row = Record<string, unknown> & { jnid: string };
type Clause = Record<string, Record<string, unknown>>;

const SETTINGS = {
  workflows: [
    { id: 1, object_type: "job", name: "Retail", status: [{ id: 10, name: "Lead", order: 1 }, { id: 11, name: "Estimate Sent", order: 2 }, { id: 12, name: "Signed Contract", order: 3 }] },
    { id: 2, object_type: "contact", name: "Customer", status: [{ id: 90, name: "New", order: 1 }] },
  ],
};

const job = (jnid: string, created: number, extra: Partial<Row> = {}): Row => ({
  jnid, number: `10${jnid}`, name: `Job ${jnid}`, date_created: created, record_type_name: "Retail", status_name: "Lead",
  sales_rep_name: "Rep One", source_name: "Referral", is_active: true, created_by_name: "Office User", ...extra,
});
const activity = (jnid: string, type: string, created: number, primary: Row | Record<string, unknown>, extra: Partial<Row> = {}): Row => ({
  jnid, record_type_name: type, date_created: created, is_active: true, is_status_change: type === "Status Changed",
  created_by: "u1", created_by_name: "Field User", primary, related: [], ...extra,
});
const statusChange = (jnid: string, created: number, jobId: string, from: number, to: number) =>
  activity(jnid, "Status Changed", created, { id: jobId, type: "job", name: `Job ${jobId}`, old_status: from, new_status: to });
const note = (jnid: string, created: number, text: string, primary: Record<string, unknown> = { id: "jobA", type: "job", name: "Job A" }) =>
  activity(jnid, "Note", created, primary, { note: text });
const taskEvent = (jnid: string, type: "Task Completed" | "Task Incompleted", created: number, taskId: string) =>
  activity(jnid, type, created, { id: taskId, type: "task", name: `Task ${taskId}` }, {
    related: [{ id: "jobA", type: "job", name: "Job A", number: "1001" }, { id: "conA", type: "contact", name: "Client A" }, { id: taskId, type: "task" }],
  });
const invoice = (jnid: string, created: number, total: number, extra: Partial<Row> = {}): Row => ({
  jnid, number: `INV-${jnid}`, status_name: "Sent", total, due: total, total_paid: 0, is_active: true, date_created: created,
  created_by_name: "Office User", sales_rep_name: "Rep One", related: [{ id: "jobA", type: "job", name: "Job A", number: "1001" }], ...extra,
});
const payment = (jnid: string, created: number, total: number): Row => ({
  jnid, total, refunded_amount: 0, date_payment: created, is_active: true, date_created: created, created_by_name: "Office User",
  invoices: [{ invoice_id: "inv1", invoice_no: "INV-1", amount: total }], related: [{ id: "jobA", type: "job", name: "Job A" }],
});

interface Data { jobs?: Row[]; activities?: Row[]; invoices?: Row[]; payments?: Row[] }
interface Options { honour?: boolean; fail?: string[]; settings?: unknown; count?: Partial<Record<string, number>> }

function matches(row: Row, clause: Clause): boolean {
  if (clause.range) {
    const r = clause.range.date_created as { gte: number; lt: number };
    const at = row.date_created as number;
    return at >= r.gte && at < r.lt;
  }
  // JobNimbus compares the type ignoring case: "Email" also finds "email".
  if (clause.term && "record_type_name" in clause.term) return String(row.record_type_name).toLowerCase() === String(clause.term.record_type_name).toLowerCase();
  if (clause.terms && "record_type_name" in clause.terms) return (clause.terms.record_type_name as string[]).includes(row.record_type_name as string);
  if (clause.term && "primary.type" in clause.term) return (row.primary as Row | undefined)?.type === clause.term["primary.type"];
  if (clause.term && "is_active" in clause.term) return row.is_active === clause.term.is_active;
  throw new Error(`unknown clause ${JSON.stringify(clause)}`);
}

/** Fake JobNimbus: applies the filters (or ignores them with honour=false), sorts newest first, pages. */
function provider(data: Data, options: Options = {}) {
  const honour = options.honour ?? true;
  return vi.fn(async (path: string) => {
    if (path === "account/settings") {
      if (options.fail?.includes("settings")) throw new Error("settings down");
      return options.settings ?? SETTINGS;
    }
    const url = new URL(`https://x/${path}`);
    const resource = url.pathname.slice(1);
    const key = { jobs: "jobs", activities: "activities", "v2/invoices": "invoices", payments: "payments" }[resource] as keyof Data | undefined;
    if (!key) throw new Error(`unexpected ${path}`);
    if (options.fail?.includes(key)) throw new Error(`${key} down`);
    const must = (JSON.parse(url.searchParams.get("filter")!) as { must: Clause[] }).must;
    if (options.fail?.includes("emails") && must.some((c) => c.term?.record_type_name === "Email")) throw new Error("emails down");
    const rows = (data[key] ?? []).filter((row) => !honour || must.every((c) => matches(row, c)))
      .sort((a, b) => (b.date_created as number) - (a.date_created as number));
    const from = Number(url.searchParams.get("from"));
    const size = Number(url.searchParams.get("size"));
    const page = rows.slice(from, from + size);
    const count = options.count?.[key] ?? rows.length;
    return key === "activities" ? { count, activity: page } : { count, results: page };
  });
}

const FINANCE = { finance: true, profile: "ops" };
const READONLY = { finance: false, profile: "readonly" };
const run = (input: RecentActivityInput, read: ReturnType<typeof provider>, options = FINANCE, pageSize = 100) =>
  recentActivity(input, pageSize, read, options, () => NOW);
type Section = Record<string, unknown> & { status: string; items: Record<string, unknown>[]; warnings: string[] };
const section = (result: Awaited<ReturnType<typeof run>>, name: string) => result.sections[name as keyof typeof result.sections] as unknown as Section;

describe("ops_recent_activity", () => {
  it("reports every section for the window, newest first, with a next_since", async () => {
    const read = provider({
      jobs: [job("j1", NOW_S - 2 * H), job("j2", NOW_S - 30 * H), job("old", NOW_S - 50 * H)],
      activities: [
        statusChange("s1", NOW_S - 3 * H, "jobA", 10, 11), statusChange("s2", NOW_S - 1 * H, "jobA", 11, 12),
        note("n1", NOW_S - 4 * H, "Customer called about the gutters."),
        taskEvent("t1", "Task Completed", NOW_S - 5 * H, "task1"),
      ],
      invoices: [invoice("i1", NOW_S - 6 * H, 1200.5), invoice("i2", NOW_S - 7 * H, 300)],
      payments: [payment("p1", NOW_S - 8 * H, 500)],
    });
    const result = await run({ hours_back: 48 }, read);
    expect(result.complete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.window.since_unix).toBe(NOW_S - 48 * H);
    expect(result.window.until).toBe("2026-11-12 10:00 EST");
    expect(result.next_since).toBe(NOW_S);
    expect(result.summary).toEqual({ new_jobs: 2, status_changes: 2, new_notes: 1, received_emails: 0, completed_tasks: 1, new_invoices: 2, new_payments: 1 });
    expect(section(result, "new_jobs").items.map((i) => i.jnid)).toEqual(["j1", "j2"]);
    const moves = section(result, "status_changes");
    expect(moves.items.map((i) => [i.from_status, i.to_status])).toEqual([["Estimate Sent", "Signed Contract"], ["Lead", "Estimate Sent"]]);
    expect(moves.jobs_changed).toBe(1);
    expect(section(result, "new_invoices").sum_total).toBe(1500.5);
    expect(section(result, "new_payments").items[0]).toMatchObject({ total: 500, applied_to_invoices: [{ invoice_no: "INV-1", amount: 500 }], job: { id: "jobA" } });
    expect(section(result, "completed_tasks").items[0]).toMatchObject({ task_id: "task1", title: "Task task1", job: { id: "jobA" }, contact: { id: "conA" } });
    // Provider filters asked for: status changes of jobs only, notes active only.
    const activityFilters = read.mock.calls.map(([p]) => p).filter((p) => p.startsWith("activities?"))
      .map((p) => JSON.parse(new URL(`https://x/${p}`).searchParams.get("filter")!).must as Clause[]);
    expect(activityFilters).toContainEqual(expect.arrayContaining([{ term: { record_type_name: "Status Changed" } }, { term: { "primary.type": "job" } }]));
    expect(activityFilters).toContainEqual(expect.arrayContaining([{ term: { record_type_name: "Note" } }, { term: { is_active: true } }]));
  });

  it("re-checks every row locally when the provider ignores the filters", async () => {
    const read = provider({
      jobs: [job("j1", NOW_S - 2 * H), job("old", NOW_S - 100 * H), job("gone", NOW_S - 2 * H, { is_active: false })],
      activities: [
        statusChange("s1", NOW_S - 3 * H, "jobA", 10, 11),
        activity("c1", "Status Changed", NOW_S - 3 * H, { id: "con1", type: "contact", old_status: 90, new_status: 90 }),
        note("n1", NOW_S - 4 * H, "Real note"), note("n2", NOW_S - 4 * H, "Deleted note", undefined), note("n3", NOW_S - 200 * H, "Old note"),
        activity("x1", "Email", NOW_S - 1 * H, { id: "jobA", type: "job" }),
      ].map((row) => (row.jnid === "n2" ? { ...row, is_active: false } : row)),
    }, { honour: false });
    const result = await run({ hours_back: 24, sections: ["new_jobs", "status_changes", "new_notes", "completed_tasks"] }, read);
    expect(section(result, "new_jobs").items.map((i) => i.jnid)).toEqual(["j1"]);
    expect(section(result, "status_changes").items).toHaveLength(1);
    expect(section(result, "new_notes").items.map((i) => i.note_id)).toEqual(["n1"]);
    expect(section(result, "completed_tasks").total).toBe(0);
    expect(section(result, "new_jobs").warnings.join(" ")).toMatch(/2 record\(s\).*left out/);
    expect(section(result, "new_notes").warnings.join(" ")).toMatch(/left out/);
  });

  it("keeps a failed section as an error, never zero, and still answers the others", async () => {
    const read = provider({ jobs: [job("j1", NOW_S - 2 * H)] }, { fail: ["activities"] });
    const result = await run({ hours_back: 24 }, read);
    expect(result.complete).toBe(false);
    expect(section(result, "new_jobs").status).toBe("ok");
    for (const name of ["status_changes", "new_notes", "completed_tasks"]) {
      expect(section(result, name)).toMatchObject({ status: "error", total: null, complete: false });
      expect(result.summary[name as keyof typeof result.summary]).toBeNull();
    }
    expect(result.warnings.join(" ")).toMatch(/status_changes could not be read; its count is unknown, not zero/);
  });

  it("fails as a whole when no section can be read", async () => {
    const read = provider({}, { fail: ["jobs", "activities", "invoices", "payments"] });
    await expect(run({ hours_back: 24 }, read)).rejects.toThrow(/No section could be read/);
  });

  it("when every section fails, the error keeps the first error and names the unix window", async () => {
    const read = provider({}, { fail: ["jobs", "activities", "invoices", "payments"] });
    const error = await run({ hours_back: 24 }, read).catch((caught: unknown) => caught) as Error;
    expect(error.message).toContain("No section could be read; nothing is known about this window. First error:");
    expect(error.message).toContain(`since=${NOW_S - 24 * H}`);
    expect(error.message).toContain(`until=${NOW_S}`);
    expect(error.message).toContain("Do not use hours_back");
    expect(error.message).toContain("Read the same window again before moving on");
    expect(error.message).toMatch(/First error: Unexpected JobNimbus request failure\. Read the same window again/);
    const safe = safeJobNimbusErrorMessage(error);
    expect(safe).toContain(`since=${NOW_S - 24 * H}`);
    expect(safe).toContain(`until=${NOW_S}`);
    expect(safe).toContain("Do not use hours_back");
  });

  it("keeps the all-failed error as separate sentences when the first error has no period", async () => {
    const read = vi.fn(async (path: string) => {
      if (path === "account/settings") return SETTINGS;
      throw new JobNimbusApiError("jobs unread");
    });
    const error = await run({ hours_back: 24 }, read).catch((caught: unknown) => caught) as Error;
    expect(error.message).toContain("First error: jobs unread. Read the same window again before moving on:");
    expect(safeJobNimbusErrorMessage(error)).toContain(`since=${NOW_S - 24 * H}`);
    expect(safeJobNimbusErrorMessage(error)).toContain(`until=${NOW_S}`);
  });

  it("marks a scan that hits its page cap as incomplete with a lower-bound count", async () => {
    const jobs = Array.from({ length: 40 }, (_, n) => job(`j${n}`, NOW_S - (n + 1) * 60));
    const read = provider({ jobs });
    const result = await run({ hours_back: 24, sections: ["new_jobs"], limit: 5 }, read, FINANCE, 10);
    const jobsSection = section(result, "new_jobs");
    expect(read.mock.calls.filter(([p]) => p.startsWith("jobs?"))).toHaveLength(3);
    expect(jobsSection).toMatchObject({ complete: false, total: 40, listed: 5, has_more: true });
    expect(jobsSection.warnings.join(" ")).toMatch(/More than 30 new jobs/);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/new_jobs is incomplete/);
  });

  const SECTION_ROWS: Record<string, () => Row> = {
    new_jobs: () => job("j-cut", NOW_S - H),
    status_changes: () => statusChange("s-cut", NOW_S - H, "jobA", 10, 11),
    new_notes: () => note("n-cut", NOW_S - H, "Cut page note"),
    received_emails: () => activity("e-cut", "Email", NOW_S - H, { id: "jobA", type: "job" }, { note: "<b>Hi</b>\nHi\nEmail received from: Pat Example (pat@example.test)", is_private: false }),
    completed_tasks: () => taskEvent("t-cut", "Task Completed", NOW_S - H, "task-cut"),
    new_invoices: () => invoice("i-cut", NOW_S - H, 100),
    new_payments: () => payment("p-cut", NOW_S - H, 50),
  };
  const SECTION_RESOURCE: Record<string, string> = {
    new_jobs: "jobs", status_changes: "activities", new_notes: "activities", received_emails: "activities",
    completed_tasks: "activities", new_invoices: "v2/invoices", new_payments: "payments",
  };

  function cutSection(sectionName: string, kind: "short" | "empty" | "later" | "last" | "empty_last", pageSize: number) {
    const resource = SECTION_RESOURCE[sectionName]!;
    const make = SECTION_ROWS[sectionName]!;
    return vi.fn(async (path: string) => {
      if (path === "account/settings") return SETTINGS;
      const url = new URL(`https://x/${path}`);
      if (url.pathname.slice(1) !== resource) {
        const key = url.pathname.slice(1);
        return key === "activities" ? { count: 0, activity: [] } : { count: 0, results: [] };
      }
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      const page = (rows: Row[], count: number) => resource === "activities" ? { count, activity: rows } : { count, results: rows };
      if (kind === "short") return page([{ ...make(), jnid: "cut1" }], 5);
      if (kind === "empty") return page([], 5);
      if (kind === "later") {
        if (from === 0) return page(Array.from({ length: size }, (_, i) => ({ ...make(), jnid: `f${i}` })), 5);
        return page([{ ...make(), jnid: "later" }], 5);
      }
      if (kind === "last") {
        if (from === 0) return page(Array.from({ length: size }, (_, i) => ({ ...make(), jnid: `f${i}` })), size + 1);
        return page([{ ...make(), jnid: "last" }], size + 1);
      }
      if (from === 0) return resource === "activities"
        ? { activity: Array.from({ length: size }, (_, i) => ({ ...make(), jnid: `f${i}` })) }
        : { results: Array.from({ length: size }, (_, i) => ({ ...make(), jnid: `f${i}` })) };
      return page([], size);
    });
  }

  it.each(["new_jobs", "status_changes", "new_notes", "received_emails", "completed_tasks", "new_invoices", "new_payments"] as const)(
    "a cut page in %s is incomplete, has_more, and does not say More than",
    async (name) => {
      for (const kind of ["short", "empty", "later"] as const) {
        const result = await run({ hours_back: 24, sections: [name], limit: 5 }, cutSection(name, kind, 2), FINANCE, 2);
        const sec = section(result, name);
        expect(sec.complete).toBe(false);
        expect(sec.has_more).toBe(true);
        expect(sec.warnings.join(" ")).not.toMatch(/More than/);
        const records = { new_jobs: "new jobs", status_changes: "status changes", new_notes: "notes", received_emails: "emails (received and sent)", completed_tasks: "task completion events", new_invoices: "new invoices", new_payments: "new payments" }[name];
        expect(sec.warnings.join(" ")).toContain(cutPageWarning(records));
        expect(result.complete).toBe(false);
        expect(result.next_since_note).toMatch(/same window/);
        expect(result.next_since_note).toContain(`since=${result.window.since_unix}`);
        expect(result.next_since_note).toContain(`until=${result.window.until_unix}`);
        expect(result.next_since_note).toContain(name);
        expect(result.next_since_note).toContain("Do not use hours_back");
      }
    },
  );

  it.each(["new_jobs", "status_changes", "new_notes", "received_emails", "completed_tasks", "new_invoices", "new_payments"] as const)("a valid last page of %s stays complete, including an empty last page", async (name) => {
    for (const kind of ["last", "empty_last"] as const) {
      const result = await run({ hours_back: 24, sections: [name], limit: 5 }, cutSection(name, kind, 2), FINANCE, 2);
      expect(section(result, name).complete).toBe(true);
      expect(result.next_since_note).toBe("Pass next_since as since on the next check to continue exactly where this window ended.");
    }
  });

  it("tells the caller to reread the same window after a failed section, a page limit, or a cut page", async () => {
    const complete = await run({ hours_back: 24, sections: ["new_jobs"] }, provider({ jobs: [job("j1", NOW_S - H)] }));
    expect(complete.next_since_note).toBe("Pass next_since as since on the next check to continue exactly where this window ended.");

    const failed = await run({ hours_back: 24, sections: ["new_jobs", "new_notes"] }, provider({ jobs: [job("j1", NOW_S - H)] }, { fail: ["activities"] }));
    expect(failed.next_since_note).toMatch(/same window/);
    expect(failed.next_since_note).toContain("new_notes");
    expect(failed.next_since_note).toContain(`since=${failed.window.since_unix}`);
    expect(failed.next_since_note).not.toMatch(/not_available/);

    const jobs = Array.from({ length: 40 }, (_, n) => job(`j${n}`, NOW_S - (n + 1) * 60));
    const limited = await run({ hours_back: 24, sections: ["new_jobs"], limit: 5 }, provider({ jobs }), FINANCE, 10);
    expect(limited.next_since_note).toMatch(/same window/);
    expect(limited.next_since_note).toMatch(/shorter windows/);
    expect(limited.next_since_note).toContain("new_jobs");

    const readonly = await run({ hours_back: 24, sections: ["new_jobs"] }, provider({ jobs: [job("j1", NOW_S - H)] }), READONLY);
    expect(readonly.complete).toBe(true);
    expect(readonly.next_since_note).toBe("Pass next_since as since on the next check to continue exactly where this window ended.");
  });

  it("reads the same window when the given since and until are passed back after time has passed", async () => {
    const read = provider({ jobs: [job("j1", NOW_S - H)] });
    const first = await run({ hours_back: 24, sections: ["new_jobs"] }, cutSection("new_jobs", "short", 2), FINANCE, 2);
    const later = NOW + 3_600_000;
    const second = await recentActivity(
      { since: first.window.since_unix, until: first.window.until_unix, sections: ["new_jobs"] },
      100, read, FINANCE, () => later,
    );
    expect(second.window.since_unix).toBe(first.window.since_unix);
    expect(second.window.until_unix).toBe(first.window.until_unix);
  });

  it("names statuses from settings and falls back to ids when settings cannot be read", async () => {
    const data = { activities: [statusChange("s1", NOW_S - H, "jobA", 10, 11), statusChange("s2", NOW_S - 2 * H, "jobB", 11, 999)] };
    const named = section(await run({ hours_back: 24, sections: ["status_changes"] }, provider(data)), "status_changes");
    expect(named.items.map((i) => i.to_status)).toEqual(["Estimate Sent", null]);
    expect(named.items[0]).not.toHaveProperty("to_status_id");
    expect(named.warnings.join(" ")).toMatch(/not in the current account settings/);
    expect(named.by_new_status).toEqual([{ name: "Estimate Sent", count: 1 }, { name: "status id 999", count: 1 }]);

    const fallback = section(await run({ hours_back: 24, sections: ["status_changes"] }, provider(data, { fail: ["settings"] })), "status_changes");
    expect(fallback.status).toBe("ok");
    expect(fallback.items[0]).toMatchObject({ from_status: null, to_status: null, from_status_id: 10, to_status_id: 11 });
    expect(fallback.warnings.join(" ")).toMatch(/settings could not be read.*ids are shown/);
  });

  it("counts a task by its last event in the window and reports reopened tasks apart", async () => {
    const read = provider({
      activities: [
        taskEvent("e1", "Task Completed", NOW_S - 5 * H, "task1"), taskEvent("e2", "Task Incompleted", NOW_S - 4 * H, "task1"),
        taskEvent("e3", "Task Completed", NOW_S - 6 * H, "task2"), taskEvent("e4", "Task Incompleted", NOW_S - 7 * H, "task2"),
        taskEvent("e5", "Task Completed", NOW_S - 3 * H, "task3"),
      ],
    });
    const tasks = section(await run({ hours_back: 24, sections: ["completed_tasks"] }, read), "completed_tasks");
    expect(tasks.items.map((i) => i.task_id)).toEqual(["task3", "task2"]);
    expect(tasks.total).toBe(2);
    expect(tasks.reopened_in_window).toBe(1);
  });

  it("returns a short note excerpt and flags longer text", async () => {
    const long = "x".repeat(450);
    const read = provider({ activities: [note("n1", NOW_S - H, long, { id: "conA", type: "contact", name: "Client A" }), note("n2", NOW_S - 2 * H, "Short")] });
    const notes = section(await run({ hours_back: 24, sections: ["new_notes"] }, read), "new_notes");
    expect(notes.items[0]).toMatchObject({ note_id: "n1", contact: { id: "conA" }, text_truncated: true });
    expect((notes.items[0]!.excerpt as string)).toHaveLength(200);
    expect(notes.items[0]).not.toHaveProperty("job");
    expect(notes.items[1]).toMatchObject({ excerpt: "Short", text_truncated: false, job: { id: "jobA" } });
  });

  it("shows finance sections as not available by default on a connection without finance tools", async () => {
    const read = provider({ jobs: [job("j1", NOW_S - H)] });
    const result = await run({ hours_back: 24 }, read, READONLY);
    expect(section(result, "new_invoices")).toMatchObject({ status: "not_available" });
    expect(section(result, "new_payments")).toMatchObject({ status: "not_available" });
    expect(result.summary).not.toHaveProperty("new_invoices");
    expect(read.mock.calls.some(([p]) => p.startsWith("v2/invoices") || p.startsWith("payments"))).toBe(false);
    expect(result.complete).toBe(true);
  });

  it("refuses an explicit finance section without finance tools before any read", async () => {
    const read = provider({});
    await expect(run({ hours_back: 24, sections: ["new_jobs", "new_payments"] }, read, READONLY)).rejects.toThrow(/new_payments need the finance tools.*readonly.*nothing was read/);
    expect(read).not.toHaveBeenCalled();
  });

  it("limit=0 gives counts only", async () => {
    const read = provider({ jobs: [job("j1", NOW_S - H), job("j2", NOW_S - 2 * H)] });
    const jobs = section(await run({ hours_back: 24, sections: ["new_jobs"], limit: 0 }, read), "new_jobs");
    expect(jobs).toMatchObject({ total: 2, listed: 0, has_more: true, items: [] });
  });

  it("reads an office-time since and an explicit until", async () => {
    const read = provider({ jobs: [job("in", Date.UTC(2026, 10, 10, 14) / 1000), job("before", Date.UTC(2026, 10, 10, 4) / 1000)] });
    const result = await run({ since: "2026-11-10", until: "2026-11-11T00:00", sections: ["new_jobs"] }, read);
    expect(result.window.since).toBe("2026-11-10 00:00 EST");
    expect(result.window.until).toBe("2026-11-11 00:00 EST");
    expect(section(result, "new_jobs").items.map((i) => i.jnid)).toEqual(["in"]);
  });

  it("enforces the window rules before any read", async () => {
    const read = provider({});
    await expect(run({ since: "2026-11-01" }, read)).rejects.toThrow(/longer than 7 days/);
    await expect(run({ since: "2026-11-11", until: "2026-11-13" }, read)).rejects.toThrow(/until is in the future/);
    await expect(run({ since: "2026-11-11", hours_back: 5 } as RecentActivityInput, read)).rejects.toThrow(/exactly one of since or hours_back/);
    await expect(run({} as RecentActivityInput, read)).rejects.toThrow(/exactly one of since or hours_back/);
    await expect(run({ since: "2026-11-12T12:00" }, read)).rejects.toThrow(/since must be before until/);
    await expect(run({ hours_back: 200 }, read)).rejects.toThrow(/hours_back/);
    await expect(run({ hours_back: 5, sections: ["new_jobs", "new_jobs"] }, read)).rejects.toThrow(/once/);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("received_emails", () => {
  const received = (subject: string, text: string, from = "Martin Hale (martin@example.com)") => `<b>${subject}</b>\n${text}\nEmail received from: ${from}`;
  const sent = (subject: string, text: string) => `<b>${subject}</b>\n${text}\nEmail sent to: Martin Hale (martin@example.com)`;
  const mail = (jnid: string, created: number, text: string, extra: Partial<Row> = {}) => activity(jnid, "Email", created, { id: `rec-${jnid}`, type: "email" }, {
    note: text, is_private: false, email_status: null,
    related: [{ id: "jobA", type: "job", name: "Job A", number: "1001" }, { id: "conA", type: "contact", name: "Client A" }, { id: `rec-${jnid}`, type: "email" }], ...extra,
  });

  it("lists received emails only, newest first, with sender, subject, excerpt and links", async () => {
    const read = provider({
      activities: [
        mail("e1", NOW_S - 2 * H, received("Re: gate", "The gate will be open from 8.")),
        mail("e2", NOW_S - 1 * H, received("Re: colors", "x".repeat(300)), { record_type_name: "email" }),
        mail("e3", NOW_S - 3 * H, sent("Your estimate", "Attached."), { email_status: "Opened" }),
        mail("e4", NOW_S - 4 * H, "Subject: Invoice\n\nSent To: martin@example.com\nText"),
        mail("e5", NOW_S - 100 * H, received("Old", "Too old")),
        note("n1", NOW_S - 2 * H, "A note"),
      ],
    });
    const result = await run({ hours_back: 24, sections: ["received_emails"] }, read);
    const emails = section(result, "received_emails");
    expect(result.complete).toBe(true);
    expect(result.summary).toEqual({ received_emails: 2 });
    expect(emails.items.map((i) => i.email_id)).toEqual(["e2", "e1"]);
    expect(emails.items[1]).toEqual({
      email_id: "e1", job: { id: "jobA", name: "Job A", number: "1001" }, contact: { id: "conA", name: "Client A", number: null },
      from: { name: "Martin Hale", email: "martin@example.com" }, subject: "Re: gate", received_at: "2026-11-12 08:00 EST",
      excerpt: "The gate will be open from 8.", text_truncated: false,
    });
    expect(emails.items[0]).toMatchObject({ excerpt: "x".repeat(200), text_truncated: true });
    expect(emails.warnings).toEqual([]);
    const filters = read.mock.calls.map(([p]) => JSON.parse(new URL(`https://x/${p}`).searchParams.get("filter")!).must as Clause[]);
    expect(filters).toEqual([[{ term: { record_type_name: "Email" } }, { term: { is_active: true } }, { range: { date_created: { gte: NOW_S - 24 * H, lt: NOW_S } } }]]);
  });

  it("flags an excerpt of an email JobNimbus cut, and leaves out private emails with a warning", async () => {
    const read = provider({ activities: [mail("e1", NOW_S - H, received("Long", "y".repeat(150) + " ".repeat(350))), mail("e2", NOW_S - H, received("Secret", "Hidden"), { is_private: true })] });
    const emails = section(await run({ hours_back: 24, sections: ["received_emails"] }, read), "received_emails");
    expect(emails.items).toHaveLength(1);
    expect(emails.items[0]).toMatchObject({ excerpt: "y".repeat(150), text_truncated: true });
    expect(emails.warnings).toEqual(["1 private email(s) were left out."]);
    expect(JSON.stringify(emails)).not.toContain("Hidden");
  });

  it("hides every unusual privacy mark, counts them, and shows only false, null or a missing mark", async () => {
    const hiddenMarks: unknown[] = [true, "true", "false", 1, 0, "", {}, []];
    const hidden = hiddenMarks.map((mark, index) => mail(
      `h${index}`, NOW_S - H - index,
      received(`Hidden subject ${index}`, `Hidden body ${index}`, `Hidden Sender ${index} (hidden-${index}@example.com)`),
      { is_private: mark },
    ));
    const shownFalse = mail("s-false", NOW_S - 20 * H, received("Shown false subject", "Shown false body", "Shown False (shown-false@example.com)"), { is_private: false });
    const shownNull = mail("s-null", NOW_S - 21 * H, received("Shown null subject", "Shown null body", "Shown Null (shown-null@example.com)"), { is_private: null });
    const { is_private: _absent, ...shownAbsent } = mail("s-absent", NOW_S - 22 * H, received("Shown absent subject", "Shown absent body", "Shown Absent (shown-absent@example.com)"));
    const read = provider({ activities: [...hidden, shownFalse, shownNull, shownAbsent] });
    const result = await run({ hours_back: 24, sections: ["received_emails"], limit: 20 }, read);
    const emails = section(result, "received_emails");
    expect(emails.items.map((item) => item.email_id)).toEqual(["s-false", "s-null", "s-absent"]);
    expect(emails.warnings).toEqual(["8 private email(s) were left out."]);
    expect(result.summary).toEqual({ received_emails: 3 });
    const dumped = JSON.stringify(result);
    for (let index = 0; index < hiddenMarks.length; index++) {
      expect(dumped).not.toContain(`Hidden body ${index}`);
      expect(dumped).not.toContain(`Hidden subject ${index}`);
      expect(dumped).not.toContain(`Hidden Sender ${index}`);
    }
  });

  it("lists an email in a format the server does not know, with a warning, never a silent gap", async () => {
    const read = provider({ activities: [mail("e1", NOW_S - H, "From: Martin Hale\nSubject: Leak again\n\nWater is coming in")] });
    const result = await run({ hours_back: 24, sections: ["received_emails"] }, read);
    const emails = section(result, "received_emails");
    expect(result.summary).toEqual({ received_emails: 1 });
    expect(emails.items).toEqual([{ email_id: "e1", job: { id: "jobA", name: "Job A", number: "1001" }, contact: { id: "conA", name: "Client A", number: null },
      format_unknown: true, from: null, subject: null, received_at: "2026-11-12 09:00 EST", excerpt: "From: Martin Hale\nSubject: Leak again\n\nWater is coming in", text_truncated: false }]);
    expect(emails.warnings.join(" ")).toMatch(/1 email\(s\) in a format this server does not know/);
  });

  it("re-checks every row locally when the provider ignores the filter", async () => {
    const read = provider({
      activities: [mail("e1", NOW_S - H, received("In", "In")), mail("e2", NOW_S - 50 * H, received("Old", "Old")), mail("e3", NOW_S - H, received("Gone", "Gone"), { is_active: false }), note("n1", NOW_S - H, "A note")],
    }, { honour: false });
    const emails = section(await run({ hours_back: 24, sections: ["received_emails"] }, read), "received_emails");
    expect(emails.items.map((i) => i.email_id)).toEqual(["e1"]);
    expect(emails.warnings.join(" ")).toMatch(/3 record\(s\) returned by JobNimbus did not match/);
  });

  it("keeps the limit, and a partial read gives no count", async () => {
    const many = Array.from({ length: 12 }, (_, i) => mail(`e${i}`, NOW_S - H - i, received(`S${i}`, `T${i}`)));
    const limited = section(await run({ hours_back: 24, sections: ["received_emails"], limit: 3 }, provider({ activities: many })), "received_emails");
    expect(limited).toMatchObject({ total: 12, listed: 3, has_more: true, complete: true });
    const partial = section(await run({ hours_back: 24, sections: ["received_emails"] }, provider({ activities: many }), FINANCE, 2), "received_emails");
    expect(partial).toMatchObject({ complete: false, total: null, has_more: true });
    expect(partial.warnings.join(" ")).toMatch(/only the newest 10 were read/);
  });

  it("a failed email read is an error in that section, never zero", async () => {
    const read = provider({ activities: [note("n1", NOW_S - H, "A note")] }, { fail: ["emails"] });
    const result = await run({ hours_back: 24, sections: ["new_notes", "received_emails"] }, read);
    expect(section(result, "received_emails")).toMatchObject({ status: "error", complete: false, total: null });
    expect(result.summary).toEqual({ new_notes: 1, received_emails: null });
    expect(result.complete).toBe(false);
    expect(result.warnings).toContain("received_emails could not be read; its count is unknown, not zero.");
  });

  it("is read by default on every connection, readonly included", async () => {
    const read = provider({ activities: [mail("e1", NOW_S - H, received("Hi", "Hi"))] });
    const result = await run({ hours_back: 24 }, read, READONLY);
    expect(section(result, "received_emails")).toMatchObject({ status: "ok", total: 1 });
  });
});

describe("private notes in recent activity", () => {
  const hiddenNote = (jnid: string, created: number, extra: Partial<Row> = {}) =>
    activity(jnid, "Note", created, { id: "jobA", type: "job", name: "Job A" }, {
      note: `Hidden body ${jnid}`, created_by_name: `Hidden Author ${jnid}`, ...extra,
    });

  it("leaves out a private note and a malformed mark, and shows false, null and missing", async () => {
    const rows = [
      hiddenNote("priv-true", NOW_S - H, { is_private: true }),
      hiddenNote("priv-mark", NOW_S - 2 * H, { is_private: "false" }),
      activity("s-false", "Note", NOW_S - 3 * H, { id: "jobA", type: "job", name: "Job A" }, { note: "Shown false body", is_private: false }),
      activity("s-null", "Note", NOW_S - 4 * H, { id: "jobA", type: "job", name: "Job A" }, { note: "Shown null body", is_private: null }),
      activity("s-absent", "Note", NOW_S - 5 * H, { id: "jobA", type: "job", name: "Job A" }, { note: "Shown absent body" }),
    ];
    const notes = section(await run({ hours_back: 24, sections: ["new_notes"], limit: 20 }, provider({ activities: rows })), "new_notes");
    expect(notes.items.map((item) => item.note_id)).toEqual(["s-false", "s-null", "s-absent"]);
    expect(notes.warnings).toEqual(["2 private note(s) were left out."]);
    expect(notes.total).toBe(3);
    expect(JSON.stringify(notes)).not.toMatch(/Hidden body|Hidden Author|priv-true|priv-mark/);
  });

  it("sets total to null when the scan is partial and a private note was left out", async () => {
    const rows = [
      hiddenNote("priv-true", NOW_S - H, { is_private: true }),
      activity("n-public", "Note", NOW_S - 2 * H, { id: "jobA", type: "job", name: "Job A" }, { note: "Public body" }),
    ];
    const notes = section(await run({ hours_back: 24, sections: ["new_notes"] }, provider({ activities: rows }, { count: { activities: 10 } })), "new_notes");
    expect(notes).toMatchObject({ complete: false, total: null });
    expect(notes.items.map((item) => item.note_id)).toEqual(["n-public"]);
  });
});
