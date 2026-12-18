/**
 * The JobNimbus list query as the demo answers it: the subset of the `filter`
 * JSON that this server's code sends, and the list parameters (size, from,
 * sort_field, sort_direction, fields). Anything outside that subset is a
 * DemoBadRequest (HTTP 400), so a new kind of query fails visibly in the
 * demo's tests instead of returning a quiet wrong answer.
 *
 * Behavior copied from JobNimbus: strings in term and terms compare without
 * case; match_phrase compares the whole value (case and repeated spaces
 * aside), which is why the server falls back to partial-word search; a
 * dotted path matches when any element of an array along it matches.
 */

export type Row = Record<string, unknown>;

/** A request the demo cannot answer: HTTP 400 with this message. */
export class DemoBadRequest extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DemoBadRequest";
  }
}

type Scalar = string | number | boolean;
type Bounds = { gte?: number; gt?: number; lte?: number; lt?: number };
type Clause =
  | { op: "term"; path: string; value: Scalar }
  | { op: "terms"; path: string; values: Scalar[] }
  | { op: "range"; path: string; bounds: Bounds }
  | { op: "match_phrase" | "wildcard" | "prefix"; path: string; text: string };

export interface BoolFilter {
  must: Clause[];
  should: Clause[];
  mustNot: Clause[];
  /** How many should clauses must match; resolved from the defaults when the filter is parsed. */
  minimumShouldMatch: number;
}

const FILTER_KEYS = new Set(["must", "should", "must_not", "minimum_should_match"]);
const BOUNDS = new Set(["gte", "gt", "lte", "lt"]);

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const isScalar = (value: unknown): value is Scalar =>
  typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));

/** The only field of one operator's object, e.g. { "primary.id": "x" }. */
function single(op: string, body: unknown): [string, unknown] {
  if (!isRow(body)) throw new DemoBadRequest(`filter clause "${op}" must be an object with one field.`);
  const entries = Object.entries(body);
  if (entries.length !== 1 || entries[0]![0] === "") throw new DemoBadRequest(`filter clause "${op}" must name exactly one field.`);
  return entries[0]!;
}

function parseClause(raw: unknown): Clause {
  if (!isRow(raw)) throw new DemoBadRequest("Each filter clause must be an object.");
  const ops = Object.keys(raw);
  if (ops.length !== 1) throw new DemoBadRequest("Each filter clause must have exactly one operator.");
  const op = ops[0]!;
  const [path, value] = (() => {
    switch (op) {
      case "term": case "terms": case "range": case "match_phrase": case "wildcard": case "prefix":
        return single(op, raw[op]);
      default:
        throw new DemoBadRequest(`unsupported filter clause "${op}"`);
    }
  })();
  switch (op) {
    case "term":
      if (!isScalar(value)) throw new DemoBadRequest(`term "${path}" needs a text, number or true/false value.`);
      return { op, path, value };
    case "terms":
      if (!Array.isArray(value) || !value.every(isScalar)) throw new DemoBadRequest(`terms "${path}" needs a list of text, number or true/false values.`);
      return { op, path, values: value };
    case "range": {
      if (!isRow(value) || Object.keys(value).length === 0) throw new DemoBadRequest(`range "${path}" needs at least one of gte, gt, lte, lt.`);
      const bounds: Bounds = {};
      for (const [bound, limit] of Object.entries(value)) {
        if (!BOUNDS.has(bound)) throw new DemoBadRequest(`range "${path}" has an unsupported bound "${bound}".`);
        if (typeof limit !== "number" || !Number.isFinite(limit)) throw new DemoBadRequest(`range "${path}" bound "${bound}" must be a number.`);
        bounds[bound as keyof Bounds] = limit;
      }
      return { op, path, bounds };
    }
    default:
      if (typeof value !== "string") throw new DemoBadRequest(`${op} "${path}" needs a text value.`);
      return { op: op as "match_phrase" | "wildcard" | "prefix", path, text: value };
  }
}

function clauses(raw: Row, name: string): Clause[] {
  const list = raw[name];
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new DemoBadRequest(`filter "${name}" must be a list of clauses.`);
  return list.map(parseClause);
}

/** Parses and checks a whole `filter` parameter; every problem is a DemoBadRequest. */
export function parseFilter(text: string): BoolFilter {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new DemoBadRequest("filter is not valid JSON."); }
  if (!isRow(raw)) throw new DemoBadRequest("filter must be a JSON object.");
  for (const name of Object.keys(raw)) if (!FILTER_KEYS.has(name)) throw new DemoBadRequest(`unsupported filter key "${name}"`);
  const must = clauses(raw, "must");
  const should = clauses(raw, "should");
  const mustNot = clauses(raw, "must_not");
  let minimumShouldMatch = must.length || mustNot.length ? 0 : 1;
  if (raw.minimum_should_match !== undefined) {
    const value = raw.minimum_should_match;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new DemoBadRequest("minimum_should_match must be a whole number, 0 or more.");
    minimumShouldMatch = value;
  }
  return { must, should, mustNot, minimumShouldMatch };
}

/** Every value at a dotted path; arrays along the way (and at the end) are walked element by element. */
export function valuesAt(row: Row, path: string): unknown[] {
  let current: unknown[] = [row];
  for (const part of path.split(".")) {
    const next: unknown[] = [];
    for (const value of current) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (isRow(item) && Object.hasOwn(item, part)) next.push(item[part]);
      }
    }
    current = next;
  }
  return current.flatMap((value) => (Array.isArray(value) ? value : [value])).filter((value) => value !== undefined && value !== null);
}

const folded = (value: string) => value.toLowerCase();
const phrase = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
const same = (stored: unknown, wanted: Scalar) =>
  typeof wanted === "string" ? typeof stored === "string" && folded(stored) === folded(wanted) : stored === wanted;
const asText = (value: unknown): string | null => (typeof value === "string" ? value : typeof value === "number" ? String(value) : null);

function glob(pattern: string): RegExp {
  const source = [...pattern].map((char) => (char === "*" ? "[\\s\\S]*" : char === "?" ? "[\\s\\S]" : char.replace(/[\\^$.|+()[\]{}]/g, "\\$&"))).join("");
  return new RegExp(`^${source}$`, "i");
}

function clauseMatches(row: Row, clause: Clause): boolean {
  const values = valuesAt(row, clause.path);
  switch (clause.op) {
    case "term": return values.some((value) => same(value, clause.value));
    case "terms": return values.some((value) => clause.values.some((wanted) => same(value, wanted)));
    case "range": {
      const { gte, gt, lte, lt } = clause.bounds;
      return values.some((value) => typeof value === "number" && Number.isFinite(value)
        && (gte === undefined || value >= gte) && (gt === undefined || value > gt)
        && (lte === undefined || value <= lte) && (lt === undefined || value < lt));
    }
    case "match_phrase": return values.some((value) => { const text = asText(value); return text !== null && phrase(text) === phrase(clause.text); });
    case "wildcard": { const pattern = glob(clause.text); return values.some((value) => { const text = asText(value); return text !== null && pattern.test(text); }); }
    case "prefix": return values.some((value) => { const text = asText(value); return text !== null && folded(text).startsWith(folded(clause.text)); });
  }
}

export function matchesFilter(row: Row, filter: BoolFilter): boolean {
  if (!filter.must.every((clause) => clauseMatches(row, clause))) return false;
  if (filter.mustNot.some((clause) => clauseMatches(row, clause))) return false;
  if (filter.should.length === 0) return true;
  return filter.should.filter((clause) => clauseMatches(row, clause)).length >= filter.minimumShouldMatch;
}

// ---- List parameters ----

export const DEFAULT_SIZE = 10;
export const MAX_SIZE = 1000;
const LIST_PARAMS = new Set(["size", "from", "sort_field", "sort_direction", "fields", "filter"]);

export interface ListOptions {
  size: number;
  from: number;
  sortField: string;
  sortDirection: "asc" | "desc";
  /** Top-level fields to return; undefined returns whole records. */
  fields?: string[];
  filter?: BoolFilter;
}

function count(params: URLSearchParams, name: string, fallback: number): number {
  const value = params.get(name);
  if (value === null) return fallback;
  if (!/^\d{1,9}$/.test(value)) throw new DemoBadRequest(`${name} must be a whole number, 0 or more.`);
  return Number(value);
}

/** The `fields` parameter as a list, or undefined when absent. */
export function fieldsParam(params: URLSearchParams): string[] | undefined {
  const value = params.get("fields");
  return value === null ? undefined : value.split(",").map((field) => field.trim()).filter(Boolean);
}

/** Checks the query string of a list request; an unknown parameter is a DemoBadRequest. */
export function parseListParams(params: URLSearchParams): ListOptions {
  for (const name of params.keys()) if (!LIST_PARAMS.has(name)) throw new DemoBadRequest(`unsupported query parameter "${name}"`);
  const sortField = params.get("sort_field");
  const direction = params.get("sort_direction");
  if (direction !== null && direction !== "asc" && direction !== "desc") throw new DemoBadRequest("sort_direction must be asc or desc.");
  const filter = params.get("filter");
  return {
    size: Math.min(count(params, "size", DEFAULT_SIZE), MAX_SIZE),
    from: count(params, "from", 0),
    sortField: sortField ?? "date_created",
    sortDirection: direction ?? (sortField === null ? "desc" : "asc"),
    fields: fieldsParam(params),
    filter: filter === null ? undefined : parseFilter(filter),
  };
}

/** Only the requested top-level fields (jnid always); the whole record when no fields were requested. */
export function project(row: Row, fields: string[] | undefined): Row {
  if (!fields) return row;
  const out: Row = { jnid: row.jnid };
  for (const field of fields) if (Object.hasOwn(row, field)) out[field] = row[field];
  return out;
}

function compareValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "number") return -1;
  if (typeof b === "number") return 1;
  const left = String(a).toLowerCase();
  const right = String(b).toLowerCase();
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Filters, sorts (missing values last, ties by jnid), counts and pages rows: `{ count, results }`. */
export function listRows(rows: Iterable<Row>, options: ListOptions): { count: number; results: Row[] } {
  const matching = [...rows].filter((row) => !options.filter || matchesFilter(row, options.filter));
  const sign = options.sortDirection === "asc" ? 1 : -1;
  const present = (value: unknown) => value !== undefined && value !== null && value !== "";
  matching.sort((a, b) => {
    const left = a[options.sortField];
    const right = b[options.sortField];
    if (present(left) !== present(right)) return present(left) ? -1 : 1;
    const byValue = present(left) ? sign * compareValues(left, right) : 0;
    return byValue || String(a.jnid).localeCompare(String(b.jnid));
  });
  return {
    count: matching.length,
    results: matching.slice(options.from, options.from + options.size).map((row) => project(row, options.fields)),
  };
}
