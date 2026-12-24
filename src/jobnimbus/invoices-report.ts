import { z } from "zod";
import { JobNimbusApiError } from "./errors.js";
import { cutoffToUnix } from "./operational-reads.js";
import { OFFICE_TIME_ZONE } from "../business/profile.js";
import { scanEnd, scanStopWarning, type ScanStop } from "./paging.js";

/**
 * Read-only report: invoices sent (or created, or dated) in a period, with
 * their balances. JobNimbus keeps no "sent date" on an invoice once it leaves
 * the Sent status, so each invoice is dated from the best evidence and the
 * source is reported:
 *
 *  1. invoice_sent_activity: the "Invoice Sent" activity JobNimbus logs on the
 *     invoice when it is sent (GET /activities, primary.type = invoice);
 *  2. status_history: a "Status Changed" activity into Sent (status id 2);
 *  3. status_date: the invoice is still Sent and entered Sent in the period
 *     (invoice.date_status_change), used when no activity was found;
 *  4. created_date (approximate): created in the period, not Draft/Void, with no
 *     send record. Listed in needs_review: it may have been sent outside
 *     JobNimbus or not at all.
 *
 * An invoice counts as sent in the period when its FIRST send is in the
 * period; invoices first sent earlier and re-sent in the period are listed in
 * resent_in_period, not counted.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TEXT = /^[^\u0000-\u001f\u007f]+$/;
const DAY = 86_400;
const MAX_RANGE_DAYS = 370;
const INVOICE_PAGE = 100;
const MAX_SCAN_PAGES = 10;
const ACTIVITY_PAGE = 100;
const MAX_ACTIVITY_PAGES = 10;
const ID_CHUNK = 50;
const MAX_LISTED = 50;
/** JobNimbus invoice status ids: 1 Draft, 2 Sent, 3 Open, 4 Closed, 5 Cancelled, 6 Void. */
const SENT_STATUS_ID = 2;
const KNOWN_STATUSES = ["Draft", "Sent", "Open", "Closed", "Cancelled", "Void"] as const;
/** Not real bills: excluded unless the caller names them in statuses. */
const DEFAULT_EXCLUDED = new Set(["draft", "void", "cancelled"]);
const SEND_ACTIVITY_TYPES = ["Invoice Sent", "Status Changed"];
const INVOICE_FIELDS = "jnid,number,status,status_name,is_active,date_created,date_updated,date_status_change,date_invoice,date_due,date_paid_in_full,total,total_paid,due,related";
const ACTIVITY_FIELDS = "jnid,primary,record_type_name,is_status_change,is_active,date_created";

export const invoicesReportSchema = z.object({
  from_date: z.string().trim().regex(DATE).describe("First day YYYY-MM-DD (inclusive, office time)"),
  to_date: z.string().trim().regex(DATE).describe("Last day YYYY-MM-DD (inclusive, office time)"),
  date_basis: z.enum(["sent", "created", "invoice_date"]).default("sent")
    .describe("Which date must fall in the period: sent (first time the invoice was sent, default), created, or the invoice date"),
  statuses: z.array(z.string().trim().min(1).max(32).regex(TEXT)).min(1).max(6).optional()
    .describe(`Current invoice statuses to include (${KNOWN_STATUSES.join(", ")}); default all except Draft, Void and Cancelled`),
  only_with_balance: z.boolean().default(false).describe("Only invoices with a balance due above zero"),
  limit: z.number().int().min(0).max(100).default(25).describe("Invoices to list (0 = totals only)"),
  from: z.number().int().min(0).max(1000).default(0).describe("Offset in the sorted list; use next_from"),
}).strict();

export type InvoicesReportInput = z.input<typeof invoicesReportSchema>;
type Options = z.output<typeof invoicesReportSchema>;

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const validId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const str = (value: unknown, max = 256): string | null =>
  typeof value === "string" && value !== "" ? value.slice(0, max) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
const key = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : "");
const unixSeconds = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 946_684_800 && value < 4_102_444_800 ? value : null;
const amount = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
};
const cents = (value: number) => Math.round(value * 100) / 100;
const localDate = (seconds: number | null) => seconds === null ? null
  : new Intl.DateTimeFormat("en-CA", { timeZone: OFFICE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(seconds * 1000));

function nextDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

function readPage(value: unknown, size: number, label: string, listKey?: "activity"): { rows: Row[]; total: number | null } {
  // /activities answers with "activity" (documented) or "results".
  const rows = isRow(value) ? (listKey && Array.isArray(value[listKey]) ? value[listKey] : value.results) : undefined;
  if (!isRow(value) || !Array.isArray(rows) || rows.length > size || !rows.every((row) => isRow(row) && validId(row.jnid))) {
    throw new JobNimbusApiError(`JobNimbus returned an invalid ${label} page.`);
  }
  return { rows: rows as Row[], total: typeof value.count === "number" && Number.isSafeInteger(value.count) ? value.count : null };
}

function invoicePath(filter: Row, from: number, size: number, sortField?: string): string {
  const query = new URLSearchParams({ size: String(size), from: String(from), fields: INVOICE_FIELDS, filter: JSON.stringify(filter) });
  if (sortField) { query.set("sort_field", sortField); query.set("sort_direction", "asc"); }
  return `v2/invoices?${query}`;
}

function activityPath(filter: Row, from: number): string {
  return `activities?${new URLSearchParams({
    size: String(ACTIVITY_PAGE), from: String(from), fields: ACTIVITY_FIELDS, sort_field: "date_created", sort_direction: "asc",
    filter: JSON.stringify(filter),
  })}`;
}

type SendSource = "invoice_sent_activity" | "status_history";
interface Send { at: number; source: SendSource }

/** A send record on an invoice: the "Invoice Sent" activity or a status change into Sent. */
function sendOf(activity: Row): { invoiceId: string; send: Send } | null {
  const primary = isRow(activity.primary) ? activity.primary : undefined;
  const at = unixSeconds(activity.date_created);
  if (!primary || primary.type !== "invoice" || !validId(primary.id) || at === null || activity.is_active === false) return null;
  if (activity.record_type_name === "Invoice Sent") return { invoiceId: primary.id, send: { at, source: "invoice_sent_activity" } };
  const status = primary.new_status;
  const toSent = status === SENT_STATUS_ID || (typeof status === "string" && key(status) === "sent");
  if (activity.is_status_change === true && toSent) return { invoiceId: primary.id, send: { at, source: "status_history" } };
  return null;
}

/** Reads every page of send activities matching the filter; local re-check with accept(). */
async function readSends(read: Read, filter: Row, accept: (invoiceId: string, at: number) => boolean, into: Map<string, Send[]>): Promise<ScanStop | null> {
  const ends = scanEnd(ACTIVITY_PAGE);
  for (let pageIndex = 0; pageIndex < MAX_ACTIVITY_PAGES; pageIndex++) {
    const from = pageIndex * ACTIVITY_PAGE;
    const page = readPage(await read(activityPath(filter, from)), ACTIVITY_PAGE, "activity", "activity");
    for (const activity of page.rows) {
      const found = sendOf(activity);
      if (!found || !accept(found.invoiceId, found.send.at)) continue;
      into.set(found.invoiceId, [...(into.get(found.invoiceId) ?? []), found.send]);
    }
    const end = ends(from, page.rows.length, page.total);
    if (end === "complete") return null;
    if (end === "cut_page") return "cut_page";
  }
  return "page_limit";
}

/** Bounded invoice scan with a range filter; rows are re-checked with accept(). */
async function scanInvoices(read: Read, filter: Row, sortField: string, accept: (row: Row) => boolean, into: Map<string, Row>): Promise<ScanStop | null> {
  const ends = scanEnd(INVOICE_PAGE);
  for (let pageIndex = 0; pageIndex < MAX_SCAN_PAGES; pageIndex++) {
    const from = pageIndex * INVOICE_PAGE;
    const page = readPage(await read(invoicePath(filter, from, INVOICE_PAGE, sortField)), INVOICE_PAGE, "invoice");
    for (const row of page.rows) if (accept(row)) into.set(row.jnid as string, row);
    const end = ends(from, page.rows.length, page.total);
    if (end === "complete") return null;
    if (end === "cut_page") return "cut_page";
  }
  return "page_limit";
}

function period(options: Options) {
  const start = cutoffToUnix(options.from_date);
  const end = cutoffToUnix(nextDay(options.to_date));
  if (end <= start) throw new JobNimbusApiError("to_date must be on or after from_date.");
  if (end - start > MAX_RANGE_DAYS * DAY) throw new JobNimbusApiError("The report covers at most one year; use a shorter range.");
  return { start, end };
}

function ref(row: Row, type: string) {
  const found = (Array.isArray(row.related) ? row.related : []).find((r): r is Row => isRow(r) && r.type === type && validId(r.id));
  return found ?? null;
}

interface Dated { at: number | null; source: SendSource | "status_date" | "created_date" | null; confidence: "exact" | "approximate" | null; times: number; last: number | null }

export async function invoicesReport(input: InvoicesReportInput, read: Read, now: () => number = () => Date.now()) {
  const parsed = invoicesReportSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new JobNimbusApiError(`Invalid invoices report input: ${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "check the fields"}.`);
  }
  const options = parsed.data;
  const { start, end } = period(options);
  const inRange = (t: number | null) => t !== null && t >= start && t < end;
  const today = Math.floor(now() / 1000);
  const warnings: string[] = [];
  let complete = true;

  const known = new Set(KNOWN_STATUSES.map((s) => s.toLowerCase()));
  const unknown = (options.statuses ?? []).filter((s) => !known.has(key(s)));
  if (unknown.length) throw new JobNimbusApiError(`Unknown invoice status: ${unknown.join(", ")}. Valid statuses: ${KNOWN_STATUSES.join(", ")}.`);
  const wanted = options.statuses ? new Set(options.statuses.map(key)) : null;
  const statusIncluded = (row: Row) => wanted ? wanted.has(key(row.status_name)) : !DEFAULT_EXCLUDED.has(key(row.status_name));

  const invoices = new Map<string, Row>();
  const sendsInPeriod = new Map<string, Send[]>();
  const earlierSends = new Map<string, Send[]>();
  const allSends = new Map<string, Send[]>();
  const uncheckedEarlier = new Set<string>();
  let historyStatus: "ok" | "partial" | "error" | "not_needed" = "not_needed";
  let scansFailed = 0;
  const activeRow = (row: Row) => row.is_active !== false;

  if (options.date_basis === "sent") {
    // 1. Send records in the period (whatever the invoice's status is now).
    historyStatus = "ok";
    try {
      const filter = { must: [{ terms: { record_type_name: SEND_ACTIVITY_TYPES } }, { term: { "primary.type": "invoice" } }, { range: { date_created: { gte: start, lt: end } } }] };
      const sends = await readSends(read, filter, (_id, at) => inRange(at), sendsInPeriod);
      if (sends !== null) {
        historyStatus = "partial";
        const warning = scanStopWarning(sends, `More than ${MAX_ACTIVITY_PAGES * ACTIVITY_PAGE} invoice send and status records in the period; only part was read. Use a shorter range.`, "invoice send records");
        if (warning) warnings.push(warning);
      }
    } catch {
      historyStatus = "error";
      warnings.push("The invoice send history could not be read. Invoices still in Sent are dated from their status date; invoices that moved on (e.g. to Open after a partial payment) may be missing.");
    }

    // 2. Earlier sends of those invoices: a first send before the period means a re-send, not counted.
    let earlierStopped: ScanStop | null = null;
    let earlierFailed = false;
    for (const chunk of chunks([...sendsInPeriod.keys()], ID_CHUNK)) {
      try {
        const ids = new Set(chunk);
        const filter = { must: [{ terms: { "primary.id": chunk } }, { terms: { record_type_name: SEND_ACTIVITY_TYPES } }, { range: { date_created: { lt: start } } }] };
        const earlier = await readSends(read, filter, (id, at) => ids.has(id) && at < start, earlierSends);
        if (earlier !== null) {
          historyStatus = "partial";
          earlierStopped = earlierStopped ?? earlier;
          for (const id of chunk) if (!earlierSends.has(id)) uncheckedEarlier.add(id);
        }
      } catch {
        if (historyStatus !== "error") historyStatus = "partial";
        earlierFailed = true;
        for (const id of chunk) uncheckedEarlier.add(id);
      }
    }
    if (earlierStopped === "cut_page") {
      warnings.push("Earlier send records were not read in full. Invoices may be counted as first sent in the period although they were sent before, so the count may be too high. Repeat the same call.");
    } else if (earlierStopped === "page_limit") {
      warnings.push(`More than ${MAX_ACTIVITY_PAGES * ACTIVITY_PAGE} earlier send records for some invoices; only part was read. Invoices may be counted as first sent in the period although they were sent before, so the count may be too high. Use a shorter range.`);
    }
    if (earlierFailed) warnings.push("Earlier send records could not be read for some invoices; they are counted as first sent in the period and listed in needs_review.");

    // 3. Invoices still Sent that entered Sent in the period, and invoices created in the period.
    try {
      const sentScan = await scanInvoices(read, { must: [{ terms: { status_name: ["Sent"] } }, { range: { date_status_change: { gte: start, lt: end } } }] }, "date_status_change",
        (row) => key(row.status_name) === "sent" && inRange(unixSeconds(row.date_status_change)) && activeRow(row), invoices);
      if (sentScan !== null) {
        complete = false;
        const warning = scanStopWarning(sentScan, "More invoices entered Sent in the period than one scan covers; use a shorter range.", "invoices");
        if (warning) warnings.push(warning);
      }
    } catch {
      complete = false;
      scansFailed += 1;
      warnings.push("Invoices currently in Sent could not be read.");
    }
    try {
      const createdScan = await scanInvoices(read, { must: [{ range: { date_created: { gte: start, lt: end } } }] }, "date_created",
        (row) => inRange(unixSeconds(row.date_created)) && activeRow(row), invoices);
      if (createdScan !== null) {
        complete = false;
        const warning = scanStopWarning(createdScan, "More invoices were created in the period than one scan covers; invoices without a send record may be missing. Use a shorter range.", "invoices");
        if (warning) warnings.push(warning);
      }
    } catch {
      complete = false;
      scansFailed += 1;
      warnings.push("Invoices created in the period could not be read; invoices without a send record may be missing.");
    }
    // An error is never an empty report.
    if (historyStatus === "error" && scansFailed === 2) throw new JobNimbusApiError("JobNimbus invoices and their send history could not be read.");

    // 4. The invoices behind the send records that the scans did not return.
    const missing = [...sendsInPeriod.keys()].filter((id) => !invoices.has(id));
    for (const chunk of chunks(missing, ID_CHUNK)) {
      try {
        const ids = new Set(chunk);
        const page = readPage(await read(invoicePath({ must: [{ terms: { jnid: chunk } }] }, 0, chunk.length)), chunk.length, "invoice");
        for (const row of page.rows) if (ids.has(row.jnid as string)) invoices.set(row.jnid as string, row);
      } catch {
        // Counted below as unreadable.
      }
    }
    const unreadable = missing.filter((id) => !invoices.has(id)).length;
    if (unreadable > 0) {
      complete = false;
      warnings.push(`${unreadable} invoice(s) with a send record in the period could not be read (deleted, hidden by the API key's access, or a read error); they are not counted.`);
    }
    for (const [id, sends] of sendsInPeriod) allSends.set(id, [...(earlierSends.get(id) ?? []), ...sends]);
  } else {
    // created / invoice_date: one bounded scan on that date.
    const field = options.date_basis === "created" ? "date_created" : "date_invoice";
    try {
      const basisScan = await scanInvoices(read, { must: [{ range: { [field]: { gte: start, lt: end } } }] }, field,
        (row) => inRange(unixSeconds(row[field])) && activeRow(row), invoices);
      if (basisScan !== null) {
        complete = false;
        const warning = scanStopWarning(basisScan, `More than ${MAX_SCAN_PAGES * INVOICE_PAGE} invoices in the period; only part was read. Use a shorter range.`, "invoices");
        if (warning) warnings.push(warning);
      }
    } catch (error) {
      // An error is never an empty report.
      throw error instanceof JobNimbusApiError ? error : new JobNimbusApiError("JobNimbus invoices could not be read.");
    }
  }

  // Date every invoice and decide whether it belongs to the report.
  const resent: { jnid: string; number: string | null; status: string | null; first_sent_date: string | null; last_sent_in_period: string | null }[] = [];
  const needsReview: { jnid: string; number: string | null; status: string | null; reason: string }[] = [];
  const excludedByStatus: Record<string, number> = {};
  const rows: { row: Row; dated: Dated; basisAt: number }[] = [];
  const historyRead = historyStatus === "ok" || historyStatus === "partial";

  for (const row of invoices.values()) {
    if (!activeRow(row)) continue;
    const id = row.jnid as string;
    const sends = (allSends.get(id) ?? []).sort((a, b) => a.at - b.at);
    const first = sends[0] ?? null;
    let dated: Dated = { at: first?.at ?? null, source: first?.source ?? null, confidence: first ? "exact" : null, times: sends.filter((s) => s.source === "invoice_sent_activity").length || sends.length, last: sends.at(-1)?.at ?? null };
    let basisAt: number | null;
    let review: string | null = null;
    if (options.date_basis === "sent") {
      if (first && first.at < start) {
        if (statusIncluded(row)) resent.push({ jnid: id, number: str(row.number, 64), status: str(row.status_name, 32), first_sent_date: localDate(first.at), last_sent_in_period: localDate(dated.last) });
        continue;
      }
      if (!first) {
        const statusAt = unixSeconds(row.date_status_change);
        if (key(row.status_name) === "sent" && inRange(statusAt)) {
          dated = { at: statusAt, source: "status_date", confidence: "exact", times: 0, last: null };
        } else if (inRange(unixSeconds(row.date_created)) && !DEFAULT_EXCLUDED.has(key(row.status_name))) {
          dated = { at: unixSeconds(row.date_created), source: "created_date", confidence: "approximate", times: 0, last: null };
          review = historyRead
            ? "Created in the period but JobNimbus has no send record: it may have been sent outside JobNimbus (e.g. by email) or not at all. Dated by its created date."
            : "The send history could not be read; dated by its created date.";
        } else continue;
      }
      if (uncheckedEarlier.has(id)) {
        review = "Earlier send records could not be checked; it may have been first sent before the period.";
        dated = { ...dated, confidence: "approximate" };
      }
      basisAt = dated.at;
    } else {
      basisAt = unixSeconds(row[options.date_basis === "created" ? "date_created" : "date_invoice"]);
      if (key(row.status_name) === "sent" && unixSeconds(row.date_status_change) !== null) {
        dated = { at: unixSeconds(row.date_status_change), source: "status_date", confidence: "exact", times: 0, last: null };
      }
    }
    if (basisAt === null) continue;
    if (!statusIncluded(row)) {
      const name = str(row.status_name, 32) ?? "(none)";
      excludedByStatus[name] = (excludedByStatus[name] ?? 0) + 1;
      continue;
    }
    if (options.only_with_balance && !((amount(row.due) ?? 0) > 0)) continue;
    if (review) needsReview.push({ jnid: id, number: str(row.number, 64), status: str(row.status_name, 32), reason: review });
    rows.push({ row, dated, basisAt });
  }
  rows.sort((a, b) => a.basisAt - b.basisAt || String(a.row.number ?? "").localeCompare(String(b.row.number ?? "")));

  const totals = (list: typeof rows) => ({
    count: list.length,
    sum_total: cents(list.reduce((acc, r) => acc + (amount(r.row.total) ?? 0), 0)),
    sum_paid: cents(list.reduce((acc, r) => acc + (amount(r.row.total_paid) ?? 0), 0)),
    sum_balance_due: cents(list.reduce((acc, r) => acc + (amount(r.row.due) ?? 0), 0)),
  });
  const byStatus: Record<string, ReturnType<typeof totals>> = {};
  for (const name of new Set(rows.map((r) => str(r.row.status_name, 32) ?? "(none)"))) {
    byStatus[name] = totals(rows.filter((r) => (str(r.row.status_name, 32) ?? "(none)") === name));
  }

  const pageRows = options.limit === 0 ? [] : rows.slice(options.from, options.from + options.limit);
  const hasMore = options.limit > 0 && options.from + pageRows.length < rows.length;
  const results = pageRows.map(({ row, dated }) => {
    const contact = ref(row, "contact");
    const job = ref(row, "job");
    return {
      jnid: row.jnid as string,
      number: str(row.number, 64),
      status: str(row.status_name, 32),
      customer: contact ? { id: contact.id as string, name: str(contact.name) } : null,
      job: job ? { id: job.id as string, number: str(job.number, 64), name: str(job.name) } : null,
      sent_date: localDate(dated.at),
      sent_date_source: dated.source,
      sent_date_confidence: dated.confidence,
      ...(options.date_basis === "sent" ? { times_sent: dated.times, last_sent_date: localDate(dated.last) } : {}),
      created_date: localDate(unixSeconds(row.date_created)),
      invoice_date: localDate(unixSeconds(row.date_invoice)),
      due_date: localDate(unixSeconds(row.date_due)),
      total: amount(row.total),
      total_paid: amount(row.total_paid),
      balance_due: amount(row.due),
      paid_in_full_date: localDate(unixSeconds(row.date_paid_in_full)),
      age_days: dated.at === null ? null : Math.max(0, Math.floor((today - dated.at) / DAY)),
    };
  });

  if (historyStatus === "partial" || historyStatus === "error") complete = false;
  if (needsReview.length > 0) warnings.push(`${needsReview.length} invoice(s) need review (see needs_review); tell the user about them before presenting totals as final.`);
  if (resent.length > 0) warnings.push(`${resent.length} invoice(s) were first sent before the period and sent again in it; they are listed in resent_in_period and not counted.`);

  return {
    period: { from_date: options.from_date, to_date: options.to_date, time_zone: OFFICE_TIME_ZONE },
    date_basis: options.date_basis,
    statuses: options.statuses ?? `all except ${[...DEFAULT_EXCLUDED].map((s) => s[0]!.toUpperCase() + s.slice(1)).join(", ")}`,
    only_with_balance: options.only_with_balance,
    how_counted: options.date_basis === "sent"
      ? "An invoice counts when it was first sent in the period, whatever its status is now (an invoice sent and then partly paid and moved to Open still counts). sent_date_source: invoice_sent_activity (JobNimbus logged the send), status_history (status changed to Sent), status_date (still Sent, entered Sent in the period) are exact; created_date is approximate (created in the period with no send record) and also listed in needs_review. balance_due is the invoice's current due amount as stored in JobNimbus, not an accounting statement."
      : `An invoice counts when its ${options.date_basis === "created" ? "created date" : "invoice date"} is in the period. sent_date is shown only while the invoice is still Sent (status_date). balance_due is the current due amount as stored in JobNimbus.`,
    send_history: historyStatus,
    totals: totals(rows),
    by_status: byStatus,
    ...(options.date_basis === "sent" ? {
      by_confidence: {
        exact: totals(rows.filter((r) => r.dated.confidence === "exact")),
        approximate: totals(rows.filter((r) => r.dated.confidence === "approximate")),
      },
    } : {}),
    excluded_by_status: excludedByStatus,
    returned: results.length,
    from: options.from,
    next_from: hasMore ? options.from + results.length : null,
    results,
    needs_review: needsReview.slice(0, MAX_LISTED),
    ...(options.date_basis === "sent" ? { resent_in_period: resent.slice(0, MAX_LISTED) } : {}),
    complete,
    warnings,
  };
}
