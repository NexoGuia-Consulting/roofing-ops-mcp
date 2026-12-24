import { z } from "zod";
import { HIDDEN_CUSTOM_FIELDS, permittedFields } from "./custom-fields.js";
import { key } from "./settings.js";
import { JobNimbusApiError } from "./errors.js";
import { cutoffToUnix } from "./operational-reads.js";
import { BUSINESS_PROFILE, OFFICE_TIME_ZONE } from "../business/profile.js";
import { cutLookup, cutPageWarning, scanEnd, scanStopWarning, type ScanStop } from "./paging.js";

/**
 * Read-only report: which jobs signed a contract in a date range, by workflow,
 * with contract value. JobNimbus has no "contract signed" date field, so each
 * job is dated from the best available evidence and the source is reported:
 *
 *  0. signed_date_field, when the caller names a job date field;
 *  1. the job's status history: the activity JobNimbus logs when a job moves
 *     into the signed status (GET /activities, is_status_change=true,
 *     primary.new_status = that status), so later moves do not hide it;
 *  2. a job date field whose name mentions sign/contract/sold (detected);
 *  3. an estimate e-signed in JobNimbus (estimate.date_signed);
 *  4. the job is still in the signed status and moved there in the range
 *     (job.date_status_change).
 *
 * If the status history cannot be read completely, jobs that already moved
 * past the signed status during the range cannot be dated; they are listed in
 * needs_review, never counted.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TEXT = /^[^\u0000-\u001f\u007f]+$/;
const JOB_PAGE = 100;
const MAX_JOB_PAGES = 10;
const ESTIMATE_PAGE = 100;
const MAX_LISTED = 200;
const MAX_REVIEW = 50;
/** Lost/cancelled statuses are never "past signed", whatever their order. */
const NOT_SIGNED = /lost|cancel|declin|dead|void|no sale|not sold|reject/i;
const SIGNED_FIELD = /sign|contract|sold/i;
/** Estimate statuses that mean the customer accepted it. */
const ACCEPTED_ESTIMATE = /approv|accept|sign|won|sold|invoic/i;
/** Statuses that name an approval or signature still missing or refused, e.g. "Pending Approval". */
const NOT_ACCEPTED_ESTIMATE = /pending|await|request|unsigned|unapproved|\bnot\b|declin|reject|cancel|void/i;

/** Documented /api1 job fields (official guide) plus other standard fields returned on jobs; anything else is a custom field. */
const STANDARD_JOB_FIELDS = new Set([
  "jnid", "customer", "type", "recid", "external_id", "number", "created_by", "created_by_name", "rules",
  "date_created", "date_updated", "location", "is_active", "is_archived", "owners", "subcontractors",
  "date_start", "date_end", "tags", "related", "sales_rep", "sales_rep_name", "date_status_change",
  "description", "address_line1", "address_line2", "city", "state_text", "zip", "country_name",
  "record_type", "record_type_name", "status", "status_name", "source", "source_name", "geo", "image_id",
  "estimated_time", "actual_time", "task_count", "last_estimate", "last_invoice", "last_budget_gross_margin",
  "last_budget_gross_profit", "last_budget_revenue", "is_lead", "is_closed", "primary", "name",
  "approved_estimate_total", "approved_invoice_total", "approved_invoice_due", "last_estimate_date_created",
  "last_invoice_date_created", "class_id", "class_name", "color", "parent_id", "parent_type",
]);

export const signedContractsSchema = z.object({
  month: z.string().trim().regex(/^\d{4}-\d{2}$/).optional()
    .describe(`Calendar month YYYY-MM, e.g. 2026-10 for October 2026, in office time (${OFFICE_TIME_ZONE})`),
  from_date: z.string().trim().regex(DATE).optional().describe("First day YYYY-MM-DD (inclusive); use with to_date instead of month"),
  to_date: z.string().trim().regex(DATE).optional().describe("Last day YYYY-MM-DD (inclusive)"),
  workflows: z.array(z.string().trim().min(1).max(128).regex(TEXT)).min(1).max(10).optional()
    .describe("Job workflows to include, e.g. [\"Service\", \"Retail\", \"Insurance\"]; default all"),
  signed_status: z.string().trim().min(1).max(128).regex(TEXT).default(BUSINESS_PROFILE.reports.signedStatus)
    .describe("Job status that means the contract was signed"),
  signed_date_field: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9 _#()/.-]+$/).optional()
    .describe("Exact name of a job date field holding the signing date, if the account has one (see date_fields_detected)"),
}).strict().superRefine((input, context) => {
  const range = input.from_date !== undefined || input.to_date !== undefined;
  if (input.month && range) context.addIssue({ code: "custom", path: ["month"], message: "Use month or from_date/to_date, not both" });
  if (!input.month && !(input.from_date && input.to_date)) context.addIssue({ code: "custom", path: ["month"], message: "Give month, or both from_date and to_date" });
});

export type SignedContractsInput = z.input<typeof signedContractsSchema>;

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const str = (value: unknown, max = 256): string | null =>
  typeof value === "string" && value !== "" ? value.slice(0, max) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
const same = (a: unknown, b: string) => typeof a === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
const cents = (value: number) => Math.round(value * 100) / 100;
/** Plausible Unix seconds (2000-01-01 .. 2100-01-01). */
const unixSeconds = (value: unknown): number | null => {
  const n = num(value);
  return n !== null && n >= 946_684_800 && n < 4_102_444_800 ? n : null;
};

function nextDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return next.toISOString().slice(0, 10);
}

function localDate(seconds: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: OFFICE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(seconds * 1000));
}

function period(input: z.output<typeof signedContractsSchema>) {
  let first: string;
  let last: string;
  if (input.month) {
    const [y, m] = input.month.split("-").map(Number) as [number, number];
    if (m < 1 || m > 12) throw new JobNimbusApiError("Invalid month; use YYYY-MM.");
    first = `${input.month}-01`;
    last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  } else {
    first = input.from_date as string;
    last = input.to_date as string;
  }
  const start = cutoffToUnix(first);
  const end = cutoffToUnix(nextDay(last));
  if (end <= start) throw new JobNimbusApiError("to_date must be on or after from_date.");
  if (end - start > 370 * 86_400) throw new JobNimbusApiError("The report covers at most one year; use a shorter range.");
  return { first, last, start, end };
}

interface StatusInfo { order: number | null; signedOrder: number | null; signedId: number | null; pastSigned: Set<string> }

/** Per job workflow: which statuses come after the signed status (from /account/settings). */
function jobWorkflows(settings: unknown, signedStatus: string): Map<string, StatusInfo> {
  const result = new Map<string, StatusInfo>();
  if (!isRow(settings) || !Array.isArray(settings.workflows)) return result;
  for (const workflow of settings.workflows) {
    if (!isRow(workflow) || workflow.object_type !== "job" || typeof workflow.name !== "string") continue;
    const statuses = (Array.isArray(workflow.status) ? workflow.status : []).filter(isRow);
    const signed = statuses.find((s) => same(s.name, signedStatus));
    const signedOrder = signed ? num(signed.order) : null;
    const pastSigned = new Set<string>();
    if (signedOrder !== null) {
      for (const status of statuses) {
        const order = num(status.order);
        if (typeof status.name === "string" && order !== null && order > signedOrder && !NOT_SIGNED.test(status.name)) {
          pastSigned.add(status.name.toLowerCase());
        }
      }
    }
    result.set(workflow.name.toLowerCase(), { order: num(workflow.order), signedOrder, signedId: signed ? num(signed.id) : null, pastSigned });
  }
  return result;
}

function readPage(value: unknown, size: number, label: string): { rows: Row[]; total: number | null } {
  if (!isRow(value) || !Array.isArray(value.results) || value.results.length > size ||
      !value.results.every((row) => isRow(row) && typeof row.jnid === "string" && ID.test(row.jnid))) {
    throw new JobNimbusApiError(`JobNimbus returned an invalid ${label} page.`);
  }
  return { rows: value.results as Row[], total: typeof value.count === "number" && Number.isSafeInteger(value.count) ? value.count : null };
}

/** Fields the report needs; later pages ask only for these (plus detected date fields) to keep responses small. */
const REPORT_JOB_FIELDS = ["jnid", "number", "name", "is_active", "date_updated", "date_status_change", "record_type_name", "status_name", "primary", "sales_rep_name", "approved_estimate_total", "last_estimate"];

function jobPath(size: number, from: number, filter: Row, fields?: readonly string[]): string {
  const query = new URLSearchParams({ size: String(size), from: String(from), sort_field: "date_updated", sort_direction: "desc", filter: JSON.stringify(filter) });
  if (fields) query.set("fields", fields.join(","));
  return `jobs?${query}`;
}

const ACTIVITY_PAGE = 100;
const MAX_ACTIVITY_PAGES = 15;
const ACTIVITY_FIELDS = "jnid,primary,is_status_change,is_active,date_created,record_type_name";

/**
 * Job status changes in the period. With `signedIds`, only entries into those
 * statuses (the provider filter; every row is still re-checked locally).
 * Without, the probe that tells "no signings" from "no history".
 */
function activityPath(from: number, start: number, end: number, signedIds: readonly number[] | null, size = ACTIVITY_PAGE): string {
  const must: Row[] = [{ term: { is_status_change: true } }, { term: { "primary.type": "job" } }, { range: { date_created: { gte: start, lt: end } } }];
  if (signedIds) must.push({ terms: { "primary.new_status": signedIds } });
  return `activities?${new URLSearchParams({
    size: String(size), from: String(from), fields: ACTIVITY_FIELDS, sort_field: "date_created", sort_direction: "asc",
    filter: JSON.stringify({ must }),
  })}`;
}

/** A job status change inside the period, re-checked locally. */
function jobStatusChange(activity: Row, inRange: (t: number | null) => boolean): { id: string; when: number; status: unknown } | null {
  const primary = isRow(activity.primary) ? activity.primary : undefined;
  const when = unixSeconds(activity.date_created);
  if (!primary || activity.is_status_change !== true || activity.is_active === false || !inRange(when)) return null;
  if (primary.type !== "job" || typeof primary.id !== "string" || !ID.test(primary.id)) return null;
  return { id: primary.id, when: when as number, status: primary.new_status };
}

function activityPage(value: unknown): { rows: Row[]; total: number | null } {
  // /activities answers with "activity" (documented) or "results".
  const rows = isRow(value) ? (Array.isArray(value.activity) ? value.activity : value.results) : undefined;
  if (!isRow(value) || !Array.isArray(rows) || rows.length > ACTIVITY_PAGE || !rows.every(isRow)) {
    throw new JobNimbusApiError("JobNimbus returned an invalid activity page.");
  }
  return { rows: rows as Row[], total: typeof value.count === "number" && Number.isSafeInteger(value.count) ? value.count : null };
}

function estimatePath(size: number, filter: Row): string {
  return `v2/estimates?${new URLSearchParams({ size: String(size), from: "0", filter: JSON.stringify(filter) })}`;
}

function relatedJobIds(estimate: Row): string[] {
  return (Array.isArray(estimate.related) ? estimate.related : [])
    .filter((ref): ref is Row => isRow(ref) && ref.type === "job" && typeof ref.id === "string" && ID.test(ref.id))
    .map((ref) => ref.id as string);
}

// Explicit standard dates are available on the job itself. Never accept an
// arbitrary numeric property (for example a balance) as a caller-selected date.
const STANDARD_DATES = new Set(["date_created", "date_updated", "date_status_change", "date_start", "date_end"]);
type DateField = { label: string; names: string[] };

function dateValue(job: Row, field: DateField) {
  const values = field.names.filter(name => Object.hasOwn(job, name)).map(name => job[name]);
  const value = unixSeconds(values[0]);
  const invalid = values.some(raw => unixSeconds(raw) !== value ||
    (value === null && raw !== null && raw !== "" && raw !== 0));
  return { present: values.length > 0, invalid, value: invalid ? null : value };
}

export async function signedContractsReport(input: SignedContractsInput, maxPageSize: number, read: Read, tools: readonly string[] = []) {
  const parsed = signedContractsSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new JobNimbusApiError(`Invalid report input: ${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "check the fields"}.`);
  }
  const options = parsed.data;
  const { first, last, start, end } = period(options);
  const inRange = (t: number | null) => t !== null && t >= start && t < end;
  const warnings: string[] = [];
  const wanted = options.workflows?.map((w) => w.toLowerCase());
  const workflowWanted = (job: Row) => !wanted || (typeof job.record_type_name === "string" && wanted.includes(job.record_type_name.toLowerCase()));

  // 1. Workflow order, to know which statuses come after the signed status.
  let workflows = new Map<string, StatusInfo>();
  let settings: unknown;
  try {
    settings = await read("account/settings");
    workflows = jobWorkflows(settings, options.signed_status);
    if (workflows.size === 0) warnings.push("No job workflows were found in account settings; only jobs currently in the signed status can be dated.");
  } catch {
    warnings.push("Account settings could not be read; jobs that moved past the signed status cannot be flagged for review.");
  }
  const dates: DateField[] = [];
  const definitions = isRow(settings) && Array.isArray(settings.custom_fields_job) ? settings.custom_fields_job : undefined;
  let datesKnown = false;
  try {
    for (const field of permittedFields(settings, "job", tools)) {
      if (field.type !== "date" || field.is_currency || !field.key || STANDARD_JOB_FIELDS.has(field.label)) continue;
      dates.push({ label: field.label, names: [field.key, field.label] });
    }
    // An omitted signing field can change totals. Do not disclose its name.
    const labels = new Set(dates.map(field => field.label));
    datesKnown = definitions?.every(row => {
      if (!isRow(row)) return false;
      if (row.visible === false || row.is_active === false) return true;
      if (typeof row.title !== "string") return false;
      return !SIGNED_FIELD.test(row.title) || (row.type !== "date" && !String(row.field).startsWith("cf_date_")) ||
        labels.has(row.title.trim());
    }) ?? false;
    if (!datesKnown) warnings.push("Some job dates are unavailable. Contracts dated only by custom fields may be missing.");
  } catch {
    warnings.push("Job date field definitions could not be read. Contracts dated only by custom fields may be missing.");
  }
  const requested = options.signed_date_field;
  const explicitField = requested && STANDARD_DATES.has(requested) && definitions &&
    !HIDDEN_CUSTOM_FIELDS.some(name => key(name) === key(requested)) &&
    !definitions.some(row => isRow(row) && typeof row.title === "string" && key(row.title) === key(requested))
    ? { label: requested, names: [requested] } : dates.find(field => requested && field.names.includes(requested));
  if (requested && !explicitField) throw new JobNimbusApiError("Choose a visible job date field for signed_date_field.");
  const detectedDates = dates.filter(field => SIGNED_FIELD.test(field.label));
  const dateNames = [...new Set([...detectedDates.flatMap(field => field.names), ...(explicitField?.names ?? [])])];
  if (wanted) {
    const unknown = (options.workflows ?? []).filter((w) => workflows.size > 0 && !workflows.has(w.toLowerCase()));
    if (unknown.length) warnings.push(`Unknown job workflow(s): ${unknown.join(", ")}. Known: ${[...workflows.keys()].join(", ")}.`);
    for (const w of options.workflows ?? []) {
      const info = workflows.get(w.toLowerCase());
      if (info && info.signedOrder === null) warnings.push(`Workflow "${w}" has no status named "${options.signed_status}"; only date fields or e-signed estimates can date its contracts.`);
    }
  }

  // 1b. Status history: when each job moved into the signed status, from the activity log.
  const signedIds = new Set([...workflows.values()].map((w) => w.signedId).filter((id): id is number => id !== null));
  const signedByHistory = new Map<string, number>();
  let history: { status: "ok" | "partial" | "error" | "unavailable"; status_changes_read: number; signed_found: number } = { status: "unavailable", status_changes_read: 0, signed_found: 0 };
  let historyPresent = false;
  if (signedIds.size > 0) {
    const sortedIds = [...signedIds].sort((a, b) => a - b);
    let read_ = 0;
    try {
      let stopped: ScanStop | null = "page_limit";
      const ends = scanEnd(ACTIVITY_PAGE);
      for (let pageIndex = 0; pageIndex < MAX_ACTIVITY_PAGES; pageIndex++) {
        const from = pageIndex * ACTIVITY_PAGE;
        const page = activityPage(await read(activityPath(from, start, end, sortedIds)));
        read_ += page.rows.length;
        for (const activity of page.rows) {
          const change = jobStatusChange(activity, inRange);
          if (!change) continue;
          const status = change.status;
          const isSigned = (typeof status === "number" && signedIds.has(status)) || (typeof status === "string" && same(status, options.signed_status));
          if (!isSigned) continue;
          const previous = signedByHistory.get(change.id);
          if (previous === undefined || change.when < previous) signedByHistory.set(change.id, change.when);
        }
        const pageEnd = ends(from, page.rows.length, page.total);
        if (pageEnd === "complete") { stopped = null; break; }
        if (pageEnd === "cut_page") { stopped = "cut_page"; break; }
      }
      history = { status: stopped === null ? "ok" : "partial", status_changes_read: read_, signed_found: signedByHistory.size };
      if (stopped !== null) {
        const warning = scanStopWarning(stopped, `More than ${MAX_ACTIVITY_PAGES * ACTIVITY_PAGE} status changes in the period; the status history was read only in part. Use a shorter range.`, "status changes");
        if (warning) warnings.push(warning);
      }
      historyPresent = read_ > 0;
    } catch {
      history = { status: "error", status_changes_read: read_, signed_found: signedByHistory.size };
      warnings.push("The status-change history could not be read; jobs that moved past the signed status cannot be dated.");
    }
    if (history.status === "ok" && read_ === 0) {
      // Zero entries into the signed status can mean no signings or no history at all:
      // one job status change of any kind in the period tells them apart.
      try {
        const probe = activityPage(await read(activityPath(0, start, end, null, 1)));
        historyPresent = probe.rows.some((activity) => jobStatusChange(activity, inRange) !== null);
      } catch {
        historyPresent = false;
      }
      if (!historyPresent) warnings.push("JobNimbus returned no status-change history for the period; dates come from the other sources.");
    }
  }
  const historyComplete = history.status === "ok" && historyPresent;

  // 2. Jobs touched since the start of the range (a job signed in the range was updated in or after it).
  const size = Math.min(JOB_PAGE, maxPageSize);
  const jobs = new Map<string, Row>();
  let scanTotal: number | null = null;
  let scanStopped: ScanStop | null = "page_limit";
  const jobEnds = scanEnd(size);
  for (let pageIndex = 0; pageIndex < MAX_JOB_PAGES; pageIndex++) {
    const from = pageIndex * size;
    // A field may first be populated on any page. Commas cannot be encoded
    // as a single projected name, so retain full reads in that case.
    const fields = pageIndex === 0 || dateNames.some(name => name.includes(",")) ? undefined : [...REPORT_JOB_FIELDS, ...dateNames];
    const page = readPage(await read(jobPath(size, from, { must: [{ range: { date_updated: { gte: start } } }, { term: { is_active: true } }] }, fields)), size, "job");
    scanTotal = page.total;
    for (const row of page.rows) {
      const updated = num(row.date_updated);
      if (row.is_active === false || (updated !== null && updated < start)) continue;
      jobs.set(row.jnid as string, row);
    }
    const pageEnd = jobEnds(from, page.rows.length, page.total);
    if (pageEnd === "complete") { scanStopped = null; break; }
    if (pageEnd === "cut_page") { scanStopped = "cut_page"; break; }
  }
  if (scanStopped !== null) {
    const warning = scanStopWarning(scanStopped, `More than ${MAX_JOB_PAGES * size} jobs were updated since ${first}; only the most recently updated ones were checked. Use a more recent or shorter range.`, "jobs");
    if (warning) warnings.push(warning);
  }

  // 3. Estimates e-signed in the range (JobNimbus e-signature).
  const signedEstimates = new Map<string, Row[]>();
  let estimatesStatus: "ok" | "partial" | "error" = "ok";
  try {
    const page = readPage(await read(estimatePath(ESTIMATE_PAGE, { must: [{ range: { date_signed: { gte: start, lt: end } } }, { term: { is_active: true } }] })), ESTIMATE_PAGE, "estimate");
    const estimateEnd = scanEnd(ESTIMATE_PAGE)(0, page.rows.length, page.total);
    if (estimateEnd !== "complete") {
      estimatesStatus = "partial";
      warnings.push(estimateEnd === "cut_page"
        ? cutPageWarning("e-signed estimates")
        : page.total !== null
          ? "More e-signed estimates exist than one page; some may be missing."
          : "One page of e-signed estimates was full and JobNimbus gave no count, so some may be missing.");
    }
    for (const estimate of page.rows) {
      if (!inRange(unixSeconds(estimate.date_signed)) || estimate.is_active === false) continue;
      for (const jobId of relatedJobIds(estimate)) signedEstimates.set(jobId, [...(signedEstimates.get(jobId) ?? []), estimate]);
    }
  } catch {
    estimatesStatus = "error";
    warnings.push("E-signed estimates could not be read; contracts signed electronically in JobNimbus may be missing.");
  }

  // Jobs found only through history or e-signed estimates (not in the scanned pages).
  const missing = [...new Set([...signedByHistory.keys(), ...signedEstimates.keys()])].filter((id) => !jobs.has(id));
  let missingComplete = true;
  if (missing.length) {
    try {
      const ids = missing.slice(0, size);
      const extra = readPage(await read(jobPath(ids.length, 0, { must: [{ terms: { jnid: ids } }] })), size, "job");
      for (const row of extra.rows) if (row.is_active !== false) jobs.set(row.jnid as string, row);
      if (cutLookup(ids.length, extra.rows.length, extra.total)) {
        missingComplete = false;
        warnings.push(cutPageWarning("signed jobs"));
      }
      if (missing.length > size) {
        missingComplete = false;
        warnings.push(`${missing.length - size} signed jobs could not be loaded; use a shorter range.`);
      }
    } catch {
      missingComplete = false;
      warnings.push("Some signed jobs could not be loaded; totals may be missing them.");
    }
  }

  // 4. Date each job from the best evidence.
  const detectedFields = new Map<string, number>();
  type Hit = { job: Row; signed: number; source: string };
  const hits: Hit[] = [];
  const review: Row[] = [];
  let dateConflict = false;
  for (const job of jobs.values()) {
    const fields = detectedDates.map(field => ({ key: field.label, ...dateValue(job, field) })).filter(field => field.present);
    for (const field of fields) detectedFields.set(field.key, (detectedFields.get(field.key) ?? 0) + (field.value !== null ? 1 : 0));
    if (!workflowWanted(job)) continue;

    let dated: { signed: number; source: string } | null = null;
    const explicit = explicitField && dateValue(job, explicitField);
    if (explicit ? explicit.invalid : fields.some(field => field.invalid)) dateConflict = true;
    if (explicit && explicit.value !== null) dated = { signed: explicit.value, source: `job_field:${requested}` };
    const fromHistory = signedByHistory.get(job.jnid as string);
    if (!dated && fromHistory !== undefined) dated = { signed: fromHistory, source: "status_history" };
    const field = explicit ? undefined : fields.find((f) => f.value !== null);
    if (!dated && field && field.value !== null) dated = { signed: field.value, source: `job_field:${field.key}` };
    if (!dated) {
      const estimate = (signedEstimates.get(job.jnid as string) ?? [])
        .map((e) => unixSeconds(e.date_signed)).filter((t): t is number => t !== null).sort((a, b) => a - b)[0];
      if (estimate !== undefined) dated = { signed: estimate, source: "estimate_esigned" };
    }
    const changed = unixSeconds(job.date_status_change);
    if (!dated && same(job.status_name, options.signed_status) && changed !== null) {
      dated = { signed: changed, source: "status_change_to_signed" };
    }
    if (dated) {
      if (inRange(dated.signed)) hits.push({ job, ...dated });
      continue;
    }
    const info = typeof job.record_type_name === "string" ? workflows.get(job.record_type_name.toLowerCase()) : undefined;
    const past = info && typeof job.status_name === "string" && info.pastSigned.has(job.status_name.toLowerCase());
    // With a complete status history, a job past the signed status without a signing in the range was signed earlier.
    if (past && changed !== null && changed >= start && !historyComplete) review.push(job);
  }

  // 5. Contract value: the job's approved total (as in the sales report), else the sum of its
  // accepted estimates, else its latest estimate. A job can have several approved estimates.
  const accepted = new Map<string, Map<string, Row>>();
  const valueIds = [...new Set([...hits.map((h) => h.job.jnid as string), ...review.map((j) => j.jnid as string)])];
  let valueLookupFailed = false;
  let valueLookupCut = false;
  let valueLookupFull = false;
  let valueLookupNoCount = false;
  for (let i = 0; i < valueIds.length; i += 50) {
    const ids = valueIds.slice(i, i + 50);
    try {
      const page = readPage(await read(estimatePath(ESTIMATE_PAGE, { must: [{ terms: { "related.id": ids } }, { term: { is_active: true } }] })), ESTIMATE_PAGE, "estimate");
      const estimateEnd = scanEnd(ESTIMATE_PAGE)(0, page.rows.length, page.total);
      if (estimateEnd === "cut_page") valueLookupCut = true;
      else if (estimateEnd !== "complete") {
        if (page.total !== null) valueLookupFull = true;
        else valueLookupNoCount = true;
      }
      for (const estimate of page.rows) {
        if (estimate.is_active === false) continue;
        const acceptedEstimate = unixSeconds(estimate.date_signed) !== null || estimate.esigned === true ||
          (typeof estimate.status_name === "string" && ACCEPTED_ESTIMATE.test(estimate.status_name) && !NOT_ACCEPTED_ESTIMATE.test(estimate.status_name));
        if (!acceptedEstimate || num(estimate.total) === null) continue;
        for (const jobId of relatedJobIds(estimate)) {
          if (!ids.includes(jobId)) continue;
          accepted.set(jobId, (accepted.get(jobId) ?? new Map<string, Row>()).set(estimate.jnid as string, estimate));
        }
      }
    } catch {
      valueLookupFailed = true;
    }
  }
  if (valueLookupFailed) warnings.push("Some estimates could not be read; those contract values come from job totals.");
  if (valueLookupCut) warnings.push(cutPageWarning("estimates"));
  if (valueLookupFull) warnings.push("Some jobs have more estimates than one page; their contract value may be too low.");
  if (valueLookupNoCount) warnings.push("One page of estimates was full and JobNimbus gave no count, so some may be missing.");

  const valueOf = (job: Row): { value: number | null; source: string | null; estimate_number: string | null } => {
    const estimates = [...(accepted.get(job.jnid as string)?.values() ?? [])];
    const numbers = estimates.map((e) => str(e.number, 64)).filter((n): n is string => n !== null).join(", ") || null;
    const approved = num(job.approved_estimate_total);
    if (approved !== null && approved > 0) return { value: cents(approved), source: "job.approved_estimate_total", estimate_number: numbers };
    if (estimates.length) {
      return {
        value: cents(estimates.reduce((sum, e) => sum + (num(e.total) as number), 0)),
        source: estimates.length === 1 ? `estimate (${str(estimates[0]!.status_name, 64) ?? "accepted"})` : `sum of ${estimates.length} accepted estimates`,
        estimate_number: numbers,
      };
    }
    const lastEstimate = num(job.last_estimate);
    if (lastEstimate !== null && lastEstimate > 0) return { value: cents(lastEstimate), source: "job.last_estimate (latest estimate, not confirmed as the signed one)", estimate_number: null };
    return { value: null, source: null, estimate_number: null };
  };
  const summary = (job: Row) => ({
    jnid: job.jnid as string,
    number: str(job.number, 32),
    name: str(job.name),
    workflow: str(job.record_type_name, 128),
    status: str(job.status_name, 128),
    client: isRow(job.primary) ? str(job.primary.name) : null,
    sales_rep: str(job.sales_rep_name, 128),
  });

  hits.sort((a, b) => a.signed - b.signed);
  const contracts = hits.map((hit) => {
    const value = valueOf(hit.job);
    return { ...summary(hit.job), signed_date: localDate(hit.signed), signed_date_source: hit.source, contract_value: value.value, value_source: value.source, estimate_number: value.estimate_number };
  });

  const byWorkflow = new Map<string, { workflow: string; count: number; total_contract_value: number; missing_value: number }>();
  for (const contract of contracts) {
    const key = contract.workflow ?? "(no workflow)";
    const entry = byWorkflow.get(key) ?? { workflow: key, count: 0, total_contract_value: 0, missing_value: 0 };
    entry.count += 1;
    if (contract.contract_value === null) entry.missing_value += 1;
    else entry.total_contract_value = cents(entry.total_contract_value + contract.contract_value);
    byWorkflow.set(key, entry);
  }

  const needsReview = review.slice(0, MAX_REVIEW).map((job) => {
    const value = valueOf(job);
    return { ...summary(job), status_changed: localDate(unixSeconds(job.date_status_change) as number), contract_value: value.value, value_source: value.source, reason: `Already past "${options.signed_status}"; JobNimbus does not keep the date it was signed. Check the job's activity history.` };
  });
  if (review.length > MAX_REVIEW) warnings.push(`${review.length - MAX_REVIEW} more jobs need review but are not listed.`);
  if (contracts.length > MAX_LISTED) warnings.push(`Only the first ${MAX_LISTED} contracts are listed; totals include all ${contracts.length}.`);

  if (dateConflict) warnings.push("Invalid or conflicting job dates were ignored. Check the records before relying on totals.");
  const detected = [...detectedFields.entries()].map(([name, withDate]) => ({ name, jobs_with_a_date: withDate }));
  return {
    period: { from: first, to: last, time_zone: OFFICE_TIME_ZONE },
    signed_status: options.signed_status,
    workflows_filter: options.workflows ?? "all",
    how_dates_are_found: "In order: signed_date_field if given; the job's status history (when it moved into the signed status, even if it moved on later); a detected job date field about signing; an estimate e-signed in JobNimbus; or the last status change if the job is still in the signed status. needs_review lists jobs that could not be dated (only when the history is unavailable); they are not in the totals.",
    status_history: history,
    total: { count: contracts.length, total_contract_value: cents(contracts.reduce((sum, c) => sum + (c.contract_value ?? 0), 0)), missing_value: contracts.filter((c) => c.contract_value === null).length },
    by_workflow: [...byWorkflow.values()].sort((a, b) => b.count - a.count),
    contracts: contracts.slice(0, MAX_LISTED),
    needs_review_count: review.length,
    needs_review: needsReview,
    date_fields_detected: detected,
    jobs_checked: jobs.size,
    jobs_updated_since_start: scanTotal,
    esigned_estimates_lookup: estimatesStatus,
    complete: datesKnown && !dateConflict && scanStopped === null && estimatesStatus === "ok" && missingComplete && !valueLookupFailed && !valueLookupCut && !valueLookupFull && !valueLookupNoCount && review.length === 0 && (historyComplete || signedIds.size === 0),
    warnings,
  };
}
