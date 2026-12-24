import { z } from "zod";
import { OFFICE_TIME_ZONE } from "../business/profile.js";
import { JobNimbusApiError, safeJobNimbusErrorMessage } from "./errors.js";
import { matchOwners } from "./find-tasks.js";
import { officeDateTime } from "./office-time.js";
import { parseUserDirectory, type DirectoryUser } from "./user-directory.js";
import { key, SETTINGS_PATH, taskTypesOf } from "./settings.js";
import { createdRange, dateSchema, isRow, localDate, nameSchema, parseInput, scanAll, str, unix } from "./jobs-by-status.js";
import { scanStopWarning } from "./paging.js";

/**
 * Read-only schedule: scheduled work orders (installs) and dated tasks
 * (appointments, inspections) in a window of at most 31 days, by day and crew.
 *
 * Crew: the item's assigned users (owners), else its sales rep (the work
 * order's own, else the linked job's), else "unassigned".
 * The work order's subcontractors field is not read.
 *
 * Work orders are finance records; only schedule fields are requested and
 * shown, never amounts. Provider filters (date_start range, is_active,
 * is_completed, record_type_name) are re-checked locally on every row.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DAY = 86_400;
const DAY_MS = DAY * 1000;
export const MAX_SCHEDULE_DAYS = 31;
export const MAX_JOB_REP_READS = 20;
const MEMBERS_SHOWN = 10;
const MAX_CREW_GROUPS = 30;
const WORK_ORDER_FIELDS = "jnid,number,record_type_name,status_name,is_active,date_start,date_end,all_day,all_day_start_date,all_day_end_date,owners,sales_rep,related,date_created";
const TASK_FIELDS = "jnid,title,record_type_name,is_active,is_completed,date_start,date_end,all_day,all_day_start_date,all_day_end_date,owners,related,date_created";
const SECTIONS = ["work_orders", "tasks"] as const;
type Section = typeof SECTIONS[number];
type CrewSource = "owners" | "sales_rep" | "job_sales_rep" | "unassigned";
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export const scheduleSchema = z.object({
  from_date: dateSchema.optional().describe("First day (YYYY-MM-DD, office time); default today"),
  to_date: dateSchema.optional().describe("Last day, inclusive (YYYY-MM-DD); default from_date plus 6 days; at most 31 days in all"),
  include: z.array(z.enum(SECTIONS)).min(1).max(2).optional()
    .describe("What to include: work_orders (installs), tasks (appointments and other dated tasks); default both"),
  crew: nameSchema.optional()
    .describe("Only items whose crew includes this person: full or partial name (every word must appear) or user ID. Crew = assigned users, else the sales rep, else the job's sales rep"),
  task_type: nameSchema.optional().describe("Only tasks of this type as named in ops_reference (e.g. \"Appointment\"); case ignored. An unknown type returns the valid names"),
  include_completed: z.boolean().default(true).describe("Include completed tasks (default true); false keeps pending tasks only"),
  limit: z.number().int().min(0).max(100).default(50).describe("Items to list in this response (0 = counts only)"),
  from: z.number().int().min(0).max(3000).default(0).describe("Offset in the sorted item list; use next_from"),
}).strict().superRefine((input, context) => {
  if (input.from_date && input.to_date && input.from_date > input.to_date) {
    context.addIssue({ code: "custom", path: ["to_date"], message: "to_date is before from_date" });
  }
});

export type ScheduleInput = z.input<typeof scheduleSchema>;

const toUtcMs = (d: string) => { const [y, m, day] = d.split("-").map(Number) as [number, number, number]; return Date.UTC(y, m - 1, day); };
const addDays = (d: string, n: number) => new Date(toUtcMs(d) + n * DAY_MS).toISOString().slice(0, 10);
const dayDiff = (a: string, b: string) => Math.round((toUtcMs(b) - toUtcMs(a)) / DAY_MS);
const weekday = (d: string) => WEEKDAYS[new Date(toUtcMs(d)).getUTCDay()]!;

const ids = (list: unknown): string[] =>
  Array.isArray(list) ? [...new Set(list.filter(isRow).map((r) => r.id).filter((id): id is string => typeof id === "string" && ID.test(id)))] : [];

/** JobNimbus all-day dates are MM/DD/YYYY strings; returns YYYY-MM-DD or null. */
export function allDayDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim());
  if (!m) return null;
  const iso = `${m[3]}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== iso ? null : iso;
}

/** The calendar day an item is on: its all-day start date when all-day, else its scheduled start in office time. */
export function itemDay(row: Row): string | null {
  if (row.all_day === true) { const d = allDayDate(row.all_day_start_date); if (d) return d; }
  return localDate(row.date_start);
}

function itemEndDay(row: Row, start: string): string | null {
  const end = (row.all_day === true ? allDayDate(row.all_day_end_date) : null) ?? localDate(row.date_end);
  return end && end > start ? end : null;
}

function jobLink(row: Row) {
  const refs = Array.isArray(row.related) ? row.related.filter((r): r is Row => isRow(r) && r.type === "job" && typeof r.id === "string" && ID.test(r.id)) : [];
  const first = refs[0];
  return first ? { id: first.id as string, number: str(first.number, 32), name: str(first.name), ...(refs.length > 1 ? { more_linked: refs.length - 1 } : {}) } : null;
}

function contactLink(row: Row) {
  const refs = Array.isArray(row.related) ? row.related.filter((r): r is Row => isRow(r) && r.type === "contact" && typeof r.id === "string" && ID.test(r.id)) : [];
  const first = refs[0];
  return first ? { id: first.id as string, name: str(first.name) } : null;
}

const ownSalesRep = (row: Row): string | null => typeof row.sales_rep === "string" && ID.test(row.sales_rep) ? row.sales_rep : null;

interface Item { kind: "work_order" | "task"; row: Row; day: string; crew: { source: CrewSource; members: string[] } }

export async function schedule(input: ScheduleInput, maxPageSize: number, read: Read, now: () => number = () => Date.now()) {
  const options = parseInput(scheduleSchema, input);
  const warnings: string[] = [];
  const today = localDate(Math.floor(now() / 1000))!;
  const fromDate = options.from_date ?? today;
  const toDate = options.to_date ?? addDays(fromDate, 6);
  if (toDate < fromDate) throw new JobNimbusApiError("Invalid input: to_date is before from_date.");
  const days = dayDiff(fromDate, toDate) + 1;
  if (days > MAX_SCHEDULE_DAYS) {
    throw new JobNimbusApiError(`Invalid input: the range covers ${days} days; at most ${MAX_SCHEDULE_DAYS} days per call. Split it into smaller ranges.`);
  }
  let window: { gte?: number; lte?: number };
  try { window = createdRange(fromDate, toDate)!; } catch {
    throw new JobNimbusApiError("Invalid input: from_date or to_date is not a real calendar date.");
  }
  const wanted: Section[] = options.include ? [...new Set(options.include)] : [...SECTIONS];

  // 1. User directory: names every crew member and resolves the crew filter.
  let users: DirectoryUser[] | null = null;
  try { users = parseUserDirectory(await read("account/users")).users; } catch {
    if (options.crew) throw new JobNimbusApiError("The JobNimbus user directory could not be read, so the crew could not be resolved. Nothing was searched; retry.");
    warnings.push("The JobNimbus user directory could not be read; crew names are missing (IDs are shown).");
  }
  let crewMatched: DirectoryUser[] | null = null;
  if (options.crew) {
    crewMatched = matchOwners(users!, options.crew);
    if (!crewMatched.length) {
      const active = users!.filter((u) => u.is_active).map((u) => u.name ?? u.id);
      throw new JobNimbusApiError(`crew "${options.crew}" matched no JobNimbus user. Active users: ${active.join(", ") || "none found"}. Nothing was searched; retry with one of them or a user ID.`);
    }
    if (crewMatched.length > 1) warnings.push(`crew "${options.crew}" matched ${crewMatched.length} users (${crewMatched.map((u) => u.name ?? u.id).join(", ")}); items of all of them are included. Give the full name or user ID if only one was meant.`);
  }
  const byId = new Map((users ?? []).map((u) => [u.id, u]));
  const nameOf = (id: string) => byId.get(id)?.name ?? null;

  // 2. Task type checked against account settings.
  let taskType: string | null = null;
  if (options.task_type && wanted.includes("tasks")) {
    let settings: unknown;
    try { settings = await read(SETTINGS_PATH); } catch {
      throw new JobNimbusApiError("Account settings could not be read, so the task type could not be checked. Nothing was searched; retry.");
    }
    const types = taskTypesOf(settings);
    const found = types.find((t) => key(t.name) === key(options.task_type!));
    if (!found) throw new JobNimbusApiError(`task_type "${options.task_type}" is not a task type of this JobNimbus account. Task types: ${types.filter((t) => t.is_active).map((t) => t.name).join(", ") || "none found"}. Nothing was searched; retry with one of them.`);
    taskType = found.name;
  } else if (options.task_type) {
    warnings.push("task_type applies to tasks only; tasks were not included, so it was ignored.");
  }

  // 3. One bounded scan per section. The provider range is widened by a day on
  // each side because all-day dates are stored as a day, not an office time.
  const providerRange = { gte: window.gte! - DAY, lte: window.lte! + DAY };
  const inWindow = (row: Row) => { const d = itemDay(row); return d !== null && d >= fromDate && d <= toDate; };
  const sectionState: Record<Section, Row> = {
    work_orders: { status: "not_requested", complete: true, total: null },
    tasks: { status: "not_requested", complete: true, total: null },
  };
  const rows: Record<Section, Row[]> = { work_orders: [], tasks: [] };

  for (const section of wanted) {
    try {
      const must: Row[] = [{ term: { is_active: true } }, { range: { date_start: providerRange } }];
      if (section === "tasks" && !options.include_completed) must.push({ term: { is_completed: false } });
      if (section === "tasks" && taskType) must.push({ term: { record_type_name: taskType } });
      const scan = section === "work_orders"
        ? await scanAll("v2/workorders", WORK_ORDER_FIELDS, must, maxPageSize, read, "work order")
        : await scanAll("tasks", TASK_FIELDS, must, maxPageSize, read, "task");
      const label = section === "work_orders" ? "work orders" : "tasks";
      const scanWarning = scanStopWarning(scan.stopped, `More than ${scan.scanned_limit} ${label} match the range; only the first ${scan.scanned_limit} were checked. Use a shorter range.`, label);
      if (scanWarning) warnings.push(scanWarning);
      if (scan.duplicates) warnings.push(`JobNimbus returned some ${label} twice while paging; duplicates were counted once.`);
      const kept = scan.rows.filter((row) => {
        if (row.is_active !== true) return false;
        if (!inWindow(row)) return false;
        if (section === "tasks") {
          if (!options.include_completed && row.is_completed !== false) return false;
          if (taskType && (typeof row.record_type_name !== "string" || key(row.record_type_name) !== key(taskType))) return false;
        }
        return true;
      });
      rows[section] = kept;
      sectionState[section] = { status: "ok", complete: scan.complete, total: null };
    } catch (error) {
      sectionState[section] = { status: "error", complete: false, total: null, error: safeJobNimbusErrorMessage(error) };
      warnings.push(`The ${section === "work_orders" ? "work order" : "task"} section could not be read; it is not empty, it is unknown.`);
    }
  }
  if (wanted.every((s) => sectionState[s].status === "error")) {
    throw new JobNimbusApiError(`The schedule could not be read: ${wanted.map((s) => `${s}: ${String(sectionState[s].error)}`).join("; ")}`);
  }

  // 4. Crew: owners, else own sales rep, else the linked job's sales rep.
  const all: Item[] = [];
  const needJob = new Set<string>();
  for (const section of wanted) {
    for (const row of rows[section]) {
      if (!ids(row.owners).length && !ownSalesRep(row)) { const job = jobLink(row); if (job) needJob.add(job.id); }
    }
  }
  const jobReps = new Map<string, string | null>();
  const jobList = [...needJob];
  let jobFailures = 0;
  await Promise.all(jobList.slice(0, MAX_JOB_REP_READS).map(async (jobId) => {
    try {
      const job = await read(`jobs/${encodeURIComponent(jobId)}?${new URLSearchParams({ fields: "jnid,sales_rep" })}`);
      jobReps.set(jobId, isRow(job) ? ownSalesRep(job) : null);
    } catch { jobFailures += 1; }
  }));
  let crewUnknown = 0;
  if (jobList.length > MAX_JOB_REP_READS) {
    crewUnknown += jobList.length - MAX_JOB_REP_READS;
    warnings.push(`${jobList.length - MAX_JOB_REP_READS} job(s) beyond the first ${MAX_JOB_REP_READS} were not read for a sales rep; their items show crew unassigned (unknown). Use a shorter range.`);
  }
  if (jobFailures > 0) {
    crewUnknown += jobFailures;
    warnings.push(`${jobFailures} linked job(s) could not be read for a sales rep; their items show crew unassigned (unknown).`);
  }

  for (const section of wanted) {
    for (const row of rows[section]) {
      const owners = ids(row.owners);
      const rep = ownSalesRep(row);
      const jobId = jobLink(row)?.id;
      const jobRep = jobId ? jobReps.get(jobId) ?? null : null;
      const crew: Item["crew"] = owners.length ? { source: "owners", members: owners }
        : rep ? { source: "sales_rep", members: [rep] }
        : jobRep ? { source: "job_sales_rep", members: [jobRep] }
        : { source: "unassigned", members: [] };
      all.push({ kind: section === "work_orders" ? "work_order" : "task", row, day: itemDay(row)!, crew });
    }
  }

  // 5. Crew filter (local: the crew is computed, not a provider field).
  const crewIds = crewMatched ? new Set(crewMatched.map((u) => u.id)) : null;
  const list = crewIds ? all.filter((item) => item.crew.members.some((id) => crewIds.has(id))) : all;
  if (crewIds && crewUnknown > 0) warnings.push("Some crews could not be resolved, so the crew filter may have left out items of that person.");

  for (const section of wanted) {
    if (sectionState[section].status === "ok") {
      sectionState[section].total = list.filter((i) => i.kind === (section === "work_orders" ? "work_order" : "task")).length;
    }
  }

  // 6. Sort by day, then start time; counts by day and crew; page.
  list.sort((a, b) => a.day.localeCompare(b.day)
    || (a.row.all_day === true ? 0 : 1) - (b.row.all_day === true ? 0 : 1)
    || (unix(a.row.date_start) ?? 0) - (unix(b.row.date_start) ?? 0)
    || a.kind.localeCompare(b.kind) || String(a.row.jnid).localeCompare(String(b.row.jnid)));

  const byDay = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(fromDate, i);
    const items = list.filter((x) => x.day === date);
    byDay.push({ date, weekday: weekday(date), work_orders: items.filter((x) => x.kind === "work_order").length, tasks: items.filter((x) => x.kind === "task").length });
  }

  const crewGroups = new Map<string, { source: CrewSource; members: string[]; work_orders: number; tasks: number }>();
  for (const item of list) {
    const k = `${item.crew.source}:${[...item.crew.members].sort().join(",")}`;
    const g = crewGroups.get(k) ?? { source: item.crew.source, members: [...item.crew.members].sort(), work_orders: 0, tasks: 0 };
    if (item.kind === "work_order") g.work_orders += 1; else g.tasks += 1;
    crewGroups.set(k, g);
  }
  const groups = [...crewGroups.values()].sort((a, b) => (b.work_orders + b.tasks) - (a.work_orders + a.tasks)
    || a.source.localeCompare(b.source) || a.members.join(",").localeCompare(b.members.join(",")));
  if (groups.length > MAX_CREW_GROUPS) warnings.push(`${groups.length} crews; by_crew shows the ${MAX_CREW_GROUPS} largest.`);
  const byCrew = groups.slice(0, MAX_CREW_GROUPS).map((g) => ({
    source: g.source,
    members: g.members.slice(0, MEMBERS_SHOWN).map((id) => ({ id, name: nameOf(id) })),
    work_orders: g.work_orders, tasks: g.tasks,
  }));

  const pageItems = list.slice(options.from, options.from + options.limit);
  const hasMore = options.limit > 0 && options.from + pageItems.length < list.length;
  const pageDays: { date: string; weekday: string; items: Row[] }[] = [];
  for (const item of pageItems) {
    let day = pageDays[pageDays.length - 1];
    if (!day || day.date !== item.day) { day = { date: item.day, weekday: weekday(item.day), items: [] }; pageDays.push(day); }
    const row = item.row;
    const endDay = itemEndDay(row, item.day);
    day.items.push({
      kind: item.kind,
      jnid: row.jnid as string,
      ...(item.kind === "work_order" ? { number: str(row.number, 32) } : { title: str(row.title, 512) }),
      type: str(row.record_type_name, 128),
      ...(item.kind === "work_order" ? { status: str(row.status_name, 128) } : { completed: row.is_completed === true }),
      ...(row.all_day === true ? { all_day: true, ...(endDay ? { last_day: endDay } : {}) } : { start: officeDateTime(row.date_start), end: officeDateTime(row.date_end) }),
      crew: {
        source: item.crew.source,
        members: item.crew.members.slice(0, MEMBERS_SHOWN).map((id) => ({ id, name: nameOf(id) })),
        ...(item.crew.members.length > MEMBERS_SHOWN ? { more_members: item.crew.members.length - MEMBERS_SHOWN } : {}),
      },
      job: jobLink(row),
      contact: contactLink(row),
    });
  }

  const complete = wanted.every((s) => sectionState[s].status === "ok" && sectionState[s].complete === true) && crewUnknown === 0;
  return {
    range: { from_date: fromDate, to_date: toDate, days },
    today,
    filters: {
      include: wanted,
      crew: options.crew ?? null,
      task_type: taskType,
      include_completed: options.include_completed,
    },
    crew_matched: crewMatched ? crewMatched.map((u) => ({ id: u.id, name: u.name, is_active: u.is_active })) : null,
    how_counted: `Active work orders and tasks whose scheduled day is in the range (office time, ${OFFICE_TIME_ZONE}); all-day items use their all-day start date. Items are listed on their first day only. Crew = the item's assigned users, else its sales rep, else the linked job's sales rep, else unassigned. Work orders show schedule fields only, never amounts.`,
    sections: sectionState,
    total_items: list.length,
    by_day: byDay,
    by_crew: byCrew,
    complete,
    returned: pageItems.length,
    from: options.from,
    next_from: hasMore ? options.from + pageItems.length : null,
    days: pageDays,
    warnings,
  };
}
