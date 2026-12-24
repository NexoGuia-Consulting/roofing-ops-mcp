import { z } from "zod";
import { JobNimbusApiError } from "./errors.js";
import { BUSINESS_PROFILE, OFFICE_TIME_ZONE } from "../business/profile.js";
import { cutLookup, cutPageWarning, scanEnd, scanStopWarning, type ScanStop } from "./paging.js";

/**
 * Read-only follow-up list for estimates: jobs currently in the estimate status
 * (default from the business profile) with
 *  - the date the job moved into that status (job.date_status_change, valid
 *    because the job is still in it), and
 *  - the date each estimate was sent digitally through JobNimbus (an estimate
 *    in status "Sent": its date_status_change is when it became Sent).
 * Jobs in another status that have an estimate still "Sent" are included too
 * (a digital send is recorded whatever the job status).
 * Days waiting count from the later of the two, so the oldest come first.
 *
 * The job scan is capped. It reads the jobs that moved into the status longest
 * ago first, or the most recent ones when only recent waits are asked for
 * (max_days_waiting), so a cut list still holds the jobs the question is about.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TEXT = /^[^\u0000-\u001f\u007f]+$/;
const JOB_PAGE = 100;
const MAX_JOB_PAGES = 3;
const ESTIMATE_CHUNK = 20;
const MAX_CHUNK_PAGES = 3;
/** Jobs in earlier statuses are found through "Sent" estimates updated in this window (or max_days_waiting). */
const DEFAULT_SENT_LOOKBACK_DAYS = 365;
const ESTIMATE_PAGE = 100;
const MAX_SENT_PAGES = 5;
const MAX_EXTRA_JOBS = 300;
const DAY = 86_400;
/** Job statuses past the estimate stage: their old "Sent" estimates need no follow-up. */
const PAST_ESTIMATE = /lost|cancel|declin|dead|complet|closed|paid|signed|contract|production|invoic|warranty|sold/i;
const JOB_FIELDS = "jnid,number,name,is_active,record_type_name,status_name,date_status_change,date_updated,primary,sales_rep_name,address_line1,city";

export const estimateFollowupsSchema = z.object({
  status: z.string().trim().min(1).max(128).regex(TEXT).default(BUSINESS_PROFILE.reports.estimateStatus)
    .describe("Job status for presented/sent estimates"),
  workflows: z.array(z.string().trim().min(1).max(128).regex(TEXT)).min(1).max(10).optional()
    .describe("Job workflows to include, e.g. [\"Retail\", \"Insurance\"]; default all"),
  min_days_waiting: z.number().int().min(0).max(3650).optional()
    .describe("Only jobs waiting at least this many days since the later of: moved to the status, or estimate sent"),
  max_days_waiting: z.number().int().min(0).max(3650).optional()
    .describe("Only jobs waiting at most this many days (e.g. 60 to leave out stale old estimates)"),
  limit: z.number().int().min(1).max(50).default(25),
  from: z.number().int().min(0).max(1000).default(0).describe("Offset in the sorted list; use next_from"),
}).strict();

export type EstimateFollowupsInput = z.input<typeof estimateFollowupsSchema>;

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const str = (value: unknown, max = 256): string | null =>
  typeof value === "string" && value !== "" ? value.slice(0, max) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
const same = (a: unknown, b: string) => typeof a === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
const unixSeconds = (value: unknown): number | null => {
  const n = num(value);
  return n !== null && n >= 946_684_800 && n < 4_102_444_800 ? n : null;
};
const localDate = (seconds: number | null) => seconds === null ? null
  : new Intl.DateTimeFormat("en-CA", { timeZone: OFFICE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(seconds * 1000));

function readPage(value: unknown, size: number, label: string): { rows: Row[]; total: number | null } {
  if (!isRow(value) || !Array.isArray(value.results) || value.results.length > size ||
      !value.results.every((row) => isRow(row) && typeof row.jnid === "string" && ID.test(row.jnid))) {
    throw new JobNimbusApiError(`JobNimbus returned an invalid ${label} page.`);
  }
  return { rows: value.results as Row[], total: typeof value.count === "number" && Number.isSafeInteger(value.count) ? value.count : null };
}

export async function estimateFollowups(input: EstimateFollowupsInput, maxPageSize: number, read: Read, now: () => number = () => Date.now()) {
  const parsed = estimateFollowupsSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new JobNimbusApiError(`Invalid follow-up input: ${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "check the fields"}.`);
  }
  const options = parsed.data;
  const today = Math.floor(now() / 1000);
  const warnings: string[] = [];
  const wanted = options.workflows?.map((w) => w.toLowerCase());

  // 1. Account settings: the exact workflow names and the order of their statuses.
  const workflowNames = new Map<string, string>();
  const order = new Map<string, { statuses: Map<string, number>; estimateOrder: number | null }>();
  try {
    const settings = await read("account/settings");
    for (const workflow of isRow(settings) && Array.isArray(settings.workflows) ? settings.workflows : []) {
      if (!isRow(workflow) || workflow.object_type !== "job" || typeof workflow.name !== "string") continue;
      workflowNames.set(workflow.name.toLowerCase(), workflow.name);
      const statuses = new Map<string, number>();
      for (const status of Array.isArray(workflow.status) ? workflow.status : []) {
        if (isRow(status) && typeof status.name === "string" && typeof status.order === "number") statuses.set(status.name.toLowerCase(), status.order);
      }
      order.set(workflow.name.toLowerCase(), { statuses, estimateOrder: statuses.get(options.status.toLowerCase()) ?? null });
    }
  } catch {
    warnings.push("Account settings could not be read; jobs past the estimate stage were filtered by status name only.");
  }

  // 1a. Jobs currently in the status.
  const size = Math.min(JOB_PAGE, maxPageSize);
  const newestFirst = options.max_days_waiting !== undefined;
  const jobMust: Row[] = [{ term: { is_active: true } }, { terms: { status_name: [options.status] } }];
  // Sent only with the exact names from settings; every row is re-checked locally anyway.
  const exactWorkflows = wanted?.map((w) => workflowNames.get(w));
  const filterByWorkflow = exactWorkflows !== undefined && exactWorkflows.every((name) => name !== undefined);
  if (filterByWorkflow) jobMust.push({ terms: { record_type_name: exactWorkflows } });
  const jobs: Row[] = [];
  let jobStopped: ScanStop | null = "page_limit";
  const jobEnds = scanEnd(size);
  for (let pageIndex = 0; pageIndex < MAX_JOB_PAGES; pageIndex++) {
    const from = pageIndex * size;
    const query = new URLSearchParams({
      size: String(size), from: String(from), fields: JOB_FIELDS, sort_field: "date_status_change", sort_direction: newestFirst ? "desc" : "asc",
      filter: JSON.stringify({ must: jobMust }),
    });
    const page = readPage(await read(`jobs?${query}`), size, "job");
    for (const row of page.rows) {
      if (row.is_active === false || !same(row.status_name, options.status)) continue;
      if (wanted && !(typeof row.record_type_name === "string" && wanted.includes(row.record_type_name.toLowerCase()))) continue;
      jobs.push(row);
    }
    const pageEnd = jobEnds(from, page.rows.length, page.total);
    if (pageEnd === "complete") { jobStopped = null; break; }
    if (pageEnd === "cut_page") { jobStopped = "cut_page"; break; }
  }
  if (jobStopped !== null) {
    const warning = scanStopWarning(jobStopped, `More than ${MAX_JOB_PAGES * size} jobs match "${options.status}"; only the ${MAX_JOB_PAGES * size} that moved to it ${newestFirst ? "most recently" : "longest ago"} were checked.${wanted ? "" : " Filter by workflow."}`, "jobs");
    if (warning) warnings.push(warning);
  }

  // 1b. Estimates still "Sent" on jobs in an EARLIER status (e.g. Lead): a digital send before the job moved.
  // Jobs past the estimate status (signed, materials ordered, scheduled...) keep old "Sent" estimates but need no follow-up.
  const estimates = new Map<string, Row[]>();
  let estimatesStatus = "ok" as "ok" | "partial" | "error";
  const jobIds = new Set(jobs.map((job) => job.jnid as string));
  const sentElsewhere = new Set<string>();
  let skippedPast = 0;
  let sentComplete = true;
  const beforeEstimateStage = (row: Row): boolean => {
    const status = typeof row.status_name === "string" ? row.status_name : "";
    if (PAST_ESTIMATE.test(status)) return false;
    const info = typeof row.record_type_name === "string" ? order.get(row.record_type_name.toLowerCase()) : undefined;
    const position = info?.statuses.get(status.toLowerCase());
    if (info && info.estimateOrder !== null && position !== undefined) return position < info.estimateOrder;
    return true;
  };
  const sentSince = today - ((options.max_days_waiting ?? DEFAULT_SENT_LOOKBACK_DAYS) + 1) * DAY;
  try {
    const sentEnds = scanEnd(ESTIMATE_PAGE);
    for (let pageIndex = 0; pageIndex < MAX_SENT_PAGES; pageIndex++) {
      const from = pageIndex * ESTIMATE_PAGE;
      // An estimate sent within the window was updated within it too (sending updates it).
      const query = new URLSearchParams({ size: String(ESTIMATE_PAGE), from: String(from), sort_field: "date_updated", sort_direction: "desc", filter: JSON.stringify({ must: [{ term: { is_active: true } }, { terms: { status_name: ["Sent"] } }, { range: { date_updated: { gte: sentSince } } }] }) });
      const page = readPage(await read(`v2/estimates?${query}`), ESTIMATE_PAGE, "estimate");
      for (const estimate of page.rows) {
        if (estimate.is_active === false || !same(estimate.status_name, "Sent")) continue;
        for (const ref of (Array.isArray(estimate.related) ? estimate.related : []).filter(isRow)) {
          if (ref.type === "job" && typeof ref.id === "string" && ID.test(ref.id) && !jobIds.has(ref.id)) sentElsewhere.add(ref.id);
        }
      }
      const pageEnd = sentEnds(from, page.rows.length, page.total);
      if (pageEnd === "complete") break;
      if (pageEnd === "cut_page") {
        sentComplete = false;
        warnings.push(cutPageWarning("estimates"));
        break;
      }
      if (pageIndex === MAX_SENT_PAGES - 1) {
        sentComplete = false;
        warnings.push(`More than ${MAX_SENT_PAGES * ESTIMATE_PAGE} estimates are in "Sent"; only the most recently updated were checked for jobs in earlier statuses.`);
      }
    }
    const extra = [...sentElsewhere];
    for (let i = 0; i < Math.min(extra.length, MAX_EXTRA_JOBS); i += size) {
      const chunk = extra.slice(i, i + size);
      const query2 = new URLSearchParams({ size: String(chunk.length), from: "0", fields: JOB_FIELDS, filter: JSON.stringify({ must: [{ terms: { jnid: chunk } }] }) });
      const extraPage = readPage(await read(`jobs?${query2}`), chunk.length, "job");
      if (cutLookup(chunk.length, extraPage.rows.length, extraPage.total)) {
        sentComplete = false;
        warnings.push(cutPageWarning("jobs"));
      }
      for (const row of extraPage.rows) {
        if (row.is_active === false || jobIds.has(row.jnid as string)) continue;
        if (wanted && !(typeof row.record_type_name === "string" && wanted.includes(row.record_type_name.toLowerCase()))) continue;
        // A job in the status itself is here only when the capped scan above missed it.
        if (!same(row.status_name, options.status) && !beforeEstimateStage(row)) { skippedPast += 1; continue; }
        jobs.push(row);
        jobIds.add(row.jnid as string);
      }
    }
    if (extra.length > MAX_EXTRA_JOBS) { sentComplete = false; warnings.push(`Only ${MAX_EXTRA_JOBS} jobs with "Sent" estimates in other statuses were checked.`); }
  } catch {
    sentComplete = false;
    warnings.push("Sent estimates on jobs in other statuses could not be read; only jobs in the status are listed.");
  }

  // 2. Estimates of all listed jobs, to find the ones sent digitally.
  const ids = jobs.map((job) => job.jnid as string);
  let estimatesCut = false;
  for (let i = 0; i < ids.length; i += ESTIMATE_CHUNK) {
    const chunk = ids.slice(i, i + ESTIMATE_CHUNK);
    try {
      const seen = new Set<string>();
      const estimateEnds = scanEnd(ESTIMATE_PAGE);
      for (let pageIndex = 0; pageIndex < MAX_CHUNK_PAGES; pageIndex++) {
        const from = pageIndex * ESTIMATE_PAGE;
        const query = new URLSearchParams({ size: String(ESTIMATE_PAGE), from: String(from), filter: JSON.stringify({ must: [{ terms: { "related.id": chunk } }, { term: { is_active: true } }] }) });
        const page = readPage(await read(`v2/estimates?${query}`), ESTIMATE_PAGE, "estimate");
        for (const estimate of page.rows) {
          if (estimate.is_active === false || seen.has(estimate.jnid as string)) continue;
          seen.add(estimate.jnid as string);
          const related = (Array.isArray(estimate.related) ? estimate.related : []).filter(isRow);
          for (const ref of related) {
            if (ref.type === "job" && typeof ref.id === "string" && chunk.includes(ref.id)) estimates.set(ref.id, [...(estimates.get(ref.id) ?? []), estimate]);
          }
        }
        const pageEnd = estimateEnds(from, page.rows.length, page.total);
        if (pageEnd === "complete") break;
        if (pageEnd === "cut_page") {
          if (estimatesStatus === "ok") estimatesStatus = "partial";
          estimatesCut = true;
          break;
        }
        if (pageIndex === MAX_CHUNK_PAGES - 1 && estimatesStatus === "ok") estimatesStatus = "partial";
      }
    } catch {
      estimatesStatus = "error";
    }
  }
  if (estimatesStatus === "error") warnings.push("Some estimates could not be read; their digital sent dates may be missing (not proof they were not sent).");
  if (estimatesStatus === "partial") {
    warnings.push(estimatesCut
      ? cutPageWarning("estimates")
      : "Some jobs have more estimates than one page; a digital sent date may be missing.");
  }

  // 3. Dates and days waiting.
  const rows = jobs.map((job) => {
    const moved = unixSeconds(job.date_status_change);
    const jobEstimates = estimates.get(job.jnid as string) ?? [];
    const sent = jobEstimates
      .filter((e) => same(e.status_name, "Sent"))
      .map((e) => ({ number: str(e.number, 64), total: num(e.total), sent: unixSeconds(e.date_status_change) ?? unixSeconds(e.date_sign_requested) }))
      .sort((a, b) => (b.sent ?? 0) - (a.sent ?? 0));
    const lastSent = sent[0]?.sent ?? null;
    const inStatus = same(job.status_name, options.status);
    const lastTouch = Math.max(inStatus ? moved ?? 0 : 0, lastSent ?? 0) || null;
    return {
      jnid: job.jnid as string,
      number: str(job.number, 32),
      name: str(job.name),
      workflow: str(job.record_type_name, 128),
      client: isRow(job.primary) ? str(job.primary.name) : null,
      sales_rep: str(job.sales_rep_name, 128),
      job_status: str(job.status_name, 128),
      // Only meaningful while the job is still in the status.
      moved_to_status_date: same(job.status_name, options.status) ? localDate(moved) : null,
      estimates_sent_digitally: sent.slice(0, 5).map((e) => ({ number: e.number, total: e.total, sent_date: localDate(e.sent) })),
      last_sent_digitally_date: localDate(lastSent),
      other_estimates: jobEstimates.filter((e) => !same(e.status_name, "Sent")).slice(0, 5).map((e) => ({ number: str(e.number, 64), status: str(e.status_name, 64), total: num(e.total) })),
      days_waiting: lastTouch === null ? null : Math.max(0, Math.floor((today - lastTouch) / DAY)),
    };
  });
  const filtered = rows.filter((r) =>
    (options.min_days_waiting === undefined || (r.days_waiting !== null && r.days_waiting >= options.min_days_waiting)) &&
    (options.max_days_waiting === undefined || (r.days_waiting !== null && r.days_waiting <= options.max_days_waiting)));
  filtered.sort((a, b) => (b.days_waiting ?? -1) - (a.days_waiting ?? -1));
  const pageRows = filtered.slice(options.from, options.from + options.limit);
  const hasMore = options.from + pageRows.length < filtered.length;

  return {
    status: options.status,
    workflows_filter: options.workflows ?? "all",
    today: localDate(today),
    how_dates_are_found: `moved_to_status_date: when the job moved into "${options.status}" (it is still there). sent_date: when an estimate became "Sent" in JobNimbus (digital send); estimates sent and then approved/invoiced no longer show a sent date. Jobs in an earlier status of their workflow (e.g. Lead) also appear when they have an estimate still "Sent" updated since earlier_status_jobs_scan_since (max_days_waiting, or one year); jobs already past the estimate status (signed, materials ordered, scheduled, closed, lost) are skipped (skipped_jobs_past_estimate_stage). days_waiting counts from the later of the two.`,
    total_matches: filtered.length,
    returned: pageRows.length,
    from: options.from,
    next_from: hasMore ? options.from + pageRows.length : null,
    complete: jobStopped === null && sentComplete && estimatesStatus === "ok",
    skipped_jobs_past_estimate_stage: skippedPast,
    earlier_status_jobs_scan_since: localDate(sentSince),
    results: pageRows,
    warnings,
  };
}
