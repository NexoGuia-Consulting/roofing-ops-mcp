import { JobNimbusApiError } from "./errors.js";
import { key } from "./settings.js";
import { REQUEST_WARNING_THRESHOLD, upstreamRequestCount } from "../request-count.js";

/**
 * Lead source of jobs and contacts (read-only).
 *
 * A job's lead source is its own (`source` = JobSourceId, `source_name`);
 * when it has none, its primary contact's (`from: "contact"`). `none` means
 * neither has one; `unresolved` means the contact could not be read (error or
 * this call's request budget), so the source is unknown, never empty.
 *
 * Names are matched loosely (`key()`) against every lead source in account
 * settings, active and inactive (inactive names still appear on old jobs).
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

export type LeadSourceFrom = "job" | "contact" | "none" | "unresolved";
export interface LeadSource { id: number | null; name: string | null; from: LeadSourceFrom }
/** A record's own source; `from` is null when the record has none of its own. */
export interface OwnLeadSource { id: number | null; name: string | null; from: "job" | "contact" | null }

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const LEAD_SOURCE_NAME_MAX = 128;
/** Contacts per lookup (`terms` on jnid). */
export const CONTACT_CHUNK = 100;
/** Special filter name: no lead source after the contact fallback. */
export const NO_LEAD_SOURCE = "(none)";
export const UNRESOLVED_LEAD_SOURCE = "(unresolved)";
export const CONTACT_SOURCE_FIELDS = "jnid,source,source_name";
export const NONE: LeadSource = Object.freeze({ id: null, name: null, from: "none" }) as LeadSource;
export const UNRESOLVED: LeadSource = Object.freeze({ id: null, name: null, from: "unresolved" }) as LeadSource;

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);

/** The record's own lead source: `source` (finite number) and `source_name` (trimmed, at most 128 characters). */
export function ownLeadSource(row: unknown, recordType: "job" | "contact"): OwnLeadSource {
  const record = isRow(row) ? row : {};
  const id = typeof record.source === "number" && Number.isFinite(record.source) ? record.source : null;
  const trimmed = typeof record.source_name === "string" ? record.source_name.trim() : "";
  const name = trimmed === "" ? null : trimmed.slice(0, LEAD_SOURCE_NAME_MAX);
  return { id, name, from: id !== null || name !== null ? recordType : null };
}

/** A contact's lead source as the fallback of a job: its own (`from: "contact"`), else none. */
export function contactLeadSource(row: unknown): LeadSource {
  const own = ownLeadSource(row, "contact");
  return own.from === null ? { ...NONE } : { id: own.id, name: own.name, from: "contact" };
}

/** The job's primary contact jnid, when its primary is a contact (or has no type). */
export function primaryContactId(job: unknown): string | null {
  if (!isRow(job) || !isRow(job.primary)) return null;
  const { id, type } = job.primary;
  if (type !== undefined && type !== null && type !== "contact") return null;
  return typeof id === "string" && ID.test(id) ? id : null;
}

export interface SettingsSource { id: number | null; name: string; active: boolean }

/** Every lead source in account settings with a name (active and inactive). */
export function settingsSources(settings: unknown): SettingsSource[] {
  if (!isRow(settings) || !Array.isArray(settings.sources)) {
    throw new JobNimbusApiError("JobNimbus account settings did not include lead sources.");
  }
  return settings.sources
    .filter((s): s is Row => isRow(s) && typeof s.SourceName === "string" && s.SourceName.trim() !== "")
    .map((s) => ({
      id: typeof s.JobSourceId === "number" && Number.isFinite(s.JobSourceId) ? s.JobSourceId : null,
      name: (s.SourceName as string).trim().slice(0, LEAD_SOURCE_NAME_MAX),
      active: s.IsActive !== false,
    }));
}

export interface LeadSourceFilter {
  /** Canonical settings names, plus "(none)" when asked, in the order given. */
  names: string[];
  /** Loose-match keys of the named sources. */
  keys: Set<string>;
  /** "(none)" was asked: records with no source after the fallback. */
  none: boolean;
}

/**
 * Matches each wanted name against every settings source (case, spaces and
 * punctuation ignored). "(none)" / "none" means no lead source. Any unknown
 * name throws before anything is searched, listing the active names.
 */
export function matchLeadSourceNames(settings: unknown, wanted: string[]): LeadSourceFilter {
  const sources = settingsSources(settings);
  const names: string[] = [];
  const keys = new Set<string>();
  const unknown: string[] = [];
  let none = false;
  for (const input of wanted) {
    const k = key(input);
    if (k === "none") {
      if (!none) names.push(NO_LEAD_SOURCE);
      none = true;
      continue;
    }
    const found = sources.find((s) => s.active && key(s.name) === k) ?? sources.find((s) => key(s.name) === k);
    if (!found) { unknown.push(input); continue; }
    if (!keys.has(k)) { keys.add(k); names.push(found.name); }
  }
  if (unknown.length) {
    const active = sources.filter((s) => s.active).map((s) => s.name);
    const list = unknown.map((name) => `"${name}"`).join(", ");
    const subject = unknown.length === 1 ? `Lead source ${list} is not a lead source` : `Lead sources ${list} are not lead sources`;
    throw new JobNimbusApiError(`${subject} of this JobNimbus account. Lead sources: ${active.join(", ") || "none found"}. Inactive names are also accepted. Nothing was searched; retry with exact names.`);
  }
  return { names, keys, none };
}

/** Whether an effective source passes the filter. An unresolved source never matches, not even "(none)". */
export function leadSourceMatches(source: LeadSource, filter: LeadSourceFilter): boolean {
  if (source.from === "unresolved") return false;
  if (source.from === "none") return filter.none;
  return source.name !== null && filter.keys.has(key(source.name));
}

/** Bucket name for counts: the source name, "(none)" or "(unresolved)". */
export function leadSourceLabel(source: LeadSource): string {
  if (source.from === "unresolved") return UNRESOLVED_LEAD_SOURCE;
  if (source.name !== null) return source.name;
  return source.id !== null ? `(source id ${source.id})` : NO_LEAD_SOURCE;
}

export interface ContactSources {
  sources: Map<string, LeadSource>;
  /** Contacts not read: request budget reached, a failed or invalid lookup, or a truncated answer. */
  unresolved: Set<string>;
  /** Lookups not sent because the call reached the request budget. */
  budget_stopped: boolean;
  failed_lookups: number;
}

/**
 * Reads the lead source of many contacts in chunks of 100 (`terms` on jnid),
 * keeping only rows whose jnid was asked for. Before each chunk it
 * stops when the call has made REQUEST_WARNING_THRESHOLD upstream requests;
 * a failed chunk is not retried here (the client already retries reads once).
 * A contact the provider did not return in a complete answer has no record to
 * read, so it is left out of both results (the caller treats it as none).
 */
export async function resolveContactSources(contactIds: Iterable<string>, read: Read, maxPageSize: number): Promise<ContactSources> {
  const ids = [...new Set([...contactIds].filter((id) => typeof id === "string" && ID.test(id)))];
  const sources = new Map<string, LeadSource>();
  const unresolved = new Set<string>();
  const size = Math.max(1, Math.min(CONTACT_CHUNK, maxPageSize));
  let budgetStopped = false;
  let failed = 0;
  for (let start = 0; start < ids.length; start += size) {
    const chunk = ids.slice(start, start + size);
    if (budgetStopped || upstreamRequestCount() >= REQUEST_WARNING_THRESHOLD) {
      budgetStopped = true;
      for (const id of chunk) unresolved.add(id);
      continue;
    }
    try {
      const query = new URLSearchParams({
        size: String(size), from: "0", fields: CONTACT_SOURCE_FIELDS,
        filter: JSON.stringify({ must: [{ terms: { jnid: chunk } }] }),
      });
      const value = await read(`contacts?${query}`);
      if (!isRow(value) || !Array.isArray(value.results) || value.results.length > size) throw new JobNimbusApiError("JobNimbus returned an invalid contact page.");
      const asked = new Set(chunk);
      const found = new Set<string>();
      for (const row of value.results) {
        if (!isRow(row) || typeof row.jnid !== "string" || !asked.has(row.jnid)) continue;
        found.add(row.jnid);
        sources.set(row.jnid, contactLeadSource(row));
      }
      // The provider says more rows matched than it returned: the missing ones are unknown, not absent.
      const truncated = typeof value.count === "number" && value.count > value.results.length;
      if (truncated) for (const id of chunk) if (!found.has(id)) unresolved.add(id);
    } catch {
      failed += 1;
      for (const id of chunk) unresolved.add(id);
    }
  }
  return { sources, unresolved, budget_stopped: budgetStopped, failed_lookups: failed };
}

/**
 * Effective source of a job: its own; else its primary contact's
 * (`from: "contact"`); else "unresolved" when that contact was not read;
 * else none.
 */
export function effectiveJobSource(job: unknown, contactSources: Map<string, LeadSource>, unresolved: Set<string>): LeadSource {
  const own = ownLeadSource(job, "job");
  if (own.from !== null) return { id: own.id, name: own.name, from: "job" };
  const contactId = primaryContactId(job);
  if (contactId === null) return { ...NONE };
  const fromContact = contactSources.get(contactId);
  if (fromContact) return { ...fromContact };
  if (unresolved.has(contactId)) return { ...UNRESOLVED };
  return { ...NONE };
}
