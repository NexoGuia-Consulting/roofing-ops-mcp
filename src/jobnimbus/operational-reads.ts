import { z } from "zod";
import { JobNimbusApiError } from "./errors.js";
import { parseUserDirectory } from "./user-directory.js";
import { OFFICE_TIME_ZONE } from "../business/profile.js";
import { key, matchJobStatuses, SETTINGS_PATH, type StatusMatch } from "./settings.js";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const idSchema = z.string().regex(ID);
/** YYYY-MM-DD, optionally followed by THH:mm[:ss[.fff]] and an optional Z or ±HH:mm offset. */
export const CUTOFF_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/;
const pageSchema = { limit: z.number().int().min(1).max(20).default(5), from: z.number().int().min(0).max(9980).default(0) };
export const usersSchema = z.object({ query: z.string().trim().min(2).max(80).regex(/^[^\u0000-\u001f\u007f]+$/).optional(), include_inactive: z.boolean().default(false), limit: z.number().int().min(1).max(20).default(10), from: z.number().int().min(0).max(9980).default(0) }).strict();
export const jobFilesSchema = z.object({ jnid: idSchema.describe("Exact job jnid"), ...pageSchema }).strict();
export type UsersInput = z.input<typeof usersSchema>;
export type JobFilesInput = z.input<typeof jobFilesSchema>;
type Row = Record<string, unknown>;
export type Read = (path: string) => Promise<unknown>;
const JOB_FIELDS = "jnid,number,name,record_type_name,status_name,address_line1,address_line2,city,state_text,zip,primary,date_updated,is_active";
const TASK_FIELDS = "jnid,title,related,is_active,is_completed,date_start,date_end,priority,owners";
export function record(value: unknown): value is Row { return value !== null && typeof value === "object" && !Array.isArray(value); }
/** Only false, null or a missing mark is not private; any other value is private. Used for files, emails and notes. */
export function isMarkedPrivate(value: unknown): boolean { return value !== false && value !== null && value !== undefined; }
function validId(value: unknown): value is string { return typeof value === "string" && ID.test(value); }
function related(row: Row, id: string) { return (record(row.primary) && row.primary.id === id) || (Array.isArray(row.related) && row.related.some((ref) => record(ref) && ref.id === id)); }
function numeric(value: unknown) { return typeof value === "number" && Number.isFinite(value) ? value : null; }
function display() {
  let clipped = false;
  return { text(value: unknown, max = 512) { if (typeof value !== "string" && numeric(value) === null) return null; const s = String(value); if (s.length > max) clipped = true; return s.slice(0, max); }, get clipped() { return clipped; } };
}
export function parse<T>(schema: z.ZodType<T>, input: unknown): T { const result = schema.safeParse(input); if (!result.success) throw new JobNimbusApiError("Invalid operational read input; check required fields and documented limits."); return result.data; }
function page(value: unknown, key: "results" | "files", limit: number, from: number, accept: (row: Row) => boolean) {
  if (!record(value) || !Array.isArray(value[key])) throw new JobNimbusApiError("JobNimbus returned an invalid operational page.");
  const rows = value[key] as unknown[];
  if (rows.length > limit || !rows.every((row): row is Row => record(row) && validId(row.jnid) && accept(row)) || new Set(rows.map((row) => row.jnid)).size !== rows.length) throw new JobNimbusApiError("JobNimbus returned invalid, duplicate or out-of-scope operational records.");
  let total: number | null = null;
  if (value.count !== undefined) {
    if (typeof value.count !== "number" || !Number.isSafeInteger(value.count) || value.count < rows.length || (rows.length > 0 && value.count < from + rows.length) || (rows.length === 0 && value.count > from)) throw new JobNimbusApiError("JobNimbus returned an inconsistent operational count.");
    total = value.count;
  }
  return { rows, total, has_more: total === null ? null : from + rows.length < total };
}
function metadata(total: number | null, returned: number, from: number) {
  const more = total === null ? null : from + returned < total;
  return { total_matches: total, returned, from, has_more: more, next_from: more !== false && returned > 0 && from + returned <= 9980 ? from + returned : null, incomplete: from > 0 || more !== false };
}
function path(resource: "jobs" | "tasks" | "files", fields: string, limit: number, from: number, filter: Row, sortField: string, sortDirection = "asc") {
  return `${resource}?${new URLSearchParams({ fields, size: String(limit), from: String(from), filter: JSON.stringify(filter), sort_field: sortField, sort_direction: sortDirection })}`;
}
function jobSummary(row: Row, out: ReturnType<typeof display>) {
  const primary = record(row.primary) ? row.primary : {};
  return { jnid: row.jnid as string, number: out.text(row.number), name: out.text(row.name), workflow: out.text(row.record_type_name), status: out.text(row.status_name), date_updated: numeric(row.date_updated), address: { line1: out.text(row.address_line1), line2: out.text(row.address_line2), city: out.text(row.city), state: out.text(row.state_text), zip: out.text(row.zip) }, client: { id: validId(primary.id) ? primary.id : null, name: out.text(primary.name) } };
}

export async function getUsers(input: UsersInput, maxPageSize: number, read: Read) {
  const options = parse(usersSchema, input); const limit = Math.min(options.limit, maxPageSize);
  // /account/users documents no server pagination or name filter. One byte-bounded read; filter locally.
  const raw = await read("account/users");
  const { users, date_updated } = parseUserDirectory(raw);
  const query = options.query?.toLocaleLowerCase("en-US"); const out = display();
  const matches = users.filter((u) => options.include_inactive || u.is_active).filter((u) => !query || u.id.toLowerCase().includes(query) || u.name?.toLocaleLowerCase("en-US").includes(query));
  const results = matches.slice(options.from, options.from + limit).map((u) => ({ ...u, name: out.text(u.name) }));
  const meta = metadata(matches.length, results.length, options.from);
  return { ...meta, incomplete: meta.incomplete || out.clipped, limit, query: options.query ?? null, include_inactive: options.include_inactive, source_total: users.length, directory_date_updated: numeric(date_updated), server_side_filter: false, display_text_truncated: out.clipped, results };
}

const FILE_FIELDS = "jnid,filename,content_type,size,date_created,date_updated,record_type,record_type_name,is_private,primary,related,is_active";
/** JobNimbus marks photos with record_type_name "Photo" (record_type 2 is not unique to photos). */
const isPhoto = (row: Row) => typeof row.record_type_name === "string" && row.record_type_name.trim().toLowerCase() === "photo";
const PHOTO_TERM = { term: { record_type_name: "Photo" } };

/**
 * Files section of jobnimbus_get_job_context: the newest documents (every
 * file that is not a photo) and a separate photo count. Photos are counted,
 * never listed. The caller has already verified the job.
 */
export async function jobFilesOverview(jnid: string, maxPageSize: number, read: Read) {
  if (!validId(jnid)) throw new JobNimbusApiError("Invalid job jnid for the files section.");
  const limit = Math.min(20, maxPageSize); const out = display(); const warnings: string[] = [];
  const scope = (extra: Row) => ({ must: [{ term: { is_active: true } }], should: [{ term: { "primary.id": jnid } }, { term: { "related.id": jnid } }], minimum_should_match: 1, ...extra });
  const inScope = (row: Row) => related(row, jnid) && row.is_active === true && typeof row.filename === "string";
  const [docsResult, photosResult] = await Promise.allSettled([
    (async () => page(await read(path("files", FILE_FIELDS, limit, 0, scope({ must_not: [PHOTO_TERM] }), "date_created", "desc")), "files", limit, 0, inScope))(),
    (async () => page(await read(path("files", "jnid,record_type_name,primary,related,is_active,filename", 1, 0, scope({ must: [{ term: { is_active: true } }, PHOTO_TERM] }), "date_created", "desc")), "files", 1, 0, (row) => inScope(row) && isPhoto(row)))(),
  ]);
  if (docsResult.status === "rejected") throw docsResult.reason;
  const docs = docsResult.value;
  // Never trust the provider filter alone: a photo that slips through is dropped, and the counts are then not exact.
  const kept = docs.rows.filter((row) => !isPhoto(row));
  if (kept.length !== docs.rows.length) warnings.push("JobNimbus returned photos in the document list; they were left out, so documents_total may include photos.");
  const visible = kept.filter((row) => !isMarkedPrivate(row.is_private));
  const privateLeftOut = kept.length - visible.length;
  if (privateLeftOut > 0) warnings.push(`${privateLeftOut} private file(s) were left out.`);
  let photosCount: number | null = null;
  if (photosResult.status === "fulfilled" && photosResult.value.total !== null) photosCount = photosResult.value.total;
  else warnings.push("The photo count could not be read; photos_count is unknown, not zero.");
  const more = docs.total === null ? null : docs.rows.length < docs.total;
  if (more !== false) warnings.push(more ? "More documents exist than this page lists; jobnimbus_list_job_files lists every file that is not private, photos included." : "JobNimbus did not return a document total; completeness cannot be confirmed.");
  const results = visible.map((row) => ({ jnid: row.jnid, filename: out.text(row.filename), content_type: out.text(row.content_type), size_bytes: numeric(row.size), record_type_name: out.text(row.record_type_name), is_private: typeof row.is_private === "boolean" ? row.is_private : null, date_created: numeric(row.date_created), date_updated: numeric(row.date_updated) }));
  if (out.clipped) warnings.push("Some file names were shortened to 512 characters.");
  return {
    documents_total: docs.total, photos_count: photosCount, private_left_out: privateLeftOut, returned: results.length, limit, has_more: more,
    how_counted: "Photos (JobNimbus file type Photo) are counted in photos_count and not listed. Documents are every other file, newest first, including images filed as documents. documents_total and photos_count are JobNimbus totals and include private files. Metadata only; nothing was downloaded.",
    incomplete: warnings.length > 0, warnings, display_text_truncated: out.clipped, downloads_performed: false, results,
  };
}

/**
 * One page of the active files of a job, newest first, or only the file `fileId` of that job. Rows are checked
 * here too, never on the provider's filter alone.
 */
export async function filePage(jobId: string, limit: number, from: number, read: Read, fileId?: string) {
  const must: Row[] = [{ term: { is_active: true } }, ...(fileId === undefined ? [] : [{ term: { jnid: fileId } }])];
  const filter = { must, should: [{ term: { "primary.id": jobId } }, { term: { "related.id": jobId } }], minimum_should_match: 1 };
  return page(await read(path("files", FILE_FIELDS, limit, from, filter, "date_created", "desc")), "files", limit, from,
    (row) => related(row, jobId) && row.is_active === true && typeof row.filename === "string" && (fileId === undefined || row.jnid === fileId));
}

export async function listJobFiles(input: JobFilesInput, maxPageSize: number, read: Read) {
  const options = parse(jobFilesSchema, input); const limit = Math.min(options.limit, maxPageSize); const out = display();
  const job = await read(`jobs/${encodeURIComponent(options.jnid)}?${new URLSearchParams({ fields: "jnid,number,name" })}`);
  if (!record(job) || job.jnid !== options.jnid) throw new JobNimbusApiError("JobNimbus returned an invalid job for file listing.");
  const result = await filePage(options.jnid, limit, options.from, read);
  const visible = result.rows.filter((row) => !isMarkedPrivate(row.is_private));
  const privateLeftOut = result.rows.length - visible.length;
  const results = visible.map((row) => ({ jnid: row.jnid, filename: out.text(row.filename), content_type: out.text(row.content_type), size_bytes: numeric(row.size), record_type: numeric(row.record_type), record_type_name: out.text(row.record_type_name), is_private: typeof row.is_private === "boolean" ? row.is_private : null, date_created: numeric(row.date_created), date_updated: numeric(row.date_updated) }));
  // Page by the rows JobNimbus returned, not by the files shown, so a page of only private files still has next_from.
  const meta = metadata(result.total, result.rows.length, options.from);
  return { job: { jnid: job.jnid, number: out.text(job.number), name: out.text(job.name) }, ...meta, returned: results.length, private_left_out: privateLeftOut, limit, incomplete: meta.incomplete || out.clipped || privateLeftOut > 0, display_text_truncated: out.clipped, downloads_performed: false, results };
}

function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)) - Math.floor(utcMs / 1000) * 1000;
}

/** Converts the cutoff to Unix seconds. Numbers pass through; strings are calendar dates or date-times. */
export function cutoffToUnix(before: number | string, timeZone = OFFICE_TIME_ZONE): number {
  if (typeof before === "number") return before;
  const m = CUTOFF_DATE.exec(before.trim());
  if (!m) throw new JobNimbusApiError("Invalid cutoff date; use YYYY-MM-DD, an ISO date-time, or Unix seconds.");
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4] ?? "0", m[5] ?? "0", m[6] ?? "0"].map(Number) as [number, number, number, number, number, number];
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(wall);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {
    throw new JobNimbusApiError("Invalid cutoff date; that calendar date or time does not exist.");
  }
  let utc: number;
  const zone = m[7];
  if (zone === "Z") utc = wall;
  else if (zone) { const sign = zone[0] === "-" ? -1 : 1; utc = wall - sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * 60_000; }
  else { utc = wall - zoneOffsetMs(wall, timeZone); utc = wall - zoneOffsetMs(utc, timeZone); }
  const seconds = Math.floor(utc / 1000);
  if (seconds < 1 || seconds > 253402300799) throw new JobNimbusApiError("Invalid cutoff date; it is outside the supported range.");
  return seconds;
}
