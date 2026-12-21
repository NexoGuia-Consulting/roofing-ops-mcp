import { z } from "zod";
import { JOBNIMBUS_DRAFT_ID_PATTERN } from "../draft-id.js";
import { CONTACT_NAME_MAX, CONTACT_RENAME_FIELDS, notAJob, oneLineText, sameName, type ContactRenameField } from "./contact-rename.js";
import { customFieldDefinitions, HIDDEN_CUSTOM_FIELDS } from "./custom-fields.js";
import { JobNimbusApiError } from "./errors.js";
import { BUSINESS_PROFILE, OFFICE_TIME_ZONE, type WritableCustomField } from "../business/profile.js";
import { MAX_UNIX_SECONDS, taskDateToUnix } from "./office-time.js";
import { key } from "./settings.js";
import { wordMatcher } from "./text-match.js";
import { parseUserDirectory } from "./user-directory.js";

/**
 * Changing a job's name, sales rep, lead source, description or its writable
 * custom fields (business profile) in two steps (draft, then confirm with the
 * draft's draft_id). The draft only reads: the job, account settings (lead sources and custom field
 * definitions, one fresh read for custom fields), the account users and, for a new name, the
 * active jobs that already have it, each only when a field needs it. The
 * confirmed write is built from a fresh read, and is refused when it no longer
 * matches the draft the user approved. A contact rename (first_name,
 * last_name, company) goes through the same tool but is its own write: see
 * contact-rename.ts.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

export const JOB_DESCRIPTION_MAX = 4000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const NO_CONTROL = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;
/** Longest job name accepted. */
export const JOB_NAME_MAX = 256;
const idSchema = z.string().regex(ID);
/** Custom field text: one line, no control characters (C0, DEL, C1) and no Unicode line or paragraph separators. */
const NO_CONTROL_LINE = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/;
export const CUSTOM_FIELD_WRITE_MAX = 128;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CF_KEY = /^cf_[a-z]{1,16}_\d{1,4}$/;

const WRITABLE = BUSINESS_PROFILE.customFields.writableJob;
export type WritableCustomFieldKey = (typeof WRITABLE)[number]["key"];

/**
 * The only job custom fields this server writes, from the business profile,
 * by input key, with their JobNimbus label and type. Every other custom field
 * stays read-only.
 */
export const WRITABLE_JOB_CUSTOM_FIELDS = Object.freeze(
  Object.fromEntries(WRITABLE.map((field) => [field.key, field])) as Record<WritableCustomFieldKey, (typeof WRITABLE)[number]>,
);

/**
 * Time of day a date custom field is written at, in office time: JobNimbus
 * stores a date picked in its screen at 12:00 office time, on both sides of
 * daylight saving time.
 */
export const CUSTOM_DATE_OFFICE_TIME = "12:00";

// Control characters are checked on the server only (.refine), so the tool's schema does not publish the pattern.
const customText = z.string().trim().min(1).max(CUSTOM_FIELD_WRITE_MAX).refine((value) => NO_CONTROL_LINE.test(value), "Control characters are not allowed").nullable().optional();

/**
 * The custom_fields input schema for some writable fields: one optional,
 * nullable key per field (dates as YYYY-MM-DD), and no other key.
 */
export function customFieldsSchemaFor(fields: readonly WritableCustomField[]) {
  return z.object(Object.fromEntries(fields.map((field) => [field.key, field.type === "date"
    ? z.string().regex(DAY, "Use YYYY-MM-DD").nullable().optional().describe(`${field.label} as YYYY-MM-DD (office time)`)
    : customText.describe(field.input === "dropdown" ? `${field.label}: one of its JobNimbus options` : `${field.label} (text)`)]))).strict();
}
const customFieldsSchema = customFieldsSchemaFor(WRITABLE);

export const updateJobSchema = z.object({
  jnid: idSchema.describe("jnid of the exact job, or of the contact to rename (client.id), from jobnimbus_search_jobs"),
  name: oneLineText(JOB_NAME_MAX).optional().describe("New job name"),
  sales_rep_id: idSchema.optional().describe("New sales rep: an active account user id (jobnimbus_get_users or ops_reference). Replaces the old rep in the job's owners; other owners are kept"),
  source_name: z.string().trim().min(1).max(128).refine((value) => NO_CONTROL.test(value), "Control characters are not allowed").optional()
    .describe("New lead source, one of the account's lead sources (ops_reference); case and punctuation ignored"),
  description: z.string().max(JOB_DESCRIPTION_MAX).refine((value) => NO_CONTROL.test(value), "Control characters other than line breaks and tabs are not allowed").optional()
    .describe("Job description text. With description_mode=replace an empty string clears it"),
  description_mode: z.enum(["replace", "append"]).default("replace")
    .describe("replace (default): the text replaces the description. append: added after the current text, separated by a blank line"),
  custom_fields: customFieldsSchema.optional()
    .describe("Job custom fields to set. Drop-downs take only their JobNimbus options. null clears a field, except one JobNimbus marks required"),
  first_name: oneLineText(CONTACT_NAME_MAX).optional().describe("Contact rename only, like last_name and company"),
  last_name: oneLineText(CONTACT_NAME_MAX).optional(),
  company: oneLineText(JOB_NAME_MAX).optional(),
  confirm: z.boolean().default(false).describe("false/omitted: return the draft only. true: send it, only after the user approved this exact draft"),
  draft_id: z.string().regex(JOBNIMBUS_DRAFT_ID_PATTERN).optional().describe("Required with confirm=true: the draft_id of the draft the user approved"),
}).strict();

export type UpdateJobInput = z.input<typeof updateJobSchema>;
export type ParsedUpdateJob = z.output<typeof updateJobSchema>;

export interface JobUpdateChange {
  field: "name" | "sales_rep" | "source" | "description" | "custom_field";
  /** Custom fields only: the JobNimbus label. */
  label?: string;
  from: unknown;
  to: unknown;
  /** Date custom fields only: the stored and the new Unix seconds beside the YYYY-MM-DD days. */
  from_unix?: number | null;
  to_unix?: number | null;
}

/** One custom field in the PUT body, kept to check the read-back. */
export interface CustomFieldWrite {
  label: string;
  /** The `cf_` key. */
  key: string;
  type: "string" | "date";
  /** What was sent: the text (`""` clears) or Unix seconds (`0` clears). */
  value: string | number;
}

export interface PreparedJobUpdate {
  job: Row;
  changes: JobUpdateChange[];
  owners_before?: Row[];
  owners_after?: Row[];
  /** Exactly the fields that would be sent in the PUT; empty when nothing changes. */
  body: Row;
  /** The custom fields in `body`, to check on the read-back. */
  custom: CustomFieldWrite[];
  /** True when the job was read in full (custom fields asked for). */
  full_read: boolean;
  draftParts: unknown[];
  warnings: string[];
}

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown, max = 256): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;

export const JOB_UPDATE_FIELDS = "jnid,number,name,record_type_name,status_name,is_active,sales_rep,sales_rep_name,source,source_name,description,owners,address_line1";
/**
 * The job read for an update. With custom fields the whole job is read: a
 * single job GET ignores `fields` and returns every key anyway, and
 * the custom values must be there.
 */
export const jobUpdatePath = (jnid: string, full = false) =>
  full ? `jobs/${encodeURIComponent(jnid)}` : `jobs/${encodeURIComponent(jnid)}?${new URLSearchParams({ fields: JOB_UPDATE_FIELDS })}`;

const officeDay = new Intl.DateTimeFormat("en-CA", { timeZone: OFFICE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
/** A stored date custom field as an office-time YYYY-MM-DD, or null when empty (absent, null, 0) or not Unix seconds. */
const storedDay = (value: unknown): string | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_UNIX_SECONDS ? officeDay.format(new Date(value * 1000)) : null;

/** The requested custom fields, in the allow-list's order; keys given as undefined are left out. */
function requestedCustomFields(parsed: ParsedUpdateJob): Array<[WritableCustomFieldKey, string | null]> {
  const given = parsed.custom_fields;
  if (!given) return [];
  return (Object.keys(WRITABLE_JOB_CUSTOM_FIELDS) as WritableCustomFieldKey[])
    .filter((name) => given[name] !== undefined)
    .map((name) => [name, given[name] as string | null]);
}

/** A YYYY-MM-DD office-time day as the Unix seconds JobNimbus stores for it; throws for a day that does not exist. */
export function customDateToUnix(day: string, fieldKey: string): number {
  const field = `custom_fields.${fieldKey}`;
  if (!DAY.test(day)) throw new JobNimbusApiError(`Invalid ${field}: use YYYY-MM-DD. No write was sent.`);
  if (day < "1970-01-01") throw new JobNimbusApiError(`Invalid ${field}: ${day} is before 1970-01-01, the earliest date this server writes. No write was sent.`);
  let seconds: number;
  try { seconds = taskDateToUnix(`${day}T${CUSTOM_DATE_OFFICE_TIME}`, field); } catch {
    throw new JobNimbusApiError(`Invalid ${field}: ${day} is not a real calendar day. No write was sent.`);
  }
  return seconds;
}

interface WritableDefinition { label: string; key: string; type: "string" | "date"; required: boolean; options: string[] | null }

/**
 * The JobNimbus definition of one writable custom field, found by its label
 * through the allow-list. Throws (nothing sent) when the name is not in the
 * allow-list, or the definition is missing, ambiguous, hidden, of another
 * type, without a `cf_` key, or a drop-down without options.
 */
export function writableCustomField(name: string, definitions: unknown[]): WritableDefinition {
  if (!Object.hasOwn(WRITABLE_JOB_CUSTOM_FIELDS, name)) {
    throw new JobNimbusApiError(`"${name.slice(0, 64)}" is not a job custom field this server writes. Writable: ${Object.keys(WRITABLE_JOB_CUSTOM_FIELDS).join(", ")}. No write was sent.`);
  }
  const wanted = WRITABLE_JOB_CUSTOM_FIELDS[name as WritableCustomFieldKey];
  if (HIDDEN_CUSTOM_FIELDS.some((label) => key(label) === key(wanted.label))) {
    throw new JobNimbusApiError(`The job custom field "${wanted.label}" is hidden on this server and cannot be written. No write was sent.`);
  }
  const rows = definitions.filter((row): row is Row => isRow(row) && row.is_active !== false && typeof row.title === "string" && key(row.title) === key(wanted.label));
  if (rows.length === 0) {
    throw new JobNimbusApiError(`The job custom field "${wanted.label}" was not found in JobNimbus settings (renamed or removed), so it cannot be written. No write was sent.`);
  }
  if (rows.length > 1) {
    throw new JobNimbusApiError(`JobNimbus settings have ${rows.length} job custom fields named like "${wanted.label}", so the right one is not known. No write was sent.`);
  }
  const row = rows[0]!;
  if (row.visible === false) {
    throw new JobNimbusApiError(`The job custom field "${wanted.label}" is hidden in JobNimbus settings, so it cannot be written. No write was sent.`);
  }
  if (row.type !== wanted.type) {
    throw new JobNimbusApiError(`The job custom field "${wanted.label}" is no longer of type ${wanted.type} in JobNimbus settings, so it cannot be written. No write was sent.`);
  }
  if (typeof row.field !== "string" || !CF_KEY.test(row.field)) {
    throw new JobNimbusApiError(`The job custom field "${wanted.label}" has no system key in JobNimbus settings, so it cannot be written. No write was sent.`);
  }
  // Resolve privacy and identity before reading the old value or listing options.
  const visible = customFieldDefinitions({ custom_fields_job: definitions }, "job")
    .some((field) => field.visible && !field.is_currency && field.key === row.field);
  if (!visible || wanted.systemKey !== row.field || (row.title as string).trim() !== wanted.label) {
    throw new JobNimbusApiError("The job custom field is hidden or its identity could not be verified. No write was sent.");
  }
  const options = Array.isArray(row.options) ? row.options.filter((o): o is string => typeof o === "string" && o.trim() !== "").map((o) => o.trim()) : [];
  const dropDown = wanted.type === "string" && (row.is_ddn === true || options.length > 0);
  if (dropDown && options.length === 0) {
    throw new JobNimbusApiError(`The job custom field "${wanted.label}" is a drop-down with no options in JobNimbus settings, so it cannot be written. No write was sent.`);
  }
  return { label: (row.title as string).trim(), key: row.field, type: wanted.type, required: row.is_required === true, options: dropDown ? options : null };
}

/** The contact fields given, in a fixed order. */
export const contactFieldsOf = (parsed: ParsedUpdateJob): ContactRenameField[] => CONTACT_RENAME_FIELDS.filter((field) => parsed[field] !== undefined);

/**
 * The job fields given. description_mode counts only as "append": its default,
 * "replace", is filled in by the MCP SDK before the call, so it cannot tell
 * whether the caller sent it.
 */
const jobFieldsOf = (parsed: ParsedUpdateJob): string[] => [
  ...(parsed.name !== undefined ? ["name"] : []),
  ...(parsed.sales_rep_id !== undefined ? ["sales_rep_id"] : []),
  ...(parsed.source_name !== undefined ? ["source_name"] : []),
  ...(parsed.description !== undefined ? ["description"] : []),
  ...(parsed.description_mode === "append" ? ["description_mode"] : []),
  ...(parsed.custom_fields !== undefined ? ["custom_fields"] : []),
];

/** Parses input; every failure says that nothing was sent. */
export function parseUpdateJob(input: UpdateJobInput): ParsedUpdateJob {
  const result = updateJobSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new JobNimbusApiError(`Invalid job update: ${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "check the fields"}. No write was sent.`);
  }
  const parsed = result.data;
  // One record per call: contact fields rename the contact, every other field changes the job.
  const contactFields = contactFieldsOf(parsed);
  const jobFields = jobFieldsOf(parsed);
  if (contactFields.length > 0 && jobFields.length > 0) {
    throw new JobNimbusApiError(`One record per call: ${contactFields.join(", ")} rename a contact, and ${jobFields.join(", ")} change a job. Make two calls, each with its own jnid (the job's, and the contact's client.id). No write was sent.`);
  }
  const custom = requestedCustomFields(parsed);
  if (contactFields.length === 0 && parsed.name === undefined && parsed.sales_rep_id === undefined && parsed.source_name === undefined && parsed.description === undefined && custom.length === 0) {
    throw new JobNimbusApiError("Give at least one of name, sales_rep_id, source_name, description or a custom_fields key for a job, or first_name, last_name or company to rename a contact. No write was sent.");
  }
  // A date that does not exist is refused before any read.
  for (const [name, value] of custom) if (WRITABLE_JOB_CUSTOM_FIELDS[name].type === "date" && value !== null) customDateToUnix(value, name);
  if (parsed.description_mode === "append" && (parsed.description === undefined || parsed.description.trim() === "")) {
    throw new JobNimbusApiError("description_mode=append needs non-empty description text. To clear the description use description=\"\" with description_mode=replace. No write was sent.");
  }
  if (parsed.confirm && !parsed.draft_id) {
    throw new JobNimbusApiError("confirm=true needs the draft_id of the draft the user approved. Call without confirm first, show the draft, then call again with the same fields, confirm=true and its draft_id. No write was sent.");
  }
  return parsed;
}

const ownerIds = (owners: unknown): string[] =>
  Array.isArray(owners) ? owners.filter(isRow).map((o) => o.id).filter((id): id is string => typeof id === "string") : [];

/** Most active jobs read to find another one with the new name. */
const SAME_NAME_PAGE = 50;

/** Warnings for a new job name: the street address in the name, and other active jobs with that name. A failed check is reported. */
async function jobNameWarnings(jnid: string, name: string, job: Row, read: Read, maxPageSize: number): Promise<string[]> {
  const warnings: string[] = [];
  const address = typeof job.address_line1 === "string" ? job.address_line1.trim() : "";
  const matches = address ? wordMatcher(address) : null;
  if (!matches) warnings.push("The job has no street address, so the new name was not compared with it.");
  else if (!matches([name])) warnings.push(`The new name does not contain the job's street address, "${address.slice(0, 120)}"; JobNimbus jobs usually carry their street address in the name.`);
  try {
    const size = Math.min(SAME_NAME_PAGE, maxPageSize);
    const query = new URLSearchParams({
      size: String(size), from: "0", fields: "jnid,number,name,is_active",
      filter: JSON.stringify({ must: [{ term: { is_active: true } }, { match_phrase: { name } }] }),
    });
    const page = await read(`jobs?${query}`);
    if (!isRow(page) || !Array.isArray(page.results) || page.results.length > size) throw new Error("invalid page");
    const same = page.results.filter((row): row is Row => isRow(row) && typeof row.jnid === "string" && row.jnid !== jnid && row.is_active !== false && typeof row.name === "string" && sameName(row.name, name));
    const complete = typeof page.count === "number" && page.count <= page.results.length;
    if (same.length) {
      const numbers = same.slice(0, 3).map((row) => str(row.number, 32) ?? (row.jnid as string));
      warnings.push(`Another active job already has the name "${name}" (number ${numbers.join(", ")}${same.length > 3 ? " and more" : ""}).`);
    } else if (!complete) {
      warnings.push("It could not be fully checked whether another active job already has this name; search for it before confirming.");
    }
  } catch {
    warnings.push("It could not be checked whether another active job already has this name; search for it before confirming.");
  }
  return warnings;
}

const notFound = (error: unknown) => error instanceof JobNimbusApiError && error.status === 404;

export async function prepareJobUpdate(parsed: ParsedUpdateJob, read: Read, readSettings: () => Promise<unknown>, maxPageSize = SAME_NAME_PAGE): Promise<PreparedJobUpdate> {
  const customRequested = requestedCustomFields(parsed);
  const fullRead = customRequested.length > 0;
  let job: unknown;
  try { job = await read(jobUpdatePath(parsed.jnid, fullRead)); } catch (error) {
    // A contact's jnid with job fields: say so, and name its jobs.
    if (notFound(error)) await notAJob(parsed.jnid, read, maxPageSize);
    throw error;
  }
  if (!isRow(job) || job.jnid !== parsed.jnid) {
    throw new JobNimbusApiError("Job update blocked: the exact job could not be read. Check the jnid with jobnimbus_search_jobs. No write was sent.");
  }
  if (job.is_active === false) {
    throw new JobNimbusApiError("Job update blocked: the job is inactive (deleted) in JobNimbus. No write was sent.");
  }

  const warnings: string[] = [];
  const changes: JobUpdateChange[] = [];
  const body: Row = {};
  const custom: CustomFieldWrite[] = [];
  // Settings are read at most once per draft, shared by the lead source and custom field checks.
  let settingsRead: Promise<unknown> | undefined;
  const settingsOnce = () => (settingsRead ??= readSettings());
  let ownersBefore: Row[] | undefined;
  let ownersAfter: Row[] | undefined;

  // Users are read once and reused for both the rep check and owner names.
  let users: ReturnType<typeof parseUserDirectory>["users"] | undefined;
  const nameOf = (id: string | null) => (id ? users?.find((u) => u.id === id)?.name ?? null : null);

  if (parsed.name !== undefined) {
    const currentName = typeof job.name === "string" ? job.name.trim() : "";
    if (currentName === parsed.name) {
      warnings.push(`The job is already named "${parsed.name}"; the name is left as it is.`);
    } else {
      changes.push({ field: "name", from: currentName === "" ? null : currentName, to: parsed.name });
      body.name = parsed.name;
      warnings.push(...await jobNameWarnings(parsed.jnid, parsed.name, job, read, maxPageSize));
    }
  }

  if (parsed.sales_rep_id !== undefined) {
    try { users = parseUserDirectory(await read("account/users")).users; } catch {
      throw new JobNimbusApiError("Job update blocked: JobNimbus users could not be read, so the sales rep was not checked. No write was sent; retry.");
    }
    const rep = users.find((u) => u.id === parsed.sales_rep_id);
    if (!rep || !rep.is_active) {
      const active = users.filter((u) => u.is_active && u.name).map((u) => `${u.name} (${u.id})`).slice(0, 40);
      throw new JobNimbusApiError(`sales_rep_id is not an active JobNimbus user. Active users: ${active.join(", ") || "none found"}. No write was sent.`);
    }
    const currentRep = typeof job.sales_rep === "string" ? job.sales_rep : isRow(job.sales_rep) && typeof job.sales_rep.id === "string" ? job.sales_rep.id : null;
    if (currentRep === rep.id) {
      warnings.push(`${rep.name ?? "That user"} is already the sales rep; the sales rep is left as it is.`);
    } else {
      const before = ownerIds(job.owners);
      const after = before.filter((id) => id !== currentRep);
      if (!after.includes(rep.id)) after.push(rep.id);
      ownersBefore = before.map((id) => ({ id, name: nameOf(id) }));
      ownersAfter = after.map((id) => ({ id, name: nameOf(id) }));
      changes.push({
        field: "sales_rep",
        from: currentRep ? { id: currentRep, name: nameOf(currentRep) ?? str(job.sales_rep_name) } : null,
        to: { id: rep.id, name: rep.name },
      });
      body.sales_rep = rep.id;
      body.owners = after.map((id) => ({ id }));
    }
  }

  if (parsed.source_name !== undefined) {
    let settings: unknown;
    try { settings = await settingsOnce(); } catch {
      throw new JobNimbusApiError("Job update blocked: JobNimbus account settings could not be read, so the lead source was not checked. No write was sent; retry.");
    }
    const sources = isRow(settings) && Array.isArray(settings.sources)
      ? settings.sources.filter((s): s is Row => isRow(s) && s.IsActive !== false && typeof s.SourceName === "string" && typeof s.JobSourceId === "number")
      : [];
    const match = sources.find((s) => key(s.SourceName as string) === key(parsed.source_name as string));
    if (!match) {
      throw new JobNimbusApiError(`Unknown or inactive lead source "${parsed.source_name}". Lead sources: ${sources.map((s) => s.SourceName as string).join(", ") || "none found"}. No write was sent; retry with one of them.`);
    }
    const name = (match.SourceName as string).slice(0, 128);
    const currentName = str(job.source_name, 128);
    if (job.source === match.JobSourceId || (currentName !== null && key(currentName) === key(name))) {
      warnings.push(`The lead source is already "${name}"; it is left as it is.`);
    } else {
      changes.push({ field: "source", from: currentName, to: name });
      body.source = match.JobSourceId;
      body.source_name = name;
    }
  }

  if (parsed.description !== undefined) {
    const current = typeof job.description === "string" ? job.description : "";
    let next: string;
    if (parsed.description_mode === "append") {
      next = current.trim() === "" ? parsed.description : `${current.replace(/\s+$/, "")}\n\n${parsed.description}`;
      if (next.length > JOB_DESCRIPTION_MAX) {
        throw new JobNimbusApiError(`The description would be ${next.length} characters after appending; the limit is ${JOB_DESCRIPTION_MAX}. Shorten the text or replace the description. No write was sent.`);
      }
    } else {
      next = parsed.description;
    }
    if (next === current) {
      warnings.push(next === "" ? "The description is already empty; it is left as it is." : "The description already has exactly this text; it is left as it is.");
    } else {
      changes.push({ field: "description", from: current, to: next });
      body.description = next;
    }
  }

  const customCurrent: Row = {};
  if (customRequested.length > 0) {
    let settings: unknown;
    try { settings = await settingsOnce(); } catch {
      throw new JobNimbusApiError("Job update blocked: JobNimbus account settings could not be read, so the custom fields were not checked. No write was sent; retry.");
    }
    const definitions = isRow(settings) && Array.isArray(settings.custom_fields_job) ? settings.custom_fields_job : null;
    if (!definitions) {
      throw new JobNimbusApiError("Job update blocked: JobNimbus account settings did not include the job custom field definitions, so the custom fields were not checked. No write was sent; retry.");
    }
    for (const [name, value] of customRequested) {
      const definition = writableCustomField(name, definitions);
      // The cf_ key when the record has it, else the label.
      const raw = Object.hasOwn(job, definition.key) ? job[definition.key] : Object.hasOwn(job, definition.label) ? job[definition.label] : undefined;
      if (Object.hasOwn(job, definition.key) && Object.hasOwn(job, definition.label) && raw !== job[definition.label]) {
        if (parsed.confirm) throw new JobNimbusApiError("The job custom field values conflict. Check JobNimbus before editing. No write was sent.");
        warnings.push("The field label and system key disagree. The preview uses the system key. Resolve the conflict before confirming.");
      }
      customCurrent[definition.key] = raw ?? null;
      const label = definition.label;
      if (definition.type === "date") {
        const fromDay = storedDay(raw);
        const fromUnix = fromDay === null ? null : raw as number;
        if (value === null) {
          if (definition.required) throw new JobNimbusApiError(`"${label}" is required in JobNimbus and cannot be cleared. No write was sent.`);
          if (fromDay === null) { warnings.push(`"${label}" is already empty; it is left as it is.`); continue; }
          changes.push({ field: "custom_field", label, from: fromDay, to: null, from_unix: fromUnix, to_unix: null });
          custom.push({ label, key: definition.key, type: "date", value: 0 });
        } else {
          const toUnix = customDateToUnix(value, name);
          if (fromDay === value) { warnings.push(`"${label}" is already ${value}; it is left as it is.`); continue; }
          changes.push({ field: "custom_field", label, from: fromDay, to: value, from_unix: fromUnix, to_unix: toUnix });
          custom.push({ label, key: definition.key, type: "date", value: toUnix });
        }
        continue;
      }
      const fromText = str(raw, CUSTOM_FIELD_WRITE_MAX * 4);
      if (value === null) {
        if (definition.required) throw new JobNimbusApiError(`"${label}" is required in JobNimbus and cannot be cleared. No write was sent.`);
        if (fromText === null) { warnings.push(`"${label}" is already empty; it is left as it is.`); continue; }
        changes.push({ field: "custom_field", label, from: fromText, to: null });
        custom.push({ label, key: definition.key, type: "string", value: "" });
        continue;
      }
      let next = value;
      if (definition.options) {
        const option = definition.options.find((o) => key(o) === key(value));
        if (option === undefined) {
          throw new JobNimbusApiError(`"${value}" is not an option of ${label}. Options: ${definition.options.join(", ")}. No write was sent; retry with one of them.`);
        }
        next = option;
      }
      if (fromText === next) { warnings.push(`"${label}" is already "${next}"; it is left as it is.`); continue; }
      changes.push({ field: "custom_field", label, from: fromText, to: next });
      custom.push({ label, key: definition.key, type: "string", value: next });
    }
    // Sent under the cf_ key and the label: records carry both, and the public reference does not say which a write takes.
    for (const write of custom) { body[write.key] = write.value; body[write.label] = write.value; }
  }

  const summary: Row = {
    jnid: parsed.jnid,
    number: str(job.number, 32),
    name: str(job.name),
    workflow: str(job.record_type_name, 128),
    status: str(job.status_name, 128),
  };
  const current = {
    // Only with a new name: the fingerprint of any other update does not depend on the job's name.
    ...(parsed.name !== undefined ? { name: job.name ?? null } : {}),
    sales_rep: job.sales_rep ?? null,
    owners: ownerIds(job.owners),
    source: job.source ?? null,
    source_name: job.source_name ?? null,
    description: job.description ?? null,
    // Only with custom fields: the fingerprint of any other update does not depend on them.
    ...(customRequested.length > 0 ? { custom_fields: customCurrent } : {}),
  };
  return {
    job: summary,
    changes,
    ...(ownersBefore ? { owners_before: ownersBefore, owners_after: ownersAfter } : {}),
    body,
    custom,
    full_read: fullRead,
    draftParts: [parsed.jnid, current, body],
    warnings,
  };
}

/**
 * A custom field on the read-back: every one of its two keys (the cf_ key and
 * the label) that the job carries must hold what was sent, and at least one
 * must be there unless the field was cleared. Cleared = absent, null, blank
 * text, or 0 for a date. Dates are compared as office-time days.
 */
function customFieldSaved(write: CustomFieldWrite, saved: Row): boolean {
  const values = [write.key, write.label].filter((k) => Object.hasOwn(saved, k)).map((k) => saved[k]);
  const empty = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "") || (write.type === "date" && v === 0);
  if (write.value === "" || write.value === 0) return values.every(empty);
  if (values.length === 0) return false;
  return write.type === "date"
    ? values.every((v) => storedDay(v) !== null && storedDay(v) === storedDay(write.value))
    : values.every((v) => typeof v === "string" && v.trim() === write.value);
}

/** Field names (custom fields by label) whose saved value differs from what was sent; owners compared as a set. */
export function unconfirmedFields(sent: Row, saved: unknown, custom: readonly CustomFieldWrite[] = []): string[] {
  if (!isRow(saved)) {
    return [...("name" in sent ? ["name"] : []), ...("sales_rep" in sent ? ["sales_rep", "owners"] : []), ...("source" in sent ? ["source"] : []), ...("description" in sent ? ["description"] : []), ...custom.map((c) => c.label)];
  }
  const missing: string[] = [];
  if ("name" in sent && !(typeof saved.name === "string" && saved.name.trim() === sent.name)) missing.push("name");
  if ("sales_rep" in sent) {
    const rep = typeof saved.sales_rep === "string" ? saved.sales_rep : isRow(saved.sales_rep) ? saved.sales_rep.id : undefined;
    if (rep !== sent.sales_rep) missing.push("sales_rep");
    const want = new Set(ownerIds(sent.owners));
    const got = new Set(ownerIds(saved.owners));
    if (want.size !== got.size || [...want].some((id) => !got.has(id))) missing.push("owners");
  }
  if ("source" in sent) {
    const idOk = saved.source === undefined || saved.source === sent.source;
    if (!idOk || saved.source_name !== sent.source_name) missing.push("source");
  }
  if ("description" in sent) {
    const text = typeof saved.description === "string" ? saved.description : saved.description === null || saved.description === undefined ? "" : undefined;
    if (text !== sent.description) missing.push("description");
  }
  for (const write of custom) if (!customFieldSaved(write, saved)) missing.push(write.label);
  return missing;
}
