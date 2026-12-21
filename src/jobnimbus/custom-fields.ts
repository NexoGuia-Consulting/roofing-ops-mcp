import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, READONLY_TOOLS } from "../mcp/permissions.js";
import { JobNimbusApiError } from "./errors.js";
import { primaryContactId } from "./lead-source.js";
import { BUSINESS_PROFILE, OFFICE_TIME_ZONE } from "../business/profile.js";
import { MAX_UNIX_SECONDS } from "./office-time.js";
import { key } from "./settings.js";

/**
 * JobNimbus custom field reads. The job custom fields that
 * jobnimbus_update_job writes are in job-update.ts (from the business profile).
 *
 * Definitions come from account settings (`custom_fields_job`,
 * `custom_fields_contact`): rows `{ field: "cf_string_21", title, type, visible,
 * is_currency, options, ... }`. Records carry each value twice, under the label
 * and under the `cf_` key. Only defined fields are copied. Apply the
 * connection's policy after reading shared settings, before reading values.
 */

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);

/** Labels or system keys no connection sees, from the business profile (a mutable copy). */
export const HIDDEN_CUSTOM_FIELDS: string[] = [...BUSINESS_PROFILE.customFields.hiddenLabels];

export const CUSTOM_FIELD_LABEL_MAX = 128;
export const CUSTOM_FIELD_TEXT_MAX = 500;
export const CUSTOM_FIELDS_MAX = 50;
export const CUSTOM_FIELDS_UNREAD_WARNING =
  "Custom fields could not be labelled because account settings could not be read; they are unknown, not empty.";
const CF_KEY = /^cf_[a-z]{1,16}_\d{1,4}$/;

export type CustomFieldObject = "job" | "contact";
export interface CustomFieldDefinition {
  label: string;
  /** The system key (`cf_string_21`), when settings give one. */
  key?: string;
  type: string;
  is_currency: boolean;
  /** False for hidden or ambiguous identities. */
  visible: boolean;
}
export interface CustomFieldValue {
  label: string;
  type: string;
  value: string | number | boolean;
  /** Dates only: the stored Unix seconds (value is the office-time YYYY-MM-DD). */
  unix?: number;
  is_currency?: true;
  value_truncated?: true;
}
export interface CustomFieldsResult {
  custom_fields: CustomFieldValue[];
  custom_fields_truncated?: true;
}

/**
 * Custom field definitions of one record type from account settings. Rows
 * JobNimbus hides (`visible: false`) or marks inactive are skipped; labels in
 * `hidden` are kept with `visible: false` so they are never shown. Throws when
 * the list is missing.
 */
export function customFieldDefinitions(settings: unknown, objectType: CustomFieldObject, hidden: readonly string[] = HIDDEN_CUSTOM_FIELDS): CustomFieldDefinition[] {
  const listName = objectType === "job" ? "custom_fields_job" : "custom_fields_contact";
  const list = isRow(settings) ? settings[listName] : undefined;
  if (!Array.isArray(list)) throw new JobNimbusApiError(`JobNimbus account settings did not include ${objectType} custom field definitions.`);
  // Labels and system keys share one record namespace. A second definition
  // claiming either name makes both unsafe, even if one row is inactive.
  const hiddenKeys = new Set(hidden.map(key));
  const seen = new Set<string>();
  for (const row of list) {
    if (!isRow(row)) continue;
    for (const name of [row.title, row.field]) {
      if (typeof name !== "string") continue;
      const id = key(name.trim().slice(0, CUSTOM_FIELD_LABEL_MAX));
      if (seen.has(id)) hiddenKeys.add(id);
      seen.add(id);
    }
  }
  const result: CustomFieldDefinition[] = [];
  for (const row of list) {
    if (!isRow(row) || row.visible === false || row.is_active === false || typeof row.title !== "string") continue;
    const label = row.title.trim().slice(0, CUSTOM_FIELD_LABEL_MAX);
    if (label === "") continue;
    const definition: CustomFieldDefinition = {
      label,
      type: typeof row.type === "string" && row.type.trim() !== "" ? row.type.trim().slice(0, 32) : "unknown",
      is_currency: row.is_currency === true,
      visible: !/^cf[a-z]+[0-9]+$/.test(key(label)) && !hiddenKeys.has(key(label))
        && row.title.trim().length <= CUSTOM_FIELD_LABEL_MAX
        && [row.visible, row.is_active, row.is_currency].every(flag => flag === undefined || typeof flag === "boolean")
        && !(typeof row.field === "string" && hiddenKeys.has(key(row.field))),
    };
    if (typeof row.field === "string" && CF_KEY.test(row.field)) definition.key = row.field;
    result.push(definition);
  }
  return result;
}

/** The effective tool list can narrow even an ops or admin connection. */
export function permittedFields(settings: unknown, objectType: CustomFieldObject, tools: readonly string[]) {
  const reviewed: Readonly<Record<string, string>> = BUSINESS_PROFILE.customFields.readerFields[objectType];
  // Only the complete JobNimbus tool set carries general operator access.
  // A narrow editor already sees the old value of each writable job field.
  const full = [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS].every(name => tools.includes(name));
  const editor = objectType === "job" && tools.includes("jobnimbus_update_job");
  return customFieldDefinitions(settings, objectType).filter((field) => {
    if (!field.visible || (field.is_currency && !tools.includes("jobnimbus_get_job_financials"))) return false;
    if (!field.key || field.key.split("_")[1] !== field.type) return false;
    return full || reviewed[field.key] === field.label || (editor && !field.is_currency &&
      BUSINESS_PROFILE.customFields.writableJob.some(w => w.systemKey === field.key && w.label === field.label && w.type === field.type));
  });
}

const officeDay = new Intl.DateTimeFormat("en-CA", { timeZone: OFFICE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

/** One stored value as shown, or null when it is empty or not a plain value. */
function readValue(definition: CustomFieldDefinition, raw: unknown): Omit<CustomFieldValue, "label" | "type" | "is_currency"> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "boolean") return { value: raw };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    if (definition.type === "date") {
      // 0 is JobNimbus's empty date; a value outside Unix seconds is shown as stored.
      if (raw === 0) return null;
      if (Math.abs(raw) <= MAX_UNIX_SECONDS) return { value: officeDay.format(new Date(raw * 1000)), unix: raw };
    }
    return { value: raw };
  }
  if (typeof raw === "string") {
    const text = raw.trim();
    if (text === "") return null;
    return text.length > CUSTOM_FIELD_TEXT_MAX ? { value: text.slice(0, CUSTOM_FIELD_TEXT_MAX), value_truncated: true } : { value: text };
  }
  return null;
}

/**
 * The record's values for each visible definition: under the `cf_` key when
 * the record has it, else under the label. Empty values (null, blank text, a 0
 * date) are skipped; keys without a definition are never copied. At most 50.
 */
export function readCustomFields(record: unknown, definitions: readonly CustomFieldDefinition[]): CustomFieldsResult {
  const row = isRow(record) ? record : {};
  const custom_fields: CustomFieldValue[] = [];
  let truncated = false;
  for (const definition of definitions) {
    if (!definition.visible) continue;
    const raw = definition.key !== undefined && Object.hasOwn(row, definition.key) ? row[definition.key]
      : Object.hasOwn(row, definition.label) ? row[definition.label] : undefined;
    const read = readValue(definition, raw);
    if (read === null) continue;
    if (custom_fields.length === CUSTOM_FIELDS_MAX) { truncated = true; break; }
    custom_fields.push({ label: definition.label, type: definition.type, ...read, ...(definition.is_currency ? { is_currency: true as const } : {}) });
  }
  return truncated ? { custom_fields, custom_fields_truncated: true } : { custom_fields };
}

export type CustomFieldsOrUnknown = CustomFieldsResult | { custom_fields: null; warning: string };

/**
 * Custom fields of a record already read, labelled from settings. A settings
 * read that fails (or has no list) gives `custom_fields: null` and a warning:
 * unknown, never empty.
 */
export async function labelCustomFields(record: unknown, objectType: CustomFieldObject, readSettings: () => Promise<unknown>, tools: readonly string[] = []): Promise<CustomFieldsOrUnknown> {
  let definitions: CustomFieldDefinition[];
  try {
    definitions = permittedFields(await readSettings(), objectType, tools);
  } catch {
    return { custom_fields: null, warning: CUSTOM_FIELDS_UNREAD_WARNING };
  }
  return readCustomFields(record, definitions);
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The `custom_fields` section of jobnimbus_get_job_context: the job's full record
 * (one GET, no `fields`) and, when its primary is a contact, the contact's full
 * record (one GET), labelled from the cached settings. A failed job or settings
 * read fails the section; a failed contact read leaves `client: null` with a
 * warning and `incomplete: true`.
 */
export async function jobContextCustomFields(jnid: string, read: (path: string) => Promise<unknown>, readSettings: () => Promise<unknown>, tools: readonly string[] = []) {
  if (!ID.test(jnid)) throw new JobNimbusApiError("Invalid job jnid.");
  const [settingsResult, jobResult] = await Promise.allSettled([readSettings(), read(`jobs/${encodeURIComponent(jnid)}`)]);
  if (jobResult.status === "rejected") throw jobResult.reason;
  const job = jobResult.value;
  if (!isRow(job) || job.jnid !== jnid) throw new JobNimbusApiError("JobNimbus returned an invalid job record.");
  if (settingsResult.status === "rejected") throw new JobNimbusApiError(CUSTOM_FIELDS_UNREAD_WARNING);
  const jobFields = readCustomFields(job, permittedFields(settingsResult.value, "job", tools));
  const contactDefinitions = permittedFields(settingsResult.value, "contact", tools);
  const warnings: string[] = [];
  let client: CustomFieldsResult | null = null;
  const contactId = primaryContactId(job);
  if (contactId === null) {
    warnings.push("The job has no primary contact, so client custom fields do not apply.");
  } else {
    try {
      const contact = await read(`contacts/${encodeURIComponent(contactId)}`);
      if (!isRow(contact) || contact.jnid !== contactId) throw new JobNimbusApiError("JobNimbus returned an invalid contact record.");
      client = readCustomFields(contact, contactDefinitions);
    } catch {
      warnings.push("The client's record could not be read, so its custom fields are unknown, not empty.");
    }
  }
  const incomplete = contactId !== null && client === null;
  return {
    job: jobFields.custom_fields,
    ...(jobFields.custom_fields_truncated ? { job_truncated: true as const } : {}),
    client: client?.custom_fields ?? null,
    ...(client?.custom_fields_truncated ? { client_truncated: true as const } : {}),
    incomplete,
    warnings,
  };
}
