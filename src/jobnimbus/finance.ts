import { z } from "zod";
import { JobNimbusApiError, safeJobNimbusErrorMessage } from "./errors.js";
import { normalizedNote } from "./note-text.js";
import { allDayFields } from "./office-time.js";

/**
 * Read-only finance records: estimates, invoices, payments, budgets, products,
 * material orders and work orders. Paths and filters are built here; callers
 * cannot send arbitrary filters or URLs. Results are allow-listed summaries.
 */

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const idSchema = z.string().regex(ID);
type Row = Record<string, unknown>;
export type FinanceRead = (path: string) => Promise<unknown>;

export type FinanceKind =
  | "estimates"
  | "invoices"
  | "payments"
  | "budgets"
  | "products"
  | "materialorders"
  | "workorders";

/** Upstream paths relative to https://app.jobnimbus.com/api1 (official public API guide). */
const RESOURCE_PATH: Record<FinanceKind, string> = {
  estimates: "v2/estimates",
  invoices: "v2/invoices",
  payments: "payments",
  budgets: "budgets",
  products: "v2/products",
  materialorders: "v2/materialorders",
  workorders: "v2/workorders",
};

/** Single-record GET is documented for these kinds only. */
export type FinanceGetKind = "estimates" | "invoices" | "materialorders" | "workorders";

const MAX_LIST = 25;
const MAX_ITEMS = 100;
const MAX_REFS = 10;
const JOB_SECTION_SIZE = 50;

const pageFields = {
  limit: z.number().int().min(1).max(MAX_LIST).default(10).describe(`Records to return (1-${MAX_LIST})`),
  from: z.number().int().min(0).max(9980).default(0).describe("Zero-based pagination offset; use next_from"),
  include_inactive: z.boolean().default(false).describe("Also return deleted/inactive records (is_active=false)"),
};

export const financeListSchema = z.object({
  job_id: idSchema.optional().describe("Exact job (or contact) jnid from jobnimbus_search_jobs; only records linked to it"),
  ...pageFields,
}).strict();

export const productListSchema = z.object({
  query: z.string().trim().min(2).max(80).regex(/^[^\u0000-\u001f\u007f]+$/).optional()
    .describe("Optional case-insensitive name filter applied to the returned page only"),
  ...pageFields,
}).strict();

export const financeGetSchema = z.object({
  jnid: idSchema.describe("Exact record jnid from jobnimbus_list_finance_records or jobnimbus_get_job_financials"),
  full_text: z.boolean().default(false)
    .describe("true = return full line-item names and descriptions (scope of work) instead of short previews"),
}).strict();

/** Full-text mode limits: per field and for all long text in one response. */
export const FULL_TEXT_FIELD_MAX = 20_000;
export const FULL_TEXT_BUDGET = 200_000;

export const jobFinancialsSchema = z.object({
  jnid: idSchema.describe("Exact job jnid from jobnimbus_search_jobs; not the job number"),
}).strict();

/** Kinds as assistants name them in jobnimbus_list_finance_records / jobnimbus_get_finance_record. */
export const FINANCE_LIST_KINDS = ["estimates", "invoices", "payments", "budgets", "material_orders", "work_orders"] as const;
export const FINANCE_GET_KINDS = ["estimates", "invoices", "material_orders", "work_orders"] as const;
export type FinanceListKindInput = (typeof FINANCE_LIST_KINDS)[number];
export type FinanceGetKindInput = (typeof FINANCE_GET_KINDS)[number];
const KIND_FROM_INPUT: Record<FinanceListKindInput, Exclude<FinanceKind, "products">> = {
  estimates: "estimates",
  invoices: "invoices",
  payments: "payments",
  budgets: "budgets",
  material_orders: "materialorders",
  work_orders: "workorders",
};

export const financeRecordListSchema = financeListSchema.extend({
  kind: z.enum(FINANCE_LIST_KINDS).describe("Record kind: estimates, invoices, payments, budgets, material_orders or work_orders"),
}).strict();

export const financeRecordGetSchema = financeGetSchema.extend({
  kind: z.enum(FINANCE_GET_KINDS).describe("Record kind: estimates, invoices, material_orders or work_orders (payments and budgets have no single-record read)"),
}).strict();

export type FinanceRecordListInput = z.input<typeof financeRecordListSchema>;
export type FinanceRecordGetInput = z.input<typeof financeRecordGetSchema>;
export type FinanceListInput = z.input<typeof financeListSchema>;
export type ProductListInput = z.input<typeof productListSchema>;
export type FinanceGetInput = z.input<typeof financeGetSchema>;
export type JobFinancialsInput = z.input<typeof jobFinancialsSchema>;

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validId(value: unknown): value is string {
  return typeof value === "string" && ID.test(value);
}
function idOf(value: unknown): string | null {
  const id = isRow(value) ? value.id : value;
  return validId(id) ? id : null;
}
function linkedTo(row: Row, ids: ReadonlySet<string>): boolean {
  const primary = idOf(row.primary);
  if (primary && ids.has(primary)) return true;
  return Array.isArray(row.related) && row.related.some((ref) => {
    const id = idOf(ref);
    return id !== null && ids.has(id);
  });
}
function parse<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new JobNimbusApiError(`Invalid ${label} input; check required fields and documented limits.`);
  return result.data;
}
/** Money/quantity: finite number, or a numeric string (some fields are documented as text). */
function amount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}
function timestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}
function cents(value: number): number {
  return Math.round(value * 100) / 100;
}

function display(fullText = false) {
  let clipped = false;
  let budget = FULL_TEXT_BUDGET;
  return {
    fullText,
    text(value: unknown, max = 256): string | null {
      if (typeof value !== "string" && (typeof value !== "number" || !Number.isFinite(value))) return null;
      const s = String(value);
      if (s.length > max) clipped = true;
      return s.slice(0, max);
    },
    /** Long free text: a short preview, or (full_text) the whole text within a shared budget. */
    long(value: unknown, preview: number): string | null {
      if (!fullText) return this.text(value, preview);
      if (typeof value !== "string") return this.text(value, preview);
      const max = Math.max(Math.min(FULL_TEXT_FIELD_MAX, budget), Math.min(preview, value.length));
      if (value.length > max) clipped = true;
      const result = value.slice(0, max);
      budget = Math.max(0, budget - result.length);
      return result;
    },
    clip() { clipped = true; },
    get clipped() { return clipped; },
  };
}
type Display = ReturnType<typeof display>;

function refs(value: unknown, out: Display) {
  if (!Array.isArray(value)) return [];
  if (value.length > MAX_REFS) out.clip();
  return value.slice(0, MAX_REFS).filter(isRow).map((ref) => ({
    id: idOf(ref),
    type: out.text(ref.type, 32),
    number: out.text(ref.number, 64),
    name: out.text(ref.name),
  }));
}

/** Work order lines keep a subcontractor payment in the nested labor pair, with top-level amounts 0. */
function labor(value: unknown) {
  return isRow(value) ? { price: amount(value.price), cost: amount(value.cost) } : null;
}

function items(value: unknown, out: Display, withLabor = false) {
  if (!Array.isArray(value)) return { items_count: null, items: [] };
  if (value.length > MAX_ITEMS) out.clip();
  return {
    items_count: value.length,
    items: value.slice(0, MAX_ITEMS).filter(isRow).map((item) => ({
      name: out.long(item.name, 256),
      description: out.long(item.description, 300),
      item_type: out.text(item.item_type, 32),
      sku: out.text(item.sku, 64),
      category: out.text(item.category, 64),
      uom: out.text(item.uom, 32),
      quantity: amount(item.quantity),
      price: amount(item.price),
      cost: amount(item.cost),
      amount: amount(item.amount),
      ...(withLabor ? { labor: labor(item.labor) } : {}),
    })),
  };
}

const NOTE_PREVIEW = 1000;
export type WorkOrderNotesRelation =
  | "identical" | "internal_note_is_leading_part" | "special_instructions_is_leading_part"
  | "different" | "only_special_instructions" | "only_internal_note" | "none";
const RELATION_NOTE: Record<WorkOrderNotesRelation, string> = {
  identical: "Both fields hold the same text: one set of instructions written twice, not two.",
  internal_note_is_leading_part: "One field repeats the start of the other; the longer one has more.",
  special_instructions_is_leading_part: "One field repeats the start of the other; the longer one has more.",
  different: "Two different texts: Special Instructions is for the person doing the work; Internal Note is the company's internal note.",
  only_special_instructions: "Only Special Instructions is set; Internal Note is empty.",
  only_internal_note: "Only Internal Note is set; Special Instructions is empty.",
  none: "Neither Special Instructions nor Internal Note is set.",
};

/** Compared on the full, untruncated texts; a blank text counts as not set. */
export function workOrderNotesRelation(customerNote: unknown, internalNote: unknown): WorkOrderNotesRelation {
  const special = normalizedNote(customerNote);
  const internal = normalizedNote(internalNote);
  if (!special && !internal) return "none";
  if (!internal) return "only_special_instructions";
  if (!special) return "only_internal_note";
  if (special === internal) return "identical";
  if (special.startsWith(internal)) return "internal_note_is_leading_part";
  if (internal.startsWith(special)) return "special_instructions_is_leading_part";
  return "different";
}

function workOrderNote(value: unknown, label: string, apiField: string, out: Display) {
  const set = normalizedNote(value) !== "";
  return {
    label,
    api_field: apiField,
    text: set ? out.long(value, NOTE_PREVIEW) : null,
    length: set ? (value as string).length : 0,
  };
}

/** The two work order notes, always both, kept apart and labelled with their JobNimbus names. */
function workOrderNotes(row: Row, out: Display) {
  const relation = workOrderNotesRelation(row.customer_note, row.internal_note);
  return {
    special_instructions: workOrderNote(row.customer_note, "Special Instructions", "customer_note", out),
    internal_note: workOrderNote(row.internal_note, "Internal Note", "internal_note", out),
    relation,
    note: RELATION_NOTE[relation],
  };
}

function base(row: Row, out: Display) {
  return {
    jnid: row.jnid as string,
    type: out.text(row.type, 32),
    number: out.text(row.number, 64),
    status_name: out.text(row.status_name, 64),
    is_active: flag(row.is_active),
    is_archived: flag(row.is_archived),
    date_created: timestamp(row.date_created),
    date_updated: timestamp(row.date_updated),
    created_by_name: out.text(row.created_by_name),
    sales_rep_name: out.text(row.sales_rep_name),
    related: refs(row.related, out),
  };
}

function summarize(kind: FinanceKind, row: Row, out: Display, detail: boolean): Row {
  switch (kind) {
    case "estimates":
      return {
        ...base(row, out),
        date_estimate: timestamp(row.date_estimate),
        // When the estimate entered its current status (e.g. the day it was sent while it is still "Sent").
        date_status_change: timestamp(row.date_status_change),
        date_sign_requested: timestamp(row.date_sign_requested),
        date_signed: timestamp(row.date_signed),
        esigned: flag(row.esigned),
        subtotal: amount(row.subtotal), tax: amount(row.tax), total: amount(row.total),
        cost: amount(row.cost), margin: amount(row.margin),
        ...(detail ? items(row.items, out) : {}),
      };
    case "invoices":
      return {
        ...base(row, out),
        date_invoice: timestamp(row.date_invoice),
        // When the invoice entered its current status (e.g. the day it was sent while it is still "Sent").
        date_status_change: timestamp(row.date_status_change),
        date_due: timestamp(row.date_due),
        date_paid_in_full: timestamp(row.date_paid_in_full),
        esigned: flag(row.esigned),
        subtotal: amount(row.subtotal), tax: amount(row.tax), total: amount(row.total),
        total_paid: amount(row.total_paid), due: amount(row.due),
        cost: amount(row.cost), margin: amount(row.margin),
        ...(detail ? items(row.items, out) : {}),
      };
    case "payments": {
      const applied = Array.isArray(row.invoices) ? row.invoices : [];
      if (applied.length > MAX_REFS) out.clip();
      return {
        ...base(row, out),
        date_payment: timestamp(row.date_payment),
        total: amount(row.total),
        credit: amount(row.credit),
        refunded_amount: amount(row.refunded_amount),
        method_id: amount(row.method_id),
        reference: out.text(row.reference, 128),
        applied_to_invoices: applied.slice(0, MAX_REFS).filter(isRow).map((inv) => ({
          invoice_id: idOf(inv.invoice_id),
          invoice_no: out.text(inv.invoice_no, 64),
          amount: amount(inv.amount),
          is_active: flag(inv.is_active),
        })),
      };
    }
    case "budgets": {
      const summary = {
        ...base(row, out),
        date_budget: timestamp(row.date_budget),
        revenue: amount(row.revenue),
        total_cost: amount(row.total_cost),
        gross_profit: amount(row.gross_profit),
        gross_margin: amount(row.gross_margin),
        total_commissions: amount(row.total_commissions),
        net_profit: amount(row.net_profit),
        net_margin: amount(row.net_margin),
      };
      if (!detail) return summary;
      const costs = Array.isArray(row.costs) ? row.costs : [];
      const commissions = Array.isArray(row.commissions) ? row.commissions : [];
      if (costs.length > MAX_ITEMS || commissions.length > MAX_ITEMS) out.clip();
      return {
        ...summary,
        costs: costs.slice(0, MAX_ITEMS).filter(isRow).map((c) => ({
          description: out.text(c.description),
          amount: amount(c.amount),
          quantity: amount(c.quantity),
          is_percentage: flag(c.is_percentage),
        })),
        commissions: commissions.slice(0, MAX_ITEMS).filter(isRow).map((c) => ({
          to_user_id: idOf(c.to),
          to_name: out.text(c.to_name),
          description: out.text(c.description),
          amount: amount(c.amount),
          percentage: amount(c.percentage),
          of: out.text(c.of, 32),
          is_amount: flag(c.is_amount),
          is_paid: flag(c.is_paid),
          date_paid: timestamp(c.date_paid),
        })),
      };
    }
    case "products": {
      const uoms = Array.isArray(row.uoms) ? row.uoms : [];
      if (uoms.length > MAX_REFS) out.clip();
      const pair = (value: unknown) => isRow(value) ? { cost: amount(value.cost), price: amount(value.price) } : null;
      return {
        jnid: row.jnid as string,
        name: out.text(row.name),
        description: out.text(row.description, 300),
        item_type: out.text(row.item_type, 32),
        is_active: flag(row.is_active),
        tax_exempt: flag(row.tax_exempt),
        date_updated: timestamp(row.date_updated),
        uoms: uoms.slice(0, MAX_REFS).filter(isRow).map((u) => ({
          uom: out.text(u.uom, 32), material: pair(u.material), labor: pair(u.labor),
        })),
      };
    }
    case "materialorders": {
      const supplier = isRow(row.supplier) ? row.supplier : null;
      return {
        ...base(row, out),
        date_materialorder: timestamp(row.date_materialorder),
        total_line_item_cost: amount(row.total_line_item_cost),
        total_line_item_price: amount(row.total_line_item_price),
        supplier: supplier ? {
          type: out.text(supplier.type, 128),
          branch: out.text(supplier.branch, 64),
          status: out.text(supplier.status, 64),
          po: out.text(supplier.po, 64),
          delivery_time: out.text(supplier.delivery_time, 64),
        } : null,
        ...(detail ? items(row.items, out) : {}),
      };
    }
    case "workorders":
      return {
        ...base(row, out),
        date_start: timestamp(row.date_start),
        date_end: timestamp(row.date_end),
        ...allDayFields(row),
        total_line_item_cost: amount(row.total_line_item_cost),
        total_line_item_price: amount(row.total_line_item_price),
        subcontractors: refs(row.subcontractors, out),
        ...(detail
          ? { notes: workOrderNotes(row, out), ...items(row.items, out, true) }
          : {
            has_special_instructions: normalizedNote(row.customer_note) !== "",
            has_internal_note: normalizedNote(row.internal_note) !== "",
          }),
      };
  }
}

function filterFor(linkIds: readonly string[] | undefined, includeInactive: boolean): Row | undefined {
  const must: Row[] = [];
  if (linkIds && linkIds.length === 1) must.push({ term: { "related.id": linkIds[0] } });
  else if (linkIds && linkIds.length > 1) must.push({ terms: { "related.id": [...linkIds] } });
  if (!includeInactive) must.push({ term: { is_active: true } });
  return must.length ? { must } : undefined;
}

function listPath(kind: FinanceKind, size: number, from: number, filter: Row | undefined): string {
  const query = new URLSearchParams({ size: String(size), from: String(from) });
  if (filter) query.set("filter", JSON.stringify(filter));
  return `${RESOURCE_PATH[kind]}?${query.toString()}`;
}

function readPage(value: unknown, limit: number) {
  if (!isRow(value) || !Array.isArray(value.results)) throw new JobNimbusApiError("JobNimbus returned an invalid finance page.");
  const raw = value.results as unknown[];
  if (!raw.every((row): row is Row => isRow(row) && validId(row.jnid))) {
    throw new JobNimbusApiError("JobNimbus returned finance records without a valid ID.");
  }
  if (new Set(raw.map((row) => row.jnid)).size !== raw.length) throw new JobNimbusApiError("JobNimbus returned duplicate finance records.");
  const total = typeof value.count === "number" && Number.isSafeInteger(value.count) && value.count >= 0 ? value.count : null;
  // A provider that ignores size can return more rows than asked; keep the bound.
  return { rows: raw.slice(0, limit), received: raw.length, total, oversized: raw.length > limit };
}

interface ScopedPage {
  rows: Row[];
  received: number;
  total: number | null;
  dropped_out_of_scope: number;
  incomplete: boolean;
  next_from: number | null;
}

async function scopedPage(
  read: FinanceRead, kind: FinanceKind, limit: number, from: number,
  linkIds: readonly string[] | undefined, includeInactive: boolean,
): Promise<ScopedPage> {
  const page = readPage(await read(listPath(kind, limit, from, filterFor(linkIds, includeInactive))), limit);
  const scope = linkIds ? new Set(linkIds) : undefined;
  // Never trust the provider filter alone: drop anything not linked/active.
  const rows = page.rows.filter((row) => (!scope || linkedTo(row, scope)) && (includeInactive || row.is_active !== false));
  const dropped = page.rows.length - rows.length;
  const consumed = page.rows.length;
  const hasMore = page.total === null ? consumed >= limit : from + consumed < page.total;
  const nextFrom = hasMore && consumed > 0 && from + consumed <= 9980 ? from + consumed : null;
  return {
    rows, received: page.received, total: page.total, dropped_out_of_scope: dropped,
    incomplete: from > 0 || hasMore || page.oversized,
    next_from: nextFrom,
  };
}

async function invoiceIdsForJob(read: FinanceRead, jobId: string) {
  const page = await scopedPage(read, "invoices", JOB_SECTION_SIZE, 0, [jobId], true);
  return { ids: page.rows.map((row) => row.jnid as string), incomplete: page.incomplete };
}

export async function listFinance(kind: Exclude<FinanceKind, "products">, input: FinanceListInput, maxPageSize: number, read: FinanceRead) {
  const options = parse(financeListSchema, input, `${kind} list`);
  const limit = Math.min(options.limit, maxPageSize);
  const out = display();
  let linkIds: string[] | undefined = options.job_id ? [options.job_id] : undefined;
  let invoiceScopeIncomplete = false;
  if (kind === "payments" && options.job_id) {
    // Payments are linked to invoices (and the contact), not always to the job itself.
    const invoices = await invoiceIdsForJob(read, options.job_id);
    linkIds = [options.job_id, ...invoices.ids];
    invoiceScopeIncomplete = invoices.incomplete;
  }
  const page = await scopedPage(read, kind, limit, options.from, linkIds, options.include_inactive);
  const results = page.rows.map((row) => summarize(kind, row, out, false));
  return {
    kind,
    job_id: options.job_id ?? null,
    ...(kind === "payments" && options.job_id ? { matched_via_invoice_ids: linkIds!.slice(1), invoice_lookup_incomplete: invoiceScopeIncomplete } : {}),
    include_inactive: options.include_inactive,
    total_matches: page.dropped_out_of_scope === 0 ? page.total : null,
    returned: results.length,
    from: options.from,
    limit,
    next_from: page.next_from,
    dropped_out_of_scope: page.dropped_out_of_scope,
    incomplete: page.incomplete || page.dropped_out_of_scope > 0 || invoiceScopeIncomplete || out.clipped,
    display_text_truncated: out.clipped,
    results,
  };
}

export async function listProducts(input: ProductListInput, maxPageSize: number, read: FinanceRead) {
  const options = parse(productListSchema, input, "products list");
  const limit = Math.min(options.limit, maxPageSize);
  const out = display();
  const page = await scopedPage(read, "products", limit, options.from, undefined, options.include_inactive);
  const query = options.query?.toLocaleLowerCase("en-US");
  const matching = query ? page.rows.filter((row) => typeof row.name === "string" && row.name.toLocaleLowerCase("en-US").includes(query)) : page.rows;
  const results = matching.map((row) => summarize("products", row, out, false));
  return {
    kind: "products" as const,
    query: options.query ?? null,
    query_scope: options.query ? "returned_page_only" : null,
    include_inactive: options.include_inactive,
    total_records: page.total,
    returned: results.length,
    from: options.from,
    limit,
    next_from: page.next_from,
    incomplete: page.incomplete || page.dropped_out_of_scope > 0 || out.clipped,
    display_text_truncated: out.clipped,
    results,
  };
}

export async function getFinance(kind: FinanceGetKind, input: FinanceGetInput, read: FinanceRead) {
  const { jnid, full_text } = parse(financeGetSchema, input, `${kind} get`);
  const value = await read(`${RESOURCE_PATH[kind]}/${encodeURIComponent(jnid)}`);
  if (!isRow(value) || value.jnid !== jnid) throw new JobNimbusApiError(`JobNimbus returned an invalid ${kind} record.`);
  const out = display(full_text);
  const record = summarize(kind, value, out, true);
  return {
    kind, full_text, display_text_truncated: out.clipped,
    ...(out.clipped ? { truncated_hint: full_text
      ? `Some text is longer than the full-text limits (${FULL_TEXT_FIELD_MAX} characters per field, ${FULL_TEXT_BUDGET} per response) and was shortened.`
      : "Line-item names or descriptions, or work order notes, were shortened to previews; call again with full_text=true for the complete text." } : {}),
    record,
  };
}

type Section<T> =
  | ({ status: "ok"; returned: number; total_records: number | null; incomplete: boolean } & T)
  | { status: "error"; error: string };

function sum(rows: readonly Row[], field: string): number {
  return cents(rows.reduce((acc, row) => acc + (amount(row[field]) ?? 0), 0));
}

export async function getJobFinancials(input: JobFinancialsInput, read: FinanceRead) {
  const { jnid } = parse(jobFinancialsSchema, input, "job financials");
  const job = await read(`jobs/${encodeURIComponent(jnid)}?${new URLSearchParams({ fields: "jnid,number,name,status_name,is_active" })}`);
  if (!isRow(job) || job.jnid !== jnid) throw new JobNimbusApiError("JobNimbus returned an invalid job for the financial summary.");
  const out = display();

  const section = async <T extends Row>(kind: FinanceKind, ids: string[], build: (rows: Row[]) => T): Promise<Section<T & { results: Row[] }>> => {
    try {
      const page = await scopedPage(read, kind, JOB_SECTION_SIZE, 0, ids, false);
      return {
        status: "ok",
        returned: page.rows.length,
        total_records: page.dropped_out_of_scope === 0 ? page.total : null,
        incomplete: page.incomplete || page.dropped_out_of_scope > 0,
        ...build(page.rows),
        results: page.rows.map((row) => summarize(kind, row, out, false)),
      };
    } catch (error) {
      return { status: "error", error: safeJobNimbusErrorMessage(error) };
    }
  };

  const [estimates, invoices, budgets] = await Promise.all([
    section("estimates", [jnid], (rows) => {
      const byStatus: Record<string, { count: number; total: number }> = {};
      for (const row of rows) {
        const key = typeof row.status_name === "string" ? row.status_name.slice(0, 64) : "(none)";
        const entry = byStatus[key] ?? { count: 0, total: 0 };
        entry.count += 1;
        entry.total = cents(entry.total + (amount(row.total) ?? 0));
        byStatus[key] = entry;
      }
      return { totals: { sum_total: sum(rows, "total"), signed_count: rows.filter((r) => r.esigned === true || timestamp(r.date_signed) !== null).length, by_status: byStatus } };
    }),
    section("invoices", [jnid], (rows) => ({ totals: { sum_total: sum(rows, "total"), sum_paid: sum(rows, "total_paid"), sum_due: sum(rows, "due") } })),
    section("budgets", [jnid], (rows) => ({ totals: { sum_revenue: sum(rows, "revenue"), sum_total_cost: sum(rows, "total_cost"), sum_gross_profit: sum(rows, "gross_profit"), sum_total_commissions: sum(rows, "total_commissions"), sum_net_profit: sum(rows, "net_profit") } })),
  ]);

  const invoiceIds = invoices.status === "ok" ? invoices.results.map((row) => row.jnid as string) : [];
  const payments = await section("payments", [jnid, ...invoiceIds], (rows) => ({
    totals: { sum_total: sum(rows, "total"), sum_refunded: sum(rows, "refunded_amount") },
  }));

  const sections = { estimates, invoices, payments, budgets };
  const failed = Object.entries(sections).filter(([, s]) => s.status === "error").map(([name]) => name);

  // Payments can point at estimates/invoices the API did not return (Access Profile or
  // records the public API does not expose). Surface that instead of implying $0 invoiced.
  const returnedIds = new Set<string>();
  for (const s of [estimates, invoices, budgets]) if (s.status === "ok") for (const row of s.results) returnedIds.add(row.jnid as string);
  const unmatched: { payment_id: string; type: string; id: string; number: string | null }[] = [];
  if (payments.status === "ok") {
    for (const payment of payments.results) {
      const links = [
        ...((payment.related as { id: string | null; type: string | null; number: string | null }[]) ?? []),
        ...((payment.applied_to_invoices as { invoice_id: string | null; invoice_no: string | null }[]) ?? []).map((inv) => ({ id: inv.invoice_id, type: "invoice", number: inv.invoice_no })),
      ];
      for (const link of links) {
        if (!link.id || !link.type || !["estimate", "invoice", "budget"].includes(link.type) || returnedIds.has(link.id)) continue;
        if (unmatched.some((u) => u.id === link.id && u.payment_id === payment.jnid)) continue;
        unmatched.push({ payment_id: payment.jnid as string, type: link.type, id: link.id, number: link.number });
      }
    }
  }
  const warnings: string[] = [];
  if (unmatched.length > 0) {
    warnings.push("Payments reference estimates/invoices/budgets that JobNimbus did not return for this job (see unmatched_payment_links). They may be hidden by the API key Access Profile or not exposed by the public API. Do not report this job as uninvoiced, unestimated or fully paid.");
  }
  const paymentsTotal = payments.status === "ok" ? payments.totals.sum_total : 0;
  const invoicesMissing = invoices.status === "ok" && invoices.returned === 0 && paymentsTotal > 0;
  if (invoicesMissing) {
    warnings.push("Payments exist but no invoices were returned, so balance_due is unknown (null), not zero.");
  }
  const incomplete = failed.length > 0 || out.clipped || unmatched.length > 0 || invoicesMissing || Object.values(sections).some((s) => s.status === "ok" && s.incomplete);
  return {
    job: { jnid, number: out.text(job.number, 64), name: out.text(job.name), status_name: out.text(job.status_name, 64) },
    summary: {
      invoiced_total: invoices.status === "ok" ? invoices.totals.sum_total : null,
      paid_on_invoices: invoices.status === "ok" ? invoices.totals.sum_paid : null,
      balance_due: invoices.status === "ok" && !invoicesMissing ? invoices.totals.sum_due : null,
      payments_received: payments.status === "ok" ? cents(payments.totals.sum_total - payments.totals.sum_refunded) : null,
      estimated_total: estimates.status === "ok" ? estimates.totals.sum_total : null,
      budget_net_profit: budgets.status === "ok" ? budgets.totals.sum_net_profit : null,
      basis: "Sums of active records returned for this job as stored in JobNimbus; payments include those applied to this job's invoices. Not an accounting statement.",
    },
    warnings,
    unmatched_payment_links: unmatched,
    partial: failed.length > 0,
    failed_sections: failed,
    incomplete,
    display_text_truncated: out.clipped,
    ...sections,
  };
}

/** jobnimbus_list_finance_records: one list tool for every finance kind; `kind` echoes the input name. */
export async function listFinanceRecords(input: FinanceRecordListInput, maxPageSize: number, read: FinanceRead) {
  const { kind, ...rest } = parse(financeRecordListSchema, input, "finance records list");
  return { ...(await listFinance(KIND_FROM_INPUT[kind], rest, maxPageSize, read)), kind };
}

/** jobnimbus_get_finance_record: one record of a kind that has a single-record read. */
export async function getFinanceRecord(input: FinanceRecordGetInput, read: FinanceRead) {
  const { kind, ...rest } = parse(financeRecordGetSchema, input, "finance record get");
  return { ...(await getFinance(KIND_FROM_INPUT[kind] as FinanceGetKind, rest, read)), kind };
}
