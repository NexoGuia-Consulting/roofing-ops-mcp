import { z } from "zod";
import { JobNimbusApiError } from "./errors.js";
import { listRecordEmails } from "./job-emails.js";
import { isMarkedPrivate } from "./operational-reads.js";

/**
 * Read-only, paged list of the active notes linked to one job (its full note
 * history), with full note text. Complements jobnimbus_get_job_context, which
 * only shows a few recent notes. With type=emails, the emails logged on a job
 * or a contact instead (job-emails.ts).
 */

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const NOTE_TEXT_MAX = 20_000;
const NOTE_FIELDS = "jnid,note,primary,related,record_type_name,is_active,is_private,date_created,date_updated,created_by,created_by_name";
const JOB_FIELDS = "jnid,number,name";

export const jobNotesSchema = z.object({
  jnid: z.string().regex(ID).describe("Exact job jnid returned by jobnimbus_search_jobs; not its job number. With type=emails also a contact jnid"),
  limit: z.number().int().min(1).max(50).default(20).describe("Notes in this response (1-50)"),
  from: z.number().int().min(0).max(9980).default(0).describe("Offset; use next_from from the previous response"),
  order: z.enum(["newest", "oldest"]).default("newest").describe("newest first (default) or oldest first"),
  type: z.enum(["notes", "emails"]).default("notes"),
}).strict();

export type JobNotesInput = z.input<typeof jobNotesSchema>;
type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
function idOf(value: unknown): string | null {
  const id = isRow(value) ? value.id : value;
  return typeof id === "string" && ID.test(id) ? id : null;
}
function relatedTo(row: Row, jnid: string): boolean {
  return idOf(row.primary) === jnid || (Array.isArray(row.related) && row.related.some((ref) => idOf(ref) === jnid));
}
const text = (value: unknown, max = 512): string | null =>
  typeof value === "string" ? value.slice(0, max) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;

export async function listJobNotes(input: JobNotesInput, maxPageSize: number, read: Read) {
  const parsed = jobNotesSchema.safeParse(input);
  if (!parsed.success) throw new JobNimbusApiError("Invalid job notes input: valid job jnid, limit 1–50, from 0–9980 and type notes or emails required.");
  const { jnid, from, order, type } = parsed.data;
  if (type === "emails") return listRecordEmails({ jnid, from, order, limit: parsed.data.limit }, maxPageSize, read);
  return notesPage({ jnid, from, order, limit: parsed.data.limit }, maxPageSize, read);
}

export type JobNotesPage = Awaited<ReturnType<typeof notesPage>>;

async function notesPage(input: { jnid: string; from: number; order: "newest" | "oldest"; limit: number }, maxPageSize: number, read: Read) {
  const { jnid, from, order } = input;
  const limit = Math.min(input.limit, maxPageSize);

  // Verify the job first: no note reads for an inaccessible or invalid job.
  const job = await read(`jobs/${encodeURIComponent(jnid)}?${new URLSearchParams({ fields: JOB_FIELDS })}`);
  if (!isRow(job) || job.jnid !== jnid) throw new JobNimbusApiError("JobNimbus returned an invalid job record.");

  const query = new URLSearchParams({
    size: String(limit), from: String(from), fields: NOTE_FIELDS,
    sort_field: "date_created", sort_direction: order === "newest" ? "desc" : "asc",
    filter: JSON.stringify({
      must: [{ term: { record_type_name: "Note" } }, { term: { is_active: true } }],
      should: [{ term: { "primary.id": jnid } }, { term: { "related.id": jnid } }], minimum_should_match: 1,
    }),
  });
  const page = await read(`activities?${query}`);
  if (!isRow(page) || !Array.isArray(page.activity)) throw new JobNimbusApiError("JobNimbus returned an invalid notes page.");
  const raw = page.activity as unknown[];
  if (raw.length > limit || !raw.every((row): row is Row => isRow(row) && typeof row.jnid === "string" && ID.test(row.jnid))) {
    throw new JobNimbusApiError("JobNimbus returned an invalid notes page.");
  }
  if (new Set(raw.map((row) => row.jnid)).size !== raw.length) throw new JobNimbusApiError("JobNimbus returned duplicate notes.");
  // Never trust the provider filter alone.
  const active = raw.filter((row) => relatedTo(row, jnid) && row.record_type_name === "Note" && row.is_active === true && typeof row.note === "string");
  const dropped = raw.length - active.length;
  const rows = active.filter((row) => !isMarkedPrivate(row.is_private));
  const privateLeftOut = active.length - rows.length;
  let total: number | null = null;
  if (page.count !== undefined) {
    if (typeof page.count !== "number" || !Number.isSafeInteger(page.count) || page.count < 0) throw new JobNimbusApiError("JobNimbus returned an invalid notes count.");
    total = page.count;
  }
  if (total !== null && from < total && raw.length === 0) throw new JobNimbusApiError("JobNimbus returned an empty page before the end of the notes.");
  const hasMore = total === null ? raw.length >= limit : from + raw.length < total;
  const nextFrom = hasMore && raw.length > 0 && from + raw.length <= 9980 ? from + raw.length : null;

  const notes = rows.map((row) => {
    const note = row.note as string;
    return {
      jnid: row.jnid as string,
      note: note.slice(0, NOTE_TEXT_MAX),
      text_truncated: note.length > NOTE_TEXT_MAX,
      date_created: number(row.date_created),
      date_updated: number(row.date_updated),
      author: { id: idOf(row.created_by), name: text(row.created_by_name) },
    };
  });
  const reasons: string[] = [];
  if (hasMore) reasons.push(nextFrom === null
    ? "More notes exist beyond the API's 10,000-record window."
    : `More notes exist; call again with from=${nextFrom}.`);
  if (total === null) reasons.push("The API omitted the total; completeness cannot be confirmed.");
  if (dropped > 0) reasons.push(`${dropped} record(s) returned by the API were not active notes of this job and were left out.`);
  if (privateLeftOut > 0) reasons.push(`${privateLeftOut} private note(s) were left out.`);
  if (notes.some((n) => n.text_truncated)) reasons.push(`Some notes are longer than ${NOTE_TEXT_MAX} characters and were shortened.`);
  return {
    job: { jnid, number: text(job.number), name: text(job.name) },
    order, limit, from,
    returned: notes.length,
    total_notes: total,
    private_left_out: privateLeftOut,
    has_more: hasMore,
    next_from: nextFrom,
    incomplete: reasons.length > 0,
    incomplete_reasons: reasons,
    notes,
  };
}
