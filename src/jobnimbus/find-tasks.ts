import { z } from "zod";
import { OFFICE_TIME_ZONE } from "../business/profile.js";
import { JobNimbusApiError } from "./errors.js";
import { cutoffToUnix } from "./operational-reads.js";
import { itemDay, itemEndDay } from "./item-day.js";
import { allDayDate, officeDateTime } from "./office-time.js";
import { parseUserDirectory, type DirectoryUser } from "./user-directory.js";
import { key, SETTINGS_PATH, taskTypesOf } from "./settings.js";
import { createdRange, dateSchema, inRange, isRow, localDate, nameSchema, parseInput, scanAll, str, unix } from "./jobs-by-status.js";
import { scanStopWarning } from "./paging.js";

/**
 * Read-only search over JobNimbus tasks by owner, scheduled start window,
 * completion, overdue, task type and linked job.
 *
 * Provider filters (all supported by GET /tasks): is_active,
 * is_completed, owners.id, a date_start range, record_type_name and
 * related.id. Every row is re-checked locally against the same criteria.
 * "Overdue" means a pending task whose scheduled start day (office time) is
 * before today; JobNimbus tasks carry no completion deadline.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DAY = 86_400;
const DAY_MS = DAY * 1000;
const TASK_FIELDS = "jnid,title,record_type_name,is_active,is_completed,date_start,date_end,all_day,all_day_start_date,all_day_end_date,owners,related,date_created";
const OWNERS_SHOWN = 10;

export const findTasksSchema = z.object({
  owner: nameSchema.optional()
    .describe("Task owner: full or partial name (e.g. \"Jordan\") or user ID. Every word must appear in the name; several matching users are all included and listed in owners_matched"),
  from_date: dateSchema.optional().describe("Only tasks whose scheduled start is on or after this date (YYYY-MM-DD, office time)"),
  to_date: dateSchema.optional().describe("Only tasks whose scheduled start is on or before this date (YYYY-MM-DD, inclusive)"),
  status: z.enum(["pending", "completed", "all"]).default("pending")
    .describe("pending = not completed (default); completed; all"),
  overdue_only: z.boolean().default(false)
    .describe("Only pending tasks whose scheduled start day is before today (office time). Not allowed with status=completed"),
  task_type: nameSchema.optional().describe("Task type as named in ops_reference (e.g. \"Appointment\"); case ignored. An unknown type returns the valid names"),
  job_id: z.string().regex(ID).optional().describe("Only tasks linked to this exact job jnid (from jobnimbus_search_jobs)"),
  limit: z.number().int().min(0).max(100).default(25).describe("Tasks to list in this response (0 = counts only)"),
  from: z.number().int().min(0).max(3000).default(0).describe("Offset in the sorted task list; use next_from"),
}).strict().superRefine((input, context) => {
  if (input.from_date && input.to_date && input.from_date > input.to_date) {
    context.addIssue({ code: "custom", path: ["to_date"], message: "to_date is before from_date" });
  }
  if (input.overdue_only && input.status === "completed") {
    context.addIssue({ code: "custom", path: ["overdue_only"], message: "overdue_only applies to pending tasks; do not combine it with status=completed" });
  }
});

export type FindTasksInput = z.input<typeof findTasksSchema>;

/** Users whose ID equals `wanted`, else whose name contains every word of it (case and punctuation ignored). */
export function matchOwners(users: DirectoryUser[], wanted: string): DirectoryUser[] {
  const exact = users.filter((u) => u.id === wanted.trim());
  if (exact.length) return exact;
  const words = wanted.split(/\s+/).map(key).filter(Boolean);
  if (!words.length) return [];
  return users.filter((u) => { const name = u.name ? key(u.name) : ""; return name !== "" && words.every((w) => name.includes(w)); });
}

/** Whole calendar days from YYYY-MM-DD `a` to `b`. */
function dayDiff(a: string, b: string): number {
  const ms = (d: string) => { const [y, m, day] = d.split("-").map(Number) as [number, number, number]; return Date.UTC(y, m - 1, day); };
  return Math.round((ms(b) - ms(a)) / DAY_MS);
}

/** Start and end as shown: plain days when JobNimbus gives the all-day date, office times otherwise. */
function taskTimes(row: Row): { start: string | null; end: string | null } {
  const day = row.all_day === true ? allDayDate(row.all_day_start_date) : null;
  return day ? { start: day, end: itemEndDay(row, day) } : { start: officeDateTime(row.date_start), end: officeDateTime(row.date_end) };
}

const ids = (list: unknown): string[] => (Array.isArray(list) ? list.filter(isRow).map((r) => r.id).filter((id): id is string => typeof id === "string" && ID.test(id)) : []);

export async function findTasks(input: FindTasksInput, maxPageSize: number, read: Read, now: () => number = () => Date.now()) {
  const options = parseInput(findTasksSchema, input);
  const warnings: string[] = [];
  const today = localDate(Math.floor(now() / 1000))!;

  // 1. User directory: resolves the owner and names every owner in the answer.
  let users: DirectoryUser[] | null = null;
  try { users = parseUserDirectory(await read("account/users")).users; } catch {
    // A name and a user ID look alike; without the directory neither can be verified.
    if (options.owner) throw new JobNimbusApiError("The JobNimbus user directory could not be read, so the owner could not be resolved. Nothing was searched; retry.");
    warnings.push("The JobNimbus user directory could not be read; owner names are missing (IDs are shown).");
  }
  let owners: DirectoryUser[] | null = null;
  if (options.owner) {
    owners = matchOwners(users!, options.owner);
    if (!owners.length) {
      const active = users!.filter((u) => u.is_active).map((u) => u.name ?? u.id);
      throw new JobNimbusApiError(`owner "${options.owner}" matched no JobNimbus user. Active users: ${active.join(", ") || "none found"}. Nothing was searched; retry with one of them or a user ID.`);
    }
    if (owners.length > 1) warnings.push(`owner "${options.owner}" matched ${owners.length} users (${owners.map((u) => u.name ?? u.id).join(", ")}); tasks of all of them are included. Give the full name or user ID if only one was meant.`);
  }
  const byId = new Map((users ?? []).map((u) => [u.id, u]));

  // 2. Task type checked against account settings (inactive types allowed: old tasks keep them).
  let taskType: string | null = null;
  if (options.task_type) {
    let settings: unknown;
    try { settings = await read(SETTINGS_PATH); } catch {
      throw new JobNimbusApiError("Account settings could not be read, so the task type could not be checked. Nothing was searched; retry.");
    }
    const types = taskTypesOf(settings);
    const found = types.find((t) => key(t.name) === key(options.task_type!));
    if (!found) throw new JobNimbusApiError(`task_type "${options.task_type}" is not a task type of this JobNimbus account. Task types: ${types.filter((t) => t.is_active).map((t) => t.name).join(", ") || "none found"}. Nothing was searched; retry with one of them.`);
    taskType = found.name;
  }

  // 3. Provider filters, then a bounded scan.
  const window = createdRange(options.from_date, options.to_date);
  const startOfToday = cutoffToUnix(today);
  const range: { gte?: number; lte?: number } | null = options.overdue_only
    ? { gte: Math.max(1, window?.gte ?? 1), lte: Math.min(startOfToday - 1, window?.lte ?? Infinity) }
    : window;
  // All-day tasks are stored at midnight UTC, the evening before in office time,
  // so JobNimbus is asked for one more day at the start; the exact day is checked below.
  const providerRange = range && { ...range, ...(range.gte !== undefined ? { gte: Math.max(1, range.gte - DAY) } : {}) };
  const inDays = (row: Row) => {
    const day = itemDay(row);
    return day !== null && (!options.from_date || day >= options.from_date) && (!options.to_date || day <= options.to_date) &&
      (!options.overdue_only || day < today);
  };
  const pendingOnly = options.status === "pending" || options.overdue_only;
  const must: Row[] = [{ term: { is_active: true } }];
  if (pendingOnly) must.push({ term: { is_completed: false } });
  else if (options.status === "completed") must.push({ term: { is_completed: true } });
  if (owners) must.push({ terms: { "owners.id": owners.map((u) => u.id) } });
  if (range) must.push({ range: { date_start: providerRange } });
  if (taskType) must.push({ term: { record_type_name: taskType } });
  if (options.job_id) must.push({ term: { "related.id": options.job_id } });
  const emptyWindow = range && range.gte !== undefined && range.lte !== undefined && range.gte > range.lte;
  const scan = emptyWindow
    ? { rows: [] as Row[], complete: true, duplicates: false, scanned_limit: 0, stopped: null }
    : await scanAll("tasks", TASK_FIELDS, must, maxPageSize, read, "task");
  const scanWarning = scanStopWarning(scan.stopped, `More than ${scan.scanned_limit} tasks match the provider filters; counts cover only the first ${scan.scanned_limit} by creation date. Narrow with owner, dates, task_type or job_id.`, "tasks");
  if (scanWarning) warnings.push(scanWarning);
  if (scan.duplicates) warnings.push("JobNimbus returned some tasks twice while paging; duplicates were counted once.");

  // 4. Local re-check of every row.
  const ownerIds = owners ? new Set(owners.map((u) => u.id)) : null;
  const matching = scan.rows.filter((row) => {
    // Rows of the extra day are expected; anything else out of range is not.
    if (range && !inRange(row.date_start, providerRange)) return false;
    if (row.is_active !== true) return false;
    if (pendingOnly && row.is_completed !== false) return false;
    if (options.status === "completed" && row.is_completed !== true) return false;
    if (ownerIds && !ids(row.owners).some((id) => ownerIds.has(id))) return false;
    if (taskType && (typeof row.record_type_name !== "string" || key(row.record_type_name) !== key(taskType))) return false;
    if (options.job_id && !ids(row.related).includes(options.job_id)) return false;
    return true;
  });
  const dropped = scan.rows.length - matching.length;
  if (dropped > 0) warnings.push(`${dropped} task(s) returned by JobNimbus did not match the filters and were left out.`);
  const list = range ? matching.filter(inDays) : matching;

  const daysOverdue = (row: Row): number | null => {
    if (row.is_completed !== false) return null;
    const start = itemDay(row);
    if (!start) return null;
    const days = dayDiff(start, today);
    return days > 0 ? days : null;
  };

  // 5. Sort by day, then scheduled start (no start last), counts and page.
  const sortDay = (row: Row) => itemDay(row) ?? "9999-12-31";
  list.sort((a, b) => sortDay(a).localeCompare(sortDay(b)) || (unix(a.date_start) ?? Infinity) - (unix(b.date_start) ?? Infinity) || String(a.jnid).localeCompare(String(b.jnid)));
  const ownerCounts = new Map<string, number>();
  for (const row of list) for (const id of new Set(ids(row.owners))) ownerCounts.set(id, (ownerCounts.get(id) ?? 0) + 1);
  const byOwner = [...ownerCounts.entries()].map(([id, count]) => ({ id, name: byId.get(id)?.name ?? null, count }))
    .sort((a, b) => b.count - a.count || (a.name ?? a.id).localeCompare(b.name ?? b.id)).slice(0, 25);
  const typeCounts = new Map<string, number>();
  for (const row of list) { const t = str(row.record_type_name, 128) ?? "(none)"; typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1); }
  const byType = [...typeCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([type, count]) => ({ type, count }));
  const pageRows = list.slice(options.from, options.from + options.limit);
  const hasMore = options.limit > 0 && options.from + pageRows.length < list.length;

  const link = (row: Row, type: "job" | "contact") => {
    const refs = Array.isArray(row.related) ? row.related.filter((r): r is Row => isRow(r) && r.type === type && typeof r.id === "string" && ID.test(r.id)) : [];
    const first = refs[0];
    if (!first) return null;
    return { id: first.id as string, ...(type === "job" ? { number: str(first.number, 32) } : {}), name: str(first.name), ...(refs.length > 1 ? { more_linked: refs.length - 1 } : {}) };
  };

  return {
    filters: {
      owner: options.owner ?? null,
      from_date: options.from_date ?? null,
      to_date: options.to_date ?? null,
      status: options.status,
      overdue_only: options.overdue_only,
      task_type: taskType,
      job_id: options.job_id ?? null,
    },
    owners_matched: owners ? owners.map((u) => ({ id: u.id, name: u.name, is_active: u.is_active })) : null,
    today,
    how_counted: `Active tasks (not deleted) matching every filter. Dates are the scheduled start in office time (${OFFICE_TIME_ZONE}); JobNimbus tasks have no completion deadline, so overdue means a pending task whose start day is before today.`,
    total_tasks: list.length,
    overdue_tasks: list.filter((row) => daysOverdue(row) !== null).length,
    by_owner: byOwner,
    by_type: byType,
    complete: scan.complete,
    returned: pageRows.length,
    from: options.from,
    next_from: hasMore ? options.from + pageRows.length : null,
    tasks: pageRows.map((row) => {
      const taskOwners = ids(row.owners);
      return {
        jnid: row.jnid as string,
        title: str(row.title, 512),
        type: str(row.record_type_name, 128),
        ...taskTimes(row),
        ...(row.all_day === true ? { all_day: true } : {}),
        completed: row.is_completed === true,
        days_overdue: daysOverdue(row),
        owners: taskOwners.slice(0, OWNERS_SHOWN).map((id) => ({ id, name: byId.get(id)?.name ?? null })),
        ...(taskOwners.length > OWNERS_SHOWN ? { more_owners: taskOwners.length - OWNERS_SHOWN } : {}),
        job: link(row, "job"),
        contact: link(row, "contact"),
      };
    }),
    warnings,
  };
}
