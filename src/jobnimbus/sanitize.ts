import { allDayFields } from "./office-time.js";

type JsonRecord = Record<string, unknown>;

type FieldKind =
  | "string"
  | "number"
  | "boolean"
  | "stringOrNumber"
  | "location"
  | "owners"
  | "tags"
  | "ref"
  | "refList"
  | "salesRep";

type FieldSchema = Readonly<Record<string, FieldKind>>;

const COMMON_SCHEMA: FieldSchema = {
  jnid: "string",
  recid: "number",
  type: "stringOrNumber",
  number: "stringOrNumber",
  date_created: "number",
  date_updated: "number",
  is_active: "boolean",
  is_archived: "boolean",
  record_type: "number",
  record_type_name: "string",
  status: "number",
  status_name: "string",
  location: "location",
  owners: "owners",
  tags: "tags",
};

const CONTACT_SCHEMA: FieldSchema = {
  ...COMMON_SCHEMA,
  first_name: "string",
  last_name: "string",
  display_name: "string",
  company: "string",
  email: "string",
  home_phone: "string",
  mobile_phone: "string",
  work_phone: "string",
  address_line1: "string",
  address_line2: "string",
  city: "string",
  state_text: "string",
  zip: "string",
  sales_rep: "salesRep",
  sales_rep_name: "string",
};

const JOB_SCHEMA: FieldSchema = {
  ...COMMON_SCHEMA,
  name: "string",
  customer: "ref",
  primary: "ref",
  address_line1: "string",
  address_line2: "string",
  city: "string",
  state_text: "string",
  zip: "string",
  sales_rep: "salesRep",
  sales_rep_name: "string",
};

/** Task output omits internal fields (recid, location, record_type, is_archived, tags, type). */
const TASK_SCHEMA: FieldSchema = {
  jnid: "string",
  number: "stringOrNumber",
  date_created: "number",
  date_updated: "number",
  is_active: "boolean",
  record_type_name: "string",
  status: "number",
  status_name: "string",
  owners: "owners",
  title: "string",
  priority: "number",
  date_start: "number",
  date_end: "number",
  is_completed: "boolean",
  related: "refList",
};

const NOTE_SCHEMA: FieldSchema = {
  ...COMMON_SCHEMA,
  note: "string",
  primary: "ref",
  related: "refList",
  created_by: "string",
  created_by_name: "string",
};

/** Leaf allowlists for nested objects — values must be primitives only. */
const LOCATION_LEAF: FieldSchema = {
  id: "stringOrNumber",
  jnid: "string",
  name: "string",
  number: "stringOrNumber",
};

const OWNER_LEAF: FieldSchema = {
  id: "stringOrNumber",
  jnid: "string",
  name: "string",
  email: "string",
};

const TAG_LEAF: FieldSchema = {
  id: "stringOrNumber",
  jnid: "string",
  name: "string",
};

const REF_LEAF: FieldSchema = {
  id: "stringOrNumber",
  jnid: "string",
  name: "string",
  type: "stringOrNumber",
  number: "stringOrNumber",
  email: "string",
};

const SALES_REP_LEAF: FieldSchema = {
  id: "stringOrNumber",
  jnid: "string",
  name: "string",
  email: "string",
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asStringOrNumber(value: unknown): string | number | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return undefined;
}

/**
 * Pick only schema keys and coerce leaf values to expected primitives.
 * Objects/arrays in leaf slots are dropped (never copied wholesale).
 */
function pickTypedLeaves(
  value: unknown,
  schema: FieldSchema,
): JsonRecord | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const output: JsonRecord = {};
  for (const [field, kind] of Object.entries(schema)) {
    if (!Object.hasOwn(value, field)) {
      continue;
    }
    const raw = value[field];
    let next: unknown;
    switch (kind) {
      case "string":
        next = asString(raw);
        break;
      case "number":
        next = asNumber(raw);
        break;
      case "boolean":
        next = asBoolean(raw);
        break;
      case "stringOrNumber":
        next = asStringOrNumber(raw);
        break;
      default:
        next = undefined;
        break;
    }
    if (next !== undefined) {
      output[field] = next;
    }
  }
  return output;
}

function sanitizeLocation(value: unknown): unknown {
  if (typeof value === "number" || typeof value === "string") {
    return value;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  return pickTypedLeaves(value, LOCATION_LEAF) ?? {};
}

function sanitizeOwners(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => pickTypedLeaves(item, OWNER_LEAF))
    .filter((item): item is JsonRecord => item !== undefined);
}

function sanitizeTags(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => {
      if (typeof item === "string" || typeof item === "number") {
        return item;
      }
      return pickTypedLeaves(item, TAG_LEAF);
    })
    .filter((item) => item !== undefined);
}

function sanitizeRef(value: unknown): unknown {
  if (typeof value === "string" || typeof value === "number") {
    return value;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  return pickTypedLeaves(value, REF_LEAF) ?? {};
}

function sanitizeRefList(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => pickTypedLeaves(item, REF_LEAF))
    .filter((item): item is JsonRecord => item !== undefined);
}

function sanitizeSalesRep(value: unknown): unknown {
  if (typeof value === "string" || typeof value === "number") {
    return value;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  return pickTypedLeaves(value, SALES_REP_LEAF) ?? {};
}

function sanitizeBySchema(value: unknown, schema: FieldSchema): JsonRecord {
  if (!isRecord(value)) {
    return {};
  }

  const output: JsonRecord = {};
  for (const [field, kind] of Object.entries(schema)) {
    if (!Object.hasOwn(value, field)) {
      continue;
    }
    const raw = value[field];
    let next: unknown;
    switch (kind) {
      case "string":
        next = asString(raw);
        break;
      case "number":
        next = asNumber(raw);
        break;
      case "boolean":
        next = asBoolean(raw);
        break;
      case "stringOrNumber":
        next = asStringOrNumber(raw);
        break;
      case "location":
        next = sanitizeLocation(raw);
        break;
      case "owners":
        next = sanitizeOwners(raw);
        break;
      case "tags":
        next = sanitizeTags(raw);
        break;
      case "ref":
        next = sanitizeRef(raw);
        break;
      case "refList":
        next = sanitizeRefList(raw);
        break;
      case "salesRep":
        next = sanitizeSalesRep(raw);
        break;
      default: {
        const _exhaustive: never = kind;
        void _exhaustive;
        next = undefined;
        break;
      }
    }
    if (next !== undefined) {
      output[field] = next;
    }
  }
  return output;
}

export const sanitizeContact = (value: unknown): JsonRecord =>
  sanitizeBySchema(value, CONTACT_SCHEMA);

export const sanitizeJob = (value: unknown): JsonRecord =>
  sanitizeBySchema(value, JOB_SCHEMA);

export const sanitizeTask = (value: unknown): JsonRecord =>
  sanitizeBySchema(value, TASK_SCHEMA);

/** Longest task description returned by a single-task read or write. */
export const TASK_DESCRIPTION_MAX = 2000;

/**
 * One task with its description, bounded to TASK_DESCRIPTION_MAX characters and
 * flagged with description_truncated when shortened. Used for single-task reads
 * and write echoes; task lists keep omitting the description.
 */
export const sanitizeTaskDetail = (value: unknown): JsonRecord => {
  const task = sanitizeTask(value);
  if (isRecord(value)) Object.assign(task, allDayFields(value));
  if (isRecord(value) && typeof value.description === "string") {
    task.description = value.description.slice(0, TASK_DESCRIPTION_MAX);
    task.description_truncated = value.description.length > TASK_DESCRIPTION_MAX;
  }
  return task;
};

export const sanitizeNote = (value: unknown): JsonRecord =>
  sanitizeBySchema(value, NOTE_SCHEMA);
