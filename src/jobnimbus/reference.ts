import { z } from "zod";
import { JobNimbusApiError } from "./errors.js";
import { officeDateTime } from "./office-time.js";
import { taskTypesOf, workflowsOf } from "./settings.js";
import { parseUserDirectory } from "./user-directory.js";
import { OFFICE_TIME_ZONE } from "../business/profile.js";
import { BUSINESS_RULES, statusCategory } from "../business/rules.js";

/**
 * ops_reference: the names an assistant needs before searching or writing
 * (workflows, statuses in order with a category, task types, lead sources,
 * active users) plus the company's business rules, read from cached account settings and the
 * user directory. Only names, order, active flags and user IDs are returned:
 * no emails, phones or other user details.
 */

type Row = Record<string, unknown>;
type Read = () => Promise<unknown>;

export const REFERENCE_SECTIONS = ["job_workflows", "contact_workflows", "task_types", "lead_sources", "users", "rules"] as const;
export type ReferenceSection = (typeof REFERENCE_SECTIONS)[number];

export const referenceSchema = {
  section: z.enum(REFERENCE_SECTIONS).optional().describe("Return only this part; omit for everything"),
};
const parsedSchema = z.object(referenceSchema).strict();
export type ReferenceInput = z.input<typeof parsedSchema>;

const NAME_MAX = 128;
/** Upper bound on listed users and lead sources, so one answer stays small. */
export const REFERENCE_LIST_MAX = 300;

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const name = (value: string) => value.slice(0, NAME_MAX);

const SETTINGS_SECTIONS: readonly ReferenceSection[] = ["job_workflows", "contact_workflows", "task_types", "lead_sources"];

function leadSources(settings: unknown): string[] {
  if (!isRow(settings) || !Array.isArray(settings.sources)) throw new JobNimbusApiError("JobNimbus account settings did not include lead sources.");
  return settings.sources
    .filter((s): s is Row => isRow(s) && s.IsActive !== false && typeof s.SourceName === "string" && s.SourceName.trim() !== "")
    .map((s) => name(s.SourceName as string));
}

function capped<T>(list: T[], label: string, warnings: string[]): T[] {
  if (list.length <= REFERENCE_LIST_MAX) return list;
  warnings.push(`Only the first ${REFERENCE_LIST_MAX} of ${list.length} ${label} are listed.`);
  return list.slice(0, REFERENCE_LIST_MAX);
}

export async function buildReference(input: ReferenceInput, readSettings: Read, readUsers: Read, now: () => number = Date.now) {
  const parsed = parsedSchema.safeParse(input ?? {});
  if (!parsed.success) throw new JobNimbusApiError(`Invalid input: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  const only = parsed.data.section;
  const wants = (section: ReferenceSection) => only === undefined || only === section;
  const warnings: string[] = [];
  const out: Row = {};
  let failed = 0;

  // Account settings feed four sections; one cached read.
  if (SETTINGS_SECTIONS.some(wants)) {
    let settings: unknown;
    let settingsError: string | null = null;
    try { settings = await readSettings(); } catch {
      settingsError = "JobNimbus account settings could not be read";
    }
    const section = <T>(id: ReferenceSection, label: string, build: () => T) => {
      if (!wants(id)) return;
      if (settingsError) { out[id] = null; failed += 1; warnings.push(`${label}: ${settingsError}.`); return; }
      try { out[id] = build(); } catch (error) {
        out[id] = null; failed += 1;
        warnings.push(`${label}: ${error instanceof JobNimbusApiError ? error.message : "could not be read from account settings."}`);
      }
    };
    section("job_workflows", "Job workflows", () => workflowsOf(settings, "job").map((w) => ({
      name: name(w.name),
      is_active: w.is_active,
      statuses: w.statuses.map((s) => ({ name: name(s.name), order: s.order, is_active: s.is_active, category: statusCategory(s.name) })),
    })));
    section("contact_workflows", "Contact workflows", () => workflowsOf(settings, "contact").map((w) => ({
      name: name(w.name),
      is_active: w.is_active,
      statuses: w.statuses.map((s) => ({ name: name(s.name), order: s.order, is_active: s.is_active })),
    })));
    section("task_types", "Task types", () => taskTypesOf(settings).map((t) => ({ name: t.name, is_active: t.is_active })));
    section("lead_sources", "Lead sources", () => capped(leadSources(settings), "lead sources", warnings));
  }

  if (wants("users")) {
    try {
      const { users } = parseUserDirectory(await readUsers());
      out.users = capped(users.filter((u) => u.is_active).map((u) => ({ id: u.id, name: u.name === null ? null : name(u.name) })), "active users", warnings);
    } catch {
      out.users = null; failed += 1;
      warnings.push("Users: the JobNimbus user directory could not be read.");
    }
  }

  if (wants("rules")) out.rules = [...BUSINESS_RULES];

  const requested = only === undefined ? REFERENCE_SECTIONS.length : 1;
  if (failed > 0 && failed >= requested - (wants("rules") ? 1 : 0)) {
    // Nothing read from JobNimbus succeeded: an error, never a near-empty reference.
    throw new JobNimbusApiError(`ops_reference could not be built. ${warnings.join(" ")} Retry.`);
  }

  const seconds = Math.floor(now() / 1000);
  return {
    as_of: new Date(seconds * 1000).toISOString(),
    as_of_local: officeDateTime(seconds),
    office_time_zone: OFFICE_TIME_ZONE,
    section: only ?? "all",
    complete: failed === 0,
    incomplete: failed > 0,
    warnings,
    note: "Settings are reused for up to five minutes; names match ignoring case and punctuation. Inactive workflows and statuses are listed with is_active=false because old jobs can still be in them.",
    ...out,
  };
}
