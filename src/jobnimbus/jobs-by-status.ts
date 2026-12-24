import { z } from "zod";
import { JobNimbusApiError } from "./errors.js";
import { cutoffToUnix } from "./operational-reads.js";
import { BUSINESS_PROFILE, OFFICE_TIME_ZONE } from "../business/profile.js";
import { findStatus, key, workflowsOf, type Status, type Workflow } from "./settings.js";
import {
  effectiveJobSource, leadSourceLabel, leadSourceMatches, matchLeadSourceNames, ownLeadSource, primaryContactId, resolveContactSources,
  type LeadSource, type LeadSourceFilter,
} from "./lead-source.js";
import { statusCategory } from "../business/rules.js";
import { scanEnd, scanStopWarning, type ScanStop } from "./paging.js";

export { findStatus, key, workflowsOf, type Status, type Workflow };

/**
 * Read-only count and list of active jobs by workflow (record type), status,
 * creation date, sales rep and time in the current status.
 *
 * Statuses can be an explicit list or an inclusive range by the workflow's
 * status order from /account/settings (e.g. from the signed status to a later
 * one). Provider filters use only status_name terms, a
 * date_created range and (not_updated_since) a date_updated range, re-checked
 * locally; workflow, sales rep and days in status are checked
 * locally on every row, because the same status name can exist in several
 * workflows.
 *
 * Every job carries its lead source (the job's own, else its primary
 * contact's, read in batches within the call's request budget); the optional
 * `lead_source` filter matches that effective source locally, after every
 * other filter, with names checked against settings before any job is read.
 *
 * Optional `include_value` (finance profile only) adds pipeline value from the
 * job's own estimate fields: the approved estimate total when present,
 * otherwise the latest estimate (not signed). JobNimbus stores 0 when a job has
 * neither, so a value of 0 or below is read as "no value" and counted in
 * jobs_without_value, never summed as $0.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TEXT = /^[^\u0000-\u001f\u007f]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const SCAN_PAGE = 100;
export const MAX_SCAN_PAGES = 30;
const DAY = 86_400;
const JOB_FIELDS = "jnid,number,name,is_active,record_type,record_type_name,status,status_name,date_created,date_status_change,date_updated,primary,sales_rep,sales_rep_name,address_line1,city,source,source_name";
const MAX_WORKFLOW_STATUS_GROUPS = 50;
export const LEAD_SOURCE_NOTE = "lead_source.from says whether the source is the job's own (job) or its primary contact's (contact); none = no source; unresolved = the contact could not be read.";
const VALUE_FIELDS = "approved_estimate_total,last_estimate";
const MAX_VALUE_GROUPS = 50;
export const HOW_VALUED = "value is the job's approved estimate total (value_source approved_estimate) when it has one; otherwise its latest estimate (last_estimate), which is not signed or approved and must not be reported as a signed amount. Jobs with neither have value null and are counted in jobs_without_value, never as $0. Totals sum these values; approved_estimate and last_estimate are also summed apart. This is estimate value, not invoiced or collected money.";

export const nameSchema = z.string().trim().min(1).max(128).regex(TEXT);
export const dateSchema = z.string().trim().regex(DATE, "Use YYYY-MM-DD");

export const jobsByStatusSchema = z.object({
  workflow: nameSchema.optional()
    .describe("Job workflow (record type) name, e.g. \"Service Plan\", \"Retail\", \"Insurance\", \"Service\"; omit to search all workflows (then give created_from or created_to)"),
  from_status: nameSchema.optional()
    .describe(`First status of an inclusive range in the workflow's order, e.g. "${BUSINESS_PROFILE.reports.signedStatus}" (needs workflow)`),
  to_status: nameSchema.optional()
    .describe("Last status of the inclusive range, e.g. \"3rd Visit Complete\" (needs workflow)"),
  statuses: z.array(nameSchema).min(1).max(30).optional()
    .describe("Exact statuses to include instead of a range (needs workflow); omit statuses and range to include every status"),
  created_from: dateSchema.optional().describe("Only jobs created on or after this date (YYYY-MM-DD, office time)"),
  created_to: dateSchema.optional().describe("Only jobs created on or before this date (YYYY-MM-DD, inclusive)"),
  sales_rep: nameSchema.optional()
    .describe("Only jobs of this sales rep: full or partial name (e.g. \"Jordan\") or user ID from jobnimbus_get_users"),
  min_days_in_status: z.number().int().min(0).max(3650).optional()
    .describe("Only jobs that have been in their current status at least this many days (stuck jobs)"),
  max_days_in_status: z.number().int().min(0).max(3650).optional()
    .describe("Only jobs that moved into their current status at most this many days ago"),
  not_updated_since: dateSchema.optional()
    .describe("Only jobs whose job record was last updated before this date (YYYY-MM-DD, office time). The record's update date does not cover every note or task on the job"),
  sort: z.enum(["status", "days_in_status", "created", "updated", "least_recently_updated"]).optional()
    .describe("status = workflow order (default with a workflow); days_in_status = longest in status first; created = newest first (default without a workflow); updated = most recently updated first; least_recently_updated = oldest update first"),
  limit: z.number().int().min(0).max(100).default(25)
    .describe("Jobs to list in this response (0 = counts only)"),
  from: z.number().int().min(0).max(3000).default(0).describe("Offset in the sorted job list; use next_from"),
  include_value: z.boolean().optional()
    .describe("Add pipeline value per job (approved estimate, else latest estimate) and value sums by status, workflow and sales rep. Finance profile only"),
  lead_source: z.array(nameSchema).min(1).max(10).optional()
    .describe("Only jobs whose lead source (the job's own, else its primary contact's) is one of these names from ops_reference, e.g. [\"Website\"]; \"(none)\" = no source. Unknown names return the valid ones"),
}).strict().superRefine((input, context) => {
  if (input.statuses && (input.from_status || input.to_status)) {
    context.addIssue({ code: "custom", path: ["statuses"], message: "Use either statuses or from_status/to_status, not both" });
  }
  if (!input.workflow && (input.statuses || input.from_status || input.to_status)) {
    context.addIssue({ code: "custom", path: ["workflow"], message: "Statuses need a workflow, because status order and names belong to a workflow" });
  }
  if (!input.workflow && !input.created_from && !input.created_to && !input.not_updated_since) {
    context.addIssue({ code: "custom", path: ["workflow"], message: "Give a workflow, a creation date range (created_from / created_to) or not_updated_since to search all workflows" });
  }
  if (input.created_from && input.created_to && input.created_from > input.created_to) {
    context.addIssue({ code: "custom", path: ["created_to"], message: "created_to is before created_from" });
  }
  if (input.min_days_in_status !== undefined && input.max_days_in_status !== undefined && input.min_days_in_status > input.max_days_in_status) {
    context.addIssue({ code: "custom", path: ["max_days_in_status"], message: "max_days_in_status is below min_days_in_status" });
  }
});

export type JobsByStatusInput = z.input<typeof jobsByStatusSchema>;

export const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
export const str = (value: unknown, max = 256): string | null =>
  typeof value === "string" && value !== "" ? value.slice(0, max) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
export const unix = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 946_684_800 && value < 4_102_444_800 ? value : null;
export const localDate = (value: unknown) => {
  const n = unix(value);
  return n === null ? null
    : new Intl.DateTimeFormat("en-CA", { timeZone: OFFICE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(n * 1000));
};

/** Inclusive YYYY-MM-DD range in office time → Unix seconds bounds. */
export function createdRange(fromDate?: string, toDate?: string): { gte?: number; lte?: number } | null {
  if (!fromDate && !toDate) return null;
  const range: { gte?: number; lte?: number } = {};
  if (fromDate) range.gte = cutoffToUnix(fromDate);
  if (toDate) {
    cutoffToUnix(toDate); // rejects dates that do not exist
    const [y, m, d] = toDate.split("-").map(Number) as [number, number, number];
    const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    range.lte = cutoffToUnix(next) - 1;
  }
  return range;
}

export function inRange(value: unknown, range: { gte?: number; lte?: number } | null): boolean {
  if (!range) return true;
  const t = unix(value);
  return t !== null && (range.gte === undefined || t >= range.gte) && (range.lte === undefined || t <= range.lte);
}

/** Sales rep filter: exact user ID, or every word of the given name inside the rep name. */
export function salesRepMatcher(wanted: string | undefined): ((row: Row) => boolean) | null {
  if (!wanted) return null;
  const words = wanted.split(/\s+/).map(key).filter(Boolean);
  return (row) => {
    if (typeof row.sales_rep === "string" && row.sales_rep === wanted.trim()) return true;
    const name = typeof row.sales_rep_name === "string" ? key(row.sales_rep_name) : "";
    return name !== "" && words.length > 0 && words.every((word) => name.includes(word));
  };
}

export function readPage(value: unknown, size: number, label: string): { rows: Row[]; total: number | null } {
  if (!isRow(value) || !Array.isArray(value.results) || value.results.length > size ||
      !value.results.every((row) => isRow(row) && typeof row.jnid === "string" && ID.test(row.jnid))) {
    throw new JobNimbusApiError(`JobNimbus returned an invalid ${label} page.`);
  }
  return { rows: value.results as Row[], total: typeof value.count === "number" && Number.isSafeInteger(value.count) ? value.count : null };
}

/**
 * Pages a filtered list by creation date (oldest first by default, stable
 * while paging) up to MAX_SCAN_PAGES. `sortDirection: "desc"` scans the
 * newest records first, so a capped scan leaves out the oldest ones.
 */
export async function scanAll(
  resource: string, fields: string, must: Row[], maxPageSize: number, read: Read, label: string,
  should?: Row[], sortDirection: "asc" | "desc" = "asc",
) {
  const size = Math.min(SCAN_PAGE, maxPageSize);
  const rows = new Map<string, Row>();
  let duplicates = false;
  const ends = scanEnd(size);
  for (let pageIndex = 0; pageIndex < MAX_SCAN_PAGES; pageIndex++) {
    const from = pageIndex * size;
    const query = new URLSearchParams({
      size: String(size), from: String(from), fields, sort_field: "date_created", sort_direction: sortDirection,
      filter: JSON.stringify(should?.length ? { must, should, minimum_should_match: 1 } : { must }),
    });
    const page = readPage(await read(`${resource}?${query}`), size, label);
    for (const row of page.rows) {
      if (rows.has(row.jnid as string)) duplicates = true;
      rows.set(row.jnid as string, row);
    }
    const end = ends(from, page.rows.length, page.total);
    if (end === "complete") {
      return { rows: [...rows.values()], complete: true, duplicates, scanned_limit: size * MAX_SCAN_PAGES, stopped: null as ScanStop | null };
    }
    if (end === "cut_page") {
      return { rows: [...rows.values()], complete: false, duplicates, scanned_limit: size * MAX_SCAN_PAGES, stopped: "cut_page" as const };
    }
  }
  return { rows: [...rows.values()], complete: false, duplicates, scanned_limit: size * MAX_SCAN_PAGES, stopped: "page_limit" as const };
}

export function countBy(rows: Row[], field: string, top = 25) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const name = str(row[field], 128) ?? "(none)";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, top).map(([name, count]) => ({ name, count }));
}

export function parseInput<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new JobNimbusApiError(`Invalid input: ${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "check the fields"}.`);
  }
  return parsed.data;
}

export type ValueSource = "approved_estimate" | "last_estimate" | "none";

/** Positive finite amount, else null (JobNimbus stores 0 for "no estimate"). */
const amount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
const cents = (value: number) => Math.round(value * 100) / 100;

/** Pipeline value of one job: approved estimate first, latest estimate second, never a fallback zero. */
export function jobValue(row: Row): { value: number | null; value_source: ValueSource } {
  const approved = amount(row.approved_estimate_total);
  if (approved !== null) return { value: cents(approved), value_source: "approved_estimate" };
  const last = amount(row.last_estimate);
  if (last !== null) return { value: cents(last), value_source: "last_estimate" };
  return { value: null, value_source: "none" };
}

interface ValueGroup { jobs: number; value: number; approved_estimate: number; last_estimate: number; jobs_without_value: number }

function sumValues(rows: Row[], group: (row: Row) => string | null) {
  const groups = new Map<string, ValueGroup>();
  for (const row of rows) {
    const name = group(row) ?? "(none)";
    const g = groups.get(name) ?? { jobs: 0, value: 0, approved_estimate: 0, last_estimate: 0, jobs_without_value: 0 };
    const { value, value_source } = jobValue(row);
    g.jobs += 1;
    if (value === null) g.jobs_without_value += 1;
    else {
      g.value += value;
      if (value_source === "approved_estimate") g.approved_estimate += value;
      else g.last_estimate += value;
    }
    groups.set(name, g);
  }
  return [...groups.entries()].map(([name, g]) => ({
    name, jobs: g.jobs, value: cents(g.value), approved_estimate: cents(g.approved_estimate), last_estimate: cents(g.last_estimate), jobs_without_value: g.jobs_without_value,
  }));
}

/** Who may see amounts: the finance tools must be in the connection's tool list. */
export interface ValueAccess { allowed: boolean; profile: string }

export async function jobsByStatus(input: JobsByStatusInput, maxPageSize: number, read: Read, now: () => number = () => Date.now(),
  valueAccess: ValueAccess = { allowed: false, profile: "unknown" }) {
  const options = parseInput(jobsByStatusSchema, input);
  if (options.include_value && !valueAccess.allowed) {
    throw new JobNimbusApiError(`include_value needs the finance tools, which this connection's ${valueAccess.profile} profile does not have. Remove include_value; nothing was read.`);
  }
  const today = Math.floor(now() / 1000);
  const warnings: string[] = [];

  // 1. Lead source names (checked before any job is read), workflow and its ordered statuses.
  let settings: unknown;
  const loadSettings = async () => (settings ??= await read("account/settings"));
  const sourceFilter: LeadSourceFilter | null = options.lead_source ? matchLeadSourceNames(await loadSettings(), options.lead_source) : null;
  let workflow: Workflow | undefined;
  let selected: Status[] | null = null;
  if (options.workflow) {
    const workflows = workflowsOf(await loadSettings(), "job");
    const found = workflows.find((w) => key(w.name) === key(options.workflow!));
    if (!found) {
      throw new JobNimbusApiError(`"${options.workflow}" is not a job workflow. Job workflows: ${workflows.map((w) => w.name).join(", ") || "none found"}.`);
    }
    if (!found.statuses.length) throw new JobNimbusApiError(`The "${found.name}" workflow has no statuses in account settings.`);
    workflow = found;
    if (options.statuses) {
      const indexes = [...new Set(options.statuses.map((s) => findStatus(found, s, "Status")))].sort((a, b) => a - b);
      selected = indexes.map((i) => found.statuses[i]!);
    } else {
      const start = options.from_status ? findStatus(found, options.from_status, "from_status") : 0;
      const end = options.to_status ? findStatus(found, options.to_status, "to_status") : found.statuses.length - 1;
      if (start > end) {
        throw new JobNimbusApiError(`from_status "${found.statuses[start]!.name}" comes after to_status "${found.statuses[end]!.name}" in the "${found.name}" workflow. Its statuses in order: ${found.statuses.map((s) => s.name).join(", ")}.`);
      }
      selected = found.statuses.slice(start, end + 1);
    }
  }
  const selectedOrder = new Map((selected ?? []).map((s, i) => [key(s.name), i]));
  const created = createdRange(options.created_from, options.created_to);

  // Start of the given day in office time; a job updated on or after it is not listed.
  const updatedBefore = options.not_updated_since ? createdRange(options.not_updated_since)?.gte : undefined;

  // 2. Active jobs matching the provider-side filters.
  const must: Row[] = [{ term: { is_active: true } }];
  if (selected) must.push({ terms: { status_name: selected.map((s) => s.name) } });
  if (created) must.push({ range: { date_created: created } });
  if (updatedBefore !== undefined) must.push({ range: { date_updated: { gte: 1, lte: updatedBefore - 1 } } });
  const scan = await scanAll("jobs", options.include_value ? `${JOB_FIELDS},${VALUE_FIELDS}` : JOB_FIELDS, must, maxPageSize, read, "job");
  const scanWarning = scanStopWarning(scan.stopped, `More than ${scan.scanned_limit} active jobs match the status names/dates across all workflows; counts cover only the oldest ${scan.scanned_limit}. Narrow the statuses or dates.`, "jobs");
  if (scanWarning) warnings.push(scanWarning);
  if (scan.duplicates) warnings.push("JobNimbus returned some jobs twice while paging; duplicates were counted once.");

  // 3. Local checks: workflow, statuses, dates, sales rep, days in status.
  const repMatches = salesRepMatcher(options.sales_rep);
  let otherWorkflows = 0;
  let withoutUpdateDate = 0;
  const daysIn = (row: Row) => { const t = unix(row.date_status_change); return t === null ? null : Math.max(0, Math.floor((today - t) / DAY)); };
  const filtered = scan.rows.filter((row) => {
    if (row.is_active === false) return false;
    if (workflow) {
      if (typeof row.status_name !== "string" || !selectedOrder.has(key(row.status_name))) return false;
      const sameWorkflow = typeof row.record_type_name === "string"
        ? key(row.record_type_name) === key(workflow.name)
        : workflow.id !== null && row.record_type === workflow.id;
      if (!sameWorkflow) { otherWorkflows += 1; return false; }
    }
    if (!inRange(row.date_created, created)) return false;
    if (repMatches && !repMatches(row)) return false;
    if (updatedBefore !== undefined) {
      const updated = unix(row.date_updated);
      if (updated === null) { withoutUpdateDate += 1; return false; }
      if (updated >= updatedBefore) return false;
    }
    if (options.min_days_in_status !== undefined || options.max_days_in_status !== undefined) {
      const days = daysIn(row);
      if (days === null) return false;
      if (options.min_days_in_status !== undefined && days < options.min_days_in_status) return false;
      if (options.max_days_in_status !== undefined && days > options.max_days_in_status) return false;
    }
    return true;
  });

  // 3b. Lead source: the job's own, else its primary contact's, read only for the rows that passed.
  const needContact = filtered.filter((row) => ownLeadSource(row, "job").from === null).map(primaryContactId).filter((id): id is string => id !== null);
  const contacts = needContact.length
    ? await resolveContactSources(needContact, read, maxPageSize)
    : { sources: new Map<string, LeadSource>(), unresolved: new Set<string>(), budget_stopped: false, failed_lookups: 0 };
  const sourceOf = new Map<Row, LeadSource>(filtered.map((row) => [row, effectiveJobSource(row, contacts.sources, contacts.unresolved)]));
  const unresolvedJobs = filtered.filter((row) => sourceOf.get(row)!.from === "unresolved").length;
  const list = sourceFilter ? filtered.filter((row) => leadSourceMatches(sourceOf.get(row)!, sourceFilter)) : filtered;
  const leadSourcesIncomplete = sourceFilter !== null && unresolvedJobs > 0;
  if (leadSourcesIncomplete) {
    warnings.push(`${unresolvedJobs} job(s) have no lead source of their own and their contact could not be read within this call's request budget; they are not counted. Narrow the dates or workflow.`);
  } else if (unresolvedJobs > 0) {
    warnings.push(`${unresolvedJobs} job(s) have no lead source of their own and their contact could not be read within this call's request budget; by_lead_source counts them as (unresolved), not as no source.`);
  }

  if (withoutUpdateDate > 0) warnings.push(`${withoutUpdateDate} job(s) have no update date in JobNimbus and were left out of the not_updated_since result; they are not confirmed as updated.`);

  // 4. Sort, counts and page.
  const sort = options.sort ?? (workflow ? "status" : "created");
  const changed = (row: Row) => unix(row.date_status_change) ?? 0;
  const createdAt = (row: Row) => unix(row.date_created) ?? 0;
  const updatedAt = (row: Row) => unix(row.date_updated) ?? 0;
  list.sort((a, b) => {
    if (sort === "days_in_status") return changed(a) - changed(b);
    if (sort === "created") return createdAt(b) - createdAt(a);
    if (sort === "updated") return updatedAt(b) - updatedAt(a);
    if (sort === "least_recently_updated") return (unix(a.date_updated) ?? Infinity) - (unix(b.date_updated) ?? Infinity);
    return (selectedOrder.get(key(String(a.status_name))) ?? 0) - (selectedOrder.get(key(String(b.status_name))) ?? 0) || changed(a) - changed(b);
  });
  const pageRows = list.slice(options.from, options.from + options.limit);
  const hasMore = options.limit > 0 && options.from + pageRows.length < list.length;
  const repNames = options.sales_rep ? [...new Set(list.map((row) => str(row.sales_rep_name, 128)).filter((n): n is string => n !== null))] : undefined;
  if (repNames && repNames.length > 1) warnings.push(`sales_rep "${options.sales_rep}" matched several reps (${repNames.join(", ")}); give the full name if only one was meant.`);

  // Lead source and status category counts; workflow and status pairs when no workflow is given.
  const byLeadSource = countBy(list.map((row) => ({ name: leadSourceLabel(sourceOf.get(row)!) })), "name");
  const categories = { open: 0, closed_won: 0, closed: 0, lost: 0 };
  let withoutStatus = 0;
  for (const row of list) {
    if (typeof row.status_name === "string" && row.status_name.trim() !== "") categories[statusCategory(row.status_name)] += 1;
    else withoutStatus += 1;
  }
  let byWorkflowStatus: { workflow: string; status: string; count: number }[] | undefined;
  if (!workflow) {
    const pairs = new Map<string, { workflow: string; status: string; count: number }>();
    for (const row of list) {
      const w = str(row.record_type_name, 128) ?? "(none)";
      const st = str(row.status_name, 128) ?? "(none)";
      const k = JSON.stringify([w, st]);
      const pair = pairs.get(k) ?? { workflow: w, status: st, count: 0 };
      pair.count += 1;
      pairs.set(k, pair);
    }
    const sorted = [...pairs.values()].sort((a, b) => b.count - a.count || a.workflow.localeCompare(b.workflow) || a.status.localeCompare(b.status));
    if (sorted.length > MAX_WORKFLOW_STATUS_GROUPS) warnings.push(`by_workflow_status lists the ${MAX_WORKFLOW_STATUS_GROUPS} largest of ${sorted.length} workflow and status pairs; total_jobs includes all of them.`);
    byWorkflowStatus = sorted.slice(0, MAX_WORKFLOW_STATUS_GROUPS);
  }

  // 5. Optional pipeline value (finance profile only).
  let valueSection: Record<string, unknown> | undefined;
  if (options.include_value) {
    const [all] = sumValues(list, () => "all");
    const byStatusValue = sumValues(list, (row) => str(row.status_name, 128));
    const statusRows = selected
      ? selected.map((s) => byStatusValue.find((row) => key(row.name) === key(s.name))).filter((row): row is NonNullable<typeof row> => row !== undefined)
      : byStatusValue.sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
    const top = (rows: ReturnType<typeof sumValues>, label: string) => {
      if (rows.length > MAX_VALUE_GROUPS) warnings.push(`Value by ${label} lists the ${MAX_VALUE_GROUPS} largest of ${rows.length}; the totals include all of them.`);
      return rows.sort((a, b) => b.value - a.value || a.name.localeCompare(b.name)).slice(0, MAX_VALUE_GROUPS);
    };
    const total = all ?? { value: 0, approved_estimate: 0, last_estimate: 0, jobs_without_value: 0 };
    valueSection = {
      how_valued: HOW_VALUED,
      total_value: total.value,
      approved_estimate_total: total.approved_estimate,
      last_estimate_total: total.last_estimate,
      jobs_with_approved_estimate: list.filter((row) => jobValue(row).value_source === "approved_estimate").length,
      jobs_with_last_estimate_only: list.filter((row) => jobValue(row).value_source === "last_estimate").length,
      jobs_without_value: total.jobs_without_value,
      value_by_status: statusRows.slice(0, MAX_VALUE_GROUPS),
      value_by_workflow: top(sumValues(list, (row) => str(row.record_type_name, 128)), "workflow"),
      value_by_sales_rep: top(sumValues(list, (row) => str(row.sales_rep_name, 128)), "sales rep"),
    };
    if (!scan.complete) warnings.push("Value totals cover only the jobs that were read; they are not the full pipeline.");
  }

  return {
    filters: {
      workflow: workflow?.name ?? "all",
      // Omitted when it is the whole workflow (statuses_in_workflow_order already lists it).
      ...(selected && workflow && selected.length < workflow.statuses.length ? { selected_statuses: selected.map((s) => s.name) } : {}),
      created_from: options.created_from ?? null,
      created_to: options.created_to ?? null,
      sales_rep: options.sales_rep ?? null,
      min_days_in_status: options.min_days_in_status ?? null,
      max_days_in_status: options.max_days_in_status ?? null,
      not_updated_since: options.not_updated_since ?? null,
      lead_source: sourceFilter ? sourceFilter.names : null,
    },
    ...(workflow ? { statuses_in_workflow_order: workflow.statuses.map((s) => s.name) } : {}),
    today: localDate(today),
    how_counted: "Active jobs (not archived/deleted) matching every filter. Statuses follow the workflow's order in JobNimbus settings; jobs with the same status names in other workflows are not counted. days_in_status counts from when the job moved into its current status. last_updated is the job record's own update date, not proof of recent notes or tasks. Dates are office time.",
    total_jobs: list.length,
    // Only statuses with at least one job.
    ...(selected ? { by_status: selected.map((s) => ({ status: s.name, count: list.filter((job) => key(String(job.status_name)) === key(s.name)).length, ...(s.is_active ? {} : { status_inactive_in_settings: true }) })).filter((row) => row.count > 0) } : {}),
    ...(workflow ? {} : { by_workflow: countBy(list, "record_type_name") }),
    by_sales_rep: countBy(list, "sales_rep_name"),
    by_lead_source: byLeadSource,
    by_status_category: withoutStatus > 0 ? { ...categories, without_status: withoutStatus } : categories,
    ...(byWorkflowStatus ? { by_workflow_status: byWorkflowStatus } : {}),
    ...(repNames ? { sales_reps_matched: repNames } : {}),
    ...(valueSection ? { value: valueSection } : {}),
    complete: scan.complete && !leadSourcesIncomplete,
    sort,
    returned: pageRows.length,
    from: options.from,
    next_from: hasMore ? options.from + pageRows.length : null,
    jobs: pageRows.map((job) => ({
      jnid: job.jnid as string,
      number: str(job.number, 32),
      name: str(job.name),
      workflow: str(job.record_type_name, 128),
      status: str(job.status_name, 128),
      in_status_since: localDate(job.date_status_change),
      days_in_status: daysIn(job),
      created_date: localDate(job.date_created),
      last_updated: localDate(job.date_updated),
      client: isRow(job.primary) ? str(job.primary.name) : null,
      sales_rep: str(job.sales_rep_name, 128),
      address: [str(job.address_line1), str(job.city, 128)].filter(Boolean).join(", ") || null,
      ...(options.include_value ? jobValue(job) : {}),
      lead_source: sourceOf.get(job)!,
    })),
    ...(pageRows.length > 0 ? { lead_source_note: LEAD_SOURCE_NOTE } : {}),
    ...(workflow ? { skipped_jobs_in_other_workflows: otherWorkflows } : {}),
    warnings,
  };
}
