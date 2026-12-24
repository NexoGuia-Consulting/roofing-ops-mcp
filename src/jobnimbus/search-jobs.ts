import { z } from "zod";
import { JobNimbusApiError } from "./errors.js";
import { readFullAddress, stateCode, type FullAddress } from "./full-address.js";
import { scanAll } from "./jobs-by-status.js";
import { scanStopWarning } from "./paging.js";
import {
  NO_CONTROL_CHARACTERS, STREET_TYPES, isHouseNumber, leadingHouseNumber, nameTerms, noControlCharacters, rememberingSplit, streetMatchers, wordMatcher,
  type SplitWords, type StreetMatch,
} from "./text-match.js";

export const searchJobsSchema = z.object({
  query: z.string().trim().min(1).max(160)
    .refine(noControlCharacters, NO_CONTROL_CHARACTERS)
    .describe("Words/phrase to find; exact job number for field=number (without #)"),
  field: z.enum(["any", "address", "name", "number", "client"]).default("any")
    .describe("Use a specific field to narrow results; any includes client lookup"),
  limit: z.number().int().min(1).max(20).default(5).describe("Maximum jobs in this response"),
  from: z.number().int().min(0).max(9980).default(0).describe("Offset within filtered jobs; prefer refining broad client searches"),
}).strict().superRefine((input, context) => {
  if (input.query.length < 2 && !(input.field === "number" && /^\d$/.test(input.query))) {
    context.addIssue({ code: "custom", path: ["query"], message: "Use at least two characters, or field=number for a single-digit job number" });
  }
});

export type SearchJobsInput = z.input<typeof searchJobsSchema>;
type Row = Record<string, unknown>;
type Filter = Record<string, unknown>;
type ReadSearchPage = (resource: "jobs" | "contacts", query: URLSearchParams) => Promise<unknown>;
type ReadPath = (path: string) => Promise<unknown>;

const JOB_FIELDS = "jnid,number,name,address_line1,address_line2,city,state_text,zip,primary,record_type_name,status_name,sales_rep,sales_rep_name";
const SCAN_FIELDS = `${JOB_FIELDS},is_active,date_updated`;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** How long the compact active-job index (partial matching) is reused. */
export const JOB_INDEX_TTL_MS = 5 * 60_000;
/** At most this many accounts keep an index in one isolate (oldest dropped first). */
export const JOB_INDEX_MAX_ACCOUNTS = 4;

type ScanResult = Awaited<ReturnType<typeof scanAll>>;
export type JobIndex = ScanResult & { read_at: number };

/**
 * The compact list of active jobs (SCAN_FIELDS only) that the partial-word
 * search scans. Cached for JOB_INDEX_TTL_MS so a second partial search does not
 * read up to 30 pages again. Concurrent loads share one read; failures are
 * never cached. The cached rows are shared: callers must not change them.
 */
export class JobIndexCache {
  private cached?: JobIndex;
  private loading?: Promise<JobIndex>;

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = JOB_INDEX_TTL_MS) {}

  async get(load: () => Promise<ScanResult>): Promise<{ index: JobIndex; cached: boolean; age_ms: number }> {
    if (this.cached && this.now() - this.cached.read_at < this.ttlMs) {
      return { index: this.cached, cached: true, age_ms: this.now() - this.cached.read_at };
    }
    if (!this.loading) {
      const loading = load().then((result) => {
        const index = { ...result, read_at: this.now() };
        // A cut page is not a usable list: the next search must read again.
        if (result.stopped !== "cut_page") this.cached = index;
        return index;
      });
      this.loading = loading;
      // Clear the in-flight marker either way; a failure leaves nothing cached.
      loading.then(() => undefined, () => undefined).finally(() => { if (this.loading === loading) this.loading = undefined; });
    }
    return { index: await this.loading, cached: false, age_ms: 0 };
  }
}

const sharedIndexes = new Map<string, JobIndexCache>();
/** One active-job index per JobNimbus account (keyed by base URL + API key, kept only in memory). */
export function sharedJobIndex(cacheKey: string): JobIndexCache {
  let cache = sharedIndexes.get(cacheKey);
  if (cache) {
    // Keep the most recently used account last, so eviction drops the least recently used.
    sharedIndexes.delete(cacheKey);
  } else {
    cache = new JobIndexCache();
    while (sharedIndexes.size >= JOB_INDEX_MAX_ACCOUNTS) {
      const oldest = sharedIndexes.keys().next().value;
      if (oldest === undefined) break;
      sharedIndexes.delete(oldest);
    }
  }
  sharedIndexes.set(cacheKey, cache);
  return cache;
}

/** Drops every shared job index (tests, and demo mode after it writes a job). */
export function clearSharedJobIndexes(): void {
  sharedIndexes.clear();
}

/** Number of accounts with a shared job index (tests only). */
export function sharedJobIndexCount(): number {
  return sharedIndexes.size;
}

function record(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Fail closed: a malformed successful HTTP response is never a no-match result. */
function page(value: unknown, size: number): { rows: Row[]; total: number | null } {
  if (!record(value) || !Array.isArray(value.results) || value.results.length > size ||
      !value.results.every((row: unknown) => record(row) && typeof row.jnid === "string" && ID.test(row.jnid))) {
    throw new JobNimbusApiError("JobNimbus returned an invalid search page.");
  }
  const rows = value.results as Row[];
  if (new Set(rows.map((row) => row.jnid)).size !== rows.length) {
    throw new JobNimbusApiError("JobNimbus returned duplicate search records.");
  }
  let total: number | null = null;
  if (value.count !== undefined) {
    if (typeof value.count !== "number" || !Number.isSafeInteger(value.count) || value.count < rows.length) {
      throw new JobNimbusApiError("JobNimbus returned an invalid search count.");
    }
    total = value.count;
  }
  return { rows, total };
}

function params(size: number, from: number, fields: string, filter: Filter): URLSearchParams {
  return new URLSearchParams({
    size: String(size), from: String(from), fields,
    sort_field: "date_updated", sort_direction: "desc", filter: JSON.stringify(filter),
  });
}

function phrase(field: string, query: string): Filter {
  return { match_phrase: { [field]: query } };
}

const updated = (row: Row) => (typeof row.date_updated === "number" ? row.date_updated : 0);
const texts = (values: unknown[]): string[] =>
  values.filter((value): value is string | number => typeof value === "string" || typeof value === "number").map(String);
const clientName = (row: Row): unknown => (record(row.primary) ? row.primary.name : undefined);
const filled = (values: unknown[]): string[] => texts(values).filter((value) => value.trim() !== "");
/** A job with no address line whose name is filled: its name is where its street is written. */
const streetInName = (row: Row): boolean => !filled([row.address_line1, row.address_line2]).length && filled([row.name]).length > 0;
const streetLines = (row: Row, fromName: boolean): string[] => (fromName ? texts([row.name]) : texts([row.address_line1, row.address_line2]));

function sameWord(a: string, b: string, split: SplitWords): boolean {
  return a === b || split(a).all.includes(b) || split(b).all.includes(a);
}

function cityEndsBefore(before: string, city: string, split: SplitWords): boolean {
  const cityRaw = split(city).raw;
  if (!cityRaw.length) return false;
  const beforeRaw = split(before).raw;
  if (beforeRaw.length < cityRaw.length) return false;
  return cityRaw.every((word, i) => sameWord(beforeRaw[beforeRaw.length - cityRaw.length + i]!, word, split));
}

function wholeWords(values: string[], split: SplitWords): Set<string> {
  return new Set(values.flatMap((value) => split(value).all));
}

/** The query named this row's state: a comma or the city is in front of it, and it is not a street or city word. */
function stateStated(address: FullAddress, street: string[], city: string, split: SplitWords): boolean {
  if (!address.state) return false;
  if (!address.comma && !cityEndsBefore(address.before, city, split)) return false;
  const place = wholeWords([...street, city], split);
  const prior = wholeWords([address.before], split);
  const inPlace = address.stateWords.every((word) => place.has(word) || split(word).all.some((form) => place.has(form)));
  const inBefore = address.stateWords.every((word) => prior.has(word) || split(word).all.some((form) => prior.has(form)));
  return !(inPlace && !inBefore);
}

function stateAgrees(address: FullAddress, row: Row): boolean {
  const recorded = texts([row.state_text])[0]?.trim() ?? "";
  if (!recorded) return true;
  return stateCode(recorded) === address.state;
}

/** When the state is stated, the city written before it must be the job's city. */
function placeAgrees(address: FullAddress, row: Row, split: SplitWords): boolean {
  if (!stateAgrees(address, row)) return false;
  const comma = address.before.lastIndexOf(",");
  if (comma < 0) return true;
  const cityText = address.before.slice(comma + 1).trim();
  const cityWords = split(cityText).raw;
  if (!cityWords.length || cityWords.some((word) => /\d/.test(word) || STREET_TYPES.has(word))) return true;
  const city = texts([row.city])[0]?.trim() ?? "";
  if (!city) return true;
  return cityWords.some((word) => wordMatcher(word, split)?.([city]));
}

/**
 * Active jobs on a street spelled like the query, closest first and then most
 * recently updated. Joined and split words are tried only when no street is
 * close word by word. A job without an address is compared by its name.
 */
function approximateJobs(rows: Row[], query: string, field: "any" | "address", split: SplitWords, address: FullAddress | null): { row: Row; match: StreetMatch; fromName: boolean }[] {
  const queryMatchers = streetMatchers(address ? address.plain : query, split);
  const restMatchers = address?.state ? streetMatchers(address.rest, split) : null;
  if (!queryMatchers && !restMatchers) return [];
  for (const kind of ["separate", "joined"] as const) {
    const found = rows.flatMap((row) => {
      const fromName = streetInName(row);
      const street = streetLines(row, fromName);
      const city = texts([row.city])[0] ?? "";
      const stated = Boolean(address && stateStated(address, street, city, split));
      if (stated && address && !placeAgrees(address, row, split)) return [];
      const matchers = stated ? restMatchers : queryMatchers;
      const compare = matchers?.[kind];
      const match = !compare || row.is_active === false ? null : compare({
        street, zip: texts([row.zip])[0] ?? "",
        other: texts([row.city, ...(field === "any" ? [...(fromName ? [] : [row.name]), clientName(row)] : [])]),
      });
      return match ? [{ row, match, fromName }] : [];
    });
    if (found.length) {
      return found.sort((a, b) => a.match.edits - b.match.edits || a.match.missingTypes.length - b.match.missingTypes.length || updated(b.row) - updated(a.row));
    }
  }
  return [];
}

/** What was searched and the street words found instead; none when a street type is in no listed job. */
function approximateWords(matches: StreetMatch[]): { searched: string; found: string[] }[] {
  const found = new Map<string, Set<string>>();
  for (const { searched, found: word } of matches.flatMap((match) => match.approximate)) {
    found.set(searched, (found.get(searched) ?? new Set()).add(word));
  }
  for (const type of matches[0]?.missingTypes ?? []) {
    if (matches.every((match) => match.missingTypes.includes(type))) found.set(type, new Set());
  }
  return [...found].map(([searched, list]) => ({ searched, found: [...list] }));
}

/** Fixed /api1 GET queries only. No caller-supplied URLs, field names or raw filters. */
export async function searchJobs(
  input: SearchJobsInput,
  maxPageSize: number,
  read: ReadSearchPage,
  scanRead?: ReadPath,
  index?: JobIndexCache,
) {
  const parsed = searchJobsSchema.safeParse(input);
  if (!parsed.success) {
    throw new JobNimbusApiError("Invalid job search input: query must be 2–160 characters (single-digit job numbers allowed with field=number), field must be approved, limit 1–20, and from 0–9980.");
  }
  const { query, field, from } = parsed.data;
  const limit = Math.min(parsed.data.limit, maxPageSize);
  const reasons: string[] = [];
  const clauses: Filter[] = [];
  let clients: { returned: number; total_matches: number | null; incomplete: boolean } | undefined;

  if (field === "any" || field === "name") clauses.push(phrase("name", query));
  if (field === "any" || field === "address") {
    for (const key of ["address_line1", "address_line2", "city", "zip"]) clauses.push(phrase(key, query));
  }
  if (field === "any" || field === "number") clauses.push({ term: { number: query } });

  if (field === "any" || field === "client") {
    const size = Math.min(20, maxPageSize);
    const contacts = page(await read("contacts", params(size, 0, "jnid", {
      should: [phrase("display_name", query), phrase("company", query), ...nameTerms(query)], minimum_should_match: 1,
    })), size);
    const incomplete = contacts.total === null || contacts.total > contacts.rows.length;
    clients = { returned: contacts.rows.length, total_matches: contacts.total, incomplete };
    if (incomplete) reasons.push("Client matches are incomplete; refine the client name to include all related jobs.");
    if (contacts.rows.length) {
      clauses.push({ terms: { "primary.id": contacts.rows.map((row) => row.jnid) } });
    }
  }

  // No matching clients means no jobs only when the contact page was complete.
  let jobs = clauses.length
    ? page(await read("jobs", params(limit, from, JOB_FIELDS, { should: clauses, minimum_should_match: 1 })), limit)
    : { rows: [], total: clients?.incomplete ? null : 0 };
  let matchMode: "exact_phrase" | "partial_words" | "approximate" = "exact_phrase";
  let matchNote: string | null = null;
  let wordsFound: ReturnType<typeof approximateWords> | null = null;

  // JobNimbus compares names/addresses as whole values ("27 Granite Point" does not
  // find "27 Granite Point Rd"). With no exact match, scan active jobs and match
  // every query word as the start of a word, normalizing street abbreviations.
  // When that finds nothing either, the same list is compared with streets spelled alike.
  if (scanRead && field !== "number" && jobs.total === 0 && jobs.rows.length === 0) {
    const split = rememberingSplit();
    const matches = wordMatcher(query, split);
    if (matches) {
      // Newest created first: past the scan cap, the oldest jobs are the ones left out.
      const loadIndex = () => scanAll("jobs", SCAN_FIELDS, [{ term: { is_active: true } }], maxPageSize, scanRead, "job", undefined, "desc");
      const { index: scan, cached, age_ms: ageMs } = index ? await index.get(loadIndex) : { index: await loadIndex(), cached: false, age_ms: 0 };
      const haystack = (row: Row): string[] => {
        const parts: unknown[] = [];
        if (field === "any" || field === "name") parts.push(row.name);
        if (field === "any" || field === "address") parts.push(row.address_line1, row.address_line2, row.city, row.zip);
        if (field === "any" || field === "client") parts.push(clientName(row));
        if (field === "any") parts.push(row.number);
        return texts(parts);
      };
      // A query that starts with a number needs it as the house number, not as a unit ("Apt 12"); with field=any
      // it may also be the job number or a word of the client's name ("4 Pines Holdings").
      const houseNumber = field === "client" ? null : leadingHouseNumber(query);
      const hasWord = (values: unknown[], word: string) => texts(values).some((value) => split(value).raw.includes(word));
      const housed = (row: Row): boolean => !houseNumber ||
        (field !== "name" && (isHouseNumber(texts([row.address_line1, row.address_line2]), houseNumber, split) || hasWord([row.zip], houseNumber))) ||
        (field !== "address" && isHouseNumber(texts([row.name]), houseNumber, split)) ||
        (field === "any" && hasWord([row.number, clientName(row)], houseNumber));
      const address = field === "any" || field === "address" ? readFullAddress(query) : null;
      const restMatch = address ? wordMatcher(address.rest, split) : null;
      const plainMatch = address ? wordMatcher(address.plain, split) : null;
      const beforeMatchers = address
        ? split(address.before).raw.filter((word) => word !== houseNumber).map((word) => wordMatcher(word, split)).filter((matcher): matcher is NonNullable<typeof matcher> => matcher !== null)
        : [];
      const streetOf = (row: Row): string[] =>
        field === "address" ? texts([row.address_line1, row.address_line2]) : streetLines(row, streetInName(row));
      const streetHouse = (street: string[]): boolean => !houseNumber || isHouseNumber(street, houseNumber, split);
      const found = scan.rows.filter((row) => {
        if (row.is_active === false) return false;
        const today = Boolean(matches(haystack(row)) && housed(row));
        if (!address) return today;
        const street = streetOf(row);
        if (!beforeMatchers.some((matcher) => matcher(street))) return today;
        const city = texts([row.city])[0] ?? "";
        if (stateStated(address, street, city, split)) {
          return placeAgrees(address, row, split) && Boolean(restMatch?.(haystack(row))) && streetHouse(street);
        }
        return today || (Boolean(plainMatch?.(haystack(row))) && streetHouse(street));
      }).sort((a, b) => updated(b) - updated(a));
      jobs = { rows: found.slice(from, from + limit), total: found.length };
      matchMode = "partial_words";
      matchNote = "No exact match, so active jobs were scanned for every word you searched (start of a word, case ignored, street abbreviations like Rd/Road normalized). Confirm the right job before using it.";
      const close = !found.length && (field === "any" || field === "address") ? approximateJobs(scan.rows, query, field, split, address) : [];
      if (close.length) {
        const listed = close.slice(from, from + limit);
        jobs = { rows: listed.map(({ row }) => row), total: close.length };
        matchMode = "approximate";
        matchNote = "No job has these words as written. These jobs are on streets spelled alike, so they may not be the one meant: tell the user the address found and get a yes before using it.";
        wordsFound = approximateWords(listed.map(({ match }) => match));
        if (listed.some(({ fromName }) => fromName)) matchNote += " A listed job with no address in JobNimbus was matched by the street in its job name.";
      }
      if (cached) {
        const minutes = Math.max(0, Math.floor(ageMs / 60_000));
        matchNote += ` The active-job list was reused from ${minutes === 0 ? "less than a minute" : `${minutes} minute${minutes === 1 ? "" : "s"}`} ago (kept up to 5 minutes), so a job created or changed since then may be missing; search by job number or the exact address if it is not found.`;
      }
      if (!scan.complete) {
        const warning = scanStopWarning(scan.stopped, `Only the ${scan.scanned_limit} most recently created active jobs were scanned for partial matches; older jobs were not checked. Add more of the address or use the job number.`, "active jobs");
        if (warning) reasons.push(warning);
      }
    }
  }
  if (jobs.total !== null && jobs.rows.length && jobs.total < from + jobs.rows.length) {
    throw new JobNimbusApiError("JobNimbus returned an inconsistent search count.");
  }
  const hasMore = jobs.total === null ? null : from + jobs.rows.length < jobs.total;
  if (from > 0) reasons.push("Earlier matches are excluded by the requested offset.");
  if (hasMore !== false) reasons.push(hasMore ? "More matching jobs exist; use next_from or refine the query." : "The API omitted the total; completeness cannot be confirmed.");
  if (hasMore !== false && from + jobs.rows.length > 9980) reasons.push("The API 10,000-record pagination window is reached; refine the query instead of advancing.");
  if (jobs.total !== null && from < jobs.total && jobs.rows.length === 0) {
    throw new JobNimbusApiError("JobNimbus returned an empty page before the end of the search results.");
  }

  let clipped = false;
  const text = (value: unknown): string | null => {
    if (typeof value !== "string" && typeof value !== "number") return null;
    const result = String(value);
    if (result.length > 512) clipped = true;
    return result.slice(0, 512);
  };
  const salesRepId = (value: unknown): string | null => {
    const id = record(value) ? value.id : value;
    return typeof id === "string" && ID.test(id) ? id : null;
  };
  const results = jobs.rows.map((row) => {
    const primary = record(row.primary) ? row.primary : {};
    return {
      jnid: row.jnid as string,
      number: text(row.number), name: text(row.name),
      address: {
        line1: text(row.address_line1), line2: text(row.address_line2),
        city: text(row.city), state: text(row.state_text), zip: text(row.zip),
      },
      client: { id: text(primary.id), name: text(primary.name) },
      workflow: text(row.record_type_name),
      status: text(row.status_name),
      sales_rep: { id: salesRepId(row.sales_rep), name: text(row.sales_rep_name) },
    };
  });
  if (clipped) reasons.push("Some unusually long display fields were shortened to 512 characters.");
  return {
    query, field, match_mode: matchMode, ...(matchNote ? { match_note: matchNote } : {}),
    ...(wordsFound ? { approximate_words: wordsFound } : {}), limit, from, returned: results.length,
    total_matches: clients?.incomplete ? null : jobs.total,
    has_more: hasMore,
    next_from: hasMore !== false && results.length > 0 && from + results.length <= 9980 ? from + results.length : null,
    incomplete: reasons.length > 0, incomplete_reasons: reasons,
    ...(clients ? { matching_clients: clients } : {}),
    results,
  };
}
