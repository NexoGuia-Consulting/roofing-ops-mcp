import { z } from "zod";
import { draftHash } from "../draft-id.js";
import { JobNimbusApiError } from "./errors.js";

/**
 * Renaming one JobNimbus contact (first_name, last_name, company) through
 * jobnimbus_update_job, in two steps like the job update: the draft only reads
 * (the contact, the active contacts that already have the new display name,
 * and the contact's active jobs); the confirm repeats those reads, sends one
 * PUT /contacts/<jnid> with only the changed fields, and reads the contact back.
 *
 * Display name rule (a contact is named only with the customer's name): when a first or last name is given, changed or not,
 * display_name becomes "First Last" and the draft warns about any other text
 * the old one held (for example a booking tag left in the display name while the
 * names are already right); when only the company is given,
 * display_name follows it only if it was the old company. JobNimbus does not reliably recalculate display_name, so the PUT
 * sends it.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

/** Longest first or last name accepted. */
export const CONTACT_NAME_MAX = 128;
export const CONTACT_RENAME_FIELDS = ["first_name", "last_name", "company"] as const;
export type ContactRenameField = typeof CONTACT_RENAME_FIELDS[number];
/** Most rows read by each warning check. */
const CHECK_PAGE = 50;

/** One line of text: no control characters (C0, DEL, C1) and no Unicode line or paragraph separators. */
const ONE_LINE = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/;

/**
 * A trimmed one-line text of 1 to `max` characters, checked on the server only
 * (.refine), so the tool's schema publishes neither a pattern nor the lengths.
 * Empty is refused: this version never clears a name.
 */
export const oneLineText = (max: number) => z.string().trim().refine(
  (value) => value.length >= 1 && value.length <= max && ONE_LINE.test(value),
  `Use 1 to ${max} characters on one line; control characters are not allowed, and a name cannot be cleared`,
);

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
/** A stored text, trimmed, or "" when absent or not text. */
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const short = (value: unknown, max = 256): string | null => (text(value) === "" ? null : text(value).slice(0, max));
/** Letters and digits of any script, lower case, without accents or apostrophes, one space between words. */
const looseName = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/['\u2019`]/g, "")
  .split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ");
/**
 * Two names are the same with case, accents and punctuation ignored. Letters of
 * every script count (not only a-z), and a name with no letter or digit is the
 * same as nothing.
 */
export const sameName = (a: string, b: string): boolean => {
  const loose = looseName(a);
  return loose !== "" && loose === looseName(b);
};
const notFound = (error: unknown) => error instanceof JobNimbusApiError && error.status === 404;

export const CONTACT_RENAME_READ_FIELDS = "jnid,number,is_active,display_name,first_name,last_name,company,record_type_name,status_name";
export const contactRenamePath = (jnid: string) => `contacts/${encodeURIComponent(jnid)}?${new URLSearchParams({ fields: CONTACT_RENAME_READ_FIELDS })}`;
const listPath = (resource: string, fields: string, must: Row[], size: number) =>
  `${resource}?${new URLSearchParams({ size: String(size), from: "0", fields, filter: JSON.stringify({ must }) })}`;

export interface ContactRenameInput {
  jnid: string;
  first_name?: string;
  last_name?: string;
  company?: string;
}

export interface ContactRenameChange {
  field: ContactRenameField | "display_name";
  from: string | null;
  to: string;
}

export interface PreparedContactRename {
  contact: { jnid: string; number: string | null; name: string | null };
  changes: ContactRenameChange[];
  /** Exactly the fields that would be sent in the PUT; empty when nothing changes. */
  body: Record<string, string>;
  draft_id: string;
  warnings: string[];
}

/**
 * Text the old display name holds besides the old first and last name ("" when
 * none). The longer name is taken out first, so a first name inside a
 * hyphenated last name is not; an apostrophe matches any apostrophe; what is
 * left without a letter or digit is not text.
 */
export function otherDisplayText(display: string, first: string, last: string): string {
  let rest = display;
  for (const part of [first, last].filter(Boolean).sort((a, b) => b.length - a.length)) {
    const pattern = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['\u2019`]/g, "['\u2019`]");
    rest = rest.replace(new RegExp(`(?<![\\p{L}\\p{N}'\u2019\\-])${pattern}(?![\\p{L}\\p{N}'\u2019\\-])`, "iu"), " ");
  }
  const left = rest.replace(/\s+/g, " ").replace(/^[\s,;:&/\-–—]+|[\s,;:&/\-–—]+$/gu, "").trim();
  return /[\p{L}\p{N}]/u.test(left) ? left : "";
}

/** The display name after the change, by the rule above. */
export function nextDisplayName(current: { first: string; last: string; company: string; display: string }, input: ContactRenameInput): string {
  const first = input.first_name ?? current.first;
  const last = input.last_name ?? current.last;
  const company = input.company ?? current.company;
  // A name given, even with its stored value, says how the customer is named.
  if (input.first_name !== undefined || input.last_name !== undefined) return [first, last].filter(Boolean).join(" ");
  if (company !== current.company && current.company !== "" && sameName(current.display, current.company)) return company;
  return current.display;
}

/**
 * The job-side error when the jnid given with contact fields is not a contact:
 * a job names its client's jnid to use instead. Always throws.
 */
async function notAContact(jnid: string, read: Read): Promise<never> {
  let job: unknown;
  try { job = await read(`jobs/${encodeURIComponent(jnid)}?${new URLSearchParams({ fields: "jnid,number,primary,is_active" })}`); } catch (error) {
    if (notFound(error)) throw new JobNimbusApiError("No contact has this jnid. Use the client.id of the job from jobnimbus_search_jobs, or the jnid from jobnimbus_find_contacts. No write was sent.");
    throw new JobNimbusApiError("No contact has this jnid, and it could not be checked whether it is a job. Use the client.id of the job from jobnimbus_search_jobs. No write was sent.");
  }
  if (!isRow(job) || job.jnid !== jnid) throw new JobNimbusApiError("No contact has this jnid. Use the client.id of the job from jobnimbus_search_jobs. No write was sent.");
  const client = isRow(job.primary) && typeof job.primary.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(job.primary.id) ? job.primary.id : null;
  const number = short(job.number, 32);
  throw new JobNimbusApiError(client
    ? `This jnid is a job${number ? ` (number ${number})` : ""}, not a contact. first_name, last_name and company rename its client: call again with the client's jnid, ${client}. No write was sent.`
    : `This jnid is a job${number ? ` (number ${number})` : ""}, not a contact, and the job has no client. No write was sent.`);
}

/** The active jobs whose client is this contact, re-checked locally. */
async function clientJobs(jnid: string, read: Read, maxPageSize: number): Promise<{ rows: Row[]; complete: boolean }> {
  const size = Math.min(CHECK_PAGE, maxPageSize);
  const page = await read(listPath("jobs", "jnid,number,name,primary,is_active", [{ term: { is_active: true } }, { term: { "primary.id": jnid } }], size));
  if (!isRow(page) || !Array.isArray(page.results) || page.results.length > size) throw new JobNimbusApiError("JobNimbus returned an invalid job page.");
  const rows = page.results.filter((row): row is Row => isRow(row) && typeof row.jnid === "string" && row.is_active !== false && isRow(row.primary) && row.primary.id === jnid);
  const complete = typeof page.count === "number" && page.count <= page.results.length;
  return { rows, complete };
}

/**
 * The contact-side error when the jnid given with job fields is a contact:
 * names its active jobs, whose jnid to use instead. Always throws. Called
 * only after the job read returned 404.
 */
export async function notAJob(jnid: string, read: Read, maxPageSize: number): Promise<never> {
  let contact: unknown;
  try { contact = await read(contactRenamePath(jnid)); } catch (error) {
    if (notFound(error)) throw new JobNimbusApiError("No job or contact has this jnid. Find the exact job with jobnimbus_search_jobs. No write was sent.");
    throw new JobNimbusApiError("No job has this jnid, and it could not be checked whether it is a contact. Find the exact job with jobnimbus_search_jobs. No write was sent.");
  }
  if (!isRow(contact) || contact.jnid !== jnid) throw new JobNimbusApiError("No job has this jnid. Find the exact job with jobnimbus_search_jobs. No write was sent.");
  let jobs = "";
  try {
    const { rows, complete } = await clientJobs(jnid, read, maxPageSize);
    const listed = rows.slice(0, 5).map((row) => `${short(row.name, 80) ?? "(no name)"}${short(row.number, 32) ? ` (number ${short(row.number, 32)})` : ""}: ${row.jnid as string}`);
    jobs = listed.length
      ? ` Its active jobs: ${listed.join("; ")}${rows.length > listed.length || !complete ? "; and more" : ""}.`
      : complete ? " It is the client of no active job." : "";
  } catch {
    // The error below still says what to do; the job list is only a help.
  }
  throw new JobNimbusApiError(`This jnid is a contact, not a job: name, sales_rep_id, source_name, description and custom_fields need the job's jnid.${jobs} To rename the contact itself use first_name, last_name or company. No write was sent.`);
}

/** Reads the contact and builds the draft; the warning checks never block, and a failed one is reported. */
export async function prepareContactRename(input: ContactRenameInput, read: Read, maxPageSize: number): Promise<PreparedContactRename> {
  let contact: unknown;
  try { contact = await read(contactRenamePath(input.jnid)); } catch (error) {
    if (notFound(error)) await notAContact(input.jnid, read);
    throw error;
  }
  if (!isRow(contact) || contact.jnid !== input.jnid) {
    throw new JobNimbusApiError("Contact rename blocked: the exact contact could not be read. Use the client.id from jobnimbus_search_jobs. No write was sent.");
  }
  if (contact.is_active === false) {
    throw new JobNimbusApiError("Contact rename blocked: the contact is inactive (deleted) in JobNimbus. No write was sent.");
  }

  const current = { first: text(contact.first_name), last: text(contact.last_name), company: text(contact.company), display: text(contact.display_name) };
  const warnings: string[] = [];
  const changes: ContactRenameChange[] = [];
  const body: Record<string, string> = {};
  const was: Record<ContactRenameField, string> = { first_name: current.first, last_name: current.last, company: current.company };
  for (const field of CONTACT_RENAME_FIELDS) {
    const next = input[field];
    if (next === undefined) continue;
    if (next === was[field]) { warnings.push(`The ${field.replace("_", " ")} is already "${next}"; it is left as it is.`); continue; }
    changes.push({ field, from: was[field] === "" ? null : was[field], to: next });
    body[field] = next;
  }
  const display = nextDisplayName(current, input);
  if (display !== current.display && display !== "") {
    changes.push({ field: "display_name", from: current.display === "" ? null : current.display, to: display });
    body.display_name = display;
    if (input.first_name !== undefined || input.last_name !== undefined) {
      const other = otherDisplayText(current.display, current.first, current.last);
      if (other !== "") warnings.push(`The current display name has other text, "${other.slice(0, 120)}", that this change removes.`);
    }
  } else if (changes.length && current.display !== "") {
    warnings.push(`The display name stays "${current.display.slice(0, 120)}".`);
  }

  if (changes.length) {
    // Another active contact with the new display name.
    if (body.display_name !== undefined) {
      try {
        const size = Math.min(CHECK_PAGE, maxPageSize);
        const page = await read(listPath("contacts", "jnid,number,display_name,is_active", [{ term: { is_active: true } }, { match_phrase: { display_name: body.display_name } }], size));
        if (!isRow(page) || !Array.isArray(page.results) || page.results.length > size) throw new Error("invalid page");
        const same = page.results.filter((row): row is Row => isRow(row) && typeof row.jnid === "string" && row.jnid !== input.jnid && row.is_active !== false && sameName(text(row.display_name), body.display_name!));
        const complete = typeof page.count === "number" && page.count <= page.results.length;
        if (same.length) {
          const numbers = same.slice(0, 3).map((row) => short(row.number, 32) ?? (row.jnid as string));
          warnings.push(`Another active contact already has the display name "${body.display_name}" (number ${numbers.join(", ")}${same.length > 3 ? " and more" : ""}); check it is not the same customer.`);
        } else if (!complete) {
          warnings.push("It could not be fully checked whether another active contact already has this display name; search for it before confirming.");
        }
      } catch {
        warnings.push("It could not be checked whether another active contact already has this display name; search for it before confirming.");
      }
    }
    // The contact's active jobs show the new name; their own names do not change.
    try {
      const { rows, complete } = await clientJobs(input.jnid, read, maxPageSize);
      if (rows.length > 1 || (!complete && rows.length > 0)) {
        warnings.push(`The contact is the client of ${complete ? "" : "at least "}${rows.length} active jobs; each shows the new name. Job names do not change.`);
      } else if (!complete) {
        warnings.push("The contact's active jobs could not all be counted.");
      }
    } catch {
      warnings.push("The contact's active jobs could not be counted.");
    }
  }

  return {
    contact: { jnid: input.jnid, number: short(contact.number, 32), name: short(contact.display_name) },
    changes,
    body,
    draft_id: draftHash(["contact", input.jnid, { first_name: contact.first_name ?? null, last_name: contact.last_name ?? null, company: contact.company ?? null, display_name: contact.display_name ?? null }, body]),
    warnings,
  };
}

/** Field names whose saved value differs from what was sent (text compared trimmed). */
export function unconfirmedContactFields(sent: Record<string, string>, saved: unknown): string[] {
  if (!isRow(saved)) return Object.keys(sent);
  return Object.keys(sent).filter((field) => text(saved[field]) !== sent[field]);
}
