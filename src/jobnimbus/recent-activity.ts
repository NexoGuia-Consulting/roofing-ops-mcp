import { z } from "zod";
import { JobNimbusApiError, safeJobNimbusErrorMessage } from "./errors.js";
import { officeDateTime, taskDateSchema, taskDateToUnix } from "./office-time.js";
import { SETTINGS_PATH, workflowsOf } from "./settings.js";
import { OFFICE_TIME_ZONE } from "../business/profile.js";
import { EMAIL_FIELDS, isEmailActivity, parseEmail } from "./job-emails.js";
import { isMarkedPrivate } from "./operational-reads.js";
import { scanEnd, scanStopWarning, type ScanStop } from "./paging.js";

/**
 * Read-only digest of what changed in JobNimbus in a window of at most 7 days:
 * new jobs, job status changes, new notes, received emails, completed tasks
 * and (finance connections only) new invoices and payments.
 *
 * Provider filters: on /activities, a date_created
 * range with term on record_type_name ("Note", "Status Changed", "Task
 * Completed", "Task Incompleted") and on primary.type; a date_created range on
 * /jobs, /v2/invoices and /payments. A job status change carries
 * primary.old_status / new_status, which are job status ids from
 * /account/settings. Tasks have no completion date, so completions come from
 * "Task Completed" activities. Emails are "Email" activities (the
 * filter ignores the case of "email"); only received ones are listed, so the
 * section reads every email of the window and keeps the received ones.
 * Every row is re-checked locally.
 *
 * Each section is read on its own: a failed section is an error in that
 * section, never a zero.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_WINDOW_SECONDS = 7 * 86_400;
/** Grace for clock drift between the caller and the server. */
const FUTURE_GRACE_SECONDS = 300;
export const NOTE_EXCERPT_MAX = 200;
const BY_TOP = 15;

export const RECENT_SECTIONS = ["new_jobs", "status_changes", "new_notes", "received_emails", "completed_tasks", "new_invoices", "new_payments"] as const;
export type RecentSection = (typeof RECENT_SECTIONS)[number];
export const FINANCE_SECTIONS: readonly RecentSection[] = ["new_invoices", "new_payments"];

export const recentActivitySchema = z.object({
  since: taskDateSchema.optional()
    .describe("Start of the window: YYYY-MM-DD (start of that day), YYYY-MM-DDTHH:mm (office time), ISO date-time with offset, or a previous next_since. Give since or hours_back"),
  hours_back: z.number().int().min(1).max(168).optional().describe("Window start as hours before now (1-168), instead of since"),
  until: taskDateSchema.optional().describe("End of the window (same formats); default now. At most 7 days after since and not in the future"),
  sections: z.array(z.enum(RECENT_SECTIONS)).min(1).max(RECENT_SECTIONS.length).optional()
    .describe("Sections to read: new_jobs, status_changes, new_notes, received_emails, completed_tasks, new_invoices, new_payments (the last two need finance tools). Default: every section this connection may see"),
  limit: z.number().int().min(0).max(50).default(20).describe("Items listed per section, newest first (0 = counts only)"),
}).strict().superRefine((input, context) => {
  if ((input.since === undefined) === (input.hours_back === undefined)) {
    context.addIssue({ code: "custom", path: ["since"], message: "Give exactly one of since or hours_back" });
  }
  if (input.sections && new Set(input.sections).size !== input.sections.length) {
    context.addIssue({ code: "custom", path: ["sections"], message: "Each section may appear once" });
  }
});

export type RecentActivityInput = z.input<typeof recentActivitySchema>;

export interface RecentActivityOptions {
  /** True when this connection has the finance tools. */
  finance: boolean;
  profile: string;
}

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const text = (value: unknown, max = 256): string | null =>
  typeof value === "string" && value !== "" ? value.slice(0, max) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
const idOf = (value: unknown): string | null => {
  const id = isRow(value) ? value.id : value;
  return typeof id === "string" && ID.test(id) ? id : null;
};
const cents = (value: number) => Math.round(value * 100) / 100;
const amount = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? cents(value) : null);

function countTop(values: (string | null)[]) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value ?? "(none)", (counts.get(value ?? "(none)") ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, BY_TOP).map(([name, count]) => ({ name, count }));
}

/** First related record of one type (job or contact). */
function linked(row: Row, type: "job" | "contact") {
  const primary = isRow(row.primary) && row.primary.type === type && idOf(row.primary) ? row.primary : null;
  const ref = primary ?? (Array.isArray(row.related) ? row.related.find((r) => isRow(r) && r.type === type && idOf(r)) as Row | undefined : undefined);
  return ref ? { id: idOf(ref) as string, name: text(ref.name), number: text(ref.number, 64) } : null;
}

// ---- Window ----

interface Window { start: number; end: number }

function window(options: z.output<typeof recentActivitySchema>, nowSeconds: number): Window {
  const end = options.until === undefined ? nowSeconds : taskDateToUnix(options.until, "until");
  const start = options.since !== undefined ? taskDateToUnix(options.since, "since") : nowSeconds - (options.hours_back as number) * 3600;
  if (end > nowSeconds + FUTURE_GRACE_SECONDS) throw new JobNimbusApiError("until is in the future; leave it out to read up to now.");
  if (start >= end) throw new JobNimbusApiError("since must be before until (and before now).");
  if (end - start > MAX_WINDOW_SECONDS) throw new JobNimbusApiError("The window is longer than 7 days; use a later since or an earlier until, and read longer periods in several calls.");
  return { start, end };
}

// ---- Bounded scan with local re-check ----

interface ScanSpec {
  resource: string;
  fields: string;
  must: Row[];
  /** Rows per page; capped by the connection's max page size. */
  page: number;
  pages: number;
  label: string;
  /** Local re-check of the provider filter. */
  accept: (row: Row) => boolean;
}

interface ScanResult { rows: Row[]; dropped: number; complete: boolean; total: number | null; duplicates: boolean; stopped: ScanStop | null }

function rowsOf(value: unknown, size: number, label: string): { rows: Row[]; total: number | null } {
  // /activities answers with "activity" (documented) or "results".
  const rows = isRow(value) ? (Array.isArray(value.activity) ? value.activity : value.results) : undefined;
  if (!isRow(value) || !Array.isArray(rows) || rows.length > size || !rows.every((row) => isRow(row) && typeof row.jnid === "string" && ID.test(row.jnid))) {
    throw new JobNimbusApiError(`JobNimbus returned an invalid ${label} page.`);
  }
  return { rows: rows as Row[], total: typeof value.count === "number" && Number.isSafeInteger(value.count) && value.count >= 0 ? value.count : null };
}

async function scan(spec: ScanSpec, maxPageSize: number, read: Read): Promise<ScanResult> {
  const size = Math.max(1, Math.min(spec.page, maxPageSize));
  const seen = new Map<string, Row>();
  let dropped = 0;
  let duplicates = false;
  let total: number | null = null;
  const ends = scanEnd(size);
  for (let index = 0; index < spec.pages; index++) {
    const from = index * size;
    const query = new URLSearchParams({
      size: String(size), from: String(from), fields: spec.fields, sort_field: "date_created", sort_direction: "desc",
      filter: JSON.stringify({ must: spec.must }),
    });
    const page = rowsOf(await read(`${spec.resource}?${query}`), size, spec.label);
    if (index === 0) total = page.total;
    for (const row of page.rows) {
      const jnid = row.jnid as string;
      if (seen.has(jnid)) { duplicates = true; continue; }
      if (!spec.accept(row)) { dropped++; continue; }
      seen.set(jnid, row);
    }
    const end = ends(from, page.rows.length, page.total);
    if (end === "complete") return { rows: [...seen.values()], dropped, complete: true, total, duplicates, stopped: null };
    if (end === "cut_page") return { rows: [...seen.values()], dropped, complete: false, total, duplicates, stopped: "cut_page" };
  }
  return { rows: [...seen.values()], dropped, complete: false, total, duplicates, stopped: "page_limit" };
}

const inWindow = (w: Window) => (row: Row): boolean => {
  const at = num(row.date_created);
  return at !== null && at >= w.start && at < w.end;
};
const dateRange = (w: Window): Row => ({ range: { date_created: { gte: w.start, lt: w.end } } });
const newestFirst = (a: Row, b: Row) => (num(b.date_created) ?? 0) - (num(a.date_created) ?? 0);

interface SectionBase {
  status: "ok";
  complete: boolean;
  total: number | null;
  listed: number;
  has_more: boolean;
  warnings: string[];
}

function scanWarnings(result: ScanResult, label: string, scannedLimit: number): string[] {
  const warnings: string[] = [];
  const stopWarning = scanStopWarning(result.stopped, `More than ${scannedLimit} ${label} were found in the window and only the newest ${scannedLimit} were read; counts are a lower bound. Use a shorter window.`, label);
  if (stopWarning) warnings.push(stopWarning);
  if (result.dropped > 0) warnings.push(`${result.dropped} record(s) returned by JobNimbus did not match this section and were left out.`);
  if (result.duplicates) warnings.push("JobNimbus returned some records twice while paging; each is counted once.");
  return warnings;
}

function finish<T>(items: T[], total: number | null, complete: boolean, limit: number, warnings: string[], extra: Row = {}) {
  const listed = items.slice(0, limit);
  return {
    status: "ok" as const,
    complete,
    total,
    listed: listed.length,
    has_more: !complete || (total !== null && total > listed.length),
    ...extra,
    items: listed,
    warnings,
  } satisfies SectionBase & Row;
}

// ---- Sections ----

const JOB_FIELDS = "jnid,number,name,date_created,record_type_name,status_name,sales_rep_name,source_name,is_active,created_by_name";
const ACTIVITY_FIELDS = "jnid,primary,related,record_type_name,is_status_change,is_active,date_created,created_by,created_by_name";
const NOTE_FIELDS = `${ACTIVITY_FIELDS},note,is_private`;
const INVOICE_FIELDS = "jnid,number,status_name,total,due,total_paid,is_active,date_created,created_by_name,sales_rep_name,related";
const PAYMENT_FIELDS = "jnid,total,refunded_amount,date_payment,is_active,date_created,created_by_name,invoices,related";

const PLAN: Record<RecentSection, { page: number; pages: number }> = {
  new_jobs: { page: 100, pages: 3 },
  status_changes: { page: 100, pages: 5 },
  new_notes: { page: 50, pages: 8 },
  received_emails: { page: 100, pages: 5 },
  completed_tasks: { page: 100, pages: 5 },
  new_invoices: { page: 100, pages: 3 },
  new_payments: { page: 100, pages: 3 },
};

type Ctx = { w: Window; limit: number; maxPageSize: number; read: Read; stops: Partial<Record<RecentSection, ScanStop>> };

function noteStop(ctx: Ctx, section: RecentSection, stopped: ScanStop | null) {
  if (stopped) ctx.stops[section] = stopped;
}

function spec(section: RecentSection, rest: Omit<ScanSpec, "page" | "pages">): ScanSpec {
  return { ...PLAN[section], ...rest };
}
const limitOf = (section: RecentSection, ctx: Ctx) => Math.max(1, Math.min(PLAN[section].page, ctx.maxPageSize)) * PLAN[section].pages;

async function newJobs(ctx: Ctx) {
  const result = await scan(spec("new_jobs", {
    resource: "jobs", fields: JOB_FIELDS, must: [dateRange(ctx.w)], label: "job",
    accept: (row) => inWindow(ctx.w)(row) && row.is_active !== false,
  }), ctx.maxPageSize, ctx.read);
  noteStop(ctx, "new_jobs", result.stopped);
  const rows = result.rows.sort(newestFirst);
  const items = rows.map((row) => ({
    jnid: row.jnid as string,
    number: text(row.number, 64),
    name: text(row.name),
    workflow: text(row.record_type_name, 128),
    status: text(row.status_name, 128),
    sales_rep: text(row.sales_rep_name),
    source: text(row.source_name, 128),
    created_by: text(row.created_by_name),
    created_at: officeDateTime(row.date_created),
  }));
  return finish(items, result.complete ? items.length : result.total, result.complete, ctx.limit,
    scanWarnings(result, "new jobs", limitOf("new_jobs", ctx)), { by_workflow: countTop(items.map((i) => i.workflow)) });
}

/** Job status id -> name, from account settings (ids are unique across job workflows). */
function statusNames(settings: unknown): Map<number, string> {
  const names = new Map<number, string>();
  for (const workflow of workflowsOf(settings, "job")) {
    for (const status of workflow.statuses) if (status.id !== null && !names.has(status.id)) names.set(status.id, status.name);
  }
  return names;
}

async function statusChanges(ctx: Ctx) {
  const warnings: string[] = [];
  let names: Map<number, string> | null = null;
  try {
    names = statusNames(await ctx.read(SETTINGS_PATH));
    if (names.size === 0) { names = null; throw new Error("no statuses"); }
  } catch {
    warnings.push("JobNimbus account settings could not be read, so status names are missing; status ids are shown.");
  }
  const result = await scan(spec("status_changes", {
    resource: "activities", fields: ACTIVITY_FIELDS, label: "activity",
    must: [{ term: { record_type_name: "Status Changed" } }, { term: { "primary.type": "job" } }, dateRange(ctx.w)],
    accept: (row) => inWindow(ctx.w)(row) && row.record_type_name === "Status Changed" && row.is_active !== false
      && isRow(row.primary) && row.primary.type === "job" && idOf(row.primary) !== null,
  }), ctx.maxPageSize, ctx.read);
  noteStop(ctx, "status_changes", result.stopped);
  const rows = result.rows.sort(newestFirst);
  const nameOf = (id: number | null) => (id === null || !names ? null : names.get(id) ?? null);
  let unknownIds = false;
  const changes = rows.map((row) => {
    const primary = row.primary as Row;
    const fromId = num(primary.old_status);
    const toId = num(primary.new_status);
    if (names && toId !== null && !names.has(toId)) unknownIds = true;
    return {
      job: { id: idOf(primary) as string, name: text(primary.name), number: text(primary.number, 64) },
      from_status: nameOf(fromId),
      to_status: nameOf(toId),
      ...(names ? {} : { from_status_id: fromId, to_status_id: toId }),
      changed_by: text(row.created_by_name),
      changed_at: officeDateTime(row.date_created),
      label: nameOf(toId) ?? (toId === null ? null : `status id ${toId}`),
    };
  });
  if (unknownIds) warnings.push("Some status ids are not in the current account settings (a status may have been removed); those names are null.");
  warnings.push(...scanWarnings(result, "status changes", limitOf("status_changes", ctx)));
  const items = changes.map(({ label: _label, ...item }) => item);
  return finish(items, result.complete ? items.length : result.total, result.complete, ctx.limit, warnings, {
    jobs_changed: result.complete ? new Set(items.map((i) => i.job.id)).size : null,
    by_new_status: countTop(changes.map((c) => c.label)),
  });
}

async function newNotes(ctx: Ctx) {
  const result = await scan(spec("new_notes", {
    resource: "activities", fields: NOTE_FIELDS, label: "note",
    must: [{ term: { record_type_name: "Note" } }, { term: { is_active: true } }, dateRange(ctx.w)],
    accept: (row) => inWindow(ctx.w)(row) && row.record_type_name === "Note" && row.is_active === true && typeof row.note === "string",
  }), ctx.maxPageSize, ctx.read);
  noteStop(ctx, "new_notes", result.stopped);
  const scanned = result.rows.sort(newestFirst);
  const privateCount = scanned.filter((row) => isMarkedPrivate(row.is_private)).length;
  const rows = scanned.filter((row) => !isMarkedPrivate(row.is_private));
  const items = rows.map((row) => {
    const note = (row.note as string).trim();
    const job = linked(row, "job");
    return {
      note_id: row.jnid as string,
      ...(job ? { job } : {}),
      ...(linked(row, "contact") ? { contact: linked(row, "contact") } : {}),
      author: text(row.created_by_name),
      created_at: officeDateTime(row.date_created),
      excerpt: note.slice(0, NOTE_EXCERPT_MAX),
      text_truncated: note.length > NOTE_EXCERPT_MAX,
    };
  });
  const warnings = scanWarnings(result, "notes", limitOf("new_notes", ctx));
  if (privateCount > 0) warnings.push(`${privateCount} private note(s) were left out.`);
  // JobNimbus's count includes hidden notes, so a partial scan cannot report it.
  const total = result.complete ? items.length : privateCount > 0 ? null : result.total;
  return finish(items, total, result.complete, ctx.limit, warnings, { by_author: countTop(items.map((i) => i.author)) });
}

async function receivedEmails(ctx: Ctx) {
  const result = await scan(spec("received_emails", {
    resource: "activities", fields: EMAIL_FIELDS, label: "email",
    must: [{ term: { record_type_name: "Email" } }, { term: { is_active: true } }, dateRange(ctx.w)],
    accept: (row) => inWindow(ctx.w)(row) && isEmailActivity(row) && row.is_active === true && typeof row.note === "string",
  }), ctx.maxPageSize, ctx.read);
  noteStop(ctx, "received_emails", result.stopped);
  const rows = result.rows.sort(newestFirst);
  const privateCount = rows.filter((row) => isMarkedPrivate(row.is_private)).length;
  // An unknown format may be a received email: it is listed with format_unknown, never dropped.
  let unknown = 0;
  const items = rows.filter((row) => !isMarkedPrivate(row.is_private)).flatMap((row) => {
    const email = parseEmail(row.note as string);
    if (email.direction === "sent") return [];
    if (email.direction === null) unknown++;
    const job = linked(row, "job");
    const contact = linked(row, "contact");
    return [{
      email_id: row.jnid as string,
      ...(job ? { job } : {}),
      ...(contact ? { contact } : {}),
      ...(email.direction === null ? { format_unknown: true } : {}),
      from: email.person,
      subject: email.subject,
      received_at: officeDateTime(row.date_created),
      excerpt: email.text.slice(0, NOTE_EXCERPT_MAX),
      text_truncated: email.text.length > NOTE_EXCERPT_MAX || email.cut === true || email.shortened,
    }];
  });
  const warnings = scanWarnings(result, "emails (received and sent)", limitOf("received_emails", ctx));
  if (privateCount > 0) warnings.push(`${privateCount} private email(s) were left out.`);
  if (unknown > 0) warnings.push(`${unknown} email(s) in a format this server does not know are listed with format_unknown (sender and subject unknown; they may be sent ones); read them with jobnimbus_list_job_notes (type=emails).`);
  // Sent emails share the read, so a partial scan cannot count received ones.
  return finish(items, result.complete ? items.length : null, result.complete, ctx.limit, warnings, {
    how_counted: "Emails received in the window; sent ones are not listed. Read a whole email with jobnimbus_list_job_notes (type=emails) on its job or contact.",
  });
}

const TASK_EVENTS = ["Task Completed", "Task Incompleted"];

async function completedTasks(ctx: Ctx) {
  const result = await scan(spec("completed_tasks", {
    resource: "activities", fields: ACTIVITY_FIELDS, label: "activity",
    must: [{ terms: { record_type_name: TASK_EVENTS } }, dateRange(ctx.w)],
    accept: (row) => inWindow(ctx.w)(row) && TASK_EVENTS.includes(row.record_type_name as string) && row.is_active !== false
      && isRow(row.primary) && row.primary.type === "task" && idOf(row.primary) !== null,
  }), ctx.maxPageSize, ctx.read);
  noteStop(ctx, "completed_tasks", result.stopped);
  // The last event of each task in the window decides its state.
  const last = new Map<string, Row>();
  for (const row of result.rows) {
    const task = idOf(row.primary) as string;
    const previous = last.get(task);
    if (!previous || (num(row.date_created) ?? 0) >= (num(previous.date_created) ?? 0)) last.set(task, row);
  }
  const finals = [...last.values()];
  const completed = finals.filter((row) => row.record_type_name === "Task Completed").sort(newestFirst);
  const reopened = finals.length - completed.length;
  const items = completed.map((row) => {
    const job = linked(row, "job");
    const contact = linked(row, "contact");
    return {
      task_id: idOf(row.primary) as string,
      title: text((row.primary as Row).name),
      completed_by: text(row.created_by_name),
      completed_at: officeDateTime(row.date_created),
      ...(job ? { job } : {}),
      ...(contact ? { contact } : {}),
    };
  });
  const warnings = scanWarnings(result, "task completion events", limitOf("completed_tasks", ctx));
  // A partial scan cannot count distinct tasks reliably.
  return finish(items, result.complete ? items.length : null, result.complete, ctx.limit, warnings, {
    reopened_in_window: result.complete ? reopened : null,
    by_completed_by: countTop(items.map((i) => i.completed_by)),
    how_counted: "A task counts once, when its last completion event in the window is \"Task Completed\"; tasks marked incomplete again later in the window are counted in reopened_in_window instead.",
  });
}

async function newInvoices(ctx: Ctx) {
  const result = await scan(spec("new_invoices", {
    resource: "v2/invoices", fields: INVOICE_FIELDS, must: [dateRange(ctx.w)], label: "invoice",
    accept: (row) => inWindow(ctx.w)(row) && row.is_active !== false,
  }), ctx.maxPageSize, ctx.read);
  noteStop(ctx, "new_invoices", result.stopped);
  const rows = result.rows.sort(newestFirst);
  const items = rows.map((row) => {
    const job = linked(row, "job");
    return {
      jnid: row.jnid as string,
      number: text(row.number, 64),
      status: text(row.status_name, 64),
      total: amount(row.total),
      due: amount(row.due),
      sales_rep: text(row.sales_rep_name),
      created_by: text(row.created_by_name),
      created_at: officeDateTime(row.date_created),
      ...(job ? { job } : {}),
    };
  });
  const sum = cents(items.reduce((acc, i) => acc + (i.total ?? 0), 0));
  return finish(items, result.complete ? items.length : result.total, result.complete, ctx.limit,
    scanWarnings(result, "new invoices", limitOf("new_invoices", ctx)), {
      sum_total: result.complete ? sum : null,
      by_status: countTop(items.map((i) => i.status)),
      basis: "Invoices created in the window, amounts as stored in JobNimbus; not an accounting statement.",
    });
}

async function newPayments(ctx: Ctx) {
  const result = await scan(spec("new_payments", {
    resource: "payments", fields: PAYMENT_FIELDS, must: [dateRange(ctx.w)], label: "payment",
    accept: (row) => inWindow(ctx.w)(row) && row.is_active !== false,
  }), ctx.maxPageSize, ctx.read);
  noteStop(ctx, "new_payments", result.stopped);
  const rows = result.rows.sort(newestFirst);
  const items = rows.map((row) => {
    const job = linked(row, "job");
    const applied = (Array.isArray(row.invoices) ? row.invoices : []).filter(isRow).slice(0, 10)
      .map((inv) => ({ invoice_id: idOf(inv.invoice_id), invoice_no: text(inv.invoice_no, 64), amount: amount(inv.amount) }));
    return {
      jnid: row.jnid as string,
      total: amount(row.total),
      refunded: amount(row.refunded_amount),
      payment_date: officeDateTime(row.date_payment),
      created_by: text(row.created_by_name),
      created_at: officeDateTime(row.date_created),
      applied_to_invoices: applied,
      ...(job ? { job } : {}),
    };
  });
  const sum = cents(items.reduce((acc, i) => acc + (i.total ?? 0), 0));
  return finish(items, result.complete ? items.length : result.total, result.complete, ctx.limit,
    scanWarnings(result, "new payments", limitOf("new_payments", ctx)), {
      sum_total: result.complete ? sum : null,
      basis: "Payments recorded in the window (created date), amounts as stored in JobNimbus; refunds are shown apart. Not an accounting statement.",
    });
}

const COMPLETE_NOTE = "Pass next_since as since on the next check to continue exactly where this window ended.";

/** Incomplete or failed sections: reread this window with since and until, never hours_back. */
function continuationNote(w: Window, results: readonly (readonly [RecentSection, Row])[], stops: Partial<Record<RecentSection, ScanStop>>): string {
  const affected: { name: RecentSection; pageLimit: boolean }[] = [];
  for (const [name, result] of results) {
    if (result.status === "not_available") continue;
    if (result.status === "error" || result.complete !== true) {
      affected.push({ name, pageLimit: stops[name] === "page_limit" });
    }
  }
  if (!affected.length) return COMPLETE_NOTE;
  const names = affected.map((item) => item.name).join(", ");
  let note = `Read the same window again before moving on: since=${w.start} and until=${w.end}. Do not use hours_back. Affected sections: ${names}.`;
  if (affected.some((item) => item.pageLimit)) {
    note += " A section that passed the page limit cannot be completed by repeating the same window: split it into shorter windows with since and until.";
  }
  note += " If a section still cannot be read in full, tell the user what is missing before continuing from next_since.";
  return note;
}

const READERS: Record<RecentSection, (ctx: Ctx) => Promise<Row>> = {
  new_jobs: newJobs,
  status_changes: statusChanges,
  new_notes: newNotes,
  received_emails: receivedEmails,
  completed_tasks: completedTasks,
  new_invoices: newInvoices,
  new_payments: newPayments,
};

export async function recentActivity(input: RecentActivityInput, maxPageSize: number, read: Read, options: RecentActivityOptions, now: () => number = () => Date.now()) {
  const parsed = recentActivitySchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new JobNimbusApiError(`Invalid input: ${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "check the fields"}.`);
  }
  const data = parsed.data;
  const explicit = data.sections;
  if (explicit && !options.finance) {
    const blocked = explicit.filter((s) => FINANCE_SECTIONS.includes(s));
    if (blocked.length) {
      throw new JobNimbusApiError(`${blocked.join(" and ")} need the finance tools, which this connection's ${options.profile} profile does not have. Remove ${blocked.length > 1 ? "them" : "it"} from sections; nothing was read.`);
    }
  }
  const nowSeconds = Math.floor(now() / 1000);
  const w = window(data, nowSeconds);
  const wanted = explicit ?? RECENT_SECTIONS.filter((s) => options.finance || !FINANCE_SECTIONS.includes(s));
  const ctx: Ctx = { w, limit: data.limit, maxPageSize, read, stops: {} };

  const results = await Promise.all(wanted.map(async (section) => {
    try { return [section, await READERS[section](ctx)] as const; } catch (error) {
      return [section, { status: "error" as const, complete: false, total: null, error: safeJobNimbusErrorMessage(error) }] as const;
    }
  }));
  const sections: Partial<Record<RecentSection, Row>> = Object.fromEntries(results);
  if (!explicit && !options.finance) {
    for (const section of FINANCE_SECTIONS) {
      sections[section] = { status: "not_available", reason: `Needs the finance tools, which this connection's ${options.profile} profile does not have.` };
    }
  }
  if (results.every(([, r]) => r.status === "error")) {
    const first = results[0]?.[1] as { error?: string } | undefined;
    const firstError = first?.error ?? "unknown";
    const firstSentence = /[.!?]$/.test(firstError) ? firstError : `${firstError}.`;
    throw new JobNimbusApiError(`No section could be read; nothing is known about this window. First error: ${firstSentence} ${continuationNote(w, results, ctx.stops)}`);
  }

  const summary: Partial<Record<RecentSection, number | null>> = {};
  const warnings: string[] = [];
  for (const [section, result] of results) {
    summary[section] = result.status === "ok" && typeof result.total === "number" ? result.total : null;
    if (result.status === "error") warnings.push(`${section} could not be read; its count is unknown, not zero.`);
    else if (result.complete !== true) warnings.push(`${section} is incomplete; see its warnings.`);
  }
  return {
    window: {
      since: officeDateTime(w.start),
      until: officeDateTime(w.end),
      since_unix: w.start,
      until_unix: w.end,
      time_zone: OFFICE_TIME_ZONE,
    },
    next_since: w.end,
    next_since_note: continuationNote(w, results, ctx.stops),
    complete: results.every(([, r]) => r.status === "ok" && r.complete === true),
    summary,
    sections,
    warnings,
  };
}
