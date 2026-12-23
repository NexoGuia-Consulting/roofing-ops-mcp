import { JobNimbusApiError } from "./errors.js";
import { officeDateTime } from "./office-time.js";
import { contactLeadSource, effectiveJobSource, primaryContactId, type LeadSource } from "./lead-source.js";

/**
 * Finds JobNimbus contacts by phone and/or email, then their jobs.
 * Phones are stored as free text (usually 10 digits), so the provider query is
 * broad and every returned contact is re-checked locally against the exact
 * normalized phone/email. Read-only; fixed /api1 GET queries only.
 *
 * Lead source: each contact's own; each job's own, else its primary contact's
 * when that contact is in this answer. A primary contact outside the answer
 * was not read (no extra requests here), so that job's source is
 * "unresolved", never "none".
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A JobNimbus record ID: 1–64 letters, digits, `_` or `-`. */
export function usableId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}
const PHONE_FIELDS = ["mobile_phone", "home_phone", "work_phone"] as const;
const CONTACT_FIELDS = "jnid,number,display_name,first_name,last_name,company,email,mobile_phone,home_phone,work_phone,record_type_name,status_name,sales_rep_name,address_line1,city,state_text,zip,source,source_name";
const JOB_FIELDS = "jnid,number,name,address_line1,city,state_text,zip,primary,related,status_name,record_type_name,sales_rep_name,date_updated,source,source_name";
const CONTACT_LIMIT = 10;
const JOB_LIMIT = 20;

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max = 256): string | null => (typeof value === "string" && value !== "" ? value.slice(0, max) : typeof value === "number" ? String(value) : null);

/** Last 10 digits of a US number (drops a leading 1); null when it is not a 10-digit US number. */
export function usDigits(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  let digits = String(value).replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  return digits.length === 10 ? digits : null;
}

function page(value: unknown, limit: number): { rows: Row[]; total: number | null } {
  if (!isRow(value) || !Array.isArray(value.results) || value.results.length > limit ||
      !value.results.every((row: unknown) => isRow(row) && usableId(row.jnid))) {
    throw new JobNimbusApiError("JobNimbus returned an invalid lookup page.");
  }
  const total = typeof value.count === "number" && Number.isSafeInteger(value.count) ? value.count : null;
  return { rows: value.results as Row[], total };
}

function path(resource: "contacts" | "jobs", size: number, fields: string, filter: Row): string {
  const query = new URLSearchParams({ size: String(size), from: "0", fields, sort_field: "date_updated", sort_direction: "desc", filter: JSON.stringify(filter) });
  return `${resource}?${query}`;
}

/** A job's own source; else its primary contact's when that contact is in the answer; else unresolved (not read), or none without a contact primary. */
function jobLeadSource(job: Row, contactSources: Map<string, LeadSource>): LeadSource {
  const contactId = primaryContactId(job);
  const notRead = new Set(contactId !== null && !contactSources.has(contactId) ? [contactId] : []);
  return effectiveJobSource(job, contactSources, notRead);
}

export interface CustomerLookupInput {
  /** Any US phone format; compared by its 10 digits. */
  phone?: string;
  email?: string;
}

/**
 * `withLeadSource` adds `lead_source` to each contact and job (ops_customer_360).
 * The duplicate check of jobnimbus_create_contact calls this without it, so its draft is unchanged.
 */
export async function findJobNimbusCustomer(input: CustomerLookupInput, maxPageSize: number, read: Read, options: { withLeadSource?: boolean } = {}) {
  const withSource = options.withLeadSource === true;
  const digits = input.phone ? usDigits(input.phone) : null;
  const email = input.email?.trim().toLowerCase() || null;
  if (input.phone && !digits) throw new JobNimbusApiError("JobNimbus phone lookup supports 10-digit US numbers.");
  if (!digits && !email) throw new JobNimbusApiError("Give a phone or an email.");

  const should: Row[] = [];
  if (digits) {
    const formatted = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
    for (const field of PHONE_FIELDS) {
      should.push({ match_phrase: { [field]: digits } }, { match_phrase: { [field]: formatted } }, { match_phrase: { [field]: `1${digits}` } });
    }
  }
  if (email) should.push({ match_phrase: { email } });

  const contactLimit = Math.min(CONTACT_LIMIT, maxPageSize);
  const contactsPage = page(await read(path("contacts", contactLimit, CONTACT_FIELDS, { should, minimum_should_match: 1 })), contactLimit);
  const matchedOn = (row: Row): string[] => {
    const reasons: string[] = [];
    if (digits && PHONE_FIELDS.some((field) => usDigits(row[field]) === digits)) reasons.push("phone");
    if (email && typeof row.email === "string" && row.email.trim().toLowerCase() === email) reasons.push("email");
    return reasons;
  };
  const contacts = contactsPage.rows
    .map((row) => ({ row, matched_on: matchedOn(row) }))
    .filter((entry) => entry.matched_on.length > 0)
    .map(({ row, matched_on }) => ({
      jnid: row.jnid as string,
      number: text(row.number, 32),
      name: text(row.display_name) ?? ([text(row.first_name), text(row.last_name)].filter(Boolean).join(" ") || null),
      company: text(row.company),
      type: text(row.record_type_name, 128),
      status: text(row.status_name, 128),
      sales_rep: text(row.sales_rep_name, 128),
      email: text(row.email),
      phones: Object.fromEntries(PHONE_FIELDS.map((field) => [field, text(row[field], 32)])),
      address: [text(row.address_line1), text(row.city, 128), text(row.state_text, 32), text(row.zip, 16)].filter(Boolean).join(", ") || null,
      matched_on,
      ...(withSource ? { lead_source: contactLeadSource(row) } : {}),
    }));
  const contactsIncomplete = contactsPage.total === null || contactsPage.total > contactsPage.rows.length;

  let jobs: { status: "ok"; results: Row[]; incomplete: boolean } | { status: "error"; error: string } | { status: "skipped" } = { status: "skipped" };
  if (contacts.length) {
    const ids = contacts.map((contact) => contact.jnid);
    const jobLimit = Math.min(JOB_LIMIT, maxPageSize);
    const contactSources = new Map<string, LeadSource>(contactsPage.rows
      .filter((row) => contacts.some((contact) => contact.jnid === row.jnid))
      .map((row) => [row.jnid as string, contactLeadSource(row)]));
    try {
      const jobsPage = page(await read(path("jobs", jobLimit, JOB_FIELDS, {
        should: [{ terms: { "primary.id": ids } }, { terms: { "related.id": ids } }], minimum_should_match: 1,
      })), jobLimit);
      jobs = {
        status: "ok",
        incomplete: jobsPage.total === null || jobsPage.total > jobsPage.rows.length,
        results: jobsPage.rows.map((row) => ({
          jnid: row.jnid,
          number: text(row.number, 32),
          name: text(row.name),
          status: text(row.status_name, 128),
          workflow: text(row.record_type_name, 128),
          sales_rep: text(row.sales_rep_name, 128),
          address: [text(row.address_line1), text(row.city, 128), text(row.state_text, 32), text(row.zip, 16)].filter(Boolean).join(", ") || null,
          primary_contact_id: isRow(row.primary) ? text(row.primary.id, 64) : null,
          date_updated_local: officeDateTime(row.date_updated),
          ...(withSource ? { lead_source: jobLeadSource(row, contactSources) } : {}),
        })),
      };
    } catch (error) {
      jobs = { status: "error", error: error instanceof JobNimbusApiError ? error.message : "Jobs could not be read." };
    }
  }

  return {
    contacts,
    contacts_incomplete: contactsIncomplete,
    dropped_non_exact: contactsPage.rows.length - contacts.length,
    jobs,
  };
}
