import { z } from "zod";
import { JobNimbusApiError } from "./errors.js";
import {
  countBy, createdRange, dateSchema, inRange, localDate,
  parseInput, scanAll, str,
} from "./jobs-by-status.js";
import { scanStopWarning } from "./paging.js";
import { matchOwners } from "./find-tasks.js";
import { parseUserDirectory, type DirectoryUser } from "./user-directory.js";
import { findStatus, key, workflowsOf } from "./settings.js";
import { BUSINESS_PROFILE } from "../business/profile.js";
import { NO_CONTROL_CHARACTERS, addressWildcards, nameTerms, noControlCharacters, wordMatcher } from "./text-match.js";
import { contactLeadSource, leadSourceLabel, leadSourceMatches, matchLeadSourceNames, type LeadSourceFilter } from "./lead-source.js";

/**
 * Read-only contact search with filters: name, JobNimbus number, street
 * address, contact workflow (type) and status, creation
 * date, sales rep, city and zip.
 * Provider filters: display_name/company phrase or first/last name (one word),
 * number term, address_line1 wildcards, city phrase, zip prefix, status_name
 * terms, sales_rep terms (the name resolved to user IDs first), date_created
 * range.
 * Everything is re-checked locally on every row. Lead source (the contact's
 * own; contacts have no fallback) is matched locally, with names checked
 * against account settings before any contact is read.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

const CONTACT_FIELDS = "jnid,number,is_active,display_name,first_name,last_name,company,record_type_name,status_name,date_created,date_updated,sales_rep,sales_rep_name,email,mobile_phone,home_phone,work_phone,address_line1,city,state_text,zip,source,source_name";
const NO_FILTER = "Give at least one filter";
const LEAD_SOURCE_ALONE = "Give at least one filter: lead_source alone would scan every contact, so add created_from/created_to";

// Checked on the server only (.refine), so the tool's schema does not publish the pattern.
const nameSchema = z.string().trim().min(1).max(128).refine(noControlCharacters, NO_CONTROL_CHARACTERS);

/** The contact number as JobNimbus stores it (digits, a string): spaces and a leading "#" removed. */
export const contactNumber = (value: string) => value.replace(/ +/g, "").replace(/^#/, "");
const CONTACT_NUMBER = /^\d{1,12}$/;

export const findContactsSchema = z.object({
  query: z.string().trim().min(2).max(120).refine(noControlCharacters, NO_CONTROL_CHARACTERS).optional()
    .describe("Name (or part of it, whole words) of the contact, e.g. \"Lambert\""),
  number: z.string().max(32).refine((value) => noControlCharacters(value) && CONTACT_NUMBER.test(contactNumber(value)), "Give the contact number shown in JobNimbus: 1 to 12 digits, an optional #").optional()
    .describe("The contact's number shown in JobNimbus, e.g. \"1234\" (not its jnid)"),
  address: z.string().trim().refine((value) => value.length >= 2 && value.length <= 120 && noControlCharacters(value), "Use 2 to 120 characters; control characters are not allowed").optional()
    .describe("Street address or part of it, e.g. \"27 Juniper\""),
  workflow: nameSchema.optional().describe(`Contact workflow/type, e.g. "${BUSINESS_PROFILE.contacts.defaultWorkflow}"`),
  statuses: z.array(nameSchema).min(1).max(20).optional()
    .describe("Contact statuses to include (names from the contact workflow), e.g. [\"Active\"]"),
  created_from: dateSchema.optional().describe("Only contacts created on or after this date (YYYY-MM-DD, office time)"),
  created_to: dateSchema.optional().describe("Only contacts created on or before this date (YYYY-MM-DD, inclusive)"),
  sales_rep: nameSchema.optional().describe("Full or partial sales rep name, or user ID"),
  city: nameSchema.optional().describe("City, exact name"),
  zip: z.string().trim().regex(/^\d{5}$/).optional().describe("5-digit ZIP code"),
  lead_source: z.array(nameSchema).min(1).max(10).optional()
    .describe("Only contacts whose own lead source is one of these names from ops_reference, e.g. [\"Website\"]; \"(none)\" = no source. Needs created_from/created_to or another filter. Unknown names return the valid ones"),
  limit: z.number().int().min(0).max(50).default(20).describe("Contacts to list (0 = counts only)"),
  from: z.number().int().min(0).max(3000).default(0).describe("Offset in the list (newest created first); use next_from"),
}).strict().superRefine((input, context) => {
  if (input.address && !addressWildcards(input.address).length) {
    context.addIssue({ code: "custom", path: ["address"], message: "Give a house number or street name, not only the street type or direction" });
  }
  if (!input.query && input.number === undefined && input.address === undefined && !input.workflow && !input.statuses && !input.created_from && !input.created_to && !input.sales_rep && !input.city && !input.zip) {
    // lead_source counts only together with a date range (checked by the rule above), never alone.
    context.addIssue({ code: "custom", path: input.lead_source ? ["lead_source"] : ["query"], message: input.lead_source ? LEAD_SOURCE_ALONE : NO_FILTER });
  }
  if (input.created_from && input.created_to && input.created_from > input.created_to) {
    context.addIssue({ code: "custom", path: ["created_to"], message: "created_to is before created_from" });
  }
});

export type FindContactsInput = z.input<typeof findContactsSchema>;

export async function findContacts(input: FindContactsInput, maxPageSize: number, read: Read) {
  const options = parseInput(findContactsSchema, input);
  const warnings: string[] = [];

  // 1. Validate lead source, workflow and status names against account settings (read once), before any contact read.
  let settings: unknown;
  const loadSettings = async () => (settings ??= await read("account/settings"));
  const sourceFilter: LeadSourceFilter | null = options.lead_source ? matchLeadSourceNames(await loadSettings(), options.lead_source) : null;
  let workflowName: string | null = null;
  let statusNames: string[] | null = null;
  if (options.workflow || options.statuses) {
    const workflows = workflowsOf(await loadSettings(), "contact");
    if (options.workflow) {
      const found = workflows.find((w) => key(w.name) === key(options.workflow!));
      if (!found) throw new JobNimbusApiError(`"${options.workflow}" is not a contact workflow. Contact workflows: ${workflows.map((w) => w.name).join(", ") || "none found"}.`);
      workflowName = found.name;
      if (options.statuses) statusNames = options.statuses.map((s) => found.statuses[findStatus(found, s, "Status")]!.name);
    } else if (options.statuses) {
      const all = new Map(workflows.flatMap((w) => w.statuses.map((s) => [key(s.name), s.name] as const)));
      statusNames = options.statuses.map((s) => {
        const name = all.get(key(s));
        if (!name) throw new JobNimbusApiError(`Status "${s}" is not a contact status. Contact statuses: ${[...new Set(all.values())].join(", ")}.`);
        return name;
      });
    }
  }
  const created = createdRange(options.created_from, options.created_to);

  // 2. Sales rep resolved to user IDs (every word in the name, or the ID), so JobNimbus filters by ID.
  let reps: DirectoryUser[] | null = null;
  if (options.sales_rep) {
    let users: DirectoryUser[];
    try { users = parseUserDirectory(await read("account/users")).users; } catch {
      throw new JobNimbusApiError("The JobNimbus user directory could not be read, so the sales rep could not be resolved. Nothing was searched; retry.");
    }
    reps = matchOwners(users, options.sales_rep);
    if (!reps.length) {
      const active = users.filter((u) => u.is_active).map((u) => u.name ?? u.id);
      throw new JobNimbusApiError(`sales_rep "${options.sales_rep}" matched no JobNimbus user. Active users: ${active.join(", ") || "none found"}. Nothing was searched; retry with one of them or a user ID.`);
    }
    if (reps.length > 1) warnings.push(`sales_rep "${options.sales_rep}" matched ${reps.length} users (${reps.map((u) => u.name ?? u.id).join(", ")}); contacts of all of them are included. Give the full name or user ID if only one was meant.`);
  }
  const repIds = reps ? new Set(reps.map((u) => u.id)) : null;
  const number = options.number === undefined ? null : contactNumber(options.number);

  // 3. Provider-side filters, then local re-checks.
  const must: Row[] = [{ term: { is_active: true } }];
  // display_name/company only match whole values, so a single word also tries first and last name.
  const should: Row[] = options.query
    ? [{ match_phrase: { display_name: options.query } }, { match_phrase: { company: options.query } }, ...nameTerms(options.query)]
    : [];
  if (number !== null) must.push({ term: { number } });
  if (statusNames) must.push({ terms: { status_name: [...new Set(statusNames)] } });
  if (repIds) must.push({ terms: { sales_rep: [...repIds] } });
  if (created) must.push({ range: { date_created: created } });
  if (options.address) must.push(...addressWildcards(options.address).map((value) => ({ wildcard: { address_line1: value } })));
  // JobNimbus compares the city as one whole value (case ignored); zip may be ZIP+4.
  if (options.city) must.push({ match_phrase: { city: options.city.replace(/\s+/g, " ") } });
  if (options.zip) must.push({ prefix: { zip: options.zip } });
  if (must.length === 1 && !should.length) warnings.push("No name, number, address, city, ZIP, status, sales rep or date filter was given, so all contacts were scanned and filtered here; add one of them for large lists.");
  const scan = await scanAll("contacts", CONTACT_FIELDS, must, maxPageSize, read, "contact", should);
  const scanWarning = scanStopWarning(scan.stopped, `More than ${scan.scanned_limit} contacts match the name/address/city/ZIP/status/sales rep/dates; only the oldest ${scan.scanned_limit} were checked. Add another of those filters.`, "contacts");
  if (scanWarning) warnings.push(scanWarning);
  if (scan.duplicates) warnings.push("JobNimbus returned some contacts twice while paging; duplicates were counted once.");

  const statusKeys = statusNames ? new Set(statusNames.map(key)) : null;
  const addressMatches = options.address ? wordMatcher(options.address) : null;
  const queryWords = options.query ? options.query.split(/\s+/).map(key).filter(Boolean) : [];
  const list = scan.rows.filter((row) => {
    if (row.is_active === false) return false;
    if (number !== null && !((typeof row.number === "string" || typeof row.number === "number") && String(row.number).trim() === number)) return false;
    if (queryWords.length) {
      const name = key([row.display_name, row.first_name, row.last_name, row.company].filter((v) => typeof v === "string").join(" "));
      if (!queryWords.every((word) => name.includes(word))) return false;
    }
    if (workflowName && !(typeof row.record_type_name === "string" && key(row.record_type_name) === key(workflowName))) return false;
    if (statusKeys && !(typeof row.status_name === "string" && statusKeys.has(key(row.status_name)))) return false;
    if (!inRange(row.date_created, created)) return false;
    if (repIds && !(typeof row.sales_rep === "string" && repIds.has(row.sales_rep))) return false;
    if (addressMatches && !(typeof row.address_line1 === "string" && addressMatches([row.address_line1]))) return false;
    if (options.city && !(typeof row.city === "string" && key(row.city) === key(options.city))) return false;
    if (options.zip && !(typeof row.zip === "string" && row.zip.trim().startsWith(options.zip))) return false;
    if (sourceFilter && !leadSourceMatches(contactLeadSource(row), sourceFilter)) return false;
    return true;
  });
  if (options.city && !list.length) warnings.push("The city is compared as JobNimbus stores it: spelling and punctuation count (\"St. X\" is not \"St X\"). Check them before saying there is no such contact.");
  list.sort((a, b) => (typeof b.date_created === "number" ? b.date_created : 0) - (typeof a.date_created === "number" ? a.date_created : 0));
  const pageRows = list.slice(options.from, options.from + options.limit);
  const hasMore = options.limit > 0 && options.from + pageRows.length < list.length;

  return {
    filters: {
      query: options.query ?? null, number, workflow: workflowName ?? "all", statuses: statusNames ?? "all",
      created_from: options.created_from ?? null, created_to: options.created_to ?? null,
      sales_rep: options.sales_rep ?? null, address: options.address ?? null, city: options.city ?? null, zip: options.zip ?? null,
      lead_source: sourceFilter ? sourceFilter.names : null,
    },
    how_counted: `Active contacts (not archived/deleted) matching every filter, newest created first. Dates are office time. To see a contact's jobs use jobnimbus_search_jobs (field=client) or ops_customer_360.${options.city ? " The city is compared as JobNimbus stores it: contacts whose city has another spelling or punctuation are not counted." : ""}`,
    total_contacts: list.length,
    by_status: countBy(list, "status_name"),
    by_workflow: countBy(list, "record_type_name"),
    by_sales_rep: countBy(list, "sales_rep_name"),
    by_lead_source: countBy(list.map((row) => ({ name: leadSourceLabel(contactLeadSource(row)) })), "name"),
    complete: scan.complete,
    returned: pageRows.length,
    from: options.from,
    next_from: hasMore ? options.from + pageRows.length : null,
    contacts: pageRows.map((row) => ({
      jnid: row.jnid as string,
      number: str(row.number, 32),
      name: str(row.display_name),
      company: str(row.company),
      workflow: str(row.record_type_name, 128),
      status: str(row.status_name, 128),
      sales_rep: str(row.sales_rep_name, 128),
      created_date: localDate(row.date_created),
      phone: str(row.mobile_phone, 32) ?? str(row.home_phone, 32) ?? str(row.work_phone, 32),
      email: str(row.email, 254),
      address: [str(row.address_line1), str(row.city, 128), str(row.state_text, 8), str(row.zip, 16)].filter(Boolean).join(", ") || null,
      lead_source: contactLeadSource(row),
    })),
    warnings,
  };
}
