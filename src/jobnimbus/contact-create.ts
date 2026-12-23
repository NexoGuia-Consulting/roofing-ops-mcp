import { z } from "zod";
import { JOBNIMBUS_DRAFT_ID_PATTERN } from "../draft-id.js";
import { JobNimbusApiError } from "./errors.js";
import { findJobNimbusCustomer, usableId, usDigits } from "./customer-lookup.js";
import { contactWorkflows, type ContactWorkflow } from "./settings.js";
import { BUSINESS_PROFILE } from "../business/profile.js";

export { contactWorkflows, type ContactWorkflow };

/**
 * Creating a JobNimbus contact in two steps (draft, then confirm with the
 * draft's draft_id), like the Podium writes. The draft step only reads: it
 * validates the contact workflow and status against /account/settings and
 * looks for likely duplicates by phone, email and name. Nothing is written
 * until confirm=true with a single-use draft_id matching the same body and
 * duplicates.
 */

/** confirm=true without the draft's draft_id: refused before any request. */
const DRAFT_ID_REQUIRED = "confirm=true needs the draft_id of the draft the user approved. Call without confirm first, show the draft, then call again with the same fields, confirm=true and its draft_id. No record was created.";

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

/** Contact workflow and status of a new contact when none is given (business profile). */
export const DEFAULT_CONTACT_WORKFLOW = BUSINESS_PROFILE.contacts.defaultWorkflow;
export const DEFAULT_CONTACT_STATUS = BUSINESS_PROFILE.contacts.defaultStatus;

const TEXT = /^[^\u0000-\u001f\u007f]+$/;
const text = (max: number) => z.string().trim().min(1).max(max).regex(TEXT, "Control characters are not allowed");
const phone = z.string().trim().min(7).max(32).regex(/^[0-9()+.\-\s]+$/, "Use digits, spaces, (), + or -");

export const createContactSchema = z.object({
  first_name: text(128).optional(),
  last_name: text(128).optional(),
  company: text(256).optional().describe("Company name, for business contacts"),
  email: z.string().trim().email().max(256).optional(),
  mobile_phone: phone.optional().describe("US mobile number, any format; stored as 10 digits"),
  home_phone: phone.optional().describe("US home number, any format; stored as 10 digits"),
  work_phone: phone.optional(),
  address_line1: text(256).optional(),
  address_line2: text(256).optional(),
  city: text(128).optional(),
  state_text: z.string().trim().regex(/^[A-Za-z]{2}$/, "Two-letter state code, e.g. OH").optional(),
  zip: z.string().trim().regex(/^\d{5}(-\d{4})?$/, "5-digit ZIP or ZIP+4").optional(),
  record_type_name: text(128).optional().describe(`Contact workflow (default "${DEFAULT_CONTACT_WORKFLOW}")`),
  status_name: text(128).optional().describe(`Status within that workflow (default "${DEFAULT_CONTACT_STATUS}")`),
  source_name: text(128).optional().describe("Lead source name configured in JobNimbus (optional)"),
  confirm: z.boolean().default(false).describe("false/omitted: return the draft only. true: create it, only after the user approved this exact draft"),
  draft_id: z.string().regex(JOBNIMBUS_DRAFT_ID_PATTERN).optional().describe("Required with confirm=true: the draft_id of the draft the user approved"),
  allow_duplicate: z.boolean().default(false).describe("true only if the user saw the possible duplicates and still wants a new contact"),
}).strict().superRefine((input, context) => {
  if (!input.first_name && !input.last_name && !input.company) {
    context.addIssue({ code: "custom", path: ["first_name"], message: "Give a first/last name or a company" });
  }
  for (const key of ["mobile_phone", "home_phone", "work_phone"] as const) {
    const value = input[key];
    if (value !== undefined && usDigits(value) === null) {
      context.addIssue({ code: "custom", path: [key], message: "Use a 10-digit US phone number" });
    }
  }
});

export type CreateContactInput = z.input<typeof createContactSchema>;
type Parsed = z.output<typeof createContactSchema>;

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function sourceNames(settings: unknown): string[] | null {
  if (!isRow(settings) || !Array.isArray(settings.sources)) return null;
  return settings.sources
    .filter((s): s is Row => isRow(s) && s.IsActive !== false && typeof s.SourceName === "string")
    .map((s) => (s.SourceName as string).slice(0, 128));
}

export interface PreparedContact {
  body: Row;
  display_name: string;
  workflow_check: "verified" | "not_verified";
  possible_duplicates: Row[];
  duplicate_check_complete: boolean;
  warnings: string[];
}

/** Reads only: settings, then duplicates by phone/email and by name. Returns the exact POST body. */
export async function prepareContact(input: CreateContactInput, maxPageSize: number, read: Read, readSettings: Read): Promise<{ parsed: Parsed; prepared: PreparedContact }> {
  const result = createContactSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new JobNimbusApiError(`Invalid contact: ${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "check the fields"}.`);
  }
  const parsed = result.data;
  if (parsed.confirm && !parsed.draft_id) {
    throw new JobNimbusApiError(DRAFT_ID_REQUIRED);
  }
  const warnings: string[] = [];

  let workflowName = parsed.record_type_name ?? DEFAULT_CONTACT_WORKFLOW;
  let statusName = parsed.status_name ?? DEFAULT_CONTACT_STATUS;
  let sourceName = parsed.source_name;
  let workflowCheck: PreparedContact["workflow_check"] = "not_verified";
  let settings: unknown;
  try {
    settings = await readSettings("account/settings");
  } catch {
    warnings.push("Account settings could not be read, so the workflow/status was not checked in advance; JobNimbus will validate it on create.");
  }
  if (settings !== undefined) {
    const workflows = contactWorkflows(settings);
    const workflow = workflows.find((w) => same(w.name, workflowName));
    if (!workflow) {
      throw new JobNimbusApiError(`Unknown contact workflow "${workflowName}". Contact workflows in JobNimbus: ${workflows.map((w) => w.name).join(", ") || "none found"}. No contact was created.`);
    }
    const status = workflow.statuses.find((s) => same(s, statusName));
    if (!status) {
      throw new JobNimbusApiError(`Unknown status "${statusName}" for contact workflow "${workflow.name}". Its statuses: ${workflow.statuses.join(", ") || "none found"}. No contact was created.`);
    }
    workflowName = workflow.name;
    statusName = status;
    if (sourceName) {
      const sources = sourceNames(settings);
      const match = sources?.find((s) => same(s, sourceName as string));
      if (sources && !match) throw new JobNimbusApiError(`Unknown lead source "${sourceName}". Lead sources: ${sources.join(", ") || "none found"}. No contact was created.`);
      if (match) sourceName = match;
    }
    workflowCheck = "verified";
  }

  const displayName = [parsed.first_name, parsed.last_name].filter(Boolean).join(" ") || (parsed.company as string);
  // display_name is left to JobNimbus (it builds it from the name and it must stay unique, which accounting integrations rely on).
  const body: Row = { record_type_name: workflowName, status_name: statusName };
  for (const key of ["first_name", "last_name", "company", "address_line1", "address_line2", "city", "zip"] as const) {
    if (parsed[key] !== undefined) body[key] = parsed[key];
  }
  if (parsed.state_text) body.state_text = parsed.state_text.toUpperCase();
  if (parsed.email) body.email = parsed.email.toLowerCase();
  for (const key of ["mobile_phone", "home_phone", "work_phone"] as const) {
    if (parsed[key] !== undefined) body[key] = usDigits(parsed[key]);
  }
  if (sourceName) body.source_name = sourceName;

  // Duplicate check: exact phone/email, then the same display name.
  const duplicates = new Map<string, Row>();
  let complete = true;
  const phones = [body.mobile_phone, body.home_phone, body.work_phone].filter((p): p is string => typeof p === "string");
  const lookups: { phone?: string; email?: string }[] = phones.map((p) => ({ phone: p }));
  if (typeof body.email === "string") lookups.push({ email: body.email });
  for (const lookup of lookups) {
    try {
      const found = await findJobNimbusCustomer(lookup, maxPageSize, read);
      if (found.contacts_incomplete) complete = false;
      for (const contact of found.contacts) {
        const existing = duplicates.get(contact.jnid);
        const matched = new Set([...(existing ? existing.matched_on as string[] : []), ...contact.matched_on]);
        duplicates.set(contact.jnid, { ...contact, matched_on: [...matched] });
      }
    } catch {
      complete = false;
    }
  }
  try {
    const size = Math.min(10, maxPageSize);
    const query = new URLSearchParams({
      size: String(size), from: "0", sort_field: "date_updated", sort_direction: "desc",
      fields: "jnid,number,display_name,first_name,last_name,company,email,mobile_phone,home_phone,work_phone,address_line1,city,state_text,zip,status_name,record_type_name",
      filter: JSON.stringify({ must: [{ match_phrase: { display_name: displayName } }, { term: { is_active: true } }] }),
    });
    const page = await read(`contacts?${query}`);
    if (!isRow(page) || !Array.isArray(page.results) || page.results.length > size) throw new Error("invalid page");
    if (typeof page.count !== "number" || page.count > page.results.length) complete = false;
    for (const row of page.results) {
      if (!isRow(row) || !usableId(row.jnid)) {
        complete = false;
        continue;
      }
      const name = typeof row.display_name === "string" ? row.display_name : [row.first_name, row.last_name].filter((v) => typeof v === "string").join(" ");
      if (!same(name, displayName)) continue;
      const existing = duplicates.get(row.jnid);
      if (existing) {
        existing.matched_on = [...new Set([...(existing.matched_on as string[]), "name"])];
        continue;
      }
      duplicates.set(row.jnid, {
        jnid: row.jnid,
        number: typeof row.number === "string" || typeof row.number === "number" ? String(row.number) : null,
        name: name.slice(0, 256),
        email: typeof row.email === "string" ? row.email.slice(0, 256) : null,
        address: [row.address_line1, row.city, row.state_text, row.zip].filter((v) => typeof v === "string" && v !== "").join(", ").slice(0, 512) || null,
        status: typeof row.status_name === "string" ? row.status_name.slice(0, 128) : null,
        matched_on: ["name"],
      });
    }
  } catch {
    complete = false;
  }
  if (!complete) warnings.push("The duplicate check could not read every possible match; search JobNimbus before creating if unsure.");

  return {
    parsed,
    prepared: {
      body, display_name: displayName, workflow_check: workflowCheck,
      possible_duplicates: [...duplicates.values()],
      duplicate_check_complete: complete, warnings,
    },
  };
}
