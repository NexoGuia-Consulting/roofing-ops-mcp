import { z } from "zod";
import { JOBNIMBUS_DRAFT_ID_PATTERN } from "../draft-id.js";
import { BUSINESS_PROFILE } from "../business/profile.js";
import { JobNimbusApiError } from "./errors.js";
import { jobAppUrl } from "./job-context.js";
import { sameText } from "./note-text.js";
import { cutoffToUnix } from "./operational-reads.js";
import { itemDay } from "./item-day.js";
import { allDayDate } from "./office-time.js";
import { key, workflowsOf } from "./settings.js";
import { isRow, localDate, str, unix } from "./jobs-by-status.js";
import { scanEnd } from "./paging.js";

/**
 * Creating one work order on a job in two steps (draft, then confirm with the
 * draft's draft_id). The work order type, its status, the labor product and
 * the on-site form come from the business profile. Every work order is dated
 * today (office time), with nobody assigned and no sales rep; `customer` is
 * the account id copied from the job (not its contact); the special
 * instructions go into both customer_note and internal_note. `kind` only
 * shapes the lines and the note:
 *
 * - service_technician: lines with a description; the note is the on-site
 *   form with the user's note starting on its last line.
 * - subcontractor_payment: one work line plus the labor catalog product
 *   carrying the payment (labor.price = labor.cost = amount).
 * - project_manager: the signed contract's scope as lines (written by the
 *   agent outside this server); the job must have a signed estimate.
 *
 * A same-day work order on the job, or a project manager job without a signed
 * estimate, returns a question for the user instead of a draft_id until the
 * matching `acknowledge` value is given. The confirmed write is built from a
 * fresh read and refused when it no longer matches the approved draft.
 */

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;

export const WORK_ORDER_KINDS = ["service_technician", "subcontractor_payment", "project_manager"] as const;
export type WorkOrderKind = typeof WORK_ORDER_KINDS[number];
export const WORK_ORDER_ACKNOWLEDGE = ["same_day_work_order", "no_signed_estimate"] as const;
type Acknowledge = typeof WORK_ORDER_ACKNOWLEDGE[number];

export const WORK_ORDER_TYPE: string = BUSINESS_PROFILE.workOrders.type;
export const WORK_ORDER_STATUS: string = BUSINESS_PROFILE.workOrders.status;
export const LABOR_PRODUCT: string = BUSINESS_PROFILE.workOrders.laborProduct;
/** The on-site form of a service technician work order, one entry per line; "{date}" is today's date. */
export const SERVICE_FORM: readonly string[] = BUSINESS_PROFILE.workOrders.serviceForm;
const LAST_FORM_LINE = SERVICE_FORM.at(-1)!;
export const WORK_ORDER_NOTE_MAX = 8000;
export const WORK_ORDER_ITEMS_MAX = 50;
const ITEM_DESCRIPTION_MAX = 4000;
const QUANTITY_MAX = 10_000;
const LABOR_AMOUNT_MAX = 1_000_000;
const FREE_UOM = "Items";
const FREE_ITEM_TYPE = "material";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const NO_CONTROL = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;
const ONE_LINE = /^[^\u0000-\u001f\u007f]+$/;
const PAGE = 100;
const MAX_PRODUCT_PAGES = 20;
const MAX_LINKED_PAGES = 5;
/** Recent account work orders read to find the PDF template, when the account has one. */
const RECENT_TEMPLATE_READ = 20;
const WORK_ORDER_FIELDS = "jnid,number,status_name,is_active,related,all_day,all_day_start_date,date_start";

const twoDecimals = (value: number) => Math.abs(Math.round(value * 100) - value * 100) < 1e-6;

const itemSchema = z.object({
  name: z.string().trim().min(1).max(256).regex(ONE_LINE, "Use one line without control characters")
    .describe("Line name, never empty. A catalog product name (loose match) uses that product; any other name is a free line. If the user gave only a description, write a short name of a few words from it and show it in the draft"),
  description: z.string().trim().max(ITEM_DESCRIPTION_MAX).regex(NO_CONTROL, "Control characters other than line breaks and tabs are not allowed").optional()
    .describe("Line description. Required for a free line and for every service_technician line; a catalog line defaults to the product's description"),
  quantity: z.number().min(0).max(QUANTITY_MAX).refine(twoDecimals, "Use at most two decimals").optional()
    .describe("Quantity, default 1; 0 is allowed"),
}).strict();

export const createWorkOrderSchema = z.object({
  job_id: z.string().regex(ID).describe("jnid of the exact job (from jobnimbus_search_jobs)"),
  kind: z.enum(WORK_ORDER_KINDS)
    .describe(`service_technician (work lines, on-site form as the note), subcontractor_payment (one work line; the tool adds the ${LABOR_PRODUCT} payment line), project_manager (the signed contract's scope as lines, points to check as the note)`),
  items: z.array(itemSchema).min(1).max(WORK_ORDER_ITEMS_MAX)
    .describe("Work order lines in order. subcontractor_payment: exactly one (the work line)"),
  labor_amount: z.number().positive().max(LABOR_AMOUNT_MAX).refine(twoDecimals, "Use at most two decimals").optional()
    .describe("subcontractor_payment only (required): the total of the billed lines in dollars, before discounts and advances"),
  note: z.string().max(WORK_ORDER_NOTE_MAX).regex(NO_CONTROL, "Control characters other than line breaks and tabs are not allowed").optional()
    .describe(`Special instructions. Required for subcontractor_payment (the payment breakdown) and project_manager (points to check). service_technician: starts on the ${LAST_FORM_LINE} line of the on-site form, more lines below`),
  acknowledge: z.array(z.enum(WORK_ORDER_ACKNOWLEDGE)).max(2).optional()
    .describe("Only after the user answered a question this tool asked: same_day_work_order, no_signed_estimate"),
  confirm: z.boolean().default(false).describe("false/omitted: return the draft only. true: create it, only after the user approved this exact draft"),
  draft_id: z.string().regex(JOBNIMBUS_DRAFT_ID_PATTERN).optional().describe("Required with confirm=true: the draft_id of the draft the user approved"),
}).strict();

export type CreateWorkOrderInput = z.input<typeof createWorkOrderSchema>;
export type ParsedCreateWorkOrder = z.output<typeof createWorkOrderSchema>;

const invalid = (message: string) => new JobNimbusApiError(`Invalid work order: ${message} No write was sent.`);

/** Parses input and the per-kind rules; every failure says that nothing was sent. */
export function parseCreateWorkOrder(input: CreateWorkOrderInput): ParsedCreateWorkOrder {
  const result = createWorkOrderSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw invalid(`${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "check the fields"}.`);
  }
  const parsed = result.data;
  if (parsed.kind === "subcontractor_payment") {
    if (parsed.items.length !== 1) throw invalid(`subcontractor_payment takes exactly one item (the work line); the tool adds the ${LABOR_PRODUCT} payment line itself.`);
    if (key(parsed.items[0]!.name) === key(LABOR_PRODUCT)) throw invalid(`give the work line as the item; the tool adds the ${LABOR_PRODUCT} payment line itself.`);
    if (parsed.labor_amount === undefined) throw invalid("subcontractor_payment needs labor_amount, the total of the billed lines before discounts and advances.");
  } else if (parsed.labor_amount !== undefined) {
    throw invalid("labor_amount is only for subcontractor_payment.");
  }
  if (parsed.kind !== "service_technician" && (parsed.note === undefined || parsed.note.trim() === "")) {
    throw invalid(parsed.kind === "subcontractor_payment"
      ? "subcontractor_payment needs a note with the payment breakdown."
      : "project_manager needs a note with the points to check.");
  }
  if (parsed.kind === "service_technician") {
    const missing = parsed.items.findIndex((item) => !item.description);
    if (missing >= 0) throw invalid(`items.${missing}.description: every service_technician line needs a description of the work.`);
  }
  if (parsed.confirm && !parsed.draft_id) {
    throw new JobNimbusApiError("confirm=true needs the draft_id of the draft the user approved. Call without confirm first, show the draft, then call again with the same fields, confirm=true and its draft_id. No write was sent.");
  }
  return parsed;
}

/** Today's date in office time as YYYY-MM-DD and as JobNimbus MM/DD/YYYY. */
export function workOrderDay(nowMs: number) {
  const iso = localDate(Math.floor(nowMs / 1000))!;
  const [y, m, d] = iso.split("-") as [string, string, string];
  return { iso, us: `${m}/${d}/${y}`, start: cutoffToUnix(iso) };
}

/**
 * The service technician form of the business profile, its lines separated by
 * a blank line and "{date}" replaced by today's date. The user's note starts
 * on the last line after one space (leading whitespace and blank lines
 * dropped); its other lines follow below. Draft and confirm both use this, so
 * the approved draft is what gets saved.
 */
export function serviceTechnicianNote(dayUs: string, note?: string, form: readonly string[] = SERVICE_FORM): string {
  const text = form.join("\n\n").replace("{date}", dayUs);
  const given = note?.trim() ?? "";
  return given !== "" ? `${text} ${given}` : text;
}

interface Product { jnid: string; name: string; description: string; uom: string; item_type: string }

/** Every active product in the order JobNimbus returns them; null when the catalog could not be read in full. */
async function readProducts(read: Read, maxPageSize: number): Promise<Product[]> {
  const size = Math.min(PAGE, maxPageSize);
  const products: Product[] = [];
  const ends = scanEnd(size);
  for (let page = 0; page < MAX_PRODUCT_PAGES; page++) {
    const from = page * size;
    const value = await read(`v2/products?${new URLSearchParams({ size: String(size), from: String(from) })}`);
    if (!isRow(value) || !Array.isArray(value.results) || value.results.length > size) throw new Error("invalid product page");
    for (const row of value.results) {
      if (!isRow(row) || typeof row.jnid !== "string" || !ID.test(row.jnid) || typeof row.name !== "string" || row.is_active === false) continue;
      const uoms = Array.isArray(row.uoms) ? row.uoms.filter(isRow) : [];
      const uom = uoms.map((u) => u.uom).find((u): u is string => typeof u === "string" && u.trim() !== "");
      products.push({
        jnid: row.jnid,
        name: row.name.slice(0, 256),
        description: typeof row.description === "string" ? row.description : "",
        uom: uom ?? FREE_UOM,
        item_type: typeof row.item_type === "string" && row.item_type !== "" ? row.item_type : FREE_ITEM_TYPE,
      });
    }
    const total = typeof value.count === "number" && Number.isSafeInteger(value.count) ? value.count : null;
    const pageEnd = ends(from, value.results.length, total);
    if (pageEnd === "complete") return products;
    if (pageEnd === "cut_page") throw new Error("product catalog cut page");
  }
  throw new Error("product catalog larger than the read limit");
}

const linkedToJob = (row: Row, jobId: string) =>
  Array.isArray(row.related) && row.related.some((ref) => isRow(ref) && ref.id === jobId);

/** Active rows of a finance kind linked to the job, re-checked locally; throws when not read in full. */
async function readLinked(read: Read, resource: string, jobId: string, maxPageSize: number, fields?: string): Promise<Row[]> {
  const size = Math.min(PAGE, maxPageSize);
  const rows = new Map<string, Row>();
  const ends = scanEnd(size);
  for (let page = 0; page < MAX_LINKED_PAGES; page++) {
    const from = page * size;
    const query = new URLSearchParams({
      size: String(size), from: String(from),
      filter: JSON.stringify({ must: [{ term: { "related.id": jobId } }, { term: { is_active: true } }] }),
    });
    if (fields) query.set("fields", fields);
    const value = await read(`${resource}?${query}`);
    if (!isRow(value) || !Array.isArray(value.results) || value.results.length > size) throw new Error("invalid page");
    for (const row of value.results) {
      if (isRow(row) && typeof row.jnid === "string" && ID.test(row.jnid) && row.is_active !== false && linkedToJob(row, jobId)) rows.set(row.jnid, row);
    }
    const total = typeof value.count === "number" && Number.isSafeInteger(value.count) ? value.count : null;
    const pageEnd = ends(from, value.results.length, total);
    if (pageEnd === "complete") return [...rows.values()];
    if (pageEnd === "cut_page") throw new Error("linked records cut page");
  }
  throw new Error("too many linked records");
}

/** A signed estimate: active, linked to the job, "Fully Signed" or with a signed date. */
export const isSignedEstimate = (row: Row) =>
  (typeof row.signature_status === "string" && key(row.signature_status) === key("Fully Signed")) || unix(row.date_signed) !== null;

export interface WorkOrderLine {
  line: number;
  source: "catalog" | "free";
  name: string;
  description: string;
  quantity: number;
  uom: string;
  item_type: string;
  labor_amount?: number;
}

export interface WorkOrderQuestion { code: Acknowledge; question: string }

export interface PreparedWorkOrder {
  job: Row;
  work_order: Row;
  lines: WorkOrderLine[];
  total: number;
  note: string;
  same_day_work_orders: Row[];
  signed_estimates: Row[] | null;
  /** Questions the user has not answered yet (their acknowledge value is absent). */
  questions: WorkOrderQuestion[];
  body: Row;
  draftParts: unknown[];
  warnings: string[];
}

const blocked = (what: string) => new JobNimbusApiError(`Work order blocked: ${what} No write was sent; retry.`);

export const WORK_ORDER_JOB_FIELDS = "jnid,number,name,record_type_name,status_name,is_active,customer,location";

export async function prepareWorkOrder(
  parsed: ParsedCreateWorkOrder, read: Read, readSettings: () => Promise<unknown>, maxPageSize: number, nowMs: number,
): Promise<PreparedWorkOrder> {
  const job = await read(`jobs/${encodeURIComponent(parsed.job_id)}?${new URLSearchParams({ fields: WORK_ORDER_JOB_FIELDS })}`).catch(() => undefined);
  if (!isRow(job) || job.jnid !== parsed.job_id) {
    throw new JobNimbusApiError("Work order blocked: the exact job could not be read. Check the job_id with jobnimbus_search_jobs. No write was sent.");
  }
  if (job.is_active === false) throw new JobNimbusApiError("Work order blocked: the job is inactive (deleted) in JobNimbus. No write was sent.");
  // `customer` is the JobNimbus account id, the same on every record (not the contact); copied from the job.
  const customer = typeof job.customer === "string" && ID.test(job.customer) ? job.customer : null;
  if (!customer) throw new JobNimbusApiError("Work order blocked: the job's JobNimbus account (customer) could not be read, so the work order cannot be linked to the account. No write was sent; retry.");

  let settings: unknown;
  try { settings = await readSettings(); } catch { throw blocked(`JobNimbus account settings could not be read, so the ${WORK_ORDER_TYPE} type and ${WORK_ORDER_STATUS} status were not checked.`); }
  const workflows = workflowsOf(settings, "workorder");
  const roof = workflows.find((w) => key(w.name) === key(WORK_ORDER_TYPE));
  if (!roof || !roof.is_active || roof.id === null) {
    throw new JobNimbusApiError(`Work order blocked: the work order type "${WORK_ORDER_TYPE}" is ${roof ? "inactive" : "missing"} in JobNimbus settings. Work order types: ${workflows.filter((w) => w.is_active).map((w) => w.name).join(", ") || "none found"}. No write was sent.`);
  }
  const status = roof.statuses.find((s) => key(s.name) === key(WORK_ORDER_STATUS));
  if (!status || !status.is_active || status.id === null) {
    throw new JobNimbusApiError(`Work order blocked: the status "${WORK_ORDER_STATUS}" is ${status ? "inactive" : "missing"} in the ${roof.name} work order type. Its statuses: ${roof.statuses.filter((s) => s.is_active).map((s) => s.name).join(", ") || "none found"}. No write was sent.`);
  }

  const day = workOrderDay(nowMs);

  let existing: Row[];
  try { existing = await readLinked(read, "v2/workorders", parsed.job_id, maxPageSize, WORK_ORDER_FIELDS); } catch {
    throw blocked("the job's work orders could not be read, so a work order for today could not be ruled out.");
  }
  // The account's work orders may carry a PDF template; the most recent one's is used.
  let recent: unknown;
  try {
    recent = await read(`v2/workorders?${new URLSearchParams({ size: String(Math.min(RECENT_TEMPLATE_READ, maxPageSize)), from: "0", sort_field: "date_created", sort_direction: "desc", fields: "jnid,template_id,is_active" })}`);
  } catch { throw blocked("recent work orders could not be read, so the work order template is unknown."); }
  const templates = isRow(recent) && Array.isArray(recent.results)
    ? recent.results.filter(isRow).map((row) => row.template_id).filter((id): id is string => typeof id === "string" && ID.test(id))
    : [];
  const templateId = templates[0];
  if (!templateId) throw blocked("no recent work order has a template, so the work order template is unknown.");

  const sameDay = existing.filter((row) => itemDay(row) === day.iso)
    .map((row) => ({ jnid: row.jnid as string, number: str(row.number, 32), status: str(row.status_name, 64) }))
    .sort((a, b) => a.jnid.localeCompare(b.jnid));

  let signed: Row[] | null = null;
  if (parsed.kind === "project_manager") {
    let estimates: Row[];
    try { estimates = await readLinked(read, "v2/estimates", parsed.job_id, maxPageSize); } catch {
      throw blocked("the job's estimates could not be read, so the signed estimate was not checked.");
    }
    signed = estimates.filter(isSignedEstimate).map((row) => ({ jnid: row.jnid as string, number: str(row.number, 32), status: str(row.status_name, 64) }));
  }

  let products: Product[];
  try { products = await readProducts(read, maxPageSize); } catch {
    throw blocked("the JobNimbus product catalog could not be read in full, so the lines could not be matched to products.");
  }
  const productFor = (name: string) => products.find((p) => key(p.name) === key(name)) ?? null;

  const warnings: string[] = [];
  if (new Set(templates).size > 1) warnings.push(`Recent work orders use ${new Set(templates).size} different templates; this one uses the template of the most recent work order.`);
  const lines: WorkOrderLine[] = [];
  const items: Row[] = [];
  const zero = { price: 0, cost: 0, amount: 0 };
  parsed.items.forEach((item, index) => {
    const product = productFor(item.name);
    const description = item.description || product?.description || "";
    if (!product && description === "") throw invalid(`items.${index}.description: "${item.name}" is not a catalog product, so the free line needs a description.`);
    const quantity = item.quantity ?? 1;
    const line: WorkOrderLine = {
      line: index + 1, source: product ? "catalog" : "free", name: product?.name ?? item.name, description, quantity,
      uom: product?.uom ?? FREE_UOM, item_type: product?.item_type ?? FREE_ITEM_TYPE,
    };
    lines.push(line);
    items.push({
      ...(product ? { jnid: product.jnid } : {}), name: line.name, description, quantity,
      ...zero, uom: line.uom, item_type: line.item_type, labor: null, photos: [],
    });
  });

  let total = 0;
  if (parsed.kind === "subcontractor_payment") {
    const labor = productFor(LABOR_PRODUCT);
    if (!labor) throw new JobNimbusApiError(`Work order blocked: no active catalog product named "${LABOR_PRODUCT}" was found, so the payment line cannot be added. No write was sent.`);
    total = parsed.labor_amount!;
    lines.push({ line: lines.length + 1, source: "catalog", name: labor.name, description: labor.description, quantity: 1, uom: labor.uom, item_type: labor.item_type, labor_amount: total });
    items.push({
      jnid: labor.jnid, name: labor.name, description: labor.description, quantity: 1,
      ...zero, uom: labor.uom, item_type: labor.item_type, labor: { price: total, cost: total, amount: total }, photos: [],
    });
  }

  const note = parsed.kind === "service_technician" ? serviceTechnicianNote(day.us, parsed.note) : parsed.note!.trim();
  const location = isRow(job.location) && (typeof job.location.id === "number" || typeof job.location.id === "string") ? { id: job.location.id } : null;
  if (!location) warnings.push("The job has no location in JobNimbus, so the work order is sent without one.");

  const body: Row = {
    type: "workorder",
    customer,
    related: [{ id: parsed.job_id, type: "job" }],
    ...(location ? { location } : {}),
    record_type: roof.id,
    record_type_name: roof.name,
    status: status.id,
    status_name: status.name,
    is_active: true,
    // ISO dates: on create JobNimbus answers "Invalid all_day_start_date" both to "MM/DD/YYYY" (the
    // format a GET returns) and to the field left out.
    all_day: true,
    all_day_start_date: day.iso,
    all_day_end_date: day.iso,
    date_start: day.start,
    date_end: day.start,
    customer_note: note,
    internal_note: note,
    sections: [],
    items,
    total_line_item_cost: total,
    total_line_item_price: total,
    template_id: templateId,
  };

  const acknowledged = new Set(parsed.acknowledge ?? []);
  const questions: WorkOrderQuestion[] = [];
  if (sameDay.length && !acknowledged.has("same_day_work_order")) {
    const list = sameDay.map((w) => `#${w.number ?? w.jnid} (${w.status ?? "no status"})`).join(", ");
    questions.push({
      code: "same_day_work_order",
      question: `This job already has ${sameDay.length} active work order${sameDay.length > 1 ? "s" : ""} dated today: ${list}. Ask the user whether to create another one today.`,
    });
  }
  if (signed !== null && signed.length === 0 && !acknowledged.has("no_signed_estimate")) {
    questions.push({
      code: "no_signed_estimate",
      question: "No signed estimate was found on this job (an active estimate that is Fully Signed or has a signed date). Ask the user whether to create the project manager work order anyway.",
    });
  }

  return {
    job: {
      jnid: parsed.job_id, number: str(job.number, 32), name: str(job.name),
      workflow: str(job.record_type_name, 128), status: str(job.status_name, 128), link: jobAppUrl(parsed.job_id),
    },
    work_order: { kind: parsed.kind, type: roof.name, status: status.name, date: day.iso, assigned: "nobody (no assignee and no sales rep)" },
    lines,
    total,
    note,
    same_day_work_orders: sameDay,
    signed_estimates: signed,
    questions,
    body,
    draftParts: [body, [...acknowledged].sort(), sameDay.map((w) => w.jnid)],
    warnings,
  };
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** Fields of the sent work order that the read-back does not confirm. */
export function unconfirmedWorkOrderFields(sent: Row, saved: unknown): string[] {
  const all = ["type", "status", "job link", "items", "labor amount", "customer note", "internal note", "date", "all-day date"];
  if (!isRow(saved)) return all;
  const missing: string[] = [];
  if (!(saved.record_type === sent.record_type || (typeof saved.record_type_name === "string" && key(saved.record_type_name) === key(sent.record_type_name as string)))) missing.push("type");
  if (!(typeof saved.status_name === "string" && key(saved.status_name) === key(sent.status_name as string))) missing.push("status");
  const jobId = (sent.related as Row[])[0]!.id as string;
  if (!linkedToJob(saved, jobId)) missing.push("job link");
  const want = sent.items as Row[];
  const got = Array.isArray(saved.items) ? saved.items.filter(isRow) : [];
  if (got.length !== want.length || want.some((item, i) => got[i]!.name !== item.name || num(got[i]!.quantity) !== item.quantity)) missing.push("items");
  const laborWanted = want.find((item) => isRow(item.labor) && (item.labor.price as number) > 0);
  if (laborWanted) {
    const amount = (laborWanted.labor as Row).price as number;
    const savedLabor = got.find((item) => item.name === laborWanted.name && isRow(item.labor));
    const labor = savedLabor?.labor as Row | undefined;
    if (!labor || num(labor.price) !== amount || num(labor.cost) !== amount || num(saved.total_line_item_price) !== amount) missing.push("labor amount");
  }
  if (!sameText(saved.customer_note, sent.customer_note as string)) missing.push("customer note");
  if (!sameText(saved.internal_note, sent.internal_note as string)) missing.push("internal note");
  if (localDate(saved.date_start) !== localDate(sent.date_start)) missing.push("date");
  const savedDay = saved.all_day_start_date === sent.all_day_start_date ? sent.all_day_start_date : allDayDate(saved.all_day_start_date);
  if (saved.all_day !== true || savedDay !== localDate(sent.date_start)) missing.push("all-day date");
  return missing;
}
