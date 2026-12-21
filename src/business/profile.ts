import { z } from "zod";
import { key } from "../jobnimbus/settings.js";
import { SUMMIT_ROOFING } from "./summit-roofing.js";

/**
 * The business profile: everything that belongs to one roofing company rather
 * than to JobNimbus or Podium (status categories, report defaults, writable
 * custom fields, office time zone, identity). It is a code constant, checked
 * when this module is imported, so the tool catalog stays fixed in the code
 * and an invalid profile fails `pnpm check` instead of a live server.
 *
 * To adapt the server to another company, edit summit-roofing.ts, run
 * `pnpm snapshot:update`, then `pnpm check`.
 */

export type StatusCategory = "open" | "closed_won" | "closed" | "lost";

export interface WritableCustomField {
  /** Tool input key: custom_fields.<key>, snake_case. */
  readonly key: string;
  /** Exact trimmed JobNimbus label. Loose matches only identify collisions. */
  readonly label: string;
  readonly type: "string" | "date";
  /** Only shapes the tool text; JobNimbus settings decide options and whether it is required. */
  readonly input: "text" | "dropdown" | "date";
}

export interface StatusCategoryRules {
  /** Every status starting with one of these (loose match) is lost. */
  readonly lostPrefixes: readonly string[];
  readonly lost: readonly string[];
  readonly closedWon: readonly string[];
  readonly closed: readonly string[];
}

export interface BusinessProfile {
  readonly company: { readonly name: string; readonly serverDisplayName: string; readonly adminContact: string };
  /** IANA time zone of the office, checked with Intl. */
  readonly officeTimeZone: string;
  readonly statusCategories: StatusCategoryRules;
  readonly reports: { readonly signedStatus: string; readonly estimateStatus: string; readonly estimateFollowupDays: number };
  readonly contacts: { readonly defaultWorkflow: string; readonly defaultStatus: string; readonly defaultPhoneField: "home_phone" | "mobile_phone" | "work_phone" };
  readonly customFields: {
    readonly writableJob: readonly (WritableCustomField & { readonly systemKey: string })[];
    readonly readerFields: Readonly<Record<"job" | "contact", Readonly<Record<string, string>>>>;
    readonly hiddenLabels: readonly string[];
  };
  readonly files: { readonly openTypes: readonly string[] };
  readonly workOrders: { readonly type: string; readonly status: string; readonly laborProduct: string; readonly serviceForm: readonly string[] };
  readonly podium: { readonly jobNimbusIdAttribute: string };
  readonly instructions: { readonly financePolicy: string; readonly extraRules: readonly string[] };
}

const TIME_ZONE = /^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2}$/;
const FIELD_KEY = /^[a-z][a-z0-9_]{0,31}$/;
/** One line: no ASCII or Latin-1 control characters, no Unicode line or paragraph separators. */
const ONE_LINE = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/;
const PHOTO = key("Photo");
const DATE_TOKEN = "{date}";

const text = (max: number) => z.string().min(1).max(max).regex(ONE_LINE, "Use one line without control characters")
  .refine((value) => value === value.trim(), "No leading or trailing spaces");
/** A name compared with key(): it must keep at least one letter or digit. */
const name = (max = 128) => text(max).refine((value) => key(value) !== "", "Use at least one letter or digit");
const names = (min = 0) => z.array(name()).min(min);

const validTimeZone = (zone: string) => {
  if (!TIME_ZONE.test(zone)) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
};

const statusCategoriesSchema = z.object({
  lostPrefixes: names(1),
  lost: names(),
  closedWon: names(),
  closed: names(),
}).strict().superRefine((rules, ctx) => {
  const seen = new Map<string, string>();
  for (const category of ["lost", "closedWon", "closed"] as const) {
    rules[category].forEach((status, index) => {
      const k = key(status);
      const other = seen.get(k);
      if (other !== undefined) {
        ctx.addIssue({ code: "custom", path: [category, index], message: `"${status}" is already listed under ${other}` });
      }
      seen.set(k, category);
      if (category !== "lost") {
        const prefix = rules.lostPrefixes.find((p) => k.startsWith(key(p)));
        if (prefix !== undefined) {
          ctx.addIssue({ code: "custom", path: [category, index], message: `"${status}" starts with the lost prefix "${prefix}", so it would always be lost` });
        }
      }
    });
  }
});

const systemKey = z.string().regex(/^cf_[a-z]{1,16}_\d{1,4}$/);
const readerFields = z.record(systemKey, name());
const writableFieldSchema = z.object({
  systemKey,
  key: z.string().regex(FIELD_KEY, "Use snake_case: a lowercase letter, then lowercase letters, digits or _ (at most 32)"),
  label: name(40),
  type: z.enum(["string", "date"]),
  input: z.enum(["text", "dropdown", "date"]),
}).strict().refine((field) => (field.type === "date") === (field.input === "date"), {
  message: "type date and input date go together", path: ["input"],
});

const customFieldsSchema = z.object({
  writableJob: z.array(writableFieldSchema).min(1).max(8),
  readerFields: z.object({ job: readerFields, contact: readerFields }).strict(),
  hiddenLabels: names(),
}).strict().superRefine((fields, ctx) => {
  const hidden = new Set(fields.hiddenLabels.map(key));
  for (const object of ["job", "contact"] as const) {
    const seen = new Set<string>();
    for (const [id, label] of Object.entries(fields.readerFields[object])) {
      const normalized = key(label);
      const conflict = object === "job" && fields.writableJob.some(w =>
        (w.systemKey === id || key(w.label) === normalized) && (w.systemKey !== id || w.label !== label));
      if (conflict || seen.has(normalized) || /^cf[a-z]+[0-9]+$/.test(normalized) || hidden.has(normalized) || hidden.has(key(id))) {
        ctx.addIssue({ code: "custom", path: ["readerFields", object, id], message: "hidden or conflicting field identity" });
      }
      seen.add(normalized);
    }
  }
  const ids = new Set<string>();
  const keys = new Set<string>();
  const labels = new Set<string>();
  fields.writableJob.forEach((field, index) => {
    if (hidden.has(key(field.systemKey)) || hidden.has(key(field.label)) || /^cf[a-z]+[0-9]+$/.test(key(field.label))
        || !field.systemKey.startsWith(`cf_${field.type}_`)) {
      ctx.addIssue({ code: "custom", path: ["writableJob", index], message: "hidden or conflicting field identity" });
    }
    if (ids.has(field.systemKey)) ctx.addIssue({ code: "custom", path: ["writableJob", index, "systemKey"], message: "duplicate system key" });
    ids.add(field.systemKey);
    if (keys.has(field.key)) ctx.addIssue({ code: "custom", path: ["writableJob", index, "key"], message: `duplicate key "${field.key}"` });
    keys.add(field.key);
    const label = key(field.label);
    if (labels.has(label)) ctx.addIssue({ code: "custom", path: ["writableJob", index, "label"], message: `"${field.label}" matches another label` });
    labels.add(label);
  });
});

const filesSchema = z.object({
  openTypes: names(1),
}).strict().superRefine((files, ctx) => {
  const seen = new Set<string>();
  files.openTypes.forEach((type, index) => {
    const lower = type.toLowerCase();
    if (seen.has(lower)) ctx.addIssue({ code: "custom", path: ["openTypes", index], message: `duplicate file type "${type}"` });
    seen.add(lower);
    if (key(type) === PHOTO) ctx.addIssue({ code: "custom", path: ["openTypes", index], message: "Photo files are never returned, so Photo cannot be an open type" });
  });
});

const workOrdersSchema = z.object({
  type: name(),
  status: name(),
  laborProduct: name(),
  serviceForm: z.array(text(200)).min(2).max(10),
}).strict().superRefine((orders, ctx) => {
  const dates = orders.serviceForm.join("\n").split(DATE_TOKEN).length - 1;
  if (dates > 1) ctx.addIssue({ code: "custom", path: ["serviceForm"], message: `${DATE_TOKEN} may appear at most once` });
  const last = orders.serviceForm.at(-1);
  if (last !== undefined && !last.endsWith(":")) {
    ctx.addIssue({ code: "custom", path: ["serviceForm", orders.serviceForm.length - 1], message: "the last line must end with \":\" (the user's note follows it)" });
  }
});

export const businessProfileSchema = z.object({
  company: z.object({ name: name(), serverDisplayName: name(), adminContact: text(200) }).strict(),
  officeTimeZone: z.string().refine(validTimeZone, "Use a valid IANA time zone such as America/New_York"),
  statusCategories: statusCategoriesSchema,
  reports: z.object({
    signedStatus: name(),
    estimateStatus: name(),
    estimateFollowupDays: z.number().int().min(1).max(90),
  }).strict(),
  contacts: z.object({
    defaultWorkflow: name(),
    defaultStatus: name(),
    defaultPhoneField: z.enum(["home_phone", "mobile_phone", "work_phone"]),
  }).strict(),
  customFields: customFieldsSchema,
  files: filesSchema,
  workOrders: workOrdersSchema,
  podium: z.object({ jobNimbusIdAttribute: name() }).strict(),
  instructions: z.object({ financePolicy: text(200), extraRules: z.array(text(200)) }).strict(),
}).strict();

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * Checks a profile and freezes it in depth. Throws
 * `Invalid business profile: <path>: <message>` when a value is wrong, so the
 * server never starts with one. The profile keeps its literal types.
 */
export function defineBusinessProfile<const T extends BusinessProfile>(profile: T): T {
  const result = businessProfileSchema.safeParse(profile);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join(".") || "(profile)"}: ${issue.message}`);
    throw new Error(`Invalid business profile: ${problems.join("; ")}`);
  }
  return deepFreeze(profile);
}

export const BUSINESS_PROFILE = defineBusinessProfile(SUMMIT_ROOFING);
export const COMPANY = BUSINESS_PROFILE.company;
export const OFFICE_TIME_ZONE: string = BUSINESS_PROFILE.officeTimeZone;
