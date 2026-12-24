import { z } from "zod";
import { JOBNIMBUS_DRAFT_ID_PATTERN } from "../draft-id.js";
import { JobNimbusApiError } from "./errors.js";
import { usableId } from "./customer-lookup.js";
import { scanEnd } from "./paging.js";
import { duplicateAddressWildcards, sameWords, words } from "./text-match.js";
import { parseUserDirectory } from "./user-directory.js";

/**
 * Creating a JobNimbus job for an existing contact in two steps (draft, then
 * confirm with the draft's draft_id). The draft only reads: the contact, the
 * job workflow and its first status (/account/settings), the sales rep
 * (/account/users) and active jobs at the same address or with the same name.
 * Nothing is written until confirm=true with a single-use draft_id matching the
 * same body and duplicates.
 */

/** confirm=true without the draft's draft_id: refused before any request. */
const DRAFT_ID_REQUIRED = "confirm=true needs the draft_id of the draft the user approved. Call without confirm first, show the draft, then call again with the same fields, confirm=true and its draft_id. No record was created.";

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TEXT = /^[^\u0000-\u001f\u007f]+$/;
const text = (max: number) => z.string().trim().min(1).max(max).regex(TEXT, "Control characters are not allowed");
const idSchema = z.string().regex(ID);

export const createJobSchema = z.object({
  contact_id: idSchema.describe("jnid of the EXISTING contact this job belongs to (find or create the contact first)"),
  workflow: text(128).describe("Job workflow (record_type_name), e.g. Retail, Service or Insurance"),
  status_name: text(128).optional().describe("Starting status; default: the first status of the workflow (usually Lead)"),
  name: text(256).optional().describe("Job name; default: the job street address (plus the contact's last name if a job with that name exists)"),
  address_line1: text(256).optional().describe("Job address; default: the contact's address"),
  address_line2: text(256).optional(),
  city: text(128).optional(),
  state_text: z.string().trim().regex(/^[A-Za-z]{2}$/, "Two-letter state code, e.g. OH").optional(),
  zip: z.string().trim().regex(/^\d{5}(-\d{4})?$/, "5-digit ZIP or ZIP+4").optional(),
  sales_rep_id: idSchema.optional().describe("Account user id of the sales rep (from jobnimbus_get_users), when known"),
  source_name: text(128).optional().describe("Lead source configured in JobNimbus (optional)"),
  confirm: z.boolean().default(false).describe("false/omitted: return the draft only. true: create it, only after the user approved this exact draft"),
  draft_id: z.string().regex(JOBNIMBUS_DRAFT_ID_PATTERN).optional().describe("Required with confirm=true: the draft_id of the draft the user approved"),
  allow_duplicate: z.boolean().default(false).describe("true only if the user saw the possible duplicate jobs and still wants a new job"),
}).strict();

export type CreateJobInput = z.input<typeof createJobSchema>;
type Parsed = z.output<typeof createJobSchema>;

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const same = (a: unknown, b: string) => typeof a === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
const str = (value: unknown, max = 256): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;

export interface PreparedJob {
  body: Row;
  contact: Row;
  sales_rep: string | null;
  workflow_check: "verified" | "not_verified";
  possible_duplicates: Row[];
  duplicate_check_complete: boolean;
  warnings: string[];
}

function jobWorkflows(settings: unknown) {
  if (!isRow(settings) || !Array.isArray(settings.workflows)) throw new JobNimbusApiError("JobNimbus returned invalid account settings.");
  return settings.workflows
    .filter((w): w is Row => isRow(w) && w.object_type === "job" && w.is_active !== false && typeof w.name === "string")
    .map((w) => ({
      name: (w.name as string).slice(0, 128),
      statuses: (Array.isArray(w.status) ? w.status : [])
        .filter((s): s is Row => isRow(s) && s.is_active !== false && typeof s.name === "string")
        .map((s, index) => ({ name: (s.name as string).slice(0, 128), order: typeof s.order === "number" ? s.order : index }))
        .sort((a, b) => a.order - b.order)
        .map((s) => s.name),
    }));
}

function jobsPath(size: number, from: number, filter: Row, sortField: string, sortDirection: string): string {
  return `jobs?${new URLSearchParams({
    size: String(size), from: String(from), sort_field: sortField, sort_direction: sortDirection,
    fields: "jnid,number,name,status_name,record_type_name,address_line1,city,zip,primary,is_active,date_created",
    filter: JSON.stringify(filter),
  })}`;
}

function jobCount(page: Row): number | null {
  return typeof page.count === "number" && Number.isSafeInteger(page.count) && page.count >= 0 ? page.count : null;
}

function duplicateOf(row: Row, contactId: string, sameName: boolean): Row {
  return {
    jnid: row.jnid, number: str(row.number, 32), name: str(row.name), workflow: str(row.record_type_name, 128), status: str(row.status_name, 128),
    address: [str(row.address_line1), str(row.city, 128), str(row.zip, 16)].filter(Boolean).join(", ") || null,
    client: isRow(row.primary) ? str(row.primary.name) : null,
    same_contact: isRow(row.primary) && row.primary.id === contactId,
    matched_on: ["address", ...(sameName ? ["name"] : [])],
  };
}

export async function prepareJob(input: CreateJobInput, maxPageSize: number, read: Read, readLarge: Read): Promise<{ parsed: Parsed; prepared: PreparedJob }> {
  const result = createJobSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new JobNimbusApiError(`Invalid job: ${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "check the fields"}.`);
  }
  const parsed = result.data;
  if (parsed.confirm && !parsed.draft_id) {
    throw new JobNimbusApiError(DRAFT_ID_REQUIRED);
  }
  const warnings: string[] = [];

  // Contact must exist and be active.
  const contact = await read(`contacts/${encodeURIComponent(parsed.contact_id)}`);
  if (!isRow(contact) || contact.jnid !== parsed.contact_id || contact.is_active === false) {
    throw new JobNimbusApiError("The contact was not found or is inactive. Find the existing contact (or create it) first. No job was created.");
  }
  const contactName = str(contact.display_name) ?? ([str(contact.first_name), str(contact.last_name)].filter(Boolean).join(" ") || str(contact.company));

  // Workflow, starting status and source from settings.
  let workflowName = parsed.workflow;
  let statusName = parsed.status_name;
  let sourceName = parsed.source_name;
  let workflowCheck: PreparedJob["workflow_check"] = "not_verified";
  let settings: unknown;
  try { settings = await readLarge("account/settings"); } catch {
    warnings.push("Account settings could not be read, so the workflow/status was not checked in advance; JobNimbus will validate it on create.");
  }
  if (settings !== undefined) {
    const workflows = jobWorkflows(settings);
    const workflow = workflows.find((w) => same(w.name, workflowName));
    if (!workflow) throw new JobNimbusApiError(`Unknown job workflow "${workflowName}". Job workflows in JobNimbus: ${workflows.map((w) => w.name).join(", ") || "none found"}. No job was created.`);
    workflowName = workflow.name;
    if (statusName) {
      const status = workflow.statuses.find((s) => same(s, statusName as string));
      if (!status) throw new JobNimbusApiError(`Unknown status "${statusName}" for job workflow "${workflow.name}". Its statuses: ${workflow.statuses.join(", ") || "none found"}. No job was created.`);
      statusName = status;
    } else {
      statusName = workflow.statuses[0];
      if (!statusName) throw new JobNimbusApiError(`Job workflow "${workflow.name}" has no active statuses. No job was created.`);
    }
    if (sourceName && Array.isArray((settings as Row).sources)) {
      const sources = ((settings as Row).sources as unknown[]).filter((s): s is Row => isRow(s) && s.IsActive !== false && typeof s.SourceName === "string").map((s) => s.SourceName as string);
      const match = sources.find((s) => same(s, sourceName as string));
      if (!match) throw new JobNimbusApiError(`Unknown lead source "${sourceName}". Lead sources: ${sources.join(", ") || "none found"}. No job was created.`);
      sourceName = match;
    }
    workflowCheck = "verified";
  }
  if (!statusName) throw new JobNimbusApiError("Give status_name: the workflow's first status could not be read from settings. No job was created.");

  // Sales rep must be an active account user.
  let salesRepName: string | null = null;
  if (parsed.sales_rep_id) {
    const { users } = parseUserDirectory(await read("account/users"));
    const user = users.find((u) => u.id === parsed.sales_rep_id);
    if (!user || !user.is_active) throw new JobNimbusApiError("sales_rep_id is not an active JobNimbus user; use jobnimbus_get_users. No job was created.");
    salesRepName = user.name;
  }

  // Address: given, else the contact's.
  const given = parsed.address_line1 !== undefined;
  const address = {
    address_line1: given ? parsed.address_line1 : str(contact.address_line1),
    address_line2: given ? parsed.address_line2 : str(contact.address_line2),
    city: given ? parsed.city : str(contact.city, 128),
    state_text: (given ? parsed.state_text : str(contact.state_text, 32))?.toUpperCase(),
    zip: given ? parsed.zip : str(contact.zip, 16),
  };
  if (!address.address_line1 && !parsed.name) throw new JobNimbusApiError("The contact has no address: give address_line1 (and city, state_text, zip) or a job name. No job was created.");
  if (!given && address.address_line1) warnings.push("Job address copied from the contact; confirm it is the job site.");

  // Duplicates: active jobs at the same street address, or with the same name.
  const duplicates = new Map<string, Row>();
  let complete = true;
  let lookupFailed = false;
  const wantedName = parsed.name ?? address.address_line1 as string;
  let nameTaken = false;
  const givenAddress = address.address_line1;
  const addressHasWords = typeof givenAddress === "string" && words(givenAddress).length > 0;
  const sameAddress = (row: Row) => typeof givenAddress === "string" && typeof row.address_line1 === "string" && sameWords(row.address_line1, givenAddress);

  if (typeof givenAddress === "string") {
    const size = Math.min(100, maxPageSize);
    const must: Row[] = [{ term: { is_active: true } }];
    if (addressHasWords) must.push(...duplicateAddressWildcards(givenAddress).map((value) => ({ wildcard: { address_line1: value } })));
    else must.push({ match_phrase: { address_line1: givenAddress } });
    const ends = scanEnd(size);
    try {
      let finished = false;
      for (let index = 0; index < 10; index++) {
        const from = index * size;
        const page = await read(jobsPath(size, from, { must }, "date_created", "asc"));
        if (!isRow(page) || !Array.isArray(page.results) || page.results.length > size) throw new Error("invalid page");
        const total = jobCount(page);
        if (total === null) complete = false;
        for (const row of page.results) {
          if (!isRow(row)) { complete = false; continue; }
          if (!usableId(row.jnid)) {
            // An unrelated readable address is not a candidate; an unreadable one may hide a duplicate.
            if (row.is_active !== false && (typeof row.address_line1 !== "string" || sameAddress(row))) complete = false;
            continue;
          }
          if (row.is_active === false) continue;
          const named = same(row.name, wantedName);
          if (named) nameTaken = true;
          if (!sameAddress(row)) continue;
          duplicates.set(row.jnid, duplicateOf(row, parsed.contact_id, named));
        }
        const end = ends(from, page.results.length, total);
        if (end === "complete") { finished = true; break; }
        if (end === "cut_page") { complete = false; finished = true; break; }
      }
      if (!finished) complete = false;
    } catch {
      complete = false;
      lookupFailed = true;
    }
  }

  if (!lookupFailed) {
    const size = Math.min(20, maxPageSize);
    try {
      const page = await read(jobsPath(size, 0, { must: [{ term: { is_active: true } }, { match_phrase: { name: wantedName } }] }, "date_updated", "desc"));
      if (!isRow(page) || !Array.isArray(page.results) || page.results.length > size) throw new Error("invalid page");
      if (typeof page.count !== "number" || page.count > page.results.length) complete = false;
      for (const row of page.results) {
        if (!isRow(row) || !usableId(row.jnid)) {
          complete = false;
          continue;
        }
        if (row.is_active === false) continue;
        const named = same(row.name, wantedName);
        if (named) nameTaken = true;
        if (!sameAddress(row) || typeof row.jnid !== "string") continue;
        duplicates.set(row.jnid, duplicateOf(row, parsed.contact_id, named));
      }
    } catch {
      complete = false;
    }
  }
  if (!complete) warnings.push("The duplicate check could not read every possible match; search JobNimbus before creating if unsure.");

  let name = wantedName;
  if (!parsed.name && nameTaken) {
    const last = str(contact.last_name) ?? str(contact.company) ?? contactName;
    name = last ? `${wantedName} - ${last}` : wantedName;
    warnings.push(`A job named "${wantedName}" already exists, so the contact's last name was added to the job name.`);
  }

  const body: Row = { name, record_type_name: workflowName, status_name: statusName, primary: { id: parsed.contact_id } };
  for (const [key, value] of Object.entries(address)) if (value) body[key] = value;
  if (sourceName) body.source_name = sourceName;
  if (parsed.sales_rep_id) {
    body.sales_rep = parsed.sales_rep_id;
    body.owners = [{ id: parsed.sales_rep_id }];
  }

  return {
    parsed,
    prepared: {
      body,
      contact: { jnid: parsed.contact_id, number: str(contact.number, 32), name: contactName },
      sales_rep: salesRepName,
      workflow_check: workflowCheck,
      possible_duplicates: [...duplicates.values()],
      duplicate_check_complete: complete,
      warnings,
    },
  };
}
