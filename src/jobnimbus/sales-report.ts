import { z } from "zod";
import { JobNimbusApiError, safeJobNimbusErrorMessage } from "./errors.js";
import { matchOwners } from "./find-tasks.js";
import { parseUserDirectory, type DirectoryUser } from "./user-directory.js";
import { key, SETTINGS_PATH, workflowsOf, type Workflow } from "./settings.js";
import { createdRange, dateSchema, isRow, jobValue, localDate, nameSchema, parseInput, readPage, scanAll, str, unix } from "./jobs-by-status.js";
import { cutLookup, scanEnd, scanStopWarning, type ScanStop } from "./paging.js";
import { lostRuleText, statusCategory } from "../business/rules.js";
import { BUSINESS_PROFILE, OFFICE_TIME_ZONE } from "../business/profile.js";
import {
  effectiveJobSource, leadSourceLabel, leadSourceMatches, matchLeadSourceNames, ownLeadSource, primaryContactId, resolveContactSources,
  UNRESOLVED, type LeadSource, type LeadSourceFilter,
} from "./lead-source.js";

/**
 * Read-only sales report per sales rep and period: leads (active jobs
 * created in the period), estimates sent (jobs that entered the estimate
 * status), contracts signed (jobs that entered the signed status), lost (jobs that entered a "lost" status, with the status as
 * the loss reason), close rate = signed / (signed + lost), and contract value.
 *
 * Entries come from the job status history (/activities status changes), so a
 * job that moved on later still counts. Each job counts once per metric. Jobs
 * are attributed to their current sales rep: JobNimbus keeps no rep history.
 * Every provider filter is re-checked locally. A section that cannot be read
 * is null in every metric it feeds, never zero.
 *
 * Lead source (by_lead_source and the lead_source filter): each job's own,
 * else its primary contact's, read in batches within the call's request
 * budget. A job whose source could not be found (contact not read, or the job
 * itself not read) is "(unresolved)", never "(none)".
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_REPORT_DAYS = 366;
const ACTIVITY_PAGE = 100;
export const MAX_ACTIVITY_PAGES = 30;
const LOOKUP_CHUNK = 100;
export const MAX_LOOKUP_CHUNKS = 20;
const MAX_GROUPS = 50;
const ACTIVITY_FIELDS = "jnid,primary,is_status_change,is_active,date_created,record_type_name";
const JOB_FIELDS = "jnid,number,name,is_active,record_type_name,status_name,date_created,sales_rep,sales_rep_name,approved_estimate_total,last_estimate,primary,source,source_name";
const NO_REP = "(no sales rep)";
export const HOW_COUNTED_BY_LEAD_SOURCE = "Jobs are grouped by their own lead source, else their primary contact's; a job counts once per metric, as in by_sales_rep.";
const UNREAD = "(job could not be read)";
const LISTS = ["leads", "estimates_sent", "signed", "lost"] as const;
type ListKind = typeof LISTS[number];

export const salesReportSchema = z.object({
  month: z.string().trim().regex(/^\d{4}-\d{2}$/, "Use YYYY-MM").optional()
    .describe("Calendar month YYYY-MM (office time); default the current month"),
  from_date: dateSchema.optional().describe("First day YYYY-MM-DD (inclusive); use with to_date instead of month"),
  to_date: dateSchema.optional().describe("Last day YYYY-MM-DD (inclusive); at most 366 days in all"),
  workflows: z.array(nameSchema).min(1).max(10).optional()
    .describe("Job workflows to include, e.g. [\"Retail\", \"Insurance\"]; default all. Unknown names return the valid ones"),
  sales_rep: nameSchema.optional()
    .describe("Only this sales rep: full or partial name (every word must appear) or user ID"),
  lead_source: z.array(nameSchema).min(1).max(10).optional()
    .describe("Only jobs whose lead source (the job's own, else its primary contact's) is one of these names from ops_reference, e.g. [\"Website\"]; \"(none)\" = no source. Applies to every section. Unknown names return the valid ones"),
  signed_status: nameSchema.default(BUSINESS_PROFILE.reports.signedStatus).describe("Job status that means the contract was signed"),
  estimate_status: nameSchema.default(BUSINESS_PROFILE.reports.estimateStatus).describe("Job status that means the estimate was sent"),
  list_jobs: z.enum(LISTS).optional()
    .describe("Also list the jobs behind one metric: leads, estimates_sent, signed or lost"),
  limit: z.number().int().min(1).max(100).default(25).describe("Jobs to list with list_jobs"),
  from: z.number().int().min(0).max(3000).default(0).describe("Offset in the job list; use next_from"),
}).strict().superRefine((input, context) => {
  const range = input.from_date !== undefined || input.to_date !== undefined;
  if (input.month && range) context.addIssue({ code: "custom", path: ["month"], message: "Use month or from_date/to_date, not both" });
  if (range && !(input.from_date && input.to_date)) context.addIssue({ code: "custom", path: ["from_date"], message: "Give both from_date and to_date" });
  if (input.from_date && input.to_date && input.from_date > input.to_date) context.addIssue({ code: "custom", path: ["to_date"], message: "to_date is before from_date" });
});

export type SalesReportInput = z.input<typeof salesReportSchema>;

const toUtcMs = (d: string) => { const [y, m, day] = d.split("-").map(Number) as [number, number, number]; return Date.UTC(y, m - 1, day); };
const cents = (value: number) => Math.round(value * 100) / 100;

function period(options: z.output<typeof salesReportSchema>, now: number) {
  let first: string;
  let last: string;
  const month = options.month ?? (options.from_date ? undefined : localDate(Math.floor(now / 1000))!.slice(0, 7));
  if (month) {
    const [y, m] = month.split("-").map(Number) as [number, number];
    if (m < 1 || m > 12) throw new JobNimbusApiError("Invalid input: month must be YYYY-MM with a month from 01 to 12.");
    first = `${month}-01`;
    last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  } else {
    first = options.from_date!;
    last = options.to_date!;
  }
  const days = Math.round((toUtcMs(last) - toUtcMs(first)) / 86_400_000) + 1;
  if (days > MAX_REPORT_DAYS) throw new JobNimbusApiError(`Invalid input: the period covers ${days} days; at most ${MAX_REPORT_DAYS} days (one year) per call. Use a shorter period.`);
  let window: { gte?: number; lte?: number };
  try { window = createdRange(first, last)!; } catch {
    throw new JobNimbusApiError("Invalid input: from_date or to_date is not a real calendar date.");
  }
  return { first, last, days, gte: window.gte!, lte: window.lte! };
}

type Category = "estimate" | "signed" | "lost";
interface StatusRef { category: Category; name: string; workflow: string }
interface Events { estimate?: number; signed?: number; lost?: { at: number; status: string }; workflow: string }

interface Metrics {
  leads: number; estimates_sent: number; signed: number; lost: number;
  contract_value: number; value_from_approved_estimate: number; value_from_last_estimate: number; signed_without_value: number;
  reasons: Map<string, number>;
}
const emptyMetrics = (): Metrics => ({ leads: 0, estimates_sent: 0, signed: 0, lost: 0, contract_value: 0, value_from_approved_estimate: 0, value_from_last_estimate: 0, signed_without_value: 0, reasons: new Map() });

export async function salesReport(input: SalesReportInput, maxPageSize: number, read: Read, now: () => number = () => Date.now()) {
  const options = parseInput(salesReportSchema, input ?? {});
  const { first, last, days, gte, lte } = period(options, now());
  const inWindow = (t: number | null) => t !== null && t >= gte && t <= lte;
  const warnings: string[] = [];

  // 1. Workflows and status ids from account settings (required: without them nothing can be counted honestly).
  let settings: unknown;
  try { settings = await read(SETTINGS_PATH); } catch {
    throw new JobNimbusApiError("Account settings could not be read, so the signed, estimate and lost statuses could not be identified. Nothing was counted; retry.");
  }
  const allWorkflows = workflowsOf(settings, "job");
  // Lead source names are checked before anything else is read.
  const sourceFilter: LeadSourceFilter | null = options.lead_source ? matchLeadSourceNames(settings, options.lead_source) : null;
  let selected: Workflow[] = allWorkflows;
  if (options.workflows) {
    const unknown = options.workflows.filter((w) => !allWorkflows.some((x) => key(x.name) === key(w)));
    if (unknown.length) {
      throw new JobNimbusApiError(`Unknown job workflow(s): ${unknown.join(", ")}. Job workflows: ${allWorkflows.map((w) => w.name).join(", ") || "none found"}. Nothing was searched; retry with one of them.`);
    }
    selected = allWorkflows.filter((w) => options.workflows!.some((name) => key(name) === key(w.name)));
  }
  const selectedNames = new Set(selected.map((w) => key(w.name)));
  const statusIds = new Map<number, StatusRef>();
  let signedName: string | null = null;
  let estimateName: string | null = null;
  const withoutEstimate: string[] = [];
  for (const workflow of selected) {
    let hasSigned = false;
    let hasEstimate = false;
    for (const status of workflow.statuses) {
      if (status.id === null) continue;
      if (key(status.name) === key(options.signed_status)) {
        statusIds.set(status.id, { category: "signed", name: status.name, workflow: workflow.name }); signedName ??= status.name; hasSigned = true;
      } else if (key(status.name) === key(options.estimate_status)) {
        statusIds.set(status.id, { category: "estimate", name: status.name, workflow: workflow.name }); estimateName ??= status.name; hasEstimate = true;
      } else if (statusCategory(status.name) === "lost") {
        statusIds.set(status.id, { category: "lost", name: status.name, workflow: workflow.name });
      }
    }
    if (options.workflows && !hasSigned) warnings.push(`Workflow "${workflow.name}" has no status named "${options.signed_status}"; it has no signed contracts to count.`);
    if (hasSigned && !hasEstimate) withoutEstimate.push(workflow.name);
  }
  // A misspelled status name is an error; a real status missing from the selected workflows makes its metric unknown.
  const existsAnywhere = (name: string) => allWorkflows.some((w) => w.statuses.some((s) => key(s.name) === key(name)));
  for (const [field, name] of [["signed_status", options.signed_status], ["estimate_status", options.estimate_status]] as const) {
    if (!existsAnywhere(name)) throw new JobNimbusApiError(`${field} "${name}" is not a status of any job workflow. Nothing was searched; check the names with ops_reference.`);
  }
  const signedCountable = signedName !== null;
  const estimateCountable = estimateName !== null;
  if (!signedCountable) warnings.push(`None of the selected workflows has the status "${options.signed_status}"; contracts signed, contract value and close rate are unknown (null).`);
  if (!estimateCountable) warnings.push(`None of the selected workflows has the status "${options.estimate_status}"; estimates sent are unknown (null).`);
  else if (withoutEstimate.length) warnings.push(`Workflow(s) ${withoutEstimate.join(", ")} have "${signedName}" but no "${estimateName}" status, so their estimates sent are not counted (their contracts and losses are).`);
  if (![...statusIds.values()].some((r) => r.category === "lost")) warnings.push("None of the selected workflows has a lost status; lost is 0 by construction and the close rate does not reflect losses.");

  // 2. Sales rep filter, resolved against the user directory before any scan.
  let repMatched: DirectoryUser[] | null = null;
  if (options.sales_rep) {
    let users: DirectoryUser[];
    try { users = parseUserDirectory(await read("account/users")).users; } catch {
      throw new JobNimbusApiError("The JobNimbus user directory could not be read, so the sales rep could not be resolved. Nothing was searched; retry.");
    }
    repMatched = matchOwners(users, options.sales_rep);
    if (!repMatched.length) {
      const active = users.filter((u) => u.is_active).map((u) => u.name ?? u.id);
      throw new JobNimbusApiError(`sales_rep "${options.sales_rep}" matched no JobNimbus user. Active users: ${active.join(", ") || "none found"}. Nothing was searched; retry with one of them or a user ID.`);
    }
    if (repMatched.length > 1) warnings.push(`sales_rep "${options.sales_rep}" matched ${repMatched.length} users (${repMatched.map((u) => u.name ?? u.id).join(", ")}); jobs of all of them are included. Give the full name or user ID if only one was meant.`);
  }
  const repIds = repMatched ? new Set(repMatched.map((u) => u.id)) : null;
  const repNames = new Map((repMatched ?? []).map((u) => [u.id, u.name]));

  // 3. Status history: each job's entries into the signed, estimate and lost statuses.
  const events = new Map<string, Events>();
  const history: Row = { status: "ok", complete: true, status_changes_read: 0 };
  if (statusIds.size > 0) {
    const size = Math.min(ACTIVITY_PAGE, maxPageSize);
    const filter = JSON.stringify({ must: [
      { term: { is_status_change: true } }, { term: { "primary.type": "job" } },
      { range: { date_created: { gte, lte } } }, { terms: { "primary.new_status": [...statusIds.keys()].sort((a, b) => a - b) } },
    ] });
    const seen = new Set<string>();
    let read_ = 0;
    try {
      let stopped: ScanStop | null = "page_limit";
      const ends = scanEnd(size);
      for (let pageIndex = 0; pageIndex < MAX_ACTIVITY_PAGES; pageIndex++) {
        const from = pageIndex * size;
        const value = await read(`activities?${new URLSearchParams({ size: String(size), from: String(from), fields: ACTIVITY_FIELDS, sort_field: "date_created", sort_direction: "asc", filter })}`);
        const rows = isRow(value) ? (Array.isArray(value.activity) ? value.activity : value.results) : undefined;
        if (!isRow(value) || !Array.isArray(rows) || rows.length > size || !rows.every(isRow)) throw new JobNimbusApiError("JobNimbus returned an invalid activity page.");
        const total = typeof value.count === "number" && Number.isSafeInteger(value.count) ? value.count : null;
        read_ += rows.length;
        for (const activity of rows as Row[]) {
          if (typeof activity.jnid === "string") { if (seen.has(activity.jnid)) continue; seen.add(activity.jnid); }
          const primary = isRow(activity.primary) ? activity.primary : null;
          const when = unix(activity.date_created);
          if (!primary || activity.is_status_change !== true || activity.is_active === false || !inWindow(when)) continue;
          if (primary.type !== "job" || typeof primary.id !== "string" || !ID.test(primary.id)) continue;
          const ref = typeof primary.new_status === "number" ? statusIds.get(primary.new_status) : undefined;
          if (!ref) continue;
          const entry = events.get(primary.id) ?? { workflow: ref.workflow };
          const at = when as number;
          if (ref.category === "estimate") entry.estimate = Math.min(entry.estimate ?? at, at);
          else if (ref.category === "signed") entry.signed = Math.min(entry.signed ?? at, at);
          else if (!entry.lost || at >= entry.lost.at) entry.lost = { at, status: ref.name };
          entry.workflow = ref.workflow;
          events.set(primary.id, entry);
        }
        const end = ends(from, rows.length, total);
        if (end === "complete") { stopped = null; break; }
        if (end === "cut_page") { stopped = "cut_page"; break; }
      }
      history.status_changes_read = read_;
      if (stopped !== null) {
        history.complete = false;
        const warning = scanStopWarning(stopped, `More than ${MAX_ACTIVITY_PAGES * size} status changes in the period; the status history was read only in part, so estimates, contracts and losses are lower bounds. Use a shorter period.`, "status changes");
        if (warning) warnings.push(warning);
      }
    } catch (error) {
      history.status = "error"; history.complete = false; history.status_changes_read = read_; history.error = safeJobNimbusErrorMessage(error);
      warnings.push("The status history could not be read; estimates sent, contracts signed, losses and close rates are unknown, not zero.");
    }
  }
  const historyOk = history.status === "ok";

  // 4. Leads: active jobs created in the period.
  const jobs = new Map<string, Row>();
  const leadIds = new Set<string>();
  const leads: Row = { status: "ok", complete: true, jobs_read: 0 };
  try {
    const scan = await scanAll("jobs", JOB_FIELDS, [{ range: { date_created: { gte, lte } } }, { term: { is_active: true } }], maxPageSize, read, "job");
    leads.jobs_read = scan.rows.length;
    if (!scan.complete) {
      leads.complete = false;
      const scanWarning = scanStopWarning(scan.stopped, `More than ${scan.scanned_limit} jobs were created in the period; only the first ${scan.scanned_limit} were counted, so leads are a lower bound. Use a shorter period.`, "jobs");
      if (scanWarning) warnings.push(scanWarning);
    }
    for (const row of scan.rows) {
      if (row.is_active !== true || !inWindow(unix(row.date_created))) continue;
      jobs.set(row.jnid as string, row);
      if (typeof row.record_type_name === "string" && selectedNames.has(key(row.record_type_name))) leadIds.add(row.jnid as string);
    }
  } catch (error) {
    leads.status = "error"; leads.complete = false; leads.error = safeJobNimbusErrorMessage(error);
    warnings.push("The jobs created in the period could not be read; leads are unknown, not zero.");
  }
  const leadsOk = leads.status === "ok";
  if (!historyOk && !leadsOk) {
    throw new JobNimbusApiError(`The sales report could not be read: status history: ${String(history.error)}; leads: ${String(leads.error)}`);
  }

  // 5. Jobs seen only in the history: their sales rep, workflow and value.
  const missing = [...events.keys()].filter((id) => !jobs.has(id));
  const lookup: Row = { status: missing.length ? "ok" : "not_needed", requested: missing.length, found: 0, inactive_or_not_found: 0, not_read: 0 };
  const unreadable = new Set<string>();
  const size = Math.min(LOOKUP_CHUNK, maxPageSize);
  for (let i = 0; i < missing.length; i += size) {
    const ids = missing.slice(i, i + size);
    if (i / size >= MAX_LOOKUP_CHUNKS) { ids.forEach((id) => unreadable.add(id)); continue; }
    try {
      const query = new URLSearchParams({ size: String(size), from: "0", fields: JOB_FIELDS, filter: JSON.stringify({ must: [{ terms: { jnid: ids } }] }) });
      const page = readPage(await read(`jobs?${query}`), size, "job");
      for (const row of page.rows) if (ids.includes(row.jnid as string)) jobs.set(row.jnid as string, row);
      // A short page whose count is higher is unread, never "inactive or deleted".
      // Returned jobs stay; only the IDs that did not come back are unread.
      if (cutLookup(ids.length, page.rows.length, page.total)) {
        const returned = new Set(page.rows.map((row) => row.jnid as string));
        for (const id of ids) if (!returned.has(id)) unreadable.add(id);
      }
    } catch { ids.forEach((id) => unreadable.add(id)); }
  }
  if (missing.length > MAX_LOOKUP_CHUNKS * size) warnings.push(`More than ${MAX_LOOKUP_CHUNKS * size} jobs from the status history; only the first ${MAX_LOOKUP_CHUNKS * size} were read. Use a shorter period.`);
  let gone = 0;
  for (const id of missing) {
    if (unreadable.has(id)) continue;
    const job = jobs.get(id);
    if (!job || job.is_active !== true) { events.delete(id); jobs.delete(id); gone += 1; } else lookup.found = (lookup.found as number) + 1;
  }
  lookup.inactive_or_not_found = gone;
  lookup.not_read = unreadable.size;
  if (unreadable.size) {
    lookup.status = unreadable.size === missing.length ? "error" : "partial";
    const filterNames = [repIds ? "sales_rep" : null, sourceFilter ? "lead_source" : null].filter(Boolean);
    const filtersUsed = filterNames.length ? `${filterNames.join(" and ")} filter${filterNames.length > 1 ? "s" : ""}` : "";
    // With a sales_rep or lead_source filter they cannot be checked, so none of them is counted.
    warnings.push(filtersUsed
      ? `${unreadable.size} job(s) from the status history could not be read; none of them is counted, because the ${filtersUsed} cannot be checked without the job.`
      : `${unreadable.size} job(s) from the status history could not be read; they are counted under "${UNREAD}" without a sales rep or value, and under "(unresolved)" in by_lead_source.`);
  }
  if (gone) warnings.push(`${gone} job(s) in the status history are now inactive or deleted and were left out.`);

  // 6. Attribute and count.
  const repOf = (id: string): { id: string | null; name: string } => {
    if (unreadable.has(id)) return { id: null, name: UNREAD };
    const job = jobs.get(id)!;
    const rep = typeof job.sales_rep === "string" && ID.test(job.sales_rep) ? job.sales_rep : null;
    return { id: rep, name: (rep ? repNames.get(rep) : null) ?? str(job.sales_rep_name, 128) ?? (rep ? rep : NO_REP) };
  };
  const repIncluded = (id: string) => !repIds || (!unreadable.has(id) && repIds.has(repOf(id).id ?? ""));

  // Lead source of each counted job: its own, else its primary contact's, read only for the jobs that passed the rep filter.
  const counted = [...new Set([...leadIds, ...events.keys()])].filter(repIncluded);
  const needContact = counted
    .map((id) => (unreadable.has(id) ? undefined : jobs.get(id)))
    .filter((job): job is Row => job !== undefined && ownLeadSource(job, "job").from === null)
    .map(primaryContactId).filter((id): id is string => id !== null);
  const contacts = needContact.length
    ? await resolveContactSources(needContact, read, maxPageSize)
    : { sources: new Map<string, LeadSource>(), unresolved: new Set<string>(), budget_stopped: false, failed_lookups: 0 };
  const sourceOf = new Map<string, LeadSource>(counted.map((id) => {
    const job = unreadable.has(id) ? undefined : jobs.get(id);
    return [id, job ? effectiveJobSource(job, contacts.sources, contacts.unresolved) : { ...UNRESOLVED }];
  }));
  // Jobs that were read but whose contact was not (the unreadable jobs have their own warning).
  const unresolvedSources = counted.filter((id) => !unreadable.has(id) && sourceOf.get(id)!.from === "unresolved").length;
  const sourcesIncomplete = sourceFilter !== null && unresolvedSources > 0;
  if (unresolvedSources > 0) {
    const why = contacts.budget_stopped && contacts.failed_lookups ? "within this call's request budget, or a lookup failed" : contacts.budget_stopped ? "within this call's request budget" : "because a lookup failed";
    warnings.push(sourcesIncomplete
      ? `${unresolvedSources} job(s) have no lead source of their own and their contact could not be read ${why}; they are not counted. Use a shorter period or add a workflow or sales_rep.`
      : `${unresolvedSources} job(s) have no lead source of their own and their contact could not be read ${why}; by_lead_source counts them as (unresolved), not as no source.`);
  }
  const included = (id: string) => repIncluded(id) && (!sourceFilter || leadSourceMatches(sourceOf.get(id) ?? UNRESOLVED, sourceFilter));

  const byRep = new Map<string, { id: string | null; name: string; m: Metrics }>();
  const byWorkflow = new Map<string, Metrics>();
  const bySource = new Map<string, Metrics>();
  const totals = emptyMetrics();
  const bump = (id: string, workflow: string, apply: (m: Metrics) => void) => {
    const rep = repOf(id);
    const repKey = rep.id ?? `name:${rep.name}`;
    const group = byRep.get(repKey) ?? { id: rep.id, name: rep.name, m: emptyMetrics() };
    byRep.set(repKey, group);
    const wf = byWorkflow.get(workflow) ?? emptyMetrics();
    byWorkflow.set(workflow, wf);
    const label = leadSourceLabel(sourceOf.get(id) ?? UNRESOLVED);
    const source = bySource.get(label) ?? emptyMetrics();
    bySource.set(label, source);
    for (const m of [totals, group.m, wf, source]) apply(m);
  };
  const workflowOf = (id: string, fallback?: string) => str(jobs.get(id)?.record_type_name, 128) ?? fallback ?? "(no workflow)";

  for (const id of leadIds) if (included(id)) bump(id, workflowOf(id), (m) => { m.leads += 1; });
  let signedAndLost = 0;
  for (const [id, entry] of events) {
    if (!included(id)) continue;
    const wf = workflowOf(id, entry.workflow);
    if (entry.estimate !== undefined) bump(id, wf, (m) => { m.estimates_sent += 1; });
    if (entry.signed !== undefined) {
      const job = jobs.get(id);
      const value = job && !unreadable.has(id) ? jobValue(job) : { value: null, value_source: "none" as const };
      bump(id, wf, (m) => {
        m.signed += 1;
        if (value.value === null) m.signed_without_value += 1;
        else { m.contract_value = cents(m.contract_value + value.value); if (value.value_source === "approved_estimate") m.value_from_approved_estimate += 1; else m.value_from_last_estimate += 1; }
      });
    }
    if (entry.lost) {
      const reason = entry.lost.status;
      bump(id, wf, (m) => { m.lost += 1; m.reasons.set(reason, (m.reasons.get(reason) ?? 0) + 1); });
    }
    if (entry.signed !== undefined && entry.lost) signedAndLost += 1;
  }
  if (signedAndLost) warnings.push(`${signedAndLost} job(s) both signed and were lost in the period; they count in both, and in the close rate.`);

  const signedOk = historyOk && signedCountable;
  const show = (m: Metrics) => {
    const decided = m.signed + m.lost;
    return {
      leads: leadsOk ? m.leads : null,
      estimates_sent: historyOk && estimateCountable ? m.estimates_sent : null,
      signed: signedOk ? m.signed : null,
      lost: historyOk ? m.lost : null,
      close_rate_percent: signedOk && decided > 0 ? Math.round((m.signed / decided) * 1000) / 10 : null,
      contract_value: signedOk ? m.contract_value : null,
      value_from_approved_estimate: signedOk ? m.value_from_approved_estimate : null,
      value_from_last_estimate: signedOk ? m.value_from_last_estimate : null,
      signed_without_value: signedOk ? m.signed_without_value : null,
      loss_reasons: historyOk ? [...m.reasons.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([status, count]) => ({ status, count })) : null,
    };
  };
  const activity = (m: Metrics) => m.leads + m.estimates_sent + m.signed + m.lost;
  const reps = [...byRep.values()].filter((g) => activity(g.m) > 0)
    .sort((a, b) => b.m.signed - a.m.signed || b.m.contract_value - a.m.contract_value || b.m.leads - a.m.leads || a.name.localeCompare(b.name));
  if (reps.length > MAX_GROUPS) warnings.push(`${reps.length} sales reps; by_sales_rep shows the ${MAX_GROUPS} with the most contracts (totals include all).`);
  const workflows = [...byWorkflow.entries()].filter(([, m]) => activity(m) > 0)
    .sort((a, b) => b[1].signed - a[1].signed || b[1].leads - a[1].leads || a[0].localeCompare(b[0]));
  const sources = [...bySource.entries()].filter(([, m]) => activity(m) > 0)
    .sort((a, b) => b[1].leads - a[1].leads || b[1].signed - a[1].signed || a[0].localeCompare(b[0]));
  if (sources.length > MAX_GROUPS) warnings.push(`${sources.length} lead sources; by_lead_source shows the ${MAX_GROUPS} with the most leads (totals include all).`);

  // 7. Optional page of jobs behind one metric.
  let list: Row | undefined;
  if (options.list_jobs) {
    const kind: ListKind = options.list_jobs;
    const available = kind === "leads" ? leadsOk : kind === "signed" ? signedOk : kind === "estimates_sent" ? historyOk && estimateCountable : historyOk;
    const entries: { id: string; at: number; extra: Row }[] = [];
    if (kind === "leads") for (const id of leadIds) { if (included(id)) entries.push({ id, at: unix(jobs.get(id)!.date_created)!, extra: {} }); }
    else for (const [id, e] of events) {
      if (!included(id)) continue;
      if (kind === "estimates_sent" && e.estimate !== undefined) entries.push({ id, at: e.estimate, extra: {} });
      if (kind === "signed" && e.signed !== undefined) {
        const job = jobs.get(id);
        const value = job && !unreadable.has(id) ? jobValue(job) : { value: null, value_source: "none" };
        entries.push({ id, at: e.signed, extra: { contract_value: value.value, value_source: value.value_source } });
      }
      if (kind === "lost" && e.lost) entries.push({ id, at: e.lost.at, extra: { loss_reason: e.lost.status } });
    }
    entries.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    const page = entries.slice(options.from, options.from + options.limit);
    list = {
      metric: kind,
      status: available ? "ok" : "error",
      total: available ? entries.length : null,
      returned: page.length,
      from: options.from,
      next_from: options.from + page.length < entries.length ? options.from + page.length : null,
      items: page.map(({ id, at, extra }) => {
        const job = unreadable.has(id) ? undefined : jobs.get(id);
        const rep = repOf(id);
        return {
          jnid: id,
          number: job ? str(job.number, 32) : null,
          name: job ? str(job.name) : null,
          workflow: job ? str(job.record_type_name, 128) : events.get(id)?.workflow ?? null,
          current_status: job ? str(job.status_name, 128) : null,
          sales_rep: rep.name,
          date: localDate(at),
          ...extra,
        };
      }),
    };
  }

  const lookupComplete = unreadable.size === 0;
  return {
    period: { from: first, to: last, days, time_zone: OFFICE_TIME_ZONE },
    filters: { workflows: options.workflows ? selected.map((w) => w.name) : "all", sales_rep: options.sales_rep ?? null, lead_source: sourceFilter ? sourceFilter.names : null, signed_status: signedName ?? options.signed_status, estimate_status: estimateName ?? options.estimate_status },
    sales_reps_matched: repMatched ? repMatched.map((u) => ({ id: u.id, name: u.name, is_active: u.is_active })) : null,
    how_counted: `Leads = active jobs created in the period. Estimates sent, signed and lost come from the job status history: a job counts once when it entered "${estimateName ?? options.estimate_status}", "${signedName ?? options.signed_status}" or a lost status (${lostRuleText()}) in the period, even if it moved on later; the loss reason is the last lost status it entered. Close rate = signed / (signed + lost). Jobs are attributed to their current sales rep (JobNimbus keeps no history of the rep). Contract value = the job's approved estimate total, else its latest estimate (value_from_last_estimate: not confirmed as the signed amount); jobs with neither are signed_without_value, never $0. Office time ${OFFICE_TIME_ZONE}.`,
    sections: { leads, status_history: history, jobs_lookup: lookup },
    totals: show(totals),
    signed_and_lost_in_period: historyOk ? signedAndLost : null,
    by_sales_rep: reps.slice(0, MAX_GROUPS).map((g) => ({ sales_rep: g.name, sales_rep_id: g.id, ...show(g.m) })),
    by_workflow: workflows.map(([workflow, m]) => ({ workflow, ...show(m) })),
    by_lead_source: sources.slice(0, MAX_GROUPS).map(([lead_source, m]) => ({ lead_source, ...show(m) })),
    how_counted_by_lead_source: HOW_COUNTED_BY_LEAD_SOURCE,
    ...(list ? { jobs: list } : {}),
    complete: leadsOk && leads.complete === true && historyOk && history.complete === true && lookupComplete && !sourcesIncomplete,
    warnings,
  };
}
