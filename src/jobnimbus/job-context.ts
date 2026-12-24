import { z } from "zod";
import { JobNimbusApiError, safeJobNimbusErrorMessage } from "./errors.js";
import { localDate, unix } from "./jobs-by-status.js";
import { contactLeadSource, ownLeadSource, type LeadSource } from "./lead-source.js";
import { allDayFields } from "./office-time.js";
import { isMarkedPrivate } from "./operational-reads.js";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const jobContextSchema = z.object({
  jnid: z.string().regex(ID).describe("Exact job jnid returned by search/get_job; not its job number"),
  notes_limit: z.number().int().min(1).max(10).default(3).describe("Maximum recent active notes"),
  tasks_limit: z.number().int().min(1).max(20).default(5).describe("Maximum active incomplete tasks, earliest start first"),
  include: z.array(z.enum(["financials", "files", "custom_fields"])).min(1).max(3).optional()
    .describe("Optional extra sections: financials (finance profile only), files (newest documents plus a separate photo count) and custom_fields (the job's and the client's JobNimbus custom fields with their labels)"),
}).strict();
export type JobContextInput = z.input<typeof jobContextSchema>;
export type JobContextSection = "financials" | "files" | "custom_fields";
/** What an incomplete extra section means. */
const INCOMPLETE_EXTRA: Record<JobContextSection, string> = {
  financials: "financials: some financial records are missing or a section failed; read financials.data.warnings and failed_sections before giving totals.",
  files: "files: read files.data.warnings; the document list or the photo count is not complete.",
  custom_fields: "custom_fields: read custom_fields.data.warnings; the client's custom fields could not be read (unknown, not empty).",
};
/** Optional extra sections, each read independently by the caller (finance / file / custom field modules). */
export type JobContextExtras = Partial<Record<JobContextSection, () => Promise<unknown>>>;

/** JobNimbus web pages (the URL pattern of the JobNimbus web app). */
const APP_BASE = "https://app.jobnimbus.com";
let appLinkBase = APP_BASE;
/** Changes where links to JobNimbus pages point (demo mode only: its records have no real page). Returns a function that changes it back. */
export function setAppLinkBase(base: string): () => void {
  appLinkBase = base;
  return () => { appLinkBase = APP_BASE; };
}
export const jobAppUrl = (jnid: string) => `${appLinkBase}/job/${encodeURIComponent(jnid)}/overview`;
export const contactAppUrl = (jnid: string) => `${appLinkBase}/contact/${encodeURIComponent(jnid)}`;
const DESCRIPTION_MAX = 1000;
const DAY = 86_400;
type Row = Record<string, unknown>;
type ReadContext = (path: string) => Promise<unknown>;
const JOB_FIELDS = "jnid,number,name,address_line1,address_line2,city,state_text,zip,primary,record_type_name,status_name,date_created,date_status_change,description,owners,sales_rep,sales_rep_name,source,source_name";
const CONTACT_FIELDS = "jnid,number,display_name,company,email,mobile_phone,home_phone,work_phone,source,source_name";
const NOTE_FIELDS = "jnid,note,primary,related,record_type_name,is_active,is_private,date_created,date_updated,created_by,created_by_name";
const TASK_FIELDS = "jnid,title,related,is_completed,is_active,date_start,date_end,all_day,all_day_start_date,all_day_end_date,priority,owners";

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function idOf(value: unknown): string | null {
  const id = isRow(value) ? value.id : value;
  return typeof id === "string" && ID.test(id) ? id : null;
}
function relatedTo(row: Row, jnid: string): boolean {
  return idOf(row.primary) === jnid || (Array.isArray(row.related) && row.related.some((ref) => idOf(ref) === jnid));
}
function exactRecord(value: unknown, jnid: string, label: string): Row {
  if (!isRow(value) || value.jnid !== jnid) throw new JobNimbusApiError(`JobNimbus returned an invalid ${label} record.`);
  return value;
}
function listPage(value: unknown, key: "activity" | "results", limit: number, accept: (row: Row) => boolean) {
  if (!isRow(value) || !Array.isArray(value[key])) throw new JobNimbusApiError("JobNimbus returned an invalid context page.");
  const rows = value[key] as unknown[];
  if (rows.length > limit || !rows.every((row): row is Row => isRow(row) && typeof row.jnid === "string" && ID.test(row.jnid) && accept(row))) {
    throw new JobNimbusApiError("JobNimbus returned invalid or unrelated context records.");
  }
  if (new Set(rows.map((row) => row.jnid)).size !== rows.length) throw new JobNimbusApiError("JobNimbus returned duplicate context records.");
  let total: number | null = null;
  if (value.count !== undefined) {
    if (typeof value.count !== "number" || !Number.isSafeInteger(value.count) || value.count < rows.length || (rows.length === 0 && value.count > 0)) {
      throw new JobNimbusApiError("JobNimbus returned an inconsistent context count.");
    }
    total = value.count;
  }
  return { rows, total, has_more: total === null ? null : total > rows.length, incomplete: total === null || total > rows.length };
}
function listPath(resource: "activities" | "tasks", size: number, fields: string, filter: Row) {
  const query = new URLSearchParams({ size: String(size), from: "0", fields,
    sort_field: resource === "activities" ? "date_created" : "date_start",
    sort_direction: resource === "activities" ? "desc" : "asc", filter: JSON.stringify(filter) });
  return `${resource}?${query}`;
}

/** All paths/filters are built here; callers cannot supply arbitrary HTTP requests. */
export async function getJobContext(input: JobContextInput, maxPageSize: number, read: ReadContext, extras: JobContextExtras = {}, now: () => number = () => Date.now()) {
  const parsed = jobContextSchema.safeParse(input);
  if (!parsed.success) throw new JobNimbusApiError("Invalid job context input: valid job jnid, notes_limit 1–10, tasks_limit 1–20 and include with \"financials\", \"files\" and/or \"custom_fields\" required.");
  const { jnid } = parsed.data;
  const include = [...new Set(parsed.data.include ?? [])];
  for (const name of include) {
    if (!extras[name]) throw new JobNimbusApiError(`include "${name}" is not available on this connection. Nothing was read.`);
  }
  const notesLimit = Math.min(parsed.data.notes_limit, maxPageSize);
  const tasksLimit = Math.min(parsed.data.tasks_limit, maxPageSize);
  // Do not perform any related reads when the job is inaccessible or invalid.
  const rawJob = exactRecord(await read(`jobs/${encodeURIComponent(jnid)}?${new URLSearchParams({ fields: JOB_FIELDS })}`), jnid, "job");
  const clientId = idOf(rawJob.primary);
  const clientIsContact = !isRow(rawJob.primary) || rawJob.primary.type === undefined || rawJob.primary.type === "contact";
  let clipped = false;
  const text = (value: unknown, maximum = 512): string | null => {
    if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) return null;
    const result = String(value);
    if (result.length > maximum) clipped = true;
    return result.slice(0, maximum);
  };
  const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
  const owners = (value: unknown) => {
    if (!Array.isArray(value)) return [];
    if (value.length > 10) clipped = true;
    return value.slice(0, 10).filter(isRow).map((owner) => ({ id: idOf(owner), name: text(owner.name) }));
  };
  const statusSince = unix(rawJob.date_status_change);
  const today = Math.floor(now() / 1000);
  const description = typeof rawJob.description === "string" && rawJob.description.trim() !== "" ? rawJob.description : null;
  if (description !== null && description.length > DESCRIPTION_MAX) clipped = true;
  const job = {
    jnid, number: text(rawJob.number), name: text(rawJob.name), workflow: text(rawJob.record_type_name), status: text(rawJob.status_name),
    created_date: localDate(rawJob.date_created), in_status_since: localDate(statusSince),
    days_in_status: statusSince === null ? null : Math.max(0, Math.floor((today - statusSince) / DAY)),
    description: description === null ? null : description.slice(0, DESCRIPTION_MAX),
    description_truncated: description !== null && description.length > DESCRIPTION_MAX,
    app_url: jobAppUrl(jnid),
    address: { line1: text(rawJob.address_line1), line2: text(rawJob.address_line2), city: text(rawJob.city), state: text(rawJob.state_text), zip: text(rawJob.zip) },
    client_reference: { id: clientId, name: isRow(rawJob.primary) ? text(rawJob.primary.name) : null },
    owners: owners(rawJob.owners), sales_rep: { id: idOf(rawJob.sales_rep), name: text(rawJob.sales_rep_name) },
  };
  // The client's own lead source, kept apart (the client section does not show it): the job's fallback.
  let clientLeadSource: LeadSource | null = null;
  // Independent reads run together; each failure stays explicit without erasing the job.
  const [clientResult, notesResult, tasksResult, ...extraResults] = await Promise.allSettled([
    (async () => {
      if (!clientId || !clientIsContact) return { status: "unavailable" as const, reason: "The job has no valid primary contact reference.", data: null };
      const contact = exactRecord(await read(`contacts/${encodeURIComponent(clientId)}?${new URLSearchParams({ fields: CONTACT_FIELDS })}`), clientId, "contact");
      clientLeadSource = contactLeadSource(contact);
      const phone = (key: string) => typeof contact[key] === "string" && (contact[key] as string).trim() !== "" ? text(contact[key], 32) : null;
      return { status: "ok" as const, data: { jnid: clientId, number: text(contact.number), name: text(contact.display_name), company: text(contact.company),
        phones: { mobile: phone("mobile_phone"), home: phone("home_phone"), work: phone("work_phone") },
        email: typeof contact.email === "string" && contact.email.trim() !== "" ? text(contact.email, 254) : null, app_url: contactAppUrl(clientId) } };
    })(),
    (async () => {
      const result = listPage(await read(listPath("activities", notesLimit, NOTE_FIELDS, {
        must: [{ term: { record_type_name: "Note" } }, { term: { is_active: true } }],
        should: [{ term: { "primary.id": jnid } }, { term: { "related.id": jnid } }], minimum_should_match: 1,
      })), "activity", notesLimit, (row) => relatedTo(row, jnid) && row.record_type_name === "Note" && row.is_active === true && typeof row.note === "string");
      const shown = result.rows.filter((row) => !isMarkedPrivate(row.is_private));
      const privateLeftOut = result.rows.length - shown.length;
      return { status: "ok" as const, limit: notesLimit, returned: shown.length, total: result.total, private_left_out: privateLeftOut, has_more: result.has_more, incomplete: result.incomplete || privateLeftOut > 0,
        results: shown.map((row) => ({ jnid: row.jnid, note: text(row.note, 2000), text_truncated: (row.note as string).length > 2000,
          date_created: number(row.date_created), date_updated: number(row.date_updated), author: { id: idOf(row.created_by), name: text(row.created_by_name) } })) };
    })(),
    (async () => {
      const result = listPage(await read(listPath("tasks", tasksLimit, TASK_FIELDS, {
        must: [{ term: { "related.id": jnid } }, { term: { is_completed: false } }, { term: { is_active: true } }],
      })), "results", tasksLimit, (row) => Array.isArray(row.related) && row.related.some((ref) => idOf(ref) === jnid) && row.is_completed === false && row.is_active === true);
      return { status: "ok" as const, limit: tasksLimit, returned: result.rows.length, total: result.total, has_more: result.has_more, incomplete: result.incomplete,
        results: result.rows.map((row) => ({ jnid: row.jnid, title: text(row.title), date_start: number(row.date_start), date_end: number(row.date_end), ...allDayFields(row), priority: number(row.priority), owners: owners(row.owners), is_completed: false, is_active: true })) };
    })(),
    ...include.map((name) => extras[name]!()),
  ]);
  function section<T>(result: PromiseSettledResult<T>): T | { status: "error"; error: string } {
    return result.status === "fulfilled" ? result.value : { status: "error", error: safeJobNimbusErrorMessage(result.reason) };
  }
  const client = section(clientResult), notes = section(notesResult), pending_tasks = section(tasksResult);
  const reasons: string[] = [];
  // Extra sections keep the module's own answer under `data`, with its own warnings and completeness.
  const extraSections: Partial<Record<JobContextSection, { status: "ok"; data: unknown } | { status: "error"; error: string }>> = {};
  include.forEach((name, index) => {
    const result = extraResults[index]!;
    const value = result.status === "fulfilled" ? { status: "ok" as const, data: result.value } : { status: "error" as const, error: safeJobNimbusErrorMessage(result.reason) };
    extraSections[name] = value;
    if (value.status === "error") reasons.push(`${name}: ${value.error}`);
    else if (isRow(value.data) && (value.data.incomplete === true || value.data.partial === true)) reasons.push(INCOMPLETE_EXTRA[name]);
  });
  for (const [label, value] of [["client", client], ["notes", notes], ["pending_tasks", pending_tasks]] as const) {
    if (value.status !== "ok") reasons.push(`${label}: ${value.status === "error" ? value.error : "Primary contact unavailable."}`);
    else if ("incomplete" in value && value.incomplete) {
      if (label === "notes" && "private_left_out" in value) {
        if (value.private_left_out > 0) reasons.push(`notes: ${value.private_left_out} private note(s) were left out.`);
        if (value.has_more !== false) reasons.push(`notes: more notes exist or the API omitted the total; read them all with jobnimbus_list_job_notes (jnid ${jnid}, from=0, follow next_from).`);
      } else {
        reasons.push(`${label}: more records exist or the API omitted the total; this is a bounded context snapshot.`);
      }
    }
  }
  if (clipped) reasons.push("Some display fields, the job description, note text or owner lists were shortened to keep the response small; full note text is available with jobnimbus_list_job_notes.");
  // Lead source: the job's own; else the client's; unresolved when the client read failed; none when there is no client.
  const own = ownLeadSource(rawJob, "job");
  const lead_source: LeadSource = own.from !== null ? { id: own.id, name: own.name, from: "job" }
    : clientLeadSource ?? (client.status === "error" ? { id: null, name: null, from: "unresolved" } : { id: null, name: null, from: "none" });
  return { job: { ...job, lead_source }, client, notes, pending_tasks, ...extraSections,
    partial: [client, notes, pending_tasks, ...Object.values(extraSections)].some((value) => value.status !== "ok"),
    incomplete: reasons.length > 0, incomplete_reasons: reasons, display_text_truncated: clipped };
}
